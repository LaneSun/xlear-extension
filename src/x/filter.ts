/** 过滤引擎：压缩帖子并覆盖原内容，保留 X 的虚拟列表与用户发起的操作。 */
import { showConfirmDialog } from "./dialog.ts";
import {
  observeTheme,
  readTheme,
  themeVariables,
  type XTheme,
} from "./theme.ts";
import {
  ATTR,
  cellOf,
  findPostCaret,
  isPostContainer,
  SEL,
} from "./selectors.ts";
import { todayKey } from "../core/config.ts";

const STYLE_ID = "xlear-style";
const CELL_HIDDEN_ATTR = "data-xlear-cell-hidden";
const ANTIFLASH_ATTR = "data-xlear-antiflash";
const HEIGHT = "--xlear-height";
const CACHE_LIMIT = 2_000;
const WATCHDOG_MS = 1_500;
const CIRCUIT_BREAKER_MIN_POSTS = 3;
const SCAN_INTERVAL_MS = 3_000;

export interface MatchInfo {
  lists: string[];
}

export interface FilterTelemetry {
  totalPosts: number;
  checkedPosts: number;
  userIdCount: number;
  tweetIdCount: number;
  fallbackCount: number;
  strategies: Record<string, number>;
  caretsFound: number;
  hiddenPosts: number;
  matchedAccounts: number;
  antiFlash: "active" | "tripped" | "paused";
  watchdogReleases: number;
}

export interface FilterDeps {
  enabled: () => boolean;
  match: (userIds: string[]) => Promise<Map<string, MatchInfo>>;
  matchByScreenNames: (
    handles: string[],
  ) => Promise<Map<string, MatchInfo & { userId?: string }>>;
  allow: (userId: string, screenName?: string) => Promise<void>;
  countHidden: (userIds: readonly string[]) => void;
  blockOnX: (article: Element) => Promise<string | null>;
  evidenceUrl?: (target: {
    userId?: string;
    screenName?: string;
    lists: string[];
  }) => string | null;
  listName: (listId: string) => string;
  strings: () => {
    text: string;
    textNoHandle: string;
    show: string;
    neverHide: string;
    neverHideConfirm: string;
    neverHideConfirmAction: string;
    cancel: string;
    block: string;
    listSeparator: string;
    compact: string;
    compactNoHandle: string;
    hideAgain: string;
    moreActions: string;
    viewEvidence: string;
  };
}

export interface FilterHandle {
  refresh: (options?: { clear?: boolean }) => void;
  setEnabled: (nextEnabled: boolean) => void;
  telemetry: () => FilterTelemetry;
  matched: () => Map<string, MatchInfo>;
  destroy: () => void;
}

