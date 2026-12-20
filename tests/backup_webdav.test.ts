import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type BackupEnvelopeV2,
  type BackupPayloadV2,
  parseEnvelope,
  parsePayload,
} from "../src/sync/backup.ts";
import {
  PBKDF2_ITERATIONS_V1,
  PBKDF2_ITERATIONS_V2,
  exportToFile,
  fromBase64,
  importFromFile,
  mergePayload,
  open,
  pullFromWebdav,
  pushToWebdav,
  seal,
  testWebdav,
  toBase64,
} from "../src/sync/webdav.ts";
import {
  loadAccountKey,
  loadConfig,
  loadState,
  loadWebdavEtag,
  mutateConfig,
  mutateState,
  saveAccountKey,
  saveWebdavEtag,
} from "../src/core/config.ts";
import { ensureAccount } from "../src/core/account.ts";
import { normalizeConfig, type ExtensionConfig } from "../src/core/settings.ts";
import {
  addLocalListEntries,
  addPendingOverrides,
  allowUser,
  applyChangesWithMeta,
  closeDbForTest,
  countReportQueue,
  enqueueReport,
  getListMeta,
  listAllowed,
  listLocalListEntries,
  listPendingOverrides,
} from "../src/core/storage.ts";
import { resetBrowserMock } from "./setup.ts";

async function deleteDatabase(): Promise<void> {
  await closeDbForTest();
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase("xlear");
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => resolve();
  });
}

beforeEach(async () => {
  resetBrowserMock();
  await deleteDatabase();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await deleteDatabase();
});

const INVALID = "Invalid Xlear backup. No data was imported.";
const DECRYPT_FAILED =
  "Decryption failed: wrong passphrase or corrupted file";

function samplePayload(
  overrides: Partial<BackupPayloadV2> = {},
): BackupPayloadV2 {
  return {
    version: 2,
    exportedAt: 1_700_000_000_000,
    config: {
      subscriptions: ["l1"],
      enabled: true,
      localLists: [],
      onlineSubmission: true,
      locale: "en",
    },
    accountKey: "backup-key",
    reasonHistory: { lastUsed: { l1: 100 }, lastSelection: ["l1"] },
    data: {
      version: 2,
      exportedAt: 1234,
      localEntries: [],
      pendingOverrides: [],
      allow: [],
      outbox: [],
    },
    ...overrides,
  };
}

function configWithWebdav(
  webdav: Partial<ExtensionConfig["webdav"]>,
  extra: Partial<ExtensionConfig> = {},
): ExtensionConfig {
  return {
    subscriptions: [],
    enabled: true,
    onlineSubmission: true,
    locale: "en",
    localLists: [],
    ...extra,
    webdav: {
      url: "",
      username: "",
      password: "",
      passphrase: "",
      ...webdav,
    },
  };
}

function jsonResponse(body: unknown, status = 200, headers = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function stubFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
        ? input.href
        : input.url;
      calls.push({ url, init });
      return await handler(url, init);
    },
  );
  return calls;
}

function headerValue(init: RequestInit | undefined, name: string): string {
  const headers = init?.headers;
  if (!headers) return "";
  if (headers instanceof Headers) return headers.get(name) ?? "";
  if (Array.isArray(headers)) {
    return headers.find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1] ?? "";
  }
  for (const [key, value] of Object.entries(headers as Record<string, string>)) {
    if (key.toLowerCase() === name.toLowerCase()) return value;
  }
  return "";
}

async function makeV1Envelope(
  payload: unknown,
  passphrase: string,
): Promise<Record<string, unknown>> {
  const exportedAt = (payload as { exportedAt: number }).exportedAt;
  const plaintext = new TextEncoder()
    .encode(JSON.stringify(payload)) as Uint8Array<ArrayBuffer>;
  if (passphrase.length === 0) {
    return {
      version: 1,
      encrypted: false,
      exportedAt,
      data: toBase64(plaintext),
    };
  }
  const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  const key = await crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt,
      iterations: PBKDF2_ITERATIONS_V1,
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    plaintext,
  );
  return {
    version: 1,
    encrypted: true,
    exportedAt,
    salt: toBase64(salt),
    iv: toBase64(iv),
    data: toBase64(new Uint8Array(cipher)),
  };
}

