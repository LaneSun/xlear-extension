/**
 * 本地存储（IndexedDB）。
 *
 * 过滤条目可能有几十万条，`storage.local` 的容量撑不住，因此集合类数据放 IndexedDB：
 * - `server_entries`：在线列表缓存，按 (listId, userId) 唯一；退订只停用、不清空；
 * - `local_list_entries`：用户本地列表的条目；
 * - `pending_overrides`：已提交但平台尚未复核、本地先行生效的覆盖；
 * - `allow`：用户手动「仍然显示」的账号，优先级最高；
 * - `outbox`：提交失败待重试的举报；
 * - `meta`：每个在线列表的同步版本与最近同步时间。
 */
import {
  type DBSchema,
  type IDBPDatabase,
  type IDBPTransaction,
  openDB,
  type StoreNames,
  unwrap,
} from "idb";
import { type OverlayEvidence, overlayEvidence } from "./overlay.ts";

export interface ServerEntryRecord {
  listId: string;
  userId: string;
  screenName?: string;
  screenNameLower?: string;
  at: number;
  gen?: number;
  addedInGen?: number;
}

export interface LocalListEntryRecord {
  listId: string;
  userId: string;
  screenName?: string;
  screenNameLower?: string;
  addedAt: number;
  evidence?: OverlayEvidence;
}

export interface PendingOverrideRecord {
  listId: string;
  userId: string;
  screenName?: string;
  screenNameLower?: string;
  addedAt: number;
  evidence?: OverlayEvidence;
}

export interface AllowRecord {
  userId: string;
  screenName?: string;
  screenNameLower?: string;
  at: number;
}

export interface OutboxRecord {
  id?: number;
  listId: string;
  userId: string;
  screenName?: string;
  tweetId: string;
  tweetUrl?: string;
  createdAt: number;
  attempts: number;
  lastError?: string;
}

export interface ListSyncMeta {
  listId: string;
  version: number;
  lastSyncAt: number;
  entries: number;
  syncGen?: number;
}

export interface ExportDataV2 {
  version: 2;
  exportedAt: number;
  localEntries: LocalListEntryRecord[];
  pendingOverrides: PendingOverrideRecord[];
  allow: AllowRecord[];
  outbox: OutboxRecord[];
}

interface LegacyFilteredRecord {
  userId: string;
  screenName?: string;
  lists: string[];
  at: number;
}

interface LegacyOverlayRecord {
  userId: string;
  screenName?: string;
  lists: string[];
  addedAt: number;
  evidence?: Record<string, OverlayEvidence>;
  tweetId?: string;
  tweetUrl?: string;
}

type EntryStoreName = "server_entries" | "local_list_entries" | "pending_overrides";

interface XlearDB extends DBSchema {
  server_entries: {
    key: [string, string];
    value: ServerEntryRecord;
    indexes: { byList: string; byUser: string; byScreenName: string };
  };
  local_list_entries: {
    key: [string, string];
    value: LocalListEntryRecord;
    indexes: { byList: string; byUser: string; byScreenName: string };
  };
  pending_overrides: {
    key: [string, string];
    value: PendingOverrideRecord;
    indexes: { byList: string; byUser: string; byScreenName: string };
  };
  allow: {
    key: string;
    value: AllowRecord;
    indexes: { byScreenName: string };
  };
  outbox: {
    key: number;
    value: OutboxRecord;
    indexes: {
      byCreated: number;
      byTriple: [string, string, string];
    };
  };
  meta: {
    key: string;
    value: ListSyncMeta;
  };
  legacy_overlay: {
    key: string;
    value: LegacyOverlayRecord;
  };
  // v1 存储；只在升级事务里访问，升级后删除。
  filtered: {
    key: string;
    value: LegacyFilteredRecord;
    indexes: { byList: string };
  };
  overlay: {
    key: string;
    value: LegacyOverlayRecord;
  };
}

export const DB_NAME = "xlear";
export const DB_VERSION = 2;

let dbPromise: Promise<IDBPDatabase<XlearDB>> | null = null;

function db(): Promise<IDBPDatabase<XlearDB>> {
  if (!dbPromise) {
    const opened = openDB<XlearDB>(DB_NAME, DB_VERSION, {
      upgrade(database, oldVersion, _newVersion, transaction) {
        upgradeDatabase(database, oldVersion, transaction);
      },
      terminated() {
        dbPromise = null;
      },
      blocking(_currentVersion, _blockedVersion, event) {
        (event.target as IDBDatabase | null)?.close();
        dbPromise = null;
      },
    });
    dbPromise = opened.catch((error) => {
      dbPromise = null;
      throw error;
    });
  }
  return dbPromise;
}

