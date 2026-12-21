// 手动策略的小标签和选择面板（2026-12-21，样稿 assets/mstrat.js 的 chip / pick）。
// 标签：彩色小点 + 名字，归档的带「已归档」。选择面板两种用法：
//   tag    给一笔单选策略：没归档的策略 + 「不标记」，底下「管理手动策略」；
//   filter 交易历史按策略筛：全部的单 + 全部策略（归档的排后面）+ 没贴策略的手动单。
//
// Manual strategy chip and picker. tag: pick a strategy for a trade (active ones + "none" + manage link);
// filter: trade history filter (all trades, every strategy incl. archived, untagged manual trades).
import type { CSSProperties, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import type { ManualStrategy } from '../../api/types'
import { displaySymbol, localizeApiError } from '../../api/utils'
import { msGet, msSetTag, msTagOf, useManualStrategies } from '../../utils/manualStrategies'
import { GrowBody, useGrow } from '../dash2/Grow'
import { ShellIc } from '../dash2/Shell'

const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')

export function MsChip({ s, empty, showArch = true, className }: { s: ManualStrategy | null | undefined; empty?: string; showArch?: boolean; className?: string }) {
  const { t } = useTranslation()
  if (!s) return empty ? <span className={cls('dsh-ms-chip dsh-is-none', className)}>{empty}</span> : null
  return (
    <span className={cls('dsh-ms-chip', s.archived && 'dsh-is-arch', className)} style={{ '--ms': s.color } as CSSProperties}>
      <i aria-hidden="true" /><span>{s.name}</span>{showArch && s.archived && <small>{t('ms2.archived')}</small>}
    </span>
  )
}

export const NONE = 'none'

export default function MsPick({ value, onChange, mode = 'tag', symbol, className, label, children, disabled }: {
  /** tag：策略 id 或 ''；filter：''（全部）/ 策略 id / 'none'（没贴策略）*/
  value: string
  onChange: (v: string) => void
  mode?: 'tag' | 'filter'
  symbol?: string
  className?: string
  label: string
  children: ReactNode
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const ms = useManualStrategies()
  const pop = useGrow({ label, cls: 'v2-pp-lq', radius: 24, width: 280 })
  const flt = mode === 'filter'
  const list = flt ? [...ms.items.filter((s) => !s.archived), ...ms.items.filter((s) => s.archived)] : ms.items.filter((s) => !s.archived)
  const pick = (v: string) => { pop.close(); if (v !== value) onChange(v) }
  const opt = (v: string, name: ReactNode, color?: string, extra?: ReactNode) => (
    <button key={v || '_'} type="button" role="radio" aria-checked={v === value} className={cls('v2-pp-row dsh-ms-opt', !color && 'dsh-is-none')} onClick={() => pick(v)}
      style={color ? ({ '--ms': color } as CSSProperties) : undefined}>
      <i className="dsh-ms-dot" aria-hidden="true" />
      <span className="v2-pp-t"><b>{name}{extra}</b></span>
      <ShellIc n="check" className="v2-pp-check" />
    </button>
  )
  return (
    <>
      <button ref={pop.btn} type="button" className={className} onClick={pop.toggle} aria-haspopup="dialog" aria-expanded={pop.open} aria-label={label} disabled={disabled}>
        {children}
      </button>
      <GrowBody g={pop}>
        <div className="v2-pp dsh-ms-pp">
          <header className="v2-pp-head">
            <h2>{flt ? t('ms2.filterTitle') : t('ms2.pickTitle')}{symbol && <small>{symbol}</small>}</h2>
            <button type="button" className="v2-pp-x" data-lq-live="" onClick={pop.close} aria-label={t('common.close')}><ShellIc n="x" /></button>
          </header>
          <div className="v2-pp-list" role="radiogroup" aria-label={flt ? t('ms2.filterTitle') : t('ms2.pickTitle')}>
            {flt && opt('', t('ms2.allTrades'))}
            {list.map((s) => opt(s.id, s.name, s.color, s.archived ? <small className="dsh-ms-a">{t('ms2.archived')}</small> : null))}
            {flt ? opt(NONE, t('ms2.untagged')) : opt('', t('ms2.noTag'))}
          </div>
          {!flt && !list.length && <p className="dsh-ms-pp-e">{t('ms2.pickEmpty')}</p>}
          <Link className="dsh-ms-pp-m" to="/strategies?k=manual" onClick={pop.close}>{t('ms2.manage')}<ShellIc n="right" /></Link>
        </div>
      </GrowBody>
    </>
  )
}

/** 一笔单（持仓、挂单或已平仓，按 MT5 账号 + 单号）的手动策略：点开换、取消。挂单成交后单号不变，挂着时贴的也跟到仓位上。
 *  The manual strategy of one trade (position, pending or closed; login + ticket): open to change or clear. */
export function MsTagButton({ login, ticket, symbol, onToast, className }: {
  login: string; ticket: number; symbol: string; className?: string
  onToast?: (msg: string, kind?: 'success' | 'error') => void
}) {
  const { t } = useTranslation()
  const ms = useManualStrategies()
  const tag = msTagOf(ms, login, ticket)
  const set = (v: string) => {
    msSetTag(login, ticket, v || null).then(
      () => onToast?.(v ? t('ms2.taggedTo', { name: msGet(v)?.name ?? '' }) : t('ms2.untagged1'), 'success'),
      (e) => onToast?.(e instanceof Error ? localizeApiError(e.message) : t('common.error'), 'error'),
    )
  }
  if (ms.off) return null
  return (
    <MsPick value={tag?.id ?? ''} onChange={set} symbol={displaySymbol(symbol)} className={cls('dsh-ms-btn', className)}
      label={tag ? t('ms2.changeAria', { name: tag.name }) : t('ms2.pickTitle')}>
      <MsChip s={tag} empty={t('ms2.tagIt')} />
      <svg className="dsh-ms-btn-dn" viewBox="0 0 24 24" aria-hidden="true"><path d="m6.5 9.5 5.5 5.5 5.5-5.5" /></svg>
    </MsPick>
  )
}
