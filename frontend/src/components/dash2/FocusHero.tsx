// 2.0 仪表盘主卡：走势 → 方向共振 → 可执行信号，三段连成一块（电脑上一行三列，平板两行，手机拆成三张卡）。
// 整页只有一个「焦点品种」：自选行情、持仓里点品种，或者点这里的左右箭头，三段一起换过去。
//
// The focus block: chart -> direction confluence -> executable signal, one continuous surface on
// desktop, three cards on phones. The whole page shares a single focus symbol.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { FundBias, Trend } from '../../api/types'
import type { SentimentRatio } from '../../api/types'
import { calcRiskReward, displaySymbol, parseTime } from '../../api/utils'
import { useGlobalQuote } from '../../store/live'
import { calcDayChange, fmtPct, type useDayRefs } from '../charts/useDayChange'
import type { TechSummary } from '../charts/tech/techModel'
import { EXPIRING_THRESHOLD_MS, SIGNAL_LIFESPAN_MS, TREND_TFS, fmtIssueClock, priceDecimals, type DisplaySignal } from '../signals/SignalView'
import LockedPx from '../signals/LockedPx'
import FocusChart from './FocusChart'
import Ic, { DirIc } from './Ic'
import { useFocusSwipe } from './useFocusSwipe'
import { useMarketStatus } from '../order/useMarketStatus'
import { RANGES, digitsOf, fmtPrice, type HourRate, type RangeKey } from './data'
import StratName from '../signals/StratName'

export const cls = (d: number) => (d > 0 ? 'dsh-up' : d < 0 ? 'dsh-down' : 'dsh-flat')

/* ───────── 走势 / chart ───────── */

