// 回测 K 线图：真实蜡烛 + 指标线 + 每笔交易的标记与连线（2.0 的回测页与策略编辑器用）。
//
// 指标线按策略自己的条件推导（见 conditionOverlays.ts）：条件里写 EMA20 就画
// EMA20，不给一套与触发无关的通用指标面板。之前这里完全不画指标，用户看到一堆
// 标记却没有任何可对照的依据。
//
// The backtest candlestick chart: real candles, indicator lines and per-trade
// markers (used by the 2.0 backtest page and strategy editor).
//
// Indicator lines are derived from the strategy's own conditions (see
// conditionOverlays.ts): a condition on EMA20 draws EMA20, rather than offering a
// general indicator panel unrelated to the triggers. This chart previously drew no
// indicators at all, leaving the user with markers and nothing to check them
// against.
import { useEffect, useRef } from 'react'
import { fmtChartTime, toLinePoints } from '../../utils/chartSeries'
import {
  createChart,
  ColorType,
  CandlestickSeries,
  HistogramSeries,
  LineSeries,
  createSeriesMarkers,
  type ISeriesApi,
  type UTCTimestamp,
} from 'lightweight-charts'
import { DOWN_COLOR, UP_COLOR } from '../charts/canvasColors'
import { bollinger, closes, donchianHigh, donchianLow, ema, macd, rsi, sma } from '../../utils/indicators'
import type { DerivedOverlay } from './conditionOverlays'
import type {
  Candle,
  StrategyBacktestOpenPosition,
  StrategyBacktestTrade,
} from '../../api/types'

const PENDING_COLOR = '#fbbf24'

// 图上交易连线的数量上限。关闭「一次一单」时交易数无上限，而每条连线是一个独立的
// lightweight-charts series（重量级对象），几千条同步创建会锁死主线程、整页卡死。
// 超过此数只画最近 CHART_TRADE_CAP 笔的连线与标记；统计与逐单明细表仍用全量数据，
// 不受影响——上限只作用于「画在图上」这一步。
// Cap on trade lines drawn on the chart. With one-trade-at-a-time off the trade
// count is unbounded, and each line is a separate lightweight-charts series (a
// heavyweight object); creating thousands synchronously locks the main thread and
// freezes the whole page. Past this count only the most recent CHART_TRADE_CAP
// trades get lines and markers; the summary and the paginated trade table still
// use the full set — the cap applies only to what is drawn on the chart.
const CHART_TRADE_CAP = 500

// fmtChartTime / toLinePoints 与图表页共用一份：utils/chartSeries.ts。
// fmtChartTime / toLinePoints are shared with the chart page: utils/chartSeries.ts.

interface BacktestChartProps {
  bars: Candle[]
  trades: StrategyBacktestTrade[]
  openPositions: StrategyBacktestOpenPosition[]
  // 已勾选要画的指标叠加层，由策略条件推导而来（见 conditionOverlays.ts）。
  // The checked overlays to draw, derived from the strategy conditions.
  overlays: DerivedOverlay[]
  // 每个叠加层在完整列表里的下标 → 颜色，保证勾选状态变化时同一根线不换色。
  // Overlay id → color, keyed off its index in the full list so a line keeps its
  // color as other checkboxes toggle.
  colorOf: (id: string) => string
  // 2.0 自定义策略页（components/msc2/StratEditor、StratBacktest）用：中性网格线、主图高度可调。
  // Used by the 2.0 strategy page (components/msc2): neutral grid lines and an adjustable main height.
  v2?: boolean
  baseHeight?: number
}

