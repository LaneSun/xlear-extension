// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeDialog,
  type DialogList,
  showReasonDialog,
} from "../src/x/dialog.ts";
import {
  dismissNativeDialog,
  suppressPortal,
  unsuppressAllPortals,
} from "../src/x/executor.ts";
import {
  type BlockInterceptorHandle,
  installBlockMenuInterceptor,
  startBlockOnX,
} from "../src/x/blockmenu.ts";
import {
  type FilterDeps,
  type FilterHandle,
  installFilter,
} from "../src/x/filter.ts";
import { ATTR, findOpenMenus } from "../src/x/selectors.ts";
import { dialogLists } from "../src/x/dialoglists.ts";
import { clearNotice, showNotice } from "../src/x/notice.ts";
import { getThemeSubscriberCountForTest } from "../src/x/theme.ts";

const ANTIFLASH_ATTR = "data-xlear-antiflash";

const wait = (ms = 0) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitUntil(
  probe: () => boolean,
  timeoutMs = 2_500,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await wait(intervalMs);
  }
}

const filters: FilterHandle[] = [];
const interceptors: BlockInterceptorHandle[] = [];

function makePost(options: {
  id?: string;
  user?: string;
  name?: string;
  retweeter?: string;
  retweeterName?: string;
  tweet?: string;
  strategy?: string;
  checked?: boolean;
  caret?: "legacy" | "modern" | "none";
  html?: string;
} = {}): HTMLElement {
  const post = document.createElement("article");
  post.setAttribute("data-testid", "tweet");
  if (options.id) post.id = options.id;
  if (options.user) post.setAttribute(ATTR.user, options.user);
  if (options.name) post.setAttribute(ATTR.name, options.name);
  if (options.retweeter) post.setAttribute(ATTR.retweeter, options.retweeter);
  if (options.retweeterName) {
    post.setAttribute(ATTR.retweeterName, options.retweeterName);
  }
  if (options.tweet) post.setAttribute(ATTR.tweet, options.tweet);
  if (options.strategy) post.setAttribute(ATTR.strategy, options.strategy);
  if (options.checked !== false) post.setAttribute(ATTR.checked, "1");
  const tweet = options.tweet ?? "100";
  post.setAttribute(
    ATTR.identity,
    `${tweet}|${options.user ?? ""}|${options.name ?? ""}|${
      options.retweeter ?? ""
    }|${options.retweeterName ?? ""}`,
  );
  if (options.caret === "legacy") {
    const caret = document.createElement("button");
    caret.setAttribute("data-testid", "caret");
    caret.textContent = "More";
    post.append(caret);
  } else if (options.caret === "modern") {
    const caret = document.createElement("button");
    caret.setAttribute("aria-label", "More");
    caret.textContent = "More";
    post.append(caret);
  }
  if (options.html) post.insertAdjacentHTML("beforeend", options.html);
  document.body.append(post);
  return post;
}

function dialogStrings(overrides: Record<string, string> = {}) {
  return {
    title: "Block @{user}?",
    ariaLabel: "Block reason",
    confirm: "Report",
    confirmReport: "Block & report",
    confirmLocal: "Block & save locally",
    blockOnly: "Block only",
    processing: "Working…",
    cancel: "Cancel",
    reusePrevious: "Use last",
    reusePreviousHint: "Select previous available reasons: {lists}",
    ...overrides,
  };
}

function dialogHost(): HTMLElement {
  const host = document.getElementById("xlear-dialog-host");
  if (!host) throw new Error("dialog host missing");
  return host;
}

function shadowOf(host: HTMLElement): ShadowRoot {
  const shadow = host.shadowRoot;
  if (!shadow) throw new Error("dialog shadow missing");
  return shadow;
}

beforeEach(() => {
  document.body.innerHTML = "";
  document.head.innerHTML = "";
  document.documentElement.removeAttribute(ANTIFLASH_ATTR);
  document.body.removeAttribute("style");
  document.documentElement.removeAttribute("style");
});

