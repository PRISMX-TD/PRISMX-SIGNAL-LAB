import { describe, expect, it, vi } from 'vitest'
import type { Candle } from '../../../api/types'
import { computeAll } from './compute'
import { defaultInputs } from './registry'
import { DEFS5, FLOW_COVER, FLOW_LTF_MAX, FLOW_SIZES, deltaFlowBins, flowLtf, fmtFlow, fmtVol, intrabarDelta, rollingPercentile } from './registry5'
import { blendColor } from './style'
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
  ({ uid: type, type, inputs: { ...defaultInputs(DEFS5.find((d) => d.id === type)!), ...over }, styles: {}, pane: 'main' })
const run = (type: string, bars: Candle[], over: Inputs = {}, extra: object = {}): IndExtras =>
  computeAll({ list: [inst(type, over)], bars, interval: '15', digits: 2, priceBased: false, symbol: 'XAUUSD', ...extra }).get(type)!.extras

describe('helpers', () => {
  it('formats volume like the script', () => {
    expect(fmtVol(12601)).toBe('12.6K')
    expect(fmtVol(-10080)).toBe('-10.08K')
    expect(fmtVol(4385)).toBe('4.39K')
    expect(fmtVol(2_500_000)).toBe('2.5M')
    expect(fmtVol(999)).toBe('999')
    // Flow 用原脚本的 fmt：没有 B 档 / Flow uses the script's fmt: no B tier
    expect(fmtFlow(1_500_000_000)).toBe('1500M')
    expect(fmtFlow(-10080)).toBe('-10.08K')
  })

  it('percentile interpolates at rank q·len − 0.5 like TradingView', () => {
    const p = rollingPercentile([1, 2, 3, 4, 5], 5, 50)
    expect(p.slice(0, 4)).toEqual([null, null, null, null])
    expect(p[4]).toBe(3)
    expect(rollingPercentile([10, 0, 20, 30], 4, 60)[3]).toBeCloseTo(19) // sorted 0 10 20 30, rank 1.9
    expect(rollingPercentile([10, 0, 20, 30], 4, 0)[3]).toBe(0)
    expect(rollingPercentile([10, 0, 20, 30], 4, 100)[3]).toBe(30)
    // TradingView 在 OANDA:XAUUSD 1 小时上 ta.percentile_linear_interpolation(volume, 20, 60) 的结果
    // TradingView's ta.percentile_linear_interpolation(volume, 20, 60) on OANDA:XAUUSD 1h
    const v = [6079, 16032, 21592, 59488, 66771, 30966, 17666, 31487, 43937, 33363, 45926, 45029, 72054, 53499, 50074, 97541, 85915, 97392, 74060, 27399]
    expect(rollingPercentile(v, 20, 60)[19]).toBe(51786.5)
  })

  it('blends two colours and multiplies the alpha', () => {
    const cc = { up: '#00ff00', down: '#ff0000' } as never
    expect(blendColor({ color: '#000000', opacity: 100 }, { color: '#ffffff', opacity: 100 }, 0.5, 0.5, cc)).toBe('rgba(128, 128, 128, 0.5)')
    expect(blendColor({ color: 'down', opacity: 50 }, { color: 'up', opacity: 50 }, 0, 1, cc)).toBe('rgba(255, 0, 0, 0.5)')
  })
})

