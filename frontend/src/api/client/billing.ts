// 付款、站点设置、邀请、代理 / payments, site settings, invites, agents
import type { TrialStatus, SocialLinks, AgentLink, StatsRangeQuery, AgentOverview, AgentPlanChange, AgentLinkUser, AgentTeam, AgentTreeUsers, AgentTreeUser } from '../types'
import { request } from './http'
import { statsRangeQs } from './admin'

// 支付（NOWPayments 加密货币）/ Payments (NOWPayments crypto)
export const paymentApi = {
  getPlans: () =>
    request<{
      plans: Array<{ id: string; name: string; price_usd: number; original_price_usd?: number | null; days: number; tag?: string }>
      sale?: { percent: number; badge: string; end_at: string; monthly: number; yearly: number } | null
      // 公开试用事实（见后端 get_plans 的注释）/ public trial facts
      trial?: { enabled: boolean; days: number }
    }>('/payments/plans'),
  getCurrencies: () => request<{ currencies: string[] }>('/payments/currencies'),
  create: (plan: string, payCurrency: string) =>
    request<{
      id: string
      payment_id: string
      pay_address: string
      pay_amount: number
      pay_currency: string
      amount_usd: number
      plan: string
      status: string
      created_at: string
      valid_until: string | null
    }>('/payments/create', {
      method: 'POST',
      body: JSON.stringify({ plan, pay_currency: payCurrency }),
    }),
  status: (paymentId: string) =>
    request<{
      id: string
      payment_id: string
      pay_address: string
      pay_amount: number
      pay_currency: string
      amount_usd: number
      plan: string
      status: string
      // NOWPayments 报告的实际到账金额（同 pay_currency 计价）；null 表示
      // 尚无数据或从未同步过。低于 pay_amount 说明用户少转了。
      // Actual amount received (same currency as pay_currency), as reported
      // by NOWPayments; null means no data yet / never synced. Less than
      // pay_amount means the user under-sent.
      actually_paid: number | null
      finished_at: string | null
      created_at: string
    }>(`/payments/status/${paymentId}`),
  getTrial: () => request<TrialStatus>('/payments/trial'),
  claimTrial: () =>
    request<{ ok: boolean; planExpiresAt: string; days: number }>('/payments/trial/claim', {
      method: 'POST',
    }),
}

// 站点公开配置：不需要登录就能读的那部分平台设置（目前只有官方社交主页）。
// Public site config: platform settings readable without a login (today: social links).
export const siteApi = {
  // 后端只返回填了的平台，所以拿到的对象可能是空的——调用方用"有没有键"判断
  // 要不要渲染入口，不用再逐个比对空字符串。
  // The backend omits unset platforms, so this may come back empty — callers
  // decide whether to render by key presence, not by comparing empty strings.
  getSocial: () => request<SocialLinks>('/site/social'),
}

// 邀请链接的公开查询。只有 offer 一个方法——点击打点在 RefCapture 里用裸
// fetch 直发（那个端点一律 204 空体，request() 会去 JSON 解析而抛错）；本端点
// 有 JSON 响应体，所以照常走 request()。
// Public invite lookups. Only `offer` lives here: the click ping stays a raw
// fetch inside RefCapture because that endpoint answers 204 with an empty body,
// which request() would try to JSON-parse. This one returns JSON.
export const inviteApi = {
  getOffer: (code: string) =>
    request<{ trialDays: number | null }>(`/invite/offer?code=${encodeURIComponent(code)}`),
  // 点击打点：后端一律 204（防枚举），request 现在能处理空体。
  // Click tracking: always 204 server-side (anti-enumeration); request handles the empty body.
  click: (code: string) =>
    request<void>('/invite/click', { method: 'POST', body: JSON.stringify({ code }) }),
}

// 代理页（/agent）：链接列表 + 某条链接的注册用户名单（分页）；写操作只有调整客户会员
// 与设置自己链接的开户链接。不是代理的人拿到空列表；不属于自己的链接一律 404。
// Agent view (/agent): my links + one link's paginated signup list; the only writes are
// client membership changes and my link's open-account URL.
// Non-agents get an empty list; links that aren't mine answer 404.
export const agentApi = {
  links: () => request<{ links: AgentLink[] }>('/agent/links'),
  // 看板与名单分开取：换时间范围只重拉看板，翻页只重拉名单。
  // Separate calls so a range change refetches only the chart and paging only the list.
  overview: (id: string, range: StatsRangeQuery) =>
    request<AgentOverview>(`/agent/links/${encodeURIComponent(id)}/overview${statsRangeQs(range)}`),
  setUserPlan: (id: string, body: AgentPlanChange) =>
    request<AgentLinkUser>(`/agent/links/${encodeURIComponent(id)}/users/plan`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  // 代理设置 / 清除（null）自己链接的开户链接，回整条链接。
  // Set / clear (null) my link's open-account URL; returns the updated link.
  setOpenAccountUrl: (id: string, url: string | null) =>
    request<AgentLink>(`/agent/links/${encodeURIComponent(id)}/open-account-url`, {
      method: 'PATCH',
      body: JSON.stringify({ url }),
    }),
  // ---- 代理层级（rev 47）/ agent hierarchy ----
  // 我是第几级、能不能改、我这棵树（自己在最前）。/ My level, write access and tree.
  team: () => request<AgentTeam>('/agent/team'),
  // 整棵子树的客户；agent 给邮箱就只看那个代理的直属客户。/ Subtree customers; `agent` narrows.
  // link（rev 50）：只看来源是这条链接的人（代理页单条链接的名单）。/ link narrows to one source link.
  customers: (params: { limit?: number; offset?: number; q?: string; agent?: string; link?: string } = {}) => {
    const qs = new URLSearchParams()
    if (params.limit) qs.set('limit', String(params.limit))
    if (params.offset) qs.set('offset', String(params.offset))
    if (params.q) qs.set('q', params.q)
    if (params.agent) qs.set('agent', params.agent)
    if (params.link) qs.set('link', params.link)
    const q = qs.toString()
    return request<AgentTreeUsers>(`/agent/customers${q ? `?${q}` : ''}`)
  },
  // 下面三个只有一级代理能调（其余 403）。/ The three writes below are top-level only (403 otherwise).
  setCustomerPlan: (body: AgentPlanChange) =>
    request<AgentTreeUser>('/agent/customers/plan', { method: 'PATCH', body: JSON.stringify(body) }),
  promote: (email: string) =>
    request<AgentTreeUser>('/agent/promote', { method: 'POST', body: JSON.stringify({ email }) }),
  demote: (email: string) =>
    request<AgentTeam>('/agent/demote', { method: 'POST', body: JSON.stringify({ email }) }),
}
