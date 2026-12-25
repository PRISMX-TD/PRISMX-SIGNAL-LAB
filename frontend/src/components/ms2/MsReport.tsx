// 交易页「历史」上面的「按手动策略」（2026-12-21，样稿 assets/trade-more.js 的 rMs）：
// 近 90 天 / 本月，每个手动策略一行：笔数、胜率（少于 10 笔不比）、平均 R、盈亏比、最大回撤、净盈亏；
// 点开看规则、最赚的品种和时段、平均持仓、平均赚 / 亏，和「在历史里看这 N 笔」。最后一行是没贴策略的手动单。
// 数据就是历史页签已经拿到的平仓，不够盖住这段时间就往前翻（最多 MAX_PAGES 页）。
//
// "By manual strategy" above the trade history: one row per strategy for 90 days / this month, expandable,
// plus the untagged manual trades. Uses the history tab's own closed trades, paging back to cover the range.
import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { displaySymbol } from '../../api/utils'
import type { PositionRow } from '../tr2/ClosedTradesList'
import Ic from '../dash2/Ic'
import { fmtDurationText } from '../winrate/shared'
import { MS_MIN_SAMPLE, msPerf, useManualStrategies } from '../../utils/manualStrategies'
import { toMsRow, type MsRow } from '../../utils/hooks/useMsTrades'
import { MsChip, NONE } from './MsPick'
import { MsSpark } from './MsManual'

