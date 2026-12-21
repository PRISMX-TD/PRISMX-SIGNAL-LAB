// 交易终端：账户条（右栏底部 / 手机下单抽屉尾部）/ Trading terminal: account strip.
//
// 数据来自 useLive().accounts（桥接上报）。多账号时优先展示在线账号，其次第一个。
// 已用/可用保证金、保证金水平 MT5 桥接目前未单独上报，只展示余额/净值可得的部分，
// 绝不编造数字。
// Data from useLive().accounts (bridge-reported). With several accounts, prefer
// an online one, else the first. Used/free margin and margin level aren't
// reported by the bridge yet, so only what balance/equity give us is shown —
// never fabricated.
//
// 浮动盈亏与净值走 useAccountFunds()（随持仓同拍推送），不再用库里 5 秒轮询来的
// equity 反推。原因见下方 floating 处的注释。
// Floating P/L and equity come from useAccountFunds() (pushed on the same tick as
// positions) rather than being derived from the 5s-polled equity column; see the
// comment at `floating` below.
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import Ic from '../dash2/Ic'
import { readStorage, writeStorage } from '../../utils/safeStorage'
import type { MT5Account } from '../../api/types'
import { useAccountAdj, useAccountFunds } from '../../store/live'
import { EMPTY } from '../../utils/format'

interface Props {
  account: MT5Account | null
  className?: string
  // 2.0 经典版：贴在下单栏底的账户条，点抬头可收起（样稿 .tk-acct）/ the 2.0 classic account bar, collapsible
  v2?: boolean
}