afterEach(() => {
  closeDialog();
  clearNotice();
  for (const filter of filters.splice(0)) filter.destroy();
  for (const interceptor of interceptors.splice(0)) interceptor.destroy();
  unsuppressAllPortals();
  document.body.innerHTML = "";
  document.head.innerHTML = "";
  document.documentElement.removeAttribute(ANTIFLASH_ATTR);
  document.body.removeAttribute("style");
  document.documentElement.removeAttribute("style");
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("dialog: non-destructive shell and dynamic actions", () => {
  it("never sets inert on body children/react-root or mutates page overflow styles", async () => {
    const reactRoot = document.createElement("div");
    reactRoot.id = "react-root";
    const sibling = document.createElement("div");
    sibling.id = "sibling";
    document.body.append(reactRoot, sibling);
    document.body.style.overflow = "clip";
    document.documentElement.style.scrollbarGutter = "stable";

    const resultPromise = showReasonDialog({
      screenName: "alice",
      lists: [{
        id: "list",
        name: "Spam",
        reason: "Spam reason",
        isLocal: false,
      }],
      strings: dialogStrings(),
    });
    await wait(0);
    expect(reactRoot.hasAttribute("inert")).toBe(false);
    expect(sibling.hasAttribute("inert")).toBe(false);
    expect(document.body.style.overflow).toBe("clip");
    expect(document.body.style.overflowX).toBe("");
    expect(document.body.style.overflowY).toBe("");
    expect(document.documentElement.style.scrollbarGutter).toBe("stable");

    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    await expect(resultPromise).resolves.toEqual({ kind: "cancel" });
    expect(reactRoot.hasAttribute("inert")).toBe(false);
    expect(sibling.hasAttribute("inert")).toBe(false);
  });

  it("renders Block only and resolves blockOnly with zero lists selected", async () => {
    const resultPromise = showReasonDialog({
      screenName: "alice",
      lists: [{
        id: "list",
        name: "Spam",
        reason: "Spam reason",
        isLocal: false,
      }],
      strings: dialogStrings(),
    });
    await wait(0);
    const shadow = shadowOf(dialogHost());
    const primary = shadow.querySelector<HTMLButtonElement>("button.primary")!;
    const blockOnly = shadow.querySelector<HTMLButtonElement>(".block-only")!;
    expect(primary.disabled).toBe(true);
    expect(blockOnly.disabled).toBe(false);
    blockOnly.click();
    await expect(resultPromise).resolves.toEqual({ kind: "blockOnly" });
  });

  it("switches the primary CTA between report and local labels", async () => {
    const lists: DialogList[] = [
      { id: "local-1", name: "Local", reason: "Local reason", isLocal: true },
      {
        id: "remote-1",
        name: "Remote",
        reason: "Remote reason",
        isLocal: false,
      },
    ];
    const history = { lastUsed: { "local-1": 1 }, lastSelection: ["local-1"] };
    const resultPromise = showReasonDialog({
      screenName: "alice",
      lists,
      history,
      onlineSubmission: true,
      strings: dialogStrings(),
    });
    await wait(0);
    const shadow = shadowOf(dialogHost());
    const primary = shadow.querySelector<HTMLButtonElement>("button.primary")!;
    const checkboxes = [
      ...shadow.querySelectorAll<HTMLInputElement>("input[type=checkbox]"),
    ];
    expect(primary.disabled).toBe(true);
    expect(primary.textContent).toBe("Block & report");

    checkboxes[0]!.checked = true;
    checkboxes[0]!.dispatchEvent(new Event("change", { bubbles: true }));
    expect(primary.disabled).toBe(false);
    expect(primary.textContent).toBe("Block & save locally");

    checkboxes[1]!.checked = true;
    checkboxes[1]!.dispatchEvent(new Event("change", { bubbles: true }));
    expect(primary.textContent).toBe("Block & report");

    checkboxes[0]!.checked = false;
    checkboxes[0]!.dispatchEvent(new Event("change", { bubbles: true }));
    expect(primary.textContent).toBe("Block & report");

    checkboxes[1]!.checked = false;
    checkboxes[1]!.dispatchEvent(new Event("change", { bubbles: true }));
    expect(primary.disabled).toBe(true);
    expect(primary.textContent).toBe("Block & report");

    const reuse = shadow.querySelector<HTMLButtonElement>("button.reuse")!;
    reuse.click();
    expect(primary.disabled).toBe(false);
    expect(primary.textContent).toBe("Block & save locally");

    closeDialog();
    await expect(resultPromise).resolves.toEqual({ kind: "cancel" });

    const offlinePromise = showReasonDialog({
      screenName: "alice",
      lists,
      onlineSubmission: false,
      strings: dialogStrings(),
    });
    await wait(0);
    const offlineShadow = shadowOf(dialogHost());
    const offlinePrimary = offlineShadow.querySelector<HTMLButtonElement>(
      "button.primary",
    )!;
    const remote = offlineShadow.querySelectorAll<HTMLInputElement>(
      "input[type=checkbox]",
    )[1]!;
    remote.checked = true;
    remote.dispatchEvent(new Event("change", { bubbles: true }));
    expect(offlinePrimary.textContent).toBe("Block & save locally");
    closeDialog();
    await expect(offlinePromise).resolves.toEqual({ kind: "cancel" });
  });

  it("resolves cancel on Escape and backdrop clicks", async () => {
    const first = showReasonDialog({
      lists: [{
        id: "list",
        name: "Spam",
        reason: "Spam reason",
        isLocal: false,
      }],
      strings: dialogStrings(),
    });
    await wait(0);
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    await expect(first).resolves.toEqual({ kind: "cancel" });

    const second = showReasonDialog({
      lists: [{
        id: "list",
        name: "Spam",
        reason: "Spam reason",
        isLocal: false,
      }],
      strings: dialogStrings(),
    });
    await wait(0);
    shadowOf(dialogHost()).querySelector<HTMLElement>(".backdrop")!.click();
    await expect(second).resolves.toEqual({ kind: "cancel" });
  });

  it("renders the reuse pill outside heading, local badges, and search without losing selections", async () => {
    const lists: DialogList[] = Array.from({ length: 7 }, (_, index) => ({
      id: `list-${index}`,
      name: `List ${index}`,
      reason: index === 3 ? "Contains special reason" : `Reason ${index}`,
      isLocal: index === 1,
    }));
    const history = { lastUsed: { "list-1": 1 }, lastSelection: ["list-1"] };
    const resultPromise = showReasonDialog({
      screenName: "alice",
      lists,
      history,
      strings: dialogStrings({
        search: "Search lists…",
        noMatch: "No matching lists",
        localBadge: "Local",
      }),
    });
    await wait(0);
    const shadow = shadowOf(dialogHost());
    const reuse = shadow.querySelector<HTMLButtonElement>(".reuse-pill")!;
    expect(reuse).not.toBeNull();
    expect(reuse.classList.contains("reuse")).toBe(true);
    expect(reuse.textContent).toBe("Use last: List 1");
    expect(shadow.querySelector("h1")!.contains(reuse)).toBe(false);
    expect(shadow.querySelector(".heading .reuse")).toBeNull();

    const badges = [...shadow.querySelectorAll<HTMLElement>(".badge-local")];
    expect(badges.map((badge) => badge.textContent)).toEqual(["Local"]);
    expect(
      badges[0]!.closest("li")?.querySelector(".name")?.textContent,
    ).toBe("List 1");

    const search = shadow.querySelector<HTMLInputElement>(
      "input.search-input",
    )!;
    expect(search).not.toBeNull();
    expect(search.placeholder).toBe("Search lists…");
    const checkboxFor = (name: string) => {
      const row = [...shadow.querySelectorAll<HTMLLIElement>("ul.lists li")]
        .find((item) => item.querySelector(".name")?.textContent === name)!;
      return row.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    };
    const second = checkboxFor("List 2");
    second.checked = true;
    second.dispatchEvent(new Event("change", { bubbles: true }));
    const primary = shadow.querySelector<HTMLButtonElement>("button.primary")!;
    expect(primary.disabled).toBe(false);

    search.value = "special";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    const rows = [...shadow.querySelectorAll<HTMLLIElement>("ul.lists li")];
    expect(
      rows.filter((row) => !row.hidden).map((row) =>
        row.querySelector(".name")?.textContent
      ),
    ).toEqual(["List 3"]);
    expect(shadow.querySelector<HTMLParagraphElement>("p.empty")!.hidden)
      .toBe(true);
    expect(second.checked).toBe(true);

    search.value = "zzzz";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    const empty = shadow.querySelector<HTMLParagraphElement>("p.empty")!;
    expect(empty.hidden).toBe(false);
    expect(empty.textContent).toBe("No matching lists");

    search.value = "";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows.every((row) => !row.hidden)).toBe(true);
    expect(primary.disabled).toBe(false);

    reuse.click();
    expect(checkboxFor("List 1").checked).toBe(true);
    expect(second.checked).toBe(false);
    closeDialog();
    await expect(resultPromise).resolves.toEqual({ kind: "cancel" });
  });

  it("tags local and server dialog lists", () => {
    const lists = dialogLists({
      server: [{ id: "remote", name: "Remote", reason: "Reason" }],
      local: [{ id: "local", name: "Local", reason: "Reason", enabled: true }],
      subscribed: ["remote"],
    });
    expect(lists).toEqual([
      { id: "local", name: "Local", reason: "Reason", isLocal: true },
      { id: "remote", name: "Remote", reason: "Reason", isLocal: false },
    ]);
  });
});

describe("executor: targeted portal suppression and cleanup", () => {
  it("suppresses only the target node and restores inline styles idempotently", () => {
    const target = document.createElement("div");
    const sibling = document.createElement("div");
    target.style.setProperty("visibility", "collapse", "important");
    target.style.pointerEvents = "auto";
    document.body.append(target, sibling);

    const unsuppress = suppressPortal(target);
    expect(target.getAttribute(ATTR.suppressed)).toBe("1");
    expect(target.style.getPropertyValue("visibility")).toBe("hidden");
    expect(target.style.getPropertyPriority("visibility")).toBe("important");
    expect(target.style.getPropertyValue("pointer-events")).toBe("none");
    expect(target.style.getPropertyPriority("pointer-events")).toBe(
      "important",
    );
    expect(sibling.hasAttribute(ATTR.suppressed)).toBe(false);
    expect(sibling.style.visibility).toBe("");

    unsuppress();
    expect(target.hasAttribute(ATTR.suppressed)).toBe(false);
    expect(target.style.getPropertyValue("visibility")).toBe("collapse");
    expect(target.style.getPropertyPriority("visibility")).toBe("important");
    expect(target.style.getPropertyValue("pointer-events")).toBe("auto");
    expect(target.style.getPropertyPriority("pointer-events")).toBe("");

    target.style.visibility = "visible";
    unsuppress();
    expect(target.style.visibility).toBe("visible");

    const first = document.createElement("div");
    const second = document.createElement("div");
    document.body.append(first, second);
    suppressPortal(first);
    suppressPortal(second);
    unsuppressAllPortals();
    expect(first.hasAttribute(ATTR.suppressed)).toBe(false);
    expect(second.hasAttribute(ATTR.suppressed)).toBe(false);
    expect(suppressPortal(null)).toBeTypeOf("function");
  });

  it("dismisses the native dialog by cancel button and cleans residual menus", async () => {
    const dialog = document.createElement("div");
    dialog.setAttribute("data-testid", "confirmationSheetDialog");
    dialog.setAttribute("role", "alertdialog");
    const confirm = document.createElement("button");
    confirm.setAttribute("data-testid", "confirmationSheetConfirm");
    confirm.textContent = "Block";
    const cancel = document.createElement("button");
    cancel.setAttribute("data-testid", "confirmationSheetCancel");
    cancel.textContent = "Cancel";
    const onCancel = vi.fn(() => dialog.remove());
    cancel.addEventListener("click", onCancel);
    dialog.append(confirm, cancel);
    document.body.append(dialog);

    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    menu.textContent = "menu";
    document.body.append(menu);
    expect(findOpenMenus()).toContain(menu);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") menu.remove();
    };
    document.addEventListener("keydown", onKey);
    try {
      await dismissNativeDialog(dialog);
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(dialog.isConnected).toBe(false);
      expect(menu.isConnected).toBe(false);
      expect(findOpenMenus()).toHaveLength(0);
    } finally {
      document.removeEventListener("keydown", onKey);
    }
  });
});

