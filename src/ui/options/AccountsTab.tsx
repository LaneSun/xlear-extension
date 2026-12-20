/** 账号记录选项卡：允许列表、待复核举报与待重试提交队列。 */
import { useState } from "preact/hooks";
import { CircleAlert, Inbox, Search, ShieldOff } from "lucide-preact";
import { localeSignal, t } from "../../i18n.ts";
import { Card, Chip, Icon, Row, safeExternalUrl } from "../components.tsx";
import {
  allowedSignal,
  dropPendingOverride,
  flushingOutboxSignal,
  flushOutbox,
  listsSignal,
  outboxSignal,
  pendingSignal,
  unallow,
  workingSignal,
} from "../store.ts";

function matchesAccount(
  query: string,
  screenName: string | undefined,
  userId: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return true;
  const handle = screenName ? `@${screenName.toLowerCase()}` : "";
  const bare = screenName?.toLowerCase() ?? "";
  return handle.includes(needle) || bare.includes(needle) ||
    `@${userId.toLowerCase()}`.includes(needle) ||
    userId.toLowerCase().includes(needle);
}

export function AccountsTab() {
  const [query, setQuery] = useState("");
  void localeSignal.value;
  const pending = pendingSignal.value;
  const allowed = allowedSignal.value;
  const outbox = outboxSignal.value;
  const lists = listsSignal.value;
  const working = workingSignal.value;
  const flushing = flushingOutboxSignal.value;

  const listNames = new Map(lists.map((list) => [list.id, list.name]));
  const filteredAllowed = allowed.filter((record) =>
    matchesAccount(query, record.screenName, record.userId)
  );
  const filteredPending = pending.filter((record) =>
    matchesAccount(query, record.screenName, record.userId)
  );
  const filteredOutbox = outbox.filter((record) =>
    matchesAccount(query, record.screenName, record.userId)
  );

  return (
    <>
      <div class="xl-search">
        <Icon icon={Search} size={16} class="xl-search-icon" />
        <input
          class="xl-input"
          type="search"
          value={query}
          placeholder={t("options.accounts.search")}
          aria-label={t("options.accounts.search")}
          onInput={(event) => setQuery((event.target as HTMLInputElement).value)}
        />
      </div>

      <Card
        title={t("options.allow.title")}
        subtitle={t("options.allow.note")}
        icon={ShieldOff}
      >
        {filteredAllowed.length === 0
          ? <p class="xl-muted">{t("options.allow.empty")}</p>
          : filteredAllowed.map((record) => (
            <Row
              key={record.userId}
              label={`@${record.screenName ?? record.userId}`}
            >
              <button
                type="button"
                class="xl-btn xl-btn-ghost"
                disabled={working}
                onClick={() => void unallow(record.userId)}
              >
                {t("options.allow.restore")}
              </button>
            </Row>
          ))}
      </Card>

      <Card
        title={t("options.accounts.pendingTitle")}
        subtitle={t("options.accounts.pendingNote")}
        icon={Inbox}
      >
        {filteredPending.length === 0
          ? <p class="xl-muted">{t("options.overlay.empty")}</p>
          : filteredPending.map((record) => {
            const tweetHref = safeExternalUrl(record.evidence?.tweetUrl);
            return (
              <Row
                key={`${record.listId}:${record.userId}`}
                label={`@${record.screenName ?? record.userId}`}
              >
                <Chip>{listNames.get(record.listId) ?? record.listId}</Chip>
                {tweetHref && (
                  <a
                    class="xl-btn xl-btn-ghost xl-btn-sm"
                    href={tweetHref}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t("options.accounts.viewPost")}
                  </a>
                )}
                <button
                  type="button"
                  class="xl-btn xl-btn-ghost"
                  disabled={working}
                  onClick={() =>
                    void dropPendingOverride(record.userId, record.listId)}
                >
                  {t("options.overlay.remove")}
                </button>
              </Row>
            );
          })}
      </Card>

      <Card
        title={t("options.accounts.outboxTitle")}
        icon={CircleAlert}
        action={outbox.length > 0
          ? (
            <button
              type="button"
              class="xl-btn xl-btn-ghost xl-btn-sm"
              disabled={flushing}
              onClick={() => void flushOutbox()}
            >
              {flushing ? t("ext.retrying") : t("ext.retryNow")}
            </button>
          )
          : undefined}
      >
        {filteredOutbox.length === 0
          ? <p class="xl-muted">{t("options.accounts.outboxEmpty")}</p>
          : filteredOutbox.map((record) => (
            <Row
              key={record.id ??
                `${record.listId}:${record.userId}:${record.tweetId}`}
              label={`@${record.screenName ?? record.userId}`}
              hint={record.lastError}
            >
              <Chip>{listNames.get(record.listId) ?? record.listId}</Chip>
              <Chip>
                {t("options.accounts.attempts", { n: record.attempts })}
              </Chip>
            </Row>
          ))}
      </Card>
    </>
  );
}
