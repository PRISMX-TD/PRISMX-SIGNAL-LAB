// PVP-R 的指标定义与图形：输入照原 Pine 脚本（名字、顺序、默认值），颜色和线型在样式页。计算在 pvp.ts，画在 pvpPaint.ts。
// 图表只加载一段 K 线，而月度价值区、50 个周期的 POC 要更长的历史：图表左边缺的部分用小周期 K 线合成补上。
// The PVP-R indicator definition and its shapes: inputs as in the Pine script (names, order, defaults), colours and
// line styles in the style tab. The math is in pvp.ts, the painting in pvpPaint.ts.
// The chart loads only a stretch of bars while monthly value areas and 50 periods of POCs need more history:
// what is missing left of the chart is built from lower-timeframe bars.
import type { Candle } from '../../../api/types'
import { barSeconds } from './periods'
import { CRP_TZS } from './crp'
import { histRows, pvpEngine, pvpPlan, type EngineOut, type LoadPlan, type Prof, type PvpUnit, type VaBlock } from './pvp'
import type { CompOut, FillDef, IndCtx, IndDef, Inputs, LineDash, PlotDef } from './types'

const num = (inp: Inputs, k: string) => Number(inp[k])
const str = (inp: Inputs, k: string) => String(inp[k])
const on = (inp: Inputs, k: string) => inp[k] === true

// ── 画什么 / what to paint ──
export type PvpLevelKind = 'poc' | 'mit' | 'vah' | 'val'
export type PvpPos = 'tr' | 'tc' | 'tl' | 'mr' | 'ml' | 'br' | 'bc' | 'bl'
export interface PvpScene {
  // 直方图横条：横坐标 K 线下标（可为负 = 图表左边），a / b 下上价格，tr = 透明度 0–100
  // histogram bars: x in bar indices (negative = left of the chart), a / b bottom and top price, tr = transparency 0–100
  bars: { i1: number; i2: number; a: number; b: number; up: boolean; tr: number }[]
  // 轮廓线与基线；up 为 null = 用「线」的颜色 / outlines and base lines; up null = the "line" colour
  lines: { pts: [number, number][]; up: boolean | null }[]
  boxes: { i1: number; i2: number; top: number; bottom: number; text: string }[]
  levels: { i1: number; i2: number; p: number; k: PvpLevelKind }[]
  tags: { i: number; p: number; text: string; k: PvpLevelKind; below: boolean }[]
  tagSize: number
  boxBorder: number
  table: { pos: PvpPos; size: number; rows: PvpTableRow[] } | null
  // 颜色与线型由引擎按样式页填好（null = 关掉了）/ colours and line styles filled in by the engine from the style tab (null = hidden)
  color?: Partial<Record<PvpColorKey, string | null>>
  line?: Partial<Record<PvpLevelKind | 'line', { width: number; dash: LineDash }>>
}
// v 缺省 = 整行标题（两列合并）/ no v = a title row across both columns
export interface PvpTableRow { k: string; v?: string; head?: boolean; tone?: 'up' | 'down' }
export type PvpColorKey = 'up' | 'dn' | 'line' | 'box' | 'boxBorder' | 'boxText' | PvpLevelKind
// 颜色键 → 样式来源 / colour key → where its style comes from
export const PVP_COLORS: Record<PvpColorKey, string> = {
  up: 'f:up', dn: 'f:dn', line: 'p:outline', poc: 'p:poc', mit: 'p:mit', vah: 'p:vah', val: 'p:val', box: 'f:vaBox', boxBorder: 'f:vaBrd', boxText: 'f:vaTxt',
}

