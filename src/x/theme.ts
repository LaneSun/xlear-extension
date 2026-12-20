/**
 * 读取 X 当前的配色，让扩展插入的 UI 与页面观感一致。
 *
 * 优先采用页面实际绘制的背景；theme-color 只是浏览器工具栏颜色，可能与页面不同步。
 * 页面还未绘制背景时，再依次采用匹配当前媒体条件的 theme-color、data-theme 与系统配色。
 * 注意：不要用 `document.body` 的 computed fontFamily —— 系统字体回退会污染它，
 * 字体一律使用 X 的真实字体栈。
 */

export const X_FONT_STACK =
  'TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, "PingFang SC", "Microsoft YaHei", sans-serif';

export interface XTheme {
  mode: "light" | "dim" | "dark";
  dark: boolean;
  background: string;
  panel: string;
  elevated: string;
  text: string;
  muted: string;
  borderSubtle: string;
  borderControl: string;
  border: string;
  accent: string;
  accentHover: string;
  danger: string;
  dangerHover: string;
  mask: string;
}

type Palette = Omit<XTheme, "mode" | "dark">;

const DARK: Palette = {
  background: "rgb(0, 0, 0)",
  panel: "rgb(22, 24, 28)",
  elevated: "rgb(30, 33, 38)",
  text: "rgb(231, 233, 234)",
  muted: "rgb(139, 152, 165)",
  borderSubtle: "rgb(47, 51, 54)",
  borderControl: "rgb(83, 100, 113)",
  border: "rgb(83, 100, 113)",
  accent: "rgb(29, 155, 240)",
  accentHover: "rgb(26, 140, 216)",
  danger: "rgb(244, 33, 46)",
  dangerHover: "rgb(220, 30, 41)",
  mask: "rgba(91, 112, 131, 0.45)",
};

const DIM: Palette = {
  background: "rgb(21, 32, 43)",
  panel: "rgb(30, 39, 50)",
  elevated: "rgb(39, 51, 64)",
  text: "rgb(247, 249, 249)",
  muted: "rgb(154, 168, 182)",
  borderSubtle: "rgb(56, 68, 77)",
  borderControl: "rgb(101, 119, 134)",
  border: "rgb(101, 119, 134)",
  accent: "rgb(29, 155, 240)",
  accentHover: "rgb(26, 140, 216)",
  danger: "rgb(244, 33, 46)",
  dangerHover: "rgb(220, 30, 41)",
  mask: "rgba(91, 112, 131, 0.45)",
};

const LIGHT: Palette = {
  background: "rgb(255, 255, 255)",
  panel: "rgb(247, 249, 249)",
  elevated: "rgb(239, 243, 244)",
  text: "rgb(15, 20, 25)",
  muted: "rgb(83, 100, 113)",
  borderSubtle: "rgb(239, 243, 244)",
  borderControl: "rgb(124, 139, 150)",
  border: "rgb(124, 139, 150)",
  accent: "rgb(29, 155, 240)",
  accentHover: "rgb(26, 140, 216)",
  danger: "rgb(244, 33, 46)",
  dangerHover: "rgb(220, 30, 41)",
  mask: "rgba(0, 0, 0, 0.4)",
};

export interface OpaqueColor {
  css: string;
  rgb: [number, number, number];
}

function resolveViaCanvas(color: string): OpaqueColor | null {
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    const sentinel = "#0a0b0c";
    context.fillStyle = sentinel;
    context.fillStyle = color;
    if (context.fillStyle === sentinel) return null;
    context.clearRect(0, 0, 1, 1);
    context.fillRect(0, 0, 1, 1);
    const data = context.getImageData(0, 0, 1, 1).data;
    const r = data[0];
    const g = data[1];
    const b = data[2];
    const alpha = data[3];
    if (
      r === undefined || g === undefined || b === undefined ||
      alpha === undefined || alpha < 252
    ) return null;
    return { css: color, rgb: [r, g, b] };
  } catch {
    return null;
  }
}

