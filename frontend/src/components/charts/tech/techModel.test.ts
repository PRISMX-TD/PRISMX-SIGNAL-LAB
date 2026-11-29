import { describe, expect, it } from 'vitest'
import type { Candle } from '../../../api/types'
import { TECH_MA_IDS, TECH_OSC_IDS } from '../ind/math3'
import { defOf } from '../ind/registry'
import { PIVOT_KINDS, TRAIL_LEN, dailyRange, itemIndicator, noteSig, noteState, pivotTable, summarize } from './techModel'

const DAY = 86400
function series(n: number, step: number, wobble = 0.4): Candle[] {
  const out: Candle[] = []
  let p = 100
  for (let i = 0; i < n; i++) {
    const o = p
    p = p + step + Math.sin(i / 3) * wobble
    out.push({ t: 1_700_000_000 + i * DAY, o, h: Math.max(o, p) + 0.3, l: Math.min(o, p) - 0.3, c: p, v: 100 + (i % 7) })
  }
  return out
}

describe('summarize', () => {
  it('returns null on too few bars', () => {
    expect(summarize(null)).toBeNull()
    expect(summarize(series(10, 1))).toBeNull()
  })

  it('reads a steady uptrend as a buy on the MA side and lists every member once', () => {
    const s = summarize(series(320, 0.6))!
    expect(s.maBand).toBe(4)
    expect(s.band).toBeGreaterThanOrEqual(3)
    expect(s.items.map((x) => x.id)).toEqual([...TECH_MA_IDS, ...TECH_OSC_IDS])
    expect(s.counts.ma.buy).toBe(TECH_MA_IDS.length)
    const c = s.counts.all
    expect(c.buy + c.sell + c.neutral).toBe(s.items.filter((x) => x.action != null).length)
    expect(s.trail).toHaveLength(TRAIL_LEN)
    expect(s.streak).toBeGreaterThan(1)
  })

  it('reads a steady downtrend as a sell and mirrors the score', () => {
    const s = summarize(series(320, -0.2, 0.1))!
    expect(s.maBand).toBe(0)
    expect(s.all!).toBeLessThan(0)
  })

  it('skips members without enough bars instead of counting them neutral', () => {
    const s = summarize(series(60, 0.5))!
    const sma200 = s.items.find((x) => x.id === 'sma200')!
    expect(sma200.action).toBeNull()
    expect(sma200.value).toBeNull()
    expect(s.counts.ma.buy + s.counts.ma.sell + s.counts.ma.neutral).toBeLessThan(TECH_MA_IDS.length)
  })
})

describe('noteState', () => {
  it('maps the summary to band indices the backend accepts', () => {
    const s = summarize(series(320, 0.6))!
    const st = noteState(s)!
    expect(st.overall).toBe(s.band)
    expect([0, 1, 2]).toContain(st.rsi)
    expect([0, 1]).toContain(st.adx)
    expect(noteSig(st)).toMatch(/^[0-4]{3}[0-2][01]$/)
    expect(noteState(null)).toBeNull()
  })
})

describe('itemIndicator', () => {
  it('points every member at a registered chart indicator', () => {
    for (const id of [...TECH_MA_IDS, ...TECH_OSC_IDS]) {
      const ind = itemIndicator(id)
      expect(ind, id).not.toBeNull()
      const def = defOf(ind!.type)
      expect(def, id).toBeTruthy()
      for (const k of Object.keys(ind!.inputs)) expect(def!.inputs.some((i) => i.key === k), `${id}.${k}`).toBe(true)
    }
    expect(itemIndicator('sma200')).toEqual({ type: 'sma', inputs: { len: 200 } })
  })
})

describe('pivotTable / dailyRange', () => {
  const daily: Candle[] = [
    { t: 1_700_000_000, o: 10, h: 12, l: 9, c: 11, v: 1 },
    { t: 1_700_000_000 + DAY, o: 11, h: 14, l: 10, c: 13, v: 1 },
    { t: 1_700_000_000 + 2 * DAY, o: 13, h: 13.5, l: 12.5, c: 13.2, v: 1 },
  ]
  it('uses the previous day for every pivot kind', () => {
    const p = pivotTable(daily)!
    expect(Object.keys(p)).toEqual(PIVOT_KINDS)
    expect(p.traditional.p).toBeCloseTo((14 + 10 + 13) / 3)
    expect(p.traditional.r1).toBeCloseTo(2 * p.traditional.p! - 10)
    expect(pivotTable(daily.slice(0, 1))).toBeNull()
  })
  it("compares today's range with the average of the previous days", () => {
    const r = dailyRange(daily, 2)!
    expect(r.adr).toBeCloseTo((3 + 4) / 2)
    expect(r.today).toBeCloseTo(1)
    expect(r.pct).toBeCloseTo((1 / 3.5) * 100)
    expect(dailyRange(daily, 14)).toBeNull()
  })
})
