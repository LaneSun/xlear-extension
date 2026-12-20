/** 两类弹窗共用页面滚动锁：只拦截背景滚动，不改写页面内联样式。 */
export interface ScrollLockOptions {
  /** 允许在弹窗内部滚动；同时传入 composedPath 以支持 Shadow DOM 内部目标识别。 */
  allowScrollInside?: (
    target: EventTarget | null,
    path: readonly EventTarget[],
  ) => boolean;
}

const SCROLL_KEYS = new Set([
  "PageUp",
  "PageDown",
  "Home",
  "End",
  "ArrowUp",
  "ArrowDown",
  " ",
]);

export function lockPageScroll(
  options?: ScrollLockOptions,
): (restorePosition?: boolean) => void {
  const root = document.documentElement;
  const x = window.scrollX;
  const y = window.scrollY;
  const hostLocked = root.style.overflowY === "hidden" ||
    root.style.getPropertyValue("overflow-y") === "hidden" ||
    getComputedStyle(root).overflowY === "hidden";
  const allowed = (event: Event) => {
    const path = typeof event.composedPath === "function"
      ? event.composedPath()
      : event.target
      ? [event.target]
      : [];
    return options?.allowScrollInside?.(event.target, path) === true;
  };

  const onWheel = (event: Event) => {
    if (!allowed(event)) event.preventDefault();
  };
  const onTouchMove = (event: Event) => {
    if (!allowed(event)) event.preventDefault();
  };
  const onKeyDown = (event: Event) => {
    const key = (event as KeyboardEvent).key;
    if (!SCROLL_KEYS.has(key)) return;
    if (!allowed(event)) event.preventDefault();
  };

  window.addEventListener("wheel", onWheel, { capture: true, passive: false });
  window.addEventListener("touchmove", onTouchMove, {
    capture: true,
    passive: false,
  });
  window.addEventListener("keydown", onKeyDown, true);

  let released = false;
  return (restorePosition = true) => {
    if (released) return;
    released = true;
    window.removeEventListener("wheel", onWheel, true);
    window.removeEventListener("touchmove", onTouchMove, true);
    window.removeEventListener("keydown", onKeyDown, true);
    if (
      restorePosition && !hostLocked &&
      (Math.abs(window.scrollY - y) > 1 || Math.abs(window.scrollX - x) > 1)
    ) {
      window.scrollTo({ left: x, top: y, behavior: "instant" });
    }
  };
}