/** 只接受不透明的实际颜色，透明容器不能决定页面主题。 */
export function parseOpaqueColor(value: string): OpaqueColor | null {
  const color = value.trim().toLowerCase();
  if (!color || color === "transparent") return null;
  const hex = color.match(/^#([\da-f]{3}|[\da-f]{6})$/);
  if (hex?.[1]) {
    const expanded = hex[1].length === 3
      ? [...hex[1]].map((c) => c + c).join("")
      : hex[1];
    const channels = [0, 2, 4].map((i) =>
      parseInt(expanded.slice(i, i + 2), 16)
    );
    return {
      css: color,
      rgb: [channels[0]!, channels[1]!, channels[2]!],
    };
  }
  const rgb = color.match(/^rgba?\(([^)]+)\)$/);
  if (rgb?.[1]) {
    const parts = rgb[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3 || parts.length > 4) return null;
    const alpha = parts[3] === undefined
      ? 1
      : parseFloat(parts[3]) / (parts[3].endsWith("%") ? 100 : 1);
    const channels = parts.slice(0, 3).map((part) =>
      parseFloat(part) * (part.endsWith("%") ? 2.55 : 1)
    );
    if (
      alpha >= 0.99 &&
      channels.every((channel) =>
        Number.isFinite(channel) && channel >= 0 && channel <= 255
      )
    ) {
      return {
        css: color,
        rgb: [
          Math.round(channels[0]!),
          Math.round(channels[1]!),
          Math.round(channels[2]!),
        ],
      };
    }
    return null;
  }
  if (/^(?:oklch|oklab|lab|lch|hsl|hsla|hwb|color|color-mix)\(/i.test(color)) {
    return resolveViaCanvas(color);
  }
  return null;
}

function mediaMatches(query: string): boolean {
  return typeof matchMedia === "function" && matchMedia(query).matches;
}

function modeFromDataTheme(value: string): XTheme["mode"] | null {
  const theme = value.trim().toLowerCase();
  if (theme === "dark" || theme === "dim" || theme === "light") return theme;
  if (theme.includes("dim")) return "dim";
  if (theme.includes("dark")) return "dark";
  if (theme.includes("light")) return "light";
  return null;
}

export function readTheme(): XTheme {
  const root = document.documentElement;
  let surface: OpaqueColor | null = null;

  const rootStyle = getComputedStyle(root);
  const backgroundVar = rootStyle.getPropertyValue("--x-bg-primary").trim() ||
    root.style.getPropertyValue("--x-bg-primary").trim();
  if (backgroundVar) surface = parseOpaqueColor(backgroundVar);

  if (!surface) {
    const roots = [
      document.querySelector("#react-root"),
      document.body,
      document.documentElement,
    ];
    for (const node of roots) {
      if (!node) continue;
      surface = parseOpaqueColor(getComputedStyle(node).backgroundColor);
      if (surface) break;
    }
  }

  if (!surface) {
    const metas = [
      ...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'),
    ];
    const active = metas.find((meta) =>
      Boolean(meta.media) && mediaMatches(meta.media)
    ) ?? metas.find((meta) => !meta.media);
    if (active) surface = parseOpaqueColor(active.content ?? "");
  }

  let mode: XTheme["mode"];
  if (surface) {
    const [r, g, b] = surface.rgb;
    const luminance = r * 0.2126 + g * 0.7152 + b * 0.0722;
    if (luminance >= 128) mode = "light";
    else if (r <= 10 && g <= 10 && b <= 10) mode = "dark";
    else mode = "dim";
  } else {
    const declared = modeFromDataTheme(root.getAttribute("data-theme") ?? "");
    mode = declared ??
      (mediaMatches("(prefers-color-scheme: dark)") ? "dark" : "light");
  }

  const palette = mode === "dark" ? DARK : mode === "dim" ? DIM : LIGHT;
  return {
    mode,
    dark: mode !== "light",
    ...palette,
  };
}

type ThemeListener = (theme: XTheme) => void;

class ThemeStore {
  private readonly listeners = new Map<number, ThemeListener>();
  private nextId = 0;
  private observer: MutationObserver | null = null;
  private media: MediaQueryList | null = null;
  private frame = 0;
  private lastSerialized = "";
  private readonly onMediaChange = () => this.schedule();

  get subscriberCount(): number {
    return this.listeners.size;
  }

  subscribe(update: ThemeListener): () => void {
    const id = this.nextId++;
    const first = this.listeners.size === 0;
    this.listeners.set(id, update);
    if (first) this.start();
    const current = readTheme();
    this.lastSerialized = JSON.stringify(current);
    update(current);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(id);
      if (this.listeners.size === 0) this.stop();
    };
  }

  private start(): void {
    const observer = new MutationObserver(() => this.schedule());
    for (
      const node of [
        document.documentElement,
        document.body,
        document.querySelector("#react-root"),
      ]
    ) {
      if (node) {
        observer.observe(node, {
          attributes: true,
          attributeFilter: ["class", "style", "data-theme"],
        });
      }
    }
    if (document.head) {
      observer.observe(document.head, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["content", "media", "href"],
      });
    }
    this.observer = observer;
    const media = matchMedia("(prefers-color-scheme: dark)");
    this.media = media;
    media.addEventListener("change", this.onMediaChange);
  }

  private stop(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.media?.removeEventListener("change", this.onMediaChange);
    this.media = null;
    this.lastSerialized = "";
    if (this.frame) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
  }

  private schedule(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (this.listeners.size === 0) return;
      const theme = readTheme();
      const serialized = JSON.stringify(theme);
      if (serialized === this.lastSerialized) return;
      this.lastSerialized = serialized;
      for (const listener of [...this.listeners.values()]) listener(theme);
    });
  }
}

