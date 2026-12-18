// 2.0 游客预览的面板（样稿 03 页面样稿/首页预览.html）：就是仪表盘那一套——自选行情、焦点品种（走势 · 方向共振 ·
// 可执行信号）、时段胜率、今日财经——只是信号价位锁着，持仓换成「最近结算的信号」，交易表现换成一张注册入口。
// 数据全部来自公开快照（guest/previewData，StaticLiveProvider 喂进来），不调任何要登录的接口：
//   · 走势图：没有公开的 K 线接口，这里画的是这次访问以来每 4 秒拿到的真实报价，图上写明；
//   · 自选行情的「今日涨跌」要登录才有的日开盘价，游客这里不显示，迷你走势同样用这次访问的报价；
//   · 方向共振没有技术面（技术指标接口要登录），只用多周期趋势和多空情绪两项，结论照样按同一套算法。
// 点任何操作都由 guest/gate.ts 在捕获阶段拦下来变成注册的门；切换焦点品种、时段胜率的两个选择属于「浏览」，放行。
//
// The 2.0 guest preview board: the dashboard with locked signal prices, "recently settled signals" in place of
// positions and a sign-up tile in place of performance. Everything comes from the public snapshot; nothing calls a
// signed-in endpoint. The chart draws the real quotes polled during this visit (labelled as such), the rail omits
// today's change (needs signed-in day refs) and the confluence uses trend and sentiment only (no public tech feed).
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { AdminStrategyWinRate, Quote, Signal } from '../../api/types'
import { displaySymbol, parseTime } from '../../api/utils'
import { useGlobalQuote } from '../../store/live'
import SymbolLogo from '../charts/pro/SymbolLogo'
import { useHeroSymbols } from '../signals/SymbolTabs'
import { useBucketedNow, useFocusEntries } from '../signals/hooks'
import { fmtIssueClock, fmtPx, priceDecimals } from '../signals/SignalView'
import LockedPx from '../signals/LockedPx'
import FocusChart from '../dash2/FocusChart'
import { Ttl, TfStrip, WhyList, WhyRing, cls as dirCls, useFactors } from '../dash2/FocusHero'
import Ic, { DirIc } from '../dash2/Ic'
import WinrateTile from '../dash2/WinrateTile'
import { digitsOf, fmtPrice, hourRateOf } from '../dash2/data'
import GuestEcon from './GuestEcon'
import type { GuestPreviewPayload } from '../../guest/previewData'

const c = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')
const MAX_TICKS = 360   // 4 秒一次，够画 24 分钟 / one every 4s ≈ 24 minutes
const MIN_TICKS = 5

export type Tick = { t: number; v: number }
const NO_TICKS: Tick[] = []

// 这次访问以来每个品种的报价（只在价格真的变了时记一笔）/ per-symbol quotes seen during this visit
export function useVisitTicks(quotes: Record<string, Quote>): Record<string, Tick[]> {
  const store = useRef<Record<string, Tick[]>>({})
  const [ver, setVer] = useState(0)
  useEffect(() => {
    const now = Date.now()
    let changed = false
    for (const [sym, q] of Object.entries(quotes)) {
      if (q?.bid == null || !Number.isFinite(q.bid)) continue
      const arr = store.current[sym] ?? (store.current[sym] = [])
      const last = arr[arr.length - 1]
      if (last && last.v === q.bid) continue
      arr.push({ t: now, v: q.bid })
      if (arr.length > MAX_TICKS) arr.splice(0, arr.length - MAX_TICKS)
      changed = true
    }
    if (changed) setVer((n) => n + 1)
  }, [quotes])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => ({ ...store.current }), [ver])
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

/* ───────── 自选行情 / rail ───────── */

const Chip = memo(function Chip({ sym, ticks, on, onPick }: { sym: string; ticks: Tick[] | undefined; on: boolean; onPick: (s: string) => void }) {
  const { t } = useTranslation()
  const q = useGlobalQuote(sym)
  const vals = (ticks ?? []).map((x) => x.v)
  const up = vals.length > 1 ? vals[vals.length - 1] >= vals[0] : true
  const name = t(`signals.symbolNames.${sym}`, { defaultValue: '' })
  return (
    <button className="dsh-chip dsh-gs-chip" type="button" aria-pressed={on} onClick={() => onPick(sym)} data-guest-allow>
      <span className="dsh-chip-id"><b>{displaySymbol(sym)}</b>{name && <small>{name}</small>}</span>
      <svg className={`dsh-chip-spark ${up ? 'dsh-up' : 'dsh-down'}`} viewBox="0 0 72 30" preserveAspectRatio="none" aria-hidden="true">
        {vals.length > 1 && <path d={sparkPath(vals, 72, 30)} />}
      </svg>
      <span className="dsh-chip-px num">{fmtPrice(q?.bid ?? null, digitsOf(q, 2))}</span>
    </button>
  )
})

/* ───────── 走势 / chart ───────── */

