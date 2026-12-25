// 历史信号回放（模拟器）：用平台已判定的真实信号，回放一条"如果每单都跟"的
// 净值曲线——包含亏损段、最大回撤与最长连亏。数据源是全局信号表（不含任何用户
// 私有数据），所以这一页天然具备"未来可公开"的条件。
//
// **当前仅管理员可见**：路由挂在 AdminOnly 下、后端端点也是 require_admin，
// 功能先内部试用。对外开放时：后端把 require_admin 换回 get_current_user，
// 前端把路由的 AdminOnly 包装与两处入口的 isAdmin 判断去掉即可，本页组件本身
// 不需要任何改动。
//
// Historical signal replay: an equity curve of "what if you took every trade",
// built from real, already-resolved signals — losing stretches, max drawdown
// and longest losing streak included. It reads the global signals table only
// (no user-private data), which is what makes this page publishable later.
//
// **Admin-only for now**: the route sits behind AdminOnly and the backend
// endpoint behind require_admin, while the feature is trialed internally. To
// release it: swap the backend dep back to get_current_user and drop the
// AdminOnly wrapper + the two isAdmin entry checks — this component itself
// needs no changes.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { simulateApi } from '../api/client'
import { displaySymbol, fmtTime, localizeApiError, fmtMoney } from '../api/utils'
import Ic from '../components/dash2/Ic'
import LqSlider from '../components/lq/LqSlider'
import { NumRow, cls } from '../components/msc2/StratParts'
import { useDocumentTitle } from '../utils/hooks/useDocumentTitle'
import { appTitle } from '../utils/routeTitle'
import type { SimulateResult } from '../api/types'
import { EMPTY } from '../utils/format'

const DAYS_OPTIONS = [30, 90, 180] as const
const PAGE_SIZE = 20

// 净值曲线画布 / equity curve canvas
const CURVE_W = 600
const CURVE_H = 240

// 参数改动后的防抖：滑杆连续拖动时不要每一格都打一次接口。
// Debounce after a param change: dragging the slider shouldn't fire a request per notch.
const DEBOUNCE_MS = 300