const SIZES: Record<string, number> = { tiny: 9, small: 11, normal: 13, large: 16 }
const TAG: Record<PvpUnit, string> = { minute: 'm', hour: 'h', day: 'd', week: 'w', month: 'M', custom: 's', rolling: 'r' }
const TITLE: Record<PvpUnit, string> = { minute: 'm', hour: 'H', day: 'D', week: 'W', month: 'M', custom: 'S', rolling: 'R' }
// 图例等处读的文字 / table texts (charts.ind.mk.*)
export const PVP_MK = ['pv_va', 'pv_day', 'pv_week', 'pv_month', 'pv_cur', 'pv_prev', 'pv_early', 'pv_bias', 'pv_above', 'pv_below', 'pv_inside', 'pv_bullPD', 'pv_bullFA', 'pv_bearPD', 'pv_bearFA', 'pv_bal']

const pos = (c: number, vh: number | null, vl: number | null): Pick<PvpTableRow, 'v' | 'tone'> =>
  vh == null || vl == null ? { v: '–' } : c > vh ? { v: 'mk.pv_above', tone: 'up' } : c < vl ? { v: 'mk.pv_below', tone: 'down' } : { v: 'mk.pv_inside' }

// 偏向：开在上期价值区外并守在外面 = 顺势（PD），开在外面又回到区内 = 反向（FA）
// Bias: opened outside the previous value area and stayed out = with it (PD); opened outside and came back in = against it (FA)
export function pvpBias(o: number | null, c: number, vh: number | null, vl: number | null, pd: boolean, fa: boolean): Pick<PvpTableRow, 'v' | 'tone'> {
  if (o == null || vh == null || vl == null) return { v: '–' }
  if (pd && o > vh && c > vh) return { v: 'mk.pv_bullPD', tone: 'up' }
  if (fa && o < vl && c >= vl) return { v: 'mk.pv_bullFA', tone: 'up' }
  if (pd && o < vl && c < vl) return { v: 'mk.pv_bearPD', tone: 'down' }
  if (fa && o > vh && c <= vh) return { v: 'mk.pv_bearFA', tone: 'down' }
  return { v: 'mk.pv_bal' }
}

function tableRows(va: VaBlock[], c: number, inp: Inputs): PvpTableRow[] {
  const rows: PvpTableRow[] = [{ k: 'PVP', v: 'mk.pv_va', head: true }]
  const pd = on(inp, 'pvPD')
  const fa = on(inp, 'pvFA')
  ;['mk.pv_day', 'mk.pv_week', 'mk.pv_month'].forEach((k, j) => {
    const a = va[j]
    rows.push({ k, head: true })
    if (on(inp, 'pvTCur')) rows.push({ k: 'mk.pv_cur', ...pos(c, a.cVH, a.cVL) })
    if (on(inp, 'pvTPrev')) rows.push({ k: 'mk.pv_prev', ...pos(c, a.pVH, a.pVL) })
    if (on(inp, 'pvTEarly')) rows.push({ k: 'mk.pv_early', ...pos(c, a.eVH, a.eVL) })
    if (pd || fa) rows.push({ k: 'mk.pv_bias', ...pvpBias(a.op, c, a.pVH, a.pVL, pd, fa) })
  })
  return rows
}

