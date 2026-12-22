// 2.0 月度交易报告（样稿 03 页面样稿/交易.html 的交易报告页签，assets/trade-more.js 的 rRep）。自上而下：
//   月份 + 一句话 + 本月徽章 → 本月净盈亏（累计线、最大回撤、综合评分和近三个月）+ 盈亏日历
//   → 分类报表（品种 / 时段 / 星期 / 时长 / 来源 / 行情）+ 自动标签（点一个看那几笔）
//   → 本月目标 / 纪律 / AI 点评 → 「最近」：周小结、和同类人比、每日亏损提醒。
// 数据都来自原来的报告接口（PersonaReport / PersonaOverview）；没有的数据那一块就按样稿的版式留空，不编数字。
//
// 2.0 monthly trading report (sample rRep in assets/trade-more.js): month bar with badges → net P/L with the running
// curve, score ring and the last three months + the P/L calendar → breakdowns + auto tags → goals / discipline / AI
// comment → "recent": weekly digest, same-persona comparison and the daily loss alert. Same report API as before;
// a block without data keeps the sample's layout and shows no invented numbers.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { personaApi } from '../../api/client'
import type {
  Persona, PersonaAlert, PersonaBucket, PersonaFeatures, PersonaGoalKey, PersonaPeers, PersonaReport, PersonaStreak, PersonaTag,
  PersonaTaggedTrade, PersonaTradeRef, PersonaWeek,
} from '../../api/personaTypes'
import { displaySymbol, localizeApiError } from '../../api/utils'
import { LOCALE_TAG, currentLang } from '../../i18n'
import { EMPTY } from '../../utils/format'
import { focusFromRef } from '../charts/trade/focusTrade'
import SymbolLogo from '../charts/pro/SymbolLogo'
import Ic from '../dash2/Ic'
import Switch from '../lq/LqSwitch'
import { GoalEditor } from './ReportExtras'
import { fmtMinutes, money, num, pct, type T } from './fmt'
import { AXES } from './personaMeta'
import { famTint } from './PersonaHero'

