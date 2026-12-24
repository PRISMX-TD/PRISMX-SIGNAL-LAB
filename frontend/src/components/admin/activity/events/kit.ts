// 操作日志的句子零件：取值、数字、文案小件 / sentence parts: readers, numbers, copy helpers
import type { TFunction } from 'i18next'
import type { ActivityItem } from '../../../../api/types'
import { displaySymbol } from '../../../../api/utils'
import { resolvePriceDigits } from '../../../charts/chartConfig'

// 与后端 activity_feed.KINDS 一致（契约 §6 机器可读清单 53 种 + 客服台 rev 41 的 5 种 + 自动邮件 + 幸运轮盘 = 60 种）。
// Mirrors the backend's activity_feed.KINDS (contract §6's 53 kinds + the 5 support-desk kinds of rev 41, plus automated email and the lucky wheel = 60).
export const ACTIVITY_KINDS = [
  'user.register', 'user.login', 'user.email_verified', 'user.password_reset_requested', 'user.password_reset',
  'user.password_changed', 'user.nickname', 'user.phone_set',
  'plan.trial_claim', 'plan.invite_trial', 'plan.payment', 'plan.refund', 'plan.payment_issue', 'plan.auto_expire',
  'mt5.bind', 'mt5.reverify', 'mt5.unbind', 'mt5.revoked', 'user.api_token_reset',
  'trade.open', 'pending.place', 'pending.modify', 'pending.cancel', 'trade.close', 'auto.partial_tp',
  'sltp.modify', 'auto.sl', 'trade.other', 'trade.close_all', 'trade.corrected', 'deal.close',
  'deal.stopout_group', 'auto.settings',
  'admin.user_plan', 'admin.user_role', 'admin.user_attribution', 'admin.user_edit', 'admin.user_disable',
  'admin.user_enable', 'admin.verify_email', 'admin.bulk_edit', 'admin.setting', 'admin.gamification',
  'admin.invite_link', 'admin.agent_assign', 'agent.plan', 'admin.competition', 'admin.competition_participant',
  'admin.announcement', 'admin.email', 'admin.email_auto', 'admin.lucky', 'admin.ops', 'admin.ticket', 'admin.other',
  'support.view_customer', 'support.reveal_phone', 'support.search', 'support.action', 'support.follow_up',
] as const
export type ActivityKind = (typeof ACTIVITY_KINDS)[number]

export type Part = string | { pnl: number }
export interface Rendered {
  parts: Part[]
  text: string
}

export type P = Record<string, unknown>
export type Piece = Part[] | string | null | false | undefined
export interface Ctx {
  t: TFunction
  p: P
  item: ActivityItem
}

// ---------- 取值：缺键、类型不对一律当 null / readers: missing or mistyped reads as null ----------
export const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
export const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null)
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
export const obj = (v: unknown): P | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as P) : null)
export const pairOf = (v: unknown): [unknown, unknown] | null => (Array.isArray(v) && v.length === 2 ? [v[0], v[1]] : null)

// ---------- 数字 / numbers ----------
function decimalsOf(v: number): number {
  const s = String(v)
  if (s.includes('e')) return 5
  const frac = s.split('.')[1]
  return frac ? Math.min(frac.length, 5) : 0
}

/** 同一句里几个价格共用的小数位：取最长的那个，至少两位、最多五位。/ Shared decimals for prices in one sentence. */
export function pxDigits(...vals: (number | null)[]): number {
  let d = 2
  for (const v of vals) if (v != null) d = Math.max(d, decimalsOf(v))
  return Math.min(d, 5)
}

/**
 * 带品种的价格位数：品种自己的报价精度（图表页那张兜底表：EURUSD 5 位、USDJPY 3 位…）作下限，
 * 再与这一句里各价格本身的位数取大。于是 EURUSD 上「移除止盈（原 1.085）」读成「原 1.08500」，
 * 和同一品种别的行对齐；认不出的品种只在这一句里对齐。
 * Price decimals for a symbol: the symbol's own quote precision (the charts page's fallback
 * table: EURUSD 5, USDJPY 3…) is the floor, raised by the decimals of the prices in this
 * sentence. So on EURUSD "remove take profit (was 1.085)" reads "was 1.08500", matching the
 * symbol's other rows; an unknown symbol aligns within the sentence only.
 */
export function symDigits(sym: unknown, ...vals: (number | null)[]): number {
  const s = str(sym)
  const known = s ? resolvePriceDigits(s) : null
  return Math.min(5, Math.max(pxDigits(...vals), known ?? 0))
}

export function fmtPx(v: number, digits: number): string {
  return v.toFixed(digits)
}

