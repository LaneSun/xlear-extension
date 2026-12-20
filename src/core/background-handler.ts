/**
 * 后台安全网关与生命周期逻辑。
 *
 * 这里放可脱离浏览器入口测试的核心逻辑：发送方分类与授权、输入校验、
 * 内容脚本/界面的消息处理、本地列表与订阅的原子修改、目录缓存、定时告警、
 * 迁移、同步与清空。`entrypoints/background.ts` 只做 WXT 监听器注册。
 */
import { browser } from "wxt/browser";
import { X_MATCHES } from "../x/selectors.ts";
import type { ListSummary, ReportSubmitResult } from "../../contract/types.ts";
import type { Locale } from "../../contract/i18n/index.ts";
import { applyLocale, t } from "../i18n.ts";
import { fetchLists, submitCandidate } from "./api.ts";
import {
  bumpHidden,
  loadAccountKey,
  loadConfig,
  loadState,
  mutateConfig,
  mutateState,
  patchConfig,
  saveState,
  saveWebdavEtag,
  todayKey,
} from "./config.ts";
import type { ExtensionConfig, LocalList } from "./settings.ts";
import { normalizeReasonHistory, rememberReasonSelection } from "./reason-history.ts";
import { resolveLocale } from "./locale.ts";
import {
  CONTENT_MESSAGE_TYPES,
  type AllowListResponse,
  type ConfigResponse,
  type ContentBootstrapResponse,
  type ContentMessage,
  type DiagnoseCheck,
  type DiagnoseResponse,
  type ExtensionMessage,
  type ListsResponse,
  type LocalEntriesListResponse,
  type LocalListResponse,
  type LocalListRow,
  type MatchByScreenNamesResponse,
  type MatchResponse,
  type OutboxListResponse,
  type PendingOverridesListResponse,
  type StatusResponse,
  type SubmitBlockRequest,
  type SubmitResponse,
  type WebdavResultResponse,
} from "./messaging.ts";
import {
  enqueueAdoptedReports,
  flushOutbox as flushReportOutbox,
  outboxSize,
  submitBlockReport,
} from "./reports.ts";
import {
  addLocalListEntries,
  addPendingOverrides,
  allowUser,
  clearAllData,
  countLocalListEntriesByList,
  countPendingOverrides,
  countSubscribedEntries,
  disallowUser,
  listAllowed,
  listLocalListEntries,
  listPendingOverrides,
  listReportQueue,
  matchByScreenNames,
  matchUsers,
  moveLocalListToPending,
  prunePendingCoveredByOnline,
  removeLocalListAllEntries,
  removeLocalListEntry,
  migrateLegacyData,
  removePendingOverride,
  removePendingOverridesForUser,
  type OutboxRecord,
} from "./storage.ts";
import { syncAll } from "./sync.ts";
import { withMaintenanceLock } from "./locks.ts";
import { invalidateKeyCheck } from "./account.ts";
import { hasRequiredOrigins } from "./permissions.ts";
import { SubmissionDisabledError } from "./submission.ts";
import {
  exportToFile,
  importFromFile,
  pullFromWebdav,
  pushToWebdav,
  testWebdav,
} from "../sync/webdav.ts";

export const SYNC_ALARM = "xlear-sync";
export const OUTBOX_ALARM = "xlear-outbox";
const SYNC_PERIOD_MINUTES = 24 * 60;

export const ALLOWED_X_HOSTS = new Set([
  "x.com",
  "mobile.x.com",
  "m.x.com",
  "twitter.com",
  "mobile.twitter.com",
  "m.twitter.com",
]);

export const NUMERIC_ID_RE = /^\d{1,30}$/;
export const SCREEN_NAME_RE = /^[A-Za-z0-9_]{1,50}$/;
export const MAX_BATCH_IDS = 500;

interface CachedCatalog {
  at: number;
  locale: Locale;
  lists: ListSummary[];
}
let listsCache: CachedCatalog | null = null;
let legacyMigrated = false;
let legacyMigrationPromise: Promise<void> | null = null;

/** 仅供测试：清空服务 worker 生命周期内的缓存。 */
export function resetBackgroundCachesForTest(): void {
  listsCache = null;
  legacyMigrated = false;
  legacyMigrationPromise = null;
}

/* ------------------------------ 发送方分类 ------------------------------ */

export interface SenderInfo {
  id?: string;
  url?: string;
  origin?: string;
  frameId?: number;
  tab?: { id?: number; url?: string };
}

