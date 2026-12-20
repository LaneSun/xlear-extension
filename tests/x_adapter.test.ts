// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ATTR,
  extractDomPostMeta,
  findBlockMenuItem,
  findNativeCancelButton,
  findNativeConfirmButton,
  findNativeConfirmDialog,
  findOpenMenus,
  findPortalSuppressionTarget,
  findPostCaret,
  isInsideQuotedCard,
  isPostContainer,
  postLink,
  RESERVED_X_PATHS,
  SEL,
} from "../src/x/selectors.ts";
import {
  extractIdentityFromFiber,
  tweetIdentity,
} from "../src/x/identity.ts";
import { installScanner, readTweetIdentity } from "../src/x/scanner.ts";
import {
  getThemeSubscriberCountForTest,
  observeTheme,
  parseOpaqueColor,
  readTheme,
  themeVariables,
  type XTheme,
} from "../src/x/theme.ts";
import { lockPageScroll } from "../src/ui/scroll-lock.ts";
import { isElementAlive, watchPageContext } from "../src/x/page-context.ts";

const SCANNER_STOP_SYMBOL = Symbol.for("xlear.scanner.stop");
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function setPath(path: string): void {
  window.history.replaceState({}, "", path);
}

function appendPost(html = "", legacy = true): HTMLElement {
  const post = document.createElement(legacy ? "article" : "article");
  if (legacy) post.setAttribute("data-testid", "tweet");
  post.innerHTML = html;
  document.body.append(post);
  return post;
}

function attachFiber(
  element: Element,
  props: Record<string, unknown> | null,
  hooks: unknown[] = [],
  returnFiber: Record<string, unknown> | null = null,
): void {
  let chain: Record<string, unknown> | null = null;
  for (let i = hooks.length - 1; i >= 0; i--) {
    chain = { memoizedState: hooks[i], next: chain };
  }
  const fiber: Record<string, unknown> = {
    memoizedProps: props,
    memoizedState: chain,
    return: returnFiber,
    alternate: null,
  };
  (element as unknown as Record<string, unknown>)["__reactFiber$test"] = fiber;
}

beforeEach(() => {
  (window as unknown as Record<symbol, unknown>)[SCANNER_STOP_SYMBOL] = undefined;
  delete (window as unknown as Record<symbol, unknown>)[SCANNER_STOP_SYMBOL];
  document.body.innerHTML = "";
  document.head.innerHTML = "";
  document.body.removeAttribute("style");
  document.documentElement.removeAttribute("style");
  document.documentElement.removeAttribute("data-theme");
  document.getElementById("layers")?.remove();
  document.getElementById("react-root")?.remove();
  setPath("/home");
});

