// 2.0 交易页「历史」（样稿 03 页面样稿/交易.html 的历史页签）：
//   左上：这段时间（7 / 30 / 90 天）的净盈亏、累计曲线（最大回撤那一段标红）和六个统计；
//   右上：各品种盈亏，左亏右赚，点一个只看它；
//   下面：每一笔，按平仓那天分组，点开看 MT5 的完整字段、分批平仓的每一腿和分享。
// 数据还是页面原来那份（utils/useClosedTrades，按账号分页），不够覆盖这段时间就自动往前翻。
//
// 2.0 trade page "History": net P/L for 7 / 30 / 90 days with a running curve (max drawdown shaded) and six
// stats, P/L by symbol (click to filter), and every trade grouped by close day with MT5 detail, legs and share.
// Same data as before (utils/useClosedTrades, paged per account); older pages load until the range is covered.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import type { Candle, ClosedTrade } from '../../api/types'
import { baseSymbol, displaySymbol, fmtLots, parseTime } from '../../api/utils'
import { LOCALE_TAG, currentLang } from '../../i18n'
import { EMPTY } from '../../utils/format'
import { groupPositions, type PositionRow } from '../ClosedTradesList'
import SymbolLogo from '../charts/pro/SymbolLogo'
import { fmtMoney, toneOf } from '../dash2/data'
import Ic from '../dash2/Ic'
import { focusFromRef } from '../charts/trade/focusTrade'
import SigKChart, { tradeTf, type KTrade } from '../sig2/SigKChart'
import { fmtDurationText } from '../winrate/shared'
import { GrowBody, useGrow } from '../dash2/Grow'
import { ShellIc } from '../dash2/Shell'

const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')
const DAY = 86400000
const RANGES = [7, 30, 90] as const
type Range = (typeof RANGES)[number]
// 自定义时间段（MT5 历史的「自定义期间」）：本地日期 YYYY-MM-DD，起止两天都算在内
// A custom period (MT5's "Custom period"): local dates YYYY-MM-DD, both days included
type Span = { from: string; to: string }
type Result = 'all' | 'win' | 'loss'
const MAX_PAGES = 12
const PAGE_ROWS = 40

