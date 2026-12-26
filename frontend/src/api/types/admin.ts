// 管理后台：看板、系统状态、访问、胜率、平台设置 / admin: dashboard, system, visits, win rate, settings

// 管理后台：数据看板。全部按 STATS_TZ（北京时间）切天、剔除管理员；
// "活跃"= 当天打开过任一页面。口径见 docs/superpowers/specs/2026-09-16-admin-overview-dashboard-design.md
// admin: overview dashboard, day-bucketed in STATS_TZ, admins excluded.
export type OverviewRangePreset = 'week' | 'month' | 'last_month' | 'quarter' | 'year'
export type StatsRangeQuery = { preset: OverviewRangePreset } | { from: string; to: string }

export interface Compare {
  current: number
  previous: number // 紧邻本期之前、等长的一段 / equal-length window right before
}

export interface AdminOverviewRange {
  start: string // YYYY-MM-DD
  end: string
  days: number
  compareStart: string
  compareEnd: string
}

export interface AdminOverviewHeadline {
  totalUsers: number
  activeToday: number
  activeWeek: number
  activeMonth: number
  signups: Compare
}

export interface AdminActivityDay {
  date: string
  active: number
  signups: number
}

export interface AdminFunnelSteps {
  registered: number
  // 潜在转化客户：还没绑 MT5、但最近一周常来的人 / warm leads: unbound but frequently active
  potential: number
  bound: number
  boundReal: number // 其中绑了真仓 / of which linked a real account
  boundDemo: number // 其中绑了模拟仓（含比赛/未判定）/ of which linked a demo (incl. contest / unclassified)
  traded: number
  trialed: number
  paid: number
}
export interface AdminFunnelWeek extends AdminFunnelSteps {
  weekStart: string
}

// 交易员等级（六级闯关，`GET /admin/trader-levels`）。等级由升级条件派生，不是库里的一列。
// Trader levels, derived from the progression conditions rather than stored.
export interface AdminTraderLevelRow {
  level: number // 1~6
  key: string // novice / junior / elite / senior / chief / legend
  total: number // 当前处于该等级的人数，不跟时间范围走 / stock, ignores the range
  // 所选时间段内升到该等级的人数。**不是 total 的子集**（本期升到 3 级的人现在可能已是 4 级）。
  // Flow within the range; not a subset of the stock.
  reachedInRange: number
}

export interface AdminTraderLevels {
  rangeStart: string
  rangeEnd: string
  totalUsers: number // 六级人数之和 / sums to the six level counts
  levels: AdminTraderLevelRow[] // 定长 6，1 级到 6 级 / always six, level 1..6
}

export interface AdminTraderLevelUser {
  id: string
  email: string
  nickname: string | null
  phone: string | null
  currentLevel: number // 现在的等级；scope=range 时可能已高于所查的那一级
  reachedAt: string | null // 升到所查等级的时刻，精确到秒 / to the second
  createdAt: string | null
}

export interface AdminTraderLevelUsers {
  level: number
  key: string
  scope: 'all' | 'range' // all = 当前在这一级；range = 本期升到这一级
  rangeStart: string
  rangeEnd: string
  total: number // 可能大于 users 长度（受 limit 截断）
  users: AdminTraderLevelUser[] // 达成时间倒序
}

// 潜在转化客户名单（`GET /admin/potential-customers`）。不跟看板时间范围走，
// 永远是"本周（周一起）到今天"。
// Warm-lead list; always this calendar week up to today, never the dashboard range.
export interface AdminPotentialCustomer {
  id: string
  email: string
  nickname: string | null
  phone: string | null
  createdAt: string | null
  activeDays: number // 窗口内打开过平台的天数 / days active in the window
  lastActiveDay: string | null // YYYY-MM-DD（STATS_TZ）
}

