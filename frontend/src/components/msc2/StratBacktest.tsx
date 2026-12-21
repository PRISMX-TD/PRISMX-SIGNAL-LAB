// 2.0 编辑器第 4 步「回测并启用」（样稿 .sg-panel 第四步 + .sg-res）：左边是回测设置（往回跑多久、能用的历史、
// 每笔冒险、起始本金、资金方式、运行），右边是结果（收益、净值曲线、六个数、成本、前后两段、没结束的单、
// 每一笔在图上哪里、逐单明细）。逻辑照搬 components/strategies/BacktestPanel.tsx（文件留着），只是把设置和结果
// 拆成两块，状态放在 useBacktest 里由编辑器持有，好让两块分别摆在左右两栏。
//
// 2.0 editor step 4: backtest settings on the left (range, available history, risk per trade, capital, mode,
// run) and results on the right (return, equity curve, six figures, costs, the two halves, unfinished trades,
// where each trade sits on the chart, the trade list). Logic copied from components/strategies/BacktestPanel.tsx
// (kept); settings and results are split, with the state in useBacktest held by the editor so the two can sit
// in separate columns.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { strategyApi } from '../../api/client'
import type {
  Candle, StopLossMethod, StrategyBacktestResult, StrategyBacktestSummary, StrategyCoverage, TakeProfitMethod,
} from '../../api/types'
import { displaySymbol, fmtDate, localizeApiError } from '../../api/utils'
import i18n from '../../i18n'
import { EMPTY } from '../../utils/format'
import Ic from '../dash2/Ic'
import { BacktestChart } from '../strategies/BacktestPanel'
import { deriveOverlays } from '../strategies/conditionOverlays'
import type { ConditionPayload } from '../strategies/conditionTypes'
import { NumRow, cls, condColor, ivName, whenOf } from './StratParts'
import LqSlider from '../lq/LqSlider'