const msOf = (s: string | null | undefined) => parseTime(s ?? null)?.getTime() ?? NaN
const startOfDay = (ms: number) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() }
const isoDay = (ms: number) => { const d = new Date(ms), p = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` }
const dayMs = (iso: string) => new Date(`${iso}T00:00:00`).getTime()

/* 「自定义」：钮里长出一张面板，几个常用时间段 + 开始 / 结束日期，点「查看」才生效
   "Custom": a panel grown from the button with a few presets and start / end dates, applied with the button */
function CustomRange({ value, active, onApply }: { value: Span | null; active: boolean; onApply: (s: Span) => void }) {
  const { t } = useTranslation()
  const pop = useGrow({ label: t('tr2.h.custom'), cls: 'v2-pp-lq', radius: 28, width: 360 })
  const today = isoDay(Date.now())
  const def = (): Span => value ?? { from: isoDay(Date.now() - 29 * DAY), to: today }
  const [a, setA] = useState(def().from)
  const [b, setB] = useState(def().to)
  // 每次打开都从当前生效的时间段开始 / each opening starts from the applied period
  useEffect(() => { if (pop.open) { const d = def(); setA(d.from); setB(d.to) } }, [pop.open]) // eslint-disable-line react-hooks/exhaustive-deps
  const now = new Date()
  const y = now.getFullYear(), m = now.getMonth()
  const quick: { k: string; s: Span }[] = [
    { k: 'thisMonth', s: { from: isoDay(new Date(y, m, 1).getTime()), to: today } },
    { k: 'lastMonth', s: { from: isoDay(new Date(y, m - 1, 1).getTime()), to: isoDay(new Date(y, m, 0).getTime()) } },
    { k: 'last6m', s: { from: isoDay(new Date(y, m - 5, 1).getTime()), to: today } },
    { k: 'thisYear', s: { from: isoDay(new Date(y, 0, 1).getTime()), to: today } },
  ]
  const ok = !!a && !!b && a <= b && a <= today
  const fmt = new Intl.DateTimeFormat(LOCALE_TAG[currentLang()], { month: 'numeric', day: 'numeric', ...(value && value.from.slice(0, 4) !== String(y) ? { year: 'numeric' } : {}) })
  const label = active && value ? `${fmt.format(new Date(dayMs(value.from)))} – ${fmt.format(new Date(dayMs(value.to)))}` : t('tr2.h.custom')
  const apply = (s: Span) => { onApply(s); pop.close() }
  return (
    <>
      <button ref={pop.btn} type="button" className="dsh-cr-b" aria-pressed={active} aria-haspopup="dialog" aria-expanded={pop.open} onClick={pop.toggle}>
        <Ic n="cal" />{label}
      </button>
      <GrowBody g={pop}>
        <div className="v2-pp">
          <header className="v2-pp-head">
            <h2>{t('tr2.h.customTitle')}</h2>
            <button type="button" className="v2-pp-x" data-lq-live="" onClick={pop.close} aria-label={t('common.close')}><ShellIc n="x" /></button>
          </header>
          <div className="dsh-cr">
            <div className="dsh-cr-q">
              {quick.map((q) => (
                <button key={q.k} type="button" aria-pressed={a === q.s.from && b === q.s.to} onClick={() => apply(q.s)}>{t(`tr2.h.q.${q.k}`)}</button>
              ))}
            </div>
            <div className="dsh-cr-f">
              <label><span>{t('tr2.h.from')}</span><input type="date" value={a} max={b || today} onChange={(e) => setA(e.target.value)} /></label>
              <label><span>{t('tr2.h.to')}</span><input type="date" value={b} min={a} max={today} onChange={(e) => setB(e.target.value)} /></label>
            </div>
            <button type="button" className="dsh-cr-go" disabled={!ok} onClick={() => apply({ from: a, to: b > today ? today : b })}>{t('tr2.h.customGo')}</button>
          </div>
        </div>
      </GrowBody>
    </>
  )
}
function median(xs: number[]): number | null {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const decimals = (v: number | null) => { if (v == null) return 2; const s = String(v); const i = s.indexOf('.'); return i < 0 ? 0 : Math.min(5, s.length - i - 1) }
const px = (v: number | null, d: number) => (v == null ? EMPTY : v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }))
function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [w, setW] = useState(0)
  const [h, setH] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const read = () => { setW(el.clientWidth); setH(el.clientHeight) }
    const ro = new ResizeObserver(read)
    ro.observe(el)
    read()
    return () => ro.disconnect()
  }, [])
  return [ref, w, h] as const
}
function niceTicks(lo: number, hi: number, n = 5): number[] {
  const span = hi - lo || 1
  const raw = span / n
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw
  const out: number[] = []
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Math.round(v * 1e6) / 1e6)
  return out
}
const short = (v: number) => (Math.abs(v) >= 10000 ? `${(v / 1000).toFixed(0)}k` : Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(1)}k` : v.toFixed(0))

/* ───────── 累计曲线 / running curve ───────── */

