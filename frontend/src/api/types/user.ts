// 用户、邀请链接、代理 / users, invite links, agents
import type { AdminOverviewRange, AdminOverviewHeadline, AdminActivityDay } from './admin'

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