// 回测 K 线图：真实蜡烛 + 条件推导出的指标线 + 每笔交易的入场/出场标记与连线。
// K 线由 strategyApi.backtestBars 拉取，与回测在后端共用同一个取数函数，所以标记
// 的时间戳必然落在蜡烛范围内。此前用的是 chartApi.history（最近 500 根内存缓存），
// 与回测的 days 窗口不是同一段数据，标记因此对不上蜡烛。
// Backtest candlestick chart: real candles + condition-derived indicator lines +
// entry/exit markers and a joining line per trade. Candles come from
// strategyApi.backtestBars, which shares the backend's single bar-loading function
// with the backtest, so marker timestamps are guaranteed to fall inside the
// charted range. It used to use chartApi.history (the newest 500 cached bars), a
// different slice than the backtest's `days` window — which is why the markers
// didn't line up.
export function BacktestChart({ bars, trades, openPositions, overlays, colorOf, v2 = false, baseHeight = 320 }: BacktestChartProps) {
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = containerRef.current
    if (!el || bars.length === 0) return

    const chart = createChart(el, {
      layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: v2 ? 'rgba(235, 235, 245, 0.46)' : '#94a3b8', attributionLogo: false },
      grid: v2
        ? { vertLines: { visible: false }, horzLines: { color: 'rgba(255, 255, 255, 0.05)' } }
        : { vertLines: { color: 'rgba(139, 70, 255, 0.08)' }, horzLines: { color: 'rgba(139, 70, 255, 0.08)' } },
      rightPriceScale: { borderColor: v2 ? 'rgba(255, 255, 255, 0)' : 'rgba(139, 70, 255, 0.15)' },
      timeScale: {
        borderColor: v2 ? 'rgba(255, 255, 255, 0.08)' : 'rgba(139, 70, 255, 0.15)', timeVisible: true, secondsVisible: false,
        tickMarkFormatter: fmtChartTime,
      },
      localization: { timeFormatter: fmtChartTime },
      crosshair: { mode: 0 },
      // 这张图嵌在长长的回测结果页中间：手指竖滑要滚页面（vertTouchDrag: false，库会把竖向拖动
      // 当成页面滚动放行），桌面滚轮也要滚页面（mouseWheel: false）；横拖平移、双指缩放、
      // 拖坐标轴缩放照旧。以前全用库的默认值，手机上页面滚不过这张图，桌面滚轮一经过图就被
      // 吃掉。
      // This chart sits in the middle of a long results page: a vertical finger drag must
      // scroll the page (vertTouchDrag: false makes the library hand it to the page) and so
      // must the desktop wheel (mouseWheel: false); horizontal drag, pinch and axis-drag
      // scaling still work. It used library defaults before, so on phones the page could
      // not scroll past the chart and on desktop the wheel got swallowed over it.
      handleScroll: { vertTouchDrag: false, mouseWheel: false, horzTouchDrag: true, pressedMouseMove: true },
      handleScale: { mouseWheel: false, pinch: true, axisPressedMouseMove: true },
      // 故意建成一个明显偏小的占位尺寸：lightweight-charts 在这类环境下，若
      // resize() 的目标尺寸与创建时相同会被当成没变化直接跳过，canvas 位图分辨率
      // 永远刷不到位。留一个必然不同的占位值，下面第一次 resize 才会真正生效。
      // 与 StrategiesPage.tsx 原有实现一致，不是新写的一套。
      // Deliberately created at an obviously-too-small placeholder size: in this
      // environment lightweight-charts treats a resize() whose target matches the
      // creation size as a no-op, so the canvas bitmap resolution never gets
      // refreshed. A guaranteed-different placeholder makes the first resize below
      // actually apply. Same as the original StrategiesPage.tsx implementation.
      width: 2,
      height: 2,
    })
    const series = chart.addSeries(CandlestickSeries, {
      upColor: UP_COLOR, downColor: DOWN_COLOR, wickUpColor: UP_COLOR, wickDownColor: DOWN_COLOR, borderVisible: false,
    })
    series.setData(bars.map((b) => ({ time: b.t as UTCTimestamp, open: b.o, high: b.h, low: b.l, close: b.c })))

    // 指标叠加：主图类（均线/布林/唐奇安）与价格同刻度直接画在蜡烛上；副图类
    // （RSI/MACD）各占一个 pane——它们的取值范围与价格无关，混进主图会把价格轴
    // 压成一条线。pane 下标用 chart.panes().length 追加，与 ChartsPage 同一做法。
    // Indicator overlays: the price-scale kinds (MAs, Bollinger, Donchian) draw
    // straight onto the candles; the sub-pane kinds (RSI, MACD) each take a pane,
    // since their ranges have nothing to do with price and mixing them in would
    // squash the price axis into a line. Pane indices append via
    // chart.panes().length, the same approach as ChartsPage.
    const times = bars.map((b) => b.t as UTCTimestamp)
    const closeVals = closes(bars)
    const highs = bars.map((b) => b.h)
    const lows = bars.map((b) => b.l)
    const extraSeries: ISeriesApi<'Line' | 'Histogram'>[] = []

    const addLine = (values: (number | null)[], color: string, paneIndex?: number, width: 1 | 2 = 1) => {
      const s = chart.addSeries(
        LineSeries,
        { color, lineWidth: width, priceLineVisible: false, lastValueVisible: false },
        paneIndex
      )
      s.setData(toLinePoints(times, values))
      extraSeries.push(s as ISeriesApi<'Line'>)
      return s
    }

    for (const ov of overlays) {
      const color = colorOf(ov.id)
      if (ov.kind === 'ma') {
        addLine(ov.maType === 'SMA' ? sma(closeVals, ov.period) : ema(closeVals, ov.period), color)
      } else if (ov.kind === 'boll') {
        const b = bollinger(closeVals, ov.period, ov.mult ?? 2)
        // 中轨实线、上下轨同色：三条线是一个整体，各给一个颜色反而读不出是一组。
        // Mid solid with the bands in the same color: the three lines are one
        // object, and three different colors would stop reading as a set.
        addLine(b.mid, color)
        addLine(b.upper, color)
        addLine(b.lower, color)
      } else if (ov.kind === 'donchian') {
        addLine(donchianHigh(highs, ov.period), color)
        addLine(donchianLow(lows, ov.period), color)
      } else if (ov.kind === 'rsi') {
        const paneIndex = chart.panes().length
        addLine(rsi(closeVals, ov.period), color, paneIndex, 2)
        // 超买/超卖两条水平参考线：RSI 的读数只有对着阈值才有意义。
        // The overbought/oversold reference lines: an RSI reading only means
        // something against its thresholds.
        const flat = (level: number) => times.map(() => level)
        addLine(flat(ov.overbought ?? 70), 'rgba(148, 163, 184, 0.35)', paneIndex)
        addLine(flat(ov.oversold ?? 30), 'rgba(148, 163, 184, 0.35)', paneIndex)
      } else if (ov.kind === 'macd') {
        const paneIndex = chart.panes().length
        const m = macd(closeVals, ov.fast ?? 12, ov.slow ?? 26, ov.signal ?? 9)
        const hist = chart.addSeries(
          HistogramSeries,
          { priceLineVisible: false, lastValueVisible: false },
          paneIndex
        )
        hist.setData(
          times.flatMap((time, i) =>
            m.hist[i] == null
              ? []
              : [{ time, value: m.hist[i] as number, color: (m.hist[i] as number) >= 0 ? 'rgba(34,197,94,0.5)' : 'rgba(239,68,68,0.5)' }]
          )
        )
        extraSeries.push(hist as ISeriesApi<'Histogram'>)
        addLine(m.macd, color, paneIndex, 2)
        addLine(m.signal, '#fb7185', paneIndex)
      }
    }

    // 交易数超上限时只画最近 CHART_TRADE_CAP 笔（trades 已按出场先后排序，取末尾即
    // 最近）。连线与标记共用这一份，保证图上"连线"与"箭头/圆点"始终对应同一批交易。
    // When trades exceed the cap, draw only the most recent CHART_TRADE_CAP (trades
    // are ordered by exit, so the tail is the newest). Lines and markers share this
    // slice so the chart's lines and arrows/dots always cover the same trades.
    const drawnTrades = trades.length > CHART_TRADE_CAP ? trades.slice(-CHART_TRADE_CAP) : trades

    // 每笔已出结果的交易两个标记：入场箭头（方向色）+ 出场圆点（赢绿输红）。
    // TIMEOUT 走"非 HIT_TP 即视觉上的非盈利"这一档——超时平仓没有出场价方向信息
    // （见 Task 8 的说明），不假装知道它是赚还是亏。
    // Two markers per resolved trade: a direction-colored entry arrow plus an
    // exit dot (green win / red loss). TIMEOUT falls into the "not HIT_TP" visual
    // bucket — a timeout exit carries no P&L direction (see Task 8), and this
    // doesn't pretend to know whether it made money.
    const markers = drawnTrades.flatMap((tr) => {
      const win = tr.result === 'HIT_TP'
      return [
        {
          time: tr.entryTime as UTCTimestamp,
          position: (tr.side === 'BUY' ? 'belowBar' : 'aboveBar') as 'belowBar' | 'aboveBar',
          shape: (tr.side === 'BUY' ? 'arrowUp' : 'arrowDown') as 'arrowUp' | 'arrowDown',
          color: tr.side === 'BUY' ? UP_COLOR : DOWN_COLOR,
        },
        {
          time: tr.exitTime as UTCTimestamp,
          position: (tr.side === 'BUY' ? 'aboveBar' : 'belowBar') as 'belowBar' | 'aboveBar',
          shape: 'circle' as const,
          color: win ? UP_COLOR : DOWN_COLOR,
        },
      ]
    })
    // 还没等到结果的入场：只标入场箭头，用琥珀色与赢/亏的绿/红区分开，一眼能看出
    // "这笔还没有结果"。/ Entries with no result yet: entry arrow only, in amber to
    // stand apart from the win/loss green/red, reading as "no result yet".
    const pendingMarkers = openPositions.map((p) => ({
      time: p.entryTime as UTCTimestamp,
      position: (p.side === 'BUY' ? 'belowBar' : 'aboveBar') as 'belowBar' | 'aboveBar',
      shape: (p.side === 'BUY' ? 'arrowUp' : 'arrowDown') as 'arrowUp' | 'arrowDown',
      color: PENDING_COLOR,
    }))
    createSeriesMarkers(series, [...markers, ...pendingMarkers])

    // 每笔交易一条两点连线，标出"从哪进、到哪出"
    // One 2-point line series per trade, tracing "entered here, exited there"
    const tradeLines = drawnTrades.map((tr) => {
      const line = chart.addSeries(LineSeries, {
        color: tr.result === 'HIT_TP' ? 'rgba(34, 197, 94, 0.55)' : 'rgba(239, 68, 68, 0.55)',
        lineWidth: 1,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
      })
      line.setData([
        { time: tr.entryTime as UTCTimestamp, value: tr.entryPrice },
        { time: tr.exitTime as UTCTimestamp, value: tr.exitPrice },
      ])
      return line
    })

    chart.timeScale().fitContent()

    // "打两下"：先 resize 到一个必然不同的临时值，再到真正目标值。占位尺寸的纠正
    // 与后续每一次真实尺寸变化都会撞上"目标与内部记录相同就跳过"这个坑，两次调用
    // 保证第二次一定被判定为真的变化。全程用 chart.resize() 而非 applyOptions()
    // ——后者只改 CSS 尺寸，不刷新 canvas 位图。与 StrategiesPage.tsx 同一实现。
    // A "double kick": resize to a deliberately different transient value first,
    // then to the real target. Both the placeholder correction and every later
    // genuine size change hit the same "target matches internal bookkeeping, skip
    // it" pitfall, and two calls guarantee the second is seen as a real change.
    // Always chart.resize(), never applyOptions() — the latter only updates the
    // CSS size, not the canvas bitmap. Same as StrategiesPage.tsx.
    const forceResize = (width: number, height: number) => {
      chart.resize(width - 1, height, true)
      chart.resize(width, height, true)
    }
    if (el.clientWidth > 0) forceResize(el.clientWidth, 320)
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const { width, height } = entry.contentRect
      if (width > 0 && height > 0) forceResize(width, height)
    })
    ro.observe(el)
    // 双保险：ResizeObserver 在这类环境下偶尔漏触发，窗口级 resize 事件作为独立的
    // 第二条路径兜底。/ Belt-and-braces: the ResizeObserver occasionally misses a
    // transition here; a window-level resize listener is an independent fallback.
    const onWindowResize = () => {
      if (el.clientWidth > 0) forceResize(el.clientWidth, el.clientHeight || baseHeight)
    }
    window.addEventListener('resize', onWindowResize)
    return () => {
      window.removeEventListener('resize', onWindowResize)
      ro.disconnect()
      tradeLines.forEach((l) => chart.removeSeries(l))
      extraSeries.forEach((s) => chart.removeSeries(s))
      chart.remove()
    }
  }, [bars, trades, openPositions, overlays, colorOf, v2])

  // 副图每多一个就加高一截：RSI 与 MACD 各占一格，固定 320px 会把三格挤到每格
  // 一百来像素，指标线糊成一团反而不如不画。
  // Grow the height per sub-pane: RSI and MACD each take one, and a fixed 320px
  // would squeeze three panes into ~100px each, where the lines blur into
  // uselessness.
  const subPanes = overlays.filter((o) => o.kind === 'rsi' || o.kind === 'macd').length
  return <div ref={containerRef} style={{ height: baseHeight + subPanes * 110 }} className="w-full" />
}
