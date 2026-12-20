/**
 * WebDAV 同步与导出/导入。
 *
 * 需求：用户可以在别的设备上恢复数据，密钥一起带过去，但之后两端不再自动同步。
 * 因此这里是"推一份 / 拉一份"的显式操作，默认还会用口令加密（密钥本身也在里面）。
 */
import { t } from "../i18n.ts";
import {
  loadAccountKey,
  loadConfig,
  loadState,
  loadWebdavEtag,
  saveAccountKey,
  saveConfig,
  saveState,
  saveWebdavEtag,
  type RuntimeState,
} from "../core/config.ts";
import {
  normalizeConfig,
  type ExtensionConfig,
} from "../core/settings.ts";
import {
  normalizeReasonHistory,
  type ReasonHistory,
} from "../core/reason-history.ts";
import { exportUserData, importUserData } from "../core/storage.ts";
import { withMaintenanceLock } from "../core/locks.ts";
import { invalidateKeyCheck } from "../core/account.ts";
import {
  type BackupEnvelopeV2,
  type BackupPayloadV2,
  parseEnvelope,
  parsePayload,
} from "./backup.ts";

const FILE_NAME = "xlear-sync.json";
const BASE64_CHUNK = 0x4000; // 16 KiB

export const PBKDF2_ITERATIONS_V2 = 600_000;
export const PBKDF2_ITERATIONS_V1 = 250_000;

export function toBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
    const chunk = bytes.subarray(i, i + BASE64_CHUNK);
    parts.push(String.fromCharCode(...chunk));
  }
  return btoa(parts.join(""));
}

/** 返回 ArrayBuffer 支撑的视图：WebCrypto 的 BufferSource 不接受 SharedArrayBuffer。 */
export function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const length = Math.floor(value.length / 4) * 3 - padding;
  if (length < 0) throw new Error("Invalid base64");
  const bytes = new Uint8Array(new ArrayBuffer(length));
  let offset = 0;
  for (let i = 0; i < value.length; i += BASE64_CHUNK) {
    const binary = atob(value.slice(i, i + BASE64_CHUNK));
    for (let j = 0; j < binary.length; j++) bytes[offset++] = binary.charCodeAt(j);
  }
  if (offset !== length) {
    return bytes.slice(0, offset) as Uint8Array<ArrayBuffer>;
  }
  return bytes;
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(new ArrayBuffer(length)));
}

async function deriveKey(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return await crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function seal(
  payload: BackupPayloadV2,
  passphrase: string,
): Promise<BackupEnvelopeV2> {
  const plaintext = new TextEncoder().encode(JSON.stringify(payload)) as
    Uint8Array<ArrayBuffer>;
  if (passphrase.length === 0) {
    return {
      version: 2,
      encrypted: false,
      exportedAt: payload.exportedAt,
      data: toBase64(plaintext),
    };
  }
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveKey(
    passphrase,
    salt,
    PBKDF2_ITERATIONS_V2,
  );
  const aad = new TextEncoder().encode(
    `xlear:backup:v2:${payload.exportedAt}`,
  ) as Uint8Array<ArrayBuffer>;
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    key,
    plaintext,
  );
  return {
    version: 2,
    encrypted: true,
    exportedAt: payload.exportedAt,
    kdf: {
      name: "PBKDF2",
      hash: "SHA-256",
      iterations: PBKDF2_ITERATIONS_V2,
    },
    cipher: "AES-256-GCM",
    salt: toBase64(salt),
    iv: toBase64(iv),
    data: toBase64(new Uint8Array(cipher)),
  };
}

function decodePayload(text: string): BackupPayloadV2 {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(t("options.transfer.invalid"));
  }
  return parsePayload(raw);
}

export async function open(
  raw: unknown,
  passphrase: string,
): Promise<BackupPayloadV2> {
  const envelope = parseEnvelope(raw);
  if (!envelope.encrypted) {
    return decodePayload(new TextDecoder().decode(fromBase64(envelope.data)));
  }
  if (!envelope.salt || !envelope.iv) {
    throw new Error(t("ext.backup.missingParams"));
  }
  if (envelope.version === 1) {
    const key = await deriveKey(
      passphrase,
      fromBase64(envelope.salt),
      PBKDF2_ITERATIONS_V1,
    );
    let plain: ArrayBuffer;
    try {
      plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fromBase64(envelope.iv) },
        key,
        fromBase64(envelope.data),
      );
    } catch {
      throw new Error(t("ext.backup.decryptFailed"));
    }
    return decodePayload(new TextDecoder().decode(plain));
  }
  const kdf = envelope.kdf;
  if (!kdf) throw new Error(t("ext.backup.missingParams"));
  const key = await deriveKey(
    passphrase,
    fromBase64(envelope.salt),
    kdf.iterations,
  );
  const aad = new TextEncoder().encode(
    `xlear:backup:v2:${envelope.exportedAt}`,
  ) as Uint8Array<ArrayBuffer>;
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: fromBase64(envelope.iv),
        additionalData: aad,
      },
      key,
      fromBase64(envelope.data),
    );
  } catch {
    throw new Error(t("ext.backup.decryptFailed"));
  }
  return decodePayload(new TextDecoder().decode(plain));
}

