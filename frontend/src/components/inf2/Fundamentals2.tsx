// 2.0 基本面分析（样稿 03 页面样稿/基本面分析.html）：
//   所有品种站在同一条线上，左空右多，一眼看出谁偏哪边、偏多少；点一个，下面从零开始一条一条往上加，
//   加到最后就是它的总分（后端的总分就是「有数据的因素按权重加权平均」，所以每一条的贡献 = 分 × 权重 ÷ 有数据的权重和，
//   加起来正好等于总分），「为什么」是看得见的。手机上线太窄，改成一行一个品种，点开在原地展开同一张图。
//   数据、刷新、管理员的公开 / 收回和重新取数都和原来一样；只做展示，不接信号、不接下单。
//
// 2.0 fundamentals: every symbol on one bearish-to-bullish line; pick one and its factors add up from zero
// to the total (the backend's score is the weight-renormalised mean of the factors that have data, so each
// contribution = score × weight ÷ available weight and they sum to the total). Phones get one row per
// symbol that expands in place. Data, refresh and the admin publish / refetch controls are unchanged.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { fundamentalsApi } from '../../api/client'
import type { FundFactor, FundSymbol, FundamentalsData } from '../../api/types'
import { localizeApiError, parseTime } from '../../api/utils'
import { LOCALE_TAG, currentLang } from '../../i18n'
import { useMediaQuery } from '../../utils/useMediaQuery'
import Dlg from './Dlg'
import SymbolLogo from '../charts/pro/SymbolLogo'
import Ic from '../dash2/Ic'

// 和后端 scoring 的 MILD / STRONG 一致 / match the backend's scoring.MILD / STRONG
const MILD = 0.15

const fmt = (v: unknown, digits = 2): string | null => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  // 负号用真正的减号（样稿 −0.11）/ a true minus sign, as in the sample
  return Number.isFinite(n) ? n.toFixed(digits).replace(/^-/, '−') : String(v)
}
const signed = (v: unknown, digits = 2): string | null => {
  const s = fmt(v, digits)
  return s !== null && Number(v) > 0 ? `+${s}` : s
}
// 分数一律按百分比显示：-0.56 → −56%，+0.43 → +43% / scores as percentages
const pct = (v: number | null | undefined): string | null => {
  if (v === null || v === undefined || !Number.isFinite(v)) return null
  const n = Math.round(v * 100)
  return `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n)}%`
}
// 每一条对总分的贡献，按百分点、一位小数 / a factor's contribution in points, one decimal
const pt = (v: number) => { const n = Math.round(v * 1000) / 10; return `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(1)}` }
const dirOf = (s: FundSymbol) => (s.bias === 'bull' || s.bias === 'strong_bull' ? 'dsh-is-up' : s.bias === 'bear' || s.bias === 'strong_bear' ? 'dsh-is-down' : '')
const scored = (s: FundSymbol) => s.status === 'ok' && s.score !== null && s.score !== undefined && Number.isFinite(s.score)