function ChartTile({ symbol, ticks, onPrev, onNext }: { symbol: string; ticks: Tick[]; onPrev: () => void; onNext: () => void }) {
  const { t } = useTranslation()
  const q = useGlobalQuote(symbol)
  const digits = digitsOf(q, 2)
  const px = q?.bid ?? null
  const spread = q?.bid != null && q?.ask != null ? Math.round((q.ask - q.bid) * Math.pow(10, digits)) : null
  const name = t(`signals.symbolNames.${symbol}`, { defaultValue: '' })
  const fmt = useMemo(() => (v: number) => fmtPrice(v, digits), [digits])
  // 攒够几笔再画：两三个点画出来只是一条斜线，横轴的时间也会叠在一起 / wait for a few ticks before drawing
  const enough = ticks.length >= MIN_TICKS
  const labels = useMemo(() => ({
    entry: t('dash2.sig.entry'), sl: t('dash2.sig.sl'), tp: t('dash2.sig.tp'), high: t('dash2.hero.high'), low: t('dash2.hero.low'),
  }), [t])
  return (
    <div className="dsh-tile dsh-hero-chart dsh-gs-chart">
      <div className="dsh-fx-id">
        <SymbolLogo symbol={symbol} size={38} />
        <div><h2>{displaySymbol(symbol)}</h2>{name && <p>{name}</p>}</div>
      </div>
      {/* 完整 K 线要注册：这颗钮开「行情图表」那扇门 / the full chart is behind the sign-up gate */}
      <button className="dsh-gs-kl" type="button" data-gate="nav:charts"><LockIc />{t('msc2.guest.chart.full')}</button>
      <div className="dsh-fx-step" data-guest-allow>
        <button className="dsh-round" type="button" onClick={onPrev} aria-label={t('dash2.hero.prev')}><Ic n="left" /></button>
        <button className="dsh-round" type="button" onClick={onNext} aria-label={t('dash2.hero.next')}><Ic n="right" /></button>
      </div>
      <div className="dsh-fx-price">
        <span className="dsh-fx-px num">{fmtPrice(px, digits)}</span>
        <span className="dsh-fx-chg dsh-gs-live"><i className="dsh-lamp" />{q?.closed ? t('msc2.guest.chart.closed') : t('msc2.guest.chart.live')}</span>
      </div>
      <p className="dsh-fx-quote">
        {t('dash2.hero.bid')} <b className="num">{fmtPrice(q?.bid, digits)}</b><i />
        {t('dash2.hero.ask')} <b className="num">{fmtPrice(q?.ask, digits)}</b><i />
        {t('dash2.hero.spread')} <b className="num">{spread ?? '—'}</b>
      </p>
      <div className="dsh-gs-cv">
        <FocusChart points={enough ? ticks : NO_TICKS} last={px} levels={null} fmt={fmt} longRange={false}
          label={t('msc2.guest.chart.aria', { sym: displaySymbol(symbol) })} labels={labels} />
        <p className={c('dsh-gs-cv-note', !enough && 'dsh-wait')}>{enough ? t('msc2.guest.chart.since') : t('msc2.guest.chart.wait')}</p>
      </div>
    </div>
  )
}

/* ───────── 方向共振 / confluence ───────── */

