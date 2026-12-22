// 共享类型定义 / Shared type definitions

// 条件配置的形状定义在条件构建器目录、由这里引用（而不是反过来）：那份形状是
// 构建器的领域知识，构建器是它唯一的生产者。
// The condition payload's shape lives in the builder's directory and is imported
// here (not the other way round): that shape is the builder's domain knowledge
// and the builder is its only producer.
import type {
  ConditionLogic,
  ConditionPayload,
  StrategyCondition,
} from '../components/strategies/conditionTypes'

export type UserRole = 'user' | 'support' | 'admin'
export type UserPlan = 'FREE' | 'PRO'

// 合作券商锁的展示信息（绑定页提示用）/ partner-broker lock display info for the Bind page
export interface BrokerLock {
  enabled: boolean
  displayName: string
  referralUrl: string
}

// 管理后台：合作券商锁设置 / admin: partner-broker lock settings
export interface AdminBrokerSettings {
  brokerLockEnabled: boolean
  brokerPatterns: string[]
  brokerDisplayName: string
  brokerReferralUrl: string
}

// 自动仓位管理设置（PRO 专属）；阈值以 R 为单位（R = 开仓时的止损距离）
// auto position-management settings (PRO only); thresholds in R units
// (R = the stop distance at open)
export interface AutoManageSettings {
  enabled: boolean
  beEnabled: boolean
  beTriggerR: number
  trailEnabled: boolean
  trailTriggerR: number
  trailDistanceR: number
  ptpEnabled: boolean
  ptpTriggerR: number
  ptpFraction: number
}

// 通过比赛推广链接注册、还没报名的那场比赛（由 /auth/me 推出：invite_code → 链接的
// competition_id → 比赛仍可报名且本人未报名）。前端只拿它决定登录后去哪儿，不做任何判断。
// The competition a user signed up for through a promo link and has not entered yet
// (derived by /auth/me). The frontend only uses it to decide where to land after sign-in.
export interface PendingCompetition {
  id: string
  name: string
}

export interface User {
  id: string
  email: string
  role: UserRole
  plan: UserPlan
  phone?: string | null
  // 是否还欠一个手机号。由后端算（存量用户 phone 也为空但豁免，前端分不出来）。
  // Whether a phone is still owed; computed server-side because grandfathered
  // users also have an empty phone but are exempt.
  needsPhone?: boolean
  // 是否还欠一个昵称。与 needsPhone 并列，同一个守卫（App 的 Protected）读这两个。
  // 可选是因为强制上线前签发的本地缓存 user 没有这个键；refreshUser() 会补上。
  // Whether a nickname is still owed. Read by the same guard as needsPhone.
  // Optional because users cached before the rollout lack the key; refreshUser fills it in.
  needsNickname?: boolean
  // 邮箱是否已验证（软拦截：没验证照样能用，只是绑定 MT5 / 领试用要先验证）。
  // 只有 === false 才算「没验证」——强制上线前缓存的 user 没有这个键，undefined
  // 不能被当成没验证而挂上提示条；refreshUser() 会补上真实值。
  // Whether the email is verified (soft gate: binding MT5 and claiming a trial
  // need it). Only `=== false` means unverified — users cached before the
  // rollout lack the key, and refreshUser() fills in the real value.
  emailVerified?: boolean
  // 当前 PRO 是否为免费试用；登录/注册响应不带这个字段（未知），
  // 只有 refreshUser()（调 GET /auth/me）之后才会补上。
  // Whether the current PRO is a free trial; absent (unknown) on the
  // login/register response — only populated after refreshUser() (GET /auth/me).
  planIsTrial?: boolean
  // PRO 到期时间（ISO 字符串）；null = 永不过期（管理员赠送/内测）。
  // 与 planIsTrial 一样，登录/注册响应里没有，refreshUser() 之后才有值，
  // 所以是可选的——undefined 表示「还不知道」，与 null 的「永不过期」是两回事，
  // 到期横幅必须区分这两者，否则页面刚加载的一瞬间会把所有人都当成永久 PRO。
  // PRO expiry as an ISO string; null = never expires (comp grant / beta).
  // Like planIsTrial it's absent from the login/register response and only
  // filled in by refreshUser(), hence optional — undefined means "not known
  // yet", which is a different thing from null's "never expires". The expiry
  // banner has to tell them apart or, for one render right after load, it would
  // treat everyone as a permanent PRO.
  planExpiresAt?: string | null
  // 游戏化功能对该用户是否可见（内测开关）。与 planIsTrial/planExpiresAt 同样
  // 不在登录/注册响应里，只有 refreshUser()（GET /auth/me）之后才会补上——
  // 导航入口据此门控，登录瞬间的一次渲染里入口先不出现，随后台判定补上,
  // 优于把内测用户提前漏出去。
  // Whether gamification is visible to this user (beta gate). Like
  // planIsTrial/planExpiresAt, absent from the login/register response and
  // only filled in by refreshUser() (GET /auth/me); nav entries gate on this,
  // so it's fine for them to be briefly absent right after login rather than
  // leaking the beta feature to everyone from the first render.
  gamificationVisible?: boolean
  // 排行榜对该用户是否可见（内测开关，独立于 gamificationVisible——见后端
  // GamificationSettings.leaderboardVisible）。同样只在 refreshUser() 之后
  // 才会补上，先例见 gamificationVisible 上方注释。
  // Whether the leaderboard is visible to this user (a beta gate independent
  // of gamificationVisible — see the backend's
  // GamificationSettings.leaderboardVisible). Likewise only filled in by
  // refreshUser(); see the gamificationVisible comment above for the precedent.
  leaderboardVisible?: boolean
  // 比赛（Phase 3）对该用户是否可见（内测开关，独立于上面两个——见后端
  // GamificationSettings.competitionsVisible）。同样只在 refreshUser() 之后
  // 才会补上，先例同 gamificationVisible/leaderboardVisible。
  // Whether competitions (Phase 3) are visible to this user (a beta gate
  // independent of the two above — see the backend's
  // GamificationSettings.competitionsVisible). Likewise only filled in by
  // refreshUser(); see the gamificationVisible comment above for the precedent.
  competitionsVisible?: boolean
  // 幸运轮盘入口与本期未用券数（/account 下发，见后端 account.lucky_flags）
  // Lucky-wheel entry and this round's unused ticket count (from /account)
  luckyWheelVisible?: boolean
  luckyTickets?: number
  // 交易报告 + 交易人格入口（2026-11-22）/ Trading report + persona entry
  personaVisible?: boolean
  // 经济数据面入口（2026-12-10）：正式推出前只有管理员为 true / Economic-data panel entry, admin-only until launch
  fundamentalsVisible?: boolean
  // 等级/称号（§7）：随 gamificationVisible 一起搭 refreshUser()（GET
  // /auth/me）这趟便车下发，用户菜单角标不用再单独请求 gamificationApi.me()。
  // 只有 gamificationVisible 为真时后端才会算，否则是 null——先例同上面三个
  // 可见性开关。
  // Level/title (§7): piggyback on the same refreshUser() (GET /auth/me)
  // round trip as gamificationVisible, so the user-menu badge costs no extra
  // request. The backend only computes these when gamificationVisible is
  // true for this user, otherwise null — same precedent as the three
  // visibility flags above.
  gamificationLevel?: number | null
  gamificationTitle?: string | null
  // 邀请链接「代理」：是否至少持有一条被管理员指派的链接。不是角色、权益不变，
  // 只决定 /agent 入口露不露。同样只在 refreshUser() 之后才有值，先例同上。
  // Invite-link agent: whether this user holds at least one admin-assigned link.
  // Not a role, no entitlement change — only gates the /agent entry. Likewise
  // filled in by refreshUser() only; same precedent as the flags above.
  isAgent?: boolean
  // 待报名的推广比赛（见 PendingCompetition）。undefined = 还不知道（登录响应可能不带，
  // refreshUser 之后才有）；null = 没有。
  // Pending promo competition. undefined = not known yet (the login response may lack it;
  // refreshUser fills it in); null = none.
  pendingCompetition?: PendingCompetition | null
}

// 管理后台：用户列表条目 / admin: one row in the user list
export interface AdminUser {
  id: string
  email: string
  // 存量用户为空（强制记录上线前注册的一律豁免），不是数据缺失
  // Empty for accounts grandfathered before the mandatory-phone rule shipped
  phone?: string | null
  // 用户自己设的昵称；没设过为空 / user-chosen nickname, empty if never set
  nickname?: string | null
  role: UserRole
  plan: UserPlan
  planExpiresAt: string | null
  planNote: string | null
  createdAt: string | null
  lastActiveAt: string | null
  mt5AccountCount: number
  // 停用状态。非空 disabledAt = 已停用，该账号的每个需要登录的接口都返回 403。
  //
  // 两个字段都写成**可选**（`?`），是因为前端先于后端上线：后端还没加这两列时
  // 整份 users 响应里根本没有它们，声明成必填会让 TS 的类型与真实载荷对不上，
  // 而运行时读到的是 undefined —— `undefined` 与 `null` 在"是否已停用"这个判断
  // 上同义（都不是已停用），所以界面自然降级成"全员正常"，不会崩也不会误报。
  // 后端上线后无需再改这里。
  //
  // Disabled state. A non-null disabledAt means the account is disabled and
  // every authenticated endpoint answers 403 for it.
  //
  // Both are optional (`?`) because the frontend ships ahead of the backend:
  // until those columns exist the users payload simply lacks them, and
  // declaring them required would make the type disagree with reality while
  // runtime reads undefined. For the "is this disabled?" question `undefined`
  // and `null` mean the same thing (no), so the UI degrades to "everyone is
  // active" — no crash, no false positives. Nothing here changes once the
  // backend lands.
  disabledAt?: string | null
  disabledReason?: string | null
  // 注册归因：这个人算在哪条邀请链接名下（invite_links.code），也就是哪个代理
  // 能在 /agent 页看到他。列表把它映射成链接备注显示——码本身对人没有意义。
  // 与上面两个字段同样写成可选：后端没上线时这个键不存在，undefined 与 null 在
  // "有没有归因"这个判断上同义，界面自然退化成"全员未归因"。
  // Signup attribution: which invite link (invite_links.code) this user counts
  // towards — i.e. whose /agent page they appear on. The list maps it to the
  // link's label, since the code means nothing to a human. Optional for the same
  // reason as the two fields above.
  inviteCode?: string | null
  // rev 50：归属代理（谁能在代理页看到他、谁的业绩）与来源（inviteCode）分开存。null = 平台客户。
  // isAgent = 他本人在代理树上（代理的归属不在这里改，去「代理」分区改挂上级）。
  // rev 50: the owning agent, stored apart from the source (inviteCode); null = platform
  // customer. isAgent = this user is in the agent tree (agents are re-parented there).
  agentUserId?: string | null
  agentEmail?: string | null
  isAgent?: boolean
  // 邮箱验证时间；null = 还没验证。只有 === null 才算未验证——后端没上线时键不存在
  // （undefined），不能把全员都显示成「未验证」。
  // When the email was verified; null = not yet. Only `=== null` means
  // unverified: before the backend ships the key is absent (undefined).
  emailVerifiedAt?: string | null
  // 客服台（rev 41）：仅 role='support' 有意义；null tier 按外包处理。
  // Support desk (rev 41): only meaningful for role='support'; a null tier means outsourced.
  supportTier?: 'internal' | 'outsourced' | null
  supportRevealLimit?: number | null
}

