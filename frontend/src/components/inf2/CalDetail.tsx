// 2.0 财经日历：选中那一组的详情（电脑在右栏，手机和平板在居中弹窗里）。
//   一个大数字：公布前是倒计时，公布后是公布值（带高于 / 低于预期）；旁边是预期和前值。
//   有 AI 预案时：为什么重要、三种结果的尺子（预期停在正中，前值和公布值落在对应那一格）、背景和关注。
//   和用户持仓有关时列出那几笔，点进交易页。
// The selected group's detail (right column on desktop, a centred dialog on phones and tablets): one
// big figure (a countdown before release, the actual after), consensus and previous beside it; with an
// AI preview, why it matters, the three-outcome scale (consensus in the middle, previous and actual in
// their zones), background and watch points; and the user's positions it touches.
import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import type { EconGroup, EconOutcome, EconPreviewContent } from '../../api/econTypes'
import type { Position } from '../../api/types'
import { displaySymbol, fmtLots } from '../../api/utils'
import { filled, fmtNum, type Row } from '../admin/econ/econShared'
import SymbolLogo, { CurrencyFlag } from '../charts/pro/SymbolLogo'
import { fmtMoney, toneOf } from '../dash2/data'
import Ic from '../dash2/Ic'
import { CCY_SYM, Cd, Imp, Tri, atMs, compare, type CalState } from './calKit'

