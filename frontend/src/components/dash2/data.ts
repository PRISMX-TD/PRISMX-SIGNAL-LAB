// 2.0 仪表盘的数据层：把产品现有的接口和 hook 拼成样稿每一块要的数字。
// 这里不造数据——产品里没有的（交易评分）就不出现；能由现有数据算出来的（可用保证金、今日已平仓、
// 此刻胜率）在这里算，口径写在每个函数上。
//
// Data layer of the 2.0 dashboard: composes existing APIs and hooks into what each tile needs.
// Nothing is invented: what the product lacks (a trading score) is left out; what can be derived
// (free margin, today's closed P/L, the current-hour win rate) is derived here.
import { useEffect, useMemo, useState } from 'react'
import { chartApi } from '../../api/client'
import { parseTime } from '../../api/utils'
import type { AdminStrategyWinRate, Candle, ClosedTrade, MT5Account, Quote } from '../../api/types'
import { useAccountAdj, useAccountFunds, useLive, usePositions } from '../../store/live'
import { liveEquity } from '../../store/accountsStatus'
import { marginLevel } from '../order/orderMath'
import { pickDefaultAccount, useLastAccount } from '../../utils/hooks/useLastAccount'
import { useClosedTrades } from '../../utils/hooks/useClosedTrades'
import { usePollWhileVisible } from '../../utils/hooks/usePollWhileVisible'
import { bandOf } from '../winrate/shared'

/* ───────── 数字格式 / number formatting ───────── */

export function digitsOf(q: Quote | undefined, fallback = 2): number {
  return q?.digits ?? fallback
}
// 价格带千分位：4,386.51 / prices with thousands separators
export function fmtPrice(v: number | null | undefined, digits: number): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
export function fmtMoney(v: number | null | undefined, signed = false): string {
  if (v == null || !Number.isFinite(v)) return '—'
  const s = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  if (!signed) return (v < 0 ? '−' : '') + s
  return (v > 0 ? '+' : v < 0 ? '−' : '') + s
}
export function fmtSignedPct(v: number | null | undefined, digits = 2): string {
  if (v == null || !Number.isFinite(v)) return '—'
  const s = Math.abs(v).toFixed(digits)
  if (Number(s) === 0) return `${s}%`
  return (v > 0 ? '+' : '−') + s + '%'
}
export const toneOf = (v: number | null | undefined) => (v == null || v === 0 ? '' : v > 0 ? 'dsh-is-up' : 'dsh-is-down')

/* ───────── 当前账户 / the current account ───────── */

// 和交易页、图表页共用一个「当前账户」（偏好 trade.lastAccount，跨设备同步）；
// 只有用户在账户菜单里点选时才写回，和那两页的规矩一样。
// Shares the "current account" with the trade and chart pages (pref trade.lastAccount); written
// back only on an explicit pick, the same rule those pages follow.
export function useCurrentAccount(accounts: MT5Account[]) {
  const { lastLogin, rememberAccount } = useLastAccount()
  const login = pickDefaultAccount(accounts, lastLogin)
  const acct = accounts.find((a) => a.login === login) ?? null
  return { acct, login, choose: rememberAccount }
}

export interface AcctFigures {
  equity: number | null
  floating: number
  floatPct: number | null
  free: number | null
  level: number | null
  npos: number
  currency: string
}

export function useAcctFigures(acct: MT5Account | null): AcctFigures {
  const funds = useAccountFunds()
  const adj = useAccountAdj()
  const positions = usePositions()
  const login = acct?.login ?? ''
  const floating = funds[login] ?? 0
  const equity = acct ? liveEquity(acct, floating, adj[login]) : null
  const margin = acct?.margin
  return {
    equity,
    floating,
    // 浮动盈亏占余额的百分比 / floating P/L as a share of the balance
    floatPct: acct?.balance ? (floating / acct.balance) * 100 : null,
    // 可用保证金 = 净值 − 已用保证金（MT5 的 Free Margin）。已用保证金未知时不硬算。
    // Free margin = equity − used margin; left blank while the used margin is unknown.
    free: equity != null && margin != null ? equity - margin : null,
    level: marginLevel(equity, margin),
    npos: positions.filter((p) => p.login === login).length,
    currency: acct?.accountCurrency || 'USD',
  }
}

/* ───────── 平仓记录：今日已平仓、本月净盈亏 / closed trades: today and this month ───────── */

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
const startOfMonth = (d: Date) => new Date(d.getFullYear(), d.getMonth(), 1).getTime()
// 往前翻页的上限：一个月几百笔以内都够；再多就只算到已经拿到的那些，并且标成不完整。
// Page cap when walking back; beyond it the month figure is marked incomplete rather than guessed.
const MAX_PAGES = 6

export interface ClosedSummary {
  today: number | null
  month: number | null
  // 本月逐笔累计（旧 → 新），画交易表现里那条曲线 / this month's running total, old → new
  curve: number[]
}

