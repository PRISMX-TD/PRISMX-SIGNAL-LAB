// 2.0 信号页右边那张 K 线：选中的信号画在图上（入场、止损、止盈三条线，发出那根 K 线上一个箭头），
// 叠一条 EMA20；十字光标停在哪根 K 线，上方那行就写它的开高低收。周期 M5 / M15 / H1 / H4。
// 竖着滚动、滚轮都留给页面，横拖和双指缩放照旧（和回测结果里那张图同样的设置）。
//
// Candles for the selected signal with its entry / SL / TP lines and a marker on the bar it was
// issued, plus EMA20 and an OHLC legend that follows the crosshair. Wheel and vertical drag
// scroll the page.
//
// 另有「一笔已平仓的单」模式（trade，交易页历史展开那一笔用，样稿 trade-more.js 的 hchart）：
// 取平仓那一刻往前的 K 线，开仓 / 平仓 / 止损 / 止盈四条线，开仓到平仓之间按盈亏染一段底色，
// 开仓处一个箭头、每次平仓处一个反向箭头，视野落在这笔单上；不跟现价跳。
// Trade mode (the History tab's expanded row): candles up to the close, open / close / SL / TP lines, the
// entry→exit band tinted by the result, an arrow at the entry and one per exit, framed on the trade; no live tick.
import { useEffect, useMemo, useRef, useState } from 'react'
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
import { makeTimeFormatters } from '../charts/chartTime'
import i18n from '../../i18n'

export type KTf = 'M1' | 'M5' | 'M15' | 'H1' | 'H4'
export const K_TFS: KTf[] = ['M5', 'M15', 'H1', 'H4']
const INTERVAL: Record<KTf, { iv: string; sec: number }> = { M1: { iv: '1', sec: 60 }, M5: { iv: '5', sec: 300 }, M15: { iv: '15', sec: 900 }, H1: { iv: '60', sec: 3600 }, H4: { iv: '240', sec: 14400 } }

const UP = '#21b590', DOWN = '#f4654f', VIOLET = '#9284ff', EMA_C = 'rgba(231,195,106,0.78)'   // 样稿 1.5px、0.92 透明度；这里只能整数线宽，2px 压一点透明度 / sample is 1.5px; integer widths only here

// endMs：已结束的信号画到结束那一刻，进行中的为 null（画到右边）/ ended signals stop their zones at endMs
// 止损 / 止盈 / 开仓时刻可以缺：持仓常常没设止盈，也不带开仓时刻（区间就从图的左边画起）。
// SL / TP / open time may be missing: positions often lack a TP and carry no open time (zones then start at the left edge).
export interface KLevels { entry: number; sl: number | null; tp: number | null; bornMs: number | null; endMs: number | null; side: 'BUY' | 'SELL' }

/** 一笔已平仓的单 / one closed trade (prices may be missing on old records) */
export interface KTrade { side: 'BUY' | 'SELL'; openMs: number; closeMs: number; open: number; close: number | null; sl: number | null; tp: number | null; exitsMs?: number[]; win: boolean }

/** 按持仓时长和多久以前挑周期（样稿同一套）/ pick the interval from hold time and age (as the sample) */
export function tradeTf(x: Pick<KTrade, 'openMs' | 'closeMs'>): KTf {
  const min = (x.closeMs - x.openMs) / 60000, ago = (Date.now() - x.closeMs) / 86400000
  return min < 45 && ago < 3.5 ? 'M1' : min < 170 && ago < 18 ? 'M5' : min < 900 && ago < 55 ? 'M15' : 'H1'
}

// beforeSec：只取这一刻之前的 K 线（一笔旧单），不轮询 / only bars before this second (an old trade), no polling
// 第二个值：最近一次取数失败了（空图上要说「没加载出来」而不是什么都不写）
// The second value: the last fetch failed (the empty chart then says so instead of showing nothing)
function useCandles(symbol: string, tf: KTf, beforeSec: number | null): [Candle[] | null, boolean] {
  const [bars, setBars] = useState<Candle[] | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let alive = true
    setBars(null)
    setFailed(false)
    const load = () => chartApi.history(symbol, INTERVAL[tf].iv, beforeSec == null ? 240 : 300, beforeSec ?? undefined)
      .then((r) => { if (alive) { setBars(r.bars ?? []); setFailed(false) } })
      .catch(() => { if (alive) { setBars((b) => b ?? []); setFailed(true) } })
    void load()
    if (beforeSec != null) return () => { alive = false }
    const id = window.setInterval(() => { if (document.visibilityState === 'visible') void load() }, 30_000)
    return () => { alive = false; window.clearInterval(id) }
  }, [symbol, tf, beforeSec])
  return [bars, failed]
}