// 引擎结果 → 要画的东西（原脚本 Drawing 一节）/ engine result → what to paint (the script's Drawing section)
export function pvpScene(r: EngineOut, inp: Inputs, x: { xNow: number; close: number; chartSec: number }): PvpScene {
  const unit = str(inp, 'pvUnit') as PvpUnit
  const mult = num(inp, 'pvMult')
  const rolling = unit === 'rolling'
  const { xNow } = x
  const I = r.F.i
  const mode = str(inp, 'volMode') as 'updown' | 'total' | 'delta'
  const style = str(inp, 'pvStyle')
  const showHist = on(inp, 'showVP')
  const histN = num(inp, 'pvHist')
  const showDev = on(inp, 'pvDev')
  const nShown = Math.max(1, histN + (showDev ? 1 : 0))
  const hopt = { mode, lenPct: num(inp, 'pvLen'), heatPeak: num(inp, 'pvHeat'), heatFall: num(inp, 'pvFall'), dispRows: Math.max(8, Math.floor(460 / nShown / (mode === 'updown' ? 2 : 1))) }
  const perTag = `${mult > 1 && unit !== 'custom' && !rolling ? mult : ''}${TAG[unit]}`
  const s: PvpScene = { bars: [], lines: [], boxes: [], levels: [], tags: [], tagSize: SIZES[str(inp, 'lblSize')] ?? 11, boxBorder: num(inp, 'pvBrdW'), table: null }

  const hist = (p: Prof, i0: number, nBars: number) => {
    if (!showHist || style === 'pvSimple') return
    const rows = histRows(p, nBars, hopt)
    const nb = rows.length
    if (nb === 0) return
    const y = (row: number) => p.base + row * p.step
    if (style !== 'pvLine') {
      for (let i = 0; i < nb;) {
        const a = rows[i]
        let j = i
        while (j + 1 < nb && rows[j + 1].len === a.len && rows[j + 1].up === a.up && rows[j + 1].tr === a.tr && rows[j + 1].lenU === a.lenU) j++
        if (a.len > 0) {
          const bar = { a: y(a.r0), b: y(rows[j].r1), tr: a.tr }
          if (mode === 'updown') {
            if (a.lenU > 0) s.bars.push({ ...bar, i1: i0, i2: i0 + a.lenU, up: true })
            if (a.len > a.lenU) s.bars.push({ ...bar, i1: i0 + a.lenU, i2: i0 + a.len, up: false })
          } else s.bars.push({ ...bar, i1: i0, i2: i0 + a.len, up: a.up })
        }
        i = j + 1
      }
    }
    if (style === 'pvLine' || style === 'pvBoth') {
      const top = y(p.n)
      const multi = str(inp, 'pvLineCol') === 'updown'
      const stepped = str(inp, 'pvShape') === 'pvStepped'
      s.lines.push({ pts: [[i0, p.base], [i0, top]], up: null })
      let side = rows[nb - 1].up
      let pts: [number, number][] = [[i0, top]]
      for (let j = nb - 1; j >= 0; j--) {
        const a = rows[j]
        const xr = i0 + Math.max(1, a.len)
        if (multi && a.up !== side) {
          s.lines.push({ pts, up: side })
          pts = [pts[pts.length - 1]]
          side = a.up
        }
        if (stepped) pts.push([xr, y(a.r1)], [xr, y(a.r0)])
        else pts.push([xr, (y(a.r0) + y(a.r1)) / 2])
      }
      pts.push([i0, p.base])
      s.lines.push({ pts, up: multi ? side : null })
    }
  }
  const vaBox = (p: Prof, i0: number, x2: number, tag: string) => {
    if (showHist && style === 'pvSimple') s.boxes.push({ i1: i0, i2: Math.max(i0, x2), top: p.vah, bottom: p.val, text: on(inp, 'pvBoxLbl') ? tag : '' })
  }
  const level = (i1: number, i2: number, p: number, k: PvpLevelKind, text: string | null) => {
    s.levels.push({ i1, i2: Math.max(i1, i2), p, k })
    if (text != null) s.tags.push({ i: i2, p, text, k, below: k === 'val' })
  }
  const showLbl = on(inp, 'pvLbl')
  const drawPoc = on(inp, 'pvPoc')
  const drawVah = on(inp, 'pvVah')
  const drawVal = on(inp, 'pvVal')

  // 进行中的周期 / the developing profile
  if (showDev && r.dev) {
    const d = r.dev
    const theo = rolling ? num(inp, 'pvRoll') : theoBars(unit, mult, str(inp, 'pvSes'), x.chartSec)
    const tag = `c${perTag}`
    hist(d, d.i0, Math.max(xNow - d.i0 + 1, Math.floor(r.lastBars ?? theo)))
    vaBox(d, d.i0, xNow, tag)
    if (drawPoc) level(d.i0, xNow, d.poc, 'poc', showLbl ? `${tag}POC` : null)
    if (drawVah) level(d.i0, xNow, d.vah, 'vah', showLbl ? `${tag}VAH` : null)
    if (drawVal) level(d.i0, xNow, d.val, 'val', showLbl ? `${tag}VAL` : null)
  }

  // 走完的周期，新到旧 / completed periods, newest first
  const allLbl = str(inp, 'pvScope') === 'pvAllLv'
  const extVA = on(inp, 'pvExtVa')
  const extPoc = on(inp, 'pvExtPoc')
  if (!rolling) {
    for (let k = 0; k < r.hist.length; k++) {
      const p = r.hist[r.hist.length - 1 - k]
      const age = k + 1
      const b0 = I[p.f0]
      const b1 = I[p.f1]
      if (b0 < xNow - 9000) continue
      const shown = age <= histN
      const lbl = showLbl && (age <= 2 || allLbl)
      const tag = age === 1 ? `p${perTag}` : age === 2 ? `ep${perTag}` : perTag
      const sfx = age > 2 ? `[${age}]` : ''
      const xPer = age === 1 && on(inp, 'pvExtPrev') ? xNow : b1
      if (shown) {
        hist(p, b0, b1 - b0 + 1)
        vaBox(p, b0, xPer, tag + sfx)
      }
      if (drawPoc) {
        const mit = p.pocMit != null
        const fresh = !mit || (age === 1 && on(inp, 'pvKeepPrev')) || (age === 2 && on(inp, 'pvKeepEarly'))
        if (!(on(inp, 'pvHideMit') && mit && age > 2)) {
          level(b0, extPoc ? (p.pocMit != null ? I[p.pocMit] : xNow) : b1, p.poc, fresh ? 'poc' : 'mit', lbl ? `${tag}POC${sfx}` : null)
        }
      }
      if (shown || extVA) {
        if (drawVah) level(b0, extVA ? (p.vahMit != null ? I[p.vahMit] : xNow) : xPer, p.vah, 'vah', lbl ? `${tag}VAH${sfx}` : null)
        if (drawVal) level(b0, extVA ? (p.valMit != null ? I[p.valMit] : xNow) : xPer, p.val, 'val', lbl ? `${tag}VAL${sfx}` : null)
      }
    }
  }
  if (on(inp, 'pvTbl')) s.table = { pos: str(inp, 'pvTblPos') as PvpPos, size: SIZES[str(inp, 'pvTblSize')] ?? 11, rows: tableRows(r.va, x.close, inp) }
  return s
}

