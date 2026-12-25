// 已平仓交易明细的合并规则：按 MT5 历史「仓位」视图的口径——一个仓位一行。
//
// 后端存的是**平仓腿**（部分平仓一腿一条，各腿分摊手续费与隔夜利息），这里按
// (账号, 仓位号) 合成一行：手数与费用相加、开仓价取开仓腿、平仓价按手数加权、
// 平仓时间取最后一腿。2026-09-07 之前的旧记录只有净盈亏，没有开仓 / 费用明细，
// 对应字段为 null（界面显示"—"），等通道回扫补齐后自动出现。
//
// Grouping rules for closed trades, in MT5's "positions" layout: one row per
// position. The backend stores closing *legs* (one per partial close, fees
// allocated per leg); rows are assembled here by (login, position). Rows written
// before the detail columns existed carry nulls (shown as "—") until the
// channel's rescan fills them in.
import { roundLots } from '../../api/utils'
import type { ClosedTrade } from '../../api/types'

/** 一个仓位 = 同一账号同一仓位号下的全部平仓腿（最新在前）。
 *  One position = every closing leg sharing (login, positionTicket), newest first. */
export interface PositionRow {
  key: string
  legs: ClosedTrade[]
  symbol: string
  side: 'BUY' | 'SELL'
  positionTicket: number
  volume: number
  openTime: string | null
  openPrice: number | null
  sl: number | null
  tp: number | null
  closeTime: string | null
  closePrice: number | null
  gross: number | null
  commission: number | null
  swap: number | null
  net: number
  reason: string | null
  comment: string | null
  /** 有 MT5 完整字段（旧记录没有）/ detail columns present (legacy rows lack them) */
  detailed: boolean
}

/** 按各腿价格里最多的小数位数取整，避免加权均价出现 156.11700000000002 这种浮点尾巴。
 *  Round to the most decimals any leg's price carries, so the weighted average
 *  doesn't show float noise like 156.11700000000002. */
function roundLikePrices(value: number, legs: ClosedTrade[]): number {
  const decimals = legs.reduce((m, l) => {
    const s = l.closePrice == null ? '' : String(l.closePrice)
    const i = s.indexOf('.')
    return Math.max(m, i < 0 ? 0 : s.length - i - 1)
  }, 0)
  // 加权均价比单腿多一位就够（两腿 1.16125 / 1.16106 的均价 1.161155）
  // One extra decimal covers the average of two legs (1.16125 / 1.16106 → 1.161155)
  return Number(value.toFixed(Math.min(decimals + 1, 8)))
}

function sumOrNull(legs: ClosedTrade[], pick: (l: ClosedTrade) => number | null | undefined): number | null {
  let total = 0
  for (const l of legs) {
    const v = pick(l)
    if (v == null) return null
    total += v
  }
  return total
}

export function groupPositions(trades: ClosedTrade[]): PositionRow[] {
  // trades 已是最新在前；Map 按首次插入排序，所以仓位也按最后一腿的时间倒序
  // trades arrive newest first; Map keeps insertion order, so positions sort by their last leg
  const groups = new Map<string, ClosedTrade[]>()
  for (const t of trades) {
    const key = `${t.mt5Login}:${t.positionTicket}`
    const list = groups.get(key)
    if (list) list.push(t)
    else groups.set(key, [t])
  }
  const rows: PositionRow[] = []
  for (const [key, legs] of groups) {
    const volume = legs.reduce((s, l) => s + l.closeVolume, 0)
    const withOpen = legs.find((l) => l.openPrice != null)
    const withSl = legs.find((l) => l.sl != null)
    const withTp = legs.find((l) => l.tp != null)
    const openTimes = legs.map((l) => l.openTime).filter((x): x is string => !!x).sort()
    const closePrice = volume > 0 && legs.every((l) => l.closePrice != null)
      ? roundLikePrices(legs.reduce((s, l) => s + (l.closePrice ?? 0) * l.closeVolume, 0) / volume, legs)
      : legs[0].closePrice
    rows.push({
      key,
      legs,
      symbol: legs[0].symbol,
      side: legs[0].side,
      positionTicket: legs[0].positionTicket,
      // 合成手数走 roundLots（按千分之一取整，最多 3 位），不要自己写死两位：
      // api/utils 里明确写着"所有展示手数的地方都走 roundLots"，0.001 步长的券商上
      // 各腿相加的 0.125 会被这里的两位取整显示成 0.13。
      // Round through roundLots (to 0.001, max 3 decimals) rather than a
      // hard-coded 2: api/utils states every displayed lot size goes through it,
      // and on a 0.001-step broker the summed 0.125 rendered as 0.13.
      volume: roundLots(volume),
      openTime: openTimes[0] ?? null,
      openPrice: withOpen?.openPrice ?? null,
      sl: withSl?.sl ?? null,
      tp: withTp?.tp ?? null,
      closeTime: legs[0].closedAt,
      closePrice,
      gross: sumOrNull(legs, (l) => l.grossProfit),
      commission: sumOrNull(legs, (l) => l.commission),
      swap: sumOrNull(legs, (l) => l.swap),
      net: legs.reduce((s, l) => s + l.profit, 0),
      reason: legs[0].reason ?? null,
      comment: legs.find((l) => l.comment)?.comment ?? null,
      detailed: withOpen != null || legs.some((l) => l.grossProfit != null),
    })
  }
  return rows
}
