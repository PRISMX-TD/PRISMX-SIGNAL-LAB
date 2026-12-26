// 和「行情交易」有关：信号、报价、图表、财经数据、首屏聚合、下单、策略（放一起的原因同 account.ts）
// Market and trading: signals, quotes, charts, economic data, first-load bundle, orders, strategies (one file for the same reason as account.ts)
import type { EconGroup } from '../econTypes'
import type { Signal, PlatformStrategy, AdminStrategyWinRate, SimulateResult, Trend, Quote, MT5Account, BrokerLock, Candle, ChartDrawingsOut, ChartDrawingsSaved, ChartAlert, ChartAlertIn, ChartAlertLogItem, ChartRangeOut, ChartBatchOut, ChartSessions, ChartSymbolSpec, ChartDayRef, ChartLayout, ProIndicatorsIn, ProIndResult, Order, OrderEntryType, CloseAllResult, PersonalWinRate, ClosedTrade, MarketStatus, StrategyPresets, UserStrategy, StrategyCoverageResponse, StrategyTemplateKey, StopLossMethod, TakeProfitMethod, StrategySessionFilter, StrategyBacktestResult, StrategyPerformance, StrategySignal, FundamentalsData, SentimentRatio, ManualStrategyList, ManualStrategy } from '../types'
import type { UsageCatalog, ConditionPayload } from '../../components/strategies/conditionTypes'
import { recordServerTime } from '../../utils/serverClock'
import { beginPrefetch } from '../prefetch'
import { countHistory, pacedHistory } from '../historyPace'
import { request, getToken, TRADE_TIMEOUT_MS } from './http'

// 信号 / Signals
export const signalApi = {
  list: () => request<{ signals: Signal[] }>('/signals'),
  // 平台策略介绍（只读，只返回已发布条目）；编辑走 adminApi.updatePlatformStrategies
  // Platform strategy write-ups (read-only, published entries only); editing
  // goes through adminApi.updatePlatformStrategies
  platformStrategies: () => request<{ items: PlatformStrategy[] }>('/signals/platform-strategies'),
  // 已公开策略的分时段/分品种/分钟点胜率。窗口固定 30 天（后端 ANALYSIS_DAYS），
  // 只统计管理员公开名单里的策略；名单为空时返回零结果。响应形状与
  // 管理端的策略胜率统计完全一致——两端共用同一个计算函数。
  // Session / symbol / hour win rates for published strategies. Window pinned
  // to 30 days server-side; whitelisted strategies only, zero result when the
  // whitelist is empty. Same shape as the admin strategy win-rate
  // stats — one shared computation behind both.
  strategyAnalysis: () => request<AdminStrategyWinRate>('/signals/strategy-analysis'),
  // 近 30 天发过信号的全部策略名，信号面板的策略多选用。
  // Every strategy name with a signal in the last 30 days, for the board's strategy filter.
  strategyNames: () => request<{ names: string[] }>('/signals/strategy-names'),
}

// 历史信号回放（模拟器）：**当前仅管理员可调**（后端 require_admin），
// 非管理员会拿到 403——功能先内部试用，入口也只对管理员显示。
// Historical signal replay: **admin-only for now** (backend require_admin);
// non-admins get a 403. The feature is in internal trial and its entry points
// are likewise admin-gated.
export const simulateApi = {
  run: (params: { days: number; risk: number; capital: number; mode: 'compound' | 'flat' }) =>
    request<SimulateResult>(
      `/signals/simulate?days=${params.days}&risk=${params.risk}&capital=${params.capital}&mode=${params.mode}`
    ),
}

// 多周期趋势 / Multi-timeframe trends
export const trendApi = {
  list: () => request<{ trends: Trend[] }>('/trends'),
}

// 全站统一报价快照（EA 推送，不区分用户/账户；首屏用，之后靠 WS GLOBAL_QUOTES 增量）
// Site-wide quote snapshot (EA-pushed, not user/account-scoped); first load,
// WS GLOBAL_QUOTES delivers deltas afterwards
export const quoteApi = {
  list: () => request<{ quotes: Quote[] }>('/quotes'),
}

