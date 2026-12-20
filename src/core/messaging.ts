/**
 * 内容脚本 / 界面与后台之间的消息协议（v2）。
 *
 * 请求都由内容脚本或界面发起，后台只做决策与持久化：
 * 匹配、订阅列表、执行许可、提交举报、同步、配置与迁移。
 * 内容脚本只允许发送 `ContentMessage`；界面等扩展页面可发送 `PrivilegedMessage`。
 */
import { browser } from "wxt/browser";
import type { ListSummary, ReportSubmitResult } from "../../contract/types.ts";
import type { Locale } from "../../contract/i18n/index.ts";
import type { ExtensionConfig } from "./settings.ts";
import type { ReasonHistory } from "./reason-history.ts";
import type {
  AllowRecord,
  LocalListEntryRecord,
  OutboxRecord,
  PendingOverrideRecord,
} from "./storage.ts";

/* ------------------------------- 内容脚本 ------------------------------- */

/** 一条本地列表在界面上的行数据。 */
export interface LocalListRow {
  id: string;
  name: string;
  reason: string;
  /** 命中它的账号数（来自本地列表条目）。 */
  entries: number;
  /** 是否生效：停用的列表不隐藏账号，也不出现在屏蔽理由弹窗里。 */
  enabled: boolean;
}

export interface ContentBootstrapRequest {
  type: "contentBootstrap";
}

export interface ContentBootstrapResponse {
  enabled: boolean;
  onlineSubmission: boolean;
  locale: ExtensionConfig["locale"];
  resolvedLocale: Locale;
  subscriptions: string[];
  local: LocalListRow[];
}

export interface MatchRequest {
  type: "match";
  userIds: string[];
}

export interface MatchResponse {
  matches: { userId: string; lists: string[] }[];
}

export interface MatchByScreenNamesRequest {
  type: "matchByScreenNames";
  handles: string[];
}

export interface MatchByScreenNamesResponse {
  matches: { handle: string; lists: string[]; userId?: string }[];
}

export interface ListsRequest {
  type: "lists";
  force?: boolean;
}

export interface ListsResponse {
  enabled: boolean;
  onlineSubmission: boolean;
  /** 在线目录不可用时仍返回本地列表，界面单独提示连接失败。 */
  catalogError?: string;
  /** 服务器上的列表目录；本地列表在 `local` 里，两者不混。 */
  lists: ListSummary[];
  /** 自建列表：与服务器列表是两种东西，单独给出，不混进 `lists` 的语义里。 */
  local: LocalListRow[];
  subscriptions: string[];
  locale: ExtensionConfig["locale"];
  resolvedLocale: Locale;
}

export interface ReasonHistoryRequest {
  type: "reasonHistory";
}

export interface ReasonHistoryResponse {
  history: ReasonHistory;
}

export interface SubmitBlockRequest {
  type: "submitBlock";
  userId: string;
  screenName?: string;
  tweetId: string;
  tweetUrl?: string;
  listIds: string[];
}

export interface SubmitResponse {
  /** 已保存到本地列表的数量；不混入服务端的 accepted/queued 等回执。 */
  localCount: number;
  /** 已写入待复核覆盖的数量（提交到在线列表的那些）。 */
  pendingCount: number;
  results: ReportSubmitResult[];
  /**
   * 面向服务端的那部分有没有真的发出去。
   * 关闭「在线提交」时为 false —— 界面要如实告诉用户"只在本机生效"。
   */
  submitted: boolean;
  error?: string;
}

export interface AllowRequest {
  type: "allow";
  userId: string;
  /** 从卡片上带过来，列表页就能显示 @handle 而不是一串数字。 */
  screenName?: string;
}

export interface CountRequest {
  type: "countHidden";
  /** 本批被隐藏的账号（内容脚本已按账号去重）。 */
  userIds: string[];
}

export type ContentMessage =
  | ContentBootstrapRequest
  | MatchRequest
  | MatchByScreenNamesRequest
  | ListsRequest
  | ReasonHistoryRequest
  | SubmitBlockRequest
  | AllowRequest
  | CountRequest;

export const CONTENT_MESSAGE_TYPES: ReadonlySet<ContentMessage["type"]> =
  new Set<ContentMessage["type"]>([
    "contentBootstrap",
    "match",
    "matchByScreenNames",
    "lists",
    "reasonHistory",
    "submitBlock",
    "allow",
    "countHidden",
  ]);

/* --------------------------------- 界面 --------------------------------- */

export interface StatusRequest {
  type: "status";
}

export interface StatusResponse {
  enabled: boolean;
  /** 是否允许向服务端提交（设置页的「在线提交」开关）。 */
  onlineSubmission: boolean;
  lastSyncAt: number;
  lastSyncError?: string;
  entries: number;
  pendingOverrides: number;
  localEntries: number;
  activeListCount: number;
  counters: { day: string; hiddenAccounts: string[] };
  outbox: number;
  hasAccount: boolean;
  accountBanned: boolean;
}

