// 图表数据：切品种/周期时拉历史快照、往左翻页、轮询最新价、日内统计与延迟标记。
// 2026-09-06 从 pages/ChartsPage.tsx 搬出，内容逐行原样；所有 ref 来自 useChartEngine。
// Chart data: history snapshot on symbol/interval change, backward paging, the
// latest-price poll, day stats and the stale flag. Moved out of ChartsPage
// verbatim on 2026-09-06; every ref comes from useChartEngine.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { DayStats } from './SymbolHeader'
import type { ChartEngine } from './useChartEngine'
import { startChartDataSession } from './chartDataSession'
import { ReplayController, type ReplayState } from './replay/replayController'

export { withLiveClose } from './chartDataSession'

// 阶段 6：K 线回放的对外接口（useChartData 返回 replay）。状态字段见 ReplayState；
// 方法都是稳定引用，可以直接当事件处理函数。
// Phase 6: the bar-replay API returned by useChartData. State fields are ReplayState's; the
// methods are stable references, safe to pass straight as handlers.
export interface ReplayApi extends ReplayState {
  beginSelect: () => void
  cancelSelect: () => void
  start: (t: number) => Promise<void>
  startRandom: () => Promise<void>
  step: () => void
  play: () => void
  pause: () => void
  toggle: () => void
  setSpeed: (x: number) => void
  exit: () => void
  dismissHint: () => void
}

