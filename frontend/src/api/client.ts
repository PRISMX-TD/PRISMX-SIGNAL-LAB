// REST 客户端封装 / REST client wrapper
import type { EconGroup, EconSettings, EconStatus } from './econTypes'
import type { OpsStatus } from './types'
import type { Signal, Order, OrderEntryType, CloseAllResult, User, MT5Account, Trend, PersonalWinRate, ClosedTrade, AdminUser, AdminPageStats, AdminNetQuality, AdminSystemStatus, AdminOverview, AdminPotentialCustomers, AdminTraderLevels, AdminTraderLevelUsers, AdminStrategyWinRate, AdminEmailGateSettings, AdminGuestPreview, AdminPricingSettings, AdminSocialSettings, AdminTrialSettings, AdminCandleSettings, AdminStrategySettings, AdminWinrateSettings, PlatformStrategy, TrialStatus, SimulateResult, UserRole, UserPlan, BrokerLock, AdminBrokerSettings, AutoManageSettings, Candle, SentimentRatio, Quote, StrategyPresets, UserStrategy, StrategyBacktestResult, StrategySignal, StrategyTemplateKey, StopLossMethod, TakeProfitMethod, StrategyCoverageResponse, StrategyPerformance, StrategySessionFilter, Ticket, TicketListItem, TicketCategory, TicketPriority, TicketStatus, InviteLink, InviteLinkCreate, InviteLinkPatch, InviteLinkListParams, PublicCompetitionPayload, CompetitionFunnel, CompetitionIntegrity, GamificationMe, GamificationWinRateSummary, ProfilePatch, ProfileOut, LeaderboardBoard, LeaderboardPayload, AdminLeaderboardPeriod, AdminBoardHistory, PublicProfile, GamificationSettings, GamificationSettingsPatch, CompetitionListGrouped, CompetitionDetail, CompetitionRegisterResult, CompetitionAdminRow, CompetitionCreate, CompetitionPatch, ParticipantAdminRow, ParticipantAdminPage, ParticipantPatch, ParticipantQuery, CompetitionSettleResult, AgentLink, AgentLinkUser, AgentLinkUsers, AgentOverview, AgentPlanChange, SocialLinks, StatsRangeQuery, GeoScope, AdminGeoDistribution, AdminUserIp, AdminIpUser } from './types'
import type { PendingCompetition } from './types'
import type { MarketStatus } from './types'
import type { ManualStrategy, ManualStrategyList } from './types'
import type { FundBias, FundamentalsData } from './types'
import type { ChartAlert, ChartAlertIn, ChartAlertLogItem, ChartDrawingSymbol, ChartDrawingsOut, ChartDrawingsSaved } from './types'
import type { ChartBatchOut, ChartDayRef, ChartLayout, ChartRangeOut, ChartSessions, ChartSymbolSpec } from './types'
import type { LuckyAdminDraw, LuckyBatch, LuckyDraw, LuckyFulfillment, LuckyIssueBody, LuckyIssueResult, LuckyIssueRow, LuckyMode, LuckyPrizeInput, LuckyRankSource, LuckyRoundAdmin, LuckyRoundCreate, LuckyRoundDeleted, LuckyRoundDetail, LuckyRoundPatch, LuckySpinResult, LuckyState } from './luckyTypes'
import type { Announcement, AnnouncementInput, AnnouncementList, AnnouncementPopup, NotificationFeed } from './types'
import type { EmailAudienceInput, EmailAudienceSummary, EmailCampaign, EmailContentInput, EmailKind, EmailPickerQuery, EmailPickerUser, EmailPreview, EmailStatus } from './types'
import type { EmailAutomation, EmailAutomationCondition, EmailAutomationEstimate, EmailAutomationInput, EmailAutomationList, EmailAutomationSend, EmailAutomationSendStatus, EmailAutomationTrigger } from './types'
import type { ActivityDetail, ActivityPage, ActivityQuery } from './types'
import type { AdminAgentTree, AgentTeam, AgentTreeUser, AgentTreeUsers } from './types'
import type { PersonaAlert, PersonaAnnual, PersonaBoard, PersonaClient, PersonaOverview, PersonaReport } from './personaTypes'
import type { AdminUserOverview } from './supportTypes'
import type { AdminFollowUpRecord, AssignBlocker, AssignInput, FollowUp, FollowUpChannel, FollowUpGoal, FollowUpNote, FollowUpStaffStatus, SupportCard, SupportConversion, SupportCustomer, SupportMe, SupportMember, SupportRequest, SupportSettings, SupportProgress, SupportStatsRow, SupportTemplate, SupportTier } from './supportTypes'
import type { ConditionPayload, UsageCatalog } from '../components/strategies/conditionTypes'
import { readJson, readStorage, removeStorage, writeJson, writeStorage } from '../utils/safeStorage'
import { recordServerTime } from '../utils/serverClock'
import { API_BASE, API_CANDIDATES, noteApiAlive, reportApiFailure } from './apiBase'
import { beginPrefetch, takePrefetched } from './prefetch'

export { API_BASE }

const TOKEN_KEY = 'prismx_token'


export function getToken(): string | null {
  return readStorage(TOKEN_KEY)
}
export function setToken(token: string) {
  writeStorage(TOKEN_KEY, token)
  // 换了 token 就是换了一个会话：上一位用户是不是被停用，与这一位无关。
  // A new token is a new session: whether the previous one was disabled says
  // nothing about this one.
  accountDisabled = false
}
export function clearToken() {
  removeStorage(TOKEN_KEY)
  accountDisabled = false
}

// ---- 邀请链接归因 / invite-link attribution ----
// RefCapture 在任意入口页捕获 ?ref= 后写入；注册请求读取携带，成功后清除。
// 保存最近 5 个不同的码（各带时间、30 天过期、新的在前、重复点击挪到最前）：注册 /
// Google 时全部上报，由后端按「30 天内代理优先」挑一个（backend routers/invite.py 的
// pick_ref）；不回传挑了谁。老键 prismx.ref 仍同步写最新一个：readRef() 的调用方
// （落地页 / 登录页的试用横幅）与老 App 包只认它。老用户带着残留 ref 登录不会被污染——
// 后端只在新建用户时应用（apply_invite）。
// Written by RefCapture on any entry URL; attached by the register calls, cleared on success.
// Keeps the 5 most recent distinct codes (each stamped, 30-day TTL, newest first, a repeat
// click moves to the front). All are sent at signup and the backend picks one ("agent wins
// within 30 days", pick_ref in backend routers/invite.py) without echoing its choice. The
// legacy prismx.ref key still mirrors the newest code for readRef() callers and older app
// bundles. Returning users are safe: the backend applies refs to new users only.
const REF_KEY = 'prismx.ref'
const REFS_KEY = 'prismx.refs'
const REFS_MAX = 5
const REF_MAX_LEN = 32
const REF_TTL_MS = 30 * 24 * 60 * 60 * 1000

interface RefEntry {
  code: string
  ts: number
}

function liveRefEntry(v: unknown, now: number): RefEntry | null {
  if (!v || typeof v !== 'object') return null
  const { code, ts } = v as { code?: unknown; ts?: unknown }
  if (typeof code !== 'string' || !code || code.length > REF_MAX_LEN) return null
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return null
  if (now - ts > REF_TTL_MS) return null
  return { code, ts }
}

function readRefEntries(): RefEntry[] {
  const now = Date.now()
  const raw = readJson<unknown>(REFS_KEY, null)
  const candidates: unknown[] = Array.isArray(raw) ? [...raw] : []
  // 升级前只有单个 prismx.ref：并进来，升级前刚点过链接的人不丢归因。
  // Older builds only wrote prismx.ref: fold it in so a pre-upgrade click is not lost.
  candidates.push(readJson<unknown>(REF_KEY, null))
  const out: RefEntry[] = []
  for (const c of candidates) {
    const e = liveRefEntry(c, now)
    if (!e) continue
    const dup = out.findIndex((x) => x.code === e.code)
    if (dup === -1) out.push(e)
    else if (e.ts > out[dup].ts) out[dup] = e
  }
  out.sort((a, b) => b.ts - a.ts)
  return out.slice(0, REFS_MAX)
}

export function storeRef(code: string) {
  if (!code || code.length > REF_MAX_LEN) return
  const ts = Date.now()
  const next = [{ code, ts }, ...readRefEntries().filter((e) => e.code !== code)].slice(0, REFS_MAX)
  writeJson(REFS_KEY, next)
  writeJson(REF_KEY, { code, ts })
}

/** 仍有效的码，新的在前，最多 5 个 / live codes, newest first, at most 5 */
export function readRefs(): string[] {
  return readRefEntries().map((e) => e.code)
}

/** 最新的那个码 / the newest live code */
export function readRef(): string | null {
  return readRefs()[0] ?? null
}