// 一个完整周期理论上有几根图表 K 线 / how many chart bars a full period should have
function theoBars(unit: PvpUnit, mult: number, ses: string, chartSec: number): number {
  if (unit === 'custom') {
    const m = /^\s*(\d{2})(\d{2})\s*-\s*(\d{2})(\d{2})\s*$/.exec(ses)
    const mins = m ? (((+m[3] * 60 + +m[4]) - (+m[1] * 60 + +m[2]) + 1440) % 1440) : 0
    return Math.max(1, (mins * 60) / chartSec)
  }
  const sec = { minute: 60, hour: 3600, day: 86400, week: 604800, month: 2628000 }[unit as 'day'] ?? 86400
  return (mult * sec) / chartSec
}

// ── 取数 / loading ──
const DAY = 86400
// 先取最近这么多根（三页，马上能画），再往前补 / the newest bars first (three pages, enough to draw at once), then further back
const NEAR = 2900
// 主要小周期最多往前多少根的时长；1 / 5 分钟线根数多，少一些 / how far back the main lower timeframe goes, in bars; less for 1m / 5m
const capOf = (sec: number) => (sec < 900 ? 12000 : 17280)
const OLD_CAP = 12000
const MAX_DAYS = 680
// 表格要当月 + 前三个整月（上上月的细格要用再前一个月的高低）/ the table needs this month plus three full ones (the early-previous month's lattice comes from the month before it)
const TABLE_DAYS = 126

