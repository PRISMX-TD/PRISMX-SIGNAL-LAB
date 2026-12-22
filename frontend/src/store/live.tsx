// 实时数据共享状态：EA 状态、信号、订单、持仓。
// Shared live state: EA status, signals, orders, positions.
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useState, useCallback, useRef, useSyncExternalStore, type ReactNode } from 'react'
import type { BootstrapResponse } from '../api/client'
import type { BrokerLock, ChartAlertFired, MT5Account, Order, PendingOrder, Position, Quote, Signal, StrategySignal, Trend, WSMessage } from '../api/types'
import { accountApi, bootstrapApi, getToken, orderApi, quoteApi, signalApi, strategyApi, symbolApi, trendApi } from '../api/client'
import { useClientSocket } from './useClientSocket'
import { applyAccountsStatus, applyAccountFunds } from './accountsStatus'
import type { AccountFundsPush } from './accountsStatus'
import { keepIfEqual } from './keepIfEqual'
import { usePrefs } from './prefs'
import { useAuth } from './auth'
import { showFallbackNotification } from '../utils/fallbackNotify'
import { emitChartDrawingsUpdate } from '../utils/chartDrawingsEvents'
import { emitChartLayoutsUpdate } from '../components/charts/layout/layoutEvents'
import { emitChartAlertFired, emitChartAlertsUpdate } from '../utils/chartAlertEvents'
import { notifyEconUpdate } from '../api/econEvents'
import { createLatestStash } from './latestStash'
import { isAppHidden, onForeground, APP_BACKGROUND_EVENT, APP_FOREGROUND_EVENT } from '../utils/appVisibility'
import { usePollWhileVisible } from '../utils/usePollWhileVisible'
import { mergeOrderSnapshot, upsertOrderList } from './orderMerge'
import { pickBootstrapSection } from './bootstrapMerge'
import { createOverlay, overlayRows, rowFromReceipt, rowKey, OPTIMISTIC_TTL_MS, type SlTp } from './optimisticRows'

// refreshAll 的可选项：重连 / 回前台的整份重拉不必再拉 /quotes 与 /symbols——WS 鉴权成功
// 后服务端会补推同一份全站报价，GLOBAL_QUOTES 分支也会把新品种补进活跃列表。
// Options for refreshAll: reconnect / resume resyncs skip /quotes and /symbols — after WS auth
// the server re-pushes the same site-wide quotes and the GLOBAL_QUOTES branch folds new symbols
// into the active list. Only `=== false` counts, so passing e.g. a click event is harmless.
export interface RefreshOptions {
  quotes?: boolean
  symbols?: boolean
  // 首屏用 /bootstrap 一次拿 signals/accounts/trends/quotes/symbols；失败段或整体失败回退逐个请求。
  // First screen: one /bootstrap call; failed sections or a failed call fall back to individual requests.
  bootstrap?: boolean
}

interface LiveContextValue {
  signals: Signal[]
  // 用户自建策略触发的个人信号——与 signals 完全独立（见 strategy_engine.py
  // 的分表说明），最新在前。/ Personal signals fired by the user's own
  // strategies — fully separate from `signals` (see strategy_engine.py's
  // rationale for the split table), newest first.
  strategySignals: StrategySignal[]
  orders: Order[]
  // 多周期趋势 {symbol: Trend}（由 TradingView 经 webhook 推送）/ trends pushed via webhook
  trends: Record<string, Trend>
  // 当前活跃品种：EA 的 InpSymbols 实际在推什么，就是什么，不是写死的列表——
  // 报价表/图表选择器/仪表盘英雄板都应以此为准渲染。
  // Currently active symbols: whatever the EA's InpSymbols is actually
  // pushing. The quotes table / chart symbol picker / dashboard hero should
  // all render from this instead of a hardcoded list.
  activeSymbols: string[]
  accounts: MT5Account[]
  // 当前订阅等级最多可连接的账户数，null 表示不限 / max accounts for the current plan; null = unlimited
  accountLimit: number | null
  // 合作券商限制展示信息，null = 尚未加载 / partner-broker lock info; null = not loaded yet
  brokerLock: BrokerLock | null
  // 首屏数据是否加载完成 / whether the first data load has completed
  loaded: boolean
  // 聚合连接状态（以桥接上报的账号为准）/ aggregated connection (bridge accounts are the source of truth)
  anyOnline: boolean
  onlineAccounts: MT5Account[]
  refreshAll: (opts?: RefreshOptions) => Promise<void>
  // 把接口回执里的订单并入本地列表（不再整份重拉 /orders）；带防回退，见 orderMerge.ts。
  // Merge an order from an API receipt into the local list (no full /orders refetch); regress-safe, see orderMerge.ts.
  upsertOrder: (order: Order) => void
  // 交易回执先画进持仓 / 挂单（见 optimisticRows.ts）：开仓成交、挂单挂出就先加一行，
  // 全平成交、撤挂单成功就先拿掉一行，服务器的下一帧对上了再以它为准。
  // Draw a trade receipt into positions / pending orders before the server frame confirms
  // it (see optimisticRows.ts): fills and placed pending orders add a row; a full close or
  // a cancelled pending order removes one.
  applyReceipt: (order: Order, sltp?: SlTp) => void
  dropRow: (kind: 'position' | 'pending', row: { ticket?: number | null; login?: string | null }) => void
  // 只重拉订单列表。平仓 / 改单 / 撤单之后用它，不用 refreshAll：那些动作只可能
  // 改变订单行，持仓与挂单随 WS 推送更新，没必要为一次撤单打七个接口。
  // Refetch just the order list. Used after close / modify / cancel instead of
  // refreshAll: those actions can only change order rows, positions and pending
  // orders ride the WS, and seven requests for one cancel is waste.
  refreshOrders: () => Promise<void>
  // 是否已经拿到过一帧持仓（或确认了没有持仓）。之前首帧 POSITIONS 到达前持仓是
  // 空数组，页面据此显示「暂无持仓」——手上明明有单的用户会以为仓位没了。
  // Whether a positions frame has arrived (or "none" has been established).
  // Before the first POSITIONS frame the list is an empty array, which the pages
  // rendered as "no open positions" — alarming for someone who has some.
  positionsLoaded: boolean
  // 后端告诉我们「持仓暂时读不到」（POSITIONS_STATUS unavailable：平台到券商的数据连接断了）。
  // 这时列表为空不代表没有持仓，页面要说「暂时读不到」，不能说「暂无持仓」。
  // 2026-12-04 一位用户在断线期间打开 App 看到「暂无持仓」，以为单子被平了。
  // The backend says positions can't be read right now (POSITIONS_STATUS unavailable: the
  // platform's data link to the broker is down). An empty list then does not mean "no
  // positions", and the page must say so instead of "no open positions".
  positionsUnavailable: boolean
  // 网页自身到后端的 WebSocket 是否连通；断开时报价/持仓可能已过时。
  // Whether the page's own WebSocket to the backend is up; quotes/positions
  // may be stale while it's down.
  wsConnected: boolean
  // 曾经连上过之后又断开，或挂载后 WS_FIRST_CONNECT_GRACE_MS 仍没连上——用于避免
  // 首次加载瞬间的误报横幅，又不至于「一次都没连上」时永远不提示。
  // Was connected at least once and then dropped, or still not connected
  // WS_FIRST_CONNECT_GRACE_MS after mount — avoids a false-positive banner in the
  // instant after first load without staying silent when it never connects.
  wsDisconnected: boolean
  // 后端整体不可达。此前每个请求都各自 .catch() 成空数据、最后无条件
  // setLoaded(true)，于是后端挂掉时页面渲染得完全正常、只是什么都没有——用户
  // 读到的是「今天没信号」，不是「服务出问题了」。他会等，而你收不到任何报障。
  // 判据刻意是「关键请求**全部**失败」而不是「任一失败」：单个接口 500 是局部
  // 故障，把它报成整站不可用会制造更糟的误报（踩坑记录 #22 里 Promise.all 把
  // 通知接口的故障扩散成整个账户页崩掉，是同一类错误的反面教材）。
  // Whether the backend is unreachable as a whole. Every request used to
  // .catch() into empty data with an unconditional setLoaded(true) at the end,
  // so a backend outage rendered a perfectly normal page that simply had
  // nothing in it — the user reads "no signals today", not "the service is
  // down". They wait, and you never hear about it.
  // The test is deliberately "ALL critical requests failed", not "any failed":
  // one endpoint 500ing is a partial failure, and reporting that as a total
  // outage would be a worse false positive (pitfall #22, where Promise.all
  // spread a notifications failure across the whole account page, is the same
  // mistake in the opposite direction).
  backendUnreachable: boolean
  // 每有新平仓记录入库就自增。已平仓明细的接口不分页、也不走 WS 推送数据本身，
  // 所以这里只当一个「该重拉了」的信号——订阅方把它放进 useEffect 依赖即可，
  // 不必等各自的轮询间隔。
  // Bumped whenever a new closed trade lands. The closed-trades endpoint isn't
  // paginated and the records aren't pushed over WS, so this is purely a
  // "refetch now" signal: subscribers put it in a useEffect dependency instead
  // of waiting out their own poll interval.
  closedTradeTick: number
  // 新公告发布的计数器：每收到一条 ANNOUNCEMENT_NEW 加一，铃铛据此重新拉列表。
  // Bumps on every ANNOUNCEMENT_NEW so the bell refetches its list.
  announcementTick: number
  // 站内通知的同款计数器。与公告分开而不是共用一个：公告是广播给所有人的，
  // 站内通知只发给一个人，合并会让每条公告都白白触发一次 feed 重拉。
  // Same idea for in-app notifications, kept separate from announcementTick:
  // announcements are broadcast to everyone while a notification targets one
  // user, so sharing a counter would refetch the feed on every announcement.
  notificationTick: number
  // 本页自己改了通知的已读状态后调用它（一键已读就走这条），把两个计数器一起
  // 推一格，让铃铛重拉。没有它的话，在公告页按「全部已读」之后铃铛角标还挂着
  // 数字，直到下一次打开面板才对得上——服务端早就清了，界面在说假话。
  // Call after this page changed read state itself (mark-all-read does), bumping
  // both counters so the bell refetches. Without it, pressing "mark all read" on
  // the announcements page leaves a number on the bell until the panel is next
  // opened: the server is already clear and the UI is lying.
  refreshNotifications: () => void
}

