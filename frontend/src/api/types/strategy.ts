// 平台策略、自定义策略、回测 / platform and user strategies, backtests
import type { ConditionLogic, StrategyCondition, ConditionPayload } from '../../components/strategies/conditionTypes'
import type { SimulateTrade } from './trade'

// 平台策略介绍：管理员手工维护的内容，用户端只读展示。
//
// 刻意不含胜率、盈亏比等业绩数字：真实战绩的唯一来源是信号表的 result 判定
// （后端 services/signal_resolution.py），在这里手填数字会与之冲突。本结构只
// 描述策略的设计特征——适用行情、持仓时长、风险回报比设计值、所用指标。
//
// Platform strategy write-ups: admin-authored content, read-only for users.
//
// Deliberately carries no win-rate or profit-factor figures: the only source of
// real performance is the signals table's result adjudication (backend
// services/signal_resolution.py), and hand-entered numbers would contradict it.
// This describes design characteristics only — market regime, holding time,
// designed risk:reward, indicators used.
// 详细说明的一个内容块。分块而不是一段长文本：长文本在页面上挤成一团，而支持
// Markdown/HTML 又要引入解析器和注入面。四种已知类型让渲染不需要解析任何标记。
// text 的含义随 kind 变化：heading 小标题、paragraph 正文段落、list 要点列表
//（按换行切分每条）、image 图注（可空，图片本体在 imageUrl）。
// One block of the long description. Blocks rather than one blob: a blob reads as
// a wall of text, while Markdown/HTML would mean a parser and its injection
// surface. Four known types mean rendering parses no markup.
// `text` means: heading = subheading, paragraph = body, list = bullets (split on
// newlines), image = optional caption (the image itself is in imageUrl).
// 'rich'：2026-10-12 起的新内容，整篇说明一段受限 HTML（与公告同一个富文本框）；前四种是旧的分块。
// 'rich': new content since 2026-10-12, the whole write-up as restricted HTML (same
// rich-text box as announcements); the other four are the legacy block kinds.
export type PlatformStrategyBlockKind = 'heading' | 'paragraph' | 'list' | 'image' | 'rich'

export interface PlatformStrategyBlock {
  kind: PlatformStrategyBlockKind
  textZh: string
  textEn: string
  imageUrl: string
}

export interface PlatformStrategy {
  id: string
  order: number
  published: boolean
  nameZh: string
  nameEn: string
  summaryZh: string
  summaryEn: string
  // 结构化内容块，按顺序渲染 / structured blocks, rendered in order
  blocks: PlatformStrategyBlock[]
  // 第一版的单段纯文本，已被 blocks 取代。保留以免丢已录入内容：blocks 为空时
  // 详情页回落渲染它。新内容一律写 blocks。
  // First version's single blob, superseded by blocks. Kept so entered copy isn't
  // lost: the detail page falls back to it when blocks is empty. New content goes
  // into blocks.
  detailZh: string
  detailEn: string
  symbols: string[]
  indicators: string[]
  timeframes: string[]
  marketRegimeZh: string
  marketRegimeEn: string
  holdingTimeZh: string
  holdingTimeEn: string
  riskReward: string
  imageUrl: string
}

// 六条新手预设，与后端 presets.TEMPLATE_KEYS 一致。载入后条件完全可改，引擎侧
// 不认识 template，它只记录「这条策略当初从哪个预设起步」。
// The six beginner presets, matching the backend's presets.TEMPLATE_KEYS. The
// conditions are freely editable once loaded; the engine knows nothing about
// templates, which only record which preset a strategy started from.
export type StrategyTemplateKey =
  | 'ma_trend'
  | 'macd_cross'
  | 'rsi_reversal'
  | 'bollinger_breakout'
  | 'donchian_breakout'
  | 'macd_rsi_combo'

// 预设只给逻辑与条件，不含品种周期：那两项由用户在表单里选，前端补齐后才是一份
// 完整的 rules。
// A preset carries only logic and conditions, no symbol/interval: the user picks
// those in the form and the frontend fills them in to make a complete `rules`.
export type StrategyPresets = Record<
  StrategyTemplateKey,
  { logic: ConditionLogic; conditions: StrategyCondition[] }
>

// 止损方式：percent(按入场价百分比距离) / steps(点数) / atr(ATR 的倍数)
// 止盈方式：rr(止损距离的倍数) / percent / steps / atr
// SL: percent (distance as % of entry) / steps (points) / atr (multiple of ATR).
// TP: rr (multiple of the SL distance) / percent / steps / atr.
export type StopLossMethod = 'percent' | 'steps' | 'atr'
export type TakeProfitMethod = 'rr' | 'percent' | 'steps' | 'atr'

// 交易时段过滤：UTC+8 小时区间，左闭右开；startHour > endHour 表示跨零点
// Session filter: UTC+8 hour range, half-open; startHour > endHour spans midnight
export interface StrategySessionFilter {
  startHour: number
  endHour: number
}

