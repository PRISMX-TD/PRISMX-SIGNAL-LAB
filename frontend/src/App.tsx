import { Suspense, useCallback, useEffect, useState, type ComponentType, type ReactNode } from 'react'
import { lazyRetry } from './utils/lazyRetry'
import { loadPageCss } from './styles/cssGroups'
import { onIdle, shouldSkipPrefetch } from './utils/idle'
import { bootstrapApi, getToken } from './api/client'
import { ensureMoreLocale, ensureStaffLocale, i18nReady, storedLang, syncLanguage } from './i18n'
import { isHomeRoot, langFromPath, pageFromPath, type PageId } from './seo/meta'
import {
  decidedHomeMode, demoteToLanding, markHomeView, releaseHomeHold, resolveHomeMode, type HomeMode,
} from './guest/homeMode'
import { browserLangs, isPublicCompPath, pickPublicLang } from './utils/publicLang'
import { Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom'
import { BRIDGE_OPEN } from './api/bridgeDownload'
import { NavPendingBar, NavPendingRouter } from './components/shell/NavPendingRouter'
import { isOpenWhenLoggedOut, loggedOutRedirect } from './utils/loggedOutRedirect'
import { UPGRADE_CONTACT } from './utils/upgradeContact'
import { adminTargetForDesk } from './components/admin/console/sections'
import { AuthProvider, useAuth } from './store/auth'
import { PrefsProvider } from './store/prefs'
import { FestivalProvider, FESTIVAL_DEMO } from './festival/FestivalProvider'
import PwaBackGuard from './components/shell/PwaBackGuard'
import ErrorBoundary from './components/shell/ErrorBoundary'
import MetaPixel from './components/tracking/MetaPixel'
import RefCapture from './components/tracking/RefCapture'
import CompIntentCapture from './components/tracking/CompIntentCapture'
import AccountDisabledGate from './components/notices/AccountDisabledGate'
import PublicShell from './seo/PublicShell'
// 「成长」外壳不走 lazy：几十行的壳，三条路由共用，拆 chunk 只多一次往返。
// The Growth shell is not lazy: a few dozen lines shared by three routes —
// a separate chunk would only add a round trip.
import GrowthHub from './pages/GrowthHub'

// 路由级代码分割：首屏只加载当前页面的代码，其余按需加载（如图表页）。
// 用 lazyRetry 而不是裸 lazy：chunk 拉失败先重试、再整页重载一次，最后才弹卡。
// 大陆拉 Vercel 的 chunk 一次失败就弹「重新加载」卡，而用户点重载多半能成——
// 程序自己先试。见 utils/lazyRetry.ts。
// lazyRetry, not bare lazy: retry, then one reload, then the error card.
// Route-level code splitting: only the current page's code loads up front;
// heavy pages (e.g. the charts page) load on demand.
// 节日预览面板只在演示构建里加载。/ The festival preview panel only loads in demo builds.
const FestivalDemoPanel = FESTIVAL_DEMO ? lazyRetry(() => import('./festival/demo/DemoPanel'), 'FestivalDemoPanel') : null
// 可预加载的懒页面：用法与 lazyRetry 相同，多一个 preload()。
// 为什么不直接 lazyRetry：React.lazy 第一次渲染**必然** suspend 一次——哪怕 chunk
// 早已下载完，工厂返回的 Promise 也要等一个 microtask 才 resolve，而这一次 suspend
// 足以让 Suspense 把 createRoot 接管的预渲染 HTML 清成空白占位（公开页闪白的根源）。
// preload() 完成后，新挂载的实例直接渲染真组件，不经过 lazy，不 suspend。
// 每个挂载实例在首次渲染时就选定走哪条路（useState 初值），之后不再切换：否则
// 预取在页面已经经由 lazy 挂上之后才完成，下一次重渲染时元素类型从 Lazy 变成真组件，
// React 会把整页卸载重挂，状态全丢、请求全部重发。
// preload() 自身不重试、失败静默——真正渲染时 lazyRetry 那条路照旧负责重试与重载。
// A lazy page with a preload(). React.lazy always suspends on its first render,
// even for an already-downloaded chunk (the factory promise resolves a microtask
// later), and that one suspension is enough for Suspense to wipe the prerendered
// HTML that createRoot took over. Once preload() has finished, newly mounted
// instances render the real component directly. Each instance picks its path on
// first render and keeps it — switching Lazy → real component later would remount
// the page and lose its state. preload() neither retries nor throws to callers
// that ignore it; the lazyRetry path still owns retries when actually rendering.
type Preloadable<P> = ComponentType<P> & { preload: () => Promise<void> }
// 语言包「核心 + 按需」（见 i18n/index.ts）：默认每个页面都在 chunk 旁一起等按需语言包，
// 保证渲染时没有裸 key；只有确认只用核心键的页面（Layout、落地/登录/法务/FAQ）才写
// { core: true } 跳过。i18n.test.ts 会按这里的标记核对每个页面用到的键。
// Locale core + on-demand split (see i18n/index.ts): by default every page waits for the
// on-demand locale bundle next to its chunk, so there are no raw keys at render; only pages
// that use core keys alone (Layout, landing / login / legal / FAQ) pass { core: true }.
// i18n.test.ts checks each page's keys against these flags.
function lazyPage<P extends object>(
  importer: () => Promise<{ default: ComponentType<P> }>,
  name: string,
  opts?: { core?: boolean; staff?: boolean },
): Preloadable<P> {
  // { staff: true }：管理后台 / 客服台，另外再等员工语言包（i18n/staff/*.json）。
  // { staff: true }: admin console / support desk, which also wait for the staff locale bundle.
  // 页面专用的那部分全站 CSS 与 chunk 并行拉，都到了才渲染（见 styles/cssGroups.ts）。name 要和 import 的页面一致，
  // 构建时按它对页面（scripts/css-split）。
  // The page's share of the global CSS loads alongside the chunk; render waits for both (styles/cssGroups.ts).
  // name identifies the page to the build (scripts/css-split).
  const factory = () =>
    Promise.all([importer(), loadPageCss(name), opts?.core ? undefined : opts?.staff ? ensureStaffLocale() : ensureMoreLocale()]).then(([m]) => m)
  const Lazy = lazyRetry(factory, name) as unknown as ComponentType<P>
  let Loaded: ComponentType<P> | null = null
  let pending: Promise<void> | null = null
  const preload = () => {
    if (!pending) {
      pending = factory().then(
        (m) => {
          Loaded = m.default
        },
        (err) => {
          pending = null
          throw err
        },
      )
    }
    return pending
  }
  function Page(props: P) {
    const [Comp] = useState<ComponentType<P>>(() => Loaded ?? Lazy)
    return <Comp {...props} />
  }
  Page.displayName = `LazyPage(${name})`
  return Object.assign(Page, { preload })
}

// 主布局也懒加载：落地页 / 登录页 / 法务页的访客根本用不到它（以及它拉起的 LiveProvider、
// 通知铃铛、用户菜单……），不该让他们为此多下载、多解析一截入口包。加载中的占位就是外层
// Suspense 的 PageFallback，与原来切页时一致。登录后的直达与切页由下面的预取兜着，
// 避免「先等 Layout、再等页面」两段串行。
// The main layout is lazy too: landing / login / legal visitors never use it (nor the
// LiveProvider, bell and user menu it pulls in). While loading, the outer Suspense's
// PageFallback shows, as it always did on page switches. Direct entry and tab switches
// after login are covered by the warm-up/prefetch below, so Layout and the page load
// in parallel rather than one after the other.
const Layout = lazyPage(() => import('./components/Layout'), 'Layout', { core: true })
// 2.0 首页（游客预览关着时的 / 与 /en，以及 /intro）/ 2.0 home for / and /en while the guest preview is off, and /intro
const HomePage = lazyPage(() => import('./pages/HomePage'), 'HomePage', { core: true })
// 游客预览：不是 core——它复用仪表盘卡片，要连同 more 半边的文案一起加载。
// Guest preview: not core — it reuses dashboard cards, so the "more" locale half loads with it.
const GuestPreview = lazyPage(() => import('./guest/GuestPreview'), 'GuestPreview')
const LoginPage = lazyPage(() => import('./pages/LoginPage'), 'LoginPage', { core: true })
const ResetPasswordPage = lazyPage(() => import('./pages/ResetPasswordPage'), 'ResetPasswordPage', { core: true })
const VerifyEmailPage = lazyPage(() => import('./pages/VerifyEmailPage'), 'VerifyEmailPage', { core: true })
const SignalsPage = lazyPage(() => import('./pages/SignalsPage'), 'SignalsPage')
const DashboardPage = lazyPage(() => import('./pages/DashboardPage'), 'DashboardPage')
const ChartsPage = lazyPage(() => import('./pages/ChartsPage'), 'ChartsPage')
const BindPage = lazyPage(() => import('./pages/BindPage'), 'BindPage')
const BridgePage = lazyPage(() => import('./pages/BridgePage'), 'BridgePage')
const OrdersPage = lazyPage(() => import('./pages/OrdersPage'), 'OrdersPage')
const DownloadPage = lazyPage(() => import('./pages/DownloadPage'), 'DownloadPage')
const AccountPage = lazyPage(() => import('./pages/AccountPage'), 'AccountPage')
const AdminPage = lazyPage(() => import('./pages/AdminPage'), 'AdminPage', { staff: true })
// 客服台（设计 2026-10-17）/ support desk
const SupportDeskPage = lazyPage(() => import('./components/support/SupportDeskPage'), 'SupportDeskPage', { staff: true })
const SimulatorPage = lazyPage(() => import('./pages/SimulatorPage'), 'SimulatorPage')
const StrategiesPage = lazyPage(() => import('./pages/StrategiesPage'), 'StrategiesPage')
const AchievementsPage = lazyPage(() => import('./pages/AchievementsPage'), 'AchievementsPage')
const LeaderboardPage = lazyPage(() => import('./pages/LeaderboardPage'), 'LeaderboardPage')
const CompetitionsPage = lazyPage(() => import('./pages/CompetitionsPage'), 'CompetitionsPage')
const LuckyPage = lazyPage(() => import('./pages/LuckyPage'), 'LuckyPage')
const LuckyPrizesPage = lazyPage(() => import('./pages/LuckyPrizesPage'), 'LuckyPrizesPage')
const PersonaPage = lazyPage(() => import('./pages/PersonaPage'), 'PersonaPage')
const ProfilePage = lazyPage(() => import('./pages/ProfilePage'), 'ProfilePage')
const LegalPage = lazyPage(() => import('./pages/LegalPage'), 'LegalPage', { core: true })
const FaqPage = lazyPage(() => import('./pages/FaqPage'), 'FaqPage', { core: true })
const AppDownloadPage = lazyPage(() => import('./pages/AppDownloadPage'), 'AppDownloadPage')
const SupportPage = lazyPage(() => import('./pages/SupportPage'), 'SupportPage')
const StrategyGuidePage = lazyPage(() => import('./pages/StrategyGuidePage'), 'StrategyGuidePage')
const AnnouncementsPage = lazyPage(() => import('./pages/AnnouncementsPage'), 'AnnouncementsPage')
const CalendarPage = lazyPage(() => import('./pages/CalendarPage'), 'CalendarPage')
// 经济数据面（2026-12-10）：正式推出前只给管理员（页面按 fundamentalsVisible 自己挡）/ admin-only until launch
const FundamentalsPage = lazyPage(() => import('./pages/FundamentalsPage'), 'FundamentalsPage')
const AnnouncementPage = lazyPage(() => import('./pages/AnnouncementPage'), 'AnnouncementPage')
const CompleteProfilePage = lazyPage(() => import('./pages/CompleteProfilePage'), 'CompleteProfilePage')
const AgentPage = lazyPage(() => import('./pages/AgentPage'), 'AgentPage')
// 公开比赛页：按需包页面（不写 core）。理由见 docs 计划 Part E / E7：它复用的 competition.*、
// leaderboard.* 键都在 *.more.json，标 core 会把它们全塞进入口包；/c 没有预渲染，晚到的按需包
// 不会清空任何内容，lazyPage 也是与页面 chunk 并行拉取。
// Public competition page: an on-demand page (no core flag) — the competition.* / leaderboard.*
// keys it reuses live in *.more.json; /c isn't prerendered and lazyPage fetches the bundle in
// parallel with the chunk.
const PublicCompetitionPage = lazyPage(() => import('./pages/PublicCompetitionPage'), 'PublicCompetitionPage')

// ── 启动预加载与登录后预取 / boot preload and post-login prefetch ──
type HasPreload = { preload: () => Promise<void> }

// 预渲染过的公开页 → 页面组件。main.tsx 在首次 render 前 await 对应的 preload：
// 见 lazyPage 头注，这是预渲染内容不被 Suspense 清空的前提。
// Prerendered public pages → their components; main.tsx awaits the matching
// preload before the first render (see lazyPage) so Suspense can't blank them.
const PUBLIC_PAGE_COMPONENTS: Record<PageId, HasPreload> = {
  home: HomePage,
  terms: LegalPage,
  privacy: LegalPage,
  risk: LegalPage,
  faq: FaqPage,
}

// 登录后直达时顺手并行拉的页面（精确路径）。/ Pages warmed on direct entry (exact paths).
// 已登录也会停留、但不在 Layout 里的路由（见下方路由表）。/ Routes outside Layout a signed-in user can sit on.
const OUTSIDE_LAYOUT = new Set(['/login', '/forgot-password', '/reset-password', '/verify-email', '/complete-profile'])

const APP_ROUTE_PAGES: Record<string, HasPreload> = {
  '/dashboard': DashboardPage,
  '/app': SignalsPage,
  '/charts': ChartsPage,
  '/orders': OrdersPage,
  '/bind': BindPage,
  '/account': AccountPage,
  '/strategies': StrategiesPage,
  '/upgrade': SupportPage,
  '/download': DownloadPage,
  '/app-download': AppDownloadPage,
  '/support': SupportPage,
  '/announcements': AnnouncementsPage,
  '/calendar': CalendarPage,
  '/fundamentals': FundamentalsPage,
}

// 登录后空闲时预取：外壳 + 底栏四个常用 Tab。/ Prefetched on idle after login: shell + main tabs.
const PREFETCH_AFTER_LOGIN: HasPreload[] = [Layout, DashboardPage, SignalsPage, ChartsPage, OrdersPage]

// 「其他」面板里各入口对应的页面（键是面板里的路径，见 Layout.tsx 的 moreItems）。面板一
// 打开就预取当前用户看得见的那几项，手指落到某一格时 chunk 多半已经到了。客服台、管理
// 控制台不在表里：只有员工用、包又最大，不值得为每个打开面板的人预取。
// Pages behind the More sheet's entries, keyed by the sheet's paths (see moreItems in
// Layout.tsx). Opening the sheet prefetches the entries this user can see, so the chunk
// has usually landed by the time a finger reaches a tile. The support desk and admin
// console are left out: staff-only and the largest chunks, not worth prefetching for
// everyone who opens the sheet.
const MORE_SHEET_PAGES: Record<string, HasPreload> = {
  '/bind': BindPage,
  '/account': AccountPage,
  '/app-download': AppDownloadPage,
  '/support': SupportPage,
  '/announcements': AnnouncementsPage,
  '/calendar': CalendarPage,
  '/fundamentals': FundamentalsPage,
  '/strategies': StrategiesPage,
  '/achievements': AchievementsPage,
  '/leaderboard': LeaderboardPage,
  '/competitions': CompetitionsPage,
  '/lucky': LuckyPage,
  '/agent': AgentPage,
}

// 省流量 / 2G 不预取；重复打开面板不会重复下载（preload 自己记着进行中的 Promise）。
// Skipped on Save-Data / 2G; reopening the sheet never refetches (preload keeps its promise).
function prefetchMoreSheet(paths: string[]) {
  if (shouldSkipPrefetch()) return
  for (const p of paths) void MORE_SHEET_PAGES[p]?.preload().catch(() => {})
}

/**
 * 首次 render 之前调用（main.tsx）。公开页返回「该页 chunk 已就绪」的 Promise，调用方
 * 应当 await；其余情况立即 resolve，只在后台并行预热 Layout 与目标页 chunk——app.html
 * 的 root 本来就是空的，没有预渲染内容要保护，犯不着为此推迟首帧。
 * 失败一律吞掉：preload 拉不到时照常 render，lazyRetry 那条路负责重试。
 * Called before the first render (main.tsx). For public pages the returned promise
 * means "this page's chunk is ready" and should be awaited; otherwise it resolves at
 * once and only warms Layout + the target page in the background. Failures are
 * swallowed — rendering proceeds and lazyRetry handles retries.
 */
export function bootPreload(pathname: string): Promise<void> {
  const authed = !!getToken()
  const pub = pageFromPath(pathname)
  // 公开比赛页（/c、/c/:id）：没有预渲染内容要保护。未登录：并行预热页面 chunk + 按需语言包，
  // 只等语言切到 ?lang= / 浏览器语言（否则 en/ja/… 访客首帧会先闪中文）。已登录：页面会立刻
  // 跳去 /competitions，预热站内外壳与比赛页。
  // Public competition page: nothing prerendered to protect. Logged out: warm the chunk +
  // on-demand locale in parallel and wait only for the language switch (else the first
  // frame flashes Chinese). Logged in: it redirects to /competitions, so warm those.
  if (isPublicCompPath(pathname)) {
    if (authed) {
      void Layout.preload().catch(() => {})
      void CompetitionsPage.preload().catch(() => {})
      return Promise.resolve()
    }
    void PublicCompetitionPage.preload().catch(() => {})
    const lang = pickPublicLang(typeof window !== 'undefined' ? window.location.search : '', browserLangs())
    return i18nReady.then(() => syncLanguage(lang)).catch(() => {})
  }
  // 未登录打开首页（/、/en）：先判定首页模式（有本地缓存立即出结果），再只等那一页的 chunk。
  // 落地页模式立刻放开 index.html 那层遮挡，让预渲染内容马上露出来。
  // Logged out on the home root: decide the home mode first (instant with a cached answer),
  // then wait only for that page's chunk. In landing mode lift index.html's hold right away so
  // the prerendered content shows at once.
  if (!authed && isHomeRoot(pathname)) {
    return resolveHomeMode()
      .then((m) => {
        if (m === 'landing') releaseHomeHold()
        return m === 'preview' ? GuestPreview.preload() : HomePage.preload()
      })
      .catch(() => {})
  }
  // 已登录用户打开首页只是个跳板（Home 立刻重定向 /dashboard），不必等落地页。
  // For a signed-in user the home page is only a redirect to /dashboard.
  if (pub && !(pub.page.id === 'home' && authed)) {
    // /intro 也算 home，12-21 起同样是 2.0 首页 / /intro also counts as home and shows the 2.0 home page too
    const comp = PUBLIC_PAGE_COMPONENTS[pub.page.id]
    return comp.preload().catch(() => {})
  }
  if (authed) {
    const target = pub ? '/dashboard' : pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
    // 首屏数据现在就发，与外壳 chunk 的下载并行：以前要等 Layout 下载、渲染到 LiveProvider
    // 才发出（体验报告 M6）。LiveProvider 里同一个 firstLoad 会复用这一次（按 token 记住）。
    // Start the first-screen data now, alongside the shell chunk download; it used to wait
    // for Layout to load and render LiveProvider (QA report M6). LiveProvider's firstLoad
    // reuses this one (remembered per token).
    // 登录流程里那几页（验证邮箱、补资料、改密码）不套 Layout，用不上它，不发。
    // The sign-in flow pages (verify email, complete profile, password reset) sit outside
    // Layout and never use it.
    if (!OUTSIDE_LAYOUT.has(target)) void bootstrapApi.firstLoad().catch(() => {})
    void Layout.preload().catch(() => {})
    void APP_ROUTE_PAGES[target]?.preload().catch(() => {})
  } else if (pathname === '/login') {
    void LoginPage.preload().catch(() => {})
  }
  return Promise.resolve()
}

// 登录态成立后，在浏览器空闲时逐个预取常用页面 chunk：一个接一个，每个之间再等一次空闲，
// 不和当前页面的请求、渲染抢带宽与主线程。省流量模式 / 2G 下不预取。
// 复用 lazyPage 的 preload（即 App 里各页面同一个 import 函数），模块图天然去重。
// Once signed in, prefetch the common page chunks one at a time on idle, never
// competing with the current page. Skipped on Save-Data / 2G. Reuses each page's own
// import function via preload(), so the module graph dedupes naturally.
function IdlePrefetch() {
  const { isAuthed } = useAuth()
  useEffect(() => {
    if (!isAuthed || shouldSkipPrefetch()) return
    let cancelIdle: (() => void) | null = null
    let stopped = false
    let i = 0
    const next = () => {
      if (stopped || i >= PREFETCH_AFTER_LOGIN.length) return
      cancelIdle = onIdle(() => {
        const item = PREFETCH_AFTER_LOGIN[i++]
        item.preload().catch(() => {}).then(next)
      }, 3000)
    }
    next()
    return () => {
      stopped = true
      cancelIdle?.()
    }
  }, [isAuthed])
  return null
}

// 给安卓 App 启动页用的「首屏已渲染」信号（APP Pack 里监听这个事件收起启动画面）。
// 事件名与全局标记名是跨项目约定，不要改。两帧 rAF：等这一次提交真正画到屏幕上；
// 1 秒定时器兜底——WebView 不可见时 rAF 不跑，信号不能因此永远不发。
// "First screen rendered" signal for the Android app's launch (APP Pack listens for it
// to dismiss the splash). The event and flag names are a cross-project contract — do
// not rename. Two rAFs so the commit has actually been painted; a 1s timer as backup
// because rAF does not run while the WebView is hidden.
function announceMounted() {
  const w = window as Window & { __PRISMX_MOUNTED__?: boolean }
  let fired = false
  const fire = () => {
    if (fired || w.__PRISMX_MOUNTED__) return
    fired = true
    w.__PRISMX_MOUNTED__ = true
    window.dispatchEvent(new Event('prismx:app-mounted'))
  }
  requestAnimationFrame(() => requestAnimationFrame(fire))
  window.setTimeout(fire, 1000)
}

function Protected({ children }: { children: ReactNode }) {
  const { isAuthed, user } = useAuth()
  const { pathname, search } = useLocation()
  // 站内比赛页地址被转发给未登录的人时，送去公开比赛页而不是登录页（见 loggedOutRedirect）。
  // A shared in-app competition URL opens the public page for logged-out visitors.
  // 公告详情未登录也原地打开：不套 Layout（LiveProvider 未登录连不上），直接渲染子路由，
  // 页面自己换成公开外壳（见 isOpenWhenLoggedOut、AnnouncementPage）。
  // Announcement detail opens in place when logged out: skip Layout (its LiveProvider can't
  // connect without a session) and render the child route; the page brings its own frame.
  if (!isAuthed && isOpenWhenLoggedOut(pathname)) return <Outlet />
  if (!isAuthed) return <Navigate to={loggedOutRedirect(pathname, search)} replace />
  // 还欠手机号或昵称的账号一律先去补全（手机号目前只有 Google 注册的新用户会
  // 命中；昵称是全员必填，存量用户没设过的也会被拦一次）。放在这一层而不是各
  // 页面自己判断：漏一个页面就等于开了个后门，而这里是所有登录后页面的唯一入口。
  // Accounts still owing a phone or a nickname are routed to the completion page
  // first (phone only bites Google-created accounts; the nickname is required of
  // everyone, including existing users who never set one). Gated here rather than
  // per-page: this is the single entry point to every logged-in page, so nothing
  // can slip past it.
  if (user?.needsPhone || user?.needsNickname) return <Navigate to="/complete-profile" replace />
  return <>{children}</>
}

// 管理员专属路由：登录态之外还要求 role === 'admin'，否则送回仪表盘。
// 真正的权限边界在后端每个 /admin/* 接口上；这里只是不让非管理员看到入口。
// Admin-only route: on top of being logged in, requires role === 'admin',
// otherwise redirect to the dashboard. The real boundary is enforced by the
// backend on every /admin/* endpoint; this just hides the entry point.
function AdminOnly({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  return user?.role === 'admin' ? <>{children}</> : <Navigate to="/dashboard" replace />
}

// 客服后台路由：只给客服（2026-10-17 起管理员不用客服后台，跟进进度与工单都在管理控制台里看）。
// 管理员误进来（旧书签 / 旧通知）换到控制台里对应的分区，见 adminTargetForDesk。同 AdminOnly，
// 真正的边界在后端 require_staff。
// Support-console route: agents only (since 2026-10-17 admins follow progress and tickets in the
// admin console). An admin who lands here (old bookmark / notification) goes to the matching console
// section, see adminTargetForDesk. As with AdminOnly, the real boundary is the backend's require_staff.
function SupportOnly({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  const location = useLocation()
  if (user?.role === 'support') return <>{children}</>
  if (user?.role === 'admin') return <Navigate to={adminTargetForDesk(location.pathname, location.search)} replace />
  return <Navigate to="/dashboard" replace />
}

// 代理专属路由：要求 /auth/me 下发的 isAgent（至少持有一条被指派的邀请链接）。
// 与 AdminOnly 同款：真正的边界在后端（/agent/* 按链接归属校验），这里只藏入口。
// 不看 role——代理不是角色，普通用户权益不变。
// Agent-only route: requires the isAgent flag from /auth/me (holds at least one
// assigned invite link). Same shape as AdminOnly: the real boundary is the
// backend's per-link ownership check; this only hides the entry. Not role-based.
function AgentOnly({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  return user?.isAgent ? <>{children}</> : <Navigate to="/dashboard" replace />
}

// 已登录 → 仪表盘。未登录访客的首页由后台「游客预览」开关决定：开 = 带锁的仪表盘，关 = 落地页（落地页另有
// /intro 这个固定地址）。模式通常在 bootPreload 里就已判定好，这里直接拿；站内跳回首页时
// 若还没判定，先渲染空，判定后再出页面（见 guest/homeMode.ts）。
// Signed in → dashboard. A logged-out visitor's home follows the admin guest-preview switch: on = the locked
// dashboard, off = the landing page (also always at /intro). bootPreload has usually decided
// already; on an in-app navigation back home before that, render nothing until it has.
// /persona 是旧地址，报告在「交易」页的页签里。带 ?annual=年份（年度报告出炉的通知链接）时把年份一起带过去。
// /persona is the legacy address of the Orders page's report tab; ?annual=YYYY (the annual-report
// notification link) travels along in the router state.
function PersonaRedirect() {
  const year = Number(new URLSearchParams(useLocation().search).get('annual'))
  const annual = Number.isInteger(year) && year >= 2020 && year <= 2100 ? year : undefined
  return <Navigate to="/orders" replace state={{ tab: 'persona', annual }} />
}

function Home() {
  const { isAuthed } = useAuth()
  const [mode, setMode] = useState<HomeMode | null>(decidedHomeMode)
  useEffect(() => {
    if (isAuthed || mode) return
    let alive = true
    void resolveHomeMode().then((m) => { if (alive) setMode(m) })
    return () => { alive = false }
  }, [isAuthed, mode])
  useEffect(() => {
    // 游客预览自己会在挂载后放开 / the guest preview lifts the hold itself once mounted
    if (isAuthed || mode === 'landing') releaseHomeHold()
    if (!isAuthed && mode === 'landing') markHomeView('landing')
  }, [isAuthed, mode])
  const fallBack = useCallback(() => { demoteToLanding(); setMode('landing') }, [])
  if (isAuthed) return <Navigate to="/dashboard" replace />
  if (!mode) return null
  return mode === 'preview' ? <GuestPreview onUnavailable={fallBack} /> : <HomePage />
}

// 懒加载页面切换时的占位（样式与页面 loading 一致）/ suspense fallback
function PageFallback() {
  const [show, setShow] = useState(false)
  useEffect(() => {
    // 延迟 200ms 出现：快速加载时不闪烁，慢速时给反馈
    // Delay 200ms: no flicker on fast loads, feedback on slow ones
    const t = setTimeout(() => setShow(true), 200)
    return () => clearTimeout(t)
  }, [])
  return (
    <div className="flex min-h-[50vh] items-center justify-center">
      {show && (
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-prism-600/30 border-t-prism-500" />
      )}
    </div>
  )
}

// 把当前路径喂给 ErrorBoundary 当重置信号：从崩掉的页面导航走即自动恢复。
// 必须在 BrowserRouter 内部才能用 useLocation，所以单独包一层。
// Feeds the current path to ErrorBoundary as its reset signal, so navigating
// away from a broken page recovers automatically. Needs to sit inside
// BrowserRouter to use useLocation, hence the extra component.
function RouteErrorBoundary({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  return <ErrorBoundary resetKey={pathname}>{children}</ErrorBoundary>
}

// 公开页的语言由 URL 决定（/ 中文、/en 英文），只改界面不写偏好；离开公开页进入
// 应用页面时要换回用户自己选的语言。此前没有这一步：iOS PWA 若从落地页 URL 启动、
// 或登录态过期绕经首页再登录，界面会停在 URL 那门语言，直到（也许永远不会）有云端
// 偏好把它改回来。
// Public pages are URL-driven (/ Chinese, /en English) and only switch the UI without
// saving a preference; entering the app from one must restore the user's own choice.
// Nothing did: an iOS PWA launched at a landing URL, or an expired session detouring
// via the home page, stayed in the URL's language until cloud prefs (if any) changed it.
// 公开比赛页的语言由 ?lang= / 浏览器决定（页面自己同步），这里不能用存储的语言覆盖它。
// The public competition page picks its own language (?lang= / browser); don't override it with the stored one.
function LangRouteSync() {
  const { pathname } = useLocation()
  useEffect(() => {
    if (langFromPath(pathname) !== null || isPublicCompPath(pathname)) return
    const lang = storedLang()
    if (lang) syncLanguage(lang)
  }, [pathname])
  return null
}

export default function App() {
  // 根组件的首次提交 = React 首屏已渲染（子树可能还挂在 Suspense 占位上，但壳已经在屏幕上了）。
  // The root's first commit = React's first screen (the subtree may still be on a
  // Suspense fallback, but the shell is on screen).
  useEffect(() => {
    announceMounted()
  }, [])
  return (
    <AuthProvider>
      <PrefsProvider>
        <FestivalProvider>
        {/* NavPendingRouter = BrowserRouter（v7_startTransition）+ 顶部切页进度条：切到还没
            下载的懒页面时保留旧页面直到新页面就绪，同时 NavPendingBar 告诉用户「在走」，
            不再像点了没反应。见 components/shell/NavPendingRouter.tsx。
            NavPendingRouter = BrowserRouter (v7_startTransition) plus a top progress bar:
            the old page stays until the new one is ready, and NavPendingBar shows the
            navigation is in flight instead of looking like the tap did nothing. */}
        <NavPendingRouter>
          <NavPendingBar />
          {/* SPA 路由切换时补发 Meta Pixel 的 PageView。必须在 BrowserRouter 内
              （要用 useLocation）、Routes 外（要覆盖全部路由，含 Layout 之外的
              落地页/登录页/法务页）。见 components/tracking/MetaPixel.tsx 的说明。
              Re-sends Meta Pixel PageView on client-side navigation; inside
              BrowserRouter (needs useLocation), outside Routes (must cover every
              route, including the ones outside Layout). */}
          <MetaPixel />
          <LangRouteSync />
          {/* 邀请链接归因：捕获任意入口 URL 的 ?ref= 并打点。挂载位置与 MetaPixel
              同理——必须覆盖全部路由。见 components/tracking/RefCapture.tsx 的说明。
              Invite-link attribution: captures ?ref= on any entry URL. Same
              placement rationale as MetaPixel — must cover every route. */}
          {/* 必须排在 <Routes> 之前：首次访问时 localStorage 还是空的，
              首页、登录页里读 readRef() 的那个 effect 全靠这里的
              storeRef effect 在同一次渲染里先跑完才拿得到值。挪到 Routes
              内部、或包一层更晚才 resolve 的边界，首访落地页的邀请文案会
              悄悄消失，而这恰好是最难在手工测试里发现的情形——测试者的第
              二次浏览都还能正常工作。
              Must precede <Routes>: on a first-ever visit localStorage is
              empty, and the readRef() effects in the home and login pages only
              see a value because this component's storeRef effect flushes
              first in the same render pass. Moving it inside Routes, or
              behind a boundary that resolves later, silently breaks the
              invite copy on first-visit landings only — exactly the case a
              manual second-visit test would miss. */}
          <RefCapture />
          {/* 比赛推广链接 /c/:compId 的报名意图：与 RefCapture 同层、同理（覆盖全部路由、
              排在 Routes 之前）。见 components/tracking/CompIntentCapture.tsx。
              Competition intent from /c/:compId: same placement and rationale as
              RefCapture. See components/tracking/CompIntentCapture.tsx. */}
          <CompIntentCapture />
          {/* 账号被停用时接管整屏。挂在 <Routes> 之外、与 MetaPixel/RefCapture 同层：
              停用是账号级状态，和当前停在哪个路由无关——挂进某条路由就会变成"只有
              那一页会提示"，而他正好可能停在别的页面上。它自己在未停用时返回 null，
              不占任何 DOM。
              Takes the whole screen when the account is disabled. Mounted outside
              <Routes>, alongside MetaPixel/RefCapture: being disabled is an
              account-level state independent of the current route, and hanging it
              off one route would mean only that page ever says so — while the user
              may well be sitting on another. It renders null otherwise, costing no
              DOM. */}
          <AccountDisabledGate />
          <IdlePrefetch />
          <PwaBackGuard>
          <RouteErrorBoundary>
          <Suspense fallback={<PageFallback />}>
          <Routes>
            <Route path="/" element={<PublicShell lang="zh" page="home"><Home /></PublicShell>} />
            <Route path="/en" element={<PublicShell lang="en" page="home"><Home /></PublicShell>} />
            {/* /intro：游客预览开着时「了解更多」去的地方。12-21 起就是 2.0 首页
                /intro: where the guest preview's "Learn more" goes; the 2.0 home page since 12-21 */}
            <Route path="/intro" element={<PublicShell lang="zh" page="home"><HomePage /></PublicShell>} />
            <Route path="/en/intro" element={<PublicShell lang="en" page="home"><HomePage /></PublicShell>} />
            <Route path="/login" element={<LoginPage />} />
            {/* 找回密码：两条路径同一个组件，按 ?token= 切换阶段（见该页顶部说明）。
                必须在 Protected 之外——来这里的人正是登不进去的那批。
                Password reset: one component on both paths, switching on ?token=.
                Outside Protected by necessity — the people who need it are the ones
                who cannot sign in. */}
            <Route path="/forgot-password" element={<ResetPasswordPage />} />
            <Route path="/reset-password" element={<ResetPasswordPage />} />
            {/* 邮箱验证落地页：同样在 Protected 之外——邮件常在没登录的手机上点开。
                Email verification landing: outside Protected too — the mail is
                often opened on a phone that isn't signed in. */}
            <Route path="/verify-email" element={<VerifyEmailPage />} />
            <Route path="/complete-profile" element={<CompleteProfilePage />} />
            {/* 法务文本：必须放在 Protected 之外，公开可访问。
                ① 访客要能在注册前读到条款，否则「注册即视为同意」不成立；
                ② Google OAuth 正式验证要求提供公开可访问的隐私政策 URL，藏在
                   登录墙后面会直接卡住验证；
                ③ 搜索引擎与合规审查方都没有 token。
                也刻意不套 Layout：Layout 会拉起 LiveProvider（WebSocket + 一堆
                轮询），而这三页不需要任何实时数据，未登录时也根本连不上。
                Legal text: deliberately outside Protected and publicly reachable.
                1. visitors must be able to read the terms before registering, or
                   "registering constitutes acceptance" means nothing;
                2. Google OAuth verification requires a publicly accessible
                   privacy-policy URL, and hiding it behind the login wall blocks it;
                3. neither search engines nor compliance reviewers hold a token.
                Also deliberately not wrapped in Layout: that mounts LiveProvider
                (a WebSocket plus several pollers) which these pages never need and
                which cannot connect when logged out anyway. */}
            <Route path="/terms" element={<PublicShell lang="zh" page="terms"><LegalPage doc="terms" /></PublicShell>} />
            <Route path="/privacy" element={<PublicShell lang="zh" page="privacy"><LegalPage doc="privacy" /></PublicShell>} />
            <Route path="/risk" element={<PublicShell lang="zh" page="risk"><LegalPage doc="risk" /></PublicShell>} />
            <Route path="/en/terms" element={<PublicShell lang="en" page="terms"><LegalPage doc="terms" /></PublicShell>} />
            <Route path="/en/privacy" element={<PublicShell lang="en" page="privacy"><LegalPage doc="privacy" /></PublicShell>} />
            <Route path="/en/risk" element={<PublicShell lang="en" page="risk"><LegalPage doc="risk" /></PublicShell>} />
            <Route path="/faq" element={<PublicShell lang="zh" page="faq"><FaqPage /></PublicShell>} />
            <Route path="/en/faq" element={<PublicShell lang="en" page="faq"><FaqPage /></PublicShell>} />
            {/* 公开比赛页（设计 2026-10-08 §4）：Protected 之外，不套 Layout（不需要 LiveProvider）；
                已登录访客由页面自己跳去 /competitions?c=<id>。
                Public competition page: outside Protected and Layout; signed-in visitors are
                redirected by the page itself. */}
            <Route path="/c" element={<PublicCompetitionPage />} />
            <Route path="/c/:compId" element={<PublicCompetitionPage />} />
            <Route
              element={
                <Protected>
                  <Layout onMoreOpen={prefetchMoreSheet} />
                </Protected>
              }
            >
              <Route path="/dashboard" element={<DashboardPage />} />
              <Route path="/app" element={<SignalsPage />} />
              {/* 平台策略详情：/app 的「平台策略」标签点进来的独立页面。做成带
                  参路由而不是标签内展开，是为了让每条策略有自己的地址——可以直接
                  发链接给用户、浏览器后退能回到列表。id 不存在时页面自己给提示，
                  不在路由层挡。
                  Platform strategy detail: the standalone page reached from the
                  "Platform strategies" tab on /app. A parameterized route rather
                  than in-tab expansion gives each write-up its own address, so it
                  can be linked directly and Back returns to the list. An unknown
                  id is handled by the page itself, not gated here. */}
              <Route path="/app/strategy/:id" element={<StrategyGuidePage />} />
              <Route path="/charts" element={<ChartsPage />} />
              <Route path="/bind" element={<BindPage />} />
              <Route path="/bind/bridge" element={BRIDGE_OPEN ? <BridgePage /> : <Navigate to="/bind" replace />} />
              <Route path="/orders" element={<OrdersPage />} />
              {/* 自定义策略：已对全体登录用户开放（2026-07 起）。登录即可进入
                  页面，PRO 专属开关与每用户策略数上限在后端按端点校验（见
                  services/settings_store.get_strategy_settings 与
                  routers/strategies.py 的 _check_access），非 PRO 用户点启用
                  会拿到清楚的 403 提示，不需要在路由层再挡一层。
                  Custom strategies: open to all logged-in users (since
                  2026-07). The PRO-exclusive gate and per-user strategy limit
                  are enforced backend-side per endpoint (see
                  services/settings_store.get_strategy_settings and
                  routers/strategies.py's _check_access) — a non-PRO user gets
                  a clear 403 on enabling, so no extra route-level gate is
                  needed. */}
              <Route path="/strategies" element={<StrategiesPage />} />
              {/* 成就页：路由本身不做可见性门控，仅隐藏导航入口（见
                  Layout.tsx/UserMenu.tsx 的 gamificationVisible 判断）——直接
                  打这个 URL 的内测期普通用户会撞上后端 403，页面自己降级成
                  一条内测提示（见 AchievementsPage 的 forbidden 分支）。
                  Achievements: the route itself carries no visibility gate,
                  only the nav entries are hidden (see Layout.tsx/UserMenu.tsx's
                  gamificationVisible checks) — a regular user hitting this URL
                  directly during the beta window gets a backend 403, which the
                  page degrades into a beta hint on its own (see
                  AchievementsPage's forbidden branch). */}
              {/* 2026-09-07：三页共用 GrowthHub 外壳（一个页头 + 页签），路由不变。
                  Since 2026-09-07 the three pages share the GrowthHub shell
                  (one header + tab strip); the routes themselves are unchanged. */}
              <Route path="/achievements" element={<GrowthHub tab="achievements"><AchievementsPage /></GrowthHub>} />
              {/* 排行榜：路由本身不做可见性门控，理由与上面 /achievements 完全
                  一致——只隐藏导航入口（见 Layout.tsx/UserMenu.tsx 的
                  leaderboardVisible 判断），直接打 URL 撞上后端 403 由页面
                  自己降级成一条内测提示（见 LeaderboardPage 的 forbidden 分支）。
                  Leaderboard: same rationale as /achievements above — the route
                  carries no visibility gate, only the nav entries are hidden
                  (see Layout.tsx/UserMenu.tsx's leaderboardVisible checks); a
                  direct URL hit gets a backend 403, degraded by the page itself
                  (see LeaderboardPage's forbidden branch). */}
              <Route path="/leaderboard" element={<GrowthHub tab="leaderboard"><LeaderboardPage /></GrowthHub>} />
              {/* 比赛：路由本身不做可见性门控，理由与上面 /achievements、
                  /leaderboard 完全一致——只隐藏导航入口（见
                  Layout.tsx/UserMenu.tsx 的 competitionsVisible 判断），直接打
                  URL 撞上后端 403 由页面自己降级成一条内测提示（见
                  CompetitionsPage 的 forbidden 分支）。
                  Competitions: same rationale as /achievements and
                  /leaderboard above — the route carries no visibility gate,
                  only the nav entries are hidden (see Layout.tsx/UserMenu.tsx's
                  competitionsVisible checks); a direct URL hit gets a backend
                  403, degraded by the page itself (see CompetitionsPage's
                  forbidden branch). */}
              <Route path="/competitions" element={<GrowthHub tab="competitions"><CompetitionsPage /></GrowthHub>} />
              {/* 幸运轮盘（rev 45）：同样不做路由门控；开关未开时页面自己显示「暂未开放」。
                  Lucky wheel (rev 45): no route gate either; the page shows "not open" itself. */}
              <Route path="/lucky" element={<GrowthHub tab="lucky"><LuckyPage /></GrowthHub>} />
              <Route path="/lucky/prizes" element={<GrowthHub tab="lucky"><LuckyPrizesPage /></GrowthHub>} />
              {/* 交易报告 + 交易人格（2026-11-22）：是「交易」页的一个页签（OrdersPage 的 persona）。/persona 只是转过去的旧地址。
                  /persona/client 是推荐官看直属客户的报告（邮箱放在路由 state 里，不进网址），页面自己处理 403。
                  Trading report + persona is a tab of the Orders page; /persona just redirects there. /persona/client
                  is an ambassador's view of a direct customer (e-mail in router state, not the URL). */}
              <Route path="/persona" element={<PersonaRedirect />} />
              <Route path="/persona/client" element={<PersonaPage mode="client" />} />
              {/* 公开主页（2026-09-07）：从榜面名字点进来；不套外壳，自带返回。
                  Public profile: reached from board names; no shell, carries its own back link. */}
              <Route path="/u/:publicId" element={<ProfilePage />} />
              {/* 升级页已封存：旧链接、书签转去找客服 / the upgrade page is sealed: old links go to support */}
              <Route path="/upgrade" element={<Navigate to={UPGRADE_CONTACT} replace />} />
              <Route path="/account" element={<AccountPage />} />
              <Route path="/download" element={BRIDGE_OPEN ? <DownloadPage /> : <Navigate to="/bind" replace />} />
              <Route path="/app-download" element={<AppDownloadPage />} />
              <Route path="/support" element={<SupportPage />} />
              <Route path="/announcements" element={<AnnouncementsPage />} />
              {/* 财经日历：2026-11-21 对登录用户开放（只读），设置在管理台 / read-only for users, settings in admin */}
              <Route path="/calendar" element={<CalendarPage />} />
              <Route path="/fundamentals" element={<FundamentalsPage />} />
              <Route path="/announcements/:id" element={<AnnouncementPage />} />
              <Route
                path="/agent"
                element={
                  <AgentOnly>
                    <AgentPage />
                  </AgentOnly>
                }
              />
              <Route
                path="/support-desk/*"
                element={
                  <SupportOnly>
                    <SupportDeskPage />
                  </SupportOnly>
                }
              />
              {/* 管理控制台的分区都在 /admin/ 之下（/admin/users、/admin/logs…），旧的 /admin?tab= 由页面自己换成分区地址。
                  Console sections live under /admin/ (/admin/users, /admin/logs…); the page itself
                  rewrites legacy /admin?tab= links to section URLs. */}
              <Route
                path="/admin/*"
                element={
                  <AdminOnly>
                    <AdminPage />
                  </AdminOnly>
                }
              />
              {/* 历史信号回放：暂时挂在 AdminOnly 下——功能先内部试用，未对
                  普通用户开放。对外开放时把这层包装去掉、并放开后端端点的
                  require_admin 即可（页面本身不依赖任何管理员数据）。
                  Signal replay: behind AdminOnly for now — the feature is in
                  internal trial, not released to regular users. To release it,
                  drop this wrapper and loosen the backend's require_admin (the
                  page itself depends on no admin-only data). */}
              <Route
                path="/simulator"
                element={
                  <AdminOnly>
                    <SimulatorPage />
                  </AdminOnly>
                }
              />
            </Route>
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
          </Suspense>
          </RouteErrorBoundary>
          </PwaBackGuard>
          {FestivalDemoPanel && (
            <Suspense fallback={null}>
              <FestivalDemoPanel />
            </Suspense>
          )}
        </NavPendingRouter>
        </FestivalProvider>
      </PrefsProvider>
    </AuthProvider>
  )
}