const DAY = 86400000
const MAX_PAGES = 8
const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')
const usd = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const tone = (v: number) => (v > 0 ? 'dsh-up' : v < 0 ? 'dsh-down' : undefined)
const rTxt = (v: number) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2)}R`

function best<K extends string>(list: MsRow[], key: (x: MsRow) => K | undefined): { k: K; net: number; n: number } | null {
  const m = new Map<K, { net: number; n: number }>()
  for (const x of list) { const k = key(x); if (!k) continue; const v = m.get(k) ?? { net: 0, n: 0 }; v.net += x.net; v.n++; m.set(k, v) }
  let out: { k: K; net: number; n: number } | null = null
  for (const [k, v] of m) if (v.n >= 2 && (!out || v.net > out.net)) out = { k, ...v }
  return out
}

export default function MsReport({ rows, hasMore, loadingMore, onLoadMore, resetKey, onFilter }: {
  rows: PositionRow[]
  hasMore: boolean
  loadingMore: boolean
  onLoadMore: () => void
  resetKey: string | null
  onFilter: (id: string) => void
}) {
  const { t } = useTranslation()
  const ms = useManualStrategies()
  const [range, setRange] = useState<'d90' | 'month'>('d90')
  const [open, setOpen] = useState<string | null>(null)
  const [fold, setFold] = useState(false)
  const [pages, setPages] = useState(0)
  useEffect(() => { setPages(0); setOpen(null) }, [resetKey])

  const now = new Date()
  const since = range === 'd90' ? Date.now() - 90 * DAY : new Date(now.getFullYear(), now.getMonth(), 1).getTime()
  const sinceDay = Math.floor(since / DAY)
  const all = useMemo(() => rows.map((r) => toMsRow(r, ms)), [rows, ms])
  const oldest = all.reduce((m, x) => (Number.isFinite(x.closeMs) ? Math.min(m, x.closeMs) : m), Infinity)
  const covered = !hasMore || oldest < since
  useEffect(() => {
    if (covered || loadingMore || pages >= MAX_PAGES) return
    setPages((n) => n + 1)
    onLoadMore()
  }, [covered, loadingMore, pages, onLoadMore])

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const inRange = useMemo(() => all.filter((x) => x.closeMs >= since), [all, sinceDay])
  const table = useMemo(() => {
    const ids = new Set(inRange.map((x) => x.strategyId).filter((x): x is string => !!x))
    const list = ms.items.filter((s) => !s.archived || ids.has(s.id)).map((s) => {
      const mine = inRange.filter((x) => x.strategyId === s.id)
      return { s, mine, p: msPerf(mine) }
    })
    return list.sort((a, b) => Number(a.s.archived) - Number(b.s.archived) || b.p.net - a.p.net)
  }, [inRange, ms.items])
  const un = inRange.filter((x) => x.manual && !x.strategyId)
  const lead = table.filter((x) => x.p.n >= MS_MIN_SAMPLE).sort((a, b) => b.p.net - a.p.net)[0] ?? null
  const tagged = table.reduce((a, x) => a + x.p.n, 0)

  return (
    <section className={cls('dsh-tile dsh-ms-t', fold && 'dsh-is-fold')} aria-label={t('ms2.repTitle')}>
      <header className="dsh-ms-th">
        <h2>{t('ms2.repTitle')}</h2>
        <div className="dsh-sgm dsh-sm" role="group" aria-label={t('ms2.repRange')}>
          <button type="button" aria-pressed={range === 'd90'} onClick={() => setRange('d90')}>{t('ms2.d90')}</button>
          <button type="button" aria-pressed={range === 'month'} onClick={() => setRange('month')}>{t('ms2.month')}</button>
        </div>
        <button type="button" className="dsh-ms-fold" aria-expanded={!fold} onClick={() => setFold((v) => !v)} aria-label={fold ? t('ms2.unfold') : t('ms2.fold')}><Ic n="chevd" /></button>
      </header>
      {!fold && (
        <>
          <p className="dsh-ms-lead">
            {!covered && pages < MAX_PAGES ? t('ms2.repLoading')
              : !tagged ? t('ms2.repNone')
              : lead ? t(lead.p.net > 0 ? 'ms2.leadUp' : 'ms2.leadDown', { name: lead.s.name, n: lead.p.n, net: usd(lead.p.net) })
              : t('ms2.leadThin', { n: MS_MIN_SAMPLE })}
            {!covered && pages >= MAX_PAGES && <> {t('ms2.repPartial')}</>}
          </p>
          <div className="dsh-ms-tbl" role="table" aria-label={t('ms2.repTitle')}>
            <div className="dsh-ms-tr dsh-ms-thd" role="row">
              <span role="columnheader">{t('ms2.colName')}</span>
              <span role="columnheader">{t('ms2.colN')}</span>
              <span role="columnheader">{t('ms2.rate')}</span>
              <span role="columnheader">{t('ms2.avgR')}</span>
              <span role="columnheader" className="dsh-ms-wd">{t('ms2.colPayoff')}</span>
              <span role="columnheader" className="dsh-ms-wd">{t('ms2.colDd')}</span>
              <span role="columnheader">{t('ms2.net')}</span>
              <span aria-hidden="true" />
            </div>
            {table.map(({ s, mine, p }) => {
              const isOpen = open === s.id
              const sym = isOpen ? best(mine, (x) => x.symbol) : null
              const ses = isOpen ? best(mine, (x) => x.session) : null
              return (
                <div key={s.id} className={cls('dsh-ms-row', isOpen && 'dsh-is-open')} style={{ '--ms': s.color } as CSSProperties}>
                  <button type="button" className="dsh-ms-tr" role="row" aria-expanded={isOpen} disabled={!p.n} onClick={() => setOpen(isOpen ? null : s.id)}>
                    <span role="cell"><MsChip s={s} /></span>
                    <span role="cell" className="num">{p.n}</span>
                    <span role="cell" className="num">{!p.n ? '–' : p.n < MS_MIN_SAMPLE ? <span className="dsh-dim">{t('ms2.thin')}</span> : `${Math.round(p.rate * 100)}%`}</span>
                    <span role="cell" className="num">{p.avgR == null ? '–' : rTxt(p.avgR)}</span>
                    <span role="cell" className="num dsh-ms-wd">{p.payoff == null || !p.w ? '–' : p.payoff.toFixed(2)}</span>
                    <span role="cell" className="num dsh-ms-wd">{p.dd ? usd(-p.dd) : '–'}</span>
                    <span role="cell" className={cls('num', tone(p.net))}>{p.n ? usd(p.net) : '–'}</span>
                    <span aria-hidden="true" className="dsh-ms-chev">{p.n > 0 && <Ic n="chevd" />}</span>
                  </button>
                  {isOpen && (
                    <div className="dsh-ms-x">
                      <div className="dsh-ms-xl">
                        {s.rules ? <p className="dsh-ms-xr">{s.rules}</p> : <p className="dsh-ms-xr dsh-dim">{t('ms2.noRulesShort')}</p>}
                        <MsSpark curve={p.curve} color={s.color} w={320} h={48} />
                        {p.noSl > 0 && <p className="dsh-ms-xn">{t('ms2.noSlN', { n: p.noSl })}</p>}
                      </div>
                      <dl className="dsh-ms-xd num">
                        <div><dt>{t('ms2.bestSym')}</dt><dd>{sym ? <>{displaySymbol(sym.k)} <b className={tone(sym.net)}>{usd(sym.net)}</b></> : '–'}</dd></div>
                        <div><dt>{t('ms2.bestSes')}</dt><dd>{ses ? <>{t(`ms2.ses.${ses.k}`)} <b className={tone(ses.net)}>{usd(ses.net)}</b></> : '–'}</dd></div>
                        <div><dt>{t('ms2.hold')}</dt><dd>{p.hold ? fmtDurationText(t, p.hold / 1000) : '–'}</dd></div>
                        <div><dt>{t('ms2.awal')}</dt><dd><b className="dsh-up">{usd(p.aw)}</b> / <b className="dsh-down">{usd(-p.al)}</b></dd></div>
                      </dl>
                      <button type="button" className="dsh-tbtn dsh-sm" onClick={() => onFilter(s.id)}>{t('ms2.seeN', { n: p.n })}</button>
                    </div>
                  )}
                </div>
              )
            })}
            <div className="dsh-ms-row dsh-ms-un2">
              <div className="dsh-ms-tr" role="row">
                <span role="cell"><MsChip s={null} empty={t('ms2.untaggedShort')} /></span>
                <span role="cell" className="num">{un.length}</span>
                <span role="cell" className="dsh-ms-unp">
                  <span>{un.length ? t('ms2.unRow') : t('ms2.unRowNone')}</span>
                  {un.length > 0 && <button type="button" className="dsh-tbtn dsh-sm" onClick={() => onFilter(NONE)}>{t('ms2.tagNow')}</button>}
                </span>
                <span role="cell" className={cls('num', tone(un.reduce((a, x) => a + x.net, 0)))}>{un.length ? usd(un.reduce((a, x) => a + x.net, 0)) : '–'}</span>
              </div>
            </div>
          </div>
          <p className="dsh-ms-note">{t('ms2.repNote')}</p>
        </>
      )}
    </section>
  )
}