function money(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return EMPTY
  return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

// 手机下单弹窗里的实时账户数字（12-21，补回 1.0 抽屉里的账户摘要）：账户行右边的净值 + 下面一行余额 · 浮动盈亏。
// 各自是小组件，浮盈每跳只重渲染这几个字，不牵动整张下单票；口径和下面的账户条完全一样。
// Live account figures in the phone order popup (restoring v1's sheet summary): the account row's
// equity plus a balance · floating P/L line. Small components so each P/L tick re-renders only them,
// not the memoized ticket; same basis as the account strip below.
export function AccountLiveEquity({ account, render }: { account: MT5Account | null; render: (v: number | null) => string }) {
  const { equity } = useAccountFigures(account)
  return <span className="num">{render(equity)}</span>
}

export function AccountMini({ account }: { account: MT5Account | null }) {
  const { t } = useTranslation()
  const { balance, floating } = useAccountFigures(account)
  if (!account) return null
  return (
    <dl className="dsh-ot-af">
      <div><dt>{t('charts.account.balance')}</dt><dd className="num">{money(balance)}</dd></div>
      <div><dt>{t('charts.account.floating')}</dt><dd className={`num ${floating == null ? '' : floating >= 0 ? 'dsh-is-up' : 'dsh-is-down'}`}>{floating == null ? EMPTY : `${floating >= 0 ? '+' : '−'}${money(Math.abs(floating))}`}</dd></div>
    </dl>
  )
}

// 余额 / 浮动盈亏 / 净值的同一套口径（账户条和下单弹窗共用）/ one basis, shared by the strip and the popup
function useAccountFigures(account: MT5Account | null) {
  const funds = useAccountFunds()
  const adjMap = useAccountAdj()
  const balance = account?.balance ?? null

  // 浮动盈亏优先用推送值：它是当前各持仓 profit 之和，与持仓表同源同拍。
  //
  // 旧做法是 equity − balance 反推，有两个问题：
  //   1. equity 来自 mt5_accounts 表，前端 5 秒轮询 + 后端最长 15 秒刷新，
  //      最坏落后 20 秒，而持仓表的 profit 只落后一两秒 —— 同屏两个数字对不上。
  //   2. 即使时间对齐，equity − balance 也不严格等于"持仓浮盈之和"：未结算的
  //      已实现盈亏、信用额度、佣金入账都会掉进这个差值里。
  //
  // 推送值缺席（login 不在表里）说明该账号当前没有持仓，浮盈就是 0。
  // 只有连 login 都没有（account 为 null）时才回退到反推。
  //
  // Prefer the pushed figure: it's the sum of the current positions' profit, from
  // the same snapshot the positions table renders. The old equity − balance
  // derivation lagged up to ~20s behind the positions and also absorbed unsettled
  // realized P/L, credit and commission. An absent login means no open positions,
  // so P/L is zero; we only fall back when there's no login at all.
  const pushedFloating = account ? funds[account.login] ?? 0 : null
  const floating =
    pushedFloating ??
    (balance != null && account?.equity != null ? account.equity - balance : null)

  // 净值 = 余额 + 浮动盈亏。余额只在出入金/平仓结算时变（低频，库里的值足够新），
  // 实时性由浮盈提供。/ Equity = balance + floating P/L; liveness comes from the
  // floating part, balance moves rarely enough for the stored value to be fresh.
  // gateway 账号再加上 adj（隔夜利息、信用额度等不在持仓 profit 里的部分，见 liveEquity），
  // 与订单页同一口径。/ Gateway accounts add adj (swap, credit…), same basis as the Orders page.
  const adj = account ? adjMap[account.login] ?? 0 : 0
  const equity =
    balance != null && floating != null ? balance + floating + adj : account?.equity ?? null
  return { balance, floating, equity }
}

export default function AccountSummary({ account, className = '', v2 = false }: Props) {
  const { t } = useTranslation()
  const ccy = account?.accountCurrency || 'USD'
  const { balance, floating, equity } = useAccountFigures(account)

  const [open, setOpenState] = useState(() => readStorage('charts.v2.acct') !== '0')
  const setOpen = (v: boolean) => { setOpenState(v); writeStorage('charts.v2.acct', v ? '1' : '0') }
  if (v2) {
    if (!account) return <div className={`dsh-ta ${className}`}><p className="dsh-ta-empty">{t('charts.account.empty')}</p></div>
    const meta = [account.online ? t('charts.account.onlineK') : t('charts.account.offlineK'), account.server || account.company || '', account.leverage ? `1:${account.leverage}` : ''].filter(Boolean).join(' · ')
    return (
      <div className={`dsh-ta ${className}`}>
        <button type="button" className="dsh-ta-h" aria-expanded={open} onClick={() => setOpen(!open)}>
          <b className="num">#{account.login}</b>
          <small className={account.online ? 'ok' : ''}>{meta}</small>
          <Ic n="chevd" />
        </button>
        {open && (
          <dl className="dsh-ta-dl">
            <div><dt>{t('charts.account.balance')}</dt><dd className="num">{money(balance)}</dd></div>
            <div><dt>{t('charts.account.equity')}</dt><dd className="num">{money(equity)}</dd></div>
            <div><dt>{t('charts.account.floating')}</dt><dd className={`num ${floating == null ? '' : floating >= 0 ? 'dsh-is-up' : 'dsh-is-down'}`}>{floating == null ? EMPTY : `${floating >= 0 ? '+' : '−'}${money(Math.abs(floating))}`}</dd></div>
          </dl>
        )}
      </div>
    )
  }
  return (
    <div className={`term-ac ${className}`}>
      <div className="term-ph">
        <h3>{t('charts.account.title')}</h3>
        <span>{account ? `#${account.login}` : t('charts.account.disconnected')}</span>
      </div>
      {!account ? (
        <p className="term-ac-empty">{t('charts.account.empty')}</p>
      ) : (
        <>
          <div className="term-acg">
            <div>
              <div className="k">{t('charts.account.balance')}</div>
              <div className="v">{money(balance)}<small>{ccy}</small></div>
            </div>
            <div>
              <div className="k">{t('charts.account.equity')}</div>
              <div className="v">{money(equity)}<small>{ccy}</small></div>
            </div>
            <div>
              <div className="k">{t('charts.account.floating')}</div>
              <div className={`v ${floating == null ? '' : floating >= 0 ? 'up' : 'down'}`}>
                {floating == null ? EMPTY : `${floating >= 0 ? '+' : ''}${money(floating)}`}
              </div>
            </div>
            <div>
              <div className="k">{t('charts.account.leverageK')}</div>
              <div className="v">{account.leverage ? `1:${account.leverage}` : EMPTY}</div>
            </div>
          </div>
          <div className="term-acm">
            <span className={account.online ? 'ok' : ''}>
              {account.online ? t('charts.account.onlineK') : t('charts.account.offlineK')} · {account.server || account.company || ''}
            </span>
          </div>
        </>
      )}
    </div>
  )
}
