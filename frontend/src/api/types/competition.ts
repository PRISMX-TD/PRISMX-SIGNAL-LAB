// 交易比赛 / trading competitions
import type { LeaderboardBoard, LeaderboardPayload } from './gamification'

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