function useFactorText() {
  const { t } = useTranslation()
  const tt = (k: string, o?: Record<string, unknown>) => String(t(k, o))
  const na = tt('fundamentals.na')
  const move = (v: unknown) =>
    v === null || v === undefined ? na : Number(v) > 0 ? tt('fundamentals.move.hike') : Number(v) < 0 ? tt('fundamentals.move.cut') : tt('fundamentals.move.hold')
  return (f: FundFactor): string => {
    const d = f.detail
    const o = (v: string | null) => v ?? na
    switch (f.key) {
      case 'real_yield':
      case 'inflation_exp':
        return tt(`fundamentals.d.${f.key}`, { v: o(fmt(d.value)), c: o(signed(d.change)) })
      case 'usd':
        return tt('fundamentals.d.usd', { c: o(signed(d.change)) })
      case 'fed_path':
        return tt('fundamentals.d.fed_path', { two: o(fmt(d.twoYear)), fed: o(fmt(d.fedUpper)), s: o(signed(d.spread)) })
      case 'stress':
        return tt('fundamentals.d.stress', { v: o(fmt(d.value)) })
      case 'geo':
        return tt('fundamentals.d.geo', { r: o(fmt(d.ratio)) })
      case 'cot':
        return tt('fundamentals.d.cot', { n: o(fmt(d.netPct, 1)), p: o(fmt(d.percentile === null || d.percentile === undefined ? null : Number(d.percentile) * 100, 0)) })
      case 'retail':
        return tt('fundamentals.d.retail', { l: o(fmt(d.longPct, 0)) })
      case 'surprise':
        return tt('fundamentals.d.surprise', { base: d.base, quote: d.quote, b: o(pct(d.baseScore === null || d.baseScore === undefined ? null : Number(d.baseScore))), q: o(pct(d.quoteScore === null || d.quoteScore === undefined ? null : Number(d.quoteScore))), bn: d.baseN ?? 0, qn: d.quoteN ?? 0 })
      case 'policy':
        return tt('fundamentals.d.policy', { base: d.base, quote: d.quote, b: move(d.baseMove), q: move(d.quoteMove) })
      case 'rate_diff':
        return tt('fundamentals.d.rate_diff', { base: d.base, quote: d.quote, b: o(fmt(d.baseRate)), q: o(fmt(d.quoteRate)) })
      case 'gold_drivers':
        return tt('fundamentals.d.gold_drivers', { s: o(pct(d.score === null || d.score === undefined ? null : Number(d.score))) })
      case 'industry':
        return tt('fundamentals.d.industry', { a: d.above ?? 0, b: d.below ?? 0 })
      case 'gsr':
        return tt('fundamentals.d.gsr', { r: o(fmt(d.ratio)), z: o(signed(d.z)) })
      default:
        return ''
    }
  }
}

/* ───────── 为什么：从零加到总分 / why: from zero up to the total ───────── */

