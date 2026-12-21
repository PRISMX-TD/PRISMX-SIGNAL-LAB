// 交易报告里点过来的那一单：把它的开平点画在主图上（和成交标记同一种画法：虚线连开平两头，
// 开仓箭头实心、平仓箭头挖空），顶部一条小标签说明这是哪一单，可以关掉。
// 不看「成交标记」开关、也不看账号——这是用户点名要看的一单；价位来自报告本身。
// 旧存档的报告没有成交价：画不了，只留标签并说明原因（定位仍然有效）。
// The trade the user opened from the trading report: drawn on the main series like an execution
// marker (dashed entry→exit line, solid entry arrow, hollow exit arrow) plus a small dismissible
// label saying which trade it is. Independent of the executions switch and of the account — the
// prices come from the report. Reports archived before fill prices were kept can't be drawn: the
// label stays and says so (the jump to the entry time still happened).
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { LineStyle, type IChartApi, type IPriceLine } from 'lightweight-charts'
import type { MainSeriesApi } from '../useChartEngine'
import { isChartAlive } from '../chartLifecycle'
import { ExecPrimitive } from './ExecutionMarkers'
import { focusLeg, focusPhase, type FocusPhase, type FocusTrade } from './focusTrade'
import { fmtSigned, placeLegs } from './tradeMath'

// 任何 CSS 颜色 → 带透明度的 rgba（图表库只认常见格式，不认 color-mix）/ any CSS colour → rgba with alpha (the chart library wants plain formats)
function withAlpha(c: string, a: number): string {
  const ctx = document.createElement('canvas').getContext('2d')
  if (!ctx) return c
  ctx.fillStyle = c
  const v = String(ctx.fillStyle)
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(v)
  if (m) return `rgba(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}, ${a})`
  const r = /^rgba?\(([^,]+),([^,]+),([^,)]+)/.exec(v)
  return r ? `rgba(${r[1].trim()}, ${r[2].trim()}, ${r[3].trim()}, ${a})` : c
}

interface Props {
  chart: IChartApi
  series: MainSeriesApi
  trade: FocusTrade
  barTimes: () => number[]
  /** K 线数据变化的信号（新 K 线、换周期、补历史）/ changes when the bars change */
  dataKey: string
  /** 价格类图表（砖形等）横轴不是时间，不画线 / price-based charts have no time axis: no line */
  drawable: boolean
  fmtTime: (ts: number) => string
  onClose: () => void
  /** 「回放这一单」：从开仓前几根开始一根一根放。回放进行中不给（按钮收起）。
   *  "Replay this trade": bar by bar from just before the entry; absent while a replay runs. */
  onReplay?: () => void
  /** 正在回放这一单：开仓那根还没放到就不画，平仓那根还没放到只画开仓，盈亏也先不说。
   *  Replaying this trade: nothing before the entry bar, entry only before the exit bar, no P&L yet. */
  replaying?: boolean
}