describe('DeltaFlow VP', () => {
  it('bins by close within one bin height of the middle (a bar lands in neighbouring bins too)', () => {
    const bars: Candle[] = [
      { t: 0, o: 0, h: 10, l: 0, c: 5, v: 100 },
      { t: 60, o: 6, h: 6, l: 4, c: 5.5, v: 50 }, // bear / close < open
    ]
    const b = deltaFlowBins(bars, 200, 10)!
    expect(b.step).toBe(1)
    // 收 5：中点 4.5 / 5.5 在 1 以内，3.5 / 6.5 不在（|1.5|）；中点 4.5 与 5 差 0.5，5.5 差 0.5
    expect(b.vol.map((v, k) => (v > 0 ? k : -1)).filter((k) => k >= 0)).toEqual([4, 5, 6])
    expect(b.bull[4]).toBe(100)
    expect(b.bear[5]).toBe(50)
    expect(b.bear[6]).toBe(50)
  })

  it('draws the profile 100 + offset bars right of the newest bar, POC outlined', () => {
    const bars = randomBars(400, 3, 900)
    const x = run('dfvp', bars)
    const start = bars.length - 1 + 105
    const rects = x.rects!
    const heat = rects.filter((r) => r.back)
    expect(heat.length).toBeGreaterThan(0)
    expect(heat.every((r) => r.i2 === start && r.fill!.startsWith('g:bear,bull,'))).toBe(true)
    const poc = rects.filter((r) => r.stroke === 'f:poc')
    expect(poc).toHaveLength(1)
    expect(poc[0].i1).toBe(start - 200 - 50 - 100)
    const tags = rects.filter((r) => r.text?.startsWith('Δ '))
    expect(tags).toHaveLength(30)
    expect(tags.every((r) => r.i1 === start && r.i2 === start + 15)).toBe(true)
    // 多 / 空半条的宽度不超过总量条 / bull / bear halves are no wider than the total bar
    const bulls = rects.filter((r) => r.fill === 'f:bull')
    expect(bulls).toHaveLength(30)
    expect(bulls.every((r) => start - r.i1 <= 100)).toBe(true)
  })

  it('switches features off', () => {
    const x = run('dfvp', randomBars(300, 4, 900), { dfHeat: false, dfDelta: false, dfBars: false, dfPoc: false })
    expect(x.rects!.length).toBe(30)
    expect(x.rects!.every((r) => !r.back && !r.text)).toBe(true)
  })
})