function Why({ s }: { s: FundSymbol }) {
  const { t } = useTranslation()
  const text = useFactorText()
  const factors = s.factors ?? []
  const have = factors.reduce((a, f) => a + (f.score === null ? 0 : f.weight), 0)
  const hasTotal = scored(s) && have > 0
  const rows = factors
    .map((f) => ({ f, c: hasTotal && f.score !== null ? (f.score * f.weight) / have : null }))
    .sort((a, b) => (b.c === null ? -9 : Math.abs(b.c)) - (a.c === null ? -9 : Math.abs(a.c)))
  let acc = 0, mn = -MILD, mx = MILD
  for (const r of rows) if (r.c !== null) { acc += r.c; mn = Math.min(mn, acc); mx = Math.max(mx, acc) }
  const pad = (mx - mn) * 0.07
  mn -= pad; mx += pad
  const X = (v: number) => ((v - mn) / (mx - mn)) * 100
  acc = 0
  const reasons = (keys: string[] | undefined) => (keys ?? []).map((k) => t(`fundamentals.f.${k}`)).join(t('fundamentals.sep'))
  const up = reasons(s.drivers?.up), down = reasons(s.drivers?.down)
  return (
    <>
      <p className="dsh-fu-y">
        {!hasTotal ? t('inf2.fu.notEnough', { n: Math.round((s.coverage ?? 0) * 100) }) : (
          <>
            {up && <><span className="dsh-is-up">{t('fundamentals.up')}</span>{up}</>}
            {up && down && <i />}
            {down && <><span className="dsh-is-down">{t('fundamentals.down')}</span>{down}</>}
            {!up && !down && t('inf2.fu.noDriver')}
          </>
        )}
      </p>
      <ol className="dsh-fu-w" style={{ '--m1': `${X(-MILD).toFixed(2)}%`, '--m2': `${X(MILD).toFixed(2)}%` } as CSSProperties}>
        {rows.map(({ f, c }, i) => {
          const o = acc
          let bar = null
          if (c !== null) {
            acc += c
            const lo = Math.min(o, acc), hi = Math.max(o, acc)
            bar = (
              <>
                <i className={c > 0.0005 ? 'dsh-up' : c < -0.0005 ? 'dsh-down' : 'dsh-zero'} style={{ left: `${X(lo).toFixed(2)}%`, width: `${(X(hi) - X(lo)).toFixed(2)}%`, '--d': `${i * 50}ms` } as CSSProperties} />
                <u style={{ left: `${X(acc).toFixed(2)}%` }} />
              </>
            )
          }
          const asOf = f.asOf && f.score !== null ? ` · ${f.asOf}` : ''
          return (
            <li key={f.key} className={f.score === null ? 'dsh-na' : undefined}>
              <div className="dsh-fu-n">
                <b>{t(`fundamentals.f.${f.key}`)}</b>
                <p>{f.score === null ? t('inf2.fu.missing') : text(f)}</p>
                <small className="num">{t('inf2.fu.share', { n: Math.round(f.weight * 100) })}{f.score !== null && t('inf2.fu.itemScore', { v: pct(f.score) })}{asOf}</small>
              </div>
              <div className="dsh-fu-b" style={{ '--z': `${X(0).toFixed(2)}%` } as CSSProperties} data-neutral={i === 0 ? t('inf2.fu.neutralBand') : undefined}>{bar}</div>
              <em className={`num${c !== null && c > 0.0005 ? ' dsh-is-up' : c !== null && c < -0.0005 ? ' dsh-is-down' : ''}`}>{f.score === null ? t('fundamentals.na') : c === null ? '' : pt(c)}</em>
            </li>
          )
        })}
        {hasTotal && (
          <li className="dsh-fu-t">
            <div className="dsh-fu-n"><b>{t('inf2.fu.total')}</b></div>
            <div className="dsh-fu-b" style={{ '--z': `${X(0).toFixed(2)}%` } as CSSProperties}>
              <i className={s.score! > 0 ? 'dsh-up' : 'dsh-down'} style={{ left: `${X(Math.min(0, s.score!)).toFixed(2)}%`, width: `${((Math.abs(s.score!) / (mx - mn)) * 100).toFixed(2)}%`, '--d': `${rows.length * 50}ms` } as CSSProperties} />
            </div>
            <em className={`num ${dirOf(s)}`}>{pct(s.score)}</em>
          </li>
        )}
      </ol>
    </>
  )
}

function Foot({ s }: { s: FundSymbol }) {
  const { t } = useTranslation()
  return (
    <footer className="dsh-fu-f">
      <p>{t('fundamentals.coverage', { n: Math.round((s.coverage ?? 0) * 100) })}</p>
      <span>
        <Link className="dsh-tbtn" to="/calendar">{t('inf2.fu.toCal')}</Link>
        <Link className="dsh-tbtn" to={`/charts?symbol=${encodeURIComponent(s.symbol)}`}>{t('inf2.fu.toChart')}</Link>
      </span>
    </footer>
  )
}

/* ───────── 管理员：公开 / 收回、重新取数 / admin: publish / unpublish, refetch ───────── */

