// 操作日志的「一句话」：后端只给 {kind, params}，句子在这里按当前语言拼（设计 §5.3 / §6）。
//
// 规矩（老板要的是「简单易懂、一句大白话」）：
//   · 句子里不出现订单号、回执码、英文枚举（BUY / SELL_LIMIT / FAILED / MOBILE…）——这些都
//     翻成人话，原值只在详情抽屉的「原始字段」里给。认不出来的值（将来新增的设置项、兜底的
//     admin.other 字段名）照样显示原文：宁可难看也绝不丢（契约 §5.3 的「绝不丢」）。
//   · 指令失败 / 结果未知时句末跟一句翻好的原因（「原因：保证金不足」），券商原话只在详情里。
//   · 价格按值本身的小数位（同一句里的几个价格对齐到同一位数，至少两位；认得的品种不少于它的
//     报价精度，EURUSD 5 位），不加千分位；
//     金额（盈亏、余额）两位小数 + 千分位，盈亏带正负号；不带货币符号（按账户货币，美分账户
//     会大 100 倍——详情里注明）。
//   · 盈亏单独成一段 {pnl}，由组件染红绿；text 是同一句的纯文本（详情标题、单测都用它）。
//   · 缺的 params 键一律按 null（契约 §2.1「容错」），拼不出就退回该 kind 的通用说法。
//
// 每个 kind 一个渲染函数，表用 Record<ActivityKind, …>：后端加了 kind、这里忘了补，tsc 直接
// 报错（和 i18n.test 里 orders.action 那张表同一个套路）。
//
// The activity log's one-line sentence. The backend sends only {kind, params}; the
// sentence is built here in the current language (design §5.3 / §6). Rules: no order
// numbers, retcodes or English enums in the sentence (raw values live in the drawer);
// unrecognised values (future setting keys, the admin.other fallback) still show
// verbatim — ugly beats dropped. A failed / outcome-unknown instruction ends with a
// translated reason ("reason: not enough margin"); the raw broker text stays in the drawer.
// Prices keep their own decimals (aligned within one sentence, at least two, and never
// below a known symbol's quote precision — EURUSD 5), no grouping; money gets two decimals with grouping, P/L gets
// a sign; no currency symbol. P/L is its own {pnl} part so the component can colour it;
// `text` is the same sentence as plain text. Missing params read as null. One renderer
// per kind in a Record<ActivityKind, …>, so a kind added to the backend but not here
// fails tsc.
import type { TFunction } from 'i18next'
import type { ActivityItem, ActivityTag } from '../../../api/types'
import { obj, fmtPnl, str, lbl, type Rendered, type Part } from './events/kit'
import { isKind, R, kindName } from './events/renderers'

export { ACTIVITY_KINDS, pxDigits, symDigits, fmtPx, fmtLots, fmtAmount, fmtPnl } from './events/kit'
export type { ActivityKind, Part, Rendered } from './events/kit'
export { failReason } from './events/reasons'
export { SETTING_GROUPS } from './events/pieces'
export { kindName } from './events/renderers'
export { changeFieldLabel, changeValueText } from './events/changes'

/** 一行 → 一句话。认不出的 kind、或渲染时抛错（契约 §2.1：params 可能缺键、形状意外），
 *  都退回该 kind 的通用说法，而不是让整页崩掉。
 *  One row → one sentence. An unknown kind, or a renderer that throws on unexpected
 *  params (contract §2.1), falls back to the kind's generic name instead of breaking
 *  the page. */
export function renderEvent(item: ActivityItem, t: TFunction): Rendered {
  let parts: Part[]
  try {
    parts = isKind(item.kind) ? R[item.kind]({ t, p: obj(item.params) ?? {}, item }) : [t('admin.log.ev.unknown')]
  } catch {
    parts = [kindName(item.kind, t)]
  }
  return { parts, text: parts.map((x) => (typeof x === 'string' ? x : fmtPnl(x.pnl))).join('') }
}

// ---------- 句子旁边的小标签、谁操作 / chips beside the sentence, and the actor ----------
export type ChipTone = 'bad' | 'warn' | 'info' | 'muted'
export interface Chip {
  key: string
  label: string
  tone: ChipTone
}

const STATUS_TONE: Record<string, ChipTone> = { fail: 'bad', unknown: 'warn', pending: 'info', cancelled: 'muted' }
// partial / gone 已经写进句子，auto 在「谁操作」栏，不再重复成小标签
// partial / gone are in the sentence and auto is the actor column, so they get no chip
const TAG_TONE: Partial<Record<ActivityTag, ChipTone>> = {
  unprotected: 'bad', stopout: 'bad', revoked: 'warn', late: 'muted', backfill: 'muted', shared_login: 'muted',
}

/** 状态 + 标签 → 文字小标签（设计 §6：失败、结果未知、无止损、强平、授权失效、处理中、已撤回、补录…）。
 *  Status + tags → text chips (design §6). */
export function chipsFor(item: ActivityItem, t: TFunction): Chip[] {
  const out: Chip[] = []
  const st = STATUS_TONE[item.status]
  if (st) out.push({ key: `s:${item.status}`, label: t(`admin.log.status.${item.status}`), tone: st })
  for (const tag of item.tags ?? []) {
    const tone = TAG_TONE[tag]
    if (tone) out.push({ key: `t:${tag}`, label: t(`admin.log.tag.${tag}`), tone })
  }
  return out
}

/** 「谁操作」栏：本人 / 系统 / 自动仓管 / 券商（MT5）/ 管理员 X / 代理 X / 客服 X。/ The actor column. */
export function actorLabel(item: ActivityItem, t: TFunction): string {
  const a = item.actor
  if (a.type === 'admin' || a.type === 'agent' || a.type === 'support') {
    const name = str(a.name) ?? str(a.email)
    return name ? t(`admin.log.actor.${a.type}`, { name }) : t(`admin.log.actor.${a.type}Anon`)
  }
  return lbl(t, `admin.log.actor.${a.type}`, a.type)
}