export function clearRef() {
  removeStorage(REF_KEY)
  removeStorage(REFS_KEY)
}

// 注册 / Google 请求体里的归因字段：ref 给老后端（只认单个），refs 给新后端挑。
// 没有任何有效码时两个都不带，请求体与改动前逐字节一致。
// Attribution fields for the register / Google bodies: ref for older backends (single code),
// refs for the new picker. Both omitted when nothing is live — the body is then unchanged.
function refPayload(): { ref?: string; refs?: string[] } {
  const refs = readRefs()
  return refs.length ? { ref: refs[0], refs } : {}
}

// 未授权（401）回调：登录态过期时由 AuthProvider 注册，用于清状态并跳登录页。
// Unauthorized (401) callback: registered by AuthProvider to clear state and redirect.
let onUnauthorized: (() => void) | null = null
export function setUnauthorizedHandler(fn: (() => void) | null) {
  onUnauthorized = fn
}

// ---- 账号被停用（403）/ account disabled (403) ----
//
// 管理员停用一个账号之后，**所有需要登录的接口**都返回 403，响应体是
// `{"detail": "<中英双语说明，含管理员填的原因>"}`。
//
// 为什么不能"见 403 就当停用"：403 在本站是个多义状态码，绝大多数 403 与停用
// 无关——游戏化/排行榜/比赛三个内测开关（见 App.tsx 各路由的注释）、非 PRO 用户
// 启用自定义策略、非管理员打 /admin/*，都返回 403 并由各自页面降级成一句提示。
// 把它们一律当成"你被停用了"，等于每个还没开放的内测入口都弹一个封号弹窗。
//
// 为什么不能靠文案匹配：detail 是后端可随时改写的自然语言（还带管理员填的原因），
// 拿它做控制流，文案一改前端就静默失灵。
//
// 所以用**复验**：收到任何一个 403 时，另外打一次 /auth/me。这个端点对"已登录且
// 未被停用"的人恒为 200——它没有任何其它 403 的理由（不看角色、不看套餐、不看内测
// 开关）。它也 403，就只剩"这个账号被停用了"一种解释，并且那次响应的 detail 正是
// 我们要展示给用户的那句话（含原因），不必从触发它的那个接口的报错里猜。
//
// 代价是每个会话最多一次额外请求：确认过就不再复验（accountDisabled），
// 复验在途时后到的 403 直接返回（probing），换 token / 登出时标志复位。
//
// After an admin disables an account every authenticated endpoint answers 403
// with `{"detail": "<bilingual text including the admin's reason>"}`.
//
// Why "any 403 means disabled" is wrong: 403 is overloaded here and most of them
// have nothing to do with a disabled account — the three beta switches
// (gamification / leaderboard / competitions, see the per-route comments in
// App.tsx), a non-PRO user enabling a custom strategy, a non-admin hitting
// /admin/* — each returns 403 and is degraded into an inline hint by its own
// page. Treating those as "you are banned" would pop a ban dialog on every
// not-yet-released beta entry point.
//
// Why matching on the message is wrong: detail is free-form text the backend may
// reword at any time (and it embeds the admin's reason). Driving control flow off
// it means the frontend silently stops working the day someone edits the copy.
//
// Hence a re-check: on any 403, issue one extra GET /auth/me. That endpoint is
// always 200 for a logged-in, non-disabled user — it has no other reason to
// return 403 (it inspects neither role, nor plan, nor beta switches). If it 403s
// too, "this account is disabled" is the only explanation left, and that
// response's detail is exactly the sentence to show (reason included), so there
// is no need to guess from whichever endpoint tripped first.
//
// Cost: at most one extra request per session — confirmed accounts skip the
// re-check (accountDisabled), 403s landing while one is in flight are dropped
// (probing), and both flags reset when the token changes or is cleared.
const ACCOUNT_PROBE_PATH = '/auth/me'
let accountDisabled = false
let probing = false
let onAccountDisabled: ((notice: string) => void) | null = null

/** 由 AuthProvider 注册：拿到后端那句双语说明（含停用原因）后弹全局遮罩。
 *  Registered by AuthProvider: receives the backend's bilingual notice
 *  (including the reason) and raises the site-wide overlay. */
export function setAccountDisabledHandler(fn: ((notice: string) => void) | null) {
  onAccountDisabled = fn
}

function confirmDisabled(notice: string) {
  accountDisabled = true
  onAccountDisabled?.(notice)
}

