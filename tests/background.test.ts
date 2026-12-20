import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { ListSummary } from "../contract/types.ts";
import {
  ALLOWED_X_HOSTS,
  adoptOnlineLocalLists,
  buildStatus,
  classifySender,
  createLocalList,
  deleteLocalList,
  ensureLegacyMigrated,
  getLists,
  handleBackgroundMessage,
  isValidTweetUrl,
  NUMERIC_ID_RE,
  renameLocalList,
  resetBackgroundCachesForTest,
  sanitizeScreenName,
  scheduleAlarms,
  SCREEN_NAME_RE,
  submitBlock,
  SYNC_ALARM,
  OUTBOX_ALARM,
  type SenderInfo,
} from "../src/core/background-handler.ts";
import {
  loadState,
  loadWebdavEtag,
  mutateConfig,
  mutateState,
  saveAccountKey,
  saveWebdavEtag,
  todayKey,
} from "../src/core/config.ts";
import { invalidateKeyCheck, ensureAccount } from "../src/core/account.ts";
import { applyLocale } from "../src/core/locale.ts";
import { REQUIRED_ORIGINS } from "../src/core/permissions.ts";
import {
  addLocalListEntries,
  allowUser,
  applyChangesWithMeta,
  closeDbForTest,
  countPendingOverrides,
  countSubscribedEntries,
  enqueueReport,
  listAllowed,
  listAllMeta,
  listLocalListEntries,
  listPendingOverrides,
  listReportQueue,
  type LocalListEntryRecord,
} from "../src/core/storage.ts";
import {
  browser,
  getAlarmCreateCalls,
  getSentTabMessages,
  getStored,
  grantOrigins,
  resetBrowserMock,
  setMockRuntimeBase,
  setMockTabMessageHandler,
  setMockTabs,
  setMockUiLanguage,
  setStored,
} from "./setup.ts";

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
  resetBackgroundCachesForTest();
  invalidateKeyCheck();
  applyLocale("en");
  await deleteDatabase();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await deleteDatabase();
});

const EXT_ID = "test-ext-id";

function extensionSender(
  path = "popup.html",
  extra: Partial<SenderInfo> = {},
): SenderInfo {
  const base = browser.runtime.getURL("");
  return {
    id: EXT_ID,
    url: `${base}${path}`,
    origin: base.replace(/\/+$/, ""),
    frameId: 0,
    ...extra,
  };
}

function optionsTabSender(path = "options.html"): SenderInfo {
  const base = browser.runtime.getURL("");
  return {
    id: EXT_ID,
    url: `${base}${path}`,
    origin: base.replace(/\/+$/, ""),
    frameId: 0,
    tab: { id: 7, url: `${base}${path}` },
  };
}

function contentSender(url = "https://x.com/home"): SenderInfo {
  return {
    id: EXT_ID,
    url,
    frameId: 0,
    tab: { id: 5, url },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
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
    return headers.find(([key]) =>
      key.toLowerCase() === name.toLowerCase()
    )?.[1] ?? "";
  }
  const record = headers as Record<string, string>;
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === name.toLowerCase()) return value;
  }
  return "";
}

function catalogList(id: string): ListSummary {
  return {
    id,
    name: `List ${id}`,
    reason: `Reason ${id}`,
    entryCount: 0,
    subscriberCount: 1,
    version: 1,
    updatedAt: 1,
  };
}

function storedRuntime(): Record<string, unknown> {
  return (getStored("runtime") ?? {}) as Record<string, unknown>;
}

