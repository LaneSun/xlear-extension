// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "preact";
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import type { ListSummary } from "../contract/types.ts";
import {
  DEFAULT_CONFIG,
  type ExtensionConfig,
} from "../src/core/settings.ts";
import type {
  ConfigResponse,
  ListsResponse,
  LocalListRow,
  StatusResponse,
} from "../src/core/messaging.ts";
import type {
  AllowRecord,
  LocalListEntryRecord,
  OutboxRecord,
  PendingOverrideRecord,
} from "../src/core/storage.ts";
import { REQUIRED_ORIGINS } from "../src/core/permissions.ts";
import { t } from "../src/i18n.ts";
import {
  ConfirmModal,
  Logo,
  safeExternalUrl,
  Switch,
} from "../src/ui/components.tsx";
import { PopupApp } from "../src/ui/PopupApp.tsx";
import { OptionsApp, tabFromHash } from "../src/ui/OptionsApp.tsx";
import { OnboardingApp } from "../src/ui/OnboardingApp.tsx";
import * as store from "../src/ui/store.ts";
import {
  getOpenOptionsCalls,
  grantOrigins,
  resetBrowserMock,
  setMockRuntimeMessageHandler,
} from "./setup.ts";

function baseConfig(overrides: Partial<ExtensionConfig> = {}): ExtensionConfig {
  return {
    ...DEFAULT_CONFIG,
    subscriptions: [],
    localLists: [],
    webdav: { ...DEFAULT_CONFIG.webdav },
    ...overrides,
  };
}

function baseStatus(overrides: Partial<StatusResponse> = {}): StatusResponse {
  return {
    enabled: true,
    onlineSubmission: true,
    lastSyncAt: Date.now() - 5_000,
    entries: 12,
    pendingOverrides: 0,
    localEntries: 0,
    activeListCount: 1,
    counters: { day: "2026-01-01", hiddenAccounts: [] },
    outbox: 0,
    hasAccount: true,
    accountBanned: false,
    ...overrides,
  };
}

function sampleList(id: string, name = `List ${id}`): ListSummary {
  return {
    id,
    name,
    reason: `Reason for ${id}`,
    entryCount: 7,
    subscriberCount: 3,
    version: 1,
    updatedAt: 1,
  };
}

interface BackendState {
  config: ExtensionConfig;
  status: StatusResponse;
  lists: ListSummary[];
  localEntries: LocalListEntryRecord[];
  pending: PendingOverrideRecord[];
  allowed: AllowRecord[];
  outbox: OutboxRecord[];
  catalogError?: string;
}

interface BackendOptions {
  config?: ExtensionConfig;
  status?: StatusResponse;
  lists?: ListSummary[];
  localEntries?: LocalEntryLike[];
  pending?: PendingOverrideRecord[];
  allowed?: AllowRecord[];
  outbox?: OutboxRecord[];
  catalogError?: string;
  onMessage?: (
    message: Record<string, unknown> & { type?: string },
    state: BackendState,
  ) => unknown;
}

interface LocalEntryLike {
  listId: string;
  userId: string;
  screenName?: string;
  addedAt?: number;
  evidence?: { tweetId: string; tweetUrl?: string };
}

function buildLocalRows(
  config: ExtensionConfig,
  entries: readonly LocalListEntryRecord[],
): LocalListRow[] {
  return config.localLists.map((list) => ({
    id: list.id,
    name: list.name,
    reason: list.reason,
    enabled: list.enabled,
    entries: entries.filter((entry) => entry.listId === list.id).length,
  }));
}

