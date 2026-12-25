// 和「人」有关：登录注册、用户、MT5 账户、通知、等级勋章、比赛、工单、轮盘、公告。
// 首屏就要用到其中几个，所以放在同一个文件里：拆开会让登录后的页面多发请求。
// Everything about the person: sign-in, user, MT5 accounts, notifications, levels, competitions, tickets, wheel,
// announcements. Kept in one file because first load needs part of it; splitting adds requests to signed-in pages.
import type { User, MT5Account, BrokerLock, UserRole, UserPlan, PendingCompetition, ProfilePatch, ProfileOut, NotificationFeed, GamificationMe, LeaderboardBoard, LeaderboardPayload, PublicProfile, CompetitionListGrouped, CompetitionDetail, CompetitionRegisterResult, TicketListItem, Ticket, TicketCategory, AnnouncementList, Announcement, AnnouncementPopup } from '../types'
import { localizeState, localizeDraw } from '../luckyText'
import type { LuckyState, LuckySpinResult, LuckyDraw } from '../luckyTypes'
import type { PersonaOverview, PersonaReport, PersonaClient, PersonaAlert, PersonaAnnual, PersonaBoard } from '../personaTypes'
import { request, getToken } from './http'
import { refPayload, clearRef } from './referral'

// 认证 / Auth
export const authApi = {
  register: (email: string, password: string, phoneCountry: string, phone: string) =>
    request<{ token: string; user: User }>('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, password, phoneCountry, phone, ...refPayload() }),
    }).then((res) => {
      clearRef()
      return res
    }),
  // 退出登录：让后端作废这个 token。只在后台发，成不成都不影响本机退出。
  // Sign out: the backend revokes this token. Sent in the background; its outcome never affects the local sign-out.
  logout: (token: string) =>
    request<{ ok: boolean }>('/auth/logout', { method: 'POST', authToken: token, idempotent: true, requestTimeoutMs: 10_000 }),
  // 补录手机号（Google 注册的用户首次登录后走这条）/ fill in a missing phone
  setPhone: (phoneCountry: string, phone: string) =>
    request<User>('/auth/phone', {
      method: 'POST',
      body: JSON.stringify({ phoneCountry, phone }),
    }),
  // 找回密码：申请链接。后端无论邮箱存不存在都返回同一句话（防邮箱枚举），
  // 所以这里拿到的 message 不代表"这个邮箱是我们的用户"。
  // Request a reset link. The backend replies identically whether or not the
  // address exists, so this message never means "that email is one of ours".
  forgotPassword: (email: string) =>
    request<{ message: string }>('/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
    }),
  // 用邮件里的令牌设新密码。**刻意不返回 token**：后端不拿邮件链接换会话，
  // 改完要用户自己去登录页登一次。
  // Set a new password with the emailed token. Deliberately returns no session
  // token: the backend never trades an emailed link for a live session.
  resetPassword: (token: string, password: string) =>
    request<{ message: string }>('/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ token, password }),
    }),
  // 点验证邮件里的链接。不需要登录、也不签发会话；同一个链接点两次都成功。
  // Clicking the verification link: no session needed or issued; idempotent.
  verifyEmail: (token: string) =>
    request<{ message: string }>('/auth/verify-email', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  // 输入验证信里的 6 位码（需登录，只核对自己账号；输错太多回 429）。
  // Enter the 6-digit code from the mail (signed in, own account; too many misses → 429).
  verifyEmailCode: (code: string) =>
    request<{ message: string }>('/auth/verify-email/code', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  // 给自己的注册邮箱再发一封验证信（需登录，每小时有上限，超限回 429）。
  // Resend the verification mail to the caller's own address (hourly cap → 429).
  resendVerification: () =>
    request<{ message: string }>('/auth/verify-email/resend', { method: 'POST' }),
  // idempotent：登录重发一次没有副作用（不建数据，只是再验一次密码）。登录往往是被封地区 /
  // 刚换网络的用户发出的第一个请求——原来连不上就直接把 "Failed to fetch" 抛给用户，要他
  // 自己再点一次才用得上后台探测出来的入口；现在同一次点击里换入口重发。
  // idempotent: resending a login has no side effect (nothing is created, the password is just
  // checked again). Login is often the very first request from a blocked region or a network
  // that just changed; it used to surface "Failed to fetch" and need a second tap to use the
  // entry the background probe found. Now the same tap fails over and resends.
  login: (email: string, password: string) =>
    request<{ token: string; user: User }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
      idempotent: true,
    }),
  google: (credential: string) =>
    request<{ token: string; user: User }>('/auth/google', {
      method: 'POST',
      body: JSON.stringify({ credential, ...refPayload() }),
    }).then((res) => {
      // 登录也清：ref 已被消费或不再相关（是否真的归因由后端创建分支决定）。
      // Cleared on login too: consumed or no longer relevant; whether it was
      // actually applied is decided by the backend's create branch.
      clearRef()
      return res
    }),
}