describe("classifySender and authorization gateway", () => {
  it("拒绝缺失、错误 id、非 X 页面与嵌套 iframe", () => {
    expect(classifySender(undefined)).toBe("denied");
    expect(classifySender(null)).toBe("denied");
    expect(classifySender({
      id: "wrong-id",
      url: browser.runtime.getURL("popup.html"),
      frameId: 0,
    })).toBe("denied");
    expect(classifySender({
      id: EXT_ID,
      url: "https://evil.example/page",
      frameId: 0,
      tab: { id: 1, url: "https://evil.example/page" },
    })).toBe("denied");
    expect(classifySender({
      id: EXT_ID,
      url: "http://x.com/home",
      frameId: 0,
      tab: { id: 1, url: "http://x.com/home" },
    })).toBe("denied");
    expect(classifySender({
      ...contentSender(),
      frameId: 1,
    })).toBe("denied");
    expect(classifySender({
      ...extensionSender(),
      frameId: 1,
    })).toBe("denied");
  });

  it("接受 chrome-extension 与 moz-extension 顶层页面（含带 tab 的选项页/首启页）", () => {
    expect(classifySender(extensionSender("popup.html"))).toBe("extension");
    expect(classifySender(optionsTabSender("options.html"))).toBe("extension");
    expect(classifySender(optionsTabSender("onboarding.html"))).toBe(
      "extension",
    );

    setMockRuntimeBase("moz-extension://moz-uuid/");
    const mozBase = browser.runtime.getURL("");
    expect(mozBase).toBe("moz-extension://moz-uuid/");
    expect(classifySender({
      id: EXT_ID,
      url: "moz-extension://moz-uuid/options.html",
      origin: "null",
      frameId: 0,
      tab: { id: 2, url: "moz-extension://moz-uuid/options.html" },
    })).toBe("extension");
    expect(classifySender({
      id: EXT_ID,
      url: "moz-extension://moz-uuid/onboarding.html",
      origin: "moz-extension://moz-uuid",
      frameId: 0,
      tab: { id: 3, url: "moz-extension://moz-uuid/onboarding.html" },
    })).toBe("extension");
    expect(classifySender(contentSender("https://mobile.x.com/home"))).toBe(
      "content",
    );
  });

  it("内容脚本越权调用特权消息一律拒绝", async () => {
    const sender = contentSender();
    const forbidden = [
      { type: "getConfig" },
      { type: "exportBackup", passphrase: "" },
      { type: "clearAll" },
      { type: "webdavSync", direction: "push" },
      { type: "updateConfig", patch: { enabled: false } },
      { type: "toggleSubscription", listId: "l1", subscribed: true },
      { type: "createLocalList", name: "n", reason: "r" },
      { type: "status" },
    ];
    for (const message of forbidden) {
      await expect(handleBackgroundMessage(message, sender)).rejects.toThrow(
        "Forbidden message for content script",
      );
    }
    await expect(handleBackgroundMessage({ type: "status" }, undefined))
      .rejects.toThrow("Unauthorized sender");
    await expect(handleBackgroundMessage(null, sender)).rejects.toThrow(
      "Invalid message",
    );
    await expect(handleBackgroundMessage({ type: 1 }, sender)).rejects.toThrow(
      "Invalid message",
    );
  });

  it("内容脚本可使用允许的消息且 lists 忽略 force", async () => {
    const sender = contentSender();
    const fetchCalls = stubFetch((url) => {
      if (url.endsWith("/api/lists")) {
        return jsonResponse({ lists: [catalogList("l1")], generatedAt: 1 });
      }
      return jsonResponse({});
    });
    await mutateConfig(() => ({ subscriptions: ["l1"] }));
    setMockTabs([{ id: 1, url: "https://x.com/home" }]);

    const bootstrap = await handleBackgroundMessage(
      { type: "contentBootstrap" },
      sender,
    ) as Record<string, unknown>;
    expect(bootstrap.enabled).toBe(true);
    expect(Array.isArray(bootstrap.subscriptions)).toBe(true);

    const match = await handleBackgroundMessage(
      { type: "match", userIds: [] },
      sender,
    );
    expect(match).toEqual({ matches: [] });
    const byNames = await handleBackgroundMessage(
      { type: "matchByScreenNames", handles: [] },
      sender,
    );
    expect(byNames).toEqual({ matches: [] });
    const history = await handleBackgroundMessage(
      { type: "reasonHistory" },
      sender,
    );
    expect(history).toHaveProperty("history");

    await handleBackgroundMessage({
      type: "allow",
      userId: "123",
      screenName: "@Alice",
    }, sender);
    await handleBackgroundMessage({
      type: "countHidden",
      userIds: ["1", "bad"],
    }, sender);
    const submitted = await handleBackgroundMessage({
      type: "submitBlock",
      userId: "42",
      tweetId: "99",
      listIds: [],
    }, sender) as { localCount: number; pendingCount: number };
    expect(submitted.localCount).toBe(0);
    expect(submitted.pendingCount).toBe(0);

    await handleBackgroundMessage({ type: "lists" }, sender);
    expect(fetchCalls).toHaveLength(1);
    // 内容脚本即使传 force:true 也不得绕过缓存强制联网。
    await handleBackgroundMessage(
      { type: "lists", force: true },
      sender,
    );
    expect(fetchCalls).toHaveLength(1);
  });
});