export default function FocusTradeLayer({ chart, series, trade, barTimes, dataKey, drawable, fmtTime, onClose, onReplay, replaying = false }: Props) {
  const { t } = useTranslation()
  const primRef = useRef<ExecPrimitive | null>(null)
  const leg = useMemo(() => focusLeg(trade), [trade])
  const [phase, setPhase] = useState<FocusPhase>('closed')

  useEffect(() => {
    if (!drawable || !leg) return
    const prim = new ExecPrimitive()
    primRef.current = prim
    series.attachPrimitive(prim as never)
    return () => {
      primRef.current = null
      if (!isChartAlive(chart)) return
      try { series.detachPrimitive(prim as never) } catch { /* already detached */ }
    }
  }, [chart, series, drawable, leg])

  // 这一单多半比已加载的 K 线早：跳过去时才往左补历史，补进来之后要重新落位（dataKey 不会因为
  // 补历史而变）。可视范围一变就看一眼 K 线的根数和最早一根，变了才重算。
  // The trade is usually older than the loaded bars: history is paged in during the jump, and the
  // trade must be re-placed once it arrives (dataKey doesn't change for that). On every visible-range
  // change, compare the bar count and the earliest bar and re-place only when they moved.
  useEffect(() => {
    const prim = primRef.current
    if (!prim || !leg) return
    let stamp = ''
    const place = () => {
      const times = barTimes()
      const next = `${times.length}:${times[0] ?? 0}`
      if (next === stamp) return
      stamp = next
      const ph = replaying ? focusPhase(times, leg.t1, leg.t2) : 'closed'
      setPhase(ph)
      prim.legs = ph === 'before' ? [] : placeLegs([ph === 'open' ? { ...leg, t2: null, p2: null, profit: null } : leg], times)
      prim.requestUpdate()
    }
    place()
    const ts = chart.timeScale()
    ts.subscribeVisibleLogicalRangeChange(place)
    return () => {
      if (!isChartAlive(chart)) return
      try { ts.unsubscribeVisibleLogicalRangeChange(place) } catch { /* chart gone */ }
    }
  }, [chart, leg, barTimes, dataKey, drawable, replaying])

  // 回放这一单：放到开仓那根起，画入场、止盈、止损三条横线（带价格轴标签）；放过平仓那根就淡下去，
  // 留着对照平在了哪。颜色取站点的涨跌色，入场用中性白。没有止损 / 止盈的单只画有的那几条。
  // Replaying this trade: from the entry bar on, horizontal entry / take-profit / stop-loss lines with axis
  // labels; past the exit bar they fade but stay, to compare where it closed. Up / down colours come from
  // the site; entry is neutral white. Trades without SL / TP draw only the lines they have.
  const lvKey = replaying && drawable && phase !== 'before' ? phase : ''
  useEffect(() => {
    if (!lvKey) return
    const css = getComputedStyle(chart.chartElement())
    const up = css.getPropertyValue('--up').trim() || '#22c55e'
    const down = css.getPropertyValue('--down').trim() || '#ef4444'
    const dim = lvKey === 'closed'
    const fade = (c: string) => withAlpha(c, dim ? 0.4 : 1)
    const defs: { price: number | null | undefined; color: string; title: string; style: LineStyle }[] = [
      { price: trade.p1, color: '#e4e4e7', title: String(t('charts.focus.entry')), style: LineStyle.Solid },
      { price: trade.tp, color: up, title: String(t('charts.focus.tp')), style: LineStyle.Dashed },
      { price: trade.sl, color: down, title: String(t('charts.focus.sl')), style: LineStyle.Dashed },
    ]
    const made: IPriceLine[] = []
    for (const d of defs) {
      if (d.price == null || !Number.isFinite(d.price)) continue
      try { made.push(series.createPriceLine({ price: d.price, color: fade(d.color), lineWidth: 1, lineStyle: d.style, axisLabelVisible: !dim, title: '' })) } catch { /* chart gone */ }
    }
    return () => {
      if (!isChartAlive(chart)) return
      for (const pl of made) { try { series.removePriceLine(pl) } catch { /* already gone */ } }
    }
  }, [chart, series, lvKey, trade.p1, trade.tp, trade.sl, t])

  // 线上的标签（照持仓线的样子）：止损 −$x、卖 0.50 +$x、止盈 +$x。金额按这一单自己的开平价和盈亏线性推算
  // （盈亏随价格线性变化，所以任何价位的盈亏 = 盈亏 × (价位 − 开仓) / (平仓 − 开仓)）；开平同价推不出就不写金额。
  // 入场那条跟着回放的当前价走（浮动盈亏），放过平仓就是最终盈亏。位置每帧对一次价格坐标。
  // Pills on the lines, like the position lines: SL −$x, Sell 0.50 +$x, TP +$x. Amounts are extrapolated linearly
  // from this trade's own entry / exit and P&L (P&L is linear in price); none when entry equals exit. The entry pill
  // follows the replay's current price (floating P&L), the final P&L once past the exit. Positions re-read every frame.
  const perPx = trade.p1 != null && trade.p2 != null && trade.p2 !== trade.p1 && trade.profit != null ? trade.profit / (trade.p2 - trade.p1) : null
  const [pills, setPills] = useState<{ k: string; y: number; label: string; amt: number | null; tone: string }[]>([])
  useEffect(() => {
    if (!lvKey) { setPills([]); return }
    let raf = 0
    let last = ''
    const tick = () => {
      raf = requestAnimationFrame(tick)
      if (!isChartAlive(chart)) return
      const rows: { k: string; y: number; label: string; amt: number | null; tone: string }[] = []
      const at = (p: number) => (perPx == null || trade.p1 == null ? null : perPx * (p - trade.p1))
      let cur: number | null = null
      if (lvKey === 'closed') cur = trade.p2
      else {
        const data = series.data()
        const b = data[data.length - 1] as { close?: number; value?: number } | undefined
        cur = b ? (b.close ?? b.value ?? null) : null
      }
      const push = (k: string, price: number | null | undefined, label: string, amt: number | null, tone: string) => {
        if (price == null) return
        const y = series.priceToCoordinate(price)
        if (y == null) return
        rows.push({ k, y: Math.round(y), label, amt, tone })
      }
      push('sl', trade.sl, String(t('charts.focus.sl')), trade.sl != null ? at(trade.sl) : null, 'is-down')
      push('en', trade.p1, `${t(trade.side === 'BUY' ? 'common.buy' : 'common.sell')}${trade.volume != null ? ' ' + trade.volume.toFixed(2) : ''}`, lvKey === 'closed' ? trade.profit : cur != null ? at(cur) : null, 'is-entry')
      push('tp', trade.tp, String(t('charts.focus.tp')), trade.tp != null ? at(trade.tp) : null, 'is-up')
      const sig = rows.map((r) => `${r.k}:${r.y}:${r.amt?.toFixed(2)}`).join('|')
      if (sig !== last) { last = sig; setPills(rows) }
    }
    tick()
    return () => cancelAnimationFrame(raf)
  }, [chart, series, lvKey, perPx, trade.p1, trade.p2, trade.sl, trade.tp, trade.profit, trade.side, trade.volume, t])
  const money = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}$${Math.abs(n).toFixed(2)}`

  const side = t(trade.side === 'BUY' ? 'persona.side.buy' : 'persona.side.sell')
  const pnl = trade.profit == null || (replaying && phase !== 'closed') ? null : fmtSigned(trade.profit)
  return (
    <>
    {pills.length > 0 && (
      <div className={`chart-focus-pills${lvKey === 'closed' ? ' is-done' : ''}`} aria-hidden="true">
        {pills.map((p) => (
          <span key={p.k} className={`chart-focus-pill ${p.tone}`} style={{ top: p.y }}>
            <b>{p.label}</b>
            {p.amt != null && <span className={`num ${p.amt > 0 ? 'is-up' : p.amt < 0 ? 'is-down' : ''}`}>{money(p.amt)}</span>}
          </span>
        ))}
      </div>
    )}
    <div className={`chart-focus${replaying ? ' is-replay' : ''}`} role="status">
      <div className="chart-focus-main">
        <span className="chart-focus-ttl">{t('charts.focus.title')}</span>
        <span className="chart-focus-body">
          <b className={trade.side === 'BUY' ? 'is-up' : 'is-down'}>{side}</b>
          <span className="num">{fmtTime(trade.t1)}</span>
          {pnl != null && <b className={`num ${trade.profit! > 0 ? 'is-up' : trade.profit! < 0 ? 'is-down' : ''}`}>{pnl}</b>}
        </span>
        {!leg && <span className="chart-focus-note">{t('charts.focus.noPrice')}</span>}
      </div>
      {onReplay && leg && (
        <button type="button" className="chart-focus-replay" onClick={onReplay} title={String(t('charts.focus.replayHint'))}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 5v14l12-7z" /></svg>
          {t('charts.focus.replay')}
        </button>
      )}
      <button type="button" onClick={onClose} aria-label={String(t('charts.focus.close'))} title={String(t('charts.focus.close'))}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
      </button>
    </div>
    </>
  )
}
