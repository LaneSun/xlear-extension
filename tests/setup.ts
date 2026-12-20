import "fake-indexeddb/auto";

interface StorageGetKeys {
  (key: string): Promise<Record<string, unknown>>;
  (keys: string[] | Record<string, unknown> | null | undefined): Promise<
    Record<string, unknown>
  >;
}

interface PermissionCall {
  type: "request" | "remove" | "contains";
  origins: string[];
}

interface SentTabMessage {
  tabId: number;
  message: unknown;
}

interface AlarmCreateCall {
  name: string;
  info?: Record<string, unknown>;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

const storageData = new Map<string, unknown>();
const alarms = new Map<string, { name: string; [key: string]: unknown }>();
const grantedOrigins = new Set<string>();
const permissionCalls: PermissionCall[] = [];
const sentTabMessages: SentTabMessage[] = [];
const alarmCreateCalls: AlarmCreateCall[] = [];
let uiLanguage = "en-US";
let permissionResult = true;
let permissionContainsResult = true;
let mockRuntimeBase = "chrome-extension://test-ext-id/";
let mockTabs: unknown[] = [];
let tabMessageHandler: (
  tabId: number,
  message: unknown,
) => unknown | Promise<unknown> = () => undefined;
let runtimeMessageHandler: (
  message: unknown,
) => unknown | Promise<unknown> = () => undefined;
const openOptionsCalls: number[] = [];

const storageLocal = {
  get: (async (keys?: string | string[] | Record<string, unknown> | null) => {
    const out: Record<string, unknown> = {};
    if (keys === null || keys === undefined) {
      for (const [key, value] of storageData) out[key] = clone(value);
      return out;
    }
    if (typeof keys === "string") {
      if (storageData.has(keys)) out[keys] = clone(storageData.get(keys));
      return out;
    }
    if (Array.isArray(keys)) {
      for (const key of keys) {
        if (storageData.has(key)) out[key] = clone(storageData.get(key));
      }
      return out;
    }
    for (const [key, fallback] of Object.entries(keys)) {
      out[key] = storageData.has(key)
        ? clone(storageData.get(key))
        : clone(fallback);
    }
    return out;
  }) as StorageGetKeys,
  async set(items: Record<string, unknown>): Promise<void> {
    for (const [key, value] of Object.entries(items)) {
      storageData.set(key, clone(value));
    }
  },
  async remove(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) storageData.delete(key);
  },
  async clear(): Promise<void> {
    storageData.clear();
  },
};

export const browser = {
  storage: { local: storageLocal },
  i18n: {
    getUILanguage: () => uiLanguage,
  },
  permissions: {
    async contains({ origins }: { origins: string[] }): Promise<boolean> {
      permissionCalls.push({ type: "contains", origins: [...origins] });
      if (!permissionContainsResult) return false;
      return origins.every((origin) => grantedOrigins.has(origin));
    },
    async request({ origins }: { origins: string[] }): Promise<boolean> {
      permissionCalls.push({ type: "request", origins: [...origins] });
      if (!permissionResult) return false;
      for (const origin of origins) grantedOrigins.add(origin);
      return true;
    },
    async remove({ origins }: { origins: string[] }): Promise<boolean> {
      permissionCalls.push({ type: "remove", origins: [...origins] });
      for (const origin of origins) grantedOrigins.delete(origin);
      return true;
    },
  },
  alarms: {
    async create(name: string, info?: { [key: string]: unknown }): Promise<void> {
      alarms.set(name, { name, ...(info ?? {}) });
      alarmCreateCalls.push({
        name,
        ...(info === undefined ? {} : { info: clone(info) }),
      });
    },
    async get(name: string) {
      return alarms.get(name);
    },
    async clear(name: string): Promise<boolean> {
      return alarms.delete(name);
    },
    onAlarm: { addListener: (_listener: unknown) => {} },
  },
  runtime: {
    id: "test-ext-id",
    getURL(path = ""): string {
      return `${mockRuntimeBase}${String(path).replace(/^\/+/, "")}`;
    },
    onMessage: { addListener: (_listener: unknown) => {} },
    onInstalled: { addListener: (_listener: unknown) => {} },
    onStartup: { addListener: (_listener: unknown) => {} },
    async sendMessage(message: unknown): Promise<unknown> {
      return await runtimeMessageHandler(message);
    },
    async openOptionsPage(): Promise<void> {
      openOptionsCalls.push(Date.now());
    },
  },
  tabs: {
    async query(): Promise<unknown[]> {
      return mockTabs.map((tab) => clone(tab));
    },
    async sendMessage(tabId: number, message: unknown): Promise<unknown> {
      sentTabMessages.push({ tabId, message: clone(message) });
      return await tabMessageHandler(tabId, message);
    },
    async create(): Promise<unknown> {
      return {};
    },
  },
};

export function resetBrowserMock(): void {
  storageData.clear();
  alarms.clear();
  grantedOrigins.clear();
  permissionCalls.length = 0;
  sentTabMessages.length = 0;
  alarmCreateCalls.length = 0;
  uiLanguage = "en-US";
  permissionResult = true;
  permissionContainsResult = true;
  mockRuntimeBase = "chrome-extension://test-ext-id/";
  mockTabs = [];
  tabMessageHandler = () => undefined;
  runtimeMessageHandler = () => undefined;
  openOptionsCalls.length = 0;
}

export function setMockUiLanguage(language: string): void {
  uiLanguage = language;
}

export function getStored(key: string): unknown {
  return storageData.has(key) ? clone(storageData.get(key)) : undefined;
}

export function setStored(key: string, value: unknown): void {
  storageData.set(key, clone(value));
}

export function setPermissionResult(value: boolean): void {
  permissionResult = value;
}

export function setPermissionContainsResult(value: boolean): void {
  permissionContainsResult = value;
}

export function getPermissionCalls(): PermissionCall[] {
  return permissionCalls.map((call) => ({
    type: call.type,
    origins: [...call.origins],
  }));
}

export function grantOrigins(origins: readonly string[]): void {
  for (const origin of origins) grantedOrigins.add(origin);
}

export function getGrantedOrigins(): string[] {
  return [...grantedOrigins];
}

export function setMockRuntimeBase(base: string): void {
  mockRuntimeBase = base.endsWith("/") ? base : `${base}/`;
}

export function setMockTabs(tabs: readonly unknown[]): void {
  mockTabs = tabs.map((tab) => clone(tab));
}

export function setMockTabMessageHandler(
  fn: (tabId: number, message: unknown) => unknown | Promise<unknown>,
): void {
  tabMessageHandler = fn;
}

export function setMockRuntimeMessageHandler(
  fn: (message: unknown) => unknown | Promise<unknown>,
): void {
  runtimeMessageHandler = fn;
}

export function getOpenOptionsCalls(): number[] {
  return [...openOptionsCalls];
}

export function getSentTabMessages(): SentTabMessage[] {
  return sentTabMessages.map((entry) => ({
    tabId: entry.tabId,
    message: clone(entry.message),
  }));
}

export function getAlarmCreateCalls(): AlarmCreateCall[] {
  return alarmCreateCalls.map((call) => clone(call));
}
