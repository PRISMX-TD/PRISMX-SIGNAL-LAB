// 信号、订单、成交、账户、报价、持仓 / signals, orders, closed trades, accounts, quotes, positions

// 免费试用当前状态（用户端）/ current free-trial status (user-facing)
export interface TrialStatus {
  enabled: boolean
  days: number
  eligible: boolean
  usedAt: string | null
  // 有资格但邮箱还没验证：领取按钮换成验证引导 / eligible but unverified
  needsEmailVerification?: boolean
}

// 信号客观胜负：与 status（能否下单）完全独立的第二条状态线，见后端
// signal_resolution.py。PENDING = 还没判出；STALE = 追踪中断太久，不计入胜率。
// Objective win/loss for the signal: a second status axis, independent of
// `status` (whether it can still be traded) — see the backend's
// signal_resolution.py. PENDING = not yet resolved; STALE = tracking was
// interrupted for too long, excluded from the win rate.
export type SignalResult = 'PENDING' | 'HIT_TP' | 'HIT_SL' | 'STALE'

export interface Signal {
  id: string
  symbol: string
  side: 'BUY' | 'SELL'
  entry: number | null
  stopLoss: number | null
  takeProfit: number | null
  indicator: string | null
  status: 'ACTIVE' | 'EXPIRED'
  createdAt: string
  expireAt: string | null
  result: SignalResult
  resolvedAt: string | null
  // 游客预览里的活跃信号：价位由服务端整个抹掉（entry/stopLoss/takeProfit 为 null），
  // 只留盈亏比与风险｜回报尺的比例——这两个数不泄露任何价位。登录后的信号永远没有这个字段。
  // Active signals in the guest preview: prices are stripped server-side (entry/stopLoss/
  // takeProfit are null), leaving only the R:R and the risk|reward split, which reveal no
  // price level. Signals for signed-in users never carry this field.
  locked?: SignalLock
}

export interface SignalLock {
  rr: number | null
  riskFrac: number | null
}

// 历史信号回放（模拟器）：用已判定的真实信号回放净值曲线。数据源是全局信号表，
// 不含任何用户私有数据。**当前仅管理员可访问**（后端 require_admin），功能先内部
// 试用；对外开放时只需放开后端依赖与前端入口判断。
// Historical signal replay (simulator): an equity curve from real, resolved
// signals. Sourced from the global signals table — no user-private data.
// **Admin-only for now** (backend require_admin) while the feature is trialed
// internally; releasing it means loosening the backend dep + the entry checks.
export interface SimulateTrade {
  id: string
  symbol: string
  side: 'BUY' | 'SELL'
  createdAt: string | null
  resolvedAt: string | null
  result: 'HIT_TP' | 'HIT_SL'
  rr: number
  pnlPct: number
  equityAfter: number
}

export interface SimulateSummary {
  finalEquity: number
  returnPct: number
  maxDrawdownPct: number
  maxLossStreak: number
  wins: number
  losses: number
  winRate: number | null
  avgRr: number | null
  // 数据不完整、未参与回放的信号数（如实展示，不静默丢弃）
  // signals skipped as incomplete (disclosed, never silently dropped)
  skipped: number
  // 净值在回放中途归零，其后信号不再累计 / equity wiped out mid-replay
  busted: boolean
}

export interface SimulateResult {
  params: { days: number; risk: number; capital: number; mode: 'compound' | 'flat' }
  summary: SimulateSummary
  points: Array<{ t: string | null; equity: number }>
  trades: SimulateTrade[]
}

// 个人跟单胜率：基于真实平仓明细，只有自己能看到自己的
// Personal win rate: based on real closed trades, visible only to the user themself
// 某品种现在能不能下单（GET /orders/market-status）。source：gateway = 按 MT5 品种
// 配置判；calendar = 网关不可达时的固定周末日历。nextOpenAt 休市时才有。
// Whether a symbol trades now. source: gateway = MT5's own sessions; calendar = the
// weekend fallback. nextOpenAt only while closed.
// stale = 时段是开的，但报价停了 15 分钟以上（节假日）：只停开仓，平仓照常。
// stale = in session but the price stopped for 15+ minutes (holiday): no new orders, closes still work.
export interface MarketStatus {
  symbol: string
  open: boolean
  source: 'gateway' | 'calendar' | 'stale'
  nextOpenAt: string | null
}

