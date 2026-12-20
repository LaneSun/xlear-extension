/**
 * 举报提交与失败重试。
 *
 * 每次提交都先写本地 outbox，再尝试发出；失败就留在队列里，由定时任务重试。
 * 这样即使服务端临时不可用，用户的屏蔽动作也不会白做。
 */
import type {
  ReportSubmission,
  ReportSubmitResult,
} from "../../contract/types.ts";
import type { Locale } from "../../contract/i18n/index.ts";
import { ApiError, submitReports } from "./api.ts";
import {
  AccountBannedError,
  ensureAccount,
  invalidateKeyCheck,
} from "./account.ts";
import { loadConfig, mutateState } from "./config.ts";
import { withLock } from "./locks.ts";
import { SubmissionDisabledError, submissionsAllowed } from "./submission.ts";
import {
  clearReportQueue,
  countReportQueue,
  deleteReport,
  enqueueReport,
  listReportQueue,
  type OutboxRecord,
  updateReport,
} from "./storage.ts";

export interface ReportTarget {
  userId: string;
  screenName?: string;
}

export interface ReportTweet {
  id: string;
  url?: string;
}

/**
 * 一次举报的去向。
 *
 * `submitted` 说的是**面向服务端的那部分有没有真的发出去**：关闭「在线提交」后它是 false，
 * 界面据此如实说明"只在本机生效"，而不是让用户以为举报已经交上去了。
 */
export interface ReportOutcome {
  results: ReportSubmitResult[];
  submitted: boolean;
}

export const MAX_LISTS_PER_REQUEST = 50;
export const MAX_ATTEMPTS = 5;

interface GroupState {
  key: string;
  rotated: boolean;
  bannedDetail?: string;
}

/** 把一次屏蔽动作提交到平台（可多列表）。返回逐列表的结果。 */
export function submitBlockReport(
  target: ReportTarget,
  listIds: readonly string[],
  tweet: ReportTweet,
  locale?: Locale,
): Promise<ReportOutcome> {
  return withLock("xlear:outbox", () =>
    enqueueAndSubmit(target, listIds, tweet, locale));
}

async function enqueueAndSubmit(
  target: ReportTarget,
  listIds: readonly string[],
  tweet: ReportTweet,
  locale?: Locale,
): Promise<ReportOutcome> {
  // 「在线提交」关闭时既不提交、也不进队列：队列是"待发"的意思，进了就会在重新打开后
  // 自动补发，那不是用户关掉它时的预期。已经躺在队列里的（开关还开着时留下的）不动。
  if (!submissionsAllowed(await loadConfig())) {
    return { results: [], submitted: false };
  }
  if (listIds.length === 0) return { results: [], submitted: true };
  const now = Date.now();
  for (const listId of listIds) {
    await enqueueReport({
      listId,
      userId: target.userId,
      ...(target.screenName !== undefined
        ? { screenName: target.screenName }
        : {}),
      tweetId: tweet.id,
      ...(tweet.url !== undefined ? { tweetUrl: tweet.url } : {}),
      createdAt: now,
      attempts: 0,
    });
  }
  // 只冲掉这次目标 + 帖子对应的记录；无关积压不阻塞用户的回执。
  const matching = (await listReportQueue()).filter((record) =>
    record.userId === target.userId && record.tweetId === tweet.id
  );
  const results = await flushGroups(matching, locale);
  return {
    results: results.filter((result) => listIds.includes(result.listId)),
    submitted: true,
  };
}

/** 冲掉队列里待发的举报。返回逐列表结果；关闭「在线提交」时队列原样留着。 */
export function flushOutbox(locale?: Locale): Promise<ReportSubmitResult[]> {
  return withLock("xlear:outbox", async () => {
    const records = await listReportQueue();
    if (records.length === 0) return [];
    return await flushGroups(records, locale);
  });
}