const LiveContext = createContext<LiveContextValue | null>(null)
// 高频推送的报价与持仓单独放各自的 Context，避免它们变化时把只关心信号/账号的
// 组件也一起重渲染。/ Quotes & positions get their own contexts so their frequent
// updates don't re-render components that only care about signals/accounts.
// 全站统一展示报价（EA 推送，不区分账户）：symbol -> Quote。
// Site-wide display quotes (EA-pushed, not account-scoped): symbol -> Quote.
const GlobalQuotesContext = createContext<Record<string, Quote>>({})
const PositionsContext = createContext<Position[]>([])
// 券商那边真实挂着的挂单。与持仓分开放：两者变化频率、消费方都不同——挂单只在
// 用户下单/撤单/触发时才变，而持仓每一两秒就跟着浮盈动一次。
// Pending orders resting at the broker. Kept apart from positions: they change only
// when one is placed, cancelled or triggered, while positions move with every tick.
const PendingOrdersContext = createContext<PendingOrder[]>([])
// 账号实时浮动盈亏：login -> 该账号所有持仓的 profit 之和，随 POSITIONS 同拍下发。
// 与账号列表分开放，因为它和持仓一样高频；放进 LiveContext 会让整树跟着抖。
// 某 login 不在表里表示该账号当前没有持仓，浮盈按 0 处理（不是"未知"）。
// Per-account live floating P/L: login -> sum of that account's position profits,
// pushed on the same tick as POSITIONS. Kept out of LiveContext because it
// updates as often as positions do. A missing login means no open positions, so
// floating P/L is zero -- not unknown.
const AccountFundsContext = createContext<Record<string, number>>({})

// gateway 账号的净值修正项 login -> adj（净值 − 余额 − 持仓浮盈，隔夜利息 / 信用额度等），
// 随 ACCOUNT_FUNDS 约 15 秒一推。净值显示用 liveEquity(余额, 实时浮盈, adj)。
// Per-login equity adjustment for gateway accounts (equity − balance − floating: swap,
// credit…), pushed with ACCOUNT_FUNDS about every 15s. Displayed equity is liveEquity().
const AccountAdjContext = createContext<Record<string, number>>({})

// 全站报价的「外部 store」视图：同一份 globalQuotes，但消费方可以只订阅某一个品种
// （useGlobalQuote）或某个派生出的原始值（useGlobalQuotesSelect）。Context 做不到
// 这一点——任何一个品种跳一下价，所有 useGlobalQuotes() 的组件都要重渲染；图表页
// 以前在顶层读它，于是一跳价整页（含图表外壳、持仓面板、下单票）全部重画。
// An external-store view of the same globalQuotes so consumers can subscribe to a
// single symbol (useGlobalQuote) or a derived primitive (useGlobalQuotesSelect).
// A context can't: any symbol ticking re-renders every useGlobalQuotes() consumer,
// and the charts page used to read it at the top level, repainting the whole page
// (shell, dock, ticket) on every tick.
interface SnapshotStore<T> {
  get: () => T
  set: (v: T) => void
  subscribe: (cb: () => void) => () => void
}
function createSnapshotStore<T>(initial: T): SnapshotStore<T> {
  let value = initial
  const subs = new Set<() => void>()
  return {
    get: () => value,
    set: (v) => {
      if (v === value) return
      value = v
      subs.forEach((fn) => fn())
    },
    subscribe: (cb) => {
      subs.add(cb)
      return () => { subs.delete(cb) }
    },
  }
}
const GlobalQuotesStoreContext = createContext<SnapshotStore<Record<string, Quote>>>(createSnapshotStore({}))
// 按交易商账户区分的报价（桥接上报，下单弹窗用）：login -> {symbol: Quote}。同样走外部
// store 而不是 Context：以前整份放在 QuotesContext 里，任何账户任何品种跳一下价（每
// 0.5 秒一帧），所有 useQuotes() 的组件都整个重渲染——策略页在顶层订阅它，于是整页
// 每 0.5 秒重画一次。现在调用方只订阅自己那一个 (login, symbol)。
// Per-broker-account quotes (bridge-reported, used by the order modals): login ->
// {symbol: Quote}. Also an external store rather than a context: as QuotesContext, any
// account's symbol ticking (a frame every 0.5 s) re-rendered every useQuotes() consumer,
// and the strategies page subscribed at its top level, repainting the whole page every
// 0.5 s. Callers now subscribe to their own (login, symbol) only.
const AccountQuotesStoreContext = createContext<SnapshotStore<Record<string, Record<string, Quote>>>>(createSnapshotStore({}))

// 挂载后多久还没连上 WS 就当作断线提示（不再要求「曾经连上过」）。
// How long after mount a never-connected socket counts as disconnected.
const WS_FIRST_CONNECT_GRACE_MS = 8000
// 连上之后多久没收到 POSITIONS 就当作「没有持仓」。后端在 AUTH_OK 之后紧接着补推
// 持仓快照，但**快照为空时不推**（ws.py：`if cached:`），所以没有仓位的用户永远等
// 不到那一帧，只能按时限认定。/ How long after connecting with no POSITIONS frame we
// conclude "no positions": the backend re-pushes the snapshot right after AUTH_OK but
// skips it when empty (ws.py `if cached:`), so a flat user never gets that frame.
const POSITIONS_AFTER_CONNECT_MS = 3000
// 连不上也不能让骨架屏永远转下去：挂载后这么久按空处理（断线横幅会同时出现）。
// Never spin forever: after this long from mount, treat as empty (the offline
// banner shows alongside).
const POSITIONS_MOUNT_FALLBACK_MS = 8000

// 失效信号最多保留的条数 / max number of expired signals to keep
const MAX_EXPIRED = 30

// 账号列表轮询间隔。曾经是 5 秒，因为账户卡片的余额只能靠它刷新。现在余额随
// ACCOUNTS_STATUS 推送、浮盈随持仓推送，这条轮询只剩两个职责：
//   ① 发现新绑定的账号（用户装好桥接后首次出现）；
//   ② 作为"后端不可达"的第二条判据（见下方 accountFailStreak）。
// 两者都不需要 5 秒粒度，而它每次要拉全量账号加订阅配置，所以放宽到 15 秒。
//
// Accounts poll interval. It used to be 5s because the account card's balance
// could only refresh through it. Now that balances ride on ACCOUNTS_STATUS and
// floating P/L rides on position pushes, this poll has just two jobs: spotting
// newly bound accounts, and acting as the second signal for "backend
// unreachable". Neither needs 5s granularity, and each request pulls the full
// account list plus subscription config, so it's relaxed to 15s.
const ACCOUNTS_POLL_MS = 15000
// WS 在线时放宽到 60 秒：在线状态与余额随 ACCOUNTS_STATUS 推送，这条轮询只剩「发现新绑定
// 账号」与「后端不可达第二判据」。WS 断开时回到 15 秒。
// With the WS up the poll relaxes to 60s: liveness and balances ride ACCOUNTS_STATUS pushes,
// leaving only "spot a newly bound account" and the second unreachable signal. Back to 15s
// while the WS is down.
const ACCOUNTS_POLL_WS_MS = 60_000
// /symbols 兜底轮询：只为发现 EA 移除的品种（新品种早已由 GLOBAL_QUOTES 即时补进）。
// The /symbols fallback poll only spots symbols the EA removed (new ones arrive instantly via
// GLOBAL_QUOTES).
const SYMBOLS_POLL_MS = 90_000
// 首屏不再用 REST 拉 /quotes（WS 一鉴权就补推）；挂载起这么久仍没收到 GLOBAL_QUOTES 才兜底拉一次。
// The first screen no longer fetches /quotes over REST (the WS pushes it on auth); only if no
// GLOBAL_QUOTES has arrived this long after mount is REST used once as a fallback.
const QUOTES_FALLBACK_MS = 3000
// 重连触发的整份重拉前随机等一会儿，把「后端重启后全员同时重连」的请求尖峰摊开。
// A reconnect-triggered resync waits a random moment first, spreading the surge of requests
// when every client reconnects together after a backend restart.
const RECONNECT_RESYNC_JITTER_MS = 4000
// refreshAll 里 /signals 或 /accounts 失败时（失败保留旧数据），按此退避自动补拉：5s、10s、20s…封顶 60s，
// 任一次两条都成功即停止并复位。不补的话，重连那一轮恰好失败，信号列表会一直停在断线那一刻。
// When /signals or /accounts fails inside refreshAll (the old data is kept), retry with this
// backoff: 5s, 10s, 20s… capped at 60s; stops and resets once both succeed. Without it a resync
// that happens to fail leaves the signal list frozen at the moment the socket died.
const CRITICAL_RETRY_BASE_MS = 5_000
const CRITICAL_RETRY_MAX_MS = 60_000
// 切回前台时，隐藏了至少这么久才整份重拉。短暂切走（回条消息、看一眼通知）连接
// 多半还活着、什么都没漏，不值得七个请求；隐藏够久则一切都可能变了：后台期间
// WS 被系统掐断而 onclose 没来（见 useClientSocket 的心跳说明）、套餐到期被降级、
// 另一台设备改了东西。网页版从不需要这条——手机浏览器会把后台标签页整页丢掉再
// 重载；安卓 App 的 WebView 被保活撑着一直活着，从不重载，只有它会撞上。
// On returning to the foreground, resync everything only if hidden at least
// this long. A brief switch-away (answering a message, glancing at a
// notification) most likely kept the socket alive and missed nothing, not worth
// seven requests; a long absence means anything may have changed: the socket
// cut by the OS with no onclose (see the heartbeat notes in useClientSocket),
// the plan downgraded on expiry, edits from another device. The web never needs
// this — mobile browsers discard and reload background tabs — but the Android
// WebView is kept alive and never reloads, so it is the one that hits it.
const RESUME_RESYNC_AFTER_MS = 60_000