// 多账号 / Multi-account
export const accountApi = {
  // accountLimit：当前订阅等级最多可连接的账户数，null 表示不限；brokerLock：合作券商限制展示信息
  // accountLimit: max accounts for the current plan (null = unlimited); brokerLock: partner-broker lock info
  list: () => request<{ accounts: MT5Account[]; accountLimit: number | null; brokerLock: BrokerLock }>('/bridge/accounts'),
  setSuffix: (login: string, symbolSuffix: string) =>
    request<{ ok: boolean; login: string; symbolSuffix: string }>('/bridge/accounts/suffix', {
      method: 'POST',
      body: JSON.stringify({ login, symbolSuffix }),
    }),
  remove: (login: string, server?: string | null) =>
    request<{ ok: boolean }>(
      `/bridge/accounts/${encodeURIComponent(login)}${server ? `?server=${encodeURIComponent(server)}` : ''}`,
      { method: 'DELETE' }
    ),
}

// Bridge 版本状态：该用户最近上报的版本 + 当前最新发布版本，用在下载页和
// 绑定页展示最新版号。current 为 null 表示该用户从未连过带版本号上报的 Bridge。
// Bridge version status: this user's most recently reported version + the
// current latest release, shown on the download and bind pages.
// current is null if this user has never connected a version-reporting Bridge.
export const bridgeVersionApi = {
  status: () => request<{ current: string | null; latest: string | null; downloadUrl: string | null }>('/bridge/version-status'),
}

// API Token（连接 MT5 用）：库中只存哈希，明文仅在重置（生成）响应中出现一次。
// API token for connecting MT5: only the hash is stored; the plaintext
// appears once in the reset (generation) response.
export const eaApi = {
  getToken: () => request<{ apiToken: string | null; boundAccount: string | null }>('/ea/token'),
  resetToken: () => request<{ apiToken: string }>('/ea/token/reset', { method: 'POST' }),
}

// Gateway API（Make Capital 用户通过 Gateway 连接 MT5，无需本地 Bridge）
// Gateway API for Make Capital users — no local Bridge required
export const gatewayApi = {
  // 只能用 MT5 **主密码**。这里曾经有个 investorOnly 参数（前端从不传 true，
  // 但它在请求体里）：投资者密码是券商侧的只读凭证，而直连绑定成功后所有操作
  // 都由平台的 manager 代劳、不再校验任何密码，用它绑定等于把"只能看"换成
  // "能下单"。后端已经把这个字段整个删掉了。
  // Main password only. This used to take an `investorOnly` flag that the UI
  // never set to true but that sat in the request body: the investor password is
  // read-only at the broker, yet nothing re-checks a password after a successful
  // bind, so it silently upgraded read-only access to order placement. The
  // backend no longer accepts the field.
  verify: (login: number, password: string) =>
    request<{
      ok: boolean; valid: boolean; retcode: string
      login: number; name: string; group: string
      leverage: number; balance: number; equity: number
    }>('/gateway/verify', {
      method: 'POST',
      body: JSON.stringify({ login, password }),
    }),
  remove: (login: string) =>
    request<{ ok: boolean }>(`/gateway/account/${login}`, { method: 'DELETE' }),
}