function Curve({ rows, from, to }: { rows: PositionRow[]; from: number; to: number }) {
  const { t } = useTranslation()
  const [box, w, bh] = useWidth<HTMLDivElement>()
  const h = Math.max(150, bh || 230)
  const [hover, setHover] = useState<number | null>(null)
  const pts = useMemo(() => {
    let run = 0
    return [{ x: from, y: 0, row: null as PositionRow | null }, ...rows.map((r) => ({ x: msOf(r.closeTime), y: (run += r.net), row: r }))]
  }, [rows, from])
  const ys = pts.map((p) => p.y)
  const lo0 = Math.min(0, ...ys), hi0 = Math.max(0, ...ys)
  const ticks = niceTicks(lo0, hi0, 4)
  const lo = Math.min(lo0, ticks[0] ?? lo0), hi = Math.max(hi0, ticks[ticks.length - 1] ?? hi0)
  const padL = 8, padR = 44, padT = 10, padB = 24
  const iw = Math.max(1, w - padL - padR), ih = h - padT - padB
  const X = (ms: number) => padL + ((ms - from) / Math.max(1, to - from)) * iw
  const Y = (v: number) => padT + (1 - (v - lo) / Math.max(1e-9, hi - lo)) * ih
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)}`).join('')
  const area = `${line}L${X(pts[pts.length - 1].x).toFixed(1)},${Y(lo).toFixed(1)}L${X(pts[0].x).toFixed(1)},${Y(lo).toFixed(1)}Z`
  // 最大回撤：从一个高点到之后最低点跌得最多的那一段 / max drawdown: the biggest fall from a peak to a later low
  const dd = useMemo(() => {
    let peak = 0, pi = 0, best = { v: 0, a: 0, b: 0 }
    pts.forEach((p, i) => {
      if (p.y > peak) { peak = p.y; pi = i }
      if (peak - p.y > best.v) best = { v: peak - p.y, a: pi, b: i }
    })
    return best.v > 0 ? best : null
  }, [pts])
  const days = Math.round((to - from) / DAY)
  const nx = Math.max(2, Math.min(days + 1, Math.floor((w - 52) / 64) + 1, 8))
  const xt = Array.from({ length: nx }, (_, i) => from + ((to - from) * i) / Math.max(1, nx - 1))
  const md = (ms: number) => { const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()}` }
  const fmtDay = new Intl.DateTimeFormat(LOCALE_TAG[currentLang()], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

  const onMove = (e: React.PointerEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const x = e.clientX - r.left
    let bi = 0, bd = Infinity
    pts.forEach((p, i) => { const d = Math.abs(X(p.x) - x); if (d < bd) { bd = d; bi = i } })
    setHover(bi)
  }
  const hp = hover != null ? pts[hover] : null
  return (
    <div className="dsh-hs-cv" ref={box} role="img" aria-label={t('tr2.h.curveAria')} onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
      {w > 0 && (
        <svg width={w} height={h} aria-hidden="true">
          {dd && <rect className="dsh-cv-dd" x={X(pts[dd.a].x)} y={padT} width={Math.max(2, X(pts[dd.b].x) - X(pts[dd.a].x))} height={ih}><title>{t('tr2.h.dd', { v: fmtMoney(-dd.v, true) })}</title></rect>}
          {ticks.map((v) => (
            <g key={v}>
              <line className={cls('dsh-cv-g', v === 0 && 'dsh-z')} x1={padL} x2={padL + iw} y1={Y(v)} y2={Y(v)} />
              <text className="dsh-cv-a" x={w - 4} y={Y(v) + 4} textAnchor="end">{short(v)}</text>
            </g>
          ))}
          {xt.map((ms, i) => <text key={i} className="dsh-cv-a" x={X(ms)} y={h - 6} textAnchor={i === 0 ? 'start' : i === xt.length - 1 ? 'end' : 'middle'}>{md(ms)}</text>)}
          <path className="dsh-cv-f" d={area} />
          <path className="dsh-cv-l" d={line} />
          {hp && <line className="dsh-cv-x" x1={X(hp.x)} x2={X(hp.x)} y1={padT} y2={padT + ih} />}
          {hp && <circle className="dsh-cv-d" cx={X(hp.x)} cy={Y(hp.y)} r={4.5} />}
          {!hp && <circle className="dsh-cv-d" cx={X(pts[pts.length - 1].x)} cy={Y(pts[pts.length - 1].y)} r={4} />}
        </svg>
      )}
      {hp && hp.row && (
        <div className="dsh-cv-tip num" style={{ left: Math.min(Math.max(8, X(hp.x) - 80), Math.max(8, w - 176)) } as CSSProperties}>
          <i>{fmtDay.format(new Date(hp.x))}</i>
          <b className={toneOf(hp.y)}>{fmtMoney(hp.y, true)}</b>
          <i>{displaySymbol(hp.row.symbol)} <span className={toneOf(hp.row.net)}>{fmtMoney(hp.row.net, true)}</span></i>
        </div>
      )}
    </div>
  )
}

/* ───────── 每一笔 / one trade ───────── */

