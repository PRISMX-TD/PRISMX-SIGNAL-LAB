import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const history = vi.fn()
const latest = vi.fn()
vi.mock('../../../api/client', () => ({ chartApi: { history: (...a: unknown[]) => history(...a), latest: (...a: unknown[]) => latest(...a) } }))

import { intrabarBars, intrabarLadder, resetIntrabar, subscribeIntrabar } from './intrabar'
import { placeIntrabar } from './ext/volume'

const m1 = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ t: from + i * 60, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }))
const flush = async () => { await vi.advanceTimersByTimeAsync(400); await Promise.resolve() }

describe('intrabar bars for volume profiles', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-26T12:00:00Z')); history.mockReset(); latest.mockReset(); resetIntrabar() })
  afterEach(() => { vi.useRealTimers() })

  it('follows TradingView’s ladder: smallest timeframe below the chart’s with few enough bars', () => {
    expect(intrabarLadder(3600, 16 * 3600).map((x) => x.code)).toEqual(['1', '5', '15'])
    expect(intrabarLadder(3600, 5 * 86400).map((x) => x.code)).toEqual(['5', '15']) // 7200 M1 bars > 3000
    expect(intrabarLadder(60, 3600)).toEqual([]) // nothing below 1 minute
  })

  it('waits for the range to settle, loads once, then serves the bars from cache', async () => {
    const t0 = Date.UTC(2026, 10, 25, 0) / 1000
    history.mockResolvedValue({ bars: m1(t0 - 600, 30), hasMore: true })
    const hit = vi.fn()
    subscribeIntrabar(hit)
    expect(intrabarBars('EURUSD', '60', t0, t0 + 1200, 'd1')).toBeNull()
    expect(intrabarBars('EURUSD', '60', t0, t0 + 1200, 'd1')).toBeNull() // same range: still one timer
    await flush()
    expect(history).toHaveBeenCalledTimes(1)
    expect(history.mock.calls[0]).toEqual(['EURUSD', '1', 1000, t0 + 1200, true])
    expect(hit).toHaveBeenCalled()
    const r = intrabarBars('EURUSD', '60', t0, t0 + 1200, 'd1')!
    expect(r.code).toBe('1')
    expect(r.bars).toHaveLength(20) // [t0, t0 + 1200)
    expect(r.bars[0].t).toBe(t0)
    // 区间缩小仍在已拉的范围内：不再请求 / a narrower range inside the loaded span: no new request
    expect(intrabarBars('EURUSD', '60', t0 + 300, t0 + 900, 'd1')!.bars).toHaveLength(10)
    expect(history).toHaveBeenCalledTimes(1)
  })

  it('steps up a level when the database has no 1-minute history that far back', async () => {
    const t0 = Date.UTC(2026, 9, 1, 0) / 1000
    history.mockImplementation((_s: string, code: string) => Promise.resolve(code === '1'
      ? { bars: m1(t0 + 7200, 10), hasMore: false } // starts two hours late
      : { bars: Array.from({ length: 4 }, (_, i) => ({ t: t0 + i * 300, o: 1, h: 2, l: 0.5, c: 1.5, v: 5 })), hasMore: true }))
    expect(intrabarBars('EURUSD', '60', t0, t0 + 1200, 'd2')).toBeNull()
    await flush()
    expect(intrabarBars('EURUSD', '60', t0, t0 + 1200, 'd2')).toBeNull() // M1 short → now loading M5
    await flush()
    const r = intrabarBars('EURUSD', '60', t0, t0 + 1200, 'd2')!
    expect(r.code).toBe('5')
    expect(r.bars).toHaveLength(4)
  })

  it('partial + max: a bigger page budget, and a short history is still used as far as it goes', async () => {
    const now = Date.now() / 1000
    const t0 = now - 20 * 86400
    // 每页 1000 根往回取，取到第 5 页就没了（库里只有约 3.5 天）/ pages of 1000 going back; history ends on page 5
    let page = 0
    history.mockImplementation(() => {
      page++
      const end = Math.floor(now / 60) * 60 - (page - 1) * 60000
      return Promise.resolve({ bars: m1(end - 60000, 1000), hasMore: page < 5 })
    })
    expect(intrabarBars('EURUSD', '240', t0, Infinity, 'f1', '1', { max: 30000, partial: true })).toBeNull()
    await flush()
    expect(history).toHaveBeenCalledTimes(5) // 3000 根的默认上限只会取 3 页 / the 3000-bar default would stop at 3
    const r = intrabarBars('EURUSD', '240', t0, Infinity, 'f1', '1', { max: 30000, partial: true })!
    expect(r.code).toBe('1')
    expect(r.bars).toHaveLength(5000)
    // 不允许部分覆盖时同样的情况算这一级不可用 / without partial the same history marks the level unusable
    resetIntrabar(); history.mockClear(); page = 0
    intrabarBars('EURUSD', '240', t0, Infinity, 'f2', '1', { max: 30000 })
    await flush()
    expect(intrabarBars('EURUSD', '240', t0, Infinity, 'f2', '1', { max: 30000 })).toBeNull()
  })

  it('any: gives the named level on a chart that is not above it', async () => {
    const now = Date.now() / 1000
    const t0 = now - 3600
    history.mockResolvedValue({ bars: m1(Math.floor(now / 60) * 60 - 3600, 60), hasMore: false })
    expect(intrabarBars('EURUSD', '1', t0, Infinity, 'g1', '1', { max: 9000, partial: true })).toBeNull()
    await flush()
    expect(history).not.toHaveBeenCalled() // 默认只给比图表小的 / by default only levels below the chart
    intrabarBars('EURUSD', '1', t0, Infinity, 'g1', '1', { max: 9000, partial: true, any: true })
    await flush()
    expect(intrabarBars('EURUSD', '1', t0, Infinity, 'g1', '1', { max: 9000, partial: true, any: true })!.bars.length).toBeGreaterThan(50)
  })

  it('a longer live range only loads what is missing on its left', async () => {
    const last = Math.floor(Date.now() / 60_000) * 60
    const from = last - 5000 * 60
    history.mockImplementation((_s: string, _c: string, n: number, before?: number) => {
      const end = before ?? last + 60
      const start = Math.max(from, end - n * 60)
      return Promise.resolve({ bars: m1(start, Math.round((end - start) / 60)), hasMore: start > from })
    })
    const opt = { max: 12000, partial: true, any: true }
    intrabarBars('EURUSD', '60', last - 900 * 60, Infinity, 'h1', '1', opt)
    await flush()
    expect(history).toHaveBeenCalledTimes(1)
    intrabarBars('EURUSD', '60', last - 2900 * 60, Infinity, 'h2', '1', opt)
    await flush()
    expect(history).toHaveBeenCalledTimes(3)
    expect(history.mock.calls[1][3]).toBe(last - 999 * 60) // 接着已有的最早一根往前 / continues before the earliest bar already here
    expect(intrabarBars('EURUSD', '60', last - 2900 * 60, Infinity, 'h2', '1', opt)!.bars).toHaveLength(2901)
  })

  it('rests after a failed load instead of refetching on every repaint', async () => {
    const t0 = Date.UTC(2026, 10, 25, 0) / 1000
    history.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ bars: m1(t0 - 600, 30), hasMore: true })
    const ask = () => intrabarBars('EURUSD', '60', t0, t0 + 1200, 'r1')
    ask()
    await flush()
    for (let i = 0; i < 10; i++) { ask(); await flush() }
    expect(history).toHaveBeenCalledTimes(1)
    vi.setSystemTime(Date.now() + 10_000)
    ask()
    await flush()
    expect(history).toHaveBeenCalledTimes(2)
    expect(ask()!.bars).toHaveLength(20)
  })

  it('fills the gap after the page slept in the background', async () => {
    const last = Math.floor(Date.now() / 60_000) * 60
    history.mockResolvedValue({ bars: m1(last - 60 * 60, 61), hasMore: false })
    latest.mockResolvedValue({ bars: [] })
    const ask = () => intrabarBars('EURUSD', '60', last - 1800, Infinity, 'i1', '1')
    ask()
    await flush()
    vi.setSystemTime(Date.now() + 31_000)
    ask()
    expect(latest.mock.calls[0]).toEqual(['EURUSD', '1', 3])
    await flush()
    vi.setSystemTime(Date.now() + 2 * 3600_000)
    ask()
    expect(history).toHaveBeenCalledTimes(2)
    expect(history.mock.calls[1][2]).toBeGreaterThanOrEqual(120)
  })

  it('places each lower-timeframe bar at the chart bar it falls in', () => {
    const chart = [{ x: 10, t: 0, o: 1, h: 1, l: 1, c: 1, v: 1 }, { x: 20, t: 3600, o: 1, h: 1, l: 1, c: 1, v: 1 }]
    const ib = [0, 1800, 3600, 5400].map((t) => ({ x: NaN, t, o: 1, h: 1, l: 1, c: 1, v: 1 }))
    expect(placeIntrabar(ib, chart).map((b) => b.x)).toEqual([10, 10, 20, 20])
  })
})
