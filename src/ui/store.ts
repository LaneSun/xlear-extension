/**
 * 扩展页面（弹窗 / 选项）共用的状态与动作。
 *
 * 关键点：
 * - 所有异步载入都带单调递增的 requestSeq，晚到的旧响应不会覆盖更新的状态；
 * - 「总开关」「同步中」「逐列表勾选」「清空」「后台队列」各自独立置忙，
 *   一个动作不会让无关按钮显示成另一个动作进行中；
 * - 订阅列表时后台自动静默同步一次，新列表立刻生效。
 */
import { signal } from "@preact/signals";
import type { ListSummary } from "../../contract/types.ts";
import { sendMessage } from "../core/messaging.ts";
import type {
  AllowListResponse,
  ConfigResponse,
  ListsResponse,
  LocalEntriesListResponse,
  LocalListRow,
  OutboxListResponse,
  PendingOverridesListResponse,
  StatusResponse,
  SyncNowResponse,
} from "../core/messaging.ts";
import type { ExtensionConfig } from "../core/settings.ts";
import type {
  AllowRecord,
  LocalListEntryRecord,
  OutboxRecord,
  PendingOverrideRecord,
} from "../core/storage.ts";
import {
  applyDocumentLocale,
  applyLocale,
  t,
} from "../i18n.ts";

export type ToastTone = "info" | "success" | "warn" | "error";

export interface Toast {
  id: number;
  tone: ToastTone;
  text: string;
}

export const configSignal = signal<ExtensionConfig | null>(null);
export const statusSignal = signal<StatusResponse | null>(null);
export const listsSignal = signal<ListSummary[]>([]);
export const localListsSignal = signal<LocalListRow[]>([]);
export const pendingSignal = signal<PendingOverrideRecord[]>([]);
export const allowedSignal = signal<AllowRecord[]>([]);
export const outboxSignal = signal<OutboxRecord[]>([]);
export const localEntriesSignal = signal<LocalListEntryRecord[]>([]);
export const catalogErrorSignal = signal<string | null>(null);
export const loadedSignal = signal(false);

export const syncingSignal = signal(false);
export const togglingMasterSignal = signal(false);
export const flushingOutboxSignal = signal(false);
export const clearingSignal = signal(false);
export const togglingListIdsSignal = signal<ReadonlySet<string>>(new Set());
export const workingSignal = signal(false);

export const toastSignal = signal<Toast | null>(null);

let coreSeq = 0;
let catalogSeq = 0;
let toastSeq = 0;
let toastTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
let documentTitleKey = "options.title";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function showToast(text: string, tone: ToastTone = "info"): void {
  if (toastTimer !== null) {
    globalThis.clearTimeout(toastTimer);
    toastTimer = null;
  }
  const id = ++toastSeq;
  toastSignal.value = { id, tone, text };
  const delay = tone === "info" || tone === "success" ? 4_000 : 7_000;
  const handle = globalThis.setTimeout(() => {
    if (toastSignal.value?.id === id) {
      toastSignal.value = null;
    }
    toastTimer = null;
  }, delay);
  (handle as unknown as { unref?: () => void }).unref?.();
  toastTimer = handle;
}

export function dismissToast(): void {
  if (toastTimer !== null) {
    globalThis.clearTimeout(toastTimer);
    toastTimer = null;
  }
  toastSignal.value = null;
}

function showErrorToast(error: unknown): void {
  showToast(
    t("common.networkError", { message: errorMessage(error) }),
    "error",
  );
}

function applyLocaleAndTitle(config: ExtensionConfig): void {
  applyLocale(config.locale);
  if (typeof document !== "undefined") {
    applyDocumentLocale(documentTitleKey);
  }
}

function buildLocalRows(
  config: ExtensionConfig,
  entries: readonly LocalListEntryRecord[],
): LocalListRow[] {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    counts.set(entry.listId, (counts.get(entry.listId) ?? 0) + 1);
  }
  return config.localLists.map((list) => ({
    id: list.id,
    name: list.name,
    reason: list.reason,
    entries: counts.get(list.id) ?? 0,
    enabled: list.enabled,
  }));
}

async function fetchCore(): Promise<{
  config: ExtensionConfig;
  status: StatusResponse;
  pending: PendingOverrideRecord[];
  allowed: AllowRecord[];
  outbox: OutboxRecord[];
  localEntries: LocalListEntryRecord[];
}> {
  const [
    configResponse,
    status,
    pendingResponse,
    allowResponse,
    outboxResponse,
    localEntriesResponse,
  ] = await Promise.all([
    sendMessage<ConfigResponse>({ type: "getConfig" }),
    sendMessage<StatusResponse>({ type: "status" }),
    sendMessage<PendingOverridesListResponse>({ type: "pendingOverridesList" }),
    sendMessage<AllowListResponse>({ type: "allowList" }),
    sendMessage<OutboxListResponse>({ type: "outboxList" }),
    sendMessage<LocalEntriesListResponse>({ type: "localEntriesList" }),
  ]);
  return {
    config: configResponse.config,
    status,
    pending: pendingResponse.pending,
    allowed: allowResponse.allowed,
    outbox: outboxResponse.outbox,
    localEntries: localEntriesResponse.entries,
  };
}

