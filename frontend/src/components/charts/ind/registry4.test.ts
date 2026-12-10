import { describe, expect, it, vi } from 'vitest'
import type { Candle } from '../../../api/types'
import { computeAll } from './compute'
import { crpEngine, crpHhmm, crpSide, crpSig, inSession, median, parseSession, tzOffset, type CrpRec } from './crp'
import { countdownText, periodEnd, pvpLtfLadder, pvpProfile, toUnits, valueAreaStop } from './math4'
import { brokerDay } from './periods'
import { defaultInputs } from './registry'
import { DEFS4 } from './registry4'
import type { IndExtras, IndInstance, Inputs } from './types'

function randomBars(n: number, seed: number, step: number, t0 = 1_760_000_000): Candle[] {
  let x = seed
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648)
  const out: Candle[] = []
  let c = 2600
  for (let i = 0; i < n; i++) {
    const o = c
    c = o + (rnd() - 0.48) * 6
    out.push({ t: t0 + i * step, o, h: Math.max(o, c) + rnd() * 3, l: Math.min(o, c) - rnd() * 3, c, v: 10 + Math.floor(rnd() * 500) })
  }
  return out
}
const inst = (type: string, over: Inputs = {}): IndInstance =>
  ({ uid: type, type, inputs: { ...defaultInputs(DEFS4.find((d) => d.id === type)!), ...over }, styles: {}, pane: 'main' })

describe('PVP-R math', () => {
  it('value area stops before the next row would overshoot the target', () => {
    // 总量 100，目标 70：POC 40 → +20（上）= 60 → 下一行 15 会到 75 > 70，停 / total 100, target 70
    expect(valueAreaStop([5, 15, 40, 20, 10, 10], 2, 70)).toEqual([2, 3])
    // 上下相等时取上面 / ties go up
    expect(valueAreaStop([10, 30, 10], 1, 100)).toEqual([0, 2])
  })

  it('classifies ties against the previous close and spreads volume by overlap', () => {
    const prev = { c: null as number | null }
    const u = toUnits([{ t: 0, o: 1, h: 2, l: 0, c: 1.5, v: 10 }, { t: 60, o: 1.5, h: 2, l: 1, c: 1.5, v: 4 }, { t: 120, o: 1.4, h: 1.5, l: 1, c: 1.4, v: 2 }], prev)
    expect(u.map((x) => x.up)).toEqual([true, true, false])
    const p = pvpProfile(u, 2, 0, { i1: 0, i2: 2, mode: 'updown', vaPct: 70, layout: 'rows', rowSize: 4, tick: 0.01 })
    expect(p.up.length).toBe(4)
    expect(p.up.reduce((a, b) => a + b, 0)).toBeCloseTo(14)
    expect(p.dn.reduce((a, b) => a + b, 0)).toBeCloseTo(2)
  })

  it('ticks-per-row layout uses rowSize × tick and caps the row count', () => {
    const u = [{ h: 10, l: 0, v: 100, up: true }]
    const p = pvpProfile(u, 10, 0, { i1: 0, i2: 0, mode: 'delta', vaPct: 70, layout: 'ticks', rowSize: 50, tick: 0.01 })
    expect(p.step).toBeCloseTo(0.5)
    expect(p.up.length).toBe(20)
    const q = pvpProfile(u, 10, 0, { i1: 0, i2: 0, mode: 'updown', vaPct: 70, layout: 'ticks', rowSize: 1, tick: 0.01 })
    expect(q.up.length).toBe(200)
  })

  it('picks the script’s lower timeframe for each chart timeframe', () => {
    expect(pvpLtfLadder(60)).toEqual([])
    expect(pvpLtfLadder(900).map((x) => x.code)).toEqual(['1', '5'])
    expect(pvpLtfLadder(3600)[0].code).toBe('5')
    expect(pvpLtfLadder(14400)[0].code).toBe('15')
    expect(pvpLtfLadder(86400)[0].code).toBe('60')
    expect(pvpLtfLadder(604800)[0].code).toBe('240')
  })
})

