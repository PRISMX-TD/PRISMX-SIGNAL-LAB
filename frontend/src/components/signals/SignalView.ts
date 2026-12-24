// 信号面板共享常量与纯函数 / shared constants & pure helpers for the signals panel
import type { Signal, StrategySignal } from '../../api/types'
import { calcCountdown, parseTime } from '../../api/utils'
import { EMPTY } from '../../utils/format'

// 个人策略信号在 UI 上混进普通信号流展示（同样的卡片、同样按时间排位），
// 不再单独开一块区域；strategySignal 标记只用于下单时选择提交路径（不带
// signalId，避免污染平台胜率统计）和排除出「市场概览」这类全平台口径的
// 聚合统计，卡片渲染本身完全一视同仁。
// Personal strategy signals are folded into the normal signal stream for
// display (same card, same chronological ranking) instead of a separate
// section. The strategySignal flag exists only to pick the right order
// submit path (no signalId, so it never pollutes the platform win-rate
// stats) and to exclude it from platform-wide aggregates like Market
// Overview — the card itself renders identically either way.
export interface DisplaySignal extends Signal {
  strategySignal?: true
}

export function strategySignalToDisplay(sig: StrategySignal, myStrategyLabel: string): DisplaySignal {
  // 倒计时/过期跟平台信号同一套机制(effectiveStatus + calcCountdown),
  // 所以给一个真实的 expireAt(创建时间 + 与平台一致的存活时长),而不是
  // null——null 会让倒计时永远显示"-"、到期也不会自然消失。
  // Countdown/expiry uses the same mechanism as platform signals
  // (effectiveStatus + calcCountdown), so give it a real expireAt (created
  // time + the same lifespan as platform signals) instead of null — null
  // would leave the countdown stuck at "-" and it would never naturally
  // expire out of the list.
  // createdAt 是后端裸时间戳(无时区后缀),必须走 parseTime()按 UTC 解释,
  // 不能直接 new Date(...)——那会按浏览器本地时区解释,在非 UTC 时区下
  // 算出的 expireAt 会整体偏移,可能刚生成就被判定"已过期"。
  // createdAt is a bare backend timestamp (no timezone suffix) and must go
  // through parseTime() to be interpreted as UTC — a raw new Date(...)
  // would parse it in the browser's local timezone, skewing the computed
  // expireAt in any non-UTC zone and potentially marking a signal expired
  // the instant it's created.
  const created = parseTime(sig.createdAt)?.getTime() ?? Date.now()
  const expireAt = new Date(created + SIGNAL_LIFESPAN_MS).toISOString()
  return {
    id: sig.id,
    symbol: sig.symbol,
    side: sig.side,
    entry: sig.entry,
    stopLoss: sig.stopLoss,
    takeProfit: sig.takeProfit,
    indicator: myStrategyLabel,
    status: 'ACTIVE',
    createdAt: sig.createdAt,
    expireAt,
    result: 'PENDING',
    resolvedAt: null,
    strategySignal: true,
  }
}

// 信号总有效时长，与后端 expire_at = created_at + 10min 一致 / lifespan matches backend
export const SIGNAL_LIFESPAN_MS = 10 * 60 * 1000
// 剩余低于此值视为"即将到期" / below this is considered "expiring soon"
export const EXPIRING_THRESHOLD_MS = 2 * 60 * 1000
// 新信号高亮持续时间 / how long a new signal stays highlighted
export const NEW_HIGHLIGHT_MS = 6000

// focus 视图的关注品种不再是这里的写死常量——已改成运行时从 useLive()
// .activeSymbols 读取（EA 实际在推什么就是什么），逻辑与比特币排除规则见
// hooks.ts 的 useFocusEntries/HERO_EXCLUDED。
// The focus view's watchlist is no longer a constant here — it now comes
// from useLive().activeSymbols at runtime (whatever the EA is actually
// pushing). See hooks.ts's useFocusEntries/HERO_EXCLUDED for the logic and
// the Bitcoin exclusion rationale.

// 品种在 focus 视图下的状态：观望 / 做多 / 做空 / per-symbol state in the focus view
export type FocusState = 'WATCH' | 'LONG' | 'SHORT'

// 单个关注品种在 focus 视图中的派生数据 / derived per-symbol data for the focus view
export interface FocusEntry {
  symbol: string
  state: FocusState
  signal: Signal | null
}

// 信号的有效状态（结合实时倒计时）/ effective status combining live countdown
export type EffStatus = 'ACTIVE' | 'EXPIRING' | 'EXPIRED'
export function effectiveStatus(signal: Signal, now: number): EffStatus {
  if (signal.status === 'EXPIRED') return 'EXPIRED'
  const cd = calcCountdown(signal.expireAt, SIGNAL_LIFESPAN_MS, now)
  if (cd?.expired) return 'EXPIRED'
  if (cd && cd.remainMs <= EXPIRING_THRESHOLD_MS) return 'EXPIRING'
  return 'ACTIVE'
}

// ── 牌面上的价格与时间写法（信号板、仪表盘可执行信号卡、其他活跃信号行共用）──
// Price and time formatting shared by every signal ticket.

// 三个价位按同一位数显示。后端给的是浮点数，1.35100 会以 1.351 到达，与旁边的
// 1.35386 并排就是「一个五位一个三位」——同一张牌上的三个价位必须对齐到同一
// 精度。位数取三者中最长的一个（上限 5），数值本身不变。
// All three prices on a ticket share one precision: the longest fractional
// length among them (capped at 5); the values are untouched.
// 边界（2026-09-19 审计 T-54）：这是**只给信号牌面对齐用**的推导位数，不是价格精度
// 的真源。资金路径（图表报价条 / 下单票 / 持仓面板 / 拖动改单）已统一到券商上报的
// Quote.digits，见 components/charts/chartConfig.ts 的 priceDigits()。信号牌上没有
// 报价在手，且要解决的是"同一张牌上三个价位位数不一"这个纯排版问题，所以保留这份
// 推导——但不要把它当精度用去算点差、点数或任何要发给 MT5 的价格。
// Boundary (audit T-54): this derives digits purely to align the three prices on a
// signal ticket; it is NOT the source of truth for price precision. The money path
// is unified on the broker-reported Quote.digits (see chartConfig.priceDigits()).
// Never use this to compute spreads, point distances or anything sent to MT5.
function decimalsOf(v: number | null): number {
  if (v == null || !Number.isFinite(v)) return 0
  const frac = String(v).split('.')[1]
  return frac ? Math.min(frac.length, 5) : 0
}
export function priceDecimals(entry: number | null, sl: number | null, tp: number | null): number {
  return Math.max(decimalsOf(entry), decimalsOf(sl), decimalsOf(tp))
}
// 牌上的发出时间只到时分秒。fmtTime 的完整写法「08/09, 14:33:48 UTC+8」有 21 个
// 字符，和策略名并排放不下。这块牌只活 10 分钟，日期与时区后缀在这里是冗余；
// 订单回执页仍用完整写法。时区按全站约定取上海时间，只是不再写出来。
// Clock-only issue time: fmtTime's 21-character form does not share a line with
// the strategy name, and a ten-minute ticket needs no date or zone suffix.
export function fmtIssueClock(iso: string | null | undefined): string {
  const d = parseTime(iso)
  if (!d || Number.isNaN(d.getTime())) return EMPTY
  return d.toLocaleTimeString('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

// 多周期趋势要展示的固定周期顺序 / fixed order of timeframes shown in the trend widget
export const TREND_TFS = ['M1', 'M5', 'M15', 'M30', 'H1', 'H4'] as const
