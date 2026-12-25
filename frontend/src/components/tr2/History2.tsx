// 2.0 交易页「历史」（样稿 03 页面样稿/交易.html 的历史页签）：
//   左上：这段时间（7 / 30 / 90 天）的净盈亏、累计曲线（最大回撤那一段标红）和六个统计；
//   右上：各品种盈亏，左亏右赚，点一个只看它；
//   下面：每一笔，按平仓那天分组，点开看 MT5 的完整字段、分批平仓的每一腿和分享。
// 数据还是页面原来那份（utils/hooks/useClosedTrades，按账号分页），不够覆盖这段时间就自动往前翻。
//
// 2.0 trade page "History": net P/L for 7 / 30 / 90 days with a running curve (max drawdown shaded) and six
// stats, P/L by symbol (click to filter), and every trade grouped by close day with MT5 detail, legs and share.
// Same data as before (utils/hooks/useClosedTrades, paged per account); older pages load until the range is covered.
import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import type { Candle, ClosedTrade } from '../../api/types'
import { baseSymbol, displaySymbol, fmtLots, parseTime } from '../../api/utils'
import { LOCALE_TAG, currentLang } from '../../i18n'
import { EMPTY } from '../../utils/format'
import { groupPositions, type PositionRow } from './ClosedTradesList'
import SymbolLogo from '../charts/pro/SymbolLogo'
import { fmtMoney, toneOf } from '../dash2/data'
import Ic from '../dash2/Ic'
import { focusFromRef } from '../charts/trade/focusTrade'
import SigKChart, { tradeTf, type KTrade } from '../sig2/SigKChart'
import { fmtDurationText } from '../winrate/shared'
import DateRange, { isoOf } from './DateRange'
import MsPick, { MsChip, MsTagButton, NONE } from '../ms2/MsPick'
import MsReport from '../ms2/MsReport'
import { msGet, msIsManual, msTagOf, useManualStrategies } from '../../utils/manualStrategies'

const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')
const DAY = 86400000
type Result = 'all' | 'win' | 'loss'
const PAGE_ROWS = 40

const msOf = (s: string | null | undefined) => parseTime(s ?? null)?.getTime() ?? NaN
const startOfDay = (ms: number) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() }