// 用户自定义策略：一份条件配置 + 出场设定，盯一个 (品种, 周期) 持续评估。
// 一条策略只对应一个组合——想覆盖多个组合就建多条，各自独立的绩效与去重游标。
// template 仅记录"从哪个预设起步"，纯自定义策略为 null。
// rules 里也带着 symbol / interval，与外层两个字段始终相等（后端写入时保证）。
// A user strategy: one condition payload plus exit settings, evaluated on one
// (symbol, interval). One strategy means one pair — covering several means
// several strategies, each with its own performance and de-dup cursor.
// `template` only records which preset it started from and is null for a
// from-scratch strategy. `rules` carries symbol/interval too, always equal to
// the outer fields (the backend guarantees it on write).
export interface UserStrategy {
  id: string
  template: StrategyTemplateKey | null
  name: string | null
  rules: ConditionPayload
  symbol: string
  interval: string
  stopLossMethod: StopLossMethod
  stopLossValue: number
  takeProfitMethod: TakeProfitMethod
  takeProfitValue: number
  // 一次一单：开着仓时不再触发新信号，关闭则只要条件满足就触发
  // One trade at a time: no new signal while a position is open; off means
  // any bar meeting the condition fires regardless
  oneTradeAtATime: boolean
  // 超时平仓：持仓超过 N 根 K 线仍未触及 SL/TP 则按收盘价平掉，null = 不启用
  // Timeout exit: close at the bar's close after N bars without an SL/TP touch;
  // null disables it
  exitTimeoutBars: number | null
  sessionFilter: StrategySessionFilter | null
  dailySignalCap: number | null
  cooldownMinutes: number | null
  enabled: boolean
  createdAt: string
}

// 与 SimulateSummary 结构近似,但策略回测不存在"数据不完整的信号被跳过"这个
// 概念(没有 skipped 字段),故单独定义,不复用 SimulateSummary。
// Structurally similar to SimulateSummary, but a strategy backtest has no
// "incomplete signal, skipped" concept — no `skipped` field — so this is its
// own type rather than reusing SimulateSummary.
export interface StrategyBacktestSummary {
  finalEquity: number
  returnPct: number
  maxDrawdownPct: number
  maxLossStreak: number
  wins: number
  losses: number
  winRate: number | null
  avgRr: number | null
  busted: boolean
}

// 样本内 / 样本外各一套完整指标。切分固定 70/30，无开关。
// A full metric set for each of the in- and out-of-sample sections. The split is
// fixed at 70/30 with no toggle.
export interface StrategySampleSection {
  barsUsed: number
  summary: StrategyBacktestSummary
  trades: StrategyBacktestTrade[]
}

// 过拟合判定。insufficientSample 为 true 时不作判断（任一段不足 10 笔），
// 此时 flagged 恒为 false，界面应显示"样本不足，未评估"而不是"无风险"。
// Overfit verdict. With insufficientSample true no judgement is made (either
// section has fewer than 10 trades); flagged is then always false and the UI
// must read "not evaluated, insufficient sample" rather than "no risk".
export interface StrategyOverfitRisk {
  flagged: boolean
  reason: 'winRateDrop' | 'returnFlip' | null
  insufficientSample: boolean
}

// 某个 (品种, 周期) 的实际数据覆盖情况。回测执行之前就能拿到，用来告诉用户
// "已选 365 天，实际可用 47 天"，以及把未接入品种置灰。
// Actual data coverage for one (symbol, interval), available before a backtest
// runs: powers "365 days requested, 47 available" and greying out unfed symbols.
export interface StrategyCoverage {
  symbol: string
  interval: string
  bars: number
  earliestT: number | null
  latestT: number | null
  spanDays: number
  gapCount: number
  missingSeconds: number
  feedActive: boolean
}

export interface StrategyCoverageResponse {
  coverage: StrategyCoverage[]
  activeSymbols: string[]
}

// 策略回测的逐单明细：在 SimulateTrade 的字段基础上，多带入场/出场那根 K 线的
// epoch 秒与成交价，供图表精确定位标记，不用把 ISO 时间字符串再解析回时间戳。
// result 比 SimulateTrade 多一种 TIMEOUT（超时平仓，按当根收盘价出场）——平台
// 信号回放没有这个概念，所以只能在这里把该字段覆写宽一档，不能直接继承。
// A strategy-backtest trade: like SimulateTrade, plus the entry/exit bar's epoch
// seconds and fill price, so the chart can place markers precisely without
// re-parsing the ISO timestamps. `result` carries one more case than
// SimulateTrade — TIMEOUT (a timeout exit at that bar's close) — a notion the
// platform-signal replay doesn't have, so the field is widened here by override
// rather than inherited as-is.
export interface StrategyBacktestTrade extends Omit<SimulateTrade, 'result'> {
  result: 'HIT_TP' | 'HIT_SL' | 'TIMEOUT'
  entryTime: number
  exitTime: number
  entryPrice: number
  exitPrice: number
}

