/** 过滤引擎：压缩帖子并覆盖原内容，保留 X 的虚拟列表与用户发起的操作。 */
import { showConfirmDialog } from "./dialog.ts";
import {
  observeTheme,
  readTheme,
  themeVariables,
  X_FONT_STACK,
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
      height: var(${HEIGHT}, 100px) !important;
      max-height: none !important;
    }
    /* 移动 X 的头像/媒体带独立 z-index；整个原始子树透明，避免穿透遮罩。 */
    ${SEL.tweet}[${ATTR.filtered}="hidden"] > :not([data-xlear-overlay]) {
      opacity: 0 !important;
      pointer-events: none !important;
    }
    [data-xlear-overlay] {
      position: absolute; inset: 0; z-index: 1;
      background: var(--xlear-bg, Canvas); color: var(--xlear-muted);
    }
    .xlear-placeholder {
      display: flex; flex-wrap: wrap; align-items: center; gap: 0 8px;
      box-sizing: border-box; width: 100%; padding: 4px 12px;
      font: 15px/20px ${X_FONT_STACK};
    }
    .xlear-placeholder .xlear-text {
      flex: 1 1 160px; min-width: 0; overflow-wrap: anywhere; padding: 8px 0;
    }
    .xlear-placeholder .xlear-actions { display: flex; flex-wrap: wrap; gap: 0 8px; }
    .xlear-placeholder button {
      min-height: 44px; max-width: 100%; padding: 8px 4px; border: 0; border-radius: 8px;
      background: transparent; color: var(--xlear-accent, #1d9bf0);
      font: inherit; font-weight: 700; cursor: pointer; touch-action: manipulation;
      overflow-wrap: anywhere;
    }
    .xlear-placeholder button:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
    .xlear-placeholder button:disabled { opacity: .5; cursor: wait; }
    .xlear-placeholder .xlear-error { flex-basis: 100%; color: var(--xlear-danger); overflow-wrap: anywhere; }
    @media (max-width: 600px) {
      .xlear-placeholder .xlear-text { flex-basis: 100%; }
      .xlear-placeholder .xlear-actions { width: 100%; justify-content: space-between; }
    }
  `;
  (document.head ?? document.documentElement).append(style);
}

interface HiddenMediaState {
  element: HTMLMediaElement;
  muted: boolean;
}

interface HiddenState {
  identity: string | null;
  signature: string;
  overlay: HTMLElement;
  card: HTMLElement;
  cell: HTMLElement | null;
  matchedAccount: string;
  children: Map<Element, { aria: string | null; inert: boolean }>;
  media: HiddenMediaState[];
}

const POST_CANDIDATES = 'article, [data-testid="tweet"]';

function postElements(root: ParentNode = document): Element[] {
  return [...root.querySelectorAll(POST_CANDIDATES)].filter(isPostContainer);
}

function closestPost(node: Element | null): Element | null {
  for (let current: Element | null = node; current; current = current.parentElement) {
    if (isPostContainer(current)) return current;
  }
  return null;
}

function normalizedHandle(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const normalized = value.trim().replace(/^@+/, "").toLowerCase();
  return normalized.length > 0 ? normalized : undefined;
}

export function installFilter(deps: FilterDeps): FilterHandle {
  const hidden = new Map<Element, HiddenState>();
  const idCache = new Map<string, MatchInfo | null>();
  const handleCache = new Map<string, (MatchInfo & { userId?: string }) | null>();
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
      if (rect.top <= 4 && rect.bottom > 0 && rect.bottom <= 160 && rect.bottom > max) {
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
      !activeEnabled || !changed.hasAttribute(ATTR.decided) || viewportAnchor || stopped ||
      document.hidden || window.scrollY === 0
    ) return;
    const headerBottom = measureHeaderBottom();
    const visible = postElements().map((article) => ({
      article,
      rect: article.getBoundingClientRect(),
    })).filter(({ rect }) => rect.bottom > headerBottom && rect.top < innerHeight)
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
        if (Math.abs(delta) > 0.5) window.scrollBy({ top: delta, behavior: "instant" });
      });
    });
  };

  const release = (article: Element) => {
    const state = hidden.get(article);
    if (state) {
      if (article.isConnected) captureAnchor(article);
      resize?.unobserve(state.card);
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
        (marker === state.matchedAccount || postElements(state.cell).length <= 1)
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
    const height = `${Math.ceil(state.card.getBoundingClientRect().height)}px`;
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
    for (const media of article.querySelectorAll<HTMLMediaElement>("video, audio")) {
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
    const signature = JSON.stringify([
      article.getAttribute(ATTR.identity),
      names,
      strings,
      canBlock,
      userId ?? "",
      screenName ?? "",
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
      overlay.setAttribute("data-xlear-overlay", "");
      const card = document.createElement("div");
      card.className = "xlear-placeholder";
      if (userId) card.setAttribute("data-xlear-card", userId);
      const label = document.createElement("span");
      label.className = "xlear-text";
      label.textContent = (screenName ? strings.text : strings.textNoHandle)
        .replaceAll("{user}", screenName ?? "").replaceAll("{lists}", names);
      const actions = document.createElement("div");
      actions.className = "xlear-actions";
      const error = document.createElement("span");
      error.className = "xlear-error";
      error.setAttribute("role", "status");
      const current = () => article.isConnected && hidden.get(article)?.overlay === overlay;
      const button = (label: string, action: () => Promise<void> | void) => {
        const node = document.createElement("button");
        node.type = "button";
        node.textContent = label;
        node.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!current()) return;
          node.disabled = true;
          error.textContent = "";
          void Promise.resolve().then(action).catch((reason: unknown) => {
            error.textContent = reason instanceof Error ? reason.message : String(reason);
          }).finally(() => {
            node.disabled = false;
          });
        });
        actions.append(node);
      };
      button(strings.show, () => {
        article.setAttribute("data-xlear-shown", "1");
        release(article);
      });
      if (userId) {
        button(strings.neverHide, async () => {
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
            if (authorId === userId || retweeterId === userId) release(tweet);
            else if (
              screenName && (
                normalizedHandle(tweet.getAttribute(ATTR.name)) ===
                  normalizedHandle(screenName) ||
                normalizedHandle(tweet.getAttribute(ATTR.retweeterName)) ===
                  normalizedHandle(screenName)
              )
            ) release(tweet);
          }
        });
      }
      if (canBlock) {
        button(strings.block, async () => {
          const message = await deps.blockOnX(article);
          if (message) error.textContent = message;
        });
      }
      card.append(label, actions, error);
      overlay.append(card);
      // 点击占位卡片不应冒泡到 X 的整条帖子导航处理器。
      overlay.addEventListener("click", (event) => event.stopPropagation());
      article.append(overlay);
      state = {
        identity: article.getAttribute(ATTR.identity),
        signature,
        overlay,
        card,
        cell: cellOf(article),
        matchedAccount: userId ?? screenName ?? "",
        children: new Map(),
        media: [],
      };
      hidden.set(article, state);
      resize?.observe(card);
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
      if (revision === generation) users.forEach((id) => inFlightIds.delete(id));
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
          asked.has(normalizedHandle(tweet.getAttribute(ATTR.retweeterName)) ?? "")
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
          const article = closestPost(entry.target);
          const state = article ? hidden.get(article) : undefined;
          if (article && state) measure(article, state);
        }
      });
    }
    if (!observer) {
      observer = new MutationObserver((mutations) => {
        if (!activeEnabled || stopped) return;
        for (const mutation of mutations) {
          const target = mutation.target instanceof Element ? mutation.target : null;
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
  window.addEventListener("wheel", dropAnchor, { capture: true, passive: true });
  window.addEventListener("touchstart", dropAnchor, { capture: true, passive: true });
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
          article.getAttribute(ATTR.user) || article.getAttribute(ATTR.retweeter),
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
      stopObserversAndTimers();
      for (const article of [...hidden.keys()]) release(article);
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
