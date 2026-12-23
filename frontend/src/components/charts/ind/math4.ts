// 按周期分段、周期收盘时刻与倒计时（CRP 用；PVP-R 的计算在 pvp.ts）。纯函数。
// Splitting bars into periods, period close times and the countdown text (used by CRP; PVP-R's math is in pvp.ts). Pure functions.
import type { Candle } from '../../../api/types'
import { brokerBucketStart, brokerOffsetSec, isBrokerAnchored, parseInterval } from '../intervals'
import { brokerDay, brokerMonth, brokerWeek } from './periods'

// 图上 K 线按周期分段：[起, 止] 下标 / chart bars split into periods: [start, end] indices
export function periodRanges(bars: Candle[], key: (t: number) => number): [number, number][] {
  const out: [number, number][] = []
  let s = 0
  for (let i = 1; i <= bars.length; i++) {
    if (i === bars.length || key(bars[i].t) !== key(bars[s].t)) { out.push([s, i - 1]); s = i }
  }
  return out
}

// 大周期这一根什么时候收（下一根的开盘时间，UTC 秒）/ when the HTF bar holding t closes (the next one's open, UTC s)
export function periodEnd(code: string, t: number): number | null {
  const p = parseInterval(code)
  if (!p) return null
  const off = brokerOffsetSec(t)
  if (p.unit === 'min') {
    const len = p.n * 60
    if (isBrokerAnchored(p.n)) return brokerBucketStart(p.n, t) + len - off
    return Math.floor(t / len) * len + len
  }
  if (p.unit === 'D') return (Math.floor(brokerDay(t) / p.n) * p.n + p.n) * 86400 - off
  if (p.unit === 'W') return ((Math.floor(brokerWeek(t) / p.n) * p.n + p.n) * 7 - 3) * 86400 - off
  const m = Math.floor(brokerMonth(t) / p.n) * p.n + p.n
  return Date.UTC(Math.floor(m / 12), m % 12, 1) / 1000 - off
}

// 倒计时文字：'1d 02:03:04' / '02:03:04' / countdown text
export function countdownText(sec: number): string {
  const t = Math.max(0, Math.floor(sec))
  const d = Math.floor(t / 86400)
  const h = Math.floor((t % 86400) / 3600)
  const m = Math.floor((t % 3600) / 60)
  const s = t % 60
  const p2 = (x: number) => String(x).padStart(2, '0')
  return `${d > 0 ? `${d}d ` : ''}${p2(h)}:${p2(m)}:${p2(s)}`
}