afterEach(() => {
  const stop = (window as unknown as Record<symbol, unknown>)[SCANNER_STOP_SYMBOL];
  if (typeof stop === "function") (stop as () => void)();
  delete (window as unknown as Record<symbol, unknown>)[SCANNER_STOP_SYMBOL];
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("selectors: post containers", () => {
  it("accepts legacy and new UI posts and rejects nested/notification/bare articles", () => {
    const legacy = appendPost("<span>hello</span>", true);
    expect(legacy.matches(SEL.tweet)).toBe(true);
    expect(isPostContainer(legacy)).toBe(true);

    const newUi = document.createElement("article");
    newUi.innerHTML = '<a href="/alice/status/111"><time>now</time></a>';
    document.body.append(newUi);
    expect(isPostContainer(newUi)).toBe(true);

    const bare = document.createElement("article");
    bare.textContent = "not a post";
    document.body.append(bare);
    expect(isPostContainer(bare)).toBe(false);

    const notification = document.createElement("div");
    notification.setAttribute("data-testid", "notification");
    const notifiedTweet = document.createElement("article");
    notifiedTweet.setAttribute("data-testid", "tweet");
    notification.append(notifiedTweet);
    document.body.append(notification);
    expect(isPostContainer(notifiedTweet)).toBe(false);

    const outer = document.createElement("article");
    outer.innerHTML = '<a href="/bob/status/222"><time>now</time></a>';
    const inner = document.createElement("article");
    inner.innerHTML = '<a href="/bob/status/333"><time>now</time></a>';
    outer.append(inner);
    document.body.append(outer);
    expect(isPostContainer(outer)).toBe(true);
    expect(isPostContainer(inner)).toBe(false);

    const sidebar = document.createElement("aside");
    sidebar.setAttribute("data-testid", "sidebarColumn");
    const sidebarArticle = document.createElement("article");
    sidebarArticle.textContent = "Who to follow";
    sidebar.append(sidebarArticle);
    document.body.append(sidebar);
    expect(isPostContainer(sidebarArticle)).toBe(false);

    const readView = document.createElement("div");
    readView.setAttribute("data-testid", "twitterArticleReadView");
    const articleInRead = document.createElement("article");
    articleInRead.innerHTML = '<a href="/carol/status/444"><time>now</time></a>';
    readView.append(articleInRead);
    document.body.append(readView);
    expect(isPostContainer(articleInRead)).toBe(false);
  });
});

describe("selectors: quoted cards and DOM metadata", () => {
  it("extracts the outer post and author when a quote tweet is embedded", () => {
    const post = appendPost(`
      <div data-testid="User-Name">
        <a href="/alice"><span>Alice</span></a>
        <span>@alice</span>
      </div>
      <a href="/alice/status/111"><time>now</time></a>
      <div role="link">
        <div data-testid="User-Name">
          <a href="/quoted"><span>Quoted</span></a>
          <span>@quoted</span>
        </div>
        <a href="/quoted/status/999"><time>old</time></a>
      </div>
    `);
    const quoteLink = post.querySelector<HTMLAnchorElement>(
      'a[href="/quoted/status/999"]',
    )!;
    expect(isInsideQuotedCard(quoteLink, post)).toBe(true);

    const meta = extractDomPostMeta(post);
    expect(meta.tweetId).toBe("111");
    expect(meta.tweetUrl).toMatch(/\/alice\/status\/111$/);
    expect(meta.screenName).toBe("alice");
    expect(postLink(post)?.getAttribute("href")).toBe("/alice/status/111");
  });

  it("prefers the focal post on a detail page even when its time link is after the quote", () => {
    setPath("/alice/status/111");
    const post = appendPost(`
      <div role="link">
        <div data-testid="User-Name"><span>@quoted</span></div>
        <a href="/quoted/status/999"><time>old</time></a>
      </div>
      <a href="/alice/status/111"><time>focal</time></a>
    `);
    const meta = extractDomPostMeta(post);
    expect(meta.tweetId).toBe("111");
    expect(meta.tweetUrl).toMatch(/\/alice\/status\/111$/);
    expect(meta.screenName).toBe("alice");
  });

  it("extracts the reposter without confusing them with the primary author", () => {
    const post = appendPost(`
      <a href="/reposter"><span data-testid="socialContext">Reposted</span></a>
      <div data-testid="User-Name">
        <a href="/author"><span>@author</span></a>
      </div>
      <a href="/author/status/123"><time>now</time></a>
    `);
    const meta = extractDomPostMeta(post);
    expect(meta.retweeterName).toBe("reposter");
    expect(meta.screenName).toBe("author");
    expect(meta.tweetId).toBe("123");
  });

  it("extracts pure DOM screen names on the new UI while ignoring reserved paths", () => {
    const post = document.createElement("article");
    post.innerHTML = `
      <a href="/home">Home</a>
      <a href="/i/flow/login">Login</a>
      <div><a href="/bob"></a><span>@bob</span></div>
    `;
    document.body.append(post);
    const meta = extractDomPostMeta(post);
    expect(meta.screenName).toBe("bob");
    expect(RESERVED_X_PATHS.has("home")).toBe(true);
  });
});

describe("identity: three-layer extraction", () => {
  it("reads legacy RNW fiber props including contextTweet and minified keys", () => {
    const tweet = {
      rest_id: "123",
      core: {
        user_results: {
          result: { rest_id: "42", core: { screen_name: "alice" } },
        },
      },
    };
    const el = document.createElement("article");
    attachFiber(el, { tweet, contextTweet: { rest_id: "999" } });
    expect(extractIdentityFromFiber(el, "123")).toEqual({
      identity: { tweetId: "123", userId: "42", screenName: "alice" },
      strategy: "rnw-fiber",
    });

    const minified = document.createElement("article");
    attachFiber(minified, { qw: tweet });
    expect(extractIdentityFromFiber(minified, "123")).toEqual({
      identity: { tweetId: "123", userId: "42", screenName: "alice" },
      strategy: "rnw-fiber",
    });
    expect(readTweetIdentity(minified)).toEqual({
      tweetId: "123",
      userId: "42",
      screenName: "alice",
    });
  });

  it("unwraps retweets into the original author plus a retweeter identity", () => {
    const retweet = {
      user: { rest_id: "7", legacy: { screen_name: "reposter" } },
      retweeted_status_result: {
        result: {
          rest_id: "123",
          core: {
            user_results: {
              result: { rest_id: "42", core: { screen_name: "author" } },
            },
          },
        },
      },
      quoted_status_result: {
        result: { rest_id: "999", user: { rest_id: "99", screen_name: "quoted" } },
      },
    };
    expect(tweetIdentity(retweet)).toEqual({
      tweetId: "123",
      userId: "42",
      screenName: "author",
      retweeter: { userId: "7", screenName: "reposter" },
    });
  });

  it("never unwraps quoted statuses and omits retweeter on normal posts", () => {
    expect(
      tweetIdentity({
        quoted_status_result: { result: { rest_id: "999", user: { rest_id: "99" } } },
      }),
    ).toBeNull();
    expect(
      tweetIdentity({
        quoted_status: { rest_id: "999", user: { rest_id: "99" } },
      }),
    ).toBeNull();
    const normal = tweetIdentity({
      id_str: "101",
      user: { id_str: "9001", screen_name: "author" },
    })!;
    expect(normal).toEqual({ tweetId: "101", userId: "9001", screenName: "author" });
    expect("retweeter" in normal).toBe(false);
  });

  it("extracts Relay hooks without requiring a tweet prop, including compiler cache arrays", () => {
    const tweet = { rest_id: "321", user: { id_str: "55", screen_name: "relay" } };
    const relay = document.createElement("article");
    attachFiber(relay, { children: [] }, [
      null,
      { snapshot: { data: tweet } },
    ]);
    expect(extractIdentityFromFiber(relay, "321")).toEqual({
      identity: { tweetId: "321", userId: "55", screenName: "relay" },
      strategy: "relay-hook",
    });

    const compiler = document.createElement("article");
    attachFiber(compiler, { children: [] }, [
      [null, { snapshot: { data: tweet } }],
    ]);
    expect(extractIdentityFromFiber(compiler, "321")).toEqual({
      identity: { tweetId: "321", userId: "55", screenName: "relay" },
      strategy: "relay-hook",
    });

    const mismatched = document.createElement("article");
    attachFiber(mismatched, { children: [] }, [{ snapshot: { data: tweet } }]);
    expect(extractIdentityFromFiber(mismatched, "999")).toEqual({
      identity: null,
      strategy: "none",
    });
  });
});

describe("scanner: layers, lifecycle and node reuse", () => {
  it("marks layer 1 (fiber), layer 2 (relay), layer 3 (DOM) and none", async () => {
    const layer1 = appendPost(`
      <a href="/alice/status/101"><time>now</time></a>
    `);
    attachFiber(layer1, {
      tweet: {
        rest_id: "101",
        user: { id_str: "11", screen_name: "alice" },
      },
    });

    const layer2 = document.createElement("article");
    layer2.innerHTML = '<a href="/bob/status/202"><time>now</time></a>';
    document.body.append(layer2);
    attachFiber(layer2, { children: [] }, [
      {
        snapshot: {
          data: { rest_id: "202", user: { id_str: "22", screen_name: "bob" } },
        },
      },
    ]);

    const layer3 = appendPost(`
      <div data-testid="User-Name"><span>@carol</span></div>
      <a href="/carol/status/303"><time>now</time></a>
    `);
    const none = appendPost("<span>plain</span>");

    installScanner();
    await flush();

    expect(layer1.getAttribute(ATTR.strategy)).toBe("rnw-fiber");
    expect(layer1.getAttribute(ATTR.user)).toBe("11");
    expect(layer1.getAttribute(ATTR.name)).toBe("alice");
    expect(layer1.getAttribute(ATTR.tweet)).toBe("101");

    expect(layer2.getAttribute(ATTR.strategy)).toBe("relay-hook");
    expect(layer2.getAttribute(ATTR.user)).toBe("22");
    expect(layer2.getAttribute(ATTR.name)).toBe("bob");

    expect(layer3.getAttribute(ATTR.strategy)).toBe("dom-fallback");
    expect(layer3.getAttribute(ATTR.name)).toBe("carol");
    expect(layer3.getAttribute(ATTR.user)).toBeNull();

    expect(none.getAttribute(ATTR.strategy)).toBe("none");
    expect(none.getAttribute(ATTR.checked)).toBe("1");
  });

  it("replaces a stale scanner via the window symbol and stops on destroy", async () => {
    const stop1 = installScanner();
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    const stop2 = installScanner();
    expect(disconnect).toHaveBeenCalled();
    expect((window as unknown as Record<symbol, unknown>)[SCANNER_STOP_SYMBOL]).toBe(
      stop2,
    );
    stop1();
    expect((window as unknown as Record<symbol, unknown>)[SCANNER_STOP_SYMBOL]).toBe(
      stop2,
    );

    window.dispatchEvent(new Event("xlear:scanner:destroy"));
    expect((window as unknown as Record<symbol, unknown>)[SCANNER_STOP_SYMBOL]).toBeUndefined();

    const post = appendPost("<span>after destroy</span>");
    await flush();
    expect(post.getAttribute(ATTR.checked)).toBeNull();
  });

  it("rescans on the rescan event and clears decided/shown when a node is reused", async () => {
    const post = appendPost('<a href="/alice/status/101"><time>now</time></a>');
    attachFiber(post, {
      tweet: { rest_id: "101", user: { id_str: "11", screen_name: "alice" } },
    });
    installScanner();
    await flush();
    post.setAttribute(ATTR.decided, "1");
    post.setAttribute(ATTR.shown, "1");

    const fiber = (post as unknown as Record<string, Record<string, unknown>>)[
      "__reactFiber$test"
    ]!;
    fiber.memoizedProps = {
      tweet: { rest_id: "102", user: { id_str: "12", screen_name: "bob" } },
    };
    post.querySelector("a")!.setAttribute("href", "/bob/status/102");
    window.dispatchEvent(new Event("xlear:scanner:rescan"));
    await flush();

    expect(post.getAttribute(ATTR.tweet)).toBe("102");
    expect(post.getAttribute(ATTR.name)).toBe("bob");
    expect(post.hasAttribute(ATTR.decided)).toBe(false);
    expect(post.hasAttribute(ATTR.shown)).toBe(false);
  });
});

describe("selectors: dual-client capability probes", () => {
  it("finds legacy and new-UI carets while ignoring quoted cards and sidebars", () => {
    const post = appendPost(`
      <div data-testid="quoteTweet"><button data-testid="caret" id="quote-caret"></button></div>
      <button data-testid="caret" id="post-caret"></button>
    `);
    expect(findPostCaret(post)?.id).toBe("post-caret");

    const sidebar = document.createElement("aside");
    sidebar.innerHTML = '<button data-testid="caret" id="sidebar-caret"></button>';
    document.body.append(sidebar);
    expect(findPostCaret(post)?.id).toBe("post-caret");

    const newUi = document.createElement("article");
    newUi.innerHTML = `
      <div role="group"><button aria-haspopup="menu" id="group-more"></button></div>
      <button aria-label="More" id="new-more"></button>
    `;
    document.body.append(newUi);
    expect(findPostCaret(newUi)?.id).toBe("new-more");
  });

  it("finds block menu items with handle validation and localized fallbacks", () => {
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    menu.innerHTML = `
      <div data-testid="block">Block @alice</div>
      <div role="menuitem">Mute @alice</div>
      <div role="menuitem">Report @alice</div>
    `;
    document.body.append(menu);
    expect(findOpenMenus()).toContain(menu);
    expect(findBlockMenuItem("alice")?.getAttribute("data-testid")).toBe("block");
    expect(findBlockMenuItem("bob")).toBeNull();

    menu.remove();
    const localized = document.createElement("div");
    localized.setAttribute("role", "menu");
    localized.innerHTML = `
      <div role="menuitem">Mute @alice</div>
      <div role="menuitem">屏蔽 @alice</div>
    `;
    document.body.append(localized);
    expect(findBlockMenuItem("alice")?.textContent).toContain("屏蔽");
    expect(findBlockMenuItem("bob")).toBeNull();

    localized.innerHTML = `
      <div role="menuitem">Block @carol</div>
    `;
    expect(findBlockMenuItem("carol")?.textContent).toContain("Block");
    expect(findBlockMenuItem("alice")).toBeNull();
  });

  it("finds native confirm dialogs even with zero-height wrappers and on new UI", () => {
    const wrapper = document.createElement("div");
    wrapper.setAttribute("role", "alertdialog");
    wrapper.style.height = "0";
    wrapper.innerHTML = `
      <div>
        <button data-testid="confirmationSheetConfirm">Block</button>
        <button data-testid="confirmationSheetCancel">Cancel</button>
      </div>
    `;
    document.body.append(wrapper);
    expect(findNativeConfirmDialog()).toBe(wrapper);
    expect(findNativeConfirmButton(wrapper)?.textContent).toBe("Block");
    expect(findNativeCancelButton(wrapper)?.textContent).toBe("Cancel");

    wrapper.remove();
    const newDialog = document.createElement("div");
    newDialog.setAttribute("role", "dialog");
    newDialog.innerHTML = "<button>Block</button><button>Cancel</button>";
    document.body.append(newDialog);
    expect(findNativeConfirmDialog()).toBe(newDialog);

    newDialog.remove();
    const native = document.createElement("dialog");
    native.open = true;
    native.innerHTML = "<button>Block</button><button>Cancel</button>";
    document.body.append(native);
    expect(findNativeConfirmDialog()).toBe(native);
  });

  it("finds portal suppression targets without returning react-root or our host", () => {
    const layers = document.createElement("div");
    layers.id = "layers";
    const layerChild = document.createElement("div");
    layerChild.id = "layer-child";
    const legacyDialog = document.createElement("div");
    legacyDialog.setAttribute("role", "alertdialog");
    layerChild.append(legacyDialog);
    layers.append(layerChild);
    document.body.append(layers);
    expect(findPortalSuppressionTarget(legacyDialog)).toBe(layerChild);

    layers.remove();
    const reactRoot = document.createElement("div");
    reactRoot.id = "react-root";
    const inReact = document.createElement("div");
    inReact.setAttribute("role", "dialog");
    reactRoot.append(inReact);
    const portal = document.createElement("div");
    portal.id = "portal-wrapper";
    const newDialog = document.createElement("div");
    newDialog.setAttribute("role", "dialog");
    portal.append(newDialog);
    document.body.append(reactRoot, portal);
    expect(findPortalSuppressionTarget(newDialog)).toBe(portal);
    expect(findPortalSuppressionTarget(inReact)).toBe(inReact);

    const host = document.createElement("div");
    host.id = "xlear-dialog-host";
    const hostDialog = document.createElement("div");
    hostDialog.setAttribute("role", "dialog");
    host.append(hostDialog);
    document.body.append(host);
    expect(findPortalSuppressionTarget(hostDialog)).toBe(hostDialog);
  });
});

describe("theme: palettes, parsing, variables and shared store", () => {
  it("detects dark, dim, light, --x-bg-primary and data-theme", () => {
    document.body.style.backgroundColor = "#000";
    expect(readTheme()).toMatchObject({
      mode: "dark",
      dark: true,
      background: "rgb(0, 0, 0)",
      panel: "rgb(22, 24, 28)",
      elevated: "rgb(30, 33, 38)",
      muted: "rgb(139, 152, 165)",
      borderSubtle: "rgb(47, 51, 54)",
      borderControl: "rgb(83, 100, 113)",
      border: "rgb(83, 100, 113)",
    });

    document.body.style.backgroundColor = "#15202b";
    expect(readTheme()).toMatchObject({
      mode: "dim",
      dark: true,
      background: "rgb(21, 32, 43)",
      panel: "rgb(30, 39, 50)",
    });

    document.body.style.backgroundColor = "#fff";
    expect(readTheme()).toMatchObject({
      mode: "light",
      dark: false,
      background: "rgb(255, 255, 255)",
    });

    document.body.style.backgroundColor = "#fff";
    document.documentElement.style.setProperty("--x-bg-primary", "#15202b");
    expect(readTheme().mode).toBe("dim");
    document.documentElement.style.removeProperty("--x-bg-primary");

    document.body.style.backgroundColor = "";
    document.documentElement.setAttribute("data-theme", "dark");
    expect(readTheme()).toMatchObject({ mode: "dark", dark: true });
  });

  it("parses fast-path colors and rejects transparent values", () => {
    expect(parseOpaqueColor("#000")).toEqual({ css: "#000", rgb: [0, 0, 0] });
    expect(parseOpaqueColor("#fff")).toEqual({
      css: "#fff",
      rgb: [255, 255, 255],
    });
    expect(parseOpaqueColor("rgb(1 2 3 / 1)")).toEqual({
      css: "rgb(1 2 3 / 1)",
      rgb: [1, 2, 3],
    });
    expect(parseOpaqueColor("rgba(10, 20, 30, 0.5)")).toBeNull();
    expect(parseOpaqueColor("transparent")).toBeNull();
    expect(parseOpaqueColor("")).toBeNull();
  });

  it("emits both --xl-* and legacy --xlear-* tokens ending with a semicolon", () => {
    document.body.style.backgroundColor = "#000";
    const variables = themeVariables(readTheme());
    expect(variables.endsWith(";")).toBe(true);
    expect(variables).toContain("--xl-bg: rgb(0, 0, 0)");
    expect(variables).toContain("--xl-border-subtle: rgb(47, 51, 54)");
    expect(variables).toContain("--xl-border-control: rgb(83, 100, 113)");
    expect(variables).toContain("--xlear-bg: rgb(0, 0, 0)");
    expect(variables).toContain("--xlear-border: rgb(83, 100, 113)");
    expect(variables).toContain("--xlear-font:");
  });

  it("shares one ThemeStore observer across subscribers and cleans up at zero", () => {
    expect(getThemeSubscriberCountForTest()).toBe(0);
    const observerSpy = vi.spyOn(globalThis, "MutationObserver");
    const received: XTheme[] = [];
    const unsubscribes = [
      observeTheme((theme) => received.push(theme)),
      observeTheme((theme) => received.push(theme)),
      observeTheme((theme) => received.push(theme)),
    ];
    expect(getThemeSubscriberCountForTest()).toBe(3);
    expect(observerSpy).toHaveBeenCalledTimes(1);
    expect(received.length).toBe(3);
    unsubscribes[0]!();
    expect(getThemeSubscriberCountForTest()).toBe(2);
    unsubscribes[1]!();
    unsubscribes[2]!();
    expect(getThemeSubscriberCountForTest()).toBe(0);
    observerSpy.mockRestore();
  });

  it("notifies all subscribers when the page theme changes", async () => {
    const updates: XTheme[] = [];
    const callback = (theme: XTheme) => updates.push(theme);
    const stopA = observeTheme(callback);
    const stopB = observeTheme(callback);
    expect(getThemeSubscriberCountForTest()).toBe(2);
    document.body.style.backgroundColor = "#15202b";
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(updates.at(-1)?.mode).toBe("dim");
    stopA();
    expect(getThemeSubscriberCountForTest()).toBe(1);
    stopB();
    expect(getThemeSubscriberCountForTest()).toBe(0);
  });
});

describe("scroll lock: non-destructive listeners", () => {
  it("never mutates page styles and blocks/allows wheel and touch events", () => {
    document.documentElement.style.overflowY = "";
    document.documentElement.style.overflow = "";
    document.documentElement.style.scrollbarGutter = "";
    document.body.style.overflow = "";
    document.body.style.overflowX = "";
    document.body.style.overflowY = "";

    const outside = document.createElement("div");
    const allowed = document.createElement("div");
    allowed.id = "allowed";
    const inside = document.createElement("div");
    allowed.append(inside);
    document.body.append(outside, allowed);

    const unlock = lockPageScroll({
      allowScrollInside: (target) =>
        target instanceof Element && target.closest("#allowed") !== null,
    });
    expect(document.body.style.overflow).toBe("");
    expect(document.body.style.overflowX).toBe("");
    expect(document.body.style.overflowY).toBe("");
    expect(document.documentElement.style.overflow).toBe("");
    expect(document.documentElement.style.overflowY).toBe("");
    expect(document.documentElement.style.scrollbarGutter).toBe("");

    const wheelOutside = new WheelEvent("wheel", { bubbles: true, cancelable: true });
    outside.dispatchEvent(wheelOutside);
    expect(wheelOutside.defaultPrevented).toBe(true);

    const wheelInside = new WheelEvent("wheel", { bubbles: true, cancelable: true });
    inside.dispatchEvent(wheelInside);
    expect(wheelInside.defaultPrevented).toBe(false);

    const touchOutside = new Event("touchmove", { bubbles: true, cancelable: true });
    outside.dispatchEvent(touchOutside);
    expect(touchOutside.defaultPrevented).toBe(true);

    const keyOutside = new KeyboardEvent("keydown", {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
    });
    outside.dispatchEvent(keyOutside);
    expect(keyOutside.defaultPrevented).toBe(true);

    unlock(false);
    const wheelAfter = new WheelEvent("wheel", { bubbles: true, cancelable: true });
    outside.dispatchEvent(wheelAfter);
    expect(wheelAfter.defaultPrevented).toBe(false);
  });

  it("restores scroll only when the host is not locked and the position moved", () => {
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const scrollXDescriptor = Object.getOwnPropertyDescriptor(window, "scrollX");
    const scrollYDescriptor = Object.getOwnPropertyDescriptor(window, "scrollY");
    let currentX = 0;
    let currentY = 100;
    Object.defineProperty(window, "scrollX", {
      configurable: true,
      get: () => currentX,
    });
    Object.defineProperty(window, "scrollY", {
      configurable: true,
      get: () => currentY,
    });
    try {
      const unlock = lockPageScroll();
      currentY = 250;
      unlock(true);
      expect(scrollTo).toHaveBeenCalledWith({
        left: 0,
        top: 100,
        behavior: "instant",
      });

      scrollTo.mockClear();
      document.documentElement.style.overflowY = "hidden";
      currentY = 100;
      const unlockHost = lockPageScroll();
      currentY = 400;
      unlockHost(true);
      expect(scrollTo).not.toHaveBeenCalled();
      document.documentElement.style.overflowY = "";
    } finally {
      if (scrollXDescriptor) {
        Object.defineProperty(window, "scrollX", scrollXDescriptor);
      }
      if (scrollYDescriptor) {
        Object.defineProperty(window, "scrollY", scrollYDescriptor);
      }
    }
  });
});

describe("page context: liveness and closure watching", () => {
  it("isElementAlive accepts visibility hidden and zero height but rejects dead states", () => {
    const el = document.createElement("div");
    document.body.append(el);
    el.style.visibility = "hidden";
    el.style.height = "0";
    expect(isElementAlive(el)).toBe(true);

    el.setAttribute("aria-hidden", "true");
    expect(isElementAlive(el)).toBe(false);
    el.removeAttribute("aria-hidden");

    el.hidden = true;
    expect(isElementAlive(el)).toBe(false);
    el.hidden = false;

    el.style.display = "none";
    expect(isElementAlive(el)).toBe(false);
    el.style.display = "";

    const dialog = document.createElement("dialog");
    document.body.append(dialog);
    expect(isElementAlive(dialog)).toBe(false);
    dialog.open = true;
    expect(isElementAlive(dialog)).toBe(true);

    el.remove();
    expect(isElementAlive(el)).toBe(false);
  });

  it("watches element attributes and exits when the element becomes dead", async () => {
    const el = document.createElement("div");
    el.style.visibility = "hidden";
    document.body.append(el);
    const onExit = vi.fn();
    const stop = watchPageContext(onExit, el);
    await flush();
    expect(onExit).not.toHaveBeenCalled();

    el.style.display = "none";
    await flush();
    expect(onExit).toHaveBeenCalledTimes(1);
    stop();

    const hiddenEl = document.createElement("div");
    document.body.append(hiddenEl);
    const onHidden = vi.fn();
    const stopHidden = watchPageContext(onHidden, hiddenEl);
    hiddenEl.setAttribute("hidden", "");
    await flush();
    expect(onHidden).toHaveBeenCalledTimes(1);
    stopHidden();
  });
});