const DAY_CHOICES = [30, 90, 180, 365]
const PAGE = 20
const CHART_TRADE_CAP = 500
const money = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 0 })
const sPct = (v: number, d = 1) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(d)}%`
const pct0 = (v: number | null) => (v == null ? EMPTY : `${Math.round(v * 100)}%`)

export interface BtInput {
  rules: ConditionPayload
  symbol: string
  interval: string
  stopLossMethod: StopLossMethod
  stopLossValue: number
  takeProfitMethod: TakeProfitMethod
  takeProfitValue: number
  oneTradeAtATime: boolean
  exitTimeoutBars: number | null
}

export function useBacktest(p: BtInput, onResult?: (r: StrategyBacktestResult) => void) {
  const [days, setDays] = useState(90)
  const [riskPct, setRiskPct] = useState(1.0)
  const [capital, setCapital] = useState(10000)
  const [mode, setMode] = useState<'compound' | 'flat'>('compound')
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<StrategyBacktestResult | null>(null)
  const [ranKey, setRanKey] = useState<string | null>(null)
  const [ranCapital, setRanCapital] = useState(10000)
  const [bars, setBars] = useState<Candle[]>([])
  const [coverage, setCoverage] = useState<StrategyCoverage | null>(null)
  const [coverageLoading, setCoverageLoading] = useState(false)
  const runId = useRef(0)
  const key = JSON.stringify([p, days, riskPct, capital, mode])

  // 回测之前先查实际能用的历史（spec 验收标准第 4 条）/ coverage before any run (spec criterion 4)
  useEffect(() => {
    let alive = true
    setCoverageLoading(true)
    strategyApi.coverage([p.symbol], [p.interval])
      .then((r) => { if (alive) setCoverage(r.coverage[0] ?? null) })
      .catch(() => { if (alive) setCoverage(null) })
      .finally(() => { if (alive) setCoverageLoading(false) })
    return () => { alive = false }
  }, [p.symbol, p.interval])

  const run = useCallback(async () => {
    const id = ++runId.current
    setRunning(true)
    setError(null)
    try {
      const res = await strategyApi.backtest({ ...p, days, riskPct, capital, mode })
      if (id !== runId.current) return
      setResult(res)
      setRanKey(key)
      setRanCapital(capital)
      onResult?.(res)
      // K 线另拉一次，必须走 backtestBars 并带同一个 days（见 BacktestPanel 的说明）
      // Candles fetched separately through backtestBars with the same days (see BacktestPanel)
      if (!res.insufficientData) {
        strategyApi.backtestBars(p.symbol, p.interval, days)
          .then((h) => { if (id === runId.current) setBars(h.bars) })
          .catch(() => { if (id === runId.current) setBars([]) })
      }
    } catch (e) {
      if (id !== runId.current) return
      setError(e instanceof Error ? localizeApiError(e.message) : String(i18n.t('common.error')))
    } finally {
      if (id === runId.current) setRunning(false)
    }
  }, [p, days, riskPct, capital, mode, key, onResult])

  return {
    days, setDays, riskPct, setRiskPct, capital, setCapital, mode, setMode,
    running, error, result, bars, coverage, coverageLoading, run, ranCapital,
    stale: result != null && ranKey !== key,
  }
}
export type Bt = ReturnType<typeof useBacktest>

/* ───────── 左边：设置 / left: settings ───────── */

export function BtSettings({ bt, symbol, interval }: { bt: Bt; symbol: string; interval: string }) {
  const { t } = useTranslation()
  const c = bt.coverage
  const avail = c ? Math.floor(c.spanDays) : 0
  const short = !!c && avail < bt.days * 0.8
  const bad = !!c && (c.bars === 0 || !c.feedActive)
  return (
    <>
      <div className="dsh-cs-ph"><h2>{t('msc2.strat.btTitle')}</h2></div>
      <div className="dsh-cs-fld">
        <span id="cs-bt-days">{t('msc2.strat.btDays')}</span>
        <div className="dsh-sgm" role="radiogroup" aria-labelledby="cs-bt-days">
          {DAY_CHOICES.map((d) => <button key={d} type="button" role="radio" aria-checked={bt.days === d} aria-pressed={bt.days === d} onClick={() => bt.setDays(d)}>{t('tr2.h.days', { n: d })}</button>)}
        </div>
      </div>
      {/* 能用的历史：选的天数比实际多就变成琥珀色，数据断了 / 没在推变红（同 CoverageNotice）
          Available history: amber when shorter than asked, red when empty or the feed is off (as CoverageNotice) */}
      <div className={cls('dsh-cs-cov', (short || bad) && 'dsh-warn', bad && 'dsh-bad')} role={short || bad ? 'alert' : 'status'}>
        {bt.coverageLoading ? <p>{t('strategy.coverageLoading')}</p> : c ? (
          <>
            <div><i style={{ '--w': Math.min(1, avail / bt.days).toFixed(4) } as CSSProperties} /></div>
            <p>
              {t('strategy.coverageHeadline', { symbol: displaySymbol(c.symbol), interval: ivName(t, c.interval), requested: bt.days, available: avail })}
              {c.earliestT != null && c.latestT != null && (
                <small className="num">{t('strategy.coverageRange', { from: fmtDate(new Date(c.earliestT * 1000).toISOString()), to: fmtDate(new Date(c.latestT * 1000).toISOString()), n: c.bars.toLocaleString('en-US') })}</small>
              )}
              {!c.feedActive && <small>{t('strategy.coverageFeedInactive')}</small>}
            </p>
          </>
        ) : <p>{displaySymbol(symbol)} · {ivName(t, interval)}</p>}
      </div>
      <NumRow label={t('msc2.strat.btRisk')} sub={t('msc2.strat.btRiskSub')} value={bt.riskPct} min={0.1} max={3} step={0.1} isFloat unit="%" onChange={bt.setRiskPct} />
      <LqSlider className="dsh-cs-range" min={0.1} max={3} step={0.1} value={bt.riskPct} onChange={bt.setRiskPct} aria-label={t('simulator.risk')} valueText={(v) => `${v}%`} />
      <NumRow label={t('msc2.strat.btCapital')} value={bt.capital} min={1} max={1e9} step={1000} unit="USD" onChange={bt.setCapital} />
      <div className="dsh-cs-fld dsh-row">
        <span id="cs-bt-mode">{t('msc2.strat.btMode')}</span>
        <div className="dsh-sgm dsh-sm" role="radiogroup" aria-labelledby="cs-bt-mode">
          <button type="button" role="radio" aria-checked={bt.mode === 'compound'} aria-pressed={bt.mode === 'compound'} onClick={() => bt.setMode('compound')}>{t('msc2.strat.btCompound')}</button>
          <button type="button" role="radio" aria-checked={bt.mode === 'flat'} aria-pressed={bt.mode === 'flat'} onClick={() => bt.setMode('flat')}>{t('msc2.strat.btFlat')}</button>
        </div>
      </div>
      <button className={cls('dsh-tbtn dsh-lg', (!bt.result || bt.stale) && 'dsh-go')} type="button" onClick={bt.run} disabled={bt.running} aria-busy={bt.running}>
        {bt.running ? <><i className="dsh-cs-spin" />{t('strategy.backtesting')}</> : bt.result ? (bt.stale ? t('msc2.strat.btRerunNew') : t('msc2.strat.btRerun')) : t('strategy.runBacktest')}
      </button>
      {bt.error && <p className="dsh-cs-hint dsh-bad" role="alert">{bt.error}</p>}
    </>
  )
}

/* ───────── 右边：结果 / right: results ───────── */

function Equity({ r, capital }: { r: StrategyBacktestResult; capital: number }) {
  const { t } = useTranslation()
  const a = r.points.map((p) => p.equity)
  const b = [capital, ...r.withoutCosts.trades.map((x) => x.equityAfter)]
  if (a.length < 2) return null
  const W = 600, H = 200
  const all = [...a, ...b, capital]
  const lo0 = Math.min(...all), hi0 = Math.max(...all), padv = (hi0 - lo0) * 0.08 || 1
  const lo = lo0 - padv, hi = hi0 + padv
  const Y = (v: number) => H - ((v - lo) / (hi - lo)) * H
  const line = (xs: number[]) => xs.map((v, i) => `${i ? 'L' : 'M'}${((i / (xs.length - 1)) * W).toFixed(1)},${Y(v).toFixed(1)}`).join('')
  const ta = r.points[0]?.t, tb = r.points[r.points.length - 1]?.t
  return (
    <div className="dsh-cs-eq">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={t('simulator.equityCurve')}>
        <line x1="0" x2={W} y1={Y(capital)} y2={Y(capital)} className="dsh-cs-eq-base" vectorEffect="non-scaling-stroke" />
        <path d={`${line(a)}L${W},${H}L0,${H}Z`} className="dsh-cs-eq-f" />
        {b.length > 1 && <path d={line(b)} className="dsh-cs-eq-g" vectorEffect="non-scaling-stroke" />}
        <path d={line(a)} className="dsh-cs-eq-l" vectorEffect="non-scaling-stroke" />
      </svg>
      <p className="num"><span>{ta ? fmtDate(ta) : ''}</span><span>{t('simulator.baseline')} {money(capital)}</span><span>{tb ? fmtDate(tb) : ''}</span></p>
    </div>
  )
}

function M6({ s, c }: { s: StrategyBacktestSummary; c: StrategyBacktestSummary | null }) {
  const { t } = useTranslation()
  const sub = (v: string) => (c ? <small>{t('msc2.strat.noCost', { v })}</small> : null)
  return (
    <dl className="dsh-cs-m6 num">
      <div><dt>{t('simulator.winRate')}</dt><dd>{pct0(s.winRate)}<i>{s.wins} / {s.wins + s.losses}</i></dd>{c && sub(pct0(c.winRate))}</div>
      <div><dt>{t('simulator.maxDrawdown')}</dt><dd className="dsh-is-down">{s.maxDrawdownPct.toFixed(1)}%</dd>{c && sub(`${c.maxDrawdownPct.toFixed(1)}%`)}</div>
      <div><dt>{t('simulator.maxLossStreak')}</dt><dd>{t('msc2.strat.nTrades', { n: s.maxLossStreak })}</dd>{c && sub(t('msc2.strat.nTrades', { n: c.maxLossStreak }))}</div>
      <div><dt>{t('simulator.avgRr')}</dt><dd>{s.avgRr == null ? EMPTY : `${s.avgRr.toFixed(2)}R`}</dd>{c && sub(c.avgRr == null ? EMPTY : `${c.avgRr.toFixed(2)}R`)}</div>
      <div><dt>{t('simulator.returnPct')}</dt><dd className={s.returnPct >= 0 ? 'dsh-is-up' : 'dsh-is-down'}>{sPct(s.returnPct)}</dd>{c && sub(sPct(c.returnPct))}</div>
      <div><dt>{t('simulator.finalEquity')}</dt><dd>{money(s.finalEquity)}</dd>{c && sub(money(c.finalEquity))}</div>
    </dl>
  )
}

export function BtResults({ bt, rules, symbol, interval }: { bt: Bt; rules: ConditionPayload; symbol: string; interval: string }) {
  const { t } = useTranslation()
  const r = bt.result
  const [noCost, setNoCost] = useState(true)
  const [page, setPage] = useState(0)
  const ovs = useMemo(() => deriveOverlays(rules.conditions), [rules.conditions])
  const [shown, setShown] = useState<string[]>([])
  useEffect(() => { setShown((p) => p.filter((id) => ovs.some((o) => o.id === id))) }, [ovs])
  useEffect(() => { setPage(0) }, [r])
  const colorOf = useCallback((id: string) => condColor(Math.max(0, ovs.findIndex((o) => o.id === id))), [ovs])
  const drawn = useMemo(() => ovs.filter((o) => shown.includes(o.id)), [ovs, shown])

  if (bt.running && !r) {
    return (
      <section className="dsh-tile dsh-cs-run" aria-live="polite">
        <div className="dsh-cs-scan"><i /></div>
        <p>{t('strategy.backtesting')}</p>
        <small>{displaySymbol(symbol)} · {ivName(t, interval)} · {t('tr2.h.days', { n: bt.days })}</small>
      </section>
    )
  }
  if (!r) {
    return (
      <section className="dsh-tile dsh-cs-empty dsh-lg">
        <span className="dsh-tp-eic" aria-hidden="true"><Ic n="layers" /></span>
        <p>{t('msc2.strat.btIdle')}</p>
        <small>{t('strategy.stepReviewHint')}</small>
      </section>
    )
  }
  if (r.insufficientData) {
    return (
      <section className="dsh-tile dsh-cs-empty dsh-lg" role="alert">
        <p>{t('msc2.strat.btThin')}</p>
        <small>{t('strategy.btInsufficient', { bars: r.barsUsed, requested: r.requestedDays })}</small>
      </section>
    )
  }
  const s = r.summary
  const desc = [...r.trades].reverse()
  const pages = Math.max(1, Math.ceil(desc.length / PAGE))
  const fit = r.overfitRisk
  const sec = (k: 'inSample' | 'outOfSample') => r[k].summary
  return (
    <div className="dsh-cs-res-col">
      {bt.stale && <p className="dsh-tile dsh-cs-stale" role="status">{t('msc2.strat.btStale')}</p>}
      <section className="dsh-tile dsh-cs-sum">
        <div className="dsh-cs-sum-h">
          <div>
            <p className="dsh-cs-eb">{t('strategy.btScope', { bars: r.barsUsed.toLocaleString('en-US'), requested: r.requestedDays })}{r.cached && ` · ${t('strategy.btCached')}`}</p>
            <p className={cls('dsh-cs-big num', s.returnPct >= 0 ? 'dsh-is-up' : 'dsh-is-down')}>{sPct(s.returnPct)}</p>
            <p className="dsh-cs-from num">{t('msc2.strat.became', { a: money(bt.ranCapital), b: money(s.finalEquity) })}</p>
          </div>
          <p className="dsh-cs-eqk"><span><i />{t('msc2.strat.withCost')}</span>{noCost && <span className="dsh-g"><i />{t('msc2.strat.withoutCost')}</span>}</p>
        </div>
        <Equity r={r} capital={bt.ranCapital} />
        <M6 s={s} c={noCost ? r.withoutCosts.summary : null} />
        {s.busted && <p className="dsh-cs-hint dsh-bad">{t('simulator.busted')}</p>}
        <div className="dsh-cs-cost">
          <p><b>{t('strategy.btTotalCost', { cost: money(r.totalCost) })}</b></p>
          <small>{t('strategy.btCostHint')}</small>
          <label className="dsh-cs-chk"><input type="checkbox" checked={noCost} onChange={(e) => setNoCost(e.target.checked)} />{t('strategy.btShowWithoutCosts')}</label>
        </div>
      </section>

      {/* 前 70% / 后 30%：后段明显更差说明是拟合出来的。三态：命中 / 样本不足未评估 / 未命中
          In / out of sample: a much worse second part means curve-fitting. Three states as before */}
      <section className={cls('dsh-tile dsh-cs-fit', fit.flagged && 'dsh-warn')}>
        <div className="dsh-cs-fit-t">
          <h2>{fit.flagged ? t('msc2.strat.fitBad') : fit.insufficientSample ? t('msc2.strat.fitThin') : t('msc2.strat.fitOk')}</h2>
          <p>{fit.flagged ? (fit.reason === 'winRateDrop' ? t('strategy.overfitWinRateDrop') : t('strategy.overfitReturnFlip')) : fit.insufficientSample ? t('strategy.overfitNotEvaluated') : t('strategy.overfitClear')}</p>
          <small>{t('strategy.btSampleHint')}</small>
        </div>
        <div className="dsh-cs-fit-g num" role="table">
          <dl className="dsh-h" role="row"><dt role="columnheader" /><dd role="columnheader">{t('simulator.winRate')}</dd><dd role="columnheader">{t('simulator.returnPct')}</dd><dd role="columnheader">{t('simulator.avgRr')}</dd><dd role="columnheader">{t('msc2.strat.trades')}</dd></dl>
          {(['inSample', 'outOfSample'] as const).map((k) => {
            const x = sec(k)
            return (
              <dl key={k} role="row" title={t('strategy.btSampleMeta', { bars: r[k].barsUsed, trades: x.wins + x.losses })}>
                <dt role="rowheader">{k === 'inSample' ? t('strategy.btInSample') : t('strategy.btOutOfSample')}</dt>
                <dd role="cell">{pct0(x.winRate)}</dd>
                <dd role="cell" className={x.returnPct >= 0 ? 'dsh-is-up' : 'dsh-is-down'}>{sPct(x.returnPct)}</dd>
                <dd role="cell">{x.avgRr == null ? EMPTY : `${x.avgRr.toFixed(2)}R`}</dd>
                <dd role="cell">{t('msc2.strat.nTrades', { n: x.wins + x.losses })}</dd>
              </dl>
            )
          })}
        </div>
      </section>

      <section className="dsh-tile dsh-cs-tr">
        <header className="dsh-tile-h">
          <h2>{t('msc2.strat.where')}</h2>
          {ovs.length > 0 && (
            <div className="dsh-cs-ovs" role="group" aria-label={t('strategy.overlayTitle')}>
              {ovs.map((o) => (
                <button key={o.id} type="button" aria-pressed={shown.includes(o.id)} onClick={() => setShown((p) => (p.includes(o.id) ? p.filter((x) => x !== o.id) : [...p, o.id]))}>
                  <i className="dsh-cs-dot" style={{ background: colorOf(o.id) }} />{o.label}
                </button>
              ))}
            </div>
          )}
        </header>
        <p className="dsh-cs-hint">{r.trades.length > CHART_TRADE_CAP ? t('strategy.chartHintCapped', { n: r.trades.length, shown: CHART_TRADE_CAP }) : t('strategy.chartHint', { n: r.trades.length })}</p>
        {bt.bars.length > 0 && (
          <div className="dsh-cs-kl">
            <BacktestChart bars={bt.bars} trades={r.trades} openPositions={r.openPositions} overlays={drawn} colorOf={colorOf} v2 baseHeight={typeof window !== 'undefined' && window.innerWidth < 761 ? 260 : 360} />
          </div>
        )}
        {r.openPositions.length > 0 && (
          <div className="dsh-cs-open">
            <p>{t('strategy.openPositionNotice', { count: r.openPositions.length })}</p>
            <ul>
              {r.openPositions.map((p, i) => (
                <li key={i} className="num">
                  <span className={cls('dsh-side', p.side === 'BUY' ? 'dsh-up' : 'dsh-down')}>{p.side === 'BUY' ? t('common.buy') : t('common.sell')}</span>
                  <b>{whenOf(t, p.entryTime * 1000)}</b>
                  <span>{t('signals.entry')} <i>{p.entryPrice}</i></span>
                  <span>{t('signals.stopLoss')} <i>{p.stopLoss}</i></span>
                  <span>{t('signals.takeProfit')} <i>{p.takeProfit}</i></span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {desc.length > 0 && (
          // 手机上整张表横向滑着看全六列（以前把「R」和「之后资金」两列藏掉了）/ on phones the table scrolls sideways to show all six columns (R and equity-after used to be hidden)
          <div className="dsh-cs-tbx" tabIndex={0} role="region" aria-label={t('simulator.trades')}>
            <div className="dsh-cs-tb num" role="table" aria-label={t('simulator.trades')}>
              <div className="dsh-h" role="row">
                <span role="columnheader">{t('orders.colTime')}</span><span role="columnheader">{t('orders.colSide')}</span><span role="columnheader">{t('simulator.result')}</span>
                <span role="columnheader">{t('simulator.tradeRr')}</span><span role="columnheader">{t('simulator.tradePnl')}</span><span role="columnheader">{t('simulator.equityAfter')}</span>
              </div>
              {desc.slice(page * PAGE, page * PAGE + PAGE).map((x) => (
                <div key={x.id} role="row">
                  <span role="cell">{whenOf(t, x.entryTime * 1000)}</span>
                  <span role="cell"><span className={cls('dsh-side', x.side === 'BUY' ? 'dsh-up' : 'dsh-down')}>{x.side === 'BUY' ? t('common.buy') : t('common.sell')}</span></span>
                  <span role="cell" className={x.result === 'HIT_TP' ? 'dsh-is-up' : x.result === 'HIT_SL' ? 'dsh-is-down' : undefined}>
                    {x.result === 'HIT_TP' ? t('winrate.hitTp') : x.result === 'TIMEOUT' ? t('strategy.resultTimeout') : t('winrate.hitSl')}
                  </span>
                  <span role="cell">{x.rr.toFixed(2)}R</span>
                  <span role="cell" className={x.pnlPct >= 0 ? 'dsh-is-up' : 'dsh-is-down'}>{sPct(x.pnlPct, 2)}</span>
                  <span role="cell">{money(x.equityAfter)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
        {desc.length > PAGE && (
          <div className="dsh-cs-pg">
            <button type="button" onClick={() => setPage((n) => Math.max(0, n - 1))} disabled={page === 0} aria-label={t('common.prevPage')}><Ic n="left" /></button>
            <span className="num">{t('orders.pageInfo', { page: page + 1, totalPages: pages, total: desc.length })}</span>
            <button type="button" onClick={() => setPage((n) => Math.min(pages - 1, n + 1))} disabled={page + 1 >= pages} aria-label={t('common.nextPage')}><Ic n="right" /></button>
          </div>
        )}
      </section>
    </div>
  )
}