function checkAccountDisabled(path: string, detail: string) {
  // 没 token 的 403 与账号状态无关（公开端点的门控），已确认过的不再复验。
  // A 403 without a token says nothing about an account; a confirmed one needs
  // no further checking.
  if (!getToken() || accountDisabled) return
  // 触发 403 的就是复验端点本身：不必再打一次，这次的 detail 就是那句话。
  // The probe endpoint is the one that 403'd: no second call needed, this
  // response's detail is already the message.
  if (path === ACCOUNT_PROBE_PATH) {
    confirmDisabled(detail)
    return
  }
  if (probing) return
  probing = true
  // 刻意用裸 fetch 而不是 request()：走 request() 会让这次复验的 403 再次进到
  // 这里，形成自我递归。同理它也不该带超时/续期那套——它只是一次判据查询。
  // Deliberately a bare fetch rather than request(): going through request()
  // would feed this probe's own 403 back into this function and recurse. It
  // likewise wants none of the timeout/renewal machinery — it is one lookup.
  void (async () => {
    try {
      const token = getToken()
      if (!token) return
      const res = await fetch(`${API_BASE}/api${ACCOUNT_PROBE_PATH}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      if (res.status !== 403) return
      let notice = detail
      try {
        const body = await res.json()
        if (typeof body?.detail === 'string' && body.detail.trim()) notice = body.detail
      } catch {
        // 响应体不是 JSON：退回触发这次复验的那条 detail，总比无话可说强。
        // Body wasn't JSON: fall back to the detail that triggered the probe —
        // still better than saying nothing.
      }
      confirmDisabled(notice)
    } catch {
      // 网络失败：这次判不出来，不做任何结论。下一个 403 会再试一次。
      // Network failure: no conclusion drawn. The next 403 tries again.
    } finally {
      probing = false
    }
  })()
}
// 限流（429）的兜底文案。写成后端惯用的「中文 / English」双语格式，
// localizeApiError 会按界面语言取对应那半，不必单独走 i18n。
// Fallback message for rate limiting (429). Written in the backend's usual
// "中文 / English" bilingual shape so localizeApiError picks the right half by UI
// language, with no separate i18n plumbing needed.
const RATE_LIMITED =
  '操作过于频繁，已被限流，请稍等一分钟再试 / Too many requests, you have been rate limited — wait a minute and try again'

// 请求超时上限。移动网络挂起时 fetch 既不 resolve 也不 reject——连接卡在半开
// 状态，页面的加载骨架就永久转圈，用户只能自己刷新。30 秒取的是"比任何一条
// 正常接口都宽裕、又短到用户还愿意等"的位置：本站最慢的是回测与管理页的统计
// 聚合，实测都在个位数秒。
// 单次调用可以用 requestTimeoutMs 覆盖（0 表示不设超时，留给将来确实可能长跑
// 的端点），不传就走这个值。
// Per-request timeout ceiling. On a suspended mobile connection fetch neither
// resolves nor rejects — the socket sits half-open and the loading skeleton
// spins forever until the user reloads. 30s is "comfortably longer than any
// healthy endpoint, short enough that the user is still waiting": the slowest
// calls here are backtests and the admin stats aggregation, both single-digit
// seconds in practice. Override per call with requestTimeoutMs (0 disables,
// reserved for endpoints that may genuinely run long).
const DEFAULT_TIMEOUT_MS = 30_000
// 响应头到达之后读响应体的上限（见 request 的 send）。最大的 /bootstrap 也只有几百 KB，
// 慢网上 30 秒绰绰有余；超过它基本就是连接半断、永远读不完了。
// Ceiling for reading the body once headers are in (see send in request). The largest body,
// /bootstrap, is a few hundred KB — 30s is ample on a slow link; past it the connection has
// almost certainly gone half-open and will never finish.
const BODY_TIMEOUT_MS = 30_000

// 超时/取消的统一错误名。调用方用 isAbortError() 区分"用户离开了这个页面"与
// "请求真的失败了"——前者不该弹任何提示。
// The error name used for both timeouts and caller cancellation. Call sites use
// isAbortError() to tell "the user left this page" from "the request actually
// failed"; the former must not surface any message.
export const ABORT_ERROR_NAME = 'AbortError'

/** 服务器给出了 HTTP 响应（非 2xx）的错误：与「没拿到任何响应」的网络错误 / 超时区分开。
 *  An error for a non-2xx HTTP response, distinct from network errors / timeouts where no
 *  response was received. */
export class ApiHttpError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiHttpError'
    this.status = status
  }
}

/** 这个异常是否来自一个真正拿到的 HTTP 响应 / whether the error came from a received HTTP response */
export function hasHttpResponse(err: unknown): boolean {
  return err instanceof ApiHttpError
}

/** 判断一个 catch 到的异常是否只是"请求被取消/超时"，据此决定要不要提示用户。
 *  Whether a caught error is merely a cancelled/timed-out request. */
export function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === ABORT_ERROR_NAME || err.name === 'TimeoutError')
}

// 调用方可在 RequestInit 上多传一个超时覆盖值。单独开个类型而不是加第三个参数，
// 是为了让全文件几百个 request(...) 调用点一个都不用改——要超时/取消的那几个
// 自己在 options 里加 signal / requestTimeoutMs 即可。
// Callers may pass a timeout override alongside the normal RequestInit. Modelled
// as an extra field rather than a third parameter so that none of the several
// hundred existing request(...) call sites need touching — the handful that want
// cancellation just add signal / requestTimeoutMs to their options.
export interface ApiRequestInit extends RequestInit {
  /** 毫秒；0 或负数表示不设超时 / milliseconds; 0 or negative disables the timeout */
  requestTimeoutMs?: number
  /** 带幂等号（clientOrderId）的写请求：连接级失败（TypeError）时可安全重发一次，
   *  后端按 clientOrderId 去重。登录也标这个：重发没有副作用。
   *  Idempotent write (carries clientOrderId): safe to resend once after a connection-level
   *  failure. Login sets it too — resending has no side effect. */
  idempotent?: boolean
  /** 显式指定本次请求用的 token（不读当前登录态）。登出时用旧 token 通知后端删推送订阅：
   *  那时本地 token 已清。 / Use this token instead of the current session's — logout uses it to
   *  tell the backend to drop the push subscription after the local token is already gone. */
  authToken?: string
}

// GET/HEAD 响应头 3 秒没到就去问入口还通不通（原来 8 秒）。只是慢、入口仍应答的不会换，
// 见 apiBase.ts 的 'slow'。写请求没有这道门槛。
// GET/HEAD whose headers haven't arrived after 3s (was 8s) check the entry point. One that is merely
// slow but still answers is kept (see 'slow' in apiBase.ts). Writes have no such gate.
export const HEADERS_GATE_MS = 3_000
// 幂等写请求在入口没切换时的重发等待。 / Wait before resending an idempotent write.
export const IDEMPOTENT_RETRY_DELAY_MS = 800

// 把"调用方传来的 signal"与"本次超时"合成一个 signal。
//
// 不用 AbortSignal.any / AbortSignal.timeout：产物语法下限是 Chrome 70（见
// vite.config.ts 的 target），这两个 API 分别要 Chrome 116 / 103，polyfills.ts
// 也没有补（见其文件头"新增 API 必须同步补 polyfill"那条）。手写转发是这里唯一
// 能同时满足下限与功能的做法。
// Combine the caller's signal with this request's timeout into one signal.
// Not AbortSignal.any / AbortSignal.timeout: the output syntax floor is Chrome
// 70 (see vite.config.ts's target) while those need Chrome 116 / 103, and
// polyfills.ts doesn't shim them (see its "new API ⇒ new polyfill" rule).
// Forwarding by hand is the only option that meets the floor.
function withTimeout(external: AbortSignal | null | undefined, timeoutMs: number) {
  const controller = new AbortController()
  let timer: number | undefined
  const onExternalAbort = () => controller.abort()

  if (external) {
    if (external.aborted) controller.abort()
    else external.addEventListener('abort', onExternalAbort)
  }
  if (timeoutMs > 0) {
    timer = window.setTimeout(() => controller.abort(), timeoutMs)
  }
  const cleanup = () => {
    if (timer !== undefined) window.clearTimeout(timer)
    if (external) external.removeEventListener('abort', onExternalAbort)
  }
  return { signal: controller.signal, cleanup, abort: () => controller.abort() }
}

async function request<T>(path: string, options: ApiRequestInit = {}): Promise<T> {
  const { requestTimeoutMs, signal: callerSignal, idempotent, authToken, ...init } = options
  const method = (init.method ?? 'GET').toUpperCase()
  const isRead = method === 'GET' || method === 'HEAD'
  // 首屏预取（prefetch.ts）：这几个 GET 若已随 /bootstrap?extras=1 一起拿到，直接用，不再发请求。
  // First-screen prefetch (prefetch.ts): if this GET came along with /bootstrap?extras=1, use it.
  if (method === 'GET' && !authToken && !callerSignal?.aborted) {
    const hit = await takePrefetched(path, getToken())
    if (hit) return hit.data as T
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string>),
  }
  // 文件上传（FormData）必须让浏览器自己写 Content-Type：multipart 的 boundary
  // 由浏览器生成，手写 'multipart/form-data' 会缺 boundary，后端解析直接失败。
  // For FormData uploads the browser must set Content-Type itself: it generates
  // the multipart boundary, and a hand-written 'multipart/form-data' lacks it,
  // which makes server-side parsing fail outright.
  if (options.body instanceof FormData) delete headers['Content-Type']
  // 记下发请求时用的 token：响应回来时登录态可能已变（登出 / 换号 / 别的请求已续期），
  // 续期与 401 清登录态只对「仍是这个 token」的会话生效，见下方。
  // Record the token this request was sent with: by the time the response lands the session may
  // have changed (logout / account switch / another call already renewed it), and renewal and the
  // 401 clear only apply while the session still holds this token — see below.
  const token = authToken ?? getToken()
  if (token) headers.Authorization = `Bearer ${token}`

  // 门槛（HEADERS_GATE_MS）切换入口后，被我们 abort 掉的那条挂着的 fetch 会以 AbortError 结束；
  // 用这个标记区分它与「调用方取消 / 30 秒超时」。
  // After the header gate switches entry points we abort the hanging fetch ourselves; this flag
  // tells that AbortError apart from a caller cancel / the 30s timeout.
  let gateSwitched = false
  // 响应体读取的计时器（见 send 的 finally）；读完或放弃时调用 finishBody 撤掉。
  // The body-read timer (see send's finally); finishBody drops it once the body is read.
  let finishBody = () => {}
  // 这次请求实际发往的入口 / the entry point this request actually went to
  let sentBase = API_BASE
  const send = async (gate: boolean) => {
    const { signal, cleanup, abort } = withTimeout(
      callerSignal,
      requestTimeoutMs === undefined ? DEFAULT_TIMEOUT_MS : requestTimeoutMs,
    )
    let done = false
    let gateTimer: number | undefined
    const base = API_BASE
    sentBase = base
    if (gate && isRead && API_CANDIDATES.length > 1) {
      gateTimer = window.setTimeout(() => {
        // 已经换了入口（或探到了新入口）：撤掉挂着的请求，交给 catch 用新 API_BASE 重发（写操作不走这里）。
        // Already switched, or a new entry point won: cancel the hanging request; the catch resends on the new base.
        const moveOn = () => {
          if (!done && API_BASE !== base) {
            gateSwitched = true
            abort()
          }
        }
        if (API_BASE !== base) moveOn()
        else void reportApiFailure('slow').then(moveOn)
      }, HEADERS_GATE_MS)
    }
    let ok = false
    try {
      const r = await fetch(`${base}/api${path}`, { ...init, headers, signal })
      ok = true
      if (r.status < 500) noteApiAlive(base)
      return r
    } finally {
      done = true
      if (gateTimer !== undefined) window.clearTimeout(gateTimer)
      // 响应头一到就撤掉请求计时器（超时管的是"服务器迟迟不应答"），但响应体另起一个
      // BODY_TIMEOUT_MS 的计时器：原来体读取完全不设限，手机网络在头到之后半断时
      // res.json() 永不结束，按钮的 busy、整页骨架就一直挂着——「点了卡住没反应」。
      // 到点 abort 同一个 controller，res.json() 以 AbortError 拒绝，调用点照常报错恢复。
      // 放在 finally 里保证抛错路径也清得掉，不留悬挂的定时器与监听器。
      // The request timer is dropped as soon as headers arrive (it guards against a server
      // that never answers), but the body gets its own BODY_TIMEOUT_MS timer: the read used
      // to be unbounded, so a mobile link going half-open after the headers left res.json()
      // pending forever — busy buttons and page skeletons stuck, "tapped and nothing
      // happens". On expiry the same controller aborts, res.json() rejects with AbortError
      // and the call site recovers as for any error. In `finally` so the throwing path
      // clears it too.
      cleanup()
      if (ok) {
        const bodyTimer = window.setTimeout(abort, BODY_TIMEOUT_MS)
        finishBody = () => window.clearTimeout(bodyTimer)
      }
    }
  }
  let res: Response
  try {
    res = await send(true)
  } catch (err) {
    // 网络层失败（连不上 / 超时；调用方自己取消的不算）：可能是当前入口被封，探测一次
    // 换到能用的那个（apiBase.ts）。GET/HEAD 自动重发一次；带幂等号的写请求（下单/平仓
    // 等，后端按 clientOrderId 去重）入口切换后立即重发，入口没切但是连接级 TypeError
    // 则等 800ms 重发一次；AbortError（超时/取消）与非幂等写请求绝不重发——请求可能已到
    // 后端，重发会重复执行，交给用户自己再点。非幂等写请求不等探测，直接抛。
    // Network-level failure (not the caller's own abort): the entry point may be blocked, so
    // probe and switch (apiBase.ts). GET/HEAD resend once; idempotent writes (orders, deduped
    // by clientOrderId) resend at once after a switch, or after 800ms on a connection-level
    // TypeError; AbortError (timeout/cancel) and non-idempotent writes never resend — the
    // request may have reached the backend. Non-idempotent writes don't await the probe.
    if (callerSignal?.aborted) throw err
    if (gateSwitched) {
      res = await send(false)
    } else {
      // 写请求超时（AbortError）时请求可能仍在后端执行：即使幂等也不重发，只触发探测。
      // A timed-out write may still be executing on the backend: never resent even if idempotent,
      // only a probe is triggered.
      const canResend = isRead || (idempotent === true && !isAbortError(err))
      if (!canResend) {
        void reportApiFailure()
        throw err
      }
      // 读请求和它实际发往的入口比：别的请求已经换过入口时也能重发。写请求照旧和此刻的入口比。
      // Reads compare with the entry they were sent to, so a switch made by another request counts;
      // writes compare with the current entry, as before.
      const before = isRead ? sentBase : API_BASE
      if (API_BASE === before) await reportApiFailure(isRead ? 'failed' : undefined)
      if (API_BASE !== before) {
        res = await send(false)
      } else if (!isRead && err instanceof TypeError) {
        await new Promise((r) => window.setTimeout(r, IDEMPOTENT_RETRY_DELAY_MS))
        if (callerSignal?.aborted) throw err
        res = await send(false)
      } else {
        throw err
      }
    }
  }
  // 滑动续期：后端在 token 剩余有效期不足一半时经此头下发新 token，
  // 静默替换本地 token，活跃用户不再每天被踢回登录页。
  // 写入走 safeStorage：这一行发生在 res.ok 判定**之前**，隐私模式/配额满时
  // 一个裸 setItem 抛出来，会把一次本来成功的请求变成 reject，用户看到的是
  // 「明明成功却报错」。续期写不进去顶多是下次重新登录，不该影响本次调用。
  // Sliding renewal: the backend issues a fresh token via this header when the
  // current one is past half-life; swap it in silently so active users never
  // get kicked back to the login page. The write goes through safeStorage
  // because it happens *before* the res.ok check: a bare setItem throwing in
  // private mode or on a full quota would turn a successful request into a
  // rejection — "it worked but reported an error". A failed renewal costs at
  // worst one extra login later and must not affect this call.
  // 只在当前 token 仍是发请求时那个时才接受续期 / 处理 401：否则一个在登出、换号或
  // 另一次续期之前发出的慢请求，回来会把旧会话的 token 写回去（登出后又「登录」了），
  // 或把刚登录的新会话清掉。
  // Only accept the renewal / act on a 401 while the current token is still the one this request
  // was sent with: otherwise a slow request issued before a logout, account switch or another
  // renewal would write the old session's token back (logged in again after logging out) or wipe
  // the session that just started.
  const sameSession = getToken() === token
  const refreshed = res.headers.get('X-Refreshed-Token')
  if (refreshed && sameSession) setToken(refreshed)
  if (!res.ok) {
    // 凭证失效：清除登录态并通知上层跳转登录页。只对**带了 token** 的请求生效：
    // 没登录时的 401（登录密码错、登录页上切语言触发的 PUT /prefs）与会话无关，
    // 此前却同样触发登出清理，把注册前采集的比赛意图（prismx.compIntent）一起清掉。
    // Token expired/invalid: clear auth state and notify the app to redirect — only for a
    // request that actually carried a token. A 401 while logged out (wrong password, a
    // PUT /prefs from the login page's language toggle) says nothing about a session, yet
    // used to run the logout teardown and wipe the pre-signup competition intent.
    if (res.status === 401 && token && sameSession) {
      clearToken()
      onUnauthorized?.()
    }
    let detail = `HTTP ${res.status}`
    try {
      const body = await res.json()
      // slowapi 的限流响应把说明放在 error 字段、没有 detail，落到下面的分支就只剩
      // "HTTP 429" 这种对用户毫无意义的字符串。这里给 429 一个兜底标记，交给
      // localizeApiError 换成能看懂的说明；后端自己抛的 429（比如「已有回测在跑」）
      // 带 detail，仍走下面的分支、保留原文案。
      // slowapi's rate-limit response puts its message in `error` with no
      // `detail`, so the branches below would leave the useless string "HTTP 429".
      // Tag such responses so localizeApiError can turn them into something
      // readable; backend-raised 429s (e.g. "a backtest is already running") do
      // carry `detail` and keep their own wording via the branches below.
      if (res.status === 429 && !body.detail) detail = RATE_LIMITED
      // FastAPI 的字段校验错误（422）里 detail 是一个对象数组（{loc,msg,type}...），
      // 直接当字符串抛会显示成 "[object Object]"。这里把它拍平成可读的 msg 文本；
      // 普通业务错误的 detail 本就是字符串，原样使用。
      // FastAPI's field-validation errors (422) put an array of objects in
      // detail ({loc,msg,type}...); throwing that as-is renders "[object
      // Object]". Flatten it to readable msg text; ordinary business errors
      // already carry a string detail and are used as-is.
      if (Array.isArray(body.detail)) {
        const msgs = body.detail
          .map((e: unknown) =>
            e && typeof e === 'object' && 'msg' in e ? String((e as { msg: unknown }).msg) : String(e)
          )
          .filter(Boolean)
        detail = msgs.join('; ') || detail
      } else if (body.detail) {
        detail = body.detail
      }
    } catch {
      // 响应体不是 JSON（网关直接挡掉的限流常是纯文本或空体）。429 在这里也要给出
      // 说明，否则又退回 "HTTP 429"。
      // Body wasn't JSON (rate limiting blocked at the gateway often returns plain
      // text or nothing). 429 still needs its message here, or we fall back to the
      // bare "HTTP 429" again.
      if (res.status === 429) detail = RATE_LIMITED
    }
    finishBody()
    // 403 的两种含义要分开：**没登录**是 401（上面已清 token 并跳登录页），
    // 403 是"身份有效但这件事不让你做"——**绝不能**跳登录页，那会把被停用的人
    // 塞进"登录 → 立刻又被拒 → 再跳登录"的死循环，而他每次看到的都是"登录已
    // 过期"这种与事实无关的说法。这里只在复验确认账号被停用时抬一次全局遮罩；
    // 其余 403（内测门控、非 PRO、非管理员）仍然只是一次普通的报错，由调用点
    // 各自降级。
    // The two meanings of 403 must stay apart: "not logged in" is 401 (handled
    // above — token cleared, redirect to login), while 403 means "your identity
    // is fine, this particular thing is refused". It must *never* redirect to
    // login: that traps a disabled user in log-in → refused → log-in again,
    // each round telling them their "session expired", which is not what
    // happened. This only raises the site-wide overlay once the re-check
    // confirms a disabled account; every other 403 (beta gates, non-PRO,
    // non-admin) stays an ordinary error for its call site to degrade.
    if (res.status === 403) checkAccountDisabled(path, detail)
    throw new ApiHttpError(detail, res.status)
  }
  // 204 / 空体：成功但没有内容（邀请点击打点、将来任何"只需知道成功"的端点）。
  // 以前这里无条件 res.json()，空体会抛 SyntaxError，逼得调用方绕开本封装用裸
  // fetch——两套错误处理、两套鉴权头。这里统一吞掉，返回 undefined。
  // 204 / empty body: success with nothing to parse (invite-click tracking, any
  // future fire-and-forget endpoint). Unconditional res.json() threw on it and
  // forced callers to bypass this wrapper with raw fetch.
  if (res.status === 204 || res.headers.get('content-length') === '0') {
    finishBody()
    return undefined as T
  }
  try {
    return (await res.json()) as T
  } finally {
    finishBody()
  }
}

// 下载二进制 / CSV（带登录头）。<a href> 带不了 Authorization，所以导出要先 fetch 成 Blob 再交给调用方存盘。
// 不走 request()：它按 JSON 解析响应体；这里只做最小的鉴权 + 错误还原，不含入口切换与重发。
// Authenticated binary / CSV download. A plain <a href> can't carry the Authorization header, so
// exports fetch a Blob first. Kept apart from request(), which parses JSON; no entry-point
// switching or resend here, just auth and a readable error.
async function requestBlob(path: string, requestTimeoutMs = DEFAULT_TIMEOUT_MS): Promise<Blob> {
  const token = getToken()
  const { signal, cleanup } = withTimeout(null, requestTimeoutMs)
  try {
    const res = await fetch(`${API_BASE}/api${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal,
    })
    if (!res.ok) {
      let detail = `HTTP ${res.status}`
      try {
        const body = await res.json()
        if (typeof body?.detail === 'string' && body.detail) detail = body.detail
      } catch { /* 非 JSON 响应体 / non-JSON body */ }
      throw new ApiHttpError(detail, res.status)
    }
    return await res.blob()
  } finally {
    cleanup()
  }
}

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

// 信号 / Signals
export const signalApi = {
  list: () => request<{ signals: Signal[] }>('/signals'),
  // 平台策略介绍（只读，只返回已发布条目）；编辑走 adminApi.updatePlatformStrategies
  // Platform strategy write-ups (read-only, published entries only); editing
  // goes through adminApi.updatePlatformStrategies
  platformStrategies: () => request<{ items: PlatformStrategy[] }>('/signals/platform-strategies'),
  // 已公开策略的分时段/分品种/分钟点胜率。窗口固定 30 天（后端 ANALYSIS_DAYS），
  // 只统计管理员公开名单里的策略；名单为空时返回零结果。响应形状与
  // 管理端的策略胜率统计完全一致——两端共用同一个计算函数。
  // Session / symbol / hour win rates for published strategies. Window pinned
  // to 30 days server-side; whitelisted strategies only, zero result when the
  // whitelist is empty. Same shape as the admin strategy win-rate
  // stats — one shared computation behind both.
  strategyAnalysis: () => request<AdminStrategyWinRate>('/signals/strategy-analysis'),
  // 近 30 天发过信号的全部策略名，信号面板的策略多选用。
  // Every strategy name with a signal in the last 30 days, for the board's strategy filter.
  strategyNames: () => request<{ names: string[] }>('/signals/strategy-names'),
}

// 历史信号回放（模拟器）：**当前仅管理员可调**（后端 require_admin），
// 非管理员会拿到 403——功能先内部试用，入口也只对管理员显示。
// Historical signal replay: **admin-only for now** (backend require_admin);
// non-admins get a 403. The feature is in internal trial and its entry points
// are likewise admin-gated.
export const simulateApi = {
  run: (params: { days: number; risk: number; capital: number; mode: 'compound' | 'flat' }) =>
    request<SimulateResult>(
      `/signals/simulate?days=${params.days}&risk=${params.risk}&capital=${params.capital}&mode=${params.mode}`
    ),
}

// 多周期趋势 / Multi-timeframe trends
export const trendApi = {
  list: () => request<{ trends: Trend[] }>('/trends'),
}

// 全站统一报价快照（EA 推送，不区分用户/账户；首屏用，之后靠 WS GLOBAL_QUOTES 增量）
// Site-wide quote snapshot (EA-pushed, not user/account-scoped); first load,
// WS GLOBAL_QUOTES delivers deltas afterwards
export const quoteApi = {
  list: () => request<{ quotes: Quote[] }>('/quotes'),
}

// Dashboard 首屏合并接口：每段与对应单独接口响应相同，失败段为 null 并列入 failed。
// Merged first-screen endpoint: each section equals its standalone response; a failed one is null and listed in failed.
export interface BootstrapResponse {
  signals: { signals: Signal[] } | null
  accounts: { accounts: MT5Account[]; accountLimit: number | null; brokerLock: BrokerLock } | null
  trends: { trends: Trend[] } | null
  quotes: { quotes: Quote[] } | null
  symbols: { symbols: string[] } | null
  failed?: string[]
  // 只在 ?extras=1 时有：{前端请求路径: 响应}，交给 prefetch.ts。/ Only with ?extras=1; fed to prefetch.ts.
  extras?: Record<string, unknown>
}
// 首次进入的那一次 bootstrap（带 extras）按 token 记住几秒：开发模式 StrictMode 会把渲染阶段的
// 初始化跑两遍，不记的话就发两次。/ Remember the first-load bootstrap per token for a few seconds:
// StrictMode runs render-phase initializers twice in development.
let firstLoad: { token: string | null; at: number; p: Promise<BootstrapResponse> } | null = null
// 30 秒：首屏请求现在在入口（App.tsx 的 bootPreload）就发出，比 LiveProvider 挂上早一整个
// 外壳 chunk 的下载时间；弱网下那段可能超过 10 秒，复用窗口要盖住它，否则会再发一次。
// 30s: the first load now leaves from the entry (bootPreload in App.tsx), a whole shell-chunk
// download ahead of LiveProvider; on a weak network that gap can pass 10s.
const FIRST_LOAD_REUSE_MS = 30_000
export const bootstrapApi = {
  get: () => request<BootstrapResponse>('/bootstrap'),
  // 首屏：同一个请求顺带拿回其它组件的首屏数据，登记成预取（见 prefetch.ts）。必须在渲染阶段
  // 调用（早于子组件的 effect），见 store/live.tsx。
  // First screen: the same request also brings back the other components' first-screen data,
  // registered as prefetch (see prefetch.ts). Must run during render, before child effects.
  firstLoad: (): Promise<BootstrapResponse> => {
    const token = getToken()
    if (firstLoad && firstLoad.token === token && Date.now() - firstLoad.at < FIRST_LOAD_REUSE_MS) {
      return firstLoad.p
    }
    const p = request<BootstrapResponse>('/bootstrap?extras=1')
    beginPrefetch(p.then((b) => b?.extras ?? null), token)
    firstLoad = { token, at: Date.now(), p }
    return p
  },
}

// 当前活跃品种：EA 的 InpSymbols 实际在推什么，就返回什么，不是写死的列表。
// 报价表/图表选择器/仪表盘英雄板都应以此为准渲染。
// Currently active symbols: whatever the EA's InpSymbols is actually
// pushing, not a hardcoded list. The quotes table / chart symbol picker /
// dashboard hero should all render from this.
export const symbolApi = {
  list: () => request<{ symbols: string[] }>('/symbols'),
}

// 行情 K 线（自建中央 MT5 喂价源，取代 TradingView Widget）
// Chart candles from the self-hosted central MT5 feed (replaces the TradingView widget)
export const chartApi = {
  // before 是往更早翻页的游标：传当前最早那根的 t，拿到它之前的一页。
  // hasMore 为 false 表示数据库里没有更早的了，前端可以停止继续请求。
  // `before` is the cursor for paging backwards: pass the earliest bar's `t` to
  // get the page before it. hasMore=false means the database holds nothing
  // earlier, so the client can stop asking.
  history: (symbol: string, interval: string, limit = 1000, before?: number) =>
    request<{ symbol: string; interval: string; bars: Candle[]; hasMore: boolean }>(
      `/chart/history?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}` +
        (before !== undefined ? `&before=${before}` : '')
    ),
  // 顺手用响应里的 now 校准本机时钟（K 线收线倒计时用，见 utils/serverClock）。
  // Also calibrates the device clock from the response's `now` (see utils/serverClock).
  latest: (symbol: string, interval: string, n?: number) => {
    const sentAt = Date.now()
    return request<{ bars: Candle[]; updatedAt: number | null; now?: number }>(
      `/chart/latest?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}` +
        (n !== undefined ? `&n=${n}` : '')
    ).then((r) => {
      recordServerTime(r?.now, sentAt, Date.now())
      return r
    })
  },
  // 图表画线（后端 rev 55）：每个品种单独存取，取代 prefs 的 chartDraw 命名空间。
  // saveDrawings 是整组覆盖，空数组 = 删除；限制：单品种 ≤500 个、≤512KB，最多 300 个品种，
  // 每分钟最多 60 次保存（调用方要防抖）。保存成功后后端推 WS CHART_DRAWINGS_UPDATE。
  // Chart drawings (backend rev 55), stored per symbol, replacing the prefs chartDraw namespace.
  // saveDrawings overwrites the whole array; an empty array deletes. Limits: ≤500 drawings and
  // ≤512KB per symbol, at most 300 symbols, 60 saves a minute (callers should debounce). A
  // successful save pushes WS CHART_DRAWINGS_UPDATE.
  getDrawings: (symbol: string) =>
    request<ChartDrawingsOut>(`/chart/drawings?symbol=${encodeURIComponent(symbol)}`),
  saveDrawings: (symbol: string, drawings: unknown[]) =>
    request<ChartDrawingsSaved>('/chart/drawings', {
      method: 'PUT',
      body: JSON.stringify({ symbol, drawings }),
    }),
  drawingSymbols: () => request<{ symbols: ChartDrawingSymbol[] }>('/chart/drawings/symbols'),
  // 图表警报（后端 rev 56）。每次写入后端推 WS CHART_ALERTS_UPDATE；触发时推 CHART_ALERT_FIRED。
  // Chart alerts (backend rev 56). Writes push WS CHART_ALERTS_UPDATE; a fire pushes CHART_ALERT_FIRED.
  listAlerts: () => request<{ alerts: ChartAlert[] }>('/chart/alerts'),
  createAlert: (body: ChartAlertIn) =>
    request<ChartAlert>('/chart/alerts', { method: 'POST', body: JSON.stringify(body) }),
  updateAlert: (id: string, body: ChartAlertIn) =>
    request<ChartAlert>(`/chart/alerts/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteAlerts: (ids: string[]) =>
    request<{ deleted: number }>('/chart/alerts/delete', { method: 'POST', body: JSON.stringify({ ids }) }),
  alertLog: (limit = 100) => request<{ log: ChartAlertLogItem[] }>(`/chart/alerts/log?limit=${limit}`),
  clearAlertLog: () => request<{ ok: boolean }>('/chart/alerts/log', { method: 'DELETE' }),
  // ---- 阶段 6（后端 rev 57）/ phase 6 (backend rev 57) ----
  // 按时间范围取 K 线（含两端，升序，最多 limit≤5000 根，超出时 truncated=true 且保留最新的一段）。
  // 回放和跳转日期用。每用户每分钟 60 次。
  // Candles in [from, to] inclusive, ascending, at most limit (≤5000); when cut, truncated=true and
  // the newest part is kept. Used by replay and go-to-date. 60/min per user.
  range: (symbol: string, interval: string, from: number, to: number, limit = 5000) =>
    request<ChartRangeOut>(
      `/chart/range?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&from=${Math.floor(from)}&to=${Math.floor(to)}&limit=${limit}`
    ),
  // 多个品种同一周期的最新一页（≤8 个品种，limit≤1000）。对比品种和多图首屏用，只算一次限流。
  // Latest page for up to 8 symbols on one interval (limit≤1000); compare + multi-chart first load, one rate-limit hit.
  batch: (symbols: string[], interval: string, limit = 500) =>
    request<ChartBatchOut>(
      `/chart/batch?symbols=${symbols.map(encodeURIComponent).join(',')}&interval=${encodeURIComponent(interval)}&limit=${limit}`
    ),
  sessions: (symbol: string) => request<ChartSessions>(`/chart/sessions?symbol=${encodeURIComponent(symbol)}`),
  spec: (symbol: string) => request<ChartSymbolSpec>(`/chart/spec?symbol=${encodeURIComponent(symbol)}`),
  // 全部活跃品种的日内涨跌基准（后端缓存 60 秒）/ day-change refs for all active symbols (cached 60 s server-side)
  dayRefs: () => request<{ items: Record<string, ChartDayRef> }>('/chart/day-refs'),
  // 技术评级的 AI 一句话解读：按评级状态取（档位编号，不带品种与价格），没有时 texts 为 null。
  // AI one-liner for a technical-rating state (band indices only, no symbol or price); texts is null when absent.
  techNote: (s: { overall: number; ma: number; osc: number; rsi: number; adx: number }) =>
    request<{ sig: string; texts: Record<string, string> | null }>(
      `/chart/tech-note?overall=${s.overall}&ma=${s.ma}&osc=${s.osc}&rsi=${s.rsi}&adx=${s.adx}`
    ),
  // 图表布局：最多 30 份，每份 data ≤64KB。写入后推 WS CHART_LAYOUTS_UPDATE。
  // Chart layouts: at most 30, data ≤64KB each. Writes push WS CHART_LAYOUTS_UPDATE.
  listLayouts: () => request<{ layouts: ChartLayout[] }>('/chart/layouts'),
  createLayout: (name: string, data: unknown) =>
    request<ChartLayout>('/chart/layouts', { method: 'POST', body: JSON.stringify({ name, data }) }),
  updateLayout: (id: string, body: { name?: string; data?: unknown }) =>
    request<ChartLayout>(`/chart/layouts/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteLayout: (id: string) =>
    request<{ deleted: boolean }>(`/chart/layouts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
}

// 下单 / Orders
// 直接执行型交易请求（下单 / 平仓 / 改单 / 挂单增改撤）的超时。
//
// 网关账号的这几个请求是同步执行的：后端等 dealer 回执最长 65 秒，拿不到结果还会用
// 同一个 clientOrderId 再问一次（最长 75 秒），合计约 150 秒（见后端
// services/gateway_execute.call_gateway_idempotent）。原来走全局 30 秒默认值，于是
// 券商一慢，页面先报"请求失败"，而那笔单子在后端仍在执行、很可能已经成交——用户看到
// 失败去重下，就是重复开仓。这里给到比后端上限还长一点，让页面拿到的是真实结果。
// 正常情况下这些请求仍是几百毫秒返回，只影响出问题时要等多久。
//
// Timeout for directly-executed trade requests. Gateway accounts execute these
// synchronously: the backend waits up to 65s for the dealer and then re-asks with
// the same clientOrderId for up to 75s, ~150s in total. The global 30s default made
// the page report failure while the order was still executing (and likely filled),
// inviting a duplicate re-submit. Set just above the backend ceiling; healthy calls
// still return in a few hundred milliseconds.
const TRADE_TIMEOUT_MS = 160_000

export const orderApi = {
  // 不传参数时行为不变(最新 100 条),供 useLive() 的实时订单跟踪继续用；
  // 传 limit/offset/since/until/login 时用于订单页的分页、日期与账号筛选。
  // login 交给后端在 SQL 里过滤，这样 total 和页码与筛选结果一致。
  // Unparameterized behavior is unchanged (latest 100), used by useLive()'s
  // real-time order tracking; pass limit/offset/since/until/login for the
  // Orders page's paginated, date- and account-filtered history browsing.
  // login is filtered server-side in SQL so total and page numbers match the
  // filtered set.
  list: (params: { limit?: number; offset?: number; since?: string; until?: string; login?: string } = {}) => {
    const qs = new URLSearchParams()
    if (params.limit) qs.set('limit', String(params.limit))
    if (params.offset) qs.set('offset', String(params.offset))
    if (params.since) qs.set('since', params.since)
    if (params.until) qs.set('until', params.until)
    if (params.login) qs.set('login', params.login)
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return request<{ orders: Order[]; total: number }>(`/orders${suffix}`)
  },
  // orderType 省略 = MARKET，行为与这个字段存在之前完全一致。
  // LIMIT / STOP 要带 price（触发价），后端会真的在 MT5 里挂一张单；两者都带或
  // 都不带由后端校验（市价单带 price 会被拒——那说明调用方以为自己在挂单）。
  // Omitting orderType means MARKET, identical to the behaviour before this field
  // existed. LIMIT / STOP require `price` and place a real MT5 pending order; the
  // backend rejects a market order carrying a price, since that means the caller
  // believed they were placing a pending one.
  place: (payload: {
    signalId: string | null
    symbol: string
    side: 'BUY' | 'SELL'
    volume: number
    clientOrderId: string
    mt5Login?: string | null
    stopLoss?: number | null
    takeProfit?: number | null
    orderType?: OrderEntryType
    price?: number | null
    // 下单来源：个人策略信号传 'STRATEGY'，后端写进券商备注（PRISMX-STRAT）。
    // Order source: 'STRATEGY' for personal strategy signals (broker comment PRISMX-STRAT).
    source?: 'STRATEGY' | null
    // 反向跟单：按信号反方向下单、止盈止损对调（后端按信号自己算对调值）。
    // Reverse copy: opposite side, SL/TP swapped (the backend derives the swap from the signal).
    reverse?: boolean
  }) =>
    request<Order>('/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
      idempotent: true,
      requestTimeoutMs: TRADE_TIMEOUT_MS,
    }),
  // 改一张真实的 MT5 挂单：触发价 / 止损 / 止盈。**省略哪一项就保留哪一项**——
  // 图表上拖一条线只改一项，另外两项不传，券商上的现值原样留着。止损止盈传 0
  // 是清除；触发价没有「清除」，后端会拒掉 0。
  // Modify a real MT5 pending order. Omitting a field keeps it: dragging one line on
  // the chart sends that one field and the broker's other values survive untouched.
  // 0 clears SL/TP; a trigger price has no "clear" and the backend refuses 0.
  modifyPending: (payload: {
    clientOrderId: string
    ticket: number
    symbol: string
    mt5Login?: string | null
    price?: number
    stopLoss?: number
    takeProfit?: number
  }) =>
    request<Order>('/orders/modify-pending', {
      method: 'POST',
      body: JSON.stringify(payload),
      idempotent: true,
      requestTimeoutMs: TRADE_TIMEOUT_MS,
    }),
  // 撤一张真实的 MT5 挂单（按券商票号）。与 orderApi.cancel 不是一回事：那个撤的
  // 是平台侧还没下发的指令行，碰不到券商。
  // Remove a real MT5 pending order by its broker ticket. Distinct from
  // orderApi.cancel, which voids a not-yet-dispatched platform command row.
  cancelPending: (payload: {
    clientOrderId: string
    ticket: number
    symbol: string
    mt5Login?: string | null
  }) =>
    request<Order>('/orders/cancel-pending', {
      method: 'POST',
      body: JSON.stringify(payload),
      idempotent: true,
      requestTimeoutMs: TRADE_TIMEOUT_MS,
    }),
  close: (payload: {
    clientOrderId: string
    ticket: number
    symbol: string
    side: 'BUY' | 'SELL'
    mt5Login?: string | null
    volume?: number | null
  }) =>
    request<Order>('/orders/close', {
      method: 'POST',
      body: JSON.stringify(payload),
      idempotent: true,
      requestTimeoutMs: TRADE_TIMEOUT_MS,
    }),
  // 一键平仓：后端按自己那份持仓快照排指令，前端不回传持仓列表。
  // clientOrderId 是整批的编号（后端拼成 ca_<id>#<ticket>），重发同一个不会平两遍。
  // Close-all: the backend works from its own positions snapshot; clientOrderId
  // identifies the whole batch, so re-sending it never closes twice.
  closeAll: (payload: { clientOrderId: string; mt5Login?: string | null }) =>
    request<CloseAllResult>('/orders/close-all', {
      method: 'POST',
      body: JSON.stringify(payload),
      idempotent: true,
    }),
  // 批量平仓：只平 tickets 里的那几笔（盈利的 / 亏损的 / 买单 / 卖单 / 某个品种）。单独的接口：
  // 旧后端上是 404，不会退化成「全部平仓」/ close only these tickets; 404s on an old backend
  closeBatch: (payload: { clientOrderId: string; mt5Login?: string | null; tickets: number[] }) =>
    request<CloseAllResult>('/orders/close-batch', {
      method: 'POST',
      body: JSON.stringify(payload),
      idempotent: true,
    }),
  modify: (payload: {
    clientOrderId: string
    ticket: number
    symbol: string
    side: 'BUY' | 'SELL'
    mt5Login?: string | null
    stopLoss: number
    takeProfit: number
  }) =>
    request<Order>('/orders/modify', {
      method: 'POST',
      body: JSON.stringify(payload),
      idempotent: true,
      requestTimeoutMs: TRADE_TIMEOUT_MS,
    }),
  cancel: (id: string) => request<Order>(`/orders/${id}/cancel`, { method: 'POST' }),
  // login：只看这一个账号（订单页的账号标签）；不传则统计当前仍绑定的全部账号。
  // login: narrow to one account (the Orders page's account tab); omitted scopes to all currently-bound accounts.
  winrate: (login?: string) =>
    request<PersonalWinRate>(`/orders/winrate${login ? `?login=${encodeURIComponent(login)}` : ''}`),
  // 已平仓明细，按账号分页：login 只取这一个账号；cursor 传上一页的 nextCursor 取更早的一页，
  // 不传是最新一页（只有它带 totalPositions）。nextCursor 为 null = 到头了。
  // Closed legs, paged per account: `cursor` (a previous nextCursor) fetches the next older page;
  // the newest page alone carries totalPositions. A null nextCursor means the end.
  closedTrades: (opts: { login?: string; cursor?: string } = {}) => {
    const qs = new URLSearchParams()
    if (opts.login) qs.set('login', opts.login)
    if (opts.cursor) qs.set('cursor', opts.cursor)
    const q = qs.toString()
    return request<{ trades: ClosedTrade[]; nextCursor?: string | null; totalPositions?: number }>(
      `/orders/closed-trades${q ? `?${q}` : ''}`,
    )
  },
  // 某品种现在能不能下单（按 MT5 交易时段；休市时 nextOpenAt 是预计开盘时间）。
  // Whether the symbol can be traded now (MT5 trade sessions; nextOpenAt when closed).
  marketStatus: (symbol: string) =>
    request<MarketStatus>(`/orders/market-status?symbol=${encodeURIComponent(symbol)}`),
}

// 自定义策略：挑条件 → 查数据覆盖 → 回测 → 启用 → 触发个人信号 → 一键下单
// Custom strategies: pick conditions, check data coverage, backtest, enable, get
// personal signals on trigger, one-click order
export const strategyApi = {
  // 六条新手预设的逻辑与条件列表，不含品种周期（用户自己选）。
  // The six beginner presets' logic and condition lists, without symbol/interval
  // (the user picks those).
  templates: () => request<{ presets: StrategyPresets }>('/strategies/templates'),
  // 指标与用法目录：参数规格、取值范围、镜像关系。指标选择器与参数表单完全由它
  // 驱动，前端不带副本——两边各存一份的话，加一个用法就得改两处。
  // The indicator/usage catalogue: param specs, ranges and mirrors. It drives the
  // indicator picker and param forms entirely; the frontend keeps no copy, since
  // two copies mean adding a usage takes two edits.
  usages: () => request<UsageCatalog>('/strategies/usages'),
  // maxStrategies: per-user cap; absent on a backend older than 2026-12-21
  list: () => request<{ strategies: UserStrategy[]; maxStrategies?: number }>('/strategies'),
  // 不传参即查"当前有报价的全部品种 × 六档周期"。回测之前调用，用来显示实际
  // 可用范围并把未接入品种置灰。
  // With no arguments this covers every currently quoted symbol across all six
  // intervals. Called before a backtest to show the actual available range and
  // grey out unfed symbols.
  coverage: (symbols?: string[], intervals?: string[]) => {
    const qs = new URLSearchParams()
    if (symbols?.length) qs.set('symbols', symbols.join(','))
    if (intervals?.length) qs.set('intervals', intervals.join(','))
    const suffix = qs.toString()
    return request<StrategyCoverageResponse>(`/strategies/coverage${suffix ? `?${suffix}` : ''}`)
  },
  // 策略编辑器的候选品种。与 coverage() 分开是因为首屏只要名单：coverage 不传参
  // 会对每个 (品种, 周期) 组合各算一行，代价随历史累积增长，而它返回的统计字段
  // 首屏一个都不读。
  // Candidate symbols for the strategy editor. Separate from coverage() because
  // the first paint only needs names: an argument-less coverage computes a row
  // per (symbol, interval) pair, growing as history accrues, and the first paint
  // reads none of the statistics it returns.
  symbolsWithHistory: () =>
    request<{ symbols: string[]; activeSymbols: string[] }>('/strategies/symbols'),
  // rules 与 template 二选一：给了 rules 就按它建，只给 template 则后端填该预设的
  // 条件。rules 里的 symbol / interval 必须与顶层的一致，否则 400。
  // Either rules or template: with rules it's built from them, with only a
  // template the backend fills in that preset's conditions. The symbol/interval
  // inside rules must equal the top-level ones or it's a 400.
  create: (payload: {
    template?: StrategyTemplateKey | null
    name?: string | null
    rules?: ConditionPayload
    symbol: string
    interval: string
    stopLossMethod: StopLossMethod
    stopLossValue: number
    takeProfitMethod: TakeProfitMethod
    takeProfitValue: number
    oneTradeAtATime: boolean
    exitTimeoutBars?: number | null
    sessionFilter?: StrategySessionFilter | null
    dailySignalCap?: number | null
    cooldownMinutes?: number | null
  }) => request<UserStrategy>('/strategies', { method: 'POST', body: JSON.stringify(payload) }),
  update: (
    id: string,
    payload: Partial<{
      name: string | null
      rules: ConditionPayload
      symbol: string
      interval: string
      stopLossMethod: StopLossMethod
      stopLossValue: number
      takeProfitMethod: TakeProfitMethod
      takeProfitValue: number
      oneTradeAtATime: boolean
      exitTimeoutBars: number | null
      sessionFilter: StrategySessionFilter | null
      dailySignalCap: number | null
      cooldownMinutes: number | null
      enabled: boolean
    }>
  ) => request<UserStrategy>(`/strategies/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  remove: (id: string) => request<{ ok: boolean }>(`/strategies/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // 回测的 symbol / interval 与策略本身一致，单独传是因为回测不必先存策略——
  // 草稿状态就能试。
  // The backtest's symbol/interval match the strategy's own; they're passed
  // separately because a backtest doesn't require saving first — a draft can be
  // tried as-is.
  backtest: (payload: {
    template?: StrategyTemplateKey | null
    rules?: ConditionPayload
    symbol: string
    interval: string
    stopLossMethod: StopLossMethod
    stopLossValue: number
    takeProfitMethod: TakeProfitMethod
    takeProfitValue: number
    oneTradeAtATime: boolean
    exitTimeoutBars?: number | null
    days: number
    riskPct: number
    capital: number
    mode: 'compound' | 'flat'
  }) =>
    // 回测是同步返回的重活（后端对并发回测直接回 429），几年 K 线 + 多条件的组合
    // 明显有可能超过全局 30 秒的默认超时，所以单独放宽到 3 分钟。不是取消超时：
    // 真卡死时仍然要有一个终点，否则页面上那个"回测中"永远转下去。
    // A backtest is heavy work returned synchronously (the backend 429s concurrent
    // ones); several years of candles against a multi-condition strategy can
    // plainly outrun the global 30s default, so it gets three minutes of its own.
    // Not unlimited: a genuine hang still needs an end, or the "backtesting"
    // spinner runs forever.
    request<StrategyBacktestResult>('/strategies/backtest', {
      method: 'POST',
      body: JSON.stringify(payload),
      requestTimeoutMs: 180_000,
    }),
  // 回测图的 K 线。必须用这条而不是 chartApi.history：后者读的是内存缓存（最近
  // 500 根），与回测按 days 窗口从 Candle 表取的那一段范围不同，交易标记会大量
  // 落在蜡烛范围之外——这条与回测在后端共用同一个取数函数。
  // Candles for the backtest chart. Must be this and not chartApi.history: that
  // one reads the in-memory cache (newest 500 bars), a different range than the
  // `days` window the backtest pulls from the Candle table, leaving most trade
  // markers outside the charted candles. This shares the backend's single
  // bar-loading function with the backtest itself.
  backtestBars: (symbol: string, interval: string, days: number) =>
    request<{ symbol: string; interval: string; days: number; bars: Candle[] }>(
      `/strategies/backtest/bars?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&days=${days}`
    ),
  // 全部策略的绩效，一次取回。策略列表要的是"每张卡片都有绩效"，逐个按策略
  // 去取会让请求数随策略数线性增长。
  // Every strategy's performance in one call. The list needs a figure on each
  // card, and fetching it per strategy would grow the request count linearly
  // with the number of strategies.
  allPerformance: () =>
    request<{ performance: StrategyPerformance[] }>('/strategies/performance'),
  signals: (limit = 50) => request<{ signals: StrategySignal[] }>(`/strategies/signals?limit=${limit}`),
  clearSignals: () => request<{ ok: boolean }>('/strategies/signals', { method: 'DELETE' }),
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
  // 仪表盘胜率卡的轻量并行端点（设计 §2.4/§7）：独立于 me()，服务端 60 秒
  // 缓存——可以放心跟随现有 45 秒胜率轮询一起拉，不会每次都触发整仓重算。
  // Lightweight, parallel endpoint for the dashboard win-rate card (§2.4/§7):
  // separate from me(), 60s server-side cached — safe to poll alongside the
  // existing 45s win-rate cadence without re-triggering a full recompute.
  winrateSummary: () => request<GamificationWinRateSummary>('/gamification/winrate-summary'),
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

export const luckyApi = {
  state: () => request<LuckyState>('/lucky-wheel'),
  spin: (roundId: string, requestId: string) =>
    request<LuckySpinResult>('/lucky-wheel/spin', { method: 'POST', body: JSON.stringify({ requestId, roundId }) }),
  draws: () => request<{ draws: LuckyDraw[] }>('/lucky-wheel/draws'),
  claimInfo: (id: string, text: string) =>
    request<LuckyDraw>(`/lucky-wheel/draws/${encodeURIComponent(id)}/claim-info`, { method: 'POST', body: JSON.stringify({ text }) }),
  claimTicket: (id: string) =>
    request<{ ticketId: string; draw: LuckyDraw }>(`/lucky-wheel/draws/${encodeURIComponent(id)}/claim-ticket`, { method: 'POST' }),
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

// 看板与页面统计共用的时间范围参数：预设传 range=，自定义传 from=&to=。
// 预设换算在后端（本周从周一起之类的规则要能被 pytest 钉住）。
// Shared range query for the dashboard endpoints; presets resolve server-side.
function statsRangeQs(range: StatsRangeQuery): string {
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
  econRegenerate: (groupKey: string) =>
    request<EconGroup>('/admin/econ/previews/regenerate', { method: 'POST', body: JSON.stringify({ groupKey }) }),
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

// 社区多空情绪：读后端缓存（数据源见后端 sentiment_store.py 说明）
// Community sentiment: reads the backend's cache (data source documented in
// the backend's sentiment_store.py)
// 财经日历的用户端只读接口（设置、同步、生成预案在 adminApi.econ*）
// Read-only calendar for signed-in users (settings, sync and generation live under adminApi.econ*)
export const econApi = {
  calendar: (start: string, days: number, minImportance: number) =>
    request<{ public: boolean; start: string; days: number; items: EconGroup[] }>(
      `/econ/calendar?${new URLSearchParams({ start, days: String(days), minImportance: String(minImportance) })}`,
    ),
}

// 基本面分析（2026-12-10 起；2.0 起对所有登录用户开放，后台不再有「对外开放」开关），见后端 routers/fundamentals.py。
// Fundamentals: open to every signed-in user from 2.0 (no admin publish switch any more); see backend routers/fundamentals.py.
export const fundamentalsApi = {
  get: () => request<FundamentalsData>('/fundamentals'),
  history: (days = 60) => request<{ days: Record<string, Record<string, [number | null, FundBias]>> }>(`/fundamentals/history?days=${days}`),
  refresh: () => request<FundamentalsData>('/admin/fundamentals/refresh', { method: 'POST' }),
}

export const sentimentApi = {
  get: () =>
    request<{ sentiment: Record<string, SentimentRatio>; updatedAt: number | null; stale: boolean }>(
      '/sentiment'
    ),
}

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

// 推送订阅 / Push subscriptions
export const pushApi = {
  getVapidKey: () => request<{ publicKey: string }>('/notifications/push/vapid-public-key'),
  // previouslyReported：这个 endpoint 本设备以前报过。后端发现行已被派发清掉（死订阅）就回
  // stale: true、不插回去，前端据此换一条新订阅（见 utils/push.ts 的 REPORTED_KEY）。
  // previouslyReported: this device reported the endpoint before; a pruned (dead) row comes
  // back as stale: true instead of being re-inserted (see REPORTED_KEY in utils/push.ts).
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

// 代理页（/agent）：链接列表 + 某条链接的注册用户名单（分页）；写操作只有调整客户会员
// 与设置自己链接的开户链接。不是代理的人拿到空列表；不属于自己的链接一律 404。
// Agent view (/agent): my links + one link's paginated signup list; the only writes are
// client membership changes and my link's open-account URL.
// Non-agents get an empty list; links that aren't mine answer 404.
export const agentApi = {
  links: () => request<{ links: AgentLink[] }>('/agent/links'),
  linkUsers: (id: string, params: { limit?: number; offset?: number; q?: string } = {}) => {
    const qs = new URLSearchParams()
    if (params.limit) qs.set('limit', String(params.limit))
    if (params.offset) qs.set('offset', String(params.offset))
    if (params.q) qs.set('q', params.q)
    const q = qs.toString()
    return request<AgentLinkUsers>(`/agent/links/${encodeURIComponent(id)}/users${q ? `?${q}` : ''}`)
  },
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
  settings: () => request<SupportSettings>('/admin/support/settings'),
  saveSettings: (patch: Partial<SupportSettings>) =>
    request<SupportSettings>('/admin/support/settings', { method: 'PUT', body: JSON.stringify(patch) }),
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

// 手动策略（2026-12-21）：用户给自己的手动打法起名字，下单时贴在单子上，交易报告按策略看成绩。只是标签，不出信号。
// Manual strategies: names for the user's own manual setups, tagged onto trades so the report can split by them.
export const manualStrategyApi = {
  list: () => request<ManualStrategyList>('/manual-strategies'),
  create: (p: { name: string; color: string; rules?: string | null }) =>
    request<ManualStrategy>('/manual-strategies', { method: 'POST', body: JSON.stringify(p) }),
  update: (id: string, p: { name?: string; color?: string; rules?: string; archived?: boolean }) =>
    request<ManualStrategy>(`/manual-strategies/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(p) }),
  remove: (id: string) => request<{ ok: boolean; untagged: number }>(`/manual-strategies/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // 持仓 / 已平仓的一笔：贴、换、取消（strategyId 为 null）/ tag, retag or untag one position
  tag: (mt5Login: string, ticket: number, strategyId: string | null) =>
    request<{ ok: boolean }>('/manual-strategies/tags', { method: 'PUT', body: JSON.stringify({ mt5Login, ticket, strategyId }) }),
  // 刚下的单还没单号，按 clientOrderId 记下 / a just-placed order, by clientOrderId
  tagOrder: (clientOrderId: string, strategyId: string) =>
    request<{ ok: boolean }>('/manual-strategies/tags/order', { method: 'PUT', body: JSON.stringify({ clientOrderId, strategyId }) }),
}
