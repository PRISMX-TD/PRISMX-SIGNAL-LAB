// 2.0 信号页「策略分析」（样稿 03 页面样稿/信号.html）：先看时段胜率，再看每个策略的细节。
//   左边一块「按时段看胜率」——选策略、选品种，此刻这个钟点的胜率放大，24 根柱子按好 / 一般 / 差上色，
//         胜率最高、最低的 3 个时段；选择记在 winrate.pick（和仪表盘那张卡、策略详情的按钮同一份）。
//   右边「每个策略」——按信号数量排（后端给的顺序），每张写平均多久出结果、覆盖的品种、最高 / 最低时段；
//         点开看 24 格钟点胜率和做多 / 做空胜率，可以换成单个品种看（原来卡片里的品种页签）。
// 数据来自 GET /signals/strategy-analysis，只含管理员公开的策略；钟点下标是 UTC，这里换成看的人的本地钟点。
//
// Strategy analysis for the 2.0 signals page: an hour-of-day panel (strategy and symbol picks shared
// with the dashboard via winrate.pick) beside per-strategy cards that expand into a 24-hour grid and
// the buy / sell split, optionally for a single symbol as before.
import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { signalApi } from '../../api/client'
import type { AdminStrategyWinRate, HourOutcome, StrategyWinRate, SymbolWinRate } from '../../api/types'
import { displaySymbol } from '../../api/utils'
import Ic from '../dash2/Ic'
import { useNow } from '../dash2/FocusHero'
import { bestWorstHours, fmtDuration, fmtDurationText, fmtHourRange, type HourStat } from '../winrate/shared'
import { useWinratePick } from '../winrate/useWinratePick'
import { useStrategyName } from '../../store/guides'

const TOP = 0.8
const pad2 = (n: number) => String(n).padStart(2, '0')
type Grade = 'good' | 'mid' | 'bad'
const gradeOf = (r: number): Grade => (r * 100 >= 51 ? 'good' : r * 100 >= 40 ? 'mid' : 'bad')

// 24 个本地钟点的胜率（没有判定过的为 null）/ the 24 local hours' rates, null when unresolved
function localHours(hourly: HourOutcome[] | null, now: number): (number | null)[] {
  const off = -new Date(now).getTimezoneOffset()
  return Array.from({ length: 24 }, (_, lh) => {
    const c = hourly?.[((Math.floor((lh * 60 - off) / 60) % 24) + 24) % 24]
    const n = c ? c.tp + c.sl : 0
    return n > 0 ? c!.tp / n : null
  })
}

function HourChip({ h }: { h: HourStat }) {
  return <span className={`dsh-hr dsh-${gradeOf(h.rate)}`}><span className="num">{fmtHourRange(h.localMinutes)}</span><b className="num">{(h.rate * 100).toFixed(1)}%</b></span>
}

/* ───────── 左边：按时段看胜率 / the hours panel ───────── */

