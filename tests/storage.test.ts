import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  abortListSnapshot,
  addLocalListEntries,
  addPendingOverrides,
  allowUser,
  applyChangesWithMeta,
  beginListSnapshot,
  clearAllData,
  closeDbForTest,
  commitListSnapshot,
  countListEntries,
  countLocalListEntriesByList,
  countPendingOverrides,
  countReportQueue,
  countSubscribedEntries,
  deleteReport,
  disallowUser,
  enqueueReport,
  exportUserData,
  getListMeta,
  importUserData,
  listAllowed,
  listAllMeta,
  listLocalListEntries,
  listPendingOverrides,
  listReportQueue,
  matchByScreenNames,
  matchUsers,
  migrateLegacyData,
  moveLocalListToPending,
  prunePendingCoveredByOnline,
  removeLocalListAllEntries,
  removeLocalListEntry,
  removePendingOverride,
  removePendingOverridesForUser,
  updateReport,
  writeSnapshotChunk,
  type ExportDataV2,
  type LocalListEntryRecord,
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

afterAll(async () => {
  await deleteDatabase();
});

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function openV1WithLegacyData(): Promise<void> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("xlear", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      const filtered = db.createObjectStore("filtered", { keyPath: "userId" });
      filtered.createIndex("byList", "lists", { multiEntry: true });
      db.createObjectStore("overlay", { keyPath: "userId" });
      db.createObjectStore("allow", { keyPath: "userId" });
      const outbox = db.createObjectStore("outbox", {
        keyPath: "id",
        autoIncrement: true,
      });
      outbox.createIndex("byCreated", "createdAt");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  const tx = database.transaction(
    ["filtered", "overlay", "allow", "outbox"],
    "readwrite",
  );
  tx.objectStore("filtered").put({
    userId: "1",
    screenName: "Alice",
    lists: ["listA", "listB"],
    at: 100,
  });
  tx.objectStore("overlay").put({
    userId: "1",
    screenName: "Alice",
    lists: ["local1", "online1"],
    addedAt: 200,
    evidence: {
      local1: { tweetId: "11", tweetUrl: "https://x.com/1/status/11" },
      online1: { tweetId: "12" },
    },
  });
  tx.objectStore("overlay").put({
    userId: "2",
    lists: ["local1"],
    addedAt: 300,
    tweetId: "21",
  });
  tx.objectStore("allow").put({ userId: "3", screenName: "Bob", at: 50 });
  tx.objectStore("allow").put({ userId: "4", at: 60 });
  const outbox = tx.objectStore("outbox");
  outbox.add({
    listId: "listA",
    userId: "1",
    tweetId: "9",
    createdAt: 1,
    attempts: 0,
    tweetText: "must be stripped",
  });
  outbox.add({
    listId: "listA",
    userId: "1",
    tweetId: "9",
    createdAt: 2,
    attempts: 1,
  });
  outbox.add({
    listId: "listB",
    userId: "1",
    tweetId: "9",
    createdAt: 3,
    attempts: 0,
    tweetText: "also stripped",
  });
  await transactionDone(tx);
  database.close();
}