export function pvpNeedDays(inp: Inputs, chartSec: number): number {
  const mult = num(inp, 'pvMult')
  const unit = str(inp, 'pvUnit') as PvpUnit
  // 一个周期约多少自然日（含周末）/ calendar days per period, weekends included
  const per = { minute: (mult / 1440) * 1.5, hour: (mult / 24) * 1.5, day: mult * 1.45, week: mult * 7, month: mult * 31, custom: 1.45, rolling: (num(inp, 'pvRoll') * chartSec * 1.5) / DAY }[unit] ?? 1.45
  const n = unit === 'rolling' ? 1 : Math.max(on(inp, 'pvPoc') ? num(inp, 'pvTrack') : 1, num(inp, 'pvHist')) + 2
  return Math.min(MAX_DAYS, Math.max(per * n + 3, on(inp, 'pvTbl') ? TABLE_DAYS : 0))
}

function load(ctx: IndCtx, plan: LoadPlan, need: number): { a: Candle[] | null; b: Candle[] | null } {
  const { bars, intrabar } = ctx
  if (!plan.a || !intrabar || !ctx.symbol) return { a: null, b: null }
  const chartSec = barSeconds(ctx.interval)
  const now = Date.now() / 1000
  const last = bars[bars.length - 1].t
  const get = (code: string, sec: number, days: number, cap: number) => {
    // 起点对齐到整天，一天之内不变，不会反复重取；回放很久以前时也不无限往前翻
    // The start snaps to a whole day so it stays put within a day (no refetching); replaying far back doesn't page without end
    const t0 = Math.max(Math.floor((last - days * DAY) / DAY) * DAY, Math.floor((now - 2 * cap * sec) / DAY) * DAY)
    if (t0 >= last) return null
    return intrabar(code, t0, `pvpr|${code}|${t0}`, { max: Math.ceil((now + chartSec - t0) / sec) + 10, partial: true, any: true })
  }
  const { code, sec } = plan.a
  const cap = capOf(sec)
  const full = Math.min(need, (cap * sec) / DAY)
  const near = Math.min(full, (NEAR * sec) / DAY)
  const first = get(code, sec, near, cap)
  if (!first) return { a: null, b: null }
  const all = near < full ? get(code, sec, full, cap) : first
  if (!all) return { a: first, b: null }
  if (!plan.b) return { a: all, b: null }
  const old = Math.min(need, (OLD_CAP * plan.b.sec) / DAY)
  return { a: all, b: old > full + 1 ? get(plan.b.code, plan.b.sec, old, OLD_CAP) : null }
}

export function pvprCompute(ctx: IndCtx, inp: Inputs): CompOut {
  const { bars, interval, digits } = ctx
  const n = bars.length
  if (n === 0) return {}
  const chartSec = barSeconds(interval)
  const plan = pvpPlan(str(inp, 'pvRes'), str(inp, 'pvCalc') === 'pvLight', interval)
  const { a, b } = load(ctx, plan, pvpNeedDays(inp, chartSec))
  const r = pvpEngine({ bars, interval, a, b, plan, symbol: ctx.symbol ?? '' }, {
    ticks: str(inp, 'rowLayout') === 'ticks', rowSize: num(inp, 'pvRows'), tick: 10 ** -Math.max(0, Math.min(10, digits)), vaPct: num(inp, 'vaPct'),
    unit: str(inp, 'pvUnit') as PvpUnit, mult: num(inp, 'pvMult'), merge: on(inp, 'pvMerge'), keep: Math.max(num(inp, 'pvTrack'), num(inp, 'pvHist')) + 1,
    rollLen: num(inp, 'pvRoll'), ses: str(inp, 'pvSes'), tz: str(inp, 'pvTz'),
  })
  if (!r) return {}
  // 数据窗口：每根 K 线的小周期根数、当时上一个周期的 POC / VAH / VAL / data window: intrabars per bar and the then-previous period's levels
  const ib = new Array<number | null>(n).fill(null)
  const lv = [0, 1, 2].map(() => new Array<number | null>(n).fill(null))
  const F = r.F
  const f0 = F.t.length - n
  let h = -1
  for (let k = 0; k < n; k++) {
    ib[k] = F.u0[f0 + k + 1] - F.u0[f0 + k]
    while (h + 1 < r.hist.length && r.hist[h + 1].f1 < f0 + k) h++
    if (h >= 0) { const p = r.hist[h]; lv[0][k] = p.poc; lv[1][k] = p.vah; lv[2][k] = p.val }
  }
  return { ib, pPoc: lv[0], pVah: lv[1], pVal: lv[2], __x: { pvp: pvpScene(r, inp, { xNow: n - 1, close: bars[n - 1].c, chartSec }) } }
}