function FlashPx({ text, sym }: { text: string; sym: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const last = useRef({ text, sym })
  useEffect(() => {
    const el = ref.current, was = last.current
    last.current = { text, sym }
    if (!el || was.sym !== sym || was.text === text) return
    el.classList.remove('dsh-flash'); void el.offsetWidth; el.classList.add('dsh-flash')
  }, [text, sym])
  return <span ref={ref} className="dsh-fx-px num">{text}</span>
}

function ChartTile({ symbol, refs, series, range, onRange, onPrev, onNext, prevSym, nextSym, signal, picker, why }: {
  symbol: string
  // 左上角的品种选择（仪表盘传 FocusPicker）/ the symbol picker at the top left
  picker: ReactNode
  refs: ReturnType<typeof useDayRefs>
  series: { t: number; v: number }[]
  range: RangeKey
  onRange: (r: RangeKey) => void
  onPrev: () => void
  onNext: () => void
  // 左右滑时卡边那颗胶囊上写的品种；只有一个品种时没有 / named on the swipe pills; absent with a single symbol
  prevSym?: string | null
  nextSym?: string | null
  signal: DisplaySignal | null
  why?: ReactNode
}) {
  const { t } = useTranslation()
  // 报价只在这张卡里订阅，跳价不重画整页 / the quote is subscribed here so a tick doesn't repaint the page
  const quote = useGlobalQuote(symbol)
  // 手机上左右滑主卡换品种（v1 的手势，12-21 补回）/ swipe the card to change symbol on touch screens (restored from v1)
  const { ref: swipeRef, ...swipe } = useFocusSwipe(onPrev, onNext)
  // 休市小牌（v1 报价表每行都有，12-21 补到主卡上）：问的是下单弹窗同一个接口
  // The market-closed tag (v1 had it on every quote row; restored on the main card), from the order form's endpoint
  const mkt = useMarketStatus(symbol)
  const digits = digitsOf(quote, signal ? priceDecimals(signal.entry, signal.stopLoss, signal.takeProfit) : 2)
  const px = quote?.bid ?? null
  const dc = calcDayChange(px, refs[symbol])
  const spread = quote?.bid != null && quote?.ask != null ? Math.round((quote.ask - quote.bid) * Math.pow(10, digits)) : null
  const levels = signal && !signal.locked && signal.entry != null && signal.stopLoss != null && signal.takeProfit != null
    ? { entry: signal.entry, sl: signal.stopLoss, tp: signal.takeProfit } : null
  const fmt = useMemo(() => (v: number) => fmtPrice(v, digits), [digits])
  const chartLabels = useMemo(() => ({
    entry: t('dash2.sig.entry'), sl: t('dash2.sig.sl'), tp: t('dash2.sig.tp'), high: t('dash2.hero.high'), low: t('dash2.hero.low'),
  }), [t])
  return (
    <div ref={swipeRef} className="dsh-tile dsh-hero-chart" {...swipe}>
      {picker}
      {/* 手机上左右滑时从卡边滑出来的「要切到谁」（useFocusSwipe 控制）/ the swipe pills, driven by useFocusSwipe */}
      {prevSym && <span className="dsh-fx-peek" data-dir="prev" aria-hidden="true"><Ic n="left" /><b>{displaySymbol(prevSym)}</b></span>}
      {nextSym && <span className="dsh-fx-peek" data-dir="next" aria-hidden="true"><b>{displaySymbol(nextSym)}</b><Ic n="right" /></span>}
      <div className="dsh-seg" role="group" aria-label={t('dash2.hero.range')}>
        {(Object.keys(RANGES) as RangeKey[]).map((r) => (
          <button key={r} type="button" aria-pressed={r === range} onClick={() => onRange(r)}>{r}</button>
        ))}
      </div>
      <div className="dsh-fx-step">
        <button className="dsh-round dsh-lq-live" type="button" onClick={onPrev} aria-label={t('dash2.hero.prev')}><Ic n="left" /></button>
        <button className="dsh-round dsh-lq-live" type="button" onClick={onNext} aria-label={t('dash2.hero.next')}><Ic n="right" /></button>
      </div>
      <div className="dsh-fx-price">
        {/* 价格一变就闪一下（样稿 data-flash）；换品种不闪 / flashes when the price changes (sample data-flash), not on a symbol switch */}
        <FlashPx text={fmtPrice(px, digits)} sym={symbol} />
        <span className="dsh-fx-chg num">
          {dc ? (
            <>
              <span className={dc.chg > 0 ? 'dsh-is-up' : dc.chg < 0 ? 'dsh-is-down' : ''}>{(dc.chg > 0 ? '+' : dc.chg < 0 ? '−' : '') + fmtPrice(Math.abs(dc.chg), digits)}</span>
              <span className={dc.pct > 0 ? 'dsh-is-up' : dc.pct < 0 ? 'dsh-is-down' : ''}>{fmtPct(dc.pct)}</span>
            </>
          ) : <span>—</span>}
          <span className="dsh-dim">{t('dash2.hero.today')}</span>
          {mkt.closed && <span className="dsh-fx-closed" title={mkt.reopenText ? t('order.marketClosedUntil', { time: mkt.reopenText }) : t('order.marketClosed')}>{t('signals.focus.marketClosed')}</span>}
        </span>
      </div>
      {why}
      <p className="dsh-fx-quote">
        {t('dash2.hero.bid')} <b className="num">{fmtPrice(quote?.bid, digits)}</b><i />
        {t('dash2.hero.ask')} <b className="num">{fmtPrice(quote?.ask, digits)}</b><i />
        {t('dash2.hero.spread')} <b className="num">{spread ?? '—'}</b>
      </p>
      <FocusChart
        points={series}
        last={px}
        levels={levels}
        fmt={fmt}
        longRange={range === '1W'}
        label={t('dash2.hero.chartLabel', { sym: displaySymbol(symbol), range })}
        labels={chartLabels}
      />
    </div>
  )
}

/* ───────── 方向共振 / direction confluence ───────── */

const FUND_V: Record<FundBias, number | null> = { strong_bull: 1, bull: 0.5, neutral: 0, bear: -0.5, strong_bear: -1, insufficient: null }

// 方向一律五档：强烈看空 / 看空 / 中性 / 看多 / 强烈看多（v 在 −1…1）/ one five-step scale everywhere
const LV = ['strongBear', 'bear', 'wait', 'bull', 'strongBull'] as const
const lvOf = (v: number) => (v >= 0.6 ? 4 : v > 0.06 ? 3 : v >= -0.06 ? 2 : v > -0.6 ? 1 : 0)

export interface Factor { k: string; label: string; v: number | null; dir: number; text: string; note?: string }

// 四项依据各给一个 −1…1 的分数，平均以后定结论；和样稿 demo.js 的 factors / confluence 是同一套算法。
// Each factor scores −1…1; their mean decides the verdict (same maths as the sample).
export function useFactors({ trend, tech, senti, fund, showFund }: {
  trend: Trend | undefined
  tech: TechSummary | null
  senti: SentimentRatio | null
  fund: FundBias | null
  showFund: boolean
}): { list: Factor[]; dir: number; label: string; summary: string; agree: number; total: number } {
  const { t } = useTranslation()
  return useMemo(() => {
    let up = 0, dn = 0
    for (const tf of TREND_TFS) { const d = trend?.timeframes?.[tf]; if (d === 'UP') up++; else if (d === 'DOWN') dn++ }
    const N = TREND_TFS.length
    const list: Factor[] = [
      trend
        ? { k: 'trend', label: t('dash2.why.trend'), v: (up - dn) / N, dir: 0, text: up === dn ? t('dash2.why.even', { n: up }) : up > dn ? t('dash2.why.upN', { n: up, t: N }) : t('dash2.why.downN', { n: dn, t: N }) }
        : { k: 'trend', label: t('dash2.why.trend'), v: null, dir: 0, text: t('dash2.why.noData') },
      tech?.all != null && tech.band != null
        ? { k: 'tech', label: t('dash2.why.tech'), v: tech.all, dir: 0, text: t(`dash2.why.${LV[tech.band]}`), note: t('dash2.why.techNote', { b: tech.counts.all.buy, n: tech.counts.all.neutral, s: tech.counts.all.sell }) }
        : { k: 'tech', label: t('dash2.why.tech'), v: null, dir: 0, text: t('dash2.why.noData') },
      senti
        ? { k: 'senti', label: t('dash2.why.senti'), v: (senti.longPct - 50) / 50, dir: 0, text: `${Math.round(senti.longPct >= 50 ? senti.longPct : senti.shortPct)}% ${t(`dash2.why.${LV[lvOf((senti.longPct - 50) / 50)]}`)}` }
        : { k: 'senti', label: t('dash2.why.senti'), v: null, dir: 0, text: t('dash2.why.noData') },
    ]
    // 基本面目前只对管理员开放：别人看不到这一项，也不参与结论 / admins only for now
    if (showFund) {
      const b = fund != null ? FUND_V[fund] : null
      list.push(b == null
        ? { k: 'fund', label: t('dash2.why.fund'), v: null, dir: 0, text: t('dash2.why.noData') }
        : { k: 'fund', label: t('dash2.why.fund'), v: b * 0.6, dir: 0, text: t(`dash2.why.${LV[lvOf(b * 0.6)]}`) })
    }
    for (const f of list) f.dir = f.v == null ? 0 : f.v > 0.06 ? 1 : f.v < -0.06 ? -1 : 0
    const have = list.filter((f) => f.v != null)
    const score = have.length ? Math.round(have.reduce((s, f) => s + f.v!, 0) / have.length * 100) : 0
    const dir = score >= 12 ? 1 : score <= -12 ? -1 : 0
    const agree = have.filter((f) => dir !== 0 && f.dir === dir).length
    const label = !have.length ? t('dash2.why.noData') : score >= 60 ? t('dash2.why.strongBull') : score >= 12 ? t('dash2.why.bull') : score > -12 ? t('dash2.why.wait') : score > -60 ? t('dash2.why.bear') : t('dash2.why.strongBear')
    const summary = !have.length ? '' : dir === 0 ? t('dash2.why.split')
      : agree === have.length ? t(dir > 0 ? 'dash2.why.allBull' : 'dash2.why.allBear', { n: have.length })
      : t(dir > 0 ? 'dash2.why.someBull' : 'dash2.why.someBear', { n: have.length, k: agree })
    return { list, dir, label, summary, agree, total: have.length }
  }, [trend, tech, senti, fund, showFund, t])
}

// 圆弧：从正上方顺时针为正 / arc from 12 o'clock, clockwise positive (degrees)
export function arc(cx: number, cy: number, r: number, a0: number, a1: number): string {
  const p = (a: number) => { const rad = (a - 90) * Math.PI / 180; return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)] }
  const [x0, y0] = p(a0), [x1, y1] = p(a1)
  const large = Math.abs(a1 - a0) > 180 ? 1 : 0
  const sweep = a1 > a0 ? 1 : 0
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${large} ${sweep} ${x1.toFixed(2)} ${y1.toFixed(2)}`
}

function WhyTile(props: Parameters<typeof useFactors>[0] & { trend: Trend | undefined; inline?: boolean }) {
  const { t } = useTranslation()
  const c = useFactors(props)
  return (
    <div className={props.inline ? 'dsh-fx-why' : 'dsh-tile dsh-hero-why'}>
      <div className="dsh-why-head">
        <WhyRing c={c} />
        <div className="dsh-why-verdict">
          <p className="dsh-eyebrow">{t('dash2.why.title')}</p>
          <p className={`dsh-verdict ${cls(c.dir)}`}>{c.label}<DirIc d={c.dir} /></p>
          {c.summary && <p className="dsh-why-sum">{c.summary}</p>}
          <p className="dsh-why-key" aria-hidden="true">
            <span><i className="dsh-k dsh-down" />{t('dash2.why.keyLeft')}</span>
            <span><i className="dsh-k dsh-up" />{t('dash2.why.keyRight')}</span>
          </p>
        </div>
      </div>
      <WhyList c={c} />
      <TfStrip trend={props.trend} />
    </div>
  )
}

export type Confluence = ReturnType<typeof useFactors>

// 方向共振的四圈环：每圈一项依据，往右看多、往左看空 / the four-ring confluence gauge
export function WhyRing({ c }: { c: Confluence }) {
  const { t } = useTranslation()
  const R = [66, 52.5, 39, 25.5], SW = 10
  const aria = `${t('dash2.why.title')}：${c.label}，${c.summary}。` + c.list.map((f) => `${f.label} ${f.text}`).join('；')
  return (
        <div className="dsh-ring-box">
          <svg className="dsh-ring" viewBox="0 0 160 160" role="img" aria-label={aria}>
            {c.list.map((f, i) => {
              const r = R[i], off = (SW / 2) / r * 180 / Math.PI
              const sg = (f.v ?? 0) < 0 ? -1 : 1, mag = Math.abs(f.v ?? 0) * 174
              return (
                <g key={f.k}>
                  <circle className="dsh-ring-track" cx="80" cy="80" r={r} />
                  {f.v != null && (
                    <path
                      className={`dsh-ring-arc ${cls(f.dir)}`}
                      pathLength={1}
                      style={{ '--i': i } as CSSProperties}
                      d={f.dir === 0 ? arc(80, 80, r, -0.4, 0.4) : arc(80, 80, r, sg * off, sg * Math.max(off + 0.8, mag))}
                    />
                  )}
                </g>
              )
            })}
          </svg>
          <span className="dsh-ring-mid num" aria-hidden="true">{c.dir ? `${c.agree}/${c.total}` : '–'}</span>
        </div>
  )
}

export function WhyList({ c }: { c: Confluence }) {
  return (
      <ul className="dsh-why-list">
        {c.list.map((f) => (
          <li key={f.k}>
            <span className={`dsh-f-ic ${f.v == null ? 'dsh-na' : cls(f.dir)}`}><DirIc d={f.v == null ? 0 : f.dir} /></span>
            <span className="dsh-f-k">{f.label}</span>
            <span className="dsh-f-v" title={f.note}>{f.text}</span>
          </li>
        ))}
      </ul>
  )
}

export function TfStrip({ trend }: { trend: Trend | undefined }) {
  const { t } = useTranslation()
  return (
      <div className="dsh-tf" role="list" aria-label={t('dash2.why.tfs')}>
        {TREND_TFS.map((tf) => {
          const v = trend?.timeframes?.[tf]
          const d = v === 'UP' ? 1 : v === 'DOWN' ? -1 : 0
          return (
            <span key={tf} role="listitem" className={`dsh-tf-c ${cls(d)}`} aria-label={`${tf} ${t(d > 0 ? 'dash2.why.tfUp' : d < 0 ? 'dash2.why.tfDown' : 'dash2.why.tfFlat')}`}>
              <small>{tf}</small><DirIc d={d} />
            </span>
          )
        })}
      </div>
  )
}

/* ───────── 可执行信号 / executable signal ───────── */

export function useNow(ms: number) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), ms); return () => window.clearInterval(id) }, [ms])
  return now
}

export function Ttl({ expireAt, label }: { expireAt: string | null; label: string }) {
  const now = useNow(1000)
  const end = parseTime(expireAt)?.getTime() ?? NaN
  const left = Number.isFinite(end) ? Math.max(0, end - now) : null
  const p = left == null ? 1 : Math.min(1, left / SIGNAL_LIFESPAN_MS)
  const warn = left != null && left <= EXPIRING_THRESHOLD_MS
  const s = left == null ? null : Math.ceil(left / 1000)
  const txt = s == null ? '--:--' : `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
  return (
    <span className={`dsh-ttl${warn ? ' dsh-warn' : ''}`} style={{ '--p': p } as CSSProperties} title={label}>
      <svg viewBox="0 0 20 20" aria-hidden="true"><circle className="dsh-ttl-t" cx="10" cy="10" r="8" /><circle className="dsh-ttl-p" cx="10" cy="10" r="8" /></svg>
      <span className="sr-only">{label}</span>
      <span className="num">{txt}</span>
    </span>
  )
}

