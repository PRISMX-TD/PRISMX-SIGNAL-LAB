// 策略卡片上的小走势图：这条策略盯的品种和周期最近几十根 K 线、条件用到的价格指标线（均线 / 布林 / 通道），
// 加上这条策略真的发过的信号（三角）。数据全是真的：K 线走 chartApi.history，信号是 /strategies/signals 里属于
// 这条策略的那些。拿不到 K 线就只留一块空底，不画假的。
//
// The small chart on a strategy card: recent candles of its symbol / interval, the price-pane indicator lines
// its conditions use (MA / Bollinger / Donchian) and the signals it really sent (triangles). All real: candles
// from chartApi.history, signals from /strategies/signals for this strategy. No candles → an empty base, nothing fake.
import { useEffect, useRef, useState } from 'react'
import { chartApi } from '../../api/client'
import type { Candle, StrategySignal } from '../../api/types'
import { parseTime } from '../../api/utils'
import { bollinger, closes, donchianHigh, donchianLow, ema, sma } from '../../utils/chart/indicators'
import { deriveOverlays } from '../strategies/conditionOverlays'
import type { StrategyCondition } from '../strategies/conditionTypes'
import { COND_COLORS } from './StratParts'

const UP = '#21b590', DN = '#f4654f'
const SHOW = 64
const IV_SEC: Record<string, number> = { '1': 60, '5': 300, '15': 900, '60': 3600, '240': 14400, D: 86400 }

// 每个 (品种, 周期) 只拉一次，几张卡片同一个组合时共用 / one fetch per (symbol, interval), shared by cards
const cache = new Map<string, Promise<Candle[]>>()
function candles(symbol: string, interval: string): Promise<Candle[]> {
  const k = `${symbol}|${interval}`
  let p = cache.get(k)
  if (!p) {
    p = chartApi.history(symbol, interval, SHOW + 60).then((r) => r.bars ?? []).catch(() => { cache.delete(k); return [] })
    cache.set(k, p)
    window.setTimeout(() => cache.delete(k), 60_000)
  }
  return p
}

/** 按顺序找第一个这个周期有 K 线的品种（预设缩略图用：黄金没在推或没历史时换一个）；都没有就 null。
 *  走同一份缓存，找到之后 StratMini 不再重拉。
 *  The first symbol, in order, with candles on this interval (for the preset thumbnails: when gold isn't fed or has no
 *  history, use another); null if none. Shares the cache, so StratMini doesn't refetch the winner. */
export async function firstWithBars(symbols: string[], interval: string): Promise<string | null> {
  for (const s of symbols) {
    if ((await candles(s, interval)).length >= 2) return s
  }
  return null
}

// 价格那一格能画的指标线（副图类的 RSI / MACD 在小图里不画）/ price-pane lines only (no RSI / MACD panes here)
export function priceLines(bars: Candle[], conds: StrategyCondition[]): { color: string; vals: (number | null)[]; dash?: boolean }[] {
  const cl = closes(bars), hi = bars.map((b) => b.h), lo = bars.map((b) => b.l)
  const out: { color: string; vals: (number | null)[]; dash?: boolean }[] = []
  deriveOverlays(conds).forEach((o, i) => {
    const color = COND_COLORS[i % COND_COLORS.length]
    if (o.kind === 'ma') out.push({ color, vals: o.maType === 'SMA' ? sma(cl, o.period) : ema(cl, o.period) })
    else if (o.kind === 'boll') { const b = bollinger(cl, o.period, o.mult ?? 2); out.push({ color, vals: b.upper }, { color, vals: b.mid, dash: true }, { color, vals: b.lower }) }
    else if (o.kind === 'donchian') out.push({ color, vals: donchianHigh(hi, o.period) }, { color, vals: donchianLow(lo, o.period) })
  })
  return out
}