describe("contentBootstrap privacy", () => {
  it("永远不下发 webdav 配置与 accountKey", async () => {
    await mutateConfig(() => ({
      subscriptions: ["s1"],
      localLists: [{
        id: "local-1",
        name: "Mine",
        reason: "Because",
        enabled: true,
        createdAt: 1,
      }],
      webdav: {
        url: "https://dav.example.com/",
        username: "dav-user",
        password: "dav-password",
        passphrase: "dav-passphrase",
      },
    }));
    await saveAccountKey("secret-account-key");
    await addLocalListEntries([{
      listId: "local-1",
      userId: "77",
      addedAt: 1,
    }]);

    const response = await handleBackgroundMessage(
      { type: "contentBootstrap" },
      contentSender(),
    ) as Record<string, unknown>;
    expect(response).toMatchObject({
      enabled: true,
      onlineSubmission: true,
      locale: "auto",
      resolvedLocale: "en",
      subscriptions: ["s1"],
      local: [{
        id: "local-1",
        name: "Mine",
        reason: "Because",
        entries: 1,
        enabled: true,
      }],
    });
    expect("webdav" in response).toBe(false);
    expect("accountKey" in response).toBe(false);
    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain("dav-password");
    expect(serialized).not.toContain("dav-passphrase");
    expect(serialized).not.toContain("secret-account-key");
  });
});

describe("strict input validation", () => {
  it("校验数字 id、tweet URL 与屏幕名校验规则", () => {
    expect(NUMERIC_ID_RE.test("123")).toBe(true);
    expect(NUMERIC_ID_RE.test("12a")).toBe(false);
    expect(SCREEN_NAME_RE.test("Alice_1")).toBe(true);
    expect(SCREEN_NAME_RE.test("bad-name")).toBe(false);
    expect(ALLOWED_X_HOSTS.has("x.com")).toBe(true);
    expect(sanitizeScreenName("  @@@Alice_1 ")).toBe("Alice_1");
    expect(sanitizeScreenName("bad name")).toBeUndefined();
    expect(sanitizeScreenName(undefined)).toBeUndefined();
    expect(isValidTweetUrl("https://x.com/alice/status/123", "123")).toBe(
      true,
    );
    expect(isValidTweetUrl("https://mobile.x.com/i/web/status/123", "123"))
      .toBe(true);
    expect(isValidTweetUrl("javascript:alert(1)", "123")).toBe(false);
    expect(isValidTweetUrl("https://evil.com/alice/status/123", "123"))
      .toBe(false);
    expect(isValidTweetUrl("https://x.com/alice/status/999", "123")).toBe(
      false,
    );
    expect(isValidTweetUrl("http://x.com/alice/status/123", "123")).toBe(
      false,
    );
  });

  it("submitBlock 拒绝非数字 id、恶意 URL 与不匹配的帖子 id", async () => {
    await expect(submitBlock({
      type: "submitBlock",
      userId: "abc",
      tweetId: "123",
      listIds: [],
    })).rejects.toThrow("Invalid user id");
    await expect(submitBlock({
      type: "submitBlock",
      userId: "1",
      tweetId: "t123",
      listIds: [],
    })).rejects.toThrow("Invalid tweet id");
    await expect(submitBlock({
      type: "submitBlock",
      userId: "1",
      tweetId: "123",
      tweetUrl: "javascript:alert(1)",
      listIds: [],
    })).rejects.toThrow("Invalid tweet URL");
    await expect(submitBlock({
      type: "submitBlock",
      userId: "1",
      tweetId: "123",
      tweetUrl: "https://evil.com/1/status/123",
      listIds: [],
    })).rejects.toThrow("Invalid tweet URL");
    await expect(submitBlock({
      type: "submitBlock",
      userId: "1",
      tweetId: "123",
      tweetUrl: "https://x.com/1/status/999",
      listIds: [],
    })).rejects.toThrow("Invalid tweet URL");
    await expect(submitBlock({
      type: "submitBlock",
      userId: "1",
      tweetId: "123",
      listIds: "not-array" as unknown as string[],
    })).rejects.toThrow("Invalid list ids");
    await expect(handleBackgroundMessage({
      type: "allow",
      userId: "not-numeric",
    }, contentSender())).rejects.toThrow("Invalid user id");
    await expect(handleBackgroundMessage({
      type: "match",
      userIds: "not-array" as unknown as string[],
    }, contentSender())).rejects.toThrow("Invalid user ids");
    await expect(handleBackgroundMessage({
      type: "countHidden",
      userIds: "not-array" as unknown as string[],
    }, contentSender())).rejects.toThrow("Invalid user ids");
  });

  it("allow 保存清理后的 @handle，match 与 countHidden 只处理合法 id", async () => {
    await handleBackgroundMessage({
      type: "allow",
      userId: "55",
      screenName: "  @@@Alice_1 ",
    }, contentSender());
    const allowed = await listAllowed();
    expect(allowed).toHaveLength(1);
    expect(allowed[0]).toMatchObject({
      userId: "55",
      screenName: "Alice_1",
      screenNameLower: "alice_1",
    });

    await mutateConfig(() => ({
      localLists: [{
        id: "local-1",
        name: "Mine",
        reason: "Because",
        enabled: true,
        createdAt: 1,
      }],
    }));
    await addLocalListEntries([
      { listId: "local-1", userId: "123", addedAt: 1 },
      { listId: "local-1", userId: "abc", addedAt: 1 },
    ]);
    const match = await handleBackgroundMessage({
      type: "match",
      userIds: ["123", "abc", "../", "123"],
    }, contentSender());
    expect(match).toEqual({
      matches: [{ userId: "123", lists: ["local-1"] }],
    });

    await handleBackgroundMessage({
      type: "countHidden",
      userIds: ["123", "abc", "9"],
    }, contentSender());
    const state = await loadState();
    expect(state.counters.hiddenAccounts.sort()).toEqual(["123", "9"]);
  });
});

