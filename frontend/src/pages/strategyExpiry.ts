import { parseTime } from '../api/utils'
import { SIGNAL_TTL_MS } from '../components/strategies/StrategySignalList'

/** 离下一条策略信号到期还有多少毫秒；都到期了是 null / ms until the next strategy signal expires, null when all have */
export function nextExpiryIn(createdAts: (string | null | undefined)[], now: number): number | null {
  let best: number | null = null
  for (const iso of createdAts) {
    const born = parseTime(iso)?.getTime() ?? NaN
    const left = born + SIGNAL_TTL_MS - now
    if (left > 0 && (best == null || left < best)) best = left
  }
  return best
}