describe("storage core matching and changes", () => {
  it("fresh schema has v2 stores, indexes and supports clearAllData", async () => {
    await applyChangesWithMeta("l1", [
      { op: "add", userId: "1", screenName: "Alice", at: 10 },
    ], 1, 100);
    await addLocalListEntries([
      { listId: "local", userId: "2", screenName: "Bob", addedAt: 20 },
    ]);
    await addPendingOverrides([
      { listId: "online", userId: "3", addedAt: 30 },
    ]);
    await allowUser("4", "Dan");
    await enqueueReport({
      listId: "l1",
      userId: "4",
      tweetId: "99",
      createdAt: 40,
      attempts: 0,
    });
    const raw = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("xlear");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    expect([...raw.objectStoreNames].sort()).toEqual([
      "allow",
      "legacy_overlay",
      "local_list_entries",
      "meta",
      "outbox",
      "pending_overrides",
      "server_entries",
    ]);
    const server = raw.transaction("server_entries").objectStore("server_entries");
    expect([...server.indexNames].sort()).toEqual([
      "byList",
      "byScreenName",
      "byUser",
    ]);
    const outbox = raw.transaction("outbox").objectStore("outbox");
    expect([...outbox.indexNames].sort()).toEqual(["byCreated", "byTriple"]);
    raw.close();

    await clearAllData();
    expect(await countListEntries("l1")).toBe(0);
    expect(await listLocalListEntries()).toEqual([]);
    expect(await listPendingOverrides()).toEqual([]);
    expect(await listAllowed()).toEqual([]);
    expect(await countReportQueue()).toBe(0);
    expect(await listAllMeta()).toEqual([]);
  });

  it("applyChangesWithMeta adds/removes, preserves screenName and updates meta atomically", async () => {
    const meta1 = await applyChangesWithMeta("l1", [
      { op: "add", userId: "1", screenName: "Alice", at: 10 },
      { op: "add", userId: "2", at: 20 },
    ], 1, 1000);
    expect(meta1).toEqual({
      listId: "l1",
      version: 1,
      lastSyncAt: 1000,
      entries: 2,
    });
    // 后续 add 没带 screenName 时保留已有名字；删除另一个。
    const meta2 = await applyChangesWithMeta("l1", [
      { op: "add", userId: "1", at: 30 },
      { op: "remove", userId: "2" },
    ], 3, 2000);
    expect(meta2.version).toBe(3);
    expect(meta2.entries).toBe(1);
    expect(await matchUsers(["1"], new Set(["l1"]))).toEqual(
      new Map([["1", { lists: ["l1"] }]]),
    );
    expect((await matchByScreenNames(["@ALICE"], new Set(["l1"]))).get("alice"))
      .toEqual({ lists: ["l1"], userId: "1" });
    expect(await getListMeta("l1")).toEqual(meta2);
    expect(await countSubscribedEntries(["l1", "l1", "other"])).toBe(1);
  });

  it("matchUsers 合并 server/local/pending、过滤非活跃列表并跳过放行账号", async () => {
    await applyChangesWithMeta("shared", [
      { op: "add", userId: "1", screenName: "Alice", at: 1 },
    ], 1, 1);
    await addLocalListEntries([
      { listId: "local1", userId: "1", addedAt: 2 },
      { listId: "local2", userId: "2", addedAt: 2 },
    ]);
    await addPendingOverrides([
      { listId: "online1", userId: "1", addedAt: 3 },
      { listId: "online1", userId: "2", addedAt: 3 },
    ]);
    const active = new Set(["shared", "local1", "online1"]);
    const matches = await matchUsers(["1", "2"], active);
    expect(matches.get("1")?.lists.sort()).toEqual([
      "local1",
      "online1",
      "shared",
    ]);
    expect(matches.get("2")?.lists).toEqual(["online1"]);

    await allowUser("1", "Alice");
    const afterAllow = await matchUsers(["1", "2"], active);
    expect(afterAllow.has("1")).toBe(false);
    expect(afterAllow.get("2")?.lists).toEqual(["online1"]);

    // 加入本地列表会清掉旧的放行记录；显式屏蔽优先于「不再隐藏」。
    await addLocalListEntries([
      { listId: "local2", userId: "1", addedAt: 4 },
    ]);
    const withLocal = new Set([...active, "local2"]);
    const afterBlock = await matchUsers(["1"], withLocal);
    expect(afterBlock.get("1")?.lists.sort()).toEqual([
      "local1",
      "local2",
      "online1",
      "shared",
    ]);
  });

  it("matchByScreenNames 支持大小写/@ 归一化，放行账号按 screenName 或 userId 都不会命中", async () => {
    await applyChangesWithMeta("online", [
      { op: "add", userId: "10", screenName: "TargetOne", at: 1 },
    ], 1, 1);
    await addLocalListEntries([
      { listId: "local", userId: "20", screenName: "TargetTwo", addedAt: 2 },
    ]);
    await addPendingOverrides([
      { listId: "pending", userId: "30", screenName: "TargetThree", addedAt: 3 },
    ]);
    const active = new Set(["online", "local", "pending"]);
    const found = await matchByScreenNames(
      ["@targetone", "TARGETTWO", "targetthree"],
      active,
    );
    expect(found.get("targetone")).toEqual({
      lists: ["online"],
      userId: "10",
    });
    expect(found.get("targettwo")).toEqual({
      lists: ["local"],
      userId: "20",
    });

    await allowUser("10", "SomeoneElse"); // 按 userId 放行
    await allowUser("99", "TargetTwo"); // 按 screenName 放行
    const afterAllow = await matchByScreenNames(
      ["targetone", "targettwo", "targetthree"],
      active,
    );
    expect(afterAllow.has("targetone")).toBe(false);
    expect(afterAllow.has("targettwo")).toBe(false);
    expect(afterAllow.get("targetthree")?.lists).toEqual(["pending"]);
    // 非活跃列表不命中
    expect(await matchByScreenNames(["targetthree"], new Set())).toHaveProperty(
      "size",
      0,
    );
  });
});

