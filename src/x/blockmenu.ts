/**
 * 拦截 X 的「屏蔽」菜单项，插入理由选择步骤。
 *
 * 流程（不阻止 X 的行为，只把它藏起来再复用）：
 * 1. 捕获阶段记录用户点的是哪个帖子的更多菜单；
 * 2. 用户点「屏蔽」后 X 自己会打开确认弹窗，我们只抑制这个确认弹窗的 portal；
 * 3. 显示自己的理由选择弹窗；
 * 4. 用户确认 → 恢复并点 X 的确认按钮（X 发出真正的屏蔽请求）
 *    → 立刻释放状态机，再异步提交到平台，连续屏蔽不会互相阻塞。
 */
import { t } from "../i18n.content.ts";
import type { ReasonHistory } from "../core/reason-history.ts";
import { isReasonDialogOpen, showReasonDialog } from "./dialog.ts";
import {
  dismissMenu,
  dismissNativeDialog,
  simulateClick,
  suppressPortal,
  unsuppressAllPortals,
  waitFor,
} from "./executor.ts";
import {
  ATTR,
  extractDomPostMeta,
  findBlockMenuItem,
  findNativeConfirmButton,
  findNativeConfirmDialog,
  findPortalSuppressionTarget,
  findPostCaret,
  isPostContainer,
  postLink,
} from "./selectors.ts";
import type { DialogList } from "./dialoglists.ts";
import { isElementAlive, watchPageContext } from "./page-context.ts";

/** 等 X 的更多菜单出现的时间；超过就认为这条走不通。 */
const BLOCK_MENU_TIMEOUT_MS = 2_500;
const CONFIRM_DIALOG_TIMEOUT_MS = 2_500;

export type BlockFlowState =
  | "Idle"
  | "MenuArmed"
  | "DelegatingCardClick"
  | "AwaitingNativeConfirm"
  | "ReasonDialogOpen"
  | "CommittingNativeConfirm";

export interface BlockFlowTelemetry {
  state: BlockFlowState;
  lastProbe: string;
}

export interface BlockInterceptorHandle {
  destroy: () => void;
  telemetry: () => BlockFlowTelemetry;
}

export interface BlockMenuDeps {
  enabled?: () => boolean;
  onlineSubmission?: () => boolean;
  /**
   * 可以拿来当举报理由的名单：后台下发的已订阅服务器列表，加上已启用的本地列表。
   */
  lists: () => DialogList[];
  /** 每次打开时读取本机记录，让多个标签页共用最近选择。 */
  history?: () => Promise<ReasonHistory>;
  /** 提交举报；返回给用户看的提示文案。 */
  submit: (
    target: { userId: string; screenName?: string },
    listIds: string[],
    tweet: { id: string; url?: string },
  ) => Promise<string | null>;
  /** 把提交结果告知用户（失败时必须让用户看见，不能只进 console）。 */
  notify?: (userId: string, message: string) => void;
}

interface PendingTarget {
  userId: string;
  screenName?: string;
  tweetId: string;
  tweetUrl?: string;
}

interface FlowControl {
  setState: (next: BlockFlowState) => void;
  setProbe: (probe: string) => void;
}

/**
 * 卡片上的「在 X 上屏蔽」发起时置位：这一次的菜单点击直通 X。
 *
 * 该按钮的语义是"替用户点一下 X 原本的屏蔽入口"，所以要让 X 弹出**它自己**的确认弹窗，
 * 而不是插进我们的理由弹窗（那属于"用户自己在 X 上点屏蔽"的路径）。
 * 只在 `simulateClick` 那一瞬间为真：拦截器读到时立刻返回并复位。
 */
let passThroughToX = false;

function closestPostContainer(node: Element): Element | null {
  for (let current: Element | null = node; current; current = current.parentElement) {
    if (isPostContainer(current)) return current;
  }
  return null;
}

