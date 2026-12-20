/** MAIN world 只读扫描器：三层读取身份，通过 DOM 属性交给过滤引擎。 */
import { ATTR, extractDomPostMeta, isPostContainer, SEL } from "./selectors.ts";
import {
  extractIdentityFromFiber,
  type TweetIdentity,
} from "./identity.ts";

const SCANNER_STOP_SYMBOL = Symbol.for("xlear.scanner.stop");
const SCANNER_DESTROY_EVENT = "xlear:scanner:destroy";
const SCANNER_RESCAN_EVENT = "xlear:scanner:rescan";
const POST_CANDIDATES = 'article, [data-testid="tweet"]';
const IGNORED_SELECTOR =
  "[data-xlear-overlay], #xlear-dialog-host, [data-xlear-notice]";

function closestPost(node: Element): Element | null {
  for (let cur: Element | null = node; cur; cur = cur.parentElement) {
    if (isPostContainer(cur)) return cur;
  }
  return null;
}

export function readTweetIdentity(element: Element): TweetIdentity | null {
  const domMeta = extractDomPostMeta(element);
  return extractIdentityFromFiber(element, domMeta.tweetId).identity;
}

function setAttribute(element: Element, key: string, value?: string): void {
  if (value === undefined) {
    if (element.hasAttribute(key)) element.removeAttribute(key);
  } else if (element.getAttribute(key) !== value) {
    element.setAttribute(key, value);
  }
}

function isIgnored(node: Element): boolean {
  return node.matches(IGNORED_SELECTOR) || node.closest(IGNORED_SELECTOR) !== null;
}

function mark(element: Element): void {
  if (!isPostContainer(element)) return;
  const domMeta = extractDomPostMeta(element);
  const fiber = extractIdentityFromFiber(element, domMeta.tweetId);
  let tweetId: string | undefined;
  let userId: string | undefined;
  let screenName: string | undefined;
  let retweeterId: string | undefined;
  let retweeterName: string | undefined;
  let strategy: string;
  if (fiber.identity) {
    tweetId = fiber.identity.tweetId;
    userId = fiber.identity.userId;
    screenName = fiber.identity.screenName ?? domMeta.screenName;
    retweeterId = fiber.identity.retweeter?.userId;
    retweeterName = fiber.identity.retweeter?.screenName ?? domMeta.retweeterName;
    strategy = fiber.strategy;
  } else if (domMeta.screenName) {
    tweetId = domMeta.tweetId;
    screenName = domMeta.screenName;
    retweeterName = domMeta.retweeterName;
    strategy = "dom-fallback";
  } else {
    tweetId = domMeta.tweetId;
    strategy = "none";
  }
  const identity = `${tweetId ?? ""}|${userId ?? ""}|${screenName ?? ""}|${
    retweeterId ?? ""
  }|${retweeterName ?? ""}`;
  if (element.getAttribute(ATTR.identity) !== identity) {
    setAttribute(element, ATTR.identity, identity);
    element.removeAttribute(ATTR.decided);
    element.removeAttribute(ATTR.shown);
    // 遮罩与辅助技术状态由过滤引擎统一恢复，不能提前丢掉清理依据。
  }
  setAttribute(element, ATTR.tweet, tweetId);
  setAttribute(element, ATTR.user, userId);
  setAttribute(element, ATTR.name, screenName);
  setAttribute(element, ATTR.retweeter, retweeterId);
  setAttribute(element, ATTR.retweeterName, retweeterName);
  setAttribute(element, ATTR.strategy, strategy);
  setAttribute(element, ATTR.checked, "1");
}

export function installScanner(): () => void {
  const previous = (window as unknown as Record<symbol, unknown>)[
    SCANNER_STOP_SYMBOL
  ];
  if (typeof previous === "function") previous();

  const dirty = new Set<Element>();
  let scheduled = false;
  let stopped = false;
  const queue = (element: Element) => {
    dirty.add(element);
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (stopped) return;
      for (const tweet of dirty) if (tweet.isConnected) mark(tweet);
      dirty.clear();
    });
  };
  const scanAll = () => {
    if (document.hidden) return;
    const candidates = new Set<Element>([
      ...document.querySelectorAll(SEL.tweet),
      ...document.querySelectorAll(POST_CANDIDATES),
    ]);
    for (const candidate of candidates) {
      if (isPostContainer(candidate)) queue(candidate);
    }
  };
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      const target = mutation.target instanceof Element
        ? mutation.target
        : mutation.target.parentElement;
      // 忽略扩展自己的占位文案与弹窗，避免 DOM → 扫描 → DOM 的循环。
      if (target && isIgnored(target)) continue;
      const parent = target ? closestPost(target) : null;
      if (parent) queue(parent);
      for (const node of mutation.addedNodes) {
        if (!(node instanceof Element) || isIgnored(node)) continue;
        if (isPostContainer(node)) queue(node);
        node.querySelectorAll(POST_CANDIDATES).forEach(queue);
      }
    }
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["href", "data-href", "itemid"],
  });
  let timer: ReturnType<typeof setInterval> | undefined;
  let stop: () => void;
  const onRescan = () => scanAll();
  const onDestroy = () => stop();
  stop = () => {
    if (stopped) return;
    stopped = true;
    observer.disconnect();
    if (timer !== undefined) clearInterval(timer);
    dirty.clear();
    document.removeEventListener("visibilitychange", scanAll);
    window.removeEventListener(SCANNER_RESCAN_EVENT, onRescan);
    document.removeEventListener(SCANNER_RESCAN_EVENT, onRescan);
    window.removeEventListener(SCANNER_DESTROY_EVENT, onDestroy);
    document.removeEventListener(SCANNER_DESTROY_EVENT, onDestroy);
    const holder = window as unknown as Record<symbol, unknown>;
    if (holder[SCANNER_STOP_SYMBOL] === stop) {
      delete holder[SCANNER_STOP_SYMBOL];
    }
  };
  document.addEventListener("visibilitychange", scanAll);
  window.addEventListener(SCANNER_RESCAN_EVENT, onRescan);
  document.addEventListener(SCANNER_RESCAN_EVENT, onRescan);
  window.addEventListener(SCANNER_DESTROY_EVENT, onDestroy);
  document.addEventListener(SCANNER_DESTROY_EVENT, onDestroy);
  timer = setInterval(scanAll, 5_000);
  (window as unknown as Record<symbol, unknown>)[SCANNER_STOP_SYMBOL] = stop;
  scanAll();
  return stop;
}
