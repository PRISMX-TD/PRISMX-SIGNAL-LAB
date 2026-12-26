// 看门狗运维接口和客服台 / watchdog ops and the support desk
import type { OpsStatus } from '../types'
import type { SupportMe, SupportCustomer, SupportCard, SupportRequest, FollowUpGoal, FollowUp, FollowUpNote, FollowUpStaffStatus, FollowUpChannel, SupportTemplate, SupportMember, SupportTier, AssignBlocker, AssignInput, AdminFollowUpRecord, SupportProgress, SupportConversion, SupportStatsRow } from '../supportTypes'
import { API_BASE } from '../apiBase'
import { getToken, ApiHttpError, request } from './http'

// ---- 看门狗运维接口 / watchdog ops endpoint ----
// 「重启后端」「重启 gateway」不经过后端：nginx 把 {API_BASE}/ops/ 直接转给 SG 上的看门狗
// （ops/watchdog/sg/prismx_ops.py），所以后端挂了也能按。看门狗用后端同一把密钥验登录
// token 的签名，再验运维口令。不走 request()：那里的 401 会把人登出、失败会切换入口，
// 而这里的 401/403 只是「口令不对 / 要重新登录」，不该有那些副作用。
// The restart buttons bypass the backend (nginx forwards /ops/ to the watchdog), so
// they work when it is down. Not routed through request(): its 401 logs the user out
// and its failures switch entry points, neither of which fits here.
async function opsRequest<T>(path: string, init: RequestInit = {}, timeoutMs = 20_000): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const token = getToken()
    const res = await fetch(`${API_BASE}/ops${path}`, {
      ...init,
      cache: 'no-store',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    })
    let data: Record<string, unknown> = {}
    try { data = await res.json() } catch { /* nginx 的 502 页面不是 JSON */ }
    if (!res.ok) throw new ApiHttpError(typeof data.message === 'string' ? data.message : `HTTP ${res.status}`, res.status)
    return data as T
  } finally {
    clearTimeout(timer)
  }
}

export const opsApi = {
  status: () => opsRequest<OpsStatus>('/status', {}, 8_000),
  restartBackend: (password: string) =>
    opsRequest<{ ok: boolean; message: string }>('/restart-backend', { method: 'POST', body: JSON.stringify({ password }) }),
  restartGateway: (password: string) =>
    opsRequest<{ ok: boolean; message: string }>('/restart-gateway', { method: 'POST', body: JSON.stringify({ password }) }),
}

// ---- 客服台（设计 2026-10-17）/ support desk ----
// 工单本身仍走 adminApi.listTickets / getTicket / replyTicket / assignTicket（/admin/tickets 对客服开放）。
// Tickets themselves stay on adminApi's ticket calls (/admin/tickets is open to support).
const sid = (id: string) => encodeURIComponent(id)
const post = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) })

