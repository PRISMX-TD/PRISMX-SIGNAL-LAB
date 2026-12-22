// 图表数据会话的竞争 / 乱序测试：假数据源（每个请求由测试决定何时返回）+ 假图表引擎 + 假计时器。
// 判据只有一条——图上的 K 线必须是服务器那段数据的连续子段，中间不能缺。
// Race / ordering tests for the chart-data session: a fake feed (the test decides when each request
// resolves), a fake engine and fake timers. One criterion: the bars on the chart must be a
// contiguous slice of the server's series — nothing missing in the middle.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Candle } from '../../api/types'
import type { ChartDataSessionDeps } from './chartDataSession'

vi.mock('../../api/client', () => ({ chartApi: {} }))
// chartConfig 经 api/utils 带进 i18n（读 window.location），这里用不到 / chartConfig pulls i18n in via api/utils; not needed here
vi.mock('../../api/utils', () => ({ baseSymbol: (s: string) => s }))

const IV = 300
const T0 = 1_780_000_200 // 落在 5 分钟网格上 / on the 5-minute grid

class FakeDoc extends EventTarget { hidden = false }

interface Call { kind: 'history' | 'between'; limit: number; before?: number; from?: number; to?: number; resolve: () => void; reject: () => void; done: boolean }

// 服务器：一条连续的 5 分钟序列，可带休市缺口；history 按调用时刻的数据算结果，测试决定何时放行。
// The server: one continuous 5-minute series (optionally with a closure); history computes its result
// at call time and the test decides when to release it.
function makeServer(count: number, closure?: { every: number; bars: number }) {
  let bars: Candle[] = []
  let t = T0
  for (let i = 0; i < count; i++) {
    bars.push({ t, o: 100 + i, h: 101 + i, l: 99 + i, c: 100.5 + i, v: 10 })
    t += IV
    // 每 every 根休市 closure.bars 根（每天同一时刻的结算休市）/ a closure of closure.bars every `every` bars
    if (closure && (i + 1) % closure.every === 0) t += closure.bars * IV
  }
  const calls: Call[] = []
  // 暂时拿走一段（服务器还没补齐），返回放回去的函数 / take a stretch out (not backfilled yet); returns the restore
  const withhold = (fromIndex: number, n: number) => {
    const taken = bars.slice(fromIndex, fromIndex + n)
    bars = [...bars.slice(0, fromIndex), ...bars.slice(fromIndex + n)]
    return () => { bars = [...bars, ...taken].sort((a, b) => a.t - b.t) }
  }
  const append = (n: number) => {
    for (let i = 0; i < n; i++) {
      const last = bars[bars.length - 1]
      bars.push({ t: last.t + IV, o: last.c, h: last.c + 1, l: last.c - 1, c: last.c + 0.5, v: 10 })
    }
  }
  const feed = {
    history: (limit: number, before?: number) => new Promise<{ symbol: string; interval: string; bars: Candle[]; hasMore: boolean }>((resolve, reject) => {
      // 历史库只有已收盘的：最后一根算形成中，不返回 / closed bars only: the last one is forming
      const closed = bars.slice(0, -1)
      const pool = before === undefined ? closed : closed.filter((b) => b.t < before)
      const page = pool.slice(-limit)
      const call: Call = {
        kind: 'history', limit, before, done: false,
        resolve: () => { call.done = true; resolve({ symbol: 'XAUUSD', interval: '5', bars: page.map((b) => ({ ...b })), hasMore: page.length === limit }) },
        reject: () => { call.done = true; reject(new Error('network')) },
      }
      calls.push(call)
    }),
    latest: (n = 2) => Promise.resolve({ bars: bars.slice(-n).map((b) => ({ ...b })), updatedAt: Date.now() / 1000, now: Date.now() / 1000 }),
    between: (from: number, to: number) => new Promise<Candle[]>((resolve, reject) => {
      const res = bars.slice(0, -1).filter((b) => b.t > from && b.t < to).map((b) => ({ ...b }))
      const call: Call = {
        kind: 'between', limit: 0, from, to, done: false,
        resolve: () => { call.done = true; resolve(res) },
        reject: () => { call.done = true; reject(new Error('network')) },
      }
      calls.push(call)
    }),
    dayBars: () => null,
  }
  const pending = (pred: (c: Call) => boolean) => calls.filter((c) => !c.done && pred(c))
  return { get bars() { return bars }, calls, feed, append, pending, withhold }
}

