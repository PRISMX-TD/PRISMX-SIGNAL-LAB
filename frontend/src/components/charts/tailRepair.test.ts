import { describe, expect, it } from 'vitest'
import {
  fillGap, joinTail, markGapVerified, newGapVerdicts, nextUnverifiedGap, normalizeBars, olderBarsChanged, pageDiffers, tailHasHole,
} from './tailRepair'

const bar = (t: number, p: number, h = p, l = p, c = p) => ({ t, o: p, h, l, c, v: 0 })

describe('tailHasHole', () => {
  it('flags a gap after the last server-confirmed bar even when local fake bars fill it', () => {
    // 服务器确认到 15:05（900），本地凭过期报价开到了 15:35；回来后轮询返回 15:35 / 15:40
    expect(tailHasHole(900, 900 + 6 * 300, 300)).toBe(true)
  })
  it('accepts the normal [previous, forming] poll response', () => {
    expect(tailHasHole(900, 900, 300)).toBe(false)
    expect(tailHasHole(900, 1200, 300)).toBe(false)
  })
  it('does nothing without a spacing, a confirmed bar or a response', () => {
    expect(tailHasHole(900, 9999, null)).toBe(false)
    expect(tailHasHole(0, 9999, 300)).toBe(false)
    expect(tailHasHole(900, undefined, 300)).toBe(false)
  })
})

describe('olderBarsChanged', () => {
  const local = [bar(0, 10), bar(300, 11), bar(600, 11), bar(900, 11)]
  it('is false when older response bars match the local copy', () => {
    expect(olderBarsChanged(local, [bar(600, 11), bar(900, 12)], 900)).toBe(false)
  })
  it('is true when an older bar was a local flat fake the server now corrects', () => {
    expect(olderBarsChanged(local, [bar(600, 11, 14, 9, 13), bar(900, 12)], 900)).toBe(true)
  })
  it('is true when an older response bar is missing locally', () => {
    expect(olderBarsChanged([bar(0, 10), bar(900, 11)], [bar(600, 11), bar(900, 11)], 900)).toBe(true)
  })
  it('ignores bars at or after the local last time (those go through update())', () => {
    expect(olderBarsChanged(local, [bar(900, 99), bar(1200, 99)], 900)).toBe(false)
  })
})

describe('pageDiffers', () => {
  const c = (t: number, v = 1) => ({ t, o: v, h: v, l: v, c: v, v: 0 })
  it('matches when local holds the same span', () => {
    expect(pageDiffers([c(1), c(2), c(3), c(4)], [c(2), c(3), c(4)])).toBe(false)
  })
  it('flags a bar missing locally (hole in the middle)', () => {
    expect(pageDiffers([c(1), c(2), c(4)], [c(2), c(3), c(4)])).toBe(true)
  })
  it('flags changed OHLC', () => {
    expect(pageDiffers([c(2), c(3, 5)], [c(2), c(3)])).toBe(true)
  })
  it('flags a local bar the server does not have', () => {
    expect(pageDiffers([c(2), c(3), c(4)], [c(2), c(4)])).toBe(true)
  })
  it('flags local data that stops short of the page', () => {
    expect(pageDiffers([c(1), c(2)], [c(2), c(3)])).toBe(true)
  })
})

describe('joinTail', () => {
  const c = (t: number) => ({ t, o: 1, h: 1, l: 1, c: 1, v: 0 })
  it('keeps older local bars when the page reaches the anchor', () => {
    const r = joinTail([c(1), c(2), c(3), c(9)], [c(3), c(4), c(5)], 3)
    expect(r.connected).toBe(true)
    expect(r.bars.map((b) => b.t)).toEqual([1, 2, 3, 4, 5])
  })
  it('drops the older local part when the page cannot reach it, leaving no hole', () => {
    const r = joinTail([c(1), c(2)], [c(10), c(11)], 2)
    expect(r.connected).toBe(false)
    expect(r.bars.map((b) => b.t)).toEqual([10, 11])
  })
})

