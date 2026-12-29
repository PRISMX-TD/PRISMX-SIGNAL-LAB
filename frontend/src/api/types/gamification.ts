// 等级勋章、公开主页、排行榜 / levels, badges, public profiles, leaderboards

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

// GET /admin/gamification/leaderboard/off-book：手动反向单提示（只提示，不改成绩）。
// Hint: ranked accounts with losing opposite positions opened by hand in MT5.
export interface AdminOffBookSample {
  symbol: string
  side: 'BUY' | 'SELL'
  volume: number
  profit: number
  openedAt: string | null
  closedAt: string | null
  manualVolume: number
  manualProfit: number
  manualOpenedAt: string | null
  manualClosedAt: string | null
}

export interface AdminOffBookFlag {
  userId: string
  login: string
  ranks: Partial<Record<LeaderboardBoard, number>>
  capital: number
  pairs: number
  gain: number
  scored: number
  samples: AdminOffBookSample[]
}

export interface AdminOffBookReport {
  periodKey: string
  checkedAt: string
  checked: number
  unreadable: number
  flags: AdminOffBookFlag[]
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
