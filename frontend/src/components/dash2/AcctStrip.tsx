// 2.0 仪表盘的账户条：净值大字、浮动盈亏、今日已平仓、可用保证金、保证金比例、持仓笔数，
// 右上角是切换账户的钮（菜单从钮里长出来），标签旁边的眼睛隐藏金额。
// 电脑上直接排在黑底上，不放进卡片；手机上收成一张压扁的卡（见 v2-dash.css 最后一段）。
//
// Account strip: big equity, floating P/L, today's closed P/L, free margin, margin level, position
// count; the account switch grows its menu out of the button, the eye hides amounts.
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { MT5Account, PersonalWinRate } from '../../api/types'
import { orderApi } from '../../api/client'
import { useLive } from '../../store/live'
import { usePollWhileVisible, winratePollMs } from '../../utils/hooks/usePollWhileVisible'
import { usePrefs } from '../../store/prefs'
import { useAccountAdj, useAccountFunds } from '../../store/live'

import { liveEquity } from '../../store/accountsStatus'
import Ic from './Ic'
import { Link } from 'react-router-dom'
import LqSwitch from '../lq/LqSwitch'
import { GrowBody, useGrow } from './Grow'
import { ShellIc } from './Shell'
import { fmtMoney, fmtSignedPct, toneOf, useAcctFigures } from './data'

const MASK = '••••'

export function useHideAmounts() {
  const { getPref, setPref } = usePrefs()
  const hidden = getPref<boolean>('dash', 'hideAmounts', false)
  return { hidden, toggle: () => setPref('dash', 'hideAmounts', !hidden) }
}

function kindOf(a: MT5Account): 'real' | 'demo' | 'contest' | null {
  return a.tradeMode === 2 ? 'real' : a.tradeMode === 0 ? 'demo' : a.tradeMode === 1 ? 'contest' : null
}