function ensureStyle(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
    html[${ANTIFLASH_ATTR}="1"] ${SEL.tweet}:not([${ATTR.decided}]) { visibility: hidden !important; }
    [${ATTR.suppressed}] { visibility: hidden !important; pointer-events: none !important; }
    /* 格子重建期间先保留高度；已识别的同格其他帖子不受这个规则影响。 */
    [${CELL_HIDDEN_ATTR}] ${SEL.tweet}:not([${ATTR.decided}]),
    ${SEL.tweet}[${ATTR.filtered}="hidden"] {
      position: relative !important;
      overflow: hidden !important;
      box-sizing: border-box !important;
      min-height: 0 !important;
      height: var(${HEIGHT}, 40px) !important;
      max-height: none !important;
    }
    /* 移动 X 的头像/媒体带独立 z-index；整个原始子树透明，避免穿透遮罩。 */
    ${SEL.tweet}[${ATTR.filtered}="hidden"] > :not([data-xlear-overlay]) {
      opacity: 0 !important;
      pointer-events: none !important;
    }
    /* 只有隐藏占位覆盖层绝对定位；用户点「显示」后的重新隐藏条自然排在帖子顶部。 */
    [data-xlear-overlay="hidden"] {
      position: absolute; inset: 0; z-index: 1;
      background: var(--xlear-bg, Canvas); color: var(--xlear-muted);
    }
  `;
  (document.head ?? document.documentElement).append(style);
}

const CARD_CSS = `
  :host { all: initial; display: block; }
  .xlear-root {
    box-sizing: border-box;
    width: 100%;
    font: 13px/18px var(--xl-font);
    color: var(--xl-muted);
    background: var(--xl-bg);
    color-scheme: var(--xl-color-scheme);
  }
  .xlear-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 38px;
    padding: 3px 12px;
    box-sizing: border-box;
    font: 13px/18px var(--xl-font);
    background: var(--xl-bg);
    color: var(--xl-muted);
    border-bottom: 1px solid var(--xl-border-subtle);
  }
  .xlear-icon { flex: none; opacity: 0.75; display: inline-flex; align-items: center; }
  .xlear-text {
    flex: 1 1 0;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .xlear-actions { flex: none; display: flex; align-items: center; gap: 4px; }
  .xlear-actions button {
    border: 0;
    background: transparent;
    font: inherit;
    cursor: pointer;
    touch-action: manipulation;
  }
  .xlear-actions button:focus-visible { outline: 2px solid var(--xl-accent); outline-offset: 2px; }
  .xlear-actions button:disabled { opacity: 0.5; cursor: wait; }
  .xlear-show {
    min-height: 32px;
    padding: 4px 10px;
    border-radius: 9999px;
    font-weight: 700;
    color: var(--xl-accent);
  }
  .xlear-more {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border-radius: 9999px;
    color: var(--xl-muted);
  }
  .xlear-show:hover, .xlear-more:hover { background: var(--xl-panel); }
  .xlear-error {
    display: block;
    padding: 4px 12px 6px;
    font: 13px/18px var(--xl-font);
    color: var(--xl-danger);
    overflow-wrap: anywhere;
  }
  .xlear-error:empty { display: none; }
  @media (pointer: coarse) {
    .xlear-show { min-height: 40px; min-width: 44px; }
    .xlear-more { min-width: 44px; height: 40px; }
  }
`;

const REHIDE_CSS = `
  :host { all: initial; display: block; }
  .xlear-rehide-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 30px;
    padding: 2px 12px;
    box-sizing: border-box;
    font: 12px/16px var(--xl-font);
    background: var(--xl-panel);
    color: var(--xl-muted);
    color-scheme: var(--xl-color-scheme);
    border-bottom: 1px solid var(--xl-border-subtle);
  }
  .xlear-rehide-icon { flex: none; opacity: 0.75; display: inline-flex; align-items: center; }
  .xlear-rehide-text {
    flex: 1 1 0;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .xlear-rehide-button {
    flex: none;
    min-height: 26px;
    padding: 2px 10px;
    border: 1px solid var(--xl-border-control);
    border-radius: 9999px;
    background: transparent;
    color: var(--xl-accent);
    font: inherit;
    font-weight: 700;
    cursor: pointer;
    touch-action: manipulation;
  }
  .xlear-rehide-button:focus-visible { outline: 2px solid var(--xl-accent); outline-offset: 2px; }
  @media (pointer: coarse) {
    .xlear-rehide-button { min-height: 32px; min-width: 44px; }
  }
`;

const MENU_CSS = `
  :host { all: initial; }
  .card-menu {
    display: flex;
    flex-direction: column;
    min-width: 180px;
    max-width: min(260px, calc(100vw - 16px));
    padding: 6px;
    box-sizing: border-box;
    border: 1px solid var(--xl-border-control);
    border-radius: 14px;
    background: var(--xl-panel);
    color: var(--xl-text);
    color-scheme: var(--xl-color-scheme);
    font: 14px/20px var(--xl-font);
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
  }
  .menu-item {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    box-sizing: border-box;
    min-height: 40px;
    padding: 8px 12px;
    border: 0;
    border-radius: 10px;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    text-decoration: none;
    cursor: pointer;
    touch-action: manipulation;
    overflow-wrap: anywhere;
  }
  .menu-item:hover, .menu-item:focus-visible { background: var(--xl-elevated); }
  .menu-item:focus-visible { outline: 2px solid var(--xl-accent); outline-offset: -2px; }
`;

function svgIcon(
  kind: "eyeOff" | "ellipsis",
  size: number,
  className: string,
): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", className);
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  if (kind === "eyeOff") {
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    const paths = [
      "M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49",
      "M14.084 14.158a3 3 0 0 1-4.242-4.242",
      "M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143",
      "m2 2 20 20",
    ];
    for (const d of paths) {
      const node = document.createElementNS(ns, "path");
      node.setAttribute("d", d);
      svg.append(node);
    }
  } else {
    svg.setAttribute("fill", "currentColor");
    svg.setAttribute("stroke", "none");
    for (const cx of [5, 12, 19]) {
      const node = document.createElementNS(ns, "circle");
      node.setAttribute("cx", String(cx));
      node.setAttribute("cy", "12");
      node.setAttribute("r", "1.6");
      svg.append(node);
    }
  }
  return svg;
}

interface HiddenMediaState {
  element: HTMLMediaElement;
  muted: boolean;
}

interface HiddenState {
  identity: string | null;
  signature: string;
  overlay: HTMLElement;
  bar: HTMLElement;
  error: HTMLElement;
  cell: HTMLElement | null;
  matchedAccount: string;
  children: Map<Element, { aria: string | null; inert: boolean }>;
  media: HiddenMediaState[];
}

interface CardMenuState {
  host: HTMLElement;
  article: Element;
  trigger: HTMLElement;
  cleanup: () => void;
  applyTheme: (theme: XTheme) => void;
}

const POST_CANDIDATES = 'article, [data-testid="tweet"]';

function postElements(root: ParentNode = document): Element[] {
  return [...root.querySelectorAll(POST_CANDIDATES)].filter(isPostContainer);
}

function closestPost(node: Element | null): Element | null {
  for (
    let current: Element | null = node;
    current;
    current = current.parentElement
  ) {
    if (isPostContainer(current)) return current;
  }
  return null;
}

function normalizedHandle(
  value: string | null | undefined,
): string | undefined {
  if (!value) return undefined;
  const normalized = value.trim().replace(/^@+/, "").toLowerCase();
  return normalized.length > 0 ? normalized : undefined;
}

export function installFilter(deps: FilterDeps): FilterHandle {
  const hidden = new Map<Element, HiddenState>();
  const rehideBars = new Map<Element, HTMLElement>();
  const observedBars = new Map<Element, Element>();
  let cardMenu: CardMenuState | null = null;
  const idCache = new Map<string, MatchInfo | null>();
  const handleCache = new Map<
    string,
    (MatchInfo & { userId?: string }) | null
  >();
  const pendingIds = new Set<string>();
  const pendingHandles = new Set<string>();
  const inFlightIds = new Set<string>();
  const inFlightHandles = new Set<string>();
  const classifyTimeouts = new Set<ReturnType<typeof setTimeout>>();
  const undecided = new Map<Element, number>();
  const counted = new Set<string>();
  const dirtyQueue = new Set<Element>();
  let countedDay = todayKey();
  let generation = 0;
  let stopped = false;
  let activeEnabled = false;
  let circuitBreakerTripped = false;
  let watchdogReleases = 0;
  let successfulExtractions = 0;
  let idTimer: ReturnType<typeof setTimeout> | undefined;
  let handleTimer: ReturnType<typeof setTimeout> | undefined;
  let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
  let watchdogAt = 0;
  let scanTimer: ReturnType<typeof setInterval> | undefined;
  let dirtyFrame = 0;
  let anchorFrame = 0;
  let observer: MutationObserver | null = null;
  let resize: ResizeObserver | null = null;
  let themeStop: (() => void) | undefined;
  let currentTheme: XTheme = readTheme();
  let viewportAnchor: {
    article: Element;
    identity: string | null;
    top: number;
    x: number;
    y: number;
    url: string;
  } | undefined;

  const dropAnchor = () => {
    if (anchorFrame) cancelAnimationFrame(anchorFrame);
    anchorFrame = 0;
    viewportAnchor = undefined;
  };

  const measureHeaderBottom = (): number => {
    let max = 0;
    const consider = (node: Element) => {
      const position = getComputedStyle(node).position;
      if (position !== "fixed" && position !== "sticky") return;
      const rect = node.getBoundingClientRect();
      if (
        rect.top <= 4 && rect.bottom > 0 && rect.bottom <= 160 &&
        rect.bottom > max
      ) {
        max = rect.bottom;
      }
    };
    const candidates = document.querySelectorAll(
      'header, [role="banner"], [data-testid="primaryColumn"] > div > div:first-child, nav[role="navigation"]',
    );
    for (const node of candidates) consider(node);
    return Math.min(160, Math.max(0, max));
  };

  // 只补偿本插件造成的高度变化。X 或浏览器已恢复位置、用户已滚动时，交还定位控制。
  const captureAnchor = (changed: Element) => {
    // 新挂载或复用的帖子由 X 的路由/虚拟列表负责定位；只锚定已经显示过的帖子变化。
    if (
      !activeEnabled || !changed.hasAttribute(ATTR.decided) || viewportAnchor ||
      stopped ||
      document.hidden || window.scrollY === 0
    ) return;
    const headerBottom = measureHeaderBottom();
    const visible = postElements().map((article) => ({
      article,
      rect: article.getBoundingClientRect(),
    })).filter(({ rect }) =>
      rect.bottom > headerBottom && rect.top < innerHeight
    )
      .sort((a, b) => a.rect.top - b.rect.top);
    // 部分露出的帖子也算当前阅读位置，否则点击「显示」会被滚到展开内容的末尾。
    const candidate = visible[0];
    if (!candidate) return;
    viewportAnchor = {
      article: candidate.article,
      identity: candidate.article.getAttribute(ATTR.identity),
      top: candidate.rect.top,
      x: scrollX,
      y: scrollY,
      url: location.href,
    };
    // 留一帧给 X 的 ResizeObserver / 虚拟列表重新测量，再检查它是否已自行校正。
    anchorFrame = requestAnimationFrame(() => {
      anchorFrame = requestAnimationFrame(() => {
        anchorFrame = 0;
        const saved = viewportAnchor;
        viewportAnchor = undefined;
        if (
          !saved || location.href !== saved.url || scrollY !== saved.y ||
          scrollX !== saved.x || !saved.article.isConnected ||
          saved.article.getAttribute(ATTR.identity) !== saved.identity
        ) return;
        const delta = saved.article.getBoundingClientRect().top - saved.top;
        if (Math.abs(delta) > 0.5) {
          window.scrollBy({ top: delta, behavior: "instant" });
        }
      });
    });
  };

  function closeCardMenu(): void {
    if (!cardMenu) return;
    const current = cardMenu;
    cardMenu = null;
    current.cleanup();
    current.host.remove();
    if (current.trigger.isConnected) {
      current.trigger.setAttribute("aria-expanded", "false");
    }
  }

  function openCardMenu(options: {
    article: Element;
    trigger: HTMLElement;
    userId?: string;
    canBlock: boolean;
    evidenceHref: string | null;
    strings: ReturnType<FilterDeps["strings"]>;
    onNeverHide: () => Promise<void>;
    onBlockOnX: () => Promise<void>;
  }): void {
    closeCardMenu();
    const host = document.createElement("div");
    host.id = "xlear-card-menu-host";
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    const applyTheme = (theme: XTheme) => {
      style.textContent = `:host { ${themeVariables(theme)} }${MENU_CSS}`;
    };
    applyTheme(currentTheme);
    const menu = document.createElement("div");
    menu.className = "card-menu";
    menu.setAttribute("role", "menu");
    const addButton = (
      actionName: string,
      label: string,
      action: () => Promise<void>,
    ) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "menu-item";
      item.setAttribute("role", "menuitem");
      item.setAttribute("data-action", actionName);
      item.textContent = label;
      item.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        closeCardMenu();
        void Promise.resolve().then(action).catch(() => {});
      });
      menu.append(item);
    };
    if (options.userId) {
      addButton("allow", options.strings.neverHide, options.onNeverHide);
    }
    if (options.canBlock) {
      addButton("block", options.strings.block, options.onBlockOnX);
    }
    if (options.evidenceHref) {
      const link = document.createElement("a");
      link.className = "menu-item";
      link.setAttribute("role", "menuitem");
      link.setAttribute("data-action", "evidence");
      link.setAttribute("href", options.evidenceHref);
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noreferrer");
      link.textContent = options.strings.viewEvidence;
      link.addEventListener("click", (event) => {
        event.stopPropagation();
        closeCardMenu();
      });
      menu.append(link);
    }
    shadow.append(style, menu);
    host.style.position = "fixed";
    host.style.zIndex = "2147482999";
    host.style.left = "0px";
    host.style.top = "0px";
    host.addEventListener("click", (event) => event.stopPropagation());
    host.addEventListener("pointerdown", (event) => event.stopPropagation());
    document.body.append(host);

    const rect = options.trigger.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const itemCount = menu.children.length || 1;
    const menuWidth = menuRect.width || 200;
    const menuHeight = menuRect.height || itemCount * 40 + 12;
    const viewportWidth = window.innerWidth || 1024;
    const viewportHeight = window.innerHeight || 768;
    const preferredLeft = rect.right > 0 ? rect.right - menuWidth : rect.left;
    const left = Math.min(
      Math.max(8, preferredLeft),
      Math.max(8, viewportWidth - menuWidth - 8),
    );
    let top = rect.bottom + 4;
    if (top + menuHeight > viewportHeight - 8) {
      top = Math.max(8, rect.top - menuHeight - 4);
    }
    host.style.left = `${left}px`;
    host.style.top = `${top}px`;

    const outside = (event: Event) => {
      const path = typeof event.composedPath === "function"
        ? event.composedPath()
        : [];
      if (path.includes(host) || path.includes(options.trigger)) return;
      closeCardMenu();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeCardMenu();
    };
    const onScroll = () => closeCardMenu();
    const onResize = () => closeCardMenu();
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("click", outside, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    options.trigger.setAttribute("aria-expanded", "true");
    cardMenu = {
      host,
      article: options.article,
      trigger: options.trigger,
      cleanup: () => {
        document.removeEventListener("pointerdown", outside, true);
        document.removeEventListener("click", outside, true);
        document.removeEventListener("keydown", onKey, true);
        window.removeEventListener("scroll", onScroll, true);
        window.removeEventListener("resize", onResize);
      },
      applyTheme,
    };
  }

  function removeRehide(article: Element): void {
    const host = rehideBars.get(article);
    if (!host) return;
    rehideBars.delete(article);
    host.remove();
  }

  function mountRehideBar(article: Element, text: string): void {
    removeRehide(article);
    if (!article.isConnected) return;
    const strings = deps.strings();
    const host = document.createElement("div");
    host.setAttribute("data-xlear-overlay", "rehide");
    host.setAttribute("data-xlear-rehide", "");
    host.setAttribute(
      "data-xlear-rehide-identity",
      article.getAttribute(ATTR.identity) ?? "",
    );
    host.style.cssText = themeVariables(currentTheme);
    host.addEventListener("click", (event) => event.stopPropagation());
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = REHIDE_CSS;
    const bar = document.createElement("div");
    bar.className = "xlear-rehide-bar";
    const icon = svgIcon("eyeOff", 14, "xlear-rehide-icon");
    const label = document.createElement("span");
    label.className = "xlear-rehide-text";
    label.textContent = text;
    label.title = text;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "xlear-rehide-button";
    button.textContent = strings.hideAgain;
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      removeRehide(article);
      article.removeAttribute(ATTR.shown);
      collect(article);
    });
    bar.append(icon, label, button);
    shadow.append(style, bar);
    article.prepend(host);
    rehideBars.set(article, host);
  }

  const release = (article: Element) => {
    if (cardMenu && cardMenu.article === article) closeCardMenu();
    const state = hidden.get(article);
    if (state) {
      if (article.isConnected) captureAnchor(article);
      resize?.unobserve(state.bar);
      observedBars.delete(state.bar);
      state.overlay.remove();
      for (const [child, old] of state.children) {
        if (old.aria === null) child.removeAttribute("aria-hidden");
        else child.setAttribute("aria-hidden", old.aria);
        child.toggleAttribute("inert", old.inert);
      }
      for (const saved of state.media) {
        saved.element.muted = saved.muted;
      }
      const marker = state.cell?.getAttribute(CELL_HIDDEN_ATTR);
      if (
        state.cell && marker !== null &&
        (marker === state.matchedAccount ||
          postElements(state.cell).length <= 1)
      ) {
        state.cell.removeAttribute(CELL_HIDDEN_ATTR);
        state.cell.style.removeProperty(HEIGHT);
      }
      hidden.delete(article);
    }
    article.removeAttribute(ATTR.filtered);
    (article as HTMLElement).style.removeProperty(HEIGHT);
  };

  const measure = (article: Element, state: HiddenState) => {
    if (!article.isConnected) return;
    const measured = Math.ceil(
      state.bar.getBoundingClientRect().height +
        state.error.getBoundingClientRect().height,
    );
    if (measured <= 0) return;
    const height = `${measured}px`;
    const node = article as HTMLElement;
    if (node.style.getPropertyValue(HEIGHT) !== height) {
      if (node.style.getPropertyValue(HEIGHT)) captureAnchor(article);
      node.style.setProperty(HEIGHT, height);
    }
    if (state.cell?.getAttribute(CELL_HIDDEN_ATTR)) {
      state.cell.style.setProperty(HEIGHT, height);
    }
  };

  const trackMedia = (article: Element, state: HiddenState) => {
    for (
      const media of article.querySelectorAll<HTMLMediaElement>("video, audio")
    ) {
      if (!state.media.some((entry) => entry.element === media)) {
        state.media.push({ element: media, muted: media.muted });
      }
      try {
        media.pause();
      } catch {
        // 测试环境或尚未加载的媒体没有 pause 实现，忽略即可。
      }
      media.muted = true;
    }
  };

  const hide = (
    article: Element,
    info: MatchInfo,
    target: { userId?: string; screenName?: string },
  ) => {
    const userId = target.userId;
    const screenName = target.screenName;
    const strings = deps.strings();
    const names = info.lists.map(deps.listName).join(strings.listSeparator);
    const canBlock = findPostCaret(article) !== null;
    const evidenceHref = deps.evidenceUrl?.({
      userId,
      screenName,
      lists: info.lists,
    }) ?? null;
    const signature = JSON.stringify([
      article.getAttribute(ATTR.identity),
      names,
      strings,
      canBlock,
      userId ?? "",
      screenName ?? "",
      evidenceHref ?? "",
    ]);
    let state = hidden.get(article);
    if (
      state &&
      (state.signature !== signature || !article.contains(state.overlay))
    ) {
      release(article);
      state = undefined;
    }
    if (!state) {
      captureAnchor(article);
      const overlay = document.createElement("div");
      overlay.setAttribute("data-xlear-overlay", "hidden");
      if (userId) overlay.setAttribute("data-xlear-card", userId);
      const shadow = overlay.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = CARD_CSS;
      const root = document.createElement("div");
      root.className = "xlear-root";
      const bar = document.createElement("div");
      bar.className = "xlear-bar";
      if (userId) bar.setAttribute("data-xlear-card", userId);
      const icon = svgIcon("eyeOff", 15, "xlear-icon");
      const fullText = (screenName ? strings.compact : strings.compactNoHandle)
        .replaceAll("{user}", screenName ?? "")
        .replaceAll("{lists}", names);
      const label = document.createElement("span");
      label.className = "xlear-text";
      label.textContent = fullText;
      label.title = fullText;
      const actions = document.createElement("div");
      actions.className = "xlear-actions";
      const error = document.createElement("div");
      error.className = "xlear-error";
      error.setAttribute("role", "status");
      error.setAttribute("aria-live", "polite");
      const current = () =>
        article.isConnected && hidden.get(article)?.overlay === overlay;
      const setError = (message: string) => {
        error.textContent = message;
        const latest = hidden.get(article);
        if (latest && latest.overlay === overlay) measure(article, latest);
      };

      const showButton = document.createElement("button");
      showButton.type = "button";
      showButton.className = "xlear-show";
      showButton.textContent = strings.show;
      showButton.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!current()) return;
        article.setAttribute(ATTR.shown, "1");
        release(article);
        mountRehideBar(article, fullText);
      });
      actions.append(showButton);

      const hasMenu = Boolean(userId) || canBlock || evidenceHref !== null;
      if (hasMenu) {
        const moreButton = document.createElement("button");
        moreButton.type = "button";
        moreButton.className = "xlear-more";
        moreButton.setAttribute("aria-label", strings.moreActions);
        moreButton.setAttribute("aria-haspopup", "menu");
        moreButton.setAttribute("aria-expanded", "false");
        moreButton.title = strings.moreActions;
        moreButton.append(svgIcon("ellipsis", 16, "xlear-more-icon"));
        moreButton.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!current()) return;
          if (cardMenu?.trigger === moreButton) {
            closeCardMenu();
            return;
          }
          openCardMenu({
            article,
            trigger: moreButton,
            userId,
            canBlock,
            evidenceHref,
            strings,
            onNeverHide: async () => {
              try {
                const confirmed = await showConfirmDialog({
                  screenName,
                  strings: {
                    title: strings.neverHideConfirm,
                    ariaLabel: strings.neverHideConfirm,
                    confirm: strings.neverHideConfirmAction,
                    cancel: strings.cancel,
                  },
                });
                if (!confirmed || !current() || !userId) return;
                await deps.allow(userId, screenName);
                generation++;
                inFlightIds.clear();
                inFlightHandles.clear();
                pendingIds.delete(userId);
                idCache.set(userId, null);
                for (const [handle, hit] of handleCache) {
                  if (hit?.userId === userId) handleCache.set(handle, null);
                }
                for (const tweet of postElements()) {
                  const authorId = tweet.getAttribute(ATTR.user);
                  const retweeterId = tweet.getAttribute(ATTR.retweeter);
                  if (authorId === userId || retweeterId === userId) {
                    removeRehide(tweet);
                    tweet.removeAttribute(ATTR.shown);
                    release(tweet);
                  } else if (
                    screenName && (
                      normalizedHandle(tweet.getAttribute(ATTR.name)) ===
                        normalizedHandle(screenName) ||
                      normalizedHandle(
                          tweet.getAttribute(ATTR.retweeterName),
                        ) ===
                        normalizedHandle(screenName)
                    )
                  ) {
                    removeRehide(tweet);
                    tweet.removeAttribute(ATTR.shown);
                    release(tweet);
                  }
                }
              } catch (reason) {
                setError(
                  reason instanceof Error ? reason.message : String(reason),
                );
              }
            },
            onBlockOnX: async () => {
              try {
                const message = await deps.blockOnX(article);
                if (message) setError(message);
              } catch (reason) {
                setError(
                  reason instanceof Error ? reason.message : String(reason),
                );
              }
            },
          });
        });
        actions.append(moreButton);
      }

      bar.append(icon, label, actions);
      root.append(bar, error);
      shadow.append(style, root);
      // 点击占位卡片不应冒泡到 X 的整条帖子导航处理器。
      overlay.addEventListener("click", (event) => event.stopPropagation());
      article.append(overlay);
      state = {
        identity: article.getAttribute(ATTR.identity),
        signature,
        overlay,
        bar,
        error,
        cell: cellOf(article),
        matchedAccount: userId ?? screenName ?? "",
        children: new Map(),
        media: [],
      };
      hidden.set(article, state);
      observedBars.set(bar, article);
      resize?.observe(bar);
    }
    trackMedia(article, state);
    state.overlay.style.cssText = themeVariables(currentTheme);
    for (const child of article.children) {
      if (child === state.overlay || state.children.has(child)) continue;
      state.children.set(child, {
        aria: child.getAttribute("aria-hidden"),
        inert: child.hasAttribute("inert"),
      });
      child.setAttribute("aria-hidden", "true");
      child.setAttribute("inert", "");
    }
    // 只给独占格子留重建标记，不能连带收起同一格里的其他作者。
    if (state.cell) {
      if (postElements(state.cell).length <= 1) {
        state.cell.setAttribute(CELL_HIDDEN_ATTR, state.matchedAccount || "1");
      } else {
        state.cell.removeAttribute(CELL_HIDDEN_ATTR);
        state.cell.style.removeProperty(HEIGHT);
      }
    }
    article.setAttribute(ATTR.filtered, "hidden");
    article.setAttribute(ATTR.decided, "1");
    measure(article, state);
    if (userId) {
      const today = todayKey();
      if (today !== countedDay) {
        counted.clear();
        countedDay = today;
      }
      if (!counted.has(userId)) {
        counted.add(userId);
        deps.countHidden([userId]);
      }
    }
  };

  const trimCache = <K, V>(cache: Map<K, V>) => {
    while (cache.size > CACHE_LIMIT) {
      const first = cache.keys().next();
      if (first.done) break;
      cache.delete(first.value);
    }
  };

  const markUndecided = (article: Element) => {
    if (!undecided.has(article)) undecided.set(article, Date.now());
    scheduleWatchdog();
  };

  const classifyIds = async () => {
    idTimer = undefined;
    const users = [...pendingIds];
    pendingIds.clear();
    if (!users.length || stopped || !activeEnabled) return;
    const revision = generation;
    users.forEach((id) => inFlightIds.add(id));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const matches = await Promise.race([
        deps.match(users),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error("Match timeout")), 5_000);
          classifyTimeouts.add(timeout);
        }),
      ]);
      if (stopped || !activeEnabled || revision !== generation) return;
      for (const id of users) idCache.set(id, matches.get(id) ?? null);
      trimCache(idCache);
      const asked = new Set(users);
      for (const tweet of postElements()) {
        const author = tweet.getAttribute(ATTR.user);
        const retweeter = tweet.getAttribute(ATTR.retweeter);
        if (
          (author && asked.has(author)) ||
          (retweeter && asked.has(retweeter))
        ) collect(tweet);
      }
    } catch {
      // 看门狗放行未判定的帖子；周期扫描重试，已隐藏内容保持原状。
    } finally {
      if (timeout !== undefined) {
        clearTimeout(timeout);
        classifyTimeouts.delete(timeout);
      }
      if (revision === generation) {
        users.forEach((id) => inFlightIds.delete(id));
      }
    }
  };

  const classifyHandles = async () => {
    handleTimer = undefined;
    const handles = [...pendingHandles];
    pendingHandles.clear();
    if (!handles.length || stopped || !activeEnabled) return;
    const revision = generation;
    handles.forEach((handle) => inFlightHandles.add(handle));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const matches = await Promise.race([
        deps.matchByScreenNames(handles),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error("Match timeout")), 5_000);
          classifyTimeouts.add(timeout);
        }),
      ]);
      if (stopped || !activeEnabled || revision !== generation) return;
      const normalized = new Map<string, MatchInfo & { userId?: string }>();
      for (const [key, value] of matches) {
        const normalizedKey = key.trim().replace(/^@+/, "").toLowerCase();
        if (normalizedKey) normalized.set(normalizedKey, value);
      }
      for (const handle of handles) {
        handleCache.set(handle, normalized.get(handle) ?? null);
      }
      trimCache(handleCache);
      const asked = new Set(handles);
      for (const tweet of postElements()) {
        if (
          asked.has(normalizedHandle(tweet.getAttribute(ATTR.name)) ?? "") ||
          asked.has(
            normalizedHandle(tweet.getAttribute(ATTR.retweeterName)) ?? "",
          )
        ) collect(tweet);
      }
    } catch {
      // 看门狗放行未判定的帖子；周期扫描重试，已隐藏内容保持原状。
    } finally {
      if (timeout !== undefined) {
        clearTimeout(timeout);
        classifyTimeouts.delete(timeout);
      }
      if (revision === generation) {
        handles.forEach((handle) => inFlightHandles.delete(handle));
      }
    }
  };

  const tripCircuitBreaker = () => {
    circuitBreakerTripped = true;
    document.documentElement.removeAttribute(ANTIFLASH_ATTR);
  };

  const recoverCircuitBreaker = () => {
    circuitBreakerTripped = false;
    if (activeEnabled) {
      document.documentElement.setAttribute(ANTIFLASH_ATTR, "1");
    }
  };

  const evaluateCircuitBreaker = () => {
    if (!activeEnabled) return;
    if (watchdogReleases >= 3 && successfulExtractions === 0) {
      if (!circuitBreakerTripped) tripCircuitBreaker();
      return;
    }
    let checked = 0;
    let zero = 0;
    for (const article of postElements()) {
      if (!article.hasAttribute(ATTR.checked)) continue;
      checked++;
      if (
        !article.getAttribute(ATTR.user) &&
        !article.getAttribute(ATTR.retweeter) &&
        !article.getAttribute(ATTR.name) &&
        !article.getAttribute(ATTR.retweeterName)
      ) {
        zero++;
      }
    }
    if (checked >= CIRCUIT_BREAKER_MIN_POSTS && zero === checked) {
      if (!circuitBreakerTripped) tripCircuitBreaker();
    }
  };

  function scheduleWatchdog(): void {
    if (!activeEnabled || stopped || undecided.size === 0) {
      if (watchdogTimer !== undefined) {
        clearTimeout(watchdogTimer);
        watchdogTimer = undefined;
        watchdogAt = 0;
      }
      return;
    }
    let earliest = Infinity;
    for (const since of undecided.values()) {
      if (since < earliest) earliest = since;
    }
    if (!Number.isFinite(earliest)) return;
    const due = Math.max(Date.now() + 20, earliest + WATCHDOG_MS);
    if (watchdogTimer !== undefined && due >= watchdogAt) return;
    if (watchdogTimer !== undefined) clearTimeout(watchdogTimer);
    watchdogAt = due;
    watchdogTimer = setTimeout(() => {
      watchdogTimer = undefined;
      watchdogAt = 0;
      if (!activeEnabled || stopped) return;
      const now = Date.now();
      for (const [article, since] of [...undecided]) {
        if (!article.isConnected || now - since >= WATCHDOG_MS) {
          article.setAttribute(ATTR.decided, "1");
          undecided.delete(article);
          watchdogReleases++;
        }
      }
      evaluateCircuitBreaker();
      scheduleWatchdog();
    }, Math.max(0, due - Date.now()));
  }

  const collect = (article: Element) => {
    if (
      stopped || !activeEnabled || !article.isConnected ||
      !isPostContainer(article)
    ) return;
    const state = hidden.get(article);
    if (state && state.identity !== article.getAttribute(ATTR.identity)) {
      release(article);
    }
    const rehide = rehideBars.get(article);
    if (rehide) {
      const identity = article.getAttribute(ATTR.identity);
      if (article.getAttribute(ATTR.shown) !== "1") {
        removeRehide(article);
      } else if (
        rehide.getAttribute("data-xlear-rehide-identity") !== identity
      ) {
        removeRehide(article);
        article.removeAttribute(ATTR.shown);
      }
    }
    const cell = cellOf(article);
    const marked = cell?.getAttribute(CELL_HIDDEN_ATTR);
    if (marked && cell) {
      const stillHidden = postElements(cell).some((tweet) => {
        if (tweet.getAttribute(ATTR.filtered) !== "hidden") return false;
        const tweetState = hidden.get(tweet);
        return tweetState?.matchedAccount === marked ||
          (tweet.getAttribute(ATTR.user) ?? "") === marked;
      });
      if (!stillHidden) {
        cell.removeAttribute(CELL_HIDDEN_ATTR);
        cell.style.removeProperty(HEIGHT);
      }
    }
    if (!article.hasAttribute(ATTR.checked)) {
      markUndecided(article);
      return;
    }

    const authorId = article.getAttribute(ATTR.user) ?? undefined;
    const retweeterId = article.getAttribute(ATTR.retweeter) ?? undefined;
    const authorName = article.getAttribute(ATTR.name) ?? undefined;
    const retweeterName = article.getAttribute(ATTR.retweeterName) ?? undefined;
    if (authorId || retweeterId || authorName || retweeterName) {
      successfulExtractions++;
      if (circuitBreakerTripped) recoverCircuitBreaker();
    }
    if (article.getAttribute(ATTR.shown) === "1") {
      release(article);
      article.setAttribute(ATTR.decided, "1");
      undecided.delete(article);
      scheduleWatchdog();
      return;
    }

    if (authorId || retweeterId) {
      const ids = [
        ...new Set(
          [authorId, retweeterId].filter((value): value is string =>
            Boolean(value)
          ),
        ),
      ];
      const missing = ids.filter((id) => !idCache.has(id));
      if (missing.length > 0) {
        for (const id of missing) {
          if (!inFlightIds.has(id)) {
            pendingIds.add(id);
            idTimer ??= setTimeout(() => void classifyIds(), 40);
          }
        }
        markUndecided(article);
        return;
      }
      const authorMatch = authorId ? idCache.get(authorId) ?? null : null;
      const retweeterMatch = retweeterId
        ? idCache.get(retweeterId) ?? null
        : null;
      const lists = [
        ...new Set([
          ...(authorMatch?.lists ?? []),
          ...(retweeterMatch?.lists ?? []),
        ]),
      ];
      if (lists.length > 0) {
        const matchedUserId = authorMatch ? authorId! : retweeterId!;
        const matchedScreenName = authorMatch ? authorName : retweeterName;
        hide(article, { lists }, {
          userId: matchedUserId,
          screenName: matchedScreenName,
        });
      } else {
        release(article);
        article.setAttribute(ATTR.decided, "1");
      }
      undecided.delete(article);
      scheduleWatchdog();
      return;
    }

    const authorHandle = normalizedHandle(authorName);
    const retweeterHandle = normalizedHandle(retweeterName);
    if (authorHandle || retweeterHandle) {
      const handles = [
        ...new Set(
          [authorHandle, retweeterHandle].filter((value): value is string =>
            Boolean(value)
          ),
        ),
      ];
      const missing = handles.filter((handle) => !handleCache.has(handle));
      if (missing.length > 0) {
        for (const handle of missing) {
          if (!inFlightHandles.has(handle)) {
            pendingHandles.add(handle);
            handleTimer ??= setTimeout(() => void classifyHandles(), 40);
          }
        }
        markUndecided(article);
        return;
      }
      const authorHit = authorHandle
        ? handleCache.get(authorHandle) ?? null
        : null;
      const retweeterHit = retweeterHandle
        ? handleCache.get(retweeterHandle) ?? null
        : null;
      const lists = [
        ...new Set([
          ...(authorHit?.lists ?? []),
          ...(retweeterHit?.lists ?? []),
        ]),
      ];
      if (lists.length > 0) {
        const primary = authorHit ?? retweeterHit!;
        const hitHandle = authorHit ? authorHandle! : retweeterHandle!;
        hide(article, { lists }, {
          userId: primary.userId,
          screenName: hitHandle,
        });
      } else {
        release(article);
        article.setAttribute(ATTR.decided, "1");
      }
      undecided.delete(article);
      scheduleWatchdog();
      return;
    }

    release(article);
    article.setAttribute(ATTR.decided, "1");
    undecided.delete(article);
    scheduleWatchdog();
    evaluateCircuitBreaker();
  };

  const scan = () => {
    if (!activeEnabled || stopped) return;
    for (const article of hidden.keys()) {
      if (!article.isConnected) release(article);
    }
    for (const article of [...rehideBars.keys()]) {
      if (!article.isConnected) removeRehide(article);
    }
    if (!document.hidden) postElements().forEach(collect);
  };

  const queueDirty = (article: Element) => {
    if (!activeEnabled || stopped) return;
    dirtyQueue.add(article);
    if (dirtyFrame) return;
    dirtyFrame = requestAnimationFrame(() => {
      dirtyFrame = 0;
      const nodes = [...dirtyQueue];
      dirtyQueue.clear();
      if (!activeEnabled || stopped) return;
      nodes.forEach(collect);
    });
  };

  const subscribeTheme = () => {
    if (themeStop) return;
    themeStop = observeTheme((theme) => {
      currentTheme = theme;
      for (const state of hidden.values()) {
        state.overlay.style.cssText = themeVariables(theme);
      }
      for (const host of rehideBars.values()) {
        host.style.cssText = themeVariables(theme);
      }
      cardMenu?.applyTheme(theme);
    });
  };

  const unsubscribeTheme = () => {
    themeStop?.();
    themeStop = undefined;
  };

  const startObservers = () => {
    if (!resize) {
      resize = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const article = observedBars.get(entry.target) ??
            closestPost(entry.target);
          const state = article ? hidden.get(article) : undefined;
          if (article && state) measure(article, state);
        }
      });
    }
    if (!observer) {
      observer = new MutationObserver((mutations) => {
        if (!activeEnabled || stopped) return;
        for (const mutation of mutations) {
          const target = mutation.target instanceof Element
            ? mutation.target
            : null;
          if (target?.closest("[data-xlear-overlay]")) continue;
          const parent = closestPost(target);
          if (parent) queueDirty(parent);
          for (const node of mutation.addedNodes) {
            if (
              !(node instanceof Element) || node.matches("[data-xlear-overlay]")
            ) continue;
            if (isPostContainer(node)) queueDirty(node);
            node.querySelectorAll(POST_CANDIDATES).forEach((tweet) => {
              if (isPostContainer(tweet)) queueDirty(tweet);
            });
          }
        }
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          ATTR.identity,
          ATTR.user,
          ATTR.name,
          ATTR.retweeter,
          ATTR.retweeterName,
          ATTR.tweet,
          ATTR.checked,
          ATTR.strategy,
        ],
      });
    }
    if (scanTimer === undefined) {
      scanTimer = setInterval(scan, SCAN_INTERVAL_MS);
    }
  };

  const stopObserversAndTimers = () => {
    observer?.disconnect();
    observer = null;
    resize?.disconnect();
    resize = null;
    if (scanTimer !== undefined) {
      clearInterval(scanTimer);
      scanTimer = undefined;
    }
    if (dirtyFrame) {
      cancelAnimationFrame(dirtyFrame);
      dirtyFrame = 0;
    }
    dirtyQueue.clear();
    if (idTimer !== undefined) {
      clearTimeout(idTimer);
      idTimer = undefined;
    }
    if (handleTimer !== undefined) {
      clearTimeout(handleTimer);
      handleTimer = undefined;
    }
    if (watchdogTimer !== undefined) {
      clearTimeout(watchdogTimer);
      watchdogTimer = undefined;
      watchdogAt = 0;
    }
    for (const timeout of classifyTimeouts) clearTimeout(timeout);
    classifyTimeouts.clear();
    dropAnchor();
  };

  const pauseRuntime = () => {
    generation++;
    closeCardMenu();
    for (const article of [...rehideBars.keys()]) {
      removeRehide(article);
      article.removeAttribute(ATTR.shown);
    }
    stopObserversAndTimers();
    for (const article of [...hidden.keys()]) release(article);
    undecided.clear();
    pendingIds.clear();
    pendingHandles.clear();
    inFlightIds.clear();
    inFlightHandles.clear();
    document.getElementById(STYLE_ID)?.remove();
    document.documentElement.removeAttribute(ANTIFLASH_ATTR);
    unsubscribeTheme();
  };

  const resumeRuntime = (emitRescan: boolean) => {
    generation++;
    ensureStyle();
    subscribeTheme();
    if (!circuitBreakerTripped) {
      document.documentElement.setAttribute(ANTIFLASH_ATTR, "1");
    } else {
      document.documentElement.removeAttribute(ANTIFLASH_ATTR);
    }
    startObservers();
    if (emitRescan) {
      window.dispatchEvent(new Event("xlear:scanner:rescan"));
    }
    scan();
  };

  window.addEventListener("popstate", dropAnchor, true);
  window.addEventListener("pagehide", dropAnchor, true);
  window.addEventListener("wheel", dropAnchor, {
    capture: true,
    passive: true,
  });
  window.addEventListener("touchstart", dropAnchor, {
    capture: true,
    passive: true,
  });
  const onVisibility = () => {
    if (!activeEnabled || stopped) return;
    if (!document.hidden) scan();
  };
  document.addEventListener("visibilitychange", onVisibility);

  if (deps.enabled()) {
    activeEnabled = true;
    ensureStyle();
    subscribeTheme();
    document.documentElement.setAttribute(ANTIFLASH_ATTR, "1");
    startObservers();
    scan();
  }

  return {
    refresh: (options) => {
      generation++;
      idCache.clear();
      handleCache.clear();
      pendingIds.clear();
      pendingHandles.clear();
      inFlightIds.clear();
      inFlightHandles.clear();
      if (idTimer !== undefined) {
        clearTimeout(idTimer);
        idTimer = undefined;
      }
      if (handleTimer !== undefined) {
        clearTimeout(handleTimer);
        handleTimer = undefined;
      }
      if (options?.clear) {
        counted.clear();
        countedDay = todayKey();
      }
      if (activeEnabled) scan();
    },
    setEnabled: (nextEnabled) => {
      if (stopped || nextEnabled === activeEnabled) return;
      if (!nextEnabled) {
        activeEnabled = false;
        pauseRuntime();
        return;
      }
      activeEnabled = true;
      resumeRuntime(true);
    },
    telemetry: () => {
      const articles = postElements();
      const strategies: Record<string, number> = {};
      const matched = new Set<string>();
      let checkedPosts = 0;
      let userIdCount = 0;
      let tweetIdCount = 0;
      let fallbackCount = 0;
      let caretsFound = 0;
      let hiddenPosts = 0;
      for (const article of articles) {
        if (article.hasAttribute(ATTR.checked)) checkedPosts++;
        const hasUserId = Boolean(
          article.getAttribute(ATTR.user) ||
            article.getAttribute(ATTR.retweeter),
        );
        const hasHandle = Boolean(
          article.getAttribute(ATTR.name) ||
            article.getAttribute(ATTR.retweeterName),
        );
        if (hasUserId) userIdCount++;
        if (article.getAttribute(ATTR.tweet)) tweetIdCount++;
        const strategy = article.getAttribute(ATTR.strategy);
        if (strategy) {
          strategies[strategy] = (strategies[strategy] ?? 0) + 1;
        }
        if (strategy === "dom-fallback" || (!hasUserId && hasHandle)) {
          fallbackCount++;
        }
        if (findPostCaret(article) !== null) caretsFound++;
        if (article.getAttribute(ATTR.filtered) === "hidden") {
          hiddenPosts++;
          const key = hidden.get(article)?.matchedAccount;
          if (key) matched.add(key);
        }
      }
      return {
        totalPosts: articles.length,
        checkedPosts,
        userIdCount,
        tweetIdCount,
        fallbackCount,
        strategies,
        caretsFound,
        hiddenPosts,
        matchedAccounts: matched.size,
        antiFlash: !activeEnabled
          ? "paused"
          : circuitBreakerTripped
          ? "tripped"
          : "active",
        watchdogReleases,
      };
    },
    matched: () => {
      const result = new Map<string, MatchInfo>();
      for (const [id, info] of idCache) {
        if (info) result.set(id, info);
      }
      for (const [handle, hit] of handleCache) {
        if (!hit) continue;
        const key = hit.userId ?? handle;
        const existing = result.get(key);
        result.set(key, {
          lists: [
            ...new Set([...(existing?.lists ?? []), ...hit.lists]),
          ],
        });
      }
      return result;
    },
    destroy: () => {
      if (stopped) return;
      stopped = true;
      activeEnabled = false;
      dropAnchor();
      window.removeEventListener("popstate", dropAnchor, true);
      window.removeEventListener("pagehide", dropAnchor, true);
      window.removeEventListener("wheel", dropAnchor, true);
      window.removeEventListener("touchstart", dropAnchor, true);
      document.removeEventListener("visibilitychange", onVisibility);
      closeCardMenu();
      for (const article of [...rehideBars.keys()]) removeRehide(article);
      stopObserversAndTimers();
      for (const article of [...hidden.keys()]) release(article);
      observedBars.clear();
      document.getElementById(STYLE_ID)?.remove();
      document.documentElement.removeAttribute(ANTIFLASH_ATTR);
      unsubscribeTheme();
      idCache.clear();
      handleCache.clear();
      pendingIds.clear();
      pendingHandles.clear();
      inFlightIds.clear();
      inFlightHandles.clear();
      undecided.clear();
    },
  };
}
