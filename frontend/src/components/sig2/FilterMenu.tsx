// 筛选钮：一颗实心胶囊，「品种 全部」「策略 2 个策略」；点开的多选菜单从钮里长出来，点一下就生效。
// 菜单照样稿（信号.html 的 menu()）：页头写「品种 / 策略」带关闭钮；第一行「全部」= 清空选择；
// 每行一个圆形图标（品种用它的标志），下面一行小字（品种名 / 这个策略现在在哪些品种上发信号）；最下面一句说明。
// Filter button with a multi-select menu that grows out of it, laid out as in the sample: a header
// with a close button, an "all" row that clears the pick, icon + two-line rows, and a note.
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
  // 全选了等于没选（和样稿一样）/ picking every option is the same as picking none
  const toggle = (v: string) => {
    const next = value.includes(v) ? value.filter((x) => x !== v) : [...value, v]
    onChange(next.length === options.length ? [] : next)
  }
  return (
    <div className="dsh-pop-anchor">
      <button ref={pop.btn} type="button" className={`dsh-fbtn${value.length ? ' dsh-on' : ''}`} aria-haspopup="dialog" aria-expanded={pop.open}
        onClick={() => pop.setOpen(!pop.open)}>
        <span className="dsh-fb-k">{k}</span><span>{shown}</span><Ic n="chevd" />
      </button>
      <PopPanel open={pop.open} panel={pop.panel} label={t(isSym ? 'sig2.bySym' : 'sig2.byStrat')} className="dsh-fmenu">
        <header className="dsh-pp-head">
          <h2>{k}</h2>
          <button type="button" className="dsh-xbtn" aria-label={t('sig2.closeFilter')} onClick={pop.close}><Ic n="x" /></button>
        </header>
        <ul className="dsh-pp-list">
          <li>
            <button type="button" className="dsh-pp-row" aria-pressed={!value.length} onClick={() => onChange([])}>
              <span className="dsh-pp-ic"><Ic n="layers" /></span>
              <span className="dsh-pp-t"><b>{t(isSym ? 'sig2.allSyms' : 'sig2.allStrats')}</b></span>
              <span className="dsh-pp-check"><Ic n="check" /></span>
            </button>
          </li>
          {options.map((o) => (
            <li key={o.value}>
              <button type="button" className="dsh-pp-row" aria-pressed={value.includes(o.value)} onClick={() => toggle(o.value)}>
                {isSym && o.symbol ? <SymbolLogo symbol={o.symbol} size={36} /> : <span className="dsh-pp-ic"><Ic n="target" /></span>}
                <span className="dsh-pp-t"><b>{o.label}</b>{o.sub ? <small>{o.sub}</small> : null}</span>
                <span className="dsh-pp-check"><Ic n="check" /></span>
              </button>
            </li>
          ))}
        </ul>
        <p className="dsh-pp-note">{t('sig2.fNote')}</p>
      </PopPanel>
    </div>
  )
}
