import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Candle } from '../../../api/types'
import { computeAll } from './compute'
import { brokerBucketStart, brokerOffsetSec } from '../intervals'
import { brokerDay } from './periods'
import { fineOf, foldBars, gridOf, histRows, profOf, pvpEngine, pvpPlan, resetPvpCache, valueArea, type EngineOpt, type Units } from './pvp'
import { PVPR_DEF, pvpBias, pvpNeedDays, type PvpScene, type PvpTableRow } from './pvpView'
import { pvpTableLayout } from './pvpPaint'
import { defaultInputs } from './registry'
import { cleanInputs } from './store'
import type { IndInstance, Inputs } from './types'

// 15 分钟线，周末跳空，价格都是 0.01 的整数倍 / 15m bars with weekend gaps, prices in whole 0.01 steps
function m15(days: number, seed = 7, t0 = Date.UTC(2026, 8, 6, 21) / 1000): Candle[] {
  let x = seed
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648)
  const r2 = (v: number) => Math.round(v * 100) / 100
  const out: Candle[] = []
  let c = 2600
  for (let i = 0; i < days * 96; i++) {
    const t = t0 + i * 900
    const wd = new Date((t + 3 * 3600) * 1000).getUTCDay()
    if (wd === 0 || wd === 6) continue
    const o = c
    c = r2(o + (rnd() - 0.5) * 5)
    out.push({ t, o, h: r2(Math.max(o, c) + rnd() * 2), l: r2(Math.min(o, c) - rnd() * 2), c, v: 10 + Math.floor(rnd() * 500) })
  }
  return out
}
const hourly = (src: Candle[]) => foldBars(src, (t) => Math.floor(t / 3600)).map((g) => g.b)
const OPT: EngineOpt = { ticks: false, rowSize: 128, tick: 0.01, vaPct: 70, unit: 'day', mult: 1, merge: true, keep: 51, rollLen: 300, ses: '0900-1700', tz: 'UTC+8' }
const G = { ticks: false, rowSize: 4, tick: 0.01, vaPct: 70 }
const inst = (over: Inputs = {}): IndInstance => ({ uid: 'p', type: 'pvpr', inputs: { ...defaultInputs(PVPR_DEF), ...over }, styles: {}, pane: 'main' })

beforeEach(resetPvpCache)

describe('one profile', () => {
  it('rows from the range, or a fixed number of ticks per row', () => {
    expect(gridOf(10, 0, G)).toEqual({ n: 4, step: 2.5, base: 0 })
    const g = gridOf(10.3, 0.7, { ...G, ticks: true, rowSize: 50 })
    expect(g).toEqual({ n: 20, step: 0.5, base: 0.5 })
    expect(gridOf(1000, 0, { ...G, ticks: true, rowSize: 1 }).n).toBe(500)
    expect(fineOf(10, 0, G)).toBeCloseTo(0.625)
  })

  it('spreads each bar evenly over the fine bins it touches; flat bars count half up, half down', () => {
    const U: Units = { h: [2, 4], l: [0, 2], v: [90, 60], s: [1, 0.5] }
    const p = profOf(U, [0, 2], 4, 0, 1, G)
    // 格子 1 宽：第一根占 0,1,2 三格各 30；第二根占 2,3,4 各 20（一半涨）/ bins of 1: bar one 30 each on 0,1,2; bar two 20 each on 2,3,4 (half up)
    expect([...p.up]).toEqual([30, 30, 40, 20])
    expect([...p.dn]).toEqual([0, 0, 10, 20])
    expect(p.poc).toBe(2.5)
  })

  it('value area grows two rows at a time towards the heavier pair, ties go up', () => {
    expect(valueArea([10, 10, 50, 10, 10], 2, 70)).toEqual([2, 4])
    expect(valueArea([10, 30, 50, 5, 5], 2, 90)).toEqual([0, 2])
    expect(valueArea([30, 50, 5, 5], 1, 60)).toEqual([0, 1]) // 一边只剩一行就只算一行 / a lone row counts alone
  })
})

