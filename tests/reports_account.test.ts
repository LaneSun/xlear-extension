import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  createAccount,
  fetchLists,
  fetchMe,
  submitCandidate,
  submitReports,
} from "../src/core/api.ts";
import {
  AccountBannedError,
  ensureAccount,
  invalidateKeyCheck,
} from "../src/core/account.ts";
import {
  loadAccountKey,
  loadState,
  mutateConfig,
  mutateState,
  saveAccountKey,
} from "../src/core/config.ts";
import {
  enqueueAdoptedReports,
  flushOutbox,
  outboxSize,
  submitBlockReport,
} from "../src/core/reports.ts";
import { SubmissionDisabledError } from "../src/core/submission.ts";
import {
  closeDbForTest,
  countReportQueue,
  enqueueReport,
  listReportQueue,
  updateReport,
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
  invalidateKeyCheck();
  await deleteDatabase();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await deleteDatabase();
});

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

async function primeKey(key = "key-1"): Promise<void> {
  await saveAccountKey(key);
  vi.stubGlobal("fetch", async () =>
    jsonResponse({
      accountId: "acc",
      credit: 10,
      createdAt: 1,
      blocked: false,
      stats: { reports: 0, approved: 0, rejected: 0 },
    }));
  expect(await ensureAccount("en")).toBe(key);
}

function acceptedFor(listIds: string[]) {
  return {
    results: listIds.map((listId) => ({ listId, status: "accepted" })),
  };
}

function headerValue(init: RequestInit | undefined, name: string): string {
  const headers = init?.headers;
  if (!headers) return "";
  if (headers instanceof Headers) return headers.get(name) ?? "";
  if (Array.isArray(headers)) {
    return headers.find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1] ?? "";
  }
  const record = headers as Record<string, string>;
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === name.toLowerCase()) return value;
  }
  return "";
}

describe("api client", () => {
  it("每次请求按配置解析具体语言，并允许显式 locale 覆盖", async () => {
    await mutateConfig(() => ({ locale: "zh" }));
    const calls = stubFetch(() => jsonResponse({ lists: [], generatedAt: 1 }));
    await fetchLists();
    await fetchLists("ja");
    expect(headerValue(calls[0]!.init, "accept-language")).toBe(
      "zh, en;q=0.8",
    );
    expect(headerValue(calls[1]!.init, "accept-language")).toBe(
      "ja, en;q=0.8",
    );
    for (const call of calls) {
      expect(call.init?.credentials).toBe("omit");
    }
  });

  it("非 2xx 响应解析 code/error，网络错误本地化且 status=0", async () => {
    await mutateConfig(() => ({ locale: "ja" }));
    stubFetch(() =>
      jsonResponse({ error: "banned", code: "account_banned" }, 403)
    );
    await expect(fetchLists()).rejects.toMatchObject({
      name: "ApiError",
      status: 403,
      code: "account_banned",
      message: "banned",
    });

    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    try {
      await fetchLists();
      throw new Error("should have failed");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      const apiError = error as ApiError;
      expect(apiError.status).toBe(0);
      expect(apiError.code).toBeUndefined();
      expect(apiError.message).toContain("offline");
      expect(apiError.message).toContain("接続できません");
    }
  });

  it("写路径在在线提交关闭时拒绝所有写请求（包括 fetchMe）", async () => {
    await mutateConfig(() => ({ onlineSubmission: false }));
    const calls = stubFetch(() => jsonResponse({}));
    await expect(fetchMe("key")).rejects.toBeInstanceOf(
      SubmissionDisabledError,
    );
    await expect(createAccount()).rejects.toBeInstanceOf(
      SubmissionDisabledError,
    );
    await expect(submitCandidate({ id: "i", name: "n", reason: "r" }))
      .rejects.toBeInstanceOf(SubmissionDisabledError);
    await expect(submitReports("key", {
      target: { userId: "1" },
      listIds: ["l1"],
      tweet: { id: "2" },
    })).rejects.toBeInstanceOf(SubmissionDisabledError);
    expect(calls).toHaveLength(0);
  });

  it("createAccount/submitCandidate 发送正确方法与 JSON 头", async () => {
    const calls = stubFetch((url) => {
      if (url.endsWith("/api/account")) {
        return jsonResponse({ accountId: "a", key: "k", credit: 3 });
      }
      return jsonResponse({ ok: true });
    });
    await createAccount("en");
    await submitCandidate(
      { id: "list", name: "Name", reason: "Why", locale: "zh" },
      "en",
    );
    expect(calls[0]!.init?.method).toBe("POST");
    expect(headerValue(calls[0]!.init, "content-type")).toBe(
      "application/json",
    );
    expect(calls[0]!.init?.body).toBe("{}");
    expect(calls[1]!.url).toContain("/api/candidates");
    expect(calls[1]!.init?.body).toBe(
      JSON.stringify({ id: "list", name: "Name", reason: "Why", locale: "zh" }),
    );
  });
});