function AdminBar({ data, onChange }: { data: FundamentalsData; onChange: (d: FundamentalsData) => void }) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState<'pub' | 'refresh' | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [ask, setAsk] = useState(false)
  const pubBtn = useRef<HTMLButtonElement>(null)
  const togglePublic = async () => {
    const next = !data.public
    setAsk(false)
    setBusy('pub'); setErr(null)
    try {
      const s = await fundamentalsApi.saveSettings({ public: next })
      onChange({ ...data, public: s.public })
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally { setBusy(null) }
  }
  const refresh = async () => {
    setBusy('refresh'); setErr(null)
    try {
      const d = await fundamentalsApi.refresh()
      onChange({ ...d, ready: true, public: data.public })
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally { setBusy(null) }
  }
  return (
    <div className={`dsh-fu-ad${data.public ? ' dsh-on' : ''}`}>
      <span>
        <b>{t(data.public ? 'inf2.fu.isPublic' : 'inf2.fu.isHidden')}</b>
        {!data.public && t('inf2.fu.hiddenSub')}
        {err && <em className="dsh-is-down">{err}</em>}
      </span>
      <button type="button" className="dsh-tbtn" disabled={busy !== null} onClick={() => void refresh()}>
        {busy === 'refresh' ? t('inf2.fu.fetching') : t('fundamentals.admin.refresh')}
      </button>
      <button ref={pubBtn} type="button" className="dsh-tbtn" disabled={busy !== null} onClick={() => setAsk(true)}>
        {t(data.public ? 'inf2.fu.btnClose' : 'inf2.fu.btnOpen')}
      </button>
      {/* 确认框从「公开 / 收回」那颗钮里长出来，停在屏幕正中间（样稿 fu-ask）/ the confirm grows out of its button, centred */}
      <Dlg open={ask} onClose={() => setAsk(false)} from={pubBtn.current} label={t(data.public ? 'inf2.fu.askClose' : 'inf2.fu.askOpen')} width={440}>
        <div className="dsh-fu-ask">
          <h2>{t(data.public ? 'inf2.fu.askClose' : 'inf2.fu.askOpen')}</h2>
          <p>{t(data.public ? 'inf2.fu.askCloseSub' : 'inf2.fu.askOpenSub')}</p>
          <div>
            <button type="button" className="dsh-tbtn" onClick={() => setAsk(false)}>{t('common.cancel')}</button>
            <button type="button" className="dsh-tbtn dsh-p" onClick={() => void togglePublic()}>{t(data.public ? 'inf2.fu.doClose' : 'inf2.fu.doOpen')}</button>
          </div>
        </div>
      </Dlg>
    </div>
  )
}

/* ───────── 页面 / the page ───────── */

const REFRESH_MS = 5 * 60 * 1000

export default function Fundamentals2({ isAdmin, enabled }: { isAdmin: boolean; enabled: boolean }) {
  const { t } = useTranslation()
  const narrow = useMediaQuery('(max-width: 860px)')
  const [data, setData] = useState<FundamentalsData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pick, setPick] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setData(await fundamentalsApi.get())
      setError(null)
    } catch (e) {
      setError(localizeApiError(e instanceof Error ? e.message : String(e)))
    }
  }, [])
  useEffect(() => {
    if (!enabled) return
    void load()
    const id = window.setInterval(() => void load(), REFRESH_MS)
    return () => window.clearInterval(id)
  }, [load, enabled])

  const syms = useMemo(() => data?.symbols ?? [], [data])
  // 电脑上默认选第一个有分数的；手机上默认都收着 / desktop picks the first scored symbol; phones start collapsed
  const selId = pick ?? (narrow ? null : (syms.find(scored)?.symbol ?? null))
  const sel = syms.find((s) => s.symbol === selId && s.status === 'ok') ?? null
  const on = syms.filter(scored)
  const off = syms.filter((s) => !scored(s))

  // 挨得近的标签往上错开一层 / labels that would overlap step up a level
  const axRef = useRef<HTMLDivElement>(null)
  const stack = useCallback(() => {
    const ax = axRef.current
    if (!ax) return
    const W = ax.clientWidth
    const pins = Array.from(ax.querySelectorAll<HTMLElement>('.dsh-fu-pin')).map((e) => ({
      e, x: (parseFloat(e.style.left) / 100) * W, w: e.querySelector<HTMLElement>('.dsh-fu-pb')?.offsetWidth ?? 0,
    })).sort((a, b) => a.x - b.x)
    const ends: number[] = []
    let top = 0
    for (const p of pins) {
      const l = p.x - p.w / 2
      let k = 0
      while (ends[k] != null && ends[k] > l - 10) k++
      ends[k] = p.x + p.w / 2
      top = Math.max(top, k)
      p.e.style.setProperty('--k', String(k))
    }
    ax.style.setProperty('--n', String(top))
  }, [])
  useLayoutEffect(() => {
    stack()
    const ax = axRef.current
    if (!ax || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(stack)
    ro.observe(ax)
    return () => ro.disconnect()
  }, [stack, data, narrow, selId])

  const updated = data?.updatedAt ? parseTime(data.updatedAt) : null
  const fmtUp = new Intl.DateTimeFormat(LOCALE_TAG[currentLang()], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
  // 当天的只写几点几分（样稿「更新于 14:32」）/ same-day updates show just the time
  const fmtHm = new Intl.DateTimeFormat(LOCALE_TAG[currentLang()], { hour: '2-digit', minute: '2-digit', hour12: false })
  const name = (s: FundSymbol) => t(`fundamentals.sym.${s.symbol}`, { defaultValue: s.symbol })
  const bias = (s: FundSymbol) => t(`fundamentals.bias.${s.bias ?? 'insufficient'}`)

  let body: ReactNode
  if (error && !data) {
    body = (
      <div className="dsh-tile dsh-fu-0" role="alert">
        <span className="dsh-fu-eic"><Ic n="clock" /></span>
        <b>{t('inf2.fu.errTitle')}</b><p>{error}</p>
        <button type="button" className="dsh-tbtn" onClick={() => { setError(null); void load() }}>{t('common.retry')}</button>
      </div>
    )
  } else if (!data) {
    body = <div className="dsh-tile dsh-fu-0" aria-busy="true"><span className="dsh-fu-sk" /></div>
  } else if (!data.ready) {
    body = (
      <div className="dsh-tile dsh-fu-0">
        <span className="dsh-fu-eic"><Ic n="clock" /></span>
        <b>{t('inf2.fu.firstTitle')}</b><p>{t('inf2.fu.firstSub')}</p>
      </div>
    )
  } else if (narrow) {
    body = (
      <ul className="dsh-fu-l">
        {syms.map((s) => {
          if (s.status !== 'ok') {
            return (
              <li key={s.symbol} className="dsh-fu-off">
                <p><span className="dsh-fu-lg"><SymbolLogo symbol={s.symbol} size={28} /></span><span><b>{s.symbol}</b>{t('inf2.fu.noScore')}</span></p>
              </li>
            )
          }
          const open = selId === s.symbol
          return (
            <li key={s.symbol} className="dsh-tile">
              <button type="button" aria-expanded={open} onClick={() => setPick(open ? '' : s.symbol)}>
                <span className="dsh-fu-r1">
                  <span className="dsh-fu-lg"><SymbolLogo symbol={s.symbol} size={36} /></span>
                  <span><b>{s.symbol}</b>{name(s)}</span>
                  <strong className={dirOf(s)}>{bias(s)}</strong>
                  {scored(s) && <em className="num">{pct(s.score)}</em>}
                </span>
                <span className="dsh-fu-g" aria-hidden="true"><i />{scored(s) && <u style={{ left: `${(s.score! + 1) * 50}%` }} />}</span>
              </button>
              <div className="dsh-fu-o"><div>{open && <div className="dsh-fu-d dsh-in"><Why s={s} /><Foot s={s} /></div>}</div></div>
            </li>
          )
        })}
      </ul>
    )
  } else {
    body = (
      <>
        <section className="dsh-tile dsh-fu-x" aria-label={t('inf2.fu.axisAria')}>
          <div ref={axRef} className="dsh-fu-ax">
            <div className="dsh-fu-ln" />
            <p className="dsh-fu-zn" aria-hidden="true">
              <span style={{ left: '12.5%' }}>{t('fundamentals.bias.strong_bear')}</span>
              <span style={{ left: '33.75%' }}>{t('fundamentals.bias.bear')}</span>
              <span style={{ left: '50%' }}>{t('fundamentals.bias.neutral')}</span>
              <span style={{ left: '66.25%' }}>{t('fundamentals.bias.bull')}</span>
              <span style={{ left: '87.5%' }}>{t('fundamentals.bias.strong_bull')}</span>
            </p>
            {[25, 42.5, 57.5, 75].map((x) => <i key={x} className="dsh-fu-tk" style={{ left: `${x}%` }} />)}
            {on.map((s) => (
              <button key={s.symbol} type="button" className="dsh-fu-pin" aria-pressed={s.symbol === selId} style={{ left: `${(((s.score! + 1) / 2) * 100).toFixed(2)}%` }} onClick={() => setPick(s.symbol)}>
                <span className="dsh-fu-pb">
                  <span className="dsh-fu-lg"><SymbolLogo symbol={s.symbol} size={28} /></span>
                  <span><b>{s.symbol}</b><em className={`num ${dirOf(s)}`}>{pct(s.score)}</em></span>
                </span>
                <i />
                <span className="sr-only">{bias(s)}</span>
              </button>
            ))}
          </div>
          {off.length > 0 && (
            <p className="dsh-fu-of">
              {off.map((s) => s.status !== 'ok' ? (
                <span key={s.symbol}><span className="dsh-fu-lg"><SymbolLogo symbol={s.symbol} size={24} /></span><b>{s.symbol}</b>{t('inf2.fu.noScore')}</span>
              ) : (
                <button key={s.symbol} type="button" aria-pressed={s.symbol === selId} onClick={() => setPick(s.symbol)}>
                  <span className="dsh-fu-lg"><SymbolLogo symbol={s.symbol} size={24} /></span><b>{s.symbol}</b>{bias(s)}
                </button>
              ))}
            </p>
          )}
        </section>
        {sel && (
          <div key={sel.symbol} className="dsh-tile dsh-fu-d">
            <header>
              <div className="dsh-fu-dh">
                <span className="dsh-fu-lg dsh-lg"><SymbolLogo symbol={sel.symbol} size={46} /></span>
                <span><b>{sel.symbol}</b>{name(sel)}</span>
              </div>
              <p className="dsh-fu-v">
                <b className={dirOf(sel)}>{bias(sel)}</b>
                {scored(sel) && <em className="num">{pct(sel.score)}</em>}
              </p>
            </header>
            <Why s={sel} />
            <Foot s={sel} />
          </div>
        )}
      </>
    )
  }

  return (
    <>
      <header className="dsh-fu-h">
        <div>
          <h1>{t('nav.fundamentals')}</h1>
          <p>{t('inf2.fu.sub')}</p>
        </div>
        {updated && <span className="num">{t('inf2.fu.updated', { t: (updated.toDateString() === new Date().toDateString() ? fmtHm : fmtUp).format(updated) })}</span>}
      </header>
      {isAdmin && data && <AdminBar data={data} onChange={setData} />}
      {body}
      {data?.ready && (
        <div className="dsh-fu-ft">
          <section><h2>{t('inf2.fu.howHead')}</h2>{/* 原文自带「怎么看：」开头，标题已经说了，去掉 / the text opens with its own label; the heading says it already */}
            <p>{t('inf2.fu.how')}</p></section>
          <section>
            <h2>{t('inf2.fu.srcHead')}</h2>
            <p>
              {(data.credits ?? []).map((c, i) => (
                <span key={c.key}>
                  {i > 0 && t('inf2.fu.srcSep')}
                  {/* 来源名按语言显示（样稿是中文名），没收录的照后端原名 / source names per language (the sample shows Chinese names); unknown ones keep the backend name */}
                  {c.url ? <a href={c.url} target="_blank" rel="noopener noreferrer">{t(`inf2.fu.cr.${c.key}`, { defaultValue: c.name })}</a> : t(`inf2.fu.cr.${c.key}`, { defaultValue: c.name })}
                </span>
              ))}
              {(data.credits ?? []).length > 0 && t('inf2.fu.srcEnd')}
            </p>
          </section>
          <p className="dsh-fu-ds">{t('inf2.fu.disc')}</p>
        </div>
      )}
    </>
  )
}
