/** 工具栏弹窗：固定 340px 宽，显示过滤状态、今日统计与快捷操作。 */
import { useEffect } from "preact/hooks";
import { browser } from "wxt/browser";
import {
  CircleAlert,
  CloudOff,
  EyeOff,
  Layers,
  ListChecks,
  RefreshCw,
  Settings,
} from "lucide-preact";
import { requestServerPermission } from "../core/permissions.ts";
import { SERVER_URL } from "../core/server.ts";
import {
  formatRelativeTime,
  localeSignal,
  t,
} from "../i18n.ts";
import {
  Banner,
  Card,
  Chip,
  Icon,
  Logo,
  Row,
  Spinner,
  Switch,
  ToastHost,
} from "./components.tsx";
import {
  configSignal,
  dismissToast,
  flushingOutboxSignal,
  flushOutbox,
  loadPopup,
  setMasterEnabled,
  showToast,
  statusSignal,
  syncNow,
  syncingSignal,
  toastSignal,
  togglingMasterSignal,
} from "./store.ts";

export function PopupApp() {
  useEffect(() => {
    void loadPopup();
  }, []);

  // 读语言信号，切换语言时整页重渲染。
  const locale = localeSignal.value;
  const config = configSignal.value;
  const status = statusSignal.value;
  const syncing = syncingSignal.value;
  const togglingMaster = togglingMasterSignal.value;
  const flushingOutbox = flushingOutboxSignal.value;
  const toast = toastSignal.value;

  if (!status || !config) {
    return (
      <div class="xl-popup">
        <div class="xl-popup-head">
          <span class="xl-brand">
            <Logo size={20} />
            Xlear
          </span>
        </div>
        <Spinner label={t("common.loading")} />
        <ToastHost toast={toast} onDismiss={dismissToast} />
      </div>
    );
  }

  function handleSyncClick(): void {
    // Firefox 要求 permissions.request 位于用户手势的同步路径上：必须先发出去再 await。
    const granted = requestServerPermission();
    void (async () => {
      if (!(await granted)) {
        showToast(t("ext.needPermission"), "error");
        return;
      }
      await syncNow();
    })();
  }

  return (
    <div class="xl-popup">
      <div class="xl-popup-head">
        <span class="xl-brand">
          <Logo size={20} />
          Xlear
        </span>
        <Switch
          checked={status.enabled}
          disabled={togglingMaster}
          label={t("ext.masterSwitch")}
          onChange={(value) => void setMasterEnabled(value)}
        />
      </div>

      {status.accountBanned && (
        <Banner tone="warn">{t("ext.accountBannedHint")}</Banner>
      )}
      {status.lastSyncError && (
        <Banner tone="error">
          {t("ext.syncError", { error: status.lastSyncError })}
        </Banner>
      )}

      {status.activeListCount === 0 && (
        <Card>
          <p class="xl-body-text">{t("ext.noListsHint")}</p>
          <button
            type="button"
            class="xl-btn xl-btn-primary"
            onClick={() => void browser.runtime.openOptionsPage()}
          >
            {t("ext.chooseLists")}
          </button>
        </Card>
      )}

      <Card>
        {!status.onlineSubmission && (
          <Row label={t("ext.onlineSubmission")} icon={CloudOff}>
            <Chip>{t("common.disabled")}</Chip>
          </Row>
        )}
        <Row label={t("ext.activeLists")} icon={Layers}>
          <strong>{status.activeListCount.toLocaleString()}</strong>
        </Row>
        <Row label={t("ext.syncedAccounts")} icon={ListChecks}>
          <strong>{status.entries.toLocaleString()}</strong>
        </Row>
        <Row label={t("ext.hiddenToday")} icon={EyeOff}>
          <strong>
            {status.counters.hiddenAccounts.length.toLocaleString()}
          </strong>
        </Row>
        <Row label={t("ext.lastSync")}>
          <span class="xl-muted">{formatRelativeTime(status.lastSyncAt)}</span>
        </Row>
        {status.outbox > 0 && (
          <Row label={t("ext.outbox")} icon={CircleAlert}>
            <Chip tone="danger">{status.outbox}</Chip>
            <button
              type="button"
              class="xl-btn xl-btn-ghost xl-btn-sm"
              disabled={flushingOutbox}
              onClick={() => void flushOutbox()}
            >
              {flushingOutbox ? t("ext.retrying") : t("ext.retryNow")}
            </button>
          </Row>
        )}
      </Card>

      <div class="xl-popup-actions">
        <button
          type="button"
          class="xl-btn xl-btn-primary"
          disabled={syncing}
          onClick={handleSyncClick}
        >
          <Icon icon={RefreshCw} size={15} />
          {syncing ? t("ext.syncing") : t("ext.syncNow")}
        </button>
        <button
          type="button"
          class="xl-btn xl-btn-ghost"
          onClick={() => void browser.runtime.openOptionsPage()}
        >
          <Icon icon={Settings} size={15} />
          {t("ext.options")}
        </button>
      </div>

      <div class="xl-popup-footer">
        <a
          href={`${SERVER_URL}/status?lang=${locale}`}
          target="_blank"
          rel="noreferrer"
        >
          {t("ext.transparency")}
        </a>
        <a
          href={`${SERVER_URL}/search?lang=${locale}`}
          target="_blank"
          rel="noreferrer"
        >
          {t("ext.lookup")}
        </a>
      </div>

      <ToastHost toast={toast} onDismiss={dismissToast} />
    </div>
  );
}