describe('gap audit helpers', () => {
  const c = (t: number, v = 1) => ({ t, o: v, h: v, l: v, c: v, v: 0 })
  const run = (from: number, n: number, step = 300) => Array.from({ length: n }, (_, i) => c(from + i * step))
  // 86400 的整数倍起算，方便看「一天里的时刻」/ start on a day boundary so time-of-day is easy to read
  const D = 86400 * 20000

  it('finds nothing in a continuous series', () => {
    expect(nextUnverifiedGap(run(D, 50), 300, D + 49 * 300, newGapVerdicts(0))).toBeNull()
  })

  it('picks the widest gap first, the newest among equals', () => {
    const bars = [...run(D, 3), ...run(D + 3000, 3), ...run(D + 9000, 3), ...run(D + 12000, 3)]
    // 缺口：D+600→D+3000（2400）、D+3600→D+9000（5400）、D+9600→D+12000（2400）
    const v = newGapVerdicts(0)
    expect(nextUnverifiedGap(bars, 300, D + 99999, v)).toEqual({ l: D + 3600, r: D + 9000 })
    markGapVerified(v, D + 3600, D + 9000)
    expect(nextUnverifiedGap(bars, 300, D + 99999, v)).toEqual({ l: D + 9600, r: D + 12000 })
  })

  it('leaves the tail beyond the last server-confirmed bar to the tail refill', () => {
    const bars = [...run(D, 3), c(D + 6000)]
    expect(nextUnverifiedGap(bars, 300, D + 600, newGapVerdicts(0))).toBeNull()
    expect(nextUnverifiedGap(bars, 300, D + 6000, newGapVerdicts(0))).toEqual({ l: D + 600, r: D + 6000 })
  })

  it('one verified closure covers the same closure on other days, not a different gap', () => {
    const day = (d: number) => [...run(D + d * 86400, 4), ...run(D + d * 86400 + 4800, 4)] // 每天同一时刻休 3600 秒
    const bars = [...day(0), ...day(1), ...day(2)]
    const v = newGapVerdicts(0)
    // 先查最宽的：跨天那段（两段一样宽，取新的）/ widest first: the overnight stretch, newest of the two
    const overnight = nextUnverifiedGap(bars, 300, D + 9e9, v)!
    expect(overnight.r - overnight.l).toBeGreaterThan(3900)
    markGapVerified(v, overnight.l, overnight.r)
    const closure = nextUnverifiedGap(bars, 300, D + 9e9, v)!
    expect(closure).toEqual({ l: D + 2 * 86400 + 900, r: D + 2 * 86400 + 4800 })
    markGapVerified(v, closure.l, closure.r)
    expect(nextUnverifiedGap(bars, 300, D + 9e9, v)).toBeNull()
    // 同样长度但起点时刻不同的洞仍然要查 / a hole of the same length at another time of day is still checked
    const holed = [...bars, ...run(D + 3 * 86400, 2), ...run(D + 3 * 86400 + 4200, 2)]
    expect(nextUnverifiedGap(holed, 300, D + 9e9, v)).toEqual({ l: D + 3 * 86400 + 300, r: D + 3 * 86400 + 4200 })
  })

  it('fillGap splices the server bars between two adjacent local bars', () => {
    const local = [c(100), c(400), c(1600), c(1900)]
    const out = fillGap(local, 400, 1600, [c(700, 7), c(1000, 7), c(1300, 7)])!
    expect(out.map((b) => b.t)).toEqual([100, 400, 700, 1000, 1300, 1600, 1900])
    expect(out[2].c).toBe(7)
    expect(local).toHaveLength(4)
  })

  it('fillGap ignores bars outside the gap or out of order', () => {
    const local = [c(400), c(1600)]
    const out = fillGap(local, 400, 1600, [c(400, 9), c(1000), c(700), c(1300), c(1600, 9), c(1900)])!
    expect(out.map((b) => b.t)).toEqual([400, 1000, 1300, 1600])
    expect(out[0].c).toBe(1)
  })

  it('fillGap refuses when the two bars are no longer adjacent, or nothing fits', () => {
    expect(fillGap([c(400), c(1000), c(1600)], 400, 1600, [c(700)])).toBeNull()
    expect(fillGap([c(700), c(1600)], 400, 1600, [c(1000)])).toBeNull()
    expect(fillGap([c(400)], 400, 1600, [c(1000)])).toBeNull()
    expect(fillGap([c(400), c(1600)], 400, 1600, [])).toBeNull()
    expect(fillGap([], 400, 1600, [c(1000)])).toBeNull()
  })

  it('normalizeBars leaves an ordered series alone and repairs a broken one', () => {
    expect(normalizeBars([])).toBeNull()
    expect(normalizeBars([c(1), c(2), c(3)])).toBeNull()
    expect(normalizeBars([c(3), c(1), c(2)])!.map((b) => b.t)).toEqual([1, 2, 3])
    const dup = normalizeBars([c(1), c(2, 5), c(2, 6), c(3)])!
    expect(dup.map((b) => b.t)).toEqual([1, 2, 3])
    expect(dup[1].c).toBe(6)
  })
})