describe("account", () => {
  it("没有密钥时按需申请并缓存校验结果；成功后清除封禁标记", async () => {
    await mutateState(() => ({ accountBanned: true }));
    const calls = stubFetch(() => jsonResponse({
      accountId: "acc-1",
      key: "new-key",
      credit: 5,
    }));
    expect(await ensureAccount("en")).toBe("new-key");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain("/api/account");
    expect(calls[0]!.init?.method).toBe("POST");
    expect(await loadAccountKey()).toBe("new-key");
    expect((await loadState()).accountBanned).toBe(false);
    // 校验结果已缓存
    expect(await ensureAccount("en")).toBe("new-key");
    expect(calls).toHaveLength(1);
  });

  it("已有密钥时先 fetchMe 校验，200 后缓存不再重复请求", async () => {
    await saveAccountKey("existing");
    const calls = stubFetch(() => jsonResponse({
      accountId: "acc",
      credit: 1,
      createdAt: 1,
      blocked: false,
      stats: { reports: 0, approved: 0, rejected: 0 },
    }));
    expect(await ensureAccount("en")).toBe("existing");
    expect(await ensureAccount("en")).toBe("existing");
    expect(calls).toHaveLength(1);
    expect(headerValue(calls[0]!.init, "authorization")).toBe(
      "Bearer existing",
    );
  });

  it("403 account_banned 保留密钥、持久化标记并抛出本地化 AccountBannedError", async () => {
    await mutateConfig(() => ({ locale: "zh" }));
    await saveAccountKey("banned-key");
    const calls = stubFetch((url) =>
      url.includes("/api/account/me")
        ? jsonResponse({ error: "banned", code: "account_banned" }, 403)
        : jsonResponse({})
    );
    await expect(ensureAccount()).rejects.toBeInstanceOf(AccountBannedError);
    try {
      await ensureAccount();
    } catch (error) {
      expect((error as Error).message).toBe("你的举报账号已被服务端停用。");
    }
    expect(await loadAccountKey()).toBe("banned-key");
    expect((await loadState()).accountBanned).toBe(true);
    expect(calls.every((call) => !call.url.endsWith("/api/account"))).toBe(true);
    expect(calls.length).toBe(2);
  });

  it("401 key_invalid 清掉旧密钥并申请新密钥，重置封禁标记", async () => {
    await mutateState(() => ({ accountBanned: true }));
    await saveAccountKey("old-key");
    const calls = stubFetch((url, init) => {
      if (url.includes("/api/account/me")) {
        expect(headerValue(init, "authorization")).toBe("Bearer old-key");
        return jsonResponse({ error: "invalid", code: "key_invalid" }, 401);
      }
      return jsonResponse({ accountId: "acc", key: "fresh-key", credit: 1 });
    });
    expect(await ensureAccount("en")).toBe("fresh-key");
    expect(await loadAccountKey()).toBe("fresh-key");
    expect((await loadState()).accountBanned).toBe(false);
    expect(calls.map((call) => call.url.split("/api/")[1])).toEqual([
      "account/me",
      "account",
    ]);
    // 新密钥已缓存，不再额外请求
    expect(await ensureAccount("en")).toBe("fresh-key");
    expect(calls).toHaveLength(2);
  });

  it("5xx 与网络故障不缓存已验证、也不清密钥", async () => {
    await saveAccountKey("keep-me");
    let calls = stubFetch(() => jsonResponse({ error: "down" }, 500));
    expect(await ensureAccount("en")).toBe("keep-me");
    expect(await ensureAccount("en")).toBe("keep-me");
    expect(calls).toHaveLength(2);
    expect(await loadAccountKey()).toBe("keep-me");

    calls = stubFetch(() => {
      throw new Error("network");
    });
    expect(await ensureAccount("en")).toBe("keep-me");
    expect(await ensureAccount("en")).toBe("keep-me");
    expect(calls).toHaveLength(2);
    expect(await loadAccountKey()).toBe("keep-me");
  });
});