/** 仅供测试：关闭连接并清空缓存句柄。 */
export async function closeDbForTest(): Promise<void> {
  const pending = dbPromise;
  dbPromise = null;
  if (!pending) return;
  const database = await pending.catch(() => null);
  database?.close();
}

function createEntryStore(
  database: IDBPDatabase<XlearDB>,
  name: EntryStoreName,
): void {
  const store = database.createObjectStore(name, {
    keyPath: ["listId", "userId"],
  });
  store.createIndex("byList", "listId");
  store.createIndex("byUser", "userId");
  store.createIndex("byScreenName", "screenNameLower");
}

function upgradeDatabase(
  database: IDBPDatabase<XlearDB>,
  oldVersion: number,
  transaction: IDBPTransaction<XlearDB, StoreNames<XlearDB>[], "versionchange">,
): void {
  const rawTx = unwrap(transaction);

  if (oldVersion < 1) {
    createEntryStore(database, "server_entries");
    createEntryStore(database, "local_list_entries");
    createEntryStore(database, "pending_overrides");
    const allow = database.createObjectStore("allow", { keyPath: "userId" });
    allow.createIndex("byScreenName", "screenNameLower");
    const outbox = database.createObjectStore("outbox", {
      keyPath: "id",
      autoIncrement: true,
    });
    outbox.createIndex("byCreated", "createdAt");
    outbox.createIndex("byTriple", ["userId", "tweetId", "listId"], {
      unique: true,
    });
    database.createObjectStore("meta", { keyPath: "listId" });
    database.createObjectStore("legacy_overlay", { keyPath: "userId" });
    return;
  }

  if (oldVersion !== 1) return;

  // 1. 新建 v2 的存储。
  createEntryStore(database, "server_entries");
  createEntryStore(database, "local_list_entries");
  createEntryStore(database, "pending_overrides");
  database.createObjectStore("meta", { keyPath: "listId" });
  database.createObjectStore("legacy_overlay", { keyPath: "userId" });

  // 2. allow：补 byScreenName 索引并补齐 screenNameLower。
  const rawAllow = rawTx.objectStore("allow");
  rawAllow.createIndex("byScreenName", "screenNameLower");
  const allowCursorRequest = rawAllow.openCursor();
  allowCursorRequest.onsuccess = () => {
    const cursor = allowCursorRequest.result;
    if (!cursor) return;
    const record = cursor.value as Record<string, unknown>;
    const screenName = typeof record.screenName === "string" &&
        record.screenName.length > 0
      ? record.screenName
      : undefined;
    const next: Record<string, unknown> = { ...record };
    if (screenName) next.screenNameLower = screenName.toLowerCase();
    else delete next.screenNameLower;
    cursor.update(next);
    cursor.continue();
  };

  // 3. outbox：按三元组去重、去掉 tweetText，然后建唯一索引。
  const rawOutbox = rawTx.objectStore("outbox");
  const seenOutbox = new Set<string>();
  const outboxCursorRequest = rawOutbox.openCursor();
  outboxCursorRequest.onsuccess = () => {
    const cursor = outboxCursorRequest.result;
    if (!cursor) {
      rawOutbox.createIndex(
        "byTriple",
        ["userId", "tweetId", "listId"],
        { unique: true },
      );
      return;
    }
    const record = cursor.value as Record<string, unknown>;
    const triple = JSON.stringify([
      record.userId,
      record.tweetId,
      record.listId,
    ]);
    if (seenOutbox.has(triple)) {
      cursor.delete();
    } else {
      seenOutbox.add(triple);
      if ("tweetText" in record) {
        const copy = { ...record };
        delete copy.tweetText;
        cursor.update(copy);
      }
    }
    cursor.continue();
  };

  // 4. filtered：拆成 (listId, userId) 行写入 server_entries，然后删掉旧存储。
  const rawFiltered = rawTx.objectStore("filtered");
  const serverStore = rawTx.objectStore("server_entries");
  const filteredCursorRequest = rawFiltered.openCursor();
  filteredCursorRequest.onsuccess = () => {
    const cursor = filteredCursorRequest.result;
    if (!cursor) {
      database.deleteObjectStore("filtered");
      return;
    }
    const record = cursor.value as unknown as Record<string, unknown>;
    const userId = String(record.userId ?? "");
    const at = typeof record.at === "number" ? record.at : 0;
    const screenName = typeof record.screenName === "string"
      ? record.screenName
      : undefined;
    const screenNameLower = typeof record.screenNameLower === "string"
      ? record.screenNameLower
      : undefined;
    const lists = Array.isArray(record.lists)
      ? record.lists.filter((id): id is string => typeof id === "string")
      : [];
    for (const listId of new Set(lists)) {
      if (!listId || !userId) continue;
      const row: Record<string, unknown> = { listId, userId, at };
      if (screenName !== undefined) {
        row.screenName = screenName;
        row.screenNameLower = screenNameLower ?? screenName.toLowerCase();
      } else if (screenNameLower !== undefined) {
        row.screenNameLower = screenNameLower;
      }
      serverStore.put(row);
    }
    cursor.continue();
  };

  // 5. overlay：原样搬进临时 legacy_overlay，之后由 migrateLegacyData 拆分。
  const rawOverlay = rawTx.objectStore("overlay");
  const legacyStore = rawTx.objectStore("legacy_overlay");
  const overlayCursorRequest = rawOverlay.openCursor();
  overlayCursorRequest.onsuccess = () => {
    const cursor = overlayCursorRequest.result;
    if (!cursor) {
      database.deleteObjectStore("overlay");
      return;
    }
    legacyStore.put(cursor.value);
    cursor.continue();
  };
}