function WhyTile({ data, symbol }: { data: GuestPreviewPayload; symbol: string }) {
  const { t } = useTranslation()
  const trend = data.trends[symbol]
  const all = useFactors({ trend, tech: null, senti: data.sentiment[symbol] ?? null, fund: null, showFund: false })
  // 技术面要登录才算得出来：游客这里干脆不列这一项（它本来也不参与结论）
  // Tech needs a session: left out for guests (it had no say in the verdict anyway)
  const f = useMemo(() => ({ ...all, list: all.list.filter((x) => x.k !== 'tech') }), [all])
  return (
    <div className="dsh-tile dsh-hero-why">
      <div className="dsh-why-head">
        <WhyRing c={f} />
        <div className="dsh-why-verdict">
          <p className="dsh-eyebrow">{t('dash2.why.title')}</p>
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

function SigTile({ symbol, signal, analysis, urgent, onFocus }: {
  symbol: string
  signal: Signal | null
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
        <p className="dsh-eyebrow">{t('dash2.sig.title')}</p>
        <Ttl expireAt={signal.expireAt} label={t('dash2.sig.ttl')} />
      </div>
      <p className="dsh-sig-title">
        <span className={`dsh-side ${buy ? 'dsh-up' : 'dsh-down'}`}>{buy ? t('common.buy') : t('common.sell')}</span>
        {displaySymbol(signal.symbol)}
      </p>
      <p className="dsh-sig-sub">{signal.indicator ?? t('signals.indicatorNone')} · <span className="num">{fmtIssueClock(signal.createdAt)}</span></p>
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
  return (
    <section className="dsh-tile dsh-pos dsh-gs-done" aria-label={t('guest.recent.title')}>
      <header className="dsh-tile-h">
        <h2>{t('guest.recent.title')}</h2>
        <span className="dsh-meta">
          {t('guest.recent.stats', { h: stats.hours })}
          <b className="num dsh-is-up">{t('guest.recent.tp', { n: stats.hitTp })}</b>
          <b className="num dsh-is-down">{t('guest.recent.sl', { n: stats.hitSl })}</b>
          <button className="dsh-link" type="button" data-gate="history">{t('guest.recent.viewAll')}<Ic n="right" /></button>
        </span>
      </header>
      {signals.length === 0 ? (
        <p className="dsh-empty">{t('msc2.guest.recentEmpty')}</p>
      ) : (
        <ul>
          {signals.slice(0, 4).map((s) => {
            const d = priceDecimals(s.entry, s.stopLoss, s.takeProfit)
            const buy = s.side === 'BUY'
            const tp = s.result === 'HIT_TP', sl = s.result === 'HIT_SL'
            const exit = tp ? s.takeProfit : sl ? s.stopLoss : null
            const res = tp ? t('dash2.sig.tp') : sl ? t('dash2.sig.sl') : t('guest.recent.pending')
            return (
              <li key={s.id}>
                <span className="dsh-gs-ds">
                  <SymbolLogo symbol={s.symbol} size={32} />
                  <span>
                    <b>{displaySymbol(s.symbol)}</b>
                    <small><span className={buy ? 'dsh-is-up' : 'dsh-is-down'}>{buy ? t('common.buy') : t('common.sell')}</span>{s.indicator ? ` · ${s.indicator}` : ''}</small>
                    <small className="dsh-gs-mp num">{fmtPx(s.entry, d)}{exit != null && <> → {fmtPx(exit, d)}</>}</small>
                  </span>
                </span>
                <span className="dsh-gs-px num"><small>{t('dash2.sig.entry')}</small>{fmtPx(s.entry, d)}</span>
                <span className="dsh-gs-px num">
                  <small>{tp ? t('dash2.sig.tp') : sl ? t('dash2.sig.sl') : `${t('dash2.sig.sl')} / ${t('dash2.sig.tp')}`}</small>
                  {exit != null ? fmtPx(exit, d) : `${fmtPx(s.stopLoss, d)} / ${fmtPx(s.takeProfit, d)}`}
                </span>
                <span className={c('dsh-gs-r', tp && 'dsh-is-up', sl && 'dsh-is-down')}><b>{res}</b><small>{ago(s.resolvedAt ?? s.createdAt, t)}</small></span>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

/* ───────── 你的交易表现 → 注册入口 / performance → sign-up ───────── */

function PerfTile() {
  const { t } = useTranslation()
  return (
    <section className="dsh-tile dsh-perf dsh-gs-perf" aria-label={t('msc2.guest.perf.title')}>
      <header className="dsh-tile-h"><h2>{t('msc2.guest.perf.title')}</h2></header>
      <button className="dsh-gs-me" type="button" data-gate="personal">
        {/* 一条虚线示意「你的曲线会画在这里」，不是数据 / a dashed placeholder, not data */}
        <svg viewBox="0 0 240 120" preserveAspectRatio="none" aria-hidden="true">
          <path d="M0 104L14 98 28 101 42 88 56 92 70 78 84 83 98 66 112 70 126 60 140 64 154 46 168 52 182 38 196 43 210 26 224 30 240 14" vectorEffect="non-scaling-stroke" />
        </svg>
        <span><b>{t('msc2.guest.perf.cta')}</b><small>{t('msc2.guest.perf.sub')}</small></span>
      </button>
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
  const ticks = useVisitTicks(data.quotes)
  const [picked, setPicked] = useState<string | null>(null)
  const list = rail.length ? rail : data.symbols
  const focus = picked && list.includes(picked) ? picked : (entries.find((e) => e.signal)?.symbol ?? list[0] ?? null)
  const signal = (focus ? entries.find((e) => e.symbol === focus)?.signal : null) ?? null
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
      {list.length > 0 && (
        <nav className="dsh-rail" aria-label={t('dash2.rail.label')}>
          {list.map((s) => <Chip key={s} sym={s} ticks={ticks[s]} on={s === focus} onPick={setPicked} />)}
        </nav>
      )}
      {focus && (
        <section className="dsh-hero" aria-label={t('dash2.hero.label')}>
          <ChartTile symbol={focus} ticks={ticks[focus] ?? []} onPrev={() => step(-1)} onNext={() => step(1)} />
          <WhyTile data={data} symbol={focus} />
          <SigTile symbol={focus} signal={signal} analysis={analysis} urgent={urgent} onFocus={setPicked} />
        </section>
      )}
      <div className="dsh-grid">
        <WinrateTile data={analysis} loading={analysisLoading} focusSym={focus} focusStrategy={signal?.indicator ?? null} />
        <GuestEcon focusSym={focus} />
        <RecentTile signals={data.recent} stats={data.recentStats} />
        <PerfTile />
      </div>
    </>
  )
}