async function refreshPopupCore(): Promise<void> {
  const seq = ++coreSeq;
  const [configResponse, status] = await Promise.all([
    sendMessage<ConfigResponse>({ type: "getConfig" }),
    sendMessage<StatusResponse>({ type: "status" }),
  ]);
  if (seq !== coreSeq) return;
  configSignal.value = configResponse.config;
  statusSignal.value = status;
}

async function refreshFast(): Promise<void> {
  if (documentTitleKey === "ext.popupTitle") {
    await refreshPopupCore();
    return;
  }
  const seq = ++coreSeq;
  const data = await fetchCore();
  if (seq !== coreSeq) return;
  configSignal.value = data.config;
  statusSignal.value = data.status;
  pendingSignal.value = data.pending;
  allowedSignal.value = data.allowed;
  outboxSignal.value = data.outbox;
  localEntriesSignal.value = data.localEntries;
  localListsSignal.value = buildLocalRows(data.config, data.localEntries);
}

/* ------------------------------ 载入 ------------------------------ */

export async function loadPopup(): Promise<void> {
  const seq = ++coreSeq;
  documentTitleKey = "ext.popupTitle";
  try {
    const [configResponse, status] = await Promise.all([
      sendMessage<ConfigResponse>({ type: "getConfig" }),
      sendMessage<StatusResponse>({ type: "status" }),
    ]);
    if (seq !== coreSeq) return;
    configSignal.value = configResponse.config;
    statusSignal.value = status;
    applyLocaleAndTitle(configResponse.config);
    loadedSignal.value = true;
  } catch (error) {
    if (seq !== coreSeq) return;
    showErrorToast(error);
  }
}

export async function loadOptions(): Promise<void> {
  const coreAtStart = ++coreSeq;
  const catAtStart = ++catalogSeq;
  documentTitleKey = "options.title";
  try {
    const data = await fetchCore();
    if (coreAtStart !== coreSeq) return;
    configSignal.value = data.config;
    statusSignal.value = data.status;
    pendingSignal.value = data.pending;
    allowedSignal.value = data.allowed;
    outboxSignal.value = data.outbox;
    localEntriesSignal.value = data.localEntries;
    localListsSignal.value = buildLocalRows(data.config, data.localEntries);
    applyLocaleAndTitle(data.config);
    loadedSignal.value = true;
  } catch (error) {
    if (coreAtStart !== coreSeq) return;
    showErrorToast(error);
    return;
  }

  // 目录走后台 30 分钟缓存；晚到的旧目录不得覆盖新状态或较新的本地列表变更。
  try {
    const response = await sendMessage<ListsResponse>({ type: "lists" });
    if (catAtStart !== catalogSeq) return;
    listsSignal.value = response.lists;
    if (response.local && coreAtStart === coreSeq) {
      localListsSignal.value = response.local;
    }
    catalogErrorSignal.value = response.catalogError ?? null;
  } catch (error) {
    if (catAtStart !== catalogSeq) return;
    catalogErrorSignal.value = errorMessage(error);
  }
}

/* ------------------------------ 动作 ------------------------------ */

export async function setMasterEnabled(enabled: boolean): Promise<void> {
  togglingMasterSignal.value = true;
  const seq = ++coreSeq;
  try {
    const response = await sendMessage<ConfigResponse>({
      type: "updateConfig",
      patch: { enabled },
    });
    if (seq !== coreSeq) return;
    configSignal.value = response.config;
    const status = await sendMessage<StatusResponse>({ type: "status" });
    if (seq !== coreSeq) return;
    statusSignal.value = status;
  } catch (error) {
    showErrorToast(error);
  } finally {
    togglingMasterSignal.value = false;
  }
}

export async function syncNow(
  force = false,
  silent = false,
): Promise<void> {
  syncingSignal.value = true;
  try {
    const result = await sendMessage<SyncNowResponse>({
      type: "syncNow",
      force,
    });
    await refreshFast();
    if (result.errors.length > 0) {
      showToast(
        t("ext.syncError", { error: result.errors.join("; ") }),
        "error",
      );
    } else if (!silent) {
      showToast(t("ext.syncDone"), "success");
    }
  } catch (error) {
    showErrorToast(error);
  } finally {
    syncingSignal.value = false;
  }
}

export async function flushOutbox(): Promise<void> {
  flushingOutboxSignal.value = true;
  try {
    await sendMessage({ type: "flushOutbox" });
    await refreshFast();
    showToast(t("ext.retryDone"), "success");
  } catch (error) {
    showErrorToast(error);
  } finally {
    flushingOutboxSignal.value = false;
  }
}