describe("submitBlock atomicity", () => {
  function reportFetch() {
    return stubFetch((url, init) => {
      if (url.endsWith("/api/account/me")) {
        return jsonResponse({
          accountId: "acc",
          credit: 1,
          createdAt: 1,
          blocked: false,
          stats: { reports: 0, approved: 0, rejected: 0 },
        });
      }
      if (url.endsWith("/api/reports")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          listIds?: string[];
        };
        return jsonResponse({
          results: (body.listIds ?? []).map((listId) => ({
            listId,
            status: "accepted",
          })),
        });
      }
      return jsonResponse({});
    });
  }

  it("拆分本地与在线列表、移除旧 allow、记录理由历史并通知标签页", async () => {
    await mutateConfig(() => ({
      subscriptions: ["remote-1"],
      localLists: [
        {
          id: "local-1",
          name: "Local",
          reason: "Because",
          enabled: true,
          createdAt: 1,
        },
        {
          id: "local-off",
          name: "Off",
          reason: "Because",
          enabled: false,
          createdAt: 1,
        },
      ],
      onlineSubmission: true,
    }));
    await saveAccountKey("key-1");
    await allowUser("42", "OldName");
    const calls = reportFetch();
    setMockTabs([{ id: 1, url: "https://x.com/home" }]);

    const response = await handleBackgroundMessage({
      type: "submitBlock",
      userId: "42",
      screenName: " @@@NewName ",
      tweetId: "999",
      tweetUrl: "https://x.com/u/status/999",
      listIds: ["local-1", "local-off", "remote-1", "unknown", "local-1"],
    }, contentSender()) as {
      localCount: number;
      pendingCount: number;
      submitted: boolean;
      results: { listId: string; status: string }[];
    };

    expect(response.localCount).toBe(1);
    expect(response.pendingCount).toBe(1);
    expect(response.submitted).toBe(true);
    expect(response.results).toEqual([
      { listId: "remote-1", status: "accepted" },
    ]);

    const local = await listLocalListEntries("local-1");
    expect(local).toHaveLength(1);
    expect(local[0]).toMatchObject({
      listId: "local-1",
      userId: "42",
      screenName: "NewName",
      evidence: { tweetId: "999", tweetUrl: "https://x.com/u/status/999" },
    });
    expect(await listLocalListEntries("local-off")).toHaveLength(0);

    const pending = await listPendingOverrides();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      listId: "remote-1",
      userId: "42",
      screenName: "NewName",
      evidence: { tweetId: "999", tweetUrl: "https://x.com/u/status/999" },
    });

    expect(await listAllowed()).toHaveLength(0);
    const state = await loadState();
    expect(state.reasonHistory.lastSelection).toEqual([
      "local-1",
      "remote-1",
    ]);
    expect(getSentTabMessages()).toContainEqual({
      tabId: 1,
      message: { type: "refresh" },
    });

    const reportsCall = calls.find((call) => call.url.endsWith("/api/reports"));
    expect(reportsCall).toBeDefined();
    expect(JSON.parse(String(reportsCall!.init?.body))).toEqual({
      target: { userId: "42", screenName: "NewName" },
      listIds: ["remote-1"],
      tweet: {
        id: "999",
        url: "https://x.com/u/status/999",
        capturedAt: expect.any(String),
      },
    });
  });

  it("在线提交关闭时仍写本地与待复核覆盖，但 submitted=false 且不联网", async () => {
    await mutateConfig(() => ({
      subscriptions: ["remote-1"],
      localLists: [{
        id: "local-1",
        name: "Local",
        reason: "Because",
        enabled: true,
        createdAt: 1,
      }],
      onlineSubmission: false,
    }));
    const calls = stubFetch(() => {
      throw new Error("should not fetch");
    });

    const response = await handleBackgroundMessage({
      type: "submitBlock",
      userId: "7",
      tweetId: "88",
      listIds: ["local-1", "remote-1"],
    }, contentSender()) as {
      localCount: number;
      pendingCount: number;
      submitted: boolean;
      results: unknown[];
    };

    expect(response).toMatchObject({
      localCount: 1,
      pendingCount: 1,
      submitted: false,
      results: [],
    });
    expect(await listLocalListEntries("local-1")).toHaveLength(1);
    expect(await listPendingOverrides()).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });
});