function SigTile({ symbol, signal, hourRate, onTrade, urgent, onFocus }: {
  symbol: string
  signal: DisplaySignal | null
  hourRate: HourRate | null
  onTrade: (s: DisplaySignal) => void
  urgent: string | null
  onFocus: (s: string) => void
}) {
  const { t } = useTranslation()
  const q = useGlobalQuote(signal?.symbol ?? symbol)
  if (!signal) {
    return (
      <div className="dsh-tile dsh-hero-sig">
        <p className="dsh-eyebrow">{t('dash2.sig.title')}</p>
        <div className="dsh-sig-empty">
          <span className="dsh-empty-ic"><Ic n="signal" /></span>
          <p>{t('dash2.sig.none', { sym: displaySymbol(symbol) })}</p>
          <small>{t('dash2.sig.noneSub')}</small>
          {urgent && urgent !== symbol && (
            <button className="dsh-btn dsh-ghost" type="button" onClick={() => onFocus(urgent)}>
              {t('dash2.sig.goto', { sym: displaySymbol(urgent) })}<Ic n="arrow" />
            </button>
          )}
        </div>
      </div>
    )
  }
  const locked = signal.locked
  const buy = signal.side === 'BUY'
  const dec = priceDecimals(signal.entry, signal.stopLoss, signal.takeProfit)
  const rr = locked ? locked.rr : calcRiskReward(signal.symbol, signal.entry, signal.stopLoss, signal.takeProfit)?.rr ?? null
  const px = q?.bid ?? null
  const { entry, stopLoss: sl, takeProfit: tp } = signal
  const span = sl != null && tp != null ? tp - sl : null
  const e = locked ? (locked.riskFrac ?? 0.33) : span && entry != null ? Math.min(1, Math.max(0, (entry - sl!) / span)) : 0.33
  const p = !locked && span && px != null ? Math.min(1, Math.max(0, (px - sl!) / span)) : e
  const lv = (v: number | null, seed: string) => (locked ? <LockedPx symbol={signal.symbol} seed={`${signal.id}:${seed}`} /> : fmtPrice(v, dec))
  const diff = (v: number | null) => (locked || v == null || entry == null ? null : v - entry)
  const signedDiff = (d: number | null) => (d == null ? '' : (d > 0 ? '+' : '−') + fmtPrice(Math.abs(d), dec))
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
      <p className="dsh-sig-sub"><StratName name={signal.indicator} fallback={t('signals.indicatorNone')} /> · <span className="num">{fmtIssueClock(signal.createdAt)}</span></p>
      <dl className="dsh-lv">
        <div><dt>{t('dash2.sig.entry')}</dt><dd className="num">{lv(entry, 'e')}</dd></div>
        <div><dt>{t('dash2.sig.sl')}</dt><dd className="num">{diff(sl) != null && <small className="dsh-is-down">{signedDiff(diff(sl))}</small>}{lv(sl, 'sl')}</dd></div>
        <div><dt>{t('dash2.sig.tp')}</dt><dd className="num">{diff(tp) != null && <small className="dsh-is-up">{signedDiff(diff(tp))}</small>}{lv(tp, 'tp')}</dd></div>
      </dl>
      <div className="dsh-track-box" style={{ '--e': e.toFixed(4), '--p': p.toFixed(4) } as CSSProperties} role="img" aria-label={t('dash2.sig.trackLabel', { rr: rr != null ? `1:${rr.toFixed(2)}` : '—' })}>
        <div className="dsh-track"><span className="dsh-track-risk" /><span className="dsh-track-rew" /><i className="dsh-track-entry" /><i className="dsh-track-dot" /></div>
        <div className="dsh-track-legend"><span>{t('dash2.sig.sl')}</span><span className="num">{t('dash2.sig.rr')} {rr != null ? `1:${rr.toFixed(2)}` : '—'}</span><span>{t('dash2.sig.tp')}</span></div>
      </div>
      {hourRate && (
        <p className={`dsh-sig-when dsh-${hourRate.grade}`}>
          <Ic n="clock" />
          <span>{t('dash2.sig.now')} <b className="num">{(hourRate.rate * 100).toFixed(1)}%</b></span>
          <span className="dsh-grade">{t(`dash2.sig.grade_${hourRate.grade}`)}</span>
        </p>
      )}
      {/* data-signal-id：和原来的下单钮一样，游客预览靠它接管点击 / kept for the guest preview */}
      <button className="dsh-btn dsh-primary" type="button" data-signal-id={signal.id} onClick={() => onTrade(signal)}>
        {locked ? t('guest.unlockTrade') : t('dash2.sig.order', { side: buy ? t('common.buy') : t('common.sell'), sym: displaySymbol(signal.symbol) })}
      </button>
    </div>
  )
}