export interface PersonalWinRate {
  wins: number
  losses: number
  totalResolved: number
  winRate: number | null
  openPositions: number
  bySymbol: { symbol: string; count: number }[]
  // 统计回看窗口（天）。这些数字只覆盖最近这么多天，不是全历史——后端给订单
  // 查询加了时间上界，否则它会随用户交易时长无界增长（口径见后端
  // trade_performance.WINDOW_DAYS）。必须展示出来：一个有范围的数字被当成全
  // 历史战绩来读，就是在误导用户。
  // Look-back window in days. These figures cover only the last N days, not all
  // history — the backend bounds the order query, which would otherwise grow
  // without limit as a user keeps trading (see trade_performance.WINDOW_DAYS).
  // It has to be shown: a bounded number read as an all-time record misleads.
  windowDays: number
}

// 真实平仓成交明细（逐笔），个人跟单胜率同一份数据源，只有自己能看到自己的
// A single real closed-trade leg; same data source as the personal win rate,
// visible only to the user themself.
export interface ClosedTrade {
  id: string
  mt5Login: string
  symbol: string
  side: 'BUY' | 'SELL'
  closeVolume: number
  closePrice: number | null
  profit: number
  positionTicket: number
  dealTicket: number
  closedAt: string | null
  // MT5 历史「仓位」视图的其余字段（2026-09-07 起）。旧记录为 null，通道回扫后补上。
  // 手续费 / 隔夜利息 / 毛盈亏是这条平仓腿分摊到的份额，profit（净）= 三者之和。
  // The rest of MT5's positions view; null on legacy rows until rescanned.
  // Fees / gross are this leg's allocated share; profit (net) is their sum.
  openTime?: string | null
  openPrice?: number | null
  grossProfit?: number | null
  commission?: number | null
  swap?: number | null
  sl?: number | null
  tp?: number | null
  reason?: string | null
  comment?: string | null
}

// PLACED 只属于挂单：单已经挂在券商那边、还没成交，而且本来也不该成交。
// 它是终态，不能与 FILLED 混用——挂单可能永远不触发，当成成交会把一笔不存在的
// 交易记进胜率、勋章与竞赛。
// PLACED belongs to pending orders only: resting at the broker, unfilled, and not
// meant to fill. It is terminal and distinct from FILLED — a pending order may never
// trigger, and treating it as a fill records a trade that never happened.
export type OrderStatus = 'PENDING' | 'PLACED' | 'FILLED' | 'REJECTED' | 'FAILED' | 'CANCELLED'
// PENDING = 下一张挂单；CANCEL_PENDING = 撤一张挂单（撤的是券商那边真实的挂单，
// 与 POST /orders/{id}/cancel 撤平台指令行不是一回事）。
// PENDING places an MT5 pending order, CANCEL_PENDING removes one at the broker —
// distinct from cancelling a platform command row.
export type OrderAction = 'ORDER' | 'CLOSE' | 'MODIFY' | 'PENDING' | 'MODIFY_PENDING' | 'CANCEL_PENDING'
// 挂单类型。方向已经编在名字里，所以 side 与它必须一致（后端由 side × orderType 拼出）。
// The MT5 pending type; its direction is part of the name and always agrees with side.
export type PendingType = 'BUY_LIMIT' | 'SELL_LIMIT' | 'BUY_STOP' | 'SELL_STOP'
// 下单方式：市价立刻成交，限价/止损挂在指定价位等触发。
// How to enter: market fills now; limit/stop rest at a price until triggered.
export type OrderEntryType = 'MARKET' | 'LIMIT' | 'STOP'

export interface Order {
  id: string
  clientOrderId: string
  signalId: string | null
  action?: OrderAction
  symbol: string
  side: 'BUY' | 'SELL'
  volume: number
  ticket?: number | null
  mt5Login?: string | null
  status: OrderStatus
  mt5Ticket: number | null
  filledPrice: number | null
  // 挂单的触发价（action='PENDING' 才有）。与 filledPrice 并存且通常不等：
  // 一个是"挂在哪"，一个是"成交在哪"。
  // A pending order's trigger price; coexists with filledPrice and usually differs.
  price?: number | null
  pendingType?: PendingType | null
  // 反向信号单：方向与信号相反、止盈止损对调（下单弹窗里选了「反向信号」）。
  // Reverse-signal order: opposite side to the signal, TP/SL swapped.
  reverse?: boolean
  message: string | null
  createdAt: string
  updatedAt: string
}