describe("toggleSubscription atomic behavior", () => {
  it("并发勾选两个列表都保留、忽略本地列表 id，并维护同步告警", async () => {
    await mutateConfig(() => ({
      localLists: [{
        id: "local-1",
        name: "Local",
        reason: "Because",
        enabled: true,
        createdAt: 1,
      }],
    }));
    const sender = extensionSender();

    await Promise.all([
      handleBackgroundMessage({
        type: "toggleSubscription",
        listId: "a",
        subscribed: true,
      }, sender),
      handleBackgroundMessage({
        type: "toggleSubscription",
        listId: "b",
        subscribed: true,
      }, sender),
    ]);
    let config = (await handleBackgroundMessage(
      { type: "getConfig" },
      sender,
    ) as { config: { subscriptions: string[] } }).config;
    expect(config.subscriptions.sort()).toEqual(["a", "b"]);

    await handleBackgroundMessage({
      type: "toggleSubscription",
      listId: "a",
      subscribed: true,
    }, sender);
    config = (await handleBackgroundMessage(
      { type: "getConfig" },
      sender,
    ) as { config: { subscriptions: string[] } }).config;
    expect(config.subscriptions.sort()).toEqual(["a", "b"]);

    await handleBackgroundMessage({
      type: "toggleSubscription",
      listId: "local-1",
      subscribed: true,
    }, sender);
    config = (await handleBackgroundMessage(
      { type: "getConfig" },
      sender,
    ) as { config: { subscriptions: string[] } }).config;
    expect(config.subscriptions.sort()).toEqual(["a", "b"]);

    expect(await browser.alarms.get(SYNC_ALARM)).toBeDefined();
    expect(
      getAlarmCreateCalls().filter((call) => call.name === SYNC_ALARM),
    ).toHaveLength(1);

    await handleBackgroundMessage({
      type: "toggleSubscription",
      listId: "a",
      subscribed: false,
    }, sender);
    await handleBackgroundMessage({
      type: "toggleSubscription",
      listId: "b",
      subscribed: false,
    }, sender);
    expect(await browser.alarms.get(SYNC_ALARM)).toBeUndefined();
  });
});

describe("local list management", () => {
  it("校验名称 60 / 理由 300、使用本地化错误，删除时清空条目", async () => {
    await mutateConfig(() => ({ locale: "zh" }));
    const sender = extensionSender();

    await expect(createLocalList("", "理由")).rejects.toThrow(
      "名称与理由不能为空",
    );
    await expect(createLocalList("名", "")).rejects.toThrow(
      "名称与理由不能为空",
    );
    await expect(createLocalList("a".repeat(61), "理由")).rejects.toThrow(
      "列表名称（最多 60 字）或理由（最多 300 字）过长",
    );
    await expect(createLocalList("名", "r".repeat(301))).rejects.toThrow(
      "列表名称（最多 60 字）或理由（最多 300 字）过长",
    );
    await expect(handleBackgroundMessage({
      type: "renameLocalList",
      id: "missing",
      name: "名",
      reason: "理由",
    }, sender)).rejects.toThrow("本地列表不存在");

    const calls = stubFetch((url) => {
      if (url.endsWith("/api/candidates")) return jsonResponse({ ok: true });
      return jsonResponse({});
    });

    const created = await handleBackgroundMessage({
      type: "createLocalList",
      name: "  我的名单  ",
      reason: "  机器人  ",
    }, sender) as { id: string };
    expect(created.id.length).toBeGreaterThan(0);
    const config = await mutateConfig(() => ({}));
    const list = config.localLists.find((item) => item.id === created.id);
    expect(list).toMatchObject({ name: "我的名单", reason: "机器人", enabled: true });

    await new Promise((resolve) => setTimeout(resolve, 0));
    const candidate = calls.find((call) =>
      call.url.endsWith("/api/candidates")
    );
    expect(candidate).toBeDefined();
    expect(JSON.parse(String(candidate!.init?.body))).toMatchObject({
      id: created.id,
      name: "我的名单",
      reason: "机器人",
      locale: "zh",
    });

    await expect(handleBackgroundMessage({
      type: "renameLocalList",
      id: created.id,
      name: "x".repeat(61),
      reason: "r",
    }, sender)).rejects.toThrow("过长");
    await expect(handleBackgroundMessage({
      type: "renameLocalList",
      id: created.id,
      name: "",
      reason: "r",
    }, sender)).rejects.toThrow("不能为空");

    const renamed = await handleBackgroundMessage({
      type: "renameLocalList",
      id: created.id,
      name: "新名称",
      reason: "新理由",
    }, sender);
    expect(renamed).toEqual({ ok: true });
    expect((await mutateConfig(() => ({}))).localLists[0]).toMatchObject({
      name: "新名称",
      reason: "新理由",
    });

    await addLocalListEntries([{
      listId: created.id,
      userId: "1",
      addedAt: 1,
    }]);
    expect(await listLocalListEntries(created.id)).toHaveLength(1);
    const deleted = await handleBackgroundMessage({
      type: "deleteLocalList",
      id: created.id,
    }, sender);
    expect(deleted).toEqual({ ok: true });
    expect(await listLocalListEntries(created.id)).toHaveLength(0);
    expect(
      (await mutateConfig(() => ({}))).localLists.some((item) =>
        item.id === created.id
      ),
    ).toBe(false);
    expect(await handleBackgroundMessage({
      type: "deleteLocalList",
      id: created.id,
    }, sender)).toEqual({ ok: false });
  });
});

