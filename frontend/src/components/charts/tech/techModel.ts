// 技术评级卡片 / 完整面板用的纯计算：把 techRating 的结果整理成「最后一根」的摘要（三个分数与档位、
// 买 / 中性 / 卖计数、明细、最近的评级轨迹）、AI 解读要用的状态、枢轴点表、日均波幅。
// Pure helpers for the technical-rating card and panel: the last-bar summary from techRating (scores,
// bands, buy / neutral / sell counts, members, the recent band trail), the state behind the AI note,
// the pivot table and the average daily range.
import type { Candle } from '../../../api/types'
import { pivots, type PivotKind } from '../ind/math'
import { ratingBand, techRating, type TechItem } from '../ind/math3'
import { brokerDay } from '../ind/periods'

export type Band = 0 | 1 | 2 | 3 | 4
// 多周期一览条 / the multi-timeframe strip
export const TECH_TFS = ['5', '15', '30', '60', '240', 'D', 'W'] as const
// 卡片上可选的周期；chart = 跟随图表 / card choices; chart = follow the chart
export const CARD_TFS = ['chart', '15', '60', '240', 'D'] as const
export type CardTf = typeof CARD_TFS[number]
export const BAND_KEYS = ['strongSell', 'sell', 'neutral', 'buy', 'strongBuy'] as const

// 只算最近这么多根：200 均线预热足够，又不至于每 30 秒把几千根重算一遍
// Only the newest bars are used: plenty of warm-up for a 200 MA without recomputing thousands every 30 s
const USE_BARS = 700
const MIN_BARS = 30
export const TRAIL_LEN = 24

export interface Tally { sell: number; neutral: number; buy: number }
export interface TechSummary {
  all: number | null
  ma: number | null
  osc: number | null
  band: Band | null
  maBand: Band | null
  oscBand: Band | null
  counts: { all: Tally; ma: Tally; osc: Tally }
  items: TechItem[]
  rsi: number | null
  adx: number | null
  // 最近 TRAIL_LEN 根的总评档位，旧 → 新 / overall band of the last TRAIL_LEN bars, old → new
  trail: (Band | null)[]
  // 当前档位已经连续多少根 / how many bars the current band has held
  streak: number
  t: number
}

const tally = (items: TechItem[], group?: 'ma' | 'osc'): Tally => {
  const r = { sell: 0, neutral: 0, buy: 0 }
  for (const x of items) {
    if (x.action == null || (group && x.group !== group)) continue
    if (x.action > 0) r.buy++
    else if (x.action < 0) r.sell++
    else r.neutral++
  }
  return r
}

export function summarize(bars: readonly Candle[] | null): TechSummary | null {
  if (!bars || bars.length < MIN_BARS) return null
  const use = bars.length > USE_BARS ? bars.slice(-USE_BARS) : (bars as Candle[])
  const r = techRating(use)
  const n = use.length
  const last = <T,>(x: T[]) => x[n - 1]
  const all = last(r.all)
  const bands = r.all.map(ratingBand)
  const band = bands[n - 1]
  let streak = 0
  if (band != null) for (let i = n - 1; i >= 0 && bands[i] === band; i--) streak++
  const val = (id: string) => r.items.find((x) => x.id === id)?.value ?? null
  return {
    all, ma: last(r.ma), osc: last(r.osc),
    band, maBand: ratingBand(last(r.ma)), oscBand: ratingBand(last(r.osc)),
    counts: { all: tally(r.items), ma: tally(r.items, 'ma'), osc: tally(r.items, 'osc') },
    items: r.items,
    rsi: val('rsi'), adx: val('adx'),
    trail: bands.slice(-TRAIL_LEN),
    streak,
    t: use[n - 1].t,
  }
}