// 一键平仓的受理回执。注意是「已受理」不是「已成交」：网关账号的执行在后端
// 后台跑（单笔最坏 65 秒），桥接账号的由桥接轮询取走，结果统一沿 ORDER_UPDATE /
// POSITIONS 推送回来——所以这里没有成交价，也不该等它。
// Acceptance receipt for close-all, not a fill report: execution happens off the
// request on the backend and results arrive over the existing pushes.
export interface CloseAllResult {
  batchId: string
  // 范围内看到的持仓数 / positions seen in scope
  requested: number
  // 本次新排下去的平仓指令数 / close commands queued by this call
  queued: number
  // 已有平仓指令在途、本次跳过的仓位数 / positions already being closed
  skipped: number
  orders: Order[]
}

export interface MT5Account {
  login: string
  server?: string | null
  source?: string | null
  accountName?: string | null
  accountCurrency?: string | null
  balance?: number | null
  equity?: number | null
  // 已用保证金（账户货币）。保证金比例 = equity / margin（MT5 终端里的「预付款
  // 比例」），算法见 marginLevel()。null/undefined = 还没刷新过或桥接版本太旧没
  // 上报，0 = 券商说的空仓——两者都没有比例可言，但不要把前者当成后者。
  // Margin in use. Margin level = equity / margin (MT5's "margin level"), see
  // marginLevel(). null = never refreshed or bridge too old; 0 = flat per the
  // broker. Neither has a ratio, but don't conflate the two.
  margin?: number | null
  leverage?: number | null
  company?: string | null
  symbolSuffix?: string | null
  online: boolean
  lastHeartbeat?: string | null
  // 直连绑定已失效，需要用户重新输一次 MT5 主密码。与 online 分开：离线是
  // "等一会儿"，失效是"你不动手它永远不会好"，显示成同一个灰徽标会让用户一直等。
  // Revoked direct-connect binding needing the MT5 main password re-entered.
  // Separate from `online`: offline means wait, this means act.
  needsReverify?: boolean
  revokedReason?: string | null
  // 账户类型：0=模拟，1=竞赛，2=实盘，null/undefined=尚未判定。消费方须把
  // 未知当"非实盘"处理，不能默认放行（例如比赛报名选择器）。
  // Account trade mode: 0=demo, 1=contest, 2=real, null/undefined=not yet
  // determined. Consumers must treat unknown as "not real", never
  // default-allow (e.g. the competition registration picker).
  tradeMode?: number | null
  // 这个账号所在券商组已知做不了的品种（券商基础名，如 BTCUSD），后端从网关的「组没有
  // 开通」拒单里学来。下单票据此提前说明并禁用下单，见 accountLacksSymbol。
  // Symbols the account's broker group is known not to offer (broker base names), learned
  // by the backend from gateway rejections; tickets warn and disable up front.
  blockedSymbols?: string[]
}

export interface Quote {
  symbol: string
  bid: number
  ask: number
  digits?: number
  time?: string
  // 休市兜底：EA 在市场关闭读不到实时报价时退回最后成交价继续推送，
  // true 表示这不是实时跳动的价格。仅全站统一展示报价（EA 推送）携带。
  // Closed-market fallback: true means this is the EA's last-known trade
  // price re-sent while the market is closed, not a live-moving quote.
  // Present only on the site-wide display feed (EA-pushed).
  closed?: boolean
  // 券商对该品种的真实合约规格（桥接 v1.3.23 起随按账户报价上报）：每手标的数量、
  // 最小变动价位及其亏损方向的盈亏（账户货币）。下单表单优先用它算风险金额与
  // 按风险%建议手数；旧版桥接 / 网关账户 / EA 全站报价没有这三项，退回估算表。
  // The broker's real contract spec (bridge >= 1.3.23, per-account quotes only):
  // units per lot, tick size and loss-side tick value in the deposit currency.
  // The order form prefers these for risk math; absent → table fallback.
  contractSize?: number
  tickSize?: number
  tickValue?: number
  // 上报该报价的 MT5 账号 login：仅按账户区分的报价（下单确认页用）携带此字段，
  // 全站统一展示报价（EA 推送）没有 / present only on per-account quotes (order
  // confirmation); absent on the site-wide display feed (EA-pushed).
  login?: string
}

// 一根 K 线（自建中央 MT5 喂价源）：t=epoch 秒(UTC)，o/h/l/c=开高低收，
// v=成交量（EA 上报的 MT5 tick_volume，即该 bar 内报价跳动次数；现货外汇/CFD
// 无交易所真实成交量，这是唯一可用的量能代理）。后端 FeedBar 默认 0，故永远有值。
// One candle (self-hosted central MT5 feed): t=epoch seconds (UTC), o/h/l/c=OHLC,
// v=volume (MT5 tick_volume reported by the EA — the number of price changes
// within the bar; spot FX/CFDs have no exchange volume, so this is the only
// available volume proxy). The backend's FeedBar defaults it to 0, so it's
// always present.
export interface Candle {
  t: number
  o: number
  h: number
  l: number
  c: number
  v: number
}