describe("scheduleAlarms", () => {
  it("重复调用不会重置已创建的 OUTBOX_ALARM", async () => {
    await mutateConfig(() => ({ subscriptions: ["l1"] }));
    await scheduleAlarms();
    await scheduleAlarms();
    await scheduleAlarms();

    const calls = getAlarmCreateCalls();
    expect(calls.filter((call) => call.name === OUTBOX_ALARM)).toHaveLength(1);
    expect(calls.filter((call) => call.name === SYNC_ALARM)).toHaveLength(1);
    const outbox = calls.find((call) => call.name === OUTBOX_ALARM);
    expect(outbox?.info).toEqual({
      periodInMinutes: 15,
      delayInMinutes: 2,
    });

    await mutateConfig(() => ({ subscriptions: [] }));
    await scheduleAlarms();
    expect(await browser.alarms.get(SYNC_ALARM)).toBeUndefined();
    expect(
      getAlarmCreateCalls().filter((call) => call.name === OUTBOX_ALARM),
    ).toHaveLength(1);
  });
});

describe("getLists locale cache", () => {
  it("用具体语言请求目录，语言变化时清掉内存与 storage.local.catalog", async () => {
    await mutateConfig(() => ({ locale: "auto" }));
    setMockUiLanguage("ja");
    const calls = stubFetch((url) => {
      if (url.endsWith("/api/lists")) {
        return jsonResponse({ lists: [catalogList("l1")], generatedAt: 1 });
      }
      return jsonResponse({});
    });

    await getLists();
    expect(calls).toHaveLength(1);
    expect(headerValue(calls[0]!.init, "accept-language")).toBe(
      "ja, en;q=0.8",
    );
    const stored = getStored("catalog") as { locale: string };
    expect(stored.locale).toBe("ja");

    // 缓存未过期时不再请求。
    await getLists(false);
    expect(calls).toHaveLength(1);

    await handleBackgroundMessage({
      type: "updateConfig",
      patch: { locale: "zh" },
    }, extensionSender());
    expect(getStored("catalog")).toBeUndefined();

    await getLists(false);
    expect(calls).toHaveLength(2);
    expect(headerValue(calls[1]!.init, "accept-language")).toBe(
      "zh, en;q=0.8",
    );
  });
});

describe("adoptOnlineLocalLists", () => {
  it("条目转入待复核；仅启用的列表订阅并上传证据", async () => {
    await mutateConfig(() => ({
      subscriptions: ["existing"],
      localLists: [
        {
          id: "enabled-list",
          name: "Enabled",
          reason: "Because",
          enabled: true,
          createdAt: 1,
        },
        {
          id: "disabled-list",
          name: "Disabled",
          reason: "Because",
          enabled: false,
          createdAt: 1,
        },
      ],
      onlineSubmission: true,
    }));
    const entries: LocalListEntryRecord[] = [
      {
        listId: "enabled-list",
        userId: "1",
        screenName: "Alice",
        addedAt: 10,
        evidence: { tweetId: "100", tweetUrl: "https://x.com/a/status/100" },
      },
      {
        listId: "enabled-list",
        userId: "2",
        addedAt: 20,
      },
      {
        listId: "disabled-list",
        userId: "3",
        addedAt: 30,
        evidence: { tweetId: "300" },
      },
    ];
    await addLocalListEntries(entries);

    const queued = await adoptOnlineLocalLists([
      catalogList("enabled-list"),
      catalogList("disabled-list"),
    ]);
    expect(queued).toBe(1);

    const config = await mutateConfig(() => ({}));
    expect(config.localLists).toHaveLength(0);
    expect(config.subscriptions.sort()).toEqual(["enabled-list", "existing"]);
    expect(await listLocalListEntries()).toHaveLength(0);

    const pending = await listPendingOverrides();
    expect(pending.map((item) => `${item.listId}:${item.userId}`).sort())
      .toEqual([
        "disabled-list:3",
        "enabled-list:1",
        "enabled-list:2",
      ]);

    const outbox = await listReportQueue();
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      listId: "enabled-list",
      userId: "1",
      tweetId: "100",
      tweetUrl: "https://x.com/a/status/100",
    });
    expect(outbox.some((item) => item.listId === "disabled-list")).toBe(false);
  });
});

