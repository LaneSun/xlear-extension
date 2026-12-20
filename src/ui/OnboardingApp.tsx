/** 首启页：3 步引导（连接 → 选择社区列表 → 就绪），不强制订阅，也不放本地列表管理。 */
import { useEffect, useState } from "preact/hooks";
import { browser } from "wxt/browser";
import type { ListSummary } from "../../contract/types.ts";
import { sendMessage } from "../core/messaging.ts";
import type {
  ConfigResponse,
  ListsResponse,
  SyncNowResponse,
} from "../core/messaging.ts";
import {
  hasRequiredOrigins,
  requestRequiredOrigins,
} from "../core/permissions.ts";
import { SERVER_URL } from "../core/server.ts";
import { ListChecks, Server, ShieldCheck } from "lucide-preact";
import {
  applyDocumentLocale,
  applyLocale,
  localeSignal,
  t,
} from "../i18n.ts";
import {
  Banner,
  Card,
  ListPicker,
  Logo,
  Spinner,
} from "./components.tsx";

type Stage =
  | "connecting"
  | "needs-permission"
  | "choosing"
  | "syncing"
  | "done";

const STEPS = [
  { key: "onboarding.step.connect", label: "connect" },
  { key: "onboarding.step.lists", label: "lists" },
  { key: "onboarding.step.done", label: "done" },
] as const;

