// 2.0 信号页「实时信号」：左边是队列，右边是选中那一条的依据（样稿 03 页面样稿/信号.html）。
// 队列：每条一张票据（品种、方向、剩余时间、入场 / 止损 / 止盈 / 盈亏比、现价在止损和止盈之间的位置）；
//       已经结束的落进「刚结束」，写明命中止盈、命中止损还是追踪中断。
// 依据：K 线上画着这条信号；按 0.10 手打到止损、止盈各是多少钱；方向共振；此刻胜率；下一条财经数据。
// 下单和「在图表中打开」都在这里。窄屏（≤1099px）右边那一半收进票据里：点哪一条就在原地展开。
// FREE 套餐只看得到已过期的信号，上面一块升级提示（和原来一样）。
//
// Live tab of the 2.0 signals page: the queue on the left, the selected signal's evidence on the
// right; on narrow screens the evidence opens inside the tapped ticket.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router-dom'
import { econApi, fundamentalsApi } from '../../api/client'
import type { EconGroup } from '../../api/econTypes'
import type { AdminStrategyWinRate, FundBias, Signal, SignalResult, UserPlan } from '../../api/types'
import { calcRiskReward, displaySymbol, parseTime } from '../../api/utils'
import { useSentiment } from '../../api/useSentiment'
import { useAuth } from '../../store/auth'
import { useGlobalQuote, useLive } from '../../store/live'
import LQ from '../../lib/liquid/liquid.js'
import { usePrefs } from '../../store/prefs'
import { addDays, dayKey, isPast, rowsOf, ymd } from '../admin/econ/econShared'
import { useChartSpec } from '../charts/pro/symbolMeta'
import SymbolLogo from '../charts/pro/SymbolLogo'
import { useTechSummaries } from '../charts/tech/useTech'
import { previewRisk } from '../order/orderMath'
import { useNewSignalIds } from '../signals/hooks'
import type { DisplaySignal } from '../signals/SignalView'
import { useSteadyList } from '../signals/useSteadyList'
import { bestWorstHours, fmtHourRange } from '../winrate/shared'
import { digitsOf, fmtPrice } from '../dash2/data'
import { TfStrip, Ttl, WhyList, WhyRing, cls, useFactors, useNow } from '../dash2/FocusHero'
import Ic, { DirIc } from '../dash2/Ic'
import FilterMenu from './FilterMenu'
import SigKChart, { K_TFS, type KTf } from './SigKChart'
import { useSignalFilters, type SortKey } from './useSignalFilters'
import StratName from '../signals/StratName'
import { useStrategyName } from '../../store/guides'
import { UPGRADE_CONTACT } from '../../utils/upgradeContact'

const STACK_MQ = '(max-width: 1099px)'
const pad2 = (n: number) => String(n).padStart(2, '0')
const clockOf = (iso: string | null | undefined) => { const d = parseTime(iso); return d ? `${pad2(d.getHours())}:${pad2(d.getMinutes())}` : '--:--' }

function useStack() {
  const [m, setM] = useState(() => typeof window !== 'undefined' && window.matchMedia(STACK_MQ).matches)
  useEffect(() => {
    const q = window.matchMedia(STACK_MQ)
    const on = () => setM(q.matches)
    q.addEventListener ? q.addEventListener('change', on) : q.addListener(on)
    return () => { q.removeEventListener ? q.removeEventListener('change', on) : q.removeListener(on) }
  }, [])
  return m
}

function sideTag(side: 'BUY' | 'SELL', t: (k: string) => string, short = false) {
  const buy = side === 'BUY'
  return <span className={`dsh-side ${buy ? 'dsh-up' : 'dsh-down'}`}>{short ? (buy ? t('sig2.buyShort') : t('sig2.sellShort')) : buy ? t('common.buy') : t('common.sell')}</span>
}

// 结果小牌的色调类名带 res- 前缀：.dsh-tp 是交易页根节点的类（带 40px 下内边距），撞上就会把小牌撑成一大块
// Tone classes carry a res- prefix: .dsh-tp is the trade page root (40px bottom padding) and used to blow the chip up
const RES: Record<SignalResult, [string, string, string]> = {
  HIT_TP: ['dsh-res-tp', 'check', 'sig2.res.tp'],
  HIT_SL: ['dsh-res-sl', 'x', 'sig2.res.sl'],
  STALE: ['dsh-res-lost', 'flat', 'sig2.res.lost'],
  PENDING: ['dsh-res-pend', 'clock', 'sig2.res.pend'],
}
function ResChip({ r }: { r: SignalResult }) {
  const { t } = useTranslation()
  const [c, ic, k] = RES[r] ?? RES.PENDING
  // 「追踪中断，未计入胜率」后半句手机上收起（样稿 .res-x）/ the tail of the "tracking lost" text hides on phones
  return (
    <span className={`dsh-res ${c}`}><Ic n={ic} />
      <span>{r === 'STALE' ? <>{t('sig2.res.lostHead')}<span className="dsh-res-x">{t('sig2.res.lostTail')}</span></> : t(k)}</span>
    </span>
  )
}

