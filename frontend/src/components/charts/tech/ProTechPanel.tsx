// 「更多技术指标」完整面板：周期标签、三个仪表（振荡指标 / 总结 / 移动平均线）、一句话解读、
// 两张明细表（名称、数值、操作，每行可「加到图表」）和枢轴点表。桌面是居中弹层，手机是整屏抽屉。
// The full technicals panel: timeframe tabs, three gauges (oscillators / summary / moving averages), the
// one-line note, two member tables (name, value, action, each row can be added to the chart) and the pivot
// table. A centred dialog on desktop, a full-height sheet on phones.
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { EMPTY } from '../../../utils/format'
import { useBackToClose } from '../../../utils/hooks/useBackToClose'
import { intervalLabel } from '../intervals'
import type { TechItem } from '../ind/math3'
import { IcClose, IcPlus } from '../pro/icons'
import TechGauge from './TechGauge'
import { TechCounts, bandCls, useNoteText } from './ProTech'
import { BAND_KEYS, PIVOT_KINDS, PIVOT_ROWS, TECH_TFS, itemIndicator, itemParams, pivotTable, type Band } from './techModel'
import { useTechBars, useTechSummaries } from './useTech'

interface Props {
  symbol: string
  digits: number
  initialTf: string
  onClose: () => void
  // 返回 false 表示没加上（指标数量到上限）/ false = not added (instance limit reached)
  onAdd: (type: string, inputs: Record<string, number>) => boolean
}

const ACT = ['sell', 'neutral', 'buy'] as const