interface FsmFixture {
  handle: BlockInterceptorHandle;
  submit: ReturnType<typeof vi.fn>;
  notify: ReturnType<typeof vi.fn>;
  nativeConfirm: ReturnType<typeof vi.fn>;
  layers: HTMLElement;
  sibling: HTMLElement;
  portal: HTMLElement;
  posts: HTMLElement[];
  pendingSubmits: Array<(notice: string | null) => void>;
  dialog: () => HTMLElement | null;
  addPost: (
    user: string,
    name: string,
    tweet: string,
    menuText: string,
  ) => HTMLElement;
}

function installFsm(options: {
  lists?: () => DialogList[];
  enabled?: () => boolean;
  onlineSubmission?: () => boolean;
  keepMenuOnBlock?: boolean;
  handleValidation?: string;
} = {}): FsmFixture {
  const layers = document.createElement("div");
  layers.id = "layers";
  const sibling = document.createElement("div");
  sibling.id = "layers-sibling";
  layers.append(sibling);
  document.body.append(layers);
  const portal = document.createElement("div");
  portal.id = "native-portal";
  layers.append(portal);

  const pendingSubmits: Array<(notice: string | null) => void> = [];
  const submit = vi.fn(
    () =>
      new Promise<string | null>((resolve) => {
        pendingSubmits.push(resolve);
      }),
  );
  const notify = vi.fn();
  const nativeConfirm = vi.fn();
  let currentDialog: HTMLElement | null = null;

  const handle = installBlockMenuInterceptor({
    enabled: options.enabled,
    onlineSubmission: options.onlineSubmission,
    lists: options.lists ??
      (() => [{ id: "list-1", name: "Spam", reason: "Spam", isLocal: false }]),
    history: async () => ({ lastUsed: {}, lastSelection: [] }),
    submit,
    notify,
  });
  interceptors.push(handle);

  const createNativeDialog = () => {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "alertdialog");
    const confirm = document.createElement("button");
    confirm.setAttribute("data-testid", "confirmationSheetConfirm");
    confirm.textContent = "Block";
    confirm.addEventListener("click", () => {
      nativeConfirm();
      dialog.remove();
      if (currentDialog === dialog) currentDialog = null;
    });
    const cancel = document.createElement("button");
    cancel.setAttribute("data-testid", "confirmationSheetCancel");
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => {
      dialog.remove();
      if (currentDialog === dialog) currentDialog = null;
    });
    dialog.append(confirm, cancel);
    portal.append(dialog);
    currentDialog = dialog;
  };

  const menuHandler = (handleText: string) => {
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    const block = document.createElement("button");
    block.setAttribute("data-testid", "block");
    block.setAttribute("role", "menuitem");
    block.textContent = handleText;
    block.addEventListener("click", () => {
      if (!options.keepMenuOnBlock) menu.remove();
      createNativeDialog();
    });
    menu.append(block);
    document.body.append(menu);
  };

  const posts: HTMLElement[] = [];
  const addPost = (
    user: string,
    name: string,
    tweet: string,
    menuText: string,
  ) => {
    const post = makePost({ user, name, tweet, caret: "legacy" });
    const caret = post.querySelector<HTMLButtonElement>(
      '[data-testid="caret"]',
    )!;
    caret.addEventListener("click", () => menuHandler(menuText));
    posts.push(post);
    return post;
  };

  return {
    handle,
    submit,
    notify,
    nativeConfirm,
    layers,
    sibling,
    portal,
    posts,
    pendingSubmits,
    dialog: () => currentDialog,
    addPost,
  };
}