// 连续多少次轮询失败才判定后端不可达。间隔从 5 秒放宽到 15 秒后，仍按 3 次会
// 让红条推迟到 45 秒才出现，太迟；降到 2 次即约 30 秒。不降到 1 次是因为部署时
// 的一两秒 502、偶发网络抖动都会失败一次，据此弹红条只会制造噪音。
// How many consecutive failures mark the backend unreachable. With the interval
// relaxed from 5s to 15s, keeping 3 would delay the banner to ~45s; 2 (~30s) is
// the balance. Not 1, because a transient 502 during a deploy or a network blip
// fails once, and a banner for that is just noise.
const ACCOUNTS_FAIL_THRESHOLD = 2

// shallowEqual / keepIfEqual 挪到 ./keepIfEqual（单独可测），见那个文件的说明。
// shallowEqual / keepIfEqual live in ./keepIfEqual now (unit-tested there).

// 保留全部有效信号，过期信号只保留最新的 MAX_EXPIRED 条（按生成时间倒序）。
// Keep all active signals; cap expired ones to the newest MAX_EXPIRED (by created time).
function capExpired(signals: Signal[]): Signal[] {
  let kept = 0
  const ts = (s: Signal) => (s.createdAt ? new Date(s.createdAt).getTime() : 0)
  // 先按生成时间倒序，保证保留的是最新的过期信号 / newest-first so we keep the latest expired
  const ordered = [...signals].sort((a, b) => ts(b) - ts(a))
  const limited = ordered.filter((s) => {
    if (s.status !== 'EXPIRED') return true
    kept += 1
    return kept <= MAX_EXPIRED
  })
  // 恢复原有顺序（保留进入数组的相对次序）/ restore the original ordering
  const allow = new Set(limited)
  return signals.filter((s) => allow.has(s))
}

// WS 收到的信号 / 订单 id → 收到时刻（performance.now）。REST 整份替换时，请求发出之后才经
// WS 到达、快照里却没有（或比快照新）的条目要保留，不能被较早发出的快照抹掉。
// Signal / order ids seen over WS → when (performance.now). A full REST replace keeps
// entries that arrived over WS after the request started and are missing from (or newer
// than) the snapshot, instead of letting an older snapshot wipe them.
const SEEN_KEEP_MS = 120_000
function markSeen(m: Map<string, number>, id: string | undefined) {
  if (!id) return
  const now = performance.now()
  m.set(id, now)
  if (m.size > 500) for (const [k, at] of m) if (now - at > SEEN_KEEP_MS) m.delete(k)
}
function seenSince(m: Map<string, number>, since: number): Set<string> {
  const out = new Set<string>()
  for (const [k, at] of m) if (at >= since) out.add(k)
  return out
}

/**
 * 信号快照并入：快照为准；请求发出后经 WS 收到的（keepIds）以本地那份为准，快照里没有的放最前。
 * Merge a signal snapshot: the snapshot wins, except ids seen over WS after the request
 * started (`keepIds`), whose local copy wins; those missing from the snapshot go on top.
 */
export function mergeSignalSnapshot(prev: Signal[], snapshot: Signal[], keepIds: ReadonlySet<string>): Signal[] {
  if (!keepIds.size) return snapshot
  const byId = new Map(prev.map((x) => [x.id, x]))
  const snapIds = new Set(snapshot.map((x) => x.id))
  const extras = prev.filter((x) => keepIds.has(x.id) && !snapIds.has(x.id))
  const merged = snapshot.map((x) => (keepIds.has(x.id) ? byId.get(x.id) ?? x : x))
  return [...extras, ...merged]
}

