/** 常规、本地备份与 WebDAV 同步。 */
import { useEffect, useState } from "preact/hooks";
import {
  CloudUpload,
  Download,
  Eye,
  EyeOff,
  SlidersHorizontal,
  Upload,
} from "lucide-preact";
import { sendMessage } from "../../core/messaging.ts";
import type { WebdavResultResponse } from "../../core/messaging.ts";
import { requestHostPermission } from "../../core/permissions.ts";
import type { ExtensionConfig, LocaleSetting } from "../../core/settings.ts";
import { localeSignal, t } from "../../i18n.ts";
import {
  Banner,
  Card,
  ConfirmModal,
  Field,
  Icon,
  Row,
  Switch,
} from "../components.tsx";
import {
  configSignal,
  loadOptions,
  patchConfig,
  showToast,
  statusSignal,
  workingSignal,
} from "../store.ts";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toastError(error: unknown): void {
  showToast(
    t("common.networkError", { message: errorText(error) }),
    "error",
  );
}

type KeyConflict =
  | { source: "webdav" }
  | { source: "backup"; content: string };

export function GeneralBackupTab() {
  void localeSignal.value;
  const config = configSignal.value;
  const status = statusSignal.value;
  const working = workingSignal.value;

  const [passphrase, setPassphrase] = useState("");
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [transferBusy, setTransferBusy] = useState(false);

  const emptyWebdav: ExtensionConfig["webdav"] = {
    url: "",
    username: "",
    password: "",
    passphrase: "",
  };
  const [draft, setDraft] = useState<ExtensionConfig["webdav"]>(() => ({
    ...(config?.webdav ?? emptyWebdav),
  }));
  const [dirty, setDirty] = useState(false);
  const [showWebdavPassword, setShowWebdavPassword] = useState(false);
  const [showWebdavPassphrase, setShowWebdavPassphrase] = useState(false);
  const [webdavBusy, setWebdavBusy] = useState(false);
  const [pushConflict, setPushConflict] = useState<string | null>(null);
  const [keyConflict, setKeyConflict] = useState<KeyConflict | null>(null);

  const savedWebdav = config?.webdav;
  useEffect(() => {
    // 只有用户没在改草稿时才跟随后台刷新；正在输入的内容绝不被覆盖。
    if (!dirty && savedWebdav) setDraft({ ...savedWebdav });
  }, [savedWebdav, dirty]);

  if (!config) return null;

  function updateDraft(patch: Partial<ExtensionConfig["webdav"]>): void {
    setDraft((current) => ({ ...current, ...patch }));
    setDirty(true);
  }

  async function handleExport(): Promise<void> {
    setTransferBusy(true);
    try {
      const { content } = await sendMessage<{ content: string }>({
        type: "exportBackup",
        passphrase,
      });
      const blob = new Blob([content], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `xlear-backup-${
        new Date().toISOString().slice(0, 10)
      }.json`;
      anchor.click();
      URL.revokeObjectURL(url);
      showToast(t("options.transfer.exported"), "success");
    } catch (error) {
      toastError(error);
    } finally {
      setTransferBusy(false);
    }
  }

  async function importContent(
    content: string,
    accountKeyPolicy?: "keepLocal" | "useBackup",
  ): Promise<void> {
    setTransferBusy(true);
    try {
      const result = await sendMessage<WebdavResultResponse>({
        type: "importBackup",
        content,
        passphrase,
        ...(accountKeyPolicy ? { accountKeyPolicy } : {}),
      });
      if (!result.ok) {
        showToast(result.message, "error");
        return;
      }
      await loadOptions();
      if (result.accountKeyConflict && accountKeyPolicy !== "useBackup") {
        showToast(result.message || t("options.transfer.import"), "success");
        setKeyConflict({ source: "backup", content });
        return;
      }
      showToast(result.message || t("options.transfer.import"), "success");
    } catch (error) {
      toastError(error);
    } finally {
      setTransferBusy(false);
    }
  }

  async function handleFileChange(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      await importContent(content);
    } catch (error) {
      toastError(error);
    } finally {
      input.value = "";
    }
  }

  async function syncWebdav(
    direction: "push" | "pull",
    options?: {
      force?: boolean;
      accountKeyPolicy?: "keepLocal" | "useBackup";
    },
  ): Promise<void> {
    const result = await sendMessage<WebdavResultResponse>({
      type: "webdavSync",
      direction,
      ...(options?.force ? { force: true } : {}),
      ...(options?.accountKeyPolicy
        ? { accountKeyPolicy: options.accountKeyPolicy }
        : {}),
    });
    if (result.conflict && direction === "push" && !options?.force) {
      setPushConflict(result.message);
      return;
    }
    if (!result.ok) {
      showToast(result.message, "error");
      return;
    }
    if (direction === "pull") await loadOptions();
    if (
      result.accountKeyConflict && direction === "pull" &&
      options?.accountKeyPolicy !== "useBackup"
    ) {
      showToast(result.message, "success");
      setKeyConflict({ source: "webdav" });
      return;
    }
    showToast(result.message || t("options.webdav.saved"), "success");
  }

  function startWebdav(action: "test" | "push" | "pull"): void {
    // 权限申请必须在点击的同步路径上先发起（Firefox 手势要求）。
    const permission = requestHostPermission(draft.url);
    const currentUrl = draft.url;
    const currentDraft = { ...draft };
    void (async () => {
      if (
        currentUrl.trim().length > 0 && !(await permission)
      ) {
        showToast(
          t("options.webdav.noPermission", { url: currentUrl }),
          "error",
        );
        return;
      }
      setWebdavBusy(true);
      try {
        const saved = await patchConfig({ webdav: currentDraft });
        if (!saved) return;
        setDirty(false);
        if (action === "test") {
          const result = await sendMessage<WebdavResultResponse>({
            type: "webdavTest",
          });
          if (!result.ok) {
            showToast(result.message, "error");
            return;
          }
          showToast(t("ext.webdav.connected"), "success");
          return;
        }
        await syncWebdav(action);
      } catch (error) {
        toastError(error);
      } finally {
        setWebdavBusy(false);
      }
    })();
  }

  async function forceOverwrite(): Promise<void> {
    const message = pushConflict;
    setPushConflict(null);
    if (!message) return;
    setWebdavBusy(true);
    try {
      await syncWebdav("push", { force: true });
    } catch (error) {
      toastError(error);
    } finally {
      setWebdavBusy(false);
    }
  }

  async function useBackupKey(): Promise<void> {
    const conflict = keyConflict;
    setKeyConflict(null);
    if (!conflict) return;
    setWebdavBusy(true);
    setTransferBusy(true);
    try {
      if (conflict.source === "webdav") {
        await syncWebdav("pull", { accountKeyPolicy: "useBackup" });
      } else {
        const result = await sendMessage<WebdavResultResponse>({
          type: "importBackup",
          content: conflict.content,
          passphrase,
          accountKeyPolicy: "useBackup",
        });
        if (!result.ok) {
          showToast(result.message, "error");
          return;
        }
        await loadOptions();
        showToast(
          result.message || t("options.transfer.import"),
          "success",
        );
      }
    } catch (error) {
      toastError(error);
    } finally {
      setWebdavBusy(false);
      setTransferBusy(false);
    }
  }

  return (
    <>
      <Card>
        {status?.accountBanned && (
          <Banner tone="warn">{t("ext.accountBannedHint")}</Banner>
        )}
        <Field label={t("common.language")}>
          <select
            class="xl-select"
            value={config.locale}
            onChange={(event) => {
              const locale = (event.target as HTMLSelectElement)
                .value as LocaleSetting;
              void patchConfig({ locale });
            }}
          >
            <option value="auto">{t("options.lang.auto")}</option>
            <option value="en">English</option>
            <option value="zh">中文</option>
            <option value="ja">日本語</option>
            <option value="ru">Русский</option>
          </select>
        </Field>
        <Row label={t("options.online.title")} icon={CloudUpload}>
          <Switch
            checked={config.onlineSubmission}
            disabled={working}
            label={t("options.online.title")}
            onChange={(value) =>
              void patchConfig({ onlineSubmission: value })}
          />
        </Row>
        {!config.onlineSubmission && (
          <Banner tone="warn">{t("options.online.note")}</Banner>
        )}
        <p class="xl-body-text">{t("options.online.hint")}</p>
      </Card>

      <Card
        title={t("options.transfer.title")}
        subtitle={t("options.transfer.note")}
        icon={SlidersHorizontal}
      >
        <Field label={t("options.transfer.passphrase")}>
          <div class="xl-password-wrap">
            <input
              class="xl-input"
              type={showPassphrase ? "text" : "password"}
              value={passphrase}
              onInput={(event) =>
                setPassphrase((event.target as HTMLInputElement).value)}
            />
            <button
              type="button"
              class="xl-icon-btn xl-password-toggle"
              aria-label={showPassphrase
                ? t("options.transfer.hidePassphrase")
                : t("options.transfer.showPassphrase")}
              aria-pressed={showPassphrase}
              onClick={() => setShowPassphrase((value) => !value)}
            >
              <Icon icon={showPassphrase ? EyeOff : Eye} size={16} />
            </button>
          </div>
        </Field>
        <div class="xl-actions-row">
          <button
            type="button"
            class="xl-btn xl-btn-ghost"
            disabled={transferBusy}
            onClick={() => void handleExport()}
          >
            <Icon icon={Download} size={15} />
            {t("options.transfer.export")}
          </button>
          <label class="xl-btn xl-btn-ghost xl-file-btn">
            <Icon icon={Upload} size={15} />
            {t("options.transfer.chooseFile")}
            <input
              class="xl-file-input"
              type="file"
              accept=".json,application/json"
              disabled={transferBusy}
              onChange={(event) => void handleFileChange(event)}
            />
          </label>
        </div>
        <div class="xl-actions-row">
          <button
            type="button"
            class="xl-btn xl-btn-ghost"
            aria-expanded={pasteOpen}
            onClick={() => setPasteOpen((value) => !value)}
          >
            {t("options.transfer.pasteToggle")}
          </button>
        </div>
        {pasteOpen && (
          <>
            <Field label={t("options.transfer.import")}>
              <textarea
                class="xl-textarea"
                rows={4}
                placeholder={t("options.transfer.importPlaceholder")}
                value={importText}
                onInput={(event) =>
                  setImportText((event.target as HTMLTextAreaElement).value)}
              />
            </Field>
            <button
              type="button"
              class="xl-btn xl-btn-primary"
              disabled={transferBusy || importText.trim().length === 0}
              onClick={() => void importContent(importText)}
            >
              {t("options.transfer.importButton")}
            </button>
          </>
        )}
      </Card>

      <Card
        title={t("options.webdav.title")}
        subtitle={t("options.webdav.note")}
        icon={CloudUpload}
      >
        <Field label={t("options.webdav.url")} hint={t("options.webdav.urlHint")}>
          <input
            class="xl-input"
            disabled={webdavBusy}
            value={draft.url}
            onInput={(event) =>
              updateDraft({ url: (event.target as HTMLInputElement).value })}
          />
        </Field>
        <div class="xl-form-grid">
          <Field label={t("options.webdav.username")}>
            <input
              class="xl-input"
              disabled={webdavBusy}
              value={draft.username}
              onInput={(event) =>
                updateDraft({
                  username: (event.target as HTMLInputElement).value,
                })}
            />
          </Field>
          <Field label={t("options.webdav.password")}>
            <div class="xl-password-wrap">
              <input
                class="xl-input"
                type={showWebdavPassword ? "text" : "password"}
                disabled={webdavBusy}
                value={draft.password}
                onInput={(event) =>
                  updateDraft({
                    password: (event.target as HTMLInputElement).value,
                  })}
              />
              <button
                type="button"
                class="xl-icon-btn xl-password-toggle"
                aria-label={showWebdavPassword
                  ? t("options.transfer.hidePassphrase")
                  : t("options.transfer.showPassphrase")}
                aria-pressed={showWebdavPassword}
                onClick={() => setShowWebdavPassword((value) => !value)}
              >
                <Icon icon={showWebdavPassword ? EyeOff : Eye} size={16} />
              </button>
            </div>
          </Field>
        </div>
        <Field
          label={t("options.webdav.passphrase")}
          hint={t("options.webdav.passphraseHint")}
        >
          <div class="xl-password-wrap">
            <input
              class="xl-input"
              type={showWebdavPassphrase ? "text" : "password"}
              disabled={webdavBusy}
              value={draft.passphrase}
              onInput={(event) =>
                updateDraft({
                  passphrase: (event.target as HTMLInputElement).value,
                })}
            />
            <button
              type="button"
              class="xl-icon-btn xl-password-toggle"
              aria-label={showWebdavPassphrase
                ? t("options.transfer.hidePassphrase")
                : t("options.transfer.showPassphrase")}
              aria-pressed={showWebdavPassphrase}
              onClick={() => setShowWebdavPassphrase((value) => !value)}
            >
              <Icon icon={showWebdavPassphrase ? EyeOff : Eye} size={16} />
            </button>
          </div>
        </Field>
        <div class="xl-actions-row">
          <button
            type="button"
            class="xl-btn xl-btn-ghost"
            disabled={webdavBusy}
            onClick={() => startWebdav("test")}
          >
            {t("options.webdav.test")}
          </button>
          <button
            type="button"
            class="xl-btn xl-btn-primary"
            disabled={webdavBusy}
            onClick={() => startWebdav("push")}
          >
            {t("options.webdav.push")}
          </button>
          <button
            type="button"
            class="xl-btn xl-btn-ghost"
            disabled={webdavBusy}
            onClick={() => startWebdav("pull")}
          >
            {t("options.webdav.pull")}
          </button>
        </div>
      </Card>

      <ConfirmModal
        open={pushConflict !== null}
        title={t("options.webdav.conflictTitle")}
        body={pushConflict ?? ""}
        confirmLabel={t("options.webdav.forceOverwrite")}
        cancelLabel={t("common.cancel")}
        busy={webdavBusy}
        onCancel={() => setPushConflict(null)}
        onConfirm={() => void forceOverwrite()}
      />
      <ConfirmModal
        open={keyConflict !== null}
        title={t("options.backup.keyConflictTitle")}
        body={t("options.backup.keyConflictBody")}
        confirmLabel={t("options.backup.useBackupKey")}
        cancelLabel={t("options.backup.keepLocalKey")}
        busy={webdavBusy || transferBusy}
        onCancel={() => setKeyConflict(null)}
        onConfirm={() => void useBackupKey()}
      />
    </>
  );
}