/** 把 v1 的 overlay 与运行期版本水位迁移到 v2 存储（原子、幂等）。 */
export async function migrateLegacyData(
  localListIds: ReadonlySet<string>,
  legacyListVersions?: Record<
    string,
    { version: number; lastSyncAt: number; entries: number }
  >,
): Promise<boolean> {
  const database = await db();
  const tx = database.transaction(
    [
      "legacy_overlay",
      "local_list_entries",
      "pending_overrides",
      "meta",
    ],
    "readwrite",
  );
  const legacyStore = tx.objectStore("legacy_overlay");
  const localStore = tx.objectStore("local_list_entries");
  const pendingStore = tx.objectStore("pending_overrides");
  const metaStore = tx.objectStore("meta");
  const records = await legacyStore.getAll();
  let migrated = records.length > 0;

  for (const record of records) {
    for (const listId of record.lists) {
      const evidence = overlayEvidence(record, listId);
      const row: LocalListEntryRecord | PendingOverrideRecord = {
        listId,
        userId: record.userId,
        addedAt: record.addedAt,
      };
      if (typeof record.screenName === "string" && record.screenName.length > 0) {
        row.screenName = record.screenName;
        row.screenNameLower = record.screenName.toLowerCase();
      }
      if (evidence) {
        row.evidence = {
          tweetId: evidence.tweetId,
          ...(evidence.tweetUrl !== undefined
            ? { tweetUrl: evidence.tweetUrl }
            : {}),
        };
      }
      if (localListIds.has(listId)) await localStore.put(row);
      else await pendingStore.put(row);
    }
  }
  if (records.length > 0) await legacyStore.clear();

  if (legacyListVersions) {
    for (const [listId, value] of Object.entries(legacyListVersions)) {
      if (!listId) continue;
      const existing = await metaStore.get(listId);
      if (existing) continue;
      await metaStore.put({
        listId,
        version: value.version,
        lastSyncAt: value.lastSyncAt,
        entries: value.entries,
      });
      migrated = true;
    }
  }

  await tx.done;
  return migrated;
}

/** 批量判断账号是否命中过滤库。返回的 Map 只包含命中的账号。 */
export async function matchUsers(
  userIds: readonly string[],
  /** 当前订阅的在线列表与启用的本地列表；旧缓存、退订与停用列表都不参与判定。 */
  activeLists: ReadonlySet<string>,
): Promise<Map<string, { lists: string[] }>> {
  const result = new Map<string, { lists: string[] }>();
  if (userIds.length === 0) return result;
  const database = await db();
  const tx = database.transaction(
    [
      "server_entries",
      "local_list_entries",
      "pending_overrides",
      "allow",
    ],
    "readonly",
  );
  const allowStore = tx.objectStore("allow");
  const stores = [
    tx.objectStore("server_entries"),
    tx.objectStore("local_list_entries"),
    tx.objectStore("pending_overrides"),
  ];
  for (const userId of new Set(userIds)) {
    if (await allowStore.get(userId)) continue;
    const lists = new Set<string>();
    for (const store of stores) {
      const records = await store.index("byUser").getAll(userId);
      for (const record of records) {
        if (activeLists.has(record.listId)) lists.add(record.listId);
      }
    }
    if (lists.size > 0) result.set(userId, { lists: [...lists] });
  }
  await tx.done;
  return result;
}

