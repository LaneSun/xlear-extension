/** 只读 React 帖子对象：兼容归一化对象、结果包装、转发双身份与 Relay hooks。 */
export interface TweetIdentity {
  tweetId: string;
  userId: string;
  screenName?: string;
  retweeter?: { userId: string; screenName?: string };
}

export type IdentityStrategy =
  | "rnw-fiber"
  | "relay-hook"
  | "dom-fallback"
  | "none";

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object"
    ? value as Record<string, unknown>
    : null;
}

function id(value: unknown): string | undefined {
  if (typeof value === "string") {
    return /^\d{1,30}$/.test(value) ? value : undefined;
  }
  if (
    typeof value === "number" && Number.isFinite(value) &&
    Number.isInteger(value) && value >= 0
  ) {
    const text = String(value);
    return /^\d{1,30}$/.test(text) ? text : undefined;
  }
  return undefined;
}

function screenName(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_]{1,50}$/.test(value)
    ? value
    : undefined;
}

function extractUser(
  tweet: Record<string, unknown>,
): { userId?: string; screenName?: string } {
  const legacy = record(tweet.legacy);
  const core = record(tweet.core);
  const coreResult = record(record(core?.user_results)?.result);
  const userResults = record(tweet.user_results);
  const userResult = record(userResults?.result);
  const candidates: Array<Record<string, unknown> | null> = [
    record(tweet.user),
    record(tweet.author),
    record(coreResult?.user),
    coreResult,
    record(userResult?.user),
    userResult,
  ];
  let userId: string | undefined;
  let name: string | undefined;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const userLegacy = record(candidate.legacy);
    const userCore = record(candidate.core);
    userId ??= id(candidate.id_str) ?? id(candidate.rest_id) ?? id(candidate.id) ??
      id(userLegacy?.id_str) ?? id(userLegacy?.rest_id);
    if (!name) {
      const candidateName = candidate.screen_name ?? candidate.username ??
        userCore?.screen_name ?? userLegacy?.screen_name;
      if (typeof candidateName === "string") name = screenName(candidateName);
    }
  }
  userId ??= id(legacy?.user_id_str) ?? id(legacy?.user_id);
  return { userId, screenName: name };
}

const MAX_DEPTH = 6;

function extractIdentityRecord(
  tweet: Record<string, unknown>,
  seen: Set<object>,
  depth: number,
): TweetIdentity | null {
  const legacy = record(tweet.legacy);
  const retweet = record(tweet.retweeted_status_result) ??
    record(legacy?.retweeted_status_result) ??
    record(tweet.retweeted_status) ??
    record(legacy?.retweeted_status);
  if (retweet) {
    const outer = extractUser(tweet);
    const inner = extractTweet(retweet, seen, depth + 1);
    if (!inner) return null;
    const outerId = outer.userId;
    const outerName = outer.screenName;
    if (outerId && outerId !== inner.userId) {
      return {
        ...inner,
        retweeter: {
          userId: outerId,
          ...(outerName ? { screenName: outerName } : {}),
        },
      };
    }
    return { ...inner };
  }

  const tweetId = id(tweet.rest_id) ?? id(tweet.id_str) ?? id(legacy?.id_str) ??
    id(tweet.id);
  const user = extractUser(tweet);
  if (tweetId && user.userId) {
    return {
      tweetId,
      userId: user.userId,
      screenName: user.screenName,
    };
  }
  return null;
}

function extractTweet(
  value: unknown,
  seen: Set<object>,
  depth: number,
): TweetIdentity | null {
  if (depth > MAX_DEPTH) return null;
  const tweet = record(value);
  if (!tweet || seen.has(tweet)) return null;
  seen.add(tweet);
  const identity = extractIdentityRecord(tweet, seen, depth);
  if (identity) return identity;
  const wrapped = record(tweet.tweet) ?? record(tweet.result);
  if (wrapped && !seen.has(wrapped)) return extractTweet(wrapped, seen, depth + 1);
  return null;
}

export function tweetIdentity(value: unknown): TweetIdentity | null {
  return extractTweet(value, new Set<object>(), 0);
}

interface ReactHook {
  memoizedState?: unknown;
  next?: ReactHook | null;
}