export interface AdminPotentialCustomers {
  // 本周已过的天数（含今天）：周一是 1、周日是 7。低于 minActiveDays 时名单必然为空。
  // Days elapsed this week; below minActiveDays the list is necessarily empty.
  windowDays: number
  minActiveDays: number
  windowFrom: string
  // 符合条件的总人数，可能大于 users 的长度（被 limit 截断）
  // Total matching; may exceed users.length because of the limit
  total: number
  users: AdminPotentialCustomer[]
}

export interface AdminRetentionPoint {
  rate: number | null // cohort 为空为 null / null when the cohort is empty
  cohortSize: number
  cohortFrom: string | null
  cohortTo: string | null
}

export interface AdminStrategyUsage {
  template: string // 预设键或 'custom' / preset key or 'custom'
  users: number
  enabledUsers: number
}

export interface AdminTradingDay {
  date: string
  fills: number
}

// 管理后台系统状态（GET /admin/system-status）/ admin system status
// 每个部件一盏灯；除 level 外的字段都可能缺（探测失败时只有 level + error）。口径见
// backend services/system_status.py。/ One light per component; see services/system_status.py.
export type HealthLevel = 'ok' | 'warn' | 'down' | 'idle'

export interface HealthComponent {
  level: HealthLevel
  error?: string
  [fact: string]: unknown
}

export interface HealthLoopRow {
  name: string
  level: HealthLevel
  intervalSec: number
  beatAgoSec: number | null
  errorAgoSec: number | null
  errorMessage: string | null
  crashAgoSec: number | null
  crashMessage: string | null
}

export interface AdminSystemStatus {
  generatedAt: number
  overall: HealthLevel
  components: Record<'backend' | 'database' | 'redis' | 'gateway' | 'feed' | 'signals' | 'loops' | 'online', HealthComponent> & {
    // 「容量与升级建议」（2026-10-11，后端 services/capacity.py）；旧后端没有。/ absent on older backends
    capacity?: CapacityInfo
  }
  loops: HealthLoopRow[]
}

// 容量三项：网页 / App 在线用户、直连账户在线用户、在线 Bridge。/ The three capacity metrics.
export type CapacityMetricKey = 'webUsers' | 'gatewayUsers' | 'bridges'
export interface CapacityCounts {
  users?: number | null
  gatewayUsers?: number | null
  bridges?: number | null
  usersAt?: number
  gatewayUsersAt?: number
  bridgesAt?: number
}
export interface CapacityReason {
  code: CapacityMetricKey | 'overload'
  level: HealthLevel
  value: number | null
  limit: number | null
}
export interface CapacityInfo extends HealthComponent {
  current?: CapacityCounts
  peakToday?: CapacityCounts
  peak7d?: CapacityCounts
  overload7d?: number
  overloadLastAgoSec?: number | null
  thresholds?: Record<CapacityMetricKey, [number, number]>
  reasons?: CapacityReason[]
  advice?: string[]
}

// 看门狗运维接口（ops/watchdog/sg/prismx_ops.py，GET {API_BASE}/ops/status）。
// 不经过后端：后端挂了也能用。/ The watchdog ops endpoint; works with the backend down.
export interface OpsHistoryItem {
  at: number
  action: string
  operator: string
  result: string
  source: 'manual' | 'auto'
}

export interface OpsBudget {
  restartsUsed: number
  restartsMax: number
  cooldownSec: number
  // 看门狗主循环上一轮距今几秒；旧版看门狗没有这个字段
  lastTickAgoSec?: number | null
}

export interface OpsStatus {
  backend: OpsBudget
  // VPS 看门狗连不上时只有 error/message
  gateway: Partial<OpsBudget> & { taskState?: string; history?: OpsHistoryItem[]; error?: string; message?: string }
  operators: number
  history: OpsHistoryItem[]
}

// 管理后台连接质量（GET /admin/net-quality）/ admin connection quality
export interface AdminNetQuality {
  thresholds: { good: number; fair: number }
  live: {
    connections: number
    users: number
    dist: { good: number; fair: number; poor: number; unknown: number }
    byKind: { app: number; web: number }
    p50: number | null
    p90: number | null
  }
  worst: { userId: number | null; email: string | null; rtt: number; jit: number | null; kind: 'app' | 'web' }[]
  hourly: { hour: string; connects: number; disconnects: number; good: number; fair: number; poor: number; avgRtt: number | null }[]
}