async function selectListAndConfirm(selectRemote: boolean): Promise<void> {
  await waitUntil(() => document.getElementById("xlear-dialog-host") !== null);
  const shadow = shadowOf(dialogHost());
  if (selectRemote) {
    const checkbox = shadow.querySelector<HTMLInputElement>(
      "input[type=checkbox]",
    )!;
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
  }
  if (selectRemote) {
    shadow.querySelector<HTMLButtonElement>("button.primary")!.click();
  } else {
    shadow.querySelector<HTMLButtonElement>(".block-only")!.click();
  }
}

describe("blockmenu: BlockFlowMachine FSM", () => {
  it("runs the full lifecycle and releases Idle before submit resolves for back-to-back blocks", async () => {
    const fixture = installFsm();
    const first = fixture.addPost("11", "alice", "101", "Block @alice");
    fixture.posts[0]!.querySelector<HTMLButtonElement>('[data-testid="caret"]')!
      .click();
    expect(fixture.handle.telemetry()).toEqual({
      state: "MenuArmed",
      lastProbe: "caret:ok",
    });
    document.querySelector<HTMLButtonElement>('[data-testid="block"]')!.click();
    await waitUntil(() =>
      fixture.handle.telemetry().state === "ReasonDialogOpen"
    );
    expect(fixture.portal.getAttribute(ATTR.suppressed)).toBe("1");
    expect(fixture.portal.style.visibility).toBe("hidden");
    expect(fixture.sibling.hasAttribute(ATTR.suppressed)).toBe(false);
    expect(fixture.handle.telemetry().lastProbe).toBe("confirm:suppressed");
    await selectListAndConfirm(true);
    await waitUntil(() => fixture.handle.telemetry().state === "Idle");
    expect(fixture.handle.telemetry().lastProbe).toBe("committed");
    expect(fixture.nativeConfirm).toHaveBeenCalledTimes(1);
    expect(fixture.submit).toHaveBeenCalledTimes(1);
    expect(fixture.submit).toHaveBeenCalledWith(
      { userId: "11", screenName: "alice" },
      ["list-1"],
      { id: "101", url: undefined },
    );
    expect(fixture.portal.hasAttribute(ATTR.suppressed)).toBe(false);
    expect(fixture.portal.style.visibility).toBe("");

    // First submit is still pending; a second consecutive block must not be dropped.
    const second = fixture.addPost("22", "bob", "202", "Block @bob");
    second.querySelector<HTMLButtonElement>('[data-testid="caret"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-testid="block"]')!.click();
    await waitUntil(() =>
      fixture.handle.telemetry().state === "ReasonDialogOpen"
    );
    await selectListAndConfirm(true);
    await waitUntil(() => fixture.submit.mock.calls.length === 2);
    await waitUntil(() => fixture.handle.telemetry().state === "Idle");
    expect(fixture.submit).toHaveBeenNthCalledWith(
      2,
      { userId: "22", screenName: "bob" },
      ["list-1"],
      { id: "202", url: undefined },
    );
    fixture.pendingSubmits[0]!("first notice");
    fixture.pendingSubmits[1]!(null);
    await wait(0);
    expect(fixture.notify).toHaveBeenCalledWith("11", "first notice");
  });

  it("blockOnly clicks native confirm without calling submit", async () => {
    const fixture = installFsm();
    const post = fixture.addPost("11", "alice", "101", "Block @alice");
    post.querySelector<HTMLButtonElement>('[data-testid="caret"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-testid="block"]')!.click();
    await waitUntil(() =>
      fixture.handle.telemetry().state === "ReasonDialogOpen"
    );
    await selectListAndConfirm(false);
    await waitUntil(() => fixture.handle.telemetry().state === "Idle");
    expect(fixture.nativeConfirm).toHaveBeenCalledTimes(1);
    expect(fixture.handle.telemetry().lastProbe).toBe("blockOnly:ok");
    expect(fixture.submit).not.toHaveBeenCalled();
  });

  it("cancel restores the portal, cancels the native dialog, closes residual menus and skips submit", async () => {
    const fixture = installFsm({ keepMenuOnBlock: true });
    const post = fixture.addPost("11", "alice", "101", "Block @alice");
    post.querySelector<HTMLButtonElement>('[data-testid="caret"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-testid="block"]')!.click();
    await waitUntil(() =>
      fixture.handle.telemetry().state === "ReasonDialogOpen"
    );
    expect(findOpenMenus().length).toBe(1);
    // The fixture menu is the menu created by the caret handler; keep a keydown
    // cleanup so dismissMenu() can close it like X would.
    const openMenu = findOpenMenus()[0]!;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") openMenu.remove();
    };
    document.addEventListener("keydown", onKey);
    try {
      closeDialog();
      await waitUntil(() => fixture.handle.telemetry().state === "Idle");
      expect(fixture.handle.telemetry().lastProbe).toBe("cancelled");
      expect(fixture.nativeConfirm).not.toHaveBeenCalled();
      expect(fixture.submit).not.toHaveBeenCalled();
      expect(fixture.dialog()).toBeNull();
      expect(fixture.portal.hasAttribute(ATTR.suppressed)).toBe(false);
      expect(openMenu.isConnected).toBe(false);
    } finally {
      document.removeEventListener("keydown", onKey);
    }
  });

  it("ignores sidebar carets and mismatched handles, passes through with no lists, and startBlockOnX bypasses interception", async () => {
    const sidebar = document.createElement("aside");
    sidebar.innerHTML =
      '<button data-testid="caret" id="sidebar-caret"></button>';
    document.body.append(sidebar);
    const fixture = installFsm();
    sidebar.querySelector<HTMLButtonElement>("#sidebar-caret")!.click();
    expect(fixture.handle.telemetry().state).toBe("Idle");
    expect(fixture.handle.telemetry().lastProbe).toBe("");

    const post = fixture.addPost("11", "alice", "101", "Block @bob");
    post.querySelector<HTMLButtonElement>('[data-testid="caret"]')!.click();
    expect(fixture.handle.telemetry().state).toBe("MenuArmed");
    document.querySelector<HTMLButtonElement>('[data-testid="block"]')!.click();
    await wait(80);
    expect(fixture.handle.telemetry().state).toBe("Idle");
    expect(fixture.submit).not.toHaveBeenCalled();
    expect(document.getElementById("xlear-dialog-host")).toBeNull();

    fixture.handle.destroy();

    const emptyLayers = document.createElement("div");
    emptyLayers.id = "layers";
    const portal = document.createElement("div");
    emptyLayers.append(portal);
    document.body.append(emptyLayers);
    const emptyHandle = installBlockMenuInterceptor({
      lists: () => [],
      submit: vi.fn(async () => null),
    });
    interceptors.push(emptyHandle);
    const passPost = makePost({
      user: "11",
      name: "alice",
      tweet: "101",
      caret: "legacy",
    });
    const caret = passPost.querySelector<HTMLButtonElement>(
      '[data-testid="caret"]',
    )!;
    caret.addEventListener("click", () => {
      const menu = document.createElement("div");
      menu.setAttribute("role", "menu");
      const block = document.createElement("button");
      block.setAttribute("data-testid", "block");
      block.setAttribute("role", "menuitem");
      block.textContent = "Block @alice";
      block.addEventListener("click", () => {
        const dialog = document.createElement("div");
        dialog.setAttribute("role", "alertdialog");
        dialog.innerHTML =
          '<button data-testid="confirmationSheetConfirm">Block</button><button data-testid="confirmationSheetCancel">Cancel</button>';
        portal.append(dialog);
      });
      menu.append(block);
      document.body.append(menu);
    });
    caret.click();
    document.querySelector<HTMLButtonElement>('[data-testid="block"]')!.click();
    await wait(80);
    expect(emptyHandle.telemetry().state).toBe("Idle");
    expect(emptyHandle.telemetry().lastProbe).toBe("passthrough:no-lists");
    expect(document.getElementById("xlear-dialog-host")).toBeNull();
    expect(portal.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(portal.hasAttribute(ATTR.suppressed)).toBe(false);

    // startBlockOnX must pass straight through to X's native menu click.
    emptyHandle.destroy();
    const directHandle = installBlockMenuInterceptor({
      lists:
        () => [{ id: "list", name: "Spam", reason: "Spam", isLocal: false }],
      submit: vi.fn(async () => null),
    });
    interceptors.push(directHandle);
    let blockItemClicks = 0;
    const directPost = makePost({
      user: "55",
      name: "direct",
      tweet: "505",
      caret: "legacy",
    });
    directPost.querySelector<HTMLButtonElement>('[data-testid="caret"]')!
      .addEventListener("click", () => {
        const menu = document.createElement("div");
        menu.setAttribute("role", "menu");
        const block = document.createElement("button");
        block.setAttribute("data-testid", "block");
        block.setAttribute("role", "menuitem");
        block.textContent = "Block @direct";
        block.addEventListener("click", () => {
          blockItemClicks++;
          menu.remove();
        });
        menu.append(block);
        document.body.append(menu);
      });
    const result = await startBlockOnX(directPost);
    expect(result).toBeNull();
    expect(blockItemClicks).toBe(1);
    expect(document.getElementById("xlear-dialog-host")).toBeNull();
    expect(directHandle.telemetry().state).not.toBe("ReasonDialogOpen");
  });
});