function v1Payload(): Record<string, unknown> {
  return {
    version: 1,
    exportedAt: 100,
    accountKey: null,
    config: {
      subscriptions: ["online"],
      enabled: true,
      localLists: [{
        id: "local1",
        name: "Local",
        reason: "Because",
        enabled: true,
        createdAt: 5,
      }],
      onlineSubmission: false,
      locale: "zh",
    },
    data: {
      version: 1,
      exportedAt: 90,
      filtered: [{
        userId: "1",
        screenName: "Alice",
        lists: ["online"],
        at: 1,
      }],
      overlay: [
        {
          userId: "1",
          screenName: "Alice",
          lists: ["local1", "online"],
          addedAt: 10,
          evidence: {
            local1: {
              tweetId: "11",
              tweetUrl: "https://x.com/1/status/11",
            },
            online: { tweetId: "12" },
          },
        },
        {
          userId: "2",
          lists: ["local1"],
          addedAt: 20,
          tweetId: "21",
        },
      ],
      allow: [{ userId: "3", screenName: "Bob", at: 30 }],
      outbox: [{
        id: 9,
        listId: "online",
        userId: "1",
        tweetId: "9",
        tweetText: "legacy text",
        createdAt: 1,
        attempts: 2,
      }],
    },
  };
}

describe("backup parsing", () => {
  it("parseEnvelope 接受 v1/v2 并严格校验加密参数", async () => {
    const plain = await seal(samplePayload(), "");
    expect(parseEnvelope(JSON.parse(JSON.stringify(plain)))).toEqual(plain);
    const encrypted = await seal(samplePayload(), "pw");
    expect(parseEnvelope(JSON.parse(JSON.stringify(encrypted)))).toEqual(
      encrypted,
    );
    expect(parseEnvelope({
      version: 1,
      encrypted: false,
      exportedAt: 1,
      data: btoa("{}"),
    })).toEqual({
      version: 1,
      encrypted: false,
      exportedAt: 1,
      data: btoa("{}"),
    });

    const tamper = (changes: Record<string, unknown>) =>
      expect(() =>
        parseEnvelope({ ...encrypted, ...changes })
      ).toThrow(INVALID);
    tamper({ version: 3 });
    tamper({ data: "!!!" });
    tamper({ data: "abc" });
    tamper({ kdf: { name: "PBKDF2", hash: "SHA-256", iterations: 99_999 } });
    tamper({ kdf: { name: "PBKDF2", hash: "SHA-256", iterations: 2_000_001 } });
    tamper({ kdf: { name: "scrypt", hash: "SHA-256", iterations: 600_000 } });
    tamper({ kdf: { name: "PBKDF2", hash: "SHA-1", iterations: 600_000 } });
    tamper({ cipher: "AES-128-GCM" });
    tamper({ salt: toBase64(new Uint8Array(15)) });
    tamper({ iv: toBase64(new Uint8Array(13)) });
    tamper({ salt: undefined });
    expect(() => parseEnvelope({ ...encrypted, encrypted: "yes" })).toThrow(
      INVALID,
    );
    expect(() =>
      parseEnvelope({
        version: 1,
        encrypted: true,
        exportedAt: 1,
        salt: toBase64(new Uint8Array(16)),
        iv: toBase64(new Uint8Array(12)),
        data: toBase64(new Uint8Array(3)),
      })
    ).not.toThrow();
    expect(() =>
      parseEnvelope({
        version: 1,
        encrypted: true,
        exportedAt: 1,
        salt: toBase64(new Uint8Array(15)),
        iv: toBase64(new Uint8Array(12)),
        data: toBase64(new Uint8Array(3)),
      })
    ).toThrow(INVALID);
  });

  it("parsePayload v2 校验 ID 与 URL、剔除 tweetText，且不产生 screenName: undefined", () => {
    const raw = {
      ...samplePayload(),
      data: {
        version: 2,
        exportedAt: 5,
        localEntries: [
          {
            listId: "local",
            userId: "1",
            screenName: "Alice",
            addedAt: 1,
            evidence: { tweetId: "11", tweetUrl: "https://x.com/1/status/11" },
          },
          { listId: "local", userId: "2", addedAt: 2 },
        ],
        pendingOverrides: [{ listId: "p", userId: "3", addedAt: 3 }],
        allow: [{ userId: "4", screenName: "Dan", at: 4 }],
        outbox: [{
          id: 99,
          listId: "l1",
          userId: "1",
          screenName: "Alice",
          tweetId: "9",
          tweetText: "drop me",
          createdAt: 1,
          attempts: 0,
        }],
      },
    };
    const parsed = parsePayload(raw);
    expect(parsed.version).toBe(2);
    expect(parsed.data.localEntries[0]).toMatchObject({
      userId: "1",
      screenName: "Alice",
      screenNameLower: "alice",
      evidence: { tweetId: "11" },
    });
    expect(Object.hasOwn(parsed.data.localEntries[1]!, "screenName")).toBe(false);
    expect(Object.hasOwn(parsed.data.outbox[0]!, "tweetText")).toBe(false);
    expect(Object.hasOwn(parsed.data.outbox[0]!, "id")).toBe(false);

    const invalidCases: unknown[] = [
      { ...raw, data: { ...raw.data, localEntries: [{ listId: "l", userId: "u1", addedAt: 1 }] } },
      { ...raw, data: { ...raw.data, localEntries: [{ listId: "l", userId: "1", addedAt: 1, evidence: { tweetId: "abc" } }] } },
      { ...raw, data: { ...raw.data, localEntries: [{ listId: "l", userId: "1", addedAt: 1, evidence: { tweetId: "1", tweetUrl: "http://[" } }] } },
      { ...raw, data: { ...raw.data, localEntries: [{ listId: "l", userId: "1", addedAt: 1, evidence: { tweetId: "1", tweetUrl: "ftp://x" } }] } },
      { ...raw, data: { ...raw.data, outbox: [{ listId: "l", userId: "1", tweetId: "not-num", createdAt: 1, attempts: 0 }] } },
      { ...raw, config: { ...raw.config, locale: "fr" } },
      { ...raw, reasonHistory: { lastUsed: { l1: "bad" }, lastSelection: [] } },
    ];
    for (const bad of invalidCases) {
      expect(() => parsePayload(bad)).toThrow(INVALID);
    }
  });

  it("parsePayload 兼容 v1，按本地列表拆分 overlay 并丢弃 filtered/tweetText", () => {
    const parsed = parsePayload(v1Payload());
    expect(parsed.version).toBe(2);
    expect(parsed.config.onlineSubmission).toBe(false);
    expect(parsed.config.locale).toBe("zh");
    expect(parsed.data).not.toHaveProperty("filtered");
    expect(parsed.data.localEntries).toHaveLength(2);
    expect(parsed.data.localEntries.find((item) => item.userId === "1"))
      .toMatchObject({
        listId: "local1",
        screenName: "Alice",
        screenNameLower: "alice",
        evidence: {
          tweetId: "11",
          tweetUrl: "https://x.com/1/status/11",
        },
      });
    expect(parsed.data.localEntries.find((item) => item.userId === "2"))
      .toMatchObject({
        listId: "local1",
        evidence: { tweetId: "21" },
      });
    expect(parsed.data.pendingOverrides).toEqual([
      {
        listId: "online",
        userId: "1",
        screenName: "Alice",
        screenNameLower: "alice",
        addedAt: 10,
        evidence: { tweetId: "12" },
      },
    ]);
    expect(parsed.data.allow[0]).toMatchObject({
      userId: "3",
      screenName: "Bob",
      screenNameLower: "bob",
      at: 30,
    });
    expect(parsed.data.outbox[0]).toMatchObject({
      listId: "online",
      userId: "1",
      tweetId: "9",
      attempts: 2,
    });
    expect(parsed.data.outbox[0]).not.toHaveProperty("tweetText");

    const legacyDefaults = v1Payload();
    const legacyConfig = legacyDefaults.config as Record<string, unknown>;
    delete legacyConfig.onlineSubmission;
    delete legacyConfig.locale;
    const withDefaults = parsePayload(legacyDefaults);
    expect(withDefaults.config.onlineSubmission).toBe(true);
    expect(withDefaults.config.locale).toBe("auto");

    const badUrl = v1Payload();
    const data = badUrl.data as Record<string, unknown>;
    const overlay = data.overlay as Array<Record<string, unknown>>;
    (overlay[0]!.evidence as Record<string, Record<string, unknown>>)
      .local1!.tweetUrl = "http://[";
    expect(() => parsePayload(badUrl)).toThrow(INVALID);
  });
});