export type SenderKind = "extension" | "content" | "denied";

function isAllowedXUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  return parsed.protocol === "https:" &&
    ALLOWED_X_HOSTS.has(parsed.hostname.toLowerCase());
}

export function classifySender(sender: SenderInfo | null | undefined): SenderKind {
  if (!sender) return "denied";
  if (sender.id !== browser.runtime.id) return "denied";
  if (sender.frameId !== undefined && sender.frameId !== 0) return "denied";
  const runtime = browser.runtime as typeof browser.runtime & {
    getURL(path: string): string;
  };
  const extBase = runtime.getURL("");
  // 非特殊协议（moz-extension:）下 new URL(...).origin 是 "null"，只能自己去掉尾斜杠。
  const extOrigin = extBase.replace(/\/+$/, "");
  if (
    typeof sender.url === "string" && sender.url.startsWith(extBase) &&
    (sender.origin === undefined || sender.origin === "null" ||
      sender.origin === extOrigin)
  ) {
    return "extension";
  }
  if (
    sender.tab !== undefined && typeof sender.url === "string" &&
    isAllowedXUrl(sender.url)
  ) {
    return "content";
  }
  return "denied";
}

/* ------------------------------- 输入校验 ------------------------------- */

export function sanitizeScreenName(raw?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replace(/^@+/, "");
  return SCREEN_NAME_RE.test(trimmed) ? trimmed : undefined;
}

export function isValidTweetUrl(raw: string, tweetId: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (!ALLOWED_X_HOSTS.has(parsed.hostname.toLowerCase())) return false;
  const match = parsed.pathname.match(
    /^\/(?:[^/]+\/status|i\/web\/status)\/(\d{1,30})(?:\/.*)?$/,
  );
  return match !== null && match[1] === tweetId;
}

function requireArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`Invalid ${label}`);
  return value;
}

function validNumericIds(value: unknown, label: string): string[] {
  return requireArray(value, label)
    .filter((id): id is string =>
      typeof id === "string" && NUMERIC_ID_RE.test(id)
    )
    .slice(0, MAX_BATCH_IDS);
}

function validateLocalListFields(
  nameRaw: string,
  reasonRaw: string,
): { name: string; reason: string } {
  const name = typeof nameRaw === "string" ? nameRaw.trim() : "";
  const reason = typeof reasonRaw === "string" ? reasonRaw.trim() : "";
  if (name.length === 0 || reason.length === 0) {
    throw new Error(t("ext.localList.required"));
  }
  if (name.length > 60 || reason.length > 300) {
    throw new Error(t("ext.localList.tooLong"));
  }
  return { name, reason };
}

/* ---------------------------- 目录缓存与列表 ---------------------------- */

function localRows(
  config: ExtensionConfig,
  counts: Map<string, number>,
): LocalListRow[] {
  return config.localLists.map((list) => ({
    id: list.id,
    name: list.name,
    reason: list.reason,
    entries: counts.get(list.id) ?? 0,
    enabled: list.enabled,
  }));
}

/** 列表目录缓存半小时，理由弹窗要用。始终以具体语言缓存，绝不让 auto 进缓存。 */
export async function getLists(
  force = false,
  resolvedLocale?: Locale,
): Promise<ListSummary[]> {
  const config = await loadConfig();
  const resolved = resolvedLocale ?? applyLocale(config.locale);
  if (!listsCache) {
    const stored = (await browser.storage.local.get("catalog")).catalog as
      | CachedCatalog
      | undefined;
    if (
      stored?.locale === resolved && Array.isArray(stored.lists) &&
      typeof stored.at === "number"
    ) {
      listsCache = { at: stored.at, locale: stored.locale, lists: stored.lists };
    }
  }
  if (listsCache?.locale !== resolved) listsCache = null;
  if (!force && listsCache && Date.now() - listsCache.at < 30 * 60_000) {
    return listsCache.lists;
  }
  const response = await fetchLists(resolved);
  listsCache = { at: Date.now(), locale: resolved, lists: response.lists };
  await browser.storage.local.set({ catalog: listsCache });
  return response.lists;
}

async function clearCatalogCache(): Promise<void> {
  listsCache = null;
  await browser.storage.local.remove("catalog");
}

/* ----------------------------- 生命周期与告警 ----------------------------- */

