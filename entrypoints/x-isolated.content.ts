/**
 * 隔离世界的内容脚本（`document_start`）。
 *
 * 粘合层：把扫描器写在 DOM 属性上的结果接进过滤引擎，把页面上的需求转成后台消息。
 * 所有"要不要做、能不能做"的判断都在后台（包括总开关），这里只负责 DOM。
 */
import { defineContentScript } from "wxt/utils/define-content-script";
import { browser } from "wxt/browser";
import type { ListSummary } from "../contract/types.ts";
import type {
  ContentBootstrapResponse,
  ExtensionMessage,
  ListsResponse,
  LocalListRow,
  MatchByScreenNamesResponse,
  MatchResponse,
  MessageResponse,
  ReasonHistoryResponse,
  SubmitResponse,
} from "../src/core/messaging.ts";
import { sendMessage } from "../src/core/messaging.ts";
import { applyLocale, localeSignal, t } from "../src/i18n.content.ts";
import {
  installBlockMenuInterceptor,
  startBlockOnX,
} from "../src/x/blockmenu.ts";
import { type DialogList, dialogLists } from "../src/x/dialoglists.ts";
import { installFilter } from "../src/x/filter.ts";
import { clearNotice, type NoticeTone, showNotice } from "../src/x/notice.ts";
import { SERVER_URL } from "../src/core/server.ts";
import { closeDialog } from "../src/x/dialog.ts";
import { unsuppressAllPortals } from "../src/x/executor.ts";
import { X_MATCHES } from "../src/x/selectors.ts";