interface FilterFixture {
  filter: FilterHandle;
  match: ReturnType<typeof vi.fn>;
  matchByScreenNames: ReturnType<typeof vi.fn>;
  countHidden: ReturnType<typeof vi.fn>;
  allow: ReturnType<typeof vi.fn>;
  blockedIds: Set<string>;
  blockedHandles: Map<string, { lists: string[]; userId?: string }>;
  active: { value: boolean };
}

function installFilterFixture(
  options: Partial<Omit<FilterDeps, "match" | "matchByScreenNames">> & {
    initialEnabled?: boolean;
    blockedIds?: string[];
    blockedHandles?: Record<string, { lists: string[]; userId?: string }>;
    listsFor?: (id: string) => string[];
  } = {},
): FilterFixture {
  const {
    listsFor,
    initialEnabled,
    blockedIds: initialIds,
    blockedHandles: initialHandles,
    ...depsOptions
  } = options;
  const active = { value: initialEnabled ?? true };
  const blockedIds = new Set(initialIds ?? []);
  const blockedHandles = new Map(Object.entries(initialHandles ?? {}));
  const match = vi.fn(async (ids: string[]) =>
    new Map(
      ids.filter((id) => blockedIds.has(id)).map((id) => [
        id,
        { lists: listsFor?.(id) ?? ["list-1"] },
      ]),
    )
  );
  const matchByScreenNames = vi.fn(async (handles: string[]) =>
    new Map(
      handles.filter((handle) => blockedHandles.has(handle)).map((handle) => [
        handle,
        blockedHandles.get(handle)!,
      ]),
    )
  );
  const countHidden = vi.fn();
  const allow = vi.fn(async () => {});
  const filter = installFilter({
    enabled: () => active.value,
    match,
    matchByScreenNames,
    allow,
    countHidden,
    blockOnX: async () => null,
    listName: (id) => id,
    strings: () => ({
      text: "@{user} is on {lists}",
      textNoHandle: "This account is on {lists}",
      show: "Show",
      neverHide: "Never hide again",
      neverHideConfirm: "Stop hiding @{user}?",
      neverHideConfirmAction: "Never hide again",
      cancel: "Cancel",
      block: "Block on X",
      listSeparator: ", ",
      compact: "@{user} · {lists}",
      compactNoHandle: "Hidden · {lists}",
      hideAgain: "Hide again",
      moreActions: "More actions",
      viewEvidence: "View evidence",
    }),
    ...depsOptions,
  });
  filters.push(filter);
  return {
    filter,
    match,
    matchByScreenNames,
    countHidden,
    allow,
    blockedIds,
    blockedHandles,
    active,
  };
}