export function LiveProvider({ children }: { children: ReactNode }) {
  const { applyRemotePrefs } = usePrefs()
  // 只用它的 refreshUser；套餐与信号一起重拉（见下面 resync 的说明）。
  // Only refreshUser is used here; the plan is resynced alongside the signals.
  const { refreshUser, user } = useAuth()
  const refreshUserRef = useRef(refreshUser)
  refreshUserRef.current = refreshUser
  // 策略信号接口目前只对管理员开放；普通用户每次挂载 / 重连都白拿一个 403。
  // refreshAll 的依赖是空数组（它被好几处 effect 依赖，不能随 user 变），所以角色走 ref。
  // The strategy-signals endpoint is admin-only for now; ordinary users used to eat a
  // 403 on every mount / reconnect. refreshAll has empty deps (several effects depend
  // on it), so the role is read through a ref.
  const isAdmin = user?.role === 'admin'
  const isAdminRef = useRef(isAdmin)
  isAdminRef.current = isAdmin
  const [signals, setSignals] = useState<Signal[]>([])
  const seenSignals = useRef(new Map<string, number>())
  const seenOrders = useRef(new Map<string, number>())
  const [strategySignals, setStrategySignals] = useState<StrategySignal[]>([])
  const [orders, setOrders] = useState<Order[]>([])
  const [positions, setPositions] = useState<Position[]>([])
  const [pendingOrders, setPendingOrders] = useState<PendingOrder[]>([])
  const [positionsLoaded, setPositionsLoaded] = useState(false)
  const [positionsUnavailable, setPositionsUnavailable] = useState(false)
  const [accountFunds, setAccountFunds] = useState<Record<string, number>>({})
  const [accountAdj, setAccountAdj] = useState<Record<string, number>>({})
  // 按账户报价只进外部 store（见 AccountQuotesStoreContext），不进 state：本组件从不按它渲染。
  // Per-account quotes live only in the external store (see AccountQuotesStoreContext), not
  // in state: this component never renders from them.
  const [accountQuotesStore] = useState(() => createSnapshotStore<Record<string, Record<string, Quote>>>({}))
  const [globalQuotes, setGlobalQuotes] = useState<Record<string, Quote>>({})
  const [trends, setTrends] = useState<Record<string, Trend>>({})
  const [activeSymbols, setActiveSymbols] = useState<string[]>([])
  const [accounts, setAccounts] = useState<MT5Account[]>([])
  const [accountLimit, setAccountLimit] = useState<number | null>(null)
  const [brokerLock, setBrokerLock] = useState<BrokerLock | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [backendUnreachable, setBackendUnreachable] = useState(false)
  const [closedTradeTick, setClosedTradeTick] = useState(0)
  const [announcementTick, setAnnouncementTick] = useState(0)
  const [notificationTick, setNotificationTick] = useState(0)
  const refreshNotifications = useCallback(() => {
    setAnnouncementTick((n) => n + 1)
    setNotificationTick((n) => n + 1)
  }, [])

  // 关键请求失败后的补拉计时器 / 退避次数；refreshAll 依赖为空，自调用走 ref。
  // Retry timer / backoff count after a failed critical call; refreshAll has empty deps, so it
  // calls itself through a ref.
  const criticalRetryTimer = useRef<number | undefined>(undefined)
  const criticalRetryAttempt = useRef(0)
  const unmounted = useRef(false)
  const refreshAllRef = useRef<((opts?: RefreshOptions) => Promise<void>) | null>(null)
  useEffect(() => {
    unmounted.current = false
    return () => {
      unmounted.current = true
      window.clearTimeout(criticalRetryTimer.current)
      criticalRetryTimer.current = undefined
    }
  }, [])

  // 首屏 bootstrap 在**渲染阶段**就发出（useState 的初始化函数）：React 先跑子组件的 effect、
  // 后跑这里的，若等到下面的挂载 effect 再发，子组件（订单、胜率卡、公告弹窗、通知铃、到期横幅的
  // /auth/me……）早已各自把请求发出去了，预取就白做了。firstLoad 同步登记预取，子组件的 GET
  // 会先等它回来（api/prefetch.ts）。
  // The first-screen bootstrap starts during render (useState initializer): React runs child
  // effects before this component's, so waiting for the mount effect below would let the
  // children (orders, win-rate card, popup, bell, the expiry banner's /auth/me…) fire their own
  // requests first. firstLoad registers the prefetch synchronously; their GETs wait for it.
  const [initialBoot] = useState(() => (getToken() ? bootstrapApi.firstLoad() : null))
  const firstBootRef = useRef<Promise<BootstrapResponse> | null>(initialBoot)

  const refreshAll = useCallback(async (opts?: RefreshOptions) => {
    // 关键请求单独包一层，除了拿数据还要拿到「这条到底成没成」。其余请求
    // （策略信号、趋势、报价、品种）继续静默吞掉：它们各自失败都属于局部
    // 问题，不能作为「整个后端挂了」的证据。
    // Wrap the critical calls so we learn whether each one actually succeeded,
    // not just what it returned. The rest (strategy signals, trends, quotes,
    // symbols) keep swallowing their errors: any of those failing is a local
    // problem and must not count as evidence that the whole backend is down.
    // 回落值与成功值允许是不同类型（如 brokerLock 成功时是 BrokerLock、失败时
    // 是 null），所以两个类型参数、返回联合类型——写成同一个 T 会逼着回落值去
    // 迁就成功值的类型，反而要在调用处硬转。
    // The fallback may have a different type from the success value (brokerLock
    // is a BrokerLock on success and null on failure), hence two type parameters
    // and a union return — collapsing both into one T would force the fallback to
    // match the success type and push a cast to every call site.
    const settle = <T, F>(p: Promise<T>, fallback: F) =>
      p
        .then((value): { ok: boolean; value: T | F } => ({ ok: true, value }))
        .catch((): { ok: boolean; value: T | F } => ({ ok: false, value: fallback }))

    const startedAt = performance.now()
    const skipQuotes = opts?.quotes === false
    const skipSymbols = opts?.symbols === false
    const done = Promise.resolve()

    // bootstrap 失败（含 404 旧后端）只是回退逐个请求，绝不算「后端不可达」。
    // A failed bootstrap (incl. 404 on an old backend) just falls back; never "unreachable".
    // 首屏那一次用渲染阶段就发出去的 firstLoad（带 extras，见下面 firstBootRef），只用一次。
    // The first-screen call reuses the firstLoad started during render (with extras), once.
    const firstBoot = opts?.bootstrap === true ? firstBootRef.current : null
    if (firstBoot) firstBootRef.current = null
    const bootP: Promise<BootstrapResponse | null> = opts?.bootstrap === true
      ? (firstBoot ?? bootstrapApi.get()).then((b) => (b && typeof b === 'object' ? b : null)).catch(() => null)
      : Promise.resolve(null)
    const sect = <K extends 'signals' | 'accounts' | 'trends' | 'quotes' | 'symbols'>(key: K) =>
      bootP.then((b) => (b ? pickBootstrapSection(b, key) : null))

    const sigP = sect('signals').then((v) => (v ? { ok: true, value: v } : settle(signalApi.list(), { signals: [] as Signal[] })))
    const accP = sect('accounts').then((v) =>
      v ? { ok: true, value: v } : settle(accountApi.list(), { accounts: [] as MT5Account[], accountLimit: null, brokerLock: null as BrokerLock | null }),
    )

    // 其余请求各自「到一个画一个」：不再等 7 个全回来才 setState / setLoaded。每份都走
    // keepIfEqual（refreshAll 在重连、回前台、下单后都会跑，接口回来的永远是新对象）；
    // 失败一律保留现有数据（一次网络抖动不该把已有列表 / 趋势 / 报价清空）。
    // The rest render as each arrives instead of waiting for all seven. Each goes through
    // keepIfEqual (refreshAll runs on reconnect, resume and after placing, and responses are
    // always fresh objects); a failure keeps the existing data, since one blip must not wipe it.
    const rest: Promise<unknown>[] = [
      // 目前仅管理员可用（功能内部试用中）；非管理员根本不发这个请求。
      // Admin-only for now; non-admins don't send the request at all.
      isAdminRef.current
        ? strategyApi.signals(20).then((r) => setStrategySignals((prev) => keepIfEqual(prev, r.signals))).catch(() => {})
        : done,
      orderApi.list().then((r) => setOrders((prev) => mergeOrderSnapshot(prev, r.orders, seenSince(seenOrders.current, startedAt)))).catch(() => {}),
      sect('trends')
        .then((v) => v ?? trendApi.list())
        .then((r) => setTrends((prev) => keepIfEqual(prev, Object.fromEntries((r.trends || []).map((t) => [t.symbol, t])))))
        .catch(() => {}),
      sect('quotes')
        .then((v) => (v ? { r: v, boot: true } : skipQuotes ? null : quoteApi.list().then((r) => ({ r, boot: false }))))
        .then((x) => {
          if (!x) return
          const fresh = Object.fromEntries((x.r.quotes || []).map((q) => [q.symbol, q]))
          if (x.boot) {
            gotGlobalQuotes.current = true // bootstrap 已带报价，免 3 秒 REST 兜底 / no 3s REST fallback needed
            // 与 WS 已到的帧合并，WS 更新者优先 / merge under any WS frames already applied
            setGlobalQuotes((prev) => keepIfEqual(prev, { ...fresh, ...prev }))
          } else {
            setGlobalQuotes((prev) => keepIfEqual(prev, fresh))
          }
        })
        .catch(() => {}),
      skipSymbols
        ? done
        : sect('symbols')
            .then((v) => v ?? symbolApi.list())
            .then((r) => setActiveSymbols((prev) => keepIfEqual(prev, r.symbols || [])))
            .catch(() => {}),
    ]

    // 骨架屏 / backendUnreachable 只等信号 + 账户：它们本来就是「后端不可达」的判据。
    // Skeleton and backendUnreachable wait only for signals + accounts — the unreachable test.
    const [sig, acc] = await Promise.all([sigP, accP])

    // 两条关键请求都失败才判定后端不可达。选这两条是因为它们覆盖面最广：
    // 一条读全站共享数据、一条读该用户私有数据，两条都打不通，几乎不可能是
    // 单个端点的问题。凭证失效（401）不会走到这里——client.ts 收到 401 会清
    // 登录态并跳登录页，根本不会停留在应用内。
    // Only when both critical calls fail do we call the backend unreachable. These two are
    // chosen for breadth: one reads shared site-wide data, the other this user's private data,
    // and both failing at once is very unlikely to be a single endpoint's fault. An expired
    // credential never reaches this path — a 401 makes client.ts clear the session and bounce
    // to login.
    setBackendUnreachable(!sig.ok && !acc.ok)

    // 失败的那条保留现有数据，不再用 [] / null 回落值覆盖——重连 / 回前台的整份重拉
    // 遇上一次网络抖动，不该把已有信号、账号、账号上限与券商锁定清空。
    // A failed call keeps the existing data instead of overwriting it with the []/null
    // fallback — one blip during a reconnect / resume resync must not wipe signals, accounts,
    // the account limit or the broker lock.
    if (sig.ok) {
      const keep = seenSince(seenSignals.current, startedAt)
      setSignals((prev) => keepIfEqual(prev, capExpired(mergeSignalSnapshot(prev, sig.value.signals, keep))))
    }
    if (acc.ok) {
      setAccounts((prev) => keepIfEqual(prev, acc.value.accounts))
      setAccountLimit(acc.value.accountLimit)
      setBrokerLock((prev) => keepIfEqual(prev, acc.value.brokerLock))
    }
    setLoaded(true)

    // 关键请求失败则退避后补拉（不拉报价 / 品种，见 RefreshOptions）；成功即复位。
    // A failed critical call schedules a backed-off retry (no quotes / symbols, see
    // RefreshOptions); success resets the backoff.
    window.clearTimeout(criticalRetryTimer.current)
    criticalRetryTimer.current = undefined
    if (sig.ok && acc.ok) {
      criticalRetryAttempt.current = 0
    } else if (!unmounted.current) {
      const delay = Math.min(CRITICAL_RETRY_MAX_MS, CRITICAL_RETRY_BASE_MS * 2 ** criticalRetryAttempt.current)
      criticalRetryAttempt.current += 1
      criticalRetryTimer.current = window.setTimeout(() => {
        criticalRetryTimer.current = undefined
        void refreshAllRef.current?.({ quotes: false, symbols: false })
      }, delay)
    }

    // 保住「返回即全部完成」：refreshAll 的调用方 await 它。
    // Keep "returns once everything is done": callers await refreshAll.
    await Promise.all(rest)
  }, [])
  useEffect(() => {
    refreshAllRef.current = refreshAll
  }, [refreshAll])

  // 首屏不拉 /quotes（WS 鉴权后补推），/symbols 照拉——它的顺序是 EA 的 InpSymbols 顺序，
  // 而 GLOBAL_QUOTES 分支补进来的是字母序，首屏别让品种顺序跳。
  // First screen skips /quotes (the WS pushes it after auth) but keeps /symbols: its order is the
  // EA's InpSymbols order while the GLOBAL_QUOTES branch appends alphabetically.
  useEffect(() => {
    refreshAll({ quotes: false, bootstrap: true })
  }, [refreshAll])

  // 兜底：从挂载起计时。WS 可能一直连不上（某些代理），此时仍要用 REST 拿到报价。
  // Fallback timed from mount: the WS may never connect (some proxies), and REST must still
  // supply quotes then.
  const gotGlobalQuotes = useRef(false)
  const gotAccountQuotes = useRef(false)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (gotGlobalQuotes.current) return
      quoteApi
        .list()
        .then((r) => {
          if (gotGlobalQuotes.current) return
          const fromRest = Object.fromEntries((r.quotes || []).map((q) => [q.symbol, q]))
          setGlobalQuotes((prev) => keepIfEqual(prev, { ...fromRest, ...prev }))
        })
        .catch(() => {})
    }, QUOTES_FALLBACK_MS)
    return () => window.clearTimeout(timer)
  }, [])

  const upsertOrder = useCallback((o: Order) => {
    markSeen(seenOrders.current, o.id)
    setOrders((prev) => upsertOrderList(prev, o))
  }, [])

  const refreshOrders = useCallback(async () => {
    const startedAt = performance.now()
    try {
      const r = await orderApi.list()
      setOrders((prev) => mergeOrderSnapshot(prev, r.orders, seenSince(seenOrders.current, startedAt)))
    } catch {
      /* 保留现有列表，回执仍会经 WS ORDER_UPDATE 到达 / keep the list; receipts still arrive over WS */
    }
  }, [])

  // 挂载时不是管理员、之后才确认是（没有本地缓存的用户资料晚到）：补拉一次策略信号。
  // 首次运行跳过——挂载那次 refreshAll 已经按当时的角色处理过了。
  // Role confirmed as admin only after mount (no cached profile): fetch the strategy
  // signals once. The first run is skipped — mount's refreshAll already handled it.
  const adminEffectRan = useRef(false)
  useEffect(() => {
    if (!adminEffectRan.current) { adminEffectRan.current = true; return }
    if (!isAdmin) return
    strategyApi.signals(20)
      .then((r) => setStrategySignals((prev) => keepIfEqual(prev, r.signals)))
      .catch(() => {})
  }, [isAdmin])

  // 「掉过线」之后的整份重拉。此前所有数据只在挂载时拉一次，之后全靠 WS 增量推送：
  // 断线期间推过来的 SIGNAL_NEW / SIGNAL_EXPIRED / ORDER_UPDATE 全部丢失，重连后
  // 服务端只补推持仓与报价（ws.py），信号列表就此停在断线前那一刻。网页版每次打开
  // 都重新挂载，撞不上；安卓 App 的页面一活好几天，后台期间产生的信号在 App 里永远
  // 看不到，用户看到的就是"网页有信号、App 没有"。
  // 套餐搭同一趟车：`user.plan` 同样只在 Layout 挂载时刷过一次（PlanExpiryBanner），
  // 试用到期后 App 里缓存的仍是 PRO，而后端已按 FREE 只回过期信号，前端再按 PRO 把
  // 过期的全部藏掉——网格直接为空，这是同一类"从不重载"的病。
  // Full resync after having been disconnected. Everything used to be fetched
  // once on mount and then live on WS deltas alone: every SIGNAL_NEW /
  // SIGNAL_EXPIRED / ORDER_UPDATE pushed while disconnected is lost, and on
  // reconnect the server re-pushes only positions and quotes (ws.py), so the
  // signal list stays frozen at the moment the socket died. The web remounts on
  // every open and never hits this; the Android WebView lives for days, so any
  // signal fired while it was backgrounded never shows up there — "the web has
  // signals, the app doesn't". The plan rides along: `user.plan` was likewise
  // refreshed once on Layout mount (PlanExpiryBanner); after a trial expires the
  // app still holds PRO while the backend serves FREE's expired-only list, which
  // the PRO-side filter hides entirely — an empty grid from the same
  // never-reloads disease.
  const resync = useCallback(async () => {
    // 报价 / 品种不重拉：WS 鉴权后已补推，见 RefreshOptions。
    // No quotes / symbols refetch: the WS re-pushes them after auth (see RefreshOptions).
    await Promise.all([refreshAll({ quotes: false, symbols: false }), refreshUserRef.current()])
  }, [refreshAll])

  // 兜底轮询：每 90 秒刷新一次活跃品种列表，只为发现 EA 在 InpSymbols 里「删掉」的品种
  // ——新增品种由 GLOBAL_QUOTES 分支第一条报价一到就补进，不靠它。后台（含 App 壳报告的
  // 后台）跳过，回前台立即补一次（2 秒去重）。
  // Fallback polling: refresh the active-symbol list every 90s, only to spot symbols the EA
  // removed from InpSymbols — additions are folded in by the GLOBAL_QUOTES branch on the first
  // quote and don't rely on this. Skipped while backgrounded (including as reported by the App
  // shell); refetches on return to the foreground (2s de-dupe).
  usePollWhileVisible(
    () => {
      // 把 Promise 交回去：失败时 usePollWhileVisible 记下，回前台立刻重拉。
      // Hand the Promise back: on failure usePollWhileVisible retries on return to the foreground.
      return symbolApi.list().then((r) => setActiveSymbols((prev) => keepIfEqual(prev, r.symbols || [])))
    },
    SYMBOLS_POLL_MS,
    [],
    { immediate: false },
  )

  // 兜底轮询（间隔见 ACCOUNTS_POLL_MS / ACCOUNTS_POLL_WS_MS）：发现新绑定的账号，并兜住
  // 偶发丢失的 WS 推送。在线状态与余额的实时性由推送负责，不依赖这条轮询：账号掉线由后端
  // ~7s 在线窗口加离线检测任务在数秒内置灰。WS 在线 60 秒、断开 15 秒；间隔通过 ref 现读，
  // WS 抖动不会重跑 effect。页面在后台跳过，回前台立即补一次。
  // 会话中途后端挂掉时，refreshAll 不会再跑（它只在挂载与少数动作时触发），所以
  // 那条判据覆盖不到。这条轮询是全站最稳定的心跳，连续失败即可作为第二条证据；
  // 阈值见 ACCOUNTS_FAIL_THRESHOLD，任一次成功立刻复位。
  // Fallback polling: spots newly bound accounts and covers the occasional dropped WS push.
  // Liveness and balances come from pushes, not this poll. 60s with the WS up, 15s while down;
  // the interval is read through a ref so a flapping WS never re-runs the effect. Skipped while
  // backgrounded, refetches on return. A mid-session outage isn't covered by refreshAll's check,
  // so a run of failures here is the second piece of evidence (ACCOUNTS_FAIL_THRESHOLD; any
  // success resets it).
  const accountFailStreak = useRef(0)
  const wsConnectedRef = useRef(false)
  const pollAccounts = useCallback(() => {
    return accountApi
      .list()
      .then((r) => {
        accountFailStreak.current = 0
        setBackendUnreachable(false)
        setAccounts((prev) => keepIfEqual(prev, r.accounts))
      })
      .catch((e) => {
        accountFailStreak.current += 1
        if (accountFailStreak.current >= ACCOUNTS_FAIL_THRESHOLD) setBackendUnreachable(true)
        throw e
      })
  }, [])
  usePollWhileVisible(
    pollAccounts,
    () => (wsConnectedRef.current ? ACCOUNTS_POLL_WS_MS : ACCOUNTS_POLL_MS),
    [],
    { immediate: false },
  )

  // 持仓帧：App 在后台时不应用，只记住最新一帧，回前台立刻补上。与 QUOTES 的后台丢帧
  // 同一思路，但持仓不能直接丢：回前台后不保证马上又来一帧，丢了就可能停在旧状态上
  // （例如后台期间刚平掉的仓还显示着）。首帧照收，positionsLoaded 才会翻成 true。
  // Positions frames: while backgrounded they aren't applied, only the latest is kept and
  // it is applied the moment we return. Same idea as QUOTES' background drop, but
  // positions can't simply be dropped: another frame isn't guaranteed right after the
  // return, so a dropped one could leave a stale state (a position closed while away
  // still showing). The first frame is always applied so positionsLoaded flips.
  const gotPositions = useRef(false)
  const stashedPositions = useRef<{ data: Position[]; funds: Record<string, number> } | null>(null)
  // 服务器最近一帧的原样数据 + 叠加层（见 optimisticRows.ts）。state 里放的是两者合成后的结果。
  // The server's latest frames as sent, plus the optimistic overlays; state holds the merge.
  const serverPositions = useRef<Position[]>([])
  const serverPending = useRef<PendingOrder[]>([])
  const posOverlay = useRef(createOverlay<Position>())
  const pendOverlay = useRef(createOverlay<PendingOrder>())
  const applyPositions = useCallback((data: Position[], funds: Record<string, number>) => {
    serverPositions.current = data
    const merged = overlayRows(data, posOverlay.current, Date.now())
    setPositions((prev) => keepIfEqual(prev, merged))
    setPositionsLoaded(true)
    setAccountFunds((prev) => keepIfEqual(prev, funds))
  }, [])
  const applyPending = useCallback((data: PendingOrder[]) => {
    serverPending.current = data
    const merged = overlayRows(data, pendOverlay.current, Date.now())
    setPendingOrders((prev) => keepIfEqual(prev, merged))
  }, [])
  // 叠加层变了（加 / 减一行，或到期）就拿服务器最近一帧重新合一次。
  // Re-merge against the latest server frames whenever the overlay changes or expires.
  const overlayTimer = useRef<number | undefined>(undefined)
  const remerge = useCallback(() => {
    const now = Date.now()
    const pos = overlayRows(serverPositions.current, posOverlay.current, now)
    const pend = overlayRows(serverPending.current, pendOverlay.current, now)
    setPositions((prev) => keepIfEqual(prev, pos))
    setPendingOrders((prev) => keepIfEqual(prev, pend))
    window.clearTimeout(overlayTimer.current)
    overlayTimer.current = undefined
    const live = posOverlay.current.added.size + posOverlay.current.removed.size
      + pendOverlay.current.added.size + pendOverlay.current.removed.size
    if (live > 0) overlayTimer.current = window.setTimeout(() => remergeRef.current(), OPTIMISTIC_TTL_MS + 50)
  }, [])
  const remergeRef = useRef(remerge)
  remergeRef.current = remerge
  useEffect(() => () => window.clearTimeout(overlayTimer.current), [])
  const applyReceipt = useCallback((order: Order, sltp?: SlTp) => {
    const r = rowFromReceipt(order, sltp)
    if (!r) return
    const key = rowKey(r.row)
    if (!key) return
    if (r.kind === 'position') {
      if (serverPositions.current.some((p) => rowKey(p) === key)) return
      posOverlay.current.added.set(key, { item: r.row, at: Date.now() })
    } else {
      if (serverPending.current.some((p) => rowKey(p) === key)) return
      pendOverlay.current.added.set(key, { item: r.row, at: Date.now() })
    }
    remerge()
  }, [remerge])
  const dropRow = useCallback((kind: 'position' | 'pending', row: { ticket?: number | null; login?: string | null }) => {
    const key = rowKey(row)
    if (!key) return
    const ov = kind === 'position' ? posOverlay.current : pendOverlay.current
    // 还没被服务器确认过的乐观行：直接撤掉就是了 / an unconfirmed optimistic row just goes
    if (ov.added.delete(key)) {
      remerge()
      return
    }
    ov.removed.set(key, Date.now())
    remerge()
  }, [remerge])
  useEffect(() => onForeground(() => {
    const s = stashedPositions.current
    if (!s) return
    stashedPositions.current = null
    applyPositions(s.data, s.funds)
  }, 0), [applyPositions])

  const [accountQuoteStash] = useState(() => createLatestStash<Quote>((q) => `${q.login ?? ''}|${q.symbol}`))
  const [globalQuoteStash] = useState(() => createLatestStash<Quote>((q) => q.symbol))
  const applyAccountQuotes = useCallback((list: Quote[]) => {
    const next = { ...accountQuotesStore.get() }
    for (const q of list) {
      if (!q.login) continue
      next[q.login] = { ...next[q.login], [q.symbol]: q }
    }
    accountQuotesStore.set(next)
  }, [accountQuotesStore])
  const applyGlobalQuotes = useCallback((list: Quote[]) => {
    setGlobalQuotes((prev) => {
      const next = { ...prev }
      for (const q of list) next[q.symbol] = q
      return next
    })
    // 顺带把没见过的新品种加进活跃列表——EA 新增品种后不用等轮询，
    // 第一条报价一到就能立刻出现。移除品种仍靠轮询的活跃窗口过期判定。
    // Also fold any never-seen symbol into the active list — a symbol the
    // EA newly starts pushing shows up the instant its first quote
    // arrives, instead of waiting for the 20s poll. Removal still relies
    // on the poll's freshness-window expiry.
    setActiveSymbols((prev) => {
      const fresh = list.map((q) => q.symbol).filter((s) => !prev.includes(s))
      return fresh.length === 0 ? prev : [...prev, ...fresh].sort()
    })
  }, [])
  // 回前台：把后台期间攒下的最新报价一次补上（见 latestStash）。
  // 切走久了后端会停发报价，那一段由它在收到前台 PING 时补发快照（ws.py）。
  // Back to foreground: apply the latest quotes kept while hidden (see latestStash). After a longer
  // absence the backend stops sending quotes; it re-sends the snapshot on our foreground PING (ws.py).
  useEffect(() => onForeground(() => {
    const acc = accountQuoteStash.take()
    if (acc.length) applyAccountQuotes(acc)
    const glob = globalQuoteStash.take()
    if (glob.length) applyGlobalQuotes(glob)
  }, 0), [accountQuoteStash, globalQuoteStash, applyAccountQuotes, applyGlobalQuotes])

  const handleMessage = useCallback((msg: WSMessage) => {
    switch (msg.type) {
      case 'SIGNAL_NEW': {
        // 按 id 去重：重连 / 重放可能把同一条再推一次，替换旧的而不是叠两条。
        // Dedupe by id: a reconnect / replay may push the same signal again; replace it.
        const sig = msg.data as Signal
        markSeen(seenSignals.current, sig?.id)
        setSignals((prev) => capExpired([sig, ...prev.filter((s) => s.id !== sig.id)]))
        break
      }
      case 'SIGNAL_EXPIRED': {
        // 信号到期：置为 EXPIRED，前端置灰并禁用下单 / mark expired, grey out & disable
        const { id } = msg.data as { id: string }
        markSeen(seenSignals.current, id)
        setSignals((prev) =>
          capExpired(prev.map((s) => (s.id === id ? { ...s, status: 'EXPIRED' as const } : s)))
        )
        break
      }
      case 'STRATEGY_SIGNAL':
        // 命中即推：与 SIGNAL_NEW 同样的"新增插到最前"模式,只是没有过期概念
        // (个人策略信号不会像平台信号那样被标记 EXPIRED)。
        // Pushed on fire, same "prepend" pattern as SIGNAL_NEW — no expiry
        // concept here (personal strategy signals are never marked EXPIRED
        // the way platform signals are).
        setStrategySignals((prev) => [msg.data as StrategySignal, ...prev].slice(0, 50))
        break
      case 'ANNOUNCEMENT_NEW':
        setAnnouncementTick((n) => n + 1)
        break
      case 'ECON_UPDATE':
        // 财经日历补上了公布值：帧里不带内容，日历视图各自重拉（api/econEvents.ts）
        // A calendar figure landed; payload-free, each calendar view refetches (api/econEvents.ts)
        notifyEconUpdate()
        break
      case 'NOTIFICATION_NEW':
        // 帧里不带内容，只是「去重拉一次」的信号——渲染字段由 /notifications/feed
        // 一处提供，不在 WS 帧里再抄一份。
        // The frame carries no payload: it's a "refetch now" signal, keeping the
        // render fields in /notifications/feed alone rather than duplicated here.
        setNotificationTick((n) => n + 1)
        break
      case 'PUSH_FALLBACK':
        // 收不到推送的设备（大陆连不上 FCM）才会真的弹——判定全在后端，这台设备
        // 有没有推送订阅的判断在 showFallbackNotification 里，见那个文件的头注释。
        // 有订阅的 Web / PWA 用户走到这里是空操作，行为一个字节不变。
        void showFallbackNotification(msg.data)
        break
      case 'ORDER_UPDATE': {
        const updated = msg.data as Order
        markSeen(seenOrders.current, updated?.id)
        setOrders((prev) => upsertOrderList(prev, updated))
        break
      }
      case 'POSITIONS': {
        const data = (msg.data as Position[]) || []
        // funds 与 data 同拍，账户卡片因此能和持仓表用同一份浮盈。
        // 整表替换而非合并：后端只下发"有持仓的账号"，合并会让已平完仓的账号
        // 停在旧浮盈上。
        // funds arrives on the same tick, so the account card shares the
        // positions table's numbers. Replace rather than merge: the backend only
        // sends accounts that have positions, so merging would leave a stale
        // figure on an account whose last position just closed.
        const nextFunds: Record<string, number> = {}
        for (const f of msg.funds || []) {
          if (!f?.login || typeof f.profit !== 'number') continue
          nextFunds[f.login] = f.profit
        }
        // App 在后台：只记下最新一帧，回前台由上面的 onForeground 补上；首帧照收。
        // Backgrounded: keep only the latest frame, applied on return by the onForeground
        // above; the first frame is always applied.
        if (gotPositions.current && isAppHidden()) {
          stashedPositions.current = { data, funds: nextFunds }
          break
        }
        gotPositions.current = true
        stashedPositions.current = null
        applyPositions(data, nextFunds)
        // 收到真实的一帧就说明读得到了（断线兜底读的那种行自带 stale 标记，另行提示）。
        // A real frame means reads work again (fallback rows carry their own stale flag).
        setPositionsUnavailable(false)
        break
      }
      case 'POSITIONS_STATUS': {
        // 后端：持仓连续读不到（unavailable）/ 恢复了（ok）。读不到时也算「已有定论」，
        // 不再转骨架屏，而是显示「暂时读不到」。
        // Backend: position reads keep failing (unavailable) / recovered (ok). Unavailable
        // also settles positionsLoaded so the page shows "can't read" instead of a skeleton.
        const unavailable = msg.state === 'unavailable'
        setPositionsUnavailable(unavailable)
        if (unavailable) setPositionsLoaded(true)
        break
      }
      case 'PENDING_ORDERS': {
        // 整表替换（与 POSITIONS 同一语义）：后端推的是该用户全部账号的挂单快照。
        // 只有真收到这一帧才替换——旧版桥接不上报挂单时后端根本不推，前端保留
        // 现有列表而不是清空。/ Whole-table replace, same as POSITIONS. The frame only
        // arrives when a channel actually reported, so an old bridge that reports no
        // pending orders leaves the list alone instead of blanking it.
        applyPending((msg.data as PendingOrder[]) || [])
        break
      }
      case 'QUOTES': {
        // 按交易商账户区分的报价（下单确认页用），合并变化项到现有快照
        // Per-broker-account quotes (order-confirmation pages), merge changed
        // entries into the snapshot
        const list = (msg.data as Quote[]) || []
        if (list.length === 0) break
        // App 在后台：先存着每个品种的最新一条，不重渲染，回前台再补；首份快照照收。
        // Backgrounded: keep the latest per symbol without re-rendering, applied on return; the
        // first snapshot is always applied.
        if (gotAccountQuotes.current && isAppHidden()) {
          accountQuoteStash.put(list)
          break
        }
        gotAccountQuotes.current = true
        applyAccountQuotes([...accountQuoteStash.take(), ...list])
        break
      }
      case 'GLOBAL_QUOTES': {
        // 全站统一展示报价（EA 推送），合并变化的报价到现有快照
        // Site-wide display quotes (EA-pushed); merge changed entries into the snapshot
        const list = (msg.data as Quote[]) || []
        if (list.length === 0) break
        if (gotGlobalQuotes.current && isAppHidden()) {
          globalQuoteStash.put(list)
          break
        }
        gotGlobalQuotes.current = true
        applyGlobalQuotes([...globalQuoteStash.take(), ...list])
        break
      }
      case 'TREND_UPDATE': {
        // 某品种多周期趋势变化：按 symbol 覆盖最新快照 / overwrite the latest trend snapshot by symbol
        const t = msg.data as Trend
        if (!t?.symbol) break
        setTrends((prev) => ({ ...prev, [t.symbol]: t }))
        break
      }
      case 'PREFS_UPDATE': {
        // 其它设备保存了偏好（如画线）：实时应用到本设备 / another device saved prefs (e.g. drawings)
        applyRemotePrefs((msg.data as Record<string, unknown>) || {})
        break
      }
      case 'CHART_DRAWINGS_UPDATE': {
        // 某品种的画线刚被保存（可能是本设备）：只转成 window 事件，画线层自己决定要不要重拉。
        // A symbol's drawings were just saved (maybe by this device): re-dispatch as a window
        // event; the drawing layer decides whether to refetch. See utils/chartDrawingsEvents.
        const d = msg.data as { symbol?: unknown; updatedAt?: unknown } | undefined
        if (!d || typeof d.symbol !== 'string') break
        emitChartDrawingsUpdate({
          symbol: d.symbol,
          updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : null,
        })
        break
      }
      case 'CHART_LAYOUTS_UPDATE': {
        // 图表布局被写了（本机或别的设备）：转成 window 事件，布局 hook 自己重拉。见 components/charts/layout/layoutEvents。
        // A chart layout was written (here or elsewhere): re-dispatch as a window event; the layout hook refetches.
        const d = msg.data as { id?: unknown } | undefined
        emitChartLayoutsUpdate({ id: d && typeof d.id === 'string' ? d.id : null })
        break
      }
      case 'CHART_ALERTS_UPDATE':
        // 警报列表变了（本机或别的设备，或刚触发）：警报 store 自己重拉。
        // The alert list changed (here, elsewhere, or a fire): the alert store refetches.
        emitChartAlertsUpdate()
        break
      case 'CHART_ALERT_FIRED': {
        const d = msg.data as Partial<ChartAlertFired> | undefined
        if (!d || typeof d.id !== 'string' || typeof d.symbol !== 'string') break
        emitChartAlertFired({
          id: d.id, symbol: d.symbol, price: Number(d.price), message: String(d.message ?? ''),
          firedAt: String(d.firedAt ?? ''), status: (d.status ?? 'active') as ChartAlertFired['status'],
        })
        break
      }
      case 'CLOSED_TRADE_NEW':
        // 后端刚记下一笔新平仓（Bridge 上报或 Gateway 扫描）。消息不带数据，
        // 只是催订阅方重拉，省得等 45 秒轮询。
        // A new closed trade just landed (bridge report or gateway scan). The
        // message carries no payload — it just nudges subscribers to refetch.
        setClosedTradeTick((n) => n + 1)
        break
      case 'ACCOUNT_FUNDS': {
        // gateway 资金刷新：就地更新余额 / 净值 / 保证金，并记下 adj（见 AccountAdjContext）。
        // 以前净值只靠 60 秒一次的 /bridge/accounts 轮询，比持仓浮盈落后一分多钟。
        // Gateway funds refresh: update balance / equity / margin in place and keep adj.
        // Equity used to come only from the 60s /bridge/accounts poll, a minute behind.
        const data = msg.data as Record<string, AccountFundsPush> | undefined
        if (!data) break
        setAccounts((prev) => keepIfEqual(prev, applyAccountFunds(prev, data)))
        setAccountAdj((prev) => {
          const next = { ...prev }
          for (const [login, f] of Object.entries(data)) {
            if (typeof f?.adj === 'number') next[login] = f.adj
          }
          return keepIfEqual(prev, next)
        })
        break
      }
      case 'ACCOUNTS_STATUS': {
        // 账号在线状态或余额发生变化。两者都直接就地更新：
        // 余额随消息带过来，不必为了拿它再请求一次 /bridge/accounts。
        // Account liveness or balance changed. Both are applied in place; the
        // balance rides along, so no extra /bridge/accounts request is needed.
        // gateway 账号不吃这条消息里的在线名单，见 applyAccountsStatus。
        // Gateway accounts ignore this message's online list; see applyAccountsStatus.
        const data = msg.data as { onlineLogins?: string[]; balances?: Record<string, number> }
        setAccounts((prev) =>
          keepIfEqual(prev, applyAccountsStatus(prev, data?.onlineLogins, data?.balances)),
        )
        break
      }
    }
  }, [applyRemotePrefs, applyPositions, applyAccountQuotes, applyGlobalQuotes, accountQuoteStash, globalQuoteStash])

  const wsConnected = useClientSocket(handleMessage, user?.id ?? null)
  wsConnectedRef.current = wsConnected
  // WS 一断立刻补一次账号轮询并回到 15 秒节奏（间隔由 ref 现读）。
  // On a WS drop poll accounts at once; the interval falls back to 15s (read via the ref).
  const prevWsConnected = useRef(false)
  useEffect(() => {
    // 失败已在 pollAccounts 里计数；这里没人等结果，吞掉免得成为未处理的 rejection。
    // The failure is already counted inside pollAccounts; nobody awaits it here, so swallow it.
    if (prevWsConnected.current && !wsConnected) pollAccounts().catch(() => {})
    prevWsConnected.current = wsConnected
  }, [wsConnected, pollAccounts])

  // 重连成功（不是首次连上）就整份重拉——首次连接由挂载那次 refreshAll 覆盖。
  // 心跳判死的僵尸连接也走这里：dropDeadConnection → 新连接 AUTH_OK → 此处。
  // Resync on every reconnect (not the first connection — mount already fetched).
  // A zombie declared dead by the heartbeat lands here too: dropDeadConnection →
  // fresh AUTH_OK → this effect.
  const sawConnection = useRef(false)
  useEffect(() => {
    if (!wsConnected) return
    const reconnected = sawConnection.current
    sawConnection.current = true
    if (!reconnected) return
    // 重连触发的重拉随机延迟 0~4 秒摊平尖峰（首连与手动重试、回前台的重拉都不加）。
    // Random 0–4s delay on reconnect-triggered resyncs to flatten the surge (not applied to the
    // first connect, manual retries or the resume resync).
    const timer = window.setTimeout(() => void resync(), Math.random() * RECONNECT_RESYNC_JITTER_MS)
    return () => window.clearTimeout(timer)
  }, [wsConnected, resync])

  // 切回前台且隐藏够久（RESUME_RESYNC_AFTER_MS）也整份重拉。与上面那条会在同一次
  // 回前台时先后各跑一次（先这条，几秒后重连那条），两轮都是轻请求；不去合并，
  // 因为两者的语义不同：这条兜的是"连接没断但世界变了"（套餐到期、别的设备改了
  // 东西），上面那条兜的是"断线期间漏掉的推送"。
  // Also resync on returning to the foreground after a long enough absence. On
  // one resume both may run (this one first, the reconnect one seconds later);
  // both are light, and they are deliberately not merged because they cover
  // different things: this one "the socket held but the world changed" (plan
  // expiry, edits elsewhere), the other "pushes missed while disconnected".
  useEffect(() => {
    let hiddenAt: number | null = null
    // 后台信号有三路：visibilitychange、App 壳的 apppack:background / apppack:foreground。
    // 用 hiddenAt 是否为空天然去重：第一路回前台就清掉，后面几路不会再重拉一次。
    // Three background signals: visibilitychange and the App shell's apppack:background /
    // apppack:foreground. hiddenAt being null de-duplicates naturally: the first return clears it.
    const onHide = () => {
      if (hiddenAt == null) hiddenAt = Date.now()
    }
    const onShow = () => {
      if (hiddenAt != null && Date.now() - hiddenAt >= RESUME_RESYNC_AFTER_MS) void resync()
      hiddenAt = null
    }
    const onVisibility = () => (document.hidden ? onHide() : onShow())
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener(APP_BACKGROUND_EVENT, onHide)
    window.addEventListener(APP_FOREGROUND_EVENT, onShow)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener(APP_BACKGROUND_EVENT, onHide)
      window.removeEventListener(APP_FOREGROUND_EVENT, onShow)
    }
  }, [resync])

  // 曾经连上过之后又断开，才提示"已断线"，避免首次连接前的瞬间误报。
  //
  // 用 state 而不是「渲染期写 ref」：`if (wsConnected) ref.current = true` 是渲染
  // 阶段的副作用，StrictMode 的双渲染下结果侥幸正确，但并发特性（useTransition /
  // Suspense 重放）会在一次被丢弃的渲染里就把它置真，断线横幅因此可能早一拍出现。
  // 置真是单向的，所以 setState 只在第一次连上时跑一次，不会多出渲染轮次。
  //
  // State rather than a ref written during render: `if (wsConnected)
  // ref.current = true` is a render-phase side effect. It happens to survive
  // StrictMode's double render, but under concurrent features (useTransition,
  // Suspense replays) a discarded render would already have flipped it, making
  // the offline banner appear a beat early. The flag is one-way, so this
  // setState runs exactly once — on the first successful connection — and adds
  // no repeated render passes.
  const [everConnected, setEverConnected] = useState(false)
  useEffect(() => {
    if (wsConnected) setEverConnected(true)
  }, [wsConnected])
  // 一次都没连上也要提示：以前判据只有 everConnected，于是「打开页面就连不上」（弱网、
  // 代理拦了 WebSocket）的用户永远看不到横幅，只看到一页不动的报价。挂载满
  // WS_FIRST_CONNECT_GRACE_MS 之后，没连上就算断线。
  // Warn even when it never connected: with everConnected as the only test, a user
  // whose socket failed from the start (weak network, a proxy blocking WebSockets)
  // never saw the banner, just quotes that never moved. After
  // WS_FIRST_CONNECT_GRACE_MS from mount, not connected counts as disconnected.
  const [connectGraceOver, setConnectGraceOver] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setConnectGraceOver(true), WS_FIRST_CONNECT_GRACE_MS)
    return () => window.clearTimeout(timer)
  }, [])
  const wsDisconnected = (everConnected || connectGraceOver) && !wsConnected

  // 持仓「已加载」的两条兜底（正常路径是收到 POSITIONS 帧，见 handleMessage）：
  // ① 连上后 POSITIONS_AFTER_CONNECT_MS 仍没有持仓帧 → 后端缓存为空，即没有持仓；
  // ② 挂载满 POSITIONS_MOUNT_FALLBACK_MS 仍没定论（一直连不上）→ 按空处理，别让
  //    骨架屏永远转下去；断线横幅同时在告诉用户数据可能过时。
  // Two fallbacks for "positions loaded" (the normal path is a POSITIONS frame):
  // connected for POSITIONS_AFTER_CONNECT_MS with no frame → the backend cache is
  // empty, i.e. no positions; still undecided POSITIONS_MOUNT_FALLBACK_MS after
  // mount (never connected) → treat as empty rather than spin forever, while the
  // offline banner says the data may be stale.
  useEffect(() => {
    if (positionsLoaded || !wsConnected) return
    const timer = window.setTimeout(() => setPositionsLoaded(true), POSITIONS_AFTER_CONNECT_MS)
    return () => window.clearTimeout(timer)
  }, [wsConnected, positionsLoaded])
  useEffect(() => {
    const timer = window.setTimeout(() => setPositionsLoaded(true), POSITIONS_MOUNT_FALLBACK_MS)
    return () => window.clearTimeout(timer)
  }, [])

  // 把最新的全站报价交给外部 store（见 GlobalQuotesStoreContext 的说明）。用 layout
  // effect：订阅方在同一帧内拿到新值，不会比走 Context 的组件慢半拍。
  // Hand the latest quotes to the external store (see GlobalQuotesStoreContext).
  // A layout effect, so subscribers get the value in the same frame as context users.
  const [globalQuotesStore] = useState(() => createSnapshotStore<Record<string, Quote>>({}))
  useLayoutEffect(() => {
    globalQuotesStore.set(globalQuotes)
  }, [globalQuotes, globalQuotesStore])

  // 以桥接上报的在线账号作为统一连接状态来源 / unified connection status from bridge accounts
  const onlineAccounts = useMemo(() => accounts.filter((a) => a.online), [accounts])
  const anyOnline = onlineAccounts.length > 0

  // memo 化主 value：仅在这些字段真正变化时才换新引用；报价/持仓走各自 Context，
  // 因此它们高频更新不会让 useLive() 的消费者重渲染。
  // Memoize the main value so its identity only changes when these fields change;
  // quotes/positions live in their own contexts, so their frequent updates never
  // re-render useLive() consumers.
  const value = useMemo<LiveContextValue>(
    () => ({
      signals, strategySignals, orders, trends, activeSymbols, accounts, accountLimit, brokerLock, loaded,
      anyOnline, onlineAccounts, refreshAll, upsertOrder, applyReceipt, dropRow, refreshOrders, positionsLoaded, positionsUnavailable, wsConnected, wsDisconnected,
      backendUnreachable, closedTradeTick, announcementTick, notificationTick, refreshNotifications,
    }),
    [signals, strategySignals, orders, trends, activeSymbols, accounts, accountLimit, brokerLock, loaded,
     anyOnline, onlineAccounts, refreshAll, upsertOrder, applyReceipt, dropRow, refreshOrders, positionsLoaded, positionsUnavailable, wsConnected, wsDisconnected,
     backendUnreachable, closedTradeTick, announcementTick, notificationTick, refreshNotifications]
  )

  return (
    <LiveContext.Provider value={value}>
      <PositionsContext.Provider value={positions}>
        <PendingOrdersContext.Provider value={pendingOrders}>
          <AccountFundsContext.Provider value={accountFunds}>
          <AccountAdjContext.Provider value={accountAdj}>
            <AccountQuotesStoreContext.Provider value={accountQuotesStore}>
              <GlobalQuotesContext.Provider value={globalQuotes}>
                <GlobalQuotesStoreContext.Provider value={globalQuotesStore}>
                  {children}
                </GlobalQuotesStoreContext.Provider>
              </GlobalQuotesContext.Provider>
            </AccountQuotesStoreContext.Provider>
          </AccountAdjContext.Provider>
          </AccountFundsContext.Provider>
        </PendingOrdersContext.Provider>
      </PositionsContext.Provider>
    </LiveContext.Provider>
  )
}