// 假引擎：renderAll 像 lightweight-charts 的 setData 一样要求时间严格递增；每次重画后下一「帧」
// 通知一次可视范围（图上显示最后 120 根）。
// Fake engine: renderAll demands strictly ascending times like lightweight-charts' setData, and the
// next "frame" after a redraw reports the visible range (the last 120 bars on screen).
function makeEngine() {
  const candlesRef = { current: [] as Candle[] }
  const barTimesRef = { current: [] as number[] }
  const subs = new Set<(r: { from: number; to: number } | null) => void>()
  let range = { from: 0, to: 0 }
  let frame: ReturnType<typeof setTimeout> | undefined
  const badRenders: string[] = []
  // 图上真正画着的 K 线：只有重画才会变（会话自己清引用不算）/ what is really painted: only a redraw changes it
  const painted = { bars: [] as number[], ind: [] as number[] }
  const queueFrame = () => {
    if (frame !== undefined) return
    frame = setTimeout(() => {
      frame = undefined
      const n = barTimesRef.current.length
      range = { from: n - 120, to: n - 1 + 5 }
      subs.forEach((f) => f(range))
    }, 16)
  }
  const ts = {
    fitContent: () => queueFrame(),
    scrollToRealTime: () => queueFrame(),
    getVisibleLogicalRange: () => range,
    setVisibleLogicalRange: (r: { from: number; to: number }) => { range = r; views.push(r) },
    subscribeVisibleLogicalRangeChange: (f: (r: { from: number; to: number } | null) => void) => { subs.add(f) },
    unsubscribeVisibleLogicalRangeChange: (f: (r: { from: number; to: number } | null) => void) => { subs.delete(f) },
    options: () => ({ rightOffset: 8 }),
  }
  const render = () => {
    const times = candlesRef.current.map((b) => b.t)
    for (let i = 1; i < times.length; i++) if (times[i] <= times[i - 1]) { badRenders.push(`not ascending at ${i}`); return }
    barTimesRef.current = times
    painted.bars = times
    queueFrame()
  }
  const engine = {
    chartRef: { current: { timeScale: () => ts } },
    candlesRef, barTimesRef,
    lastTimeRef: { current: 0 },
    loadingOlderRef: { current: false },
    hasMoreHistoryRef: { current: true },
    isFollowingLiveRef: { current: true },
    recomputeIndicators: () => { painted.ind = candlesRef.current.map((b) => b.t) },
    renderAll: render,
    renderTail: render,
  } as unknown as ChartDataSessionDeps['engine']
  const views: { from: number; to: number }[] = []
  const setRange = (r: { from: number; to: number }) => { range = r; subs.forEach((f) => f(range)) }
  return { engine, candlesRef, barTimesRef, badRenders, painted, views, setRange }
}

const replayCtl = {
  attach: () => {}, detach: () => null, isActive: () => false, replaceLive: () => {}, prependOlderVisible: () => null,
} as unknown as ChartDataSessionDeps['replayCtl']

// 图上的 bar 必须是服务器已收盘序列的连续子段（最后可以多出形成中 / 本地开的几根）。
// The chart's bars must be a contiguous slice of the server's closed series (a few forming / locally
// opened bars may trail it).
function holesIn(local: Candle[], server: Candle[]): number[] {
  if (local.length === 0) return []
  const have = new Set(local.map((b) => b.t))
  const first = local[0].t, last = local[local.length - 1].t
  return server.filter((b) => b.t > first && b.t < last && !have.has(b.t)).map((b) => b.t)
}