/**
 * 纯只读兜底：用 @handle 查账号是否命中。
 *
 * 有些帖子的 fiber 拿不到数字 ID，只拿得到屏幕名；这里按 screenNameLower 查找。
 * 允许列表必须同时按 screenNameLower 和解析到的 userId 检查，放行账号永远不会被误隐藏。
 */
export async function matchByScreenNames(
  handles: readonly string[],
  activeLists: ReadonlySet<string>,
): Promise<Map<string, { lists: string[]; userId?: string }>> {
  const result = new Map<string, { lists: string[]; userId?: string }>();
  const normalized = [
    ...new Set(
      handles
        .map((handle) => handle.trim().replace(/^@+/, "").toLowerCase())
        .filter((handle) => handle.length > 0),
    ),
  ];
  if (normalized.length === 0) return result;

  const database = await db();
  const tx = database.transaction(
    [
      "server_entries",
      "local_list_entries",
      "pending_overrides",
      "allow",
    ],
    "readonly",
  );
  const allowStore = tx.objectStore("allow");
  const allowByScreen = allowStore.index("byScreenName");
  const stores = [
    tx.objectStore("server_entries"),
    tx.objectStore("local_list_entries"),
    tx.objectStore("pending_overrides"),
  ];
  const allowCache = new Map<string, boolean>();
  const isAllowedUser = async (userId: string): Promise<boolean> => {
    const cached = allowCache.get(userId);
    if (cached !== undefined) return cached;
    const allowed = (await allowStore.get(userId)) !== undefined;
    allowCache.set(userId, allowed);
    return allowed;
  };

  for (const handle of normalized) {
    const allowedByScreen = await allowByScreen.getAll(handle);
    if (allowedByScreen.length > 0) continue;
    const lists = new Set<string>();
    let userId: string | undefined;
    let bestWhen = -Infinity;
    for (const store of stores) {
      const records = await store.index("byScreenName").getAll(handle);
      for (const record of records) {
        if (await isAllowedUser(record.userId)) continue;
        if (!activeLists.has(record.listId)) continue;
        lists.add(record.listId);
        const when = "at" in record ? record.at : record.addedAt;
        if (when > bestWhen) {
          bestWhen = when;
          userId = record.userId;
        }
      }
    }
    if (lists.size > 0) {
      result.set(handle, {
        lists: [...lists],
        ...(userId !== undefined ? { userId } : {}),
      });
    }
  }
  await tx.done;
  return result;
}

/** 应用一批差量操作，并在同一个事务里更新列表的版本水位。 */
export async function applyChangesWithMeta(
  listId: string,
  ops: readonly {
    op: "add" | "remove";
    userId: string;
    screenName?: string;
    at?: number;
  }[],
  nextVersion: number,
  now = Date.now(),
): Promise<ListSyncMeta> {
  const database = await db();
  const tx = database.transaction(
    ["server_entries", "meta"],
    "readwrite",
  );
  const entries = tx.objectStore("server_entries");
  const metaStore = tx.objectStore("meta");
  for (const op of ops) {
    const key: [string, string] = [listId, op.userId];
    if (op.op === "add") {
      const existing = await entries.get(key);
      const screenName = op.screenName ?? existing?.screenName;
      const record: ServerEntryRecord = {
        listId,
        userId: op.userId,
        at: op.at ?? now,
      };
      if (screenName !== undefined) {
        record.screenName = screenName;
        record.screenNameLower = screenName.toLowerCase();
      }
      await entries.put(record);
    } else if (op.op === "remove") {
      await entries.delete(key);
    }
  }
  const entriesCount = await entries.index("byList").count(listId);
  const meta: ListSyncMeta = {
    listId,
    version: nextVersion,
    lastSyncAt: now,
    entries: entriesCount,
  };
  await metaStore.put(meta);
  await tx.done;
  return meta;
}

let genSeq = 0;
let lastGen = 0;

export async function beginListSnapshot(listId: string): Promise<number> {
  void listId;
  const base = Date.now() * 1000 + (++genSeq % 1000);
  const gen = base > lastGen ? base : lastGen + 1;
  lastGen = gen;
  return gen;
}