// 账户信息 / User account (profile, password)
export const userApi = {
  me: () =>
    request<{
      id: string
      email: string
      // 老后端没有这个键 / older backends omit it
      role?: UserRole
      plan: UserPlan
      planExpiresAt: string | null
      // 当前 PRO 是否为免费试用（区别于正式付费/管理员赠送）
      // whether the current PRO is a free trial (vs. paid or admin-granted)
      planIsTrial: boolean
      hasPassword: boolean
      createdAt: string | null
      mt5Accounts: Array<{
        login: string
        server: string | null
        accountName: string | null
        accountCurrency: string | null
        balance: number | null
        equity: number | null
        leverage: number | null
        company: string | null
        online: boolean
      }>
      // 游戏化（设计 §6/§11）：功能是否对该用户可见 + 4 个资料字段，供前端
      // 一次性拿到而不必再单独请求 /gamification/me。
      // Gamification: whether the feature is visible to this user, plus 4
      // profile fields, in one round trip instead of a separate /gamification/me call.
      gamificationVisible: boolean
      leaderboardVisible: boolean
      // 比赛（Phase 3）对该用户是否可见（内测开关，独立于上面两个——见后端
      // GamificationSettings.competitionsVisible）。同样只在 refreshUser()
      // 之后才会补上，先例同 gamificationVisible/leaderboardVisible。
      // Whether competitions (Phase 3) are visible to this user (a beta gate
      // independent of the two above — see the backend's
      // GamificationSettings.competitionsVisible). Likewise only filled in by
      // refreshUser(); same precedent as gamificationVisible/leaderboardVisible.
      competitionsVisible: boolean
      // 幸运轮盘入口是否可见 + 本人在能看到的未结束期里的未用券合计（v2 按期，见后端 account.lucky_flags）。
      // Lucky wheel entry visibility + unused tickets summed over the open rounds this user can see (see backend account.lucky_flags).
      luckyWheelVisible: boolean
      luckyTickets: number
      // 交易报告 + 交易人格（2026-11-22）：总开关或管理员。/ Trading report + persona: switch on, or admin.
      personaVisible: boolean
      // 经济数据面（2026-12-10）：开关打开或管理员。/ Economic-data panel: switch on, or admin.
      fundamentalsVisible?: boolean
      nickname: string | null
      // 是否还欠一个昵称（全员必填）。搭这趟车是为了强制上线时已经登录的会话——
      // 他们缓存的 user 里没有这个键，只有 refreshUser() 能补上（见后端注释）。
      // Whether a nickname is still owed (required of everyone). Rides along to
      // catch sessions that predate the rollout, whose cached user lacks the key.
      needsNickname: boolean
      nicknamePublic: boolean
      leaderboardOptOut: boolean
      equippedBadge: string | null
      // 等级/称号（§7）：只在 gamificationVisible 为真时后端才会算，否则是
      // null——用户菜单角标靠这两个字段渲染，不用再单独请求 gamificationApi.me()。
      // Level/title (§7): the backend only computes these when
      // gamificationVisible is true for this user, else null — the user-menu
      // badge renders off these two fields with no extra gamificationApi.me() call.
      gamificationLevel: number | null
      gamificationTitle: string | null
      // 邮箱是否已验证：别的设备上点完链接后，refreshUser() 靠它撤掉提示条。
      // Whether the email is verified; lets refreshUser() clear the banner.
      emailVerified: boolean
      // 公开主页（2026-09-07）：publicId 拼「查看我的公开主页」链接；statsPublic 是交易画像开关。
      // Public profile: publicId builds the "view my public profile" link; statsPublic is the stats switch.
      publicId: string | null
      statsPublic: boolean
      // 邀请链接「代理」入口开关（见 User.isAgent）/ invite-link agent entry flag
      isAgent: boolean
      // 待报名的推广比赛（见 types.ts PendingCompetition）；老后端没有这个键。
      // Pending promo competition (see PendingCompetition); absent on older backends.
      pendingCompetition?: PendingCompetition | null
    }>('/auth/me'),
  // 游戏化资料局部更新：昵称/榜单展示/退出排行榜/佩戴勋章，只改传了的字段。
  // Partial update of the gamification profile: nickname / leaderboard display /
  // leaderboard opt-out / equipped badge — only the fields actually sent change.
  updateProfile: (payload: ProfilePatch) =>
    request<ProfileOut>('/auth/profile', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  // 后端会在改密时让所有旧 token 失效（见 account.py 的说明），并随响应
  // 带回一个已盖新会话版本号的 token——调用方必须用它替换本地 token，
  // 否则这次请求自己带的旧 token 也已失效，下一个请求会被 401 踢出登录。
  // The backend invalidates every old token on a password change (see
  // account.py's docstring) and returns a freshly stamped one in the
  // response — callers must swap it into local storage, or even this
  // request's own (now-invalidated) token will 401 on the very next call.
  //
  // 没有密码的 Google 账号不会当场设上密码：后端改为往账号邮箱发一封「设置密码」邮件，
  // 回 emailSent=true、不带 token（本地 token 仍然有效，什么都不用换）。
  // A Google-only account doesn't get a password set here: the backend emails a
  // "set your password" link instead and answers emailSent=true with no token
  // (the local token stays valid; nothing to swap).
  changePassword: (oldPassword: string | null, newPassword: string | null) =>
    request<{ ok: boolean; token?: string; emailSent?: boolean }>('/auth/password', {
      method: 'POST',
      body: JSON.stringify({ old_password: oldPassword, new_password: newPassword }),
    }),
  // 退出所有设备：后端把会话版本号加一，所有已签发的 token（含本机这个）当场失效；
  // 调用方随后在本地登出。/ Log out everywhere: the backend bumps the session version
  // so every issued token (this one included) dies; the caller then logs out locally.
  // 桥接程序的 Token 也一起换掉 / the bridge token is rotated too
  logoutAll: () => request<{ ok: boolean }>('/auth/logout-all', { method: 'POST' }),
  // 跨设备同步的界面偏好 / cross-device UI prefs
  getPrefs: () => request<{ data: Record<string, unknown> }>('/auth/prefs'),
  // 只传发生变化的那一个命名空间，服务端合并进已存文档（不再整份覆盖），
  // 返回/推送的都是合并后的完整文档。见后端 account.py 的 UserPrefsIn 说明。
  // Only the namespace that changed; the server merges it into the stored
  // document (no longer a full overwrite); the response/push both carry the
  // merged, complete document. See the backend's UserPrefsIn docstring.
  putPrefs: (namespace: string, data: Record<string, unknown>) =>
    request<{ data: Record<string, unknown> }>('/auth/prefs', {
      method: 'PUT',
      body: JSON.stringify({ namespace, data }),
    }),
}

// 通知 / Notifications
export interface NotifPrefsPayload {
  enabled: boolean
  selected_categories: string[]
  selected_symbols: string[]
  event_types: string[]
  // 推送时段（用户本地 "HH:MM"），两者都设置才生效；null = 不限制。
  // Push window (user-local "HH:MM"); active only when both set, null = no limit.
  push_window_start: string | null
  push_window_end: string | null
  push_window_tz: string | null
}

export const notificationApi = {
  getPrefs: () => request<NotifPrefsPayload>('/notifications/prefs'),
  // eventTypes：账户/交易事件白名单（订单成交/拒绝、自动仓管触发、Bridge 掉线、
  // 我的策略信号），与 selectedCategories/selectedSymbols（信号策略类别·品种
  // 白名单）是独立设置——后两者按"与"关系联合过滤同一条信号推送。
  // window：推送时段。不传 = 后端保留已存的时段（铃铛快捷开关等调用方不用管它）；
  // 传 { start: null, end: null } = 显式清除限制。
  // eventTypes: account/trading event whitelist (order fill/reject, auto-manage
  // trigger, bridge offline, my strategy signals) — independent from
  // selectedCategories/selectedSymbols (the signal strategy-category & symbol
  // whitelists, ANDed together to gate the same signal push).
  // window: push time-range. Omitted = the backend keeps whatever is stored
  // (quick-toggle callers never think about it); { start: null, end: null } =
  // explicitly clear the restriction.
  putPrefs: (
    enabled: boolean,
    selectedCategories: string[],
    eventTypes: string[] = [],
    selectedSymbols: string[] = [],
    window?: { start: string | null; end: string | null; tz: string | null },
  ) =>
    request<NotifPrefsPayload>('/notifications/prefs', {
      method: 'PUT',
      body: JSON.stringify({
        enabled,
        selected_categories: selectedCategories,
        selected_symbols: selectedSymbols,
        event_types: eventTypes,
        ...(window !== undefined
          ? {
              push_window_start: window.start,
              push_window_end: window.end,
              push_window_tz: window.tz,
            }
          : {}),
      }),
    }),
  getIndicators: () => request<string[]>('/notifications/indicators'),
  getSymbols: () => request<string[]>('/notifications/symbols'),
  // 站内通知（铃铛面板的「消息」段）。unreadCount 数的是全部未读，不是本页——
  // 角标在只取 20 条时也得是对的。
  // In-app feed for the bell panel. unreadCount covers every unread row, not just
  // the returned page: the badge must be right while the list is capped.
  feed: (limit = 20) => request<NotificationFeed>(`/notifications/feed?limit=${limit}`),
  markFeedRead: (id: string) =>
    request<{ ok: boolean }>(`/notifications/feed/${encodeURIComponent(id)}/read`, { method: 'POST' }),
  // 清空本人的站内通知（不动公告）。 / Delete this user's feed rows (announcements untouched).
  clearFeed: () => request<{ cleared: number }>('/notifications/feed', { method: 'DELETE' }),
  // 一键已读：站内通知与已发布公告一起清。两者在用户眼里是同一个「通知」面板，
  // 所以是一个接口而不是两个。
  // Mark all read across both the feed and published announcements — one endpoint,
  // because the user pressed the button on one "notifications" panel.
  readAll: () =>
    request<{ announcements: number; notifications: number }>('/notifications/read-all', { method: 'POST' }),
}

// 游戏化（设计 §6/§11）：等级/任务/勋章/胜率一次性拿全 / gamification: level,
// tasks, badges, win rate in one call
export const gamificationApi = {
  me: () => request<GamificationMe>('/gamification/me'),
  // 分享卡收益率：与收益榜同一口径（期初本金 + 出入金，不含已实现盈亏）。returnPct 为 null = 没有基线或本金低于入榜门槛。
  // Share-card returns on the return board's definition; returnPct null = no baseline or capital under the floor.
  shareMonth: (login: string, month: string) =>
    request<{ returnPct: number | null; total: number | null; trades: number | null; wins: number | null }>(
      `/gamification/share/month?login=${encodeURIComponent(login)}&month=${encodeURIComponent(month)}`),
  // 单笔：只传 (login, 仓位号)，盈亏 / 时刻由后端取本人已核验的平仓腿；不是本人的仓位 → 404。
  // Single trade: only (login, position); the backend reads the caller's own verified legs. Not owned → 404.
  shareTrade: (login: string, position: number) =>
    request<{ returnPct: number | null }>(
      `/gamification/share/trade?login=${encodeURIComponent(login)}&position=${encodeURIComponent(String(position))}`),
  // 排行榜（设计 §4.3）：period 既接受 "week"/"month"（当前进行中周期），也
  // 接受显式周期 key（如 "2026-W36"）访问已封存的历史周期。403 = 内测未开放
  // （见 gamification.admin.leaderboardSwitch）。
  // Leaderboard: period accepts either "week"/"month" (the current
  // in-progress period) or an explicit period key (e.g. "2026-W36") to reach
  // a sealed historical period. 403 = beta not yet open (see
  // gamification.admin.leaderboardSwitch).
  leaderboard: (board: LeaderboardBoard, period: string) =>
    request<LeaderboardPayload>(
      `/gamification/leaderboard?board=${encodeURIComponent(board)}&period=${encodeURIComponent(period)}`
    ),
  // 公开主页（2026-09-07）：404 = 不存在或已退榜（后端不区分）；403 同排行榜的内测门控。
  // Public profile: 404 = unknown or opted out (indistinguishable by design); 403 = same beta gate as the leaderboard.
  profile: (publicId: string) => request<PublicProfile>(`/gamification/profile/${encodeURIComponent(publicId)}`),
}

// 交易比赛（设计 §1.7/§1.8/§1.9，Phase 3）：用户端公开列表/详情/报名。
// 403 = 内测未开放（见 gamification.admin.competitionsSwitch）。
// Trading competitions (Phase 3): user-facing public list/detail/register.
// 403 = beta not yet open (see gamification.admin.competitionsSwitch).
// 比赛列表几秒内的调用共用同一个请求（2026-11-16 体验报告 L2）：导航角标和首页跑马灯各自轮询，
// 挂载和回前台时在同一毫秒各发一次，内容完全相同。按 token 记，失败就清掉（不让一次失败被后面
// 几秒的调用复用），报名、改昵称显示之后也清掉（下一次要拿到新的状态）。
// Calls within a few seconds share one request (QA report L2): the nav badge and the home
// marquee each poll the list and fired in the same millisecond on mount and on return to the
// foreground. Keyed by token; dropped on failure (a failed attempt is never reused) and after
// registering or changing the public-name setting (the next read must see the new state).
const COMPETITION_LIST_SHARE_MS = 3_000
let competitionListShared: { token: string | null; at: number; p: Promise<CompetitionListGrouped> } | null = null
const dropCompetitionListShared = () => {
  competitionListShared = null
}
export const competitionApi = {
  list: (): Promise<CompetitionListGrouped> => {
    const token = getToken()
    const hit = competitionListShared
    if (hit && hit.token === token && Date.now() - hit.at < COMPETITION_LIST_SHARE_MS) return hit.p
    const p = request<CompetitionListGrouped>('/competitions')
    const entry = { token, at: Date.now(), p }
    competitionListShared = entry
    p.catch(() => {
      if (competitionListShared === entry) competitionListShared = null
    })
    return p
  },
  detail: (id: string) => request<CompetitionDetail>(`/competitions/${encodeURIComponent(id)}`),
  register: (id: string, mt5Login: string) =>
    request<CompetitionRegisterResult>(`/competitions/${encodeURIComponent(id)}/register`, {
      method: 'POST',
      body: JSON.stringify({ mt5Login }),
    }).finally(dropCompetitionListShared),
  // 本人在公开比赛页上是否显示昵称（设计 §1.8）：报名公开比赛时默认 true；公开开关打开前就
  // 报名的人为 null（匿名），可在这里自己打开。
  // Whether my nickname shows on the public page (spec §1.8): true by default when entering
  // a public competition; null for entries made before the page went public.
  setPublicName: (id: string, login: string, show: boolean) =>
    request<unknown>(`/competitions/${encodeURIComponent(id)}/entries/${encodeURIComponent(login)}/public-name`, {
      method: 'PATCH',
      body: JSON.stringify({ show }),
    }).finally(dropCompetitionListShared),
}

// 工单 / Tickets
export const ticketApi = {
  list: () => request<TicketListItem[]>('/tickets'),
  get: (id: string) => request<Ticket>(`/tickets/${encodeURIComponent(id)}`),
  // 用户不设优先级：后端默认 normal，之后由管理员在后台判定。
  // Users don't set priority: the backend defaults to normal and admins triage it later.
  // images 是 uploadImage 返回的对象键；正文与图片至少有一样。
  // images are keys from uploadImage; a message needs text, images, or both.
  create: (payload: { title: string; category: TicketCategory; body: string; images?: string[] }) =>
    request<Ticket>('/tickets', { method: 'POST', body: JSON.stringify(payload) }),
  reply: (id: string, body: string, reopen = false, images: string[] = []) =>
    request<Ticket>(`/tickets/${encodeURIComponent(id)}/reply`, {
      method: 'POST',
      body: JSON.stringify({ body, reopen, images }),
    }),
  // 上传一张工单截图（进私有桶），返回对象键。用户和管理员共用。超时 2 分钟，理由同
  // adminApi.uploadImage：上传要等整个文件推上去才有响应头。
  // Upload one ticket screenshot (private bucket) and get its object key. Shared by users
  // and admins. Two-minute timeout for the same reason as adminApi.uploadImage.
  uploadImage: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return request<{ key: string }>('/tickets/upload-image', {
      method: 'POST',
      body: form,
      requestTimeoutMs: 120_000,
    })
  },
}