describe('the engine', () => {
  const src = m15(75)
  const h1 = hourly(src)
  const plan = pvpPlan('m15', false, '60')

  // 这份计算和 TradingView 上原脚本逐个数比过（2026-12-23，黄金 1 小时，2297 个数差 0），下面的数是当时锁定的结果
  // This math was compared value by value with the original script on TradingView (2026-12-23, gold 1h, 2297 values, zero difference); these numbers lock it in
  it('matches the locked results', () => {
    const r = pvpEngine({ bars: h1.slice(-300), interval: '60', a: src, b: null, plan, symbol: 'X' }, OPT)!
    const f = (v: number | null) => (v == null ? null : Math.round(v * 1e4) / 1e4)
    expect({
      n: r.hist.length, start: r.F.i[r.hist[0].f0], lastBars: r.lastBars,
      last: [...r.hist.slice(-3).map((p) => [f(p.poc), f(p.vah), f(p.val), p.pocMit == null ? null : r.F.i[p.pocMit]])],
      dev: r.dev && [f(r.dev.poc), f(r.dev.vah), f(r.dev.val), r.dev.i0],
      va: r.va.map((v) => [v.cVH, v.cVL, v.pPc, v.pVH, v.pVL, v.eVH, v.eVL, v.op].map(f)),
    }).toMatchSnapshot()
  })

  it('a tick only re-steps the last bar and lands on the same result as from scratch', () => {
    const bars = h1.slice(-200).map((b) => ({ ...b }))
    const run = () => pvpEngine({ bars, interval: '60', a: src.slice(0, -4), b: null, plan, symbol: 'X' }, OPT)!
    run()
    const L = bars[bars.length - 1]
    L.c = L.h += 9
    L.v += 500
    const warm = run()
    const snap = JSON.stringify([warm.dev, warm.va, warm.hist])
    resetPvpCache()
    const cold = run()
    expect(JSON.stringify([cold.dev, cold.va, cold.hist])).toBe(snap)
  })

  it('merges a period whose value area sits inside the previous one', () => {
    const on = pvpEngine({ bars: h1, interval: '60', a: src, b: null, plan, symbol: 'X' }, OPT)!
    const off = pvpEngine({ bars: h1, interval: '60', a: src, b: null, plan, symbol: 'X' }, { ...OPT, merge: false })!
    expect(on.hist.length).toBeLessThan(off.hist.length)
    const days = new Set(h1.map((b) => brokerDay(b.t))).size
    expect(off.hist.length).toBe(Math.min(51, days - 1))
    expect(on.hist.some((p) => brokerDay(on.F.t[p.f0]) !== brokerDay(on.F.t[p.f1]))).toBe(true)
  })

  it('older history left of the chart comes from the coarser bars, with negative indices', () => {
    const bars = h1.slice(-48)
    const cut = src[src.length - 1000].t
    const r = pvpEngine({ bars, interval: '60', a: src.filter((b) => b.t >= cut), b: h1, plan, symbol: 'X' }, OPT)!
    expect(r.F.i[0]).toBeLessThan(-900)
    expect(r.F.i.slice(-48)).toEqual(Array.from({ length: 48 }, (_, i) => i))
    expect(r.F.t).toEqual([...new Set(r.F.t)].sort((a, b) => a - b))
  })

  it('custom sessions only collect bars inside the session', () => {
    const r = pvpEngine({ bars: h1.slice(-400), interval: '60', a: src, b: null, plan, symbol: 'X' }, { ...OPT, unit: 'custom', merge: false })!
    for (const p of r.hist) {
      expect(new Date((r.F.t[p.f0] + 8 * 3600) * 1000).getUTCHours()).toBe(9)
      expect(p.f1 - p.f0 + 1).toBeLessThanOrEqual(8)
    }
    expect(r.hist.length).toBeGreaterThan(5)
  })

  it('rolling covers the last N bars and has no history', () => {
    const r = pvpEngine({ bars: h1.slice(-400), interval: '60', a: src, b: null, plan, symbol: 'X' }, { ...OPT, unit: 'rolling', rollLen: 100 })!
    expect(r.hist).toEqual([])
    expect(r.dev!.i0).toBe(300)
  })

  it('knows which bars to load for each chart timeframe', () => {
    expect(pvpPlan('m15', false, '60')).toEqual({ a: { code: '15', sec: 900, fold: null }, b: { code: '60', sec: 3600 }, self: false })
    expect(pvpPlan('m30', false, '240').a).toEqual({ code: '15', sec: 900, fold: 1800 })
    expect(pvpPlan('m15', false, '15')).toMatchObject({ a: { code: '15' }, self: true })
    expect(pvpPlan('auto', false, 'D').a!.code).toBe('60')
    expect(pvpPlan('m15', true, '60')).toMatchObject({ a: { code: '60' }, self: true })
  })

  it('histogram: longest row is the given share of the span, weak rows fade to 97', () => {
    const p = { ...profOf({ h: [4], l: [0], v: [1], s: [1] }, [], 4, 0, 1, G), up: Float64Array.from([10, 40, 0, 20]), dn: Float64Array.from([10, 0, 0, 30]) }
    const rows = histRows(p, 101, { mode: 'total', lenPct: 35, heatPeak: 30, heatFall: 0.5, dispRows: 100 })
    expect(rows.map((r) => r.len)).toEqual([14, 28, 0, 35])
    expect(rows[3].tr).toBe(30)
    expect(rows[2].tr).toBe(97)
    const d = histRows(p, 101, { mode: 'delta', lenPct: 35, heatPeak: 30, heatFall: 0.5, dispRows: 100 })
    expect(d.map((r) => r.up)).toEqual([true, true, true, false])
    expect(d[1].len).toBe(35)
    const u = histRows(p, 101, { mode: 'updown', lenPct: 35, heatPeak: 30, heatFall: 0.5, dispRows: 100 })
    expect([u[3].lenU, u[3].len]).toEqual([14, 35])
  })
})

