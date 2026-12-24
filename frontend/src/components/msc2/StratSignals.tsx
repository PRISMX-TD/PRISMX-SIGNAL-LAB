// 2.0「我的策略信号」（样稿 .sg-sig）：一行一条——方向、品种和是哪条策略、什么时候发的、入场 / 止损 / 止盈，
// 右边是还能跟的倒计时和一键下单，或者已经出的结果。十分钟一过行变暗、按钮换成「已过期」（同旧列表）。
// 换掉的是旧的信号列表组件（components/strategies/StrategySignalList.tsx 现在只剩有效期常量）。
//
// 2.0 "my strategy signals": one row each — side, symbol and strategy, when, entry / SL / TP, and on the right
// the countdown with one-click order while still actionable, or the outcome. After ten minutes the row dims and
// the button becomes "expired" (as before). Replaces the old list component (StrategySignalList.tsx now holds only the TTL).
import { useTranslation } from 'react-i18next'
import type { StrategySignal, UserStrategy } from '../../api/types'
import { displaySymbol, parseTime } from '../../api/utils'
import { useGlobalQuote } from '../../store/live'
import SymbolLogo from '../charts/pro/SymbolLogo'
import { Ttl } from '../dash2/FocusHero'
import { digitsOf, fmtPrice } from '../dash2/data'
import Ic from '../dash2/Ic'
import { SIGNAL_TTL_MS } from '../strategies/StrategySignalList'
import { cls, ivName, whenOf } from './StratParts'

const RES: Record<string, { c: string; ic: string }> = {
  HIT_TP: { c: 'dsh-tp', ic: 'check' }, HIT_SL: { c: 'dsh-sl', ic: 'x' }, TIMEOUT: { c: '', ic: 'clock' }, STALE: { c: '', ic: 'flat' },
}

function Row({ x, name, now, onOrder }: { x: StrategySignal; name: string | null; now: number; onOrder: (s: StrategySignal) => void }) {
  const { t } = useTranslation()
  const quote = useGlobalQuote(x.symbol)
  const born = parseTime(x.createdAt)?.getTime() ?? 0
  const expired = now - born > SIGNAL_TTL_MS
  const resolved = x.result !== 'PENDING'
  const live = !expired && !resolved
  const d = digitsOf(quote, x.entry < 10 ? 5 : 2)
  const buy = x.side === 'BUY'
  const r = RES[x.result]
  return (
    <li className={cls('dsh-cs-s', live && 'dsh-is-live', !live && 'dsh-off')}>
      <span className={cls('dsh-side', buy ? 'dsh-up' : 'dsh-down')}>{buy ? t('common.buy') : t('common.sell')}</span>
      <span className="dsh-cs-s-id">
        <SymbolLogo symbol={x.symbol} size={32} />
        <span><b>{displaySymbol(x.symbol)}</b><small>{[name, x.interval ? ivName(t, x.interval) : null].filter(Boolean).join(' · ')}</small></span>
      </span>
      <span className="dsh-cs-s-t num" title={t('strategy.signalTriggeredAt')}>{whenOf(t, born)}</span>
      <dl className="num">
        <div><dt>{t('signals.entry')}</dt><dd>{fmtPrice(x.entry, d)}</dd></div>
        <div><dt>{t('signals.stopLoss')}</dt><dd>{fmtPrice(x.stopLoss, d)}</dd></div>
        <div><dt>{t('signals.takeProfit')}</dt><dd>{fmtPrice(x.takeProfit, d)}</dd></div>
      </dl>
      <span className="dsh-cs-s-r">
        {live ? (
          <>
            <Ttl expireAt={new Date(born + SIGNAL_TTL_MS).toISOString()} label={t('strategy.ttlLabel')} />
            <button className="dsh-tbtn dsh-go" type="button" data-fd-plain onClick={() => onOrder(x)}>{t('strategy.oneClickOrder')}</button>
          </>
        ) : resolved ? (
          <>
            {x.result !== 'STALE' && x.barsHeld > 0 && <small className="num">{t('msc2.strat.barsLater', { n: x.barsHeld })}</small>}
            <span className={cls('dsh-cs-res', r?.c)}><Ic n={r?.ic ?? 'flat'} />{t(`strategy.signalResult_${x.result}`)}</span>
          </>
        ) : (
          <>
            <small>{t('strategy.signalExpired')}</small>
            <span className="dsh-cs-res dsh-pend"><Ic n="clock" />{t('msc2.strat.waiting')}</span>
          </>
        )}
      </span>
    </li>
  )
}

export default function StratSignals({ signals, loaded, error, strategies, nameOf, now, onOrder, onClear, onRetry }: {
  signals: StrategySignal[]
  loaded: boolean
  error: string | null
  strategies: UserStrategy[]
  nameOf: (s: UserStrategy) => string
  now: number
  onOrder: (s: StrategySignal) => void
  onClear: () => void
  onRetry: () => void
}) {
  const { t } = useTranslation()
  const nameById = (id: string) => {
    const s = strategies.find((x) => x.id === id)
    return s ? nameOf(s) : null
  }
  const anyOn = strategies.some((s) => s.enabled)
  return (
    <section className="dsh-tile dsh-cs-sig" aria-busy={!loaded || undefined}>
      <header className="dsh-tile-h">
        <h2>{t('strategy.mySignals')}{loaded && !error && signals.length > 0 && <span className="dsh-cs-cnt num">{signals.length}</span>}</h2>
        {signals.length > 0 && <button className="dsh-tbtn dsh-sm" type="button" onClick={onClear} aria-haspopup="dialog">{t('strategy.clearSignals')}</button>}
      </header>
      {!loaded ? (
        <div className="dsh-cs-ssk" aria-hidden="true"><i /><i /></div>
      ) : error ? (
        <div className="dsh-cs-empty" role="alert">
          <p>{t('msc2.strat.sigErr')}</p>
          <small>{t('strategy.signalsUnavailable')} {error}</small>
          <button className="dsh-tbtn" type="button" onClick={onRetry}>{t('common.retry')}</button>
        </div>
      ) : signals.length === 0 ? (
        <div className="dsh-cs-empty">
          <p>{t('msc2.strat.sigNone')}</p>
          <small>{anyOn ? t('msc2.strat.sigNoneOn') : t('msc2.strat.sigNoneOff')}</small>
        </div>
      ) : (
        <ul>{signals.map((x) => <Row key={x.id} x={x} name={nameById(x.strategyId)} now={now} onOrder={onOrder} />)}</ul>
      )}
    </section>
  )
}