export function useClosedSummary(login: string | null): ClosedSummary {
  const { closedTradeTick, wsConnected } = useLive()
  const st = useClosedTrades(login, { enabled: !!login, tick: closedTradeTick, wsConnected })
  const [pages, setPages] = useState(0)
  const now = new Date()
  const monthStart = startOfMonth(now)
  const dayStart = startOfDay(now)
  const trades = st.trades
  const oldest = trades && trades.length ? Math.min(...trades.map((t) => (parseTime(t.closedAt)?.getTime() ?? Infinity))) : Infinity
  const covered = !!trades && (!st.hasMore || oldest < monthStart)

  // 本月还没拿全就往前翻一页 / fetch an older page until the month is covered
  useEffect(() => {
    if (!trades || covered || st.loadingMore || pages >= MAX_PAGES) return
    setPages((n) => n + 1)
    st.loadMore()
  }, [trades, covered, st, pages])
  useEffect(() => { setPages(0) }, [login])

  return useMemo(() => {
    if (!trades) return { today: null, month: null, curve: [] }
    const at = (t: ClosedTrade) => (parseTime(t.closedAt)?.getTime() ?? NaN)
    const inMonth = trades.filter((t) => at(t) >= monthStart).sort((a, b) => at(a) - at(b))
    let run = 0
    const curve = [0, ...inMonth.map((t) => (run += t.profit))]
    const dayCovered = !st.hasMore || oldest < dayStart
    return {
      today: dayCovered ? inMonth.filter((t) => at(t) >= dayStart).reduce((s, t) => s + t.profit, 0) : null,
      month: covered ? run : null,
      curve,
    }
  }, [trades, covered, monthStart, dayStart, oldest, st.hasMore])
}

/* ───────── 迷你走势 / sparklines ───────── */

// 一天 96 根 15 分钟线；batch 一次最多 8 个品种，算一次限流。每分钟刷新一次。
// One day of 15-minute bars; batch takes up to 8 symbols per call and counts as one hit.
export function useSparks(symbols: string[]): Record<string, number[]> {
  const [out, setOut] = useState<Record<string, number[]>>({})
  const key = symbols.join(',')
  usePollWhileVisible(
    (isCurrent) => {
      if (!symbols.length) return
      const groups: string[][] = []
      for (let i = 0; i < symbols.length; i += 8) groups.push(symbols.slice(i, i + 8))
      return Promise.all(groups.map((g) => chartApi.batch(g, '15', 96))).then((rs) => {
        if (!isCurrent()) return
        const next: Record<string, number[]> = {}
        for (const r of rs) for (const [sym, s] of Object.entries(r.series)) next[sym] = s.bars.map((b) => b.c)
        setOut(next)
      })
    },
    60_000,
    [key],
  )
  return out
}

/* ───────── 焦点品种的走势 / the focus symbol's series ───────── */

export type RangeKey = '1H' | '4H' | '1D' | '1W'
export const RANGES: Record<RangeKey, { interval: string; limit: number }> = {
  '1H': { interval: '1', limit: 60 },
  '4H': { interval: '5', limit: 48 },
  '1D': { interval: '15', limit: 96 },
  '1W': { interval: '60', limit: 120 },
}

export function useFocusSeries(symbol: string | null, range: RangeKey): Candle[] | null {
  const [bars, setBars] = useState<{ key: string; bars: Candle[] } | null>(null)
  const key = `${symbol}:${range}`
  const { interval, limit } = RANGES[range]
  usePollWhileVisible(
    (isCurrent) => {
      if (!symbol) return
      return chartApi.history(symbol, interval, limit).then((r) => { if (isCurrent()) setBars({ key, bars: r.bars }) })
    },
    30_000,
    [key],
  )
  return bars && bars.key === key ? bars.bars : null
}

/* ───────── 此刻胜率 / the current-hour win rate ───────── */

export interface HourRate { rate: number; n: number; grade: 'good' | 'mid' | 'bad' }

// 策略 × 品种在当前这个钟点（UTC 小时，和后端 hourly 的下标一致）的历史胜率；还没有判定过的信号时为 null。
// Historical win rate of strategy x symbol in the current UTC hour (the backend's hourly index).
export function hourRateOf(data: AdminStrategyWinRate | null, strategy: string | null | undefined, symbol: string, now = new Date()): HourRate | null {
  if (!data || strategy == null) return null
  const row = data.strategies.find((s) => s.strategy === strategy)?.symbols.find((s) => s.symbol === symbol)
  const h = row?.total.hourly?.[now.getUTCHours()]
  const n = h ? h.tp + h.sl : 0
  if (!h || n <= 0) return null
  const rate = h.tp / n
  const b = bandOf(rate)
  return { rate, n, grade: b === 'strong' ? 'good' : b === 'weak' ? 'bad' : 'mid' }
}