// 本金：2.0 的加减号框（msc2 的 Stepper/NumRow）。它自己维护一份文本缓冲，只在失焦（或回车）时
// 才解析+夹紧（1 … 1e9，取整）+回传。沿用指标设置弹窗踩过的坑（见《技术架构》§3.2 的偏好写入约定）：
// 每敲一键就解析夹紧会让用户清空重打时被强制弹回旧值，根本敲不进新数字。
// Capital: the 2.0 stepper (msc2 Stepper/NumRow). It keeps its own text buffer, parsing/clamping
// (1 … 1e9, rounded)/propagating only on blur (or Enter) — parsing on every keystroke bounces the
// user back to the old value mid-edit.
function CapitalField({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const { t } = useTranslation()
  return <NumRow label={t('simulator.capital')} value={value} min={1} max={1e9} step={1000} unit="USD" onChange={onChange} />
}

// 净值曲线：纯 SVG，不引图表库——这页不需要缩放/十字准线这类交互。
// x 按**索引**均分而不是真实时间：信号在时间轴上分布很不均匀（可能一天十条、
// 接着两天没有），按真实时间画会挤成几坨，读不出形状。
// Equity curve: plain SVG, no charting lib — this page needs no zoom/crosshair.
// x is spaced by INDEX, not real time: signals cluster very unevenly (ten in a
// day, then nothing for two), so a real-time axis would bunch into blobs.
function EquityCurve({ points, capital }: { points: Array<{ equity: number }>; capital: number }) {
  const { t } = useTranslation()
  if (points.length < 2) return null

  // 基准线（初始本金）也要参与取值域，否则全程盈利时基准线会被画到画布外面。
  // The baseline (starting capital) joins the domain — otherwise an all-winning
  // run would push it outside the canvas.
  const values = [...points.map((p) => p.equity), capital]
  const rawLo = Math.min(...values)
  const rawHi = Math.max(...values)
  const lo = rawLo * 0.98
  const hi = rawHi * 1.02
  const span = hi - lo || 1 // 全平时避免除零 / avoid /0 on a perfectly flat run

  const y = (v: number) => CURVE_H - ((v - lo) / span) * CURVE_H
  const x = (i: number) => (i * CURVE_W) / (points.length - 1)

  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.equity).toFixed(1)}`).join('')
  const final = points[points.length - 1].equity
  const baselineY = y(capital)

  // 线色仍按盈亏：最终净值不低于本金为绿，否则为红 / the line stays green/red by the final P/L
  return (
    <div className={cls('dsh-cs-eq v2s-sim-eq', final >= capital ? 'v2s-up' : 'v2s-down')}>
      <svg viewBox={`0 0 ${CURVE_W} ${CURVE_H}`} preserveAspectRatio="none" role="img" aria-label={t('simulator.equityCurve')}>
        {/* 初始本金基准线 / starting-capital baseline */}
        <line x1="0" y1={baselineY} x2={CURVE_W} y2={baselineY} className="dsh-cs-eq-base" vectorEffect="non-scaling-stroke" />
        <path d={`${line}L${CURVE_W},${CURVE_H}L0,${CURVE_H}Z`} className="dsh-cs-eq-f" />
        <path d={line} className="dsh-cs-eq-l" vectorEffect="non-scaling-stroke" />
      </svg>
      <p className="num"><span /><span>{t('simulator.baseline')}: ${fmtMoney(capital)}</span></p>
    </div>
  )
}

export default function SimulatorPage() {
  const { t } = useTranslation()

  const [capital, setCapital] = useState(10000)
  const [risk, setRisk] = useState(1.0)
  const [days, setDays] = useState<number>(90)
  const [mode, setMode] = useState<'compound' | 'flat'>('compound')

  const [data, setData] = useState<SimulateResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [page, setPage] = useState(0)
  const reqIdRef = useRef(0)

  useDocumentTitle(appTitle(t('simulator.title')))

  const run = useCallback(async () => {
    const id = ++reqIdRef.current
    setLoading(true)
    try {
      const res = await simulateApi.run({ days, risk, capital, mode })
      // 丢弃过期响应：快速改参数时，先发的请求可能后到，不能让它盖掉新结果。
      // Drop stale responses: with rapid param changes an earlier request can
      // land last and must not overwrite the newer result.
      if (id !== reqIdRef.current) return
      setData(res)
      setError(null)
    } catch (e: unknown) {
      if (id !== reqIdRef.current) return
      setError(e instanceof Error ? localizeApiError(e.message) : t('common.error'))
    } finally {
      if (id === reqIdRef.current) setLoading(false)
    }
  }, [days, risk, capital, mode])

  useEffect(() => {
    const timer = window.setTimeout(run, DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [run])

  // 参数变化后回到第一页 / back to page 1 whenever the result set changes
  useEffect(() => { setPage(0) }, [data])

  const summary = data?.summary
  const trades = useMemo(() => data?.trades ?? [], [data])
  const totalPages = Math.max(1, Math.ceil(trades.length / PAGE_SIZE))
  const safePage = Math.min(page, totalPages - 1)
  const pageTrades = trades.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE)

  const dim = loading ? ' v2s-dim' : ''

  return (
    <div className="dsh dsh-cs v2s-sim">
      <header className="dsh-cs-head">
        <div>
          <h1>{t('simulator.title')}<span className="v2s-tag">{t('simulator.adminOnly')}</span></h1>
          <p>{t('simulator.subtitle')}</p>
        </div>
      </header>

      {/* 参数 / parameters */}
      <section className="dsh-tile v2s-sim-par">
        <div className="v2s-sim-col">
          <CapitalField value={capital} onChange={setCapital} />
          <div className="dsh-cs-nr">
            <label id="sim-risk-label">{t('simulator.risk')}</label>
            <b className="num v2s-sim-rv">{risk.toFixed(1)}%</b>
          </div>
          <LqSlider
            className="dsh-cs-range"
            min={0.1}
            max={3}
            step={0.1}
            value={risk}
            onChange={(v) => setRisk(Math.round(v * 10) / 10)}
            aria-labelledby="sim-risk-label"
            valueText={(v) => `${v.toFixed(1)}%`}
          />
        </div>

        <div className="v2s-sim-col">
          <div className="dsh-cs-fld">
            <span id="sim-range-label">{t('simulator.range')}</span>
            <div className="dsh-sgm" role="group" aria-labelledby="sim-range-label">
              {DAYS_OPTIONS.map((d) => (
                <button key={d} type="button" aria-pressed={days === d} onClick={() => setDays(d)}>
                  {t(`simulator.days${d}`)}
                </button>
              ))}
            </div>
          </div>

          <div className="dsh-cs-fld">
            <span id="sim-mode-label">{t('simulator.mode')}</span>
            <div className="dsh-sgm" role="group" aria-labelledby="sim-mode-label">
              <button type="button" aria-pressed={mode === 'compound'} onClick={() => setMode('compound')}>
                {t('simulator.modeCompound')}
              </button>
              <button type="button" aria-pressed={mode === 'flat'} onClick={() => setMode('flat')}>
                {t('simulator.modeFlat')}
              </button>
            </div>
          </div>
        </div>
      </section>

      {error ? (
        <div className="dsh-cs-note dsh-bad" role="alert"><p>{error}</p></div>
      ) : loading && !data ? (
        <section className="dsh-tile dsh-cs-run" aria-busy="true">
          <div className="dsh-cs-scan"><i /></div>
          <p>{t('common.loading')}</p>
        </section>
      ) : summary && trades.length === 0 ? (
        <section className="dsh-tile dsh-cs-empty"><p>{t('simulator.noData')}</p></section>
      ) : summary ? (
        <>
          {/* 净值归零横幅 / wipeout banner */}
          {summary.busted && (
            <div className="dsh-cs-note dsh-bad" role="alert"><p>{t('simulator.busted')}</p></div>
          )}

          {/* 汇总 + 净值曲线 / summary + equity curve */}
          <section className={`dsh-tile v2s-sim-sum${dim}`}>
            {/* 最大回撤与最长连亏永远红色、字号与收益同级——敢把这两个数字
                摆在跟收益一样显眼的位置，正是这一页的意义所在，不许弱化。
                Max drawdown and longest losing streak are always red and as
                prominent as the return — showing them at equal weight is the
                entire point of this page. Never de-emphasize them. */}
            <dl className="dsh-cs-m6 num">
              <div><dt>{t('simulator.finalEquity')}</dt><dd>${fmtMoney(summary.finalEquity)}</dd></div>
              <div>
                <dt>{t('simulator.returnPct')}</dt>
                <dd className={summary.returnPct >= 0 ? 'dsh-is-up' : 'dsh-is-down'}>
                  {summary.returnPct >= 0 ? '+' : ''}{summary.returnPct.toFixed(2)}%
                </dd>
              </div>
              <div><dt>{t('simulator.maxDrawdown')}</dt><dd className="dsh-is-down">-{summary.maxDrawdownPct.toFixed(2)}%</dd></div>
              <div><dt>{t('simulator.maxLossStreak')}</dt><dd className="dsh-is-down">{summary.maxLossStreak}</dd></div>
              <div>
                <dt>{t('simulator.winRate')}</dt>
                <dd>
                  {summary.winRate == null ? EMPTY : `${Math.round(summary.winRate * 100)}%`}
                  <i>{summary.wins}/{summary.wins + summary.losses}</i>
                </dd>
              </div>
              <div><dt>{t('simulator.avgRr')}</dt><dd>{summary.avgRr == null ? EMPTY : `${summary.avgRr.toFixed(2)}R`}</dd></div>
            </dl>
            {summary.skipped > 0 && (
              <p className="dsh-cs-hint">{t('simulator.skipped', { n: summary.skipped })}</p>
            )}
          </section>

          {/* 净值曲线 / equity curve */}
          <section className={`dsh-tile v2s-sim-curve${dim}`}>
            <header className="dsh-tile-h"><h2>{t('simulator.equityCurve')}</h2></header>
            <EquityCurve points={data!.points} capital={capital} />
          </section>

          {/* 逐单明细 / trade-by-trade detail */}
          <section className={`dsh-tile v2s-sim-trades${dim}`}>
            <header className="dsh-tile-h"><h2>{t('simulator.trades')}</h2></header>

            <div className="dsh-cs-tb v2s-sim-tb num" role="table" aria-label={t('simulator.trades')}>
              <div className="dsh-h" role="row">
                <span role="columnheader">{t('orders.colTime')}</span>
                <span role="columnheader">{t('orders.colSymbol')}</span>
                <span role="columnheader">{t('orders.colSide')}</span>
                <span role="columnheader">{t('simulator.result')}</span>
                <span role="columnheader">{t('simulator.tradeRr')}</span>
                <span role="columnheader">{t('simulator.tradePnl')}</span>
                <span role="columnheader">{t('simulator.equityAfter')}</span>
              </div>
              {pageTrades.map((tr) => (
                <div key={tr.id} role="row">
                  <span role="cell" className="v2s-sim-t">{fmtTime(tr.createdAt)}</span>
                  <span role="cell" className="v2s-sim-sym">{displaySymbol(tr.symbol)}</span>
                  <span role="cell">
                    <span className={cls('dsh-side', tr.side === 'BUY' ? 'dsh-up' : 'dsh-down')}>
                      {tr.side === 'BUY' ? t('common.buy') : t('common.sell')}
                    </span>
                  </span>
                  <span role="cell" className={tr.result === 'HIT_TP' ? 'dsh-is-up' : 'dsh-is-down'}>
                    {t(`winrate.${tr.result === 'HIT_TP' ? 'hitTp' : 'hitSl'}`)}
                  </span>
                  <span role="cell">{tr.rr.toFixed(2)}R</span>
                  <span role="cell" className={tr.pnlPct >= 0 ? 'dsh-is-up' : 'dsh-is-down'}>
                    {tr.pnlPct >= 0 ? '+' : ''}{tr.pnlPct.toFixed(2)}%
                  </span>
                  <span role="cell">${fmtMoney(tr.equityAfter)}</span>
                </div>
              ))}
            </div>

            {totalPages > 1 && (
              <div className="dsh-cs-pg">
                <button type="button" onClick={() => setPage((p) => Math.max(0, p - 1))} disabled={safePage === 0} aria-label={t('common.prevPage')}><Ic n="left" /></button>
                <span className="num">{t('orders.pageInfo', { page: safePage + 1, totalPages, total: trades.length })}</span>
                <button type="button" onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))} disabled={safePage + 1 >= totalPages} aria-label={t('common.nextPage')}><Ic n="right" /></button>
              </div>
            )}
          </section>
        </>
      ) : null}

      {/* 合规免责：这条不适用"小字免责"惯例，必须清晰可读。
          Compliance disclaimer: exempt from the fine-print habit — must stay legible. */}
      <p className="v2s-disc">{t('simulator.disclaimer')}</p>
    </div>
  )
}