export default function SigKChart({ symbol, tf, levels: levels0, digits, onLegend, trade = null, onBars, className, ema: emaOn = true }: {
  symbol: string
  tf: KTf
  levels: KLevels | null
  digits: number
  onLegend: (d: { o: number; h: number; l: number; c: number; ema: number | null } | null) => void
  /** 一笔已平仓的单：给了就进「单笔」模式，levels 不用 / a closed trade: switches to trade mode, levels unused */
  trade?: KTrade | null
  /** K 线到手后告诉外面（历史那一笔用来算路上最多浮盈 / 浮亏）/ hands the bars out (MFE / MAE) */
  onBars?: (bars: Candle[]) => void
  className?: string
  /** 叠不叠 EMA20：信号页叠（样稿 signals.js ma: EMA20），持仓详情不叠（样稿 trade.js 没有 ma）/ EMA20 overlay: on for signals, off for the position detail like the sample */
  ema?: boolean
}) {
  // 单笔模式里，开仓 / 止损 / 止盈仍走原来那三条线，区间换成开仓到平仓 / trade mode reuses the three lines
  const levels = useMemo<KLevels | null>(() => (trade
    ? { entry: trade.open, sl: trade.sl, tp: trade.tp, bornMs: trade.openMs, endMs: trade.closeMs, side: trade.side }
    : levels0), [trade, levels0])
  const tradeRef = useRef(trade)
  tradeRef.current = trade
  const onBarsRef = useRef(onBars)
  onBarsRef.current = onBars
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
  // 三条线左端的名字（样稿 kline.js 的 kl-name）/ name tags at the left end of the three lines
  const nameTp = useRef<HTMLSpanElement>(null)
  const nameEn = useRef<HTMLSpanElement>(null)
  const nameSl = useRef<HTMLSpanElement>(null)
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
    const names: [HTMLSpanElement | null, number | null | undefined][] = [[nameTp.current, lv?.tp], [nameEn.current, lv?.entry], [nameSl.current, lv?.sl]]
    const hide = () => { up.style.display = 'none'; dn.style.display = 'none'; names.forEach(([el]) => { if (el) el.style.display = 'none' }) }
    const bs = dataRef.current.bars
    if (!ch || !s || !lv || !bs.length) return hide()
    // 名字贴在线的左端，线在图外就不出 / names sit at the left end of each line, hidden when the line is off the plot
    const plotH = ch.paneSize().height
    names.forEach(([el, price]) => {
      if (!el) return
      const y = price == null ? null : s.priceToCoordinate(price)
      if (y == null || y < 0 || y > plotH) { el.style.display = 'none'; return }
      el.style.display = 'inline-flex'
      el.style.transform = `translate(10px, ${y.toFixed(1)}px) translateY(-50%)`
    })
    const sec = INTERVAL[tfRef.current].sec
    const ts = ch.timeScale()
    const xOf = (ms: number) => {
      const bt = Math.floor(ms / 1000 / sec) * sec
      if (bt < bs[0].t) return 0
      const i = bs.findIndex((b) => b.t >= bt)
      // 发出那根还没进历史（刚发出）：按时间往右推算 / the issue bar isn't in history yet: extrapolate by time
      if (i < 0) return ts.logicalToCoordinate((bs.length - 1 + (bt - bs[bs.length - 1].t) / sec) as never)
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
    const tr = tradeRef.current
    if (tr) {
      const yx = tr.close == null ? null : s.priceToCoordinate(tr.close)
      up.style.display = 'none'; dn.style.display = 'none'
      if (yx != null) put(tr.win ? up : dn, ye, yx)
      return
    }
    if (yt != null) put(up, ye, yt); else up.style.display = 'none'
    if (ys != null) put(dn, ye, ys); else dn.style.display = 'none'
  }
  legendRef.current = onLegend
  const beforeSec = trade ? Math.floor(trade.closeMs / 1000) + INTERVAL[tf].sec * 40 : null
  const [bars, barsFailed] = useCandles(symbol, tf, beforeSec)
  const q = useGlobalQuote(symbol)

  const sizedRef = useRef(false)
  const rangeRef = useRef<{ from: number; to: number } | null>(null)
  // 建图一次 / create once
  useEffect(() => {
    const el = box.current
    if (!el) return
    const tfmt = makeTimeFormatters('Asia/Shanghai', 'intraday', i18n.language)
    // 图表内部永远从左往右（时间轴从左到右、价格刻度在右），阿拉伯语也一样——TradingView、币安的阿拉伯语版都这样。
    // 图表库内部用 table 排版，不写死 ltr 的话 RTL 下价格刻度会跑到左边。
    // The chart itself always runs left to right (time left→right, price scale on the right), Arabic included,
    // as on TradingView / Binance in Arabic. The library lays out with a table, which RTL would mirror.
    el.dir = 'ltr'
    const chart = createChart(el, {
      width: 2, height: 2,   // 故意先建成一个不同的尺寸，下面第一次 resize 才会生效（和回测图同一个做法）
      layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: 'rgba(235,235,245,0.46)', fontSize: 11, attributionLogo: false },
      grid: { vertLines: { color: 'rgba(255,255,255,0.04)' }, horzLines: { color: 'rgba(255,255,255,0.05)' } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.12, bottom: 0.1 } },
      // 刻度和十字光标都按全站的北京时间写（和行情图表默认时区一致），不是库默认的 UTC
      // Ticks and crosshair in the site's UTC+8 (the chart page's default zone), not the library's UTC
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 6, tickMarkFormatter: tfmt.tick },
      crosshair: { mode: CrosshairMode.Normal, vertLine: { color: 'rgba(255,255,255,0.34)', labelBackgroundColor: '#34343d' }, horzLine: { color: 'rgba(255,255,255,0.34)', labelBackgroundColor: '#34343d' } },
      handleScroll: { vertTouchDrag: false, mouseWheel: false, horzTouchDrag: true, pressedMouseMove: true },
      handleScale: { mouseWheel: false, pinch: true, axisPressedMouseMove: true },
      localization: { priceFormatter: (v: number) => fmtPrice(v, digitsRef.current), timeFormatter: tfmt.crosshair },
    })
    const candles = chart.addSeries(CandlestickSeries, { upColor: UP, downColor: DOWN, wickUpColor: UP, wickDownColor: DOWN, borderVisible: false, priceLineColor: VIOLET, priceLineStyle: LineStyle.Dotted,
      // 纵轴把开仓 / 止损 / 止盈也算进去，线和区间不会画到图外面去 / keep entry, SL and TP inside the price range
      autoscaleInfoProvider: (orig: () => AutoscaleInfo | null) => {
        const r = orig(), lv = levelsRef.current
        if (!r || !r.priceRange || !lv) return r
        const ps = [lv.entry, lv.sl, lv.tp, tradeRef.current?.close ?? null].filter((x): x is number => x != null && Number.isFinite(x))
        return { ...r, priceRange: { minValue: Math.min(r.priceRange.minValue, ...ps), maxValue: Math.max(r.priceRange.maxValue, ...ps) } }
      },
    })
    const emaS = chart.addSeries(LineSeries, { color: EMA_C, lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false })
    chartRef.current = chart; candleRef.current = candles; emaRef.current = emaS
    markRef.current = createSeriesMarkers(candles, [])
    // 尺寸变了（窄屏上票据展开时图从 0 高长出来）要重算区间和线名 / re-place zones and line names after a resize (the chart grows from 0 high when a ticket opens on narrow screens)
    // 数据先于第一次真实尺寸到（2×2 时设的视野会被换算成极小的柱宽），量到真实尺寸后把视野再设一次
    // If data landed before the first real size (the range set at 2×2 turns into a tiny bar spacing), re-apply it once sized
    const ro = new ResizeObserver(() => { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) { chart.resize(Math.floor(r.width), Math.floor(r.height)); if (!sizedRef.current) { sizedRef.current = true; if (rangeRef.current) chart.timeScale().setVisibleLogicalRange(rangeRef.current) } window.requestAnimationFrame(() => drawZones.current()) } })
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
    return () => { ro.disconnect(); sizedRef.current = false; chart.remove(); chartRef.current = null; candleRef.current = null; emaRef.current = null; markRef.current = null; linesRef.current = [] }
  }, [])

  useEffect(() => { emaRef.current?.applyOptions({ visible: emaOn }) }, [emaOn])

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
    ch.applyOptions({ localization: { priceFormatter: (v: number) => fmtPrice(v, digits), timeFormatter: makeTimeFormatters('Asia/Shanghai', 'intraday', i18n.language).crosshair } })
    const tr = tradeRef.current
    const key = `${symbol}:${tf}:${tr ? tr.openMs : ''}`
    if (bs.length && lastKey.current !== key) {
      lastKey.current = key
      if (tr) {
        // 视野落在这笔单上，前后各留一些 / frame the trade with some room either side
        const sec = INTERVAL[tf].sec
        const idx = (ms: number) => { const bt = Math.floor(ms / 1000 / sec) * sec; const i = bs.findIndex((b) => b.t >= bt); return i < 0 ? bs.length - 1 : i }
        const a = idx(tr.openMs), b = idx(tr.closeMs), pad = Math.max(8, Math.round((b - a) * 0.6))
        rangeRef.current = { from: Math.max(0, a - pad), to: Math.min(bs.length + 2, b + pad) }
      } else rangeRef.current = { from: Math.max(0, bs.length - 90), to: bs.length + 5 }
      ch.timeScale().setVisibleLogicalRange(rangeRef.current)
    }
    onBarsRef.current?.(bs)
    if (bs.length) { const b = bs[bs.length - 1]; legendRef.current({ o: b.o, h: b.h, l: b.l, c: b.c, ema: em[em.length - 1] ?? null }) }
    else legendRef.current(null)
    window.requestAnimationFrame(() => drawZones.current())
  }, [bars, symbol, tf, digits])

  // 最后一根跟着现价跳；到了下一根的时间，就用现价直接开出新的一根（不等 30 秒那次拉数据），EMA 也跟着算。
  // 用的是全站共用的那条实时报价，服务器不多发任何东西；下一次拉数据时整段换成服务器的 K 线。
  // 中间隔了不止一根（休市、断线回来）就还是等拉数据，不在本地凭空补。
  // The last bar follows the live price; when the next bar's time comes, the live price opens it right away
  // (instead of waiting for the 30 s fetch), EMA included. It rides the shared quote stream, so the server sends
  // nothing extra; the next fetch replaces it all with the server's bars. A gap of more than one bar waits for the fetch.
  const bid = q?.bid ?? null
  useEffect(() => {
    const c = candleRef.current, e = emaRef.current
    const { bars: bs, ema: em } = dataRef.current
    if (!c || !bs.length || bid == null || q?.closed || tradeRef.current) return
    const last = bs[bs.length - 1]
    const sec = INTERVAL[tf].sec
    const nowBar = Math.floor(Date.now() / 1000 / sec) * sec
    let nb: Candle
    if (nowBar === last.t + sec) {
      nb = { t: nowBar, o: bid, h: bid, l: bid, c: bid, v: 0 }
      bs.push(nb)
      em.push(null)
    } else if (nowBar > last.t) return
    else {
      nb = { ...last, c: bid, h: Math.max(last.h, bid), l: Math.min(last.l, bid) }
      bs[bs.length - 1] = nb
    }
    c.update({ time: nb.t as UTCTimestamp, open: nb.o, high: nb.h, low: nb.l, close: nb.c })
    // EMA20 的最后一点按上一点递推 / the last EMA20 point, stepped from the one before
    const i = bs.length - 1, prev = i > 0 ? em[i - 1] : null
    if (prev != null && e) {
      em[i] = prev + (2 / 21) * (nb.c - prev)
      e.update({ time: nb.t as UTCTimestamp, value: em[i]! })
    }
    window.requestAnimationFrame(() => drawZones.current())
  }, [bid, tf, q?.closed])

  // 信号的三条线和发出的那根 K 线 / the signal's levels and its issue marker
  useEffect(() => {
    const c = candleRef.current, m = markRef.current
    if (!c || !m) return
    for (const l of linesRef.current) c.removePriceLine(l)
    linesRef.current = []
    if (!levels) { m.setMarkers([]); drawZones.current(); return }
    // 样稿：三条都是虚线，入场那条加粗；刻度栏里是深底浅字的价签，名字写在线的左端（见 drawZones）
    // Sample: all three dashed, entry bolder; tinted price tags on the axis, names at the line's left end.
    const mk = (price: number, color: string, width: 1 | 2, tag: [string, string]) =>
      c.createPriceLine({ price, color, lineWidth: width, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: '', axisLabelColor: tag[0], axisLabelTextColor: tag[1] })
    linesRef.current = [
      levels.tp != null ? mk(levels.tp, 'rgba(33,181,144,0.9)', 1, ['#12382f', '#5addbb']) : null,
      mk(levels.entry, 'rgba(255,255,255,0.5)', 2, ['#1e1e24', 'rgba(255,255,255,0.8)']),
      levels.sl != null ? mk(levels.sl, 'rgba(244,101,79,0.9)', 1, ['#45211b', '#ff907d']) : null,
    ].filter((l): l is IPriceLine => l != null)
    const bs = dataRef.current.bars
    const sec = INTERVAL[tf].sec
    const bt = levels.bornMs == null ? NaN : Math.floor(levels.bornMs / 1000 / sec) * sec
    const has = levels.bornMs != null && bs.some((b) => b.t === bt)
    const marks: Parameters<ISeriesMarkersPluginApi<Time>['setMarkers']>[0] = has ? [{
      time: bt as UTCTimestamp,
      position: levels.side === 'BUY' ? 'belowBar' : 'aboveBar',
      shape: levels.side === 'BUY' ? 'arrowUp' : 'arrowDown',
      color: levels.side === 'BUY' ? UP : DOWN,
      size: 1,
    }] : []
    // 单笔模式不要现价线和右侧现价标签（那是今天的价）/ trade mode hides the live last-price line and tag
    c.applyOptions({ priceLineVisible: !trade, lastValueVisible: !trade })
    if (trade) {
      // 平仓价一条紫色点线；每次平仓一个反向箭头 / close price as a violet dotted line; a reverse arrow per exit
      if (trade.close != null) linesRef.current.push(c.createPriceLine({ price: trade.close, color: 'rgba(146,132,255,0.9)', lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: '', axisLabelColor: '#2b2460', axisLabelTextColor: '#c3bbff' }))
      const sell = trade.side === 'BUY'
      for (const ms of trade.exitsMs?.length ? trade.exitsMs : [trade.closeMs]) {
        const xt = Math.floor(ms / 1000 / sec) * sec
        if (!bs.some((b) => b.t === xt)) continue
        marks.push({ time: xt as UTCTimestamp, position: sell ? 'aboveBar' : 'belowBar', shape: sell ? 'arrowDown' : 'arrowUp', color: VIOLET, size: 1 })
      }
      marks.sort((x, y) => Number(x.time) - Number(y.time))
    }
    m.setMarkers(marks)
    chartRef.current?.priceScale('right').applyOptions({ autoScale: true })
    window.requestAnimationFrame(() => drawZones.current())
  }, [levels, bars, tf, t, trade])

  return (
    <div className={className ? `dsh-sd-chart dsh-kl ${className}` : 'dsh-sd-chart dsh-kl'} ref={box} role="img"
      aria-label={t('sig2.chartAria', { sym: symbol, tf })}>
      <span className="dsh-kl-zone dsh-up" ref={zoneUp} aria-hidden="true" />
      <span className="dsh-kl-zone dsh-down" ref={zoneDn} aria-hidden="true" />
      <span className="dsh-kl-name dsh-up dsh-kl-ln" ref={nameTp} aria-hidden="true">{t('dash2.sig.tp')}</span>
      <span className="dsh-kl-name dsh-kl-ln" ref={nameEn} aria-hidden="true">{t('dash2.sig.entry')}</span>
      <span className="dsh-kl-name dsh-down dsh-kl-ln" ref={nameSl} aria-hidden="true">{t('dash2.sig.sl')}</span>
      {bars == null && <span className="dsh-kl-wait">{t('common.loading')}</span>}
      {bars != null && bars.length === 0 && <span className="dsh-kl-wait" role="status">{barsFailed ? t('sig2.kl.fail') : t('sig2.kl.none')}</span>}
    </div>
  )
}