/** 采纳列表时先把全部证据可靠入队，网络失败不能中断后续条目或阻塞名单转换。 */
export function enqueueAdoptedReports(
  records: readonly OutboxRecord[],
): Promise<number> {
  return withLock("xlear:outbox", async () => {
    if (!submissionsAllowed(await loadConfig())) return 0;
    let added = 0;
    for (const record of records) {
      const result = await enqueueReport(record);
      if (!result.deduplicated) added++;
    }
    return added;
  });
}

function submissionFor(
  batch: readonly OutboxRecord[],
): ReportSubmission {
  const first = batch[0]!;
  return {
    target: {
      userId: first.userId,
      ...(first.screenName !== undefined
        ? { screenName: first.screenName }
        : {}),
    },
    listIds: batch.map((record) => record.listId),
    tweet: {
      id: first.tweetId,
      ...(first.tweetUrl !== undefined ? { url: first.tweetUrl } : {}),
      capturedAt: new Date(first.createdAt).toISOString(),
    },
  };
}

async function bootAccount(locale?: Locale): Promise<string> {
  return await ensureAccount(locale);
}

/**
 * 按「目标 + 帖子」分组冲队列。
 * 返回的 results 包含本次传入记录的结果；未送达的记录保留在 outbox 里。
 */
async function flushGroups(
  records: readonly OutboxRecord[],
  locale?: Locale,
): Promise<ReportSubmitResult[]> {
  if (records.length === 0) return [];
  if (!submissionsAllowed(await loadConfig())) return [];

  const groups = new Map<string, OutboxRecord[]>();
  for (const record of records) {
    const groupKey = JSON.stringify([record.userId, record.tweetId]);
    const bucket = groups.get(groupKey);
    if (bucket) bucket.push(record);
    else groups.set(groupKey, [record]);
  }

  const results: ReportSubmitResult[] = [];
  let key: string;
  try {
    key = await bootAccount(locale);
  } catch (error) {
    if (error instanceof AccountBannedError) {
      // 被封禁的账号不能自动换号重试：清掉待发队列，让用户看到拒绝。
      await clearReportQueue().catch(() => {});
      for (const record of records) {
        results.push({
          listId: record.listId,
          status: "rejected",
          detail: error.message,
        });
      }
      return results;
    }
    if (error instanceof SubmissionDisabledError) return [];
    // 首次申请账号也可能离线；举报已入队，回执仍应说明待重试，不能抹掉本地成功。
    const detail = error instanceof Error ? error.message : String(error);
    for (const record of records) {
      results.push({
        listId: record.listId,
        status: "queued",
        detail,
      });
    }
    return results;
  }

  const groupValues = [...groups.values()];
  outer: for (let groupIndex = 0; groupIndex < groupValues.length; groupIndex++) {
    const groupRecords = groupValues[groupIndex]!;
    if (!submissionsAllowed(await loadConfig())) break;
    const state: GroupState = { key, rotated: false };
    for (
      let offset = 0;
      offset < groupRecords.length;
      offset += MAX_LISTS_PER_REQUEST
    ) {
      const batch = groupRecords.slice(offset, offset + MAX_LISTS_PER_REQUEST);
      const outcome = await sendBatch(batch, state, results, locale);
      key = state.key;
      if (outcome === "abort") {
        if (state.bannedDetail !== undefined) {
          const remaining = [
            ...groupRecords.slice(offset + batch.length),
            ...groupValues.slice(groupIndex + 1).flat(),
          ];
          for (const record of remaining) {
            results.push({
              listId: record.listId,
              status: "rejected",
              detail: state.bannedDetail,
            });
          }
        }
        break outer;
      }
      if (outcome === "disabled") break outer;
    }
  }
  return results;
}

type BatchOutcome = "ok" | "abort" | "disabled";

