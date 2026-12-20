/**
 * X 页面上的选择器与 DOM 约定，集中一处维护。
 *
 * 原则：
 * - 优先用 `data-testid`（X 自己也在用，跨语言稳定）；
 * - 绝不依赖哈希类名（`r-xxxx` 那种每次构建都会变）；
 * - 同时兼容旧版桌面/移动（`[data-testid="tweet"]`）与新版无 testid 的 `<article>`。
 * X 改版时只需要改这个文件，选项页的诊断会对每一项做存在性自检。
 */

export const SEL = {
  /** 帖子容器：排除嵌套 article 与通知条目。 */
  tweet:
    ':is([data-testid="tweet"], article:not([data-testid="tweet"] article):not(article article)):not([data-testid="notification"])',
  /** 虚拟列表单元，隐藏时最小影响范围。 */
  cell: '[data-testid="cellInnerDiv"]',
  /** 更多菜单按钮。 */
  caret: '[data-testid="caret"]',
  menu: '[role="menu"]',
  menuItem: '[role="menuitem"]',
  blockItem: '[data-testid="block"]',
  confirmButton: '[data-testid="confirmationSheetConfirm"]',
  cancelButton: '[data-testid="confirmationSheetCancel"]',
  dialog: '[data-testid="confirmationSheetDialog"]',
  layers: "#layers",
  tweetText: '[data-testid="tweetText"]',
} as const;

/** 本扩展加在帖子上的属性，两个世界之间靠它对齐。 */
export const ATTR = {
  /** 作者数字 ID。 */
  user: "data-xlear-user",
  /** 作者用户名。 */
  name: "data-xlear-name",
  /** 转发者数字 ID。 */
  retweeter: "data-xlear-retweeter",
  /** 转发者用户名。 */
  retweeterName: "data-xlear-retweeter-name",
  /** 帖子自身 ID：X 复用时间线节点，靠它识别"这条 article 已经换帖子了"。 */
  tweet: "data-xlear-tweet",
  /** 身份来自哪一层读取（rnw-fiber / relay-hook / dom-fallback / none）。 */
  strategy: "data-xlear-strategy",
  /** 上次标记时的 (帖子, 作者, 转发者) 组合，用于识别节点复用。 */
  identity: "data-xlear-identity",
  /** 已被扫描器处理过（只表示"读到了作者"，不代表已做判定）。 */
  checked: "data-xlear-checked",
  /**
   * 已完成命中判定（隐藏或放行都算）。
   * 防闪规则盯的是这个属性：只盯 `checked` 的话，帖子会在"已扫描、判定还没回来"的
   * 几十毫秒里恢复可见，首屏会露出真实内容。
   */
  decided: "data-xlear-decided",
  /** 命中过滤后被隐藏的帖子。 */
  filtered: "data-xlear-filtered",
  /** 用户点了「显示」的帖子。 */
  shown: "data-xlear-shown",
  /** 弹层被临时抑制时的标记。 */
  suppressed: "data-xlear-suppressed",
} as const;

/** X 站内一级路径，不是用户名。 */
export const RESERVED_X_PATHS = new Set([
  "home",
  "explore",
  "notifications",
  "messages",
  "search",
  "settings",
  "compose",
  "i",
  "hashtag",
  "tos",
  "privacy",
  "login",
  "logout",
  "signup",
]);

const NOTIFICATION_SELECTOR = '[data-testid="notification"]';
const ARTICLE_READ_SELECTOR = '[data-testid="twitterArticleReadView"]';
const DIALOG_HOST_ID = "xlear-dialog-host";