async function setup() {
  vi.resetModules()
  // 先加载模块再装假的 window / document：chartConfig 加载时会读画布颜色（有 document 就调 getComputedStyle）
  // Load the module before stubbing window / document: chartConfig reads canvas colours at import
  const mod = await import('./chartDataSession')
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', new FakeDoc())
  return mod
}

// 让 promise 回调与 16ms 的「帧」都跑完 / flush promise callbacks and the 16ms "frames"
const settle = async () => { for (let i = 0; i < 6; i++) { await vi.advanceTimersByTimeAsync(20) } }

function start(mod: Awaited<ReturnType<typeof setup>>, server: ReturnType<typeof makeServer>, eng: ReturnType<typeof makeEngine>, symbol = 'XAUUSD', extra: Partial<ChartDataSessionDeps> = {}) {
  const loadOlderOnceRef: ChartDataSessionDeps['loadOlderOnceRef'] = { current: null }
  const stop = mod.startChartDataSession({
    symbol, interval: '5', engine: eng.engine, replayCtl, loadOlderOnceRef,
    setHasData: () => {}, setStale: () => {}, setLastPrice: () => {}, setDayStats: () => {},
    feed: server.feed as unknown as ChartDataSessionDeps['feed'],
    ...extra,
  })
  return Object.assign(stop, { loadOlder: () => loadOlderOnceRef.current?.() })
}

const isFirstPage = (c: Call) => c.kind === 'history' && c.before === undefined
const isOlderPage = (c: Call) => c.kind === 'history' && c.before !== undefined
const isBetween = (c: Call) => c.kind === 'between'

// 正常打开一张图：首屏 + 一页更早的 / a normal open: the first page plus one older page
async function openChart(mod: Awaited<ReturnType<typeof setup>>, server: ReturnType<typeof makeServer>, symbol = 'XAUUSD') {
  const eng = makeEngine()
  const stop = start(mod, server, eng, symbol)
  await settle()
  server.pending(isFirstPage)[0].resolve()
  await settle()
  server.pending(isOlderPage).forEach((c) => c.resolve())
  await settle()
  return { eng, stop }
}