describe("filter runtime: toggling, dual identity, fallback, breaker, media and telemetry", () => {
  it("disables cleanly, releases overlays, stops IPC, and re-enables with rescan", async () => {
    const fixture = installFilterFixture({ blockedIds: ["11"] });
    const post = makePost({ user: "11", name: "alice", tweet: "101" });
    await waitUntil(() =>
      post.getAttribute(ATTR.filtered) === "hidden" &&
      post.querySelector("[data-xlear-overlay]") !== null
    );
    expect(document.getElementById("xlear-style")).not.toBeNull();
    expect(document.documentElement.getAttribute(ANTIFLASH_ATTR)).toBe("1");
    expect(fixture.match).toHaveBeenCalledTimes(1);

    fixture.active.value = false;
    fixture.filter.setEnabled(false);
    expect(document.getElementById("xlear-style")).toBeNull();
    expect(document.documentElement.hasAttribute(ANTIFLASH_ATTR)).toBe(false);
    expect(post.hasAttribute(ATTR.filtered)).toBe(false);
    expect(post.querySelector("[data-xlear-overlay]")).toBeNull();
    expect(fixture.filter.telemetry().antiFlash).toBe("paused");

    const callsAfterPause = fixture.match.mock.calls.length;
    makePost({ user: "12", name: "bob", tweet: "102" });
    await wait(120);
    expect(fixture.match.mock.calls.length).toBe(callsAfterPause);
    expect(fixture.matchByScreenNames).not.toHaveBeenCalled();

    const onRescan = vi.fn();
    window.addEventListener("xlear:scanner:rescan", onRescan);
    try {
      fixture.active.value = true;
      fixture.filter.setEnabled(true);
      expect(onRescan).toHaveBeenCalledTimes(1);
      expect(document.getElementById("xlear-style")).not.toBeNull();
      expect(document.documentElement.getAttribute(ANTIFLASH_ATTR)).toBe("1");
      await waitUntil(() => post.getAttribute(ATTR.filtered) === "hidden");
    } finally {
      window.removeEventListener("xlear:scanner:rescan", onRescan);
    }
  });

  it("hides when the author or the retweeter matches, attributing to the retweeter when needed", async () => {
    const fixture = installFilterFixture({ blockedIds: ["101", "202"] });
    const authorHit = makePost({
      id: "author-hit",
      user: "101",
      name: "alice",
      retweeter: "201",
      retweeterName: "reposter",
      tweet: "1001",
    });
    const retweeterHit = makePost({
      id: "retweeter-hit",
      user: "102",
      name: "bob",
      retweeter: "202",
      retweeterName: "carol",
      tweet: "1002",
    });
    await waitUntil(() =>
      authorHit.getAttribute(ATTR.filtered) === "hidden" &&
      retweeterHit.getAttribute(ATTR.filtered) === "hidden"
    );
    const authorCard = authorHit.querySelector<HTMLElement>(
      "[data-xlear-card]",
    )!;
    expect(authorCard.getAttribute("data-xlear-card")).toBe("101");
    expect(
      shadowOf(authorCard).querySelector(".xlear-bar")?.getAttribute(
        "data-xlear-card",
      ),
    ).toBe("101");
    expect(
      shadowOf(authorCard).querySelector(".xlear-text")?.textContent,
    ).toBe("@alice · list-1");
    const retweeterCard = retweeterHit.querySelector<HTMLElement>(
      "[data-xlear-card]",
    )!;
    expect(retweeterCard.getAttribute("data-xlear-card")).toBe("202");
    expect(
      shadowOf(retweeterCard).querySelector(".xlear-text")?.textContent,
    ).toBe("@carol · list-1");
    expect(fixture.countHidden.mock.calls.flat()).toEqual([["101"], ["202"]]);
  });

  it("uses Layer 3 read-only matchByScreenNames fallback without numeric userId", async () => {
    const fixture = installFilterFixture({
      blockedHandles: { carol: { lists: ["local-1"] } },
    });
    const post = makePost({
      id: "layer3",
      name: "Carol",
      tweet: "303",
      strategy: "dom-fallback",
    });
    await waitUntil(() => post.getAttribute(ATTR.filtered) === "hidden");
    expect(fixture.match).not.toHaveBeenCalled();
    expect(fixture.matchByScreenNames).toHaveBeenCalledWith(["carol"]);
    expect(fixture.countHidden).not.toHaveBeenCalled();
    const overlay = post.querySelector<HTMLElement>(
      '[data-xlear-overlay="hidden"]',
    )!;
    const shadow = shadowOf(overlay);
    const buttons = [
      ...shadow.querySelectorAll<HTMLButtonElement>(".xlear-actions button"),
    ];
    expect(buttons.map((button) => button.textContent)).toEqual(["Show"]);
    expect(shadow.querySelector(".xlear-more")).toBeNull();
    expect(shadow.querySelector(".xlear-text")?.textContent).toBe(
      "@carol · local-1",
    );
  });

  it("trips the anti-flash circuit breaker on zero extraction and recovers on identity", async () => {
    installFilterFixture();
    const nonePosts = [1, 2, 3].map((index) =>
      makePost({
        id: `none-${index}`,
        tweet: `90${index}`,
        strategy: "none",
      })
    );
    await wait(120);
    expect(document.documentElement.hasAttribute(ANTIFLASH_ATTR)).toBe(false);
    const tripped = filters[filters.length - 1]!.telemetry();
    expect(tripped.antiFlash).toBe("tripped");
    for (const post of nonePosts) {
      expect(post.hasAttribute(ATTR.decided)).toBe(true);
      expect(post.hasAttribute(ATTR.filtered)).toBe(false);
    }

    makePost({
      id: "recover",
      user: "42",
      name: "dave",
      tweet: "404",
      strategy: "rnw-fiber",
    });
    await waitUntil(() =>
      document.documentElement.getAttribute(ANTIFLASH_ATTR) === "1"
    );
    expect(filters[filters.length - 1]!.telemetry().antiFlash).toBe("active");
  });

  it("pauses and mutes media inside hidden posts and restores muted on release", async () => {
    const fixture = installFilterFixture({ blockedIds: ["11"] });
    const post = makePost({
      user: "11",
      name: "alice",
      tweet: "101",
    });
    const video = document.createElement("video");
    video.muted = false;
    const pause = vi.fn();
    Object.defineProperty(video, "pause", {
      configurable: true,
      value: pause,
    });
    post.append(video);
    await waitUntil(() => post.getAttribute(ATTR.filtered) === "hidden");
    expect(pause).toHaveBeenCalled();
    expect(video.muted).toBe(true);

    const overlay = post.querySelector<HTMLElement>(
      '[data-xlear-overlay="hidden"]',
    )!;
    shadowOf(overlay).querySelector<HTMLButtonElement>(".xlear-show")!.click();
    await waitUntil(() =>
      post.querySelector('[data-xlear-overlay="hidden"]') === null
    );
    expect(video.muted).toBe(false);
    expect(fixture.filter.telemetry().hiddenPosts).toBe(0);
  });

  it("resets counted accounts on refresh({ clear: true }) and on UTC day rollover", async () => {
    const fixture = installFilterFixture({ blockedIds: ["11"] });
    const first = makePost({ user: "11", name: "alice", tweet: "101" });
    await waitUntil(() => first.getAttribute(ATTR.filtered) === "hidden");
    expect(fixture.countHidden).toHaveBeenCalledTimes(1);
    expect(fixture.countHidden).toHaveBeenLastCalledWith(["11"]);

    fixture.filter.refresh({ clear: true });
    await waitUntil(() => fixture.countHidden.mock.calls.length === 2);
    expect(fixture.countHidden).toHaveBeenLastCalledWith(["11"]);

    const beforeDay = makePost({ user: "11", name: "alice", tweet: "103" });
    await waitUntil(() => beforeDay.getAttribute(ATTR.filtered) === "hidden");
    expect(fixture.countHidden).toHaveBeenCalledTimes(2);

    const originalNow = Date.now;
    const spy = vi.spyOn(Date, "now").mockImplementation(() =>
      originalNow() + 24 * 60 * 60 * 1000
    );
    try {
      const nextDay = makePost({ user: "11", name: "alice", tweet: "104" });
      await waitUntil(() => nextDay.getAttribute(ATTR.filtered) === "hidden");
      expect(fixture.countHidden).toHaveBeenCalledTimes(3);
      expect(fixture.countHidden).toHaveBeenLastCalledWith(["11"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("reports telemetry with exact counts, strategies, carets, hidden posts and status", async () => {
    const fixture = installFilterFixture({
      blockedIds: ["1"],
      blockedHandles: { bob: { lists: ["list-1"] } },
    });
    const postOne = makePost({
      id: "one",
      user: "1",
      name: "alice",
      tweet: "101",
      strategy: "rnw-fiber",
      caret: "legacy",
    });
    const postTwo = makePost({
      id: "two",
      name: "bob",
      tweet: "102",
      strategy: "dom-fallback",
      caret: "none",
    });
    const postThree = makePost({
      id: "three",
      tweet: "103",
      strategy: "none",
      caret: "modern",
    });
    makePost({ id: "four", checked: false, caret: "none" });
    await waitUntil(() =>
      postOne.getAttribute(ATTR.filtered) === "hidden" &&
      postTwo.getAttribute(ATTR.filtered) === "hidden" &&
      postThree.hasAttribute(ATTR.decided)
    );
    const stats = fixture.filter.telemetry();
    expect(stats.totalPosts).toBe(4);
    expect(stats.checkedPosts).toBe(3);
    expect(stats.userIdCount).toBe(1);
    expect(stats.tweetIdCount).toBe(3);
    expect(stats.fallbackCount).toBe(1);
    expect(stats.strategies).toEqual({
      "rnw-fiber": 1,
      "dom-fallback": 1,
      none: 1,
    });
    expect(stats.caretsFound).toBe(2);
    expect(stats.hiddenPosts).toBe(2);
    expect(stats.matchedAccounts).toBe(2);
    expect(stats.antiFlash).toBe("active");
    expect(stats.watchdogReleases).toBe(0);
  });
});

describe("filter runtime: compact hidden bar, re-hide, floating menu and notices", () => {
  it("renders the compact Shadow DOM bar, reveals with a re-hide bar, and re-hides immediately", async () => {
    const fixture = installFilterFixture({ blockedIds: ["11"] });
    const post = makePost({ user: "11", name: "alice", tweet: "101" });
    await waitUntil(() =>
      post.getAttribute(ATTR.filtered) === "hidden" &&
      post.querySelector('[data-xlear-overlay="hidden"]') !== null
    );
    const host = post.querySelector<HTMLElement>(
      '[data-xlear-overlay="hidden"]',
    )!;
    const shadow = shadowOf(host);
    expect(shadow.querySelector(".xlear-bar")).not.toBeNull();
    expect(shadow.querySelector(".xlear-text")?.textContent).toBe(
      "@alice · list-1",
    );
    expect(shadow.querySelector(".xlear-text")?.getAttribute("title")).toBe(
      "@alice · list-1",
    );
    expect(shadow.querySelector('svg[class="xlear-icon"]')).not.toBeNull();
    const show = shadow.querySelector<HTMLButtonElement>(".xlear-show")!;
    expect(show.textContent).toBe("Show");
    show.click();

    await waitUntil(() =>
      post.querySelector('[data-xlear-overlay="hidden"]') === null
    );
    expect(post.hasAttribute(ATTR.shown)).toBe(true);
    const rehide = post.querySelector<HTMLElement>(
      '[data-xlear-overlay="rehide"]',
    )!;
    expect(rehide).not.toBeNull();
    expect(rehide.hasAttribute("data-xlear-rehide")).toBe(true);
    expect(post.firstElementChild).toBe(rehide);
    const rehideShadow = shadowOf(rehide);
    expect(rehideShadow.querySelector(".xlear-rehide-text")?.textContent).toBe(
      "@alice · list-1",
    );
    const hideAgain = rehideShadow.querySelector<HTMLButtonElement>(
      ".xlear-rehide-button",
    )!;
    expect(hideAgain.textContent).toBe("Hide again");
    hideAgain.click();

    await waitUntil(() =>
      post.getAttribute(ATTR.filtered) === "hidden" &&
      post.querySelector('[data-xlear-overlay="hidden"]') !== null
    );
    expect(post.querySelector('[data-xlear-overlay="rehide"]')).toBeNull();
    expect(post.hasAttribute(ATTR.shown)).toBe(false);
    expect(fixture.countHidden).toHaveBeenCalledTimes(1);
  });

  it("cleans up the re-hide bar on pause, node reuse and destroy", async () => {
    const fixture = installFilterFixture({ blockedIds: ["11", "12"] });
    const first = makePost({ user: "11", name: "alice", tweet: "101" });
    const second = makePost({ user: "12", name: "bob", tweet: "102" });
    await waitUntil(() => first.getAttribute(ATTR.filtered) === "hidden");
    shadowOf(
      first.querySelector<HTMLElement>('[data-xlear-overlay="hidden"]')!,
    ).querySelector<HTMLButtonElement>(".xlear-show")!.click();
    await waitUntil(() => first.querySelector("[data-xlear-rehide]") !== null);
    fixture.filter.setEnabled(false);
    expect(first.querySelector("[data-xlear-rehide]")).toBeNull();
    fixture.active.value = true;
    fixture.filter.setEnabled(true);
    await waitUntil(() => first.getAttribute(ATTR.filtered) === "hidden");
    shadowOf(
      first.querySelector<HTMLElement>('[data-xlear-overlay="hidden"]')!,
    ).querySelector<HTMLButtonElement>(".xlear-show")!.click();
    await waitUntil(() => first.querySelector("[data-xlear-rehide]") !== null);
    // Simulate X reusing the article for a different post.
    first.setAttribute(ATTR.identity, "999|12|bob||");
    first.removeAttribute(ATTR.decided);
    await waitUntil(() => first.querySelector("[data-xlear-rehide]") === null);
    expect(second.querySelector("[data-xlear-rehide]")).toBeNull();

    shadowOf(
      second.querySelector<HTMLElement>('[data-xlear-overlay="hidden"]')!,
    ).querySelector<HTMLButtonElement>(".xlear-show")!.click();
    await waitUntil(() => second.querySelector("[data-xlear-rehide]") !== null);
    fixture.filter.destroy();
    expect(second.querySelector("[data-xlear-rehide]")).toBeNull();
  });

  it("opens the floating card menu with online evidence and closes on Escape, outside click and destroy", async () => {
    const fixture = installFilterFixture({
      blockedIds: ["11"],
      listsFor: () => ["online-1"],
      evidenceUrl: ({ screenName, userId, lists }) => {
        if (!lists.some((id) => id !== "local-1")) return null;
        const query = screenName ?? userId;
        return query
          ? `https://xlear.lanesun.deno.net/search?q=${
            encodeURIComponent(query)
          }&lang=en`
          : null;
      },
    });
    const post = makePost({
      user: "11",
      name: "alice",
      tweet: "101",
      caret: "legacy",
    });
    await waitUntil(() => post.getAttribute(ATTR.filtered) === "hidden");
    const overlay = post.querySelector<HTMLElement>(
      '[data-xlear-overlay="hidden"]',
    )!;
    const more = shadowOf(overlay).querySelector<HTMLButtonElement>(
      ".xlear-more",
    )!;
    expect(more).not.toBeNull();
    expect(more.getAttribute("aria-label")).toBe("More actions");
    expect(more.getAttribute("aria-haspopup")).toBe("menu");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    more.click();

    let menuHost = document.getElementById("xlear-card-menu-host");
    expect(menuHost).not.toBeNull();
    expect(menuHost!.parentElement).toBe(document.body);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const items = [
      ...shadowOf(menuHost!).querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ];
    expect(items.map((item) => item.textContent)).toEqual([
      "Never hide again",
      "Block on X",
      "View evidence",
    ]);
    const evidence = items[2] as HTMLAnchorElement;
    expect(evidence.tagName).toBe("A");
    expect(evidence.getAttribute("href")).toBe(
      "https://xlear.lanesun.deno.net/search?q=alice&lang=en",
    );
    expect(evidence.getAttribute("target")).toBe("_blank");
    expect(evidence.getAttribute("rel")).toBe("noreferrer");

    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.getElementById("xlear-card-menu-host")).toBeNull();
    expect(more.getAttribute("aria-expanded")).toBe("false");

    more.click();
    menuHost = document.getElementById("xlear-card-menu-host");
    expect(menuHost).not.toBeNull();
    document.body.click();
    expect(document.getElementById("xlear-card-menu-host")).toBeNull();

    more.click();
    expect(document.getElementById("xlear-card-menu-host")).not.toBeNull();
    fixture.filter.destroy();
    expect(document.getElementById("xlear-card-menu-host")).toBeNull();
  });

  it("omits View evidence for local-only lists and only offers never-hide without a caret", async () => {
    const localFixture = installFilterFixture({
      blockedIds: ["21"],
      listsFor: () => ["local-1"],
      evidenceUrl: ({ lists }) => {
        if (lists.length === 0 || lists.every((id) => id === "local-1")) {
          return null;
        }
        return "https://xlear.lanesun.deno.net/search?q=bob&lang=en";
      },
    });
    const localPost = makePost({
      user: "21",
      name: "bob",
      tweet: "201",
      caret: "legacy",
    });
    await waitUntil(() => localPost.getAttribute(ATTR.filtered) === "hidden");
    const localMore = shadowOf(
      localPost.querySelector<HTMLElement>('[data-xlear-overlay="hidden"]')!,
    ).querySelector<HTMLButtonElement>(".xlear-more")!;
    localMore.click();
    const localMenu = shadowOf(
      document.getElementById("xlear-card-menu-host")!,
    );
    const localItems = [
      ...localMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ];
    expect(localItems.map((item) => item.textContent)).toEqual([
      "Never hide again",
      "Block on X",
    ]);
    expect(localMenu.querySelector('a[role="menuitem"]')).toBeNull();
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );

    const noCaretFixture = installFilterFixture({
      blockedIds: ["22"],
      evidenceUrl: () => null,
    });
    const noCaretPost = makePost({
      user: "22",
      name: "carol",
      tweet: "202",
      caret: "none",
    });
    await waitUntil(() => noCaretPost.getAttribute(ATTR.filtered) === "hidden");
    const noCaretMore = shadowOf(
      noCaretPost.querySelector<HTMLElement>('[data-xlear-overlay="hidden"]')!,
    ).querySelector<HTMLButtonElement>(".xlear-more")!;
    noCaretMore.click();
    const noCaretItems = [
      ...shadowOf(document.getElementById("xlear-card-menu-host")!)
        .querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ];
    expect(noCaretItems.map((item) => item.textContent)).toEqual([
      "Never hide again",
    ]);
    expect(noCaretFixture.match).toHaveBeenCalled();
    expect(localFixture.match).toHaveBeenCalled();
  });
});

describe("notice: live-theme toast tones and cleanup", () => {
  it("renders status toasts for success and alert toasts for error with tone durations", () => {
    vi.useFakeTimers();
    showNotice("Saved locally", "success");
    const host = document.getElementById("xlear-notice-host")!;
    const shadow = shadowOf(host);
    const box = shadow.querySelector<HTMLElement>(".notice")!;
    expect(box.getAttribute("role")).toBe("status");
    expect(box.getAttribute("aria-live")).toBe("polite");
    expect(box.classList.contains("tone-success")).toBe(true);
    expect(box.textContent).toContain("Saved locally");
    expect(box.querySelector("svg")).not.toBeNull();
    expect(getThemeSubscriberCountForTest()).toBe(1);
    vi.advanceTimersByTime(3_499);
    expect(document.getElementById("xlear-notice-host")).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(document.getElementById("xlear-notice-host")).toBeNull();
    expect(getThemeSubscriberCountForTest()).toBe(0);

    showNotice("Something broke", "error");
    const errorBox = shadowOf(
      document.getElementById("xlear-notice-host")!,
    ).querySelector<HTMLElement>(".notice")!;
    expect(errorBox.getAttribute("role")).toBe("alert");
    expect(errorBox.getAttribute("aria-live")).toBe("assertive");
    expect(errorBox.classList.contains("tone-error")).toBe(true);
    expect(getThemeSubscriberCountForTest()).toBe(1);
    vi.advanceTimersByTime(7_999);
    expect(document.getElementById("xlear-notice-host")).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(document.getElementById("xlear-notice-host")).toBeNull();
    expect(getThemeSubscriberCountForTest()).toBe(0);
  });

  it("pauses auto-dismiss while hovered or focused and clears the ThemeStore subscriber", () => {
    vi.useFakeTimers();
    showNotice("Hover me", "info");
    const host = document.getElementById("xlear-notice-host")!;
    const box = shadowOf(host).querySelector<HTMLElement>(".notice")!;
    expect(box.getAttribute("role")).toBe("status");
    expect(getThemeSubscriberCountForTest()).toBe(1);
    vi.advanceTimersByTime(2_000);
    box.dispatchEvent(new MouseEvent("mouseenter"));
    vi.advanceTimersByTime(10_000);
    expect(document.getElementById("xlear-notice-host")).not.toBeNull();
    box.dispatchEvent(new MouseEvent("mouseleave"));
    vi.advanceTimersByTime(2_999);
    expect(document.getElementById("xlear-notice-host")).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(document.getElementById("xlear-notice-host")).toBeNull();
    expect(getThemeSubscriberCountForTest()).toBe(0);

    showNotice("Clear me", "warn");
    expect(document.getElementById("xlear-notice-host")).not.toBeNull();
    expect(getThemeSubscriberCountForTest()).toBe(1);
    clearNotice();
    expect(document.getElementById("xlear-notice-host")).toBeNull();
    expect(getThemeSubscriberCountForTest()).toBe(0);
  });
});