// 幸运轮盘 v2（rev 46）：多期并行，抽奖要带 roundId；结果由后端决定，前端只播动画。
// Lucky wheel v2 (rev 46): several rounds at once, so a spin names its round; the backend decides, the page animates.
// 交易报告 + 交易人格（2026-11-22）。推荐官看直属客户用 POST + 邮箱（不把邮箱放进网址）。
// Trading report + persona. Ambassadors read a direct customer's report by e-mail in a POST body.
export const personaApi = {
  me: () => request<PersonaOverview>('/persona/me'),
  report: (period: string) => request<PersonaReport>(`/persona/me/report?period=${encodeURIComponent(period)}`),
  client: (email: string) =>
    request<PersonaOverview & { client: PersonaClient }>('/persona/client', { method: 'POST', body: JSON.stringify({ email }) }),
  clientReport: (email: string, period: string) =>
    request<{ client: PersonaClient; report: PersonaReport }>('/persona/client', { method: 'POST', body: JSON.stringify({ email, period }) }),
  // 2026-11-28（rev 58）：本月目标、每日亏损提醒、年度报告、推荐官客户看板
  // Monthly goals, the daily loss alert, the annual report and the ambassador customer board.
  setGoal: (goals: { key: string; target: number }[], targetCode: string | null) =>
    request<{ ok: boolean }>('/persona/me/goal', { method: 'PUT', body: JSON.stringify({ goals, targetCode }) }),
  setAlert: (limit: number | null, enabled: boolean) =>
    request<PersonaAlert>('/persona/me/alert', { method: 'PUT', body: JSON.stringify({ limit, enabled }) }),
  annual: (year: number) => request<PersonaAnnual>(`/persona/me/annual?year=${year}`),
  clients: () => request<PersonaBoard>('/persona/clients'),
}

