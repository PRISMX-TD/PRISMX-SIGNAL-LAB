// 2.0 仪表盘的账户条：净值大字、浮动盈亏、今日已平仓、可用保证金、保证金比例、持仓笔数，
// 右上角是切换账户的钮（菜单从钮里长出来），标签旁边的眼睛隐藏金额。
// 电脑上直接排在黑底上，不放进卡片；手机上收成一张压扁的卡（见 v2-dash.css 最后一段）。
//
// Account strip: big equity, floating P/L, today's closed P/L, free margin, margin level, position
// count; the account switch grows its menu out of the button, the eye hides amounts.
import { useTranslation } from 'react-i18next'
import type { MT5Account } from '../../api/types'
import { usePrefs } from '../../store/prefs'
import { useAccountAdj, useAccountFunds } from '../../store/live'
import { liveEquity } from '../../store/accountsStatus'
import Ic from './Ic'
import { PopPanel, usePop } from './Pop'
import { fmtMoney, fmtSignedPct, toneOf, type AcctFigures } from './data'

const MASK = '••••'

export function useHideAmounts() {
  const { getPref, setPref } = usePrefs()
  const hidden = getPref<boolean>('dash', 'hideAmounts', false)
  return { hidden, toggle: () => setPref('dash', 'hideAmounts', !hidden) }
}

function kindOf(a: MT5Account): 'real' | 'demo' | 'contest' | null {
  return a.tradeMode === 2 ? 'real' : a.tradeMode === 0 ? 'demo' : a.tradeMode === 1 ? 'contest' : null
}

export default function AcctStrip({ acct, accounts, figs, todayClosed, onChoose }: {
  acct: MT5Account
  accounts: MT5Account[]
  figs: AcctFigures
  todayClosed: number | null
  onChoose: (login: string) => void
}) {
  const { t } = useTranslation()
  const { hidden, toggle } = useHideAmounts()
  const pop = usePop()
  const funds = useAccountFunds()
  const adj = useAccountAdj()
  const money = (v: number | null, signed = false) => (hidden ? MASK : fmtMoney(v, signed))
  const eq = figs.equity
  // 净值拆成整数和小数两段，小数小一号 / equity split so the decimals sit smaller
  const eqTxt = eq == null ? '—' : hidden ? MASK : fmtMoney(eq)
  const dot = eqTxt.lastIndexOf('.')
  const eqInt = dot > 0 && !hidden ? eqTxt.slice(0, dot) : eqTxt
  const eqDec = dot > 0 && !hidden ? eqTxt.slice(dot) : ''
  const kind = kindOf(acct)
  const broker = acct.company || acct.server || ''

  return (
    <section className="dsh-acct" aria-label={t('dash2.acct.label')}>
      <div className="dsh-acct-l">
        <p className="dsh-acct-label">
          {t('dash2.acct.equity')} · {figs.currency}
          <button className="dsh-eye" type="button" onClick={toggle} aria-pressed={hidden} aria-label={hidden ? t('dash2.acct.show') : t('dash2.acct.hide')}>
            <Ic n={hidden ? 'eyeoff' : 'eye'} />
          </button>
        </p>
        <p className="dsh-acct-eq num">{eqInt}<small>{eqDec}</small></p>
        <p className="dsh-acct-float">
          <b className={`num ${hidden ? '' : toneOf(figs.floating)}`}>{money(figs.floating, true)}</b>
          <span className={`num ${toneOf(figs.floatPct)}`}>{fmtSignedPct(figs.floatPct)}</span>
          <span className="dsh-dim">{t('dash2.acct.floating')}</span>
        </p>
      </div>
      <div className="dsh-acct-r">
        <div className="dsh-acct-sw">
          <button
            ref={pop.btn}
            className="dsh-acct-chip"
            type="button"
            onClick={() => pop.setOpen(!pop.open)}
            aria-haspopup="dialog"
            aria-expanded={pop.open}
            aria-label={t('dash2.acct.switchNow', { login: acct.login })}
          >
            <i className={`dsh-lamp${acct.online ? '' : ' dsh-off'}`} aria-hidden="true" />
            <span className="num">{acct.login}</span>
            <span className="dsh-chip-more">{[broker, kind && t(`dash2.acct.${kind}`)].filter(Boolean).join(' · ')}</span>
            <Ic n="swap" />
          </button>
          <PopPanel open={pop.open} panel={pop.panel} label={t('dash2.acct.switch')} className="dsh-acct-pop">
            <p className="dsh-pop-h">{t('dash2.acct.switch')}</p>
            <div role="radiogroup" aria-label={t('dash2.acct.switch')}>
              {accounts.map((a) => {
                const k = kindOf(a)
                const fl = funds[a.login] ?? 0
                const e = liveEquity(a, fl, adj[a.login])
                return (
                  <button
                    key={a.login}
                    type="button"
                    role="radio"
                    aria-checked={a.login === acct.login}
                    className="dsh-pop-row"
                    onClick={() => { onChoose(a.login); pop.close() }}
                  >
                    <i className={`dsh-lamp${a.online ? '' : ' dsh-off'}`} aria-hidden="true" />
                    <span className="dsh-pop-id">
                      <b className="num">{a.login}</b>
                      <small>{[a.company || a.server, k && t(`dash2.acct.${k}`)].filter(Boolean).join(' · ')}</small>
                    </span>
                    <span className="dsh-pop-v num">{hidden ? MASK : fmtMoney(e)}</span>
                  </button>
                )
              })}
            </div>
          </PopPanel>
        </div>
        <dl className="dsh-acct-stats">
          <div><dt>{t('dash2.acct.closedToday')}</dt><dd className={`num ${hidden ? '' : toneOf(todayClosed)}`}>{money(todayClosed, true)}</dd></div>
          <div><dt>{t('dash2.acct.free')}</dt><dd className="num">{money(figs.free)}</dd></div>
          <div><dt>{t('dash2.acct.level')}</dt><dd className="num">{figs.level == null ? '—' : `${figs.level.toLocaleString('en-US', { maximumFractionDigits: figs.level < 1000 ? 2 : 0 })}%`}</dd></div>
          <div><dt>{t('dash2.acct.npos')}</dt><dd><span className="num">{figs.npos}</span><small> {t('dash2.acct.unit')}</small></dd></div>
        </dl>
      </div>
    </section>
  )
}