function setupBackend(options: BackendOptions = {}) {
  const state: BackendState = {
    config: structuredClone(options.config ?? baseConfig()),
    status: structuredClone(options.status ?? baseStatus()),
    lists: structuredClone(options.lists ?? []),
    localEntries: structuredClone((options.localEntries ?? []).map((entry) => ({
      ...entry,
      addedAt: entry.addedAt ?? 1,
    }))),
    pending: structuredClone(options.pending ?? []),
    allowed: structuredClone(options.allowed ?? []),
    outbox: structuredClone(options.outbox ?? []),
    catalogError: options.catalogError,
  };
  const calls: Array<Record<string, unknown>> = [];

  setMockRuntimeMessageHandler(async (raw) => {
    const message = raw as Record<string, unknown> & { type?: string };
    calls.push(structuredClone(message));
    if (options.onMessage) {
      const custom = options.onMessage(message, state);
      if (custom !== undefined) return await custom;
    }
    switch (message.type) {
      case "getConfig":
        return { config: state.config } satisfies ConfigResponse;
      case "status":
        return state.status;
      case "pendingOverridesList":
        return { pending: state.pending };
      case "allowList":
        return { allowed: state.allowed };
      case "outboxList":
        return { outbox: state.outbox };
      case "localEntriesList": {
        const listId = message.listId as string | undefined;
        return {
          entries: listId === undefined
            ? state.localEntries
            : state.localEntries.filter((entry) => entry.listId === listId),
        };
      }
      case "lists": {
        const response: ListsResponse = {
          enabled: state.config.enabled,
          onlineSubmission: state.config.onlineSubmission,
          ...(state.catalogError ? { catalogError: state.catalogError } : {}),
          lists: state.lists,
          local: buildLocalRows(state.config, state.localEntries),
          subscriptions: state.config.subscriptions,
          locale: state.config.locale,
          resolvedLocale: "en",
        };
        return response;
      }
      case "updateConfig": {
        const patch = message.patch as Partial<ExtensionConfig>;
        state.config = {
          ...state.config,
          ...patch,
          webdav: { ...state.config.webdav, ...(patch.webdav ?? {}) },
        };
        state.status = {
          ...state.status,
          enabled: state.config.enabled,
          onlineSubmission: state.config.onlineSubmission,
        };
        return { config: state.config };
      }
      case "toggleSubscription": {
        const listId = message.listId as string;
        const subscribed = message.subscribed as boolean;
        const current = new Set(state.config.subscriptions);
        if (subscribed) current.add(listId);
        else current.delete(listId);
        state.config = { ...state.config, subscriptions: [...current] };
        return { config: state.config };
      }
      case "syncNow":
        return { lists: state.lists.length, entries: state.status.entries, errors: [] };
      case "flushOutbox": {
        state.status = { ...state.status, outbox: 0 };
        state.outbox = [];
        return { results: [] };
      }
      case "createLocalList":
        return { id: "new-local" };
      case "renameLocalList":
      case "setLocalListEnabled":
      case "deleteLocalList":
      case "removeLocalEntry":
      case "dropPendingOverride":
      case "unallow":
        return { ok: true };
      case "clearAll":
        state.localEntries = [];
        state.pending = [];
        state.allowed = [];
        state.outbox = [];
        state.status = baseStatus({ entries: 0, activeListCount: 0 });
        return { ok: true };
      case "diagnose":
        return {
          url: "https://x.com/home",
          checks: [{ name: "Host permissions", ok: true }],
        };
      case "webdavTest":
        return { ok: true, message: "Connected" };
      case "webdavSync":
        return { ok: true, message: "Uploaded (encrypted)" };
      case "exportBackup":
        return { content: "{}" };
      case "importBackup":
        return { ok: true, message: "Merged: 1 subscriptions" };
      default:
        return { ok: true };
    }
  });

  return { state, calls };
}

const mounted: HTMLElement[] = [];

function mount(vnode: ComponentChildren): HTMLElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  render(vnode, container);
  mounted.push(container);
  return container;
}

function unmount(container: HTMLElement): void {
  render(null, container);
  container.remove();
  const index = mounted.indexOf(container);
  if (index >= 0) mounted.splice(index, 1);
}

async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

function click(element: Element): void {
  element.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true }),
  );
}

function buttonByText(
  root: ParentNode,
  text: string,
): HTMLButtonElement | undefined {
  return [...root.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.textContent?.trim() === text);
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function setCheckbox(input: HTMLInputElement, checked: boolean): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "checked",
  )?.set;
  setter?.call(input, checked);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

beforeEach(() => {
  resetBrowserMock();
  store.resetStoreForTest();
  location.hash = "";
  document.body.innerHTML = "";
});

afterEach(() => {
  store.dismissToast();
  for (const container of mounted.splice(0)) {
    render(null, container);
    container.remove();
  }
  store.resetStoreForTest();
  resetBrowserMock();
  vi.restoreAllMocks();
});