/* ───────── 拼在一起 / together ───────── */

export default function FocusHero(props: {
  symbol: string
  refs: ReturnType<typeof useDayRefs>
  series: { t: number; v: number }[]
  range: RangeKey
  onRange: (r: RangeKey) => void
  onPrev: () => void
  onNext: () => void
  prevSym?: string | null
  nextSym?: string | null
  signal: DisplaySignal | null
  trend: Trend | undefined
  tech: TechSummary | null
  senti: SentimentRatio | null
  fund: FundBias | null
  showFund: boolean
  hourRate: HourRate | null
  onTrade: (s: DisplaySignal) => void
  urgent: string | null
  onFocus: (s: string) => void
  picker: ReactNode
}) {
  const { t } = useTranslation()
  return (
    <section className="dsh-hero" aria-label={t('dash2.hero.label')}>
      {/* 手机上方向共振放进主卡、价格和走势图之间（12-21），电脑版照旧是右边单独一块；两处各渲一份，CSS 按宽度只显示一处
          phone: the confluence sits inside the main card between price and chart; desktop keeps its own tile */}
      <ChartTile {...props} why={<WhyTile key={props.symbol} inline trend={props.trend} tech={props.tech} senti={props.senti} fund={props.fund} showFund={props.showFund} />} />
      <WhyTile key={props.symbol} trend={props.trend} tech={props.tech} senti={props.senti} fund={props.fund} showFund={props.showFund} />
      <SigTile symbol={props.symbol} signal={props.signal} hourRate={props.hourRate} onTrade={props.onTrade} urgent={props.urgent} onFocus={props.onFocus} />
    </section>
  )
}
