// 管理后台 / the admin console
import type { EconStatus, EconSettings, EconGroup } from '../econTypes'
import type { StatsRangeQuery, EmailPickerQuery, EmailStatus, EmailKind, EmailAudienceInput, EmailAudienceSummary, EmailPickerUser, EmailContentInput, EmailPreview, EmailCampaign, EmailAutomationList, EmailAutomationInput, EmailAutomation, EmailAutomationCondition, EmailAutomationEstimate, EmailAutomationTrigger, EmailAutomationSendStatus, EmailAutomationSend, AnnouncementList, AnnouncementInput, Announcement, AdminPageStats, AdminOverview, GeoScope, AdminGeoDistribution, AdminUserIp, AdminIpUser, AdminNetQuality, AdminOrderResults, AdminSystemStatus, AdminPotentialCustomers, AdminTraderLevels, AdminTraderLevelUsers, AdminUser, UserRole, UserPlan, InviteLinkListParams, InviteLink, InviteLinkCreate, InviteLinkPatch, AdminAgentTree, AdminBrokerSettings, AdminPricingSettings, AdminTrialSettings, AdminEmailGateSettings, AdminGuestPreview, AdminSocialSettings, AdminCandleSettings, AdminWinrateSettings, AdminStrategySettings, PlatformStrategy, TicketListItem, Ticket, TicketStatus, TicketPriority, TicketCategory, GamificationMe, GamificationSettings, GamificationSettingsPatch, LeaderboardBoard, LeaderboardPayload, AdminLeaderboardPeriod, AdminBoardHistory, AdminOffBookReport, CompetitionAdminRow, CompetitionCreate, CompetitionPatch, ParticipantAdminRow, ParticipantQuery, ParticipantAdminPage, ParticipantPatch, CompetitionSettleResult, PublicCompetitionPayload, CompetitionFunnel, CompetitionIntegrity, ActivityQuery, ActivityPage, ActivityDetail, AutoManageSettings } from '../types'
import type { LuckyRoundAdmin, LuckyRoundDetail, LuckyRoundCreate, LuckyRoundPatch, LuckyMode, LuckyPrizeInput, LuckyRoundDeleted, LuckyRankSource, LuckyIssueRow, LuckyIssueBody, LuckyIssueResult, LuckyBatch, LuckyFulfillment, LuckyAdminDraw } from '../luckyTypes'
import type { AdminUserOverview } from '../supportTypes'
import { request, requestBlob, ApiHttpError } from './http'

// 看板与页面统计共用的时间范围参数：预设传 range=，自定义传 from=&to=。
// 预设换算在后端（本周从周一起之类的规则要能被 pytest 钉住）。
// Shared range query for the dashboard endpoints; presets resolve server-side.
export function statsRangeQs(range: StatsRangeQuery): string {
  const qs = new URLSearchParams()
  if ('preset' in range) qs.set('range', range.preset)
  else {
    qs.set('from', range.from)
    qs.set('to', range.to)
  }
  return `?${qs.toString()}`
}

function pickerQs(query: EmailPickerQuery, extra: Record<string, string>): string {
  const qs = new URLSearchParams(extra)
  if (query.q.trim()) qs.set('q', query.q.trim())
  if (query.plan !== 'all') qs.set('plan', query.plan)
  if (query.activeWithinDays) qs.set('activeWithinDays', String(query.activeWithinDays))
  if (query.inactiveForDays) qs.set('inactiveForDays', String(query.inactiveForDays))
  if (query.agent) qs.set('agent', query.agent)
  if (query.assigned) qs.set('assigned', query.assigned)
  return qs.toString()
}