// 游客预览用的只读数据源：同一组 Context，但数据由调用方给（公开预览接口），不连 WS、
// 不发任何需要登录的请求。仪表盘的卡片组件因此原样复用，不必为游客另写一套。
// 账户 / 订单 / 持仓一律为空，动作函数全是空操作——游客页的点击在上层就被拦成注册弹窗。
// Read-only data source for the guest preview: the same contexts, fed by the caller (the
// public preview endpoint) with no WS and no authed requests, so the dashboard cards are
// reused as-is. Accounts / orders / positions are empty and every action is a no-op — guest
// clicks are intercepted into the sign-up modal one level up.
const noop = () => {}
const noopAsync = async () => {}
export function StaticLiveProvider({
  signals,
  trends,
  activeSymbols,
  quotes,
  children,
}: {
  signals: Signal[]
  trends: Record<string, Trend>
  activeSymbols: string[]
  quotes: Record<string, Quote>
  children: ReactNode
}) {
  const value = useMemo<LiveContextValue>(
    () => ({
      signals, strategySignals: [], orders: [], trends, activeSymbols, accounts: [], accountLimit: null,
      brokerLock: null, loaded: true, anyOnline: true, onlineAccounts: [], refreshAll: noopAsync,
      upsertOrder: noop, applyReceipt: noop, dropRow: noop, refreshOrders: noopAsync, positionsLoaded: true, positionsUnavailable: false, wsConnected: true,
      wsDisconnected: false, backendUnreachable: false, closedTradeTick: 0, announcementTick: 0,
      notificationTick: 0, refreshNotifications: noop,
    }),
    [signals, trends, activeSymbols],
  )
  const [store] = useState(() => createSnapshotStore<Record<string, Quote>>(quotes))
  useLayoutEffect(() => {
    store.set(quotes)
  }, [quotes, store])
  return (
    <LiveContext.Provider value={value}>
      <GlobalQuotesContext.Provider value={quotes}>
        <GlobalQuotesStoreContext.Provider value={store}>{children}</GlobalQuotesStoreContext.Provider>
      </GlobalQuotesContext.Provider>
    </LiveContext.Provider>
  )
}

