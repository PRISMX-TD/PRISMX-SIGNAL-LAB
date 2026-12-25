// 图表底部停靠区的「历史」页签：已平仓的仓位，一个仓位一行（分批平仓合成一行，口径与交易页
// 「历史」相同，见 ClosedTradesList.groupPositions）。只在切到这个页签时挂载，所以不看就不轮询。
// 数据走 useClosedTrades：最新一页随新平仓重拉，滚到底点「加载更早的记录」再往前取。
// The dock's History tab: closed positions, one row each (partial closes merged, same rules
// as the Orders page history). Mounted only while the tab is open, so it polls only when seen.
import { memo, useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useLive } from '../../store/live'
import { useClosedTrades } from '../../utils/hooks/useClosedTrades'
import { groupPositions } from '../tr2/ClosedTradesList'
import { displaySymbol, fmtLots, fmtStamp, parseTime } from '../../api/utils'
import { EMPTY } from '../../utils/format'
import SymbolLogo from './pro/SymbolLogo'

interface Props {
  /** 账号范围，与持仓列表同一口径；null = 不限账号 / account scope, same as the positions list */
  login: string | null
  digitsFor: (symbol: string) => number
  /** 2.0 版式（照样稿：两行卡片、$ 金额、只留平仓时间）/ the 2.0 layout (sample: two-line card, $ amounts, close time only) */
  v2?: boolean
  /** 今天（本地日期）平掉的净盈亏合计，给页签栏右边「今日已平仓」/ today's (local date) closed net, for the tab bar's "closed today" */
  onToday?: (net: number | null) => void
}

// 价格按位数分千位 / price with thousands separators at the symbol's digits
const grp = (v: number, d: number) => v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })
// +$1,234.00 / −$1,234.00（真减号）/ signed dollars with a true minus
const usd = (n: number) => `${n > 0.005 ? '+' : n < -0.005 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

// 停靠区一行放不下完整时间戳，只到分钟（跨年才带年份）/ compact stamp: minutes, year only when it differs
const stamp = (iso: string | null) => {
  const d = parseTime(iso)
  return d ? fmtStamp(d, { clock: 'hm' }) : EMPTY
}

function DockHistory({ login, digitsFor, v2 = false, onToday }: Props) {
  const { t } = useTranslation()
  const { closedTradeTick, wsConnected } = useLive()
  const { trades, hasMore, loadingMore, loadMore } = useClosedTrades(login, { enabled: true, tick: closedTradeTick, wsConnected })
  const rows = useMemo(() => (trades ? groupPositions(trades) : null), [trades])
  const today = useMemo(() => {
    if (!rows) return null
    const now = new Date()
    let sum = 0
    for (const r of rows) {
      const c = parseTime(r.closeTime)
      if (c && c.getFullYear() === now.getFullYear() && c.getMonth() === now.getMonth() && c.getDate() === now.getDate()) sum += r.net
    }
    return Math.round(sum * 100) / 100
  }, [rows])
  useEffect(() => { onToday?.(today) }, [today, onToday])
  useEffect(() => () => onToday?.(null), [onToday])

  if (!rows) {
    return (
      <div aria-busy="true" aria-live="polite">
        {[0, 1].map((i) => (
          <div key={i} className="flex items-center justify-between px-4" style={{ minHeight: 48, borderBottom: '1px solid var(--line)' }} aria-hidden="true">
            <span className="skeleton" style={{ display: 'block', width: 120, height: 14 }} />
            <span className="skeleton" style={{ display: 'block', width: 64, height: 14, marginLeft: 'auto' }} />
          </div>
        ))}
      </div>
    )
  }
  if (rows.length === 0) {
    return (
      <div className="term-dk-empty">
        <b>{t('charts.dock.noHistory')}</b>
        <span>{t('charts.dock.noHistoryHint')}</span>
      </div>
    )
  }
  const cell = (area: string, k: string, v: string, tone?: string) => (
    <div className={area}>
      <div className="k">{k}</div>
      <div className={`v ${tone ?? ''}`}>{v}</div>
    </div>
  )
  return (
    <>
      {rows.map((r) => {
        const d = digitsFor(r.symbol)
        const isBuy = r.side === 'BUY'
        const up = r.net >= 0
        if (v2) {
          // 样稿：第一行 品种 · 买卖 手数 · 盈亏；第二行 开仓 · 平仓 · 平仓时间
          // Sample: line 1 symbol · side lots · P&L; line 2 entry · exit · close time
          return (
            <div key={r.key} className="term-pr hist">
              <div className="term-pr-id">
                <SymbolLogo symbol={r.symbol} size={20} className="sym-ava" />
                <b>{displaySymbol(r.symbol)}</b>
                <span className="dsh-dk-side"><span className={`term-tag ${isBuy ? 'buy' : 'sell'}`}>{isBuy ? t('charts.dock.buy') : t('charts.dock.sell')}</span> <span className="num">{fmtLots(r.volume)}</span></span>
              </div>
              {cell('c-e', String(t('charts.dock.colEntryShort')), r.openPrice != null ? grp(r.openPrice, d) : EMPTY)}
              {cell('c-c', String(t('charts.dock.colExitShort')), r.closePrice != null ? grp(r.closePrice, d) : EMPTY)}
              <div className="c-t num" title={String(t('orders.closed.closeTime'))}>{stamp(r.closeTime)}</div>
              <div className={`term-pnl pnl ${up ? 'up' : 'down'}`}>{usd(r.net)}</div>
            </div>
          )
        }
        return (
          <div key={r.key} className="term-pr hist">
            <div className="term-pr-id">
              <SymbolLogo symbol={r.symbol} size={20} className="sym-ava" />
              <b>{displaySymbol(r.symbol)}</b>
              <span className={`term-tag ${isBuy ? 'buy' : 'sell'}`}>{isBuy ? t('charts.dock.buy') : t('charts.dock.sell')} {fmtLots(r.volume)}</span>
            </div>
            {cell('c-e', String(t('orders.closed.openPrice')), r.openPrice != null ? r.openPrice.toFixed(d) : EMPTY)}
            {cell('c-c', String(t('orders.closed.closePrice')), r.closePrice != null ? r.closePrice.toFixed(d) : EMPTY)}
            {cell('c-sl', String(t('orders.closed.openTime')), stamp(r.openTime))}
            {cell('c-tp', String(t('orders.closed.closeTime')), stamp(r.closeTime))}
            <div className={`term-pnl pnl ${up ? 'up' : 'down'}`}>{up ? '+' : ''}{r.net.toFixed(2)}</div>
          </div>
        )
      })}
      {hasMore && (
        <button type="button" className="term-dk-more" disabled={loadingMore} onClick={() => loadMore(true)}>
          {loadingMore ? t('charts.dock.loadingMore') : t('charts.dock.loadMore')}
        </button>
      )}
    </>
  )
}

export default memo(DockHistory)
