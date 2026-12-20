/**
 * 同步：把订阅列表拉到本地。
 *
 * 每个在线列表在 IndexedDB 的 `meta` 里记版本与条目数，目录版本没动就不请求。
 * 差量被压缩时走全量快照；快照按块写入，提交时清理旧代条目，避免长时间阻塞匹配查询。
 */
import { loadConfig, loadState, mutateConfig, mutateState } from "./config.ts";
import type { ChangesResponse, ListSummary } from "../../contract/types.ts";
import { type Locale, translate } from "../../contract/i18n/index.ts";
import { DICT } from "../../contract/i18n/bundle.ts";
import { fetchChanges, fetchLists, fetchSnapshot } from "./api.ts";
import { resolveLocale } from "./locale.ts";
import { withLock } from "./locks.ts";
import {
  abortListSnapshot,
  applyChangesWithMeta,
  beginListSnapshot,
  commitListSnapshot,
  countListEntries,
  countSubscribedEntries,
  getListMeta,
  migrateLegacyData,
  writeSnapshotChunk,
} from "./storage.ts";

export interface SyncResult {
  /** 处理过的列表数。 */
  lists: number;
  /** 同步后本地的条目总数。 */
  totalEntries: number;
  errors: string[];
}

export const STALE_MISS_THRESHOLD = 3;
const HEARTBEAT_INTERVAL = 24 * 60 * 60 * 1000;

/** 同步、导入和清空共用：条目与版本水位不能被另一项维护操作拆开。 */
export function withSyncLock<T>(operation: () => Promise<T>): Promise<T> {
  return withLock("xlear:sync", operation);
}

export function syncAll(
  options: { force?: boolean; catalog?: ListSummary[] } = {},
): Promise<SyncResult> {
  return withSyncLock(() => syncOnce(options));
}

async function runSnapshot(
  listId: string,
  fallbackVersion: number,
  locale: Locale,
): Promise<void> {
  const gen = await beginListSnapshot(listId);
  try {
    const snapshot = await fetchSnapshot(
      listId,
      (batch) => writeSnapshotChunk(listId, gen, batch),
      locale,
    );
    await commitListSnapshot(
      listId,
      gen,
      snapshot.version ?? fallbackVersion,
      Date.now(),
    );
  } catch (error) {
    await abortListSnapshot(listId, gen).catch(() => {});
    throw error;
  }
}

async function processIncremental(
  listId: string,
  startCursor: number,
  locale: Locale,
  fallbackVersion: number,
  firstPage?: ChangesResponse,
): Promise<void> {
  let cursor = startCursor;
  let page = firstPage ?? await fetchChanges(listId, cursor, locale);
  for (;;) {
    if (page.resetRequired || page.minRetainedSeq > cursor) {
      await runSnapshot(listId, page.version ?? fallbackVersion, locale);
      return;
    }
    let lastSeq = cursor;
    for (const op of page.ops) {
      if (
        !Number.isSafeInteger(op.seq) || op.seq <= lastSeq ||
        op.seq > page.version
      ) {
        throw new Error(translate(DICT, locale, "ext.sync.cursorStalled"));
      }
      lastSeq = op.seq;
    }
    if (page.hasMore && page.ops.length === 0) {
      throw new Error(translate(DICT, locale, "ext.sync.emptyPage"));
    }
    await applyChangesWithMeta(
      listId,
      page.ops,
      page.hasMore ? lastSeq : page.version,
      Date.now(),
    );
    if (!page.hasMore) return;
    cursor = lastSeq;
    page = await fetchChanges(listId, cursor, locale);
  }
}

async function syncOnce(
  options: { force?: boolean; catalog?: ListSummary[] } = {},
): Promise<SyncResult> {
  const current = await loadConfig();
  let state = await loadState();
  const result: SyncResult = { lists: 0, totalEntries: 0, errors: [] };

  const migrated = await migrateLegacyData(
    new Set(current.localLists.map((list) => list.id)),
    state.listVersions,
  );
  if (migrated) {
    state = await mutateState(() => ({ listVersions: undefined }));
  }

  const locale = resolveLocale(current.locale);

  // 目录先行：它是"哪些列表存在、各自到哪一版"的唯一来源。
  // 本地列表不在目录里，也就永远不会走到网络请求上。
  const catalog: ListSummary[] = options.catalog ??
    (await fetchLists(locale)).lists;
  const known = new Set(catalog.map((list) => list.id));
  const byId = new Map(catalog.map((list) => [list.id, list]));

  // 目录里消失的订阅先记一次未命中；连续 3 次才真正退订，避免服务端短暂故障误删订阅。
  const staleMisses: Record<string, number> = {};
  const unsubscribe: string[] = [];
  for (const listId of current.subscriptions) {
    if (known.has(listId)) continue;
    const misses = (state.staleMisses[listId] ?? 0) + 1;
    if (misses >= STALE_MISS_THRESHOLD) unsubscribe.push(listId);
    else staleMisses[listId] = misses;
  }
  if (unsubscribe.length > 0) {
    const removing = new Set(unsubscribe);
    await mutateConfig((latest) => ({
      subscriptions: latest.subscriptions.filter((id) => !removing.has(id)),
    }));
  }

  const targets = current.subscriptions.filter((id) => known.has(id));

  for (const listId of targets) {
    const catalogEntry = byId.get(listId);
    if (!catalogEntry) continue;
    try {
      const meta = await getListMeta(listId);
      const actualCount = await countListEntries(listId);
      const reset = Boolean(options.force) || !meta ||
        meta.version > catalogEntry.version ||
        meta.entries !== actualCount;

      if (!reset && meta && meta.version >= catalogEntry.version) {
        // 静默列表也要每日打一次轻量差量，服务端据此统计活跃读者。
        if (Date.now() - meta.lastSyncAt >= HEARTBEAT_INTERVAL) {
          const changes = await fetchChanges(listId, meta.version, locale);
          if (changes.resetRequired || changes.minRetainedSeq > meta.version) {
            await runSnapshot(
              listId,
              changes.version ?? catalogEntry.version,
              locale,
            );
          } else if (changes.ops.length === 0 && !changes.hasMore) {
            await applyChangesWithMeta(listId, [], meta.version, Date.now());
          } else {
            await processIncremental(
              listId,
              meta.version,
              locale,
              catalogEntry.version,
              changes,
            );
          }
        }
        result.lists++;
        continue;
      }

      if (reset) {
        // 强制 / 无水位 / 条目数对不上：直接全量快照，跳过 `/changes?since=0`。
        await runSnapshot(listId, catalogEntry.version, locale);
      } else if (meta) {
        await processIncremental(
          listId,
          meta.version,
          locale,
          catalogEntry.version,
        );
      }
      result.lists++;
    } catch (error) {
      result.errors.push(
        `${listId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  await mutateState(() => ({
    staleMisses,
    lastSyncAt: Date.now(),
    lastSyncError: result.errors.length > 0
      ? result.errors.join("; ")
      : undefined,
  }));
  result.totalEntries = await countSubscribedEntries(targets);
  return result;
}
