// 信号的策略筛选键（2.0 信号页的 sig2/useSignalFilters 用）。
// Strategy filter keys for signals (used by sig2/useSignalFilters on the 2.0 signals page).
import type { Signal } from '../../api/types'
import type { DisplaySignal } from './SignalView'

// 策略筛选的键：平台信号用策略名（indicator），个人策略信号统一归到「我的策略」一项
// （它们的 indicator 只是一个显示用的徽标文案，随语言变，不能当键）。
// Strategy filter key: platform signals use the strategy name (indicator); personal
// strategy signals all fold into one "my strategies" entry (their indicator is just a
// localized badge, unusable as a key).
export const MY_STRATEGY_KEY = '__mine__'
const NO_STRATEGY_KEY = '__none__'
export function strategyKeyOf(sig: Signal): string {
  if ((sig as DisplaySignal).strategySignal) return MY_STRATEGY_KEY
  return sig.indicator || NO_STRATEGY_KEY
}