describe('PVP-R indicator', () => {
  const bars = randomBars(1500, 5, 900)
  it('draws one profile per broker day, the last being the live one', () => {
    const res = computeAll({ list: [inst('pvpr')], bars, interval: '15', digits: 2, priceBased: false, symbol: 'XAUUSD' })
    const ps = res.get('pvpr')!.extras.profiles!
    const days = new Set(bars.map((b) => brokerDay(b.t))).size
    expect(ps.length).toBe(Math.min(60, days))
    expect(ps[ps.length - 1].p.i2).toBe(bars.length - 1)
    expect(ps[0]).toMatchObject({ mode: 'delta', anchor: 'left', width: 0.5, vah: 'p:vah', poc: 'p:poc', box: 'f:box', hist: true })
    const hidden = computeAll({ list: [inst('pvpr', { hideLive: true })], bars, interval: '15', digits: 2, priceBased: false, symbol: 'XAUUSD' })
    expect(hidden.get('pvpr')!.extras.profiles!.length).toBe(ps.length - 1)
  })

  it('asks for 1-minute bars on a 15-minute chart, only as far back as 3000 of them reach', () => {
    vi.useFakeTimers()
    vi.setSystemTime((bars[bars.length - 1].t + 900) * 1000)
    const intrabar = vi.fn((_code: string, t0: number) => {
      // 每根 15 分钟线拆成 15 根 1 分钟线，量都放在收盘价 / each 15m bar becomes fifteen 1m bars with volume at the close
      const out: Candle[] = []
      for (const b of bars) if (b.t >= t0) for (let i = 0; i < 15; i++) out.push({ t: b.t + i * 60, o: b.c, h: b.c, l: b.c, c: b.c, v: i === 14 ? b.v : 0 })
      return out
    })
    const res = computeAll({ list: [inst('pvpr', { volMode: 'total' })], bars, interval: '15', digits: 2, priceBased: false, symbol: 'XAUUSD', intrabar })
    vi.useRealTimers()
    expect(intrabar).toHaveBeenCalledTimes(1)
    const [code, t0] = intrabar.mock.calls[0]
    expect(code).toBe('1')
    expect((bars[bars.length - 1].t + 1800 - t0) / 60).toBeLessThanOrEqual(3000)
    // 有小周期的那天：量全落在收盘价所在的行，所以每根的量都只进一行 / volume sits on single rows
    const last = res.get('pvpr')!.extras.profiles!.slice(-1)[0].p
    const total = bars.slice(last.i1).reduce((a, b) => a + b.v, 0)
    expect(last.up.reduce((a, b) => a + b, 0) + last.dn.reduce((a, b) => a + b, 0)).toBeCloseTo(total)
  })

  it('falls back bar by bar: a chart bar with no 1-minute data counts as itself', () => {
    vi.useFakeTimers()
    vi.setSystemTime((bars[bars.length - 1].t + 900) * 1000)
    const gap = bars.length - 3
    // 小周期里少了倒数第 3 根的那 15 分钟，其余每根拆成一根量为 0 的 1 分钟线
    // The 1m data lacks the third-to-last bar's span; every other bar becomes one zero-volume 1m bar
    const intrabar = vi.fn((_code: string, t0: number) =>
      bars.filter((b, i) => b.t >= t0 && i !== gap).map((b) => ({ t: b.t, o: b.c, h: b.c, l: b.c, c: b.c, v: 0 })))
    const res = computeAll({ list: [inst('pvpr', { volMode: 'total' })], bars, interval: '15', digits: 2, priceBased: false, symbol: 'XAUUSD', intrabar })
    vi.useRealTimers()
    const last = res.get('pvpr')!.extras.profiles!.slice(-1)[0].p
    expect(last.up.reduce((a, b) => a + b, 0) + last.dn.reduce((a, b) => a + b, 0)).toBeCloseTo(bars[gap].v)
  })
})