// 管理后台 / Admin
export const adminApi = {
  // 财经日历（只给管理员，第一期）/ economic calendar (admin-only for now)
  econStatus: () => request<EconStatus>('/admin/econ/status'),
  econSaveSettings: (patch: Partial<EconSettings>) =>
    request<EconSettings>('/admin/econ/settings', { method: 'PUT', body: JSON.stringify(patch) }),
  econSync: (start?: string, days?: number) =>
    request<Record<string, unknown>>(
      `/admin/econ/sync${start ? `?${new URLSearchParams({ start, days: String(days ?? 7) })}` : ''}`,
      { method: 'POST' },
    ),
  econCalendar: (start: string | null, days: number, minImportance: number) =>
    request<{ start: string; days: number; items: EconGroup[] }>(
      `/admin/econ/calendar?${new URLSearchParams({ ...(start ? { start } : {}), days: String(days), minImportance: String(minImportance) })}`,
    ),
  econGenerateWeek: (start: string, days: number) =>
    request<{ started: boolean }>(
      `/admin/econ/previews/generate-week?${new URLSearchParams({ start, days: String(days) })}`,
      { method: 'POST' },
    ),
  // 手动补录 / 清除公布值（actual 为 null 是清除）/ enter or clear an actual (null clears)
  econSetActual: (releaseId: string, measure: string, actual: string | null) =>
    request<EconGroup>('/admin/econ/actual', { method: 'POST', body: JSON.stringify({ releaseId, measure, actual }) }),
  // 群发邮件。「发送」只把名单入队就返回，真正发信在后台循环里，进度靠 listEmails 轮询。
  // Broadcasts: sending only enqueues; the background loop delivers, poll listEmails for progress.
  emailStatus: () => request<EmailStatus>('/admin/emails/status'),
  emailAudience: (kind: EmailKind, audience: EmailAudienceInput, signal?: AbortSignal) =>
    request<EmailAudienceSummary>('/admin/emails/audience', { method: 'POST', body: JSON.stringify({ kind, audience }), signal }),
  // 选人列表：分页带详情；selectAll 只回按邮件类型真正收得到的人（最多 2000）
  // Picker: paged with details; selectAll returns only reachable people (max 2000)
  emailPickerUsers: (query: EmailPickerQuery, limit: number, offset: number, signal?: AbortSignal) =>
    request<{ users: EmailPickerUser[]; total: number; limit: number; offset: number }>(
      `/admin/emails/users?${pickerQs(query, { limit: String(limit), offset: String(offset), sort: query.sort })}`,
      { signal },
    ),
  emailPickerAgents: () =>
    request<{ agents: Array<{ id: string; nickname: string | null; email: string }> }>('/admin/emails/agents'),
  emailPickerSelectAll: (kind: EmailKind, query: EmailPickerQuery) =>
    request<{ users: Array<{ id: string; email: string }>; truncated: boolean }>(
      `/admin/emails/users/all?${pickerQs(query, { kind })}`,
    ),
  emailPreview: (content: EmailContentInput, signal?: AbortSignal) =>
    request<EmailPreview>('/admin/emails/preview', { method: 'POST', body: JSON.stringify(content), signal }),
  sendTestEmail: (content: EmailContentInput) =>
    request<{ ok: boolean; to: string }>('/admin/emails/test', { method: 'POST', body: JSON.stringify(content) }),
  createEmailCampaign: (content: EmailContentInput, audience: EmailAudienceInput) =>
    request<EmailCampaign>('/admin/emails', { method: 'POST', body: JSON.stringify({ content, audience }) }),
  listEmails: () => request<{ campaigns: EmailCampaign[] }>('/admin/emails'),
  cancelEmailCampaign: (id: string) =>
    request<EmailCampaign>(`/admin/emails/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  resumeEmailCampaign: (id: string) =>
    request<EmailCampaign>(`/admin/emails/${encodeURIComponent(id)}/resume`, { method: 'POST' }),
  // 自动邮件规则。新建的是关着的；打开 = 从现在起满足条件的人才发，不补发老用户。
  // Automated-email rules. New rules start disabled; enabling counts only events from now on.
  listEmailAutomations: () => request<EmailAutomationList>('/admin/email-automations'),
  createEmailAutomation: (payload: EmailAutomationInput) =>
    request<EmailAutomation>('/admin/email-automations', { method: 'POST', body: JSON.stringify(payload) }),
  updateEmailAutomation: (id: string, payload: EmailAutomationInput) =>
    request<EmailAutomation>(`/admin/email-automations/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) }),
  setEmailAutomationEnabled: (id: string, enabled: boolean) =>
    request<EmailAutomation>(`/admin/email-automations/${encodeURIComponent(id)}/${enabled ? 'enable' : 'disable'}`, { method: 'POST' }),
  deleteEmailAutomation: (id: string) =>
    request<{ ok: boolean }>(`/admin/email-automations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  estimateEmailAutomation: (condition: EmailAutomationCondition, signal?: AbortSignal) =>
    request<EmailAutomationEstimate>('/admin/email-automations/estimate', { method: 'POST', body: JSON.stringify(condition), signal }),
  previewEmailAutomation: (trigger: EmailAutomationTrigger, content: EmailContentInput, signal?: AbortSignal) =>
    request<EmailPreview>('/admin/email-automations/preview', { method: 'POST', body: JSON.stringify({ trigger, content }), signal }),
  testEmailAutomation: (trigger: EmailAutomationTrigger, content: EmailContentInput) =>
    request<{ ok: boolean; to: string }>('/admin/email-automations/test', { method: 'POST', body: JSON.stringify({ trigger, content }) }),
  resumeEmailAutomations: () => request<{ ok: boolean }>('/admin/email-automations/resume', { method: 'POST' }),
  // 幸运轮盘 v2（rev 46，按期管理）/ lucky wheel v2, managed per round
  luckyRounds: () => request<{ rounds: LuckyRoundAdmin[] }>('/admin/lucky-wheel/rounds'),
  luckyRound: (id: string) => request<LuckyRoundDetail>(`/admin/lucky-wheel/rounds/${encodeURIComponent(id)}`),
  luckyCreateRound: (body: LuckyRoundCreate) =>
    request<LuckyRoundAdmin>('/admin/lucky-wheel/rounds', { method: 'POST', body: JSON.stringify(body) }),
  luckyUpdateRound: (id: string, patch: LuckyRoundPatch) =>
    request<LuckyRoundAdmin & { voided: number }>(`/admin/lucky-wheel/rounds/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  luckySetRoundVisible: (id: string, visible: boolean) =>
    request<LuckyRoundAdmin>(`/admin/lucky-wheel/rounds/${encodeURIComponent(id)}/visible`, { method: 'PUT', body: JSON.stringify({ visible }) }),
  luckySavePrizes: (id: string, body: { mode: LuckyMode; prizes: LuckyPrizeInput[] }) =>
    request<LuckyRoundDetail>(`/admin/lucky-wheel/rounds/${encodeURIComponent(id)}/prizes`, { method: 'PUT', body: JSON.stringify(body) }),
  luckyEndRound: (id: string) =>
    request<LuckyRoundAdmin & { voided: number }>(`/admin/lucky-wheel/rounds/${encodeURIComponent(id)}/end`, { method: 'POST' }),
  luckyDeleteRound: (id: string) => request<LuckyRoundDeleted>(`/admin/lucky-wheel/rounds/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  luckyIssuePreview: (source: LuckyRankSource) =>
    request<{ rows: LuckyIssueRow[] }>('/admin/lucky-wheel/issue/preview', { method: 'POST', body: JSON.stringify(source) }),
  luckyIssue: (body: LuckyIssueBody) =>
    request<LuckyIssueResult>('/admin/lucky-wheel/issue', { method: 'POST', body: JSON.stringify(body) }),
  luckyRevoke: (p: { batchId?: string; userId?: string; roundId: string }) =>
    request<{ revoked: number }>('/admin/lucky-wheel/revoke', { method: 'POST', body: JSON.stringify(p) }),
  luckyBatches: (roundId: string) =>
    request<{ batches: LuckyBatch[] }>(`/admin/lucky-wheel/batches?${new URLSearchParams({ roundId })}`),
  luckyDraws: (q: { status?: LuckyFulfillment | 'open' | ''; roundId?: string; userId?: string; prizeId?: string; limit: number; offset: number }) =>
    request<{ total: number; draws: LuckyAdminDraw[] }>(`/admin/lucky-wheel/draws?${new URLSearchParams(
      Object.entries(q).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, String(v)]))}`),
  luckyDrawsCsv: (status: string, roundId?: string) =>
    requestBlob(`/admin/lucky-wheel/draws.csv?${new URLSearchParams(
      Object.entries({ status, roundId }).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, String(v)]))}`),
  luckyDeliver: (id: string, note: string) =>
    request<{ ok: boolean }>(`/admin/lucky-wheel/draws/${encodeURIComponent(id)}/deliver`, { method: 'POST', body: JSON.stringify({ note }) }),
  luckyCancel: (id: string, note: string) =>
    request<{ ok: boolean }>(`/admin/lucky-wheel/draws/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: JSON.stringify({ note }) }),
  listEmailAutomationSends: (id: string, status: EmailAutomationSendStatus | '', limit: number, offset: number) =>
    request<{ sends: EmailAutomationSend[]; total: number; limit: number; offset: number }>(
      `/admin/email-automations/${encodeURIComponent(id)}/sends?${new URLSearchParams({
        ...(status ? { status } : {}),
        limit: String(limit),
        offset: String(offset),
      }).toString()}`,
    ),
  listAnnouncements: () => request<AnnouncementList>('/admin/announcements'),
  createAnnouncement: (payload: AnnouncementInput) =>
    request<Announcement>('/admin/announcements', { method: 'POST', body: JSON.stringify(payload) }),
  updateAnnouncement: (id: string, payload: AnnouncementInput) =>
    request<Announcement>(`/admin/announcements/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) }),
  deleteAnnouncement: (id: string) =>
    request<{ ok: boolean }>(`/admin/announcements/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // 一键翻译：按顺序返回同长度数组 / one-click translation, same length and order back
  translate: (texts: string[], target: 'en' | 'zh') =>
    request<{ texts: string[] }>('/admin/announcements/translate', { method: 'POST', body: JSON.stringify({ texts, target }) }),
  translateStatus: () => request<{ configured: boolean }>('/admin/announcements/translate/status'),
  pageStats: (range: StatsRangeQuery) => request<AdminPageStats>(`/admin/page-stats${statsRangeQs(range)}`),
  overview: (range: StatsRangeQuery) => request<AdminOverview>(`/admin/overview${statsRangeQs(range)}`),
  // 用户分布 / 登录 IP / 同 IP 账户（rev 48，仅管理员）
  geoDistribution: (scope: GeoScope) => request<AdminGeoDistribution>(`/admin/geo-distribution?scope=${scope}`),
  userIps: (userId: string) => request<AdminUserIp[]>(`/admin/users/${encodeURIComponent(userId)}/ips`),
  // 用户档案抽屉：资料 + MT5 + IP + 最近动态 / the user drawer: profile, MT5, IPs, recent activity
  userOverview: (userId: string) => request<AdminUserOverview>(`/admin/users/${encodeURIComponent(userId)}/overview`),
  ipUsers: (ip: string) => request<AdminIpUser[]>(`/admin/ips/${encodeURIComponent(ip)}/users`),
  netQuality: () => request<AdminNetQuality>('/admin/net-quality'),
  orderResults: () => request<AdminOrderResults>('/admin/order-results'),
  systemStatus: () => request<AdminSystemStatus>('/admin/system-status'),
  // 系统状态页的三个「轻」按钮（重启 gateway / 重启后端走下面的 opsApi）。
  // The three light fix buttons; the two restarts go through opsApi below.
  restartLoop: (name: string) =>
    request<{ scheduled: boolean }>('/admin/system-status/actions/restart-loop', { method: 'POST', body: JSON.stringify({ name }) }),
  refreshCompetitions: () =>
    request<{ running: number; refreshed: number }>('/admin/system-status/actions/refresh-competitions', { method: 'POST' }),
  reconnectGateway: () =>
    request<{ accepted: boolean }>('/admin/system-status/actions/reconnect-gateway', { method: 'POST', requestTimeoutMs: 20_000 }),
  // 潜在转化客户名单。**不带范围参数**：口径固定是"本周（周一起）到今天"，
  // 与看板顶部的时间范围无关（历史区间里的冷线索没有联系价值）。
  // Warm-lead list; deliberately range-free — always this week up to today.
  potentialCustomers: (limit = 200) =>
    request<AdminPotentialCustomers>(`/admin/potential-customers?limit=${limit}`),
  // 交易员等级分布与逐级名单。statsRangeQs 一定带出 `?`，所以后面用 `&` 拼。
  // Trader levels; statsRangeQs always yields a leading `?`, hence the `&`.
  traderLevels: (range: StatsRangeQuery) =>
    request<AdminTraderLevels>(`/admin/trader-levels${statsRangeQs(range)}`),
  traderLevelUsers: (level: number, range: StatsRangeQuery, scope: 'all' | 'range' = 'all', limit = 200) =>
    request<AdminTraderLevelUsers>(
      `/admin/trader-levels/${level}/users${statsRangeQs(range)}&scope=${scope}&limit=${limit}`,
    ),
  // signal 透传：用户表支持搜索 + 翻页，连点时先发的响应后到就会覆盖后发的结果。
  // 调用方（AdminPage.load）每次发起新查询时中止上一次，从源头消掉这个竞态。
  // The signal is forwarded because this table is searched and paged: with rapid
  // clicks an earlier response can land after a later one and overwrite it.
  // AdminPage.load aborts the previous query on every new one, killing the race
  // at the source rather than filtering stale results afterwards.
  listUsers: (
    // inviteCode: 传某条链接的 code 只看它带来的人；传 'none' 只看完全没有归因的人
    // （真码是 8 位、字母表里没有 o，'none' 永远撞不上）。
    // inviteCode: a link's code shows only its signups; 'none' shows only
    // unattributed users (real codes are 8 chars from an alphabet without "o").
    // agent（rev 50）：归属代理的 user id；'none' = 平台客户。/ Owning agent id; 'none' = platform customers.
    params: { q?: string; plan?: string; role?: string; inviteCode?: string; agent?: string; limit?: number; offset?: number } = {},
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams()
    if (params.q) qs.set('q', params.q)
    if (params.plan) qs.set('plan', params.plan)
    if (params.role) qs.set('role', params.role)
    if (params.inviteCode) qs.set('inviteCode', params.inviteCode)
    if (params.agent) qs.set('agent', params.agent)
    if (params.limit) qs.set('limit', String(params.limit))
    if (params.offset) qs.set('offset', String(params.offset))
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return request<{ users: AdminUser[]; total: number; limit: number; offset: number }>(`/admin/users${suffix}`, { signal })
  },
  updateUser: (
    userId: string,
    payload: Partial<{ role: UserRole; supportTier: 'internal' | 'outsourced' | null; plan: UserPlan; planExpiresAt: string | null; planNote: string | null; inviteCode: string | null ; agentUserId: string | null }>
  ) =>
    request<AdminUser>(`/admin/users/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  bulkUpdateUsers: (
    userIds: string[],
    // inviteCode: 传 code = 改挂到那条链接下；显式传 null = 清除归因；不传 = 不动。
    // inviteCode: a code reassigns, explicit null clears, omitted leaves it alone.
    // agentUserId（rev 50）：改归属代理，null = 平台客户；选中的人里有代理会 409。
    // agentUserId (rev 50): re-own; null = platform. 409 if any target is an agent.
    payload: Partial<{ role: UserRole; plan: UserPlan; planExpiresAt: string | null; planNote: string | null; inviteCode: string | null; agentUserId: string | null }>
  ) =>
    request<{ updated: number }>('/admin/users/bulk', {
      method: 'PATCH',
      body: JSON.stringify({ userIds, ...payload }),
    }),
  // ---- 停用 / 恢复账号 / disable & restore an account ----
  //
  // ⚠️ 路径与请求体是与后端**口头约定**的形状，后端实现时如有出入，改这两处即可
  // （调用点只认这两个函数）。约定：
  //   POST /admin/users/{id}/disable   body { reason: string }
  //   POST /admin/users/{id}/enable    无 body / no body
  // 返回值按本文件里 updateUser 的先例声明为整行 AdminUser；但调用点**不假定**
  // 一定拿得到（见 AdminPage 的 applyDisabled），响应不是一行用户就退回重新拉表，
  // 所以后端即使返回 `{ok:true}` 或 204 也不会把界面弄坏。
  //
  // ⚠️ These paths and bodies are the shape *agreed verbally* with the backend;
  // if the implementation differs, only these two functions need changing (call
  // sites know nothing else). Return values are declared as a whole AdminUser
  // row following updateUser's precedent above, but the call site does not
  // assume one arrives (see applyDisabled in AdminPage): anything that isn't a
  // user row falls back to refetching the table, so a backend returning
  // `{ok:true}` or 204 still leaves the UI correct.
  disableUser: (userId: string, reason: string) =>
    request<AdminUser | null>(`/admin/users/${encodeURIComponent(userId)}/disable`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  enableUser: (userId: string) =>
    request<AdminUser | null>(`/admin/users/${encodeURIComponent(userId)}/enable`, {
      method: 'POST',
    }),
  // 手动标记邮箱已验证（收不到验证信的用户找客服时用）；返回整行用户。
  // Manually mark an email verified (for users whose mail never arrives).
  markEmailVerified: (userId: string) =>
    request<AdminUser>(`/admin/users/${encodeURIComponent(userId)}/verify-email`, {
      method: 'POST',
    }),
  // 邀请链接 / invite links
  // 过滤参数后端都支持；邀请链接页签自己全量拉一次再在本地筛（统计条要全量），
  // 比赛编辑页按 competitionId 只拉本场的。
  // The server supports all three filters; the invite tab loads everything once and
  // filters locally (the stats strip needs the full set), the competition editor
  // asks for its own competitionId only.
  listInviteLinks: (params: InviteLinkListParams = {}) => {
    const qs = new URLSearchParams()
    if (params.kind) qs.set('kind', params.kind)
    if (params.competitionId) qs.set('competitionId', params.competitionId)
    if (params.channel) qs.set('channel', params.channel)
    if (params.includeDeleted) qs.set('includeDeleted', '1')
    const q = qs.toString()
    return request<{ links: InviteLink[] }>(`/admin/invite-links${q ? `?${q}` : ''}`)
  },
  // 删除：没人经它注册是硬删，否则软删（归因保留）；见后端 InviteLink 模型注释。
  // Delete: hard when nobody registered through it, soft otherwise (attribution kept).
  deleteInviteLink: (id: string) =>
    request<{ mode: 'hard' | 'soft' }>(`/admin/invite-links/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  createInviteLink: (body: InviteLinkCreate) =>
    request<InviteLink>('/admin/invite-links', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateInviteLink: (id: string, payload: InviteLinkPatch) =>
    request<InviteLink>(`/admin/invite-links/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  // 换链接主人（rev 50）：userId 为 null = 收回成平台链接；moveCustomers = 已归属旧主人、
  // 来源是这条链接的客户一起转给新主人（不勾只影响以后注册的人）。回整条链接。
  // Set a link's owner (null = platform). moveCustomers also moves the customers who
  // came through it and are still owned by the old owner. Returns the full link.
  setLinkOwner: (id: string, userId: string | null, moveCustomers = false) =>
    request<InviteLink>(`/admin/invite-links/${encodeURIComponent(id)}/owner`, {
      method: 'PUT',
      body: JSON.stringify({ userId, moveCustomers }),
    }),
  // 代理层级（rev 50 起独立成 /admin/agents）：全部代理的树 + 最大层级。
  // Agent hierarchy (own /admin/agents prefix since rev 50): every agent + the max depth.
  agentTree: () => request<AdminAgentTree>('/admin/agents/tree'),
  setAgentMaxDepth: (maxDepth: number) =>
    request<AdminAgentTree>('/admin/agents/settings', {
      method: 'PUT',
      body: JSON.stringify({ maxDepth }),
    }),
  // 任命代理：parentUserId 为 null = 一级；后端一律顺手给他生成一条专属链接。
  // Appoint an agent (null parent = top level); the server always mints them a link.
  appointAgent: (userId: string, parentUserId: string | null) =>
    request<AdminAgentTree>('/admin/agents', {
      method: 'POST',
      body: JSON.stringify({ userId, parentUserId }),
    }),
  // 撤销代理：客户与链接交给上级（一级则变平台客户 / 平台链接），下级整体上移一级。
  // 一级代理下面还有人时 409。/ Revoke: customers and links go to the parent; 409 for a top-level agent with children.
  // 开 / 关代理的改会员权限（rev 51，只有管理员能动）。/ Switch an agent's plan right (admin-only).
  setAgentPlanRight: (userId: string, enabled: boolean) =>
    request<AdminAgentTree>(`/admin/agents/${encodeURIComponent(userId)}/plan-right`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),
  // 开 / 关推荐官「看直属客户交易报告」的权限（2026-11-22，默认关）。/ Switch an ambassador's report right.
  setAgentReportRight: (userId: string, enabled: boolean) =>
    request<AdminAgentTree>(`/admin/agents/${encodeURIComponent(userId)}/report-right`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),
  revokeAgent: (userId: string) =>
    request<AdminAgentTree>(`/admin/agents/${encodeURIComponent(userId)}/revoke`, { method: 'POST' }),
  // 把一个代理连同整棵子树改挂到另一个代理下面；parentUserId 为 null = 改成一级。
  // Re-parent an agent with their whole subtree; null = top level.
  moveAgent: (userId: string, parentUserId: string | null) =>
    request<AdminAgentTree>('/admin/agents/move', {
      method: 'POST',
      body: JSON.stringify({ userId, parentUserId }),
    }),
  getSettings: () => request<AdminBrokerSettings>('/admin/settings'),
  updateSettings: (payload: AdminBrokerSettings) =>
      request<AdminBrokerSettings>('/admin/settings', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    getPricing: () => request<AdminPricingSettings>('/admin/pricing'),
    updatePricing: (payload: AdminPricingSettings) =>
      request<AdminPricingSettings>('/admin/pricing', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    getTrial: () => request<AdminTrialSettings>('/admin/trial'),
    updateTrial: (payload: AdminTrialSettings) =>
      request<AdminTrialSettings>('/admin/trial', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    getEmailGate: () => request<AdminEmailGateSettings>('/admin/email-gate'),
    updateEmailGate: (payload: AdminEmailGateSettings) =>
      request<AdminEmailGateSettings>('/admin/email-gate', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    getGuestPreview: () => request<AdminGuestPreview>('/admin/guest-preview'),
    setGuestPreview: (enabled: boolean) =>
      request<AdminGuestPreview>('/admin/guest-preview', {
        method: 'PUT',
        body: JSON.stringify({ enabled }),
      }),
    getApiEntries: () => request<{ entries: string[] }>('/admin/api-entries'),
    updateApiEntries: (payload: { entries: string[] }) =>
      request<{ entries: string[] }>('/admin/api-entries', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    getSocial: () => request<AdminSocialSettings>('/admin/social'),
    updateSocial: (payload: AdminSocialSettings) =>
      request<AdminSocialSettings>('/admin/social', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    getCandleHistory: () => request<AdminCandleSettings>('/admin/candle-history'),
    updateCandleHistory: (payload: AdminCandleSettings) =>
      request<AdminCandleSettings>('/admin/candle-history', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    // 胜率公开名单：读接口带上每个策略的胜率供管理员判断，写接口只收名单。
    // Win-rate whitelist: the read carries each strategy's rate so the admin can
    // decide; the write takes only the list.
    getWinrateSettings: () => request<AdminWinrateSettings>('/admin/winrate-settings'),
    updateWinrateSettings: (publicStrategies: string[]) =>
      request<AdminWinrateSettings>('/admin/winrate-settings', {
        method: 'PUT',
        body: JSON.stringify({ publicStrategies }),
      }),
    getStrategySettings: () => request<AdminStrategySettings>('/admin/strategy-settings'),
    updateStrategySettings: (payload: AdminStrategySettings) =>
      request<AdminStrategySettings>('/admin/strategy-settings', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    // 平台策略介绍：含未发布草稿，整表覆盖保存（后端按 id 唯一性校验）
    // Platform strategy write-ups: includes unpublished drafts; saved as a whole
    // list (the backend rejects duplicate ids)
    getPlatformStrategies: () => request<{ items: PlatformStrategy[] }>('/admin/platform-strategies'),
    updatePlatformStrategies: (items: PlatformStrategy[]) =>
      request<{ items: PlatformStrategy[] }>('/admin/platform-strategies', {
        method: 'PUT',
        body: JSON.stringify({ items }),
      }),
    // 上传策略配图，返回可直接用于 <img src> 的公开 URL。后端按文件头校验类型，
    // 未配置存储时返回 503（管理员改用外链地址即可）。
    // Upload a strategy illustration and get a public URL for <img src>. The
    // backend validates the type by magic bytes and returns 503 when storage
    // isn't configured (admins can paste an external URL instead).
    uploadImage: (file: File) => {
      const form = new FormData()
      form.append('file', file)
      // 超时放宽到 2 分钟：全局的 30 秒计的是"到响应头为止"，而上传要把整个文件
      // 推上去才会有响应头——手机热点上一张几 MB 的插图很容易超过 30 秒，那会
      // 表现成"传了一半说超时"，而文件其实一点问题没有。
      // Two minutes: the global 30s measures time-to-response-headers, and an
      // upload only gets headers after the whole body is on the wire — a
      // multi-megabyte illustration over a phone hotspot passes 30s easily, which
      // would read as "it timed out halfway" for a perfectly fine file.
      return request<{ url: string }>('/admin/upload-image', {
        method: 'POST',
        body: form,
        requestTimeoutMs: 120_000,
      })
    },
    // ---- 工单管理 / Ticket management ----
    // signal 透传：两个筛选下拉快速切换时，先发的响应后到会覆盖当前筛选的结果
    // （表格与筛选条对不上）。同 listUsers。
    // Signal forwarded for the same reason as listUsers: flipping the two filter
    // selects quickly lets an earlier response land last and leaves the table
    // disagreeing with the filter bar.
    listTickets: (
      // assignee（rev 41）：me / none / <工作人员 id> / me, none or a staff id
      params: { status?: string; category?: string; assignee?: string; limit?: number; offset?: number } = {},
      signal?: AbortSignal,
    ) => {
      const qs = new URLSearchParams()
      if (params.status) qs.set('status', params.status)
      if (params.category) qs.set('category', params.category)
      if (params.assignee) qs.set('assignee', params.assignee)
      if (params.limit) qs.set('limit', String(params.limit))
      if (params.offset) qs.set('offset', String(params.offset))
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      return request<TicketListItem[]>(`/admin/tickets${suffix}`, { signal })
    },
    // 与列表同一套筛选的张数。旧后端没有这个接口会回 404，角标请用 countTicketsOrList。
    // Count with the list's filters. Older backends answer 404; badges should use countTicketsOrList.
    ticketCount: (params: TicketFilter = {}, signal?: AbortSignal) => {
      const qs = new URLSearchParams()
      if (params.status) qs.set('status', params.status)
      if (params.category) qs.set('category', params.category)
      if (params.assignee) qs.set('assignee', params.assignee)
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      return request<{ count: number }>(`/admin/tickets/count${suffix}`, { signal }).then((r) => r.count)
    },
    getTicket: (id: string) => request<Ticket>(`/admin/tickets/${encodeURIComponent(id)}`),
    // internal=true：内部备注，用户永远看不到（rev 41）/ internal note, never shown to the user
    replyTicket: (id: string, body: string, opts?: { status?: TicketStatus; priority?: TicketPriority; images?: string[]; internal?: boolean }) =>
      request<Ticket>(`/admin/tickets/${encodeURIComponent(id)}/reply`, {
        method: 'POST',
        body: JSON.stringify({ body, ...opts }),
      }),
    updateTicket: (id: string, patch: { status?: TicketStatus; priority?: TicketPriority; category?: TicketCategory; title?: string }) =>
      request<Ticket>(`/admin/tickets/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    // 删除工单（只有管理员）：连同回复、附图和指向它的通知 / delete a ticket (admins only), with its replies, images and notifications
    deleteTicket: (id: string) =>
      request<{ deleted: boolean }>(`/admin/tickets/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    // 指派（rev 41）：admin 指派给任一在岗工作人员或传 null 清空；客服只能认领给自己 / 放弃自己的。
    // Assign: admins pick any on-duty staff (null clears); agents claim for themselves / release.
    assignTicket: (id: string, assigneeId: string | null) =>
      request<Ticket>(`/admin/tickets/${encodeURIComponent(id)}/assign`, {
        method: 'POST',
        body: JSON.stringify({ assigneeId }),
      }),
    // ---- 游戏化管理 / Gamification admin ----
    // 用户检查器：目标用户的完整游戏化面板（含 email），触发一次真实判定
    // （同 60 秒节流）。User inspector: the target user's full gamification
    // panel (with email), triggering a real judging pass (same 60s throttle).
    gamificationUser: (id: string) =>
      request<GamificationMe & { email: string }>(`/admin/gamification/user/${encodeURIComponent(id)}`),
    // 设置组（Phase 2）：与后端的 /visibility 开关共用同一份存储记录，读-合并-写
    // 语义组合，互不清空对方的键。开关只升不降、发出不收回，前端确认文案见
    // gamification.admin.confirmOpen。Settings group (Phase 2): shares the same
    // stored record as the backend's /visibility switch, composed via
    // read-merge-write semantics so neither clobbers the other's keys. Switches
    // go up only, never revoked; the confirmation copy is gamification.admin.confirmOpen.
    gamificationSettings: () => request<GamificationSettings>('/admin/gamification/settings'),
    updateGamificationSettings: (patch: GamificationSettingsPatch) =>
      request<GamificationSettings>('/admin/gamification/settings', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    // 榜单预览：以请求管理员为 viewer，不受 leaderboardVisible 开关限制。
    // Leaderboard preview: the requesting admin is the viewer; not gated by
    // the leaderboardVisible switch.
    gamificationLeaderboard: (board: LeaderboardBoard, period: string) =>
      request<LeaderboardPayload>(
        `/admin/gamification/leaderboard?board=${encodeURIComponent(board)}&period=${encodeURIComponent(period)}`
      ),
    // 历史：期数下拉（周 / 月）与某人的周 / 月榜名次。往期整张榜就是 period 传显式 key。
    // History: the period picker for one kind, and one user's placements. A past board
    // in full is gamificationLeaderboard with an explicit period key.
    gamificationLeaderboardPeriods: (kind: 'week' | 'month') =>
      request<{ periods: AdminLeaderboardPeriod[] }>(
        `/admin/gamification/leaderboard/periods?kind=${encodeURIComponent(kind)}`
      ),
    // 手动反向单提示：后端要向券商读成交，首次可能十几秒，之后缓存 10 分钟。
    // Off-book opposite positions; the first read can take seconds, then cached for 10 minutes.
    gamificationOffBook: (period: string) =>
      request<AdminOffBookReport>(
        `/admin/gamification/leaderboard/off-book?period=${encodeURIComponent(period)}`
      ),
    gamificationBoardHistory: (userId: string) =>
      request<AdminBoardHistory>(`/admin/gamification/leaderboard/user/${encodeURIComponent(userId)}`),
    // ---- 比赛管理（Phase 3）/ Competition admin (Phase 3) ----
    // 全部比赛（含 draft），按创建时间倒序，每条带参赛数。
    // Every competition (draft included), newest-created first, with a participant count each.
    competitions: () => request<CompetitionAdminRow[]>('/admin/competitions'),
    createCompetition: (payload: CompetitionCreate) =>
      request<CompetitionAdminRow>('/admin/competitions', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    // draft 状态下全字段可改；非 draft 状态仅文案 + 报名窗口 + 公开推广两项（publicView /
    // openAccountUrl）可改，其余字段一律 400（后端强制）；status 只能按
    // draft→upcoming→running→ended 相邻推进。
    // In draft, every field is editable; once non-draft only copy, the registration
    // window and the two promotion fields (publicView / openAccountUrl) remain editable
    // (anything else 400s server-side); status only advances one adjacent step at a time.
    updateCompetition: (id: string, patch: CompetitionPatch) =>
      request<CompetitionAdminRow>(`/admin/competitions/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    // 删除一场比赛，连同参赛行/基线/快照。只有 draft / upcoming 可删，开赛之后
    // 后端一律 400（内测期曾放开到任何状态，上线前收回）。
    // Deletes a competition with its participants/baselines/snapshots. Only draft /
    // upcoming may be deleted; anything started is refused server-side (400).
    deleteCompetition: (id: string) =>
      request<{ deleted: string; participants: number }>(
        `/admin/competitions/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
      ),
    competitionParticipants: (id: string) =>
      request<ParticipantAdminRow[]>(`/admin/competitions/${encodeURIComponent(id)}/participants`),
    // 分页 + 搜索。旧后端不认这些参数、照旧回整份数组，就在本地筛选切页。
    // Paged and searchable. An older backend ignores the parameters and returns the full array,
    // which is then filtered and sliced locally.
    competitionParticipantsPage: (id: string, query: ParticipantQuery, signal?: AbortSignal) => {
      const qs = new URLSearchParams({ limit: String(query.limit), offset: String(query.offset) })
      if (query.q) qs.set('q', query.q)
      if (query.status) qs.set('status', query.status)
      return request<ParticipantAdminPage | ParticipantAdminRow[]>(
        `/admin/competitions/${encodeURIComponent(id)}/participants?${qs.toString()}`,
        { signal },
      ).then((r) => (Array.isArray(r) ? pageParticipants(r, query) : r))
    },
    // 取消/恢复参赛资格。compId/pid 顺序与路径 /admin/competitions/{compId}/participants/{pid} 一致。
    // Disqualify/restore a participant. compId/pid order matches the path
    // /admin/competitions/{compId}/participants/{pid}.
    updateParticipant: (compId: string, pid: string, patch: ParticipantPatch) =>
      request<ParticipantAdminRow>(
        `/admin/competitions/${encodeURIComponent(compId)}/participants/${encodeURIComponent(pid)}`,
        { method: 'PATCH', body: JSON.stringify(patch) }
      ),
    // 终审：仅 status=="ended" 的比赛可调用，不可重跑（后端以 status 为闸）。
    // 名次永久定格并自动发奖——见 competition.admin.settleConfirm 的确认文案。
    // Settle: only callable on status=="ended" competitions, not re-runnable
    // (gated by status server-side). Ranks lock in permanently and prizes are
    // awarded automatically — see the competition.admin.settleConfirm copy.
    // 立即重算这场比赛的榜单快照（跳过 20 秒节流）。只对进行中的比赛有效，
    // 其余状态返回 refreshed:false。
    // Recompute this competition's board snapshot now (bypassing the 20s throttle).
    // Only effective while running; other statuses return refreshed:false.
    refreshCompetitionBoard: (id: string) =>
      request<{ refreshed: boolean; status: string }>(
        `/admin/competitions/${encodeURIComponent(id)}/refresh`,
        { method: 'POST' },
      ),
    // 三道闸都在后端：必须 ended、必须过 24 小时宽限期、不可重跑。内测期的
    // force=true 已移除。
    // All three gates are server-side: must be ended, the 24h grace period must have
    // passed, not re-runnable. The beta-era force=true is gone.
    // acknowledgeFlags（§1.14）：前 10 名有完整性标记时后端 400，除非带 true（会写审计）。
    // 前端只在管理员勾了确认框时才送 true。
    // acknowledgeFlags (§1.14): the server 400s when a top-10 entry is flagged unless
    // this is true (audited). The UI sends true only when the admin ticks the box.
    settleCompetition: (id: string, opts: { acknowledgeFlags?: boolean } = {}) =>
      request<CompetitionSettleResult>(
        `/admin/competitions/${encodeURIComponent(id)}/settle`,
        { method: 'POST', body: JSON.stringify({ acknowledgeFlags: !!opts.acknowledgeFlags }) },
      ),
    // 公开页预览：与公开接口同一份载荷，但忽略总开关 / public_view、不走缓存。
    // Public-page preview: same payload as the public endpoint, ignoring both switches, uncached.
    competitionPublicPreview: (id: string) =>
      request<PublicCompetitionPayload>(`/admin/competitions/${encodeURIComponent(id)}/public-preview`),
    competitionFunnel: (id: string) =>
      request<CompetitionFunnel>(`/admin/competitions/${encodeURIComponent(id)}/funnel`),
    competitionIntegrity: (id: string) =>
      request<CompetitionIntegrity>(`/admin/competitions/${encodeURIComponent(id)}/integrity`),
    // 实时榜预览：以请求管理员为 viewer，形状与用户端 LeaderboardPayload 一致。
    // Live board preview: the requesting admin is the viewer; same shape as the user-facing LeaderboardPayload.
    competitionBoard: (id: string) =>
      request<LeaderboardPayload>(`/admin/competitions/${encodeURIComponent(id)}/board`),
    // ---- 操作日志 / Activity log ----
    // 游标翻页、不返回总数（契约 §1.1）。cursor 是上一页的 next 原样带回；换了任何筛选条件
    // 就该丢掉它从头取。signal 透传：筛选连点、搜索防抖之后，先发的响应后到会把当前条件的
    // 结果盖掉，调用方每次新查询都中止上一次。
    // Keyset paged, no totals (contract §1.1). `cursor` is the previous page's `next`
    // passed back verbatim and must be dropped whenever a filter changes. The signal is
    // forwarded so the caller can abort the previous query on every new one — with
    // rapid filter clicks an earlier response landing last would overwrite the current one.
    activity: (params: ActivityQuery = {}, signal?: AbortSignal) => {
      const qs = new URLSearchParams()
      if (params.cat && params.cat !== 'all') qs.set('cat', params.cat)
      // sub 只在 cat=trade 时有意义，其它分类后端会忽略；这里干脆不发
      // sub only means something under cat=trade (ignored elsewhere), so it is not sent otherwise
      if (params.cat === 'trade' && params.sub && params.sub !== 'all') qs.set('sub', params.sub)
      if (params.abnormal) qs.set('abnormal', '1')
      if (params.q) qs.set('q', params.q)
      if (params.userId) qs.set('user_id', params.userId)
      if (params.login) qs.set('login', params.login)
      if (params.since) qs.set('since', params.since)
      if (params.until) qs.set('until', params.until)
      if (params.cursor) qs.set('cursor', params.cursor)
      if (params.limit) qs.set('limit', String(params.limit))
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      return request<ActivityPage>(`/admin/activity${suffix}`, { signal })
    },
    // 详情抽屉打开时才调；key 用列表行（或 children 行）的 key。filters 带列表当时的筛选
    // （分类 / 只看异常 / 搜索 / 用户）：合并行（审计组 g:、追踪止损 t:）后端按它还原成列表上
    // 那一组，抽屉与被点的那一行一致；其它 key 后端不看。默认值不发，与列表同口径。
    // Called only when the detail drawer opens; `key` is a list row's (or child row's) key.
    // `filters` carries the list's filters (category / problems only / search / user) so the
    // backend rebuilds merged rows (g: audit groups, t: trailing runs) exactly as listed;
    // other keys ignore them. Defaults are omitted, as for the list.
    activityItem: (
      key: string,
      filters: Pick<ActivityQuery, 'cat' | 'abnormal' | 'q' | 'userId'> = {},
      signal?: AbortSignal,
    ) => {
      const qs = new URLSearchParams({ key })
      if (filters.cat && filters.cat !== 'all') qs.set('cat', filters.cat)
      if (filters.abnormal) qs.set('abnormal', '1')
      if (filters.q) qs.set('q', filters.q)
      if (filters.userId) qs.set('user_id', filters.userId)
      return request<ActivityDetail>(`/admin/activity/item?${qs.toString()}`, { signal })
    },
  }

// 自动仓位管理（PRO）/ auto position management (PRO)
export const automationApi = {
  getSettings: () => request<AutoManageSettings>('/automation/settings'),
  putSettings: (payload: AutoManageSettings) =>
    request<AutoManageSettings>('/automation/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
}

export interface TicketFilter { status?: string; category?: string; assignee?: string }

/** 工单张数（角标用）：计数接口还没上线（404）时退回数列表，最多数到 50，与以前一样。
 *  Ticket count for badges; falls back to counting the list (up to 50, as before) while the
 *  count endpoint isn't deployed yet (404). */
export async function countTicketsOrList(filter: TicketFilter): Promise<number> {
  try {
    return await adminApi.ticketCount(filter)
  } catch (err) {
    if (!(err instanceof ApiHttpError) || err.status !== 404) throw err
    return (await adminApi.listTickets({ ...filter, limit: 50, offset: 0 })).length
  }
}

/** 旧后端给的是整份名单：按同样的规则在本地筛选切页。
 *  An older backend returns the whole list: filter and slice it here by the same rules. */
export function pageParticipants(rows: ParticipantAdminRow[], query: ParticipantQuery): ParticipantAdminPage {
  const q = (query.q ?? '').trim().toLowerCase()
  const hit = rows.filter(
    (r) =>
      (!query.status || r.status === query.status) &&
      (!q || [r.email, r.nickname, r.login].some((v) => v?.toLowerCase().includes(q))),
  )
  return { total: hit.length, items: hit.slice(query.offset, query.offset + query.limit) }
}
