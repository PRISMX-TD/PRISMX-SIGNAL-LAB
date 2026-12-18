// 2.0 仪表盘的当前持仓：只列当前账户的单。每行写品种、方向和手数、开仓价和现价、
// 现价在止损和止盈之间的位置、浮动盈亏。点品种把它设成焦点品种；平仓、改止损止盈在交易页做（「管理 ›」）。
//
// Open positions of the current account: symbol, side and lots, open / current price, where the
// price sits between SL and TP, and P/L. Clicking the symbol focuses it; managing is on /orders.
import { memo, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import type { Position } from '../../api/types'
import { displaySymbol } from '../../api/utils'
import { useGlobalQuote, useLive, usePositions } from '../../store/live'
import { useLivePositions } from '../../store/livePositions'
import SymbolLogo from '../charts/pro/SymbolLogo'
import Ic from './Ic'
import { digitsOf, fmtMoney, fmtPrice, toneOf } from './data'

const Row = memo(function Row({ p, hidden, onFocus }: { p: Position; hidden: boolean; onFocus: (s: string) => void }) {
  const { t } = useTranslation()
  const q = useGlobalQuote(p.symbol)
  const d = digitsOf(q, 2)
  const buy = p.side === 'BUY'
  const cur = p.currentPrice ?? (buy ? q?.bid : q?.ask) ?? null
  const sl = p.stopLoss || null, tp = p.takeProfit || null
  const has = sl != null && tp != null && tp !== sl && p.entryPrice != null
  const e = has ? Math.min(1, Math.max(0, (p.entryPrice! - sl!) / (tp! - sl!))) : 0
  const pos = has && cur != null ? Math.min(1, Math.max(0, (cur - sl!) / (tp! - sl!))) : e
  return (
    <li className="dsh-pos-row">
      <button className="dsh-pos-sym" type="button" onClick={() => onFocus(p.symbol)} aria-label={t('dash2.pos.focus', { sym: displaySymbol(p.symbol) })}>
        <SymbolLogo symbol={p.symbol} size={38} />
        <span>
          <b>{displaySymbol(p.symbol)}</b>
          <small><span className={buy ? 'dsh-is-up' : 'dsh-is-down'}>{buy ? t('common.buy') : t('common.sell')}</span> · {t('dash2.pos.lots', { n: p.volume.toFixed(2) })}</small>
        </span>
      </button>
      <span className="dsh-pos-px num">
        <small>{t('dash2.pos.open', { p: fmtPrice(p.entryPrice, d) })}</small>
        <span>{fmtPrice(cur, d)}</span>
      </span>
      {has ? (
        <span className="dsh-track-box" style={{ '--e': e.toFixed(4), '--p': pos.toFixed(4) } as CSSProperties} role="img"
          aria-label={t('dash2.pos.trackLabel', { sl: fmtPrice(sl, d), tp: fmtPrice(tp, d) })}>
          <span className="dsh-track"><span className="dsh-track-risk" /><span className="dsh-track-rew" /><i className="dsh-track-entry" /><i className="dsh-track-dot" /></span>
          <span className="dsh-track-legend num"><span>{t('dash2.sig.sl')} {fmtPrice(sl, d)}</span><span>{t('dash2.sig.tp')} {fmtPrice(tp, d)}</span></span>
        </span>
      ) : (
        <span className="dsh-pos-nolv">{[!sl && t('dash2.pos.noSl'), !tp && t('dash2.pos.noTp')].filter(Boolean).join(' · ')}</span>
      )}
      <b className={`dsh-pos-pl num ${hidden ? '' : toneOf(p.profit)}`}>{hidden ? '••••' : fmtMoney(p.profit, true)}</b>
    </li>
  )
})

export default function PositionsTile({ login, floating, hidden, onFocus }: {
  login: string
  floating: number
  hidden: boolean
  onFocus: (s: string) => void
}) {
  const { t } = useTranslation()
  const { positionsLoaded, positionsUnavailable } = useLive()
  const all = usePositions()
  const live = useLivePositions(all)
  const mine = live.filter((p) => p.login === login)
  return (
    <section className="dsh-tile dsh-pos" aria-labelledby="dsh-h-pos">
      <header className="dsh-tile-h">
        <h2 id="dsh-h-pos">{t('dash2.pos.title')}</h2>
        <span className="dsh-meta">
          {mine.length > 0 && <>{t('dash2.acct.floating')}<b className={`num ${hidden ? '' : toneOf(floating)}`}>{hidden ? '••••' : fmtMoney(floating, true)}</b></>}
          <Link className="dsh-link" to="/orders" state={{ tab: 'positions' }}>{t('dash2.pos.manage')}<Ic n="right" /></Link>
        </span>
      </header>
      <div className="dsh-pos-body">
        {mine.length ? (
          <ul className="dsh-pos-list">{mine.map((p) => <Row key={`${p.ticket ?? p.symbol}:${p.login}`} p={p} hidden={hidden} onFocus={onFocus} />)}</ul>
        ) : (
          <p className="dsh-empty">{!positionsLoaded ? t('common.loading') : positionsUnavailable ? t('dash2.pos.unavailable') : t('dash2.pos.empty')}</p>
        )}
      </div>
    </section>
  )
}
