// 2.0 信号页右边那张 K 线：选中的信号画在图上（入场、止损、止盈三条线，发出那根 K 线上一个箭头），
// 叠一条 EMA20；十字光标停在哪根 K 线，上方那行就写它的开高低收。周期 M5 / M15 / H1 / H4。
// 竖着滚动、滚轮都留给页面，横拖和双指缩放照旧（和回测结果里那张图同样的设置）。
//
// Candles for the selected signal with its entry / SL / TP lines and a marker on the bar it was
// issued, plus EMA20 and an OHLC legend that follows the crosshair. Wheel and vertical drag
// scroll the page.
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type Time,
  type UTCTimestamp, type AutoscaleInfo } from 'lightweight-charts'
import { chartApi } from '../../api/client'
import type { Candle } from '../../api/types'
import { useGlobalQuote } from '../../store/live'
import { closes, ema } from '../../utils/indicators'
import { fmtPrice } from '../dash2/data'

export type KTf = 'M5' | 'M15' | 'H1' | 'H4'
export const K_TFS: KTf[] = ['M5', 'M15', 'H1', 'H4']
const INTERVAL: Record<KTf, { iv: string; sec: number }> = { M5: { iv: '5', sec: 300 }, M15: { iv: '15', sec: 900 }, H1: { iv: '60', sec: 3600 }, H4: { iv: '240', sec: 14400 } }

const UP = '#21b590', DOWN = '#f4654f', VIOLET = '#9284ff', EMA_C = '#e7c36a'

// endMs：已结束的信号画到结束那一刻，进行中的为 null（画到右边）/ ended signals stop their zones at endMs
// 止损 / 止盈 / 开仓时刻可以缺：持仓常常没设止盈，也不带开仓时刻（区间就从图的左边画起）。
// SL / TP / open time may be missing: positions often lack a TP and carry no open time (zones then start at the left edge).
export interface KLevels { entry: number; sl: number | null; tp: number | null; bornMs: number | null; endMs: number | null; side: 'BUY' | 'SELL' }

function useCandles(symbol: string, tf: KTf): Candle[] | null {
  const [bars, setBars] = useState<Candle[] | null>(null)
  useEffect(() => {
    let alive = true
    setBars(null)
    const load = () => chartApi.history(symbol, INTERVAL[tf].iv, 240).then((r) => { if (alive) setBars(r.bars ?? []) }).catch(() => { if (alive) setBars((b) => b ?? []) })
    void load()
    const id = window.setInterval(() => { if (document.visibilityState === 'visible') void load() }, 30_000)
    return () => { alive = false; window.clearInterval(id) }
  }, [symbol, tf])
  return bars
}