describe("chunked snapshot writer", () => {
  it("writes chunks, commits new gen and deletes stale records across chunks", async () => {
    const listId = "big";
    const oldGen = await beginListSnapshot(listId);
    await writeSnapshotChunk(
      listId,
      oldGen,
      Array.from({ length: 1605 }, (_, index) => ({
        userId: String(index + 1),
        at: index,
      })),
    );
    const oldMeta = await commitListSnapshot(listId, oldGen, 1, 100);
    expect(oldMeta.entries).toBe(1605);

    const newGen = await beginListSnapshot(listId);
    expect(newGen).not.toBe(oldGen);
    for (let start = 0; start < 1600; start += 400) {
      await writeSnapshotChunk(
        listId,
        newGen,
        Array.from({ length: 400 }, (_, offset) => ({
          userId: String(start + offset + 1),
          screenName: `user${start + offset + 1}`,
          at: start + offset,
        })),
      );
    }
    const meta = await commitListSnapshot(listId, newGen, 2, 200);
    expect(meta).toEqual({
      listId,
      version: 2,
      lastSyncAt: 200,
      entries: 1600,
      syncGen: newGen,
    });
    expect(await countListEntries(listId)).toBe(1600);
    expect((await matchUsers(["1601"], new Set([listId]))).size).toBe(0);
    expect((await matchUsers(["1"], new Set([listId]))).size).toBe(1);
    expect((await getListMeta(listId))?.version).toBe(2);
  });

  it("强刷失败只回滚本次新增条目，保留历史条目及其名字；再次成功强刷清理旧条目", async () => {
    const listId = "rollback";
    const gen1 = await beginListSnapshot(listId);
    await writeSnapshotChunk(listId, gen1, [
      { userId: "1", screenName: "alice", at: 1 },
      { userId: "2", at: 2 },
    ]);
    await commitListSnapshot(listId, gen1, 1, 10);

    const gen2 = await beginListSnapshot(listId);
    // 第 1 页：重刷已有 u1（不带 screenName）并新增 u3，随后中止
    await writeSnapshotChunk(listId, gen2, [
      { userId: "1", at: 11 },
      { userId: "3", at: 31 },
    ]);
    await abortListSnapshot(listId, gen2);
    expect(await countListEntries(listId)).toBe(2);
    expect(await matchUsers(["1", "2", "3"], new Set([listId]))).toEqual(
      new Map([
        ["1", { lists: [listId] }],
        ["2", { lists: [listId] }],
      ]),
    );
    expect(
      (await matchByScreenNames(["alice"], new Set([listId]))).get("alice"),
    ).toEqual({ lists: [listId], userId: "1" });

    const gen3 = await beginListSnapshot(listId);
    await writeSnapshotChunk(listId, gen3, [
      { userId: "2", at: 20 },
      { userId: "4", at: 40 },
    ]);
    const meta = await commitListSnapshot(listId, gen3, 2, 20);
    expect(meta).toMatchObject({ version: 2, entries: 2, syncGen: gen3 });
    expect(await countListEntries(listId)).toBe(2);
    expect(await matchUsers(["1", "2", "3", "4"], new Set([listId]))).toEqual(
      new Map([
        ["2", { lists: [listId] }],
        ["4", { lists: [listId] }],
      ]),
    );
    expect(
      (await matchByScreenNames(["alice"], new Set([listId]))).has("alice"),
    ).toBe(false);
  });

  it("abortListSnapshot removes only partial records of the aborted gen", async () => {
    const listId = "abortable";
    const stableGen = await beginListSnapshot(listId);
    await writeSnapshotChunk(
      listId,
      stableGen,
      Array.from({ length: 1600 }, (_, index) => ({
        userId: String(index + 1),
        at: index,
      })),
    );
    await commitListSnapshot(listId, stableGen, 4, 10);

    const partialGen = await beginListSnapshot(listId);
    await writeSnapshotChunk(listId, partialGen, [
      { userId: "5000", at: 1 },
      { userId: "5001", at: 2 },
    ]);
    await abortListSnapshot(listId, partialGen);
    expect(await countListEntries(listId)).toBe(1600);
    expect((await matchUsers(["5000"], new Set([listId]))).size).toBe(0);
    expect((await matchUsers(["1"], new Set([listId]))).size).toBe(1);
    expect((await getListMeta(listId))?.version).toBe(4);
  });
});