function agoText(t: (k: string, o?: Record<string, unknown>) => string, ms: number) {
  const m = Math.max(0, Math.floor(ms / 60_000))
  return m < 1 ? t('sig2.justNow') : m < 60 ? t('sig2.minAgo', { n: m }) : t('sig2.hrAgo', { n: Math.floor(m / 60) })
}
function Ago({ iso }: { iso: string }) {
  const { t } = useTranslation()
  const now = useNow(15_000)
  return <>{agoText(t, now - (parseTime(iso)?.getTime() ?? now))}</>
}
// 「刚结束」里写多久之前结束的（样稿「4 分钟前结束」）/ "ended 4 min ago" in the just-ended list
function EndedAgo({ iso }: { iso: string | null | undefined }) {
  const { t } = useTranslation()
  const now = useNow(15_000)
  const at = parseTime(iso)?.getTime()
  return <>{at == null ? t('sig2.endedAt', { t: '--:--' }) : t('sig2.endedAgo', { ago: agoText(t, now - at) })}</>
}

function rrOf(s: Signal): string {
  if (s.locked?.rr != null) return `1 : ${s.locked.rr.toFixed(2)}`
  const r = s.entry != null && s.stopLoss != null && s.takeProfit != null ? calcRiskReward(s.symbol, s.entry, s.stopLoss, s.takeProfit) : null
  return r?.rr != null ? `1 : ${r.rr.toFixed(2)}` : '—'
}
const between = (e: number, sl: number, tp: number) => (tp === sl ? 0.5 : Math.min(1, Math.max(0, (e - sl) / (tp - sl))))

// 「新」只给真的刚发出的：我的策略那一批比平台信号晚到，老信号也会被当成新来的 / only truly recent signals count as new
const isRecent = (iso: string) => Date.now() - (parseTime(iso)?.getTime() ?? 0) < 2 * 60_000

// 第一次之后才出现的 id，亮 ms 毫秒 / ids that appear after the first render, flagged for ms
function useFreshIds(list: Signal[], ms: number): Set<string> {
  const [seen, setSeen] = useState(() => ({ list, ids: new Set(list.map((s) => s.id)) }))
  const [fresh, setFresh] = useState<Set<string>>(() => new Set())
  if (seen.list !== list) {
    const add = list.filter((s) => !seen.ids.has(s.id)).map((s) => s.id)
    setSeen({ list, ids: new Set([...seen.ids, ...list.map((s) => s.id)]) })
    if (add.length && !LQ.calm) setFresh(new Set([...fresh, ...add]))
  }
  useEffect(() => {
    if (!fresh.size) return
    const id = window.setTimeout(() => setFresh(new Set()), ms)
    return () => window.clearTimeout(id)
  }, [fresh, ms])
  return fresh
}

/* ───────── 队列 / queue ───────── */