// digits：价格轴小数位，由 ChartsPage 按「券商报价 digits 优先、兜底表其次」解析好
// 后传入（以前这里自己查那张 7 条的写死表，表外品种的价格轴 minMove 被压成 0.01，
// 外汇 K 线画出来是阶梯）。
// digits: the price-scale precision, resolved by ChartsPage (broker-reported
// Quote.digits first, table fallback second). This used to be looked up here from
// a 7-entry table, which flattened FX candles into stairs.
export function useChartData(symbol: string, interval: string, digits: number, engine: ChartEngine, liveBidRef?: { current: number | null }, dataKeyRef?: { current: string }) {
  const {
    chartRef, seriesRef, candlesRef, lastTimeRef, barTimesRef,
    loadingOlderRef, hasMoreHistoryRef, isFollowingLiveRef, recomputeIndicators,
    drawReady, renderAll, renderTail,
  } = engine
  // 往左补一页历史（跳转到日期 / 范围快捷键用），由下面的大 effect 挂上。
  // Load one older page (go-to-date / range shortcuts); installed by the effect below.
  const loadOlderOnceRef = useRef<(() => Promise<boolean>) | null>(null)

  // 阶段 6：K 线回放。控制器每张图一个；回放期间下面的轮询、尾部重拉、最新价合并都暂停，
  // 往左翻页改写回放数据（见 replay/replayController.ts）。
  // Phase 6: bar replay. One controller per chart; while it is active the polling, tail refill
  // and latest merge below pause, and paging left writes into the replay data.
  const [replayCtl] = useState(() => new ReplayController())
  replayCtl.setEngine(engine)
  const replayState = useSyncExternalStore(replayCtl.subscribe, replayCtl.getState)
  const [replayActions] = useState(() => ({
    beginSelect: () => replayCtl.beginSelect(),
    cancelSelect: () => replayCtl.cancelSelect(),
    start: (t: number) => replayCtl.start(t),
    startRandom: () => replayCtl.startRandom(),
    step: () => { replayCtl.step() },
    play: () => replayCtl.play(),
    pause: () => replayCtl.pause(),
    toggle: () => replayCtl.toggle(),
    setSpeed: (x: number) => replayCtl.setSpeed(x),
    exit: () => replayCtl.exit(),
    dismissHint: () => replayCtl.dismissHint(),
  }))
  const replay = useMemo<ReplayApi>(() => ({ ...replayState, ...replayActions }), [replayState, replayActions])
  // 卸载时停掉计时器 / stop timers on unmount
  useEffect(() => () => { replayCtl.detach() }, [replayCtl])

  // 数据状态：加载中 / 有数据 / 空（该品种周期暂无数据）/延迟
  // data status: loading / has data / empty (no data for this symbol+interval) / stale
  const [hasData, setHasData] = useState(false)
  const [stale, setStale] = useState(false)
  // 图已经属于哪个品种（见 chartDataSession）。按品种比对，换品种的那次渲染里就立即是「未就绪」。
  // Which symbol the chart has settled on (see chartDataSession). Compared by symbol, so it already
  // reads "not ready" in the very render that switches symbols.
  const [settledSymbol, setSettledSymbol] = useState('')
  const chartSymbolRef = useRef('')
  const ready = symbol !== '' && settledSymbol === symbol

  // 最新收盘价：喂给画图层做重绘侦测，并作为无实时报价时的下单参考价
  // latest close: feeds the draw layer's repaint detection and the order modal's fallback price
  const [lastPrice, setLastPrice] = useState(0)
  // 品种行情头的日内高低 + 涨跌幅：从已加载的 K 线窗口现算（首根开盘为基准），
  // 不需要新后端。切品种时清空，历史/轮询到数据后更新。
  // Symbol-header day range + change%: computed from the loaded candle window
  // (first open as the reference), no new backend. Cleared on symbol change,
  // updated once history/poll data lands.
  const [dayStats, setDayStats] = useState<DayStats | null>(null)

  // 价格轴小数位单独一个 effect：不设的话库默认 2 位，外汇对（如 EURUSD）会把
  // 1.08543 截断成 1.09 这种不可用的精度。刻意**不**放进下面那个大 effect——
  // digits 会在首笔报价到达时从兜底值变成券商真值，混在一起会让整段历史被重拉。
  // Price-scale precision in its own effect: without it the library defaults to
  // 2 digits and truncates FX pairs to an unusable 1.09. Deliberately kept out of
  // the big effect below: digits flips from the fallback to the broker's real
  // value when the first quote lands, which would otherwise refetch all history.
  useEffect(() => {
    const series = seriesRef.current
    if (!series) return
    series.applyOptions({
      priceFormat: { type: 'price', precision: digits, minMove: Math.pow(10, -digits) },
    })
    // drawReady 进依赖：series 是在引擎建图那一拍才出现的，它翻 true 就是"图表
    // 已就绪"的信号。/ drawReady is a dependency because the series only exists
    // once the engine has built the chart.
  }, [digits, drawReady, seriesRef])

  // 切品种/周期：拉历史快照 + 起轮询最新价 / on symbol or interval change: fetch history + poll latest
  useEffect(() => {
    const series = seriesRef.current
    // drawReady 还没翻 true 就先不拉（2026-11-16 体验报告 L4）。建图的 effect 先注册先执行，
    // 它在同一拍里就把 series 放进了 ref、并 setDrawReady(true)；本 effect 紧跟着跑时 ref 已经
    // 有值，但这一轮渲染里 drawReady 还是 false。原来只看 ref，于是这一轮拉一次、drawReady 翻
    // true 后重跑又拉一次——首屏的 history?limit=50 和 latest?n=10 各发两遍，第一遍的结果还被丢掉。
    // Wait for drawReady. The engine's build effect is registered first, so within the same
    // commit it has already put the series in the ref and called setDrawReady(true); this
    // effect then ran with the ref set but drawReady still false for that render. Checking only
    // the ref made it fetch once here and again when drawReady flipped: history?limit=50 and
    // latest?n=10 each went out twice on first load, the first pair's results thrown away.
    if (!drawReady || !series || !symbol) return // symbol 为空说明 activeSymbols 还没校正出有效值，等下一轮
                                                 // empty symbol means activeSymbols hasn't resolved a valid value yet
    return startChartDataSession({
      symbol, interval,
      engine: { chartRef, candlesRef, lastTimeRef, barTimesRef, loadingOlderRef, hasMoreHistoryRef, isFollowingLiveRef, recomputeIndicators, renderAll, renderTail },
      replayCtl, liveBidRef, dataKeyRef, loadOlderOnceRef, setHasData, setStale, setLastPrice, setDayStats,
      chartSymbolRef, setSettledSymbol,
    })
    // drawReady 必须在依赖里：本 effect 第一行就要 seriesRef.current，而 series 是
    // useChartEngine 的建图 effect 造出来的。现在能跑通只是因为两个 Hook 在同一个
    // 组件里、建图那个先注册先执行；一旦有人调换 useChartData / useChartEngine 的
    // 调用顺序，或图表因容器尚未挂载而延后创建，这里就会静默 return，页面永久空白
    // 且没有任何报错路径。drawReady 翻 true 时重跑一次，才是显式的就绪信号。
    // drawReady must be a dependency: this effect needs seriesRef.current on its
    // first line, and the series is created by useChartEngine's effect. It only
    // works today because that hook is registered first in the same component —
    // swap the call order (or delay chart creation until the container mounts)
    // and this silently returns, leaving a permanently blank page with no error
    // path. Re-running when drawReady flips is the explicit readiness signal.
  }, [symbol, interval, drawReady, recomputeIndicators, renderAll, renderTail, replayCtl])

  // 往左补历史直到 fromT（最多 maxPages 页），返回补完后最早一根的时间。
  // 只在用户主动跳转日期 / 选时间范围时调用，平时不预取，省流量。
  // Page left until fromT (at most maxPages pages); resolves with the earliest bar time.
  // Only for explicit go-to-date / range picks — never prefetched, to save egress.
  const ensureHistory = useCallback(async (fromT: number, maxPages = 10): Promise<number | null> => {
    let pages = 0
    let waits = 0
    while (pages < maxPages && waits < 100) {
      const arr = candlesRef.current
      if (arr.length === 0) return null
      if (arr[0].t <= fromT || !hasMoreHistoryRef.current) break
      const load = loadOlderOnceRef.current
      if (!load) break
      // 正在翻页时等它结束再看 / wait out an in-flight page
      if (loadingOlderRef.current) { waits++; await new Promise((r) => setTimeout(r, 150)); continue }
      pages++
      const ok = await load()
      if (!ok) break
    }
    return candlesRef.current[0]?.t ?? null
  }, [candlesRef, hasMoreHistoryRef, loadingOlderRef])

  // replayActive：页面据此停掉 LiveBarSync、藏起持仓 / 挂单层、加单按钮、买卖按钮与收线倒计时。
  // replayActive: the page suspends LiveBarSync and hides positions / orders, the plus-order button,
  // the trade buttons and the bar countdown while it is true.
  // ready：图上的 K 线与价格轴已经是当前品种；为 false 时不能图上下单，数值也还是上一个品种的，不外传。
  // ready: the candles and price scale are this symbol's. While false on-chart trading is locked and
  // the values still belong to the previous symbol, so they are not handed out.
  return {
    hasData: ready && hasData, stale: ready && stale, lastPrice: ready ? lastPrice : 0, dayStats: ready ? dayStats : null,
    ready, ensureHistory, replay, replayActive: replayState.active,
  }
}