export interface GetConfigRequest {
  type: "getConfig";
}

export interface ConfigResponse {
  config: ExtensionConfig;
}

export interface UpdateConfigRequest {
  type: "updateConfig";
  patch: Partial<ExtensionConfig>;
}

export interface ToggleSubscriptionRequest {
  type: "toggleSubscription";
  listId: string;
  subscribed: boolean;
}

export interface SyncNowRequest {
  type: "syncNow";
  force?: boolean;
}

export interface SyncNowResponse {
  lists: number;
  entries: number;
  errors: string[];
}

export interface DiagnoseCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface DiagnoseRequest {
  type: "diagnose";
}

export interface DiagnoseResponse {
  url: string;
  checks: DiagnoseCheck[];
}

export interface FlushOutboxRequest {
  type: "flushOutbox";
}

export interface CreateLocalListRequest {
  type: "createLocalList";
  name: string;
  reason: string;
}

export interface LocalListResponse {
  id: string;
}

export interface RenameLocalListRequest {
  type: "renameLocalList";
  id: string;
  name: string;
  reason: string;
}

/** 勾选 / 取消勾选一条本地列表（与订阅列表的勾选是同一个动作）。 */
export interface SetLocalListEnabledRequest {
  type: "setLocalListEnabled";
  id: string;
  enabled: boolean;
}

export interface DeleteLocalListRequest {
  type: "deleteLocalList";
  id: string;
}

export interface LocalEntriesListRequest {
  type: "localEntriesList";
  listId?: string;
}

export interface LocalEntriesListResponse {
  entries: LocalListEntryRecord[];
}

export interface RemoveLocalEntryRequest {
  type: "removeLocalEntry";
  listId: string;
  userId: string;
}

export interface PendingOverridesListRequest {
  type: "pendingOverridesList";
}

export interface PendingOverridesListResponse {
  pending: PendingOverrideRecord[];
}

export interface DropPendingOverrideRequest {
  type: "dropPendingOverride";
  userId: string;
  /** 只摘掉这一个列表的覆盖；不给就是整条删掉（「本地覆盖」页的移除）。 */
  listId?: string;
}

export interface AllowListRequest {
  type: "allowList";
}

export interface AllowListResponse {
  allowed: AllowRecord[];
}

export interface UnallowRequest {
  type: "unallow";
  userId: string;
}

export interface OutboxListRequest {
  type: "outboxList";
}

export interface OutboxListResponse {
  outbox: OutboxRecord[];
}

export interface WebdavTestRequest {
  type: "webdavTest";
}

export interface WebdavSyncRequest {
  type: "webdavSync";
  direction: "push" | "pull";
  force?: boolean;
  accountKeyPolicy?: "keepLocal" | "useBackup";
}

export interface WebdavResultResponse {
  ok: boolean;
  message: string;
  conflict?: boolean;
  accountKeyConflict?: boolean;
}

export interface ExportBackupRequest {
  type: "exportBackup";
  passphrase: string;
}

export interface ImportBackupRequest {
  type: "importBackup";
  content: string;
  passphrase: string;
  accountKeyPolicy?: "keepLocal" | "useBackup";
}

export interface ClearAllRequest {
  type: "clearAll";
}

export type PrivilegedMessage =
  | StatusRequest
  | GetConfigRequest
  | UpdateConfigRequest
  | ToggleSubscriptionRequest
  | SyncNowRequest
  | DiagnoseRequest
  | FlushOutboxRequest
  | CreateLocalListRequest
  | RenameLocalListRequest
  | SetLocalListEnabledRequest
  | DeleteLocalListRequest
  | LocalEntriesListRequest
  | RemoveLocalEntryRequest
  | PendingOverridesListRequest
  | DropPendingOverrideRequest
  | AllowListRequest
  | UnallowRequest
  | OutboxListRequest
  | WebdavTestRequest
  | WebdavSyncRequest
  | ExportBackupRequest
  | ImportBackupRequest
  | ClearAllRequest;

export type ExtensionMessage = ContentMessage | PrivilegedMessage;

export type MessageResponse =
  | { content: string }
  | ContentBootstrapResponse
  | MatchResponse
  | MatchByScreenNamesResponse
  | ListsResponse
  | ReasonHistoryResponse
  | LocalListResponse
  | { ok: boolean }
  | SubmitResponse
  | StatusResponse
  | SyncNowResponse
  | ConfigResponse
  | DiagnoseResponse
  | LocalEntriesListResponse
  | PendingOverridesListResponse
  | AllowListResponse
  | OutboxListResponse
  | WebdavResultResponse
  | { results: ReportSubmitResult[] }
  | { ok: true }
  | { error: string };

/** 类型安全的请求封装。 */
export async function sendMessage<T extends MessageResponse>(
  message: ExtensionMessage,
): Promise<T> {
  const response: unknown = await browser.runtime.sendMessage(message);
  if (
    response && typeof response === "object" && "error" in response &&
    typeof response.error === "string"
  ) {
    throw new Error(response.error);
  }
  return response as T;
}