/** 最近几天各品种的指令成败（系统状态页）/ command outcomes per symbol, for the status page */
export interface AdminOrderResults {
  days: number
  ok: number
  failed: number
  symbols: { symbol: string; ok: number; failed: number; reasons: { key: string; count: number }[] }[]
}

// 用户分布（rev 48）。台湾 / 香港 / 澳门在 countries 里各自单列，只写名字。
export type GeoScope = 'all' | '7d' | '30d'
export interface AdminGeoCountry { code: string | null; numeric: string | null; name: string; nameEn: string; count: number }
export interface AdminGeoProvince { name: string; count: number }
export interface AdminGeoCity { countryCode: string | null; country: string; province: string | null; city: string; count: number }
export interface AdminGeoDistribution {
  scope: GeoScope
  total: number
  located: number
  countries: AdminGeoCountry[]
  cnProvinces: AdminGeoProvince[]
  cities: AdminGeoCity[]
}
export interface AdminUserIp {
  ip: string
  country: string | null
  countryCode: string | null
  province: string | null
  city: string | null
  firstSeenAt: string
  lastSeenAt: string
  otherUsers: number
}
export interface AdminIpUser { userId: string; email: string; nickname: string | null; lastSeenAt: string }

export interface AdminOverview {
  range: AdminOverviewRange
  headline: AdminOverviewHeadline
  activityDaily: AdminActivityDay[]
  funnel: { overall: AdminFunnelSteps; byWeek: AdminFunnelWeek[] }
  retention: { d2: AdminRetentionPoint; d7: AdminRetentionPoint; d30: AdminRetentionPoint }
  plans: Record<string, number> // FREE / PRO_PAID / PRO_TRIAL
  strategies: AdminStrategyUsage[]
  trading: { traders: Compare; fills: Compare; daily: AdminTradingDay[] }
  visitorDataSince: string | null // 最早一条访问标记（STATS_TZ 日期）；无数据为 null
}

// 管理后台：页面访问统计（每页每天的人数/次数/平均停留）
// admin: page stats (visitors/views/avg dwell per page per day)
export interface AdminPageDayPoint {
  date: string // YYYY-MM-DD（STATS_TZ）
  visitors: number
  views: number
  avgSeconds: number
}

export interface AdminPageStat {
  path: string
  views: number
  // 窗口内去重人数，不等于 daily 各天 visitors 之和（同一个人多天来只算一个）
  // Distinct visitors for the window; not the sum of daily visitors
  visitors: number
  avgSeconds: number
  daily: AdminPageDayPoint[] // 与 AdminPageStats.dates 同序、同长度
}

export interface AdminPageStats {
  start: string
  end: string
  days: number
  totalViews: number
  totalVisitors: number
  avgSecondsOverall: number
  dates: string[] // 公共日期轴，连续无缺口 / contiguous shared date axis
  pages: AdminPageStat[]
}

// 管理后台：策略 × 交易时段胜率
// admin: per-strategy, per-session win rate
export interface SessionWindow {
  key: string // asia / europe / newyork
  tz: string // IANA 时区名，夏令时由它承担 / IANA zone; DST comes from it
  startHour: number
  endHour: number // 左闭右开 / half-open
}