describe("local lists, pending overrides and allowlist", () => {
  it("local list entries preserve existing fields, count and remove", async () => {
    const evidence = { tweetId: "77", tweetUrl: "https://x.com/a/status/77" };
    await addLocalListEntries([
      {
        listId: "local",
        userId: "1",
        screenName: "Alice",
        addedAt: 100,
        evidence,
      },
      { listId: "local", userId: "2", addedAt: 101 },
      { listId: "other", userId: "1", addedAt: 102 },
    ]);
    await addLocalListEntries([
      { listId: "local", userId: "1" } as unknown as LocalListEntryRecord,
    ]);
    const list = await listLocalListEntries("local");
    expect(list).toHaveLength(2);
    const first = list.find((item) => item.userId === "1");
    expect(first).toMatchObject({
      screenName: "Alice",
      screenNameLower: "alice",
      addedAt: 100,
      evidence,
    });
    expect(await countLocalListEntriesByList()).toEqual(
      new Map([["local", 2], ["other", 1]]),
    );
    await removeLocalListEntry("local", "2");
    expect(await listLocalListEntries("local")).toHaveLength(1);
    expect(await removeLocalListAllEntries("local")).toBe(1);
    expect(await listLocalListEntries("local")).toEqual([]);
    expect(await listLocalListEntries("other")).toHaveLength(1);
  });

  it("moveLocalListToPending 原子搬移并保留证据", async () => {
    await addLocalListEntries([
      {
        listId: "adopted",
        userId: "1",
        screenName: "Alice",
        addedAt: 5,
        evidence: { tweetId: "1" },
      },
      {
        listId: "adopted",
        userId: "2",
        addedAt: 6,
        evidence: { tweetId: "2" },
      },
    ]);
    const moved = await moveLocalListToPending("adopted");
    expect(moved).toHaveLength(2);
    expect(await listLocalListEntries("adopted")).toEqual([]);
    const pending = await listPendingOverrides();
    expect(pending).toHaveLength(2);
    expect(pending.find((item) => item.userId === "1")).toMatchObject({
      screenName: "Alice",
      screenNameLower: "alice",
      evidence: { tweetId: "1" },
    });
  });

  it("pending overrides 支持批量添加、移除、按用户清理与在线接管剪枝", async () => {
    await addPendingOverrides([
      { listId: "online", userId: "1", screenName: "Alice", addedAt: 1 },
      { listId: "online", userId: "2", addedAt: 2 },
      { listId: "other", userId: "1", addedAt: 3 },
    ]);
    await addLocalListEntries([
      { listId: "local", userId: "1", addedAt: 4 },
    ]);
    expect(await countPendingOverrides()).toBe(3);

    // 只剪掉「已订阅且在线列表里已有」的 pending；本地条目永远不碰。
    await applyChangesWithMeta("online", [
      { op: "add", userId: "1", screenName: "Alice", at: 10 },
    ], 1, 10);
    expect(await prunePendingCoveredByOnline(new Set(["online"]))).toBe(1);
    expect(await listPendingOverrides()).toHaveLength(2);
    expect(await listLocalListEntries("local")).toHaveLength(1);

    await removePendingOverride("online", "2");
    await removePendingOverridesForUser("1");
    expect(await listPendingOverrides()).toEqual([]);
  });

  it("allow 列表保留已有名字、从条目补全缺失名字并倒序返回", async () => {
    await allowUser("1", "Alice");
    await allowUser("1"); // 不覆盖已有名字
    await addLocalListEntries([
      { listId: "local", userId: "2", screenName: "Bob", addedAt: 1 },
    ]);
    await allowUser("2");
    await addPendingOverrides([
      { listId: "pending", userId: "3", screenName: "Cara", addedAt: 2 },
    ]);
    await allowUser("3");
    const allowed = await listAllowed();
    expect(allowed.map((item) => item.userId).sort()).toEqual(["1", "2", "3"]);
    for (let index = 1; index < allowed.length; index++) {
      expect(allowed[index - 1]!.at).toBeGreaterThanOrEqual(
        allowed[index]!.at,
      );
    }
    expect(allowed.find((item) => item.userId === "1")?.screenName).toBe(
      "Alice",
    );
    expect(allowed.find((item) => item.userId === "2")?.screenName).toBe("Bob");
    expect(allowed.find((item) => item.userId === "3")?.screenName).toBe(
      "Cara",
    );
    await disallowUser("1");
    expect((await listAllowed()).map((item) => item.userId).sort()).toEqual([
      "2",
      "3",
    ]);
  });
});

