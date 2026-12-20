/** 高级与诊断：选择器自检与危险操作。 */
import { useState } from "preact/hooks";
import { Eraser, Settings2 } from "lucide-preact";
import { sendMessage } from "../../core/messaging.ts";
import type { DiagnoseResponse } from "../../core/messaging.ts";
import { localeSignal, t } from "../../i18n.ts";
import {
  Card,
  Chip,
  ConfirmModal,
  Icon,
  Row,
  Spinner,
} from "../components.tsx";
import {
  clearAllData,
  clearingSignal,
  showToast,
} from "../store.ts";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function AdvancedTab() {
  void localeSignal.value;
  const [diagnosis, setDiagnosis] = useState<DiagnoseResponse | null>(null);
  const [diagnoseBusy, setDiagnoseBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const clearing = clearingSignal.value;

  async function runDiagnose(): Promise<void> {
    setDiagnoseBusy(true);
    try {
      setDiagnosis(
        await sendMessage<DiagnoseResponse>({ type: "diagnose" }),
      );
    } catch (error) {
      showToast(
        t("common.networkError", { message: errorText(error) }),
        "error",
      );
    } finally {
      setDiagnoseBusy(false);
    }
  }

  return (
    <>
      <Card
        title={t("options.diagnostics.title")}
        subtitle={t("options.diagnostics.note")}
        icon={Settings2}
      >
        <div class="xl-actions-row">
          <button
            type="button"
            class="xl-btn xl-btn-ghost"
            disabled={diagnoseBusy}
            onClick={() => void runDiagnose()}
          >
            {t("options.diagnostics.run")}
          </button>
        </div>
        {diagnoseBusy && <Spinner />}
        {diagnosis && (
          <div>
            <p class="xl-body-text">
              {t("options.diagnostics.page", {
                url: diagnosis.url || t("options.diagnostics.noTab"),
              })}
            </p>
            {diagnosis.checks.map((check) => (
              <Row key={check.name} label={check.name} hint={check.detail}>
                {check.ok
                  ? <Chip tone="success">{t("options.diagnostics.ok")}</Chip>
                  : (
                    <Chip tone="danger">
                      {t("options.diagnostics.missing")}
                    </Chip>
                  )}
              </Row>
            ))}
          </div>
        )}
      </Card>

      <Card
        title={t("options.danger.title")}
        subtitle={t("options.danger.note")}
        icon={Eraser}
        danger
      >
        <button
          type="button"
          class="xl-btn xl-btn-danger"
          disabled={clearing}
          onClick={() => setConfirmOpen(true)}
        >
          <Icon icon={Eraser} size={15} />
          {t("options.danger.clear")}
        </button>
      </Card>

      <ConfirmModal
        open={confirmOpen}
        title={t("options.danger.confirmTitle")}
        body={t("options.danger.note")}
        confirmLabel={t("options.danger.clear")}
        cancelLabel={t("common.cancel")}
        tone="danger"
        busy={clearing}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => {
          setConfirmOpen(false);
          void clearAllData();
        }}
      />
    </>
  );
}