describe("shared components", () => {
  it("Logo keeps stable mask/clip ids across re-renders", async () => {
    function Host() {
      const [count, setCount] = useState(0);
      return (
        <div>
          <button type="button" onClick={() => setCount((value) => value + 1)}>
            bump
          </button>
          <span class="count">{count}</span>
          <Logo size={24} />
        </div>
      );
    }
    const root = mount(<Host />);
    const clip = root.querySelector("clipPath")?.getAttribute("id");
    const mask = root.querySelector("mask")?.getAttribute("id");
    expect(clip).toBeTruthy();
    expect(mask).toBeTruthy();
    click(buttonByText(root, "bump")!);
    await flush(1);
    expect(root.querySelector(".count")?.textContent).toBe("1");
    expect(root.querySelector("clipPath")?.getAttribute("id")).toBe(clip);
    expect(root.querySelector("mask")?.getAttribute("id")).toBe(mask);
  });

  it("Switch renders role=switch + aria-checked and toggles", async () => {
    function Host() {
      const [on, setOn] = useState(false);
      return (
        <div>
          <Switch checked={on} label="Master" onChange={setOn} />
          <span class="state">{String(on)}</span>
        </div>
      );
    }
    const root = mount(<Host />);
    const sw = root.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(sw.tagName).toBe("BUTTON");
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(sw.getAttribute("aria-label")).toBe("Master");
    click(sw);
    await flush(1);
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(root.querySelector(".state")?.textContent).toBe("true");
  });

  it("ConfirmModal confirms, cancels on Escape and backdrop, ignores dialog clicks", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const root = mount(
      <ConfirmModal
        open
        title="Are you sure?"
        body="This removes data."
        confirmLabel="Confirm"
        cancelLabel="Cancel"
        tone="danger"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    const dialog = root.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    click(dialog);
    expect(onCancel).not.toHaveBeenCalled();
    click(root.querySelector(".xl-modal-backdrop")!);
    expect(onCancel).toHaveBeenCalledTimes(1);
    dialog.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(onCancel).toHaveBeenCalledTimes(2);
    click(buttonByText(root, "Confirm")!);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("ConfirmModal blocks wheel events on backdrop outside .xl-modal", () => {
    const root = mount(
      <ConfirmModal
        open
        title="Scroll lock"
        body="Body"
        confirmLabel="OK"
        cancelLabel="Cancel"
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const backdrop = root.querySelector<HTMLElement>(".xl-modal-backdrop")!;
    const dialog = root.querySelector<HTMLElement>(".xl-modal")!;
    const backdropWheel = new WheelEvent("wheel", {
      deltaY: 120,
      bubbles: true,
      cancelable: true,
    });
    backdrop.dispatchEvent(backdropWheel);
    expect(backdropWheel.defaultPrevented).toBe(true);

    // .xl-modal 有剩余可滚动空间时放行内部滚轮
    Object.defineProperty(dialog, "scrollHeight", { value: 400, configurable: true });
    Object.defineProperty(dialog, "clientHeight", { value: 200, configurable: true });
    Object.defineProperty(dialog, "scrollTop", { value: 50, configurable: true });
    const innerWheel = new WheelEvent("wheel", {
      deltaY: 40,
      bubbles: true,
      cancelable: true,
    });
    dialog.dispatchEvent(innerWheel);
    expect(innerWheel.defaultPrevented).toBe(false);
  });
});

describe("PopupApp", () => {
  it("master switch toggling never turns the sync button into Syncing…", async () => {
    const state = {
      config: baseConfig({ enabled: true }),
      status: baseStatus({ enabled: true, activeListCount: 2 }),
    };
    let resolveUpdate: ((response: ConfigResponse) => void) | null = null;
    const calls: Array<Record<string, unknown>> = [];
    setMockRuntimeMessageHandler((raw) => {
      const message = raw as Record<string, unknown> & { type?: string };
      calls.push(structuredClone(message));
      if (message.type === "getConfig") return { config: state.config };
      if (message.type === "status") return state.status;
      if (message.type === "updateConfig") {
        state.config = {
          ...state.config,
          ...(message.patch as Partial<ExtensionConfig>),
        };
        state.status = { ...state.status, enabled: state.config.enabled };
        return new Promise<ConfigResponse>((resolve) => {
          resolveUpdate = resolve;
        });
      }
      return { ok: true };
    });

    const root = mount(<PopupApp />);
    await flush();
    expect(buttonByText(root, t("ext.syncNow"))).toBeTruthy();
    const sw = root.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(sw.getAttribute("aria-checked")).toBe("true");
    click(sw);
    await flush(1);
    expect(sw.disabled).toBe(true);
    expect(root.textContent).not.toContain(t("ext.syncing"));
    expect(buttonByText(root, t("ext.syncNow"))).toBeTruthy();
    expect(resolveUpdate).toBeTypeOf("function");
    resolveUpdate!({ config: state.config });
    await flush(5);
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(sw.disabled).toBe(false);
    expect(root.textContent).not.toContain(t("ext.syncing"));
    expect(calls.some((message) => message.type === "updateConfig")).toBe(true);
  });

  it("shows the zero-subscription CTA leading to options", async () => {
    setupBackend({
      status: baseStatus({ activeListCount: 0, entries: 0 }),
    });
    const root = mount(<PopupApp />);
    await flush();
    expect(root.textContent).toContain(t("ext.noListsHint"));
    const choose = buttonByText(root, t("ext.chooseLists"))!;
    expect(choose).toBeTruthy();
    click(choose);
    await flush(1);
    expect(getOpenOptionsCalls()).toHaveLength(1);
  });

  it("renders a working Retry now button when outbox > 0", async () => {
    const backend = setupBackend({
      status: baseStatus({ outbox: 2 }),
    });
    const root = mount(<PopupApp />);
    await flush();
    const retry = buttonByText(root, t("ext.retryNow"))!;
    expect(retry).toBeTruthy();
    click(retry);
    await flush(5);
    expect(backend.calls.some((message) => message.type === "flushOutbox"))
      .toBe(true);
  });

  it("external links carry ?lang=", async () => {
    setupBackend({ config: baseConfig({ locale: "en" }) });
    const root = mount(<PopupApp />);
    await flush();
    const hrefs = [...root.querySelectorAll<HTMLAnchorElement>("a")]
      .map((anchor) => anchor.getAttribute("href") ?? "");
    const status = hrefs.find((href) => href.includes("/status"));
    const search = hrefs.find((href) => href.includes("/search"));
    expect(status).toContain("?lang=en");
    expect(search).toContain("?lang=en");
  });
});

describe("OptionsApp", () => {
  it("defaults to lists and resolves legacy hashes", async () => {
    expect(tabFromHash("#local")).toBe("accounts");
    expect(tabFromHash("#data")).toBe("general");
    expect(tabFromHash("#diagnostics")).toBe("advanced");
    expect(tabFromHash("#nonsense")).toBe("lists");
    expect(tabFromHash("")).toBe("lists");

    setupBackend({ lists: [sampleList("l1", "Shared One")] });
    location.hash = "";
    let root = mount(<OptionsApp />);
    await flush();
    let tabs = [...root.querySelectorAll<HTMLElement>('[role="tab"]')];
    expect(tabs.map((tab) => tab.getAttribute("aria-selected")))
      .toEqual(["true", "false", "false", "false"]);
    expect(root.textContent).toContain(t("options.lists.community"));
    unmount(root);

    const cases: Array<[string, string]> = [
      ["#local", "options.tab.accounts"],
      ["#data", "options.tab.generalBackup"],
      ["#diagnostics", "options.tab.advanced"],
    ];
    for (const [hash, labelKey] of cases) {
      store.resetStoreForTest();
      location.hash = hash;
      root = mount(<OptionsApp />);
      await flush();
      tabs = [...root.querySelectorAll<HTMLElement>('[role="tab"]')];
      const selected = tabs.find((tab) =>
        tab.getAttribute("aria-selected") === "true"
      );
      expect(selected?.textContent).toBe(t(labelKey));
      unmount(root);
    }
  });

  it("supports ArrowRight/ArrowLeft keyboard tab navigation with hash sync", async () => {
    setupBackend({});
    location.hash = "";
    const root = mount(<OptionsApp />);
    await flush();
    const tabs = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    tabs[0]!.focus();
    tabs[0]!.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowRight",
        bubbles: true,
        cancelable: true,
      }),
    );
    await flush(1);
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
    expect(location.hash).toBe("#accounts");
    expect(document.activeElement).toBe(tabs[1]);
    tabs[1]!.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowLeft",
        bubbles: true,
        cancelable: true,
      }),
    );
    await flush(1);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
    expect(location.hash).toBe("#lists");
    expect(document.activeElement).toBe(tabs[0]);
  });

  it("checking a community list calls toggleSubscription and auto-syncs", async () => {
    const backend = setupBackend({
      lists: [sampleList("l1", "Shared One")],
      config: baseConfig({ subscriptions: [] }),
    });
    const root = mount(<OptionsApp />);
    await flush();
    const row = root.querySelector<HTMLElement>(".xl-list-row")!;
    expect(row.textContent).toContain("Shared One");
    const checkbox = row.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    )!;
    expect(checkbox.checked).toBe(false);
    setCheckbox(checkbox, true);
    await flush(8);
    const toggleIndex = backend.calls.findIndex((message) =>
      message.type === "toggleSubscription"
    );
    expect(toggleIndex).toBeGreaterThanOrEqual(0);
    expect(backend.calls[toggleIndex]).toMatchObject({
      type: "toggleSubscription",
      listId: "l1",
      subscribed: true,
    });
    const syncIndex = backend.calls.findIndex((message) =>
      message.type === "syncNow"
    );
    expect(syncIndex).toBeGreaterThan(toggleIndex);
    expect(checkbox.checked).toBe(true);
  });

  it("General & Backup localizes Follow browser and isolates WebDAV drafts", async () => {
    setupBackend({
      config: baseConfig({
        locale: "zh",
        webdav: {
          url: "https://a.example/dav",
          username: "alice",
          password: "",
          passphrase: "",
        },
      }),
    });
    location.hash = "#general";
    const root = mount(<OptionsApp />);
    await flush();
    const select = root.querySelector<HTMLSelectElement>("select.xl-select")!;
    const autoOption = [...select.options].find((option) =>
      option.value === "auto"
    )!;
    expect(autoOption.textContent).toBe(t("options.lang.auto"));
    expect(autoOption.textContent).not.toBe("Auto");

    const urlInput = [...root.querySelectorAll<HTMLInputElement>(
      "input.xl-input",
    )].find((input) => input.value === "https://a.example/dav")!;
    expect(urlInput).toBeTruthy();
    setInputValue(urlInput, "https://typed.example/dav");
    await flush(1);
    expect(urlInput.value).toBe("https://typed.example/dav");

    // 后台刷新带来新配置，但用户正在编辑的草稿不能被覆盖。
    const backend = setupBackend({
      config: baseConfig({
        locale: "zh",
        webdav: {
          url: "https://remote.example/dav",
          username: "alice",
          password: "",
          passphrase: "",
        },
      }),
    });
    expect(backend.state.config.webdav.url).toBe("https://remote.example/dav");
    await store.loadOptions();
    await flush(3);
    expect(urlInput.value).toBe("https://typed.example/dav");
  });

  it("Advanced danger zone requires ConfirmModal before clearAll", async () => {
    const backend = setupBackend({});
    location.hash = "#advanced";
    const root = mount(<OptionsApp />);
    await flush();
    const clearButton = buttonByText(root, t("options.danger.clear"))!;
    click(clearButton);
    await flush(1);
    let dialog = root.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).toBeTruthy();
    expect(backend.calls.some((message) => message.type === "clearAll"))
      .toBe(false);
    const cancel = buttonByText(dialog!, t("common.cancel"))!;
    click(cancel);
    await flush(1);
    expect(root.querySelector('[role="dialog"]')).toBeNull();
    expect(backend.calls.some((message) => message.type === "clearAll"))
      .toBe(false);

    click(buttonByText(root, t("options.danger.clear"))!);
    await flush(1);
    dialog = root.querySelector<HTMLElement>('[role="dialog"]')!;
    const confirm = buttonByText(dialog, t("options.danger.clear"))!;
    click(confirm);
    await flush(8);
    expect(backend.calls.some((message) => message.type === "clearAll"))
      .toBe(true);
  });
});