export async function writeSnapshotChunk(
  listId: string,
  syncGen: number,
  records: readonly { userId: string; screenName?: string; at: number }[],
): Promise<void> {
  if (records.length === 0) return;
  const database = await db();
  const tx = database.transaction("server_entries", "readwrite");
  const store = tx.objectStore("server_entries");
  for (const item of records) {
    const existing = await store.get([listId, item.userId]);
    const screenName = item.screenName ?? existing?.screenName;
    const addedInGen = !existing || existing.addedInGen === syncGen
      ? syncGen
      : undefined;
    const record: ServerEntryRecord = {
      listId,
      userId: item.userId,
      at: item.at,
      gen: syncGen,
    };
    if (screenName !== undefined) {
      record.screenName = screenName;
      record.screenNameLower = screenName.toLowerCase();
    }
    if (addedInGen !== undefined) {
      record.addedInGen = addedInGen;
    }
    await store.put(record);
  }
  await tx.done;
}

const SNAPSHOT_CHUNK = 1500;

async function deleteInChunks(
  listId: string,
  predicate: (record: ServerEntryRecord) => boolean,
): Promise<void> {
  let lastUserId: string | null = null;
  const database = await db();
  for (;;) {
    const tx = database.transaction("server_entries", "readwrite");
    const store = tx.objectStore("server_entries");
    const lower: [string, string] | [string] = lastUserId === null
      ? [listId]
      : [listId, lastUserId];
    const range = IDBKeyRange.bound(
      lower,
      [listId, []],
      lastUserId !== null,
      false,
    );
    let cursor = await store.openCursor(range);
    let scanned = 0;
    let lastSeen: string | null = null;
    while (cursor && scanned < SNAPSHOT_CHUNK) {
      scanned++;
      lastSeen = cursor.value.userId;
      if (predicate(cursor.value)) await cursor.delete();
      cursor = await cursor.continue();
    }
    await tx.done;
    if (!cursor) break;
    if (lastSeen === null) break;
    lastUserId = lastSeen;
  }
}

export async function commitListSnapshot(
  listId: string,
  syncGen: number,
  version: number,
  now = Date.now(),
): Promise<ListSyncMeta> {
  await deleteInChunks(listId, (record) => record.gen !== syncGen);

  const database = await db();
  const tx = database.transaction(
    ["server_entries", "meta"],
    "readwrite",
  );
  const entries = tx.objectStore("server_entries");
  const entriesCount = await entries.index("byList").count(listId);
  const meta: ListSyncMeta = {
    listId,
    version,
    lastSyncAt: now,
    entries: entriesCount,
    syncGen,
  };
  await tx.objectStore("meta").put(meta);
  await tx.done;
  return meta;
}

export async function abortListSnapshot(
  listId: string,
  syncGen: number,
): Promise<void> {
  await deleteInChunks(listId, (record) => record.addedInGen === syncGen);
}

export async function getListMeta(
  listId: string,
): Promise<ListSyncMeta | undefined> {
  return await (await db()).get("meta", listId);
}

export async function listAllMeta(): Promise<ListSyncMeta[]> {
  return await (await db()).getAll("meta");
}

export async function clearAllMeta(): Promise<void> {
  await (await db()).clear("meta");
}

export async function countListEntries(listId: string): Promise<number> {
  return await (await db()).countFromIndex(
    "server_entries",
    "byList",
    listId,
  );
}

export async function countSubscribedEntries(
  subscribedIds: readonly string[],
): Promise<number> {
  const ids = [...new Set(subscribedIds)];
  if (ids.length === 0) return 0;
  const database = await db();
  const tx = database.transaction("server_entries", "readonly");
  const index = tx.objectStore("server_entries").index("byList");
  let total = 0;
  for (const id of ids) total += await index.count(id);
  await tx.done;
  return total;
}

function makeEntryRecord(
  entry: LocalListEntryRecord | PendingOverrideRecord,
  existing: LocalListEntryRecord | PendingOverrideRecord | undefined,
  now: number,
): LocalListEntryRecord | PendingOverrideRecord {
  const screenName = entry.screenName ?? existing?.screenName;
  const addedAt = typeof entry.addedAt === "number"
    ? entry.addedAt
    : existing?.addedAt ?? now;
  const evidence = entry.evidence ?? existing?.evidence;
  const record: LocalListEntryRecord | PendingOverrideRecord = {
    listId: entry.listId,
    userId: entry.userId,
    addedAt,
  };
  if (screenName !== undefined) {
    record.screenName = screenName;
    record.screenNameLower = screenName.toLowerCase();
  }
  if (evidence !== undefined) record.evidence = evidence;
  return record;
}

