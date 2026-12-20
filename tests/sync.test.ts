import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ListSummary } from "../contract/types.ts";
import {
  applyChangesWithMeta,
  closeDbForTest,
  countListEntries,
  getListMeta,
  matchByScreenNames,
  matchUsers,
} from "../src/core/storage.ts";
import { mutateConfig, loadState } from "../src/core/config.ts";
import { syncAll } from "../src/core/sync.ts";
import { readSnapshotStream } from "../src/core/snapshot.ts";
import { getStored, resetBrowserMock, setStored } from "./setup.ts";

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

function catalogEntry(
  id: string,
  version: number,
  entryCount = 0,
): ListSummary {
  return {
    id,
    name: `List ${id}`,
    reason: `Reason ${id}`,
    entryCount,
    subscriberCount: 1,
    version,
    updatedAt: 1,
  };
}

function snapshotResponse(rows: unknown[]): Response {
  const body = rows.map((row) => JSON.stringify(row)).join("\n");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/x-ndjson" },
  });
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

function snapshotRows(
  listId: string,
  users: Array<{ userId: string; screenName?: string; at: number }>,
  version: number,
) {
  return [
    ...users.map((entry) => ({ listId, ...entry })),
    { listId, done: true, nextCursor: null, version },
  ];
}

describe("sync full snapshot and incremental", () => {
  it("initial sync 直接走快照，绝不请求 /changes?since=0", async () => {
    await mutateConfig(() => ({ subscriptions: ["l1"] }));
    const calls = stubFetch((url) => {
      if (url.includes("/snapshot")) {
        return snapshotResponse(
          snapshotRows("l1", [
            { userId: "1", screenName: "Alice", at: 10 },
            { userId: "2", at: 20 },
          ], 5),
        );
      }
      throw new Error(`unexpected ${url}`);
    });
    const result = await syncAll({ catalog: [catalogEntry("l1", 5, 2)] });
    expect(result).toEqual({ lists: 1, totalEntries: 2, errors: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain("/api/lists/l1/snapshot");
    expect(calls.some((call) => call.url.includes("/changes"))).toBe(false);
    expect(await countListEntries("l1")).toBe(2);
    expect(await matchUsers(["1"], new Set(["l1"]))).toEqual(
      new Map([["1", { lists: ["l1"] }]]),
    );
    expect(await getListMeta("l1")).toMatchObject({
      listId: "l1",
      version: 5,
      entries: 2,
    });
    const state = await loadState();
    expect(state.lastSyncAt).toBeGreaterThan(0);
    expect(state.lastSyncError).toBeUndefined();
  });

  it("增量同步分页应用，每页推进水位并最终对齐目录版本", async () => {
    await mutateConfig(() => ({ subscriptions: ["l1"] }));
    await applyChangesWithMeta("l1", [
      { op: "add", userId: "1", screenName: "Alice", at: 10 },
    ], 1, 1);
    const calls = stubFetch((url) => {
      if (url.includes("/changes") && url.includes("since=1")) {
        return jsonResponse({
          listId: "l1",
          ops: [{ seq: 2, op: "add", userId: "2", screenName: "Bob", at: 20 }],
          version: 3,
          minRetainedSeq: 0,
          hasMore: true,
        });
      }
      if (url.includes("/changes") && url.includes("since=2")) {
        return jsonResponse({
          listId: "l1",
          ops: [{ seq: 3, op: "remove", userId: "1", at: 30 }],
          version: 3,
          minRetainedSeq: 0,
          hasMore: false,
        });
      }
      throw new Error(`unexpected ${url}`);
    });
    const result = await syncAll({ catalog: [catalogEntry("l1", 3)] });
    expect(result.errors).toEqual([]);
    expect(result.lists).toBe(1);
    expect(calls.map((call) => call.url)).toEqual([
      expect.stringContaining("/changes?since=1"),
      expect.stringContaining("/changes?since=2"),
    ]);
    expect(await getListMeta("l1")).toMatchObject({
      version: 3,
      entries: 1,
    });
    expect((await matchUsers(["1"], new Set(["l1"]))).size).toBe(0);
    expect(await matchUsers(["2"], new Set(["l1"]))).toEqual(
      new Map([["2", { lists: ["l1"] }]]),
    );
    expect(result.totalEntries).toBe(1);
  });

  it("非法差量游标与空页 hasMore 都报错且不推进 meta", async () => {
    await mutateConfig(() => ({ subscriptions: ["l1"] }));
    await applyChangesWithMeta("l1", [], 1, 1);
    let mode: "stalled" | "empty" = "stalled";
    stubFetch(() =>
      jsonResponse(
        mode === "stalled"
          ? {
            listId: "l1",
            ops: [{ seq: 1, op: "add", userId: "2", at: 2 }],
            version: 3,
            minRetainedSeq: 0,
            hasMore: false,
          }
          : {
            listId: "l1",
            ops: [],
            version: 3,
            minRetainedSeq: 0,
            hasMore: true,
          },
      )
    );
    const stalled = await syncAll({ catalog: [catalogEntry("l1", 3)] });
    expect(stalled.lists).toBe(0);
    expect(stalled.errors[0]).toContain("Server delta cursor did not advance");
    expect((await getListMeta("l1"))?.version).toBe(1);
    expect((await loadState()).lastSyncError).toContain(
      "Server delta cursor did not advance",
    );

    mode = "empty";
    const empty = await syncAll({ catalog: [catalogEntry("l1", 3)] });
    expect(empty.lists).toBe(0);
    expect(empty.errors[0]).toContain(
      "Server returned more pages with no changes",
    );
    expect((await getListMeta("l1"))?.version).toBe(1);
  });

  it("resetRequired / minRetainedSeq 触发全量快照", async () => {
    await mutateConfig(() => ({ subscriptions: ["l1"] }));
    await applyChangesWithMeta("l1", [
      { op: "add", userId: "1", at: 1 },
    ], 1, 1);
    const calls = stubFetch((url) => {
      if (url.includes("/changes")) {
        return jsonResponse({
          listId: "l1",
          ops: [],
          version: 8,
          minRetainedSeq: 5,
          hasMore: false,
        });
      }
      if (url.includes("/snapshot")) {
        return snapshotResponse(
          snapshotRows("l1", [{ userId: "9", at: 9 }], 8),
        );
      }
      throw new Error(`unexpected ${url}`);
    });
    const result = await syncAll({ catalog: [catalogEntry("l1", 8)] });
    expect(result.errors).toEqual([]);
    expect(calls.map((call) => call.url.split("?")[0])).toEqual([
      expect.stringContaining("/api/lists/l1/changes"),
      expect.stringContaining("/api/lists/l1/snapshot"),
    ]);
    expect(await getListMeta("l1")).toMatchObject({ version: 8, entries: 1 });
    expect((await matchUsers(["1"], new Set(["l1"]))).size).toBe(0);
    expect((await matchUsers(["9"], new Set(["l1"]))).size).toBe(1);
  });

  it("force / meta 超前 / 条目数不符时跳过 /changes 直接快照", async () => {
    await mutateConfig(() => ({ subscriptions: ["l1"] }));
    // force
    await applyChangesWithMeta("l1", [], 5, 1);
    let calls = stubFetch((url) => {
      if (url.includes("/snapshot")) {
        return snapshotResponse(snapshotRows("l1", [], 6));
      }
      throw new Error(`unexpected ${url}`);
    });
    await syncAll({ force: true, catalog: [catalogEntry("l1", 5)] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain("/snapshot");
    expect((await getListMeta("l1"))?.version).toBe(6);

    // meta.version 高于目录版本
    await closeDbForTest();
    await deleteDatabase();
    await applyChangesWithMeta("l1", [], 9, 1);
    calls = stubFetch((url) => {
      if (url.includes("/snapshot")) {
        return snapshotResponse(snapshotRows("l1", [], 5));
      }
      throw new Error(`unexpected ${url}`);
    });
    await syncAll({ catalog: [catalogEntry("l1", 5)] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain("/snapshot");
    expect((await getListMeta("l1"))?.version).toBe(5);

    // meta.entries 与实际条目数不符
    await closeDbForTest();
    await deleteDatabase();
    await applyChangesWithMeta("l1", [
      { op: "add", userId: "1", at: 1 },
    ], 1, 1);
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open("xlear");
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction("meta", "readwrite");
        tx.objectStore("meta").put({
          listId: "l1",
          version: 1,
          lastSyncAt: 1,
          entries: 999,
        });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
      request.onerror = () => reject(request.error);
    });
    await closeDbForTest();
    calls = stubFetch((url) => {
      if (url.includes("/snapshot")) {
        return snapshotResponse(
          snapshotRows("l1", [{ userId: "2", at: 2 }], 1),
        );
      }
      throw new Error(`unexpected ${url}`);
    });
    await syncAll({ catalog: [catalogEntry("l1", 1)] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain("/snapshot");
    expect(await countListEntries("l1")).toBe(1);
    expect((await matchUsers(["2"], new Set(["l1"]))).size).toBe(1);
  });

  it("强刷第 1 页后第 2 页失败：保留旧条目和名字、清理新增条目；再次成功强刷清理旧条目", async () => {
    await mutateConfig(() => ({ subscriptions: ["l1"] }));
    await applyChangesWithMeta("l1", [
      { op: "add", userId: "1", screenName: "alice", at: 1 },
      { op: "add", userId: "2", at: 2 },
    ], 1, Date.now());

    const page1: unknown[] = [
      { listId: "l1", userId: "1", at: 10 },
    ];
    for (let i = 0; i < 1498; i++) {
      page1.push({ listId: "l1", userId: String(1000 + i), at: i });
    }
    page1.push({ listId: "l1", userId: "3", at: 30 });
    page1.push({
      listId: "l1",
      done: false,
      nextCursor: "3",
      version: 2,
    });

    let page = 0;
    stubFetch((url) => {
      if (!url.includes("/snapshot")) throw new Error(`unexpected ${url}`);
      page++;
      if (page === 1) return snapshotResponse(page1);
      return new Response(null, { status: 500 });
    });

    const failed = await syncAll({
      force: true,
      catalog: [catalogEntry("l1", 2)],
    });
    expect(failed.lists).toBe(0);
    expect(failed.errors).toHaveLength(1);
    expect(await countListEntries("l1")).toBe(2);
    const kept = await matchUsers(
      ["1", "2", "3", "1000"],
      new Set(["l1"]),
    );
    expect([...kept.keys()].sort()).toEqual(["1", "2"]);
    expect(
      (await matchByScreenNames(["alice"], new Set(["l1"]))).get("alice"),
    ).toEqual({ lists: ["l1"], userId: "1" });
    expect((await getListMeta("l1"))?.version).toBe(1);

    stubFetch((url) => {
      if (!url.includes("/snapshot")) throw new Error(`unexpected ${url}`);
      return snapshotResponse(
        snapshotRows("l1", [
          { userId: "2", at: 20 },
          { userId: "4", at: 40 },
        ], 6),
      );
    });
    const succeeded = await syncAll({
      force: true,
      catalog: [catalogEntry("l1", 6)],
    });
    expect(succeeded.errors).toEqual([]);
    expect(await countListEntries("l1")).toBe(2);
    expect(await getListMeta("l1")).toMatchObject({
      version: 6,
      entries: 2,
    });
    expect(
      [...(await matchUsers(["1", "2", "3", "4"], new Set(["l1"]))).keys()]
        .sort(),
    ).toEqual(["2", "4"]);
    expect(
      (await matchByScreenNames(["alice"], new Set(["l1"]))).has("alice"),
    ).toBe(false);
  });

  it("快照失败会 abort 清理已写入的新代块并保留旧数据", async () => {
    await mutateConfig(() => ({ subscriptions: ["l1"] }));
    await applyChangesWithMeta("l1", [
      { op: "add", userId: "1", at: 1 },
    ], 1, 1);
    const rows: unknown[] = [];
    for (let i = 0; i < 1500; i++) {
      rows.push({ listId: "l1", userId: String(1000 + i), at: i });
    }
    // 没有 footer：写满 1500 条后批次落库，然后流截断报错。
    stubFetch((url) => {
      if (url.includes("/snapshot")) {
        return snapshotResponse(rows);
      }
      throw new Error(`unexpected ${url}`);
    });
    const result = await syncAll({
      force: true,
      catalog: [catalogEntry("l1", 5)],
    });
    expect(result.lists).toBe(0);
    expect(result.errors[0]).toContain("truncated");
    expect(await countListEntries("l1")).toBe(1);
    expect((await matchUsers(["1"], new Set(["l1"]))).size).toBe(1);
    expect((await matchUsers(["1000"], new Set(["l1"]))).size).toBe(0);
    expect((await getListMeta("l1"))?.version).toBe(1);
  });
});

describe("sync stale misses, heartbeat and legacy migration", () => {
  it("目录缺失的订阅需连续 3 次才退订，重新出现会清零", async () => {
    await mutateConfig(() => ({ subscriptions: ["missing"] }));
    for (let attempt = 1; attempt <= 3; attempt++) {
      const result = await syncAll({ catalog: [] });
      expect(result.lists).toBe(0);
      const state = await loadState();
      const config = getStored("config") as { subscriptions: string[] };
      if (attempt < 3) {
        expect(config.subscriptions).toEqual(["missing"]);
        expect(state.staleMisses).toEqual({ missing: attempt });
      } else {
        expect(config.subscriptions).toEqual([]);
        expect(state.staleMisses).toEqual({});
      }
    }

    await closeDbForTest();
    await deleteDatabase();
    resetBrowserMock();
    await mutateConfig(() => ({ subscriptions: ["seen"] }));
    await applyChangesWithMeta("seen", [], 1, Date.now());
    await syncAll({ catalog: [] });
    expect((await loadState()).staleMisses).toEqual({ seen: 1 });
    const result = await syncAll({ catalog: [catalogEntry("seen", 1)] });
    expect(result.errors).toEqual([]);
    expect((await loadState()).staleMisses).toEqual({});
  });

  it("静默列表超过 24 小时会打一次心跳差量；有新操作就应用", async () => {
    await mutateConfig(() => ({ subscriptions: ["l1"] }));
    const old = Date.now() - 24 * 60 * 60 * 1000 - 1000;
    await applyChangesWithMeta("l1", [], 1, old);
    let calls = stubFetch((url) => {
      if (url.includes("/changes?since=1")) {
        return jsonResponse({
          listId: "l1",
          ops: [],
          version: 1,
          minRetainedSeq: 0,
          hasMore: false,
        });
      }
      throw new Error(`unexpected ${url}`);
    });
    const result = await syncAll({ catalog: [catalogEntry("l1", 1)] });
    expect(result).toEqual({ lists: 1, totalEntries: 0, errors: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain("/changes?since=1");
    const meta = await getListMeta("l1");
    expect(meta?.version).toBe(1);
    expect(meta?.lastSyncAt).toBeGreaterThan(old);

    // 刚同步过，不重复请求
    calls = stubFetch(() => {
      throw new Error("should not fetch");
    });
    await syncAll({ catalog: [catalogEntry("l1", 1)] });
    expect(calls).toHaveLength(0);

    // 心跳发现新操作：应用并推进 meta
    await closeDbForTest();
    await deleteDatabase();
    await applyChangesWithMeta("l1", [], 1, old);
    stubFetch((url) => {
      if (url.includes("/changes?since=1")) {
        return jsonResponse({
          listId: "l1",
          ops: [{ seq: 2, op: "add", userId: "5", at: 50 }],
          version: 2,
          minRetainedSeq: 0,
          hasMore: false,
        });
      }
      throw new Error(`unexpected ${url}`);
    });
    await syncAll({ catalog: [catalogEntry("l1", 1)] });
    expect(await getListMeta("l1")).toMatchObject({ version: 2, entries: 1 });
    expect((await matchUsers(["5"], new Set(["l1"]))).size).toBe(1);
  });

  it("同步前把旧运行期 listVersions 迁进 meta 并清空该字段", async () => {
    await mutateConfig(() => ({ subscriptions: ["l1"] }));
    const recent = Date.now();
    setStored("runtime", {
      reasonHistory: { lastUsed: {}, lastSelection: [] },
      lastSyncAt: 0,
      staleMisses: {},
      counters: { day: "2026-01-01", hiddenAccounts: [] },
      listVersions: {
        l1: { version: 1, lastSyncAt: recent, entries: 0 },
      },
    });
    stubFetch(() => {
      throw new Error("should not fetch");
    });
    const result = await syncAll({ catalog: [catalogEntry("l1", 1)] });
    expect(result.errors).toEqual([]);
    expect(await getListMeta("l1")).toMatchObject({
      listId: "l1",
      version: 1,
      entries: 0,
    });
    expect((await loadState()).listVersions).toBeUndefined();
  });
});

describe("readSnapshotStream batching and version", () => {
  it("跨页按 batchSize 批量回调，并记录首页 version（较低水位）", async () => {
    const batches: string[][] = [];
    const result = await readSnapshotStream(
      "l1",
      (cursor) =>
        Promise.resolve(
          snapshotResponse(
            cursor === null
              ? [
                { listId: "l1", userId: "1", at: 1 },
                { listId: "l1", userId: "2", at: 2 },
                { listId: "l1", done: false, nextCursor: "2", version: 10 },
              ]
              : [
                { listId: "l1", userId: "3", at: 3 },
                { listId: "l1", done: true, nextCursor: null, version: 12 },
              ],
          ),
        ),
      (batch) => {
        batches.push(batch.map((line) => line.userId));
      },
      2,
    );
    expect(result).toEqual({ count: 3, version: 10 });
    expect(batches).toEqual([["1", "2"], ["3"]]);
  });

  it("尾行 version 非法时拒绝", async () => {
    for (const version of [-1, 1.5, "3", Number.MAX_SAFE_INTEGER + 1]) {
      await expect(
        readSnapshotStream(
          "l1",
          () =>
            Promise.resolve(
              snapshotResponse([
                { listId: "l1", done: true, nextCursor: null, version },
              ]),
            ),
          () => {},
        ),
      ).rejects.toThrow("Invalid snapshot version");
    }
  });
});