describe("OnboardingApp", () => {
  it("does not render LocalListsPanel and prefills existing subscriptions", async () => {
    grantOrigins(REQUIRED_ORIGINS);
    setupBackend({
      config: baseConfig({ subscriptions: ["l1"] }),
      lists: [sampleList("l1", "Shared One"), sampleList("l2", "Shared Two")],
    });
    const root = mount(<OnboardingApp />);
    await flush(6);
    expect(root.textContent).not.toContain(t("lists.mine.title"));
    expect(root.querySelectorAll(".xl-list-row")).toHaveLength(2);
    const rows = [...root.querySelectorAll<HTMLElement>(".xl-list-row")];
    const first = rows.find((row) => row.textContent?.includes("Shared One"))!;
    const second = rows.find((row) => row.textContent?.includes("Shared Two"))!;
    expect(first.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked)
      .toBe(true);
    expect(second.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked)
      .toBe(false);
  });

  it("allows skipping with zero selected lists straight to Step 3", async () => {
    grantOrigins(REQUIRED_ORIGINS);
    const backend = setupBackend({
      config: baseConfig({ subscriptions: [] }),
      lists: [sampleList("l1", "Shared One")],
    });
    const root = mount(<OnboardingApp />);
    await flush(6);
    const skip = buttonByText(root, t("onboarding.skip"))!;
    expect(skip).toBeTruthy();
    click(skip);
    await flush(1);
    expect(root.textContent).toContain(t("onboarding.done.skipped"));
    const openX = [...root.querySelectorAll<HTMLAnchorElement>("a")]
      .find((anchor) => anchor.textContent?.trim() === t("onboarding.openX"))!;
    expect(openX).toBeTruthy();
    expect(openX.getAttribute("href")).toBe("https://x.com");
    expect(openX.getAttribute("target")).toBe("_blank");
    expect(backend.calls.some((message) =>
      message.type === "updateConfig" || message.type === "syncNow"
    )).toBe(false);
    const openOptions = buttonByText(root, t("onboarding.openOptions"))!;
    click(openOptions);
    await flush(1);
    expect(getOpenOptionsCalls()).toHaveLength(1);
  });
});

