// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeDialog,
  showReasonDialog,
  type DialogList,
} from "../src/x/dialog.ts";
import {
  dismissNativeDialog,
  suppressPortal,
  unsuppressAllPortals,
} from "../src/x/executor.ts";
import {
  installBlockMenuInterceptor,
  startBlockOnX,
  type BlockInterceptorHandle,
} from "../src/x/blockmenu.ts";
import {
  installFilter,
  type FilterDeps,
  type FilterHandle,
} from "../src/x/filter.ts";
import { ATTR, findOpenMenus } from "../src/x/selectors.ts";
import { dialogLists } from "../src/x/dialoglists.ts";

const ANTIFLASH_ATTR = "data-xlear-antiflash";

const wait = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
      lists: [{ id: "list", name: "Spam", reason: "Spam reason", isLocal: false }],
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
      lists: [{ id: "list", name: "Spam", reason: "Spam reason", isLocal: false }],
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
      { id: "remote-1", name: "Remote", reason: "Remote reason", isLocal: false },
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
    const checkboxes = [...shadow.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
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
    const offlinePrimary = offlineShadow.querySelector<HTMLButtonElement>("button.primary")!;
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
      lists: [{ id: "list", name: "Spam", reason: "Spam reason", isLocal: false }],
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
      lists: [{ id: "list", name: "Spam", reason: "Spam reason", isLocal: false }],
      strings: dialogStrings(),
    });
    await wait(0);
    shadowOf(dialogHost()).querySelector<HTMLElement>(".backdrop")!.click();
    await expect(second).resolves.toEqual({ kind: "cancel" });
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
    expect(target.style.getPropertyPriority("pointer-events")).toBe("important");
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
  const addPost = (user: string, name: string, tweet: string, menuText: string) => {
    const post = makePost({ user, name, tweet, caret: "legacy" });
    const caret = post.querySelector<HTMLButtonElement>('[data-testid="caret"]')!;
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
    sidebar.innerHTML = '<button data-testid="caret" id="sidebar-caret"></button>';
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
    const caret = passPost.querySelector<HTMLButtonElement>('[data-testid="caret"]')!;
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
      lists: () => [{ id: "list", name: "Spam", reason: "Spam", isLocal: false }],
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
  } = {},
): FilterFixture {
  const active = { value: options.initialEnabled ?? true };
  const blockedIds = new Set(options.blockedIds ?? []);
  const blockedHandles = new Map(Object.entries(options.blockedHandles ?? {}));
  const match = vi.fn(async (ids: string[]) =>
    new Map(
      ids.filter((id) => blockedIds.has(id)).map((id) => [
        id,
        { lists: ["list-1"] },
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
    }),
    ...options,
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
    expect(
      authorHit.querySelector<HTMLElement>("[data-xlear-card]")?.getAttribute(
        "data-xlear-card",
      ),
    ).toBe("101");
    expect(
      authorHit.querySelector(".xlear-text")?.textContent,
    ).toContain("@alice");
    expect(
      retweeterHit.querySelector<HTMLElement>("[data-xlear-card]")?.getAttribute(
        "data-xlear-card",
      ),
    ).toBe("202");
    expect(
      retweeterHit.querySelector(".xlear-text")?.textContent,
    ).toContain("@carol");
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
    const buttons = [...post.querySelectorAll<HTMLButtonElement>(".xlear-actions button")];
    expect(buttons.map((button) => button.textContent)).toEqual(["Show"]);
    expect(post.querySelector(".xlear-text")?.textContent).toContain("@carol");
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

    post.querySelector<HTMLButtonElement>(".xlear-actions button")!.click();
    await waitUntil(() => post.querySelector("[data-xlear-overlay]") === null);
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