describe('the indicator', () => {
  const src = m15(75)
  const h1 = hourly(src)
  const bars = h1.slice(-300)
  const last = bars.length - 1
  const intrabar = (code: string, t0: number) => {
    const sec = { '15': 900, '60': 3600 }[code]
    return sec ? (sec === 900 ? src : h1).filter((b) => b.t >= t0) : null
  }
  const run = (over: Inputs = {}, b = bars, extra: { intrabar?: typeof intrabar } = { intrabar }) => {
    const r = computeAll({ list: [inst(over)], bars: b, interval: '60', digits: 2, priceBased: false, symbol: 'XAUUSD', ...extra }).get('p')!
    return { out: r.out, s: r.extras.pvp as PvpScene }
  }
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime((bars[last].t + 3600) * 1000) })
  afterEach(() => { vi.useRealTimers() })

  it('labels current / previous / early previous and extends the previous period to now', () => {
    const { s } = run()
    expect(s.tags.slice(0, 3).map((t) => t.text)).toEqual(['cdPOC', 'cdVAH', 'cdVAL'])
    expect(s.tags.filter((t) => t.text.startsWith('p')).map((t) => t.text)).toEqual(['pdPOC', 'pdVAH', 'pdVAL'])
    expect(s.tags.every((t) => !t.text.includes('['))).toBe(true)
    const pv = s.tags.find((t) => t.text === 'pdVAH')!
    expect(pv.i).toBe(last)
    // 历史 3 段画直方图，POC 往前跟 50 段 / three historical histograms, POCs tracked over 50 periods
    expect(s.levels.filter((l) => l.k === 'vah')).toHaveLength(4)
    expect(s.levels.filter((l) => l.k === 'poc' || l.k === 'mit').length).toBeGreaterThan(20)
    expect(run({ pvScope: 'pvAllLv' }).s.tags.some((t) => t.text === 'dPOC[3]')).toBe(true)
  })

  it('touched POCs stop at the bar that hit them; the last two stay fresh; hiding keeps those two', () => {
    const { s } = run()
    const mit = s.levels.filter((l) => l.k === 'mit')
    expect(mit.length).toBeGreaterThan(0)
    for (const l of mit) if (l.i2 >= 0) expect(bars[l.i2].l <= l.p && bars[l.i2].h >= l.p).toBe(true)
    const hid = run({ pvHideMit: true }).s
    expect(hid.levels.some((l) => l.k === 'mit')).toBe(false)
    expect(hid.tags.some((t) => t.text === 'epdPOC')).toBe(true)
    const own = run({ pvExtPoc: false }).s.levels.filter((l) => l.k === 'mit' || l.k === 'poc')
    expect(Math.max(...own.slice(1).map((l) => l.i2))).toBeLessThan(last)
  })

  it('styles: bars, line, simple; multi-colour outline; no histogram', () => {
    const bar = run().s
    expect(bar.bars.length).toBeGreaterThan(50)
    expect(bar.lines).toHaveLength(0)
    const ln = run({ pvStyle: 'pvLine' }).s
    expect(ln.bars).toHaveLength(0)
    expect(ln.lines.filter((l) => l.up == null)).toHaveLength(4)
    expect(run({ pvStyle: 'pvLine', pvLineCol: 'pvSingle' }).s.lines.every((l) => l.up == null)).toBe(true)
    const sm = run({ pvStyle: 'pvSimple' }).s
    expect(sm.bars).toHaveLength(0)
    expect(sm.boxes.map((b) => b.text)).toEqual(['cd', 'pd', 'epd', 'd[3]'])
    expect(sm.boxes[1].i2).toBe(last)
    const off = run({ showVP: false }).s
    expect([off.bars.length, off.boxes.length]).toEqual([0, 0])
    expect(off.levels.length).toBe(bar.levels.length)
  })

  it('names periods with their multiplier and unit', () => {
    expect(run({ pvMult: 4, pvUnit: 'hour' }).s.tags[0].text).toBe('c4hPOC')
    expect(run({ pvUnit: 'week' }).s.tags[0].text).toBe('cwPOC')
    expect(run({ pvUnit: 'rolling' }).s.tags.map((t) => t.text)).toEqual(['crPOC', 'crVAH', 'crVAL'])
  })

  it('table: 16 rows with everything on, and the bias rules', () => {
    const rows = run().s.table!.rows
    expect(rows).toHaveLength(16)
    expect(rows.filter((r) => r.head).map((r) => r.k)).toEqual(['PVP', 'mk.pv_day', 'mk.pv_week', 'mk.pv_month'])
    expect(run({ pvPD: false, pvFA: false, pvTEarly: false }).s.table!.rows).toHaveLength(10)
    expect(run({ pvTbl: false }).s.table).toBeNull()
    const b = (o: number, c: number, pd = true, fa = true) => pvpBias(o, c, 110, 100, pd, fa).v
    expect(b(112, 115)).toBe('mk.pv_bullPD')
    expect(b(98, 105)).toBe('mk.pv_bullFA')
    expect(b(98, 95)).toBe('mk.pv_bearPD')
    expect(b(112, 105)).toBe('mk.pv_bearFA')
    expect(b(105, 115)).toBe('mk.pv_bal')
    expect(b(112, 115, false)).toBe('mk.pv_bal')
    expect(pvpBias(1, 1, null, null, true, true).v).toBe('–')
  })

  it('data window: intrabar count and the levels of the period before each bar', () => {
    const { out, s } = run()
    expect(out.ib!.slice(-5, -1)).toEqual([4, 4, 4, 4])
    const pd = s.tags.find((t) => t.text === 'pdPOC')!
    expect(out.pPoc![last]).toBeCloseTo(pd.p, 6)
  })

  it('loads the near part first, then the full range, then the coarser history', () => {
    const asked: [string, number][] = []
    let ready = 0
    const ib = (code: string, t0: number) => { asked.push([code, t0]); return asked.length <= ready ? intrabar(code, t0) : null }
    const go = () => { asked.length = 0; run({}, bars, { intrabar: ib }); return asked.map((x) => x[0]) }
    expect(go()).toEqual(['15'])
    ready = 1
    expect(go()).toEqual(['15', '15'])
    expect(asked[1][1]).toBeLessThan(asked[0][1])
    ready = 2
    expect(go()).toEqual(['15', '15']) // 126 天在 15 分钟线的 180 天之内 / 126 days fit into 180 days of 15m bars
    asked.length = 0
    run({ pvUnit: 'month' }, bars, { intrabar: ib })
    expect(asked.map((x) => x[0])).toEqual(['15', '15', '60'])
  })

  it('still draws from chart bars while nothing has arrived', () => {
    const { s, out } = run({}, bars, {})
    expect(s.levels.length).toBeGreaterThan(5)
    expect(out.ib!.every((v) => v === 1)).toBe(true)
  })

  it('needs enough days for the tracked periods and the table', () => {
    const d = defaultInputs(PVPR_DEF)
    expect(pvpNeedDays(d, 3600)).toBe(126)
    expect(pvpNeedDays({ ...d, pvUnit: 'week' }, 3600)).toBe(52 * 7 + 3)
    expect(pvpNeedDays({ ...d, pvUnit: 'month' }, 3600)).toBe(680)
    expect(pvpNeedDays({ ...d, pvTbl: false, pvPoc: false }, 3600)).toBeCloseTo(5 * 1.45 + 3)
  })

  it('carries saved settings from the old version over', () => {
    const w = cleanInputs('pvpr', { period: 'w1', rowLayout: 'rows', rowSize: 24, volMode: 'total', vaPct: 68, hideLive: false })
    expect(w).toMatchObject({ pvUnit: 'week', pvMult: 1, pvRows: 128, volMode: 'total', vaPct: 68 })
    expect(cleanInputs('pvpr', { period: 'h4', rowLayout: 'ticks', rowSize: 50 })).toMatchObject({ pvUnit: 'hour', pvMult: 4, rowLayout: 'ticks', pvRows: 50 })
    expect(cleanInputs('pvpr', { period: 'w1', pvUnit: 'day', pvMult: 2 })).toMatchObject({ pvUnit: 'day', pvMult: 2 })
    expect(PVPR_DEF.title!(w)).toBe('1W 128')
  })

  it('uses broker-anchored 4h buckets like the chart', () => {
    const { s } = run({ pvUnit: 'hour', pvMult: 4 })
    const t = bars[s.levels[0].i1].t
    expect(brokerBucketStart(240, t)).toBe(t + brokerOffsetSec(t)) // 桶起点是券商时间的秒数 / bucket starts are in broker seconds
  })
})