const themeStore = new ThemeStore();

export function getThemeSubscriberCountForTest(): number {
  return themeStore.subscriberCount;
}

/** 弹窗打开期间也跟随 X 切换主题，关闭时解除监听（共享同一个观察者）。 */
export function observeTheme(update: (theme: XTheme) => void): () => void {
  return themeStore.subscribe(update);
}

/**
 * 供 CSS 变量使用的一串声明（**以分号结尾**）。
 *
 * 结尾这个分号是必须的：调用方通常写成 `:host { ${声明} 其它属性 }`，
 * 少了它，下一条属性会被当成 `--xlear-font` 值的一部分（自定义属性会一路吃到分号），
 * 整条字体声明随之作废，弹窗会退化成系统默认字体。
 */
export function themeVariables(theme: XTheme): string {
  return [
    `--xl-bg: ${theme.background}`,
    `--xl-panel: ${theme.panel}`,
    `--xl-elevated: ${theme.elevated}`,
    `--xl-text: ${theme.text}`,
    `--xl-muted: ${theme.muted}`,
    `--xl-border: ${theme.border}`,
    `--xl-border-subtle: ${theme.borderSubtle}`,
    `--xl-border-control: ${theme.borderControl}`,
    `--xl-accent: ${theme.accent}`,
    `--xl-accent-hover: ${theme.accentHover}`,
    `--xl-danger: ${theme.danger}`,
    `--xl-danger-hover: ${theme.dangerHover}`,
    `--xl-mask: ${theme.mask}`,
    `--xl-font: ${X_FONT_STACK}`,
    `--xl-color-scheme: ${theme.dark ? "dark" : "light"}`,
    `--xlear-bg: ${theme.background}`,
    `--xlear-panel: ${theme.panel}`,
    `--xlear-elevated: ${theme.elevated}`,
    `--xlear-text: ${theme.text}`,
    `--xlear-muted: ${theme.muted}`,
    `--xlear-border: ${theme.border}`,
    `--xlear-border-subtle: ${theme.borderSubtle}`,
    `--xlear-border-control: ${theme.borderControl}`,
    `--xlear-accent: ${theme.accent}`,
    `--xlear-accent-hover: ${theme.accentHover}`,
    `--xlear-danger: ${theme.danger}`,
    `--xlear-danger-hover: ${theme.dangerHover}`,
    `--xlear-mask: ${theme.mask}`,
    `--xlear-font: ${X_FONT_STACK}`,
    `--xlear-color-scheme: ${theme.dark ? "dark" : "light"}`,
  ].join(";") + ";";
}
