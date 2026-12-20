// 2.0 游客预览的面板（样稿 03 页面样稿/首页预览.html）：就是仪表盘那一套——焦点品种（走势 · 方向共振 · 可执行信号，
// 主卡品种名点开选自选品种）、时段胜率、今日财经——只是信号价位锁着，再加一张「最近结算的信号」占一整行。
// 2026-12-20 跟着登录后的仪表盘拿掉了主卡上面那排品种小牌和「你的交易表现」。
// 公开快照（guest/previewData，StaticLiveProvider 喂进来）里有的都用真的：报价、多周期趋势、多空情绪、活跃信号、
// 时段胜率、结算记录。游客拿不到的（走势历史、今日涨跌、技术面、基本面，以及没有数据时的今日财经和结算记录）
// 用样稿那套演示数据补满（GuestDemo.ts），卡上标「演示数据」；不调任何要登录的接口。
// 点任何操作都由 guest/gate.ts 在捕获阶段拦下来变成注册的门；切换焦点品种、时段胜率的两个选择属于「浏览」，放行。
//
// The 2.0 guest preview board: the dashboard with locked signal prices plus a full-width "recently settled
// signals" tile (the tile row above the card and the performance tile went with the dashboard's on 2026-12-20). Everything comes from the public snapshot; nothing calls a
// signed-in endpoint. What guests can't get (history, today's change, technicals, fundamentals, an empty calendar or
// results list) is filled from the sample's demo set (GuestDemo.ts) and tagged "Demo data" on the tile.
import { memo, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { AdminStrategyWinRate, Signal } from '../../api/types'
import { displaySymbol, parseTime } from '../../api/utils'
import { useGlobalQuote } from '../../store/live'
import SymbolLogo from '../charts/pro/SymbolLogo'
import { useHeroSymbols } from '../signals/SymbolTabs'
import { useBucketedNow, useFocusEntries } from '../signals/hooks'
import { fmtIssueClock, priceDecimals } from '../signals/SignalView'
import LockedPx from '../signals/LockedPx'
import FocusChart from '../dash2/FocusChart'
import { Ttl, TfStrip, WhyList, WhyRing, cls as dirCls, useFactors } from '../dash2/FocusHero'
import Ic, { DirIc } from '../dash2/Ic'
import { GrowBody, useGrow } from '../dash2/Grow'
import { ShellIc } from '../dash2/Shell'
import WinrateTile from '../dash2/WinrateTile'
import { fmtPct } from '../charts/useDayChange'
import { RANGES, digitsOf, fmtPrice, hourRateOf, type RangeKey } from '../dash2/data'
import GuestEcon from './GuestEcon'
import { DEMO_DONE, demoDayChange, demoSignal, demoFund, demoSenti, demoSeries, demoSpark, demoTech, demoTrend } from './GuestDemo'
import type { GuestPreviewPayload } from '../../guest/previewData'

const c = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')

// 「演示数据」小标签：这张卡（或这一行）里有演示的数 / the "Demo data" tag on a tile or row that shows demo numbers
export function DemoTag() {
  const { t } = useTranslation()
  return <span className="dsh-gs-demo">{t('msc2.guest.demo')}</span>
}

export const LockIc = () => (
  <svg className="dsh-i dsh-gs-lk" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <rect x="5.5" y="10.5" width="13" height="9.5" rx="2.6" /><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
  </svg>
)

function sparkPath(vals: number[], w: number, h: number): string {
  if (vals.length < 2) return ''
  let lo = Infinity, hi = -Infinity
  for (const v of vals) { if (v < lo) lo = v; if (v > hi) hi = v }
  const span = hi - lo || 1
  return vals.map((v, i) => `${i ? 'L' : 'M'}${(i / (vals.length - 1) * w).toFixed(1)} ${(2 + (h - 4) * (1 - (v - lo) / span)).toFixed(1)}`).join('')
}

/* ───────── 选品种 / symbol picker ───────── */

// 和登录后的仪表盘一样（dash2/QuoteRail.tsx 的 FocusPicker）：主卡左上角的品种名是一颗钮，点开是自选品种面板。
// 以前是主卡上面横着的一排小牌（2026-12-20 和仪表盘一起拿掉）。现价是真的；迷你走势和今日涨跌是演示的（终点对齐现价）。
// 切品种算「浏览」，钮和面板都带 data-guest-allow，不开注册的门（面板是挂在 body 上的，所以面板里也要带）。
//
// Same as the signed-in dashboard's FocusPicker: the symbol name on the main card opens the watchlist panel
// (it used to be a row of tiles above the card). Live price, demo sparkline / day change. Switching symbols is
// browsing, so both the button and the portalled panel carry data-guest-allow.
const PickRow = memo(function PickRow({ sym, on, onPick }: { sym: string; on: boolean; onPick: (s: string) => void }) {
  const { t } = useTranslation()
  const q = useGlobalQuote(sym)
  const px = q?.bid ?? null
  const vals = demoSpark(sym, px)
  const dc = demoDayChange(sym, px)
  const up = dc ? dc.pct >= 0 : true
  const name = t(`signals.symbolNames.${sym}`, { defaultValue: '' })
  return (
    <button className="dsh-pick-row" type="button" role="option" aria-selected={on} onClick={() => onPick(sym)}>
      <SymbolLogo symbol={sym} size={30} />
      <span className="dsh-chip-id"><b>{displaySymbol(sym)}</b>{name && <small>{name}</small>}</span>
      <svg className={`dsh-chip-spark ${up ? 'dsh-up' : 'dsh-down'}`} viewBox="0 0 72 30" preserveAspectRatio="none" aria-hidden="true">
        {vals.length > 1 && <path d={sparkPath(vals, 72, 30)} />}
      </svg>
      <span className="dsh-pick-q">
        <span className="dsh-chip-px num">{fmtPrice(px, digitsOf(q, 2))}</span>
        <span className={`dsh-chip-chg num ${dc ? (dc.pct > 0 ? 'dsh-is-up' : dc.pct < 0 ? 'dsh-is-down' : '') : ''}`}>{dc ? fmtPct(dc.pct) : '—'}</span>
      </span>
    </button>
  )
})

function GuestPicker({ symbol, symbols, onPick }: { symbol: string; symbols: string[]; onPick: (s: string) => void }) {
  const { t } = useTranslation()
  const pop = useGrow({ label: t('dash2.rail.title'), cls: 'v2-pp-lq', radius: 28, width: 380 })
  const name = t(`signals.symbolNames.${symbol}`, { defaultValue: '' })
  const list = symbols.includes(symbol) ? symbols : [symbol, ...symbols]
  return (
    <div className="dsh-fx-id" data-guest-allow>
      <button
        ref={pop.btn}
        type="button"
        className="dsh-fx-pick"
        onClick={pop.toggle}
        aria-haspopup="dialog"
        aria-expanded={pop.open}
        aria-label={t('dash2.rail.pick', { symbol: displaySymbol(symbol) })}
      >
        <SymbolLogo symbol={symbol} size={38} />
        <span className="dsh-fx-name"><b>{displaySymbol(symbol)}</b>{name && <small>{name}</small>}</span>
        <Ic n="chevd" className="dsh-fx-dn" />
      </button>
      <GrowBody g={pop}>
        <div className="v2-pp" data-guest-allow>
          <header className="v2-pp-head">
            <h2>{t('dash2.rail.title')}</h2>
            <button type="button" className="v2-pp-x" data-lq-live="" onClick={pop.close} aria-label={t('common.close')}><ShellIc n="x" /></button>
          </header>
          <div className="dsh-pick-list" role="listbox" aria-label={t('dash2.rail.label')}>
            {list.map((s) => (
              <PickRow key={s} sym={s} on={s === symbol} onPick={(v) => { onPick(v); pop.close() }} />
            ))}
          </div>
        </div>
      </GrowBody>
    </div>
  )
}

/* ───────── 走势 / chart ───────── */

function ChartTile({ symbol, symbols, onPick, onPrev, onNext }: { symbol: string; symbols: string[]; onPick: (s: string) => void; onPrev: () => void; onNext: () => void }) {
  const { t } = useTranslation()
  const q = useGlobalQuote(symbol)
  const digits = digitsOf(q, 2)
  const px = q?.bid ?? null
  const [range, setRange] = useState<RangeKey>('1D')
  const spread = q?.bid != null && q?.ask != null ? Math.round((q.ask - q.bid) * Math.pow(10, digits)) : null
  const fmt = useMemo(() => (v: number) => fmtPrice(v, digits), [digits])
  // 走势是演示的（样稿同一个随机游走，终点是真实现价）；今日涨跌跟着它 / demo walk ending at the live price
  const hasPx = px != null
  const series = useMemo(() => (hasPx ? demoSeries(symbol, range, px) : []), [symbol, range, hasPx]) // eslint-disable-line react-hooks/exhaustive-deps
  const dc = demoDayChange(symbol, px)
  const labels = useMemo(() => ({
    entry: t('dash2.sig.entry'), sl: t('dash2.sig.sl'), tp: t('dash2.sig.tp'), high: t('dash2.hero.high'), low: t('dash2.hero.low'),
  }), [t])
  return (
    <div className="dsh-tile dsh-hero-chart dsh-gs-chart">
      <GuestPicker symbol={symbol} symbols={symbols} onPick={onPick} />
      {/* 四档范围：只是换演示走势，算「浏览」，不开门 / range switch only swaps the demo walk: browsing, no gate */}
      <div className="dsh-seg" role="group" aria-label={t('dash2.hero.range')} data-guest-allow>
        {(Object.keys(RANGES) as RangeKey[]).map((r) => (
          <button key={r} type="button" aria-pressed={r === range} onClick={() => setRange(r)}>{r}</button>
        ))}
      </div>
      <div className="dsh-fx-step" data-guest-allow>
        <button className="dsh-round" type="button" onClick={onPrev} aria-label={t('dash2.hero.prev')}><Ic n="left" /></button>
        <button className="dsh-round" type="button" onClick={onNext} aria-label={t('dash2.hero.next')}><Ic n="right" /></button>
      </div>
      <div className="dsh-fx-price">
        <span className="dsh-fx-px num">{fmtPrice(px, digits)}</span>
        <span className="dsh-fx-chg num">
          {dc ? (
            <>
              <span className={dc.chg > 0 ? 'dsh-is-up' : dc.chg < 0 ? 'dsh-is-down' : ''}>{(dc.chg > 0 ? '+' : dc.chg < 0 ? '−' : '') + fmtPrice(Math.abs(dc.chg), digits)}</span>
              <span className={dc.pct > 0 ? 'dsh-is-up' : dc.pct < 0 ? 'dsh-is-down' : ''}>{fmtPct(dc.pct)}</span>
            </>
          ) : <span>—</span>}
          <span className="dsh-dim">{q?.closed ? t('msc2.guest.chart.closed') : t('dash2.hero.today')}</span>
        </span>
      </div>
      <p className="dsh-fx-quote">
        {t('dash2.hero.bid')} <b className="num">{fmtPrice(q?.bid, digits)}</b><i />
        {t('dash2.hero.ask')} <b className="num">{fmtPrice(q?.ask, digits)}</b><i />
        {t('dash2.hero.spread')} <b className="num">{spread ?? '—'}</b>
      </p>
      <div className="dsh-gs-cv">
        <FocusChart points={series} last={px} levels={null} fmt={fmt} longRange={range === '1W'}
          label={t('dash2.hero.chartLabel', { sym: displaySymbol(symbol), range })} labels={labels} />
        {/* 写明是演示走势；点它开「行情图表」那扇门（原来的「完整 K 线」）/ says it's a demo walk; opens the charts gate */}
        <button className="dsh-gs-cv-note" type="button" data-gate="nav:charts"><DemoTag /><span>{t('msc2.guest.chart.demo')}</span><LockIc /></button>
      </div>
    </div>
  )
}

/* ───────── 方向共振 / confluence ───────── */

function WhyTile({ data, symbol }: { data: GuestPreviewPayload; symbol: string }) {
  const { t } = useTranslation()
  // 趋势、情绪用公开快照里的真数，缺了才用演示；技术面、基本面游客拿不到，一律演示——四项都在，和样稿一样
  // Trend and sentiment are real when the snapshot has them; technicals and fundamentals are always demo
  const real = data.trends[symbol]
  const trend = useMemo(() => real ?? demoTrend(symbol), [real, symbol])
  const senti = useMemo(() => data.sentiment[symbol] ?? demoSenti(symbol), [data.sentiment, symbol])
  const tech = useMemo(() => demoTech(symbol), [symbol])
  const f = useFactors({ trend, tech, senti, fund: demoFund(symbol), showFund: true })
  return (
    <div className="dsh-tile dsh-hero-why">
      <div className="dsh-why-head">
        <WhyRing c={f} />
        <div className="dsh-why-verdict">
          <p className="dsh-eyebrow">{t('dash2.why.title')}<DemoTag /></p>
          <p className={`dsh-verdict ${dirCls(f.dir)}`}>{f.label}<DirIc d={f.dir} /></p>
          {f.summary && <p className="dsh-why-sum">{f.summary}</p>}
          <p className="dsh-why-key" aria-hidden="true">
            <span><i className="dsh-k dsh-down" />{t('dash2.why.keyLeft')}</span>
            <span><i className="dsh-k dsh-up" />{t('dash2.why.keyRight')}</span>
          </p>
        </div>
      </div>
      <WhyList c={f} />
      <TfStrip trend={trend} />
    </div>
  )
}

/* ───────── 可执行信号（价位锁着）/ the signal, prices locked ───────── */

function SigTile({ symbol, signal, demo, analysis, urgent, onFocus }: {
  symbol: string
  signal: Signal | null
  demo: boolean
  analysis: AdminStrategyWinRate | null
  urgent: string | null
  onFocus: (s: string) => void
}) {
  const { t } = useTranslation()
  if (!signal) {
    return (
      <div className="dsh-tile dsh-hero-sig">
        <p className="dsh-eyebrow">{t('dash2.sig.title')}</p>
        <div className="dsh-sig-empty">
          <span className="dsh-empty-ic"><Ic n="signal" /></span>
          <p>{t('dash2.sig.none', { sym: displaySymbol(symbol) })}</p>
          <small>{t('dash2.sig.noneSub')}</small>
          {urgent && urgent !== symbol && (
            <button className="dsh-btn dsh-ghost" type="button" data-guest-allow onClick={() => onFocus(urgent)}>
              {t('dash2.sig.goto', { sym: displaySymbol(urgent) })}<Ic n="arrow" />
            </button>
          )}
        </div>
      </div>
    )
  }
  const buy = signal.side === 'BUY'
  const rr = signal.locked?.rr ?? null
  const hr = hourRateOf(analysis, signal.indicator, signal.symbol)
  // 价位从来不发给游客：LockedPx 只是借报价的位数画一串磨砂的数 / prices never reach guests
  const lv = (seed: string) => <LockedPx symbol={signal.symbol} seed={`${signal.id}:${seed}`} />
  return (
    <div className="dsh-tile dsh-hero-sig">
      <div className="dsh-sig-head">
        <p className="dsh-eyebrow">{t('dash2.sig.title')}{demo && <DemoTag />}</p>
        <Ttl expireAt={signal.expireAt} label={t('dash2.sig.ttl')} />
      </div>
      <p className="dsh-sig-title">
        <span className={`dsh-side ${buy ? 'dsh-up' : 'dsh-down'}`}>{buy ? t('common.buy') : t('common.sell')}</span>
        {displaySymbol(signal.symbol)}
      </p>
      <p className="dsh-sig-sub">{signal.indicator ?? t('signals.indicatorNone')} · <span className="num" title={fmtIssueClock(signal.createdAt)}>{ago(signal.createdAt, t)}</span></p>
      <dl className="dsh-lv dsh-gs-lv">
        <div><dt>{t('dash2.sig.entry')}</dt><dd className="num">{lv('e')}</dd></div>
        <div><dt>{t('dash2.sig.sl')}</dt><dd className="num">{lv('sl')}</dd></div>
        <div><dt>{t('dash2.sig.tp')}</dt><dd className="num">{lv('tp')}</dd></div>
      </dl>
      <p className="dsh-gs-rr"><span>{t('dash2.sig.rr')}</span><b className="num">{rr != null ? `1:${rr.toFixed(2)}` : '—'}</b></p>
      {hr && (
        <p className={`dsh-sig-when dsh-${hr.grade}`}>
          <Ic n="clock" />
          <span>{t('dash2.sig.now')} <b className="num">{(hr.rate * 100).toFixed(1)}%</b></span>
          <span className="dsh-grade">{t(`dash2.sig.grade_${hr.grade}`)}</span>
        </p>
      )}
      {/* data-signal-id：门认这个，打开「解锁这条信号」/ the gate reads it and opens the trade door */}
      <button className="dsh-btn dsh-primary" type="button" data-signal-id={signal.id}><LockIc />{t('guest.unlockTrade')}</button>
    </div>
  )
}

/* ───────── 最近结算的信号 / recently settled ───────── */

function ago(iso: string | null, t: (k: string, o?: Record<string, unknown>) => string): string {
  const at = parseTime(iso)?.getTime()
  if (at == null) return ''
  const mins = Math.max(1, Math.round((Date.now() - at) / 60_000))
  return mins < 60 ? t('guest.recent.minAgo', { n: mins }) : t('guest.recent.hourAgo', { n: Math.round(mins / 60) })
}

function RecentTile({ signals, stats }: { signals: Signal[]; stats: GuestPreviewPayload['recentStats'] }) {
  const { t } = useTranslation()
  // 只列真的结算了的（止盈 / 止损）；不够四条用样稿那几条演示补上，逐行标「演示数据」
  // Only really settled rows (TP / SL); fewer than four are topped up from the sample's demo rows, each tagged
  const settled = useMemo(() => signals.filter((s) => (s.result === 'HIT_TP' || s.result === 'HIT_SL') && s.entry != null).slice(0, 4), [signals])
  const demo = DEMO_DONE.slice(0, Math.max(0, 4 - settled.length))
  return (
    <section className="dsh-tile dsh-pos dsh-gs-done" aria-label={t('guest.recent.title')}>
      <header className="dsh-tile-h">
        <h2>{t('guest.recent.title')}{settled.length === 0 && <DemoTag />}</h2>
        <span className="dsh-meta">
          {t('guest.recent.stats', { h: stats.hours })}
          <b className="num dsh-is-up">{t('guest.recent.tp', { n: stats.hitTp })}</b>
          <b className="num dsh-is-down">{t('guest.recent.sl', { n: stats.hitSl })}</b>
          <button className="dsh-link" type="button" data-gate="history">{t('guest.recent.viewAll')}<Ic n="right" /></button>
        </span>
      </header>
      <ul>
        {settled.map((s) => {
          const d = priceDecimals(s.entry, s.stopLoss, s.takeProfit)
          const buy = s.side === 'BUY'
          const tp = s.result === 'HIT_TP'
          const exit = tp ? s.takeProfit : s.stopLoss
          const res = tp ? t('dash2.sig.tp') : t('dash2.sig.sl')
          return (
            <li key={s.id}>
              <span className="dsh-gs-ds">
                <SymbolLogo symbol={s.symbol} size={32} />
                <span>
                  <b>{displaySymbol(s.symbol)}</b>
                  <small><span className={buy ? 'dsh-is-up' : 'dsh-is-down'}>{buy ? t('common.buy') : t('common.sell')}</span>{s.indicator ? ` · ${s.indicator}` : ''}</small>
                  <small className="dsh-gs-mp num">{fmtPrice(s.entry, d)} → {fmtPrice(exit, d)}</small>
                </span>
              </span>
              <span className="dsh-gs-px num"><small>{t('dash2.sig.entry')}</small>{fmtPrice(s.entry, d)}</span>
              <span className="dsh-gs-px num"><small>{res}</small>{fmtPrice(exit, d)}</span>
              <span className={c('dsh-gs-r', tp ? 'dsh-is-up' : 'dsh-is-down')}><b>{res}</b><small>{ago(s.resolvedAt ?? s.createdAt, t)}</small></span>
            </li>
          )
        })}
        {demo.map((s) => {
          const res = s.tp ? t('dash2.sig.tp') : t('dash2.sig.sl')
          const px = (v: number) => fmtPrice(v, s.digits)
          return (
            <li key={s.id} className="dsh-gs-isdemo">
              <span className="dsh-gs-ds">
                <SymbolLogo symbol={s.symbol} size={32} />
                <span>
                  <b>{displaySymbol(s.symbol)}{settled.length > 0 && <DemoTag />}</b>
                  <small><span className={s.side === 'BUY' ? 'dsh-is-up' : 'dsh-is-down'}>{s.side === 'BUY' ? t('common.buy') : t('common.sell')}</span> · {s.strategy}</small>
                  <small className="dsh-gs-mp num">{px(s.entry)} → {px(s.exit)}</small>
                </span>
              </span>
              <span className="dsh-gs-px num"><small>{t('dash2.sig.entry')}</small>{px(s.entry)}</span>
              <span className="dsh-gs-px num"><small>{res}</small>{px(s.exit)}</span>
              <span className={c('dsh-gs-r', s.tp ? 'dsh-is-up' : 'dsh-is-down')}><b>{res}</b><small>{s.mins < 60 ? t('guest.recent.minAgo', { n: s.mins }) : t('guest.recent.hourAgo', { n: Math.round(s.mins / 60) })}</small></span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/* ───────── 拼在一起 / together ───────── */

export default function GuestBoard({ data, analysis, analysisLoading }: {
  data: GuestPreviewPayload
  analysis: AdminStrategyWinRate | null
  analysisLoading: boolean
}) {
  const { t } = useTranslation()
  const now = useBucketedNow(10_000)
  const rail = useHeroSymbols(data.symbols)
  const entries = useFocusEntries(data.active, now, rail)
  const [picked, setPicked] = useState<string | null>(null)
  const list = rail.length ? rail : data.symbols
  const focus = picked && list.includes(picked) ? picked : (entries.find((e) => e.signal)?.symbol ?? list[0] ?? null)
  // 此刻一条活跃信号都没有：焦点品种的信号卡用演示信号（价位照样锁着，卡上标「演示数据」）
  // No live signals at all: the focus symbol gets a demo signal (still locked, tagged)
  const noLive = data.active.length === 0
  const signal = (focus ? entries.find((e) => e.symbol === focus)?.signal : null) ?? (noLive && focus ? demoSignal(focus, now) : null)
  const step = (d: number) => {
    if (!list.length) return
    const i = focus ? list.indexOf(focus) : -1
    setPicked(list[((i < 0 ? 0 : i + d) + list.length) % list.length])
  }
  const urgent = useMemo(() => {
    const live = entries.filter((e) => e.signal?.expireAt)
    live.sort((a, b) => (parseTime(a.signal!.expireAt)?.getTime() ?? 0) - (parseTime(b.signal!.expireAt)?.getTime() ?? 0))
    return live[0]?.symbol ?? null
  }, [entries])

  return (
    <>
      {focus && (
        <section className="dsh-hero" aria-label={t('dash2.hero.label')}>
          <ChartTile symbol={focus} symbols={list} onPick={setPicked} onPrev={() => step(-1)} onNext={() => step(1)} />
          <WhyTile data={data} symbol={focus} />
          <SigTile symbol={focus} signal={signal} demo={noLive} analysis={analysis} urgent={urgent} onFocus={setPicked} />
        </section>
      )}
      <div className="dsh-grid">
        <WinrateTile data={analysis} loading={analysisLoading} focusSym={focus} focusStrategy={signal?.indicator ?? null} />
        <GuestEcon focusSym={focus} />
        <RecentTile signals={data.recent} stats={data.recentStats} />
      </div>
    </>
  )
}