export default function ProTechPanel({ symbol, digits, initialTf, onClose, onAdd }: Props) {
  const { t } = useTranslation()
  const tt = (k: string, o?: Record<string, unknown>) => String(t(k, o))
  const [tf, setTf] = useState(initialTf)
  const tabs = useMemo(() => Array.from(new Set<string>([...TECH_TFS, initialTf])), [initialTf])
  const sum = useTechSummaries(symbol, [tf])[tf] ?? null
  const daily = useTechBars(symbol, ['D']).D ?? null
  const piv = useMemo(() => pivotTable(daily), [daily])
  const note = useNoteText(sum)
  const [added, setAdded] = useState<string | null>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  useBackToClose(true, onClose)
  useEffect(() => { boxRef.current?.focus() }, [])
  useEffect(() => {
    if (!added) return
    const id = window.setTimeout(() => setAdded(null), 1600)
    return () => window.clearTimeout(id)
  }, [added])

  const name = (it: TechItem) => {
    const ind = itemIndicator(it.id)
    const base = it.id === 'ichimoku' ? tt('charts.tech.ichimokuBase') : it.id === 'adx' ? 'ADX' : tt(`charts.ind.name.${ind?.type ?? it.id}`)
    const p = itemParams(it.id)
    return p ? `${base} (${p})` : base
  }
  // 均线按报价小数位；振荡类两位小数，绝对值小于 1 的（外汇上的动量、MACD）给三位有效数字
  // MAs use the price digits; oscillators two decimals, or three significant digits below 1 (FX momentum, MACD)
  const fmt = (it: TechItem) => {
    if (it.value == null) return EMPTY
    if (it.group === 'ma') return it.value.toFixed(digits)
    return Math.abs(it.value) < 1 && it.value !== 0 ? String(Number(it.value.toPrecision(3))) : it.value.toFixed(2)
  }
  const verdict = (b: Band | null) => (b == null ? EMPTY : tt(`charts.ind.mk.tr_${BAND_KEYS[b]}`))
  const add = (it: TechItem) => {
    const ind = itemIndicator(it.id)
    if (!ind) return
    if (onAdd(ind.type, ind.inputs)) setAdded(it.id)
  }

  const table = (group: 'osc' | 'ma') => {
    const rows = (sum?.items ?? []).filter((x) => x.group === group)
    return (
      <section className="tp-tbl">
        <h3>{tt(`charts.tech.${group}`)}</h3>
        <div className="tp-rows" role="table" aria-label={tt(`charts.tech.${group}`)}>
          <div className="tp-row hd" role="row">
            <span role="columnheader">{tt('charts.tech.colName')}</span>
            <span role="columnheader">{tt('charts.tech.colValue')}</span>
            <span role="columnheader">{tt('charts.tech.colAction')}</span>
            <span aria-hidden />
          </div>
          {rows.length === 0 && <p className="tp-none">{tt('charts.tech.loading')}</p>}
          {rows.map((it) => (
            <div key={it.id} className="tp-row" role="row">
              <span role="cell">{name(it)}</span>
              <span role="cell" className="num">{fmt(it)}</span>
              <span role="cell" className={`act ${it.action == null ? 'na' : ACT[it.action + 1]}`}>
                {it.action == null ? EMPTY : tt(`charts.ind.mk.tr_${ACT[it.action + 1]}`)}
              </span>
              <span role="cell">
                {itemIndicator(it.id) && (
                  <button type="button" className={`tp-add ${added === it.id ? 'ok' : ''}`} onClick={() => add(it)} title={tt('charts.tech.add')} aria-label={`${tt('charts.tech.add')} ${name(it)}`}>
                    {added === it.id
                      ? <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
                      : <IcPlus size={14} />}
                  </button>
                )}
              </span>
            </div>
          ))}
        </div>
      </section>
    )
  }

  const gauge = (key: 'osc' | 'summary' | 'ma', value: number | null, band: Band | null, c: { sell: number; neutral: number; buy: number } | null, big = false) => (
    <div className={`tp-g ${big ? 'big' : ''}`}>
      <h3>{tt(`charts.tech.${key}`)}</h3>
      <TechGauge value={value} band={band} size={big ? 220 : 168} label={`${tt(`charts.tech.${key}`)} ${verdict(band)}`} />
      <b className={bandCls(band)}>{sum ? verdict(band) : tt('charts.tech.loading')}</b>
      <TechCounts c={c} />
    </div>
  )

  return createPortal(
    <div className="pt-cmd-ov tp-ov" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div ref={boxRef} className="tp-panel" role="dialog" aria-modal="true" aria-label={tt('charts.tech.title')} tabIndex={-1}
        onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose() } }}>
        <header className="tp-hd">
          <h2>{tt('charts.tech.title')}<small>{symbol}</small></h2>
          <button type="button" className="pt-icon" onClick={onClose} aria-label={tt('common.close')}><IcClose size={16} /></button>
        </header>
        <div className="tp-tabs no-sb" role="tablist" aria-label={tt('charts.tech.mtf')}>
          {tabs.map((code) => (
            <button key={code} type="button" role="tab" aria-selected={tf === code} className={tf === code ? 'on' : ''} onClick={() => setTf(code)}>{intervalLabel(code)}</button>
          ))}
        </div>
        <div className="tp-body no-sb">
          <div className="tp-gs">
            {gauge('osc', sum?.osc ?? null, sum?.oscBand ?? null, sum?.counts.osc ?? null)}
            {gauge('summary', sum?.all ?? null, sum?.band ?? null, sum?.counts.all ?? null, true)}
            {gauge('ma', sum?.ma ?? null, sum?.maBand ?? null, sum?.counts.ma ?? null)}
          </div>
          {note.text && (
            <p className="tc-note tp-note">
              {note.ai && <span className="tc-ai">{tt('charts.tech.ai')}</span>}
              {note.text}
            </p>
          )}
          <div className="tp-cols">
            {table('osc')}
            {table('ma')}
          </div>
          <section className="tp-tbl tp-piv">
            <h3>{tt('charts.tech.pivots')}</h3>
            <div className="tp-piv-scroll no-sb">
              <table>
                <thead>
                  <tr>
                    <th scope="col">{tt('charts.tech.pivot')}</th>
                    {PIVOT_KINDS.map((k) => <th key={k} scope="col">{tt(`charts.tech.pk.${k}`)}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {PIVOT_ROWS.map((r) => (
                    <tr key={r} className={r === 'p' ? 'p' : r[0]}>
                      <th scope="row">{r.toUpperCase()}</th>
                      {PIVOT_KINDS.map((k) => { const v = piv?.[k][r]; return <td key={k}>{v == null ? EMPTY : v.toFixed(digits)}</td> })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
          <p className="tc-disc">{tt('charts.tech.disclaimer')}</p>
        </div>
        {added && <div className="tp-toast" role="status">{tt('charts.tech.added')}</div>}
      </div>
    </div>,
    document.body,
  )
}