// 拿到数据就按界面语言换上英文版（见 luckyText.ts）/ English copies swapped in on arrival (see luckyText.ts)
export const luckyApi = {
  state: () => request<LuckyState>('/lucky-wheel').then((s) => localizeState(s)),
  spin: (roundId: string, requestId: string) =>
    request<LuckySpinResult>('/lucky-wheel/spin', { method: 'POST', body: JSON.stringify({ requestId, roundId }) })
      .then((d) => localizeDraw(d)),
  draws: () => request<{ draws: LuckyDraw[] }>('/lucky-wheel/draws').then((r) => ({ ...r, draws: r.draws.map((d) => localizeDraw(d)) })),
  claimInfo: (id: string, text: string) =>
    request<LuckyDraw>(`/lucky-wheel/draws/${encodeURIComponent(id)}/claim-info`, { method: 'POST', body: JSON.stringify({ text }) })
      .then((d) => localizeDraw(d)),
  claimTicket: (id: string) =>
    request<{ ticketId: string; draw: LuckyDraw }>(`/lucky-wheel/draws/${encodeURIComponent(id)}/claim-ticket`, { method: 'POST' })
      .then((r) => ({ ...r, draw: localizeDraw(r.draw) })),
}

// 分享卡图片中转：App（WebView）里存不了图，传上去换一个 24 小时有效的保存页，交给系统浏览器打开。
// Share-card relay: the App (WebView) can't save images, so upload and get a 24-hour save page for the system browser.
export const shareApi = {
  uploadImage: (blob: Blob) => {
    const form = new FormData()
    form.append('file', new File([blob], 'signal-lab.png', { type: 'image/png' }))
    return request<{ path: string }>('/share/image', { method: 'POST', body: form, requestTimeoutMs: 120_000 })
  },
}