const Ticket = memo(function Ticket({ s, sel, live, fresh, out, onSel, onTrade, children }: {
  s: Signal; sel: boolean; live: boolean; fresh: boolean; out?: boolean
  onSel: (id: string) => void; onTrade: (s: Signal) => void; children?: ReactNode
}) {
  const { t } = useTranslation()
  const q = useGlobalQuote(s.symbol)
  const d = digitsOf(q, 2)
  const has = s.entry != null && s.stopLoss != null && s.takeProfit != null
  const e = has ? between(s.entry!, s.stopLoss!, s.takeProfit!) : 0.5
  const p = has && q?.bid != null ? between(q.bid, s.stopLoss!, s.takeProfit!) : e
  const cell = (k: string, v: string) => <span className="num"><small>{k}</small>{v}</span>
  // 到期：先把高度定死，再收到 0（样稿 expire()）/ expiring: pin the height, then collapse it to 0
  const li = useRef<HTMLLIElement>(null)
  useLayoutEffect(() => {
    const el = li.current
    if (!out || !el) return
    el.style.height = el.offsetHeight + 'px'
    void el.offsetWidth
    el.style.height = '0px'
  }, [out])
  return (
    <li ref={li} className={`dsh-tk${sel ? ' dsh-is-sel' : ''}${fresh ? ' dsh-is-new' : ''}${live ? '' : ' dsh-is-done'}${out ? ' dsh-is-out' : ''}`} data-id={s.id} aria-hidden={out || undefined}>
      <button className="dsh-tk-main" type="button" aria-pressed={sel} onClick={() => onSel(s.id)}>
        <SymbolLogo symbol={s.symbol} size={38} />
        <span className="dsh-tk-id">
          <b>{displaySymbol(s.symbol)}{sideTag(s.side, t)}{fresh && <span className="dsh-tk-fresh">{t('sig2.fresh')}</span>}</b>
          <small><StratName name={s.indicator} fallback={t('signals.indicatorNone')} /> · {live ? <Ago iso={s.createdAt} /> : t('sig2.issuedAt', { t: clockOf(s.createdAt) })}</small>
        </span>
        <span className="dsh-tk-ttl">{live ? <Ttl expireAt={s.expireAt} label={t('dash2.sig.ttl')} /> : <ResChip r={s.result} />}</span>
        <span className="dsh-tk-lv">
          {cell(t('dash2.sig.entry'), fmtPrice(s.entry, d))}
          {cell(t('dash2.sig.sl'), fmtPrice(s.stopLoss, d))}
          {cell(t('dash2.sig.tp'), fmtPrice(s.takeProfit, d))}
          {cell(t('dash2.sig.rr'), rrOf(s))}
        </span>
        {live ? (
          <span className="dsh-track-box dsh-tk-tr" style={{ '--e': e.toFixed(4), '--p': p.toFixed(4) } as CSSProperties} role="img" aria-label={t('sig2.trackAria')}>
            <span className="dsh-track"><span className="dsh-track-risk" /><span className="dsh-track-rew" /><i className="dsh-track-entry" /><i className="dsh-track-dot" /></span>
          </span>
        ) : <span className="dsh-tk-late">{t('signals.proSawFirst')}</span>}
      </button>
      {live && (
        <button className="dsh-tk-go" type="button" aria-haspopup="dialog" data-signal-id={s.id}
          aria-label={t('dash2.sig.order', { side: s.side === 'BUY' ? t('common.buy') : t('common.sell'), sym: displaySymbol(s.symbol) })}
          onClick={() => onTrade(s)}>{t('signals.trade')}</button>
      )}
      <div className="dsh-tk-more">{children}</div>
    </li>
  )
})

function EndedRow({ s, sel, fresh, onSel, children }: { s: Signal; sel: boolean; fresh?: boolean; onSel: (id: string) => void; children?: ReactNode }) {
  const { t } = useTranslation()
  return (
    <li className={`dsh-en${sel ? ' dsh-is-sel' : ''}${fresh ? ' dsh-is-new' : ''}`} data-id={s.id}>
      <button className="dsh-en-row" type="button" aria-pressed={sel} onClick={() => onSel(s.id)}>
        {sideTag(s.side, t, true)}
        <span className="dsh-sr-id"><b>{displaySymbol(s.symbol)}</b><small><StratName name={s.indicator} fallback={t('signals.indicatorNone')} /> · <EndedAgo iso={s.resolvedAt ?? s.expireAt} /></small></span>
        <ResChip r={s.result} />
      </button>
      <div className="dsh-en-more">{children}</div>
    </li>
  )
}

/* ───────── 依据 / evidence ───────── */

function useNextEvent(symbol: string) {
  const { i18n } = useTranslation()
  const zh = i18n.language.startsWith('zh')
  const [items, setItems] = useState<EconGroup[] | null>(null)
  useEffect(() => {
    let alive = true
    econApi.calendar(ymd(addDays(new Date(), -1)), 3, 2).then((r) => { if (alive) setItems(r.public ? r.items : null) }).catch(() => {})
    return () => { alive = false }
  }, [])
  const now = useNow(30_000)
  return useMemo(() => {
    if (!items) return null
    const today = ymd(new Date(now))
    const up = items.filter((g) => g.status !== 'cancelled' && g.at && !isPast(g, now) && dayKey(g) <= ymd(addDays(new Date(now), 1)) && dayKey(g) >= today)
      .sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''))
    const hit = up.find((g) => { const c = (g.currency ?? g.country ?? '').toUpperCase(); return !!c && symbol.toUpperCase().includes(c) })
    const g = hit ?? up[0]
    if (!g) return null
    const row = rowsOf(g, zh).sort((a, b) => b.importance - a.importance)[0]
    return { g, affects: !!hit, title: row?.label ?? g.releases[0]?.name ?? g.key, ccy: g.currency ?? g.country ?? '' }
  }, [items, now, symbol, zh])
}

