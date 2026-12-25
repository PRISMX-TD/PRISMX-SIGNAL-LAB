// 手动策略的成绩数据（2026-12-21）：某个账号最近 N 天的已平仓仓位，带上各自贴的手动策略、R、持仓时长、时段。
// 策略页的卡片和交易报告的「手动策略」都用它。按需往前翻页，直到盖住这段时间（最多 MAX_PAGES 页，再多就算到已拿到的）。
//
// Closed positions of one account over the last N days with their manual strategy, R, hold time and session —
// for the strategies page cards and the report's manual strategy section. Pages back until the window is covered.
import { useEffect, useMemo, useState } from 'react'
import { parseTime } from '../../api/utils'
import { groupPositions, type PositionRow } from '../../components/tr2/ClosedTradesList'
import { useLive } from '../../store/live'
import { useClosedTrades } from './useClosedTrades'
import { msIsManual, msTagOf, useManualStrategies, type MsState, type MsTrade } from '../manualStrategies'

const DAY = 86400000
const MAX_PAGES = 8

export interface MsRow extends MsTrade { row: PositionRow; strategyId: string | null; manual: boolean }

/** 开仓时间（UTC）落在哪个时段，和交易报告的分类一致 / UTC session of the open, same buckets as the report */
export function sessionOf(ms: number): string {
  const h = new Date(ms).getUTCHours()
  return h < 7 ? 'asia' : h < 12 ? 'europe' : h < 16 ? 'overlap' : h < 21 ? 'america' : 'late'
}

export function toMsRow(r: PositionRow, s: MsState): MsRow {
  const close = parseTime(r.closeTime)?.getTime() ?? NaN
  const open = parseTime(r.openTime)?.getTime() ?? NaN
  const risk = r.openPrice != null && r.sl != null && r.sl !== r.openPrice ? Math.abs(r.openPrice - r.sl) : null
  const rr = risk && r.openPrice != null && r.closePrice != null ? ((r.closePrice - r.openPrice) * (r.side === 'BUY' ? 1 : -1)) / risk : null
  const tag = msTagOf(s, r.legs[0]?.mt5Login, r.positionTicket)
  return {
    row: r, net: r.net, r: rr, closeMs: close, holdMs: Number.isFinite(open) && Number.isFinite(close) ? Math.max(0, close - open) : 0,
    symbol: r.symbol, session: Number.isFinite(open) ? sessionOf(open) : undefined,
    strategyId: tag?.id ?? null, manual: msIsManual(s, r.legs[0]?.mt5Login, r.positionTicket),
  }
}

export function useMsTrades(login: string | null, days: number) {
  const { closedTradeTick, wsConnected } = useLive()
  const ms = useManualStrategies()
  const st = useClosedTrades(login, { enabled: !!login, tick: closedTradeTick, wsConnected })
  const [pages, setPages] = useState(0)
  const since = Date.now() - days * DAY
  const trades = st.trades
  const oldest = trades && trades.length ? Math.min(...trades.map((t) => parseTime(t.closedAt)?.getTime() ?? Infinity)) : Infinity
  const covered = !!trades && (!st.hasMore || oldest < since)
  useEffect(() => {
    if (!trades || covered || st.loadingMore || pages >= MAX_PAGES) return
    setPages((n) => n + 1)
    st.loadMore()
  }, [trades, covered, st, pages])
  useEffect(() => { setPages(0) }, [login])

  const rows = useMemo(() => (trades ? groupPositions(trades).map((r) => toMsRow(r, ms)).filter((x) => x.closeMs >= since) : null),
    // since 每次渲染都变，按天取整避免每次都重算 / round `since` to the day so it doesn't recompute every render
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [trades, ms, Math.floor(since / DAY)])
  return { rows, loading: !trades || (!covered && pages < MAX_PAGES), partial: !covered && pages >= MAX_PAGES }
}
