// 专业版品种详情卡里的两段：
//   「技术指标」—— 仪表 + 结论 + 卖 / 中性 / 买计数 + 一句话解读（AI，没有时用规则句子）+ 评级轨迹 +
//                  多周期一览条（同时是周期选择器）+ 「更多技术指标」。
//   「区间表现」—— 1 周 … 1 年的涨跌幅 + 今日波幅占日均波幅的比例。
// 两段都只在展开时取数；展开 / 收起与所选周期记在专业版偏好里。手机「行情」抽屉顶上用 ProTechMini 一行入口。
// The two sections in the pro symbol card: technicals (gauge, verdict, sell / neutral / buy counts, a
// one-line note — AI, else a rule sentence — the band trail, the multi-timeframe strip that doubles as the
// timeframe picker, and "more technicals") and performance (1W … 1Y change plus today's range against the
// average daily range). Both fetch only while expanded. ProTechMini is the phone sheet's one-row entry.
import { useMemo, type SyntheticEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { EMPTY } from '../../../utils/format'
import { intervalLabel } from '../intervals'
import { PERF_KEYS, performance } from '../ind/math3'
import { brokerYear } from '../ind/periods'
import { useProPrefs } from '../pro/proPrefs'
import TechGauge from './TechGauge'
import { BAND_KEYS, TECH_TFS, dailyRange, noteState, type Band, type TechSummary } from './techModel'
import { useTechBars, useTechNote, useTechSummaries } from './useTech'

const BAND_CLS = ['ss', 's', 'n', 'b', 'sb']
export const bandCls = (b: Band | null) => (b == null ? 'na' : BAND_CLS[b])

// 一句话解读：有 AI 的用 AI，没有就用规则句子（均线偏哪边、振荡指标偏哪边）
// The one-liner: the AI note when there is one, else a rule sentence (where MAs and oscillators lean)
export function useNoteText(sum: TechSummary | null): { text: string | null; ai: boolean } {
  const { t } = useTranslation()
  const state = useMemo(() => noteState(sum), [sum])
  const ai = useTechNote(state)
  if (ai) return { text: ai, ai: true }
  if (!state) return { text: null, ai: false }
  return {
    text: String(t('charts.tech.rule', { ma: t(`charts.tech.lean.${state.ma}`), osc: t(`charts.tech.lean.${state.osc}`) })),
    ai: false,
  }
}

export function TechCounts({ c }: { c: { sell: number; neutral: number; buy: number } | null }) {
  const { t } = useTranslation()
  return (
    <dl className="tc-counts">
      <div className="s"><dt>{String(t('charts.ind.mk.tr_sell'))}</dt><dd>{c ? c.sell : EMPTY}</dd></div>
      <div className="n"><dt>{String(t('charts.ind.mk.tr_neutral'))}</dt><dd>{c ? c.neutral : EMPTY}</dd></div>
      <div className="b"><dt>{String(t('charts.ind.mk.tr_buy'))}</dt><dd>{c ? c.buy : EMPTY}</dd></div>
    </dl>
  )
}

export function ProTechCard({ symbol, interval, onMore }: { symbol: string; interval: string; onMore: (tf: string) => void }) {
  const { t } = useTranslation()
  const tt = (k: string, o?: Record<string, unknown>) => String(t(k, o))
  const [prefs, update] = useProPrefs()
  const open = prefs.metaTech
  const tf = prefs.techTf === 'chart' ? interval : prefs.techTf
  const tfs = useMemo(() => Array.from(new Set<string>([...TECH_TFS, tf])), [tf])
  const sums = useTechSummaries(symbol, tfs, open && !!symbol)
  const sum = sums[tf] ?? null
  const note = useNoteText(open ? sum : null)
  const onToggle = (e: SyntheticEvent<HTMLDetailsElement>) => {
    const o = e.currentTarget.open
    if (o !== prefs.metaTech) update({ metaTech: o })
  }
  if (!symbol) return null
  const verdict = sum?.band == null ? EMPTY : tt(`charts.ind.mk.tr_${BAND_KEYS[sum.band]}`)
  return (
    <details className="pt-meta tc" open={open} onToggle={onToggle}>
      <summary className="pt-meta-hd">
        <h3>{tt('charts.tech.title')}</h3>
        {!open && sum?.band != null && <span className={`tc-chip ${bandCls(sum.band)}`}>{verdict}</span>}
      </summary>
      {open && (
        <>
          <div className="tc-gauge">
            <TechGauge value={sum?.all ?? null} band={sum?.band ?? null} size={188} label={`${tt('charts.tech.title')} ${verdict}`} />
            <div className="tc-verdict">
              <b className={bandCls(sum?.band ?? null)}>{sum ? verdict : tt('charts.tech.loading')}</b>
              <small>
                {intervalLabel(tf)}
                {sum && sum.streak > 1 ? ` · ${tt('charts.tech.streak', { n: sum.streak >= sum.trail.length ? `${sum.trail.length}+` : sum.streak })}` : ''}
              </small>
            </div>
          </div>
          <TechCounts c={sum?.counts.all ?? null} />
          {note.text && (
            <p className="tc-note">
              {note.ai && <span className="tc-ai">{tt('charts.tech.ai')}</span>}
              {note.text}
            </p>
          )}
          {sum && (
            <div className="tc-trail" role="img" aria-label={tt('charts.tech.trail')} title={tt('charts.tech.trail')}>
              {sum.trail.map((b, i) => <i key={i} className={bandCls(b)} />)}
            </div>
          )}
          <div className="tc-mtf" role="group" aria-label={tt('charts.tech.mtf')}>
            {TECH_TFS.map((code) => {
              const s = sums[code]
              const on = prefs.techTf !== 'chart' && prefs.techTf === code
              return (
                <button key={code} type="button" className={`tc-tf ${on ? 'on' : ''}`} aria-pressed={on} onClick={() => update({ techTf: on ? 'chart' : code })}
                  title={s?.band != null ? tt(`charts.ind.mk.tr_${BAND_KEYS[s.band]}`) : undefined}>
                  <span>{intervalLabel(code)}</span>
                  <i className={bandCls(s?.band ?? null)} />
                </button>
              )
            })}
          </div>
          <p className="tc-follow">{prefs.techTf === 'chart' ? tt('charts.tech.following', { tf: intervalLabel(tf) }) : tt('charts.tech.pinned', { tf: intervalLabel(tf) })}</p>
          <button type="button" className="pt-btn sm tc-more" onClick={() => onMore(tf)}>{tt('charts.tech.more')}</button>
          <p className="tc-disc">{tt('charts.tech.disclaimer')}</p>
        </>
      )}
    </details>
  )
}

export function ProPerfCard({ symbol }: { symbol: string }) {
  const { t } = useTranslation()
  const tt = (k: string, o?: Record<string, unknown>) => String(t(k, o))
  const [prefs, update] = useProPrefs()
  const open = prefs.metaPerf
  const daily = useTechBars(symbol, ['D'], open && !!symbol).D ?? null
  const perf = useMemo(() => {
    if (!daily || daily.length === 0) return null
    const last = daily[daily.length - 1]
    return performance(daily, last.c, last.t, brokerYear)
  }, [daily])
  const rg = useMemo(() => dailyRange(daily), [daily])
  const onToggle = (e: SyntheticEvent<HTMLDetailsElement>) => {
    const o = e.currentTarget.open
    if (o !== prefs.metaPerf) update({ metaPerf: o })
  }
  if (!symbol) return null
  return (
    <details className="pt-meta tc" open={open} onToggle={onToggle}>
      <summary className="pt-meta-hd"><h3>{tt('charts.tech.perf')}</h3></summary>
      {open && (
        <>
          <dl className="tc-perf">
            {PERF_KEYS.map((k) => {
              const v = perf?.[k] ?? null
              return (
                <div key={k} className={v == null ? '' : v >= 0 ? 'up' : 'dn'}>
                  <dd>{v == null ? EMPTY : `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`}</dd>
                  <dt>{tt(`charts.ind.mk.perf_${k}`)}</dt>
                </div>
              )
            })}
          </dl>
          <div className="tc-adr">
            <div className="tc-adr-lab">
              <span>{tt('charts.tech.adr')}</span>
              <b>{rg ? tt('charts.tech.adrDone', { pct: Math.round(rg.pct) }) : EMPTY}</b>
            </div>
            <div className="tc-adr-bar"><i className={rg && rg.pct >= 100 ? 'full' : ''} style={{ width: `${rg ? Math.min(100, rg.pct) : 0}%` }} /></div>
          </div>
        </>
      )}
    </details>
  )
}

// 手机「行情」抽屉顶上的一行：当前品种、图表周期的评级，点开完整面板
// One row atop the phone watchlist sheet: the active symbol's rating on the chart interval; opens the panel
export function ProTechMini({ symbol, interval, onMore }: { symbol: string; interval: string; onMore: (tf: string) => void }) {
  const { t } = useTranslation()
  const tt = (k: string) => String(t(k))
  const sum = useTechSummaries(symbol, [interval], !!symbol)[interval] ?? null
  if (!symbol) return null
  return (
    <button type="button" className="tc-mini" onClick={() => onMore(interval)}>
      <span className="tc-mini-id"><b>{tt('charts.tech.title')}</b><small>{symbol} · {intervalLabel(interval)}</small></span>
      <span className={`tc-chip ${bandCls(sum?.band ?? null)}`}>{sum?.band == null ? EMPTY : tt(`charts.ind.mk.tr_${BAND_KEYS[sum.band]}`)}</span>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
    </button>
  )
}
