// 自定义策略数上限（后台「每人最多几个策略」，max_strategies_per_user）。
// 普通用户读不到这项设置：只有管理端点 /admin/strategy-settings 返回它，策略接口也不带。唯一的来源是
// 保存新策略时后端的拒绝原文「最多只能创建 N 个策略 / at most N strategies allowed」。这里把 N 记下来（按用户、
// 记一天，后台改了上限一天内跟上），策略页据此在开头就显示「已建 / 上限」，满了直接拦住，不让用户再走一遍四步才被拒。
//
// The per-user custom-strategy cap (admin's max_strategies_per_user). Regular users can't read it: only the admin
// endpoint returns it and the strategy API doesn't carry it. The one source is the backend's refusal on create,
// "... / at most N strategies allowed". N is remembered here (per user, for a day, so an admin change is picked up
// within a day); the strategies page then shows "count / cap" up front and stops a full user before the 4-step wizard.
import { readJson, writeJson } from './safeStorage'

const KEY = 'sl.stratLimit'
const TTL_MS = 24 * 3600 * 1000

type Saved = Record<string, { n: number; at: number }>

/** 从后端报错原文里认出上限 / the cap from the backend's refusal text, or null */
export function limitFromError(message: string): number | null {
  const m = /at most (\d+) strategies/i.exec(message) ?? /最多只能创建\s*(\d+)\s*个策略/.exec(message)
  const n = m ? Number(m[1]) : NaN
  return Number.isFinite(n) && n > 0 ? n : null
}

export function readStrategyLimit(userId: string | undefined): number | null {
  if (!userId) return null
  const hit = readJson<Saved>(KEY, {})[userId]
  return hit && Date.now() - hit.at < TTL_MS && hit.n > 0 ? hit.n : null
}

/** 认出上限就记下并返回 true / remember the cap if the message carries one */
export function learnStrategyLimit(userId: string | undefined, message: string): boolean {
  const n = limitFromError(message)
  if (!userId || n == null) return false
  const all = readJson<Saved>(KEY, {})
  all[userId] = { n, at: Date.now() }
  writeJson(KEY, all)
  return true
}