describe('Flow delta bubbles', () => {
  it('classifies intrabars like requestVolumeDelta and splits them into chart bars', () => {
    const chart: Candle[] = [{ t: 0, o: 0, h: 0, l: 0, c: 0, v: 0 }, { t: 300, o: 0, h: 0, l: 0, c: 0, v: 0 }]
    const ltf: Candle[] = [
      { t: 0, o: 1, h: 2, l: 1, c: 2, v: 10 }, // up → +10
      { t: 60, o: 2, h: 2, l: 2, c: 2, v: 5 }, // flat, same close → keeps buy → +5
      { t: 120, o: 2, h: 2, l: 1, c: 1, v: 4 }, // down → −4
      { t: 300, o: 1, h: 1, l: 1, c: 1, v: 3 }, // flat, same close → keeps sell → −3
      { t: 360, o: 1, h: 2, l: 1, c: 1.5, v: 0 },
    ]
    const r = intrabarDelta(chart, ltf)
    expect(r.d).toEqual([11, -3])
    expect(r.vw[0]).toBeCloseTo((10 * 5 / 3 + 5 * 2 + 4 * 4 / 3) / 19)
  })

  it('picks the script’s lower timeframe: intraday 1m, daily 5m, else 60m', () => {
    expect(flowLtf('1', null)).toBe('1')
    expect(flowLtf('15', null)).toBe('1')
    expect(flowLtf('60', null)).toBe('1')
    expect(flowLtf('240', null)).toBe('1')
    expect(flowLtf('D', null)).toBe('5')
    expect(flowLtf('W', null)).toBe('60')
    expect(flowLtf('60', '15')).toBe('15')
  })

  const bars = randomBars(600, 7, 900)

  it('synthetic delta: bubbles only above the percentile, sized by |z|, numbers on the strongest', () => {
    const x = run('flow', bars, { flSrc: 'synthetic' })
    const bub = x.dots!.filter((d) => d.shape === 'circle')
    expect(bub.length).toBeGreaterThan(50)
    expect(bub.length).toBeLessThan(bars.length * 0.6)
    expect(new Set(bub.map((d) => d.size)).size).toBeGreaterThan(2)
    expect(bub.every((d) => FLOW_SIZES.includes(d.size))).toBe(true)
    // solid：透明度只看「气泡透明度」，同原脚本 color.new / solid: only Bubble Transparency counts, as the script's color.new
    expect(bub.every((d) => /^g:(agg|pas)[BS],(agg|pas)[BS],0,0\.3,1$/.test(d.color))).toBe(true)
    const withNum = bub.filter((d) => d.text)
    expect(withNum.length).toBeGreaterThan(0)
    expect(withNum.length).toBeLessThan(bub.length)
    // 默认放在 hlc3（估算时没有 VWAP）/ placed at hlc3 by default (no VWAP when estimated)
    const b = bars[bub[0].i]
    expect(bub[0].p).toBeCloseTo((b.h + b.l + b.c) / 3)
  })

  it('no filter + minimal: every non-zero bar gets a tiny dot without numbers', () => {
    const x = run('flow', bars, { flSrc: 'synthetic', flFilter: 'noFilter', flMinimal: true, flAbs: false })
    const bub = x.dots!.filter((d) => d.shape === 'circle')
    expect(bub.length).toBe(bars.filter((b) => b.h > b.l && b.c !== (b.h + b.l) / 2).length)
    expect(bub.every((d) => d.size === FLOW_SIZES[0] && !d.text)).toBe(true)
  })

  it('absorption replaces the bubble with a diamond; arrows and table on request', () => {
    const x = run('flow', bars, { flSrc: 'synthetic', flArrows: true, flTable: true, flAbsMult: 1, flAbsMaxZ: 0.3 })
    const abs = x.dots!.filter((d) => d.shape === 'diamond')
    expect(abs.length).toBeGreaterThan(0)
    expect(abs.every((d) => d.text === 'ABS')).toBe(true)
    const absIdx = new Set(abs.map((d) => d.i))
    expect(x.dots!.some((d) => d.shape === 'circle' && absIdx.has(d.i))).toBe(false)
    expect(x.dots!.some((d) => d.shape === 'triUp' || d.shape === 'triDn')).toBe(true)
    expect(x.table!.rows.map((r) => r.k)).toEqual(['mk.fl_src', 'mk.fl_delta', 'mk.fl_z', 'mk.fl_sess', 'mk.fl_sig', 'mk.fl_abs'])
    expect(x.table!.rows[0].v).toBe('mk.fl_synthetic')
  })

  it('auto: asks for 1-minute bars on a 15-minute chart and uses them where they exist', () => {
    vi.useFakeTimers()
    vi.setSystemTime((bars[bars.length - 1].t + 900) * 1000)
    const intrabar = vi.fn((_code: string, t0: number) => {
      // 每根 15 分钟线拆成 15 根 1 分钟线，全部收涨 → 净量 = +量 / fifteen rising 1m bars per 15m bar → delta = +volume
      const out: Candle[] = []
      for (const b of bars) if (b.t >= t0) for (let i = 0; i < 15; i++) out.push({ t: b.t + i * 60, o: b.l, h: b.h, l: b.l, c: b.h, v: b.v / 15 })
      return out
    })
    const x = run('flow', bars, { flTable: true, flFilter: 'noFilter', flAbs: false }, { intrabar })
    vi.useRealTimers()
    expect(intrabar).toHaveBeenCalledTimes(1)
    const [code, t0, , opt] = intrabar.mock.calls[0] as unknown as [string, number, string, object]
    expect(code).toBe('1')
    // 盖住最近 FLOW_COVER 根，可以只取到一部分 / covers the last FLOW_COVER bars, partial data allowed
    expect(t0).toBe(bars[bars.length - FLOW_COVER].t)
    expect(opt).toEqual({ max: FLOW_LTF_MAX, partial: true })
    // 有小周期的 K 线全是买气泡，位置在 VWAP（(h+l+h)/3）/ bars with intrabars are all buy bubbles at the VWAP
    const late = x.dots!.filter((d) => bars[d.i].t >= t0)
    expect(late.length).toBeGreaterThan(0)
    expect(late.every((d) => /^g:(agg|pas)B,/.test(d.color))).toBe(true)
    const b = bars[late[0].i]
    expect(late[0].p).toBeCloseTo((2 * b.h + b.l) / 3)
    expect(x.table!.rows[0].v).toBe('{{mk.fl_intrabar}} (1)')
  })
})