const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))
const tone = (v: number | null | undefined) => (v == null || Math.abs(v) < 0.005 ? '' : v > 0 ? 'dsh-is-up' : 'dsh-is-down')
const DAY = 86400000
const n0 = (v: number) => Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 })
/** 整数美元 / whole dollars */
const usd0 = (v: number | null | undefined, sign = true) => (v == null || !Number.isFinite(v) ? EMPTY : `${sign ? (v > 0.5 ? '+' : v < -0.5 ? '−' : '') : v < 0 ? '−' : ''}$${n0(v)}`)
const ms = (iso: string | null | undefined) => { const d = iso ? Date.parse(iso.length <= 10 ? `${iso}T00:00:00Z` : /Z|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`) : NaN; return Number.isFinite(d) ? d : NaN }
const utcDay = (t: number) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) }

/** 月份的短名字（「12月」/ "Dec"）；不是今年的带上年份 / short month name, with the year when not this year */
export function monName(period: string, lang?: string) {
  const [y, m] = period.split('-').map(Number)
  const tag = LOCALE_TAG[currentLang()] ?? lang
  try {
    const opt: Intl.DateTimeFormatOptions = y === new Date().getUTCFullYear() ? { month: 'short', timeZone: 'UTC' } : { year: 'numeric', month: 'short', timeZone: 'UTC' }
    return new Intl.DateTimeFormat(tag?.startsWith('th') ? `${tag}-u-ca-gregory` : tag, opt).format(new Date(Date.UTC(y, m - 1, 1)))
  } catch { return period }
}
const dayName = (d: number) => {
  try { return new Intl.DateTimeFormat(LOCALE_TAG[currentLang()], { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(d)) } catch { return new Date(d).toISOString().slice(5, 10) }
}

/* 一笔单 → 图表上看它（路由 state 带过去）/ a trade → open it on the chart */
function useOpenTrade(canOpen: boolean) {
  const navigate = useNavigate()
  return (x: PersonaTradeRef | null | undefined) => {
    if (!canOpen || !x) return
    const focusTrade = focusFromRef(x)
    if (focusTrade) navigate('/charts', { state: { focusTrade } })
  }
}

/* ───────── 累计盈亏线：一笔一个点，最深的那段回撤淡淡标出来 / running P/L, max drawdown shaded ───────── */
type Pt = { x: number; v: number; trade?: PersonaTaggedTrade; day?: number }
function NetCurve({ pts, label, onPick }: { pts: Pt[]; label: string; onPick?: (p: Pt) => void }) {
  const { t } = useTranslation()
  const box = useRef<HTMLDivElement>(null)
  const [W, setW] = useState(0)
  const [H, setH] = useState(0)
  const [hv, setHv] = useState(-1)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const read = () => { setW(el.clientWidth); setH(el.clientHeight) }
    const ro = new ResizeObserver(read)
    ro.observe(el)
    read()
    return () => ro.disconnect()
  }, [])
  const n = pts.length
  const vs = pts.map((p) => p.v).concat(0)
  let lo = Math.min(...vs), hi = Math.max(...vs)
  let sp = hi - lo || 1
  lo -= sp * 0.06; hi += sp * 0.08; sp = hi - lo
  const pl = 2, pr = 54, pt = 10, pb = 22
  const X = (i: number) => pl + (W - pl - pr) * (n > 1 ? i / (n - 1) : 0.5)
  const Y = (v: number) => pt + (H - pt - pb) * (1 - (v - lo) / sp)
  const nice = (v: number) => { const m = Math.pow(10, Math.floor(Math.log10(v))), k = v / m; return (k < 1.5 ? 1 : k < 3.5 ? 2 : k < 7.5 ? 5 : 10) * m }
  const step = nice(sp / 4)
  const grid: number[] = []
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) grid.push(v)
  let peak = -1e12, pi = 0, best = 0, b0 = 0, b1 = 0
  pts.forEach((p, k) => { if (p.v > peak) { peak = p.v; pi = k } if (peak - p.v > best) { best = peak - p.v; b0 = pi; b1 = k } })
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)} ${Y(p.v).toFixed(1)}`).join('')
  const z = Y(0)
  const area = `${d}L${X(n - 1).toFixed(1)} ${z.toFixed(1)}L${X(0).toFixed(1)} ${z.toFixed(1)}Z`
  const days: { x: number; t: string }[] = []
  let last = -99
  pts.forEach((p, k) => {
    const dd = utcDay(p.x)
    if (k && utcDay(pts[k - 1].x) === dd) return
    const x = X(k)
    if (x - last < 64 || x > W - pr - 20) return
    last = x
    const dt = new Date(dd)
    days.push({ x, t: `${dt.getUTCMonth() + 1}/${dt.getUTCDate()}` })
  })
  const at = (e: React.PointerEvent) => {
    const b = box.current!.getBoundingClientRect()
    setHv(clamp(Math.round(((e.clientX - b.left - 2) / (b.width - 56)) * (n - 1)), 0, n - 1))
  }
  const e = hv >= 0 ? hv : n - 1
  const hp = hv >= 0 ? pts[hv] : null
  const tipW = 168
  const fmtT = new Intl.DateTimeFormat(LOCALE_TAG[currentLang()], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' })
  return (
    <div ref={box} className="dsh-rp-cv" role="img" aria-label={label} tabIndex={0}
      onPointerMove={at} onPointerDown={at} onPointerLeave={() => setHv(-1)} onBlur={() => setHv(-1)}
      onKeyDown={(ev) => { if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return; ev.preventDefault(); setHv((h) => clamp((h < 0 ? n - 1 : h) + (ev.key === 'ArrowLeft' ? -1 : 1), 0, n - 1)) }}
      onClick={() => { if (hp && onPick) onPick(hp) }}>
      {W > 0 && H > 0 && (
        <svg viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
          {grid.map((v) => { const y = Math.round(Y(v)) + 0.5; return (
            <g key={v}>
              <line className={cls('dsh-cv-g', Math.abs(v) < step / 100 && 'dsh-z')} x1={0} x2={W - pr + 4} y1={y} y2={y} />
              <text className="dsh-cv-a" x={W} y={y + 4} textAnchor="end">{(v < 0 ? '−' : '') + n0(v)}</text>
            </g>
          ) })}
          {best > 0 && <rect className="dsh-cv-dd" x={X(b0)} y={pt} width={Math.max(2, X(b1) - X(b0))} height={H - pt - pb} rx={6} />}
          {best > 0 && X(b1) - X(b0) > 70 && <text className="dsh-cv-a dsh-dd" x={(X(b0) + X(b1)) / 2} y={pt + 14} textAnchor="middle">{t('tr2.rp.dd', { v: usd0(-best) })}</text>}
          <path className="dsh-cv-f" d={area} />
          <path className="dsh-cv-l" d={d} />
          {days.map((x, i) => <text key={i} className="dsh-cv-a" x={x.x} y={H - 4}>{x.t}</text>)}
          {hp && <line className="dsh-cv-x" x1={X(hv)} x2={X(hv)} y1={pt} y2={H - pb} />}
          <circle className="dsh-cv-d" cx={X(e)} cy={Y(pts[e].v)} r={4.5} />
        </svg>
      )}
      {hp && (
        <div className="dsh-cv-tip num" style={{ left: 0, transform: `translate(${clamp(X(hv) - tipW / 2, 0, Math.max(0, W - tipW)).toFixed(0)}px,0)` }}>
          <b className={tone(hp.v)}>{money(hp.v)}</b>
          <span>{hp.trade ? fmtT.format(new Date(hp.x)) : dayName(hp.x)}</span>
          {hp.trade && <span>{displaySymbol(hp.trade.symbol)} <i className={tone(hp.trade.profit)}>{money(hp.trade.profit)}</i></span>}
        </div>
      )}
    </div>
  )
}

/* 左右分开的盈亏条：零线跟着数据走 / split P/L bars, the zero line follows the data */
function Bars({ rows, few }: { rows: { k: string; label: ReactNode; v: number; n: number; w: number }[]; few?: (n: number) => boolean }) {
  const { t } = useTranslation()
  const hi = Math.max(0, ...rows.map((r) => r.v)), lo = Math.min(0, ...rows.map((r) => r.v))
  const sp = hi - lo || 1
  const z = (-lo / sp) * 100
  return (
    <ul className="dsh-dv dsh-rp-dv" style={{ '--z': `${z.toFixed(2)}%` } as CSSProperties}>
      {rows.map((r) => (
        <li key={r.k}>
          <div className="dsh-dv-r">
            <span className="dsh-dv-n">{r.label}</span>
            <span className="dsh-dv-b" aria-hidden="true"><i className={r.v >= 0 ? 'dsh-w' : 'dsh-l'} style={{ width: `${((Math.abs(r.v) / sp) * 100).toFixed(2)}%` }} /></span>
            <span className="dsh-dv-v num">
              <b className={tone(r.v)}>{money(r.v)}</b>
              <small>{few && few(r.n) ? `${t('tr2.h.dayCount', { n: r.n })} · ${t('persona.break.regime.few')}` : t('tr2.h.symCount', { n: r.n, w: r.n ? Math.round((r.w / r.n) * 100) : 0 })}</small>
            </span>
          </div>
        </li>
      ))}
    </ul>
  )
}

/* ───────── 综合评分：圆环是这个月，旁边三根是最近三个月 / score ring + the last three months ───────── */
function Score({ report }: { report: PersonaReport }) {
  const { t, i18n } = useTranslation()
  const s = report.summary.score
  if (s == null) return null
  const r = 31, c = 2 * Math.PI * r
  const prev = report.previous
  const d = prev && prev.score != null ? Math.round(s - prev.score) : null
  const pm = prev ? monName(prev.period, i18n.language) : ''
  const trend = (report.trend ?? []).slice(-3)
  return (
    <div className="dsh-rp-sc" role="img" aria-label={t('tr2.rp.scoreAria', { s })}>
      <span className="dsh-rp-g">
        <svg viewBox="0 0 72 72" aria-hidden="true"><circle cx="36" cy="36" r={r} /><circle className="dsh-g1" cx="36" cy="36" r={r} strokeDasharray={`${((c * clamp(s, 0, 100)) / 100).toFixed(1)} ${c.toFixed(1)}`} /></svg>
        <b className="num">{Math.round(s)}</b>
      </span>
      <p>{t('persona.report.stat.score')}<small className="num">{d == null ? t('tr2.rp.full') : d === 0 ? t('tr2.rp.scoreSame', { m: pm }) : t(d > 0 ? 'tr2.rp.scoreUp' : 'tr2.rp.scoreDown', { m: pm, n: Math.abs(d) })}</small></p>
      {trend.length > 1 && (
        <ol className="dsh-rp-tr num" aria-hidden="true">
          {trend.map((x) => (
            <li key={x.period} className={x.period === report.period ? 'dsh-on' : undefined}>
              <b>{x.score}</b><i style={{ height: `${(clamp(x.score, 0, 100) * 0.3).toFixed(1)}px` }} /><small>{monName(x.period, i18n.language)}</small>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

/* 「比上月」的箭头 / month-over-month arrow */
function Arrow({ cur, was, inv }: { cur: number | null | undefined; was: number | null | undefined; inv?: boolean }) {
  if (cur == null || was == null || !Number.isFinite(cur) || !Number.isFinite(was)) return null
  const d = cur - was
  if (Math.abs(d) < 0.005) return null
  return <em className={(d > 0) !== !!inv ? 'dsh-is-up' : 'dsh-is-down'}><Ic n={d > 0 ? 'up' : 'down'} /></em>
}

/* ───────── 盈亏日历 / P&L calendar ───────── */
function Calendar({ report }: { report: PersonaReport }) {
  const { t } = useTranslation()
  const [y, m] = report.period.split('-').map(Number)
  const first = Date.UTC(y, m - 1, 1)
  const dn = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const lead = (new Date(first).getUTCDay() + 6) % 7
  const by = new Map(report.calendar.map((d) => [Number(d.day.slice(8, 10)), d]))
  const mx = Math.max(1, ...report.calendar.map((d) => Math.abs(d.profit)))
  const today = utcDay(Date.now())
  let best: { d: number; v: number } | null = null, worst: { d: number; v: number } | null = null
  const cells: ReactNode[] = []
  for (let i = 0; i < lead; i++) cells.push(<i key={`b${i}`} />)
  for (let i = 1; i <= dn; i++) {
    const day = Date.UTC(y, m - 1, i)
    const row = by.get(i)
    if (row) {
      if (!best || row.profit > best.v) best = { d: day, v: row.profit }
      if (!worst || row.profit < worst.v) worst = { d: day, v: row.profit }
      const a = 0.1 + (Math.abs(row.profit) / mx) * 0.42
      cells.push(
        <span key={i} className={cls(row.profit >= 0 ? 'dsh-w' : 'dsh-l', day === today && 'dsh-now')} style={{ '--a': a.toFixed(2) } as CSSProperties}
          title={`${dayName(day)} · ${t('persona.calendar.trades', { n: row.trades })} · ${money(row.profit)}`}>
          <span>{i}</span><b className="num">{(row.profit >= 0 ? '+' : '−') + n0(row.profit)}</b><small className="num">{t('persona.calendar.trades', { n: row.trades })}</small>
        </span>,
      )
    } else cells.push(<span key={i} className={cls('dsh-nil', day > today && 'dsh-fut')}><span>{i}</span></span>)
  }
  return (
    <article className="dsh-tile dsh-rp-cal">
      <header className="dsh-tile-h"><h2>{t('persona.calendar.title')}</h2><span className="dsh-meta">{t('tr2.rp.calMeta')}</span></header>
      <div className="dsh-cal7" aria-hidden="true">{[0, 1, 2, 3, 4, 5, 6].map((i) => <span key={i}>{t(`tr2.rp.wd.${i}`)}</span>)}</div>
      <div className="dsh-calg">{cells}</div>
      {best && worst && (
        <p className="dsh-cal-n num">
          <span>{t('persona.calendar.bestDay')} <b>{dayName(best.d)}</b> <i className={tone(best.v)}>{usd0(best.v)}</i></span>
          <span>{t('persona.calendar.worstDay')} <b>{dayName(worst.d)}</b> <i className={tone(worst.v)}>{usd0(worst.v)}</i></span>
        </p>
      )}
    </article>
  )
}

/* ───────── 分类报表 / breakdowns ───────── */
type BreakKey = 'symbol' | 'session' | 'weekday' | 'hold' | 'source' | 'regime'
const BREAKS: BreakKey[] = ['symbol', 'session', 'weekday', 'hold', 'source', 'regime']
function bucketLabel(t: T, key: BreakKey, b: PersonaBucket) {
  if (key === 'symbol') return displaySymbol(String(b.key))
  if (key === 'weekday') return t(`persona.weekday.${b.key}`)
  return t(`persona.break.${key}.${b.key}`)
}
function Breakdowns({ report }: { report: PersonaReport }) {
  const { t } = useTranslation()
  const [k, setK] = useState<BreakKey>('symbol')
  const keys = BREAKS.filter((x) => x !== 'regime' || report.breakdowns.regime)
  const rows0 = (report.breakdowns[k] ?? []) as PersonaBucket[]
  const rows = (k === 'symbol' ? [...rows0].sort((a, b) => b.profit - a.profit) : rows0).map((b) => ({
    k: String(b.key),
    label: k === 'symbol' ? <><SymbolLogo symbol={String(b.key)} size={26} /><b>{bucketLabel(t, k, b)}</b></> : <b>{bucketLabel(t, k, b)}</b>,
    v: b.profit, n: b.trades, w: b.wins,
  }))
  const top = [...rows].sort((a, b) => b.v - a.v)
  const w = top[top.length - 1]
  const name = (r: (typeof rows)[number]) => (k === 'symbol' ? displaySymbol(r.k) : bucketLabel(t, k, rows0.find((b) => String(b.key) === r.k)!))
  const lead = top.length > 1 && w.v < 0 && top[0].v > 0 ? t('tr2.rp.brLeak', { a: name(top[0]), b: name(w), v: money(-w.v, false) })
    : top.length && top[0].v > 0 ? t('tr2.rp.brFrom', { a: name(top[0]) }) : ''
  const note = k === 'session' ? t('persona.break.session.note') : k === 'regime' ? t('tr2.rp.regimeNote') : ''
  return (
    <article className="dsh-tile dsh-rp-br">
      <header className="dsh-tile-h"><h2>{t('persona.break.title')}</h2></header>
      <div className="dsh-sgm" role="group" aria-label={t('persona.break.title')}>
        {keys.map((x) => <button key={x} type="button" aria-pressed={x === k} onClick={() => setK(x)}>{t(`tr2.rp.br.${x}`)}</button>)}
      </div>
      <div className="dsh-rp-brb">
        {rows.length ? <Bars rows={rows} few={k === 'regime' ? (n) => n < 5 : undefined} /> : <p className="dsh-tp-none">{t('persona.report.empty')}</p>}
        {(lead || note) && <p className="dsh-br-n" title={k === 'regime' ? t('persona.break.regime.note') : undefined}>{lead}{note}</p>}
      </div>
    </article>
  )
}

/* ───────── 自动标签 / auto tags ───────── */
const TAGS: PersonaTag[] = ['earlyExit', 'heldLoser', 'movedStop', 'revenge', 'unprotected', 'stoppedOut']
function TagsTile({ report, canOpen }: { report: PersonaReport; canOpen: boolean }) {
  const { t } = useTranslation()
  const open = useOpenTrade(canOpen)
  const first = TAGS.find((k) => (report.tags[k]?.count ?? 0) > 0) ?? ''
  const [on, setOn] = useState<PersonaTag | 'all' | ''>(first)
  const [more, setMore] = useState(false)
  useEffect(() => { setMore(false) }, [on])
  const all = report.allTrades ?? null
  const hit = on === 'all' ? (all ?? []) : on ? report.taggedTrades.filter((x) => x.tags.includes(on)) : []
  const shown = more ? hit : hit.slice(0, 3)
  const fmt = new Intl.DateTimeFormat(LOCALE_TAG[currentLang()], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' })
  return (
    <article className="dsh-tile dsh-rp-tg">
      <header className="dsh-tile-h">
        <h2>{t('persona.tags.title')}</h2>
        <span className="dsh-meta">{all && all.length > 0
          ? <button className="dsh-link" type="button" aria-pressed={on === 'all'} onClick={() => setOn((x) => (x === 'all' ? first : 'all'))}>{on === 'all' ? t('tr2.rp.tagBack') : t('tr2.rp.tagAll', { n: all.length })}</button>
          : t('tr2.rp.tagMeta')}</span>
      </header>
      <ul className="dsh-tg">
        {TAGS.map((k) => {
          const n = report.tags[k]?.count ?? 0
          return (
            <li key={k}>
              <button type="button" aria-pressed={on === k} disabled={!n} onClick={() => setOn((x) => (x === k ? '' : k))}>
                <b className="num">{n}</b><span>{t(`persona.tags.${k}.name`)}</span><small>{t(`persona.tags.${k}.desc`)}</small>
              </button>
            </li>
          )
        })}
      </ul>
      {hit.length > 0 && (
        <ul className="dsh-tg-l">
          {shown.map((x, i) => {
            const body = (
              <>
                <SymbolLogo symbol={x.symbol} size={28} />
                <span>
                  <b>{displaySymbol(x.symbol)} <i className={x.side === 'BUY' ? 'dsh-is-up' : 'dsh-is-down'}>{x.side === 'BUY' ? t('persona.side.buy') : t('persona.side.sell')}</i></b>
                  <small className="num">{fmt.format(new Date(ms(x.closeAt) || ms(x.openAt)))} · {Number(x.volume.toFixed(2))} {t('tr2.rp.lots')}{x.unrealized ? ` · ${t('persona.tags.open')}` : ''}{on === 'all' && x.tags.length ? ` · ${x.tags.map((g) => t(`persona.tags.${g}.name`)).join(' ')}` : ''}</small>
                </span>
                <b className={cls('num', tone(x.profit))}>{money(x.profit)}</b>
                {canOpen && <Ic n="right" />}
              </>
            )
            return (
              <li key={`${x.closeAt}-${i}`}>
                {canOpen ? <button type="button" title={t('persona.tags.onChart')} onClick={() => open(x)}>{body}</button> : <div>{body}</div>}
              </li>
            )
          })}
          {hit.length > 3 && (
            <li className="dsh-tg-m"><button type="button" onClick={() => setMore((v) => !v)}>{more ? t('persona.tags.less') : t('tr2.rp.tagMore', { n: hit.length - 3 })}</button></li>
          )}
        </ul>
      )}
    </article>
  )
}

/* ───────── 本月目标 / goals ───────── */
const TAG_GOALS = new Set<PersonaGoalKey>(['unprotected', 'heldLoser', 'revenge', 'movedStop'])
const goalName = (t: T, key: PersonaGoalKey) => (TAG_GOALS.has(key) ? t(`persona.tags.${key}.name`) : t(`persona.goal.metric.${key}`))
function goalValue(t: T, key: PersonaGoalKey, v: number | null) {
  if (v == null) return EMPTY
  if (key === 'winRate') return pct(v)
  if (key === 'payoff') return num(v, 2)
  if (key === 'maxDrawdown') return usd0(v, false)
  if (key === 'score') return String(Math.round(v))
  return t('persona.goal.count', { n: Math.round(v) })
}
function GoalTile({ report, features, canEdit, onSaved, persona }: { report: PersonaReport; features?: PersonaFeatures; canEdit: boolean; onSaved: () => void; persona: Persona | null }) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState(false)
  const live = report.live
  const goal = report.goal ?? null
  const editable = canEdit && live && !!features?.goals && !!features.goalMenu
  const [y, m] = report.period.split('-').map(Number)
  const left = Math.max(0, Math.round((Date.UTC(y, m, 1) - utcDay(Date.now())) / DAY) - 1)
  const tg = goal?.target ?? null
  return (
    <article className="dsh-tile dsh-rp-goal">
      <header className="dsh-tile-h">
        <h2>{live ? t('persona.goal.title') : t('tr2.rp.goalOf', { m: monName(report.period) })}</h2>
        <span className="dsh-meta">
          {live ? t('tr2.rp.daysLeft', { n: left }) : t('tr2.rp.resultOf', { m: monName(report.period) })}
          {editable && !editing && <button className="dsh-link" type="button" onClick={() => setEditing(true)}>{t(goal ? 'persona.goal.edit' : 'persona.goal.set')}</button>}
        </span>
      </header>
      {editing && features ? (
        <div className="dsh-rp-ged"><GoalEditor goal={goal} features={features} onCancel={() => setEditing(false)} onDone={() => { setEditing(false); onSaved() }} /></div>
      ) : (
        <ul className="dsh-gl">
          {(goal?.goals ?? []).map((g) => {
            const ratio = g.value == null ? 0 : g.target > 0 ? g.value / g.target : g.value > 0 ? 1 : 0
            const state = g.dir === 'le' && live ? (g.met ? 'onTrack' : 'over') : g.met ? 'met' : live ? 'pending' : 'unmet'
            const bad = state === 'over' || state === 'unmet'
            return (
              <li key={g.key} className={bad ? 'dsh-no' : 'dsh-ok'}>
                <p><span>{goalName(t, g.key)}</span><b className="num">{goalValue(t, g.key, g.value)} / {goalValue(t, g.key, g.target)}</b></p>
                <span className="dsh-gl-b" aria-hidden="true"><i style={{ width: `${(clamp(ratio, 0.01, 1) * 100).toFixed(1)}%` }} /></span>
                <small>{t(`persona.goal.state.${state}`)} · {t(`persona.goal.rule.${g.dir}`, { v: goalValue(t, g.key, g.target) })}</small>
              </li>
            )
          })}
          {!goal?.goals.length && !tg && <li className="dsh-gl-e">{t('persona.goal.empty')}</li>}
          {tg ? (
            <li className="dsh-gl-p" style={famTint(tg.code)}>
              <p><span>{t('tr2.rp.become', { name: t(`persona.types.${tg.code}.title`) })}</span>{editable && <button type="button" onClick={() => setEditing(true)}>{t('tr2.rp.change')}</button>}</p>
              <div className="dsh-gl-ps" aria-hidden="true">
                {AXES.map((a) => { const x = tg.axes.find((q) => q.axis === a.key); return <i key={a.key} className={x?.met ? 'dsh-on' : undefined}>{x?.want ?? EMPTY}</i> })}
                <b className="num">{tg.axes.filter((x) => x.met).length} / 4</b>
              </div>
              <small className="num">{tg.reached || tg.axes.every((x) => x.met) ? t('tr2.rp.allFour')
                : tg.axes.filter((x) => !x.met).map((x) => `${t(`persona.axes.${x.axis}.name`)} ${t('persona.goal.axisNeed', { from: x.have ? t(`persona.pole.${x.have}`) : EMPTY, pole: t(`persona.pole.${x.want}`) })}`).join(t('tr2.rp.semi'))}</small>
            </li>
          ) : editable && persona ? (
            <li className="dsh-gl-p dsh-is-no"><p><span>{t('persona.goal.target')}</span><button type="button" onClick={() => setEditing(true)}>{t('tr2.rp.pickOne')}</button></p></li>
          ) : null}
        </ul>
      )}
    </article>
  )
}

/* ───────── 纪律 / discipline streaks ───────── */
function StreakTile({ streaks }: { streaks: PersonaStreak[] }) {
  const { t, i18n } = useTranslation()
  return (
    <article className="dsh-tile dsh-rp-st">
      <header className="dsh-tile-h"><h2>{t('tr2.rp.disc')}</h2><span className="dsh-meta">{t('tr2.rp.discMeta')}</span></header>
      <ul className="dsh-sk">
        {streaks.map((s) => (
          <li key={s.key} title={s.broken ? t('persona.streak.broken', { date: dayName(ms(s.broken.at)), v: t(`persona.streak.unit.${s.unit}`, { n: s.broken.length }) }) : t('persona.streak.best', { v: t(`persona.streak.unit.${s.unit}`, { n: s.best }) })}>
            <b className="num">{s.current}<small>{t(`tr2.rp.unit.${s.unit}`)}</small></b>
            <span>{t(`persona.streak.${s.key}`)}</span>
            <small className="num">{t('tr2.rp.bestRun', { v: t(`persona.streak.unit.${s.unit}`, { n: s.best }) })}</small>
          </li>
        ))}
      </ul>
      <p className="dsh-rp-tn">{t('persona.streak.lead')}{i18n.language ? '' : ''}</p>
    </article>
  )
}

/* ───────── AI 点评 / AI comment ───────── */
function AiTile({ report, hasPrev }: { report: PersonaReport; hasPrev: boolean }) {
  const { t, i18n } = useTranslation()
  const lang = (i18n.language || 'zh').slice(0, 2) as 'zh' | 'en' | 'ja' | 'th' | 'vi'
  const text = report.comment ? (report.comment[lang] || report.comment.en || report.comment.zh) : null
  return (
    <article className="dsh-tile dsh-rp-ai">
      <header className="dsh-tile-h"><h2>{t('persona.comment.title')}</h2><span className="dsh-meta">{monName(report.period, i18n.language)}</span></header>
      {text ? (
        <div className="dsh-ai-t">{text.split(/\n+/).filter(Boolean).map((p, i) => <p key={i}>{p}</p>)}</div>
      ) : (
        <div className="dsh-ai-w">
          <span className="dsh-tp-eic" aria-hidden="true"><Ic n="clock" /></span>
          <p>{report.live ? t('tr2.rp.aiWait') : t('persona.comment.none')}</p>
          {report.live && <small>{t('tr2.rp.aiWaitHint')}{hasPrev ? t('tr2.rp.aiPrev') : ''}</small>}
        </div>
      )}
    </article>
  )
}

/* ───────── 周小结：实心柱是这周，灰色短线是上周同一天 / weekly digest ───────── */
const TAG_ORDER: PersonaTag[] = ['unprotected', 'heldLoser', 'revenge', 'movedStop', 'earlyExit', 'stoppedOut']
function WeekTile({ weeks, calendar }: { weeks: PersonaWeek[]; calendar: PersonaReport['calendar'] }) {
  const { t } = useTranslation()
  const a = weeks.find((w) => w.current) ?? weeks[0]
  const b = weeks.find((w) => w !== a) ?? null
  const byDay = new Map(calendar.map((d) => [d.day.slice(0, 10), d.profit]))
  const days = (w: PersonaWeek | null) => { const s = w ? ms(w.start) : NaN; return Array.from({ length: 7 }, (_, i) => (Number.isFinite(s) ? s + i * DAY : NaN)) }
  const ad = days(a), bd = days(b)
  const val = (d: number) => (Number.isFinite(d) ? byDay.get(new Date(d).toISOString().slice(0, 10)) ?? null : null)
  const av = ad.map(val), bv = bd.map(val)
  const all = [...av, ...bv].map((v) => v ?? 0)
  const lo = Math.min(0, ...all), hi = Math.max(0, ...all), sp = hi - lo || 1, z = (-lo / sp) * 100
  const today = utcDay(Date.now())
  const md = (iso: string) => { const d = new Date(ms(iso)); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}` }
  const issue = (w: PersonaWeek | null) => {
    if (!w) return EMPTY
    const x = TAG_ORDER.map((k) => ({ k, n: w.tags[k] ?? 0 })).sort((p, q) => q.n - p.n)[0]
    return x && x.n > 0 ? t('persona.week.issueValue', { name: t(`persona.tags.${x.k}.name`), n: x.n }) : t('tr2.rp.none')
  }
  const sa = a.summary, sb = b?.summary
  const wr = (s?: PersonaWeek['summary']) => (s && s.trades ? pct(s.winRate) : EMPTY)
  const dWr = sa.trades && sb?.trades && sa.winRate != null && sb.winRate != null ? Math.round((sa.winRate - sb.winRate) * 100) : 0
  const lang = (currentLang() || 'zh').slice(0, 2) as 'zh' | 'en' | 'ja' | 'th' | 'vi'
  const note = b?.comment ? (b.comment[lang] || b.comment.en || b.comment.zh) : null
  return (
    <article className="dsh-tile dsh-rp-wk">
      <header className="dsh-tile-h"><h2>{t('persona.week.title')}</h2><span className="dsh-meta num">{md(a.start)} – {md(a.end)}</span></header>
      <div className="dsh-wk-c" role="img" aria-label={t('tr2.rp.wkAria')}>
        <i className="dsh-wk-z" style={{ bottom: `${z.toFixed(1)}%` }} />
        {av.map((v, i) => {
          const q = bv[i]
          return (
            <span key={i} className={ad[i] === today ? 'dsh-now' : undefined}>
              {v != null && <i className={v >= 0 ? 'dsh-w' : 'dsh-l'} style={{ bottom: `${(v >= 0 ? z : z + (v / sp) * 100).toFixed(1)}%`, height: `${Math.max(1.5, (Math.abs(v) / sp) * 100).toFixed(1)}%` }} />}
              {q != null && <u style={{ bottom: `${(z + (q / sp) * 100).toFixed(1)}%` }} />}
            </span>
          )
        })}
      </div>
      <div className="dsh-wk-d" aria-hidden="true">{[0, 1, 2, 3, 4, 5, 6].map((i) => <span key={i} className={ad[i] === today ? 'dsh-now' : undefined}>{t(`tr2.rp.wd.${i}`)}</span>)}</div>
      <table className="dsh-wk-t">
        <thead><tr><td /><th scope="col">{t('persona.week.this')}</th><th scope="col"><i aria-hidden="true" />{t('persona.week.last')}</th></tr></thead>
        <tbody>
          <tr><th scope="row">{t('persona.week.profit')}</th><td className="num"><span className={tone(sa.profit)}>{money(sa.profit)}</span></td><td className="num">{sb ? money(sb.profit) : EMPTY}</td></tr>
          <tr><th scope="row">{t('persona.week.trades')}</th><td className="num">{sa.trades}</td><td className="num">{sb ? sb.trades : EMPTY}</td></tr>
          <tr><th scope="row">{t('persona.week.winRate')}</th><td className="num">{wr(sa)}{dWr !== 0 && <em className={dWr > 0 ? 'dsh-is-up' : 'dsh-is-down'}><Ic n={dWr > 0 ? 'up' : 'down'} /></em>}</td><td className="num">{wr(sb)}</td></tr>
          <tr><th scope="row">{t('tr2.rp.topSym')}</th><td>{a.topSymbol ? displaySymbol(String(a.topSymbol.key)) : EMPTY}</td><td>{b?.topSymbol ? displaySymbol(String(b.topSymbol.key)) : EMPTY}</td></tr>
          <tr><th scope="row">{t('persona.week.issue')}</th><td>{issue(a)}</td><td>{issue(b)}</td></tr>
        </tbody>
      </table>
      {note && <div className="dsh-wk-ai"><span>{t('tr2.rp.wkAi')}</span><p>{note}</p></div>}
    </article>
  )
}

/* ───────── 和同类人比：白点是你，灰线是他们的中位数 / peers ───────── */
function PeersTile({ peers, persona }: { peers: PersonaPeers | null | undefined; persona: Persona | null }) {
  const { t } = useTranslation()
  if (!peers || !persona) {
    return (
      <article className="dsh-tile dsh-rp-pe">
        <header className="dsh-tile-h"><h2>{t('tr2.rp.peers')}</h2></header>
        <div className="dsh-ai-w"><span className="dsh-tp-eic" aria-hidden="true"><Ic n="layers" /></span><p>{t(persona ? 'tr2.rp.peersFew' : 'tr2.rp.peersLock')}</p><small>{t('tr2.rp.peersLockHint')}</small></div>
      </article>
    )
  }
  const ax = persona.axes
  const rows: { k: keyof PersonaPeers['medians']; you: number | null | undefined; pctRow?: boolean; fmt: (v: number) => string; them?: (v: number) => string }[] = [
    { k: 'medianHoldMin', you: ax.tempo?.medianHoldMin, fmt: (v) => fmtMinutes(t, v) },
    { k: 'perDay', you: ax.tempo?.perDay, fmt: (v) => t('tr2.rp.times', { n: v.toFixed(1) }) },
    { k: 'payoff', you: ax.risk?.payoff, fmt: (v) => v.toFixed(2) },
    { k: 'holdRatio', you: ax.risk?.holdRatio, fmt: (v) => t('tr2.rp.ofWin', { n: v.toFixed(2) }), them: (v) => t('tr2.rp.x', { n: v.toFixed(2) }) },
    { k: 'signalShare', you: ax.judge?.share, pctRow: true, fmt: (v) => `${Math.round(v * 100)}%` },
    { k: 'manageShare', you: ax.manage?.share, pctRow: true, fmt: (v) => `${Math.round(v * 100)}%` },
  ]
  const shown = rows.filter((r) => r.you != null && peers.medians[r.k] != null)
  return (
    <article className="dsh-tile dsh-rp-pe">
      <header className="dsh-tile-h">
        <h2>{t('tr2.rp.peers')}</h2>
        <span className="dsh-meta num" title={peers.scope === 'code' ? t('persona.peers.leadCode', { n: peers.count, name: t(`persona.types.${persona.code}.title`) }) : t('persona.peers.leadFamily', { n: peers.count, family: t(`persona.family.${peers.family}`) })}>
          {t('tr2.rp.peersN', { n: peers.count, name: peers.scope === 'code' ? t(`persona.types.${persona.code}.title`) : t(`persona.family.${peers.family}`) })}
        </span>
      </header>
      <ul className="dsh-pe">
        {shown.map((r) => {
          const you = r.you as number, them = peers.medians[r.k] as number
          const m = r.pctRow ? 1 : Math.max(you, them, 1e-9) * 1.35
          const x = clamp(you / m, 0, 1) * 100, y = clamp(them / m, 0, 1) * 100
          return (
            <li key={r.k}>
              <p><span>{t(`tr2.rp.pe.${r.k}`)}</span><b className="num">{r.fmt(you)}</b></p>
              <span dir="ltr" className="dsh-pe-b" aria-hidden="true"><i style={{ left: `${Math.min(x, y).toFixed(1)}%`, width: `${Math.abs(x - y).toFixed(1)}%` }} /><u style={{ left: `${y.toFixed(1)}%` }} /><s style={{ left: `${x.toFixed(1)}%` }} /></span>
              <small className="num">{t('tr2.rp.them', { v: (r.them ?? r.fmt)(them) })}</small>
            </li>
          )
        })}
      </ul>
      <p className="dsh-pe-n"><span><s />{t('persona.peers.you')}</span><span><u />{t('persona.peers.them')}</span><em>{t('tr2.rp.justRef')}</em></p>
    </article>
  )
}

/* ───────── 每日亏损提醒：只提醒，不拦单 / daily loss alert ───────── */
export function AlertTile({ alert }: { alert: PersonaAlert }) {
  const { t } = useTranslation()
  const [st, setSt] = useState(alert)
  const [v, setV] = useState(alert.limit ?? 300)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const save = async (enabled: boolean, limit: number) => {
    setBusy(true)
    setMsg(null)
    try {
      const next = await personaApi.setAlert(limit, enabled)
      setSt(next)
      if (next.limit != null) setV(next.limit)
      setMsg({ ok: true, text: t(next.enabled ? 'persona.alert.savedOn' : 'persona.alert.savedOff') })
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? localizeApiError(e.message) : t('common.error') })
    } finally { setBusy(false) }
  }
  const dirty = v !== (st.limit ?? 300)
  return (
    <article className="dsh-tile dsh-rp-al">
      <header className="dsh-tile-h">
        <h2>{t('persona.alert.title')}</h2>
        <Switch checked={st.enabled} busy={busy} disabled={busy} aria-label={t('persona.alert.title')} onChange={(on) => void save(on, v)} />
      </header>
      <div className={cls('dsh-al', !st.enabled && 'dsh-is-off')}>
        <p className="dsh-al-k">{t('persona.alert.limit')}</p>
        <p className="dsh-al-v num">{usd0(st.limit ?? v, false)}</p>
        <p className="dsh-al-s num">{!st.enabled ? t('tr2.rp.alOff') : st.firedToday ? t('tr2.rp.alFired') : t('tr2.rp.alOn', { v: usd0(st.limit ?? v, false) })}</p>
        <div className="dsh-al-e">
          <span>{t('persona.alert.limit')}</span>
          <div className="dsh-stp">
            <button type="button" aria-label={t('tr2.rp.alDown')} disabled={busy || v <= 50} onClick={() => setV((x) => clamp(x - 50, 50, 1000000))}>−</button>
            <b className="num">${v.toLocaleString('en-US')}</b>
            <button type="button" aria-label={t('tr2.rp.alUp')} disabled={busy} onClick={() => setV((x) => clamp(x + 50, 50, 1000000))}>+</button>
          </div>
        </div>
        {dirty && (
          <div className="dsh-al-go">
            <button className="dsh-tbtn" type="button" disabled={busy} onClick={() => setV(st.limit ?? 300)}>{t('persona.goal.cancel')}</button>
            <button className="dsh-btn dsh-primary" type="button" disabled={busy} onClick={() => void save(true, v)}>{t(st.enabled ? 'persona.alert.update' : 'persona.alert.enable')}</button>
          </div>
        )}
        {msg && <p className={msg.ok ? 'dsh-al-msg' : 'dsh-al-msg dsh-is-down'} role={msg.ok ? 'status' : 'alert'}>{msg.text}</p>}
      </div>
      <p className="dsh-al-n">{t('tr2.rp.alNote')}</p>
    </article>
  )
}

/* ═════════ 整个月报 / the monthly report ═════════ */
export interface Report2Props {
  report: PersonaReport
  months: string[]
  years: number[]
  annualYear: number | null
  onPickMonth: (p: string) => void
  onPickYear: (y: number) => void
  canOpen: boolean
  features?: PersonaFeatures
  persona: Persona | null
  peers?: PersonaPeers | null
  alert?: PersonaAlert | null
  onReload: () => void
  children?: ReactNode   // 年度报告（选了年份时代替月报）/ the annual report, shown instead when a year is picked
}

export function MonthBar({ months, years, annualYear, period, onPickMonth, onPickYear, note, badges }: {
  months: string[]; years: number[]; annualYear: number | null; period: string | null; onPickMonth: (p: string) => void; onPickYear: (y: number) => void; note: ReactNode; badges?: ReactNode
}) {
  const { t, i18n } = useTranslation()
  const many = months.length + years.length > 1
  return (
    <div className="dsh-rp-bar">
      {many ? (
        <div className="dsh-sgm" role="group" aria-label={t('tr2.rp.months')}>
          {years.map((y) => <button key={y} type="button" aria-pressed={annualYear === y} onClick={() => onPickYear(y)}>{t('persona.annual.chip', { y })}</button>)}
          {months.map((m) => <button key={m} type="button" aria-pressed={annualYear == null && m === period} onClick={() => onPickMonth(m)}>{monName(m, i18n.language)}</button>)}
        </div>
      ) : period ? <h2>{monName(period, i18n.language)}</h2> : null}
      <p>{note}</p>
      {badges}
    </div>
  )
}

export function Report2(p: Report2Props) {
  const { t, i18n } = useTranslation()
  const r = p.report
  const s = r.summary
  const prev = r.previous ?? null
  const pm = prev ? monName(prev.period, i18n.language) : ''
  const open = useOpenTrade(p.canOpen)
  // 曲线：有逐笔就一笔一个点，旧存档按天 / the curve: one point per trade, per day on older archives
  const pts = useMemo<Pt[]>(() => {
    const trades = (r.allTrades ?? []).filter((x) => !x.unrealized && Number.isFinite(ms(x.closeAt))).sort((a, b) => ms(a.closeAt) - ms(b.closeAt))
    let run = 0
    if (trades.length > 1) return trades.map((x) => ({ x: ms(x.closeAt), v: (run += x.profit), trade: x }))
    return [...r.calendar].sort((a, b) => a.day.localeCompare(b.day)).map((d) => ({ x: ms(d.day), v: (run += d.profit), day: ms(d.day) }))
  }, [r])
  const badges = r.badges.length > 0 ? (
    <ul className="dsh-rp-bd" aria-label={t('persona.badges.title')}>
      {r.badges.map((b) => <li key={b} tabIndex={0} title={t(`persona.badges.${b}.desc`)}>{t(`persona.badges.${b}.name`)}<span className="sr-only">: {t(`persona.badges.${b}.desc`)}</span></li>)}
    </ul>
  ) : null
  const note = (
    <>
      {r.live ? t('persona.report.live') : <>{t('tr2.rp.archived')}{prev ? t('persona.compare.note', { month: pm }) : ''}</>}
    </>
  )
  const bar = <MonthBar months={p.months} years={p.years} annualYear={p.annualYear} period={r.period} onPickMonth={p.onPickMonth} onPickYear={p.onPickYear} note={note} badges={badges} />
  const recent = (
    <>
      <div className="dsh-rp-now"><h2>{t('tr2.rp.recent')}</h2><p>{t('tr2.rp.recentNote')}</p></div>
      <div className="dsh-rp-3">
        {r.weeks && r.weeks.length > 0 ? <WeekTile weeks={r.weeks} calendar={r.calendar} /> : null}
        <PeersTile peers={p.peers} persona={p.persona} />
        {p.alert && <AlertTile alert={p.alert} />}
      </div>
    </>
  )
  if (!s.trades) {
    return (
      <div className="dsh-rp">
        {bar}
        <div className="dsh-tile dsh-tp-empty">
          <span className="dsh-tp-eic" aria-hidden="true"><Ic n="layers" /></span>
          <p>{t('tr2.rp.emptyT')}</p><small>{t('persona.report.empty')} {t('tr2.rp.emptyHint')}</small>
        </div>
        {r.live && recent}
      </div>
    )
  }
  const cell = (k: string, v: ReactNode, d?: ReactNode) => <div><dt>{t(k)}</dt><dd className="num">{v}{d}</dd></div>
  return (
    <div className="dsh-rp">
      {bar}
      {(r.floating && r.floating.count > 0) || r.openLosers > 0 ? (
        <p className="dsh-rp-flt" role="status">
          <i aria-hidden="true" />
          {r.floating && r.floating.count > 0 ? t('persona.report.floating', { loss: money(r.floating.loss), n: r.floating.count }) : t('persona.report.openLosers', { n: r.openLosers })}
        </p>
      ) : null}

      <div className="dsh-rp-mid">
        <article className="dsh-tile dsh-rp-net">
          <header className="dsh-hs-h">
            <div>
              <p className="dsh-eyebrow">{t('tr2.rp.netOf', { m: monName(r.period, i18n.language) })}</p>
              <p className={cls('dsh-hs-big num', tone(s.profit))}>{money(s.profit)}</p>
              <p className="dsh-rp-wl num">
                <span>{t('persona.report.wl', { w: s.wins, l: s.losses })}</span>
                <span>{t('tr2.rp.greenDays', { g: s.greenDays, n: s.tradingDays })}</span>
                {(s.avgWin != null || s.avgLoss != null) && <span>{t('tr2.rp.avg', { w: money(s.avgWin), l: money(s.avgLoss == null ? null : -Math.abs(s.avgLoss)) })}</span>}
              </p>
            </div>
            <Score report={r} />
          </header>
          {pts.length > 1 ? <NetCurve pts={pts} label={t('tr2.rp.curveAria', { m: monName(r.period, i18n.language) })} onPick={p.canOpen ? (x) => open(x.trade) : undefined} /> : <div className="dsh-rp-cv dsh-is-few"><p className="dsh-tp-none">{t('tr2.rp.fewPts')}</p></div>}
          <dl className="dsh-hs-st dsh-rp-stl">
            {cell('persona.report.stat.winRate', pct(s.winRate), <Arrow cur={s.winRate} was={prev?.winRate} />)}
            {cell('persona.report.stat.payoff', num(s.payoff, 2), <Arrow cur={s.payoff} was={prev?.payoff} />)}
            {cell('persona.report.stat.drawdown', usd0(s.maxDrawdown, false), <Arrow cur={s.maxDrawdown} was={prev?.maxDrawdown} inv />)}
            {cell('persona.report.stat.best', p.canOpen && r.bestTrade ? <button className="dsh-rp-tl" type="button" title={t('persona.tags.onChart')} onClick={() => open(r.bestTrade)}>{money(s.best)}</button> : money(s.best))}
            {cell('persona.report.stat.worst', p.canOpen && r.worstTrade ? <button className="dsh-rp-tl" type="button" title={t('persona.tags.onChart')} onClick={() => open(r.worstTrade)}>{money(s.worst)}</button> : money(s.worst))}
            {cell('persona.report.stat.hold', s.medianHoldMin == null ? EMPTY : fmtMinutes(t, s.medianHoldMin))}
          </dl>
        </article>
        <Calendar report={r} />
      </div>

      <div className="dsh-rp-2">
        <Breakdowns report={r} />
        <TagsTile report={r} canOpen={p.canOpen} />
      </div>

      <div className="dsh-rp-3">
        <GoalTile report={r} features={p.features} canEdit={p.canOpen} onSaved={p.onReload} persona={p.persona} />
        {r.streaks && r.streaks.length > 0 ? <StreakTile streaks={r.streaks} /> : (
          <article className="dsh-tile dsh-rp-st"><header className="dsh-tile-h"><h2>{t('tr2.rp.disc')}</h2><span className="dsh-meta">{t('tr2.rp.discMeta')}</span></header><p className="dsh-tp-none">{t('tr2.rp.discNone')}</p></article>
        )}
        <AiTile report={r} hasPrev={p.months.length > 1} />
      </div>

      {r.live && recent}
      <p className="dsh-rp-note">{t('tr2.rp.note')}</p>
    </div>
  )
}