function statusIdFromHref(href: string | null | undefined): string | undefined {
  if (!href) return undefined;
  return href.match(/\/status\/(\d{1,30})(?:$|[/?#])/)?.[1];
}

function pathnameOf(href: string | null | undefined): string | null {
  if (!href) return null;
  try {
    return new URL(href, location.origin).pathname;
  } catch {
    return null;
  }
}

function normalizeTweetUrl(href: string | null | undefined): string | undefined {
  if (!href) return undefined;
  if (!href.startsWith("/") && !href.startsWith("https://")) return undefined;
  try {
    return new URL(href, location.origin).toString();
  } catch {
    return undefined;
  }
}

function isCleanPermalink(href: string): boolean {
  const path = href.startsWith("/") ? href : pathnameOf(href) ?? href;
  return /^\/(?:[^/]+\/status|i\/web\/status)\/(\d{1,30})(?:$|\?)/.test(path);
}

/**
 * `SEL.tweet` 的等价判断。happy-dom 对 `:not(article article)` 这类复杂 :not 有解析缺陷，
 * 因此这里用 DOM 关系显式实现同一套语义，真实浏览器与测试环境行为一致。
 */
function matchesTweetSelector(el: Element): boolean {
  if (el.matches(NOTIFICATION_SELECTOR)) return false;
  if (el.matches('[data-testid="tweet"]')) return true;
  if (!el.matches("article")) return false;
  if (el.parentElement?.closest('[data-testid="tweet"]')) return false;
  if (el.parentElement?.closest("article")) return false;
  return true;
}

function closestTweet(el: Element): Element | null {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    if (matchesTweetSelector(cur)) return cur;
  }
  return null;
}

/** 是否是一条真正的帖子容器（排除嵌套、通知与侧栏条目）。 */
export function isPostContainer(el: Element): boolean {
  if (!matchesTweetSelector(el)) return false;
  if (el.parentElement && closestTweet(el.parentElement) !== null) return false;
  if (el.closest(NOTIFICATION_SELECTOR)) return false;
  const isLegacyTweet = el.matches('[data-testid="tweet"]');
  if (!isLegacyTweet && el.closest(ARTICLE_READ_SELECTOR)) return false;
  if (isLegacyTweet) return true;
  return el.closest('[data-href*="/status/"]') !== null ||
    Boolean(el.getAttribute("itemid")?.includes("/status/")) ||
    el.querySelector('a[href*="/status/"], [data-href*="/status/"], time') !== null;
}

/** 节点是否位于当前帖子内嵌的引用帖卡片里。 */
export function isInsideQuotedCard(node: Element, post: Element): boolean {
  const firstUserName = post.querySelector('[data-testid="User-Name"]');
  let cur = node.parentElement;
  while (cur && cur !== post) {
    if (cur.matches('[data-testid="quoteTweet"]')) return true;
    if (cur.matches('div[role="link"]') && cur !== post) {
      if (firstUserName && cur.contains(firstUserName)) {
        // 这是外层帖子的容器，继续向上。
      } else if (cur.querySelector('[data-testid="caret"], [role="group"]')) {
        // 外层帖子包装（带更多按钮或操作栏），不是引用卡片。
      } else if (
        cur.querySelector(
          '[data-testid="User-Name"], a[href*="/status/"], [data-href*="/status/"], time',
        )
      ) {
        return true;
      }
    }
    cur = cur.parentElement;
  }
  return false;
}

function nonQuoted<T extends Element>(post: Element, selector: string): T[] {
  return [...post.querySelectorAll<T>(selector)]
    .filter((el) => !isInsideQuotedCard(el, post));
}

function handleFromHref(href: string | null | undefined): string | undefined {
  if (!href) return undefined;
  const pathname = pathnameOf(href);
  if (!pathname) return undefined;
  const handle = pathname.match(/^\/([A-Za-z0-9_]{1,50})(?:\/|$)/)?.[1];
  if (!handle || RESERVED_X_PATHS.has(handle.toLowerCase())) return undefined;
  return handle;
}

function textMentionsHandle(text: string | null | undefined, handle: string): boolean {
  return (text ?? "").toLowerCase().includes(`@${handle.toLowerCase()}`);
}

function anchorMentionsHandle(anchor: Element, handle: string): boolean {
  if (textMentionsHandle(anchor.textContent, handle)) return true;
  for (const child of anchor.children) {
    if (textMentionsHandle(child.textContent, handle)) return true;
  }
  for (
    const sibling of [
      anchor.nextElementSibling,
      anchor.previousElementSibling,
      anchor.nextSibling instanceof Element ? null : anchor.nextSibling,
      anchor.previousSibling instanceof Element ? null : anchor.previousSibling,
    ]
  ) {
    if (sibling && textMentionsHandle(sibling.textContent, handle)) return true;
  }
  return false;
}

export interface DomPostMeta {
  tweetId?: string;
  tweetUrl?: string;
  screenName?: string;
  retweeterName?: string;
}

interface StatusCandidate {
  href: string;
  tweetId?: string;
  hasTime: boolean;
}

/** 从 DOM 提取帖子链接、作者与转发者（Layer 3 兜底 / 补充 Fiber 缺失字段）。 */
export function extractDomPostMeta(post: Element): DomPostMeta {
  const wrapperHref = post.closest('[data-href*="/status/"]')?.getAttribute("data-href") ??
    null;
  const itemId = post.getAttribute("itemid");
  const wrapperId = statusIdFromHref(wrapperHref);
  const itemIdStatus = statusIdFromHref(itemId);
  const initialId = wrapperId ?? itemIdStatus;
  const initialHref = wrapperId
    ? wrapperHref
    : itemIdStatus
    ? itemId
    : wrapperHref ?? itemId ?? null;

  const candidates: StatusCandidate[] = [];
  for (const link of nonQuoted<HTMLAnchorElement>(post, 'a[href*="/status/"]')) {
    const href = link.getAttribute("href") ?? link.href;
    if (!href) continue;
    candidates.push({
      href,
      tweetId: statusIdFromHref(href),
      hasTime: link.querySelector("time") !== null,
    });
  }
  for (const node of nonQuoted<HTMLElement>(post, '[data-href*="/status/"]')) {
    const href = node.getAttribute("data-href");
    if (!href) continue;
    candidates.push({
      href,
      tweetId: statusIdFromHref(href),
      hasTime: node.querySelector("time") !== null,
    });
  }

  let chosen: StatusCandidate | undefined;
  const focalMatch = location.pathname.match(
    /^\/(?:([^/]+)\/status|i\/web\/status)\/(\d{1,30})(?:\/|$)/,
  );
  const focalId = focalMatch?.[2];
  if (focalId) {
    const focalCandidates = candidates.filter((candidate) => candidate.tweetId === focalId);
    chosen = focalCandidates.find((candidate) => candidate.hasTime) ?? focalCandidates[0];
  }
  if (!chosen) {
    const timeCandidates = candidates.filter((candidate) =>
      candidate.hasTime && candidate.tweetId
    );
    const previousTweetId = post.getAttribute(ATTR.tweet);
    if (previousTweetId) {
      chosen = timeCandidates.find((candidate) =>
        candidate.tweetId === previousTweetId
      ) ?? timeCandidates[0];
    } else {
      chosen = timeCandidates[0];
    }
  }
  if (!chosen) {
    chosen = candidates.find((candidate) =>
      candidate.tweetId && isCleanPermalink(candidate.href)
    ) ?? candidates.find((candidate) => candidate.tweetId);
  }

  let tweetId: string | undefined;
  let tweetUrl: string | undefined;
  if (chosen?.tweetId) {
    tweetId = chosen.tweetId;
    tweetUrl = normalizeTweetUrl(chosen.href);
  } else if (initialId) {
    tweetId = initialId;
    tweetUrl = normalizeTweetUrl(initialHref);
  }

  let retweeterName: string | undefined;
  const socialContext = nonQuoted<HTMLElement>(post, '[data-testid="socialContext"]')[0];
  if (socialContext) {
    let anchor = socialContext.closest<HTMLAnchorElement>('a[href^="/"]');
    if (!anchor || !post.contains(anchor)) {
      anchor = socialContext.querySelector<HTMLAnchorElement>('a[href^="/"]');
    }
    if (anchor && post.contains(anchor)) {
      retweeterName = handleFromHref(anchor.getAttribute("href"));
    }
  }

  let screenName: string | undefined;
  if (tweetUrl) {
    const pathname = pathnameOf(tweetUrl);
    const fromUrl = pathname?.match(/^\/([A-Za-z0-9_]{1,50})\/status\//)?.[1];
    if (fromUrl && !RESERVED_X_PATHS.has(fromUrl.toLowerCase())) screenName = fromUrl;
  }
  if (!screenName) {
    for (const userName of nonQuoted<HTMLElement>(post, '[data-testid="User-Name"]')) {
      for (const anchor of userName.querySelectorAll<HTMLAnchorElement>('a[href^="/"]')) {
        const pathname = pathnameOf(anchor.getAttribute("href"));
        const handle = pathname?.match(/^\/([A-Za-z0-9_]{1,50})$/)?.[1];
        if (handle && !RESERVED_X_PATHS.has(handle.toLowerCase())) {
          screenName = handle;
          break;
        }
      }
      if (screenName) break;
      for (const span of userName.querySelectorAll("span")) {
        const handle = (span.textContent ?? "").trim().match(
          /^@([A-Za-z0-9_]{1,50})$/,
        )?.[1];
        if (handle && !RESERVED_X_PATHS.has(handle.toLowerCase())) {
          screenName = handle;
          break;
        }
      }
      if (screenName) break;
    }
  }
  if (!screenName) {
    for (const anchor of nonQuoted<HTMLAnchorElement>(post, 'a[href^="/"]')) {
      if (anchor.closest('[data-testid="socialContext"]')) continue;
      const pathname = pathnameOf(anchor.getAttribute("href"));
      const handle = pathname?.match(/^\/([A-Za-z0-9_]{1,50})$/)?.[1];
      if (!handle || RESERVED_X_PATHS.has(handle.toLowerCase())) continue;
      if (anchorMentionsHandle(anchor, handle)) {
        screenName = handle;
        break;
      }
    }
  }

  const meta: DomPostMeta = {};
  if (tweetId) meta.tweetId = tweetId;
  if (tweetUrl) meta.tweetUrl = tweetUrl;
  if (screenName) meta.screenName = screenName;
  if (retweeterName) meta.retweeterName = retweeterName;
  return meta;
}

/** 从帖子元素找到它所属的虚拟列表单元。 */
export function cellOf(tweet: Element): HTMLElement | null {
  return tweet.closest<HTMLElement>(SEL.cell);
}

/** 时间戳链接属于当前帖子；不要把引用帖或正文中的状态链接当成举报对象。 */
export function postLink(tweet: Element): HTMLAnchorElement | null {
  const links = [
    ...tweet.querySelectorAll<HTMLAnchorElement>('a[href*="/status/"]'),
  ]
    .filter((link) =>
      closestTweet(link) === tweet && !isInsideQuotedCard(link, tweet)
    );
  const id = tweet.getAttribute(ATTR.tweet);
  const linkId = (link: HTMLAnchorElement) =>
    link.getAttribute("href")?.match(/\/status\/(\d+)/)?.[1];
  return links.find((link) =>
    link.querySelector("time") && (!id || linkId(link) === id)
  ) ??
    (id ? links.find((link) => linkId(link) === id) : null) ??
    null;
}

/** 元素是否可见（同时兼容真实浏览器布局与 happy-dom）。 */
export function isVisibleElement(
  el: Element,
  options?: { ignoreSuppressed?: boolean },
): boolean {
  if (!el.isConnected) return false;
  const suppressed = Boolean(
    options?.ignoreSuppressed && el.closest(`[${ATTR.suppressed}]`),
  );
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    if ((cur as HTMLElement).hidden === true || cur.hasAttribute("hidden")) return false;
    if (cur.getAttribute("aria-hidden") === "true") return false;
    const style = getComputedStyle(cur);
    if (style.display === "none") return false;
    if (style.visibility === "hidden" && !suppressed) return false;
  }
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    (document.body?.getBoundingClientRect().width ?? 0) > 0 &&
    typeof el.getClientRects === "function" &&
    el.getClientRects().length === 0
  ) {
    return false;
  }
  return true;
}

/** 帖子的更多菜单按钮：旧版 testid 优先，新版无 testid 时按 aria 语义查找。 */
export function findPostCaret(post: Element): HTMLElement | null {
  const legacy = nonQuoted<HTMLElement>(post, '[data-testid="caret"]')[0];
  if (legacy) return legacy;
  for (const button of nonQuoted<HTMLElement>(post, "button")) {
    if (button.closest('[role="group"]')) continue;
    if (
      button.getAttribute("aria-haspopup") === "menu" ||
      /^(more|更多|もっと見る|ещё)/i.test(button.getAttribute("aria-label") ?? "")
    ) {
      return button;
    }
  }
  return null;
}

/** 当前可见的弹出菜单 / 底部操作面板。 */
export function findOpenMenus(): HTMLElement[] {
  return [
    ...document.querySelectorAll<HTMLElement>(
      '[role="menu"], [data-testid="Dropdown"], [data-testid="sheetDialog"]',
    ),
  ].filter((el) =>
    !el.closest(`#${DIALOG_HOST_ID}`) && isVisibleElement(el)
  );
}

function mismatchesExpectedHandle(text: string, expected?: string): boolean {
  if (!expected) return false;
  const wanted = expected.replace(/^@/, "").toLowerCase();
  const handles = [...text.matchAll(/@([A-Za-z0-9_]+)/g)].map((match) =>
    match[1]!.toLowerCase()
  );
  return handles.length > 0 && !handles.includes(wanted);
}

/** 菜单里的「屏蔽」项，可选按 @handle 校验避免误点别的账号。 */
export function findBlockMenuItem(expectedHandle?: string): HTMLElement | null {
  const direct = [...document.querySelectorAll<HTMLElement>('[data-testid="block"]')]
    .find((el) =>
      !el.closest(`#${DIALOG_HOST_ID}`) &&
      isVisibleElement(el) &&
      !mismatchesExpectedHandle(el.textContent ?? "", expectedHandle)
    );
  if (direct) return direct;

  const containers = [
    ...findOpenMenus(),
    ...[...document.querySelectorAll<HTMLElement>('[role="dialog"]')].filter((el) =>
      !el.closest(`#${DIALOG_HOST_ID}`) && isVisibleElement(el)
    ),
  ];
  const seen = new Set<Element>();
  for (const container of containers) {
    if (seen.has(container)) continue;
    seen.add(container);
    for (const item of container.querySelectorAll<HTMLElement>('[role="menuitem"], button')) {
      if (!isVisibleElement(item)) continue;
      const text = (item.textContent ?? "").trim();
      if (!/\bblock\b|屏蔽|ブロック|заблокировать/i.test(text)) continue;
      if (
        /\bmute\b|静音|ミュート|скрыть|report|举报|報告|пожаловаться|unfollow|取消关注/i
          .test(text)
      ) continue;
      if (
        expectedHandle && /@([A-Za-z0-9_]+)/.test(text) &&
        mismatchesExpectedHandle(text, expectedHandle)
      ) continue;
      return item;
    }
  }
  return null;
}

/** 原生确认弹窗里的确认按钮。 */
export function findNativeConfirmButton(dialog: Element): HTMLElement | null {
  const direct = dialog.querySelector<HTMLElement>('[data-testid="confirmationSheetConfirm"]');
  if (direct && isVisibleElement(direct, { ignoreSuppressed: true })) return direct;
  for (const button of dialog.querySelectorAll<HTMLElement>("button")) {
    if (!isVisibleElement(button, { ignoreSuppressed: true })) continue;
    const text = (button.textContent ?? "").trim();
    if (/^(?:block|屏蔽|ブロック|заблокировать)(?:\b|\s|$)/i.test(text)) return button;
  }
  return null;
}

/** 原生确认弹窗里的取消按钮。 */
export function findNativeCancelButton(dialog: Element): HTMLElement | null {
  const direct = dialog.querySelector<HTMLElement>('[data-testid="confirmationSheetCancel"]');
  if (direct && isVisibleElement(direct, { ignoreSuppressed: true })) return direct;
  for (const button of dialog.querySelectorAll<HTMLElement>("button")) {
    if (!isVisibleElement(button, { ignoreSuppressed: true })) continue;
    if (/^(cancel|取消|キャンセル|отмена)$/i.test((button.textContent ?? "").trim())) {
      return button;
    }
  }
  return null;
}

/** 找到 X 的原生确认弹窗；不看弹窗自身高度（外层 wrapper 可能为 0）。 */
export function findNativeConfirmDialog(): HTMLElement | null {
  const confirms = [
    ...document.querySelectorAll<HTMLElement>('[data-testid="confirmationSheetConfirm"]'),
  ].filter((button) =>
    !button.closest(`#${DIALOG_HOST_ID}`) &&
    isVisibleElement(button, { ignoreSuppressed: true })
  );
  for (const button of confirms) {
    const dialog = button.closest<HTMLElement>(
      '[data-testid="confirmationSheetDialog"], [role="alertdialog"], [role="dialog"], dialog[open]',
    );
    if (dialog) return dialog;
  }
  const candidates = [
    ...document.querySelectorAll<HTMLElement>(
      '[role="alertdialog"], [role="dialog"], dialog[open]',
    ),
  ].filter((el) =>
    el.id !== DIALOG_HOST_ID && !el.closest(`#${DIALOG_HOST_ID}`)
  );
  for (const dialog of candidates) {
    if (
      findNativeConfirmButton(dialog) !== null &&
      findNativeCancelButton(dialog) !== null
    ) return dialog;
  }
  return null;
}

/** 需要隐藏的弹层容器：旧版是 #layers 的直接子节点，新版是 body 下的 portal。 */
export function findPortalSuppressionTarget(dialog: Element): HTMLElement | null {
  const layers = document.getElementById("layers");
  if (layers && layers.contains(dialog)) {
    let node: Element = dialog;
    while (node.parentElement && node.parentElement !== layers) {
      node = node.parentElement;
    }
    if (node.parentElement === layers) return node as HTMLElement;
  }
  if (
    document.body && document.body.contains(dialog) &&
    !dialog.closest("#react-root")
  ) {
    let node: Element = dialog;
    while (node.parentElement && node.parentElement !== document.body) {
      node = node.parentElement;
    }
    if (
      node.parentElement === document.body &&
      node.id !== DIALOG_HOST_ID &&
      node.id !== "react-root"
    ) {
      return node as HTMLElement;
    }
  }
  return dialog as HTMLElement;
}

/** 两个内容脚本、权限与刷新消息共用，兼容旧移动域名的跳转前页面。 */
export const X_MATCHES = [
  "https://x.com/*",
  "https://mobile.x.com/*",
  "https://m.x.com/*",
  "https://twitter.com/*",
  "https://mobile.twitter.com/*",
  "https://m.twitter.com/*",
];