export async function applySyncAlarm(hasSubscriptions: boolean): Promise<void> {
  if (hasSubscriptions) {
    if (!await browser.alarms.get(SYNC_ALARM)) {
      await browser.alarms.create(SYNC_ALARM, {
        periodInMinutes: SYNC_PERIOD_MINUTES,
        delayInMinutes: 1,
      });
    }
  } else {
    await browser.alarms.clear(SYNC_ALARM);
  }
}

export async function scheduleAlarms(): Promise<void> {
  const config = await loadConfig();
  // 定时同步在后台自行发起，语言要先对齐配置（界面开关不会唤醒这段代码）。
  applyLocale(config.locale);
  await applySyncAlarm(config.subscriptions.length > 0);
  if (!await browser.alarms.get(OUTBOX_ALARM)) {
    await browser.alarms.create(OUTBOX_ALARM, {
      periodInMinutes: 15,
      delayInMinutes: 2,
    });
  }
}

export function ensureLegacyMigrated(): Promise<void> {
  if (legacyMigrated) return Promise.resolve();
  if (!legacyMigrationPromise) {
    legacyMigrationPromise = (async () => {
      const config = await loadConfig();
      const state = await loadState();
      await migrateLegacyData(
        new Set(config.localLists.map((list) => list.id)),
        state.listVersions,
      );
      if (state.listVersions !== undefined) {
        await mutateState(() => ({ listVersions: undefined }));
      }
      legacyMigrated = true;
    })().finally(() => {
      legacyMigrationPromise = null;
    });
  }
  return legacyMigrationPromise;
}

export async function bootBackground(): Promise<void> {
  // 订阅不变量只在读取时归一化：启动时把它写回一次，免得旧形态一直躺在存储里。
  type Stored = { subscriptions?: unknown; localLists?: unknown };
  const stored = (await browser.storage.local.get("config")).config as
    | Stored
    | undefined;
  const rawLocalLists = Array.isArray(stored?.localLists)
    ? stored!.localLists
    : [];
  const localIds = new Set(
    rawLocalLists
      .filter((item): item is { id: string } =>
        Boolean(item) && typeof item === "object" &&
        typeof (item as { id?: unknown }).id === "string"
      )
      .map((item) => item.id),
  );
  const rawSubscriptions = Array.isArray(stored?.subscriptions)
    ? stored!.subscriptions
    : [];
  const leaked = rawSubscriptions.some((id) =>
    typeof id === "string" && localIds.has(id)
  );
  if (leaked) {
    await mutateConfig((current) => ({ subscriptions: current.subscriptions }));
    console.info("[xlear] 已修正存储里混入订阅的本地列表 id");
  }
  await ensureLegacyMigrated();
  await scheduleAlarms();
}

/** 让已打开的 X 标签页立刻按新的本地状态重算隐藏（并行广播，单个失败不阻塞其余）。 */
export async function notifyXTabs(clear: boolean | "clear" = false): Promise<void> {
  try {
    const tabs = await browser.tabs.query({ url: X_MATCHES });
    const message = { type: "refresh", ...(clear ? { clear: true } : {}) };
    const tasks: Promise<unknown>[] = [];
    for (const tab of tabs) {
      const id = tab.id;
      if (id === undefined) continue;
      tasks.push((async () => {
        await browser.tabs.sendMessage(id, message);
      })());
    }
    await Promise.allSettled(tasks);
  } catch {
    // 没有打开的标签页是正常情况。
  }
}

/* ------------------------------ 原子修改与同步 ------------------------------ */

export async function toggleSubscription(
  listId: string,
  subscribed: boolean,
): Promise<ConfigResponse> {
  if (typeof listId !== "string" || listId.length === 0) {
    throw new Error("Invalid list id");
  }
  const next = await mutateConfig((current) => {
    const localIds = new Set(current.localLists.map((list) => list.id));
    if (localIds.has(listId)) return { subscriptions: current.subscriptions };
    if (subscribed) {
      if (current.subscriptions.includes(listId)) {
        return { subscriptions: current.subscriptions };
      }
      return { subscriptions: [...current.subscriptions, listId] };
    }
    return {
      subscriptions: current.subscriptions.filter((id) => id !== listId),
    };
  });
  await applySyncAlarm(next.subscriptions.length > 0);
  await notifyXTabs();
  return { config: next };
}

