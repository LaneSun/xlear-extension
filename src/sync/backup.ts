/** 备份是不可信输入；完整解析成功后才允许改动任何存储。兼容 v1 与 v2 备份。 */
import { t } from "../i18n.ts";
import type {
  ExtensionConfig,
  LocaleSetting,
  LocalList,
} from "../core/settings.ts";
import { ONLINE_SUBMISSION_DEFAULT } from "../core/submission.ts";
import {
  normalizeReasonHistory,
  type ReasonHistory,
} from "../core/reason-history.ts";
import type {
  AllowRecord,
  ExportDataV2,
  LocalListEntryRecord,
  OutboxRecord,
  PendingOverrideRecord,
} from "../core/storage.ts";
import {
  type OverlayEvidence,
  overlayEvidence,
} from "../core/overlay.ts";

export interface BackupEnvelopeV1 {
  version: 1;
  encrypted: boolean;
  exportedAt: number;
  salt?: string;
  iv?: string;
  data: string;
}

export interface BackupEnvelopeV2 {
  version: 2;
  encrypted: boolean;
  exportedAt: number;
  kdf?: { name: "PBKDF2"; hash: "SHA-256"; iterations: number };
  cipher?: "AES-256-GCM";
  salt?: string;
  iv?: string;
  data: string;
}

export type BackupEnvelope = BackupEnvelopeV1 | BackupEnvelopeV2;

export interface BackupPayloadV2 {
  version: 2;
  exportedAt: number;
  config: Pick<
    ExtensionConfig,
    "subscriptions" | "enabled" | "localLists" | "onlineSubmission" | "locale"
  >;
  accountKey: string | null;
  reasonHistory?: ReasonHistory;
  data: ExportDataV2;
}

function invalid(): never {
  throw new Error(t("options.transfer.invalid"));
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return invalid();
  }
  return value as Record<string, unknown>;
}

function string(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : invalid();
}

function optionalString(value: unknown): string | undefined {
  return value === undefined ? undefined : string(value);
}

function optionalScreenName(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return invalid();
  return value.length > 0 ? value : undefined;
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : invalid();
}

function boolean(value: unknown): boolean {
  return typeof value === "boolean" ? value : invalid();
}

function array<T>(value: unknown, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) return invalid();
  return value.map(parse);
}

function strings(value: unknown): string[] {
  return [...new Set(array(value, string))];
}

function url(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const text = string(value);
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return invalid();
    }
  } catch {
    return invalid();
  }
  return text;
}

const ID_PATTERN = /^\d{1,20}$/;

function numericId(value: unknown): string {
  return typeof value === "string" && ID_PATTERN.test(value)
    ? value
    : invalid();
}

function assertBase64(value: string): void {
  if (
    value.length === 0 || value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    invalid();
  }
}

function decodeBase64Bytes(value: string): Uint8Array<ArrayBuffer> {
  assertBase64(value);
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    return invalid();
  }
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function evidence(value: unknown): OverlayEvidence {
  const row = object(value);
  const result: OverlayEvidence = { tweetId: numericId(row.tweetId) };
  const tweetUrl = url(row.tweetUrl);
  if (tweetUrl !== undefined) result.tweetUrl = tweetUrl;
  return result;
}

function localList(value: unknown): LocalList {
  const row = object(value);
  return {
    id: string(row.id),
    name: string(row.name),
    reason: string(row.reason),
    enabled: row.enabled === undefined ? true : boolean(row.enabled),
    createdAt: number(row.createdAt),
  };
}

function isLocaleSetting(value: unknown): value is LocaleSetting {
  return value === "auto" || value === "en" || value === "zh" ||
    value === "ja" || value === "ru";
}

function parseConfig(
  value: unknown,
): Pick<
  ExtensionConfig,
  "subscriptions" | "enabled" | "localLists" | "onlineSubmission" | "locale"
> {
  const row = object(value);
  const localLists = row.localLists === undefined
    ? []
    : array(row.localLists, localList);
  if (
    new Set(localLists.map((item) => item.id)).size !== localLists.length
  ) {
    return invalid();
  }
  const rawLocale = row.locale;
  if (rawLocale !== undefined && !isLocaleSetting(rawLocale)) return invalid();
  return {
    subscriptions: strings(row.subscriptions),
    enabled: boolean(row.enabled),
    localLists,
    onlineSubmission: row.onlineSubmission === undefined
      ? ONLINE_SUBMISSION_DEFAULT
      : boolean(row.onlineSubmission),
    locale: rawLocale === undefined ? "auto" : rawLocale,
  };
}