export async function addLocalListEntries(
  entries: readonly LocalListEntryRecord[],
): Promise<void> {
  if (entries.length === 0) return;
  const database = await db();
  const tx = database.transaction(
    ["local_list_entries", "allow"],
    "readwrite",
  );
  const store = tx.objectStore("local_list_entries");
  const allowStore = tx.objectStore("allow");
  const now = Date.now();
  for (const entry of entries) {
    const key: [string, string] = [entry.listId, entry.userId];
    const existing = await store.get(key);
    await store.put(makeEntryRecord(entry, existing, now));
    // 明确举报 / 加入本地列表优先于之前的「不再隐藏」。
    await allowStore.delete(entry.userId);
  }
  await tx.done;
}

export async function listLocalListEntries(
  listId?: string,
): Promise<LocalListEntryRecord[]> {
  const database = await db();
  if (listId !== undefined) {
    return await database.getAllFromIndex(
      "local_list_entries",
      "byList",
      listId,
    );
  }
  return await database.getAll("local_list_entries");
}

export async function countLocalListEntriesByList(): Promise<
  Map<string, number>
> {
  const database = await db();
  const counts = new Map<string, number>();
  for (const record of await database.getAll("local_list_entries")) {
    counts.set(record.listId, (counts.get(record.listId) ?? 0) + 1);
  }
  return counts;
}

export async function removeLocalListEntry(
  listId: string,
  userId: string,
): Promise<void> {
  await (await db()).delete("local_list_entries", [listId, userId]);
}

export async function removeLocalListAllEntries(
  listId: string,
): Promise<number> {
  const database = await db();
  const tx = database.transaction("local_list_entries", "readwrite");
  const store = tx.objectStore("local_list_entries");
  let removed = 0;
  for await (const cursor of store.index("byList").iterate(listId)) {
    await cursor.delete();
    removed++;
  }
  await tx.done;
  return removed;
}

export async function moveLocalListToPending(
  listId: string,
): Promise<LocalListEntryRecord[]> {
  const database = await db();
  const tx = database.transaction(
    ["local_list_entries", "pending_overrides"],
    "readwrite",
  );
  const localStore = tx.objectStore("local_list_entries");
  const pendingStore = tx.objectStore("pending_overrides");
  const entries = await localStore.index("byList").getAll(listId);
  const moved: LocalListEntryRecord[] = [];
  for (const entry of entries) {
    const key: [string, string] = [entry.listId, entry.userId];
    const existing = await pendingStore.get(key);
    const record: PendingOverrideRecord = {
      listId: entry.listId,
      userId: entry.userId,
      addedAt: existing?.addedAt ?? entry.addedAt,
    };
    const screenName = entry.screenName ?? existing?.screenName;
    if (screenName !== undefined) {
      record.screenName = screenName;
      record.screenNameLower = screenName.toLowerCase();
    }
    const evidence = entry.evidence ?? existing?.evidence;
    if (evidence !== undefined) record.evidence = evidence;
    await pendingStore.put(record);
    await localStore.delete(key);
    moved.push(entry);
  }
  await tx.done;
  return moved;
}

export async function addPendingOverrides(
  entries: readonly PendingOverrideRecord[],
): Promise<void> {
  if (entries.length === 0) return;
  const database = await db();
  const tx = database.transaction(
    ["pending_overrides", "allow"],
    "readwrite",
  );
  const store = tx.objectStore("pending_overrides");
  const allowStore = tx.objectStore("allow");
  const now = Date.now();
  for (const entry of entries) {
    const key: [string, string] = [entry.listId, entry.userId];
    const existing = await store.get(key);
    await store.put(makeEntryRecord(entry, existing, now));
    await allowStore.delete(entry.userId);
  }
  await tx.done;
}

export async function listPendingOverrides(): Promise<PendingOverrideRecord[]> {
  return await (await db()).getAll("pending_overrides");
}

export async function countPendingOverrides(): Promise<number> {
  return await (await db()).count("pending_overrides");
}

export async function removePendingOverride(
  listId: string,
  userId: string,
): Promise<void> {
  await (await db()).delete("pending_overrides", [listId, userId]);
}

export async function removePendingOverridesForUser(
  userId: string,
): Promise<void> {
  const database = await db();
  const tx = database.transaction("pending_overrides", "readwrite");
  const store = tx.objectStore("pending_overrides");
  const keys = await store.index("byUser").getAllKeys(userId);
  for (const key of keys) await store.delete(key);
  await tx.done;
}

