// 交易页的账号选择（12-21）：一颗按钮显示当前账号，点开是账户列表（和仪表盘「切换账户」同一种面板）。
// 以前是一个账号一颗胶囊，账号一多就挤成一排横滑。
// The trade page's account picker: one button with the current account, opening the same list panel as the
// dashboard's account switch. It replaces the row of one-chip-per-account.
import { useTranslation } from 'react-i18next'
import type { MT5Account } from '../../api/types'
import { useAccountAdj, useAccountFunds } from '../../store/live'
import { liveEquity } from '../../store/accountsStatus'
import { GrowBody, useGrow } from '../dash2/Grow'
import { ShellIc } from '../dash2/Shell'
import { useHideAmounts } from '../dash2/AcctStrip'
import { fmtMoney } from '../dash2/data'

const kindOf = (a: MT5Account) => (a.tradeMode === 2 ? 'real' : a.tradeMode === 0 ? 'demo' : a.tradeMode === 1 ? 'contest' : null)

export default function AcctPick({ accounts, selected, onChoose }: {
  accounts: MT5Account[]
  selected: string | null
  onChoose: (login: string) => void
}) {
  const { t } = useTranslation()
  const { hidden } = useHideAmounts()
  const funds = useAccountFunds()
  const adj = useAccountAdj()
  const pop = useGrow({ label: t('nav.account'), cls: 'v2-pp-lq', ghostCls: 'dsh-g-acct', radius: 28, width: 348 })
  const cur = accounts.find((a) => a.login === selected) ?? accounts[0]
  if (!cur) return null
  const k = kindOf(cur)
  return (
    <div className="dsh-tp-accts">
      <button
        ref={pop.btn}
        type="button"
        className="dsh-tp-accsel"
        onClick={pop.toggle}
        aria-haspopup="dialog"
        aria-expanded={pop.open}
        aria-label={t('dash2.acct.switchNow', { login: cur.login })}
      >
        <i className={cur.online ? 'dsh-lamp' : 'dsh-lamp dsh-off'} aria-hidden="true" />
        <b className="num">{cur.login}</b>
        {k && <small>{t(`dash2.acct.${k}`)}</small>}
        <svg className="dsh-tp-accsel-dn" viewBox="0 0 24 24" aria-hidden="true"><path d="m6.5 9.5 5.5 5.5 5.5-5.5" /></svg>
      </button>
      <GrowBody g={pop}>
        <div className="v2-pp">
          <header className="v2-pp-head">
            <h2>{t('nav.account')}</h2>
            <button type="button" className="v2-pp-x" data-lq-live="" onClick={pop.close} aria-label={t('common.close')}><ShellIc n="x" /></button>
          </header>
          <div className="v2-pp-list" role="radiogroup" aria-label={t('dash2.acct.switch')}>
            {accounts.map((a) => {
              const ak = kindOf(a)
              const e = liveEquity(a, funds[a.login] ?? 0, adj[a.login])
              return (
                <button
                  key={a.login}
                  type="button"
                  role="radio"
                  aria-checked={a.login === cur.login}
                  className="v2-pp-row"
                  onClick={() => { if (a.login !== cur.login) onChoose(a.login); pop.close() }}
                >
                  <span className="v2-pp-ic"><i className={`v2-lamp${a.online ? '' : ' is-out'}`} /></span>
                  <span className="v2-pp-t">
                    <b className="num">{a.login}</b>
                    <small>{a.online ? [a.company || a.server, ak && t(`dash2.acct.${ak}`)].filter(Boolean).join(' · ') : t('shell.offline')}</small>
                  </span>
                  <span className="v2-pp-v num">{hidden ? '••••' : fmtMoney(e)}</span>
                  <ShellIc n="check" className="v2-pp-check" />
                </button>
              )
            })}
          </div>
        </div>
      </GrowBody>
    </div>
  )
}