function HoursPanel({ data }: { data: AdminStrategyWinRate }) {
  const { t } = useTranslation()
  const now = useNow(60_000)
  const { pick, row, symbolRow, chooseStrategy, chooseSymbol } = useWinratePick(data)
  const sn = useStrategyName()
  const hourly = symbolRow?.total.hourly ?? null
  const hours = useMemo(() => localHours(hourly, now), [hourly, now])
  const nowH = new Date(now).getHours()
  const cur = hours[nowH]
  const grade = cur == null ? 'none' : gradeOf(cur)
  const { best, worst } = bestWorstHours(hourly, new Date(now))
  const st = pick?.strategy ?? ''
  const sym = pick?.symbol ?? ''
  const xs = [0, 6, 12, 18, 23].filter((h) => Math.abs(h - nowH) > 2)
  return (
    <article className="dsh-tile dsh-an-hours" aria-labelledby="dsh-h-hours">
      <header className="dsh-tile-h"><h2 id="dsh-h-hours">{t('signals.analysis.hours.title')}</h2><span className="dsh-meta">{st && sym ? `${sn(st) || t('admin.winrate.strategies.unnamed')} × ${displaySymbol(sym)}` : ''}</span></header>
      <div className="dsh-an-pick">
        <div className="dsh-sgm" role="group" aria-label={t('signals.filterStrategy')}>
          {data.strategies.map((s) => (
            <button key={s.strategy} type="button" aria-pressed={s.strategy === st} onClick={() => chooseStrategy(s.strategy)}>{sn(s.strategy) || t('admin.winrate.strategies.unnamed')}</button>
          ))}
        </div>
        {row && row.symbols.length > 0 && (
          <div className="dsh-an-syms" role="group" aria-label={t('signals.filterSymbol')}>
            {row.symbols.map((s) => <button key={s.symbol} type="button" aria-pressed={s.symbol === sym} onClick={() => chooseSymbol(s.symbol)}>{displaySymbol(s.symbol)}</button>)}
          </div>
        )}
      </div>
      {hourly && hours.some((v) => v != null) ? (
        <>
          <div className="dsh-an-now">
            <p className="dsh-big num">{cur == null ? '—' : (cur * 100).toFixed(1)}{cur != null && <small>%</small>}</p>
            <p className="dsh-wr-cap"><b>{t('dash2.wr.nowRange', { r: fmtHourRange(nowH * 60) })}</b><span className={`dsh-${grade}`}>{t(`dash2.wr.grade_${grade}`)}</span></p>
          </div>
          <div className="dsh-bars" role="img" aria-label={t('dash2.wr.barsAria', { st, sym, r: cur == null ? '—' : (cur * 100).toFixed(1) + '%' })}>
            <i className="dsh-bars-ref" style={{ bottom: `${(0.5 / TOP) * 100}%` }}><em className="num">50%</em></i>
            {hours.map((v, h) => (
              <span key={h} className={`dsh-bar${v == null ? '' : ' dsh-' + gradeOf(v)}${h === nowH ? ' dsh-now' : ''}`}
                style={{ '--v': v == null ? 0 : Math.min(1, v / TOP).toFixed(3) } as CSSProperties}
                title={`${fmtHourRange(h * 60)} · ${v == null ? t('dash2.wr.noData') : (v * 100).toFixed(1) + '%'}`} />
            ))}
          </div>
          <div className="dsh-bars-x num" aria-hidden="true">
            {xs.map((h) => <span key={h} style={{ left: `${(((h + 0.5) / 24) * 100).toFixed(2)}%` }}>{pad2(h)}</span>)}
            <span className="dsh-now" style={{ left: `${(((nowH + 0.5) / 24) * 100).toFixed(2)}%` }}>{t('dash2.wr.hourMark', { h: pad2(nowH) })}</span>
          </div>
          <p className="dsh-an-key" aria-hidden="true">
            <span><i className="dsh-k dsh-up" />{t('sig2.an.k51')}</span><span><i className="dsh-k dsh-mid" />{t('sig2.an.k40')}</span>
            <span><i className="dsh-k dsh-down" />{t('sig2.an.kLow')}</span><span><i className="dsh-k dsh-now" />{t('sig2.an.kNow')}</span>
          </p>
          <dl className="dsh-an-rank">
            <div><dt>{t('signals.analysis.hours.best')}</dt><dd>{best.map((h) => <HourChip key={h.localMinutes} h={h} />)}</dd></div>
            <div><dt>{t('signals.analysis.hours.worst')}</dt><dd>{worst.length ? worst.map((h) => <HourChip key={h.localMinutes} h={h} />) : '—'}</dd></div>
          </dl>
        </>
      ) : <p className="dsh-an-none">{t('signals.analysis.hours.none', { days: data.days })}</p>}
    </article>
  )
}

/* ───────── 右边：每个策略 / per-strategy cards ───────── */

// 「平均 <b>14</b> 分钟出结果」：数字加粗（样稿）/ the number in bold, as in the sample
function AvgText({ seconds }: { seconds: number }) {
  const { t } = useTranslation()
  const { value } = fmtDuration(seconds)
  const [pre, post = ''] = t('sig2.an.avg', { time: '\u0000' }).split('\u0000')
  const dur = fmtDurationText(t, seconds), at = dur.indexOf(value)
  return <>{pre}{at < 0 ? dur : <>{dur.slice(0, at)}<b className="num">{value}</b>{dur.slice(at + value.length)}</>}{post}</>
}