// 单周期趋势方向：多 / 空 / 震荡(或无数据) / per-timeframe trend direction
export type TrendDir = 'UP' | 'DOWN' | 'FLAT'

// 一个品种的多周期趋势快照：tf 名(如 "H1") -> 方向 / multi-timeframe trend snapshot for one symbol
export interface Trend {
  symbol: string
  // 各周期趋势，键为周期名(M5/M15/H1/H4)，值为方向 / per-timeframe map, key is tf name
  timeframes: Record<string, TrendDir>
  // 最近更新时间(ISO) / last update time
  updatedAt?: string
}

// 社区多空情绪（单品种）：后端定时抓取 + 缓存，见 GET /api/sentiment
// Community long/short sentiment (one symbol): fetched & cached by the
// backend on a timer, see GET /api/sentiment
export interface SentimentRatio {
  longPct: number
  shortPct: number
}

export interface Position {
  ticket?: number
  symbol: string
  side: 'BUY' | 'SELL'
  volume: number
  profit: number
  entryPrice?: number
  currentPrice?: number
  stopLoss?: number
  takeProfit?: number
  login?: string | null
  // false = 用户在 MT5 里自己开的仓（不计入榜单 / 比赛成绩）；缺省当平台单
  platform?: boolean
  // true = 网关到券商的查询连接断了，这行是交易连接里的本地副本：仓位是真的，浮盈 / 现价
  // 可能不是最新的。正常时没有这个字段。
  // true = the gateway's query link to the broker is down and this row is the trading link's
  // local copy: the position is real, profit / current price may lag. Absent normally.
  stale?: boolean
  // 持仓累计的隔夜利息（MT5 Storage），profit 不含它。旧网关 / 桥接不带这个字段。
  // Swap accrued on the open position (MT5 Storage); profit excludes it. Absent from older gateways.
  swap?: number
}

// 券商服务器上真实挂着的一张挂单（PENDING_ORDERS 推送，两条通道同一形状）。
// 字段名与 Position 刻意保持一致，两张表的行能共用同一批读法：区别只在
// `price` 是**触发价**而不是入场价，而且没有 profit / currentPrice——挂单还没有仓位。
// One pending order resting at the broker (PENDING_ORDERS push, same shape from both
// channels). Field names deliberately mirror Position so both tables read alike; the
// difference is that `price` is the *trigger* price and there is no profit or current
// price, because no position exists yet.
export interface PendingOrder {
  ticket: number
  symbol: string
  type: PendingType
  side: 'BUY' | 'SELL'
  volume: number
  price: number
  stopLoss?: number
  takeProfit?: number
  login?: string | null
}

// 随 POSITIONS 一起下发的账号实时资金：按 login 汇总的持仓浮动盈亏。
// 前端用它加上余额算实时净值，不必等 5 秒一次的账号列表轮询。
// Live per-account funds shipped with POSITIONS: floating P/L summed per login.
// The frontend adds balance to get live equity without waiting on the 5s poll.
export interface AccountFunds {
  login: string
  profit: number
}

export interface WSMessage {
  type: 'AUTH_OK' | 'AUTH_FAIL' | 'SIGNAL_NEW' | 'SIGNAL_EXPIRED' | 'ORDER_UPDATE' | 'POSITIONS' | 'ACCOUNTS_STATUS' | 'ACCOUNT_FUNDS' | 'QUOTES' | 'GLOBAL_QUOTES' | 'TREND_UPDATE' | 'PREFS_UPDATE' | 'CHART_DRAWINGS_UPDATE' | 'CHART_LAYOUTS_UPDATE' | 'CHART_ALERTS_UPDATE' | 'CHART_ALERT_FIRED' | 'STRATEGY_SIGNAL' | 'CLOSED_TRADE_NEW' | 'PENDING_ORDERS' | 'ANNOUNCEMENT_NEW' | 'NOTIFICATION_NEW' | 'PUSH_FALLBACK' | 'PONG' | 'POSITIONS_STATUS' | 'ECON_UPDATE'
  data?: unknown
  // 仅 POSITIONS 携带 / only present on POSITIONS
  funds?: AccountFunds[]
  // 仅 POSITIONS_STATUS 携带：unavailable = 持仓暂时读不到，ok = 恢复了
  // Only on POSITIONS_STATUS: unavailable = positions can't be read right now, ok = recovered
  state?: 'unavailable' | 'ok'
  reason?: string
  userId?: string
}