function parseReasonHistory(value: unknown): ReasonHistory | undefined {
  if (value === undefined) return undefined;
  const row = object(value);
  const usedRow = object(row.lastUsed);
  const lastUsed: Record<string, number> = {};
  for (const [id, timestamp] of Object.entries(usedRow)) {
    if (
      id.length === 0 || typeof timestamp !== "number" ||
      !Number.isFinite(timestamp) || timestamp < 0
    ) {
      return invalid();
    }
    lastUsed[id] = timestamp;
  }
  const lastSelection = array(row.lastSelection, string);
  return normalizeReasonHistory({ lastUsed, lastSelection });
}

function localEntry(value: unknown): LocalListEntryRecord {
  const row = object(value);
  const screenName = optionalScreenName(row.screenName);
  if (
    row.screenNameLower !== undefined && typeof row.screenNameLower !== "string"
  ) {
    return invalid();
  }
  const record: LocalListEntryRecord = {
    listId: string(row.listId),
    userId: numericId(row.userId),
    addedAt: number(row.addedAt),
  };
  if (screenName !== undefined) {
    record.screenName = screenName;
    record.screenNameLower = screenName.toLowerCase();
  }
  if (row.evidence !== undefined) record.evidence = evidence(row.evidence);
  return record;
}

function pendingOverride(value: unknown): PendingOverrideRecord {
  const row = object(value);
  const screenName = optionalScreenName(row.screenName);
  if (
    row.screenNameLower !== undefined && typeof row.screenNameLower !== "string"
  ) {
    return invalid();
  }
  const record: PendingOverrideRecord = {
    listId: string(row.listId),
    userId: numericId(row.userId),
    addedAt: number(row.addedAt),
  };
  if (screenName !== undefined) {
    record.screenName = screenName;
    record.screenNameLower = screenName.toLowerCase();
  }
  if (row.evidence !== undefined) record.evidence = evidence(row.evidence);
  return record;
}

function allowRecord(value: unknown): AllowRecord {
  const row = object(value);
  const screenName = optionalScreenName(row.screenName);
  if (
    row.screenNameLower !== undefined && typeof row.screenNameLower !== "string"
  ) {
    return invalid();
  }
  const record: AllowRecord = {
    userId: numericId(row.userId),
    at: number(row.at),
  };
  if (screenName !== undefined) {
    record.screenName = screenName;
    record.screenNameLower = screenName.toLowerCase();
  }
  return record;
}

function outboxRecord(value: unknown): OutboxRecord {
  const row = object(value);
  const attempts = number(row.attempts);
  if (!Number.isSafeInteger(attempts)) return invalid();
  const screenName = optionalScreenName(row.screenName);
  const tweetUrl = url(row.tweetUrl);
  const lastError = optionalString(row.lastError);
  // 数据库自增主键只属于来源设备；旧版 tweetText 也不再保留。
  const record: OutboxRecord = {
    listId: string(row.listId),
    userId: numericId(row.userId),
    tweetId: numericId(row.tweetId),
    createdAt: number(row.createdAt),
    attempts,
  };
  if (screenName !== undefined) record.screenName = screenName;
  if (tweetUrl !== undefined) record.tweetUrl = tweetUrl;
  if (lastError !== undefined) record.lastError = lastError;
  return record;
}

function legacyFiltered(value: unknown): void {
  const row = object(value);
  numericId(row.userId);
  optionalScreenName(row.screenName);
  strings(row.lists);
  number(row.at);
}

interface LegacyOverlayParsed {
  userId: string;
  screenName?: string;
  lists: string[];
  addedAt: number;
  evidence?: Record<string, OverlayEvidence>;
  tweetId?: string;
  tweetUrl?: string;
}

function legacyEvidenceMap(
  value: unknown,
): Record<string, OverlayEvidence> {
  const row = object(value);
  const result: Record<string, OverlayEvidence> = {};
  for (const [listId, item] of Object.entries(row)) {
    result[listId] = evidence(item);
  }
  return result;
}

function legacyOverlay(value: unknown): LegacyOverlayParsed {
  const row = object(value);
  const lists = strings(row.lists);
  const byList = row.evidence === undefined
    ? undefined
    : legacyEvidenceMap(row.evidence);
  if (byList) {
    for (const listId of Object.keys(byList)) {
      if (!lists.includes(listId)) return invalid();
    }
  }
  const screenName = optionalScreenName(row.screenName);
  const tweetId = row.tweetId === undefined
    ? undefined
    : numericId(row.tweetId);
  const tweetUrl = url(row.tweetUrl);
  const result: LegacyOverlayParsed = {
    userId: numericId(row.userId),
    lists,
    addedAt: number(row.addedAt),
  };
  if (screenName !== undefined) result.screenName = screenName;
  if (byList !== undefined) result.evidence = byList;
  if (tweetId !== undefined) result.tweetId = tweetId;
  if (tweetUrl !== undefined) result.tweetUrl = tweetUrl;
  return result;
}