describe("webdav crypto and files", () => {
  it("toBase64/fromBase64 在大数据与分块边界上无损", () => {
    for (const size of [0, 1, 2, 3, 32_766, 32_768, 32_769, 100_000]) {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 7) % 256;
      const encoded = toBase64(bytes);
      expect(fromBase64(encoded)).toEqual(bytes);
    }
  });

  it("seal/open v2 支持明文与加密（AAD 绑定 exportedAt）", async () => {
    const payload = samplePayload();
    const plain = await seal(payload, "");
    expect(plain.version).toBe(2);
    expect(plain.encrypted).toBe(false);
    expect(plain.kdf).toBeUndefined();
    expect(plain.cipher).toBeUndefined();
    expect(await open(JSON.parse(JSON.stringify(plain)), "")).toEqual(payload);

    const encrypted = await seal(payload, "secret");
    expect(encrypted).toMatchObject({
      version: 2,
      encrypted: true,
      kdf: {
        name: "PBKDF2",
        hash: "SHA-256",
        iterations: PBKDF2_ITERATIONS_V2,
      },
      cipher: "AES-256-GCM",
    });
    expect(fromBase64(encrypted.salt!).length).toBe(16);
    expect(fromBase64(encrypted.iv!).length).toBe(12);
    expect(await open(JSON.parse(JSON.stringify(encrypted)), "secret"))
      .toEqual(payload);
    await expect(open(encrypted, "wrong")).rejects.toThrow(DECRYPT_FAILED);
    await expect(
      open({ ...encrypted, exportedAt: encrypted.exportedAt + 1 }, "secret"),
    ).rejects.toThrow(DECRYPT_FAILED);
    await expect(open({
      ...encrypted,
      kdf: { ...encrypted.kdf!, iterations: 100_000 },
    }, "secret")).rejects.toThrow(DECRYPT_FAILED);
  });

  it("open 兼容 v1 明文与 250k 次迭代加密备份", async () => {
    const v1 = v1Payload();
    const plainEnvelope = await makeV1Envelope(v1, "");
    const plainParsed = await open(plainEnvelope, "");
    expect(plainParsed.version).toBe(2);
    expect(plainParsed.data.localEntries).toHaveLength(2);

    const encryptedEnvelope = await makeV1Envelope(v1, "legacy-pass");
    const parsed = await open(encryptedEnvelope, "legacy-pass");
    expect(parsed.version).toBe(2);
    expect(parsed.data.pendingOverrides).toHaveLength(1);
    expect(parsed.data.outbox).toHaveLength(1);
    await expect(open(encryptedEnvelope, "wrong")).rejects.toThrow(
      DECRYPT_FAILED,
    );
  });

  it("exportToFile 只用参数口令，不回退到 WebDAV 口令", async () => {
    await mutateConfig((current) => ({
      subscriptions: ["l1"],
      locale: "zh",
      webdav: { ...current.webdav, passphrase: "webdav-secret" },
    }));
    await saveAccountKey("local-key");
    await mutateState(() => ({
      reasonHistory: { lastUsed: { l1: 5 }, lastSelection: ["l1"] },
    }));
    await addLocalListEntries([
      { listId: "local", userId: "1", screenName: "Alice", addedAt: 1 },
    ]);
    await applyChangesWithMeta("online", [
      { op: "add", userId: "9", at: 1 },
    ], 1, 1);

    const unencryptedContent = await exportToFile("");
    const unencrypted = JSON.parse(unencryptedContent) as BackupEnvelopeV2;
    expect(unencrypted.version).toBe(2);
    expect(unencrypted.encrypted).toBe(false);
    const openedPlain = await open(unencrypted, "");
    expect(Object.hasOwn(openedPlain.config, "webdav")).toBe(false);
    expect(openedPlain.accountKey).toBe("local-key");
    expect(openedPlain.config.locale).toBe("zh");
    expect(openedPlain.reasonHistory).toEqual({
      lastUsed: { l1: 5 },
      lastSelection: ["l1"],
    });
    expect(openedPlain.data.localEntries).toHaveLength(1);
    expect(openedPlain.data).not.toHaveProperty("serverEntries");

    const encryptedContent = await exportToFile("file-pass");
    const encrypted = JSON.parse(encryptedContent) as BackupEnvelopeV2;
    expect(encrypted.encrypted).toBe(true);
    await expect(open(encrypted, "webdav-secret")).rejects.toThrow(
      DECRYPT_FAILED,
    );
    const openedEncrypted = await open(encrypted, "file-pass");
    expect(openedEncrypted.accountKey).toBe("local-key");
  });

  it("mergePayload 合并集合与偏好、合并理由历史、处理密钥冲突", async () => {
    await mutateConfig(() => ({
      subscriptions: ["l-local"],
      enabled: true,
      onlineSubmission: true,
      locale: "en",
      localLists: [{
        id: "keep",
        name: "LocalDef",
        reason: "local reason",
        enabled: true,
        createdAt: 1,
      }],
    }));
    await mutateState(() => ({
      lastSyncAt: 999,
      reasonHistory: { lastUsed: { a: 10 }, lastSelection: ["a"] },
    }));
    await saveAccountKey("key-local");
    await addLocalListEntries([
      { listId: "local", userId: "1", screenName: "Local", addedAt: 1 },
    ]);
    await applyChangesWithMeta("online", [
      { op: "add", userId: "9", at: 1 },
    ], 4, 1);

    const payload = samplePayload({
      config: {
        subscriptions: ["l-backup"],
        enabled: false,
        onlineSubmission: false,
        locale: "zh",
        localLists: [
          {
            id: "keep",
            name: "RemoteDef",
            reason: "remote reason",
            enabled: false,
            createdAt: 2,
          },
          {
            id: "new",
            name: "New",
            reason: "new reason",
            enabled: true,
            createdAt: 3,
          },
        ],
      },
      accountKey: "key-backup",
      reasonHistory: { lastUsed: { a: 20, b: 30 }, lastSelection: ["b"] },
      data: {
        version: 2,
        exportedAt: 50,
        localEntries: [
          { listId: "local", userId: "2", screenName: "Backup", addedAt: 5 },
        ],
        pendingOverrides: [
          { listId: "pending", userId: "8", addedAt: 6 },
        ],
        allow: [{ userId: "7", screenName: "Allowed", at: 7 }],
        outbox: [{
          listId: "online",
          userId: "6",
          tweetId: "5",
          createdAt: 1,
          attempts: 0,
        }],
      },
    });
    const result = await mergePayload(payload);
    expect(result).toEqual({
      ok: true,
      message: "Merged: 1 subscriptions, 1 local list entries, 1 allowed",
      accountKeyConflict: true,
    });
    const config = await loadConfig();
    expect(config.subscriptions).toEqual(["l-local", "l-backup"]);
    expect(config.localLists.map((list) => [list.id, list.name])).toEqual([
      ["keep", "LocalDef"],
      ["new", "New"],
    ]);
    // 非空本地配置不采纳远端偏好
    expect(config.enabled).toBe(true);
    expect(config.onlineSubmission).toBe(true);
    expect(config.locale).toBe("en");
    expect(await loadAccountKey()).toBe("key-local");
    const state = await loadState();
    expect(state.lastSyncAt).toBe(0);
    expect(state.lastSyncError).toBeUndefined();
    expect(state.reasonHistory).toEqual({
      lastUsed: { a: 20, b: 30 },
      lastSelection: ["b"],
    });
    expect(await getListMeta("online")).toBeUndefined();
    expect((await listLocalListEntries("local")).map((item) => item.userId))
      .toEqual(["1", "2"].sort());
    expect(await listPendingOverrides()).toHaveLength(1);
    expect(await listAllowed()).toHaveLength(1);
    expect(await countReportQueue()).toBe(1);

    // useBackup 覆盖本地密钥且不报告冲突
    const backupResult = await mergePayload(
      samplePayload({ accountKey: "key-new" }),
      { accountKeyPolicy: "useBackup" },
    );
    expect(backupResult.accountKeyConflict).toBeUndefined();
    expect(await loadAccountKey()).toBe("key-new");
  });

  it("useBackup 采用备份密钥时重置封禁标记并失效旧密钥校验缓存", async () => {
    const meResponse = () =>
      jsonResponse({
        accountId: "acc",
        credit: 1,
        createdAt: 1,
        blocked: false,
        stats: { reports: 0, approved: 0, rejected: 0 },
      });
    await saveAccountKey("backup-key");
    let meCalls: string[] = [];
    stubFetch((url, init) => {
      if (url.includes("/api/account/me")) {
        meCalls.push(headerValue(init, "authorization"));
        return meResponse();
      }
      throw new Error(`unexpected ${url}`);
    });
    expect(await ensureAccount("en")).toBe("backup-key");
    expect(meCalls).toEqual(["Bearer backup-key"]);

    // 本地当前密钥换成另一把，但 keyCheck 仍缓存着 backup-key 已验证。
    await saveAccountKey("local-key");
    await mutateState(() => ({ accountBanned: true }));
    const merged = await mergePayload(
      samplePayload({ accountKey: "backup-key" }),
      { accountKeyPolicy: "useBackup" },
    );
    expect(merged.accountKeyConflict).toBeUndefined();
    expect(await loadAccountKey()).toBe("backup-key");
    expect((await loadState()).accountBanned).toBe(false);

    meCalls = [];
    stubFetch((url, init) => {
      if (url.includes("/api/account/me")) {
        meCalls.push(headerValue(init, "authorization"));
        return meResponse();
      }
      throw new Error(`unexpected ${url}`);
    });
    expect(await ensureAccount("en")).toBe("backup-key");
    expect(meCalls).toEqual(["Bearer backup-key"]);
    expect(await ensureAccount("en")).toBe("backup-key");
    expect(meCalls).toEqual(["Bearer backup-key"]);
  });

  it("mergePayload 在本地为空壳时采纳远端偏好并接收远端密钥", async () => {
    const payload = samplePayload({
      config: {
        subscriptions: ["l1"],
        enabled: false,
        onlineSubmission: false,
        locale: "ja",
        localLists: [{
          id: "loc",
          name: "Local",
          reason: "Reason",
          enabled: true,
          createdAt: 1,
        }],
      },
      accountKey: "fresh-key",
    });
    const result = await mergePayload(payload);
    expect(result.ok).toBe(true);
    expect(result.accountKeyConflict).toBeUndefined();
    const config = await loadConfig();
    expect(config).toMatchObject({
      subscriptions: ["l1"],
      enabled: false,
      onlineSubmission: false,
      locale: "ja",
    });
    expect(config.localLists).toHaveLength(1);
    expect(await loadAccountKey()).toBe("fresh-key");
  });

  it("exportToFile/importFromFile 完整往返，并正确处理无效文件与错误口令", async () => {
    await mutateConfig(() => ({ subscriptions: ["l1"], locale: "ja" }));
    await saveAccountKey("my-key");
    await addLocalListEntries([
      { listId: "local", userId: "1", screenName: "Alice", addedAt: 1 },
    ]);
    const content = await exportToFile("pass");

    await deleteDatabase();
    resetBrowserMock();
    const badJson = await importFromFile("{not json", "pass");
    expect(badJson).toEqual({ ok: false, message: INVALID });
    const wrongPass = await importFromFile(content, "wrong");
    expect(wrongPass).toEqual({ ok: false, message: DECRYPT_FAILED });
    expect(await loadConfig()).toEqual(normalizeConfig(undefined));

    const imported = await importFromFile(content, "pass");
    expect(imported.ok).toBe(true);
    expect(imported.accountKeyConflict).toBeUndefined();
    expect((await loadConfig()).subscriptions).toEqual(["l1"]);
    expect((await loadConfig()).locale).toBe("ja");
    expect(await loadAccountKey()).toBe("my-key");
    expect(await listLocalListEntries("local")).toHaveLength(1);
  });
});