describe("clearAll", () => {
  it("在维护锁内不死锁地清空全部状态，并并行向所有 X 标签页广播", async () => {
    await mutateConfig(() => ({
      subscriptions: ["l1"],
      localLists: [{
        id: "local-1",
        name: "Local",
        reason: "Because",
        enabled: true,
        createdAt: 1,
      }],
    }));
    await mutateState(() => ({
      lastSyncAt: 123,
      lastSyncError: "old",
      accountBanned: true,
      listVersions: { l1: { version: 1, lastSyncAt: 1, entries: 1 } },
      reasonHistory: { lastUsed: { l1: 10 }, lastSelection: ["l1"] },
      counters: { day: "2000-01-01", hiddenAccounts: ["5"] },
    }));
    await saveAccountKey("same-key");
    await saveWebdavEtag("etag-1");
    setStored("catalog", { at: 1, locale: "en", lists: [] });
    await applyChangesWithMeta("l1", [{ op: "add", userId: "1" }], 1);
    await addLocalListEntries([{ listId: "local-1", userId: "2", addedAt: 1 }]);
    await allowUser("3");
    await enqueueReport({
      listId: "l1",
      userId: "4",
      tweetId: "5",
      createdAt: 1,
      attempts: 0,
    });

    // 先缓存一次成功校验，验证 clearAll 会 invalidateKeyCheck。
    let meCalls = 0;
    stubFetch((url) => {
      if (url.endsWith("/api/account/me")) {
        meCalls++;
        return jsonResponse({
          accountId: "acc",
          credit: 1,
          createdAt: 1,
          blocked: false,
          stats: { reports: 0, approved: 0, rejected: 0 },
        });
      }
      return jsonResponse({});
    });
    await ensureAccount("en");
    await ensureAccount("en");
    expect(meCalls).toBe(1);

    setMockTabs([
      { id: 1, url: "https://x.com/home" },
      { id: 2, url: "https://x.com/home" },
      { id: 3, url: "https://mobile.x.com/home" },
    ]);
    setMockTabMessageHandler((tabId) => {
      if (tabId === 1) throw new Error("tab closed");
      return undefined;
    });

    const result = await handleBackgroundMessage(
      { type: "clearAll" },
      extensionSender(),
    );
    expect(result).toEqual({ ok: true });

    expect(await countSubscribedEntries(["l1"])).toBe(0);
    expect(await countPendingOverrides()).toBe(0);
    expect(await listLocalListEntries()).toHaveLength(0);
    expect(await listAllowed()).toHaveLength(0);
    expect(await listReportQueue()).toHaveLength(0);
    expect(await listAllMeta()).toHaveLength(0);
    expect(getStored("catalog")).toBeUndefined();
    expect(await loadWebdavEtag()).toBeNull();

    const runtime = storedRuntime();
    expect(runtime.accountBanned).toBe(false);
    expect(runtime.lastSyncAt).toBe(0);
    expect(runtime.lastSyncError).toBeUndefined();
    expect(runtime.listVersions).toBeUndefined();
    expect(runtime.counters).toMatchObject({ hiddenAccounts: [] });
    expect(runtime.reasonHistory).toEqual({
      lastUsed: {},
      lastSelection: [],
    });

    const messages = getSentTabMessages();
    expect(messages.map((entry) => entry.tabId).sort()).toEqual([1, 2, 3]);
    for (const entry of messages) {
      expect(entry.message).toEqual({ type: "refresh", clear: true });
    }

    await ensureAccount("en");
    expect(meCalls).toBe(2);
  });
});