export async function prunePendingCoveredByOnline(
  subscribedListIds: ReadonlySet<string>,
): Promise<number> {
  const database = await db();
  const tx = database.transaction(
    ["pending_overrides", "server_entries"],
    "readwrite",
  );
  const pendingStore = tx.objectStore("pending_overrides");
  const serverStore = tx.objectStore("server_entries");
  const records = await pendingStore.getAll();
  let removed = 0;
  for (const record of records) {
    if (!subscribedListIds.has(record.listId)) continue;
    const online = await serverStore.get([record.listId, record.userId]);
    if (!online) continue;
    await pendingStore.delete([record.listId, record.userId]);
    removed++;
  }
  await tx.done;
  return removed;
}

export async function allowUser(
  userId: string,
  screenName?: string,
): Promise<void> {
  const database = await db();
  const tx = database.transaction("allow", "readwrite");
  const store = tx.objectStore("allow");
  const existing = await store.get(userId);
  const resolved = screenName !== undefined && screenName.length > 0
    ? screenName
    : existing?.screenName;
  const record: AllowRecord = { userId, at: Date.now() };
  if (resolved !== undefined && resolved.length > 0) {
    record.screenName = resolved;
    record.screenNameLower = resolved.toLowerCase();
  }
  await store.put(record);
  await tx.done;
}

export async function disallowUser(userId: string): Promise<void> {
  await (await db()).delete("allow", userId);
}

export async function listAllowed(): Promise<AllowRecord[]> {
  const database = await db();
  const tx = database.transaction(
    [
      "allow",
      "server_entries",
      "local_list_entries",
      "pending_overrides",
    ],
    "readwrite",
  );
  const allowStore = tx.objectStore("allow");
  const sources = [
    tx.objectStore("server_entries"),
    tx.objectStore("local_list_entries"),
    tx.objectStore("pending_overrides"),
  ];
  const records = await allowStore.getAll();
  const out: AllowRecord[] = [];
  for (const record of records) {
    let screenName = record.screenName;
    if (!screenName) {
      for (const source of sources) {
        const candidates = await source.index("byUser").getAll(record.userId);
        const found = candidates.find((item) =>
          typeof item.screenName === "string" && item.screenName.length > 0
        );
        if (found?.screenName) {
          screenName = found.screenName;
          break;
        }
      }
    }
    const next: AllowRecord = { userId: record.userId, at: record.at };
    if (screenName !== undefined && screenName.length > 0) {
      next.screenName = screenName;
      next.screenNameLower = screenName.toLowerCase();
    }
    if (next.screenName !== record.screenName ||
      next.screenNameLower !== record.screenNameLower) {
      await allowStore.put(next);
    }
    out.push(next);
  }
  await tx.done;
  return out.sort((a, b) => b.at - a.at);
}

export async function enqueueReport(
  record: Omit<OutboxRecord, "id">,
): Promise<{ id: number; deduplicated: boolean }> {
  const database = await db();
  const tx = database.transaction("outbox", "readwrite");
  const store = tx.objectStore("outbox");
  const triple: [string, string, string] = [
    record.userId,
    record.tweetId,
    record.listId,
  ];
  const existing = await store.index("byTriple").get(triple);
  if (existing && typeof existing.id === "number") {
    await tx.done;
    return { id: existing.id, deduplicated: true };
  }
  const value: Omit<OutboxRecord, "id"> = {
    listId: record.listId,
    userId: record.userId,
    tweetId: record.tweetId,
    createdAt: record.createdAt,
    attempts: record.attempts,
  };
  if (record.screenName !== undefined) value.screenName = record.screenName;
  if (record.tweetUrl !== undefined) value.tweetUrl = record.tweetUrl;
  if (record.lastError !== undefined) value.lastError = record.lastError;
  const id = await store.add(value);
  await tx.done;
  return { id, deduplicated: false };
}

export async function listReportQueue(): Promise<OutboxRecord[]> {
  return await (await db()).getAllFromIndex("outbox", "byCreated");
}

export async function countReportQueue(): Promise<number> {
  return await (await db()).count("outbox");
}

export async function deleteReport(id: number): Promise<void> {
  await (await db()).delete("outbox", id);
}

function sanitizeOutbox(record: Omit<OutboxRecord, "id">): Omit<OutboxRecord, "id"> {
  const value: Omit<OutboxRecord, "id"> = {
    listId: record.listId,
    userId: record.userId,
    tweetId: record.tweetId,
    createdAt: record.createdAt,
    attempts: record.attempts,
  };
  if (record.screenName !== undefined) value.screenName = record.screenName;
  if (record.tweetUrl !== undefined) value.tweetUrl = record.tweetUrl;
  if (record.lastError !== undefined) value.lastError = record.lastError;
  return value;
}