/** 手数：至少两位小数（0.1 → 0.10），最多三位。/ Lots: at least two decimals, at most three. */
export function fmtLots(v: number): string {
  return v.toFixed(Math.min(3, Math.max(2, decimalsOf(v))))
}

/** 金额：两位小数 + 千分位，不带符号。/ Money: two decimals with grouping, unsigned. */
export function fmtAmount(v: number): string {
  return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/** 盈亏：带正负号；四舍五入后是 0 就不带号（不出现 -0.00）。/ Signed P/L; a rounded zero carries no sign. */
export function fmtPnl(v: number): string {
  const r = Math.round(v * 100) / 100
  const s = fmtAmount(Math.abs(r))
  return r > 0 ? `+${s}` : r < 0 ? `-${s}` : s
}

// ---------- 文案小件 / copy helpers ----------
/** 有就翻，没有就退回给定的原文（i18next 缺键时原样回 key）。/ Translate, or fall back when the key is missing. */
export function lbl(t: TFunction, key: string, fallback: string): string {
  const s = t(key)
  return s === key ? fallback : s
}

export const q = (t: TFunction, v: string) => t('admin.log.q', { v })
export const clip = (s: string, n = 40) => (s.length > n ? `${s.slice(0, n)}…` : s)
// 记录编号（uuid）对管理员没有意义，绝不进句子；原值在详情抽屉里。
// Record ids (uuids) mean nothing to an admin and never go into a sentence; the drawer has them.
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const capFirst = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s)
export const lowerFirst = (s: string) => (/^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s)
export const none = (t: TFunction) => t('admin.log.v.none')

function sideLabel(t: TFunction, side: unknown): string | null {
  const s = str(side)
  return s === 'BUY' || s === 'SELL' ? t(`admin.log.v.side.${s}`) : null
}

/** 「XAUUSD 买单 0.10 手」：哪一项没有就省掉哪一项。/ "XAUUSD buy 0.10 lots", omitting what's missing. */
export function subj(t: TFunction, sym: unknown, side: unknown, vol: unknown): string {
  const v = num(vol)
  // 品种名去掉券商后缀再显示：平仓 / 改单 / 已平仓事件带的是 MT5 的名字（XAUUSD.s），开仓带的是
  // 不带后缀的，同一笔交易前后两个名字（2026-11-16 体验报告 L5）。
  // Shown without the broker suffix: close / modify / closed-trade events carry MT5's name
  // (XAUUSD.s) while opens carry the bare one, so one trade read under two names.
  const s = str(sym)
  return [s ? displaySymbol(s) : s, sideLabel(t, side), v != null ? t('admin.log.x.lots', { v: fmtLots(v) }) : null].filter(Boolean).join(' ')
}

/** 句子骨架：head —— subject，tail1，tail2… / Skeleton: head — subject, tail1, tail2… */
export function sentence(t: TFunction, head: Piece, subject: string | null, tail: Piece[] = []): Part[] {
  const out: Part[] = head ? (typeof head === 'string' ? [head] : [...head]) : []
  if (subject) out.push(t('admin.log.sep'), subject)
  for (const x of tail) {
    if (!x || (Array.isArray(x) && x.length === 0)) continue
    out.push(t('admin.log.comma'), ...(typeof x === 'string' ? [x] : x))
  }
  return out
}

/** 「修改会员：」+ 若干项用「；」连起来。/ A heading followed by items joined with semicolons. */
export function listed(t: TFunction, headKey: string, items: string[], opts: Record<string, unknown> = {}): string {
  return t(headKey, opts) + items.join(t('admin.log.semi'))
}

export function pnlPiece(t: TFunction, pnl: unknown, pending: unknown, labelKey = 'admin.log.x.pnl'): Piece {
  const v = num(pnl)
  if (v != null) return [t(labelKey), ' ', { pnl: v }]
  return pending === true ? t('admin.log.x.pnlPending') : null
}

export function balancePiece(t: TFunction, bal: unknown): Piece {
  const v = num(bal)
  return v != null ? t('admin.log.x.balance', { v: fmtAmount(v) }) : null
}

/** 订单的结构化说明 → 括号里的固定文案（被拒 / 结果未知本身靠状态小标签说）。
 *  An order note → a fixed parenthetical (plain fail / unknown are said by the status chip). */
export function noteSuffix(t: TFunction, note: unknown): string {
  const n = str(note)
  return n === 'user_cancelled' || n === 'timeout' || n === 'timeout_unknown' ? t(`admin.log.x.note.${n}`) : ''
}

export function srcSuffix(t: TFunction, src: unknown): string {
  const s = str(src)
  return s === 'SIG' || s === 'STRAT' ? t(`admin.log.x.src.${s}`) : ''
}