// AI 解读按「状态」取：三个档位 + RSI 区间 + 趋势强弱（后端 services/tech_note.py 同一套编号）
// The AI note is keyed by state: three bands, the RSI zone and trend strength (same indices as the backend)
export interface NoteState { overall: Band; ma: Band; osc: Band; rsi: 0 | 1 | 2; adx: 0 | 1 }
export function noteState(s: TechSummary | null): NoteState | null {
  if (!s || s.band == null || s.maBand == null || s.oscBand == null) return null
  return {
    overall: s.band, ma: s.maBand, osc: s.oscBand,
    rsi: s.rsi == null ? 1 : s.rsi < 30 ? 0 : s.rsi > 70 ? 2 : 1,
    adx: s.adx != null && s.adx >= 25 ? 1 : 0,
  }
}
export const noteSig = (s: NoteState) => `${s.overall}${s.ma}${s.osc}${s.rsi}${s.adx}`

// 明细行 → 图表指标（「加到图表」）：指标类型 + 要覆盖的参数
// A member row → the chart indicator it adds: type plus the inputs to override
export function itemIndicator(id: string): { type: string; inputs: Record<string, number> } | null {
  const m = /^(sma|ema|vwma|hma)(\d+)$/.exec(id)
  if (m) return { type: m[1], inputs: { len: Number(m[2]) } }
  switch (id) {
    case 'ichimoku': return { type: 'ichimoku', inputs: {} }
    case 'stoch': return { type: 'stoch', inputs: { kSmooth: 3 } }
    case 'adx': return { type: 'dmi', inputs: {} }
    case 'bbp': return { type: 'bbpower', inputs: {} }
    case 'rsi': case 'cci': case 'ao': case 'mom': case 'macd': case 'stochrsi': case 'willr': case 'uo':
      return { type: id, inputs: {} }
    default: return null
  }
}
// 行名后面括号里的参数 / the parameters shown after a row's name
export function itemParams(id: string): string {
  const m = /^(?:sma|ema|vwma|hma)(\d+)$/.exec(id)
  if (m) return m[1]
  return ({
    ichimoku: '9, 26, 52, 26', rsi: '14', stoch: '14, 3, 3', cci: '20', adx: '14', mom: '10', macd: '12, 26',
    stochrsi: '3, 3, 14, 14', willr: '14', uo: '7, 14, 28',
  } as Record<string, string>)[id] ?? ''
}

// ── 枢轴点：用上一个交易日的高低收 / pivot points from the previous trading day ──
export const PIVOT_KINDS: PivotKind[] = ['traditional', 'fibonacci', 'camarilla', 'woodie', 'classic']
export const PIVOT_ROWS = ['r3', 'r2', 'r1', 'p', 's1', 's2', 's3'] as const
export type PivotRow = typeof PIVOT_ROWS[number]
export function pivotTable(daily: readonly Candle[] | null): Record<PivotKind, Record<PivotRow, number | null>> | null {
  if (!daily || daily.length < 2) return null
  const use = daily.slice(-3)
  const out = {} as Record<PivotKind, Record<PivotRow, number | null>>
  for (const kind of PIVOT_KINDS) {
    const lv = pivots(use as Candle[], brokerDay, kind)
    const i = use.length - 1
    out[kind] = { r3: lv.r3[i], r2: lv.r2[i], r1: lv.r1[i], p: lv.p[i], s1: lv.s1[i], s2: lv.s2[i], s3: lv.s3[i] }
  }
  return out
}

// ── 日均波幅：前 n 个完整交易日的平均高低差，和今天已经走出的幅度
// Average daily range: the mean high-low of the previous n completed days, and today's range so far
export function dailyRange(daily: readonly Candle[] | null, n = 14): { adr: number; today: number; pct: number } | null {
  if (!daily || daily.length < n + 1) return null
  const today = daily[daily.length - 1]
  let sum = 0
  for (let i = daily.length - 1 - n; i < daily.length - 1; i++) sum += daily[i].h - daily[i].l
  const adr = sum / n
  if (!(adr > 0)) return null
  const rg = today.h - today.l
  return { adr, today: rg, pct: (rg / adr) * 100 }
}