interface ReactFiber {
  memoizedProps?: Record<string, unknown> | null;
  memoizedState?: ReactHook | null;
  return?: ReactFiber | null;
  alternate?: ReactFiber | null;
}

const MAX_FIBER_DEPTH = 45;
const PRIORITY_PROP_KEYS = [
  "tweet",
  "tweetResult",
  "tweetResults",
  "post",
  "data",
  "item",
  "entry",
  "contextTweet",
] as const;
const SKIPPED_PROP_KEY = /quote|children|style|className|ref|key|^on[A-Z]/i;

function isNonDomObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  if (typeof (value as { nodeType?: unknown }).nodeType === "number") return false;
  if (typeof Node !== "undefined" && value instanceof Node) return false;
  if (typeof Window !== "undefined" && value instanceof Window) return false;
  return true;
}

function isPlainNonDomObject(value: unknown): value is Record<string, unknown> {
  if (!isNonDomObject(value) || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function matchingIdentity(
  value: unknown,
  domId?: string,
): TweetIdentity | null {
  const found = tweetIdentity(value);
  return found && (!domId || domId === found.tweetId) ? found : null;
}

function findInProps(
  props: Record<string, unknown> | null | undefined,
  domId?: string,
): TweetIdentity | null {
  if (!props) return null;
  for (const key of PRIORITY_PROP_KEYS) {
    if (!(key in props)) continue;
    const found = matchingIdentity(props[key], domId);
    if (found) return found;
  }
  let scanned = 0;
  for (const key of Object.keys(props)) {
    if ((PRIORITY_PROP_KEYS as readonly string[]).includes(key)) continue;
    if (SKIPPED_PROP_KEY.test(key)) continue;
    const value = props[key];
    if (!isPlainNonDomObject(value)) continue;
    scanned++;
    if (scanned > 12) break;
    const found = matchingIdentity(value, domId);
    if (found) return found;
  }
  return null;
}

function findInHooks(
  node: ReactFiber,
  domId?: string,
): TweetIdentity | null {
  let hook = node.memoizedState;
  for (let index = 0; hook && index < 24; index++, hook = hook.next) {
    const state = hook.memoizedState;
    if (!state || typeof state !== "object") continue;
    const stateRecord = state as Record<string, unknown>;
    const snapshot = record(stateRecord.snapshot);
    let found = matchingIdentity(snapshot?.data, domId) ??
      matchingIdentity(stateRecord.current, domId) ??
      matchingIdentity(stateRecord.value, domId) ??
      matchingIdentity(stateRecord.data, domId);
    if (found) return found;
    if (Array.isArray(state)) {
      let scanned = 0;
      for (const entry of state) {
        if (scanned >= 8) break;
        if (!isNonDomObject(entry)) continue;
        scanned++;
        const entryRecord = entry as Record<string, unknown>;
        found = matchingIdentity(entry, domId) ??
          matchingIdentity(record(entryRecord.snapshot)?.data, domId);
        if (found) return found;
      }
    }
  }
  return null;
}

export function extractIdentityFromFiber(
  element: Element,
  domId?: string,
): {
  identity: TweetIdentity | null;
  strategy: "rnw-fiber" | "relay-hook" | "none";
} {
  const keys = Object.keys(element);
  const fiberKey = keys.find((key) =>
    key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$")
  );
  if (!fiberKey) {
    const propsKey = keys.find((key) => key.startsWith("__reactProps$"));
    if (propsKey) {
      const props = record((element as unknown as Record<string, unknown>)[propsKey]);
      const identity = findInProps(props, domId);
      if (identity) return { identity, strategy: "rnw-fiber" };
    }
    return { identity: null, strategy: "none" };
  }
  let fiber = (element as unknown as Record<string, ReactFiber | undefined>)[fiberKey];
  for (let depth = 0; fiber && depth < MAX_FIBER_DEPTH; depth++) {
    for (const node of [fiber, fiber.alternate]) {
      if (!node) continue;
      const fromProps = findInProps(node.memoizedProps, domId);
      if (fromProps) return { identity: fromProps, strategy: "rnw-fiber" };
      if (depth <= 30) {
        const fromHooks = findInHooks(node, domId);
        if (fromHooks) return { identity: fromHooks, strategy: "relay-hook" };
      }
    }
    fiber = fiber.return ?? undefined;
  }
  return { identity: null, strategy: "none" };
}