export function OnboardingApp() {
  const [stage, setStage] = useState<Stage>("connecting");
  const [lists, setLists] = useState<ListSummary[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [notice, setNotice] = useState<
    { tone: "info" | "error" | "success" | "warn"; text: string } | null
  >(null);
  const [summary, setSummary] = useState("");
  const locale = localeSignal.value;

  useEffect(() => {
    void bootstrap();
  }, []);

  /** 读配置 → 检查域名权限 → 有权限就直接拉列表。 */
  async function bootstrap(): Promise<void> {
    try {
      const response = await sendMessage<ConfigResponse>({ type: "getConfig" });
      applyLocale(response.config.locale);
      applyDocumentLocale("onboarding.welcome");
      // 重新打开首启页时记住已订阅的列表。
      setSelected(response.config.subscriptions ?? []);
      if (await hasRequiredOrigins()) {
        await loadLists();
      } else {
        setStage("needs-permission");
      }
    } catch (error) {
      setNotice({
        tone: "error",
        text: error instanceof Error ? error.message : String(error),
      });
      setStage("needs-permission");
    }
  }

  /** `granted` 已经在点击处理函数里同步发起（Firefox 的手势要求），这里只等结果。 */
  async function connect(granted: Promise<boolean>): Promise<void> {
    setNotice(null);
    try {
      if (!(await granted)) {
        setNotice({ tone: "error", text: t("onboarding.connect.denied") });
        return;
      }
      await loadLists();
    } catch (error) {
      setNotice({
        tone: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function loadLists(): Promise<void> {
    try {
      const response = await sendMessage<ListsResponse>({
        type: "lists",
        force: true,
      });
      setLists(response.lists);
      setSelected((current) =>
        current.length > 0 ? current : response.subscriptions ?? []
      );
      setStage("choosing");
      if (response.catalogError) {
        setNotice({ tone: "error", text: response.catalogError });
      } else if (response.lists.length === 0) {
        setNotice({ tone: "info", text: t("onboarding.connect.empty") });
      }
    } catch (error) {
      setNotice({
        tone: "error",
        text: t("onboarding.connect.loadFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      });
      setStage("needs-permission");
    }
  }

  async function finish(): Promise<void> {
    setStage("syncing");
    setNotice(null);
    try {
      await sendMessage<ConfigResponse>({
        type: "updateConfig",
        patch: { subscriptions: selected },
      });
      const result = await sendMessage<SyncNowResponse>({
        type: "syncNow",
        force: true,
      });
      const failed = result.errors.length > 0
        ? t("onboarding.done.failedLists", { n: result.errors.length })
        : "";
      setSummary(
        t("onboarding.done.summary", {
          n: result.entries.toLocaleString(),
          failed,
        }),
      );
      setStage("done");
    } catch (error) {
      setNotice({
        tone: "error",
        text: error instanceof Error ? error.message : String(error),
      });
      setStage("choosing");
    }
  }

  function skip(): void {
    setNotice(null);
    setSummary(t("onboarding.done.skipped"));
    setStage("done");
  }

  const activeStep = stage === "needs-permission" || stage === "connecting"
    ? 0
    : stage === "done"
    ? 2
    : 1;

  return (
    <div class="xl-onboarding">
      <h1 class="xl-page-title">
        <Logo size={24} />
        {t("onboarding.welcome")}
      </h1>
      <p class="xl-body-text">{t("onboarding.intro")}</p>

      <ol class="xl-stepper" aria-label={t("onboarding.welcome")}>
        {STEPS.map((step, index) => (
          <li
            key={step.label}
            class="xl-step"
            data-state={index < activeStep
              ? "done"
              : index === activeStep
              ? "active"
              : "todo"}
            aria-current={index === activeStep ? "step" : undefined}
          >
            <span class="xl-step-num">{index + 1}</span>
            <span class="xl-step-label">{t(step.key)}</span>
          </li>
        ))}
      </ol>

      {notice && <Banner tone={notice.tone}>{notice.text}</Banner>}

      {stage === "connecting" && <Spinner label={t("common.loading")} />}

      {stage === "needs-permission" && (
        <Card
          title={t("onboarding.connect.title")}
          subtitle={t("onboarding.connect.note")}
          icon={Server}
        >
          <button
            type="button"
            class="xl-btn xl-btn-primary"
            onClick={() => {
              // 地址固定；一次把服务端与 X 的访问权限都要下来。
              // Firefox 要求 request 处在用户输入同步路径上：先发起，再 await。
              const granted = requestRequiredOrigins();
              void connect(granted);
            }}
          >
            {t("onboarding.connect.button")}
          </button>
        </Card>
      )}

      {stage === "choosing" && (
        <>
          <Card
            title={t("onboarding.choose.title")}
            subtitle={t("onboarding.choose.note")}
            icon={ListChecks}
          >
            <ListPicker
              lists={lists}
              isSelected={(id) => selected.includes(id)}
              onToggle={(id, checked) =>
                setSelected((current) =>
                  checked
                    ? (current.includes(id) ? current : [...current, id])
                    : current.filter((item) => item !== id)
                )}
              previewBaseUrl={SERVER_URL}
              locale={locale}
              emptyText={t("onboarding.choose.empty")}
            />
          </Card>
          <div class="xl-actions-row">
            {selected.length > 0
              ? (
                <>
                  <button
                    type="button"
                    class="xl-btn xl-btn-primary"
                    onClick={() => void finish()}
                  >
                    {t("onboarding.start")}
                  </button>
                  <button
                    type="button"
                    class="xl-btn xl-btn-ghost"
                    onClick={skip}
                  >
                    {t("onboarding.skip")}
                  </button>
                </>
              )
              : (
                <button
                  type="button"
                  class="xl-btn xl-btn-primary"
                  onClick={skip}
                >
                  {t("onboarding.skip")}
                </button>
              )}
          </div>
        </>
      )}

      {stage === "syncing" && <Spinner label={t("onboarding.syncing")} />}

      {stage === "done" && (
        <>
          <Banner tone="success">{summary}</Banner>
          <Card title={t("onboarding.next.title")} icon={ShieldCheck}>
            <ul class="xl-next-list">
              <li>{t("onboarding.next.1")}</li>
              <li>{t("onboarding.next.2")}</li>
            </ul>
          </Card>
          <div class="xl-actions-row">
            <a
              class="xl-btn xl-btn-primary"
              href="https://x.com"
              target="_blank"
              rel="noreferrer"
            >
              {t("onboarding.openX")}
            </a>
            <button
              type="button"
              class="xl-btn xl-btn-ghost"
              onClick={() => void browser.runtime.openOptionsPage()}
            >
              {t("onboarding.openOptions")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