// 邀请链接（管理后台）。registrations 按隐藏归因码统计，与备注文本解耦。
// Admin invite link; registrations count by the hidden attribution code.
// 三类链接不落库，全部由后端从数据推导（设计 §1.1）：competitionId 非空 = 比赛推广链接
// （平台自有、不能指派代理）；否则有代理 = 代理链接；都不是 = 平台链接。
// The three kinds are derived server-side, not stored (design §1.1).
export type InviteLinkKind = 'competition' | 'agent' | 'platform'

export interface InviteLink {
  id: string
  code: string
  label: string
  clicks: number
  registrations: number
  isActive: boolean
  // 经此链接注册是否自动开通 PRO 试用。是否真的会发还要看全局试用开关，
  // 管理页在全局关闭时把这一列置灰（后端 _trial_grant_days 是唯一判定处）。
  // Whether signups through this link auto-receive the PRO trial; the global
  // trial switch still gates it, so the admin panel greys the column out when
  // that switch is off.
  grantsTrial: boolean
  createdAt: string | null
  // 链接主人（rev 50 起最多一个，就是 invite_links.owner_user_id）；空 = 平台链接。
  // The link's owner (at most one since rev 50); empty = platform link.
  agents: InviteLinkAgent[]
  // 来源是这条链接、此刻仍归主人的客户数（换主人时「连同 N 位客户迁移」的 N）。
  // Customers from this link still owned by its owner (the N in "move N customers too").
  ownedCustomers?: number
  // 比赛推广链接关联的比赛（软引用，创建后不可改）/ the linked competition (soft ref, immutable)
  competitionId: string | null
  competitionName: string | null
  // 渠道标签（自由文本 ≤32）/ free-text channel tag (≤32)
  channel: string | null
  kind: InviteLinkKind
  // 经此链接注册后报名比赛的人数（只对比赛链接有意义）/ registrants who then entered (competition links)
  entries: number
  // 本月注册数（北京时间切月）。后端可选字段：没有时统计条显示「—」。
  // Sign-ups this month (Beijing calendar). Optional backend field; the stats strip shows "—" without it.
  registrationsMonth?: number
  // 代理专属开户链接（只给非比赛链接）；null = 访客用比赛默认的。代理也能在代理页自己改。
  // Agent open-account URL (non-competition links); null = the competition's default.
  openAccountUrl?: string | null
  // 软删时间；只有 includeDeleted 列表里才会非空（用户表靠它显示已删链接的名字）。
  // Soft-delete time; only non-null in an includeDeleted listing (users-table labels).
  deletedAt?: string | null
}

export interface InviteLinkCreate {
  label: string
  channel?: string | null
  // 只在创建时可设；选了即为比赛推广链接 / settable at creation only
  competitionId?: string | null
}

// PATCH 体：只送改了的字段；不含 competitionId（创建后不可改）。
// PATCH body: send only changed fields; no competitionId (immutable).
export interface InviteLinkPatch {
  label?: string
  channel?: string | null
  isActive?: boolean
  grantsTrial?: boolean
  // null 清除 / null clears
  openAccountUrl?: string | null
}

export interface InviteLinkListParams {
  kind?: InviteLinkKind
  competitionId?: string
  channel?: string
  // 连已软删的一起要 / include soft-deleted links
  includeDeleted?: boolean
}

export interface InviteLinkAgent {
  userId: string
  email: string
  nickname: string | null
  assignedAt: string | null
  // 代理层级（rev 47）：第几级，一级 = 管理员任命。/ Agent level; 1 = appointed by an admin.
  level?: number | null
}

// 代理页（/agent）：我持有的一条链接。刻意不含 grantsTrial（那是管理员与全局总闸之间的事）。
// Agent view: one link I hold. grantsTrial is deliberately absent.
export interface AgentLink {
  id: string
  code: string
  label: string
  clicks: number
  registrations: number
  // 近 7 日（含今天，按 STATS_TZ 切天）打开过页面的人数；口径同管理看板，
  // 不是「最近请求过接口」。已连 MT5 数的是人不是账号，撤销的绑定不算。
  // 7-day actives (page opened, STATS_TZ days), same definition as the admin
  // dashboard. mt5Users counts people, not bindings, revoked ones excluded.
  activeUsers7d: number
  mt5Users: number
  isActive: boolean
  createdAt: string | null
  // 代理自己设的开户链接；null = 访客用平台默认的。/ The agent's own open-account URL.
  openAccountUrl?: string | null
}

// 代理名单里的一个 MT5 绑定。login 是**后端打过码的**（123**678，与排行榜同一
// 口径），前端不做二次处理；资金字段后端一概不下发。
// 只说「连没连上」：通道（直连/桥接）、瞬时在线、最近连接时刻都不下发了
// （2026-09-19 产品决定，理由见后端 AgentMT5AccountOut）。
// One MT5 binding on the agent's list. login arrives already masked; no money
// fields are ever sent. It reports connected-or-not only — channel, live online
// state and last-seen were removed on purpose; see the backend schema.
export interface AgentMT5Account {
  login: string
  server: string | null
  accountType: 'real' | 'demo' | 'contest' | null
  // false = 这条绑定当前不能跟单（直连授权作废，要客户重新验证主密码）。
  // false = this binding cannot copy trades right now (gateway authorisation
  // revoked; the client must verify their master password again).
  connected: boolean
}

export interface AgentLinkUser {
  nickname: string | null
  email: string
  plan: UserPlan
  createdAt: string | null
  // 会员到期时间；FREE 与「不限期」都是 null。到期日为 null 的 PRO = 管理员手动
  // 给的不限期会员，代理改不动（后端 409），前端据此把调整按钮禁掉。
  // Expiry; null for FREE and for never-expiring grants alike. A PRO row with a
  // null expiry is an admin's manual grant that agents cannot change (409).
  planExpiresAt: string | null
  // 最近活跃日，"YYYY-MM-DD"（已经是 STATS_TZ 的日期，别再丢进 fmtDay 之类的
  // 时区换算里，那会把它当 UTC 零点再偏一次）。null = 从未活跃或已过留存期。
  // Last active day, already a STATS_TZ calendar date — do not run it through a
  // timezone formatter, that would shift it a second time. null = never / pruned.
  lastActiveDay: string | null
  mt5Accounts: AgentMT5Account[]
}

export interface AgentLinkUsers {
  users: AgentLinkUser[]
  total: number
  limit: number
  offset: number
}

// 代理看板：与管理看板同一套口径与类型，范围收在当前这条链接带来的人上。
// The agent dashboard: the admin dashboard's types and semantics, scoped to one link.
export interface AgentOverview {
  range: AdminOverviewRange
  headline: AdminOverviewHeadline
  activity: AdminActivityDay[]
}

// 代理层级（rev 47）。目标一律按邮箱定位，user id 不下发给代理。自己那一行的 parentEmail
// 恒为 null：下级看不到上级。direct* = 此刻归他名下的普通客户（按 users.agent_user_id，rev 50 起；
// 升为代理的不算），teamCustomers 加上整棵子树的普通客户。
// Agent hierarchy (rev 47). Targets are addressed by email; user ids never reach agents.
// The caller's own parentEmail is always null. direct* = plain customers currently owned
// (users.agent_user_id, since rev 50; agents excluded); teamCustomers adds the whole subtree's.
export interface AgentTeamNode {
  email: string
  nickname: string | null
  // 只有一级代理看得到层级；二级起恒为 null。/ Levels reach top-level agents only; null below.
  level: number | null
  parentEmail: string | null
  isSelf: boolean
  directCustomers: number
  teamCustomers: number
  activeUsers7d: number
  mt5Users: number
  createdAt: string | null
}

// level 为 null = 不是代理。canManage = 一级代理（整棵树升代理、撤代理）；canSetPlan = 管理员给的
// 改会员权限（rev 51，与层级无关，管整支团队的客户）。
// level null = not an agent. canManage = top level (promote / revoke); canSetPlan =
// the admin-granted plan right (rev 51, any level, whole team).
export interface AgentTeam {
  // isAgent = 在不在代理树上；level 只有一级代理才有（=1），二级起为 null（不让下级知道自己第几级）。
  // isAgent: in the tree at all; level is 1 for top-level agents and null below.
  isAgent: boolean
  level: number | null
  canManage: boolean
  // 能把直属客户升为推荐官（10-28）：除最后一级都能；一级靠 canManage 整棵树都能升。
  // May promote direct clients: every level but the last; top level promotes tree-wide.
  canPromote: boolean
  canSetPlan: boolean
  // 管理员给的「看直属客户交易报告」权限（2026-11-22）。/ Admin-granted right to view direct customers' reports.
  canViewReports?: boolean
  maxDepth: number
  nodes: AgentTeamNode[]
}