function Countdown({ to }: { to: number }) {
  const now = useNow(1000)
  const s = Math.max(0, Math.round((to - now) / 1000))
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60
  return <b className="num">{h > 0 ? `${h}:${pad2(m)}:${pad2(ss)}` : `${pad2(m)}:${pad2(ss)}`}</b>
}

function Detail({ s, live, wr, fund, onTrade, tf, setTf }: {
  s: Signal; live: boolean; wr: AdminStrategyWinRate | null; fund: FundBias | null; onTrade: (s: Signal) => void; tf: KTf; setTf: (v: KTf) => void
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { trends } = useLive()
  const { sentiment } = useSentiment()
  const sn = useStrategyName()
  const q = useGlobalQuote(s.symbol)
  const spec = useChartSpec(s.symbol).data
  const d = digitsOf(q, spec?.digits ?? 2)
  const tech = useTechSummaries(s.symbol, ['60'] as const, true)['60'] ?? null
  // 四项依据一项不少（样稿四圈四行）：拿不到的那项照样稿写「暂无数据」，不整行拿掉
  // All four factors always show, as in the sample; one we have no value for reads "no data" instead of vanishing
  const c = useFactors({ trend: trends[s.symbol], tech, senti: sentiment[s.symbol] ?? null, fund, showFund: true })
  const ev = useNextEvent(s.symbol)
  const [leg, setLeg] = useState<{ o: number; h: number; l: number; c: number; ema: number | null } | null>(null)
  const locked = !!s.locked || s.entry == null || s.stopLoss == null || s.takeProfit == null
  const risk = !locked ? previewRisk(s.symbol, '0.10', s.entry, s.stopLoss, s.takeProfit, spec ? { contractSize: spec.contractSize ?? undefined, tickSize: spec.tickSize ?? undefined, tickValue: spec.tickValue ?? undefined } : null) : null
  const want = s.side === 'BUY' ? 1 : -1
  const ag = c.dir === 0 ? ['dsh-na', 'flat', 'sig2.agreeNa'] : c.dir === want ? ['dsh-yes', 'check', 'sig2.agreeYes'] : ['dsh-no', 'bolt', 'sig2.agreeNo']
  const levels = useMemo(() => (locked ? null : { entry: s.entry!, sl: s.stopLoss!, tp: s.takeProfit!, bornMs: parseTime(s.createdAt)?.getTime() ?? 0, endMs: live ? null : parseTime(s.resolvedAt ?? s.expireAt)?.getTime() ?? null, side: s.side }), [locked, s, live])

  // 此刻胜率：这个策略在这个品种上、此刻这个钟点的历史胜率 / this hour's historical rate
  const now = useNow(60_000)
  const symRow = wr?.strategies.find((x) => x.strategy === s.indicator)?.symbols.find((x) => x.symbol === s.symbol)
  const hourly = symRow?.total.hourly ?? null
  const off = -new Date(now).getTimezoneOffset()
  const bars = useMemo(() => Array.from({ length: 24 }, (_, lh) => {
    const c2 = hourly?.[Math.floor((((lh * 60 - off) / 60) % 24 + 24) % 24)]
    const n = c2 ? c2.tp + c2.sl : 0
    return n > 0 ? c2!.tp / n : null
  }), [hourly, off])
  const nowH = new Date(now).getHours()
  const cur = bars[nowH]
  const grade = cur == null ? 'none' : cur * 100 >= 51 ? 'good' : cur * 100 >= 40 ? 'mid' : 'bad'
  const { best } = bestWorstHours(hourly, new Date(now))

  const dist = q?.bid != null && s.entry != null ? (q.bid - s.entry) * want : null
  const diff = (v: number) => `${v >= 0 ? '+' : '−'}${fmtPrice(Math.abs(v), d)}`
  const cellRow = (k: string, note: ReactNode, v: ReactNode) => <div><dt>{k}{note}</dt><dd className="num">{v}</dd></div>

  return (
    <article className="dsh-sd" aria-label={t('sig2.selected')}>
      <header className="dsh-sd-head">
        <div className="dsh-sd-id">
          <SymbolLogo symbol={s.symbol} size={46} />
          <div>
            <h2>{displaySymbol(s.symbol)}{sideTag(s.side, t)}</h2>
            <p>{t(`signals.symbolNames.${s.symbol}`, { defaultValue: '' }) && <>{t(`signals.symbolNames.${s.symbol}`)} · </>}<StratName name={s.indicator} fallback={t('signals.indicatorNone')} /> · {live ? <><Ago iso={s.createdAt} />{t('sig2.issued')}</> : t('sig2.issuedAt', { t: clockOf(s.createdAt) })}</p>
          </div>
        </div>
        {live
          ? <div className="dsh-sd-ttl"><small aria-hidden="true">{t('dash2.sig.ttl')}</small><Ttl expireAt={s.expireAt} label={t('dash2.sig.ttl')} /></div>
          : <div className="dsh-sd-ttl"><small>{t('sig2.endedAt', { t: clockOf(s.resolvedAt ?? s.expireAt) })}</small><ResChip r={s.result} /></div>}
      </header>
      <div className="dsh-sd-act">
        {live ? (
          risk && risk.riskUsd != null && risk.rewardUsd != null ? (
            <p className="dsh-sd-risk">
              {t('sig2.at010')}<b className="num">0.10</b>{t('sig2.lots')}{t('sig2.hitSl')}<b className="num dsh-is-down">−${Math.abs(risk.riskUsd).toFixed(2)}</b><i />{t('sig2.hitTp')}<b className="num dsh-is-up">+${Math.abs(risk.rewardUsd).toFixed(2)}</b>
            </p>
          ) : <p className="dsh-sd-risk" />
        ) : <p className="dsh-sd-risk">{t('sig2.endedNote')}</p>}
        <Link className="dsh-btn dsh-ghost dsh-sd-open" to={`/charts?symbol=${encodeURIComponent(s.symbol)}`}>{t('sig2.openChart')}<Ic n="right" /></Link>
        {live
          ? <button className="dsh-btn dsh-primary dsh-sd-go" type="button" aria-haspopup="dialog" data-signal-id={s.id} onClick={() => onTrade(s)}>
              {t('dash2.sig.order', { side: s.side === 'BUY' ? t('common.buy') : t('common.sell'), sym: displaySymbol(s.symbol) })}
            </button>
          : <button className="dsh-btn dsh-sd-off" type="button" disabled>{t('signals.expired')}</button>}
      </div>
      <div className="dsh-sd-kbar">
        <div className="dsh-sgm dsh-sm" role="group" aria-label={t('sig2.ktf')}>
          {K_TFS.map((x) => <button key={x} type="button" aria-pressed={tf === x} onClick={() => setTf(x)}>{x}</button>)}
        </div>
        <p className="dsh-sd-leg num" aria-hidden="true">
          {leg && <>
            <span>{t('sig2.o')}<b>{fmtPrice(leg.o, d)}</b></span><span>{t('sig2.h')}<b>{fmtPrice(leg.h, d)}</b></span>
            <span>{t('sig2.l')}<b>{fmtPrice(leg.l, d)}</b></span><span>{t('sig2.c')}<b>{fmtPrice(leg.c, d)}</b></span>
            <span className="dsh-ma">EMA20<b>{leg.ema == null ? '–' : fmtPrice(leg.ema, d)}</b></span>
          </>}
        </p>
      </div>
      <SigKChart symbol={s.symbol} tf={tf} levels={levels} digits={d} onLegend={setLeg} />
      <dl className="dsh-sd-lv">
        {cellRow(t('dash2.sig.entry'), null, fmtPrice(s.entry, d))}
        {cellRow(t('dash2.sig.sl'), !locked && <small className="num dsh-is-down">{diff(-Math.abs(s.entry! - s.stopLoss!))}</small>, fmtPrice(s.stopLoss, d))}
        {cellRow(t('dash2.sig.tp'), !locked && <small className="num dsh-is-up">{diff(Math.abs(s.takeProfit! - s.entry!))}</small>, fmtPrice(s.takeProfit, d))}
        {cellRow(t('dash2.sig.rr'), null, rrOf(s))}
        {cellRow(t('sig2.now'), dist != null && <small className={`num ${dist >= 0 ? 'dsh-is-up' : 'dsh-is-down'}`}>{t('sig2.fromEntry', { v: diff(dist) })}</small>, fmtPrice(q?.bid, d))}
      </dl>
      <div className="dsh-sd-info">
        {!live && <p className="dsh-sd-now">{t('sig2.nowNote')}</p>}
        <section className="dsh-sd-box">
          <h3>{t('dash2.why.title')}<span className={`dsh-agree ${ag[0]}`}><Ic n={ag[1]} />{t(ag[2])}</span></h3>
          <div className="dsh-sd-why">
            <WhyRing c={c} />
            <div className="dsh-why-verdict">
              <p className={`dsh-verdict ${cls(c.dir)}`}>{c.label}<DirIc d={c.dir} /></p>
              {c.summary && <p className="dsh-why-sum">{c.summary}</p>}
            </div>
            <WhyList c={c} />
          </div>
          <TfStrip trend={trends[s.symbol]} />
        </section>
        <section className="dsh-sd-box">
          <h3>{t('dash2.sig.now')}<span><StratName name={s.indicator} /> × {displaySymbol(s.symbol)}</span></h3>
          {hourly ? (
            <>
              <div className="dsh-sd-wr">
                <p className="dsh-big num">{cur == null ? '—' : (cur * 100).toFixed(1)}{cur != null && <small>%</small>}</p>
                <p className="dsh-wr-cap"><b>{fmtHourRange(nowH * 60)}</b><span className={`dsh-${grade}`}>{t(`dash2.wr.grade_${grade}`)}</span></p>
              </div>
              <div className="dsh-bars" role="img" aria-label={t('dash2.wr.barsAria', { st: sn(s.indicator), sym: s.symbol, r: cur == null ? '—' : (cur * 100).toFixed(1) + '%' })}>
                <i className="dsh-bars-ref" style={{ bottom: `${(0.5 / 0.8) * 100}%` }}><em className="num">50%</em></i>
                {bars.map((v, h) => <span key={h} className={`dsh-bar${h === nowH ? ' dsh-now' : ''}`} style={{ '--v': v == null ? 0 : Math.min(1, v / 0.8).toFixed(3) } as CSSProperties} title={`${pad2(h)}:00 · ${v == null ? t('dash2.wr.noData') : (v * 100).toFixed(1) + '%'}`} />)}
              </div>
              {best.length > 0 && (
                <p className="dsh-sd-best"><span>{t('sig2.bestHours')}</span>
                  {best.map((h) => <span key={h.localMinutes} className={`dsh-hr dsh-${h.rate * 100 >= 51 ? 'good' : h.rate * 100 >= 40 ? 'mid' : 'bad'}`}><span className="num">{fmtHourRange(h.localMinutes)}</span><b className="num">{(h.rate * 100).toFixed(1)}%</b></span>)}
                </p>
              )}
            </>
          ) : <p className="dsh-sd-nowr">{t('sig2.noWr')}</p>}
          {ev && (
            <button type="button" className={ev.affects ? 'dsh-cal-warn' : 'dsh-sd-ev'}
              onClick={() => navigate(`/calendar?${new URLSearchParams({ day: dayKey(ev.g), focus: ev.g.key })}`)}>
              <Ic n={ev.affects ? 'bolt' : 'cal'} />
              <span>{ev.affects ? t('sig2.evAffects', { title: ev.title, sym: displaySymbol(s.symbol) }) : t('sig2.evNext', { title: ev.title, ccy: ev.ccy })}</span>
              {ev.g.at && <Countdown to={(parseTime(ev.g.at)?.getTime() ?? NaN)} />}
            </button>
          )}
        </section>
      </div>
    </article>
  )
}

/* ───────── 整个页签 / the tab ───────── */

export default function SignalsLive({ signals, userPlan, activeSymbols, wr, onTrade, want, onMiss }: {
  signals: DisplaySignal[]
  userPlan: UserPlan | undefined
  activeSymbols: string[]
  wr: AdminStrategyWinRate | null
  onTrade: (s: DisplaySignal) => void
  /** 搜索品种选中的（n 每次都不同）/ a symbol picked in the shell search (n differs every time) */
  want?: { sym: string; n: number } | null
  onMiss?: (sym: string) => void
}) {
  const { t } = useTranslation()
  const isFree = userPlan === 'FREE'
  const f = useSignalFilters(signals, activeSymbols, isFree)
  const { items, recentlyShifted } = useSteadyList(f.queue, f.resetKey)
  const newIds = useNewSignalIds(signals)
  const stack = useStack()
  const { getPref, setPref } = usePrefs()
  const tf = (K_TFS as string[]).includes(getPref<string>('signals', 'ktf', 'M15')) ? getPref<KTf>('signals', 'ktf', 'M15') : 'M15'
  const setTf = (v: KTf) => setPref('signals', 'ktf', v)
  // undefined = 还没点过：宽屏右栏显示队列第一条；窄屏上卡片默认全部收起，点了才展开；null = 窄屏上收起了
  // undefined = untouched: wide screens show the first ticket in the side pane; on narrow screens every card starts collapsed; null = collapsed
  const [selId, setSelId] = useState<string | null | undefined>(undefined)
  const all = useMemo(() => [...items, ...f.ended], [items, f.ended])
  const first = items[0] ?? f.ended[0] ?? null
  const sel = (selId && all.find((s) => s.id === selId)) || (stack ? null : first)
  const liveIds = useMemo(() => new Set(isFree ? [] : items.map((s) => s.id)), [items, isFree])
  const pick = (id: string) => setSelId(stack && sel?.id === id ? null : id)
  const trade = (s: Signal) => { if (!recentlyShifted()) onTrade(s as DisplaySignal) }
  const listRef = useRef<HTMLDivElement>(null)
  // 搜索选了一个品种：队列里有它（且筛选放得过）就选中，没有就告诉页面 / select the picked symbol's live signal, or report a miss
  useEffect(() => {
    // 只认刚选的那一下：换页签回来重新挂载时不再选一遍 / only a fresh pick; a remount after a tab switch doesn't replay it
    if (!want || Date.now() - want.n > 3000) return
    const hit = isFree ? null : items.find((s) => s.symbol === want.sym)
    if (hit) setSelId(hit.id)
    else onMiss?.(want.sym)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [want?.n])

  // 基本面：开放给这个账号才去取；没开放的照样有这一行，写「暂无数据」
  // Fundamentals are fetched only when this account may see them; otherwise the row still shows, as "no data"
  const { user } = useAuth()
  const fundOn = !!user?.fundamentalsVisible
  const [fund, setFund] = useState<Record<string, FundBias>>({})
  useEffect(() => {
    if (!fundOn) return
    let alive = true
    fundamentalsApi.get().then((r) => {
      if (!alive) return
      const m: Record<string, FundBias> = {}
      for (const x of r.symbols ?? []) if (x.bias) m[x.symbol] = x.bias
      setFund(m)
    }).catch(() => {})
    return () => { alive = false }
  }, [fundOn])

  // 到期的票据先在原地收起（0.46 秒），收完再落进「刚结束」，落进去那一行亮一下（样稿 expire / .en.is-new）
  // An expiring ticket collapses in place first, then drops into "just ended", where its row flashes
  // 在渲染时就比对（不等 effect）：票据不会先消失一帧再回来 / diffed during render, so the ticket never blinks out for a frame
  const [leaving, setLeaving] = useState<{ s: Signal; i: number; at: number }[]>([])
  const [prevItems, setPrevItems] = useState<Signal[]>(items)
  if (prevItems !== items) {
    const now = new Set(items.map((s) => s.id)), ended = new Set(f.ended.map((s) => s.id)), at = Date.now()
    const gone = prevItems.map((s, i) => ({ s, i, at })).filter((x) => !now.has(x.s.id) && ended.has(x.s.id) && !leaving.some((l) => l.s.id === x.s.id))
    setPrevItems(items)
    if (gone.length && !LQ.calm) setLeaving([...leaving, ...gone])
  }
  useEffect(() => {
    if (!leaving.length) return
    const due = Math.max(0, Math.min(...leaving.map((x) => x.at + 480)) - Date.now())
    const id = window.setTimeout(() => setLeaving((l) => l.filter((x) => x.at + 480 > Date.now())), due)
    return () => window.clearTimeout(id)
  }, [leaving])
  const shownQueue = useMemo(() => {
    if (!leaving.length) return items.map((s) => ({ s, out: false }))
    const out = items.filter((s) => !leaving.some((x) => x.s.id === s.id)).map((s) => ({ s, out: false }))
    for (const x of [...leaving].sort((a, b) => a.i - b.i)) out.splice(Math.min(x.i, out.length), 0, { s: x.s, out: true })
    return out
  }, [items, leaving])
  const shownEnded = useMemo(() => (leaving.length ? f.ended.filter((s) => !leaving.some((x) => x.s.id === s.id)) : f.ended), [f.ended, leaving])
  const freshEnded = useFreshIds(shownEnded, 1600)

  // 窄屏展开时，把展开的那条滚到眼前 / on narrow screens, bring the opened ticket into view
  useEffect(() => {
    if (!stack || !selId) return
    const li = listRef.current?.querySelector(`li[data-id="${CSS.escape(selId)}"]`)
    if (li) window.requestAnimationFrame(() => li.scrollIntoView({ block: 'nearest', behavior: 'smooth' }))
  }, [stack, selId])

  const detail = (s: Signal) => <Detail key={s.id} s={s} live={liveIds.has(s.id)} wr={wr} fund={fund[s.symbol] ?? null} onTrade={trade} tf={tf} setTf={setTf} />
  const empty = (
    <li className="dsh-tk-empty">
      <span className="dsh-empty-ic"><Ic n={f.filtered ? 'layers' : 'signal'} /></span>
      <p>{f.filtered ? t('signals.noneForFilter') : t('sig2.noneTitle')}</p>
      <small>{f.filtered ? t('sig2.noneFilterSub') : t('sig2.noneSub')}</small>
      {f.filtered && <button className="dsh-btn dsh-ghost" type="button" onClick={f.clear}>{t('signals.clearFilters')}</button>}
    </li>
  )

  return (
    <>
      <Tools f={f} />
      <section className="dsh-sg-live" aria-label={t('signals.tabs.realtime')}>
        <div className="dsh-sg-q" ref={listRef}>
          {isFree && (
            <div className="dsh-sg-lock">
              <span className="dsh-lock-ic"><Ic n="lock" /></span>
              <div><b>{t('sig2.freeTitle')}</b><small>{t('sig2.freeSub')}</small></div>
              <Link className="dsh-btn dsh-primary" to={UPGRADE_CONTACT}>{t('nav.upgrade')}</Link>
            </div>
          )}
          <header className="dsh-q-h"><h2>{isFree ? t('sig2.expiredTitle') : t('dash2.sig.title')}</h2><span className="dsh-meta"><i className="dsh-lamp" />{t('sig2.watching')}</span></header>
          {f.filtered && !isFree && (
            <p className="dsh-f-note"><span>{t('signals.filterActive')}</span><button type="button" onClick={f.clear}>{t('signals.clearFilters')}</button></p>
          )}
          <ul className="dsh-tk-list">
            {shownQueue.length ? shownQueue.map(({ s, out }) => (
              <Ticket key={s.id} s={s} sel={!out && sel?.id === s.id} live={!isFree} fresh={newIds.has(s.id) && isRecent(s.createdAt)} out={out} onSel={pick} onTrade={trade}>
                {stack && !out && sel?.id === s.id ? detail(s) : null}
              </Ticket>
            )) : empty}
          </ul>
          {!isFree && f.hasResolved && (
            <>
              <header className="dsh-q-h"><h2>{t('sig2.endedTitle')}</h2><span className="dsh-meta">{t('sig2.endedMeta')}</span></header>
              {/* 「刚结束」自己的品种 / 策略选择 / the just-ended list's own symbol and strategy picks */}
              <div className="dsh-en-tools">
                <FilterMenu kind="sym" options={f.endedSymOptions} value={f.endedSyms} onChange={f.setEndedSyms} />
                <FilterMenu kind="strat" options={f.endedStratOptions} value={f.endedStrats} onChange={f.setEndedStrats} />
              </div>
              <ul className="dsh-ended">
                {shownEnded.length ? shownEnded.map((s) => (
                  <EndedRow key={s.id} s={s} sel={sel?.id === s.id} fresh={freshEnded.has(s.id)} onSel={pick}>
                    {stack && sel?.id === s.id ? detail(s) : null}
                  </EndedRow>
                )) : (
                  <li className="dsh-en-empty">
                    <p>{t('signals.noneForFilter')}</p>
                    {f.endedFiltered && <button className="dsh-btn dsh-ghost" type="button" onClick={f.clearEnded}>{t('signals.clearFilters')}</button>}
                  </li>
                )}
              </ul>
            </>
          )}
        </div>
        {!stack && (
          <div className="dsh-sg-side">
            {sel ? detail(sel) : (
              <div className="dsh-sd-none dsh-tile">
                <span className="dsh-empty-ic"><Ic n="signal" /></span>
                <p>{f.filtered ? t('signals.noneForFilter') : t('sig2.noneTitle')}</p>
                <small>{t('sig2.noneSideSub')}</small>
              </div>
            )}
          </div>
        )}
      </section>
    </>
  )
}

// 页签右边的筛选和排序；放进页面的页签条里 / filters and sort, rendered into the tab bar
function Tools({ f }: { f: ReturnType<typeof useSignalFilters> }) {
  const { t } = useTranslation()
  const [host, setHost] = useState<HTMLElement | null>(null)
  useEffect(() => { setHost(document.getElementById('dsh-sg-tools')) }, [])
  const body = (
    <>
      <FilterMenu kind="sym" options={f.symbolOptions} value={f.syms} onChange={f.setSyms} />
      <FilterMenu kind="strat" options={f.strategyOptions} value={f.strats} onChange={f.setStrats} />
      <div className="dsh-sgm" role="group" aria-label={t('signals.sortBy')}>
        {(['latest', 'expiry'] as SortKey[]).map((k) => (
          <button key={k} type="button" aria-pressed={f.sort === k} onClick={() => f.setSort(k)}>{t(`signals.sort.${k}`)}</button>
        ))}
      </div>
    </>
  )
  return host ? createPortal(body, host) : null
}

