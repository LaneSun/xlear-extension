import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CONFIG,
  normalizeConfig,
} from "../src/core/settings.ts";
import { applyLocale, localeSignal, resolveLocale } from "../src/core/locale.ts";
import {
  bumpHidden,
  loadAccountKey,
  loadConfig,
  loadState,
  loadWebdavEtag,
  mutateConfig,
  mutateState,
  patchConfig,
  saveWebdavEtag,
  todayKey,
} from "../src/core/config.ts";
import { withLock, withLocks, withMaintenanceLock } from "../src/core/locks.ts";
import {
  hasRequiredOrigins,
  removeHostPermission,
  requestHostPermission,
  requestRequiredOrigins,
  requestServerPermission,
  REQUIRED_ORIGINS,
} from "../src/core/permissions.ts";
import { SERVER_ORIGIN_PATTERN } from "../src/core/server.ts";
import { X_MATCHES } from "../src/x/selectors.ts";
import {
  getPermissionCalls,
  getStored,
  grantOrigins,
  resetBrowserMock,
  setMockUiLanguage,
  setPermissionContainsResult,
  setPermissionResult,
  setStored,
} from "./setup.ts";

beforeEach(() => {
  resetBrowserMock();
  localeSignal.value = "en";
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("settings.normalizeConfig", () => {
  it("默认配置与空输入完整且 webdav 不再包含已废弃的 enabled", () => {
    expect(DEFAULT_CONFIG).toEqual({
      subscriptions: [],
      localLists: [],
      enabled: true,
      onlineSubmission: true,
      locale: "auto",
      webdav: { url: "", username: "", password: "", passphrase: "" },
    });
    expect(normalizeConfig(undefined)).toEqual(DEFAULT_CONFIG);
    expect(normalizeConfig(null)).toEqual(DEFAULT_CONFIG);
    expect(Object.hasOwn(DEFAULT_CONFIG.webdav, "enabled")).toBe(false);
  });

  it("严格校验 locale、布尔值与 subscriptions", () => {
    const config = normalizeConfig({
      locale: "fr",
      enabled: "yes",
      onlineSubmission: 0,
      subscriptions: ["a", "a", "", 42, null, "local-list"],
      localLists: [{
        id: "local-list",
        name: "Local",
        reason: "Reason",
        enabled: false,
        createdAt: 10,
      }],
      webdav: { enabled: true, url: "https://dav.example.com/" },
    });
    expect(config.locale).toBe("auto");
    expect(config.enabled).toBe(true);
    expect(config.onlineSubmission).toBe(true);
    expect(config.subscriptions).toEqual(["a"]);
    expect(config.localLists).toHaveLength(1);
    expect(config.localLists[0]).toEqual({
      id: "local-list",
      name: "Local",
      reason: "Reason",
      enabled: false,
      createdAt: 10,
    });
  });

  it("接受全部受支持 locale 与合法的 false 布尔值", () => {
    for (const locale of ["auto", "en", "zh", "ja", "ru"] as const) {
      expect(normalizeConfig({ locale }).locale).toBe(locale);
    }
    const config = normalizeConfig({ enabled: false, onlineSubmission: false });
    expect(config.enabled).toBe(false);
    expect(config.onlineSubmission).toBe(false);
  });

  it("webdav 只保留字符串字段，剥离旧 enabled 与未知键", () => {
    const config = normalizeConfig({
      webdav: {
        enabled: true,
        url: 123,
        username: "alice",
        password: null,
        passphrase: "pw",
        extra: "gone",
      },
    });
    expect(config.webdav).toEqual({
      url: "",
      username: "alice",
      password: "",
      passphrase: "pw",
    });
    expect(Object.keys(config.webdav).sort()).toEqual([
      "passphrase",
      "password",
      "url",
      "username",
    ]);
  });

  it("localLists 容忍无效条目并为旧记录补 enabled=true", () => {
    const config = normalizeConfig({
      localLists: [
        null,
        { id: "", name: "n", reason: "r" },
        { id: "old", name: "Old", reason: "Because", createdAt: 5 },
      ],
    });
    expect(config.localLists).toEqual([
      {
        id: "old",
        name: "Old",
        reason: "Because",
        enabled: true,
        createdAt: 5,
      },
    ]);
  });
});

describe("locale", () => {
  it("resolveLocale 在 auto 时读取浏览器语言并回退英文", () => {
    setMockUiLanguage("zh-CN");
    expect(resolveLocale("auto")).toBe("zh");
    setMockUiLanguage("ja-JP");
    expect(resolveLocale("auto")).toBe("ja");
    setMockUiLanguage("de-DE");
    expect(resolveLocale("auto")).toBe("en");
    expect(resolveLocale("ru")).toBe("ru");
  });

  it("applyLocale 更新全局 signal 并返回解析结果", () => {
    setMockUiLanguage("ru-RU");
    expect(applyLocale("auto")).toBe("ru");
    expect(localeSignal.value).toBe("ru");
    expect(applyLocale("ja")).toBe("ja");
    expect(localeSignal.value).toBe("ja");
  });
});

describe("config storage and locks", () => {
  it("patch/mutate 配置串行且不丢并发修改", async () => {
    await Promise.all(
      [0, 1, 2, 3, 4].map((index) =>
        mutateConfig((current) => ({
          subscriptions: [...current.subscriptions, `list-${index}`],
        }))
      ),
    );
    const config = await loadConfig();
    expect(config.subscriptions).toEqual([
      "list-0",
      "list-1",
      "list-2",
      "list-3",
      "list-4",
    ]);
    const patched = await patchConfig({ locale: "zh" });
    expect(patched.locale).toBe("zh");
    expect((await loadConfig()).locale).toBe("zh");
  });

  it("mutateState 串行写运行期状态", async () => {
    await Promise.all(
      [1, 2, 3].map((index) =>
        mutateState((state) => ({
          staleMisses: { ...state.staleMisses, [`k${index}`]: index },
        }))
      ),
    );
    const state = await loadState();
    expect(state.staleMisses).toEqual({ k1: 1, k2: 2, k3: 3 });
    expect(state.reasonHistory).toEqual({ lastUsed: {}, lastSelection: [] });
  });

  it("账号密钥与 WebDAV ETag 读写", async () => {
    expect(await loadAccountKey()).toBeNull();
    await setStored("accountKey", "abc");
    expect(await loadAccountKey()).toBe("abc");
    expect(await loadWebdavEtag()).toBeNull();
    await saveWebdavEtag("etag-1");
    expect(await loadWebdavEtag()).toBe("etag-1");
    expect(getStored("webdavEtag")).toBe("etag-1");
    await saveWebdavEtag(null);
    expect(await loadWebdavEtag()).toBeNull();
    expect(getStored("webdavEtag")).toBeUndefined();
  });

  it("bumpHidden 按天去重并保留今天计数", async () => {
    await bumpHidden(["u1", "u2"]);
    await bumpHidden(["u2", "u3"]);
    const state = await loadState();
    expect(state.counters).toEqual({
      day: todayKey(),
      hiddenAccounts: ["u1", "u2", "u3"],
    });
  });

  it("withLock 失败不会毒化后续队列", async () => {
    const order: string[] = [];
    const first = withLock("xlear:sync", async () => {
      order.push("first");
      await Promise.resolve();
      throw new Error("boom");
    });
    const second = withLock("xlear:sync", async () => {
      order.push("second");
      return 42;
    });
    await expect(first).rejects.toThrow("boom");
    await expect(second).resolves.toBe(42);
    expect(order).toEqual(["first", "second"]);
  });

  it("withLocks 去重并按固定顺序申请，Web Locks 存在时走 request", async () => {
    const requested: string[] = [];
    vi.stubGlobal("navigator", {
      locks: {
        request: async <T>(name: string, callback: () => Promise<T>) => {
          requested.push(name);
          return await callback();
        },
      },
    });
    const value = await withLocks(
      ["xlear:state", "xlear:sync", "xlear:state", "xlear:config"],
      async () => "ok",
    );
    expect(value).toBe("ok");
    expect(requested).toEqual(["xlear:sync", "xlear:config", "xlear:state"]);

    requested.length = 0;
    await withMaintenanceLock(async () => {});
    expect(requested).toEqual([
      "xlear:sync",
      "xlear:outbox",
      "xlear:config",
      "xlear:state",
    ]);
  });

  it("withLocks 在无 Web Locks 时也能串行执行", async () => {
    vi.stubGlobal("navigator", {});
    const order: number[] = [];
    await Promise.all([
      withLocks(["xlear:config", "xlear:sync"], async () => {
        order.push(1);
        await Promise.resolve();
        order.push(2);
      }),
      withLock("xlear:sync", async () => {
        order.push(3);
      }),
    ]);
    expect(order).toEqual([1, 2, 3]);
  });
});

describe("permissions", () => {
  it("REQUIRED_ORIGINS 包含服务端与所有 X 域名", () => {
    expect(REQUIRED_ORIGINS).toEqual([SERVER_ORIGIN_PATTERN, ...X_MATCHES]);
    expect(REQUIRED_ORIGINS).toContain("https://x.com/*");
    expect(REQUIRED_ORIGINS).toContain("https://mobile.twitter.com/*");
  });

  it("检查、申请与撤销权限", async () => {
    setPermissionContainsResult(false);
    expect(await hasRequiredOrigins()).toBe(false);
    grantOrigins(REQUIRED_ORIGINS);
    setPermissionContainsResult(true);
    expect(await hasRequiredOrigins()).toBe(true);

    resetBrowserMock();
    setPermissionResult(false);
    expect(await requestServerPermission()).toBe(false);
    setPermissionResult(true);
    expect(await requestServerPermission()).toBe(true);
    expect(await requestRequiredOrigins()).toBe(true);
    const calls = getPermissionCalls();
    expect(calls[0]).toEqual({
      type: "request",
      origins: [SERVER_ORIGIN_PATTERN],
    });
    expect(calls[2]).toEqual({
      type: "request",
      origins: REQUIRED_ORIGINS,
    });
  });

  it("按用户地址生成/撤销 host 权限，非法地址直接拒绝且不调用浏览器", async () => {
    expect(await requestHostPermission("https://dav.example.com/path")).toBe(
      true,
    );
    expect(getPermissionCalls().at(-1)).toEqual({
      type: "request",
      origins: ["https://dav.example.com/*"],
    });
    expect(await removeHostPermission("http://dav.example.com:8080/x")).toBe(
      true,
    );
    expect(getPermissionCalls().at(-1)).toEqual({
      type: "remove",
      origins: ["http://dav.example.com:8080/*"],
    });
    const before = getPermissionCalls().length;
    expect(await requestHostPermission("not a url")).toBe(false);
    expect(await requestHostPermission("ftp://example.com")).toBe(false);
    expect(await removeHostPermission("")).toBe(false);
    expect(getPermissionCalls().length).toBe(before);
  });
});