export async function createLocalList(
  nameRaw: string,
  reasonRaw: string,
): Promise<LocalListResponse> {
  const config = await loadConfig();
  const resolved = applyLocale(config.locale);
  const { name, reason } = validateLocalListFields(nameRaw, reasonRaw);
  // 列表在本地诞生：只落盘，**不进订阅** —— 订阅的语义是"要从服务器同步的列表"，
  // 而它此刻在服务器上并不存在。它在本地可用靠的是本地条目与匹配，不需要网络。
  const list: LocalList = {
    id: crypto.randomUUID(),
    name,
    reason,
    enabled: true,
    createdAt: Date.now(),
  };
  await mutateConfig((current) => ({ localLists: [...current.localLists, list] }));
  // 名单的名称与理由交一份给服务端留档（纯收集）；关闭「在线提交」时这一步会被拒绝，
  // 本地创建与使用照常，其余失败只进控制台。
  void submitCandidate({
    id: list.id,
    name: list.name,
    reason: list.reason,
    locale: resolved,
  }, resolved).catch((error) => {
    if (error instanceof SubmissionDisabledError) return;
    console.warn("[xlear] 自建列表留档失败", error);
  });
  await notifyXTabs();
  return { id: list.id };
}

export async function renameLocalList(
  id: string,
  nameRaw: string,
  reasonRaw: string,
): Promise<{ ok: boolean }> {
  const config = await loadConfig();
  applyLocale(config.locale);
  const { name, reason } = validateLocalListFields(nameRaw, reasonRaw);
  let found = false;
  await mutateConfig((current) => {
    found = current.localLists.some((list) => list.id === id);
    if (!found) return {};
    return {
      localLists: current.localLists.map((list) =>
        list.id === id ? { ...list, name, reason } : list
      ),
    };
  });
  if (!found) throw new Error(t("ext.localList.missing"));
  // 卡片上显示的就是列表名，改名之后已经打开的 X 标签页也要跟着换。
  await notifyXTabs();
  return { ok: true };
}

export async function setLocalListEnabled(
  id: string,
  enabled: boolean,
): Promise<{ ok: boolean }> {
  let found = false;
  await mutateConfig((current) => {
    found = current.localLists.some((list) => list.id === id);
    if (!found) return {};
    return {
      localLists: current.localLists.map((list) =>
        list.id === id ? { ...list, enabled } : list
      ),
    };
  });
  if (!found) return { ok: false };
  // 生效与否直接改变"哪些帖子该隐藏"和屏蔽弹窗里的可选项，打开的 X 标签页要立刻重算。
  await notifyXTabs();
  return { ok: true };
}

export async function deleteLocalList(id: string): Promise<{ ok: boolean }> {
  const config = await loadConfig();
  if (!config.localLists.some((list) => list.id === id)) {
    return { ok: false };
  }
  await removeLocalListAllEntries(id);
  await mutateConfig((current) => ({
    localLists: current.localLists.filter((list) => list.id !== id),
    subscriptions: current.subscriptions.filter((item) => item !== id),
  }));
  await notifyXTabs();
  return { ok: true };
}

export async function adoptOnlineLocalLists(
  catalog: ListSummary[],
): Promise<number> {
  const online = new Set(catalog.map((list) => list.id));
  let adopted: LocalList[] = [];
  await mutateConfig((config) => {
    adopted = config.localLists.filter((list) => online.has(list.id));
    return {
      localLists: config.localLists.filter((list) => !online.has(list.id)),
      subscriptions: [
        ...new Set([
          ...config.subscriptions,
          ...adopted.filter((list) => list.enabled).map((list) => list.id),
        ]),
      ],
    };
  });
  await applySyncAlarm((await loadConfig()).subscriptions.length > 0);
  const reports: OutboxRecord[] = [];
  // 条目全部转为待复核覆盖；只有原本启用的列表才订阅并上传证据。
  for (const list of adopted) {
    const moved = await moveLocalListToPending(list.id);
    if (list.enabled !== true) continue;
    for (const entry of moved) {
      const tweetId = entry.evidence?.tweetId;
      if (!tweetId) continue;
      reports.push({
        userId: entry.userId,
        ...(entry.screenName !== undefined
          ? { screenName: entry.screenName }
          : {}),
        listId: list.id,
        tweetId,
        ...(entry.evidence?.tweetUrl !== undefined
          ? { tweetUrl: entry.evidence.tweetUrl }
          : {}),
        createdAt: entry.addedAt,
        attempts: 0,
      });
    }
  }
  return await enqueueAdoptedReports(reports);
}

