import { describe, expect, it } from 'vitest'
import { joinTail, olderBarsChanged, pageDiffers, tailHasHole } from './tailRepair'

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