async function markTransientFailure(
  batch: readonly OutboxRecord[],
  detail: string,
  results: ReportSubmitResult[],
): Promise<BatchOutcome> {
  for (const record of batch) {
    const attempts = record.attempts + 1;
    if (record.id !== undefined) {
      if (attempts >= MAX_ATTEMPTS) await deleteReport(record.id);
      else await updateReport({ ...record, attempts, lastError: detail });
    }
    results.push({
      listId: record.listId,
      status: attempts >= MAX_ATTEMPTS ? "rejected" : "queued",
      detail,
    });
  }
  return "ok";
}

async function rejectBannedBatch(
  batch: readonly OutboxRecord[],
  message: string,
  results: ReportSubmitResult[],
  clearAll: boolean,
): Promise<BatchOutcome> {
  await mutateState(() => ({ accountBanned: true }));
  invalidateKeyCheck();
  if (clearAll) {
    await clearReportQueue().catch(() => {});
  } else {
    for (const record of batch) {
      if (record.id !== undefined) await deleteReport(record.id);
    }
  }
  for (const record of batch) {
    results.push({
      listId: record.listId,
      status: "rejected",
      detail: message,
    });
  }
  return "abort";
}

async function sendBatch(
  batch: readonly OutboxRecord[],
  state: GroupState,
  results: ReportSubmitResult[],
  locale?: Locale,
): Promise<BatchOutcome> {
  if (batch.length === 0) return "ok";
  try {
    const response = await submitReports(
      state.key,
      submissionFor(batch),
      locale,
    );
    results.push(...response.results);
    for (const record of batch) {
      if (record.id !== undefined) await deleteReport(record.id);
    }
    return "ok";
  } catch (error) {
    if (error instanceof SubmissionDisabledError) {
      // 不动 outbox、不累计 attempts；立刻停下整轮冲刷。
      return "disabled";
    }
    if (error instanceof ApiError) {
      if (error.status === 401) {
        if (!state.rotated) {
          state.rotated = true;
          invalidateKeyCheck();
          try {
            state.key = await ensureAccount(locale);
          } catch (rotateError) {
            if (rotateError instanceof AccountBannedError) {
              await clearReportQueue().catch(() => {});
              for (const record of batch) {
                results.push({
                  listId: record.listId,
                  status: "rejected",
                  detail: rotateError.message,
                });
              }
              state.bannedDetail = rotateError.message;
              return "abort";
            }
            if (rotateError instanceof SubmissionDisabledError) {
              return "disabled";
            }
            const detail = rotateError instanceof Error
              ? rotateError.message
              : String(rotateError);
            for (const record of batch) {
              results.push({
                listId: record.listId,
                status: "queued",
                detail,
              });
            }
            return "abort";
          }
          // 换到新密钥后只重试这一个批次一次。
          return await sendBatch(batch, state, results, locale);
        }
        // 同一组已经换过一次密钥仍 401：按普通失败处理，不再无限换号。
      } else if (error.status === 403 && error.code === "account_banned") {
        state.bannedDetail = error.message;
        return await rejectBannedBatch(batch, error.message, results, true);
      } else if (error.status === 400) {
        if (batch.length > 1) {
          for (let i = 0; i < batch.length; i++) {
            const outcome = await sendBatch([batch[i]!], state, results, locale);
            if (outcome !== "ok") {
              if (outcome === "abort" && state.bannedDetail !== undefined) {
                for (let j = i + 1; j < batch.length; j++) {
                  results.push({
                    listId: batch[j]!.listId,
                    status: "rejected",
                    detail: state.bannedDetail,
                  });
                }
              }
              return outcome;
            }
          }
          return "ok";
        }
        const record = batch[0]!;
        if (record.id !== undefined) await deleteReport(record.id);
        results.push({
          listId: record.listId,
          status: "rejected",
          detail: error.message,
        });
        return "ok";
      }
    }
    const detail = error instanceof Error ? error.message : String(error);
    return await markTransientFailure(batch, detail, results);
  }
}

/** 供 popup 显示的队列长度。 */
export function outboxSize(): Promise<number> {
  return withLock("xlear:outbox", () => countReportQueue());
}
