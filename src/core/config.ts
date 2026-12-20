import { browser } from "wxt/browser";
import { type ExtensionConfig, normalizeConfig } from "./settings.ts";
import { normalizeReasonHistory, type ReasonHistory } from "./reason-history.ts";
import { withLock } from "./locks.ts";

/** 扩展侧配置的读写与归一化；形状与默认值在 `settings.ts`。 */

const CONFIG_KEY = "config";

/** 读取配置：把存储里的原始值交给 `normalizeConfig()` 补默认值与不变量。 */
export async function loadConfig(): Promise<ExtensionConfig> {
  const stored = await browser.storage.local.get(CONFIG_KEY);
  return normalizeConfig(stored[CONFIG_KEY]);
}

export async function saveConfig(config: ExtensionConfig): Promise<void> {
  await browser.storage.local.set({ [CONFIG_KEY]: config });
}

/** 改配置：合并补丁后过同一套归一化 —— 不变量与默认值只在一处维护。 */
export function patchConfig(
  patch: Partial<ExtensionConfig>,
): Promise<ExtensionConfig> {
  return mutateConfig(() => patch);
}

/** 集合的读改写也在锁内计算，不能把旧数组作为补丁排队。 */
export function mutateConfig(
  mutate: (current: ExtensionConfig) => Partial<ExtensionConfig>,
): Promise<ExtensionConfig> {
  return withLock("xlear:config", async () => {
    const current = await loadConfig();
    const patch = mutate(current);
    const next = normalizeConfig({
      ...current,
      ...patch,
      webdav: { ...current.webdav, ...(patch.webdav ?? {}) },
    });
    await saveConfig(next);
    return next;
  });
}

/** 运行期状态：最近同步结果、被封禁标记、今日隐藏的账号集合。 */
export interface RuntimeState {
  reasonHistory: ReasonHistory;
  lastSyncAt: number;
  lastSyncError?: string;
  accountBanned?: boolean;
  staleMisses: Record<string, number>;
  /** 按天统计"被隐藏的账号"。
   *
   * 记的是账号集合而不是隐藏动作次数：X 的时间线会不断重建节点，同一条帖子重新出现就
   * 会让"次数"再涨一次（同一账号反复出现会被重复计数）。集合同时天然
   * 做到跨页面去重，口径也与条目/账号的展示单位一致。
   */
  counters: { day: string; hiddenAccounts: string[] };
  /** 仅用于从旧版本一次性迁移到 IDB meta 表后清空。 */
  listVersions?: Record<
    string,
    { version: number; lastSyncAt: number; entries: number }
  >;
}

/** 账号集合的上限：防御性封顶，避免状态无界增长。 */
const HIDDEN_ACCOUNTS_CAP = 2000;

const STATE_KEY = "runtime";

export function todayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function normalizeStaleMisses(raw: unknown): Record<string, number> {
  const source = asRecord(raw);
  const result: Record<string, number> = {};
  for (const [id, value] of Object.entries(source)) {
    if (id.length === 0) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
      continue;
    }
    result[id] = value;
  }
  return result;
}

function normalizeListVersions(
  raw: unknown,
): RuntimeState["listVersions"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const result: Record<string, { version: number; lastSyncAt: number; entries: number }> =
    {};
  for (const [listId, value] of Object.entries(source)) {
    const row = asRecord(value);
    if (listId.length === 0) continue;
    if (
      typeof row.version !== "number" || !Number.isSafeInteger(row.version) ||
      typeof row.lastSyncAt !== "number" || !Number.isFinite(row.lastSyncAt) ||
      typeof row.entries !== "number" || !Number.isSafeInteger(row.entries)
    ) {
      continue;
    }
    result[listId] = {
      version: row.version,
      lastSyncAt: row.lastSyncAt,
      entries: row.entries,
    };
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export async function loadState(): Promise<RuntimeState> {
  const stored = await browser.storage.local.get(STATE_KEY);
  const raw = asRecord(stored[STATE_KEY]);
  const day = todayKey();
  const rawCounters = asRecord(raw.counters);
  const counters = rawCounters.day === day
    ? {
      day,
      hiddenAccounts: (Array.isArray(rawCounters.hiddenAccounts)
        ? rawCounters.hiddenAccounts
        : []).map(String),
    }
    : { day, hiddenAccounts: [] };
  const state: RuntimeState = {
    reasonHistory: normalizeReasonHistory(raw.reasonHistory),
    lastSyncAt: typeof raw.lastSyncAt === "number" &&
        Number.isFinite(raw.lastSyncAt) && raw.lastSyncAt >= 0
      ? raw.lastSyncAt
      : 0,
    staleMisses: normalizeStaleMisses(raw.staleMisses),
    counters,
  };
  if (typeof raw.lastSyncError === "string") state.lastSyncError = raw.lastSyncError;
  if (typeof raw.accountBanned === "boolean") {
    state.accountBanned = raw.accountBanned;
  }
  const listVersions = normalizeListVersions(raw.listVersions);
  if (listVersions) state.listVersions = listVersions;
  return state;
}

export async function saveState(state: RuntimeState): Promise<void> {
  await browser.storage.local.set({ [STATE_KEY]: state });
}

/** 串行化对运行期状态的读改写，避免并发写入互相覆盖。 */
export function mutateState(
  mutate: (state: RuntimeState) => Partial<RuntimeState>,
): Promise<RuntimeState> {
  return withLock("xlear:state", async () => {
    const current = await loadState();
    const next: RuntimeState = { ...current, ...mutate(current) };
    await saveState(next);
    return next;
  });
}

/** 账号密钥存放位置。与配置分开，便于导出时单独处理。 */
const KEY_STORAGE = "accountKey";

export async function loadAccountKey(): Promise<string | null> {
  const stored = await browser.storage.local.get(KEY_STORAGE);
  const value = stored[KEY_STORAGE];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export async function saveAccountKey(key: string): Promise<void> {
  await browser.storage.local.set({ [KEY_STORAGE]: key });
}

export async function clearAccountKey(): Promise<void> {
  await browser.storage.local.remove(KEY_STORAGE);
}

/** WebDAV 上次看到/上传的 ETag；没有时返回 null。 */
const WEBDAV_ETAG_KEY = "webdavEtag";

export async function loadWebdavEtag(): Promise<string | null> {
  const stored = await browser.storage.local.get(WEBDAV_ETAG_KEY);
  const value = stored[WEBDAV_ETAG_KEY];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export async function saveWebdavEtag(etag: string | null): Promise<void> {
  if (etag === null) {
    await browser.storage.local.remove(WEBDAV_ETAG_KEY);
    return;
  }
  await browser.storage.local.set({ [WEBDAV_ETAG_KEY]: etag });
}

/** 记录今天隐藏了哪些账号（内容脚本按批上报，同账号重复出现只算一次）。 */
export async function bumpHidden(userIds: readonly string[]): Promise<void> {
  if (userIds.length === 0) return;
  await mutateState((state) => {
    const day = todayKey();
    const current = state.counters.day === day ? state.counters.hiddenAccounts : [];
    const merged = [...new Set([...current, ...userIds])].slice(
      -HIDDEN_ACCOUNTS_CAP,
    );
    return { counters: { day, hiddenAccounts: merged } };
  });
}