export default defineContentScript({
  matches: X_MATCHES,
  runAt: "document_start",
  main(ctx) {
    let listsCache: ListSummary[] = [];
    let localCache: LocalListRow[] = [];
    let subscribedIds: string[] = [];
    let enabled = false;
    let onlineSubmission = true;
    let listsRevision = 0;
    let configRevision = 0;
    let catalogSignature = "";

    const isContextValid = () => Boolean(browser.runtime?.id);
    const send = <T extends MessageResponse>(
      message: ExtensionMessage,
    ): Promise<T> => {
      if (!isContextValid()) {
        return Promise.reject(new Error("Extension context invalidated"));
      }
      return sendMessage<T>(message);
    };

    const listNames = () =>
      new Map(
        [...localCache, ...listsCache].map((list) => [list.id, list.name]),
      );

    /**
     * 理由弹窗的名单来源：合并已订阅的服务器列表与已启用的本地列表。
     *
     * 筛选规则本身在 `src/x/dialoglists.ts`（纯函数，可脱离浏览器验证）；
     * 判断所需的订阅集合与生效开关都由后台随 `lists` 下发，内容脚本不做业务判断。
     */
    const availableLists = (): DialogList[] =>
      enabled
        ? dialogLists({
          server: listsCache,
          local: localCache,
          subscribed: subscribedIds,
        })
        : [];

    let initialConfig: Promise<unknown> = Promise.resolve();

    const noticeTones = new Map<string, NoticeTone>();

    const filter = installFilter({
      enabled: () => enabled,
      match: async (userIds) => {
        await initialConfig;
        const response = await send<MatchResponse>({
          type: "match",
          userIds,
        });
        return new Map(
          response.matches.map((item) => [item.userId, { lists: item.lists }]),
        );
      },
      matchByScreenNames: async (handles) => {
        await initialConfig;
        const response = await send<MatchByScreenNamesResponse>({
          type: "matchByScreenNames",
          handles,
        });
        return new Map(
          response.matches.map((item) =>
            item.userId !== undefined
              ? [item.handle, { lists: item.lists, userId: item.userId }]
              : [item.handle, { lists: item.lists }]
          ),
        );
      },
      allow: async (userId, screenName) => {
        await send<{ ok: boolean }>({ type: "allow", userId, screenName });
      },
      countHidden: (userIds) => {
        void send<{ ok: boolean }>({
          type: "countHidden",
          userIds: [...userIds],
        }).catch(() => {});
      },
      listName: (listId) => listNames().get(listId) ?? listId,
      blockOnX: (article) => startBlockOnX(article),
      evidenceUrl: ({ userId, screenName, lists }) => {
        const localIds = new Set(localCache.map((list) => list.id));
        if (lists.length === 0 || lists.every((id) => localIds.has(id))) {
          return null;
        }
        const query = screenName ?? userId;
        if (!query) return null;
        return `${SERVER_URL}/search?q=${
          encodeURIComponent(query)
        }&lang=${localeSignal.value}`;
      },
      strings: () => ({
        text: t("card.text", { user: "{user}", lists: "{lists}" }),
        textNoHandle: t("card.textNoHandle", { lists: "{lists}" }),
        show: t("card.show"),
        neverHide: t("card.neverHide"),
        neverHideConfirm: t("card.neverHideConfirm", { user: "{user}" }),
        neverHideConfirmAction: t("card.neverHide"),
        cancel: t("common.cancel"),
        block: t("card.blockOnX"),
        listSeparator: t("card.listSeparator"),
        compact: t("card.compact", { user: "{user}", lists: "{lists}" }),
        compactNoHandle: t("card.compactNoHandle", { lists: "{lists}" }),
        hideAgain: t("card.hideAgain"),
        moreActions: t("card.moreActions"),
        viewEvidence: t("card.viewEvidence"),
      }),
    });

    const interceptor = installBlockMenuInterceptor({
      enabled: () => enabled,
      onlineSubmission: () => onlineSubmission,
      lists: () => availableLists(),
      history: async () =>
        (await send<ReasonHistoryResponse>({ type: "reasonHistory" }))
          .history,
      submit: async (target, listIds, tweet) => {
        const remember = (message: string | null, tone: NoticeTone) => {
          if (message) noticeTones.set(message, tone);
          return message;
        };
        try {
          const response = await send<SubmitResponse>({
            type: "submitBlock",
            userId: target.userId,
            screenName: target.screenName,
            tweetId: tweet.id,
            tweetUrl: tweet.url,
            listIds,
          });
          if (response.error) {
            return remember(
              t("dialog.submitFailed", { error: response.error }),
              "error",
            );
          }
          const messages: string[] = [];
          if (response.localCount > 0) {
            messages.push(t("dialog.savedLocally", { n: response.localCount }));
          }
          // 本地保存和平台回执分别展示；混合选择时不能让本地成功盖过在线失败。
          if (!response.submitted) {
            if (response.pendingCount > 0) {
              messages.push(t("dialog.submitDisabled"));
            }
            const message = messages.join(" ") || null;
            const tone: NoticeTone = response.pendingCount > 0
              ? "warn"
              : response.localCount > 0
              ? "success"
              : "info";
            return remember(message, tone);
          }
          const accepted = response.results.filter((item) =>
            item.status === "accepted"
          ).length;
          const duplicate = response.results.filter((item) =>
            item.status === "duplicate"
          ).length;
          if (accepted > 0) {
            messages.push(t("dialog.submitted", { n: accepted }));
          }
          if (duplicate > 0) messages.push(t("dialog.duplicate"));
          const queued = response.results.find((item) =>
            item.status === "queued"
          );
          if (queued) messages.push(t("dialog.submitQueued"));
          const rejected = response.results.find((item) =>
            item.status === "rejected"
          );
          if (rejected) {
            messages.push(
              t("dialog.submitFailed", { error: rejected.detail ?? "" }),
            );
          }
          const message = messages.join(" ") || null;
          const tone: NoticeTone = rejected
            ? "error"
            : queued
            ? "warn"
            : (accepted > 0 || response.localCount > 0)
            ? "success"
            : "info";
          return remember(message, tone);
        } catch (error) {
          return remember(
            t("dialog.submitFailed", {
              error: error instanceof Error ? error.message : String(error),
            }),
            "error",
          );
        }
      },
      notify: (_userId, message) => {
        const tone = noticeTones.get(message) ?? "error";
        noticeTones.delete(message);
        showNotice(message, tone);
      },
    });

    const refreshConfig = async () => {
      const revision = ++configRevision;
      const response = await send<ContentBootstrapResponse>({
        type: "contentBootstrap",
      });
      if (revision !== configRevision) return;
      applyLocale(response.locale);
      enabled = response.enabled;
      onlineSubmission = response.onlineSubmission;
      subscribedIds = response.subscriptions;
      localCache = response.local;
      filter.setEnabled(enabled);
      if (!enabled) closeDialog();
    };

    const refreshLists = async (): Promise<boolean> => {
      const revision = ++listsRevision;
      const previousSignature = catalogSignature;
      try {
        await refreshConfig();
        const response = await send<ListsResponse>({ type: "lists" });
        if (revision !== listsRevision) return false;
        // 先确定语言和名单名称，再允许首批卡片渲染，避免混用语言或显示列表 ID。
        applyLocale(response.locale);
        listsCache = response.lists;
        localCache = response.local ?? [];
        subscribedIds = response.subscriptions;
        onlineSubmission = response.onlineSubmission;
        enabled = response.enabled;
        filter.setEnabled(enabled);
        if (!enabled) closeDialog();
        const signature = JSON.stringify([
          enabled,
          response.resolvedLocale,
          subscribedIds,
          localCache.map((l) => [l.id, l.name, l.enabled]),
          listsCache.map((l) => [l.id, l.name]),
        ]);
        catalogSignature = signature;
        return previousSignature !== signature;
      } catch {
        // 后台尚未就绪时会失败，稍后重试即可。
        return false;
      }
    };

    initialConfig = refreshConfig().catch(() => undefined);
    const initialLists = refreshLists();
    void initialLists.then((changed) => {
      if (changed) filter.refresh();
    }).catch(() => {});
    const listTimer = setInterval(() => {
      if (!enabled || document.hidden) return;
      void refreshLists().then((changed) => {
        if (changed) filter.refresh();
      }).catch(() => {});
    }, 15 * 60_000);

    const onMessage: Parameters<
      typeof browser.runtime.onMessage.addListener
    >[0] = (
      message,
      _sender,
      sendResponse,
    ) => {
      const data = message as { type?: string; clear?: boolean } | null;
      const type = data?.type;
      // 后台在订阅、语言、本地覆盖或同步结果变化时都会发这一条，统一重算即可。
      if (type === "refresh") {
        const clear = Boolean(data?.clear);
        void refreshLists().then(() => filter.refresh({ clear })).catch(() =>
          filter.refresh({ clear })
        );
        return undefined;
      }
      if (type === "xlearDiagnose") {
        sendResponse(runDiagnostics());
        return true;
      }
      return undefined;
    };
    browser.runtime.onMessage.addListener(onMessage);
    ctx.onInvalidated(() => {
      closeDialog();
      clearNotice();
      unsuppressAllPortals();
      window.dispatchEvent(new Event("xlear:scanner:destroy"));
      clearInterval(listTimer);
      filter.destroy();
      interceptor.destroy();
      browser.runtime.onMessage.removeListener(onMessage);
    });

    function formatStrategies(strategies: Record<string, number>): string {
      const entries = Object.entries(strategies);
      if (entries.length === 0) return t("diag.probeNone");
      return entries.map(([name, count]) => `${name}:${count}`).join(", ");
    }

    /**
     * 运行时诊断：四语言文案只来自 `diag.*` 字典键，汇报真实过滤与拦截状态。
     */
    function runDiagnostics() {
      const stats = filter.telemetry();
      const flow = interceptor.telemetry();
      const percent = (part: number, total: number) =>
        total > 0 ? Math.round((part / total) * 100) : 0;
      return {
        url: location.href,
        checks: [
          {
            name: t("diag.posts"),
            ok: stats.totalPosts > 0,
            detail: stats.totalPosts > 0
              ? t("diag.postsDetail", { count: stats.totalPosts })
              : t("diag.extractionNone"),
          },
          {
            name: t("diag.extraction"),
            ok: stats.totalPosts === 0
              ? true
              : (stats.userIdCount + stats.fallbackCount) > 0,
            detail: stats.totalPosts === 0
              ? t("diag.extractionNone")
              : t("diag.extractionDetail", {
                userPct: percent(stats.userIdCount, stats.totalPosts),
                userOk: stats.userIdCount,
                total: stats.totalPosts,
                tweetPct: percent(stats.tweetIdCount, stats.totalPosts),
                fallback: stats.fallbackCount,
                strategies: formatStrategies(stats.strategies),
              }),
          },
          {
            name: t("diag.antiFlash"),
            ok: stats.antiFlash !== "tripped",
            detail: stats.antiFlash === "paused"
              ? t("diag.antiFlashPaused")
              : stats.antiFlash === "tripped"
              ? t("diag.antiFlashTripped")
              : t("diag.antiFlashOk", { releases: stats.watchdogReleases }),
          },
          {
            name: t("diag.caret"),
            ok: stats.totalPosts === 0 ? true : stats.caretsFound > 0,
            detail: stats.totalPosts === 0
              ? t("diag.extractionNone")
              : t("diag.caretDetail", {
                found: stats.caretsFound,
                total: stats.totalPosts,
              }),
          },
          {
            name: t("diag.matched"),
            ok: true,
            detail: t("diag.matchedDetail", {
              accounts: stats.matchedAccounts,
              hidden: stats.hiddenPosts,
            }),
          },
          {
            name: t("diag.blockFlow"),
            ok: true,
            detail: t("diag.blockFlowDetail", {
              state: flow.state,
              last: flow.lastProbe || t("diag.probeNone"),
            }),
          },
        ],
      };
    }
  },
});
