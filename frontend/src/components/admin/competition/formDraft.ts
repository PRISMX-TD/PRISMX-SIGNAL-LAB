// 比赛表单的纯逻辑：草稿形状、时间往返、门槛换算。从 CompetitionsPanel 拆出，组件与单测共用。
// Pure logic of the competition form (draft shape, time round-trip, gates), split out of CompetitionsPanel.
import { parseTime } from '../../../api/utils'
import type { CompetitionAdminRow, CompetitionEnrollment, CompetitionMetric, CompetitionTrack } from '../../../api/types'

// datetime-local <input> 往返：读时把 ISO 转成输入框要的本地时间字符串，
// 写时用 Date 解析输入框的本地时间字符串再转回 ISO——本地时区两头一致，
// 提交给后端的是标准 UTC ISO。
// datetime-local <input> round-trip: reading converts an ISO string to the
// local-time string the input wants; writing parses that local-time string
// back through Date into a UTC ISO string for the API. The local timezone
// cancels out on both ends.
// 后端给的是不带时区后缀的 naive UTC（如 2026-10-07T12:00:00），必须走 parseTime
// 补 Z；裸 new Date 会按本地时间解析，每编辑保存一次就平移一个 UTC 偏移量。
// The backend sends naive UTC without a zone suffix; parseTime appends Z. A bare
// new Date would read it as local time and every edit+save would shift the
// instant by the admin's UTC offset.
export function isoToLocalInput(iso: string | null): string {
  const d = parseTime(iso)
  if (!d || Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function localInputToIso(value: string): string | null {
  if (!value) return null
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return null
  return d.toISOString()
}

// 简介字数上限（后端 Text 列不限长，这只是防手滑的软上限）。
// Description length cap (the backend Text column is unbounded; this is a soft guard).
export const DESC_MAX = 20000

export interface FormDraft {
  name: string
  description: string
  metric: CompetitionMetric
  enrollment: CompetitionEnrollment
  regOpensAt: string
  regClosesAt: string
  startsAt: string
  endsAt: string
  prizeNote: string
  track: CompetitionTrack
  // 两个门槛在表单里是字符串（空串 = 跟随全局），提交时才转数字/null——
  // 数字输入框清空后是 ''，不是 0，两者语义完全不同。
  // Both gates are strings in the form (empty = follow the global settings) and
  // only become numbers/null on submit: a cleared number input is '', not 0, and
  // the two mean entirely different things.
  minBaselineUsd: string
  // 本金上限：空串 = 不设上限（全局没有上限，所以不是「跟随全局」）。
  // Capital ceiling: empty = none (there is no global ceiling to follow).
  maxBaselineUsd: string
  minTrades: string
  // 公开推广：开赛后仍可改 / public promotion: editable after draft
  publicView: boolean
  openAccountUrl: string
}

export const EMPTY_DRAFT: FormDraft = {
  name: '',
  description: '',
  metric: 'return_pct',
  enrollment: 'signup',
  regOpensAt: '',
  regClosesAt: '',
  startsAt: '',
  endsAt: '',
  prizeNote: '',
  track: 'real',
  minBaselineUsd: '',
  maxBaselineUsd: '',
  minTrades: '',
  publicView: false,
  openAccountUrl: '',
}

export function toFormDraft(c: CompetitionAdminRow): FormDraft {
  return {
    name: c.name,
    description: c.description ?? '',
    metric: c.metric,
    enrollment: c.enrollment,
    regOpensAt: isoToLocalInput(c.regOpensAt),
    regClosesAt: isoToLocalInput(c.regClosesAt),
    startsAt: isoToLocalInput(c.startsAt),
    endsAt: isoToLocalInput(c.endsAt),
    prizeNote: c.prizeNote ?? '',
    track: c.track,
    minBaselineUsd: c.minBaselineUsd == null ? '' : String(c.minBaselineUsd),
    maxBaselineUsd: c.maxBaselineUsd == null ? '' : String(c.maxBaselineUsd),
    minTrades: c.minTrades == null ? '' : String(c.minTrades),
    publicView: !!c.publicView,
    openAccountUrl: c.openAccountUrl ?? '',
  }
}

// 表单里的门槛 → 请求体：空串 = null（跟随全局），否则转数字。
// A gate field → request body: empty means null (follow the global settings),
// otherwise a number.
export function gateValue(raw: string): number | null {
  const v = raw.trim()
  return v === '' ? null : Number(v)
}

// 上下限组合的含义，给表单下方那行实时说明用；min > max 时返回 invalid，提交前拦下。
// 只填下限时不出说明——那就是原来的「最低本金」，旁边的提示已经讲清楚了。
// What the floor/ceiling pair means, for the live line under the fields; 'invalid'
// when min > max, which also blocks submit. A floor alone gets no line — that's the
// old minimum, already explained by the hint.
export type BaselineRange =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'exact'; usd: number }
  | { kind: 'between'; min: number; max: number }
  | { kind: 'maxOnly'; max: number }

export function baselineRange(minRaw: string, maxRaw: string): BaselineRange {
  const min = gateValue(minRaw)
  const max = gateValue(maxRaw)
  if (max == null || !Number.isFinite(max)) return { kind: 'none' }
  if (min == null || !Number.isFinite(min)) return { kind: 'maxOnly', max }
  if (min > max) return { kind: 'invalid' }
  return min === max ? { kind: 'exact', usd: max } : { kind: 'between', min, max }
}