export const supportApi = {
  me: () => request<SupportMe>('/support/me'),
  // 只按精确邮箱 / 用户 ID / 工单号找 / exact email, user id or ticket id only
  search: (q: string) => request<{ results: SupportCustomer[] }>(`/support/search?q=${encodeURIComponent(q)}`),
  card: (userId: string) => request<SupportCard>(`/support/users/${sid(userId)}`),
  // 外包超出每日上限时 429 / 429 once an outsourced agent is over the daily cap
  revealPhone: (userId: string) =>
    post<{ phone: string; revealsToday: number | null; revealLimit: number | null }>(`/support/users/${sid(userId)}/reveal-phone`),
  resendVerification: (userId: string) =>
    post<{ ok: boolean; alreadyVerified: boolean }>(`/support/users/${sid(userId)}/resend-verification`),
  unbindMt5: (userId: string, accountId: string, reason: string) =>
    post<{ ok: boolean }>(`/support/users/${sid(userId)}/mt5/${sid(accountId)}/unbind`, { reason }),
  luckyDeliver: (userId: string, drawId: string) =>
    post<{ ok: boolean }>(`/support/users/${sid(userId)}/lucky/${sid(drawId)}/deliver`, {}),
  resetTrial: (userId: string, reason?: string) =>
    post<{ ok: boolean }>(`/support/users/${sid(userId)}/reset-trial`, { reason: reason || null }),
  // 超过上限 → applied=false + 审批单 / over the cap → applied=false plus an approval request
  compDays: (userId: string, days: number, reason: string) =>
    post<{ applied: boolean; request: SupportRequest | null; planExpiresAt: string | null }>(
      `/support/users/${sid(userId)}/comp-days`,
      { days, reason },
    ),
  doNotContact: (userId: string) =>
    post<{ ok: boolean; doNotContactAt: string }>(`/support/users/${sid(userId)}/do-not-contact`),
  message: (userId: string, title: string, body: string) =>
    post<{ ticket: unknown }>(`/support/users/${sid(userId)}/message`, { title, body }),
  requestFollowUp: (userId: string, goal: FollowUpGoal, note?: string) =>
    post<{ request: SupportRequest }>(`/support/users/${sid(userId)}/follow-up-request`, { goal, note: note || null }),
  requestConversion: (userId: string, server: string, login: string, note?: string) =>
    post<{ request: SupportRequest }>(`/support/users/${sid(userId)}/conversion-request`, { server, login, note: note || null }),
  myRequests: () => request<{ items: SupportRequest[] }>('/support/requests'),
  followUps: (offset = 0) => request<{ total: number; items: FollowUp[] }>(`/support/follow-ups?limit=50&offset=${offset}`),
  followUp: (id: string) => request<{ followUp: FollowUp; notes: FollowUpNote[] }>(`/support/follow-ups/${sid(id)}`),
  // nextContactAt: 显式 null = 清除 / explicit null clears it
  patchFollowUp: (id: string, patch: { status?: FollowUpStaffStatus; nextContactAt?: string | null }) =>
    request<{ followUp: FollowUp }>(`/support/follow-ups/${sid(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  addNote: (id: string, note: { channel: FollowUpChannel; content: string; outcome?: string | null }) =>
    post<{ note: FollowUpNote; followUp: FollowUp }>(`/support/follow-ups/${sid(id)}/notes`, note),
  templates: (lang?: string) =>
    request<{ items: SupportTemplate[] }>(`/support/templates${lang ? `?lang=${encodeURIComponent(lang)}` : ''}`),
  // 内部客服可新建 / 修改快捷回复（外包 403）/ internal agents may add or edit canned replies (outsourced: 403)
  createTemplate: (tpl: { title: string; body: string; lang?: string | null }) =>
    post<{ template: SupportTemplate }>('/support/templates', tpl),
  updateTemplate: (id: string, tpl: { title?: string; body?: string; lang?: string | null }) =>
    request<{ template: SupportTemplate }>(`/support/templates/${sid(id)}`, { method: 'PATCH', body: JSON.stringify(tpl) }),
}

export const adminSupportApi = {
  members: () => request<{ items: SupportMember[] }>('/admin/support/members'),
  patchMember: (id: string, patch: { tier?: SupportTier; revealLimit?: number | null }) =>
    request<{ id: string; tier: SupportTier | null; revealLimit: number | null }>(`/admin/support/members/${sid(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  checkAssign: (userIds: string[]) => post<{ items: AssignBlocker[] }>('/admin/support/follow-ups/check', { userIds }),
  assign: (input: AssignInput) =>
    post<{ created: FollowUp[]; skipped: { userId: string; reason: string }[] }>('/admin/support/follow-ups', input),
  followUps: (
    params: {
      assigneeId?: string
      status?: string
      userId?: string
      q?: string
      sort?: 'created' | 'activity'
      stale?: boolean
      limit?: number
      offset?: number
    } = {},
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '' && v !== false) qs.set(k, String(v))
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return request<{ total: number; items: FollowUp[]; distribution: Record<string, number> }>(`/admin/support/follow-ups${suffix}`, { signal })
  },
  followUpRecord: (id: string) => request<AdminFollowUpRecord>(`/admin/support/follow-ups/${sid(id)}`),
  progress: () => request<SupportProgress>('/admin/support/progress'),
  // 撤销「不再联系」；被它关掉的跟进不恢复 / clears do-not-contact; closed follow-ups stay closed
  clearDoNotContact: (userId: string) =>
    request<{ ok: boolean }>(`/admin/support/users/${sid(userId)}/do-not-contact`, { method: 'DELETE' }),
  revoke: (ids: string[]) => post<{ updated: number }>('/admin/support/follow-ups/revoke', { ids }),
  reassign: (ids: string[], assigneeId: string) =>
    post<{ updated: number }>('/admin/support/follow-ups/reassign', { ids, assigneeId }),
  extend: (ids: string[], days: number) => post<{ updated: number }>('/admin/support/follow-ups/extend', { ids, days }),
  requests: (status = 'pending') =>
    request<{ items: SupportRequest[] }>(`/admin/support/requests?status=${encodeURIComponent(status)}`),
  approve: (id: string, note?: string) =>
    post<{ request: SupportRequest; result: Record<string, unknown> }>(`/admin/support/requests/${sid(id)}/approve`, { note: note || null }),
  reject: (id: string, note?: string) =>
    post<{ request: SupportRequest }>(`/admin/support/requests/${sid(id)}/reject`, { note: note || null }),
  conversions: (params: { status?: string; kind?: string; creditedTo?: string } = {}) => {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) if (v) qs.set(k, v)
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return request<{ items: SupportConversion[] }>(`/admin/support/conversions${suffix}`)
  },
  reviewConversion: (id: string, approve: boolean, note?: string) =>
    post<{ conversion: SupportConversion }>(`/admin/support/conversions/${sid(id)}/review`, { approve, note: note || null }),
  stats: (start?: string, end?: string) => {
    const qs = new URLSearchParams()
    if (start) qs.set('start', start)
    if (end) qs.set('end', end)
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return request<{ start: string; end: string; items: SupportStatsRow[] }>(`/admin/support/stats${suffix}`)
  },
  templates: () => request<{ items: SupportTemplate[] }>('/admin/support/templates'),
  createTemplate: (tpl: { title: string; body: string; lang: string | null }) =>
    post<{ template: SupportTemplate }>('/admin/support/templates', tpl),
  patchTemplate: (id: string, tpl: { title?: string; body?: string; lang?: string | null }) =>
    request<{ template: SupportTemplate }>(`/admin/support/templates/${sid(id)}`, { method: 'PATCH', body: JSON.stringify(tpl) }),
  deleteTemplate: (id: string) => request<{ ok: boolean }>(`/admin/support/templates/${sid(id)}`, { method: 'DELETE' }),
}