function TradeRow({ r, open, onToggle, onShare }: { r: PositionRow; open: boolean; onToggle: () => void; onShare?: (r: PositionRow) => void }) {
  const { t } = useTranslation()
  const d = Math.max(decimals(r.openPrice), decimals(r.closePrice))
  const buy = r.side === 'BUY'
  const o = msOf(r.openTime), c = msOf(r.closeTime)
  const hm = (ms: number) => (Number.isFinite(ms) ? new Date(ms).toTimeString().slice(0, 5) : EMPTY)
  // 照 MT5 历史：年.月.日 时:分:秒 / MT5 history style: YYYY.MM.DD HH:MM:SS
  const full = (ms: number) => {
    if (!Number.isFinite(ms)) return EMPTY
    const x = new Date(ms), p = (n: number) => String(n).padStart(2, '0')
    return `${x.getFullYear()}.${p(x.getMonth() + 1)}.${p(x.getDate())} ${x.toTimeString().slice(0, 8)}`
  }
  const held = Number.isFinite(o) && Number.isFinite(c) && c > o ? fmtDurationText(t, (c - o) / 1000) : null
  const risk = r.openPrice != null && r.sl != null && r.sl !== r.openPrice ? Math.abs(r.openPrice - r.sl) : null
  const rr = risk && r.openPrice != null && r.closePrice != null ? ((r.closePrice - r.openPrice) * (buy ? 1 : -1)) / risk : null
  const reason = r.reason ? t(`orders.closed.reason.${r.reason}`, { defaultValue: r.reason }) : null
  return (
    <li className={cls('dsh-hx', open && 'dsh-is-open')}>
      <button className="dsh-hx-b" type="button" aria-expanded={open} aria-label={t('tr2.h.rowAria', { sym: displaySymbol(r.symbol) })} onClick={onToggle}>
        <SymbolLogo symbol={r.symbol} size={32} />
        <span className="dsh-hx-id">
          <b>{displaySymbol(r.symbol)}<span className={cls('dsh-hx-sd', buy ? 'dsh-up' : 'dsh-down')}>{buy ? t('common.buy') : t('common.sell')}</span><span className="num">{fmtLots(r.volume)}</span></b>
          <small>{r.comment || `#${r.positionTicket}`}</small>
        </span>
        <span className="dsh-hx-px num">
          <b>{px(r.openPrice, d)}<Ic n="right" />{px(r.closePrice, d)}</b>
          <small><span className="dsh-hx-hm">{hm(o)} – {hm(c)}{held ? ' · ' : ''}</span>{held}</small>
        </span>
        <span className="dsh-hx-r">{reason && <span className="dsh-hx-tag">{reason}</span>}</span>
        {/* 原来这里是一根按盈亏长短的横条，2026-12-20 按用户要求换成 MT5 那样的开仓 / 平仓完整时间
            Used to be a P&L-length bar; now the full open / close times as in MT5 */}
        <span className="dsh-hx-tm num">
          <span><i>{t('tr2.h.openAt')}</i>{full(o)}</span>
          <span><i>{t('tr2.h.closeAt')}</i>{full(c)}</span>
        </span>
        <span className="dsh-hx-pl num"><b className={toneOf(r.net)}>{fmtMoney(r.net, true)}</b>{rr != null && <small>{(rr > 0 ? '+' : rr < 0 ? '−' : '') + Math.abs(rr).toFixed(2)}R</small>}</span>
        <Ic n="chevd" />
      </button>
      {open && <TradeMore r={r} d={d} o={o} c={c} rr={rr} reason={reason} onShare={onShare} />}
    </li>
  )
}

/* 展开那一笔（样稿 .hx）：左边这笔单在 K 线上（开仓 / 平仓 / 止损 / 止盈，开仓到平仓按盈亏染色）和路上最多浮盈 / 浮亏，
   右边 MT5 的明细、分批平仓、单号、分享、在图表中打开。
   The expanded trade (sample .hx): the trade on candles with the best / worst excursion on the left, MT5 detail,
   legs, ticket, share and "open in chart" on the right. */
