/** 选项页外壳：4 个可键盘导航的选项卡（哈希同步），数据载入后立即渲染。 */
import { useEffect, useRef, useState } from "preact/hooks";
import { localeSignal, t } from "../i18n.ts";
import { Banner, Logo, Spinner, ToastHost } from "./components.tsx";
import {
  catalogErrorSignal,
  configSignal,
  dismissToast,
  loadOptions,
  loadedSignal,
  statusSignal,
  toastSignal,
} from "./store.ts";
import { ListsTab } from "./options/ListsTab.tsx";
import { AccountsTab } from "./options/AccountsTab.tsx";
import { GeneralBackupTab } from "./options/GeneralBackupTab.tsx";
import { AdvancedTab } from "./options/AdvancedTab.tsx";

export const TABS = ["lists", "accounts", "general", "advanced"] as const;
export type TabId = typeof TABS[number];

const TAB_LABELS: Record<TabId, string> = {
  lists: "options.tab.lists",
  accounts: "options.tab.accounts",
  general: "options.tab.generalBackup",
  advanced: "options.tab.advanced",
};

export function tabFromHash(hash?: string): TabId {
  const source = hash ?? (typeof location !== "undefined" ? location.hash : "");
  const raw = source.replace(/^#/, "");
  if ((TABS as readonly string[]).includes(raw)) return raw as TabId;
  if (raw === "local") return "accounts";
  if (raw === "data") return "general";
  if (raw === "diagnostics") return "advanced";
  return "lists";
}

export function OptionsApp() {
  const [tab, setTab] = useState<TabId>(() => tabFromHash());
  const tabRefs = useRef<Partial<Record<TabId, HTMLButtonElement | null>>>({});
  void localeSignal.value;
  const config = configSignal.value;
  const status = statusSignal.value;
  const loaded = loadedSignal.value;
  const catalogError = catalogErrorSignal.value;
  const toast = toastSignal.value;

  useEffect(() => {
    void loadOptions();
    const onHash = () => setTab(tabFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  function selectTab(id: TabId, focus = false): void {
    setTab(id);
    if (typeof location !== "undefined" && location.hash !== `#${id}`) {
      location.hash = id;
    }
    if (focus) tabRefs.current[id]?.focus();
  }

  function handleTabKeyDown(event: KeyboardEvent): void {
    const index = TABS.indexOf(tab);
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % TABS.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + TABS.length) % TABS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = TABS.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const next = TABS[nextIndex]!;
    selectTab(next, true);
  }

  return (
    <div class="xl-page">
      <header class="xl-page-head">
        <h1 class="xl-page-title">
          <Logo size={26} />
          {t("options.title")}
        </h1>
      </header>

      <div
        class="xl-tabs"
        role="tablist"
        aria-label={t("options.title")}
        onKeyDown={handleTabKeyDown}
      >
        {TABS.map((id) => {
          const active = tab === id;
          return (
            <button
              key={id}
              ref={(element) => {
                tabRefs.current[id] = element;
              }}
              id={`tab-${id}`}
              type="button"
              role="tab"
              class="xl-tab"
              aria-selected={active}
              aria-controls={`panel-${id}`}
              tabIndex={active ? 0 : -1}
              onClick={() => selectTab(id)}
            >
              {t(TAB_LABELS[id])}
            </button>
          );
        })}
      </div>

      {!loaded || !config || !status
        ? <Spinner label={t("common.loading")} />
        : (
          <>
            {catalogError && <Banner tone="error">{catalogError}</Banner>}
            {status.lastSyncError && (
              <Banner tone="error">
                {t("options.lastSyncError", { error: status.lastSyncError })}
              </Banner>
            )}
            <div
              class="xl-tab-panel"
              id={`panel-${tab}`}
              role="tabpanel"
              aria-labelledby={`tab-${tab}`}
            >
              {tab === "lists" && <ListsTab />}
              {tab === "accounts" && <AccountsTab />}
              {tab === "general" && <GeneralBackupTab />}
              {tab === "advanced" && <AdvancedTab />}
            </div>
          </>
        )}

      <ToastHost toast={toast} onDismiss={dismissToast} />
    </div>
  );
}