const OUTCOMES: EconOutcome[] = ['above', 'inline', 'below']
const CCY = new Set(['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'AUD', 'NZD', 'CAD', 'CNY', 'CNH', 'HKD', 'SGD', 'SEK', 'NOK', 'MXN', 'ZAR', 'TRY', 'KRW', 'INR'])

function AssetLogo({ a }: { a: string }) {
  const up = a.toUpperCase()
  if (CCY.has(up)) return <CurrencyFlag currency={up} size={18} />
  return <SymbolLogo symbol={up === 'XAU' ? 'XAUUSD' : up === 'XAG' ? 'XAGUSD' : up} size={18} />
}

/* ───────── 三种结果的尺子 / the three-outcome scale ───────── */

function Scale({ c, g, row, done, zh }: { c: EconPreviewContent; g: EconGroup; row: Row; done: boolean; zh: boolean }) {
  const { t } = useTranslation()
  const basis = c.basis ?? 'consensus'
  const v = row.v
  // 尺子正中那一点：按预期比就是预期，按前值比就是前值；按措辞（none）没有数字
  // The middle mark: consensus, or previous when the preview compares against it; none for wording-only
  const mid = basis === 'none' || !v ? null : basis === 'previous' ? v.previous : v.consensus
  const hit = done ? (g.outcome?.outcome ?? (mid != null ? compare(v?.actual, mid) : null)) : null
  const [openZ, setOpenZ] = useState<Record<string, boolean>>({})
  const box = useRef<HTMLElement>(null)
  const [tops, setTops] = useState<Record<string, number>>({})
  const prevZone = basis === 'consensus' && v ? compare(v.previous, v.consensus) : null
  const actual = hit && v && filled(v.actual) ? v.actual : null

  const lay = useCallback(() => {
    const el = box.current
    if (!el) return
    const z: Record<string, [number, number]> = {}
    el.querySelectorAll<HTMLElement>('.dsh-fc-z').forEach((n) => { z[n.dataset.z!] = [n.offsetTop, n.offsetHeight] })
    const midOf = (k: string) => (z[k] ? z[k][0] + z[k][1] / 2 : 0)
    const y: Record<string, number> = { c: midOf('inline') }
    if (prevZone) y.p = midOf(prevZone)
    if (hit && actual != null) y.a = midOf(hit)
    // 前值和公布值落在同一格：上下错开一点，不叠在一起 / previous and actual in one zone: nudge apart
    if (y.p != null && y.a != null && prevZone === hit && hit !== 'inline') {
      const up = Number(actual) > Number(v?.previous) ? -1 : 1
      y.a += up * 20; y.p -= up * 20
    }
    setTops((o) => (JSON.stringify(o) === JSON.stringify(y) ? o : y))
  }, [prevZone, hit, actual, v?.previous])
  useLayoutEffect(() => {
    lay()
    const el = box.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(lay)
    ro.observe(el)
    return () => ro.disconnect()
  }, [lay, openZ])

  const word = (o: EconOutcome) => t(`econ.scenario.${basis}.${o}`)
  const midLabel = basis === 'previous' ? t('econ.previous') : prevZone === 'inline' ? t('inf2.cal.consPrev') : t('econ.consensus')
  const toggle = (o: EconOutcome) => setOpenZ((s) => ({ ...s, [o]: !s[o] }))
  const onKey = (o: EconOutcome) => (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(o) } }

  return (
    <section ref={box} className={`dsh-fc-sc${hit ? ' dsh-out' : ''}${mid == null ? ' dsh-bare' : ''}`} aria-label={t('inf2.cal.threeWays')}>
      {OUTCOMES.map((o) => {
        const s = c.scenarios[o]
        const isHit = hit === o
        const fold = !!hit && !isHit
        return (
          <div
            key={o}
            className={`dsh-fc-z${isHit ? ' dsh-hit' : ''}`}
            data-z={o}
            {...(fold ? { role: 'button', tabIndex: 0, 'aria-expanded': !!openZ[o], onClick: () => toggle(o), onKeyDown: onKey(o) } : {})}
          >
            <h3>
              {word(o)}
              {mid != null && o !== 'inline' && <small className="num">{o === 'above' ? '> ' : '< '}{fmtNum(mid, v?.unit)}</small>}
              {isHit && <em>{t('inf2.cal.hit')}</em>}
            </h3>
            {s.impacts.length > 0 && (
              <ul>
                {s.impacts.map((im) => (
                  <li key={im.asset} className="dsh-fc-as">
                    <span className="dsh-fc-al"><AssetLogo a={im.asset} /></span>
                    {im.asset}
                    <span className={`dsh-fc-ad ${im.direction === 'bullish' ? 'dsh-is-up' : im.direction === 'bearish' ? 'dsh-is-down' : ''}`}>
                      {im.direction !== 'neutral' && <Ic n={im.direction === 'bullish' ? 'up' : 'down'} />}
                      <span className="sr-only">{t(im.direction === 'bullish' ? 'inf2.cal.bull' : im.direction === 'bearish' ? 'inf2.cal.bear' : 'inf2.cal.flatDir')}</span>
                      {t(`econ.strength.${im.strength}`)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <p>{zh ? s.reason_zh : s.reason_en}</p>
          </div>
        )
      })}
      {mid != null && (
        <div className="dsh-fc-sr" aria-hidden="true">
          <span className="dsh-fc-mk dsh-c" style={{ top: tops.c } as CSSProperties} hidden={hit === 'inline' && actual != null}>
            <b className="num">{fmtNum(mid, v?.unit)}</b><small>{midLabel}</small>
          </span>
          {prevZone && prevZone !== 'inline' && v && (
            <span className="dsh-fc-mk dsh-p" style={{ top: tops.p } as CSSProperties} hidden={actual != null && prevZone === hit && Number(actual) === Number(v.previous)}>
              <b className="num">{fmtNum(v.previous, v.unit)}</b><small>{t('econ.previous')}</small>
            </span>
          )}
          {actual != null && (
            <span className="dsh-fc-mk dsh-a" style={{ top: tops.a } as CSSProperties}>
              <b className="num">{fmtNum(actual, v?.unit)}</b><small>{t('econ.actual')}</small>
            </span>
          )}
        </div>
      )}
    </section>
  )
}

/* ───────── 详情 / the detail ───────── */

export default function CalDetail({ g, rows, state, now, zh, when, title, mine, inDlg, close }: {
  g: EconGroup
  rows: Row[]
  state: CalState
  now: number
  zh: boolean
  /** 「今天 21:30」/ "Today 21:30" */
  when: string
  title: string
  mine: Position[]
  inDlg: boolean
  close?: ReactNode
}) {
  const { t } = useTranslation()
  const c = g.preview?.status === 'ok' ? g.preview.content : null
  // 大数字看哪一项：判过结果的那一项，否则第一项（主指标）/ the figure the outcome was judged on, else the primary
  const row = (g.outcome && rows.find((r) => r.v?.measure === g.outcome!.measure)) || rows[0]
  const v = row?.v ?? null
  const valued = !!v && (filled(v.consensus) || filled(v.previous))
  const at = atMs(g)
  const soon = state === 'todo' && Number.isFinite(at) && at - now < 3_600_000
  const res = state === 'done' && v && filled(v.actual) ? (g.outcome?.outcome ?? compare(v.actual, v.consensus)) : null
  const ccy = g.currency ?? g.country
  const sym = CCY_SYM[(g.currency ?? '').toUpperCase()]
  const others = rows.filter((r) => r !== row)

  let big: ReactNode
  if (state === 'off') big = <><b className="dsh-word">{t('inf2.cal.cancelled')}</b><small>{t('inf2.cal.cancelledSub')}</small></>
  else if (state === 'wait') big = <><b className="dsh-word dsh-fc-wait">{t('econ.ticker.awaiting')}</b><small>{t('inf2.cal.waitSub')}</small></>
  else if (g.allDay || !Number.isFinite(at)) big = <><b className="dsh-word">{t('econ.allDay')}</b><small>{t('inf2.cal.allDaySub')}</small></>
  else if (state === 'todo') big = <><Cd to={at} className={`num${at - now > 86_400_000 ? ' dsh-word' : ''}`} /><small>{t('econ.ticker.in')}</small></>
  else if (!v || !filled(v.actual)) big = <><b className="dsh-word">{t('dash2.cal.ended')}</b><small>{valued ? t('inf2.cal.noActual') : t('inf2.cal.noFigure')}</small></>
  else big = (
    <>
      <b className="num">{fmtNum(v.actual, v.unit)}</b>
      <small>
        {row.label}
        {res && <span className="dsh-fc-tag dsh-hit"><Tri o={res} />{t(`econ.scenario.${g.outcome?.basis ?? 'consensus'}.${res}`)}</span>}
      </small>
    </>
  )

  const chart = sym ? <Link className="dsh-link" to={`/charts?symbol=${sym}`}>{t('inf2.cal.chart', { sym })}<Ic n="right" /></Link> : null

  return (
    <div className="dsh-fc-fd">
      <header className="dsh-fc-fdh">
        <div>
          <p className="dsh-fc-fk">
            {g.currency && <CurrencyFlag currency={g.currency} size={18} />}
            <span>{ccy}</span>
            <Imp n={g.importance} label={t(`econ.level.${Math.max(1, Math.min(3, g.importance))}`)} />
            <span>{t(`econ.level.${Math.max(1, Math.min(3, g.importance))}`)}</span>
            <span className="num">{when}</span>
          </p>
          <h2>{title}</h2>
          {inDlg && chart}
        </div>
        {inDlg ? close : chart}
      </header>

      <div className={`dsh-fc-n${soon ? ' dsh-soon' : ''}`}>
        <div className="dsh-fc-big">{big}</div>
        {valued && v && (
          <dl className="num">
            <div><dt>{t('econ.consensus')}</dt><dd>{fmtNum(v.consensus, v.unit) || '—'}</dd></div>
            <div><dt>{t('econ.previous')}</dt><dd>{fmtNum(v.previous, v.unit) || '—'}</dd></div>
          </dl>
        )}
      </div>

      {inDlg && others.length > 0 && (
        <table className="dsh-fc-ft num">
          <thead><tr><th>{t('inf2.cal.alsoOut')}</th><th>{t('econ.actual')}</th><th>{t('econ.consensus')}</th><th>{t('econ.previous')}</th></tr></thead>
          <tbody>
            {others.map((r) => {
              const o = state === 'done' ? compare(r.v?.actual, r.v?.consensus) : null
              return (
                <tr key={r.v?.measure ?? r.label}>
                  <th>{r.label}</th>
                  <td>{state === 'done' && filled(r.v?.actual) ? <>{fmtNum(r.v?.actual, r.v?.unit)}{o && <Tri o={o} label={t(`econ.scenario.consensus.${o}`)} />}</> : '—'}</td>
                  <td>{fmtNum(r.v?.consensus, r.v?.unit) || '—'}</td>
                  <td>{fmtNum(r.v?.previous, r.v?.unit) || '—'}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}

      {c ? (
        <>
          <p className="dsh-fc-why">{zh ? c.why_zh : c.why_en}</p>
          {row && <Scale c={c} g={g} row={row} done={state === 'done'} zh={zh} />}
          {((zh ? c.background_zh : c.background_en) || (zh ? c.watch_zh : c.watch_en)) && (
            <dl className="dsh-fc-dd">
              {(zh ? c.background_zh : c.background_en) && <div><dt>{t('econ.background')}</dt><dd>{zh ? c.background_zh : c.background_en}</dd></div>}
              {(zh ? c.watch_zh : c.watch_en) && <div><dt>{t('econ.watch')}</dt><dd>{zh ? c.watch_zh : c.watch_en}</dd></div>}
            </dl>
          )}
          <p className="dsh-fc-ai">{t('econ.aiNote')}</p>
        </>
      ) : (
        <p className="dsh-fc-no">
          {state === 'off' ? t('inf2.cal.noPv.off') : g.importance < 2 ? t('inf2.cal.noPv.low') : state === 'done' || state === 'wait' ? t('inf2.cal.noPv.past') : t('inf2.cal.noPv.later')}
        </p>
      )}

      {mine.length > 0 && state !== 'off' && g.importance > 1 && (
        <section className="dsh-fc-m">
          <h3>{t('inf2.cal.mineHead', { n: mine.length, ccy })}</h3>
          {mine.map((p, i) => (
            <Link key={`${p.ticket ?? i}`} to="/orders" state={{ tab: 'positions' }}>
              <SymbolLogo symbol={p.symbol} size={22} />
              <b>{displaySymbol(p.symbol)}</b>
              <span>{t(p.side === 'BUY' ? 'common.buy' : 'common.sell')} {t('inf2.cal.lots', { n: fmtLots(p.volume) })}</span>
              <span className={`num dsh-v ${toneOf(p.profit)}`}>{fmtMoney(p.profit, true)}</span>
              <Ic n="right" />
            </Link>
          ))}
        </section>
      )}
    </div>
  )
}