describe('CRP statistics', () => {
  const rec = (up: number, dn: number, dir: number, o: Partial<CrpRec> = {}): CrpRec => ({ up, dn, ret: dir * 0.01, dir, seq: 0, tH: 0, tL: 0, key: 0, ...o })

  it('bullish side: fake-out = open − low, run = high − open; medians, means and extensions', () => {
    const recs = [rec(0.01, 0.002, 1), rec(0.02, 0.004, 1), rec(0.03, 0.006, 1), rec(0.04, 0.008, 1), rec(0.05, 0.01, -1)]
    const s = crpSide(recs, recs.length, 1, { n: 90, key: null, seq: false, times: false })
    expect(s.n).toBe(4)
    expect(s.fkMd).toBeCloseTo(0.005)
    expect(s.fkMn).toBeCloseTo(0.005)
    expect(s.rnMd).toBeCloseTo(0.025)
    // 超过中位数的主行情：0.03、0.04 → 1.5 级中位数 / 平均数 0.035；超过 0.035 的只有 0.04
    expect(s.e1Md).toBeCloseTo(0.035)
    expect(s.e1Mn).toBeCloseTo(0.035)
    expect(s.e2Md).toBeCloseTo(0.04)
    expect(s.tF).toBeNull()
    // 看跌那边：假突破 = 高 − 开 / bearish fake-out = high − open
    const b = crpSide(recs, recs.length, -1, { n: 90, key: null, seq: false, times: false })
    expect(b.n).toBe(1)
    expect(b.fkMd).toBeCloseTo(0.05)
    expect(b.rnMd).toBeCloseTo(0.01)
  })

  it('takes only the latest n, only records before end, and honours the key and fake-out-first filters', () => {
    const recs = [rec(0.01, 0, 1, { key: 2 }), rec(0.02, 0, 1, { key: 3, seq: 1 }), rec(0.03, 0, 1, { key: 2, seq: -1 }), rec(0.09, 0, 1)]
    expect(crpSide(recs, 3, 1, { n: 2, key: null, seq: false, times: false }).rnMd).toBeCloseTo(0.025)
    expect(crpSide(recs, 3, 1, { n: 90, key: 2, seq: false, times: false }).rnMd).toBeCloseTo(0.02)
    expect(crpSide(recs, 3, 1, { n: 90, key: null, seq: true, times: false }).rnMd).toBeCloseTo(0.02)
    expect(crpSide([], 0, 1, { n: 90, key: null, seq: false, times: false })).toMatchObject({ n: 0, rnMd: null, e1Mn: null })
    expect(median([3, 1, 2])).toBe(2)
  })

  it('σ is the population stdev of the latest returns', () => {
    const recs = [-0.02, 0.02, -0.02, 0.02].map((r) => rec(0, 0, 1, { ret: r }))
    expect(crpSig(recs, 4, 2)).toBeCloseTo(0.02)
    expect(crpSig(recs, 1, 90)).toBeNull()
  })

  it('the engine records each span’s extremes in order and the seconds to reach them', () => {
    const b = (t: number, o: number, h: number, l: number, c: number): Candle => ({ t, o, h, l, c, v: 0 })
    // 第一段：先低（t=60）后高（t=120），收涨 / span one: low first, then high, closes up
    const bars = [b(0, 100, 101, 99, 100), b(60, 100, 100.5, 98, 99), b(120, 99, 104, 99, 103), b(180, 103, 103, 102, 102)]
    const e = crpEngine(bars, (i) => i === 0 || i === 3, () => true, false)
    expect(e.starts.map((s) => s.end)).toEqual([0, 1])
    expect(e.recs).toHaveLength(1)
    expect(e.recs[0]).toMatchObject({ dir: 1, seq: 1, tH: 120, tL: 60 })
    expect(e.recs[0].up).toBeCloseTo(0.04)
    expect(e.recs[0].dn).toBeCloseTo(0.02)
  })
})

describe('CRP sessions and time zones', () => {
  it('parses sessions and handles overnight ones', () => {
    expect(parseSession('1400-1600')).toEqual({ a: 840, b: 960 })
    expect(parseSession('14:00')).toBeNull()
    const t = Date.UTC(2026, 0, 5, 6, 30) / 1000 // 06:30 UTC = 14:30 UTC+8
    expect(inSession(t, parseSession('1400-1600')!, 'UTC+8')).toBe(true)
    expect(inSession(t, parseSession('1400-1600')!, 'UTC')).toBe(false)
    expect(inSession(t, parseSession('2200-0700')!, 'UTC')).toBe(true)
  })

  it('named zones follow daylight saving', () => {
    expect(tzOffset('America/New_York', Date.UTC(2026, 0, 15) / 1000)).toBe(-5 * 3600)
    expect(tzOffset('America/New_York', Date.UTC(2026, 6, 15) / 1000)).toBe(-4 * 3600)
    expect(tzOffset('UTC-5', 0)).toBe(-5 * 3600)
    expect(crpHhmm(Date.UTC(2026, 0, 15, 1, 5) / 1000, 'Asia/Kuala_Lumpur')).toBe('09:05')
  })

  it('a daily period ends at the next broker midnight', () => {
    const t = Date.UTC(2026, 10, 25, 12) / 1000
    const end = periodEnd('D', t)!
    expect(brokerDay(end)).toBe(brokerDay(t) + 1)
    expect(brokerDay(end - 1)).toBe(brokerDay(t))
    expect(countdownText(90061)).toBe('1d 01:01:01')
    expect(countdownText(59)).toBe('00:00:59')
  })
})