describe("webdav operations", () => {
  const baseConfig = () =>
    configWithWebdav({
      url: "https://dav.example.com/xlear/",
      username: "user",
      password: "pass",
      passphrase: "pw",
    });

  it("testWebdav 本地化提示、HEAD/GET 回退与 http 警告", async () => {
    const noFetch = stubFetch(() => {
      throw new Error("should not fetch");
    });
    const missing = await testWebdav(configWithWebdav({}));
    expect(missing).toEqual({
      ok: false,
      message: "WebDAV URL is not set",
    });
    expect(noFetch).toHaveLength(0);

    let calls = stubFetch(() => new Response(null, { status: 200 }));
    const https = await testWebdav(baseConfig());
    expect(https).toEqual({ ok: true, message: "Connected" });
    expect(calls[0]!.url).toBe(
      "https://dav.example.com/xlear/xlear-sync.json",
    );
    expect(calls[0]!.init?.method).toBe("HEAD");
    expect(calls[0]!.init?.credentials).toBe("omit");
    expect(headerValue(calls[0]!.init, "authorization")).toBe(
      `Basic ${btoa("user:pass")}`,
    );

    calls = stubFetch(() => new Response(null, { status: 200 }));
    const insecure = await testWebdav(
      configWithWebdav({ url: "http://dav.example.com" }),
    );
    expect(insecure).toMatchObject({ ok: true, insecureHttp: true });

    calls = stubFetch((url, init) =>
      init?.method === "HEAD"
        ? new Response(null, { status: 405 })
        : new Response(null, { status: 404 })
    );
    expect(await testWebdav(baseConfig())).toEqual({
      ok: true,
      message: "Connected",
    });
    expect(calls.map((call) => call.init?.method)).toEqual(["HEAD", "GET"]);

    stubFetch(() => new Response(null, { status: 500 }));
    expect(await testWebdav(baseConfig())).toEqual({
      ok: false,
      message: "Server returned HTTP 500",
    });

    stubFetch(() => {
      throw new Error("offline");
    });
    expect(await testWebdav(baseConfig())).toEqual({
      ok: false,
      message: "offline",
    });
  });

  it("pushToWebdav 使用 If-Match、处理 412/失败、保存 ETag 与模式文案", async () => {
    expect(
      await pushToWebdav(configWithWebdav({})),
    ).toEqual({ ok: false, message: "WebDAV URL is not set" });

    await saveWebdavEtag("etag-old");
    let calls = stubFetch(() =>
      new Response(null, {
        status: 200,
        headers: { etag: "etag-new" },
      })
    );
    const pushed = await pushToWebdav(baseConfig());
    expect(pushed).toEqual({ ok: true, message: "Uploaded (encrypted)" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init?.method).toBe("PUT");
    expect(headerValue(calls[0]!.init, "If-Match")).toBe("etag-old");
    const envelope = JSON.parse(String(calls[0]!.init?.body));
    expect(envelope.version).toBe(2);
    expect(envelope.encrypted).toBe(true);
    expect(await loadWebdavEtag()).toBe("etag-new");

    // force 不带 If-Match；响应没有 etag 时清空保存值
    calls = stubFetch(() => new Response(null, { status: 200 }));
    const forced = await pushToWebdav(baseConfig(), { force: true });
    expect(forced.ok).toBe(true);
    expect(headerValue(calls[0]!.init, "If-Match")).toBe("");
    expect(await loadWebdavEtag()).toBeNull();

    stubFetch(() => new Response(null, { status: 412 }));
    expect(await pushToWebdav(baseConfig())).toEqual({
      ok: false,
      message: "Remote file changed on another device; pull and merge first.",
      conflict: true,
    });

    stubFetch(() => new Response(null, { status: 500 }));
    expect(await pushToWebdav(baseConfig())).toEqual({
      ok: false,
      message: "Upload failed: HTTP 500",
    });

    calls = stubFetch(() => new Response(null, { status: 200 }));
    const plain = await pushToWebdav(
      configWithWebdav({
        url: "https://dav.example.com/xlear/",
        passphrase: "",
      }),
    );
    expect(plain).toEqual({ ok: true, message: "Uploaded (unencrypted)" });
    const plainEnvelope = JSON.parse(String(calls[0]!.init?.body));
    expect(plainEnvelope.encrypted).toBe(false);
  });

  it("pullFromWebdav 下载合并并保存 ETag；404/500/错误口令不落 ETag", async () => {
    expect(await pullFromWebdav(configWithWebdav({}))).toEqual({
      ok: false,
      message: "WebDAV URL is not set",
    });

    stubFetch(() => new Response(null, { status: 404 }));
    expect(await pullFromWebdav(baseConfig())).toEqual({
      ok: false,
      message: "No backup file on the server yet",
    });

    stubFetch(() => new Response(null, { status: 500 }));
    expect(await pullFromWebdav(baseConfig())).toEqual({
      ok: false,
      message: "Download failed: HTTP 500",
    });

    await saveWebdavEtag("etag-old");
    const encrypted = await seal(samplePayload({ accountKey: null }), "pw");
    stubFetch(() =>
      jsonResponse(encrypted, 200, { etag: "etag-remote" })
    );
    const pulled = await pullFromWebdav(baseConfig());
    expect(pulled.ok).toBe(true);
    expect(pulled.message).toBe(
      "Merged: 1 subscriptions, 0 local list entries, 0 allowed",
    );
    expect(await loadWebdavEtag()).toBe("etag-remote");
    expect((await loadConfig()).subscriptions).toEqual(["l1"]);
    expect((await loadState()).lastSyncAt).toBe(0);

    // 错误口令：不覆盖已有 ETag
    const wrong = await seal(samplePayload(), "other-pass");
    stubFetch(() => jsonResponse(wrong, 200, { etag: "should-not-save" }));
    const failed = await pullFromWebdav(baseConfig());
    expect(failed).toEqual({ ok: false, message: DECRYPT_FAILED });
    expect(await loadWebdavEtag()).toBe("etag-remote");

    // 密钥冲突信息随 pull 返回
    const conflictPayload = samplePayload({ accountKey: "remote-key" });
    await mutateConfig(() => ({ subscriptions: ["local-sub"] }));
    await saveAccountKey("local-key");
    stubFetch(async () =>
      jsonResponse(await seal(conflictPayload, "pw"), 200, {
        etag: "etag-conflict",
      })
    );
    const conflict = await pullFromWebdav(baseConfig());
    expect(conflict.ok).toBe(true);
    expect(conflict.accountKeyConflict).toBe(true);
    expect(await loadAccountKey()).toBe("local-key");
  });
});