export async function runSync(
  force = false,
): Promise<{ lists: number; entries: number; errors: string[] }> {
  await ensureLegacyMigrated();
  const resolved = applyLocale((await loadConfig()).locale);
  // 每次同步都刷新目录；force 只表示是否强制重拉条目全量。
  const catalog = await getLists(true, resolved);
  const queued = await adoptOnlineLocalLists(catalog);
  const result = await syncAll({ force, catalog });
  const latest = await loadConfig();
  await applySyncAlarm(latest.subscriptions.length > 0);
  // 失败细节只进控制台：界面上只报"有几个列表没同步上"，不把服务器的原文摆给用户。
  if (result.errors.length > 0) {
    console.warn("[xlear] 同步失败详情：", ...result.errors);
  }
  // 在线条目接管之后，待复核覆盖里对应的那些条目退场。
  const takenOver = await prunePendingCoveredByOnline(
    new Set(latest.subscriptions),
  );
  if (takenOver > 0) {
    console.info(`[xlear] ${takenOver} 条待复核覆盖已由在线条目接管`);
  }
  await notifyXTabs();
  if (queued > 0) {
    await flushReportOutbox(resolved).catch((error) =>
      console.warn("[xlear] 采纳条目留待重试", error)
    );
  }
  return {
    lists: result.lists,
    entries: result.totalEntries,
    errors: result.errors,
  };
}

export async function runOutboxFlush(): Promise<ReportSubmitResult[]> {
  try {
    const resolved = applyLocale((await loadConfig()).locale);
    return await flushReportOutbox(resolved);
  } catch (error) {
    console.warn("[xlear] 定时提交重试失败", error);
    return [];
  }
}

/* ------------------------------ 状态与诊断 ------------------------------ */

export async function buildStatus(): Promise<StatusResponse> {
  await ensureLegacyMigrated();
  const config = await loadConfig();
  const state = await loadState();
  const [entries, pendingOverrides, localCounts, key, outbox] = await Promise
    .all([
      countSubscribedEntries(config.subscriptions),
      countPendingOverrides(),
      countLocalListEntriesByList(),
      loadAccountKey(),
      outboxSize(),
    ]);
  const localEntries = config.localLists.reduce(
    (total, list) => total + (localCounts.get(list.id) ?? 0),
    0,
  );
  const activeListCount = config.subscriptions.length +
    config.localLists.filter((list) => list.enabled).length;
  return {
    enabled: config.enabled,
    onlineSubmission: config.onlineSubmission,
    lastSyncAt: state.lastSyncAt,
    lastSyncError: state.lastSyncError,
    entries,
    pendingOverrides,
    localEntries,
    activeListCount,
    counters: state.counters,
    outbox,
    hasAccount: key !== null,
    accountBanned: state.accountBanned === true,
  };
}

const NON_TIMELINE_PATH_RE = /^\/(settings|messages|i\/flow|login|logout)(?:\/|$)/;

function isTimelineUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    return !NON_TIMELINE_PATH_RE.test(new URL(raw).pathname);
  } catch {
    return false;
  }
}