// Dashboard 首屏合并接口：每段与对应单独接口响应相同，失败段为 null 并列入 failed。
// Merged first-screen endpoint: each section equals its standalone response; a failed one is null and listed in failed.
export interface BootstrapResponse {
  signals: { signals: Signal[] } | null
  accounts: { accounts: MT5Account[]; accountLimit: number | null; brokerLock: BrokerLock } | null
  trends: { trends: Trend[] } | null
  quotes: { quotes: Quote[] } | null
  symbols: { symbols: string[] } | null
  failed?: string[]
  // 只在 ?extras=1 时有：{前端请求路径: 响应}，交给 prefetch.ts。/ Only with ?extras=1; fed to prefetch.ts.
  extras?: Record<string, unknown>
}
// 首次进入的那一次 bootstrap（带 extras）按 token 记住几秒：开发模式 StrictMode 会把渲染阶段的
// 初始化跑两遍，不记的话就发两次。/ Remember the first-load bootstrap per token for a few seconds:
// StrictMode runs render-phase initializers twice in development.
let firstLoad: { token: string | null; at: number; p: Promise<BootstrapResponse> } | null = null
// 30 秒：首屏请求现在在入口（App.tsx 的 bootPreload）就发出，比 LiveProvider 挂上早一整个
// 外壳 chunk 的下载时间；弱网下那段可能超过 10 秒，复用窗口要盖住它，否则会再发一次。
// 30s: the first load now leaves from the entry (bootPreload in App.tsx), a whole shell-chunk
// download ahead of LiveProvider; on a weak network that gap can pass 10s.
const FIRST_LOAD_REUSE_MS = 30_000
export const bootstrapApi = {
  get: () => request<BootstrapResponse>('/bootstrap'),
  // 首屏：同一个请求顺带拿回其它组件的首屏数据，登记成预取（见 prefetch.ts）。必须在渲染阶段
  // 调用（早于子组件的 effect），见 store/live.tsx。
  // First screen: the same request also brings back the other components' first-screen data,
  // registered as prefetch (see prefetch.ts). Must run during render, before child effects.
  firstLoad: (): Promise<BootstrapResponse> => {
    const token = getToken()
    if (firstLoad && firstLoad.token === token && Date.now() - firstLoad.at < FIRST_LOAD_REUSE_MS) {
      return firstLoad.p
    }
    const p = request<BootstrapResponse>('/bootstrap?extras=1')
    beginPrefetch(p.then((b) => b?.extras ?? null), token)
    firstLoad = { token, at: Date.now(), p }
    return p
  },
}

// 当前活跃品种：EA 的 InpSymbols 实际在推什么，就返回什么，不是写死的列表。
// 报价表/图表选择器/仪表盘英雄板都应以此为准渲染。
// Currently active symbols: whatever the EA's InpSymbols is actually
// pushing, not a hardcoded list. The quotes table / chart symbol picker /
// dashboard hero should all render from this.
export const symbolApi = {
  list: () => request<{ symbols: string[] }>('/symbols'),
}

