// 登录令牌，和所有接口共用的请求函数：超时、重试、限流和停用提示 / the sign-in token and the shared request: timeouts, retries, rate-limit and disabled-account handling
import { readStorage, writeStorage, removeStorage } from '../../utils/safeStorage'
import { API_BASE, API_CANDIDATES, reportApiFailure, noteApiAlive } from '../apiBase'
import { takePrefetched } from '../prefetch'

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

export async function request<T>(path: string, options: ApiRequestInit = {}): Promise<T> {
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
export async function requestBlob(path: string, requestTimeoutMs = DEFAULT_TIMEOUT_MS): Promise<Blob> {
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
export const TRADE_TIMEOUT_MS = 160_000