// ── 定义 / definition ──
const fill = (key: string, color: string, opacity: number, label: string): FillDef => ({ key, a: '', b: '', color, opacity, label })
const line = (key: string, color: string, label: string, width: number, dash: LineDash): PlotDef => ({ key, kind: 'line', color, label, width, dash, shape: true, noLegend: true })
const data = (key: string, color: string, label: string): PlotDef => ({ key, kind: 'line', color, label, shape: true, noLegend: true, data: true })
const POSITIONS: PvpPos[] = ['tr', 'tc', 'tl', 'mr', 'ml', 'br', 'bc', 'bl']
const FONT_OPTS = ['tiny', 'small', 'normal', 'large']

export const PVPR_DEF: IndDef = {
  id: 'pvpr', abbr: 'PVP', group: 'volume', overlay: true, noTf: true, keepColors: true,
  inputs: [
    { key: 'pvMult', kind: 'int', def: 1, min: 1, max: 1440, sec: 'pvIn' },
    { key: 'pvUnit', kind: 'select', def: 'day', options: ['minute', 'hour', 'day', 'week', 'month', 'custom', 'rolling'] },
    { key: 'volMode', kind: 'select', def: 'delta', options: ['updown', 'total', 'delta'] },
    { key: 'vaPct', kind: 'int', def: 70, min: 1, max: 100 },
    { key: 'pvRes', kind: 'select', def: 'm15', options: ['auto', 'm1', 'm3', 'm5', 'm15', 'm30', 'h1', 'h4', 'resChart'], tip: true },
    { key: 'pvRoll', kind: 'int', def: 300, min: 10, max: 5000, tip: true },
    { key: 'pvCalc', kind: 'select', def: 'pvFull', options: ['pvFull', 'pvLight'], tip: true },

    { key: 'pvLen', kind: 'int', def: 35, min: 1, max: 100, sec: 'pvShapeSec', tip: true },
    { key: 'rowLayout', kind: 'select', def: 'rows', options: ['rows', 'ticks'] },
    { key: 'pvRows', kind: 'int', def: 128, min: 1, max: 100000, tip: true },

    { key: 'pvDev', kind: 'bool', def: true, sec: 'pvHistSec', tip: true },
    { key: 'pvHist', kind: 'int', def: 3, min: 0, max: 20, tip: true },
    { key: 'pvMerge', kind: 'bool', def: true, tip: true },
    { key: 'pvVah', kind: 'bool', def: true },
    { key: 'pvVal', kind: 'bool', def: true },
    { key: 'pvExtVa', kind: 'bool', def: false, tip: true },
    { key: 'pvPoc', kind: 'bool', def: true, tip: true },
    { key: 'pvTrack', kind: 'int', def: 50, min: 1, max: 200, tip: true },
    { key: 'pvExtPoc', kind: 'bool', def: true, tip: true },
    { key: 'pvHideMit', kind: 'bool', def: false, tip: true },
    { key: 'pvKeepPrev', kind: 'bool', def: true, tip: true },
    { key: 'pvKeepEarly', kind: 'bool', def: true, tip: true },
    { key: 'pvExtPrev', kind: 'bool', def: true, tip: true },

    { key: 'pvTz', kind: 'select', def: 'UTC+8', options: CRP_TZS, sec: 'pvSesSec' },
    { key: 'pvSes', kind: 'text', def: '0900-1700' },

    { key: 'showVP', kind: 'bool', def: true, sec: 'pvStyleSec', tip: true },
    { key: 'pvStyle', kind: 'select', def: 'pvBars', options: ['pvLine', 'pvBars', 'pvBoth', 'pvSimple'], tip: true },
    { key: 'pvShape', kind: 'select', def: 'pvConnected', options: ['pvConnected', 'pvStepped'], tip: true },
    { key: 'pvLineCol', kind: 'select', def: 'updown', options: ['updown', 'pvSingle'], tip: true },
    { key: 'pvHeat', kind: 'int', def: 30, min: 0, max: 100, tip: true },
    { key: 'pvFall', kind: 'float', def: 0.5, min: 0.05, max: 5, step: 0.05, tip: true },

    { key: 'pvBoxLbl', kind: 'bool', def: true, sec: 'pvSimpleSec', tip: true },
    { key: 'pvBrdW', kind: 'int', def: 0, min: 0, max: 4, tip: true },

    { key: 'pvLbl', kind: 'bool', def: true, sec: 'pvLblSec', tip: true },
    { key: 'pvScope', kind: 'select', def: 'pvCurPrev', options: ['pvCurPrev', 'pvAllLv'], tip: true },
    { key: 'lblSize', kind: 'select', def: 'small', options: FONT_OPTS },

    { key: 'pvTbl', kind: 'bool', def: true, sec: 'pvTblSec' },
    { key: 'pvTblPos', kind: 'select', def: 'tr', options: POSITIONS },
    { key: 'pvTblSize', kind: 'select', def: 'small', options: FONT_OPTS },
    { key: 'pvTCur', kind: 'bool', def: true },
    { key: 'pvTPrev', kind: 'bool', def: true },
    { key: 'pvTEarly', kind: 'bool', def: true, tip: true },
    { key: 'pvPD', kind: 'bool', def: true, tip: true },
    { key: 'pvFA', kind: 'bool', def: true, tip: true },
  ],
  plots: [
    line('poc', '#f23645', 'poc', 2, 'solid'), line('mit', '#787b86', 'pvMit', 2, 'solid'),
    line('vah', '#b2b5be', 'vah', 1, 'dashed'), line('val', '#b2b5be', 'val', 1, 'dashed'),
    line('outline', '#d1d4dc', 'pvLine', 1, 'solid'),
    data('ib', '#d1d4dc', 'pvIb'), data('pPoc', '#f23645', 'pvPPoc'), data('pVah', '#b2b5be', 'pvPVah'), data('pVal', '#b2b5be', 'pvPVal'),
  ],
  fills: [
    fill('up', '#1848cc', 100, 'upVol'), fill('dn', '#3179f5', 100, 'downVol'),
    fill('vaBox', '#787b86', 15, 'pvBox'), fill('vaBrd', '#787b86', 50, 'pvBrd'), fill('vaTxt', '#d1d4dc', 100, 'pvTxt'),
  ],
  title: (inp) => {
    const u = str(inp, 'pvUnit') as PvpUnit
    return u === 'rolling' ? `R${inp.pvRoll} ${inp.pvRows}` : u === 'custom' ? `S ${inp.pvRows}` : `${inp.pvMult}${TITLE[u] ?? 'D'} ${inp.pvRows}`
  },
  // 旧版参数（周期一个选项、行数 24）换成新版：周期照旧，其余用新默认值；按跳动点数分行的保留原数
  // Old settings (one period option, 24 rows) → new: the period carries over, the rest take the new defaults; a ticks-per-row value is kept
  migrate: (raw) => {
    if (raw.pvUnit !== undefined || typeof raw.period !== 'string') return raw
    const unit = ({ h1: 'hour', h4: 'hour', d1: 'day', w1: 'week', mn1: 'month' } as Record<string, string>)[raw.period]
    return {
      ...raw, ...(unit ? { pvUnit: unit, pvMult: raw.period === 'h4' ? 4 : 1 } : {}),
      ...(raw.rowLayout === 'ticks' && typeof raw.rowSize === 'number' ? { pvRows: raw.rowSize } : {}),
    }
  },
  compute: pvprCompute,
}