describe("store requestSeq", () => {
  it("prevents stale out-of-order responses from overwriting newer state", async () => {
    const statusResolvers: Array<(value: StatusResponse) => void> = [];
    setMockRuntimeMessageHandler((raw) => {
      const message = raw as Record<string, unknown> & { type?: string };
      if (message.type === "getConfig") {
        return Promise.resolve({ config: baseConfig() });
      }
      if (message.type === "status") {
        return new Promise<StatusResponse>((resolve) => {
          statusResolvers.push(resolve);
        });
      }
      if (message.type === "pendingOverridesList") {
        return Promise.resolve({ pending: [] });
      }
      if (message.type === "allowList") {
        return Promise.resolve({ allowed: [] });
      }
      if (message.type === "outboxList") {
        return Promise.resolve({ outbox: [] });
      }
      if (message.type === "localEntriesList") {
        return Promise.resolve({ entries: [] });
      }
      if (message.type === "lists") {
        return Promise.resolve({
          enabled: true,
          onlineSubmission: true,
          lists: [],
          local: [],
          subscriptions: [],
          locale: "auto",
          resolvedLocale: "en",
        } satisfies ListsResponse);
      }
      return { ok: true };
    });

    const first = store.loadPopup();
    const second = store.loadPopup();
    await flush(2);
    expect(statusResolvers).toHaveLength(2);
    statusResolvers[1]!(baseStatus({ entries: 22 }));
    await second;
    await flush(2);
    expect(store.statusSignal.value?.entries).toBe(22);

    statusResolvers[0]!(baseStatus({ entries: 11 }));
    await first;
    await flush(2);
    expect(store.statusSignal.value?.entries).toBe(22);
  });

  it("guards loadOptions fast phase against stale responses", async () => {
    const statusResolvers: Array<(value: StatusResponse) => void> = [];
    setMockRuntimeMessageHandler((raw) => {
      const message = raw as Record<string, unknown> & { type?: string };
      if (message.type === "getConfig") {
        return Promise.resolve({ config: baseConfig() });
      }
      if (message.type === "status") {
        return new Promise<StatusResponse>((resolve) => {
          statusResolvers.push(resolve);
        });
      }
      if (message.type === "pendingOverridesList") {
        return Promise.resolve({ pending: [] });
      }
      if (message.type === "allowList") {
        return Promise.resolve({ allowed: [] });
      }
      if (message.type === "outboxList") {
        return Promise.resolve({ outbox: [] });
      }
      if (message.type === "localEntriesList") {
        return Promise.resolve({ entries: [] });
      }
      if (message.type === "lists") {
        return Promise.resolve({
          enabled: true,
          onlineSubmission: true,
          lists: [],
          local: [],
          subscriptions: [],
          locale: "auto",
          resolvedLocale: "en",
        } satisfies ListsResponse);
      }
      return { ok: true };
    });

    const first = store.loadOptions();
    const second = store.loadOptions();
    await flush(2);
    expect(statusResolvers).toHaveLength(2);
    statusResolvers[1]!(baseStatus({ entries: 44 }));
    await second;
    await flush(2);
    expect(store.statusSignal.value?.entries).toBe(44);
    expect(store.loadedSignal.value).toBe(true);

    statusResolvers[0]!(baseStatus({ entries: 33 }));
    await first;
    await flush(2);
    expect(store.statusSignal.value?.entries).toBe(44);
  });

  it("slow lists catalog response never overwrites newer localLists mutation", async () => {
    let resolveLists: ((value: ListsResponse) => void) | null = null;
    const state = {
      config: baseConfig({ localLists: [] }),
    };
    setMockRuntimeMessageHandler((raw) => {
      const message = raw as Record<string, unknown> & { type?: string };
      switch (message.type) {
        case "getConfig":
          return { config: state.config };
        case "status":
          return baseStatus();
        case "pendingOverridesList":
          return { pending: [] };
        case "allowList":
          return { allowed: [] };
        case "outboxList":
          return { outbox: [] };
        case "localEntriesList":
          return { entries: [] };
        case "createLocalList":
          state.config = {
            ...state.config,
            localLists: [{
              id: "loc-1",
              name: "My New List",
              reason: "Noise",
              enabled: true,
              createdAt: 1,
            }],
          };
          return { id: "loc-1" };
        case "lists":
          return new Promise<ListsResponse>((resolve) => {
            resolveLists = resolve;
          });
        default:
          return { ok: true };
      }
    });

    const initialLoad = store.loadOptions();
    await flush(3);
    expect(store.loadedSignal.value).toBe(true);
    expect(store.localListsSignal.value).toEqual([]);
    expect(resolveLists).toBeTypeOf("function");

    // 在目录尚未返回前新建一个本地列表，刷新会把 localListsSignal 更新为 1 条。
    await store.createLocalList("My New List", "Noise");
    expect(store.localListsSignal.value.map((row) => row.id)).toEqual(["loc-1"]);

    // 迟到的旧 lists 目录里 local 仍是空的，绝不能把新建的本地列表覆盖掉。
    resolveLists!({
      enabled: true,
      onlineSubmission: true,
      lists: [sampleList("l1", "Shared One")],
      local: [],
      subscriptions: [],
      locale: "auto",
      resolvedLocale: "en",
    });
    await initialLoad;
    expect(store.listsSignal.value.map((list) => list.id)).toEqual(["l1"]);
    expect(store.localListsSignal.value.map((row) => row.id)).toEqual(["loc-1"]);
  });
});

describe("external URL safety", () => {
  it("rejects non-http(s) URLs in AccountsTab pending evidence links", async () => {
    expect(safeExternalUrl("https://x.com/alice/status/123")).toBe(
      "https://x.com/alice/status/123",
    );
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("data:text/html,hi")).toBeNull();

    setupBackend({
      pending: [
        {
          listId: "l1",
          userId: "100",
          screenName: "evil",
          addedAt: 1,
          evidence: { tweetId: "1", tweetUrl: "javascript:alert(1)" },
        },
        {
          listId: "l1",
          userId: "101",
          screenName: "good",
          addedAt: 2,
          evidence: { tweetId: "2", tweetUrl: "https://x.com/good/status/2" },
        },
      ],
    });
    location.hash = "#accounts";
    const root = mount(<OptionsApp />);
    await flush(5);
    const links = [...root.querySelectorAll<HTMLAnchorElement>("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "https://x.com/good/status/2",
    ]);
  });
});