export interface WinRateBucket {
  hitTp: number
  hitSl: number
  pending: number // 尚未走出结果，不进分母 / no outcome yet, out of the denominator
  stale: number // 行情追踪中断，不进分母 / tracking broke, out of the denominator
  resolved: number // hitTp + hitSl
  samples: number
  // 分母为 0 时为 null——与真实的 0% 胜率不是一回事
  // null on an empty denominator — not the same thing as a real 0%
  winRate: number | null
  // Wilson 95% 置信下限，推荐榜排序键；分母为 0 时 null（后端算，前端只排序）
  // ranking key computed server-side; null when unresolved
  wilsonLow: number | null
  // Wilson 区间上限。[wilsonLow, wilsonHigh] 在点图上画成横杠——区间宽窄就是
  // 样本厚薄的可视化，5 笔的 50% 与上千笔的 50% 因此一眼可分。
  // The interval's upper bound; [low, high] is drawn as a whisker so sample
  // thickness is visible rather than something to read in fine print.
  wilsonHigh: number | null
  // 平均判定秒数；无已判定时 null / mean seconds to resolution
  avgResolveSeconds: number | null
  // samples ÷ days × 7 / normalized weekly count
  weeklySignals: number
  // 自窗口起点每 24h 一格的信号总数（含未判定），旧→新，长度=days。
  // 推荐卡的活跃度柱图用。品种层与方向桶为 null。
  // Signal totals per 24h from the window start (unresolved included),
  // oldest→newest, length = days; feeds the recommendation sparkline.
  // Null at the symbol layer and on side buckets.
  daily: number[] | null
  // 按钟点（UTC，0–23）累计的止盈/止损，长度恒 24，**只含已判定**。
  // By hour of day (UTC, 0-23), always length 24, **resolved signals only**.
  hourly: HourOutcome[] | null
}

// 一天中某个钟点在整个窗口内累计的止盈/止损笔数。只含已判定的信号——未判定的
// 不出现在这张图上，等它真走出结果那天再计进来。后端不算百分比：一个钟点在薄
// 窗口里只有三五笔时百分比会在 100/0/50 之间跳，是否显示由前端按样本门槛决定。
//
// **索引是 UTC 钟点，不是本地钟点**：后端不可能知道看的人在哪个时区。前端负责
// 旋转成浏览者本地钟点（24 格是一个完整循环，旋转无损）。
//
// Take-profit / stop-loss counts for one hour of day across the window. Resolved
// signals only — unresolved ones are absent and join on the day they reach an
// outcome. No percentage server-side: with a handful of trades an hour's rate
// swings between 100/0/50, so showing one is the UI's call against its sample
// floor. **The index is the UTC hour, not a local one** — the backend cannot
// know the reader's zone; the frontend rotates these into the viewer's clock
// (24 slots are a full cycle, so the rotation is lossless).
export interface HourOutcome {
  tp: number
  sl: number
}

export interface SymbolWinRate {
  symbol: string
  total: WinRateBucket
  sessions: Record<string, WinRateBucket>
  // 键为 BUY / SELL。方向认不出的历史行不进任何一侧，故两者之和可能小于
  // total.samples——刻意如此，不是漏计。
  // Keyed BUY / SELL. Legacy rows with an unrecognized side join neither, so the
  // two may sum to less than total.samples — deliberate, not a miscount.
  sides: Record<string, WinRateBucket>
}

export interface StrategyWinRate {
  strategy: string // 空串 = 信号没带策略名 / empty = the signal carried no strategy name
  total: WinRateBucket
  // 键：asia / europe / newyork / outside。时段之间有重叠，各时段 samples 之和
  // 会大于 total.samples。
  // Keyed asia / europe / newyork / outside. Sessions overlap, so the per-session
  // samples sum to more than total.samples.
  sessions: Record<string, WinRateBucket>
  // 键为 BUY / SELL。方向认不出的历史行不进任何一侧，故两者之和可能小于
  // total.samples——刻意如此，不是漏计。
  // Keyed BUY / SELL. Legacy rows with an unrecognized side join neither, so the
  // two may sum to less than total.samples — deliberate, not a miscount.
  sides: Record<string, WinRateBucket>
  // 品种子分层，已判定笔数降序；overall 行恒为 [] / per-symbol layer, [] on overall
  symbols: SymbolWinRate[]
}