function endpoint(config: ExtensionConfig): string {
  const base = config.webdav.url.trim();
  if (base.endsWith(".json")) return base;
  return `${base.replace(/\/+$/, "")}/${FILE_NAME}`;
}

function authHeader(config: ExtensionConfig): Record<string, string> {
  if (config.webdav.username.length === 0) return {};
  const raw = `${config.webdav.username}:${config.webdav.password}`;
  return { authorization: `Basic ${toBase64(new TextEncoder().encode(raw))}` };
}

async function buildPayload(
  config: ExtensionConfig,
): Promise<BackupPayloadV2> {
  const data = await exportUserData();
  const state = await loadState();
  return {
    version: 2,
    exportedAt: Date.now(),
    config: {
      subscriptions: [...config.subscriptions],
      enabled: config.enabled,
      localLists: config.localLists.map((list) => ({ ...list })),
      onlineSubmission: config.onlineSubmission,
      locale: config.locale,
    },
    accountKey: await loadAccountKey(),
    reasonHistory: state.reasonHistory,
    data,
  };
}

export async function testWebdav(
  config: ExtensionConfig,
): Promise<{ ok: boolean; message: string; insecureHttp?: boolean }> {
  const trimmed = config.webdav.url.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: t("ext.webdav.missingUrl") };
  }
  const insecureHttp = /^http:\/\//i.test(trimmed);
  const finish = <T extends { ok: boolean; message: string }>(result: T): T =>
    insecureHttp ? { ...result, insecureHttp: true } : result;
  try {
    const response = await fetch(endpoint(config), {
      method: "HEAD",
      credentials: "omit",
      headers: authHeader(config),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 405) {
      // 有些服务端不支持 HEAD，用 GET 再试一次。
      const retry = await fetch(endpoint(config), {
        method: "GET",
        credentials: "omit",
        headers: authHeader(config),
        signal: AbortSignal.timeout(15_000),
      });
      if (retry.ok || retry.status === 404) {
        return finish({
          ok: true,
          message: t("ext.webdav.connected"),
        });
      }
      return finish({
        ok: false,
        message: t("ext.webdav.httpError", { status: retry.status }),
      });
    }
    if (response.ok || response.status === 404) {
      return finish({ ok: true, message: t("ext.webdav.connected") });
    }
    return finish({
      ok: false,
      message: t("ext.webdav.httpError", { status: response.status }),
    });
  } catch (error) {
    return finish({
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function pushToWebdav(
  config: ExtensionConfig,
  opts: { force?: boolean } = {},
): Promise<{ ok: boolean; message: string; conflict?: boolean }> {
  if (config.webdav.url.trim().length === 0) {
    return { ok: false, message: t("ext.webdav.missingUrl") };
  }
  try {
    const payload = await buildPayload(config);
    const envelope = await seal(payload, config.webdav.passphrase);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...authHeader(config),
    };
    if (!opts.force) {
      const etag = await loadWebdavEtag();
      if (etag) headers["If-Match"] = etag;
    }
    const response = await fetch(endpoint(config), {
      method: "PUT",
      credentials: "omit",
      headers,
      body: JSON.stringify(envelope),
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 412) {
      return {
        ok: false,
        message: t("ext.webdav.conflict"),
        conflict: true,
      };
    }
    if (!response.ok) {
      return {
        ok: false,
        message: t("ext.webdav.uploadFailed", { status: response.status }),
      };
    }
    await saveWebdavEtag(response.headers.get("etag"));
    const mode = envelope.encrypted
      ? t("ext.webdav.modeEncrypted")
      : t("ext.webdav.modePlain");
    return {
      ok: true,
      message: t("ext.webdav.uploaded", { mode }),
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * 从 WebDAV 拉取并合并。
 * 集合取并集；配置只在本地还是"空壳"（没有任何订阅）时才采用远端，避免覆盖本地偏好。
 */
export async function pullFromWebdav(
  config: ExtensionConfig,
  opts: { accountKeyPolicy?: "keepLocal" | "useBackup" } = {},
): Promise<{ ok: boolean; message: string; accountKeyConflict?: boolean }> {
  if (config.webdav.url.trim().length === 0) {
    return { ok: false, message: t("ext.webdav.missingUrl") };
  }
  try {
    const response = await fetch(endpoint(config), {
      method: "GET",
      credentials: "omit",
      headers: authHeader(config),
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404) {
      return { ok: false, message: t("ext.webdav.notFound") };
    }
    if (!response.ok) {
      return {
        ok: false,
        message: t("ext.webdav.downloadFailed", { status: response.status }),
      };
    }
    const envelope: unknown = await response.json().catch(() => {
      throw new Error(t("options.transfer.invalid"));
    });
    const etag = response.headers.get("etag");
    const payload = await open(envelope, config.webdav.passphrase);
    const result = await mergePayload(payload, opts);
    if (result.ok) await saveWebdavEtag(etag);
    return result;
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function mergeReasonHistory(
  local: ReasonHistory,
  incoming: ReasonHistory,
): ReasonHistory {
  const lastUsed: Record<string, number> = {};
  for (
    const id of new Set([
      ...Object.keys(local.lastUsed),
      ...Object.keys(incoming.lastUsed),
    ])
  ) {
    const left = local.lastUsed[id];
    const right = incoming.lastUsed[id];
    const timestamp = Math.max(left ?? -1, right ?? -1);
    if (timestamp >= 0) lastUsed[id] = timestamp;
  }
  const score = (history: ReasonHistory): number => {
    let best = -1;
    for (const id of history.lastSelection) {
      const value = history.lastUsed[id];
      if (typeof value === "number" && value > best) best = value;
    }
    return best;
  };
  const lastSelection = score(incoming) > score(local)
    ? incoming.lastSelection
    : local.lastSelection;
  return normalizeReasonHistory({ lastUsed, lastSelection });
}

export async function mergePayload(
  payload: BackupPayloadV2,
  opts: { accountKeyPolicy?: "keepLocal" | "useBackup" } = {},
): Promise<{ ok: boolean; message: string; accountKeyConflict?: boolean }> {
  let accountKeyConflict = false;
  await withMaintenanceLock(async () => {
    await importUserData(payload.data);

    const currentConfig = await loadConfig();
    const payloadConfig = payload.config;
    const emptyShell = currentConfig.subscriptions.length === 0 &&
      currentConfig.localLists.length === 0;
    const existingLocalIds = new Set(
      currentConfig.localLists.map((list) => list.id),
    );
    const nextConfig = normalizeConfig({
      ...currentConfig,
      ...(emptyShell
        ? {
          enabled: payloadConfig.enabled,
          onlineSubmission: payloadConfig.onlineSubmission,
          locale: payloadConfig.locale,
        }
        : {}),
      subscriptions: [
        ...new Set([
          ...currentConfig.subscriptions,
          ...payloadConfig.subscriptions,
        ]),
      ],
      localLists: [
        ...currentConfig.localLists,
        ...payloadConfig.localLists.filter((list) =>
          !existingLocalIds.has(list.id)
        ),
      ],
    });
    await saveConfig(nextConfig);

    const currentState = await loadState();
    const nextState: RuntimeState = {
      ...currentState,
      lastSyncAt: 0,
      lastSyncError: undefined,
      listVersions: undefined,
    };
    if (payload.reasonHistory) {
      nextState.reasonHistory = mergeReasonHistory(
        currentState.reasonHistory,
        payload.reasonHistory,
      );
    }

    const localKey = await loadAccountKey();
    const backupKey = payload.accountKey;
    if (backupKey) {
      let adopted = false;
      if (localKey === null) {
        await saveAccountKey(backupKey);
        adopted = true;
      } else if (localKey !== backupKey) {
        if (opts.accountKeyPolicy === "useBackup") {
          await saveAccountKey(backupKey);
          adopted = true;
        } else {
          accountKeyConflict = true;
        }
      }
      if (adopted) {
        invalidateKeyCheck();
        nextState.accountBanned = false;
      }
    }
    await saveState(nextState);
  });

  const message = t("ext.webdav.merged", {
    lists: payload.config.subscriptions.length,
    local: payload.data.localEntries.length,
    allow: payload.data.allow.length,
  });
  return {
    ok: true,
    message,
    ...(accountKeyConflict ? { accountKeyConflict: true } : {}),
  };
}

/** 导出成本地文件内容（供 options 页下载）。只使用传入的口令，绝不回退到 WebDAV 口令。 */
export async function exportToFile(passphrase: string): Promise<string> {
  const config = await loadConfig();
  const payload = await buildPayload(config);
  const envelope = await seal(payload, passphrase);
  return JSON.stringify(envelope, null, 2);
}

export async function importFromFile(
  content: string,
  passphrase: string,
  opts: { accountKeyPolicy?: "keepLocal" | "useBackup" } = {},
): Promise<{ ok: boolean; message: string; accountKeyConflict?: boolean }> {
  try {
    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch {
      throw new Error(t("options.transfer.invalid"));
    }
    const payload = await open(raw, passphrase);
    return await mergePayload(payload, opts);
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