describe("buildStatus", () => {
  it("分别统计订阅条目、待复核、本地条目、活跃列表数与封禁状态", async () => {
    await mutateConfig(() => ({
      subscriptions: ["l1", "l2"],
      localLists: [
        {
          id: "local-on",
          name: "On",
          reason: "Because",
          enabled: true,
          createdAt: 1,
        },
        {
          id: "local-off",
          name: "Off",
          reason: "Because",
          enabled: false,
          createdAt: 1,
        },
      ],
      enabled: true,
      onlineSubmission: false,
    }));
    await mutateState(() => ({
      accountBanned: true,
      lastSyncAt: 42,
      lastSyncError: "boom",
      counters: { day: todayKey(), hiddenAccounts: ["1", "2"] },
    }));
    await applyChangesWithMeta("l1", [
      { op: "add", userId: "1" },
      { op: "add", userId: "2" },
    ], 1);
    await applyChangesWithMeta("l2", [{ op: "add", userId: "3" }], 1);
    // 未订阅列表的条目不应计入 entries。
    await applyChangesWithMeta("l3", [{ op: "add", userId: "9" }], 1);
    await addLocalListEntries([
      { listId: "local-on", userId: "1", addedAt: 1 },
      { listId: "local-on", userId: "2", addedAt: 1 },
      { listId: "local-off", userId: "3", addedAt: 1 },
    ]);
    await addLocalListEntries([]);
    await allowUser("9");
    await enqueueReport({
      listId: "l1",
      userId: "100",
      tweetId: "200",
      createdAt: 1,
      attempts: 0,
    });
    // 直接写两条待复核覆盖。
    const pending = await import("../src/core/storage.ts");
    await pending.addPendingOverrides([
      { listId: "l1", userId: "4", addedAt: 1 },
      { listId: "l1", userId: "5", addedAt: 1 },
    ]);

    const status = await handleBackgroundMessage(
      { type: "status" },
      extensionSender(),
    );
    expect(status).toMatchObject({
      enabled: true,
      onlineSubmission: false,
      lastSyncAt: 42,
      lastSyncError: "boom",
      entries: 3,
      pendingOverrides: 2,
      localEntries: 3,
      activeListCount: 3,
      outbox: 1,
      hasAccount: false,
      accountBanned: true,
    });
    expect((status as { counters: { hiddenAccounts: string[] } }).counters)
      .toEqual({ day: todayKey(), hiddenAccounts: ["1", "2"] });
  });
});

describe("diagnose", () => {
  it("包含站点权限检查，并优先选择活动中的时间线标签页", async () => {
    grantOrigins(REQUIRED_ORIGINS);
    setMockTabs([
      { id: 1, url: "https://x.com/settings", active: true },
      { id: 2, url: "https://x.com/home", active: false },
      { id: 3, url: "https://x.com/notifications", active: true },
    ]);
    let chosenTabId: number | undefined;
    setMockTabMessageHandler((tabId) => {
      chosenTabId = tabId;
      return {
        url: `https://x.com/tab-${tabId}`,
        checks: [{ name: "tweet", ok: true }],
      };
    });

    const response = await handleBackgroundMessage(
      { type: "diagnose" },
      extensionSender(),
    ) as {
      url: string;
      checks: { name: string; ok: boolean; detail?: string }[];
    };
    expect(chosenTabId).toBe(3);
    expect(response.url).toBe("https://x.com/tab-3");
    expect(response.checks[0]).toEqual({
      name: "Host permissions",
      ok: true,
      detail: "X and Xlear server granted",
    });
    expect(response.checks).toHaveLength(2);

    await browser.permissions.remove({ origins: REQUIRED_ORIGINS });
    const missing = await handleBackgroundMessage(
      { type: "diagnose" },
      extensionSender(),
    ) as { checks: { name: string; ok: boolean; detail?: string }[] };
    expect(missing.checks[0]).toEqual({
      name: "Host permissions",
      ok: false,
      detail: "Missing host permissions for X or Xlear server",
    });
  });
});

// 额外保持若干导出在测试中的直接可调用性，避免类型与行为回归被入口层掩盖。
describe("exported helpers remain callable", () => {
  it("renameLocalList、deleteLocalList、submitBlock 与 ensureLegacyMigrated 可直接调用", async () => {
    await ensureLegacyMigrated();
    await mutateConfig(() => ({
      localLists: [{
        id: "direct-list",
        name: "List",
        reason: "Reason",
        enabled: true,
        createdAt: 1,
      }],
    }));
    expect(await renameLocalList("direct-list", "Renamed", "Reason"))
      .toEqual({ ok: true });
    expect(await deleteLocalList("direct-list")).toEqual({ ok: true });
    expect(await submitBlock({
      type: "submitBlock",
      userId: "1",
      tweetId: "2",
      listIds: [],
    })).toMatchObject({ localCount: 0, pendingCount: 0 });
  });
});