function TradeMore({ r, d, o, c, rr, reason, onShare }: { r: PositionRow; d: number; o: number; c: number; rr: number | null; reason: string | null; onShare?: (r: PositionRow) => void }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const buy = r.side === 'BUY'
  const when = (ms: number) => (Number.isFinite(ms) ? new Date(ms).toLocaleString(LOCALE_TAG[currentLang()], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : EMPTY)
  const trade = useMemo<KTrade | null>(() => (r.openPrice != null && Number.isFinite(o) && Number.isFinite(c)
    ? { side: r.side, openMs: o, closeMs: c, open: r.openPrice, close: r.closePrice, sl: r.sl, tp: r.tp, win: r.net >= 0, exitsMs: r.legs.map((l) => msOf(l.closedAt)).filter((x) => Number.isFinite(x)) }
    : null), [r, o, c])
  const tf = trade ? tradeTf(trade) : 'M15'
  const [bars, setBars] = useState<Candle[] | null>(null)
  // 路上最多浮盈 / 浮亏：开仓到平仓之间的最高、最低价；有止损按 R 写，没有按价差写
  // Best / worst excursion between entry and exit, in R when there's a stop, else in price
  const ex = useMemo(() => {
    if (!trade || !bars?.length) return null
    const a = trade.openMs / 1000, b = trade.closeMs / 1000
    const bs = bars.length > 1 ? bars[1].t - bars[0].t : 60
    const win = bars.filter((x) => x.t <= b && x.t + bs > a)
    if (!win.length) return null
    const hi = Math.max(...win.map((x) => x.h)), lo = Math.min(...win.map((x) => x.l))
    const fav = Math.max(0, buy ? hi - trade.open : trade.open - lo), adv = Math.max(0, buy ? trade.open - lo : hi - trade.open)
    const risk = trade.sl != null && trade.sl !== trade.open ? Math.abs(trade.open - trade.sl) : null
    return { fav, adv, risk }
  }, [trade, bars, buy])
  const fmtEx = (v: number, risk: number | null) => (risk ? `${(v / risk).toFixed(2)}R` : px(v, d))
  const gaveBack = ex && ex.risk && rr != null && r.net > 0 ? ex.fav / ex.risk - rr : null
  const focus = () => {
    const f = focusFromRef({ symbol: r.symbol, side: r.side, openAt: r.openTime ?? '', closeAt: r.closeTime ?? '', openPrice: r.openPrice, closePrice: r.closePrice, profit: r.net })
    navigate('/charts', f ? { state: { focusTrade: f } } : undefined)
  }
  const row = (k: string, v: ReactNode, cl?: string) => <div><dt>{k}</dt><dd className={cl}>{v}</dd></div>
  return (
    <div className="dsh-hx-more">
      <div className="dsh-hx-l">
        {trade ? (
          <SigKChart className="dsh-hx-k" symbol={baseSymbol(r.symbol)} tf={tf} levels={null} trade={trade} digits={d} onLegend={() => {}} onBars={setBars} />
        ) : <div className="dsh-hx-k dsh-hx-nok"><p className="dsh-tp-none">{t('orders.closed.legacy')}</p></div>}
        {ex && (
          <p className="dsh-hx-m num">
            <span>{t('tr2.h2.mfe')} <b className="dsh-is-up">+{fmtEx(ex.fav, ex.risk)}</b></span>
            <span>{t('tr2.h2.mae')} <b className="dsh-is-down">−{fmtEx(ex.adv, ex.risk)}</b></span>
            {gaveBack != null && gaveBack > 0.5 && <span>{t('tr2.h2.gaveBack')} <b>{gaveBack.toFixed(2)}R</b></span>}
          </p>
        )}
      </div>
      <div className="dsh-hx-rr">
        <dl className="dsh-hx-dl num">
          {row(t('orders.closed.openTime'), r.openTime ? when(o) : EMPTY)}
          {row(t('orders.closed.closeTime'), r.closeTime ? when(c) : EMPTY)}
          {row(t('orders.closed.openPrice'), px(r.openPrice, d))}
          {row(t('orders.closed.closePrice'), px(r.closePrice, d))}
          {row(t('orders.closed.sl'), r.sl == null ? t('tr2.h2.noSl') : px(r.sl, d))}
          {row(t('orders.closed.tp'), px(r.tp, d))}
          {row(t('orders.closed.gross'), fmtMoney(r.gross, true), toneOf(r.gross))}
          {row(t('orders.closed.commission'), fmtMoney(r.commission))}
          {row(t('orders.closed.swap'), fmtMoney(r.swap, true))}
          {row(t('orders.closed.net'), <b className={toneOf(r.net)}>{fmtMoney(r.net, true)}</b>)}
          {reason && row(t('orders.closed.reasonLabel'), reason)}
          {r.comment && row(t('orders.closed.comment'), r.comment)}
        </dl>
        {r.legs.length > 1 && (
          <div className="dsh-hx-legs num">
            <p>{t('orders.closed.legs', { n: r.legs.length })}</p>
            {r.legs.map((l: ClosedTrade) => (
              <span key={l.id}>
                <i>{when(msOf(l.closedAt))}</i>
                <span>{fmtLots(l.closeVolume)} {t('positions.lots')} @ {px(l.closePrice, d)}</span>
                <b className={toneOf(l.profit)}>{fmtMoney(l.profit, true)}</b>
              </span>
            ))}
          </div>
        )}
        {!r.detailed && <small className="dsh-hx-lg">{t('orders.closed.legacy')}</small>}
        <div className="dsh-hx-act">
          <span className="num">{t('tr2.h2.ticket', { n: r.positionTicket })}</span>
          {onShare && <button className="dsh-tbtn dsh-sm" type="button" aria-haspopup="dialog" onClick={() => onShare(r)}>{t('share.button')}</button>}
          <button className="dsh-tbtn dsh-sm" type="button" onClick={focus}>{t('tr2.h2.openChart')}</button>
        </div>
      </div>
    </div>
  )
}

/* ───────── 整个历史页签 ───────── */

export default function History2({ trades, hasMore, loadingMore, onLoadMore, onShare, monthButton, resetKey }: {
  trades: ClosedTrade[] | null
  hasMore: boolean
  loadingMore: boolean
  onLoadMore: () => void
  onShare?: (row: PositionRow) => void
  monthButton: ReactNode
  resetKey: string | null
}) {
  const { t } = useTranslation()
  const [range, setRange] = useState<Range | 'custom'>(30)
  const [span, setSpan] = useState<Span | null>(null)
  const [sym, setSym] = useState<string | null>(null)
  const [res, setRes] = useState<Result>('all')
  const [open, setOpen] = useState<string | null>(null)
  const [limit, setLimit] = useState(PAGE_ROWS)
  const [pages, setPages] = useState(0)
  useEffect(() => { setSym(null); setOpen(null); setPages(0) }, [resetKey])
  useEffect(() => { setLimit(PAGE_ROWS) }, [range, span, sym, res, resetKey])

  const now = Date.now()
  const custom = range === 'custom' && span ? span : null
  const from = custom ? dayMs(custom.from) : startOfDay(now - ((range === 'custom' ? 30 : range) - 1) * DAY)
  // 自定义的结束日算到那天 23:59:59，但不超过现在 / a custom end runs to that day's end, capped at now
  const to = custom ? Math.min(now, dayMs(custom.to) + DAY - 1) : now
  const oldest = trades && trades.length ? Math.min(...trades.map((x) => msOf(x.closedAt)).filter(Number.isFinite)) : Infinity
  const covered = !!trades && (!hasMore || oldest < from)
  // 这段时间还没拿全就往前翻一页 / fetch an older page until the range is covered
  useEffect(() => {
    // 自定义能往前翻得更远 / a custom period may reach further back
    if (!trades || covered || loadingMore || pages >= (custom ? MAX_PAGES * 5 : MAX_PAGES)) return
    setPages((n) => n + 1)
    onLoadMore()
  }, [trades, covered, loadingMore, pages, onLoadMore, custom])

  const rows = useMemo(() => (trades ? groupPositions(trades) : [])
    .filter((r) => { const c = msOf(r.closeTime); return c >= from && c <= to })
    .sort((a, b) => msOf(a.closeTime) - msOf(b.closeTime)), [trades, from, to])

  const stats = useMemo(() => {
    const wins = rows.filter((r) => r.net > 0), losses = rows.filter((r) => r.net < 0)
    const sum = (xs: PositionRow[]) => xs.reduce((s, r) => s + r.net, 0)
    const avgW = wins.length ? sum(wins) / wins.length : null
    const avgL = losses.length ? sum(losses) / losses.length : null
    const holds = rows.map((r) => (msOf(r.closeTime) - msOf(r.openTime)) / 1000).filter((s) => Number.isFinite(s) && s > 0)
    return {
      net: sum(rows), n: rows.length, w: wins.length, l: losses.length,
      wr: rows.length ? (wins.length / rows.length) * 100 : null,
      pf: avgW != null && avgL != null && avgL !== 0 ? avgW / Math.abs(avgL) : null,
      avgW, avgL, med: median(holds),
    }
  }, [rows])

  const bySym = useMemo(() => {
    const m = new Map<string, { sym: string; net: number; n: number; w: number }>()
    for (const r of rows) {
      const k = displaySymbol(r.symbol)
      const e = m.get(k) ?? { sym: r.symbol, net: 0, n: 0, w: 0 }
      e.net += r.net; e.n += 1; if (r.net > 0) e.w += 1
      m.set(k, e)
    }
    return [...m.values()].sort((a, b) => b.net - a.net)
  }, [rows])
  const maxW = Math.max(0, ...bySym.map((s) => s.net)), maxL = Math.max(0, ...bySym.map((s) => -s.net))
  const z = maxW + maxL > 0 ? maxL / (maxW + maxL) : 0.5

  const list = rows.filter((r) => (!sym || displaySymbol(r.symbol) === sym) && (res === 'all' || (res === 'win' ? r.net > 0 : r.net < 0))).reverse()
  const shown = list.slice(0, limit)
  const groups = useMemo(() => {
    const g: { day: number; rows: PositionRow[] }[] = []
    for (const r of shown) {
      const d = startOfDay(msOf(r.closeTime))
      if (g.length && g[g.length - 1].day === d) g[g.length - 1].rows.push(r)
      else g.push({ day: d, rows: [r] })
    }
    return g
  }, [shown])
  const today = startOfDay(now)
  const fmtDayHead = new Intl.DateTimeFormat(LOCALE_TAG[currentLang()], { month: 'short', day: 'numeric', weekday: 'short' })
  const dayName = (d: number) => (d === today ? t('tr2.h.today') : d === today - DAY ? t('tr2.h.yesterday') : fmtDayHead.format(new Date(d)))

  const toolsEl = typeof document !== 'undefined' ? document.getElementById('dsh-tp-tools') : null
  const tools = (
    <>
      <div className="dsh-sgm" role="group" aria-label={t('tr2.h.rangeAria')}>
        {RANGES.map((n) => <button key={n} type="button" aria-pressed={range === n} onClick={() => setRange(n)}>{t('tr2.h.days', { n })}</button>)}
        <CustomRange value={span} active={!!custom} onApply={(s) => { setSpan(s); setRange('custom') }} />
      </div>
      {monthButton}
    </>
  )

  if (!trades) {
    return (
      <>
        {toolsEl && createPortal(tools, toolsEl)}
        <div className="dsh-hs-top" aria-busy="true">
          <div className="dsh-tile dsh-hs-sum"><span className="skeleton" style={{ display: 'block', width: '30%', height: 28 }} /></div>
          <div className="dsh-tile dsh-hs-sym"><span className="skeleton" style={{ display: 'block', width: '50%', height: 18 }} /></div>
        </div>
      </>
    )
  }

  return (
    <section className="dsh-tp-hist">
      {toolsEl && createPortal(tools, toolsEl)}
      {rows.length === 0 ? (
        <div className="dsh-tile dsh-tp-empty">
          <span className="dsh-tp-eic" aria-hidden="true"><Ic n="cal" /></span>
          <p>{covered ? t('tr2.h.empty') : t('tr2.h.loadingOlder')}</p>
          {covered && <small>{t('tr2.h.emptyHint')}</small>}
        </div>
      ) : (
        <>
          <div className="dsh-hs-top">
            <article className="dsh-tile dsh-hs-sum">
              <div className="dsh-hs-h">
                <div>
                  <p className="dsh-eyebrow">{custom ? t('tr2.h.netSpan', { a: custom.from.replace(/-/g, '.'), b: custom.to.replace(/-/g, '.') }) : t('tr2.h.net', { n: range })}</p>
                  <p className={cls('dsh-hs-big num', toneOf(stats.net))}>{fmtMoney(stats.net, true)}</p>
                </div>
                <p className="dsh-hs-wl num">
                  <span><i className="dsh-k dsh-up" />{t('tr2.h.wins')} <b>{stats.w}</b></span>
                  <span><i className="dsh-k dsh-down" />{t('tr2.h.losses')} <b>{stats.l}</b></span>
                  <span>{t('tr2.h.total', { n: stats.n })}</span>
                </p>
              </div>
              <Curve rows={rows} from={from} to={to} />
              <dl className="dsh-hs-st num">
                <div><dt>{t('tr2.h.winRate')}</dt><dd>{stats.wr == null ? EMPTY : `${Math.round(stats.wr)}%`}</dd></div>
                <div><dt>{t('tr2.h.pf')}</dt><dd>{stats.pf == null ? EMPTY : stats.pf.toFixed(2)}</dd></div>
                <div><dt>{t('tr2.h.avgWin')}</dt><dd>{fmtMoney(stats.avgW)}</dd></div>
                <div><dt>{t('tr2.h.avgLoss')}</dt><dd>{fmtMoney(stats.avgL == null ? null : Math.abs(stats.avgL))}</dd></div>
                <div><dt>{t('tr2.h.medHold')}</dt><dd>{stats.med == null ? EMPTY : fmtDurationText(t, stats.med)}</dd></div>
              </dl>
              {!covered && <p className="dsh-hs-note">{t('tr2.h.loadingOlder')}</p>}
            </article>
            <article className="dsh-tile dsh-hs-sym">
              <header className="dsh-tile-h"><h2>{t('tr2.h.bySym')}</h2><span className="dsh-meta">{sym ? <button className="dsh-link" type="button" onClick={() => setSym(null)}>{t('tr2.h.clear')}</button> : t('tr2.h.symHint')}</span></header>
              <div className="dsh-dv" style={{ '--z': `${(z * 100).toFixed(2)}%` } as CSSProperties}>
                {bySym.map((s) => {
                  const k = displaySymbol(s.sym)
                  return (
                    <button key={k} type="button" className={cls('dsh-dv-r', sym && sym !== k && 'dsh-off')} aria-pressed={sym === k} onClick={() => setSym((x) => (x === k ? null : k))}>
                      <span className="dsh-dv-n"><SymbolLogo symbol={s.sym} size={26} /><b>{k}</b></span>
                      <span className="dsh-dv-b">
                        {s.net >= 0
                          ? <i className="dsh-w" style={{ width: `${maxW > 0 ? ((s.net / maxW) * (1 - z) * 100).toFixed(2) : 0}%` }} />
                          : <i className="dsh-l" style={{ width: `${maxL > 0 ? ((-s.net / maxL) * z * 100).toFixed(2) : 0}%` }} />}
                      </span>
                      <span className="dsh-dv-v num"><b className={toneOf(s.net)}>{fmtMoney(s.net, true)}</b><small>{t('tr2.h.symCount', { n: s.n, w: Math.round((s.w / s.n) * 100) })}</small></span>
                    </button>
                  )
                })}
              </div>
            </article>
          </div>

          <header className="dsh-tp-qh dsh-hs-lh">
            <h2>{t('tr2.h.each')}{sym && <span className="dsh-hs-only"> · {t('tr2.h.onlySym', { sym })}</span>}</h2>
            <div className="dsh-sgm" role="group" aria-label={t('tr2.h.each')}>
              {(['all', 'win', 'loss'] as Result[]).map((k) => (
                <button key={k} type="button" aria-pressed={res === k} onClick={() => setRes(k)}>{k === 'all' ? t('tr2.all') : k === 'win' ? t('tr2.h.wins') : t('tr2.h.losses')}</button>
              ))}
            </div>
          </header>
          {groups.map((g) => {
            const sum = g.rows.reduce((s, r) => s + r.net, 0)
            return (
              <section key={g.day} className="dsh-hs-day">
                <header className="dsh-hs-dh"><b>{dayName(g.day)}</b><span>{t('tr2.h.dayCount', { n: g.rows.length })}</span><b className={cls('num', toneOf(sum))}>{fmtMoney(sum, true)}</b></header>
                <ul>
                  {g.rows.map((r) => <TradeRow key={r.key} r={r} open={open === r.key} onToggle={() => setOpen((x) => (x === r.key ? null : r.key))} onShare={onShare} />)}
                </ul>
              </section>
            )
          })}
          {list.length > limit && (
            <button className="dsh-tbtn dsh-hs-more" type="button" onClick={() => setLimit((n) => n + PAGE_ROWS)}>{t('tr2.h.more', { n: Math.min(PAGE_ROWS, list.length - limit) })}</button>
          )}
        </>
      )}
    </section>
  )
}
