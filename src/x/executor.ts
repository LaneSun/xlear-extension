/**
 * 点击工具：拦截用户自己点「屏蔽」时复用 X 的菜单与确认流程。
 *
 * 设计要点：**不自己构造 X 的接口请求**。点击 X 自己的菜单项与确认按钮，
 * 让 X 的前端发出请求，因此不需要逆向它随时会变的签名与请求头。
 * 期间只抑制确认弹窗所在的那一个 portal 节点，避免隐藏整层 `#layers`。
 */
import {
  ATTR,
  findNativeCancelButton,
  findOpenMenus,
} from "./selectors.ts";
import { isElementAlive } from "./page-context.ts";

const activeUnsuppress = new Set<() => void>();

/**
 * 临时隐藏指定 portal 节点（仅此一个节点），返回幂等的恢复函数。
 *
 * 内联 `visibility` 与 `pointer-events` 也一并设置并保存旧值：即使总开关关闭、
 * `#xlear-style` 不存在，抑制依然生效；恢复时还原精确的旧内联值与优先级。
 */
export function suppressPortal(target: HTMLElement | null): () => void {
  if (!target) return () => {};
  const previousVisibility = {
    value: target.style.getPropertyValue("visibility"),
    priority: target.style.getPropertyPriority("visibility"),
  };
  const previousPointerEvents = {
    value: target.style.getPropertyValue("pointer-events"),
    priority: target.style.getPropertyPriority("pointer-events"),
  };
  target.setAttribute(ATTR.suppressed, "1");
  target.style.setProperty("visibility", "hidden", "important");
  target.style.setProperty("pointer-events", "none", "important");

  let active = true;
  const unsuppress = () => {
    if (!active) return;
    active = false;
    activeUnsuppress.delete(unsuppress);
    if (previousVisibility.value) {
      target.style.setProperty(
        "visibility",
        previousVisibility.value,
        previousVisibility.priority,
      );
    } else {
      target.style.removeProperty("visibility");
    }
    if (previousPointerEvents.value) {
      target.style.setProperty(
        "pointer-events",
        previousPointerEvents.value,
        previousPointerEvents.priority,
      );
    } else {
      target.style.removeProperty("pointer-events");
    }
    target.removeAttribute(ATTR.suppressed);
  };
  activeUnsuppress.add(unsuppress);
  return unsuppress;
}

/** 销毁或中断流程时恢复所有仍被抑制的 portal。 */
export function unsuppressAllPortals(): void {
  for (const unsuppress of [...activeUnsuppress]) unsuppress();
}

/** 轮询等待条件成立；signal 中止时立即清掉睡眠定时器并返回 null。 */
export async function waitFor<T>(
  probe: () => T | null | undefined,
  timeoutMs = 8_000,
  intervalMs = 50,
  signal?: AbortSignal,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) return null;
    const value = probe();
    if (value) return value;
    const remaining = deadline - Date.now();
    if (remaining < 0) return null;
    const delay = Math.min(intervalMs, Math.max(0, remaining));
    const result = await new Promise<"timeout" | "aborted">((resolve) => {
      if (signal?.aborted) {
        resolve("aborted");
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        if (timer !== undefined) clearTimeout(timer);
        resolve("aborted");
      };
      timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve("timeout");
      }, delay);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    if (result === "aborted") return null;
  }
}

/** 依次派发 pointer/mouse/click 事件。X 的部分组件依赖 pointerdown。 */
export function simulateClick(element: Element): void {
  const rect = element.getBoundingClientRect();
  const options: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2,
    button: 0,
  };
  const pointerOptions: PointerEventInit = {
    ...options,
    pointerId: 1,
    isPrimary: true,
  };
  const pointerEvent = (type: string) =>
    typeof PointerEvent === "function"
      ? new PointerEvent(type, pointerOptions)
      : new MouseEvent(type, options);
  element.dispatchEvent(pointerEvent("pointerdown"));
  element.dispatchEvent(new MouseEvent("mousedown", options));
  element.dispatchEvent(pointerEvent("pointerup"));
  element.dispatchEvent(new MouseEvent("mouseup", options));
  element.dispatchEvent(new MouseEvent("click", options));
}

/** 关掉可能还开着的菜单（Esc），避免影响用户后续操作。 */
export async function dismissMenu(): Promise<void> {
  if (findOpenMenus().length === 0) return;
  const eventInit: KeyboardEventInit = {
    key: "Escape",
    code: "Escape",
    bubbles: true,
    cancelable: true,
  };
  const target = document.activeElement ?? document;
  target.dispatchEvent(new KeyboardEvent("keydown", eventInit));
  if (target !== document) {
    document.dispatchEvent(new KeyboardEvent("keydown", eventInit));
  }
  await waitFor(
    () => (findOpenMenus().length === 0 ? true : null),
    800,
    40,
  );
}

/** 关闭 X 的原生确认弹窗，并清理确认框关闭后仍残留的菜单。 */
export async function dismissNativeDialog(dialog: Element | null): Promise<void> {
  if (dialog && isElementAlive(dialog)) {
    const cancel = findNativeCancelButton(dialog);
    if (cancel) {
      simulateClick(cancel);
    } else {
      const eventInit: KeyboardEventInit = {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        cancelable: true,
      };
      dialog.dispatchEvent(new KeyboardEvent("keydown", eventInit));
      document.dispatchEvent(new KeyboardEvent("keydown", eventInit));
    }
    await waitFor(
      () => (isElementAlive(dialog) ? null : true),
      800,
      40,
    );
  }
  if (findOpenMenus().length > 0) await dismissMenu();
}