describe("reports", () => {
  it("在线提交关闭时不入队也不发请求", async () => {
    await mutateConfig(() => ({ onlineSubmission: false }));
    const calls = stubFetch(() => jsonResponse({}));
    const outcome = await submitBlockReport(
      { userId: "1", screenName: "Alice" },
      ["l1", "l2"],
      { id: "9", url: "https://x.com/1/status/9" },
    );
    expect(outcome).toEqual({ results: [], submitted: false });
    expect(calls).toHaveLength(0);
    expect(await countReportQueue()).toBe(0);
  });

  it("提交只冲刷同目标+帖子，不阻塞无关积压，且上报体不含 tweetText", async () => {
    await primeKey("key-1");
    await enqueueReport({
      listId: "unrelated",
      userId: "999",
      tweetId: "888",
      createdAt: 1,
      attempts: 0,
    });
    const bodies: unknown[] = [];
    const calls = stubFetch((url, init) => {
      expect(url).toContain("/api/reports");
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return jsonResponse(acceptedFor(body.listIds));
    });
    const outcome = await submitBlockReport(
      { userId: "1", screenName: "Alice" },
      ["l1", "l2"],
      { id: "55", url: "https://x.com/1/status/55" },
      "en",
    );
    expect(outcome.submitted).toBe(true);
    expect(outcome.results).toEqual([
      { listId: "l1", status: "accepted" },
      { listId: "l2", status: "accepted" },
    ]);
    expect(calls).toHaveLength(1);
    expect(headerValue(calls[0]!.init, "authorization")).toBe(
      "Bearer key-1",
    );
    expect(bodies[0]).toEqual({
      target: { userId: "1", screenName: "Alice" },
      listIds: ["l1", "l2"],
      tweet: {
        id: "55",
        url: "https://x.com/1/status/55",
        capturedAt: expect.any(String),
      },
    });
    expect(bodies[0]).not.toHaveProperty("tweet.text");
    const queue = await listReportQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ listId: "unrelated", userId: "999" });
  });

  it("每组超过 50 个列表会分批请求", async () => {
    await primeKey("key-1");
    for (let index = 0; index < 55; index++) {
      await enqueueReport({
        listId: `l${index}`,
        userId: "1",
        tweetId: "9",
        createdAt: index,
        attempts: 0,
      });
    }
    const chunkSizes: number[] = [];
    const calls = stubFetch((_url, init) => {
      const body = JSON.parse(String(init?.body));
      chunkSizes.push(body.listIds.length);
      return jsonResponse(acceptedFor(body.listIds));
    });
    const results = await flushOutbox("en");
    expect(results).toHaveLength(55);
    expect(chunkSizes).toEqual([50, 5]);
    expect(calls).toHaveLength(2);
    expect(await countReportQueue()).toBe(0);
  });

  it("400 时多元素批次逐条重试，单条 400 删除并返回 rejected", async () => {
    await primeKey("key-1");
    for (const [index, listId] of ["bad", "good1", "good2"].entries()) {
      await enqueueReport({
        listId,
        userId: "1",
        tweetId: "9",
        createdAt: index + 1,
        attempts: 0,
      });
    }
    const batches: string[][] = [];
    stubFetch((_url, init) => {
      const body = JSON.parse(String(init?.body));
      batches.push(body.listIds);
      if (body.listIds.includes("bad")) {
        return jsonResponse({ error: "invalid", code: "invalid_body" }, 400);
      }
      return jsonResponse(acceptedFor(body.listIds));
    });
    const results = await flushOutbox("en");
    expect(batches).toEqual([
      ["bad", "good1", "good2"],
      ["bad"],
      ["good1"],
      ["good2"],
    ]);
    expect(results).toEqual([
      { listId: "bad", status: "rejected", detail: "invalid" },
      { listId: "good1", status: "accepted" },
      { listId: "good2", status: "accepted" },
    ]);
    expect(await countReportQueue()).toBe(0);
  });

  it("瞬时失败累计 attempts，达到上限后出队并标 rejected", async () => {
    await primeKey("key-1");
    await enqueueReport({
      listId: "l1",
      userId: "1",
      tweetId: "9",
      createdAt: 1,
      attempts: 0,
    });
    stubFetch(() => jsonResponse({ error: "down" }, 500));
    const first = await flushOutbox("en");
    expect(first).toEqual([
      { listId: "l1", status: "queued", detail: "down" },
    ]);
    expect((await listReportQueue())[0]).toMatchObject({
      attempts: 1,
      lastError: "down",
    });

    const seed = (await listReportQueue())[0]!;
    // 用 updateReport 推到第 4 次失败，下一轮出队
    await updateReport({ ...seed, attempts: 4 });
    const second = await flushOutbox("en");
    expect(second).toEqual([
      { listId: "l1", status: "rejected", detail: "down" },
    ]);
    expect(await countReportQueue()).toBe(0);
  });

  it("首次申请账号离线时返回 queued 且不增加 attempts", async () => {
    stubFetch(() => {
      throw new Error("offline");
    });
    const outcome = await submitBlockReport(
      { userId: "1" },
      ["l1"],
      { id: "9" },
      "en",
    );
    expect(outcome.submitted).toBe(true);
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]).toMatchObject({
      listId: "l1",
      status: "queued",
    });
    const queue = await listReportQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0]!.attempts).toBe(0);
  });

  it("ensureAccount 发现账号被封时清空队列且不换号重试", async () => {
    await saveAccountKey("banned-key");
    await enqueueReport({
      listId: "l1",
      userId: "1",
      tweetId: "9",
      createdAt: 1,
      attempts: 0,
    });
    await enqueueReport({
      listId: "l2",
      userId: "2",
      tweetId: "8",
      createdAt: 2,
      attempts: 0,
    });
    const calls = stubFetch(() =>
      jsonResponse({ error: "banned", code: "account_banned" }, 403)
    );
    const results = await flushOutbox("en");
    expect(results).toEqual([
      {
        listId: "l1",
        status: "rejected",
        detail: "Your reporting account has been suspended by the server.",
      },
      {
        listId: "l2",
        status: "rejected",
        detail: "Your reporting account has been suspended by the server.",
      },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain("/api/account/me");
    expect(await countReportQueue()).toBe(0);
    expect(await loadAccountKey()).toBe("banned-key");
    expect((await loadState()).accountBanned).toBe(true);
  });

  it("401 时换钥一次并重试批次", async () => {
    await primeKey("old-key");
    await enqueueReport({
      listId: "l1",
      userId: "1",
      tweetId: "9",
      createdAt: 1,
      attempts: 0,
    });
    const reportKeys: string[] = [];
    const calls = stubFetch((url, init) => {
      if (url.includes("/api/account/me")) {
        if (headerValue(init, "authorization") === "Bearer old-key") {
          return jsonResponse({ error: "invalid", code: "key_invalid" }, 401);
        }
      }
      if (url.includes("/api/account")) {
        return jsonResponse({ accountId: "acc", key: "new-key", credit: 1 });
      }
      if (url.includes("/api/reports")) {
        const auth = headerValue(init, "authorization");
        reportKeys.push(auth);
        if (auth === "Bearer old-key") {
          return jsonResponse({ error: "invalid", code: "key_invalid" }, 401);
        }
        const body = JSON.parse(String(init?.body));
        return jsonResponse(acceptedFor(body.listIds));
      }
      throw new Error(`unexpected ${url}`);
    });
    const results = await flushOutbox("en");
    expect(reportKeys).toEqual(["Bearer old-key", "Bearer new-key"]);
    expect(results).toEqual([{ listId: "l1", status: "accepted" }]);
    expect(await loadAccountKey()).toBe("new-key");
    expect(await countReportQueue()).toBe(0);
    expect(calls.some((call) => call.url.endsWith("/api/account"))).toBe(true);
  });

  it("submitReports 返回 403 account_banned 时彻底清空 outbox 并拒绝所有剩余分组", async () => {
    await primeKey("old-key");
    await enqueueReport({
      listId: "l1",
      userId: "1",
      tweetId: "9",
      createdAt: 1,
      attempts: 0,
    });
    await enqueueReport({
      listId: "l2",
      userId: "2",
      tweetId: "8",
      createdAt: 2,
      attempts: 0,
    });
    const calls = stubFetch((url) => {
      if (url.includes("/api/reports")) {
        return jsonResponse({ error: "banned", code: "account_banned" }, 403);
      }
      throw new Error(`unexpected ${url}`);
    });
    const results = await flushOutbox("en");
    expect(calls).toHaveLength(1);
    expect(results).toEqual([
      { listId: "l1", status: "rejected", detail: "banned" },
      { listId: "l2", status: "rejected", detail: "banned" },
    ]);
    expect(await countReportQueue()).toBe(0);
    expect(await listReportQueue()).toEqual([]);
    expect((await loadState()).accountBanned).toBe(true);
    expect(await loadAccountKey()).toBe("old-key");
  });

  it("enqueueAdoptedReports 遵循在线开关并去重返回新增数", async () => {
    const record = (userId: string, listId: string) => ({
      userId,
      listId,
      tweetId: "9",
      createdAt: 1,
      attempts: 0,
    });
    await mutateConfig(() => ({ onlineSubmission: false }));
    expect(await enqueueAdoptedReports([record("1", "l1")])).toBe(0);
    expect(await countReportQueue()).toBe(0);

    await mutateConfig(() => ({ onlineSubmission: true }));
    await enqueueReport(record("1", "l1"));
    expect(
      await enqueueAdoptedReports([
        record("1", "l1"),
        record("2", "l2"),
      ]),
    ).toBe(1);
    expect(await outboxSize()).toBe(2);
    expect(await countReportQueue()).toBe(2);
  });
});