export function useLive() {
  const ctx = useContext(LiveContext)
  if (!ctx) throw new Error('useLive must be used within LiveProvider')
  return ctx
}

// 只订阅某个交易商账户的某一个品种的报价（下单弹窗用）：别的账户、别的品种跳价不会让
// 调用方重渲染。QUOTES 合并时只替换收到的那几条，没收到的保持同一个引用。
// Subscribe to one broker account's quote for one symbol (order modals): other accounts'
// or symbols' ticks don't re-render the caller. QUOTES merges replace only the entries
// received, so the rest keep their reference.
export function useAccountQuote(login: string | null | undefined, symbol: string | null | undefined): Quote | undefined {
  const store = useContext(AccountQuotesStoreContext)
  const get = useCallback(() => (login && symbol ? store.get()[login]?.[symbol] : undefined), [store, login, symbol])
  return useSyncExternalStore(store.subscribe, get, get)
}

// 从按账户报价里派生一个**原始值**（数字 / 字符串 / 布尔）并只在它变化时重渲染。
// 与 useGlobalQuotesSelect 同一约束：选择器必须返回原始值，每次新造对象会死循环。
// Derive a primitive from the per-account quotes and re-render only when it changes.
// Same rule as useGlobalQuotesSelect: the selector must return a primitive; a fresh
// object each call would make useSyncExternalStore loop.
export function useAccountQuotesSelect<T extends string | number | boolean | null | undefined>(
  select: (quotesByAccount: Record<string, Record<string, Quote>>) => T,
): T {
  const store = useContext(AccountQuotesStoreContext)
  const selectRef = useRef(select)
  selectRef.current = select
  const get = useCallback(() => selectRef.current(store.get()), [store])
  return useSyncExternalStore(store.subscribe, get, get)
}