describe("outbox and export/import", () => {
  it("enqueueReport 按 (userId,tweetId,listId) 去重且绝不保存 tweetText", async () => {
    const first = await enqueueReport({
      listId: "l1",
      userId: "1",
      screenName: "Alice",
      tweetId: "9",
      tweetUrl: "https://x.com/1/status/9",
      createdAt: 10,
      attempts: 0,
      tweetText: "legacy",
    } as never);
    expect(first.deduplicated).toBe(false);
    const duplicate = await enqueueReport({
      listId: "l1",
      userId: "1",
      tweetId: "9",
      createdAt: 11,
      attempts: 0,
    });
    expect(duplicate).toEqual({ id: first.id, deduplicated: true });
    const queue = await listReportQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0]).not.toHaveProperty("tweetText");
    expect(queue[0]).not.toHaveProperty("lastError");

    await updateReport({ ...queue[0]!, attempts: 2, lastError: "boom" });
    expect((await listReportQueue())[0]).toMatchObject({
      attempts: 2,
      lastError: "boom",
    });
    await deleteReport(first.id);
    expect(await countReportQueue()).toBe(0);
  });

  it("exportUserData v2 不包含 server entries；importUserData 合并、去重并清空 meta", async () => {
    await applyChangesWithMeta("online", [
      { op: "add", userId: "9", screenName: "Online", at: 1 },
    ], 3, 1);
    await addLocalListEntries([
      { listId: "local", userId: "1", screenName: "Local", addedAt: 5 },
    ]);
    await addPendingOverrides([
      { listId: "pending", userId: "2", addedAt: 6 },
    ]);
    await allowUser("3", "Allowed");
    await enqueueReport({
      listId: "online",
      userId: "4",
      tweetId: "8",
      createdAt: 7,
      attempts: 1,
    });
    const exported = await exportUserData();
    expect(exported.version).toBe(2);
    expect(exported).not.toHaveProperty("serverEntries");
    expect(exported.localEntries).toHaveLength(1);

    const bundle: ExportDataV2 = {
      version: 2,
      exportedAt: Date.now(),
      localEntries: [
        { listId: "local", userId: "1", addedAt: 99 },
        {
          listId: "local",
          userId: "2",
          screenName: "New",
          addedAt: 20,
          evidence: { tweetId: "5" },
        },
      ],
      pendingOverrides: [
        { listId: "pending", userId: "2", screenName: "Incoming", addedAt: 30 },
      ],
      allow: [
        { userId: "3", at: 100 },
        { userId: "5", screenName: "Fresh", at: 50 },
      ],
      outbox: [
        {
          listId: "online",
          userId: "4",
          tweetId: "8",
          createdAt: 7,
          attempts: 1,
        },
        {
          listId: "online",
          userId: "6",
          tweetId: "7",
          createdAt: 8,
          attempts: 0,
          tweetText: "dropped",
        } as never,
      ],
    };
    await importUserData(bundle);
    expect(await listAllMeta()).toEqual([]);
    const locals = await listLocalListEntries("local");
    // 已有 screenName 不会被 undefined 覆盖；已有 addedAt 保留。
    expect(locals.find((item) => item.userId === "1")).toMatchObject({
      screenName: "Local",
      screenNameLower: "local",
      addedAt: 5,
    });
    expect(locals.find((item) => item.userId === "2")).toMatchObject({
      screenName: "New",
      screenNameLower: "new",
      evidence: { tweetId: "5" },
    });
    const allowed = await listAllowed();
    expect(allowed.find((item) => item.userId === "3")?.screenName).toBe(
      "Allowed",
    );
    expect(allowed.find((item) => item.userId === "5")?.screenName).toBe(
      "Fresh",
    );
    const queue = await listReportQueue();
    expect(queue).toHaveLength(2);
    expect(queue.every((item) => !Object.hasOwn(item, "tweetText"))).toBe(true);
  });

  it("importUserData 在事务出错时整体 abort，不留下半份写入", async () => {
    await applyChangesWithMeta("online", [
      { op: "add", userId: "1", at: 1 },
    ], 1, 1);
    const bad = {
      version: 2,
      exportedAt: 1,
      localEntries: [
        { listId: "local", userId: "1", addedAt: 1 },
        { listId: "local", userId: undefined, addedAt: 2 },
      ],
      pendingOverrides: [],
      allow: [],
      outbox: [],
    } as unknown as ExportDataV2;
    await expect(importUserData(bad)).rejects.toBeTruthy();
    expect(await listLocalListEntries()).toEqual([]);
    expect((await listAllMeta()).map((meta) => meta.listId)).toEqual(["online"]);
  });
});

