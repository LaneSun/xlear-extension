/** 列表选项卡：社区共享列表在前，我的本地列表在后。 */
import { ListChecks, RefreshCw } from "lucide-preact";
import { requestServerPermission } from "../../core/permissions.ts";
import { localeSignal, t } from "../../i18n.ts";
import { SERVER_URL } from "../../core/server.ts";
import {
  Card,
  Icon,
  ListPicker,
  LocalListsPanel,
} from "../components.tsx";
import {
  configSignal,
  createLocalList,
  deleteLocalList,
  loadLocalEntries,
  localListsSignal,
  listsSignal,
  removeLocalEntry,
  renameLocalList,
  setLocalListEnabled,
  showToast,
  syncNow,
  syncingSignal,
  toggleSubscription,
  togglingListIdsSignal,
  workingSignal,
} from "../store.ts";

export function ListsTab() {
  const config = configSignal.value;
  const lists = listsSignal.value;
  const localLists = localListsSignal.value;
  const togglingIds = togglingListIdsSignal.value;
  const syncing = syncingSignal.value;
  const working = workingSignal.value;
  const locale = localeSignal.value;
  const subscribed = new Set(config?.subscriptions ?? []);

  function handleSyncClick(): void {
    // Firefox 要求 permissions.request 位于用户点击的同步路径上：先发起再 await。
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
    <>
      <Card
        title={t("options.lists.community")}
        subtitle={t("options.lists.note")}
        icon={ListChecks}
        action={
          <button
            type="button"
            class="xl-btn xl-btn-primary xl-btn-sm"
            disabled={syncing}
            onClick={handleSyncClick}
          >
            <Icon icon={RefreshCw} size={14} />
            {syncing ? t("ext.syncing") : t("ext.syncNow")}
          </button>
        }
      >
        <ListPicker
          lists={lists}
          isSelected={(id) => subscribed.has(id)}
          onToggle={(id, checked) => void toggleSubscription(id, checked)}
          busyIds={togglingIds}
          previewBaseUrl={SERVER_URL}
          locale={locale}
          emptyText={t("options.lists.empty")}
        />
      </Card>

      <LocalListsPanel
        rows={localLists}
        busy={working}
        onCreate={createLocalList}
        onRename={renameLocalList}
        onDelete={deleteLocalList}
        onToggle={setLocalListEnabled}
        entries={{
          load: loadLocalEntries,
          remove: removeLocalEntry,
        }}
      />
    </>
  );
}