/** 在打开的 X 标签页里跑一次选择器自检，并先检查域名权限。 */
export async function diagnose(): Promise<DiagnoseResponse> {
  applyLocale((await loadConfig()).locale);
  const permsOk = await hasRequiredOrigins();
  const permissionCheck: DiagnoseCheck = {
    name: t("ext.diagnostics.permissions"),
    ok: permsOk,
    detail: permsOk
      ? t("ext.diagnostics.permissionsOk")
      : t("ext.diagnostics.permissionsMissing"),
  };
  try {
    const tabs = await browser.tabs.query({ url: X_MATCHES });
    const candidates = tabs.filter((candidate) => candidate.id !== undefined);
    const best = candidates.find((tab) =>
      tab.active === true && isTimelineUrl(tab.url)
    ) ??
      candidates.find((tab) => isTimelineUrl(tab.url)) ??
      candidates.find((tab) => tab.active === true) ??
      candidates[0];
    if (!best || best.id === undefined) {
      return {
        url: "",
        checks: [
          permissionCheck,
          {
            name: t("ext.diagnostics.tab"),
            ok: false,
            detail: t("ext.diagnostics.openTab"),
          },
        ],
      };
    }
    const response = await browser.tabs.sendMessage(best.id, {
      type: "xlearDiagnose",
    }) as DiagnoseResponse | undefined;
    if (!response) {
      return {
        url: best.url ?? "",
        checks: [
          permissionCheck,
          {
            name: t("ext.diagnostics.contentScript"),
            ok: false,
            detail: t("ext.diagnostics.noResponse"),
          },
        ],
      };
    }
    return {
      url: response.url || best.url || "",
      checks: [permissionCheck, ...(response.checks ?? [])],
    };
  } catch (error) {
    return {
      url: "",
      checks: [
        permissionCheck,
        {
          name: t("ext.diagnostics.contentScript"),
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}

/* ------------------------------ 内容脚本动作 ------------------------------ */

export async function submitBlock(
  message: SubmitBlockRequest,
): Promise<SubmitResponse> {
  if (
    typeof message.userId !== "string" || !NUMERIC_ID_RE.test(message.userId)
  ) {
    throw new Error("Invalid user id");
  }
  if (
    typeof message.tweetId !== "string" || !NUMERIC_ID_RE.test(message.tweetId)
  ) {
    throw new Error("Invalid tweet id");
  }
  const rawTweetUrl = message.tweetUrl;
  if (rawTweetUrl !== undefined && rawTweetUrl !== "") {
    if (
      typeof rawTweetUrl !== "string" ||
      !isValidTweetUrl(rawTweetUrl, message.tweetId)
    ) {
      throw new Error("Invalid tweet URL");
    }
  }
  const tweetUrl = typeof rawTweetUrl === "string" && rawTweetUrl.length > 0
    ? rawTweetUrl
    : undefined;
  const requested = requireArray(message.listIds, "list ids");
  const config = await loadConfig();
  const resolved = applyLocale(config.locale);
  const screenName = sanitizeScreenName(message.screenName);
  const availableIds = new Set([
    ...config.subscriptions,
    ...config.localLists.filter((list) => list.enabled).map((list) => list.id),
  ]);
  const validIds = [
    ...new Set(
      requested.filter((id): id is string =>
        typeof id === "string" && availableIds.has(id)
      ),
    ),
  ];
  if (validIds.length > 0) {
    // 此消息只在用户确认屏蔽后发出；离线提交也应记住本次选择。
    await mutateState((state) => ({
      reasonHistory: rememberReasonSelection(state.reasonHistory, validIds),
    }));
    // 主动屏蔽覆盖之前「不再隐藏」的选择。
    await disallowUser(message.userId);
  }
  const enabledLocalIds = new Set(
    config.localLists.filter((list) => list.enabled).map((list) => list.id),
  );
  const subscribedIds = new Set(config.subscriptions);
  const localTargets = validIds.filter((id) => enabledLocalIds.has(id));
  const remoteTargets = validIds.filter((id) =>
    subscribedIds.has(id) && !enabledLocalIds.has(id)
  );
  const now = Date.now();
  const evidence = {
    tweetId: message.tweetId,
    ...(tweetUrl !== undefined ? { tweetUrl } : {}),
  };
  if (localTargets.length > 0) {
    await addLocalListEntries(
      localTargets.map((listId) => ({
        listId,
        userId: message.userId,
        ...(screenName !== undefined ? { screenName } : {}),
        addedAt: now,
        evidence,
      })),
    );
  }
  if (remoteTargets.length > 0) {
    await addPendingOverrides(
      remoteTargets.map((listId) => ({
        listId,
        userId: message.userId,
        ...(screenName !== undefined ? { screenName } : {}),
        addedAt: now,
        evidence,
      })),
    );
  }
  await notifyXTabs();
  if (remoteTargets.length > 0) {
    const outcome = await submitBlockReport(
      { userId: message.userId, ...(screenName !== undefined ? { screenName } : {}) },
      remoteTargets,
      { id: message.tweetId, ...(tweetUrl !== undefined ? { url: tweetUrl } : {}) },
      resolved,
    );
    return {
      ...outcome,
      localCount: localTargets.length,
      pendingCount: remoteTargets.length,
    };
  }
  return {
    localCount: localTargets.length,
    pendingCount: 0,
    results: [],
    submitted: false,
  };
}

/* ------------------------------- 清空与导入 ------------------------------- */

export async function clearAll(): Promise<{ ok: true }> {
  await withMaintenanceLock(async () => {
    // 这里已经持有 sync/outbox/config/state 四把锁：只能直接写存储，
    // 不能再调用 mutateState / mutateConfig / withSyncLock / outboxSize。
    await clearAllData();
    await clearCatalogCache();
    await saveWebdavEtag(null);
    invalidateKeyCheck();
    await saveState({
      reasonHistory: normalizeReasonHistory(undefined),
      lastSyncAt: 0,
      lastSyncError: undefined,
      counters: { day: todayKey(), hiddenAccounts: [] },
      staleMisses: {},
      accountBanned: false,
    });
  });
  await notifyXTabs("clear");
  return { ok: true };
}

async function afterImport(): Promise<void> {
  await clearCatalogCache();
  const config = await loadConfig();
  applyLocale(config.locale);
  await applySyncAlarm(config.subscriptions.length > 0);
  await notifyXTabs();
}

/* ------------------------------- 消息网关 ------------------------------- */

export async function handleBackgroundMessage(
  rawMessage: unknown,
  sender?: SenderInfo | null,
): Promise<unknown> {
  if (
    !rawMessage || typeof rawMessage !== "object" || Array.isArray(rawMessage) ||
    typeof (rawMessage as { type?: unknown }).type !== "string"
  ) {
    throw new Error("Invalid message");
  }
  const message = rawMessage as ExtensionMessage;
  const senderKind = classifySender(sender);
  if (senderKind === "denied") throw new Error("Unauthorized sender");
  if (
    senderKind === "content" &&
    !CONTENT_MESSAGE_TYPES.has(message.type as ContentMessage["type"])
  ) {
    throw new Error("Forbidden message for content script");
  }
  await ensureLegacyMigrated();
  const config = await loadConfig();
  // 后台返回给界面的错误与跳过原因都要用当前语言，先对齐语言再处理消息。
  const resolved = applyLocale(config.locale);
  switch (message.type) {
    case "contentBootstrap": {
      const counts = await countLocalListEntriesByList();
      const response: ContentBootstrapResponse = {
        enabled: config.enabled,
        onlineSubmission: config.onlineSubmission,
        locale: config.locale,
        resolvedLocale: resolved,
        subscriptions: config.subscriptions,
        local: localRows(config, counts),
      };
      return response;
    }
    case "match": {
      const userIds = validNumericIds(message.userIds, "user ids");
      // 总开关在后台生效：关掉时一律返回"没有命中"，内容脚本据此不隐藏任何帖子。
      // 停用的本地列表同样不参与判定：条目还在，只是现在不算数。
      const active = new Set([
        ...config.subscriptions,
        ...config.localLists.filter((list) => list.enabled).map((list) =>
          list.id
        ),
      ]);
      const matches = config.enabled
        ? await matchUsers(userIds, active)
        : new Map<string, { lists: string[] }>();
      const response: MatchResponse = {
        matches: [...matches.entries()].map(([userId, info]) => ({
          userId,
          lists: info.lists,
        })),
      };
      return response;
    }
    case "matchByScreenNames": {
      const raw = requireArray(message.handles, "handles");
      const handles = raw
        .filter((value): value is string => typeof value === "string")
        .map((value) => sanitizeScreenName(value))
        .filter((value): value is string => value !== undefined)
        .slice(0, MAX_BATCH_IDS);
      const active = new Set([
        ...config.subscriptions,
        ...config.localLists.filter((list) => list.enabled).map((list) =>
          list.id
        ),
      ]);
      const matches = config.enabled
        ? await matchByScreenNames(handles, active)
        : new Map<string, { lists: string[]; userId?: string }>();
      const response: MatchByScreenNamesResponse = {
        matches: [...matches.entries()].map(([handle, info]) => ({
          handle,
          lists: info.lists,
          ...(info.userId !== undefined ? { userId: info.userId } : {}),
        })),
      };
      return response;
    }
    case "lists": {
      const force = senderKind === "content" ? false : Boolean(message.force);
      let lists: ListSummary[];
      let catalogError: string | undefined;
      try {
        lists = await getLists(force, resolved);
      } catch (error) {
        lists = listsCache?.lists ?? [];
        catalogError = error instanceof Error ? error.message : String(error);
      }
      const counts = await countLocalListEntriesByList();
      const response: ListsResponse = {
        enabled: config.enabled,
        onlineSubmission: config.onlineSubmission,
        catalogError,
        lists,
        local: localRows(config, counts),
        subscriptions: config.subscriptions,
        locale: config.locale,
        resolvedLocale: resolved,
      };
      return response;
    }
    case "reasonHistory":
      return { history: (await loadState()).reasonHistory };
    case "submitBlock":
      return await submitBlock(message);
    case "allow": {
      if (
        typeof message.userId !== "string" ||
        !NUMERIC_ID_RE.test(message.userId)
      ) {
        throw new Error("Invalid user id");
      }
      await allowUser(message.userId, sanitizeScreenName(message.screenName));
      await notifyXTabs();
      return { ok: true as const };
    }
    case "countHidden": {
      const userIds = validNumericIds(message.userIds, "user ids");
      await bumpHidden(userIds);
      return { ok: true as const };
    }
    case "status":
      return await buildStatus();
    case "getConfig": {
      const response: ConfigResponse = { config };
      return response;
    }
    case "updateConfig": {
      if (
        !message.patch || typeof message.patch !== "object" ||
        Array.isArray(message.patch)
      ) {
        throw new Error("Invalid config patch");
      }
      const next = await patchConfig(message.patch);
      // 列表名与理由是按请求语言取的，语言一变缓存切底作废，否则屏蔽弹窗会混语言。
      if (resolveLocale(next.locale) !== resolveLocale(config.locale)) {
        await clearCatalogCache();
      }
      applyLocale(next.locale);
      await applySyncAlarm(next.subscriptions.length > 0);
      // 已打开的 X 标签页要立刻换语言/换订阅，不必等下一次同步或刷新页面。
      await notifyXTabs();
      const response: ConfigResponse = { config: next };
      return response;
    }
    case "toggleSubscription":
      return await toggleSubscription(message.listId, message.subscribed);
    case "syncNow":
      return await runSync(message.force);
    case "diagnose":
      return await diagnose();
    case "flushOutbox":
      return { results: await flushReportOutbox(resolved) };
    case "createLocalList":
      return await createLocalList(message.name, message.reason);
    case "renameLocalList":
      return await renameLocalList(message.id, message.name, message.reason);
    case "setLocalListEnabled":
      return await setLocalListEnabled(message.id, message.enabled);
    case "deleteLocalList":
      return await deleteLocalList(message.id);
    case "localEntriesList": {
      if (
        message.listId !== undefined && typeof message.listId !== "string"
      ) {
        throw new Error("Invalid list id");
      }
      const response: LocalEntriesListResponse = {
        entries: await listLocalListEntries(message.listId),
      };
      return response;
    }
    case "removeLocalEntry": {
      if (
        typeof message.listId !== "string" ||
        typeof message.userId !== "string"
      ) {
        throw new Error("Invalid local entry");
      }
      await removeLocalListEntry(message.listId, message.userId);
      await notifyXTabs();
      return { ok: true as const };
    }
    case "pendingOverridesList": {
      const response: PendingOverridesListResponse = {
        pending: await listPendingOverrides(),
      };
      return response;
    }
    case "dropPendingOverride": {
      if (typeof message.userId !== "string") {
        throw new Error("Invalid user id");
      }
      if (message.listId) {
        await removePendingOverride(message.listId, message.userId);
      } else {
        await removePendingOverridesForUser(message.userId);
      }
      await notifyXTabs();
      return { ok: true as const };
    }
    case "allowList": {
      const response: AllowListResponse = { allowed: await listAllowed() };
      return response;
    }
    case "unallow": {
      if (typeof message.userId !== "string") {
        throw new Error("Invalid user id");
      }
      await disallowUser(message.userId);
      await notifyXTabs();
      return { ok: true as const };
    }
    case "outboxList": {
      const response: OutboxListResponse = {
        outbox: await listReportQueue(),
      };
      return response;
    }
    case "webdavTest": {
      const response: WebdavResultResponse = await testWebdav(config);
      return response;
    }
    case "webdavSync": {
      if (message.direction !== "push" && message.direction !== "pull") {
        throw new Error("Invalid sync direction");
      }
      const response: WebdavResultResponse = message.direction === "push"
        ? await pushToWebdav(config, { force: message.force })
        : await pullFromWebdav(config, {
          accountKeyPolicy: message.accountKeyPolicy,
        });
      if (response.ok && message.direction === "pull") await afterImport();
      return response;
    }
    case "exportBackup":
      return { content: await exportToFile(message.passphrase) };
    case "importBackup": {
      const response = await importFromFile(
        message.content,
        message.passphrase,
        { accountKeyPolicy: message.accountKeyPolicy },
      );
      if (response.ok) await afterImport();
      return response;
    }
    case "clearAll":
      return await clearAll();
    default: {
      // 穷尽检查：消息类型有新增时这里会编译不过，避免悄悄落进"成功"分支。
      const unknown: never = message;
      throw new Error(`Unknown message: ${JSON.stringify(unknown)}`);
    }
  }
}
