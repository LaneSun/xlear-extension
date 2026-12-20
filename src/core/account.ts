/**
 * 账号：按需申请，密钥只存在本地。
 *
 * 需求是「只订阅不提交则不需要账号」，因此只有用户第一次提交举报时才会走到这里。
 * 密钥由服务端生成并只返回一次，这里存进 storage.local，随导出一起迁移。
 */
import type { Locale } from "../../contract/i18n/index.ts";
import { translate } from "../../contract/i18n/index.ts";
import { DICT } from "../../contract/i18n/bundle.ts";
import { ApiError, createAccount, fetchMe } from "./api.ts";
import {
  clearAccountKey,
  loadAccountKey,
  loadConfig,
  mutateState,
  saveAccountKey,
} from "./config.ts";
import { resolveLocale } from "./locale.ts";

export class AccountBannedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountBannedError";
  }
}

/**
 * 本轮 service worker 生命周期内的校验结果缓存，避免每次提交都多打一次请求。
 * 只缓存成功的校验：网络故障不能把密钥标成失效，也不能把它标成已验证。
 */
let keyCheck: { key: string; ok: true } | null = null;

export function invalidateKeyCheck(): void {
  keyCheck = null;
}

async function errorLocale(locale?: Locale): Promise<Locale> {
  return locale ?? resolveLocale((await loadConfig()).locale);
}

type KeyCheckResult = "ok" | "invalid" | "transient";

async function checkKey(
  key: string,
  locale?: Locale,
): Promise<KeyCheckResult> {
  if (keyCheck?.key === key) return "ok";
  try {
    await fetchMe(key, locale);
    keyCheck = { key, ok: true };
    return "ok";
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status === 403 && error.code === "account_banned") {
        keyCheck = null;
        await mutateState(() => ({ accountBanned: true }));
        const resolved = await errorLocale(locale);
        throw new AccountBannedError(
          translate(DICT, resolved, "ext.api.accountBanned"),
        );
      }
      if (error.status === 401) {
        keyCheck = null;
        return "invalid";
      }
    }
    // 网络故障或 5xx 不代表密钥失效：不清密钥、不缓存“已验证”，原样返回让调用方尝试。
    return "transient";
  }
}

/**
 * 保证有一个可用的账号密钥。
 *
 * 本地存着的密钥可能早已失效（服务端数据被清理、备份回滚）；失效时换一把新密钥。
 * 服务端明确说账号被封禁时不能自动换号重试：持久化封禁标记并抛出 `AccountBannedError`，
 * 密钥原样保留。
 */
export async function ensureAccount(locale?: Locale): Promise<string> {
  const existing = await loadAccountKey();
  if (existing) {
    const result = await checkKey(existing, locale);
    if (result === "ok" || result === "transient") return existing;
    // 401：失效，清掉旧密钥重新申请。
    await clearAccountKey();
  }
  const created = await createAccount(locale);
  await saveAccountKey(created.key);
  await mutateState(() => ({ accountBanned: false }));
  keyCheck = { key: created.key, ok: true };
  return created.key;
}