describe("v1 -> v2 lossless migration", () => {
  it("升级事务拆分 filtered、暂存 overlay、去重 outbox、补齐 allow 索引", async () => {
    await openV1WithLegacyData();
    // 触发 upgrade
    expect(await getListMeta("anything")).toBeUndefined();

    const raw = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("xlear");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    expect([...raw.objectStoreNames]).toContain("server_entries");
    expect([...raw.objectStoreNames]).toContain("legacy_overlay");
    expect([...raw.objectStoreNames]).not.toContain("filtered");
    expect([...raw.objectStoreNames]).not.toContain("overlay");
    raw.close();

    expect(await matchUsers(["1"], new Set(["listA", "listB"]))).toEqual(
      new Map([["1", { lists: ["listA", "listB"] }]]),
    );
    expect((await matchByScreenNames(["@alice"], new Set(["listA"]))).get("alice"))
      .toEqual({ lists: ["listA"], userId: "1" });
    // allow 已有名字补了 screenNameLower
    expect(await matchByScreenNames(["bob"], new Set(["listA"]))).toHaveProperty(
      "size",
      0,
    );
    // outbox 去重并剔除 tweetText
    const queue = await listReportQueue();
    expect(queue).toHaveLength(2);
    expect(queue.every((item) => !Object.hasOwn(item, "tweetText"))).toBe(true);
    const duplicate = await enqueueReport({
      listId: "listA",
      userId: "1",
      tweetId: "9",
      createdAt: 10,
      attempts: 0,
    });
    expect(duplicate.deduplicated).toBe(true);

    // migrateLegacyData 按本地列表拆分并保留每条列表独立证据
    const migrated = await migrateLegacyData(new Set(["local1"]), {
      listA: { version: 7, lastSyncAt: 70, entries: 2 },
    });
    expect(migrated).toBe(true);
    const locals = await listLocalListEntries("local1");
    expect(locals).toHaveLength(2);
    expect(locals.find((item) => item.userId === "1")).toMatchObject({
      evidence: { tweetId: "11", tweetUrl: "https://x.com/1/status/11" },
    });
    expect(locals.find((item) => item.userId === "2")).toMatchObject({
      evidence: { tweetId: "21" },
    });
    const pending = await listPendingOverrides();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      listId: "online1",
      userId: "1",
      evidence: { tweetId: "12" },
    });
    expect(await getListMeta("listA")).toEqual({
      listId: "listA",
      version: 7,
      lastSyncAt: 70,
      entries: 2,
    });
    // 幂等：第二次没有新东西，且不会覆盖已有 meta
    expect(
      await migrateLegacyData(new Set(["local1"]), {
        listA: { version: 99, lastSyncAt: 99, entries: 99 },
      }),
    ).toBe(false);
    expect((await getListMeta("listA"))?.version).toBe(7);
  });
});
