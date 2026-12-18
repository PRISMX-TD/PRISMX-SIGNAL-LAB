// 筛选钮：一颗实心胶囊，「品种 全部」「策略 2 个策略」；点开的多选菜单从钮里长出来，点一下就生效。
// 第一行「全部」= 清空选择。
// Filter button with a multi-select menu that grows out of it; the first row clears the pick.
import { useTranslation } from 'react-i18next'
import SymbolLogo from '../charts/pro/SymbolLogo'
import Ic from '../dash2/Ic'
import { PopPanel, usePop } from '../dash2/Pop'
import type { Opt } from './useSignalFilters'

export default function FilterMenu({ kind, options, value, onChange }: {
  kind: 'sym' | 'strat'
  options: Opt[]
  value: string[]
  onChange: (v: string[]) => void
}) {
  const { t } = useTranslation()
  const pop = usePop()
  const isSym = kind === 'sym'
  const k = isSym ? t('signals.filterSymbol') : t('signals.filterStrategy')
  const shown = !value.length ? t('signals.all')
    : value.length === 1 ? (options.find((o) => o.value === value[0])?.label ?? value[0])
    : t(isSym ? 'sig2.nSyms' : 'sig2.nStrats', { n: value.length })
  const toggle = (v: string) => onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v])
  return (
    <div className="dsh-pop-anchor">
      <button ref={pop.btn} type="button" className={`dsh-fbtn${value.length ? ' dsh-on' : ''}`} aria-haspopup="dialog" aria-expanded={pop.open}
        onClick={() => pop.setOpen(!pop.open)}>
        <span className="dsh-fb-k">{k}</span><span>{shown}</span><Ic n="chevd" />
      </button>
      <PopPanel open={pop.open} panel={pop.panel} label={t(isSym ? 'sig2.bySym' : 'sig2.byStrat')} className="dsh-fmenu">
        <div role="group">
          <button type="button" className="dsh-pop-row" aria-pressed={!value.length} onClick={() => onChange([])}>
            <span className="dsh-pop-ic"><Ic n="signal" /></span>
            <span className="dsh-pop-id"><b>{t(isSym ? 'sig2.allSyms' : 'sig2.allStrats')}</b></span>
            {!value.length && <Ic n="check" />}
          </button>
          {options.map((o) => {
            const on = value.includes(o.value)
            return (
              <button key={o.value} type="button" className="dsh-pop-row" aria-pressed={on} onClick={() => toggle(o.value)}>
                {isSym && o.symbol ? <SymbolLogo symbol={o.symbol} size={28} /> : <span className="dsh-pop-ic"><Ic n="bolt" /></span>}
                <span className="dsh-pop-id"><b>{o.label}</b></span>
                {on && <Ic n="check" />}
              </button>
            )
          })}
        </div>
      </PopPanel>
    </div>
  )
}