// 胜率公开设置：管理页那张表的一行。
// `resolved == 0` 且 `winRate == null` = 这个策略近 N 天没有已判定信号（新上线，
// 或早已停用）。这种行照样返回并显示"近 N 天没有信号"，不静默丢弃——丢掉会让
// 管理员以为自己没勾过它。
// One row of the win-rate publication settings table. `resolved == 0` with a null
// winRate means no resolved signals in the window (new, or long retired). Such
// rows are still shown, labelled as such, rather than dropped silently — which
// would read as "I never ticked that".
export interface AdminWinrateStrategy {
  strategy: string
  resolved: number
  winRate: number | null
  public: boolean
}

export interface AdminWinrateSettings {
  days: number
  strategies: AdminWinrateStrategy[]
}

export interface AdminStrategyWinRate {
  days: number
  windowStart: string
  windowEnd: string
  // 最近一次成功判定的时间，不受窗口限制；null = 从未判定成功。
  // 判定只在 /webhook/trend 带 high/low 时发生，这是那条链路是否还活着的读数。
  // Last successful resolution, window-independent; null means it never happened.
  // Resolution only runs on /webhook/trend with high/low — this is that path's pulse.
  lastResolvedAt: string | null
  sessions: SessionWindow[]
  overall: StrategyWinRate
  strategies: StrategyWinRate[] // 已判定样本数降序 / by resolved samples desc
}

// 管理后台：订阅定价设置 / admin: subscription pricing settings
export interface AdminPricingSettings {
  proMonthlyPrice: number
  proYearlyPrice: number
  saleEnabled: boolean
  salePercent: number
  saleBadge: string
  saleEndAt: string
}

// 管理后台：免费试用设置 / admin: free-trial settings
export interface AdminTrialSettings {
  trialEnabled: boolean
  trialDays: number
}

// 官方社交主页地址（管理后台）。留空 = 不展示该平台的入口。
// Official social links (admin side). Empty = that platform gets no entry point.
export interface AdminEmailGateSettings {
  /** 总开关。关掉 = 谁都不拦，误伤失控时的即时止血阀，不用发版。
   *  Master switch; off means nothing is blocked — the no-deploy escape hatch. */
  disposableBlockEnabled: boolean
  /** 在内置快照之外**额外**拦的域名。内置的那份在后端代码里，这里看不到也删不掉。
   *  Extra blocked domains, on top of the vendored snapshot (which lives in
   *  backend code and is neither visible nor removable here). */
  extraBlockedDomains: string[]
  /** 误伤时的救火通道：这里填的域名一定放行，赢过所有拦截规则。
   *  Rescue hatch: these always pass, beating every block rule. */
  extraAllowedDomains: string[]
}

// 游客预览（管理端）：开关 + 近 30 天首页漏斗（按天、模式、步骤）。
// Guest preview (admin): the switch plus 30 days of home-funnel counters.
export interface AdminGuestPreview {
  enabled: boolean
  funnel: { day: string; mode: 'preview' | 'landing'; step: 'view' | 'gate' | 'cta' | 'signup'; count: number }[]
}

export interface AdminSocialSettings {
  facebookUrl: string
  instagramUrl: string
  xUrl: string
  discordUrl: string
  telegramUrl: string
}

// 社交主页的平台标识；渲染顺序与图标都按这个列表走。
// Social platform keys; render order and icons follow this list.
export const SOCIAL_PLATFORMS = ['facebook', 'instagram', 'x', 'discord', 'telegram'] as const
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number]

// 公开的社交主页地址：后端只返回填了的平台，所以每个键都是可选的。
// Public social links: the backend omits unset platforms, hence every key optional.
export type SocialLinks = Partial<Record<SocialPlatform, string>>

// 管理后台：K 线历史保留策略设置 / admin: candle-history retention settings
export interface AdminCandleSettings {
  m1RetentionDays: number
}

// 管理后台：自定义策略平台设置 / admin: custom-strategy platform settings
export interface AdminStrategySettings {
  maxStrategiesPerUser: number
  proOnly: boolean
}
