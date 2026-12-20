/**
 * 共享锁。
 *
 * 浏览器环境使用 Web Locks API（跨 service worker 生命周期可靠）；没有 Web Locks 的环境
 * （例如 Node 单元测试）退回到按名字串行的 Promise 队列。队列只保证同名的操作按顺序执行，
 * 且一次失败不会毒化后面的操作。
 */

export type LockName = "xlear:sync" | "xlear:outbox" | "xlear:config" | "xlear:state";

/** 同时申请多把锁时的固定顺序，避免循环等待。 */
const LOCK_ORDER: readonly LockName[] = [
  "xlear:sync",
  "xlear:outbox",
  "xlear:config",
  "xlear:state",
];

interface WebLockManager {
  request?: <T>(name: string, callback: () => Promise<T>) => Promise<T>;
}

interface NavigatorLike {
  locks?: WebLockManager;
}

function webLocks(): WebLockManager | null {
  const lockManager = (globalThis as unknown as { navigator?: NavigatorLike }).navigator
    ?.locks;
  return lockManager && typeof lockManager.request === "function" ? lockManager : null;
}

const localQueues = new Map<LockName, Promise<unknown>>();

export function withLock<T>(name: LockName, fn: () => Promise<T>): Promise<T> {
  const locks = webLocks();
  if (locks?.request) {
    return locks.request(name, async () => await fn());
  }
  const previous = localQueues.get(name) ?? Promise.resolve();
  const result = previous.then(() => fn());
  localQueues.set(name, result.then(() => undefined, () => undefined));
  return result;
}

export function withLocks<T>(
  names: readonly LockName[],
  fn: () => Promise<T>,
): Promise<T> {
  const ordered = [...new Set(names)].sort(
    (a, b) => LOCK_ORDER.indexOf(a) - LOCK_ORDER.indexOf(b),
  );
  const acquire = (index: number): Promise<T> => {
    if (index >= ordered.length) return fn();
    return withLock(ordered[index]!, () => acquire(index + 1));
  };
  return acquire(0);
}

export function withMaintenanceLock<T>(fn: () => Promise<T>): Promise<T> {
  return withLocks(LOCK_ORDER, fn);
}
