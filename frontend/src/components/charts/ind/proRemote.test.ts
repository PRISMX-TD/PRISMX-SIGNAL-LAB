// PRO 指标取结果的那一层：发得够少、画得不错位、接着算与整段重算一样。
// The PRO result fetcher: few requests, never drawn on the wrong bars, a continued run equals a full one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Candle, ProIndicatorsIn, ProIndItem, ProIndResult } from '../../../api/types'
import { ApiHttpError } from '../../../api/client'
import { computeAll } from './compute'
import { createProRemote, MAX_BARS } from './proRemote'
import { defOf, defaultInputs } from './registry'

const bar = (i: number, c = 100 + (i * 7) % 11): Candle => ({ t: i * 60, o: c, h: c + 1, l: c - 1, c, v: 1 })
const make = (n: number, from = 0) => Array.from({ length: n }, (_, i) => bar(from + i))
const SL: ProIndItem = { type: 'shenlong', period: 25 }
const HY: ProIndItem = { type: 'macandle', period: 20, delay: 1 }
const KP: ProIndItem = { type: 'kpsq' }

// 假后端：真公式不在前端，这里只要「值取决于对应那根 K 线」，就能看出有没有接错位
// Fake backend: each value depends only on its own bar, which is enough to expose misalignment
function answer(item: ProIndItem, b: ProIndicatorsIn): ProIndResult {
  if (item.type === 'macandle') return { type: 'macandle', sig: b.c.flatMap((c, i): [number, number][] => (c === 100 ? [[i, 1]] : [])) }
  if (item.type === 'kpsq') return { type: 'kpsq', zones: [[0, b.h[0], b.l[0], 1]] }
  const start = item.seed ? 25 : 20
  if (item.seed) expect(item.seed).toEqual([b.h[24], b.l[24]])
  const c = b.c.slice(start)
  return {
    type: 'shenlong', start, lo: c, hi: c.map((v) => v + 1), sellLine: c.map((v) => v + 9), buyLine: c.map((v) => v - 9),
    beltHi: b.h.slice(start), beltLo: b.l.slice(start), kind: c.map(() => 1),
    sig: c.flatMap((v, i): [number, number][] => (v === 100 ? [[start + i, 1]] : [])),
  }
}