describe('the table layout', () => {
  const rows: PvpTableRow[] = [{ k: 'PVP', v: 'VA', head: true }, ...['D', 'W', 'M'].flatMap((k) => [{ k, head: true }, ...['cur', 'prev', 'early', 'bias'].map((q) => ({ k: k + q, v: 'in' }))])]
  const at = (width: number, height: number) => pvpTableLayout(rows, 48, 50, 14, width, height)

  it('stays one column on a tall pane, as in the script', () => {
    for (const [w, h] of [[1200, 560], [326, 560], [1200, 400]]) {
      const l = at(w, h)
      expect(l.blocks).toHaveLength(1)
      expect([l.w, l.h]).toEqual([98, 16 * 14])
    }
  })

  // 手机横屏：一竖条会把最新的 K 线全盖住 / a phone in landscape: one column would hide the newest candles
  it('puts the periods side by side on a short, wide pane', () => {
    const l = at(720, 300)
    expect([l.w, l.h]).toEqual([294, 6 * 14])
    expect(l.blocks.map((b) => [b.x, b.y, b.w1 + b.w2])).toEqual([[0, 0, 294], [0, 14, 98], [98, 14, 98], [196, 14, 98]])
    expect(l.blocks.flatMap((b) => b.rows)).toEqual(rows)
  })

  it('keeps clear of the sell / buy buttons: one column when three do not fit', () => {
    expect(at(533, 270).blocks).toHaveLength(1)
    expect(at(534, 270).blocks).toHaveLength(4)
  })
})