export default function StratMini({ symbol, interval, conds, signals, dim }: { symbol: string; interval: string; conds: StrategyCondition[]; signals: StrategySignal[]; dim?: boolean }) {
  const box = useRef<HTMLDivElement>(null)
  const cv = useRef<HTMLCanvasElement>(null)
  const [bars, setBars] = useState<Candle[] | null>(null)
  const [w, setW] = useState(0)

  useEffect(() => {
    let alive = true
    setBars(null)
    void candles(symbol, interval).then((b) => { if (alive) setBars(b) })
    return () => { alive = false }
  }, [symbol, interval])

  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setW(el.clientWidth))
    ro.observe(el)
    setW(el.clientWidth)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const c = cv.current, el = box.current
    if (!c || !el || !bars || bars.length < 2 || w <= 0) return
    const h = el.clientHeight, dpr = window.devicePixelRatio || 1
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr)
    const x = c.getContext('2d')
    if (!x) return
    x.setTransform(dpr, 0, 0, dpr, 0, 0)
    x.clearRect(0, 0, w, h)
    const n = bars.length, i0 = Math.max(0, n - SHOW)
    const lines = priceLines(bars, conds)
    let lo = Infinity, hi = -Infinity
    for (let i = i0; i < n; i++) { lo = Math.min(lo, bars[i].l); hi = Math.max(hi, bars[i].h) }
    lines.forEach((l) => { for (let i = i0; i < n; i++) { const v = l.vals[i]; if (v != null) { lo = Math.min(lo, v); hi = Math.max(hi, v) } } })
    const pad = 12
    const bw = w / (n - i0)
    const X = (i: number) => (i - i0 + 0.5) * bw
    const Y = (v: number) => pad + (h - pad * 2) * (1 - (v - lo) / (hi - lo || 1))
    x.globalAlpha = dim ? 0.5 : 1
    // 指标线 / indicator lines
    lines.forEach((l) => {
      x.strokeStyle = l.color; x.lineWidth = 1.3; x.globalAlpha = (dim ? 0.5 : 1) * (l.dash ? 0.55 : 0.92)
      if (l.dash) x.setLineDash([3, 4])
      x.beginPath()
      let on = false
      for (let i = i0; i < n; i++) { const v = l.vals[i]; if (v == null) { on = false; continue } if (on) x.lineTo(X(i), Y(v)); else { x.moveTo(X(i), Y(v)); on = true } }
      x.stroke(); x.setLineDash([])
    })
    x.globalAlpha = dim ? 0.5 : 1
    // 蜡烛 / candles
    const body = Math.max(1, Math.min(6, bw * 0.62))
    for (let i = i0; i < n; i++) {
      const b = bars[i], up = b.c >= b.o
      x.fillStyle = x.strokeStyle = up ? UP : DN
      const cx = Math.round(X(i)) + 0.5
      x.lineWidth = 1
      x.beginPath(); x.moveTo(cx, Y(b.h)); x.lineTo(cx, Y(b.l)); x.stroke()
      const yo = Y(b.o), yc = Y(b.c)
      x.fillRect(cx - body / 2, Math.min(yo, yc), body, Math.max(1, Math.abs(yc - yo)))
    }
    // 这条策略发过的信号：落在哪根 K 线就画在哪根上 / this strategy's signals on the bar they fired on
    const sec = IV_SEC[interval] ?? 0
    const t0 = bars[i0].t, tN = bars[n - 1].t + sec
    for (const s of signals) {
      const ms = parseTime(s.createdAt)?.getTime()
      if (ms == null) continue
      const ts = ms / 1000
      if (ts < t0 || ts > tN + sec) continue
      let k = n - 1
      while (k > i0 && bars[k].t > ts - sec) k--
      // 信号在 K 线收盘后发出，属于收盘那一根 / a signal fires after its bar closes
      const bi = Math.min(n - 1, Math.max(i0, k))
      const buy = s.side === 'BUY', b = bars[bi], cx = X(bi), sz = 5
      x.fillStyle = buy ? UP : DN
      x.beginPath()
      if (buy) { const y = Y(b.l) + 6; x.moveTo(cx, y); x.lineTo(cx - sz, y + sz * 1.6); x.lineTo(cx + sz, y + sz * 1.6) }
      else { const y = Y(b.h) - 6; x.moveTo(cx, y); x.lineTo(cx - sz, y - sz * 1.6); x.lineTo(cx + sz, y - sz * 1.6) }
      x.closePath(); x.fill()
    }
  }, [bars, w, conds, signals, interval, dim])

  return (
    <div className="dsh-cs-minic" ref={box}>
      {bars == null ? <span className="dsh-cs-minisk" /> : bars.length < 2 ? null : <canvas ref={cv} />}
    </div>
  )
}
