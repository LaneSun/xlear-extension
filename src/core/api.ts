/** 与服务端通讯的客户端。扩展侧唯一发起网络请求的地方。 */
import type {
  AccountCreateResponse,
  AccountMeResponse,
  CandidateSubmission,
  ChangesResponse,
  ListsResponse,
  ReportsResponse,
  ReportSubmission,
  SnapshotLine,
} from "../../contract/types.ts";
import { API, API_ERROR_CODES, type ApiErrorCode } from "../../contract/constants.ts";
import { type Locale, translate } from "../../contract/i18n/index.ts";
import { DICT } from "../../contract/i18n/bundle.ts";
import { SERVER_URL } from "./server.ts";
import { loadConfig } from "./config.ts";
import { resolveLocale } from "./locale.ts";
import { SubmissionDisabledError, submissionsAllowed } from "./submission.ts";
import { type SnapshotReadResult, readSnapshotStream } from "./snapshot.ts";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: ApiErrorCode,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** 服务端地址是常量（见 server.ts），这里只去掉末尾斜杠便于拼路径。 */
const BASE = SERVER_URL.replace(/\/+$/, "");

function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === "string" &&
    (API_ERROR_CODES as readonly string[]).includes(value);
}

async function resolveRequestLocale(locale?: Locale): Promise<Locale> {
  return locale ?? resolveLocale((await loadConfig()).locale);
}

async function request<T>(
  path: string,
  init: RequestInit = {},
  timeoutMs = 20_000,
  locale?: Locale,
): Promise<T> {
  const resolvedLocale = await resolveRequestLocale(locale);
  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, {
      ...init,
      // 扩展是独立客户端：带上网站 cookie 会让网站的语言设置盖掉扩展的语言设置
      // （服务端的优先级是 ?lang → cookie → Accept-Language），列表名与理由就会串语言。
      credentials: "omit",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        accept: "application/json",
        // 服务端按这个头返回本地化的列表名与理由。
        "accept-language": `${resolvedLocale}, en;q=0.8`,
        ...(init.headers ?? {}),
      },
    });
  } catch (error) {
    throw new ApiError(
      translate(DICT, resolvedLocale, "ext.api.connectFailed", {
        base: BASE,
        message: error instanceof Error ? error.message : String(error),
      }),
      0,
    );
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as {
      code?: unknown;
      error?: unknown;
    };
    const message = typeof payload.error === "string" &&
        payload.error.length > 0
      ? payload.error
      : `HTTP ${response.status}`;
    const code = isApiErrorCode(payload.code) ? payload.code : undefined;
    throw new ApiError(message, response.status, code);
  }
  return await response.json() as T;
}

/**
 * 写请求的唯一出口。
 *
 * 「在线提交」关闭时在这里直接拒绝：所有写请求都必须经过它，调用点无从绕过 ——
 * 「关掉之后一个写请求都不发」这条保证只需要在这一个地方成立。
 * 拒绝与失败是两回事：抛的是 `SubmissionDisabledError`，调用点据此走本地路径。
 */
async function write<T>(
  path: string,
  init: RequestInit = {},
  locale?: Locale,
): Promise<T> {
  if (!submissionsAllowed(await loadConfig())) {
    throw new SubmissionDisabledError();
  }
  return await request<T>(path, init, 20_000, locale);
}

export function fetchLists(locale?: Locale): Promise<ListsResponse> {
  return request<ListsResponse>(API.lists, {}, 20_000, locale);
}

export function fetchChanges(
  listId: string,
  since: number,
  locale?: Locale,
): Promise<ChangesResponse> {
  const query = new URLSearchParams({ since: String(since) });
  return request<ChangesResponse>(
    `${API.listChanges(listId)}?${query}`,
    {},
    20_000,
    locale,
  );
}

/** 全量快照按 NDJSON 流式返回，这里分批交给调用方落库。 */
export async function fetchSnapshot(
  listId: string,
  onBatch: (batch: SnapshotLine[]) => Promise<void> | void,
  locale?: Locale,
): Promise<SnapshotReadResult> {
  const resolvedLocale = await resolveRequestLocale(locale);
  return await readSnapshotStream(listId, async (cursor) => {
    const query = new URLSearchParams();
    if (cursor !== null) query.set("cursor", cursor);
    const response = await fetch(
      `${BASE}${API.listSnapshot(listId)}?${query}`,
      {
        credentials: "omit",
        headers: {
          accept: "application/x-ndjson",
          "accept-language": `${resolvedLocale}, en;q=0.8`,
        },
        signal: AbortSignal.timeout(120_000),
      },
    );
    if (!response.ok) {
      throw new ApiError(
        translate(DICT, resolvedLocale, "ext.api.snapshotFailed", {
          status: response.status,
        }),
        response.status,
      );
    }
    return response;
  }, onBatch, 1500);
}

/** 按需申请账号。仅在用户第一次提交举报时调用。 */
export function createAccount(locale?: Locale): Promise<AccountCreateResponse> {
  return write<AccountCreateResponse>(API.account, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  }, locale);
}

export function fetchMe(
  key: string,
  locale?: Locale,
): Promise<AccountMeResponse> {
  return write<AccountMeResponse>(API.accountMe, {
    headers: { authorization: `Bearer ${key}` },
  }, locale);
}

/** 把自建列表的名称与理由交一份给服务端留作记录。纯收集，失败不影响本地使用。 */
export function submitCandidate(
  payload: CandidateSubmission,
  locale?: Locale,
): Promise<unknown> {
  return write(API.candidates, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  }, locale);
}

export function submitReports(
  key: string,
  submission: ReportSubmission,
  locale?: Locale,
): Promise<ReportsResponse> {
  return write<ReportsResponse>(API.reports, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(submission),
  }, locale);
}