// 只订阅全站统一展示报价（EA 推送），避免因信号/账号变化而重渲染
// Subscribe to the site-wide display quotes only (EA-pushed)
export function useGlobalQuotes() {
  return useContext(GlobalQuotesContext)
}

// 只订阅某一个品种的全站报价：其它品种跳价不会让调用方重渲染。GLOBAL_QUOTES 合并
// 时只替换变化的那几条，所以没跳价的品种拿到的始终是同一个引用。
// Subscribe to one symbol's site-wide quote only: other symbols ticking won't
// re-render the caller. GLOBAL_QUOTES merges replace only the changed entries, so an
// untouched symbol keeps returning the same reference.
export function useGlobalQuote(symbol: string | null | undefined): Quote | undefined {
  const store = useContext(GlobalQuotesStoreContext)
  const get = useCallback(() => (symbol ? store.get()[symbol] : undefined), [store, symbol])
  return useSyncExternalStore(store.subscribe, get, get)
}

// 从全站报价里派生一个**原始值**（数字 / 字符串 / 布尔）并只在它变化时重渲染。
// 选择器必须返回原始值——每次都新造对象会让 useSyncExternalStore 死循环。
// Derive a primitive from the site-wide quotes and re-render only when it changes.
// The selector must return a primitive; a fresh object each call would make
// useSyncExternalStore loop.
export function useGlobalQuotesSelect<T extends string | number | boolean | null | undefined>(
  select: (quotes: Record<string, Quote>) => T,
): T {
  const store = useContext(GlobalQuotesStoreContext)
  const selectRef = useRef(select)
  selectRef.current = select
  const get = useCallback(() => selectRef.current(store.get()), [store])
  return useSyncExternalStore(store.subscribe, get, get)
}