// 到数据末尾都没摸到止损/止盈的仓位——不计入 trades/summary,但通过这个
// 字段明确告诉前端"不是没有信号,是这些还开着",避免用户看到一份没有任何
// 解释的"0 笔交易"。一次一单模式下最多只有 1 条(一碰到未解决就不再继续
// 扫描);关掉一次一单时,同一时间可以有多笔各自独立"还开着",全部列出。
// entryTime 是那根入场 K 线的 epoch 秒。
// Positions (if any) that never hit SL/TP before the data ran out —
// excluded from trades/summary, but surfaced here so the frontend can
// explain "not zero signals, just still open" instead of showing an
// unexplained 0-trades result. Under one-trade-at-a-time there's at most
// one (scanning stops entirely on the first unresolved signal); with it
// off, several independent positions can be open at once, all listed here.
// entryTime is the entry bar's epoch seconds.
export interface StrategyBacktestOpenPosition {
  side: 'BUY' | 'SELL'
  entryPrice: number
  stopLoss: number
  takeProfit: number
  entryTime: number
}

// 响应不再有 bars 与 params / barsAvailable：蜡烛图数据改由既有的 chartApi
// 拉取，barsUsed + coverage 取代 barsAvailable。insufficientData 为 true 时
// 后端只回 barsUsed / requestedDays / coverage / cached 四项，其余字段缺席，
// 消费方必须先判这一项再读 summary。
// No more bars / params / barsAvailable: candles come from the existing chartApi,
// and barsUsed + coverage replace barsAvailable. When insufficientData is true
// the backend returns only barsUsed / requestedDays / coverage / cached, so
// consumers must check that flag before reading summary.
export interface StrategyBacktestResult {
  summary: StrategyBacktestSummary
  points: Array<{ t: string | null; equity: number }>
  trades: StrategyBacktestTrade[]
  openPositions: StrategyBacktestOpenPosition[]
  inSample: StrategySampleSection
  outOfSample: StrategySampleSection
  overfitRisk: StrategyOverfitRisk
  // 本次回测扣除的总成本，以及不含成本的对照结果——并列展示才能让成本可见。
  // Total cost deducted, plus the cost-free comparison: showing both is what
  // makes the cost visible.
  totalCost: number
  withoutCosts: { summary: StrategyBacktestSummary; trades: StrategyBacktestTrade[] }
  barsUsed: number
  requestedDays: number
  coverage: StrategyCoverage
  insufficientData: boolean
  cached: boolean
}

// 策略触发的个人信号：只有策略主人自己能看到 / a strategy-fired personal
// signal, visible only to its owner
export interface StrategySignal {
  id: string
  strategyId: string
  symbol: string
  interval: string | null
  side: 'BUY' | 'SELL'
  entry: number
  stopLoss: number
  takeProfit: number
  // PENDING / HIT_TP / HIT_SL / TIMEOUT / STALE。TIMEOUT 是真实出场（计入绩效），
  // STALE 是数据源中断的兜底（不计入）。
  // PENDING / HIT_TP / HIT_SL / TIMEOUT / STALE. TIMEOUT is a real exit (counts
  // toward performance); STALE is the feed-outage fallback (does not).
  result: 'PENDING' | 'HIT_TP' | 'HIT_SL' | 'TIMEOUT' | 'STALE'
  barsHeld: number
  resolvedAt: string | null
  createdAt: string
}

// 实盘绩效。insufficientSample 为 true 时 winRate / avgRr 为 null，界面显示
// "样本不足"——不足 10 笔的百分比会误导。
// Live performance. With insufficientSample true, winRate/avgRr are null and the
// UI shows "insufficient sample": a percentage over fewer than 10 trades misleads.
export interface StrategyPerformance {
  strategyId: string
  resolved: number
  wins: number
  losses: number
  timeouts: number
  pending: number
  winRate: number | null
  avgRr: number | null
  maxLossStreak: number
  // maxLossStreak 的回看范围（笔已判定信号）。连亏是顺序相关指标，无法聚合，
  // 不限窗口就得扫该策略的全部历史。UI 必须把这个范围标出来，否则用户会把
  // 一个有范围的数字读成"全历史最长连亏"。
  // The look-back for maxLossStreak, in resolved signals. A losing run is
  // order-dependent and can't be aggregated, so without a window it would scan
  // the strategy's entire history. The UI must state the range, or users will
  // read a bounded number as an all-time figure.
  streakWindow: number
  insufficientSample: boolean
  sampleThreshold: number
}

// 手动策略（2026-12-21）/ manual strategies
export interface ManualStrategy {
  id: string
  name: string
  color: string
  rules: string
  archived: boolean
  archivedAt: string | null
  createdAt: string | null
}
export interface ManualStrategyTag { login: string; ticket: number; strategyId: string }
export interface ManualStrategyList {
  items: ManualStrategy[]
  tags: ManualStrategyTag[]
  /** 近 120 天跟信号 / 自动策略下的单；其余平仓都算手动单 / signal & automated-strategy tickets; the rest are manual */
  auto?: { login: string; ticket: number }[]
  limit: number
  colors: string[]
}