export async function toggleSubscription(
  listId: string,
  subscribed: boolean,
): Promise<void> {
  togglingListIdsSignal.value = new Set([
    ...togglingListIdsSignal.value,
    listId,
  ]);
  try {
    const response = await sendMessage<ConfigResponse>({
      type: "toggleSubscription",
      listId,
      subscribed,
    });
    coreSeq += 1;
    configSignal.value = response.config;
  } catch (error) {
    showErrorToast(error);
    return;
  } finally {
    const next = new Set(togglingListIdsSignal.value);
    next.delete(listId);
    togglingListIdsSignal.value = next;
  }
  if (subscribed) {
    // 新订阅立刻在后台拉取一次，界面只更新 syncing 与状态，不再弹成功提示。
    void syncNow(false, true);
  } else {
    void refreshFast().catch(showErrorToast);
  }
}

export async function patchConfig(
  patch: Partial<ExtensionConfig>,
): Promise<ExtensionConfig | null> {
  workingSignal.value = true;
  const previousLocale = configSignal.value?.locale;
  try {
    const response = await sendMessage<ConfigResponse>({
      type: "updateConfig",
      patch,
    });
    coreSeq += 1;
    configSignal.value = response.config;
    if (
      previousLocale === undefined ||
      previousLocale !== response.config.locale
    ) {
      applyLocaleAndTitle(response.config);
      if (previousLocale !== undefined) {
        await loadOptions();
      } else {
        await refreshFast();
      }
    } else {
      await refreshFast();
    }
    return response.config;
  } catch (error) {
    showErrorToast(error);
    return null;
  } finally {
    workingSignal.value = false;
  }
}

export async function createLocalList(
  name: string,
  reason: string,
): Promise<void> {
  workingSignal.value = true;
  try {
    await sendMessage({ type: "createLocalList", name, reason });
    await refreshFast();
  } finally {
    workingSignal.value = false;
  }
}

export async function renameLocalList(
  id: string,
  name: string,
  reason: string,
): Promise<void> {
  workingSignal.value = true;
  try {
    await sendMessage({ type: "renameLocalList", id, name, reason });
    await refreshFast();
  } finally {
    workingSignal.value = false;
  }
}

export async function setLocalListEnabled(
  id: string,
  enabled: boolean,
): Promise<void> {
  workingSignal.value = true;
  try {
    await sendMessage({ type: "setLocalListEnabled", id, enabled });
    await refreshFast();
  } finally {
    workingSignal.value = false;
  }
}

export async function deleteLocalList(id: string): Promise<void> {
  workingSignal.value = true;
  try {
    await sendMessage({ type: "deleteLocalList", id });
    await refreshFast();
  } finally {
    workingSignal.value = false;
  }
}

export async function removeLocalEntry(
  listId: string,
  userId: string,
): Promise<void> {
  workingSignal.value = true;
  try {
    await sendMessage({ type: "removeLocalEntry", listId, userId });
    await refreshFast();
  } finally {
    workingSignal.value = false;
  }
}

export async function loadLocalEntries(
  listId: string,
): Promise<{ userId: string; screenName?: string; tweetUrl?: string }[]> {
  const response = await sendMessage<LocalEntriesListResponse>({
    type: "localEntriesList",
    listId,
  });
  return response.entries.map((entry) => ({
    userId: entry.userId,
    screenName: entry.screenName,
    tweetUrl: entry.evidence?.tweetUrl,
  }));
}

export async function dropPendingOverride(
  userId: string,
  listId?: string,
): Promise<void> {
  workingSignal.value = true;
  try {
    await sendMessage({
      type: "dropPendingOverride",
      userId,
      ...(listId !== undefined ? { listId } : {}),
    });
    await refreshFast();
  } catch (error) {
    showErrorToast(error);
  } finally {
    workingSignal.value = false;
  }
}

export async function unallow(userId: string): Promise<void> {
  workingSignal.value = true;
  try {
    await sendMessage({ type: "unallow", userId });
    await refreshFast();
  } catch (error) {
    showErrorToast(error);
  } finally {
    workingSignal.value = false;
  }
}

export async function clearAllData(): Promise<void> {
  clearingSignal.value = true;
  try {
    await sendMessage({ type: "clearAll" });
    await refreshFast();
    showToast(t("options.danger.cleared"), "success");
  } catch (error) {
    showErrorToast(error);
  } finally {
    clearingSignal.value = false;
  }
}

/* ------------------------------ 测试隔离 ------------------------------ */

export function resetStoreForTest(): void {
  // 递增而不是归零：上一个测试里迟到的响应对新测试来说必须是旧的。
  coreSeq += 1;
  catalogSeq += 1;
  if (toastTimer !== null) {
    globalThis.clearTimeout(toastTimer);
    toastTimer = null;
  }
  toastSeq = 0;
  documentTitleKey = "options.title";
  configSignal.value = null;
  statusSignal.value = null;
  listsSignal.value = [];
  localListsSignal.value = [];
  pendingSignal.value = [];
  allowedSignal.value = [];
  outboxSignal.value = [];
  localEntriesSignal.value = [];
  catalogErrorSignal.value = null;
  loadedSignal.value = false;
  syncingSignal.value = false;
  togglingMasterSignal.value = false;
  flushingOutboxSignal.value = false;
  clearingSignal.value = false;
  togglingListIdsSignal.value = new Set();
  workingSignal.value = false;
  toastSignal.value = null;
  applyLocale("auto");
}