function makeEntryBase(record: LegacyOverlayParsed, listId: string) {
  const base: LocalListEntryRecord | PendingOverrideRecord = {
    listId,
    userId: record.userId,
    addedAt: record.addedAt,
  };
  if (record.screenName !== undefined) {
    base.screenName = record.screenName;
    base.screenNameLower = record.screenName.toLowerCase();
  }
  const ev = overlayEvidence(record, listId);
  if (ev) {
    base.evidence = {
      tweetId: ev.tweetId,
      ...(ev.tweetUrl !== undefined ? { tweetUrl: ev.tweetUrl } : {}),
    };
  }
  return base;
}

function parseLegacyPayload(
  row: Record<string, unknown>,
  exportedAt: number,
  accountKey: string | null,
): BackupPayloadV2 {
  const config = parseConfig(row.config);
  const dataRow = object(row.data);
  if (dataRow.version !== 1) return invalid();
  if (dataRow.filtered !== undefined) {
    array(dataRow.filtered, legacyFiltered);
  }
  const overlay = array(dataRow.overlay, legacyOverlay);
  const localIds = new Set(config.localLists.map((list) => list.id));
  const localEntries: LocalListEntryRecord[] = [];
  const pendingOverrides: PendingOverrideRecord[] = [];
  for (const record of overlay) {
    for (const listId of record.lists) {
      const base = makeEntryBase(record, listId);
      if (localIds.has(listId)) {
        localEntries.push(base as LocalListEntryRecord);
      } else {
        pendingOverrides.push(base as PendingOverrideRecord);
      }
    }
  }
  const allow = array(dataRow.allow, allowRecord);
  const outbox = array(dataRow.outbox, outboxRecord);
  return {
    version: 2,
    exportedAt,
    config,
    accountKey,
    data: {
      version: 2,
      exportedAt: number(dataRow.exportedAt),
      localEntries,
      pendingOverrides,
      allow,
      outbox,
    },
  };
}

export function parseEnvelope(value: unknown): BackupEnvelope {
  const row = object(value);
  const version = row.version;
  if (version !== 1 && version !== 2) return invalid();
  const encrypted = boolean(row.encrypted);
  const exportedAt = number(row.exportedAt);
  const data = string(row.data);
  assertBase64(data);

  if (version === 1) {
    if (!encrypted) {
      return { version: 1, encrypted: false, exportedAt, data };
    }
    const saltText = string(row.salt);
    const ivText = string(row.iv);
    if (
      decodeBase64Bytes(saltText).length !== 16 ||
      decodeBase64Bytes(ivText).length !== 12
    ) {
      return invalid();
    }
    return {
      version: 1,
      encrypted: true,
      exportedAt,
      salt: saltText,
      iv: ivText,
      data,
    };
  }

  if (!encrypted) {
    return { version: 2, encrypted: false, exportedAt, data };
  }
  const kdfRow = object(row.kdf);
  if (kdfRow.name !== "PBKDF2" || kdfRow.hash !== "SHA-256") return invalid();
  const iterations = kdfRow.iterations;
  if (
    typeof iterations !== "number" || !Number.isSafeInteger(iterations) ||
    iterations < 100_000 || iterations > 2_000_000
  ) {
    return invalid();
  }
  if (row.cipher !== "AES-256-GCM") return invalid();
  const saltText = string(row.salt);
  const ivText = string(row.iv);
  if (
    decodeBase64Bytes(saltText).length !== 16 ||
    decodeBase64Bytes(ivText).length !== 12
  ) {
    return invalid();
  }
  return {
    version: 2,
    encrypted: true,
    exportedAt,
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations },
    cipher: "AES-256-GCM",
    salt: saltText,
    iv: ivText,
    data,
  };
}

export function parsePayload(value: unknown): BackupPayloadV2 {
  const row = object(value);
  const version = row.version;
  if (version !== 1 && version !== 2) return invalid();
  const exportedAt = number(row.exportedAt);
  const accountKey = row.accountKey === null
    ? null
    : string(row.accountKey);

  if (version === 1) {
    return parseLegacyPayload(row, exportedAt, accountKey);
  }

  const config = parseConfig(row.config);
  const reasonHistory = parseReasonHistory(row.reasonHistory);
  const dataRow = object(row.data);
  if (dataRow.version !== 2) return invalid();
  const payload: BackupPayloadV2 = {
    version: 2,
    exportedAt,
    config,
    accountKey,
    data: {
      version: 2,
      exportedAt: number(dataRow.exportedAt),
      localEntries: array(dataRow.localEntries, localEntry),
      pendingOverrides: array(dataRow.pendingOverrides, pendingOverride),
      allow: array(dataRow.allow, allowRecord),
      outbox: array(dataRow.outbox, outboxRecord),
    },
  };
  if (reasonHistory !== undefined) payload.reasonHistory = reasonHistory;
  return payload;
}