describe('chart data session', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-10T05:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('first open: history then one older page, no holes', async () => {
    const mod = await setup()
    const server = makeServer(2000)
    const eng = makeEngine()
    const stop = start(mod, server, eng)
    await settle()
    server.pending(isFirstPage)[0].resolve()
    await settle()
    const older = server.pending(isOlderPage)
    expect(older).toHaveLength(1)
    older[0].resolve()
    await settle()
    expect(eng.candlesRef.current.length).toBeGreaterThan(500)
    expect(holesIn(eng.candlesRef.current, server.bars)).toEqual([])
    stop()
  })

  // 2026-12-10 用户截图：XAUUSD 5 分钟图 05:10–09:05 之间缺了 36 根。切回刚看过的品种时先用内存快照
  // （最近 60 根）画出来，图表下一帧就报「左边快到头了」并按快照最早那根去翻页；与此同时首屏历史
  // （最新 50 根）回来，把图上换成这 50 根；随后那页更早的历史到了，被直接接在这 50 根前面——
  // 快照最早那根到这 50 根最早那根之间就成了洞，离开得越久洞越大。
  // 2026-12-10 user screenshot: 36 bars missing on XAUUSD M5 between 05:10 and 09:05. Returning to a
  // recently viewed symbol paints the in-memory snapshot (newest 60 bars); a frame later the chart
  // reports "near the left edge" and pages back from the snapshot's first bar. Meanwhile the first
  // history page (newest 50) lands and replaces the chart; then the older page arrives and is glued
  // in front of those 50 — leaving a hole from the snapshot's first bar to the page's first bar,
  // wider the longer the user was away.
  it('returning to a symbol: an older page requested from the snapshot must not leave a hole', async () => {
    const mod = await setup()
    const server = makeServer(2000)
    // 第一次打开：正常加载，然后离开（存下最近 60 根的快照）/ first visit, then leave (snapshot kept)
    const a = makeEngine()
    const stopA = start(mod, server, a)
    await settle()
    server.pending(isFirstPage)[0].resolve()
    await settle()
    server.pending(isOlderPage).forEach((c) => c.resolve())
    await settle()
    stopA()
    server.pending(() => true).forEach((c) => c.resolve())

    // 两个多小时后切回来 / back a couple of hours later
    server.append(26)
    const b = makeEngine()
    const stopB = start(mod, server, b)
    expect(b.candlesRef.current.length).toBeGreaterThan(0) // 快照秒开 / instant snapshot paint
    await settle()
    // 首屏历史先回来，快照期间发出的翻页（如果有）后回来——线上常见的顺序（首屏走 15 秒共享缓存）
    // The first page lands first and any page requested during the snapshot lands after it — the
    // usual production order (the first page is served from a 15s shared cache).
    const early = server.pending(isOlderPage)
    server.pending(isFirstPage)[0].resolve()
    await settle()
    early.forEach((c) => c.resolve())
    await settle()
    server.pending(() => true).forEach((c) => c.resolve())
    await settle()
    expect(b.badRenders).toEqual([])
    expect(holesIn(b.candlesRef.current, server.bars)).toEqual([])
    expect(b.candlesRef.current.length).toBeGreaterThan(500)
    stopB()
  })

  it('does not page left while only the snapshot is on the chart', async () => {
    const mod = await setup()
    const server = makeServer(2000)
    const a = await openChart(mod, server)
    a.stop()
    server.append(26)
    const b = makeEngine()
    const stopB = start(mod, server, b)
    await settle()
    await settle()
    expect(server.pending(isOlderPage)).toHaveLength(0)
    server.pending(isFirstPage)[0].resolve()
    await settle()
    // 首屏落地后才翻，游标是首屏最早那根 / paging starts after the first page, from its first bar
    const older = server.pending(isOlderPage)
    expect(older).toHaveLength(1)
    const closed = server.bars.slice(0, -1)
    expect(older[0].before).toBe(closed[closed.length - 50].t)
    stopB()
  })

  // 翻页请求在路上时图上的数据被整段换掉（离开太久，尾部重拉接不上本地、只留新取的那段）：
  // 那页的游标已经不是现在最早那根，必须丢掉。
  // The chart's data is swapped while a paging request is in flight (away so long that the tail
  // refill can't reach the local data and keeps only what it fetched): the page's cursor is no
  // longer the first bar and it must be dropped.
  it('drops an older page whose cursor is no longer the first bar', async () => {
    const mod = await setup()
    const server = makeServer(6000)
    const { eng, stop } = await openChart(mod, server)
    const headBefore = eng.candlesRef.current[0].t
    void stop.loadOlder()
    await settle()
    const stalePage = server.pending(isOlderPage)
    expect(stalePage).toHaveLength(1)
    expect(stalePage[0].before).toBe(headBefore)
    // 离开很久：比尾部重拉最多能翻回来的（50 + 4×500）还多 / away longer than the refill can page back
    server.append(3000)
    await vi.advanceTimersByTimeAsync(3100) // 轮询发现洞，开始重拉 / the poll sees the hole and refills
    for (let i = 0; i < 8; i++) {
      server.pending((c) => c.kind === 'history' && c !== stalePage[0]).forEach((c) => c.resolve())
      await settle()
    }
    expect(eng.candlesRef.current[0].t).toBeGreaterThan(headBefore)
    stalePage[0].resolve()
    await settle()
    // 审计的请求一个都没放行：没有洞靠的是丢掉过期那页，不是事后补 / no audit request was released
    expect(eng.badRenders).toEqual([])
    expect(holesIn(eng.candlesRef.current, server.bars)).toEqual([])
    stop()
  })

  it('back after a long absence: the tail refill pages back until it reaches the local bars', async () => {
    const mod = await setup()
    const server = makeServer(3000)
    const { eng, stop } = await openChart(mod, server)
    server.append(700)
    await vi.advanceTimersByTimeAsync(3100)
    for (let i = 0; i < 8; i++) {
      server.pending((c) => c.kind === 'history').forEach((c) => c.resolve())
      await settle()
    }
    expect(holesIn(eng.candlesRef.current, server.bars)).toEqual([])
    expect(eng.candlesRef.current[eng.candlesRef.current.length - 1].t).toBe(server.bars[server.bars.length - 1].t)
    stop()
  })

  it('a failed first page retries and then loads normally', async () => {
    const mod = await setup()
    const server = makeServer(2000)
    const eng = makeEngine()
    const stop = start(mod, server, eng)
    await settle()
    server.pending(isFirstPage)[0].reject()
    await settle()
    await vi.advanceTimersByTimeAsync(1600)
    const retry = server.pending(isFirstPage)
    expect(retry).toHaveLength(1)
    retry[0].resolve()
    await settle()
    // 失败后先画上的最新几根也触发过一次翻页：那页的游标在首屏落地后作废，被丢掉并按新数据重发。
    // The latest few bars painted after the failure also started a page; its cursor is void once the
    // first page lands, so it is dropped and re-requested from the new data.
    for (let i = 0; i < 3; i++) {
      server.pending(isOlderPage).forEach((c) => c.resolve())
      await settle()
    }
    expect(eng.badRenders).toEqual([])
    expect(holesIn(eng.candlesRef.current, server.bars)).toEqual([])
    expect(eng.candlesRef.current.length).toBeGreaterThan(500)
    stop()
  })

  // 兜底：洞已经在图上了（这里用「服务器当时还没补齐」造出来），审计发现后当场补上。
  // The safety net: a hole is already on the chart (made here by a server that hadn't backfilled
  // yet) and the audit fills it.
  // 换品种后、新数据到之前，图上不能还画着上一个品种的 K 线（价格轴也是它的，图上下单会按错价）。
  // After a symbol switch and before the new data lands, the previous symbol's bars must be off the
  // chart (its price scale too: an on-chart order would be placed at the wrong price).
  it('switching symbol clears the previous candles at once', async () => {
    const mod = await setup()
    const a = makeServer(2000)
    const { eng, stop } = await openChart(mod, a, 'XAUUSD')
    expect(eng.painted.bars.length).toBeGreaterThan(500)
    stop()
    const b = makeServer(2000)
    const stopB = start(mod, b, eng, 'EURUSD')
    expect(eng.painted.bars).toEqual([])
    expect(eng.painted.ind).toEqual([])
    await settle()
    b.pending(isFirstPage)[0].resolve()
    await settle()
    expect(eng.painted.bars.length).toBeGreaterThan(0)
    stopB()
  })

  // 图上下单锁：换品种起锁上；数据到、确认没有数据、第一次失败、或一直没结果满 8 秒都要解开。
  // The on-chart trading lock: on from the symbol switch; released by data, a confirmed empty
  // history, the first failure, or 8 s without any answer.
  describe('trading lock across a symbol switch', () => {
    const lock = () => {
      const seen = { settled: '' }
      return { seen, extra: { chartSymbolRef: { current: '' }, setSettledSymbol: (s: string) => { seen.settled = s } } }
    }
    async function switched() {
      const mod = await setup()
      const { seen, extra } = lock()
      const eng = makeEngine()
      const a = makeServer(2000)
      const stopA = start(mod, a, eng, 'XAUUSD', extra)
      expect(seen.settled).toBe('')
      await settle()
      a.pending(isFirstPage)[0].resolve()
      await settle()
      expect(seen.settled).toBe('XAUUSD')
      return { mod, seen, extra, eng, a, stopA }
    }

    it('unlocks when the data lands', async () => {
      const { mod, seen, extra, eng, stopA } = await switched()
      stopA()
      const b = makeServer(2000)
      const stop = start(mod, b, eng, 'EURUSD', extra)
      expect(seen.settled).toBe('')
      await settle()
      expect(seen.settled).toBe('')
      b.pending(isFirstPage)[0].resolve()
      await settle()
      expect(seen.settled).toBe('EURUSD')
      expect(eng.painted.bars.length).toBeGreaterThan(0)
      stop()
    })

    it('unlocks at the first failure, with the latest bars painted', async () => {
      const { mod, seen, extra, eng, stopA } = await switched()
      stopA()
      const b = makeServer(2000)
      const stop = start(mod, b, eng, 'EURUSD', extra)
      await settle()
      b.pending(isFirstPage)[0].reject()
      await settle()
      expect(seen.settled).toBe('EURUSD')
      expect(eng.painted.bars.length).toBeGreaterThan(0)
      stop()
    })

    it('unlocks on an empty history', async () => {
      const { mod, seen, extra, eng, stopA } = await switched()
      stopA()
      const stop = start(mod, makeServer(0), eng, 'EURUSD', extra)
      await settle()
      expect(seen.settled).toBe('')
      stop()
      const empty = makeServer(0)
      const stop2 = start(mod, empty, eng, 'EURUSD', extra)
      await settle()
      empty.pending(isFirstPage)[0].resolve()
      await settle()
      expect(seen.settled).toBe('EURUSD')
      stop2()
    })

    it('unlocks after 8 s when nothing answers', async () => {
      const { mod, seen, extra, eng, stopA } = await switched()
      stopA()
      const stop = start(mod, makeServer(2000), eng, 'EURUSD', extra)
      await vi.advanceTimersByTimeAsync(7900)
      expect(seen.settled).toBe('')
      await vi.advanceTimersByTimeAsync(200)
      expect(seen.settled).toBe('EURUSD')
      stop()
    })

    it('a session stopped before its data never unlocks the next symbol', async () => {
      const { mod, seen, extra, eng, stopA } = await switched()
      stopA()
      const b = makeServer(2000)
      const stopB = start(mod, b, eng, 'EURUSD', extra)
      await settle()
      stopB()
      const stopC = start(mod, makeServer(2000), eng, 'GBPUSD', extra)
      b.pending(isFirstPage)[0].resolve()
      await settle()
      expect(seen.settled).toBe('')
      expect(eng.painted.bars).toEqual([])
      stopC()
    })

    it('an interval change on the same symbol neither locks nor blanks the chart', async () => {
      const { mod, seen, extra, eng, a, stopA } = await switched()
      stopA()
      const shown = eng.painted.bars.length
      const stop = start(mod, a, eng, 'XAUUSD', { ...extra, interval: '15' })
      expect(seen.settled).toBe('XAUUSD')
      expect(eng.painted.bars.length).toBe(shown)
      stop()
    })
  })

  describe('older pages while panning', () => {
    // 打开后往左拖到触发翻页，返回那页请求 / open, pan left until a page is requested, return that request
    async function panning() {
      const mod = await setup()
      const server = makeServer(4000)
      const { eng, stop } = await openChart(mod, server)
      await vi.advanceTimersByTimeAsync(300)
      eng.setRange({ from: 150, to: 270 })
      const page = server.pending(isOlderPage)
      expect(page).toHaveLength(1)
      return { server, eng, stop, page: page[0], n: eng.candlesRef.current.length }
    }

    it('holds the page while the view moves, merges once it is still, and the view does not jump', async () => {
      const { server, eng, stop, page, n } = await panning()
      page.resolve()
      let from = 150
      for (let i = 0; i < 10; i++) {
        from -= 5
        eng.setRange({ from, to: from + 120 })
        await vi.advanceTimersByTimeAsync(50)
        expect(eng.candlesRef.current).toHaveLength(n)
      }
      expect(server.pending(isOlderPage)).toHaveLength(0) // 拿着的时候不重复要 / no duplicate request while held
      eng.views.length = 0
      await vi.advanceTimersByTimeAsync(200)
      const inserted = eng.candlesRef.current.length - n
      expect(inserted).toBe(500)
      // 按并入那一刻的视窗平移，不是请求发出时的 / shifted from the view at merge time, not at request time
      expect(eng.views[0]).toEqual({ from: from + inserted, to: from + 120 + inserted })
      expect(holesIn(eng.candlesRef.current, server.bars)).toEqual([])
      stop()
    })

    it('merges at once when the left edge comes near', async () => {
      const { eng, stop, page, n } = await panning()
      page.resolve()
      eng.setRange({ from: 100, to: 220 })
      await vi.advanceTimersByTimeAsync(20)
      expect(eng.candlesRef.current).toHaveLength(n)
      eng.setRange({ from: 10, to: 130 })
      await vi.advanceTimersByTimeAsync(0)
      expect(eng.candlesRef.current).toHaveLength(n + 500)
      stop()
    })

    it('an explicit page (go to date) does not wait', async () => {
      const mod = await setup()
      const server = makeServer(4000)
      const { eng, stop } = await openChart(mod, server)
      const n = eng.candlesRef.current.length
      eng.setRange({ from: 300, to: 420 })
      const done = stop.loadOlder()
      server.pending(isOlderPage)[0].resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(await done).toBe(true)
      expect(eng.candlesRef.current).toHaveLength(n + 500)
      stop()
    })

    it('leaving while a page is held merges nothing', async () => {
      const { eng, stop, page, n } = await panning()
      page.resolve()
      eng.setRange({ from: 100, to: 220 })
      await vi.advanceTimersByTimeAsync(20)
      stop()
      await vi.advanceTimersByTimeAsync(500)
      expect(eng.candlesRef.current).toHaveLength(n)
    })
  })

  it('gap audit fills a hole once the server has the bars', async () => {
    const mod = await setup()
    const server = makeServer(2000)
    const restore = server.withhold(1700, 40)
    const { eng, stop } = await openChart(mod, server, 'AUDIT1')
    restore()
    expect(holesIn(eng.candlesRef.current, server.bars)).toHaveLength(40)
    await vi.advanceTimersByTimeAsync(500)
    const asks = server.pending(isBetween)
    expect(asks).toHaveLength(1)
    asks[0].resolve()
    await settle()
    expect(eng.badRenders).toEqual([])
    expect(holesIn(eng.candlesRef.current, server.bars)).toEqual([])
    stop()
  })

  it('gap audit asks once per kind of closure and never again', async () => {
    const mod = await setup()
    // 每天（288 根）同一时刻休市 12 根：加载的 550 根里有两个同类的休市缺口
    // a 12-bar closure at the same time every day (288 bars): two closures of one kind in the loaded 550
    const server = makeServer(2000, { every: 276, bars: 12 })
    const { eng, stop } = await openChart(mod, server, 'AUDIT2')
    const loaded = eng.candlesRef.current
    expect(loaded.filter((b, i) => i > 0 && b.t - loaded[i - 1].t > IV).length).toBeGreaterThanOrEqual(2)
    await vi.advanceTimersByTimeAsync(500)
    const asks = server.pending(isBetween)
    expect(asks).toHaveLength(1)
    asks[0].resolve()
    await settle()
    await vi.advanceTimersByTimeAsync(5000)
    expect(server.calls.filter(isBetween)).toHaveLength(1)
    expect(holesIn(eng.candlesRef.current, server.bars)).toEqual([])
    stop()
    // 再打开同一个品种周期：结论还在，不再问 / reopening the same symbol + interval reuses the verdict
    const again = await openChart(mod, server, 'AUDIT2')
    await vi.advanceTimersByTimeAsync(5000)
    expect(server.calls.filter(isBetween)).toHaveLength(1)
    again.stop()
  })
})