const decimals = (v: number | null) => { if (v == null) return 2; const s = String(v); const i = s.indexOf('.'); return i < 0 ? 0 : Math.min(5, s.length - i - 1) }
const px = (v: number | null, d: number) => (v == null ? EMPTY : v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }))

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
    // 年份单独一段：手机上藏起来，开仓 → 平仓才放得进一行 / the year is its own span so phones can hide it
    // 日期 + 时刻整段从左往右（阿拉伯语里不然会排成「时刻 日期」）/ date + time as one LTR run (Arabic would otherwise show time before date)
    return <bdi dir="ltr"><span className="dsh-hx-y">{x.getFullYear()}.</span>{`${p(x.getMonth() + 1)}.${p(x.getDate())} ${x.toTimeString().slice(0, 8)}`}</bdi>
  }
  const held = Number.isFinite(o) && Number.isFinite(c) && c > o ? fmtDurationText(t, (c - o) / 1000) : null
  const risk = r.openPrice != null && r.sl != null && r.sl !== r.openPrice ? Math.abs(r.openPrice - r.sl) : null
  const rr = risk && r.openPrice != null && r.closePrice != null ? ((r.closePrice - r.openPrice) * (buy ? 1 : -1)) / risk : null
  const reason = r.reason ? t(`orders.closed.reason.${r.reason}`, { defaultValue: r.reason }) : null
  const msTag = msTagOf(useManualStrategies(), r.legs[0]?.mt5Login, r.positionTicket)
  return (
    <li className={cls('dsh-hx', open && 'dsh-is-open', msTag && 'dsh-has-ms')}>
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
        <span className="dsh-hx-r">{msTag && <MsChip s={msTag} />}{reason && <span className="dsh-hx-tag">{reason}</span>}</span>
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
  const msOff = useManualStrategies().off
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
  const replay = () => {
    const f = focusFromRef({ symbol: r.symbol, side: r.side, openAt: r.openTime ?? '', closeAt: r.closeTime ?? '', openPrice: r.openPrice, closePrice: r.closePrice, profit: r.net, sl: r.sl, tp: r.tp, volume: r.volume })
    navigate('/charts', f ? { state: { focusTrade: { ...f, autoReplay: true } } } : undefined)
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
          {/* 12-21：成交单号（1.0 每条腿都有）。只有一条腿时写在这里，多条腿时写在下面每一行 / the deal ticket (v1 had it per leg) */}
          {r.legs.length === 1 && r.legs[0].dealTicket ? row(t('orders.closed.deal'), `#${r.legs[0].dealTicket}`) : null}
          {r.comment && row(t('orders.closed.comment'), r.comment)}
          {r.legs[0]?.mt5Login && !msOff && row(t('ms2.tkLabel'), <MsTagButton login={r.legs[0].mt5Login} ticket={r.positionTicket} symbol={r.symbol} className="dsh-hx-ms" />)}
        </dl>
        {r.legs.length > 1 && (
          <div className="dsh-hx-legs num">
            <p>{t('orders.closed.legs', { n: r.legs.length })}</p>
            {r.legs.map((l: ClosedTrade) => (
              <span key={l.id}>
                <i>{when(msOf(l.closedAt))}</i>
                {l.dealTicket ? <i className="dsh-hx-deal">{t('orders.closed.deal')} #{l.dealTicket}</i> : null}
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
          {r.openPrice != null && (
            <button className="dsh-tbtn dsh-sm dsh-hx-replay" type="button" onClick={replay} title={String(t('charts.focus.replayHint'))}>
              <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 5v14l12-7z" /></svg>
              {t('charts.focus.replay')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

/* ───────── 整个历史页签 ───────── */

export default function History2({ trades, hasMore, loadingMore, onLoadMore, onShare, monthButton, resetKey, error = false, moreFailed = false, onRetry }: {
  trades: ClosedTrade[] | null
  hasMore: boolean
  loadingMore: boolean
  /** manual = 用户点了按钮；上次失败后只有 manual 会重试 / manual = a button press; only that retries after a failure */
  onLoadMore: (manual?: boolean) => void
  /** 最新一页没取到 / the newest page failed to load */
  error?: boolean
  /** 上次取更早的记录失败了 / the last older-page fetch failed */
  moreFailed?: boolean
  onRetry?: () => void
  onShare?: (row: PositionRow) => void
  monthButton: ReactNode
  resetKey: string | null
}) {
  const { t } = useTranslation()
  const [res, setRes] = useState<Result>('all')
  const [open, setOpen] = useState<string | null>(null)
  const [limit, setLimit] = useState(PAGE_ROWS)
  // 平仓日期区间（本地日期，起止两天都算；空 = 不限），照「日志」的起止日期 / close-date range, local days, both ends inclusive
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  // 手动策略筛选：'' 全部 / 策略 id / 'none' 没贴策略的手动单。从策略页「看完整成绩」「去补标」跳来时带着 state.ms。
  // Manual strategy filter: '' all / an id / 'none' (untagged manual trades); seeded by state.ms from the strategies page.
  const jumpMs = (useLocation().state as { ms?: string } | null)?.ms ?? ''
  const [msF, setMsF] = useState(jumpMs)
  const ms = useManualStrategies()
  const msFS = msF && msF !== NONE ? msGet(msF) : null
  useEffect(() => { if (msF && msF !== NONE && ms.loaded && !msFS) setMsF('') }, [msF, ms.loaded, msFS])
  useEffect(() => { setOpen(null) }, [resetKey])
  useEffect(() => { setLimit(PAGE_ROWS) }, [res, resetKey, from, to, msF])

  const now = Date.now()
  // 12-21：拿掉了时间段、净盈亏曲线和品种盈亏，这里列出已经拿到的全部平仓，新的在上；
  // 显示完了还有更早的就再翻一页 / every closed trade fetched so far, newest first; older pages load on demand
  const all = useMemo(() => (trades ? groupPositions(trades) : []), [trades])
  const list = useMemo(() => all
    .filter((r) => { if (!from && !to) return true; const d = isoOf(new Date(msOf(r.closeTime))); return (!from || d >= from) && (!to || d <= to) })
    .filter((r) => res === 'all' || (res === 'win' ? r.net > 0 : r.net < 0))
    .filter((r) => {
      if (!msF) return true
      const tag = msTagOf(ms, r.legs[0]?.mt5Login, r.positionTicket)
      return msF === NONE ? !tag && msIsManual(ms, r.legs[0]?.mt5Login, r.positionTicket) : tag?.id === msF
    })
    .sort((x, y) => msOf(y.closeTime) - msOf(x.closeTime)), [all, res, from, to, msF, ms])
  // 选了起始日期、已拿到的最早一笔还没早过它：自动往前翻页，直到盖住这段时间（失败了不会原地打转，见 useClosedTrades）
  // With a start date set, keep loading older pages until the loaded history reaches it.
  const oldest = useMemo(() => all.reduce((m, r) => Math.min(m, msOf(r.closeTime)), Infinity), [all])
  const needOlder = !!from && hasMore && !(oldest < new Date(from + 'T00:00:00').getTime())
  useEffect(() => { if (needOlder && !loadingMore) onLoadMore() }, [needOlder, loadingMore, onLoadMore])
  const dated = !!from || !!to
  const filtered = dated || !!msF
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
  const more = () => {
    if (list.length > limit) setLimit((n) => n + PAGE_ROWS)
    // 用户点的：带 manual，上次失败过也会重试（v1 ClosedTradesList 同样传 true）
    // A press passes manual so it retries after a failure, as v1 did.
    else if (hasMore && !loadingMore) { setLimit((n) => n + PAGE_ROWS); onLoadMore(true) }
  }

  // 页签条右边的工具位：等页面画好再取（渲染时取，第一次进页签常常还没有这个节点，筛选按钮就不出来）
  // The tools slot beside the tabs: read it after commit (during render it often doesn't exist yet on first entry)
  const [toolsEl, setToolsEl] = useState<HTMLElement | null>(null)
  useEffect(() => { setToolsEl(document.getElementById('dsh-tp-tools')) }, [])
  // 12-21：筛选都放在页签那一行的右边（起止日期 · 清除 · 全部 / 盈利 / 亏损 · 月度成绩单），不再单独占一行标题
  // All filters sit on the tab row (dates · clear · all / wins / losses · monthly card); no separate heading row.
  useEffect(() => {
    if (!toolsEl) return
    toolsEl.classList.add('dsh-is-hist')
    return () => toolsEl.classList.remove('dsh-is-hist')
  }, [toolsEl])
  const tools = (
    <>
      {trades && trades.length > 0 && (
        <>
          <DateRange from={from} to={to} onFrom={setFrom} onTo={setTo} fromLabel={t('tr2.h.from')} toLabel={t('tr2.h.to')} />
          {dated && <button type="button" className="dsh-tbtn dsh-sm" onClick={() => { setFrom(''); setTo('') }}>{t('orders.clearDateFilter')}</button>}
          <div className="dsh-sgm" role="group" aria-label={t('tr2.h.each')}>
            {(['all', 'win', 'loss'] as Result[]).map((k) => (
              <button key={k} type="button" aria-pressed={res === k} onClick={() => setRes(k)}>{k === 'all' ? t('tr2.all') : k === 'win' ? t('tr2.h.wins') : t('tr2.h.losses')}</button>
            ))}
          </div>
          {/* 手动策略筛选，有手动策略就一直在（样稿 .ms-hf）；选上了标签和 × 并成一颗胶囊 / always there once the user has manual strategies */}
          {ms.items.length > 0 && (
            <span className={cls('dsh-ms-hf', msF && 'dsh-is-on')}>
              <MsPick mode="filter" value={msF} onChange={setMsF} className="dsh-ms-hf-b" label={t('ms2.filterTitle')}>
                {msF === NONE ? <MsChip s={null} empty={t('ms2.untaggedShort')} /> : msFS ? <MsChip s={msFS} /> : <><Ic n="layers" />{t('ms2.filterBtn')}</>}
              </MsPick>
              {msF && <button type="button" className="dsh-ms-hx" onClick={() => setMsF('')} aria-label={t('ms2.clearFilter')}><Ic n="x" /></button>}
            </span>
          )}
        </>
      )}
      {monthButton && <span className="dsh-hs-mb">{monthButton}</span>}
    </>
  )

  if (!trades) {
    return (
      <>
        {toolsEl && createPortal(tools, toolsEl)}
        <div className="dsh-tile dsh-tp-empty" aria-busy="true"><span className="skeleton" style={{ display: 'block', width: '40%', height: 18 }} /></div>
      </>
    )
  }

  return (
    <section className="dsh-tp-hist">
      {toolsEl && createPortal(tools, toolsEl)}
      {all.length === 0 && error ? (
        // 取失败 ≠ 没有记录：说清楚并给重试 / a failed load is not "no trades": say so and offer a retry
        <div className="dsh-tile dsh-tp-empty" role="alert">
          <span className="dsh-tp-eic" aria-hidden="true"><Ic n="cal" /></span>
          <p>{t('tr2.h.loadErr')}</p>
          <small>{t('tr2.h.loadErrHint')}</small>
          {onRetry && <button className="dsh-tbtn" type="button" onClick={onRetry}>{t('common.retry')}</button>}
        </div>
      ) : all.length === 0 ? (
        <div className="dsh-tile dsh-tp-empty">
          <span className="dsh-tp-eic" aria-hidden="true"><Ic n="cal" /></span>
          <p>{t('tr2.h.emptyAll')}</p>
          <small>{t('tr2.h.emptyAllHint')}</small>
        </div>
      ) : (
        <>
          {ms.items.length > 0 && <MsReport rows={all} hasMore={hasMore} loadingMore={loadingMore} onLoadMore={onLoadMore} resetKey={resetKey}
            onFilter={(id) => { setMsF(id); setRes('all'); setFrom(''); setTo('') }} />}
          {filtered && list.length === 0 && (
            (needOlder && !moreFailed) || loadingMore
              ? <p className="dsh-hs-wait">{t('tr2.h.loadingOlder')}</p>
              : (
                <div className="dsh-tile dsh-tp-empty">
                  <span className="dsh-tp-eic" aria-hidden="true"><Ic n="cal" /></span>
                  <p>{t('tr2.h.empty')}</p>
                  <small>{dated ? t('tr2.dp.emptyHint') : t('ms2.emptyHint')}</small>
                </div>
              )
          )}
          {groups.map((g) => {
            const sum = g.rows.reduce((acc, r) => acc + r.net, 0)
            return (
              <section key={g.day} className="dsh-hs-day" style={{ '--n': g.rows.length } as CSSProperties}>
                <header className="dsh-hs-dh"><b>{dayName(g.day)}</b><span>{t('tr2.h.dayCount', { n: g.rows.length })}</span><b className={cls('num', toneOf(sum))}>{fmtMoney(sum, true)}</b></header>
                <ul>
                  {g.rows.map((r) => <TradeRow key={r.key} r={r} open={open === r.key} onToggle={() => setOpen((x) => (x === r.key ? null : r.key))} onShare={onShare} />)}
                </ul>
              </section>
            )
          })}
          {(list.length > limit || hasMore) && (
            <button className="dsh-tbtn dsh-hs-more" type="button" disabled={loadingMore} onClick={more}>
              {loadingMore ? t('tr2.h.loadingOlder') : list.length > limit ? t('tr2.h.more', { n: Math.min(PAGE_ROWS, list.length - limit) }) : moreFailed ? t('tr2.h.olderRetry') : t('tr2.h.older')}
            </button>
          )}
          {moreFailed && !loadingMore && list.length <= limit && <p className="dsh-hs-wait" role="status">{t('tr2.h.olderErr')}</p>}
        </>
      )}
    </section>
  )
}