describe('CRP drawing', () => {
  const bars = randomBars(1500, 5, 900)
  const daily = randomBars(300, 9, 86400, bars[0].t - 200 * 86400)
  const other = (_s: string, iv: string) => (iv === 'D' ? daily : null)
  const run = (over: Inputs = {}, oth: (s: string, iv: string) => Candle[] | null = other): IndExtras =>
    computeAll({ list: [inst('crp', over)], bars, interval: '15', digits: 2, priceBased: false, symbol: 'XAUUSD', other: oth }).get('crp')!.extras
  const n = bars.length
  const lvLabels = (x: IndExtras) => x.labels!.filter((l) => l.text.startsWith('1D '))

  it('draws five panel candles, the open line and the bull / bear zones by default', () => {
    const x = run()
    const bodies = x.rects!.filter((r) => !r.back)
    expect(bodies).toHaveLength(5)
    expect(bodies[0].i1).toBe(n - 1 + 10)
    expect(x.segs!.some((s) => s.color === 'p:open' && s.p1 === s.p2)).toBe(true)
    // Both：中位数到平均数之间画成区域 / Both: a zone between median and mean
    const zones = x.rects!.filter((r) => r.back)
    expect(zones.length).toBeGreaterThanOrEqual(4)
    expect(zones.every((r) => r.fill === 'f:z05' || r.fill === 'f:z10' || r.fill === 'f:zExt')).toBe(true)
    const open = lvLabels(x).find((l) => l.text.startsWith('1D 0 '))!
    expect(open.color).toBe('p:open')
    expect(open.text).toMatch(/n 90↑ \/ 90↓$/)
    expect(x.labels!.find((l) => l.text === '1D')!.cd).toBeGreaterThan(bars[n - 1].t)
  })

  it('the +1.0 level is the open times one plus the median run of the latest 90 bullish days', () => {
    const x = run({ statStyle: 'crpTypical' })
    expect(x.rects!.filter((r) => r.back)).toHaveLength(0)
    const day = Math.floor(brokerDay(bars[n - 1].t))
    const j = daily.findIndex((b) => brokerDay(b.t) === day)
    const runs = daily.slice(0, j).filter((b) => b.c > b.o).slice(-90).map((b) => (b.h - b.o) / b.o)
    let s = n - 1
    while (s > 0 && brokerDay(bars[s - 1].t) === day) s--
    const want = bars[s].o * (1 + median(runs)!)
    const lbl = lvLabels(x).find((l) => l.text.startsWith('1D +1.0'))!
    expect(lbl.p).toBeCloseTo(want, 6)
    expect(lbl.color).toBe('p:l10')
  })

  it('extensions show only after ±1.0 breaks unless set to always', () => {
    const always = lvLabels(run({ extMode: 'crpAlways' })).map((l) => l.text.split('  ')[0])
    expect(always).toEqual(expect.arrayContaining(['1D +1.5', '1D +2.0', '1D −1.5', '1D −2.0']))
    const off = lvLabels(run({ extMode: 'off' }))
    expect(off).toHaveLength(5)
  })

  it('the old σ engine draws open × (1 ± k·σ) lines', () => {
    const x = run({ lvlEngine: 'crpZ' })
    expect(x.rects!.filter((r) => r.back)).toHaveLength(0)
    const p = (k: string) => lvLabels(x).find((l) => l.text.startsWith(`1D ${k} `))!.p
    const o = p('0')
    expect((p('+1.0') - o) / (p('+0.5') - o)).toBeCloseTo(2, 6)
    expect(o - p('−1.0')).toBeCloseTo(p('+1.0') - o, 6)
  })

  it('chart mode draws the latest models with labels on the newest only', () => {
    const x = run({ crpMode: 'legacy', histModels: 3, statStyle: 'crpTypical', extMode: 'off' })
    expect(x.rects!.filter((r) => !r.back)).toHaveLength(0)
    expect(lvLabels(x)).toHaveLength(5)
    expect(x.segs!.filter((s) => s.color === 'p:open')).toHaveLength(3)
  })

  it('no HTF bars yet: still draws the panel and the open, without levels', () => {
    const x = run({}, () => null)
    expect(x.rects!.length).toBe(5)
    expect(lvLabels(x).map((l) => l.text.split('  ')[0])).toEqual(['1D 0'])
  })

  it('typical times and fake-out-first come from the engine timeframe', () => {
    const tt = run({ showTT: true, ttDisp: 'ttBoth', engTf: 'm15' })
    expect(tt.segs!.some((s) => s.color === 'p:tt' && s.i1 === s.i2)).toBe(true)
    expect(lvLabels(tt).find((l) => l.text.startsWith('1D +1.0'))!.text).toMatch(/\d\d:\d\d/)
    const ff = run({ fakeFirst: true, engTf: 'm15' })
    const m = lvLabels(ff).find((l) => l.text.startsWith('1D 0 '))!.text.match(/n (\d+)↑ \/ (\d+)↓/)!
    expect(Number(m[1])).toBeGreaterThan(0)
    expect(Number(m[1])).toBeLessThan(90)
  })

  it('a custom session draws its own levels with its name', () => {
    const x = run({ sesOn1: true, sesName1: 'Asia', sesTime1: '0000-0400', sesTz1: 'UTC', sesTf: 'm15', statStyle: 'crpTypical', extMode: 'off' })
    const ses = x.labels!.filter((l) => l.text.startsWith('Asia '))
    expect(ses.length).toBe(5)
    expect(run({ sesOn1: true, sesTime1: 'bad' }).labels!.some((l) => l.text.startsWith('Asia '))).toBe(false)
  })
})