function StrategyCard({ row, open, onToggle }: { row: StrategyWinRate; open: boolean; onToggle: (v: boolean) => void }) {
  const { t } = useTranslation()
  const now = useNow(60_000)
  const [symTab, setSymTab] = useState<string>('all')
  const target: StrategyWinRate | SymbolWinRate = (symTab !== 'all' && row.symbols.find((s) => s.symbol === symTab)) || row
  const hourly = target.total.hourly
  const hours = useMemo(() => localHours(hourly, now), [hourly, now])
  const { best, worst } = bestWorstHours(hourly, new Date(now))
  const nowH = new Date(now).getHours()
  const sn = useStrategyName()
  const name = sn(row.strategy) || t('admin.winrate.strategies.unnamed')
  const avg = row.total.avgResolveSeconds
  const buy = target.sides.BUY?.winRate ?? null, sell = target.sides.SELL?.winRate ?? null
  return (
    <details className="dsh-an-card" open={open} onToggle={(e) => onToggle((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        <div>
          <h3>{name}</h3>
          <p className="dsh-sub">
            {avg != null && <AvgText seconds={avg} />}
            {avg != null && row.symbols.length > 0 && ' · '}
            {row.symbols.map((s) => displaySymbol(s.symbol)).join(t('sig2.g.listSep'))}
          </p>
        </div>
        <span className="dsh-more"><span>{open ? t('sig2.an.less') : t('sig2.an.more')}</span><Ic n="chevd" /></span>
        {(best.length > 0 || worst.length > 0) && (
          <div className="dsh-an-top">
            <span>{t('sig2.an.top')}</span><span>{best.map((h) => <HourChip key={h.localMinutes} h={h} />)}</span>
            <span>{t('sig2.an.low')}</span><span>{worst.length ? worst.map((h) => <HourChip key={h.localMinutes} h={h} />) : '—'}</span>
          </div>
        )}
      </summary>
      {open && (
        <div className="dsh-an-more">
          {row.symbols.length > 1 && (
            <div className="dsh-an-syms dsh-an-tabs" role="group" aria-label={t('signals.filterSymbol')}>
              <button type="button" aria-pressed={target === row} onClick={() => setSymTab('all')}>{t('sig2.allSyms')}</button>
              {row.symbols.map((s) => <button key={s.symbol} type="button" aria-pressed={target === s} onClick={() => setSymTab(s.symbol)}>{displaySymbol(s.symbol)}</button>)}
            </div>
          )}
          {hourly && (
            <div className="dsh-cells" role="img" aria-label={t('sig2.an.cellsAria', { st: name })}>
              {hours.map((v, h) => (
                <span key={h} className={`dsh-cell num${v == null ? '' : ' dsh-' + gradeOf(v)}${h === nowH ? ' dsh-now' : ''}`}
                  title={`${fmtHourRange(h * 60)} · ${v == null ? t('dash2.wr.noData') : (v * 100).toFixed(1) + '%'}`}>
                  <small>{pad2(h)}</small>{v == null ? '–' : Math.round(v * 100)}
                </span>
              ))}
            </div>
          )}
          {(buy != null || sell != null) && (
            <div className="dsh-tug">
              <p className="dsh-tug-h">
                <span>{t('sig2.an.long')}<b className="num">{buy == null ? '—' : (buy * 100).toFixed(1) + '%'}</b></span>
                <span>{t('sig2.an.short')}<b className="num">{sell == null ? '—' : (sell * 100).toFixed(1) + '%'}</b></span>
              </p>
              <div className="dsh-tug-bar" aria-hidden="true">
                <span className="dsh-l" style={{ flex: Math.max(0.001, buy ?? 0) }} />
                <span className="dsh-s" style={{ flex: Math.max(0.001, sell ?? 0) }} />
              </div>
            </div>
          )}
        </div>
      )}
    </details>
  )
}

/* ───────── 整个页签 / the tab ───────── */

export default function Analysis2() {
  const { t } = useTranslation()
  const [data, setData] = useState<AdminStrategyWinRate | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [openKey, setOpenKey] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    let alive = true
    signalApi.strategyAnalysis()
      .then((r) => { if (alive) { setData(r); setError(null) } })
      .catch((e: unknown) => { if (alive) setError(e instanceof Error ? e.message : 'Load failed') })
    return () => { alive = false }
  }, [attempt])

  const empty = data != null && (data.overall.total.samples === 0 || data.strategies.length === 0)
  // 第一张默认展开，之后一次只开一张（和原来的手风琴一样）/ first card open by default; one at a time
  const open = openKey === undefined ? data?.strategies[0]?.strategy ?? null : openKey

  return (
    <section className="dsh-sg-an" aria-label={t('signals.tabs.analysis')}>
      <p className="dsh-an-lede">{t('signals.analysis.subtitle', { days: data?.days ?? 30 })}</p>
      {error && (
        <div className="dsh-an-err" role="alert">
          <span>{t('signals.analysis.error', { message: error })}</span>
          <button className="dsh-btn dsh-ghost" type="button" onClick={() => setAttempt((n) => n + 1)}>{t('signals.analysis.retry')}</button>
        </div>
      )}
      {data == null ? (
        !error && <div className="dsh-an-grid" aria-busy="true"><div className="dsh-tile dsh-sk" /><div className="dsh-tile dsh-sk" /></div>
      ) : empty ? (
        <div className="dsh-tile dsh-an-empty">
          <span className="dsh-empty-ic"><Ic n="target" /></span>
          <p>{t('signals.analysis.empty.title')}</p>
          <small>{t('signals.analysis.empty.body')}</small>
        </div>
      ) : (
        <div className="dsh-an-grid">
          <HoursPanel data={data} />
          <div className="dsh-an-list">
            <header className="dsh-q-h"><h2>{t('sig2.an.perStrategy')}</h2><span className="dsh-meta">{t('sig2.an.bySamples')}</span></header>
            {data.strategies.map((s) => (
              <StrategyCard key={s.strategy} row={s} open={open === s.strategy}
                onToggle={(v) => { if (v) setOpenKey(s.strategy); else if (open === s.strategy) setOpenKey(null) }} />
            ))}
            <p className="dsh-an-note">{t('sig2.an.note')}</p>
          </div>
        </div>
      )}
    </section>
  )
}