// 不订阅、只在调用时读一眼当前的全站报价（回调里用）。
// Read the current site-wide quotes at call time without subscribing (for callbacks).
export function useGlobalQuotesPeek(): () => Record<string, Quote> {
  return useContext(GlobalQuotesStoreContext).get
}

// 全站报价 store 的 subscribe 本身（引用永远不变）：给需要「每一帧都看一眼、自己决定
// 通知谁」的消费方用，比如自选表的跳价簿（components/charts/watchTicks.ts）。普通组件
// 用 useGlobalQuote / useGlobalQuotesSelect。
// The site-wide quote store's subscribe itself (stable identity), for consumers that look at
// every frame and decide whom to notify, such as the watchlist's tick book
// (components/charts/watchTicks.ts). Ordinary components use useGlobalQuote / useGlobalQuotesSelect.
export function useGlobalQuotesSubscribe(): (cb: () => void) => () => void {
  return useContext(GlobalQuotesStoreContext).subscribe
}

// 只订阅持仓 / subscribe to positions only
export function usePositions() {
  return useContext(PositionsContext)
}

// 只订阅挂单 / subscribe to pending orders only
export function usePendingOrders() {
  return useContext(PendingOrdersContext)
}

// 只订阅账号实时浮动盈亏：login -> profit 之和。
// 表里没有某 login 表示该账号当前无持仓，浮盈为 0。
// Subscribe to per-account live floating P/L only: login -> summed profit.
// A login absent from the map has no open positions, so its P/L is zero.
export function useAccountFunds() {
  return useContext(AccountFundsContext)
}

// 只订阅 gateway 账号的净值修正项（见 AccountAdjContext）。/ Subscribe to per-login equity adj.
export function useAccountAdj() {
  return useContext(AccountAdjContext)
}