// 公告（用户端）/ announcements, user side
export const announcementApi = {
  list: () => request<AnnouncementList>('/announcements'),
  // 打开详情即记已读，由后端完成 / opening marks it read on the backend
  get: (id: string) => request<Announcement>(`/announcements/${encodeURIComponent(id)}`),
  // 当前该弹的那条；没有可弹的时候后端回 null，不是 404。
  // The one to pop right now; the backend answers null, not 404, when there is none.
  popup: () => request<AnnouncementPopup | null>('/announcements/popup'),
  // 「7 天不再提醒」。天数由后端定死，前端不传——传了就等于把静音时长交给客户端。
  // "Don't remind me for 7 days". The server owns the number; sending one from
  // here would hand the client control of how long it stays quiet.
  snoozePopup: (id: string) =>
    request<{ ok: boolean; days: number }>(`/announcements/${encodeURIComponent(id)}/popup-snooze`, { method: 'POST' }),
}

// 推送订阅 / Push subscriptions
export const pushApi = {
  getVapidKey: () => request<{ publicKey: string }>('/notifications/push/vapid-public-key'),
  // previouslyReported：这个 endpoint 本设备以前报过。后端发现行已被派发清掉（死订阅）就回
  // stale: true、不插回去，前端据此换一条新订阅（见 utils/push/push.ts 的 REPORTED_KEY）。
  // previouslyReported: this device reported the endpoint before; a pruned (dead) row comes
  // back as stale: true instead of being re-inserted (see REPORTED_KEY in utils/push/push.ts).
  subscribe: (endpoint: string, keys: { p256dh: string; auth: string }, previouslyReported = false) =>
    request<{ ok: boolean; stale?: boolean }>('/notifications/push/subscribe', {
      method: 'POST',
      body: JSON.stringify(
        previouslyReported ? { endpoint, keys, previously_reported: true } : { endpoint, keys },
      ),
    }),
  // authToken：登出时本地 token 已清，用登出前那个 token 删本账号名下的订阅。
  // authToken: on logout the local token is already gone; the pre-logout token deletes the
  // subscription under that account.
  unsubscribe: (endpoint: string, keys: { p256dh: string; auth: string }, authToken?: string) =>
    request<{ ok: boolean }>('/notifications/push/unsubscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint, keys }),
      ...(authToken ? { authToken } : {}),
    }),
  // 诊断用：后端记录了几个订阅、其中是否包含本设备当前的 endpoint。
  // "浏览器里有订阅"与"后端收到了订阅"是两件事，分开查才能定位上报环节的问题。
  // Diagnostics: how many subscriptions the backend holds and whether this
  // device's current endpoint is among them. "The browser has a subscription"
  // and "the backend received it" are different things; querying them
  // separately is what pinpoints a broken reporting step.
  getStatus: (endpoint?: string) =>
    request<{ count: number; current_endpoint_registered: boolean }>(
      `/notifications/push/status${endpoint ? `?endpoint=${encodeURIComponent(endpoint)}` : ''}`,
    ),
  // 给本账号所有设备发一条测试通知，端到端验证链路。
  // Send one test notification to every device on the account — end-to-end check.
  sendTest: () =>
    request<{ sent: number; failed: number; pruned: number }>('/notifications/push/test', {
      method: 'POST',
    }),
}