// 「全部客户」的一行：经哪个代理来的（via*），自己是不是代理（agentLevel）。
// One "All customers" row: who they came through, and their own level if an agent.
export interface AgentTreeUser extends AgentLinkUser {
  viaEmail: string | null
  viaNickname: string | null
  // isAgent 人人可见；agentLevel 只有一级代理看得到。/ agentLevel is for top-level viewers only.
  isAgent: boolean
  agentLevel: number | null
}

export interface AgentTreeUsers {
  users: AgentTreeUser[]
  total: number
  limit: number
  offset: number
}

export interface AdminAgentTreeNode {
  userId: string
  email: string
  nickname: string | null
  level: number
  parentUserId: string | null
  links: { id: string; code: string; label: string; isActive: boolean }[]
  directCustomers: number
  teamCustomers: number
  // rev 51：能不能在代理页改会员（只有管理员能开关）。/ May change plans on the agent page (admin-set).
  canSetPlan: boolean
  // 能不能看直属客户的交易报告（2026-11-22，只有管理员能开关）。/ May view direct customers' reports (admin-set).
  canViewReports?: boolean
  createdAt: string | null
}

export interface AdminAgentTree {
  maxDepth: number
  nodes: AdminAgentTreeNode[]
}

// 代理调整客户会员。extend 需要 days（1–60，后端同样卡上限）；downgrade 不带 days。
// Agent-side plan change: extend needs days (1–60, capped server-side too).
export type AgentPlanChange =
  | { email: string; action: 'extend'; days: number }
  | { email: string; action: 'downgrade' }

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
export interface MarketStatus {
  symbol: string
  open: boolean
  source: 'gateway' | 'calendar'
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

// 管理后台：K 线历史保留策略设置 / admin: candle-history retention settings
export interface AdminCandleSettings {
  m1RetentionDays: number
}

// 管理后台：自定义策略平台设置 / admin: custom-strategy platform settings
export interface AdminStrategySettings {
  maxStrategiesPerUser: number
  proOnly: boolean
}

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

// ---------- 公告 / Announcements ----------
// 正文：2026-09-21 起新内容只有一种形态——一块 kind: 'rich'，textZh / textEn
// 里是一段受限 HTML（后台富文本框的产物，白名单见 utils/richText）。
// 前四种 kind 是之前的分块模型，保留只为读：库里已经存着的公告不该因为
// 换了编辑器就变成空白页，管理员下次打开并保存一次就并成一块 rich。
// The body: from 2026-09-21 new content has one shape only — a single
// kind: 'rich' block whose textZh / textEn hold restricted HTML (what the admin's
// rich-text box produces; the whitelist lives in utils/richText). The other four
// kinds are the older block model, kept for reading: rows already stored must not
// turn into blank pages because the editor changed, and one save collapses them.
export type AnnouncementBlockKind = PlatformStrategyBlockKind | 'rich'

export interface AnnouncementBlock {
  kind: AnnouncementBlockKind
  textZh: string
  textEn: string
  imageUrl: string
}
export interface Announcement {
  id: string
  titleZh: string
  titleEn: string
  summaryZh: string
  summaryEn: string
  blocks: AnnouncementBlock[]
  coverImageUrl: string
  pinned: boolean
  published: boolean
  // 发布后弹一张整图卡片。只对填了封面图的公告成立——弹窗主体就是那张图。
  // Show the cover image as a full-card modal after publishing; only meaningful
  // with a cover image, since the image is the popup.
  popup: boolean
  publishedAt: string | null
  createdAt: string
  updatedAt: string
  // 当前用户是否已读（管理端列表恒为 true）/ read by the current user (always true on the admin list)
  read: boolean
}

export interface AnnouncementList {
  items: Announcement[]
  unreadCount: number
  total: number
}

// 当前该弹的那条公告；没有可弹的就是 null。只带弹窗渲染要用的字段。
// The announcement to pop right now, or null. Only what the modal renders.
export interface AnnouncementPopup {
  id: string
  titleZh: string
  titleEn: string
  coverImageUrl: string
}

// 管理员新建 / 修改用；notify 只在本次把 published 翻到 true 时生效。
// Admin create/update payload; notify only acts when this request flips published to true.
export interface AnnouncementInput {
  titleZh: string
  titleEn: string
  summaryZh: string
  summaryEn: string
  blocks: AnnouncementBlock[]
  coverImageUrl: string
  pinned: boolean
  published: boolean
  notify: boolean
  // 没填封面图时后端会把它归一成 false —— 弹窗主体就是那张图。
  // Normalised to false by the backend without a cover image: the image is the popup.
  popup: boolean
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

// 图表画线（后端 rev 55，表 chart_drawings，每个用户每个品种一行）。画线对象在接口层是不透明的
// unknown[]，具体结构由 DrawLayer 自己定。updatedAt 是 UTC ISO 字符串（毫秒），没有行时为 null。
// Chart drawings (backend rev 55, table chart_drawings, one row per user and symbol). Drawing
// objects are opaque unknown[] at the API layer; DrawLayer owns their shape. updatedAt is a UTC
// ISO string (milliseconds), null when there is no row.
export interface ChartDrawingsOut {
  symbol: string
  drawings: unknown[]
  updatedAt: string | null
}

// 图表布局（后端 rev 57，表 chart_layouts）。data 是前端自定的布局 JSON（≤64KB），接口层不透明。
// Chart layouts (backend rev 57, table chart_layouts). data is a frontend-owned layout JSON (≤64KB), opaque here.
export interface ChartLayout {
  id: string
  name: string
  data: unknown
  createdAt: string
  updatedAt: string
}

// K 线批量 / 按时间范围（阶段 6）/ batch and time-range candles (phase 6)
export interface ChartRangeOut {
  symbol: string
  interval: string
  bars: Candle[]
  // 范围内还有更多没返回（被 limit 截断）/ more bars exist in the range than limit allowed
  truncated: boolean
  // 数据库里该品种该周期最早一根的时间（回放可选范围用），没有数据为 null
  // earliest stored bar time for this symbol/interval (replay range), null when none
  earliest: number | null
}

export interface ChartBatchOut {
  interval: string
  series: Record<string, { bars: Candle[]; hasMore: boolean }>
}

// 交易时段（网关透传）。day: 0=周日…6=周六；open/close 是服务器时间当天分钟数（0–1440）。
// Trading sessions (gateway passthrough). day 0=Sun…6=Sat; open/close are minutes of the server-time day.
export interface ChartSessions {
  symbol: string
  known: boolean
  openNow: boolean | null
  holiday: boolean
  nextOpenAt: string | null
  serverUtcOffsetSec: number | null
  sessions: { day: number; open: number; close: number }[]
  source: string
}

// 品种规格。拿不到的字段为 null / symbol spec; unknown fields are null
export interface ChartSymbolSpec {
  symbol: string
  digits: number | null
  contractSize: number | null
  tickSize: number | null
  tickValue: number | null
  volumeMin: number | null
  volumeMax: number | null
  volumeStep: number | null
  currencyBase: string | null
  currencyProfit: string | null
  currencyMargin: string | null
  description: string | null
  source: string
}

// 日内涨跌基准：当前券商日线的开盘价和前一根日线收盘价 / day-change reference from broker daily bars
export interface ChartDayRef {
  open: number
  prevClose: number | null
  t: number
}

export interface ChartDrawingsSaved {
  symbol: string
  // 空数组 = 删除，此时为 null / null after an empty save (the row is deleted)
  updatedAt: string | null
}

export interface ChartDrawingSymbol {
  symbol: string
  count: number
  updatedAt: string | null
}

// 图表警报（后端 rev 56，表 chart_alerts）。spec 按 kind 不同：
//   price：{level} 或 {lo, hi}（通道类）或 {value, bars}（按幅度移动）；
//   drawing：{lines: [{t1,p1,t2,p2,extL,extR}], win?: [t1, t2], label}；
//   indicator：{ind: {type, inputs, plot}, target: {kind:'value',v} | {kind:'band',lo,hi} | {kind:'plot',plot} | {kind:'price'}}。
// 都可带 ref（建 / 改那一刻的价格，服务端拿它当「上一跳」）与 label（显示用）。
// Chart alerts (backend rev 56). spec depends on kind (see above); ref = the price at create / edit
// time (the server's first "previous tick"), label = display only.
export type ChartAlertKind = 'price' | 'drawing' | 'indicator'
export type ChartAlertCond =
  | 'cross' | 'crossUp' | 'crossDown' | 'gt' | 'lt'
  | 'enter' | 'exit' | 'inside' | 'outside'
  | 'moveUp' | 'moveDown' | 'moveUpPct' | 'moveDownPct'
export type ChartAlertTrigger = 'once' | 'bar' | 'close'
export type ChartAlertStatus = 'active' | 'paused' | 'fired' | 'expired'
export interface ChartAlertIn {
  symbol: string
  kind: ChartAlertKind
  cond: ChartAlertCond
  spec: Record<string, unknown>
  trigger: ChartAlertTrigger
  interval: string
  message: string
  push: boolean
  email: boolean
  expiresAt: string | null
  drawingId: string | null
  active: boolean
}
export interface ChartAlert extends Omit<ChartAlertIn, 'active'> {
  id: string
  status: ChartAlertStatus
  fireCount: number
  lastFiredAt: string | null
  createdAt: string
  updatedAt: string
}
export interface ChartAlertLogItem {
  id: string
  alertId: string | null
  symbol: string
  price: number | null
  message: string
  firedAt: string
}
// WS CHART_ALERT_FIRED 的 data / the data of WS CHART_ALERT_FIRED
export interface ChartAlertFired {
  id: string
  symbol: string
  price: number
  message: string
  firedAt: string
  status: ChartAlertStatus
}

// WS CHART_DRAWINGS_UPDATE 的 data，也是 window 事件 prismx:chart-drawings-update 的 detail。
// 不带画线本身：正开着这个品种的设备自己再 getDrawings 一次。
// The data of WS CHART_DRAWINGS_UPDATE and the detail of the window event
// prismx:chart-drawings-update. No drawings payload: a device showing that symbol refetches.
export interface ChartDrawingsUpdate {
  symbol: string
  updatedAt: string | null
}

// 站内通知（铃铛面板的「消息」段）。标题不在数据里——按 kind 取 i18n 文案，
// 后端刻意不存文案，否则切语言只对新通知生效。
// In-app notifications (the bell panel's "messages" section). No title in the
// data: it comes from `kind` via i18n. The backend deliberately stores no copy,
// otherwise switching language would only affect newly created rows.
export type NotificationKind = 'ticket_reply' | 'ticket_new' | 'comp_public_name' | 'support_reminder' | 'support_alert'
  | 'lucky_ticket' | 'lucky_ticket_expiring' | 'lucky_prize_delivered' | 'lucky_prize_cancelled'

export interface NotificationFeedItem {
  id: string
  kind: NotificationKind
  // 这件事发生在什么上面（工单标题等），作为副标题显示。
  // What it happened to (a ticket title, …), rendered as the subtitle.
  text: string
  link: string
  read: boolean
  createdAt: string
}

export interface NotificationFeed {
  items: NotificationFeedItem[]
  unreadCount: number
}

// 工单系统 / ticket system
// follow_up = 客服主动来信（rev 41），用户提交表单不提供这一项。
// follow_up = a letter opened by support staff (rev 41); never offered on the user form.
export type TicketCategory = 'account' | 'payment' | 'claim' | 'technical' | 'feature' | 'follow_up'
export type TicketPriority = 'low' | 'normal' | 'urgent'
export type TicketStatus = 'open' | 'in_progress' | 'closed'

export interface TicketReply {
  id: string
  authorId: string
  authorEmail: string
  authorRole: 'user' | 'support' | 'admin'
  // 工作人员昵称：只下发给工作人员视角（用户侧一律只显示「Signal Lab 客服」）；用户本人的回复为 null。
  // Staff nickname, sent to staff viewers only (users just see "Signal Lab Support"); null on user replies.
  authorName?: string | null
  // 内部备注：只有工作人员视角会收到 / internal note: only ever sent to staff
  internal?: boolean
  body: string
  // 附图的签名 URL（几小时后过期，别存）；签不出来的那几张只算进 imageCount。
  // 列表预览里 images 恒为空，只有 imageCount。
  // Signed image URLs (expire after a few hours; don't persist). Images that couldn't be
  // signed only count towards imageCount. List previews carry imageCount alone.
  images?: string[]
  imageCount?: number
  createdAt: string
}

export interface Ticket {
  id: string
  userId: string
  userEmail: string
  title: string
  category: TicketCategory
  priority: TicketPriority
  status: TicketStatus
  createdAt: string
  updatedAt: string
  replies: TicketReply[]
  // 指派（rev 41）：只在工作人员视角下有值 / assignment, staff view only
  assigneeId?: string | null
  assigneeName?: string | null
  // 提交人昵称，工作人员视角才有（快捷回复 {nickname} 用）/ submitter nickname, staff view only
  userNickname?: string | null
}

export interface TicketListItem {
  id: string
  userEmail: string
  title: string
  category: TicketCategory
  priority: TicketPriority
  status: TicketStatus
  updatedAt: string
  latestReply: TicketReply | null
  userId?: string | null
  assigneeId?: string | null
  assigneeName?: string | null
}

// 游戏化（设计 §6/§11）/ Gamification
// 勋章稀有度 / badge rarity tiers
// 勋章（2026-09-07 改制）：四枚进阶勋章各有 1 铜 / 2 银 / 3 金三档（maxTier=3），
// 两枚独立勋章没有档位（maxTier=0）。tier 是当前到达的档，未获得为 0。
// Badges (2026-09-07 overhaul): four tiered badges with 1 bronze / 2 silver /
// 3 gold (maxTier=3), two standalone ones without tiers (maxTier=0). tier is the
// tier reached so far, 0 when unearned.
export type BadgeShelf = 'tiered' | 'special' | 'limited'

export interface BadgeProgress {
  value: number
  target: number
  unit: string
}

export interface GamificationBadge {
  id: string
  category: string
  // 陈列层：进阶（三档）/ 特殊（无档、仍可获得）/ 绝版（窗口关闭后停发）。成就页
  // 三层完全按它分。Shelf drives the three achievements-page groups.
  shelf: BadgeShelf
  // 绝版勋章的停发时刻（ISO），其余为 null。Closing time for limited badges, else null.
  closesAt: string | null
  // 三档各自的进度（当前值 / 目标 / 单位 i18n 键），只有"数到某个数"的勋章有，
  // 其余为 null。见 badge_progress.py。Per-tier progress for count-based badges.
  progress: BadgeProgress[] | null
  maxTier: number
  tier: number
  earned: boolean
  awardedAt: string | null
  equipped: boolean
  // 全站拥有此勋章的用户数（不分档），与各档当前持有人数 [铜, 银, 金]（独立
  // 勋章为空数组）。一次分组计数覆盖全部勋章，见 build_me_payload。
  // Sitewide holders (any tier) and current holders per tier [bronze, silver,
  // gold] (empty for standalone badges). One grouped count, see build_me_payload.
  owners: number
  tierOwners: number[]
}

// 单个条件（任务）的判定状态。progressNow/progressTarget/currentWinRate 只在
// 有进度可展示的条件上出现（如"累计交易日 30 天"），纯布尔条件（如"设置昵称"）
// 不带这些字段。state 为 locked 时表示同组前置条件未满足，任务尚未开始计入。
// One task's judged state. progressNow/progressTarget/currentWinRate appear only
// on conditions that have progress to show (e.g. "30 real-account trading
// days"); purely boolean conditions (e.g. "set a nickname") omit them. state
// "locked" means the group's prerequisite tasks aren't met yet, so this one
// hasn't started counting.
export interface GamificationTask {
  id: string
  done: boolean
  // 进度种类：前端据此选单位与画法（后端 condition_states 下发）
  // Progress kind — the page picks units and bar style from it (sent by condition_states)
  kind?: 'boolean' | 'days' | 'trades' | 'lots' | 'profit' | 'winrate'
  progressNow?: number
  progressTarget?: number
  state?: 'locked' | 'pending' | 'done'
  currentWinRate?: number | null
}

export interface GamificationGroup {
  group: string
  tasks: GamificationTask[]
}

// 单个 MT5 账号在胜率窗口内的表现 / one MT5 login's performance within the win-rate window
export interface GamificationPerLoginWinRate {
  login: string
  trades: number
  wins: number
  winRate: number | null
  // 该账号在窗口内被剔出统计范围的下单数（非实盘等），不是一个布尔标记。
  // Count of this login's window orders excluded from the assessment (e.g.
  // non-real-account orders) — a count, not a boolean flag.
  excluded: number
}

export interface GamificationWinRate {
  value: number | null
  windowDays: number
  perLogin: GamificationPerLoginWinRate[]
}

// GET /gamification/me 的完整响应。 / full response of GET /gamification/me
export interface GamificationMe {
  level: number
  title: string
  groups: GamificationGroup[]
  badges: GamificationBadge[]
  winRate: GamificationWinRate
  nickname: string | null
  // 2026-09-19 起没有任何展示路径读它（榜单/主页一律展示昵称原样，打码的是账户
  // 号），账户页那个开关也下线了；字段保留只为不动接口形状。
  // No display path reads this since 2026-09-19 (boards and profiles always show
  // the nickname as typed and the account number is what's masked) and the
  // account-page switch is gone; the field stays only to keep the API shape.
  nicknamePublic: boolean
  leaderboardOptOut: boolean
  // equippedBadge 是列表首枚（榜单/比赛行上画的那枚默认）；equippedBadges 是
  // 全部佩戴（有序，最多 3 枚），只在成就页展示。
  // equippedBadge is the list's first entry (the default drawn on leaderboard /
  // competition rows); equippedBadges is the full ordered set (max 3), shown
  // only on the achievements page.
  equippedBadge: string | null
  equippedBadges: string[]
  // 全站用户数（详情层拥有率 owners/population 的分母）。
  // Sitewide user count (the denominator for the detail layer's owners/population rate).
  population: number
}

// GET /gamification/winrate-summary 的响应（设计 §2.4/§7）：仪表盘胜率卡的
// 轻量并行数据源——独立于 /gamification/me，服务端做了 60 秒缓存，可以放心
// 跟 orderApi.winrate() 同一个 45 秒轮询节奏一起拉。
// Response of GET /gamification/winrate-summary (§2.4/§7): the lightweight,
// parallel data source for the dashboard win-rate card — separate from
// /gamification/me, server-side cached for 60s, safe to poll on the same 45s
// cadence as orderApi.winrate().
export interface GamificationWinRateSummary {
  winRate: number | null
  windowDays: number
  trades: number
  level: number
  title: string
  // 下一级毕业线的胜率门槛；下一关不含胜率条件（如一级 qicheng）或已满级时为
  // null——区分这两种 null 要看 isMaxLevel。
  // The next level's win-rate graduation bar; null when the next group has no
  // win-rate condition (e.g. level 1's qicheng) or at max level — disambiguate
  // the two via isMaxLevel.
  nextWinRateTarget: number | null
  // 是否已达下一级胜率门槛（严格大于，跟 conditions.py 的判定口径一致，
  // ==target 不算达标）；nextWinRateTarget 为 null 时这里也是 null。
  // Whether the next win-rate bar is already cleared (strictly greater than,
  // matching conditions.py's judging — == target does not count); null
  // whenever nextWinRateTarget is null.
  metNext: boolean | null
  // 距下一级还差多少个百分点：null=胜率未知（trades=0）、下一关无胜率条件、
  // 或已满级；0=恰好卡在门槛上或以上（配合 metNext 判断到底是否已达标）；
  // 否则是正数（尚差多少个百分点）。
  // Percentage points still needed to clear the next bar: null = win rate
  // unknown (trades=0), the next group has no win-rate condition, or max
  // level; 0 = sitting at or above the bar (pair with metNext to know whether
  // it's actually cleared); otherwise a positive number of points still needed.
  gapPct: number | null
  // 下一关里还没做完的条件数（含非胜率条件）；已满级时为 null。
  // Undone condition count in the next group (including non-win-rate ones);
  // null at max level.
  remainingToNext: number | null
  // 是否已满级（GROUPS 里没有下一关了），取代前端曾经硬编码的 level >= 6。
  // Whether the user is already at max level (no next group in GROUPS) —
  // replaces the frontend's former hardcoded level >= 6 check.
  isMaxLevel: boolean
}

// PATCH /auth/profile 的请求体：全部可选，只改传了的字段。equippedBadge 显式
// 传 null 表示卸下勋章，与不传（保持不变）不同。
// PATCH /auth/profile request body: every field optional, only sent ones
// change. equippedBadge: null explicitly unequips, distinct from omitting it.
export interface ProfilePatch {
  nickname?: string
  // 仍可写入，但已不影响任何展示（见 GamificationMe.nicknamePublic）。
  // Still writable but no longer affects any display (see GamificationMe).
  nicknamePublic?: boolean
  leaderboardOptOut?: boolean
  equippedBadge?: string | null
  // 有序佩戴列表，首枚为默认；传 [] = 全部卸下。同时传两个字段时后端以本字段为准。
  // Ordered equipped list, first = default; [] unequips all. When both fields are
  // sent the backend takes this one.
  equippedBadges?: string[]
  // 公开主页：允许他人看到综合胜率与考核笔数。/ Public profile: expose win rate & trade count.
  statsPublic?: boolean
}

export interface ProfileOut {
  nickname: string | null
  // 改完还欠不欠昵称。补全资料页据此清掉本地 user 上的标记。
  // Whether a nickname is still owed after this write; the completion page clears its flag off it.
  needsNickname: boolean
  nicknamePublic: boolean
  leaderboardOptOut: boolean
  equippedBadge: string | null
  equippedBadges: string[]
  statsPublic: boolean
}

// GET /gamification/profile/{publicId}（2026-09-07 公开主页设计）。displayName
// 就是对方的昵称原样（2026-09-19 起不再按开关打码，见 LeaderboardRow）；主页上
// 不出现账户号，stats 仅在对方开了 statsPublic（或本人自看）时非空。
// Public profile payload. displayName is the owner's nickname as typed (no
// per-user masking since 2026-09-19, see LeaderboardRow); the profile carries
// no account number, and stats is non-null only when the owner has statsPublic
// on (or the viewer is the owner).
export interface PublicProfile {
  displayName: string
  isSelf: boolean
  level: number
  title: string
  equippedBadges: { id: string; tier: number }[]
  memberSince: string | null
  badges: { id: string; tier: number; awardedAt: string | null }[]
  boards: {
    board: LeaderboardBoard
    period: 'week' | 'month'
    periodKey: string
    entries: { login: string; rank: number; score: number }[]
  }[]
  competitions: { id: string; name: string; login: string; finalRank: number; finalScore: number | null }[]
  stats: { winRate: number | null; windowDays: number; trades: number } | null
  statsPublic: boolean
}

// 排行榜（设计 §4.3）/ Leaderboard
// 榜单 id：收益率榜 / 胜率榜——与后端 LEADERBOARD_BOARDS 一一对应。
// Board id: return-rate board / win-rate board — matches backend LEADERBOARD_BOARDS 1:1.
export type LeaderboardBoard = 'return_pct' | 'win_rate'

// 榜单一行：displayName 是昵称原样（没设昵称的老账号才退回打码邮箱前缀），
// login 是**打码后**的交易账户号——中间两位换成 **（后端算好下发，见
// identity.mask_account）。真实账户号只在 isSelf 那一行（观众自己）和管理端
// reveal 路径上下发，所以 login 仍可当 React key、也仍能跟「我的参赛账户」对上。
// One leaderboard row: displayName is the nickname as typed (only legacy
// accounts without one fall back to a masked email local part), and login is the
// trading account number with its middle two characters masked (done
// server-side, see identity.mask_account). The real number ships only on the
// viewer's own row (isSelf) and on the admin reveal path, so login still works
// as a React key and still matches against "my competition entries".
export interface LeaderboardRow {
  rank: number
  displayName: string
  login: string
  score: number
  // sample 仍在负载里（排序的次级键、未上榜进度都要用），只是榜单页不再展示。
  // sample stays in the payload (it is the sort tiebreaker and feeds the
  // not-ranked progress block); the board just no longer displays it.
  sample: number
  isSelf: boolean
  equippedBadge: string | null
  // 佩戴勋章的档位（画金银铜用）；没戴 / 独立勋章为 0。
  // The equipped badge's tier (bronze / silver / gold); 0 when none or standalone.
  equippedBadgeTier?: number
  // 公开主页标识（users.public_id，不透明随机串，不是 user_id）；点名字进
  // /u/{profileId}。旧后端响应没有这个键时退回不可点。
  // Public-profile token (users.public_id — opaque, not the user_id); names
  // link to /u/{profileId}. Absent on older backend payloads → not clickable.
  profileId?: string | null
  // 以下三个只在管理端预览（GET /admin/gamification/leaderboard 与
  // GET /admin/competitions/{id}/board）里出现——用户端响应永远不带它们
  // （不下发 user_id、账户号打码是 §4.3 的契约）。这两条管理端路径同时也是
  // login 带完整账户号的唯一场合。
  // These three appear only in the admin previews (GET
  // /admin/gamification/leaderboard and GET /admin/competitions/{id}/board);
  // the user-facing response never carries them (no user_id and a masked
  // account number are the §4.3 contract). Those two admin paths are likewise
  // the only place login carries the full account number.
  userId?: string
  nickname?: string | null
  email?: string
  // 实盘标记的来源（同样只在管理端预览出现）：group / login_rule / server_rule 是券商
  // 或后台规则给的；self 是桥接程序自报、没人核实过，预览里标「自报」供抽查。
  // Provenance of the real-account flag (admin preview only): group / login_rule /
  // server_rule are broker- or admin-derived; self is the bridge's unverified claim.
  tradeModeSource?: string | null
}

// GET /gamification/leaderboard 、GET /admin/gamification/leaderboard 的完整
// 响应。me 为 null 表示本期未上榜（含未参与）。
// Full response of GET /gamification/leaderboard and
// GET /admin/gamification/leaderboard. me is null when not ranked this
// period (including not having participated).
// 当前生效的入榜门槛（后端 boards.board_gates 下发，管理端可调）——前端渲染
// 榜规文案/未上榜提示用这份活数字，不再写死 5/20/500。比赛详情页
// （CompetitionDetail.board）复用同一个 LeaderboardPayload 形状，因此也带这份
// gates。
// The currently effective entry gates (sent by the backend's
// boards.board_gates, admin-adjustable) — the frontend renders its rules copy
// / not-ranked hint from this live number instead of hardcoding 5/20/500. The
// competition detail page reuses this same LeaderboardPayload shape
// (CompetitionDetail.board), so it carries gates too.
export interface LeaderboardGates {
  minTradesReturn: number
  minTradesWinrate: number
  minBaselineUsd: number
  // 本金上限：只有比赛（且本场设了上限）才有值，周期榜恒为 null。
  // Capital ceiling: set only by a competition that has one; standing boards send null.
  maxBaselineUsd?: number | null
  // 胜率榜是否要求本期盈亏为正（管理端可配，默认关）。为 false 时不渲染那条榜规芯片。
  // Whether the win-rate board requires positive period P&L (admin-configurable,
  // default off). When false, that gate chip isn't rendered.
  winrateRequireProfit: boolean
}

// 观众本期未上榜但已拍过基线时的进度块（多账户取本期已判定整仓数最多的
// 那个）；本期从未拍过基线（未参与/未开实盘账户）时为 null。
// The viewer's progress block when unranked this period but with at least
// one account baseline taken (with multiple accounts, the one with the most
// resolved positions this period); null when no baseline was ever taken
// this period (didn't participate / no real account yet).
export interface LeaderboardProgress {
  login: string
  sample: number
  baselineUsd: number
  minTrades: number
  minBaselineUsd: number
}

// 上期冠军（领奖台/空榜提示用）——上一个自然周/月的第一名，displayName 同样是
// 昵称（这一行不带账户号）。比赛榜（period_key 形如 comp:<id>）没有"上一期"概念，
// 恒为 null。
// Previous period's #1 (used by the podium / empty-state hint) — the prior
// natural week/month's rank-1 row, displayName being the nickname as well (this
// row carries no account number). A
// competition board (period_key like comp:<id>) has no "previous period"
// concept and this is always null there.
export interface LeaderboardPreviousWinner {
  displayName: string
  score: number
  profileId?: string | null
}

// GET /admin/gamification/leaderboard/periods：某一类（周 / 月）有快照的期，新的在前；
// 进行中的那一期恒在第一行（current=true）。counts 是两张榜各自的上榜账户数。
// Admin history picker: periods of one kind that have snapshots, newest first;
// the running one is always first. counts = ranked accounts per board.
export interface AdminLeaderboardPeriod {
  periodKey: string
  current: boolean
  start: string
  end: string
  counts: Record<LeaderboardBoard, number>
}

// GET /admin/gamification/leaderboard/user/{id}：某人每一期、每张榜、每个账户的名次（不含比赛）。
// One user's weekly / monthly placements per period, board and account (no competitions).
export interface AdminBoardHistoryEntry {
  periodKey: string
  kind: 'week' | 'month'
  board: LeaderboardBoard
  login: string
  rank: number
  total: number
  score: number
  sample: number | null
  computedAt: string | null
}

export interface AdminBoardHistory {
  userId: string
  email: string
  displayName: string
  entries: AdminBoardHistoryEntry[]
}

export interface LeaderboardPayload {
  board: string
  periodKey: string
  rows: LeaderboardRow[]
  me: { rank: number; score: number; sample: number; login: string } | null
  progress?: LeaderboardProgress | null
  previousWinner?: LeaderboardPreviousWinner | null
  gates: LeaderboardGates
  // 周期边界/封存时间：只对能被自然周/月 key 解析出边界的榜单出现——比赛
  // 详情页复用同一个响应形状，其 period_key（comp:<id>）解析不了边界，
  // 三个字段整段缺席，而不是 null。
  // Period bounds / seal time: present only for a board whose period key
  // resolves to natural week/month bounds — the competition detail page
  // reuses this same response shape, and its period_key (comp:<id>) has no
  // bounds to derive, so the three fields are absent entirely, not null.
  periodStart?: string
  periodEnd?: string
  sealAt?: string
  // 上次快照写入时间——快照为空（还没人上榜）时没有可取的时间，缺席。
  // When the snapshot was last written — absent when there are no rows to
  // take a time from (nobody has qualified yet).
  snapshotAt?: string
}

// 游戏化设置组（管理端，GET/PATCH /admin/gamification/settings）。
// Gamification settings group (admin, GET/PATCH /admin/gamification/settings).
export interface GamificationSettings {
  userVisible: boolean
  leaderboardVisible: boolean
  competitionsVisible: boolean
  minBaselineUsd: number
  // 两榜入榜笔数门槛（管理端可调，内测期放松、生产期收紧）。
  // Trade-count gates for the two boards (admin-adjustable; loose in beta,
  // strict in production).
  minTradesReturn: number
  minTradesWinrate: number
  // 胜率榜盈亏正闸：设计上是条原则（高胜率 ≠ 赚钱），2026-09-04 改成可配，默认关。
  // Win-rate profit gate: a principle by design (a high win rate isn't profit);
  // made configurable on 2026-09-04, default off.
  winrateRequireProfit: boolean
  // 交易报告 + 交易人格（2026-11-22）：用户可见总开关、月底 AI 点评开关，默认都关。
  // Trading report + persona: user switch and month-end AI comment switch, both off by default.
  personaVisible?: boolean
  personaAiComment?: boolean
  // 交易报告的三个功能开关（2026-11-28），默认都关：模拟盘预览人格、本月目标 + 目标人格、推荐官客户看板。
  // Three report feature switches, all off by default: demo persona preview, monthly goals, ambassador board.
  personaDemoPreview?: boolean
  personaGoals?: boolean
  personaAgentBoard?: boolean
  personaWeekAi?: boolean
  // 公开比赛页总开关（设计 §1.7）：关掉时所有 /c 页 404，出问题先关这里。默认 false。
  // Kill switch for public competition pages (design §1.7); off = every /c page 404s.
  competitionsPublicEnabled: boolean
  // 主推比赛（§1.3）：null = 自动取最近一场可公开的 running/upcoming。
  // Featured competition (§1.3); null = auto-pick the nearest public running/upcoming one.
  featuredCompetitionId: string | null
}

// PATCH /admin/gamification/settings 请求体：全部可选，只改传了的字段。
// PATCH /admin/gamification/settings request body: every field optional,
// only the ones actually sent change.
export interface GamificationSettingsPatch {
  userVisible?: boolean
  leaderboardVisible?: boolean
  competitionsVisible?: boolean
  minBaselineUsd?: number
  minTradesReturn?: number
  minTradesWinrate?: number
  winrateRequireProfit?: boolean
  personaVisible?: boolean
  personaAiComment?: boolean
  personaDemoPreview?: boolean
  personaGoals?: boolean
  personaAgentBoard?: boolean
  personaWeekAi?: boolean
  competitionsPublicEnabled?: boolean
  featuredCompetitionId?: string | null
}

// 交易比赛（设计 §1.7/§1.8/§1.9，Phase 3）/ Trading competitions
// 计分指标：与排行榜同一套值域（后端 _METRICS 与 LEADERBOARD_BOARDS 完全一致），
// 复用 LeaderboardBoard 而不是另定义一遍同样的两个字面量。
// Scoring metric: the same value domain as the leaderboard (backend _METRICS
// matches LEADERBOARD_BOARDS exactly) — reuses LeaderboardBoard rather than
// redeclaring the same two literals.
export type CompetitionMetric = LeaderboardBoard
// 参赛方式：signup 报名制（用户在报名窗口内自选账户）/ auto 自动参赛（开赛时
// 全部达标实盘账户自动入场，退榜用户除外）。
// Enrollment mode: signup (user picks an account within the registration
// window) / auto (every qualifying real account is auto-enrolled at start,
// opted-out users excluded).
export type CompetitionEnrollment = 'signup' | 'auto'
// 状态只进不退：draft→upcoming→running→ended→settled。draft 对用户端一律
// 视同不存在（后端 404），只出现在管理端。
// Status only advances: draft→upcoming→running→ended→settled. draft is
// treated as nonexistent on the user-facing API (backend 404s it) and only
// ever appears on the admin side.
export type CompetitionStatus = 'draft' | 'upcoming' | 'running' | 'ended' | 'settled'

// 比赛概览（用户端 GET /competitions 的分组列表项，GET /competitions/{id} 详情
// 的基础字段）。startsAt/endsAt 理论上非 draft 比赛必填，但后端输出防御性地
// 允许 null，这里如实跟随。
// Competition summary (list-grouping item of the user-facing GET /competitions,
// and the base fields of GET /competitions/{id}). startsAt/endsAt are required
// for any non-draft competition in practice, but the backend's output is
// defensively nullable, so this follows suit.
// 参赛账户类型：real 只收实盘、demo 只收模拟/赛区。一场比赛只收一类。
// Account track: real takes live accounts only, demo takes demo/contest only.
// A competition takes one kind.
export type CompetitionTrack = 'real' | 'demo'

export interface CompetitionSummary {
  id: string
  name: string
  description: string | null
  metric: CompetitionMetric
  enrollment: CompetitionEnrollment
  status: CompetitionStatus
  // 参赛账户类型：报名选择器按它过滤（见 CompetitionsPage）。
  // Account track; the registration selector filters by it (see CompetitionsPage).
  track: CompetitionTrack
  regOpensAt: string | null
  regClosesAt: string | null
  startsAt: string | null
  endsAt: string | null
  prizeNote: string | null
  // 已终审比赛的冠军（榜首那一行，昵称原样，不带账户号）；未终审或空榜为 null。
  // 列表页的荣誉墙靠它把冠军摆出来，不必逐场打开详情。
  // The champion of a settled competition (its rank-1 row: the nickname as
  // typed, no account number); null while unsettled or when nobody ranked. The
  // list page's hall of champions shows them without opening each detail.
  champion?: CompetitionChampion | null
  // 榜首三行（进行中 / 已结束 / 已终审都有；未开赛为空）——列表头版的跑马灯用。
  // Top three rows (running / ended / settled; empty before start), for the list
  // page's ticker.
  top?: CompetitionChampion[]
  // 未取消资格的参赛账户数。/ Entered accounts not disqualified.
  participants?: number
}

export interface CompetitionChampion {
  displayName: string
  score: number
  equippedBadge: string | null
  equippedBadgeTier?: number
  profileId?: string | null
}

// GET /competitions 的完整响应：非 draft 比赛按状态分组。
// Full response of GET /competitions: non-draft competitions grouped by status.
export interface CompetitionListGrouped {
  upcoming: CompetitionSummary[]
  running: CompetitionSummary[]
  finished: CompetitionSummary[]
}

// 当前用户在这场比赛下的一个参赛条目（GET /competitions/{id} 的 myEntries 项）。
// One of the current user's entries in this competition (an item of
// GET /competitions/{id}'s myEntries).
export interface CompetitionEntry {
  login: string
  scoringFrom: string | null
  finalRank: number | null
  finalScore: number | null
  disqualified: boolean
  // 计分起点之后已平仓的笔数（与榜单 sample 同口径）；旧后端没有该键。
  // Closed positions since scoringFrom (same definition as the board's sample); absent on older backends.
  sample?: number | null
  // 公开页是否显示我的昵称：true 显示 / false 匿名 / null 未表态（匿名）。
  // Public-page nickname: true shown / false anonymous / null undecided (anonymous).
  publicName?: boolean | null
}

// GET /competitions/{id} 的完整响应：概览 + 实时榜（LeaderboardPayload 同一套
// 形状，行构造复用 gamification.build_board_rows_payload）+ 我的参赛条目 +
// 是否待终审（status=="ended"）。
// Full response of GET /competitions/{id}: summary + live board (same shape as
// LeaderboardPayload — the row construction is shared with
// gamification.build_board_rows_payload) + my entries + whether it's pending
// final settlement (status=="ended").
export interface CompetitionDetail extends CompetitionSummary {
  board: LeaderboardPayload
  myEntries: CompetitionEntry[]
  pendingSettle: boolean
  // 本场是否在公开页可见（总开关 + public_view + 模拟/报名制/开户链接，后端判定）。
  // Whether this competition is publicly visible (master switch + public_view + demo/signup/link; backend-decided).
  publicView?: boolean
  // 本场开户链接（报名准备清单「去开户」用）。/ This competition's account-opening link.
  openAccountUrl?: string | null
  // openAccountUrl 是不是换成了用户所属代理的链接（是则前端按 Make Capital 白名单再验）。
  // Whether openAccountUrl is the user's agent's link (then re-checked against the allowlist).
  openAccountFromAgent?: boolean
}

// POST /competitions/{id}/register 的响应。 / response of POST /competitions/{id}/register
export interface CompetitionRegisterResult {
  login: string
  scoringFrom: string | null
}

// 公开比赛页载荷（GET /public/competitions/{id}，设计 §3.1）——字段白名单，没有 login/profileId/userId
// Public payload, whitelisted fields only (no login/profileId/userId).
export interface PublicCompetitionRow {
  rank: number
  displayName: string | null
  score: number
  sample: number
  equippedBadge: string | null
  equippedBadgeTier: number
}
export interface PublicCompetitionGates { minBaselineUsd: number; maxBaselineUsd: number | null; minTrades: number }
export interface PublicCompetition {
  id: string
  name: string
  description: string | null
  prizeNote: string | null
  metric: CompetitionMetric
  track: CompetitionTrack
  enrollment: CompetitionEnrollment
  status: Exclude<CompetitionStatus, 'draft'>
  regOpensAt: string | null
  regClosesAt: string | null
  startsAt: string | null
  endsAt: string | null
  participants: number
  gates: PublicCompetitionGates
  openAccountUrl: string | null
  snapshotAt: string | null
  rows: PublicCompetitionRow[]
  nextCompetitionId: string | null
}
export type PublicCompetitionStep = 'view' | 'cta' | 'open_account'
export interface PublicCompetitionEvent { compId: string; step: PublicCompetitionStep; ref?: string }

// 管理端比赛行（GET/POST /admin/competitions、PATCH /admin/competitions/{id}
// 的响应）：概览字段之上多带 track（Phase 4 预留，恒为 "real"）、createdAt、
// participantCount。autoEnrolled 只在这次 PATCH 把状态推进到 running 且
// enrollment=="auto" 时才出现——展示"这次自动拉入了几个账户"。
// Admin competition row (response of GET/POST /admin/competitions and
// PATCH /admin/competitions/{id}): adds track (reserved for Phase 4, always
// "real"), createdAt, participantCount on top of the summary fields.
// autoEnrolled appears only when this PATCH advanced status to running with
// enrollment=="auto" — how many accounts were just auto-enrolled.
export interface CompetitionAdminRow extends CompetitionSummary {
  track: CompetitionTrack
  // 本场专属门槛；null = 跟随管理端「游戏化」页签的全局设置。
  // This competition's own gates; null = follow the global settings on the admin
  // Gamification tab.
  minBaselineUsd: number | null
  // 本金上限；null = 不设上限。与下限相等 = 只收这一个金额。
  // Capital ceiling; null = none. Equal to the floor = that exact amount only.
  maxBaselineUsd: number | null
  minTrades: number | null
  createdAt: string | null
  participantCount: number
  // 公开比赛页（§1.7）：只允许模拟赛 + 报名制 + https 开户链接，后端校验。
  // 与文案、报名窗口一样在非 draft 白名单里——开赛后仍可改。
  // Public page (§1.7): demo + signup + https account link only (validated server-side).
  // On the non-draft allow-list like copy and the registration window.
  publicView: boolean
  openAccountUrl: string | null
  autoEnrolled?: number
}

// POST /admin/competitions 请求体。startsAt/endsAt 必填，其余按管理端表单可选。
// POST /admin/competitions request body. startsAt/endsAt are required; the
// rest follow the admin form's optionality.
export interface CompetitionCreate {
  name: string
  description?: string | null
  metric: CompetitionMetric
  enrollment: CompetitionEnrollment
  regOpensAt?: string | null
  regClosesAt?: string | null
  startsAt: string
  endsAt: string
  prizeNote?: string | null
  track?: CompetitionTrack
  // 省略 = 跟随全局；显式 null（仅 PATCH）= 改回跟随全局。
  // Omitted = follow the global settings; an explicit null (PATCH only) = go back
  // to following them.
  minBaselineUsd?: number | null
  maxBaselineUsd?: number | null
  minTrades?: number | null
  publicView?: boolean
  openAccountUrl?: string | null
}

// PATCH /admin/competitions/{id} 请求体：全部可选，只改传了的字段——draft 状态
// 下全字段可改，非 draft 状态下后端只接受文案与报名窗口字段（其余出现即 400），
// status 走单独的相邻推进校验。这些约束由后端强制，此处仅描述字段形状。
// PATCH /admin/competitions/{id} request body: every field optional, only the
// ones sent change. In draft, every field is editable; once non-draft the
// backend accepts only copy + registration-window fields (anything else 400s),
// and status follows its own adjacent-advance check. Those constraints are
// enforced server-side; this only describes the field shapes.
export interface CompetitionPatch {
  name?: string
  description?: string | null
  metric?: CompetitionMetric
  enrollment?: CompetitionEnrollment
  regOpensAt?: string | null
  regClosesAt?: string | null
  startsAt?: string
  endsAt?: string
  prizeNote?: string | null
  status?: CompetitionStatus
  track?: CompetitionTrack
  minBaselineUsd?: number | null
  maxBaselineUsd?: number | null
  minTrades?: number | null
  publicView?: boolean
  openAccountUrl?: string | null
}

// GET /admin/competitions/{id}/participants 的一行、PATCH 参赛条目的响应。
// One row of GET /admin/competitions/{id}/participants, and the response of
// PATCHing a participant.
export interface ParticipantAdminRow {
  id: string
  userId: string
  email: string | null
  login: string
  registeredAt: string | null
  scoringFrom: string | null
  finalScore: number | null
  finalRank: number | null
  disqualified: boolean
  disqualifyReason: string | null
  // 以下只在 GET 名单里有（PATCH 回包不带，前端合并时保留旧值）。
  // Below: GET list only (absent from PATCH replies; the panel merges to keep them).
  nickname?: string | null
  balanceAtSignup?: number | null
  balanceAtScoringStart?: number | null
  balance?: number | null
  equity?: number | null
  accountOnline?: boolean | null
  accountRevoked?: boolean
  netCashflow?: number | null
  // 资金进出超过报名本金 5%：后台标黄人工复核（比赛分母固定为报名本金，不再因此出榜）。
  // Cash flow beyond 5% of signup capital: flagged for review (no longer drops the row).
  cashflowFlagged?: boolean
  // 比赛结束持仓快照是否已拍到（结束时还开着的平台单按它计入）。
  // Whether the end-of-competition position snapshot has been captured.
  endCaptured?: boolean
  sample?: number | null
  minTrades?: number
  liveRank?: number | null
  liveScore?: number | null
  status?: ParticipantStatus | null
  // 管理员隐藏名字（公开榜单一律显示「匿名选手」）/ admin-hidden name (anonymous on the public board)
  nameHidden?: boolean
  // 本人是否同意在公开页显示昵称；null = 未表态（匿名）/ consent to show the nickname publicly
  publicName?: boolean | null
}

// 参赛名单的一页与查询条件 / one page of the participant list, and its query
export interface ParticipantAdminPage {
  total: number
  items: ParticipantAdminRow[]
}
export interface ParticipantQuery {
  limit: number
  offset: number
  q?: string
  status?: ParticipantStatus
}

export type ParticipantStatus =
  | 'ranked'
  | 'disqualified'
  | 'no_baseline'
  | 'not_started'
  | 'capital_out_of_range'
  | 'min_trades'
  | 'pending'

// PATCH /admin/competitions/{id}/participants/{pid} 请求体：取消/恢复资格，或隐藏名字。
// 全部可选，只送要改的——隐藏名字的请求不带 disqualified，不会顺手恢复资格。
// disqualifyReason 仅在 disqualified=true 时落库，恢复资格（false）时后端自动清空。
// PATCH body: disqualify/restore, or hide the name. All optional, send only what
// changes — a name-hide request carries no disqualified key. disqualifyReason is only
// stored when disqualified is true; restoring clears it server-side.
export interface ParticipantPatch {
  disqualified?: boolean
  disqualifyReason?: string | null
  nameHidden?: boolean
}

// POST /admin/competitions/{id}/settle 的响应。badgeErrors 非空不代表终审本身
// 失败——名次与 status 已在此前一次独立 commit 中落定，只是某枚勋章发放失败
// （可人工补发，幂等）。
// Response of POST /admin/competitions/{id}/settle. A non-empty badgeErrors
// does not mean settlement itself failed — ranks and status were already
// committed in a prior, separate commit; only a badge award failed (can be
// re-granted manually, idempotently).
export interface CompetitionSettleResult {
  ranked: number
  badges: Array<{ userId: string; badgeId: string }>
  badgeErrors: Array<{ userId: string; badgeId: string; error: string }>
}

// ---- 管理后台群发邮件 / admin email broadcast ----
// marketing：推广，带退订、已退订的人收不到；notice：服务通知，不看退订。
// marketing honours opt-outs and carries an unsubscribe link; notice ignores opt-outs.
export type EmailKind = 'marketing' | 'notice'

export interface EmailContentInput {
  kind: EmailKind
  subjectZh: string
  bodyZh: string
  subjectEn: string
  bodyEn: string
}

export type EmailAudiencePlan = 'all' | 'FREE' | 'PRO' | 'TRIAL' | 'PAID'

export interface EmailAudienceInput {
  mode: 'filter' | 'list'
  plan: EmailAudiencePlan
  activeWithinDays: number | null
  inactiveForDays: number | null
  userIds: string[]
  emails: string[]
}

export interface EmailAudienceSummary {
  count: number
  excludedDisabled: number
  excludedOptedOut: number
  unmatchedEmails: number
  sample: string[]
}

export interface EmailPreview {
  subject: string
  html: string
  text: string
}

export type EmailCampaignStatus = 'sending' | 'paused' | 'done' | 'cancelled'

export interface EmailCampaign {
  id: string
  kind: EmailKind
  subject: string
  status: EmailCampaignStatus
  lastError: string | null
  createdAt: string | null
  finishedAt: string | null
  createdByEmail: string | null
  // 发起时的筛选条件快照；list 模式只有 listSize / filter snapshot at creation
  audience: {
    mode: 'filter' | 'list'
    plan?: EmailAudiencePlan
    activeWithinDays?: number | null
    inactiveForDays?: number | null
    listSize?: number
  } | null
  total: number
  pending: number
  sent: number
  failed: number
  skipped: number
}

// 「指定用户」选人列表的一行；disabled / optedOut 决定能不能勾
// One row of the "specific users" picker; disabled / optedOut decide selectability
export interface EmailPickerUser {
  id: string
  email: string
  nickname: string | null
  phone: string | null
  plan: UserPlan
  planIsTrial: boolean
  planExpiresAt: string | null
  createdAt: string | null
  lastActiveAt: string | null
  mt5AccountCount: number
  inviteCode: string | null
  disabled: boolean
  optedOut: boolean
}

export interface EmailPickerQuery {
  q: string
  plan: EmailAudiencePlan
  activeWithinDays: number | null
  inactiveForDays: number | null
  sort: 'created' | 'active'
  // '' = 不限；'none' = 无代理；其余 = 代理的用户 id / '' any, 'none' no agent, else an agent's user id
  agent?: string
  // 是否已分配客服跟进（只有「分配跟进」用）：'' 不限 / 'yes' 有进行中的跟进 / 'no' 没有
  // Follow-up assignment (assign tab only): '' any / 'yes' has an active follow-up / 'no' none
  assigned?: EmailPickerAssigned
}

export type EmailPickerAssigned = '' | 'yes' | 'no'

export interface EmailStatus {
  configured: boolean
  fromAddress: string
  dailyCap: number
  sentToday: number
}

// ---- 自动邮件（rev 44）/ automated email ----
// 情景的含义与延迟怎么算见后端 services/email_automation.TRIGGERS。
// What each trigger means and how its delay counts: backend services/email_automation.TRIGGERS.
export type EmailAutomationTrigger =
  | 'signup'
  | 'unverified'
  | 'no_mt5'
  | 'mt5_first_bind'
  | 'trial_started'
  | 'trial_expiring'
  | 'trial_expired'
  | 'plan_expiring'
  | 'plan_expired'
  | 'first_payment'
  | 'inactive'

export interface EmailAutomationCondition {
  trigger: EmailAutomationTrigger
  delayMinutes: number
  planFilter: EmailAudiencePlan
  maxTimes: number | null
  kind: EmailKind
}

export interface EmailAutomationInput {
  name: string
  condition: EmailAutomationCondition
  content: EmailContentInput
  priority: number
}

export interface EmailAutomation {
  id: string
  name: string
  trigger: EmailAutomationTrigger
  delayMinutes: number
  planFilter: EmailAudiencePlan
  maxTimes: number | null
  priority: number
  kind: EmailKind
  subjectZh: string
  bodyZh: string
  subjectEn: string
  bodyEn: string
  enabled: boolean
  activatedAt: string | null
  createdAt: string | null
  updatedAt: string | null
  createdByEmail: string | null
  sent7d: number
  failed7d: number
  skipped7d: number
  pending: number
  sentTotal: number
}

export interface EmailAutomationList {
  rules: EmailAutomation[]
  // 整体暂停（额度用完 / 发信商拒绝配置），到 until 自动恢复 / whole-automation pause, lifts at `until`
  pause: { reason: string; until: string } | null
}

export interface EmailAutomationEstimate {
  count: number
  days: number
  sample: string[]
  capped: boolean
}

export type EmailAutomationSendStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'skipped'

export interface EmailAutomationSend {
  id: string
  userId: string
  email: string | null
  nickname: string | null
  status: EmailAutomationSendStatus
  error: string | null
  createdAt: string | null
  dueAt: string | null
  sentAt: string | null
}

// ---- 公开比赛页 / 推广（设计 2026-10-08）/ public competition page & promotion ----
// 公开载荷类型由 Part E（Task E4）在本文件定义为 PublicCompetition / PublicCompetitionRow；
// 管理端预览与之同形状，这里只起别名，不再重复定义。
// Part E (E4) already defines PublicCompetition / PublicCompetitionRow in this file;
// the admin preview has the same shape, so alias instead of redefining.
export type PublicCompetitionPayload = PublicCompetition

// GET /admin/competitions/{id}/funnel：每条本场推广链接一行 + 无来源访问。
// Funnel: one row per promo link of this competition + visits without a ref.
export interface CompetitionFunnelRow {
  code: string
  label: string
  channel: string | null
  clicks: number
  views: number
  ctas: number
  openAccounts: number
  registrations: number
  verified: number
  bound: number
  entries: number
}

export interface CompetitionFunnel {
  links: CompetitionFunnelRow[]
  noRef: { views: number; ctas: number; openAccounts: number }
}

// GET /admin/competitions/{id}/integrity（§1.14）。kinds 的取值见 admin.competitionPromo.flagKind.*，
// 未知值原样显示。/ kinds map to admin.competitionPromo.flagKind.*; unknown ones show raw.
export interface CompetitionIntegrityFlag {
  participantId: string
  login: string
  displayName: string | null
  kinds: string[]
  // Part A: {balanceAtSignup, netCashflow, sources, revokedReason, hedgePairs}
  detail: Record<string, unknown> | null
}

export interface CompetitionIntegritySide {
  participantId: string
  login: string
  side: string
  displayName: string | null
}

export interface CompetitionIntegrityPair {
  a: CompetitionIntegritySide
  b: CompetitionIntegritySide
  symbol: string
  at: string | null
  count: number
  sameUser: boolean
}

export interface CompetitionIntegrity {
  flags: CompetitionIntegrityFlag[]
  pairs: CompetitionIntegrityPair[]
}

// ---- 管理后台「操作日志」（设计 2026-10-09 §5–6）/ admin activity log ----
// 形状的唯一事实来源是契约文档 docs/superpowers/specs/2026-10-09-admin-activity-log-contract.md
// （后端 services/activity_feed.py 生成）。键名是后端原样的 snake_case——这两个端点回的是
// dict，不走任何 camelCase 转换。kind 在这里只写 string：53 种 kind 的清单和逐个拼句放在
// components/admin/activity/renderEvent.ts，那里用 Record<ActivityKind, …> 保证一个不漏；
// 写进本文件会把 'admin.email' 这类字面量带进入口包的模块闭包（i18n.test 会把它当成在引用
// admin.email.* 那批按需键）。
// The single source of truth for these shapes is the contract doc (generated from the
// backend's services/activity_feed.py). Keys stay snake_case exactly as the backend sends
// them — both endpoints return plain dicts with no camelCase conversion. `kind` is a plain
// string here; the 53-kind list and the per-kind sentences live in
// components/admin/activity/renderEvent.ts, whose Record<ActivityKind, …> keeps the list
// exhaustive. Putting the literals here would drag strings like 'admin.email' into the
// entry bundle's module closure, where i18n.test reads them as references to the
// on-demand admin.email.* keys.
export type ActivityCat = 'account' | 'mt5' | 'trade' | 'admin'
export type ActivityCatFilter = 'all' | ActivityCat
export type ActivitySub = 'all' | 'open_close' | 'sltp'
export type ActivityStatus = 'ok' | 'fail' | 'unknown' | 'pending' | 'cancelled'
export type ActivityTag =
  'unprotected' | 'stopout' | 'revoked' | 'late' | 'backfill' | 'shared_login' | 'partial' | 'gone' | 'auto'
export type ActivityActorType = 'self' | 'system' | 'auto' | 'broker' | 'admin' | 'agent' | 'support'

export interface ActivityPerson {
  id: string
  nickname: string | null
  // 只有用户行被删掉这种极端情况才会是 null / null only when the user row itself is gone
  email: string | null
}

export interface ActivityActor {
  type: ActivityActorType
  // 只有 admin / agent 带 id、name（昵称，可能为 null）、email；其余恒 null
  // Only admin / agent carry id, name (nickname, may be null) and email
  id: string | null
  name: string | null
  email: string | null
}

export interface ActivityAccountState {
  channel: 'gateway' | 'bridge' | null
  // true 模拟·比赛 / false 实盘 / null 未判定 / true demo or contest, false live, null unknown
  demo: boolean | null
  removed: boolean
  revoked: boolean
}

export interface ActivityItem {
  // u: / e: / o: / t: / d: / s: / a: / g: 前缀，也是 /item 的参数 / prefixed key, also the /item argument
  key: string
  // 记录时间（排序键），UTC，恒为 YYYY-MM-DDTHH:MM:SS.ffffffZ / record time (sort key), UTC
  ts: string
  // 只有 deal.* 有：MT5 成交时间 / deal.* only: the MT5 fill time
  at: string | null
  cat: ActivityCat
  kind: string
  // 每个 kind 一组固定的键，值已解析；缺的键一律按 null 处理（契约 §2.1「容错」）
  // A fixed key set per kind, already parsed; a missing key reads as null (contract §2.1)
  params: Record<string, unknown>
  status: ActivityStatus
  tags: ActivityTag[]
  abnormal: boolean
  actor: ActivityActor
  user: ActivityPerson | null
  // 只有 admin.bulk_edit 有值 / only admin.bulk_edit carries a count
  users_count: number | null
  login: string | null
  account: ActivityAccountState | null
  children: ActivityItem[] | null
}

export interface ActivityPage {
  items: ActivityItem[]
  // null = 到底了。不返回总数 / null = no more pages; there is no total
  next: string | null
}

export interface ActivityQuery {
  cat?: ActivityCatFilter
  sub?: ActivitySub
  abnormal?: boolean
  q?: string
  userId?: string
  login?: string
  // UTC ISO，左闭右开 / UTC ISO, half-open [since, until)
  since?: string
  until?: string
  cursor?: string
  limit?: number
}

export interface ActivityDetailUser {
  id: string
  nickname: string | null
  email: string | null
  // 完整手机号只在详情里给 / the full phone number is only in the detail
  phone: string | null
  plan: string | null
  plan_expires_at: string | null
  role: string | null
  created_at: string | null
}

export interface ActivityDetailAccount {
  login: string
  channel: 'gateway' | 'bridge' | null
  demo: boolean | null
  removed: boolean
  revoked: boolean
  online: boolean | null
  server: string | null
  name: string | null
  holders: ActivityPerson[]
}

export interface ActivityPosition {
  ticket: number
  // 按发生时间正序 / oldest first
  steps: ActivityItem[]
  total_pnl: number | null
}

export interface ActivityDetail {
  item: ActivityItem
  user: ActivityDetailUser | null
  account: ActivityDetailAccount | null
  // 源行原始字段（契约 §5）/ the source row's raw fields (contract §5)
  raw: Record<string, unknown>
  position: ActivityPosition | null
}

// ---- 经济数据面（2026-12-10，后端 services/fundamentals）/ Economic-data panel ----
export type FundBias = 'strong_bull' | 'bull' | 'neutral' | 'bear' | 'strong_bear' | 'insufficient'
export type FundSource = 'fred' | 'cftc' | 'gdelt' | 'fxssi' | 'calendar' | 'quotes'
export interface FundFactor {
  key: string
  // -1 ~ +1，正 = 对这个品种利多；null = 暂缺 / positive = bullish for the symbol; null = missing
  score: number | null
  weight: number
  detail: Record<string, number | string | null>
  asOf: string | null
  source: FundSource | null
}
export interface FundSymbol {
  symbol: string
  status: 'ok' | 'unsupported'
  score?: number | null
  bias?: FundBias
  coverage?: number
  factors?: FundFactor[]
  drivers?: { up: string[]; down: string[] }
}
export interface FundamentalsData {
  ready: boolean
  public: boolean
  updatedAt?: string
  symbols?: FundSymbol[]
  sourceStatus?: { fred: string | null; cftc: string | null; gdelt: string | null; calendar: boolean; quotes: string[] }
  credits?: { key: FundSource; name: string; url: string | null }[]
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