export default function SigKChart({ symbol, tf, levels, digits, onLegend }: {
  symbol: string
  tf: KTf
  levels: KLevels | null
  digits: number
  onLegend: (d: { o: number; h: number; l: number; c: number; ema: number | null } | null) => void
}) {
  const { t } = useTranslation()
  const box = useRef<HTMLDivElement>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const candleRef = useRef<ISeriesApi<'Candlestick'> | null>(null)
  const emaRef = useRef<ISeriesApi<'Line'> | null>(null)
  const markRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null)
  const linesRef = useRef<IPriceLine[]>([])
  const dataRef = useRef<{ bars: Candle[]; ema: (number | null)[] }>({ bars: [], ema: [] })
  const legendRef = useRef(onLegend)
  const zoneUp = useRef<HTMLSpanElement>(null)
  const zoneDn = useRef<HTMLSpanElement>(null)
  const levelsRef = useRef(levels)
  levelsRef.current = levels
  const tfRef = useRef(tf)
  tfRef.current = tf
  // 风险 / 回报两段底色：从发出那根 K 线到结束（或右边），叠在图上、不挡操作
  // Risk and reward zones from the issue bar to the end (or the right edge); drawn over the canvas, click-through.
  const drawZones = useRef(() => {})
  drawZones.current = () => {
    const ch = chartRef.current, s = candleRef.current, lv = levelsRef.current, up = zoneUp.current, dn = zoneDn.current
    if (!up || !dn) return
    const hide = () => { up.style.display = 'none'; dn.style.display = 'none' }
    const bs = dataRef.current.bars
    if (!ch || !s || !lv || !bs.length) return hide()
    const sec = INTERVAL[tfRef.current].sec
    const ts = ch.timeScale()
    const xOf = (ms: number) => {
      const bt = Math.floor(ms / 1000 / sec) * sec
      if (bt < bs[0].t) return 0
      const i = bs.findIndex((b) => b.t >= bt)
      if (i < 0) return null
      return ts.logicalToCoordinate(i as never)
    }
    const w = ts.width()
    const x0 = lv.bornMs == null ? 0 : Math.max(0, xOf(lv.bornMs) ?? w)
    const x1 = Math.min(w, lv.endMs == null ? w : xOf(lv.endMs) ?? w)
    const ye = s.priceToCoordinate(lv.entry)
    const yt = lv.tp == null ? null : s.priceToCoordinate(lv.tp), ys = lv.sl == null ? null : s.priceToCoordinate(lv.sl)
    if (ye == null || x1 <= x0) return hide()
    const put = (el: HTMLSpanElement, a: number, b: number) => {
      el.style.display = 'block'
      el.style.left = x0 + 'px'; el.style.width = (x1 - x0) + 'px'
      el.style.top = Math.min(a, b) + 'px'; el.style.height = Math.abs(a - b) + 'px'
    }
    if (yt != null) put(up, ye, yt); else up.style.display = 'none'
    if (ys != null) put(dn, ye, ys); else dn.style.display = 'none'
  }
  legendRef.current = onLegend
  const bars = useCandles(symbol, tf)
  const q = useGlobalQuote(symbol)

  // 建图一次 / create once
  useEffect(() => {
    const el = box.current
    if (!el) return
    const chart = createChart(el, {
      width: 2, height: 2,   // 故意先建成一个不同的尺寸，下面第一次 resize 才会生效（和回测图同一个做法）
      layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: 'rgba(235,235,245,0.46)', fontSize: 11, attributionLogo: false },
      grid: { vertLines: { color: 'rgba(255,255,255,0.04)' }, horzLines: { color: 'rgba(255,255,255,0.05)' } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.12, bottom: 0.1 } },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 6 },
      crosshair: { mode: CrosshairMode.Normal, vertLine: { color: 'rgba(255,255,255,0.34)', labelBackgroundColor: '#34343d' }, horzLine: { color: 'rgba(255,255,255,0.34)', labelBackgroundColor: '#34343d' } },
      handleScroll: { vertTouchDrag: false, mouseWheel: false, horzTouchDrag: true, pressedMouseMove: true },
      handleScale: { mouseWheel: false, pinch: true, axisPressedMouseMove: true },
      localization: { priceFormatter: (v: number) => fmtPrice(v, digitsRef.current) },
    })
    const candles = chart.addSeries(CandlestickSeries, { upColor: UP, downColor: DOWN, wickUpColor: UP, wickDownColor: DOWN, borderVisible: false, priceLineColor: VIOLET, priceLineStyle: LineStyle.Dotted,
      // 纵轴把开仓 / 止损 / 止盈也算进去，线和区间不会画到图外面去 / keep entry, SL and TP inside the price range
      autoscaleInfoProvider: (orig: () => AutoscaleInfo | null) => {
        const r = orig(), lv = levelsRef.current
        if (!r || !r.priceRange || !lv) return r
        const ps = [lv.entry, lv.sl, lv.tp].filter((x): x is number => x != null && Number.isFinite(x))
        return { ...r, priceRange: { minValue: Math.min(r.priceRange.minValue, ...ps), maxValue: Math.max(r.priceRange.maxValue, ...ps) } }
      },
    })
    const emaS = chart.addSeries(LineSeries, { color: EMA_C, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false })
    chartRef.current = chart; candleRef.current = candles; emaRef.current = emaS
    markRef.current = createSeriesMarkers(candles, [])
    const ro = new ResizeObserver(() => { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) chart.resize(Math.floor(r.width), Math.floor(r.height)) })
    ro.observe(el)
    const redraw = () => drawZones.current()
    chart.timeScale().subscribeVisibleLogicalRangeChange(redraw)
    chart.timeScale().subscribeSizeChange(redraw)
    // 拖价格轴会改纵向比例，跟着鼠标移动再量一次 / dragging the price axis rescales; re-measure on pointer moves
    chart.subscribeCrosshairMove(redraw)
    chart.subscribeCrosshairMove((p) => {
      const { bars: bs, ema: em } = dataRef.current
      if (!bs.length) return legendRef.current(null)
      const i = p.time != null ? bs.findIndex((b) => b.t === p.time) : -1
      const k = i >= 0 ? i : bs.length - 1
      const b = bs[k]
      legendRef.current({ o: b.o, h: b.h, l: b.l, c: b.c, ema: em[k] ?? null })
    })
    return () => { ro.disconnect(); chart.remove(); chartRef.current = null; candleRef.current = null; emaRef.current = null; markRef.current = null; linesRef.current = [] }
  }, [])

  const digitsRef = useRef(digits)
  digitsRef.current = digits

  // 数据 / data
  const lastKey = useRef('')
  useEffect(() => {
    const c = candleRef.current, e = emaRef.current, ch = chartRef.current
    if (!c || !e || !ch) return
    const bs = bars ?? []
    const em = ema(closes(bs), 20)
    dataRef.current = { bars: bs, ema: em }
    c.setData(bs.map((b) => ({ time: b.t as UTCTimestamp, open: b.o, high: b.h, low: b.l, close: b.c })))
    e.setData(bs.map((b, i) => (em[i] == null ? { time: b.t as UTCTimestamp } : { time: b.t as UTCTimestamp, value: em[i]! })))
    ch.applyOptions({ localization: { priceFormatter: (v: number) => fmtPrice(v, digits) } })
    const key = `${symbol}:${tf}`
    if (bs.length && lastKey.current !== key) {
      lastKey.current = key
      ch.timeScale().setVisibleLogicalRange({ from: Math.max(0, bs.length - 90), to: bs.length + 5 })
    }
    if (bs.length) { const b = bs[bs.length - 1]; legendRef.current({ o: b.o, h: b.h, l: b.l, c: b.c, ema: em[em.length - 1] ?? null }) }
    else legendRef.current(null)
    window.requestAnimationFrame(() => drawZones.current())
  }, [bars, symbol, tf, digits])

  // 最后一根跟着现价跳 / the last bar follows the live price
  const bid = q?.bid ?? null
  useEffect(() => {
    const c = candleRef.current
    const bs = dataRef.current.bars
    if (!c || !bs.length || bid == null || q?.closed) return
    const last = bs[bs.length - 1]
    const sec = INTERVAL[tf].sec
    const nowBar = Math.floor(Date.now() / 1000 / sec) * sec
    if (nowBar > last.t) return   // 新的一根等下一次拉数据再画 / a new bar waits for the next fetch
    const nb = { ...last, c: bid, h: Math.max(last.h, bid), l: Math.min(last.l, bid) }
    bs[bs.length - 1] = nb
    c.update({ time: nb.t as UTCTimestamp, open: nb.o, high: nb.h, low: nb.l, close: nb.c })
    window.requestAnimationFrame(() => drawZones.current())
  }, [bid, tf, q?.closed])

  // 信号的三条线和发出的那根 K 线 / the signal's levels and its issue marker
  useEffect(() => {
    const c = candleRef.current, m = markRef.current
    if (!c || !m) return
    for (const l of linesRef.current) c.removePriceLine(l)
    linesRef.current = []
    if (!levels) { m.setMarkers([]); drawZones.current(); return }
    const mk = (price: number, color: string, title: string, width: 1 | 2, style: LineStyle) =>
      c.createPriceLine({ price, color, lineWidth: width, lineStyle: style, axisLabelVisible: true, title })
    linesRef.current = [
      levels.tp != null ? mk(levels.tp, UP, t('dash2.sig.tp'), 1, LineStyle.Dashed) : null,
      mk(levels.entry, 'rgba(245,245,247,0.8)', t('dash2.sig.entry'), 1, LineStyle.Solid),
      levels.sl != null ? mk(levels.sl, DOWN, t('dash2.sig.sl'), 1, LineStyle.Dashed) : null,
    ].filter((l): l is IPriceLine => l != null)
    const bs = dataRef.current.bars
    const sec = INTERVAL[tf].sec
    const bt = levels.bornMs == null ? NaN : Math.floor(levels.bornMs / 1000 / sec) * sec
    const has = levels.bornMs != null && bs.some((b) => b.t === bt)
    m.setMarkers(has ? [{
      time: bt as UTCTimestamp,
      position: levels.side === 'BUY' ? 'belowBar' : 'aboveBar',
      shape: levels.side === 'BUY' ? 'arrowUp' : 'arrowDown',
      color: VIOLET,
      size: 1.2,
    }] : [])
    chartRef.current?.priceScale('right').applyOptions({ autoScale: true })
    window.requestAnimationFrame(() => drawZones.current())
  }, [levels, bars, tf, t])

  return (
    <div className="dsh-sd-chart dsh-kl" ref={box} role="img"
      aria-label={t('sig2.chartAria', { sym: symbol, tf })}>
      <span className="dsh-kl-zone dsh-up" ref={zoneUp} aria-hidden="true" />
      <span className="dsh-kl-zone dsh-down" ref={zoneDn} aria-hidden="true" />
      {bars == null && <span className="dsh-kl-wait">{t('common.loading')}</span>}
    </div>
  )
}