function textMismatchesHandle(text: string, expected?: string): boolean {
  if (!expected) return false;
  const wanted = expected.replace(/^@/, "").toLowerCase();
  const handles = [...text.matchAll(/@([A-Za-z0-9_]+)/g)].map((match) =>
    match[1]!.toLowerCase()
  );
  return handles.length > 0 && !handles.includes(wanted);
}

export function installBlockMenuInterceptor(
  deps: BlockMenuDeps,
): BlockInterceptorHandle {
  let state: BlockFlowState = "Idle";
  let lastProbe = "";
  let pending: PendingTarget | null = null;
  let openedAt = 0;
  let active: AbortController | undefined;
  let activeFlow = 0;
  let flowSequence = 0;

  const onClick = (event: MouseEvent) => {
    if (deps.enabled?.() === false) {
      pending = null;
      if (state === "MenuArmed") state = "Idle";
      return;
    }
    const target = event.target;
    if (!(target instanceof Element)) return;

    // 第一步：只认当前帖子容器内的更多菜单按钮（不看侧栏趋势或引用卡片里的 caret）。
    const article = closestPostContainer(target);
    if (article) {
      const caret = findPostCaret(article);
      if (caret && (caret === target || caret.contains(target))) {
        pending = readPendingTarget(article);
        openedAt = Date.now();
        state = pending ? "MenuArmed" : "Idle";
        lastProbe = pending ? "caret:ok" : "caret:no-identity";
        return;
      }
    }

    // 只有在刚刚点开帖子更多菜单后才探测屏蔽菜单项，避免页面上每次普通点击都遍历 DOM。
    if (state !== "MenuArmed") return;

    // 第二步：识别屏蔽菜单项；新版菜单项不一定带 data-testid，需要语义匹配并按 @handle 校验。
    const direct = target.closest<HTMLElement>('[data-testid="block"]');
    const semantic = target.closest<HTMLElement>('[role="menuitem"], button');
    const found = findBlockMenuItem(pending?.screenName);
    let clickedBlock: HTMLElement | null = null;
    if (
      direct &&
      !textMismatchesHandle(direct.textContent ?? "", pending?.screenName)
    ) {
      clickedBlock = direct;
    } else if (
      semantic && found &&
      (semantic === found || found.contains(semantic) || semantic.contains(found))
    ) {
      clickedBlock = semantic;
    }
    if (!clickedBlock) {
      pending = null;
      state = "Idle";
      return;
    }
    if (passThroughToX || isReasonDialogOpen()) return;

    const selected = Date.now() - openedAt < 30_000 ? pending : null;
    pending = null;
    if (!selected) {
      state = "Idle";
      return;
    }
    const available = deps.lists().filter((list) => list.id.length > 0);
    if (available.length === 0) {
      state = "Idle";
      lastProbe = "passthrough:no-lists";
      return;
    }

    state = "AwaitingNativeConfirm";
    lastProbe = "awaiting-confirm";
    const id = ++flowSequence;
    activeFlow = id;
    const controller = new AbortController();
    active = controller;
    const flow: FlowControl = {
      setState: (next) => {
        if (activeFlow === id) state = next;
      },
      setProbe: (probe) => {
        if (activeFlow === id) lastProbe = probe;
      },
    };
    void handleInterceptedBlock(selected, available, deps, controller, flow)
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        deps.notify?.(
          selected.userId,
          t("dialog.submitFailed", {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      })
      .finally(() => {
        if (active === controller) active = undefined;
        if (activeFlow === id) {
          state = "Idle";
          activeFlow = 0;
        }
      });
  };
  document.addEventListener("click", onClick, true);

  const destroy = () => {
    active?.abort();
    active = undefined;
    activeFlow = 0;
    unsuppressAllPortals();
    document.removeEventListener("click", onClick, true);
    state = "Idle";
    pending = null;
  };

  return {
    destroy,
    telemetry: () => ({ state, lastProbe }),
  };
}

/**
 * 替用户在 X 上屏蔽：点开这条帖子的更多菜单 → 点「屏蔽」→ 由 X 弹出它自己的确认弹窗。
 *
 * 这条路径**直通 X**（不插入理由弹窗、不提交平台举报）：按钮的语义就是"帮用户点一下 X 原本的屏蔽按钮"。
 * 只模拟点击，写请求始终由 X 自己的前端发出；一次一条，失败就把原因交给卡片显示。
 */
export async function startBlockOnX(article: Element): Promise<string | null> {
  if (isReasonDialogOpen()) return null;
  const caret = findPostCaret(article);
  if (!caret) return t("card.blockUnavailable");
  const controller = new AbortController();
  const identity = article.getAttribute(ATTR.identity);
  const stopPageWatch = watchPageContext(() => controller.abort(), article);
  const interrupt = () => controller.abort();
  const inputEvents = ["pointerdown", "keydown", "click"] as const;
  const stopInputWatch = () =>
    inputEvents.forEach((name) => document.removeEventListener(name, interrupt, true));
  try {
    simulateClick(caret);
    // 等待期间用户转去操作别处时，不再代点随后出现的另一份菜单。
    inputEvents.forEach((name) => document.addEventListener(name, interrupt, true));
    const name = article.getAttribute(ATTR.name) ?? undefined;
    const item = await waitFor(
      () => findBlockMenuItem(name),
      BLOCK_MENU_TIMEOUT_MS,
      100,
      controller.signal,
    );
    stopInputWatch();
    if (
      controller.signal.aborted || !article.isConnected ||
      article.getAttribute(ATTR.identity) !== identity
    ) return null;
    if (!item) {
      // 只处理当前页面的菜单，导航之后不能把新页面的菜单一起关掉。
      await dismissMenu();
      return t("card.blockUnavailable");
    }
    // 只在这一次派发期间置位，直通 X 的原生确认流程。
    passThroughToX = true;
    try {
      simulateClick(item);
    } finally {
      passThroughToX = false;
    }
    return null;
  } finally {
    stopInputWatch();
    stopPageWatch();
  }
}

function readPendingTarget(article: Element): PendingTarget | null {
  const userId = article.getAttribute(ATTR.user);
  if (!userId) return null;
  const domMeta = extractDomPostMeta(article);
  const link = postLink(article);
  const tweetId = article.getAttribute(ATTR.tweet) ?? domMeta.tweetId;
  if (!tweetId) return null;
  const href = link?.getAttribute("href");
  const tweetUrl = domMeta.tweetUrl ??
    (href ? new URL(href, location.origin).toString() : undefined);
  const screenName = article.getAttribute(ATTR.name) ?? domMeta.screenName;
  return {
    userId,
    screenName,
    tweetId,
    tweetUrl,
  };
}

async function handleInterceptedBlock(
  selected: PendingTarget,
  available: DialogList[],
  deps: BlockMenuDeps,
  controller: AbortController,
  flow: FlowControl,
): Promise<void> {
  const { signal } = controller;
  let stopPageWatch: (() => void) | undefined;
  let unsuppress: () => void = () => {};
  try {
    const dialogPresent = await waitFor(
      findNativeConfirmDialog,
      CONFIRM_DIALOG_TIMEOUT_MS,
      25,
      signal,
    );
    if (!dialogPresent || signal.aborted || deps.enabled?.() === false) {
      flow.setState("Idle");
      flow.setProbe("confirm:timeout");
      return;
    }

    unsuppress = suppressPortal(findPortalSuppressionTarget(dialogPresent));
    flow.setProbe("confirm:suppressed");
    stopPageWatch = watchPageContext(() => controller.abort(), dialogPresent);
    flow.setState("ReasonDialogOpen");

    const history = await Promise.race<ReasonHistory | undefined>([
      deps.history
        ? deps.history().catch(() => undefined)
        : Promise.resolve(undefined),
      new Promise<undefined>((resolve) => {
        if (signal.aborted) resolve(undefined);
        else {
          signal.addEventListener("abort", () => resolve(undefined), {
            once: true,
          });
        }
      }),
    ]);
    if (signal.aborted || !isElementAlive(dialogPresent)) {
      unsuppress();
      flow.setState("Idle");
      return;
    }

    const result = await showReasonDialog({
      signal,
      history,
      screenName: selected.screenName,
      onlineSubmission: deps.onlineSubmission?.(),
      lists: available,
      strings: {
        title: t("dialog.title", { user: "{user}" }),
        ariaLabel: t("dialog.ariaLabel"),
        confirm: t("dialog.confirm"),
        confirmReport: t("dialog.confirmReport"),
        confirmLocal: t("dialog.confirmLocal"),
        blockOnly: t("dialog.blockOnly"),
        processing: t("dialog.processing"),
        cancel: t("common.cancel"),
        reusePrevious: t("dialog.reusePrevious"),
        reusePreviousHint: t("dialog.reusePreviousHint", { lists: "{lists}" }),
        search: t("dialog.search"),
        noMatch: t("dialog.noMatch"),
        localBadge: t("dialog.localBadge"),
      },
    });

    if (signal.aborted || !isElementAlive(dialogPresent)) {
      unsuppress();
      flow.setState("Idle");
      return;
    }
    // 从这里起是用户已完成的选择；正常关闭原生框不再被误认为页面失效。
    stopPageWatch();
    stopPageWatch = undefined;

    if (result.kind === "cancel" || deps.enabled?.() === false) {
      unsuppress();
      await dismissNativeDialog(dialogPresent);
      flow.setProbe("cancelled");
      flow.setState("Idle");
      return;
    }

    if (result.kind === "blockOnly") {
      flow.setState("CommittingNativeConfirm");
      unsuppress();
      const confirm = findNativeConfirmButton(dialogPresent);
      if (
        !isElementAlive(dialogPresent) || !confirm ||
        confirm.matches(":disabled, [aria-disabled=true]")
      ) {
        deps.notify?.(selected.userId, t("card.blockUnavailable"));
        flow.setState("Idle");
        return;
      }
      simulateClick(confirm);
      const closed = await waitFor(
        () => (isElementAlive(dialogPresent) ? null : true),
        5_000,
      );
      flow.setProbe(closed ? "blockOnly:ok" : "blockOnly:timeout");
      flow.setState("Idle");
      return;
    }

    flow.setState("CommittingNativeConfirm");
    unsuppress();
    const confirm = findNativeConfirmButton(dialogPresent);
    if (
      !isElementAlive(dialogPresent) || !confirm ||
      confirm.matches(":disabled, [aria-disabled=true]")
    ) {
      deps.notify?.(selected.userId, t("card.blockUnavailable"));
      flow.setState("Idle");
      return;
    }
    simulateClick(confirm);
    const closed = await waitFor(
      () => (isElementAlive(dialogPresent) ? null : true),
      5_000,
    );
    if (!closed) {
      deps.notify?.(selected.userId, t("card.blockUnavailable"));
      flow.setProbe("confirm:close-timeout");
      flow.setState("Idle");
      return;
    }
    // 先释放状态机，再异步提交平台；用户紧接着屏蔽下一个账号不会被这条网络请求挡住。
    flow.setProbe("committed");
    flow.setState("Idle");
    const { listIds } = result;
    void deps.submit(
      { userId: selected.userId, screenName: selected.screenName },
      listIds,
      { id: selected.tweetId, url: selected.tweetUrl },
    ).then((notice) => {
      if (notice) deps.notify?.(selected.userId, notice);
    }).catch((error: unknown) => {
      if (signal.aborted) return;
      deps.notify?.(
        selected.userId,
        t("dialog.submitFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    });
  } finally {
    unsuppress();
    stopPageWatch?.();
    flow.setState("Idle");
  }
}