// 行情 K 线（自建中央 MT5 喂价源，取代 TradingView Widget）
// Chart candles from the self-hosted central MT5 feed (replaces the TradingView widget)
export const chartApi = {
  // before 是往更早翻页的游标：传当前最早那根的 t，拿到它之前的一页。
  // hasMore 为 false 表示数据库里没有更早的了，前端可以停止继续请求。
  // `before` is the cursor for paging backwards: pass the earliest bar's `t` to
  // get the page before it. hasMore=false means the database holds nothing
  // earlier, so the client can stop asking.
  // 翻页（带 before）要排队，免得超出后端每分钟的上限（见 historyPace.ts）；background = 指标、画线在后台补数据。
  // Paging (with `before`) is queued to stay under the backend's per-minute limit (see historyPace.ts);
  // background = an indicator or drawing filling data on its own.
  history: (symbol: string, interval: string, limit = 1000, before?: number, background = false) => {
    const send = () => request<{ symbol: string; interval: string; bars: Candle[]; hasMore: boolean }>(
      `/chart/history?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}` +
        (before !== undefined ? `&before=${before}` : '')
    )
    if (before !== undefined) return pacedHistory(send, background)
    countHistory()
    return send()
  },
  // 顺手用响应里的 now 校准本机时钟（K 线收线倒计时用，见 utils/serverClock）。
  // Also calibrates the device clock from the response's `now` (see utils/serverClock).
  latest: (symbol: string, interval: string, n?: number) => {
    const sentAt = Date.now()
    return request<{ bars: Candle[]; updatedAt: number | null; now?: number }>(
      `/chart/latest?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}` +
        (n !== undefined ? `&n=${n}` : '')
    ).then((r) => {
      recordServerTime(r?.now, sentAt, Date.now())
      return r
    })
  },
  // PRO 指标（HY / SL / KP）：公式只在后端，发 K 线过去拿结果；不是 PRO 回 403。由 ind/proRemote 调。
  // PRO indicators: the formulas live on the backend; post bars, get results; 403 without PRO.
  proIndicators: (body: ProIndicatorsIn) =>
    request<{ items: ProIndResult[] }>('/chart/pro-indicators', { method: 'POST', body: JSON.stringify(body) }),
  // 图表画线（后端 rev 55）：每个品种单独存取，取代 prefs 的 chartDraw 命名空间。
  // saveDrawings 是整组覆盖，空数组 = 删除；限制：单品种 ≤500 个、≤512KB，最多 300 个品种，
  // 每分钟最多 60 次保存（调用方要防抖）。保存成功后后端推 WS CHART_DRAWINGS_UPDATE。
  // Chart drawings (backend rev 55), stored per symbol, replacing the prefs chartDraw namespace.
  // saveDrawings overwrites the whole array; an empty array deletes. Limits: ≤500 drawings and
  // ≤512KB per symbol, at most 300 symbols, 60 saves a minute (callers should debounce). A
  // successful save pushes WS CHART_DRAWINGS_UPDATE.
  getDrawings: (symbol: string) =>
    request<ChartDrawingsOut>(`/chart/drawings?symbol=${encodeURIComponent(symbol)}`),
  saveDrawings: (symbol: string, drawings: unknown[]) =>
    request<ChartDrawingsSaved>('/chart/drawings', {
      method: 'PUT',
      body: JSON.stringify({ symbol, drawings }),
    }),
  // 图表警报（后端 rev 56）。每次写入后端推 WS CHART_ALERTS_UPDATE；触发时推 CHART_ALERT_FIRED。
  // Chart alerts (backend rev 56). Writes push WS CHART_ALERTS_UPDATE; a fire pushes CHART_ALERT_FIRED.
  listAlerts: () => request<{ alerts: ChartAlert[] }>('/chart/alerts'),
  createAlert: (body: ChartAlertIn) =>
    request<ChartAlert>('/chart/alerts', { method: 'POST', body: JSON.stringify(body) }),
  updateAlert: (id: string, body: ChartAlertIn) =>
    request<ChartAlert>(`/chart/alerts/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteAlerts: (ids: string[]) =>
    request<{ deleted: number }>('/chart/alerts/delete', { method: 'POST', body: JSON.stringify({ ids }) }),
  alertLog: (limit = 100) => request<{ log: ChartAlertLogItem[] }>(`/chart/alerts/log?limit=${limit}`),
  clearAlertLog: () => request<{ ok: boolean }>('/chart/alerts/log', { method: 'DELETE' }),
  // ---- 阶段 6（后端 rev 57）/ phase 6 (backend rev 57) ----
  // 按时间范围取 K 线（含两端，升序，最多 limit≤5000 根，超出时 truncated=true 且保留最新的一段）。
  // 回放和跳转日期用。每用户每分钟 60 次。
  // Candles in [from, to] inclusive, ascending, at most limit (≤5000); when cut, truncated=true and
  // the newest part is kept. Used by replay and go-to-date. 60/min per user.
  range: (symbol: string, interval: string, from: number, to: number, limit = 5000) =>
    request<ChartRangeOut>(
      `/chart/range?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&from=${Math.floor(from)}&to=${Math.floor(to)}&limit=${limit}`
    ),
  // 多个品种同一周期的最新一页（≤8 个品种，limit≤1000）。对比品种和多图首屏用，只算一次限流。
  // Latest page for up to 8 symbols on one interval (limit≤1000); compare + multi-chart first load, one rate-limit hit.
  batch: (symbols: string[], interval: string, limit = 500) =>
    request<ChartBatchOut>(
      `/chart/batch?symbols=${symbols.map(encodeURIComponent).join(',')}&interval=${encodeURIComponent(interval)}&limit=${limit}`
    ),
  sessions: (symbol: string) => request<ChartSessions>(`/chart/sessions?symbol=${encodeURIComponent(symbol)}`),
  spec: (symbol: string) => request<ChartSymbolSpec>(`/chart/spec?symbol=${encodeURIComponent(symbol)}`),
  // 全部活跃品种的日内涨跌基准（后端缓存 60 秒）/ day-change refs for all active symbols (cached 60 s server-side)
  dayRefs: () => request<{ items: Record<string, ChartDayRef> }>('/chart/day-refs'),
  // 技术评级的 AI 一句话解读：按评级状态取（档位编号，不带品种与价格），没有时 texts 为 null。
  // AI one-liner for a technical-rating state (band indices only, no symbol or price); texts is null when absent.
  techNote: (s: { overall: number; ma: number; osc: number; rsi: number; adx: number }) =>
    request<{ sig: string; texts: Record<string, string> | null }>(
      `/chart/tech-note?overall=${s.overall}&ma=${s.ma}&osc=${s.osc}&rsi=${s.rsi}&adx=${s.adx}`
    ),
  // 图表布局：最多 30 份，每份 data ≤64KB。写入后推 WS CHART_LAYOUTS_UPDATE。
  // Chart layouts: at most 30, data ≤64KB each. Writes push WS CHART_LAYOUTS_UPDATE.
  listLayouts: () => request<{ layouts: ChartLayout[] }>('/chart/layouts'),
  createLayout: (name: string, data: unknown) =>
    request<ChartLayout>('/chart/layouts', { method: 'POST', body: JSON.stringify({ name, data }) }),
  updateLayout: (id: string, body: { name?: string; data?: unknown }) =>
    request<ChartLayout>(`/chart/layouts/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteLayout: (id: string) =>
    request<{ deleted: boolean }>(`/chart/layouts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
}

export const orderApi = {
  // 不传参数时行为不变(最新 100 条),供 useLive() 的实时订单跟踪继续用；
  // 传 limit/offset/since/until/login 时用于订单页的分页、日期与账号筛选。
  // login 交给后端在 SQL 里过滤，这样 total 和页码与筛选结果一致。
  // Unparameterized behavior is unchanged (latest 100), used by useLive()'s
  // real-time order tracking; pass limit/offset/since/until/login for the
  // Orders page's paginated, date- and account-filtered history browsing.
  // login is filtered server-side in SQL so total and page numbers match the
  // filtered set.
  list: (params: { limit?: number; offset?: number; since?: string; until?: string; login?: string } = {}) => {
    const qs = new URLSearchParams()
    if (params.limit) qs.set('limit', String(params.limit))
    if (params.offset) qs.set('offset', String(params.offset))
    if (params.since) qs.set('since', params.since)
    if (params.until) qs.set('until', params.until)
    if (params.login) qs.set('login', params.login)
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return request<{ orders: Order[]; total: number }>(`/orders${suffix}`)
  },
  // orderType 省略 = MARKET，行为与这个字段存在之前完全一致。
  // LIMIT / STOP 要带 price（触发价），后端会真的在 MT5 里挂一张单；两者都带或
  // 都不带由后端校验（市价单带 price 会被拒——那说明调用方以为自己在挂单）。
  // Omitting orderType means MARKET, identical to the behaviour before this field
  // existed. LIMIT / STOP require `price` and place a real MT5 pending order; the
  // backend rejects a market order carrying a price, since that means the caller
  // believed they were placing a pending one.
  place: (payload: {
    signalId: string | null
    symbol: string
    side: 'BUY' | 'SELL'
    volume: number
    clientOrderId: string
    mt5Login?: string | null
    stopLoss?: number | null
    takeProfit?: number | null
    orderType?: OrderEntryType
    price?: number | null
    // 下单来源：个人策略信号传 'STRATEGY'，后端写进券商备注（PRISMX-STRAT）。
    // Order source: 'STRATEGY' for personal strategy signals (broker comment PRISMX-STRAT).
    source?: 'STRATEGY' | null
    // 反向跟单：按信号反方向下单、止盈止损对调（后端按信号自己算对调值）。
    // Reverse copy: opposite side, SL/TP swapped (the backend derives the swap from the signal).
    reverse?: boolean
  }) =>
    request<Order>('/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
      idempotent: true,
      requestTimeoutMs: TRADE_TIMEOUT_MS,
    }),
  // 改一张真实的 MT5 挂单：触发价 / 止损 / 止盈。**省略哪一项就保留哪一项**——
  // 图表上拖一条线只改一项，另外两项不传，券商上的现值原样留着。止损止盈传 0
  // 是清除；触发价没有「清除」，后端会拒掉 0。
  // Modify a real MT5 pending order. Omitting a field keeps it: dragging one line on
  // the chart sends that one field and the broker's other values survive untouched.
  // 0 clears SL/TP; a trigger price has no "clear" and the backend refuses 0.
  modifyPending: (payload: {
    clientOrderId: string
    ticket: number
    symbol: string
    mt5Login?: string | null
    price?: number
    stopLoss?: number
    takeProfit?: number
  }) =>
    request<Order>('/orders/modify-pending', {
      method: 'POST',
      body: JSON.stringify(payload),
      idempotent: true,
      requestTimeoutMs: TRADE_TIMEOUT_MS,
    }),
  // 撤一张真实的 MT5 挂单（按券商票号）。与 orderApi.cancel 不是一回事：那个撤的
  // 是平台侧还没下发的指令行，碰不到券商。
  // Remove a real MT5 pending order by its broker ticket. Distinct from
  // orderApi.cancel, which voids a not-yet-dispatched platform command row.
  cancelPending: (payload: {
    clientOrderId: string
    ticket: number
    symbol: string
    mt5Login?: string | null
  }) =>
    request<Order>('/orders/cancel-pending', {
      method: 'POST',
      body: JSON.stringify(payload),
      idempotent: true,
      requestTimeoutMs: TRADE_TIMEOUT_MS,
    }),
  close: (payload: {
    clientOrderId: string
    ticket: number
    symbol: string
    side: 'BUY' | 'SELL'
    mt5Login?: string | null
    volume?: number | null
  }) =>
    request<Order>('/orders/close', {
      method: 'POST',
      body: JSON.stringify(payload),
      idempotent: true,
      requestTimeoutMs: TRADE_TIMEOUT_MS,
    }),
  // 一键平仓：后端按自己那份持仓快照排指令，前端不回传持仓列表。
  // clientOrderId 是整批的编号（后端拼成 ca_<id>#<ticket>），重发同一个不会平两遍。
  // Close-all: the backend works from its own positions snapshot; clientOrderId
  // identifies the whole batch, so re-sending it never closes twice.
  closeAll: (payload: { clientOrderId: string; mt5Login?: string | null }) =>
    request<CloseAllResult>('/orders/close-all', {
      method: 'POST',
      body: JSON.stringify(payload),
      idempotent: true,
    }),
  // 批量平仓：只平 tickets 里的那几笔（盈利的 / 亏损的 / 买单 / 卖单 / 某个品种）。单独的接口：
  // 旧后端上是 404，不会退化成「全部平仓」/ close only these tickets; 404s on an old backend
  closeBatch: (payload: { clientOrderId: string; mt5Login?: string | null; tickets: number[] }) =>
    request<CloseAllResult>('/orders/close-batch', {
      method: 'POST',
      body: JSON.stringify(payload),
      idempotent: true,
    }),
  modify: (payload: {
    clientOrderId: string
    ticket: number
    symbol: string
    side: 'BUY' | 'SELL'
    mt5Login?: string | null
    stopLoss: number
    takeProfit: number
  }) =>
    request<Order>('/orders/modify', {
      method: 'POST',
      body: JSON.stringify(payload),
      idempotent: true,
      requestTimeoutMs: TRADE_TIMEOUT_MS,
    }),
  cancel: (id: string) => request<Order>(`/orders/${id}/cancel`, { method: 'POST' }),
  // login：只看这一个账号（订单页的账号标签）；不传则统计当前仍绑定的全部账号。
  // login: narrow to one account (the Orders page's account tab); omitted scopes to all currently-bound accounts.
  winrate: (login?: string) =>
    request<PersonalWinRate>(`/orders/winrate${login ? `?login=${encodeURIComponent(login)}` : ''}`),
  // 已平仓明细，按账号分页：login 只取这一个账号；cursor 传上一页的 nextCursor 取更早的一页，
  // 不传是最新一页（只有它带 totalPositions）。nextCursor 为 null = 到头了。
  // Closed legs, paged per account: `cursor` (a previous nextCursor) fetches the next older page;
  // the newest page alone carries totalPositions. A null nextCursor means the end.
  closedTrades: (opts: { login?: string; cursor?: string } = {}) => {
    const qs = new URLSearchParams()
    if (opts.login) qs.set('login', opts.login)
    if (opts.cursor) qs.set('cursor', opts.cursor)
    const q = qs.toString()
    return request<{ trades: ClosedTrade[]; nextCursor?: string | null; totalPositions?: number }>(
      `/orders/closed-trades${q ? `?${q}` : ''}`,
    )
  },
  // 某品种现在能不能下单（按 MT5 交易时段；休市时 nextOpenAt 是预计开盘时间）。
  // Whether the symbol can be traded now (MT5 trade sessions; nextOpenAt when closed).
  marketStatus: (symbol: string) =>
    request<MarketStatus>(`/orders/market-status?symbol=${encodeURIComponent(symbol)}`),
}

// 自定义策略：挑条件 → 查数据覆盖 → 回测 → 启用 → 触发个人信号 → 一键下单
// Custom strategies: pick conditions, check data coverage, backtest, enable, get
// personal signals on trigger, one-click order
export const strategyApi = {
  // 六条新手预设的逻辑与条件列表，不含品种周期（用户自己选）。
  // The six beginner presets' logic and condition lists, without symbol/interval
  // (the user picks those).
  templates: () => request<{ presets: StrategyPresets }>('/strategies/templates'),
  // 指标与用法目录：参数规格、取值范围、镜像关系。指标选择器与参数表单完全由它
  // 驱动，前端不带副本——两边各存一份的话，加一个用法就得改两处。
  // The indicator/usage catalogue: param specs, ranges and mirrors. It drives the
  // indicator picker and param forms entirely; the frontend keeps no copy, since
  // two copies mean adding a usage takes two edits.
  usages: () => request<UsageCatalog>('/strategies/usages'),
  // maxStrategies: per-user cap; absent on a backend older than 2026-12-21
  list: () => request<{ strategies: UserStrategy[]; maxStrategies?: number }>('/strategies'),
  // 不传参即查"当前有报价的全部品种 × 六档周期"。回测之前调用，用来显示实际
  // 可用范围并把未接入品种置灰。
  // With no arguments this covers every currently quoted symbol across all six
  // intervals. Called before a backtest to show the actual available range and
  // grey out unfed symbols.
  coverage: (symbols?: string[], intervals?: string[]) => {
    const qs = new URLSearchParams()
    if (symbols?.length) qs.set('symbols', symbols.join(','))
    if (intervals?.length) qs.set('intervals', intervals.join(','))
    const suffix = qs.toString()
    return request<StrategyCoverageResponse>(`/strategies/coverage${suffix ? `?${suffix}` : ''}`)
  },
  // 策略编辑器的候选品种。与 coverage() 分开是因为首屏只要名单：coverage 不传参
  // 会对每个 (品种, 周期) 组合各算一行，代价随历史累积增长，而它返回的统计字段
  // 首屏一个都不读。
  // Candidate symbols for the strategy editor. Separate from coverage() because
  // the first paint only needs names: an argument-less coverage computes a row
  // per (symbol, interval) pair, growing as history accrues, and the first paint
  // reads none of the statistics it returns.
  symbolsWithHistory: () =>
    request<{ symbols: string[]; activeSymbols: string[] }>('/strategies/symbols'),
  // rules 与 template 二选一：给了 rules 就按它建，只给 template 则后端填该预设的
  // 条件。rules 里的 symbol / interval 必须与顶层的一致，否则 400。
  // Either rules or template: with rules it's built from them, with only a
  // template the backend fills in that preset's conditions. The symbol/interval
  // inside rules must equal the top-level ones or it's a 400.
  create: (payload: {
    template?: StrategyTemplateKey | null
    name?: string | null
    rules?: ConditionPayload
    symbol: string
    interval: string
    stopLossMethod: StopLossMethod
    stopLossValue: number
    takeProfitMethod: TakeProfitMethod
    takeProfitValue: number
    oneTradeAtATime: boolean
    exitTimeoutBars?: number | null
    sessionFilter?: StrategySessionFilter | null
    dailySignalCap?: number | null
    cooldownMinutes?: number | null
  }) => request<UserStrategy>('/strategies', { method: 'POST', body: JSON.stringify(payload) }),
  update: (
    id: string,
    payload: Partial<{
      name: string | null
      rules: ConditionPayload
      symbol: string
      interval: string
      stopLossMethod: StopLossMethod
      stopLossValue: number
      takeProfitMethod: TakeProfitMethod
      takeProfitValue: number
      oneTradeAtATime: boolean
      exitTimeoutBars: number | null
      sessionFilter: StrategySessionFilter | null
      dailySignalCap: number | null
      cooldownMinutes: number | null
      enabled: boolean
    }>
  ) => request<UserStrategy>(`/strategies/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  remove: (id: string) => request<{ ok: boolean }>(`/strategies/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // 回测的 symbol / interval 与策略本身一致，单独传是因为回测不必先存策略——
  // 草稿状态就能试。
  // The backtest's symbol/interval match the strategy's own; they're passed
  // separately because a backtest doesn't require saving first — a draft can be
  // tried as-is.
  backtest: (payload: {
    template?: StrategyTemplateKey | null
    rules?: ConditionPayload
    symbol: string
    interval: string
    stopLossMethod: StopLossMethod
    stopLossValue: number
    takeProfitMethod: TakeProfitMethod
    takeProfitValue: number
    oneTradeAtATime: boolean
    exitTimeoutBars?: number | null
    days: number
    riskPct: number
    capital: number
    mode: 'compound' | 'flat'
  }) =>
    // 回测是同步返回的重活（后端对并发回测直接回 429），几年 K 线 + 多条件的组合
    // 明显有可能超过全局 30 秒的默认超时，所以单独放宽到 3 分钟。不是取消超时：
    // 真卡死时仍然要有一个终点，否则页面上那个"回测中"永远转下去。
    // A backtest is heavy work returned synchronously (the backend 429s concurrent
    // ones); several years of candles against a multi-condition strategy can
    // plainly outrun the global 30s default, so it gets three minutes of its own.
    // Not unlimited: a genuine hang still needs an end, or the "backtesting"
    // spinner runs forever.
    request<StrategyBacktestResult>('/strategies/backtest', {
      method: 'POST',
      body: JSON.stringify(payload),
      requestTimeoutMs: 180_000,
    }),
  // 回测图的 K 线。必须用这条而不是 chartApi.history：后者读的是内存缓存（最近
  // 500 根），与回测按 days 窗口从 Candle 表取的那一段范围不同，交易标记会大量
  // 落在蜡烛范围之外——这条与回测在后端共用同一个取数函数。
  // Candles for the backtest chart. Must be this and not chartApi.history: that
  // one reads the in-memory cache (newest 500 bars), a different range than the
  // `days` window the backtest pulls from the Candle table, leaving most trade
  // markers outside the charted candles. This shares the backend's single
  // bar-loading function with the backtest itself.
  backtestBars: (symbol: string, interval: string, days: number) =>
    request<{ symbol: string; interval: string; days: number; bars: Candle[] }>(
      `/strategies/backtest/bars?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&days=${days}`
    ),
  // 全部策略的绩效，一次取回。策略列表要的是"每张卡片都有绩效"，逐个按策略
  // 去取会让请求数随策略数线性增长。
  // Every strategy's performance in one call. The list needs a figure on each
  // card, and fetching it per strategy would grow the request count linearly
  // with the number of strategies.
  allPerformance: () =>
    request<{ performance: StrategyPerformance[] }>('/strategies/performance'),
  signals: (limit = 50) => request<{ signals: StrategySignal[] }>(`/strategies/signals?limit=${limit}`),
  clearSignals: () => request<{ ok: boolean }>('/strategies/signals', { method: 'DELETE' }),
}

// 社区多空情绪：读后端缓存（数据源见后端 sentiment_store.py 说明）
// Community sentiment: reads the backend's cache (data source documented in
// the backend's sentiment_store.py)
// 财经日历的用户端只读接口（设置、同步、生成预案在 adminApi.econ*）
// Read-only calendar for signed-in users (settings, sync and generation live under adminApi.econ*)
export const econApi = {
  calendar: (start: string, days: number, minImportance: number) =>
    request<{ public: boolean; start: string; days: number; items: EconGroup[] }>(
      `/econ/calendar?${new URLSearchParams({ start, days: String(days), minImportance: String(minImportance) })}`,
    ),
}

// 基本面分析（2026-12-10 起；2.0 起对所有登录用户开放，后台不再有「对外开放」开关），见后端 routers/fundamentals.py。
// Fundamentals: open to every signed-in user from 2.0 (no admin publish switch any more); see backend routers/fundamentals.py.
export const fundamentalsApi = {
  get: () => request<FundamentalsData>('/fundamentals'),
  refresh: () => request<FundamentalsData>('/admin/fundamentals/refresh', { method: 'POST' }),
}

export const sentimentApi = {
  get: () =>
    request<{ sentiment: Record<string, SentimentRatio>; updatedAt: number | null; stale: boolean }>(
      '/sentiment'
    ),
}

// 手动策略（2026-12-21）：用户给自己的手动打法起名字，下单时贴在单子上，交易报告按策略看成绩。只是标签，不出信号。
// Manual strategies: names for the user's own manual setups, tagged onto trades so the report can split by them.
export const manualStrategyApi = {
  list: () => request<ManualStrategyList>('/manual-strategies'),
  create: (p: { name: string; color: string; rules?: string | null }) =>
    request<ManualStrategy>('/manual-strategies', { method: 'POST', body: JSON.stringify(p) }),
  update: (id: string, p: { name?: string; color?: string; rules?: string; archived?: boolean }) =>
    request<ManualStrategy>(`/manual-strategies/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(p) }),
  remove: (id: string) => request<{ ok: boolean; untagged: number }>(`/manual-strategies/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // 持仓 / 已平仓的一笔：贴、换、取消（strategyId 为 null）/ tag, retag or untag one position
  tag: (mt5Login: string, ticket: number, strategyId: string | null) =>
    request<{ ok: boolean }>('/manual-strategies/tags', { method: 'PUT', body: JSON.stringify({ mt5Login, ticket, strategyId }) }),
  // 刚下的单还没单号，按 clientOrderId 记下 / a just-placed order, by clientOrderId
  tagOrder: (clientOrderId: string, strategyId: string) =>
    request<{ ok: boolean }>('/manual-strategies/tags/order', { method: 'PUT', body: JSON.stringify({ clientOrderId, strategyId }) }),
}
