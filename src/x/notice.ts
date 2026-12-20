/** 操作回执放在可见区域；移动端不能依靠开发者控制台获知失败。 */
import { observeTheme, themeVariables } from "./theme.ts";
import { t } from "../i18n.content.ts";

export type NoticeTone = "info" | "success" | "warn" | "error";

const DURATION: Record<NoticeTone, number> = {
  info: 5_000,
  success: 3_500,
  warn: 8_000,
  error: 8_000,
};

const NOTICE_CSS = `
  .notice {
    position: fixed;
    z-index: 2147483001;
    left: 12px;
    right: 12px;
    bottom: max(84px, calc(env(safe-area-inset-bottom) + 68px));
    margin: auto;
    width: max-content;
    max-width: min(520px, calc(100vw - 24px));
    box-sizing: border-box;
    padding: 10px 12px;
    border: 1px solid var(--xl-border-control);
    border-radius: 16px;
    background: var(--xl-panel);
    color: var(--xl-text);
    font: 14px/20px var(--xl-font);
    display: flex;
    align-items: center;
    gap: 10px;
    box-shadow: 0 4px 24px #0003;
    animation: xlear-notice-in 0.18s ease-out;
  }
  .accent {
    flex: none;
    align-self: stretch;
    width: 3px;
    min-height: 18px;
    border-radius: 9999px;
    background: var(--xl-accent);
  }
  .icon {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--xl-accent);
  }
  .notice.tone-success .accent { background: #00ba7c; }
  .notice.tone-success .icon { color: #00ba7c; }
  .notice.tone-warn .accent { background: #f59e0b; }
  .notice.tone-warn .icon { color: #f59e0b; }
  .notice.tone-error .accent { background: var(--xl-danger); }
  .notice.tone-error .icon { color: var(--xl-danger); }
  span.message {
    flex: 1 1 auto;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  button {
    flex: none;
    background: transparent;
    color: var(--xl-accent);
    border: 0;
    min-height: 44px;
    padding: 0 4px;
    font: inherit;
    font-weight: 700;
    cursor: pointer;
    touch-action: manipulation;
  }
  button:focus-visible { outline: 2px solid var(--xl-accent); outline-offset: 2px; }
  @keyframes xlear-notice-in {
    from { opacity: 0; transform: translateY(10px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @media (prefers-reduced-motion: reduce) {
    .notice { animation: none; }
  }
`;

interface ActiveNotice {
  dismiss: () => void;
}

let active: ActiveNotice | undefined;

export function clearNotice(): void {
  const current = active;
  active = undefined;
  current?.dismiss();
}

function createIcon(tone: NoticeTone): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "18");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2.2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = (d: string) => {
    const node = document.createElementNS(ns, "path");
    node.setAttribute("d", d);
    svg.append(node);
  };
  if (tone === "success") {
    path("M20 6 9 17l-5-5");
  } else if (tone === "warn") {
    path("M12 3 2.5 20h19L12 3z");
    path("M12 9v5");
    path("M12 17h.01");
  } else if (tone === "error") {
    const circle = document.createElementNS(ns, "circle");
    circle.setAttribute("cx", "12");
    circle.setAttribute("cy", "12");
    circle.setAttribute("r", "9");
    svg.append(circle);
    path("M12 8v5");
    path("M12 16h.01");
  } else {
    const circle = document.createElementNS(ns, "circle");
    circle.setAttribute("cx", "12");
    circle.setAttribute("cy", "12");
    circle.setAttribute("r", "9");
    svg.append(circle);
    path("M12 11v5");
    path("M12 8h.01");
  }
  return svg;
}

export function showNotice(message: string, tone: NoticeTone = "info"): void {
  clearNotice();
  const host = document.createElement("div");
  host.id = "xlear-notice-host";
  host.setAttribute("data-xlear-notice", "");
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  const stopTheme = observeTheme((theme) => {
    style.textContent = `:host { all: initial; ${
      themeVariables(theme)
    } }${NOTICE_CSS}`;
  });

  const box = document.createElement("div");
  box.className = `notice tone-${tone}`;
  box.setAttribute("data-tone", tone);
  const assertive = tone === "warn" || tone === "error";
  box.setAttribute("role", assertive ? "alert" : "status");
  box.setAttribute("aria-live", assertive ? "assertive" : "polite");
  box.setAttribute("aria-atomic", "true");

  const accent = document.createElement("span");
  accent.className = "accent";
  accent.setAttribute("aria-hidden", "true");
  const text = document.createElement("span");
  text.className = "message";
  text.textContent = message;
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = t("common.close");
  box.append(accent, createIcon(tone), text, close);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let remaining = DURATION[tone];
  let startedAt = 0;

  const remove = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    stopTheme();
    host.remove();
    if (active?.dismiss === remove) active = undefined;
  };
  const schedule = () => {
    if (timer !== undefined) return;
    startedAt = Date.now();
    timer = setTimeout(remove, remaining);
  };
  const pause = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    remaining = Math.max(0, remaining - (Date.now() - startedAt));
  };
  const resume = () => {
    if (timer !== undefined) return;
    schedule();
  };

  close.addEventListener("click", remove);
  box.addEventListener("mouseenter", pause);
  box.addEventListener("mouseleave", resume);
  box.addEventListener("focusin", pause);
  box.addEventListener("focusout", (event) => {
    const next = event.relatedTarget;
    if (next instanceof Node && box.contains(next)) return;
    resume();
  });

  shadow.append(style, box);
  document.body.append(host);
  active = { dismiss: remove };
  schedule();
}