export async function updateReport(record: OutboxRecord): Promise<void> {
  if (record.id === undefined) {
    throw new Error("Outbox record is missing id");
  }
  const value: OutboxRecord = { ...sanitizeOutbox(record), id: record.id };
  await (await db()).put("outbox", value);
}

export async function clearReportQueue(): Promise<void> {
  await (await db()).clear("outbox");
}

export async function exportUserData(): Promise<ExportDataV2> {
  const database = await db();
  const tx = database.transaction(
    ["local_list_entries", "pending_overrides", "allow", "outbox"],
    "readonly",
  );
  const data: ExportDataV2 = {
    version: 2,
    exportedAt: Date.now(),
    localEntries: await tx.objectStore("local_list_entries").getAll(),
    pendingOverrides: await tx.objectStore("pending_overrides").getAll(),
    allow: await tx.objectStore("allow").getAll(),
    outbox: await tx.objectStore("outbox").getAll(),
  };
  await tx.done;
  return data;
}

function mergeEntry<T extends LocalListEntryRecord | PendingOverrideRecord>(
  existing: T | undefined,
  incoming: T,
): T {
  const screenName = existing?.screenName && existing.screenName.length > 0
    ? existing.screenName
    : incoming.screenName;
  const addedAt = existing?.addedAt ?? incoming.addedAt;
  const evidence = existing?.evidence ?? incoming.evidence;
  const record: LocalListEntryRecord | PendingOverrideRecord = {
    listId: existing?.listId ?? incoming.listId,
    userId: existing?.userId ?? incoming.userId,
    addedAt,
  };
  if (screenName !== undefined && screenName.length > 0) {
    record.screenName = screenName;
    record.screenNameLower = screenName.toLowerCase();
  }
  if (evidence !== undefined) record.evidence = evidence;
  return record as T;
}

export async function importUserData(bundle: ExportDataV2): Promise<void> {
  const database = await db();
  const tx = database.transaction(
    [
      "local_list_entries",
      "pending_overrides",
      "allow",
      "outbox",
      "meta",
    ],
    "readwrite",
  );
  try {
    const localStore = tx.objectStore("local_list_entries");
    for (const entry of bundle.localEntries) {
      const key: [string, string] = [entry.listId, entry.userId];
      const existing = await localStore.get(key);
      await localStore.put(mergeEntry(existing, entry));
    }

    const pendingStore = tx.objectStore("pending_overrides");
    for (const entry of bundle.pendingOverrides) {
      const key: [string, string] = [entry.listId, entry.userId];
      const existing = await pendingStore.get(key);
      await pendingStore.put(mergeEntry(existing, entry));
    }

    const allowStore = tx.objectStore("allow");
    for (const incoming of bundle.allow) {
      const existing = await allowStore.get(incoming.userId);
      const screenName = existing?.screenName && existing.screenName.length > 0
        ? existing.screenName
        : incoming.screenName;
      const record: AllowRecord = {
        userId: incoming.userId,
        at: existing?.at ?? incoming.at,
      };
      if (screenName !== undefined && screenName.length > 0) {
        record.screenName = screenName;
        record.screenNameLower = screenName.toLowerCase();
      }
      await allowStore.put(record);
    }

    const outboxStore = tx.objectStore("outbox");
    const byTriple = outboxStore.index("byTriple");
    for (const incoming of bundle.outbox) {
      const triple: [string, string, string] = [
        incoming.userId,
        incoming.tweetId,
        incoming.listId,
      ];
      if (await byTriple.get(triple)) continue;
      await outboxStore.add(sanitizeOutbox(incoming));
    }

    await tx.objectStore("meta").clear();
    await tx.done;
  } catch (error) {
    try {
      tx.abort();
    } catch {
      // 已经中止或结束。
    }
    await tx.done.catch(() => {});
    throw error;
  }
}

export async function clearAllData(): Promise<void> {
  const database = await db();
  const tx = database.transaction(
    [
      "server_entries",
      "local_list_entries",
      "pending_overrides",
      "allow",
      "outbox",
      "meta",
      "legacy_overlay",
    ],
    "readwrite",
  );
  for (
    const name of [
      "server_entries",
      "local_list_entries",
      "pending_overrides",
      "allow",
      "outbox",
      "meta",
      "legacy_overlay",
    ] as const
  ) {
    await tx.objectStore(name).clear();
  }
  await tx.done;
}