describe('proRemote', () => {
  let calls: ProIndicatorsIn[]
  let fail: Error | null
  const post = (b: ProIndicatorsIn) => {
    calls.push(b)
    return fail ? Promise.reject(fail) : Promise.resolve({ items: b.items.map((i) => answer(i, b)) })
  }
  const notify = vi.fn()
  const setup = () => {
    const r = createProRemote(notify, post)
    return { r, pass: (bars: Candle[], items: ProIndItem[] = [SL], scope = 'A') => { r.begin(scope); return items.map((i) => r.get(i, bars)) } }
  }
  const go = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
  beforeEach(() => { vi.useFakeTimers(); calls = []; fail = null; notify.mockClear() })
  afterEach(() => { vi.useRealTimers() })

  it('asks once for all indicators together and tells the chart when the answer lands', async () => {
    const { pass } = setup()
    const bars = make(200)
    expect(pass(bars, [SL, HY, KP])).toEqual([null, null, null])
    await go()
    expect(calls).toHaveLength(1)
    expect(calls[0].items.map((i) => i.type)).toEqual(['shenlong', 'macandle', 'kpsq'])
    expect(notify).toHaveBeenCalledTimes(1)
    expect(pass(bars, [SL, HY, KP]).every((x) => x?.off === 0)).toBe(true)
    await go(60_000)
    expect(calls).toHaveLength(1)
  })

  it('a tick only posts a short tail for SL, at most every 3 s, and equals a full run', async () => {
    const { pass } = setup()
    const bars = make(200)
    pass(bars, [SL, HY, KP]); await go()
    for (let k = 0; k < 10; k++) { bars[199] = bar(199, 120 + k); pass(bars, [SL, HY, KP]); await go(500) }
    await go(3000)
    const ticks = calls.slice(1)
    expect(ticks.length).toBeGreaterThan(0)
    expect(ticks.length).toBeLessThanOrEqual(3)
    for (const c of ticks) { expect(c.items).toHaveLength(1); expect(c.c.length).toBeLessThan(80) }
    const full = answer(SL, { o: bars.map((b) => b.o), h: bars.map((b) => b.h), l: bars.map((b) => b.l), c: bars.map((b) => b.c), items: [SL] })
    expect(pass(bars)[0]!.res).toEqual(full)
  })

  it('a closed bar: SL continues, HY and KP are posted in full', async () => {
    const { pass } = setup()
    const bars = make(200)
    pass(bars, [SL, HY]); await go(300)
    bars[199] = bar(199, 100)
    bars.push(bar(200, 100))
    pass(bars, [SL, HY]); await go(1000)
    expect(calls).toHaveLength(3)
    expect(calls[1].items).toEqual([HY])
    expect(calls[1].c).toHaveLength(201)
    expect(calls[2].c.length).toBeLessThan(80)
    const full = answer(SL, { o: [], h: bars.map((b) => b.h), l: bars.map((b) => b.l), c: bars.map((b) => b.c), items: [SL] })
    expect(pass(bars)[0]!.res).toEqual(full)
  })

  it('older history: the old answer stays on its own bars until the full one arrives', async () => {
    const { pass } = setup()
    pass(make(200, 100)); await go(300)
    const longer = make(300)
    expect(pass(longer)[0]!.off).toBe(100)
    await go(300)
    expect(calls[1].c).toHaveLength(300)
    expect(pass(longer)[0]!.off).toBe(0)
  })

  it('never shows an answer that covers later bars (replay stepping back) or another chart', async () => {
    const { pass } = setup()
    const bars = make(200)
    pass(bars); await go(300)
    expect(pass(bars.slice(0, 150))[0]).toBeNull()
    await go(300)
    expect(pass(bars.slice(0, 150))[0]).not.toBeNull()
    expect(pass(bars.slice(0, 150), [SL], 'B')[0]).toBeNull()
  })

  it('a changed older bar is recomputed in full', async () => {
    const { pass } = setup()
    const bars = make(200)
    pass(bars, [HY]); await go(300)
    bars[50] = bar(50, 100)
    pass(bars, [HY]); await go(300)
    expect(calls).toHaveLength(2)
  })

  it('backs off on errors, keeps the old answer, and clears it on 403', async () => {
    const { pass } = setup()
    const bars = make(200)
    pass(bars, [HY]); await go(300)
    bars.push(bar(200))
    fail = new Error('offline')
    pass(bars, [HY]); await go(10_000)
    expect(calls.length).toBeLessThanOrEqual(4)
    expect(pass(bars, [HY])[0]).not.toBeNull()
    fail = new ApiHttpError('PRO', 403)
    await go(60_000)
    expect(pass(bars, [HY])[0]).toBeNull()
    const n = calls.length
    pass(bars, [HY]); await go(30_000)
    expect(calls.length - n).toBeLessThanOrEqual(1)
  })

  it('stops asking once the indicator is removed or the chart is gone', async () => {
    const { r, pass } = setup()
    const bars = make(200)
    pass(bars); await go()
    bars[199] = bar(199, 130)
    pass(bars); await go()
    r.reset()
    await go(60_000)
    expect(calls).toHaveLength(1)
  })

  it('caps very long history at the newest bars', async () => {
    const { pass } = setup()
    const bars = make(MAX_BARS + 10)
    pass(bars, [HY]); await go(300)
    expect(calls[0].c.length).toBeLessThanOrEqual(MAX_BARS)
    expect(pass(bars, [HY])[0]!.off).toBe(1000)
  })
})

describe('PRO indicators on the chart', () => {
  const run = (bars: Candle[], off: number, withResults: boolean) => computeAll({
    list: ['macandle', 'shenlong', 'kpsq'].map((type) => ({ uid: type, type, inputs: defaultInputs(defOf(type)!), styles: {}, pane: 'main' })),
    bars, interval: '15', digits: 2, priceBased: false, symbol: 'X',
    pro: (item) => {
      if (!withResults) return null
      const b = bars.slice(off)
      return { off, res: answer(item, { o: b.map((x) => x.o), h: b.map((x) => x.h), l: b.map((x) => x.l), c: b.map((x) => x.c), items: [] }) }
    },
  })

  it('before the answer: averages are drawn, the rest is empty but full length', () => {
    const r = run(make(200), 0, false)
    expect(r.get('macandle')!.out.ma[199]).not.toBeNull()
    expect(r.get('kpsq')!.out.ma1[199]).not.toBeNull()
    expect(r.get('kpsq')!.extras.zones).toEqual([])
    expect(r.get('shenlong')!.out.hi).toEqual(new Array(200).fill(null))
  })

  it('places everything on the right bars, offset included', () => {
    const bars = make(200)
    const r = run(bars, 50, true)
    const sl = r.get('shenlong')!
    expect(sl.out.lo[69]).toBeNull()
    expect(sl.out.lo[70]).toBe(bars[70].c)
    expect(sl.out.lo[199]).toBe(bars[199].c)
    expect(sl.extras.strips!.every((s) => s.i >= 70 && s.i < 200)).toBe(true)
    const stops = sl.extras.markers!.filter((m) => m.text === 'slBuy')
    expect(stops.length).toBeGreaterThan(0)
    for (const m of stops) { expect(bars[m.i].c).toBe(100); expect(m.price).toBe(91) }
    for (const m of r.get('macandle')!.extras.markers!) expect(bars[m.i].c).toBe(100)
    expect(r.get('kpsq')!.extras.zones).toEqual([{ i: 50, top: bars[50].h, bottom: bars[50].l, color: 'f:res' }])
  })
})