export default function AcctStrip({ acct, accounts, todayClosed, monthClosed, onChoose }: {
  acct: MT5Account
  accounts: MT5Account[]
  todayClosed: number | null
  // 本月已平仓净盈亏（当前账户）/ this month's closed net P&L, current account
  monthClosed: number | null
  onChoose: (login: string) => void
}) {
  const { t } = useTranslation()
  // 净值、浮盈跟着持仓跳，订阅放在这里，整页不跟着重画 / equity and floating P/L tick here, not at page level
  const figs = useAcctFigures(acct)
  // 胜率：原来「我的交易表现」卡里的那个数（全部账户、近 N 天），卡拿掉以后并进这一排
  // The win rate from the former trading-performance card (all accounts, last N days)
  const { closedTradeTick, wsConnected, wsDisconnected } = useLive()
  const [wr, setWr] = useState<PersonalWinRate | null>(null)
  usePollWhileVisible((cur) => orderApi.winrate().then((r) => { if (cur()) setWr(r) }), () => winratePollMs(wsConnected), [closedTradeTick])
  const wrPct = wr?.winRate != null ? Math.round(wr.winRate * 100) : null
  const { hidden, toggle } = useHideAmounts()
  // 切换账户：菜单从钮里长出来（样稿 acctPop，和头像菜单同一块：账户列表、隐藏金额、连接账户、账户与安全）
  // Account switch: the menu grows out of the chip (the sample acctPop, same panel as the avatar menu)
  const pop = useGrow({ label: t('nav.account'), cls: 'v2-pp-lq', ghostCls: 'dsh-g-acct', radius: 28, width: 348 })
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
          {/* 行情连接灯：这一页的报价推送（WebSocket）通不通。刚打开还没连上算「连接中」，连上过又断了才说离线。
              Quote-feed lamp: whether this page's price push (WebSocket) is up. Not yet connected reads as
              connecting; offline only once it dropped (or never came up after the grace period). */}
          <span
            className={`v2r-feed${wsConnected ? ' is-on' : wsDisconnected ? ' is-off' : ''}`}
            role="status"
            title={t(wsConnected ? 'dash2.acct.feedLiveTip' : wsDisconnected ? 'dash2.acct.feedOffTip' : 'dash2.acct.feedWait')}
          >
            <i aria-hidden="true" />
            <span>{t(wsConnected ? 'dash2.acct.feedLive' : wsDisconnected ? 'dash2.acct.feedOff' : 'dash2.acct.feedWait')}</span>
          </span>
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
            className="dsh-acct-chip dsh-lq-live"
            type="button"
            onClick={pop.toggle}
            aria-haspopup="dialog"
            aria-expanded={pop.open}
            aria-label={t('dash2.acct.switchNow', { login: acct.login })}
          >
            <i className={`dsh-lamp${acct.online ? '' : ' dsh-off'}`} aria-hidden="true" />
            <span className="num">{acct.login}</span>
            <span className="dsh-chip-more">{[broker, kind && t(`dash2.acct.${kind}`)].filter(Boolean).join(' · ')}</span>
            <Ic n="swap" />
          </button>
          <GrowBody g={pop}>
            <div className="v2-pp">
              <header className="v2-pp-head">
                <h2>{t('nav.account')}</h2>
                <button type="button" className="v2-pp-x" data-lq-live="" onClick={pop.close} aria-label={t('common.close')}><ShellIc n="x" /></button>
              </header>
              <div className="v2-pp-list" role="radiogroup" aria-label={t('dash2.acct.switch')}>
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
                      className="v2-pp-row"
                      onClick={() => { if (a.login !== acct.login) onChoose(a.login); pop.close() }}
                    >
                      <span className="v2-pp-ic"><i className={`v2-lamp${a.online ? '' : ' is-out'}`} /></span>
                      <span className="v2-pp-t">
                        <b className="num">{a.login}</b>
                        <small>{a.online ? [a.company || a.server, k && t(`dash2.acct.${k}`)].filter(Boolean).join(' · ') : t('shell.offline')}</small>
                      </span>
                      <span className="v2-pp-v num">{hidden ? MASK : fmtMoney(e)}</span>
                      <ShellIc n="check" className="v2-pp-check" />
                    </button>
                  )
                })}
              </div>
              <div className="v2-pp-sec">
                <div className="v2-pp-sw">
                  <span className="v2-pp-t">
                    <b id="dsh-sw-hide">{t('dash2.acct.hide')}</b>
                    <small>{t('shell.hideSub')}</small>
                  </span>
                  <LqSwitch checked={hidden} onChange={(v) => { if (v !== hidden) toggle() }} aria-labelledby="dsh-sw-hide" />
                </div>
                <Link to="/bind" onClick={pop.close} className="v2-pp-row">
                  <span className="v2-pp-ic"><ShellIc n="link" /></span>
                  <span className="v2-pp-t"><b>{t('shell.bindRow')}</b></span>
                  <ShellIc n="right" className="v2-pp-go" />
                </Link>
                <Link to="/account" onClick={pop.close} className="v2-pp-row">
                  <span className="v2-pp-ic"><ShellIc n="layers" /></span>
                  <span className="v2-pp-t"><b>{t('shell.security')}</b></span>
                  <ShellIc n="right" className="v2-pp-go" />
                </Link>
              </div>
            </div>
          </GrowBody>
        </div>
        <dl className="dsh-acct-stats">
          <div><dt>{t('dash2.acct.closedToday')}</dt><dd className={`num ${hidden ? '' : toneOf(todayClosed)}`}>{money(todayClosed, true)}</dd></div>
          <div><dt>{t('dash2.acct.closedMonth')}</dt><dd className={`num ${hidden ? '' : toneOf(monthClosed)}`}>{money(monthClosed, true)}</dd></div>
          <div title={wr ? String(t('dash2.acct.winRateTip', { days: wr.windowDays, w: wr.wins, l: wr.losses })) : undefined}>
            <dt>{t('dash2.acct.winRate')}</dt>
            <dd><span className="num">{wrPct ?? '—'}</span>{wrPct != null && <small>%</small>}</dd>
          </div>
          <div><dt>{t('dash2.acct.free')}</dt><dd className="num">{money(figs.free)}</dd></div>
          <div><dt>{t('dash2.acct.level')}</dt><dd className="num">{figs.level == null ? '—' : `${figs.level.toLocaleString('en-US', { maximumFractionDigits: figs.level < 1000 ? 2 : 0 })}%`}</dd></div>
          <div><dt>{t('dash2.acct.npos')}</dt><dd><span className="num">{figs.npos}</span><small> {t('dash2.acct.unit')}</small></dd></div>
        </dl>
      </div>
    </section>
  )
}
