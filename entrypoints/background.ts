/**
 * 后台（service worker / event page）的 WXT 薄入口。
 *
 * 真正的安全网关、消息路由与生命周期逻辑在 `src/core/background-handler.ts`，
 * 这里只负责同步注册浏览器事件监听器。
 */
import { defineBackground } from "wxt/utils/define-background";
import { browser } from "wxt/browser";
import {
  bootBackground,
  handleBackgroundMessage,
  OUTBOX_ALARM,
  runOutboxFlush,
  runSync,
  scheduleAlarms,
  SYNC_ALARM,
} from "../src/core/background-handler.ts";

export default defineBackground(() => {
  console.log("[xlear] 后台已启动");

  browser.runtime.onInstalled.addListener((details) => {
    void scheduleAlarms();
    if (details.reason === "install") {
      void browser.tabs.create({ url: "/onboarding.html" });
    }
  });
  browser.runtime.onStartup.addListener(() => void scheduleAlarms());

  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === SYNC_ALARM) {
      void runSync().catch((error) => console.warn("[xlear] 定时同步失败", error));
    }
    if (alarm.name === OUTBOX_ALARM) {
      void runOutboxFlush();
    }
  });

  browser.runtime.onMessage.addListener(
    (message: unknown, sender, sendResponse) => {
      void handleBackgroundMessage(message, sender)
        .then((response) => sendResponse(response))
        .catch((error) => {
          console.warn("[xlear] 消息处理失败", error);
          sendResponse({
            error: error instanceof Error ? error.message : String(error),
          });
        });
      return true; // 异步响应
    },
  );

  void bootBackground();
});
