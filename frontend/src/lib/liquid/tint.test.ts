import { describe, expect, it } from 'vitest'
import { mixTint } from './tint'

const GLASS = [255, 255, 255, 0.07]
const FROST = [26, 26, 33, 0.56]
const VIOLET = [92, 40, 240, 1]
const parse = (s: string) => /rgba\((\d+),(\d+),(\d+),([\d.]+)\)/.exec(s)!.slice(1).map(Number)
/** 盖在深色页面上的亮度 / brightness over a dark page */
const over = (s: string, bg: number) => { const [r, , , a] = parse(s); return r * a + bg * (1 - a) }

describe('mixTint', () => {
  it('两头就是原来的颜色 / the ends are the given colours', () => {
    expect(mixTint(GLASS, FROST, 0)).toBe('rgba(255,255,255,0.070)')
    expect(mixTint(GLASS, FROST, 1)).toBe('rgba(26,26,33,0.560)')
    expect(mixTint(VIOLET, FROST, 0)).toBe('rgba(92,40,240,1.000)')
  })
  it('半路不会比两头更亮：弹窗开关时不闪灰 / never brighter than either end on the way', () => {
    for (const bg of [0, 8, 20, 40]) {
      const top = Math.max(over(mixTint(GLASS, FROST, 0), bg), over(mixTint(GLASS, FROST, 1), bg)) + 0.6
      for (let k = 0; k <= 1.0001; k += 0.05) expect(over(mixTint(GLASS, FROST, k), bg)).toBeLessThanOrEqual(top)
    }
  })
  it('两头都全透明时不出 NaN / fully transparent ends stay valid', () => {
    expect(mixTint([255, 255, 255, 0], [0, 0, 0, 0], 0.5)).toBe('rgba(0,0,0,0.000)')
  })
})
