// 主布局：顶部导航 + 内容区 + 移动端底部 Tab 栏
// Main layout: top nav + content + mobile bottom tab bar.
import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { NavLink, Outlet, useNavigate, useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { LiveProvider, useLive } from '../store/live'
import { useAuth } from '../store/auth'
import { pushApi } from '../api/client'
import { getSharedNotifPrefs } from '../utils/notifPrefsShared'
import { ensurePushSubscription, pushSupported, reportSubscription } from '../utils/push'
import { recordDiag } from '../utils/pushDiag'
import Logo from './Logo'
import FestivalGreeting from '../festival/FestivalGreeting'
import { FestivalAmbient, FestivalGarland, FestivalGround, FestivalTopper } from '../festival/FestivalDecor'
import SocialLinks from './SocialLinks'
import PlanExpiryBanner from './PlanExpiryBanner'
import { EmailVerifyBanner } from './EmailVerifyNotice'
import LanguageToggle from './LanguageToggle'
import EAStatusBadge from './EAStatusBadge'
import SignalIndicator from './SignalIndicator'
import NotificationBell from './NotificationBell'
import UserMenu from './UserMenu'
import AuroraBackground from './AuroraBackground'
import ConfirmModal from './ConfirmModal'
import AnnouncementPopup from './AnnouncementPopup'
import LiveRegions from './LiveRegions'
import { useBackToClose } from '../utils/useBackToClose'
import { usePresence, SHEET_EXIT_MS } from '../utils/usePresence'
import { useScrollLock } from '../utils/scrollLock'
import { useSheetDrag } from '../utils/useSheetDrag'
import { useDialogA11y } from '../utils/useDialogA11y'
import { reportPageView } from '../utils/pageTracking'
import { onForeground } from '../utils/appVisibility'
import CompetitionNavBadge from './CompetitionNavBadge'
import { PAGE_OWNED, appTitle, routeTitleKey } from '../utils/routeTitle'

// 桌面主导航项。选中态此前是一条「紫 → 青」的渐变下划线：那条青色是全站唯一
// 出现青的地方，一个孤立的第二品牌色，而两点渐变在 2px 高、几十像素宽的横条上
// 根本看不出来，只是白付一层绘制。
// 现在用光谱线（全站签名图形）作为选中指示：同样是一条细线，但它由三条微偏移的
// 色带组成，是「棱镜色散」的平面化表达——品牌语言在这里承担了功能，而不是装饰。
// Desktop primary nav item. The active state used to be a violet-to-cyan gradient
// underline: that cyan was the only cyan anywhere in the product, an orphan second
// brand colour, and a two-stop gradient is invisible across a 2px-tall, few-dozen-
// pixel-wide bar anyway — an extra paint for nothing.
// The active indicator is now the spectral rule, the system's signature graphic:
// still a thin line, but composed of three micro-offset bands expressing prism
// dispersion. Here the brand language does a job instead of decorating.
// match：额外算作「当前」的路径。「成长」一个入口对应三条路由（成就 / 排行榜 /
// 比赛），站在任一条上都要点亮它。
// match: extra paths that also count as "current". The single "Growth" entry
// fronts three routes (achievements / leaderboard / competitions) and must
// light up on any of them.
function NavItem({ to, label, match }: { to: string; label: string; match?: string[] }) {
  const { pathname } = useLocation()
  const matched = !!match?.some((p) => pathname === p || pathname.startsWith(p + '/'))
  return (
    <NavLink
      to={to}
      end={to === '/app'}
      className={({ isActive }) =>
        `relative whitespace-nowrap px-3 py-2 text-sm font-medium transition-colors ${
          isActive || matched ? 'text-white' : 'text-neutral-400 hover:text-neutral-100'
        }`
      }
    >
      {({ isActive: routeActive }) => {
        const isActive = routeActive || matched
        return (
        <>
          {label}
          {/* 指示线的偏移：-9px 让文字底到线顶足足 14px，那不像下划线、像一条
              独立的横杠。链接 padding 8px、线高 3px，所以「间距 = 5 − bottom」
              ——取 -1px 得到 6px：贴住文字，又给英文 locale 的 g/y/p 留出下伸
              空间。
              At -9px the gap under the text was 14px, which reads as a detached
              bar rather than an underline; -1px gives 6px. */}
          {isActive && (
            <span className="rule-spectral absolute -bottom-px left-3 right-3">
              <i />
            </span>
          )}
        </>
        )
      }}
    </NavLink>
  )
}

// 竞技场（GrowthHub）下的四页 / the four pages under the arena (GrowthHub)
const ARENA_PATHS = ['/achievements', '/leaderboard', '/competitions', '/lucky']
// 切换时不播整页淡入的路由：底部 4 个主 tab + 竞技场 4 页（理由见下面 page-enter 那段注释）。
// Routes that switch with no page fade: the 4 bottom tabs + the 4 arena pages (see the
// page-enter comment below for why).
const INSTANT_ROUTES = ['/app', '/charts', '/dashboard', '/orders', ...ARENA_PATHS]

// 底部 Tab 图标 / bottom tab icons
function TabIcon({ name }: { name: string }) {
  const c = 'h-5 w-5'
  const p = {
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  }
  switch (name) {
    case 'dashboard':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <rect x="3" y="3" width="7" height="7" rx="1" />
          <rect x="14" y="3" width="7" height="7" rx="1" />
          <rect x="3" y="14" width="7" height="7" rx="1" />
          <rect x="14" y="14" width="7" height="7" rx="1" />
        </svg>
      )
    case 'signals':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <path d="M3 17l5-6 4 4 5-7 4 5" />
        </svg>
      )
    case 'charts':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <path d="M3 3v18h18" />
          <rect x="7" y="10" width="3" height="7" rx="0.5" />
          <rect x="13" y="6" width="3" height="11" rx="0.5" />
          <path d="M8.5 10V7.5M8.5 17v2M14.5 6V4M14.5 17v2" />
        </svg>
      )
    case 'bind':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <path d="M9 7H6a3 3 0 0 0 0 6h3M15 7h3a3 3 0 0 1 0 6h-3M8 10h8" />
        </svg>
      )
    case 'orders':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <path d="M5 3v18l2-1 2 1 2-1 2 1 2-1 2 1V3l-2 1-2-1-2 1-2-1-2 1-2-1z" />
          <path d="M9 8h6M9 12h6" />
        </svg>
      )
    case 'account':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <circle cx="12" cy="8" r="3.5" />
          <path d="M5 20a7 7 0 0 1 14 0" />
        </svg>
      )
    case 'calendar':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <rect x="3" y="5" width="18" height="16" rx="2" />
          <path d="M3 10h18M8 3v4M16 3v4" />
        </svg>
      )
    case 'fundamentals':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <path d="M4 20h16M7 16v-5M12 16V7M17 16v-8" />
        </svg>
      )
    case 'announcements':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <path d="M4 10v4a1 1 0 0 0 1 1h3l8 4V5L8 9H5a1 1 0 0 0-1 1z" />
          <path d="M19 9.5a4 4 0 0 1 0 5M9 15v4h2" />
        </svg>
      )
    case 'support':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <path d="M21 12a9 9 0 1 0-3.6 7.2L21 21l-1.2-3.6" />
          <path d="M9.5 9.2a2.6 2.6 0 1 1 3.6 2.4c-.7.3-1.1 1-1.1 1.7v.3" />
          <path d="M12 17h.01" />
        </svg>
      )
    case 'strategies':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <line x1="4" y1="6" x2="20" y2="6" />
          <line x1="4" y1="12" x2="20" y2="12" />
          <line x1="4" y1="18" x2="20" y2="18" />
          <circle cx="9" cy="6" r="1.8" fill="currentColor" />
          <circle cx="16" cy="12" r="1.8" fill="currentColor" />
          <circle cx="11" cy="18" r="1.8" fill="currentColor" />
        </svg>
      )
    case 'download':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
      )
    case 'more':
      return (
        <svg className={c} viewBox="0 0 24 24" fill="currentColor" stroke="none">
          <circle cx="5" cy="12" r="1.7" />
          <circle cx="12" cy="12" r="1.7" />
          <circle cx="19" cy="12" r="1.7" />
        </svg>
      )
    case 'admin':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z" />
          <path d="M9.5 12l1.8 1.8L14.5 10" />
        </svg>
      )
    case 'desk':
      // 耳机：客服台 / headset: support desk
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <path d="M4 14v-2a8 8 0 0 1 16 0v2" />
          <rect x="3" y="14" width="4" height="6" rx="1.5" />
          <rect x="17" y="14" width="4" height="6" rx="1.5" />
          <path d="M19 20a3 3 0 0 1-3 2h-3" />
        </svg>
      )
    case 'agent':
      // 两环相扣的链接图标 / interlocked-links icon
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <path d="M10 13a5 5 0 0 0 7.1.5l3-3a5 5 0 0 0-7.1-7.1L11.5 5" />
          <path d="M14 11a5 5 0 0 0-7.1-.5l-3 3a5 5 0 0 0 7.1 7.1L12.5 19" />
        </svg>
      )
    case 'upgrade':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <polygon points="12 2 22 22 2 22" />
        </svg>
      )
    case 'achievements':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <path d="M8 4h8v5a4 4 0 0 1-8 0V4Z" />
          <path d="M8 5H5.5A1.5 1.5 0 0 0 4 6.5 3.5 3.5 0 0 0 7.5 10M16 5h2.5A1.5 1.5 0 0 1 20 6.5 3.5 3.5 0 0 1 16.5 10" />
          <path d="M12 13v3M9 20h6M10 20v-2h4v2" />
        </svg>
      )
    case 'leaderboard':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <path d="M4 20V11M10 20V4M16 20v-7M22 20H2" />
        </svg>
      )
    case 'competitions':
      return (
        <svg className={c} viewBox="0 0 24 24" {...p}>
          <path d="M5 3v18" />
          <path d="M5 4h13l-3 4 3 4H5" />
        </svg>
      )
    default:
      return null
  }
}

// 底部 Tab 项 / bottom tab item
function TabItem({ to, icon, label }: { to: string; icon: string; label: string }) {
  return (
    <NavLink
      to={to}
      end={to === '/app'}
      className={({ isActive }) => `lg-tab ${isActive ? 'on' : ''}`}
    >
      <span className="lg-ico">
        <TabIcon name={icon} />
      </span>
      <span className="lg-tab-label leading-none">{label}</span>
      {/* 只在选中的那个 Tab 上显示（见 festival.css）。/ shown on the active tab only */}
      <FestivalTopper kind="mini" />
    </NavLink>
  )
}

// 连接状态提示条，三态：
//   ① 正常                 —— 不渲染
//   ② WebSocket 断线重连中  —— 琥珀色，数据可能过时
//   ③ 后端整体不可达        —— 红色，并给一个「重试」按钮
//
// 加第三态的原因：此前后端挂掉时页面渲染得完全正常、只是空空如也，而重连横幅
// 也不会出现——它要求 wsDisconnected，而那个标志需要「曾经连上过」，后端从一
// 开始就没起来的话永远为假。用户看到的是一个「今天没信号」的仪表盘。
//
// 两态同时成立时优先显示后端不可达：那是根因，说「正在重连」只会让用户以为
// 是自己网络的问题。
//
// Connection banner with three states: silent when healthy; amber while the
// WebSocket is reconnecting (data may be stale); red when the backend is
// unreachable as a whole, with a retry button.
//
// The third state exists because a backend outage used to render a perfectly
// normal but empty page, and the reconnect banner wouldn't fire either — it
// requires wsDisconnected, which requires having connected at least once, and
// that is never true if the backend was down from the start. The user just saw
// a dashboard with "no signals today".
//
// When both apply, the unreachable state wins: it's the root cause, and saying
// "reconnecting" would let the user blame their own network.
function ConnectionBanner() {
  const { t } = useTranslation()
  const { wsDisconnected, backendUnreachable, refreshAll } = useLive()
  const [retrying, setRetrying] = useState(false)

  const retry = async () => {
    setRetrying(true)
    try {
      await refreshAll()
    } finally {
      setRetrying(false)
    }
  }

  // 57px/65px 是 header 在移动端/桌面端的固有高度；header 现在额外吃掉一段
  // env(safe-area-inset-top) 撑开顶部（见下方 header 的 pt-[env(...)]），这里
  // 的吸顶偏移必须加回同一个值，否则在刘海屏/灵动岛设备上这条横幅会叠在
  // header 文字上而不是紧贴其下方。
  // 57px/65px is the header's intrinsic height on mobile/desktop; the header
  // now also reserves env(safe-area-inset-top) at its top (see the header's
  // pt-[env(...)] below), so this sticky offset must add the same amount back,
  // or on notched/Dynamic-Island devices this banner overlaps the header text
  // instead of sitting right below it.
  const base =
    'sticky top-[calc(57px+env(safe-area-inset-top))] z-20 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 border-b px-3 py-1.5 text-xs font-medium sm:top-[calc(65px+env(safe-area-inset-top))]'

  if (backendUnreachable) {
    return (
      <div className={`${base} conn-banner-down border-down/30 text-down`} role="status">
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-down" />
        <span>{t('connStatus.backendDown')}</span>
        <span className="opacity-75">{t('connStatus.backendDownHint')}</span>
        <button
          type="button"
          onClick={retry}
          disabled={retrying}
          className="rounded-lg bg-down/20 px-2 py-0.5 font-semibold transition hover:bg-down/30 disabled:opacity-50"
        >
          {retrying ? t('common.loading') : t('connStatus.retry')}
        </button>
      </div>
    )
  }

  if (wsDisconnected) {
    return (
      <div className={`${base} conn-banner-warn border-warn/30 text-warn`} role="status">
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-warn" />
        {t('connStatus.reconnecting')}
      </div>
    )
  }

  return null
}

// onMoreOpen：「其他」面板打开时回调，参数是面板里当前显示的入口路径；App.tsx 传入去预取
// 对应页面。Layout 不直接引用各页面的懒加载对象，那会让 Layout 反过来 import App.tsx。
// onMoreOpen: called when the More sheet opens, with the paths of the entries it shows;
// App.tsx passes it to prefetch those pages. Layout doesn't reference the lazy page objects
// itself, which would mean importing App.tsx back.
export default function Layout({ onMoreOpen }: { onMoreOpen?: (paths: string[]) => void }) {
  const { t } = useTranslation()
  const { user, logout } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const [moreOpen, setMoreOpen] = useState(false)
  // 移动端登出容易误触（图标按钮/滑动面板里的整宽按钮），加一步确认；
  // 桌面端文字按钮误触概率低，不加这道确认以免多余打扰。
  // Mobile logout is easy to fat-finger (an icon-only button / a full-width
  // button inside a swipe-up sheet), so gate it behind a confirmation;
  // skipped on the desktop text button where accidental clicks are rare.
  const [confirmLogout, setConfirmLogout] = useState(false)
  // 全屏确认弹窗，手机上划返回应该先关掉它、而不是直接退出当前页面
  // （见 useBackToClose 的说明）。/ A full-screen confirm modal; on mobile,
  // swiping back should close it first rather than exiting the current page
  // outright (see useBackToClose's comment).
  useBackToClose(confirmLogout, () => setConfirmLogout(false))

  const handleLogout = () => {
    setConfirmLogout(false)
    logout()
    navigate('/', { replace: true })
  }

  const isAdmin = user?.role === 'admin'
  // 客服后台入口只给客服：管理员的工单与跟进进度都在管理控制台里（2026-10-17）。
  // The support-console entry is for agents only: admins see tickets and follow-up progress in the
  // admin console (2026-10-17).
  const isSupport = user?.role === 'support'

  // 行情终端是全站唯一一个「满屏、不滚动、不要页脚」的页面。这个判断放在 Layout
  // 而不是让 ChartsPage 自己用负 margin 破框：破框的写法在有滚动条时会算错宽度，
  // 而且把布局职责埋进一个 2200 行的页面组件里，下次谁都找不到。
  // The terminal is the one page in the app that is full-bleed, non-scrolling and
  // footer-less. The check lives in Layout rather than having ChartsPage break out
  // with negative margins: the break-out trick miscalculates width whenever a
  // scrollbar is present, and it would bury a layout decision inside a 2,200-line
  // page component where nobody would find it again.
  const isTerminal = location.pathname === '/charts'
  // 客服后台是多栏工作台，不是阅读页：放宽到 1600px，让会话栏不被两侧挤窄（顶栏仍是 7xl）。
  // The support console is a multi-pane workspace, not a reading page: widen it to 1600px so the
  // conversation pane isn't squeezed by the side panes (the site header stays 7xl).
  const isSupportDesk = location.pathname === '/support-desk' || location.pathname.startsWith('/support-desk/')
  // 管理控制台同理：左侧常驻导航 + 宽表格，也是工作台；分区都在 /admin/ 之下。
  // The admin console likewise: a persistent rail plus wide tables; its sections live under /admin/.
  const isAdminConsole = location.pathname === '/admin' || location.pathname.startsWith('/admin/')
  const isWorkspace = isSupportDesk || isAdminConsole
  // 顶栏与手机底栏的真实占位、真实视口高度，写成 CSS 变量给行情图表页用（.term-shell 的
  // 高度 = 视口 − 顶栏 − 底栏）。此前顶栏按 65px、底栏按 92px 硬写、视口用 100dvh：全屏 / PWA
  // 下顶栏多出安全区（刘海机 44–59px），字体放大 / 中文行高又让底栏更高，部分安卓与内嵌浏览器
  // 的 dvh 还不扣工具栏——叠起来就是「买卖按钮被底栏压住点不到」。这里改为实测：顶栏占位 =
  // 顶栏底边，底栏占位 = innerHeight − 底栏顶边（自带悬浮间距与安全区），视口 = 可视视口高度；
  // 元素尺寸变化与窗口变化时重算。桌面端底栏 display:none，测得 0。
  // 用回调 ref 而不是 useEffect 里读 ref：Layout 首次渲染时这两个元素可能还没挂上，
  // effect 只跑一次会永远观察不到它们。
  // The header's and mobile tab bar's real footprints plus the real viewport height, published
  // as CSS variables for the chart page (.term-shell height = viewport − header − tab bar). It
  // used to hard-code 65px / 92px and 100dvh: in fullscreen / PWA the header grows by the safe
  // area (44–59px on notch phones), font scaling / CJK line height make the bar taller, and
  // some Android and in-app browsers don't subtract their toolbar from dvh — together that put
  // the trade bar under the nav. Measure instead: header = its bottom edge, bar = innerHeight −
  // its top (float gap and safe area included), viewport = visual viewport height; recomputed on
  // element resize and window resize. Hidden on desktop → 0. Callback refs rather than reading
  // refs in a one-shot effect: on first render these elements may not be mounted yet.
  const hdrEl = useRef<HTMLElement | null>(null)
  const tabbarEl = useRef<HTMLElement | null>(null)
  const chromeRO = useRef<ResizeObserver | null>(null)
  // 上一次写进根元素的三个值，以及等着执行的那一帧。根上的自定义属性全站继承，写一次
  // 可能让整棵树重算样式，所以值没变就不写；软键盘动画期间 visualViewport 的 resize
  // 每帧都来，resize / orientationchange 也会连发，这些都合到下一帧只测一次。
  // The three values last written to the root, and the pending frame. Custom properties
  // on the root are inherited site-wide, so a write can restyle the whole tree; an
  // unchanged value is not written. visualViewport fires resize every frame during the
  // keyboard animation and resize / orientationchange come in bursts; those are merged
  // into one measurement on the next frame.
  const chromeLast = useRef({ vh: '', hdr: '', tabbar: '' })
  const chromeRaf = useRef(0)
  // 立即测量：先把三次几何读取做完，再写；写之后不再读，避免强制同步布局。ResizeObserver
  // 回调、ref 回调和挂载时用它（ResizeObserver 本身已按帧批处理，回调里布局是干净的）。
  // Measure now: all three geometry reads first, then the writes, and no read after a
  // write, so layout is never forced. Used by the ResizeObserver callback, the ref
  // callbacks and mount (ResizeObserver already batches per frame, layout is clean there).
  const measureChromeNow = useCallback(() => {
    if (chromeRaf.current) {
      cancelAnimationFrame(chromeRaf.current)
      chromeRaf.current = 0
    }
    const vh = `${Math.round(window.visualViewport?.height ?? window.innerHeight)}px`
    const h = hdrEl.current?.getBoundingClientRect()
    const b = tabbarEl.current?.getBoundingClientRect()
    const hdr = h && h.height > 0 ? `${Math.round(h.bottom)}px` : null
    const tabbar = `${b && b.height > 0 ? Math.max(0, Math.round(window.innerHeight - b.top)) : 0}px`
    const root = document.documentElement
    const last = chromeLast.current
    if (vh !== last.vh) {
      root.style.setProperty('--app-vh', vh)
      last.vh = vh
    }
    if (hdr !== null && hdr !== last.hdr) {
      root.style.setProperty('--app-hdr', hdr)
      last.hdr = hdr
    }
    if (tabbar !== last.tabbar) {
      root.style.setProperty('--app-tabbar', tabbar)
      last.tabbar = tabbar
    }
  }, [])
  // 合帧测量：同一帧里来多少次事件都只在下一帧测一次。
  // Coalesced: however many events arrive within a frame, measure once on the next one.
  const measureChrome = useCallback(() => {
    if (!chromeRaf.current) chromeRaf.current = requestAnimationFrame(measureChromeNow)
  }, [measureChromeNow])
  const observeChrome = useCallback(() => {
    chromeRO.current?.disconnect()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measureChromeNow)
    // border-box：顶栏的安全区是 padding，content-box 不变就不会触发。
    // border-box: the header's safe-area inset is padding; content-box alone would never fire.
    if (hdrEl.current) ro.observe(hdrEl.current, { box: 'border-box' })
    if (tabbarEl.current) ro.observe(tabbarEl.current, { box: 'border-box' })
    chromeRO.current = ro
  }, [measureChromeNow])
  const setHdrRef = useCallback((el: HTMLElement | null) => { hdrEl.current = el; observeChrome(); measureChromeNow() }, [observeChrome, measureChromeNow])
  const setTabbarRef = useCallback((el: HTMLElement | null) => { tabbarEl.current = el; observeChrome(); measureChromeNow() }, [observeChrome, measureChromeNow])
  useEffect(() => {
    // 观察器在这里（再）建一次：StrictMode 的 mount → cleanup → mount 会把回调 ref 建好的
    // 观察器断开，不重建就永远收不到尺寸变化。
    // (Re)create the observer here: StrictMode's mount → cleanup → mount disconnects the one
    // the callback refs built, and without rebuilding it no size change is ever delivered.
    observeChrome()
    measureChromeNow()
    // 网页字体到位后底栏高度会变一次 / the bar's height shifts once web fonts land
    document.fonts?.ready.then(measureChrome).catch(() => {})
    window.addEventListener('resize', measureChrome)
    window.addEventListener('orientationchange', measureChrome)
    window.visualViewport?.addEventListener('resize', measureChrome)
    return () => {
      chromeRO.current?.disconnect()
      window.removeEventListener('resize', measureChrome)
      window.removeEventListener('orientationchange', measureChrome)
      window.visualViewport?.removeEventListener('resize', measureChrome)
      if (chromeRaf.current) {
        cancelAnimationFrame(chromeRaf.current)
        chromeRaf.current = 0
      }
      const root = document.documentElement
      root.style.removeProperty('--app-vh')
      root.style.removeProperty('--app-hdr')
      root.style.removeProperty('--app-tabbar')
      // 属性删了，记忆也清空：StrictMode 重新挂载时必须重新写一遍。
      // Properties removed, so forget them: a StrictMode remount must write them again.
      chromeLast.current = { vh: '', hdr: '', tabbar: '' }
    }
  }, [observeChrome, measureChrome, measureChromeNow])

  // 手机底部 4 个主入口，其余收进「其他」/ 4 primary mobile tabs, the rest go under "More"
  const mobileTabs = [
    { to: '/app', icon: 'signals', label: t('nav.signals') },
    { to: '/charts', icon: 'charts', label: t('nav.charts') },
    { to: '/dashboard', icon: 'dashboard', label: t('nav.dashboard') },
    { to: '/orders', icon: 'orders', label: t('nav.orders') },
  ]
  const moreItems = [
    { to: '/bind', icon: 'bind', label: t('nav.bind') },
    { to: '/account', icon: 'account', label: t('nav.account') },
    { to: '/app-download', icon: 'download', label: t('nav.appDownload') },
    { to: '/support', icon: 'support', label: t('nav.support') },
    { to: '/announcements', icon: 'announcements', label: t('nav.announcements') },
    { to: '/calendar', icon: 'calendar', label: t('nav.calendar') },
    // 经济数据面（2026-12-10）：正式推出前只有管理员为 true / admin-only until launch
    ...(user?.fundamentalsVisible ? [{ to: '/fundamentals', icon: 'fundamentals', label: t('nav.fundamentals') }] : []),
    ...(user?.plan !== 'PRO' ? [{ to: '/upgrade', icon: 'upgrade', label: t('nav.upgrade') }] : []),
    // 自定义策略：已对全体登录用户开放，见 App.tsx 路由处的说明；PRO 门槛在
    // 页面内/后端接口层生效，导航入口不再需要管理员身份。
    // Custom strategies: open to all logged-in users now, see the comment at
    // the App.tsx route; the PRO gate lives in-page/backend, so the nav entry
    // no longer needs admin status.
    { to: '/strategies', icon: 'strategies', label: t('nav.strategies') },
    // 竞技场（2026-11-02 起）：等级勋章 / 排行榜 / 交易比赛 / 幸运轮盘合成一个入口，
    // 与电脑顶栏同一套判断——四个内测开关任一打开即露出，落到第一个开着的页，
    // 四页之间靠 GrowthHub 的页签切换。直接打 URL 仍能进（各页自己兜底 403）。
    // Arena (since 2026-11-02): achievements / leaderboard / competitions / lucky
    // wheel merged into one entry, same checks as the desktop top nav — shown when
    // any of the four beta switches is on, landing on the first open page; the
    // GrowthHub tabs switch between them. Direct URLs still work (each page
    // handles its own 403).
    ...(user?.gamificationVisible || user?.leaderboardVisible || user?.competitionsVisible || user?.luckyWheelVisible
      ? [{
          to: user?.gamificationVisible ? '/achievements' : user?.leaderboardVisible ? '/leaderboard' : user?.competitionsVisible ? '/competitions' : '/lucky',
          icon: 'achievements',
          label: t('nav.growth'),
          match: ARENA_PATHS,
        }]
      : []),
    // 代理页：按 /auth/me 下发的 isAgent 露入口（见 User.isAgent），入口判断先例同上。
    // Agent view: shown off the isAgent flag from /auth/me; same entry-hiding precedent.
    ...(user?.isAgent ? [{ to: '/agent', icon: 'agent', label: t('nav.agent') }] : []),
    ...(isSupport ? [{ to: '/support-desk', icon: 'desk', label: t('nav.supportDesk') }] : []),
    ...(isAdmin ? [{ to: '/admin', icon: 'admin', label: t('nav.admin') }] : []),
  ]
  // 前缀也算：客服后台、管理控制台的子页面都在各自路径之下 / prefix counts too: both consoles have sub-pages
  const isOn = (m: { to: string; match?: string[] }) =>
    (m.match ?? [m.to]).some((p) => location.pathname === p || location.pathname.startsWith(`${p}/`))
  const moreActive = moreItems.some(isOn)

  // 「其他」面板打开时：返回手势关闭面板而非切换页面 / back gesture closes the sheet
  //
  // 改用全站共用的 useBackToClose，不再自己 pushState。自己那一份有个漏洞：从面板里
  // 点一个导航项时，路由先切换 → 下面那个 effect 把 moreOpen 置 false → cleanup 运行，
  // 但此时 history 顶端已经是 router 写的那条，`__moreSheet` 那条**假条目留在历史里**。
  // 用户在新页面按一次返回只是退回那条同 URL 的假条目，看起来像"返回失灵了一次"。
  // useBackToClose 恰好处理了这一情形（cleanup 里核对 history.state 仍是自己压的那条
  // 才 back()，否则宁可留一条无害的死条目也不撤销用户刚做的导航），并且同时接进
  // PwaBackGuard 的弹窗栈——面板打开时的返回不会被误判成"用户想彻底退出"。
  //
  // Now uses the site-wide useBackToClose instead of a hand-rolled pushState. The
  // hand-rolled version had a hole: tapping a nav item inside the sheet navigates
  // first, the effect below sets moreOpen false, and the cleanup runs — but by
  // then the top of history is the router's entry, so the `__moreSheet` entry is
  // left behind. One back press on the new page merely returns to that
  // same-URL phantom, reading as "back didn't work that time". useBackToClose
  // handles exactly this (its cleanup only calls back() when history.state is
  // still its own marker, otherwise it leaves a harmless dead entry rather than
  // undoing the user's navigation) and registers with PwaBackGuard's modal stack,
  // so a back press while the sheet is open isn't read as "exit the app".
  useBackToClose(moreOpen, () => setMoreOpen(false))

  // 路由切换时自动关闭面板 / close the sheet on navigation
  useEffect(() => { setMoreOpen(false) }, [location.pathname])
  // 「更多」抽屉：Esc 关、Tab 困住、焦点进出（utils/useDialogA11y）。它不 portal，渲染在
  // #root 里，dialogStack 因此不会给 #root 加 aria-hidden。
  // "More" sheet: Escape, Tab trap, focus in/out. It is not portalled (it lives inside
  // #root), so dialogStack leaves #root un-hidden.
  const moreSheetRef = useRef<HTMLDivElement>(null)
  useDialogA11y(moreSheetRef, () => setMoreOpen(false), { open: moreOpen })
  // 「其他」面板：关闭后多留 240ms 播退场（usePresence）；打开期间锁页面滚动；把手行可下拉
  // 关闭（useSheetDrag，遮罩随进度变淡）。
  // "More" sheet: stays 240ms after closing for the exit (usePresence); page scroll is
  // locked while open; the handle row drags it down to close (useSheetDrag, the scrim
  // fading with progress).
  const moreSheet = usePresence(moreOpen ? true : null, SHEET_EXIT_MS)
  const moreScrimRef = useRef<HTMLDivElement>(null)
  const moreDrag = useSheetDrag({ sheetRef: moreSheetRef, scrimRef: moreScrimRef, onDismiss: () => setMoreOpen(false) })
  useScrollLock(moreOpen)

  // 标签页标题：Layout 按 routeTitle.ts 的表给每个路由一个默认标题；表里标成 PAGE_OWNED 的
  // 页面自己调 useDocumentTitle，这里不写。用 useLayoutEffect 而不是 useEffect：同一次提交里
  // 所有 layout effect 先于所有普通 effect 执行，useDocumentTitle 是普通 effect，所以就算哪个
  // 页面加了 useDocumentTitle 却忘了改表，换页时也是页面后写、页面赢。
  // Tab title: Layout gives each route a default from routeTitle.ts; PAGE_OWNED routes set their
  // own via useDocumentTitle and are left alone. useLayoutEffect, not useEffect: in one commit every
  // layout effect runs before every passive effect, and useDocumentTitle is passive, so even a page
  // that adds useDocumentTitle without updating the table still writes last and wins on navigation.
  useLayoutEffect(() => {
    const key = routeTitleKey(location.pathname)
    if (key === PAGE_OWNED) return
    document.title = appTitle(key ? t(key) : null)
  }, [location.pathname, t])

  // 换页后把焦点交给新页面：有可见的 <h1> 就给 <h1>，否则给 <main>。读屏随即念出页面标题，
  // 键盘用户下一次 Tab 从内容开始，而不是停在刚点的导航上。三种情况不动：
  // · 首次加载（prevPath 为 null）：别从地址栏抢焦点；
  // · 客服后台 / 管理台内部切子页（与下面 .page-enter 的 key 同一口径，按一个页面算）；
  // · 页面自己已经把焦点放进内容区（autoFocus 的输入框），或开着别的模态弹窗。「更多」抽屉
  //   例外：它会被上面那个 effect 随换页关掉，焦点留在里面只会跟着抽屉一起消失。
  // After navigation hand focus to the new page: its visible <h1> if any, else <main>. Screen
  // readers announce the page title and the next Tab starts in the content instead of on the nav
  // item just pressed. Left alone: the first load (prevPath null; don't steal from the address
  // bar); sub-page switches inside the support desk / admin console (same rule as the
  // .page-enter key below: one page); and when the page already focused something in the
  // content (an autoFocus input) or another modal is open. The "More" sheet is the exception:
  // the effect above closes it on navigation, so focus left inside would vanish with it.
  const mainRef = useRef<HTMLElement>(null)
  const prevPathRef = useRef<string | null>(null)
  useEffect(() => {
    const pageKey = (p: string) =>
      p === '/support-desk' || p.startsWith('/support-desk/') ? '/support-desk'
      : p === '/admin' || p.startsWith('/admin/') ? '/admin'
      : p
    const prev = prevPathRef.current
    prevPathRef.current = location.pathname
    if (prev === null || pageKey(prev) === pageKey(location.pathname)) return
    const main = mainRef.current
    if (!main) return
    const active = document.activeElement
    if (active && active !== document.body) {
      if (main.contains(active)) return
      if (active.closest('[aria-modal="true"]') && !active.closest('.lg-sheet')) return
    }
    const h1 = main.querySelector('h1')
    const target: HTMLElement = h1 && h1.getClientRects().length > 0 ? h1 : main
    if (target !== main && !target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1')
    target.focus({ preventScroll: true })
  }, [location.pathname])

  // 页面停留上报：Layout 是全部受保护路由的共同父组件，所以这一处就覆盖了所有
  // 需要统计的页面。计时起点存在 ref 里而不是 state——它每次路由切换都要重置，
  // 用 state 会多触发一轮渲染，而这个值从不参与渲染。
  //
  // 三个触发点缺一不可：
  // - cleanup：路由切换时上报上一个页面（站内跳转走这里）；
  // - pagehide：关标签页/切到别的网站时上报（这种情况 React 不会跑 cleanup，
  //   只靠上面那个会永久丢掉每个会话的最后一个页面）。用 pagehide 而不是
  //   unload，因为移动端 Safari 把页面放进后台缓存时根本不触发 unload。
  // - visibilitychange：切后台即上报、回前台重计（见 effect 内注释）。
  //
  // Dwell reporting: Layout is the common parent of every protected route, so
  // this single hook covers all tracked pages. The start timestamp lives in a
  // ref, not state — it resets on every navigation and never participates in
  // rendering, so state would only cost an extra render.
  //
  // All three triggers are required:
  // - cleanup: reports the previous page on in-app navigation;
  // - pagehide: reports when the tab closes or the user leaves the site, where
  //   React never runs cleanup — without it every session would permanently
  //   lose its final page. pagehide rather than unload, because mobile Safari
  //   doesn't fire unload when putting a page into the back/forward cache.
  // - visibilitychange: report on entering background; reset timing on returning to foreground.
  // done 标记防重复上报：pagehide 之后 React 仍可能跑 cleanup（例如从后台缓存
  // 恢复再跳转），两条路径都调 flush 就会把同一次访问算两遍，把访问量和总时长
  // 一起抬高。每个 effect 周期只允许上报一次。
  // The `done` flag prevents double-counting: React may still run cleanup after
  // pagehide (e.g. restored from the back/forward cache, then navigated away),
  // and having both paths flush would count one visit twice, inflating views and
  // total time together. One report per effect cycle, at most.
  const dwellStartRef = useRef<number>(Date.now())
  useEffect(() => {
    const path = location.pathname
    dwellStartRef.current = Date.now()
    let done = false
    // 进入页面时若标签页本来就在后台（例如后台里被程序化跳转），这一段不算停留：
    // 先标 done，等 visibilitychange → visible 时再重置起点、开始计。
    // If the tab is already hidden when this page mounts, count nothing until it
    // becomes visible — otherwise the hidden stretch would be reported as dwell.
    if (document.visibilityState === 'hidden') done = true

    const flush = () => {
      if (done) return
      done = true
      const seconds = (Date.now() - dwellStartRef.current) / 1000
      reportPageView(path, seconds)
    }
    // 切到后台（换标签页 / App 切走）立刻上报这一次访问；回到前台重新开始计一次新访问。
    // 这样"停留"只算屏幕亮着的时间，App 被系统杀掉也不会丢最后一页——以前是一直
    // 计时到下次路由切换，切后台几小时都算停留（靠 30 分钟封顶兜底），App 被杀则整条丢。
    // 代价是频繁切前后台的人访问次数会多几次；比丢数据和虚高时长合理。
    // On hidden: report this visit now; on visible: start a fresh visit. Dwell then
    // counts only foreground time, and a killed App loses nothing. Cost: frequent
    // switchers register more views — preferable to lost data and inflated dwell.
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        flush()
      } else {
        dwellStartRef.current = Date.now()
        done = false
      }
    }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', onVisibility)
      flush()
    }
  }, [location.pathname])

  // 每次进入 App 补齐"本设备"的推送订阅。通知开关是账号级的（跨设备同步），
  // 推送订阅却是设备级的——此前只在用户翻动开关的那台设备上创建。桌面开启后
  // 手机端开关显示"已开启"但手机从未订阅，一条通知也收不到。仅在本设备已授
  // 权（说明用户在这台设备上主动开过通知）且账号开关为开时静默补订阅/重新上
  // 报，权限未授予时绝不弹窗打扰。
  // Ensure THIS device's push subscription on every app entry. The toggle is
  // account-level (synced across devices) but a subscription is per-device —
  // it was only ever created on the device where the user flipped the toggle.
  // Enable on desktop and the phone showed "on" with no subscription, so it
  // never received anything. Runs silently only when this device already has
  // permission (the user opted in here at some point) and the account toggle
  // is on; never prompts.
  // 2026-10-24：挂载时权限不是 granted 也照样挂上监听（只是那一刻不补订阅）。以前这里直接
  // return，于是「账号开着、这台设备还没授权」的人（典型：iPhone 删掉主屏图标重新添加，
  // 新图标的权限回到 default）在这次会话里点了「在本机开启」之后，回前台的自愈与 SW 轮换
  // 广播的监听都不存在，要等下一次冷启动。
  // Since 2026-10-24 the listeners are attached even when permission isn't granted at
  // mount (no subscribe attempt at that moment). The early return meant a user who granted
  // it mid-session (typically an iPhone home-screen icon re-added, its permission back to
  // default) had no foreground self-heal or SW-renewal listener until the next cold start.
  useEffect(() => {
    if (!pushSupported()) return
    let cancelled = false
    const report = async () => {
      if (Notification.permission !== 'granted') return
      try {
        // 共享读取：与 NotificationBell / NotifDeviceBanner 同一时刻的请求合并成一次。
        // Shared read: merged with the bell's and banner's simultaneous requests.
        const prefs = await getSharedNotifPrefs()
        recordDiag('prefs')
        if (cancelled || !prefs.enabled) return
        await ensurePushSubscription(
          async () => (await pushApi.getVapidKey()).publicKey,
          (endpoint, keys, previouslyReported) => pushApi.subscribe(endpoint, keys, previouslyReported),
        )
      } catch (err) {
        // 仍然静默：这里只是自愈，不该打扰正常使用。原因记进诊断。
        // Still silent — self-healing only, must not interrupt normal use.
        // The reason goes into diagnostics.
        recordDiag('prefs', err)
      }
    }
    void report()

    // 监听 SW 的 postMessage：当 pushsubscriptionchange 触发重新订阅后，
    // SW 会广播新 endpoint，前端立即上报后端——不用等下次打开站点。
    // Listen for the SW's postMessage: after pushsubscriptionchange re-
    // subscribes, the SW broadcasts the new endpoint and the frontend
    // immediately reports it without waiting for the next app visit.
    const onSwMsg = (ev: MessageEvent) => {
      if (ev.data?.type === "PUSH_SUB_RENEWED" && ev.data?.endpoint && ev.data?.keys) {
        void reportSubscription(ev.data.endpoint, ev.data.keys, (endpoint, keys) => pushApi.subscribe(endpoint, keys))
          .then(() => recordDiag('report'))
          .catch((err) => recordDiag('report', err))
      }
    }
    navigator.serviceWorker.addEventListener("message", onSwMsg)

    // 页面切回前台时重新检查订阅有效性：iOS/Android 可能在不活跃期间
    // 杀死 SW 或清除 push 权限；后台存放一阵子再切回来时补一次自愈。
    // Re-check subscription health when the page returns to the foreground:
    // iOS/Android may kill the SW or clear push permission during inactivity;
    // self-heal on re-activation rather than waiting for a full page reload.
    let lastPerm: NotificationPermission = Notification.permission
    const onVisible = () => {
      {
        // 权限在后台被系统撤销（iOS 更新后偶发）
        // Permission was revoked while backgrounded (seen after iOS updates)
        if (Notification.permission !== lastPerm) {
          // 记进诊断：iOS 系统更新后权限被悄悄撤销是最难复现的一类故障，
          // 用户只会说"以前能收到现在收不到了"。留下这条记录，诊断面板上
          // 就能直接看到权限变过。
          // Recorded because a permission silently revoked by an iOS update is
          // the hardest failure to reproduce — the user only reports "it used
          // to work". This leaves a trace the panel can show.
          if (Notification.permission === "granted") {
            recordDiag("permission")
          } else {
            recordDiag(
              "permission",
              `权限由 ${lastPerm} 变为 ${Notification.permission} / permission changed from ${lastPerm} to ${Notification.permission}`,
            )
          }
          lastPerm = Notification.permission
          // 这里**不再**单独 report() 一次：紧接着下面那句无条件的
          // granted → report() 已经覆盖了"权限刚变成 granted"这一支。两处都发的
          // 结果是那一次连发两遍（两次 getPrefs + 两次 subscribe 上报），而回前台
          // 本来就要和 live.tsx 的 RESUME_RESYNC 叠在一起。
          // Deliberately no report() here: the unconditional granted → report()
          // right below already covers the "permission just became granted"
          // case. Doing both fired it twice on that transition (two getPrefs,
          // two subscription reports), on top of live.tsx's RESUME_RESYNC which
          // already lands at the same moment.
        }
        // 静默重报订阅：修复端点过期或 SW 被浏览器轮换的漏网情况
        // Silently re-report the subscription: catches endpoint expiry / SW
        // rotation edge cases the message listener may have missed
        if (!cancelled && Notification.permission === "granted") void report()
      }
    }
    // 统一的回前台订阅（含 App 壳事件，2 秒去重）；原来只听 visibilitychange，故不监听 focus。
    // Unified return-to-foreground subscription (incl. App-shell events, 2s de-dupe); the old code
    // only listened to visibilitychange, so focus stays off.
    const offForeground = onForeground(onVisible, undefined, { focus: false })
    return () => {
      cancelled = true
      navigator.serviceWorker.removeEventListener("message", onSwMsg)
      offForeground()
    }
  }, [])

  return (
    <LiveProvider>
      {/* 100vh 打底，dvh 走 supports- 变体覆盖。dvh 要 Chrome 108+，而产物下限是
          Chrome 70（见 vite.config.ts 的 target）：只写 dvh 时这条 min-height 在旧
          内核上**整条不生效**，壳撑不满一屏、底部导航跟着内容往上跑。
          ⚠️ 不能写成「两个 min-h 类并列」那种兜底：tailwind 产物里的先后由它自己的
          工具类排序决定，与 class 属性里的书写顺序无关，而 .min-h-screen 恰好排在
          .min-h-\[100dvh\] **之后**——并列写法的净效果是 100vh 永远赢，dvh 等于白写。
          已在 dist/assets/*.css 里实测：@supports 块位于全部 min-h 工具类之后。
          100vh as the floor, dvh layered on through the supports- variant. dvh
          needs Chrome 108+ while the build floor is Chrome 70 (vite.config.ts's
          target), and with only the dvh value the whole min-height is dropped on
          older engines — the shell stops filling the viewport and the tab bar
          rides up with the content.
          ⚠️ Do NOT fall back by listing two min-h classes side by side: order in
          the output comes from tailwind's own utility sort, not from the class
          attribute, and .min-h-screen happens to sort *after* the arbitrary dvh
          utility — so side-by-side means 100vh always wins and the dvh is inert.
          Verified in dist/assets/*.css: the @supports block follows every min-h
          utility. */}
      <div className="relative flex min-h-screen supports-[min-height:100dvh]:min-h-[100dvh] flex-col">
        {/* 跳转链接：外壳里第一个可聚焦元素，平时藏在视口上方，Tab 聚焦时落下来（.skip-link）。
            不用 href 跳锚点：BrowserRouter 下点 #main-content 会改地址栏、多一条历史记录，
            在 App 里还会被返回键守卫当成一次导航。直接把焦点交给 <main>。
            Skip link: the shell's first focusable element, parked above the viewport until it gets
            keyboard focus (.skip-link). No hash jump: under BrowserRouter a #main-content link
            rewrites the URL and adds a history entry the app's back guard would treat as a
            navigation, so focus is handed to <main> directly. */}
        <a
          href="#main-content"
          className="skip-link"
          onClick={(e) => {
            e.preventDefault()
            mainRef.current?.focus()
          }}
        >
          {t('nav.skipToMain')}
        </a>
        <AuroraBackground />
        {!isTerminal && <FestivalAmbient />}
        {/* pt-[env(safe-area-inset-top)]：iOS 的 apple-mobile-web-app-status-bar-style
            是 black-translucent（见 index.html），意味着状态栏是透明的，页面内容
            天然延伸到刘海/灵动岛下面——不加这段内边距，logo/导航就会被系统状态栏
            盖住甚至挡住点击（灵动岛区域系统会截获触摸）。header 背景本身贴着物理
            顶部（sticky top-0），所以撑开的这段高度用同一层实色背景盖住状态栏，
            视觉上是连续的一整条，而不是露出一段黑边。
            pt-[env(safe-area-inset-top)]: iOS's apple-mobile-web-app-status-bar-style
            is black-translucent (see index.html), meaning the status bar is
            transparent and page content naturally extends under the notch/Dynamic
            Island — without this padding the logo/nav sit under the system status
            bar and can even have taps swallowed by the Dynamic Island's touch
            capture. The header background itself still hugs the physical top
            (sticky top-0), so the added height is covered by the same solid
            background, reading as one continuous bar rather than a bare strip. */}
        {/* 顶栏是不透明实色（bg-ink-950），不再用背景模糊。原先是 90% 不透明 +
            backdrop-blur-lg：底下只透出一成，肉眼几乎分不出和实色的差别，代价却是
            每一帧滚动都要把顶栏下面那条内容重新模糊一遍，安卓低端机上这是滚动掉帧
            的常见来源。改成 95% 不模糊也不行：剩下那 5% 是清晰的，报价数字会在导航
            文字后面隐约穿过。全站常驻的模糊现在只剩底栏 .lg-tabbar-inner（按要求保留
            的唯一例外）。去掉 backdrop-filter 后顶栏不再是 fixed 后代的包含块：
            <640px 时 .nb-panel 是 position: fixed，改为相对视口定位；顶栏本来就贴着
            视口顶边、全宽，位置不变。
            The header is an opaque solid fill (bg-ink-950) with no backdrop blur. It was
            90% opaque plus backdrop-blur-lg: only a tenth showed through, visually almost
            indistinguishable from solid, yet every scroll frame re-blurred the strip of
            content beneath it, a common cause of scroll jank on low-end Android. 95%
            without blur doesn't work either: the remaining 5% is sharp and the quotes
            ghost through behind the nav labels. The only persistent blur left is the tab
            bar's .lg-tabbar-inner (the one exception kept on request). Without
            backdrop-filter the header is no longer the containing block for fixed
            descendants: below 640px .nb-panel is position: fixed and now resolves
            against the viewport; the header already sits flush with the viewport top at
            full width, so nothing moves. */}
        <header ref={setHdrRef} className="sticky top-0 z-nav border-b border-white/[0.07] bg-ink-950 pt-[env(safe-area-inset-top)]">
          <div className="mx-auto flex max-w-7xl items-center gap-3 px-4 py-3 sm:gap-4 sm:px-6">
            <div className="flex items-center gap-2.5">
              <Logo size={40} />
              {/* hdr-wordmark：极窄屏（< 375px）有比赛迷你徽标时由 competitions.css 隐藏，见那里。
                  hdr-wordmark: hidden by competitions.css on very narrow screens (< 375px)
                  while the mini competition badge shows; see there. */}
              <div className="hdr-wordmark leading-tight">
                {/* 字距从 +0.06em 改为负值：Archivo 在 17px 加粗时字面已经足够开，
                    正字距会把「Signal Lab」两个词拆散成一串独立字母，读起来像
                    logotype 而不是产品名。
                    Tracking flipped from +0.06em to negative: Archivo at 17px bold is
                    already open enough, and positive tracking scattered "Signal Lab"
                    into loose individual letters that read as a logotype rather than
                    a product name. */}
                <div className="font-display text-lg leading-tight font-bold tracking-[-0.015em] text-white">
                  Signal Lab
                </div>
                <div className="text-xs font-medium text-neutral-500">
                  by PRISMX
                </div>
              </div>
            </div>

            {/* 主导航只留高频项；账户/升级/管理页这些低频项收进右侧用户
                菜单——英文标签普遍比中文长，9 项塞不下会在英文下直接溢出屏幕。
                桌面导航在 sm~lg 之间（约 640–1000px）实测仍然挤不下 5 项 + 右侧
                一排图标，所以把"桌面/移动布局"的切换点从 sm 整体挪到 lg：这段
                过渡宽度改用手机的底部 Tab 栏（本来就是为窄屏设计的固定网格，
                天然不会溢出），比硬挤横向导航更稳妥。
                Primary nav keeps only the high-frequency items; account/
                bridge/upgrade/admin (low-frequency) collapse into the user menu
                on the right — English labels run longer than Chinese, and 9
                items don't fit without overflowing in English. Measured that
                even 5 items plus the right-hand icon row still doesn't fit
                between sm and lg (~640–1000px), so the desktop/mobile layout
                switch moved from sm to lg entirely: that in-between band now
                gets the mobile bottom tab bar (a fixed grid built for narrow
                screens, which just doesn't overflow) instead of a cramped
                horizontal nav. */}
            <nav className="hidden flex-1 items-center justify-center gap-1 lg:flex lg:gap-2" aria-label={t('nav.primary')}>
              <NavItem to="/dashboard" label={t('nav.dashboard')} />
              <NavItem to="/app" label={t('nav.signals')} />
              <NavItem to="/charts" label={t('nav.charts')} />
              <NavItem to="/orders" label={t('nav.orders')} />
              {/* 「成长」：成就 / 排行榜 / 比赛三页的唯一顶栏入口（2026-09-07），
                  三个内测开关任一打开即露出；自定义策略挪进了头像菜单。
                  "Growth": the single top-nav entry for achievements /
                  leaderboard / competitions (2026-09-07), shown when any of the
                  three beta switches is on; custom strategies moved into the
                  user menu. */}
              {(user?.gamificationVisible || user?.leaderboardVisible || user?.competitionsVisible || user?.luckyWheelVisible) && (
                <NavItem
                  to={user?.gamificationVisible ? '/achievements' : user?.leaderboardVisible ? '/leaderboard' : user?.competitionsVisible ? '/competitions' : '/lucky'}
                  label={t('nav.growth')}
                  match={ARENA_PATHS}
                />
              )}
            </nav>

            {/* 手机上图标间距 6px（原 8px）：有比赛时最前面多一枚迷你徽标，360px 宽的屏
                按 8px 排会把左边「Signal Lab」挤到换行。
                6px gaps on phones (was 8px): with the mini competition badge in front,
                8px gaps wrap the "Signal Lab" wordmark on a 360px screen. */}
            <div className="ml-auto flex items-center gap-1.5 sm:gap-3">
              {/* 比赛进行中「LIVE」/ 报名中「JOIN」徽标：电脑 xl+ 两行大版、手机迷你版
                  （自带显隐判断）。
                  "LIVE" / "JOIN" competition badge: full two-line on desktop xl+, mini
                  on phones (self-gating). */}
              <CompetitionNavBadge />
              <SignalIndicator />
              <EAStatusBadge />
              <NotificationBell />
              {/* 手机顶栏只留 信号 / EA / 铃铛 三项：语言与登出都是低频操作，
                  收进底部「其他」面板（2026-09-23）。
                  Mobile header keeps only signal / EA / bell: language and
                  logout are low-frequency and live in the "more" sheet
                  (2026-09-23). */}
              <div className="hidden lg:block">
                <LanguageToggle />
              </div>
              {/* 桌面：头像菜单收纳账户/下载/升级/管理/退出 / desktop: avatar menu */}
              <div className="hidden lg:block">
                <UserMenu
                  email={user?.email}
                  showUpgrade={user?.plan !== 'PRO'}
                  isAdmin={isAdmin}
                  isSupport={isSupport}
                  isAgent={!!user?.isAgent}
                  gamificationVisible={!!user?.gamificationVisible}
                  fundamentalsVisible={!!user?.fundamentalsVisible}
                  gamificationLevel={user?.gamificationLevel}
                  gamificationTitle={user?.gamificationTitle}
                  onLogout={handleLogout}
                />
              </div>
            </div>
          </div>
          <FestivalGarland />
        </header>
        <ConnectionBanner />
        {/* 到期提醒放在这里而不是某个页面里：到期影响的是整个产品（实时信号、
            推送、多账号连接），不是某一页的功能，所以它得跟着用户走到每一页。
            它自己判断该不该显示，不需要时不占任何布局空间。
            The expiry notice lives here rather than inside a page: expiry affects
            the whole product (real-time signals, push, multi-account connections),
            not one page's feature, so it has to follow the user everywhere. It
            decides for itself whether to render and takes up no layout space when
            it shouldn't. */}
        <PlanExpiryBanner />
        {/* 邮箱验证提示：同理跟着用户走每一页，验证完自己消失（见组件说明）。
            Email verification prompt: follows the user to every page until done. */}
        <EmailVerifyBanner />

        {/* 行情终端走满屏容器，其余页面走内容栅栏。
            交易终端和内容页对宽度的诉求是相反的：内容页需要 max-w-7xl 把行长控制在
            可读范围内（超过约 75 个字符，眼睛回行就会串行）；终端里最宽的东西是 K 线，
            而 K 线的价值直接正比于能看到多少根——把它压在 1280px 里，1614px 的屏幕上
            有 382px 被白白扔掉，图表只占屏幕宽度的 44%。
            同时终端页不渲染页脚：它的高度是按「正好一屏」算的（见 .term-shell 的
            calc），底下再挂一段页脚就会把一个不该滚动的页面顶出滚动条。条款/客服
            入口在其余每一页都够得着，不差这一页。
            The terminal gets a full-bleed container; every other page keeps the
            content grid. Their width requirements are opposites: content pages need
            max-w-7xl to hold the measure inside a readable range (past ~75 characters
            the eye starts losing its place on the return sweep), while the widest
            thing in the terminal is the chart, whose value scales directly with how
            many candles fit — boxed at 1280px on a 1614px screen, 382px is discarded
            and the chart gets 44% of the display.
            The terminal page also drops the footer: its height is computed to fill
            exactly one viewport (see the calc in .term-shell), and appending a footer
            below forces a scrollbar onto a page that should not scroll. The terms and
            support links remain reachable from every other page. */}
        <main
          id="main-content"
          ref={mainRef}
          tabIndex={-1}
          className={`w-full flex-1 ${
            isTerminal
              ? 'p-0'
              // 主区只留 24px（pb-6）：清底栏的事归页脚。非终端页一定渲染页脚（见下方
              // footer，同样以 !isTerminal 为条件），它自己带 .clears-tabbar；主区再带
              // 一份，手机上内容和页脚之间就会空出两个底栏的高度。
              // The main area keeps only 24px (pb-6); clearing the tab bar is the
              // footer's job. The footer always renders on non-terminal pages (same
              // !isTerminal condition below) and carries .clears-tabbar itself; a second
              // copy here left two tab bars of empty space above the footer on phones.
              : `mx-auto ${isWorkspace ? 'max-w-[1600px]' : 'max-w-7xl'} px-4 pt-6 sm:px-6 pb-6`
          }`}
        >
          {/* 节日问候卡：放在路由切换容器之外，换页不重播。行情终端全屏，不放。
              Festival greeting: outside the per-route wrapper so it does not
              replay on navigation; skipped on the full-bleed terminal. */}
          {!isTerminal && <FestivalGreeting />}
          {/* 懒加载页面切换时导航保持可见 / keep the nav visible while a lazy page loads */}
          <Suspense
            fallback={
              <div className="flex min-h-[40vh] items-center justify-center">
                {/* 懒加载路由的占位。转圈是通用无信息的，但这一层等待的是「下一个
                    页面的 JS 包」，它的形状在加载完成前无从得知——骨架屏需要预先知道
                    最终布局才成立。这里改成一条低调的进度条：同样不假装知道内容，
                    但至少表达了「正在传输」而不是「正在思考」。
                    Lazy-route placeholder. A spinner is generic and information-free,
                    but what this waits on is the next page's JS bundle, whose shape is
                    unknowable before it arrives — a skeleton only works when the final
                    layout is known in advance. It is now a quiet progress bar: still
                    not pretending to know the content, but at least saying
                    "transferring" rather than "thinking". */}
                <div className="h-px w-40 overflow-hidden bg-white/10">
                  <div className="h-full w-1/3 animate-shimmer bg-prism-400" />
                </div>
              </div>
            }
          >
            {/* key=pathname 让每次导航都重挂载这层容器。底部主 tab 与竞技场页签之间切换
                （INSTANT_ROUTES）直接出现：这是全站最高频的导航，一天点上百次，每次都等一段
                淡入就是「慢」，而这几页自己的列表和骨架已经有进场。其余页面播一次 140ms 的
                纯透明度淡入（.page-enter，见 motion.css），不带位移。减少动态偏好下 CSS 跳过。
                key=pathname remounts this wrapper on every navigation. Switching between the
                bottom tabs and the arena tabs (INSTANT_ROUTES) shows the page at once: it is
                the most frequent navigation in the app, and those pages' own lists and
                skeletons already animate. Other routes get a 140ms opacity-only fade
                (.page-enter, motion.css), no travel. CSS skips it under reduced motion. */}
            {/* 客服后台的子页面（工单 / 跟进、选中的工单）都在 /support-desk/ 之下，按一个页面算：
                切工单不该重挂载整页、重新请求身份、再淡入一次。
                The console's sub-routes count as one page: switching tickets must not
                remount it, refetch identity and replay the fade. */}
            <div
              key={isSupportDesk ? '/support-desk' : isAdminConsole ? '/admin' : location.pathname}
              className={INSTANT_ROUTES.includes(location.pathname) ? undefined : 'page-enter'}
            >
              <Outlet />
            </div>
          </Suspense>
        </main>

        {/* 登录后也要够得着条款/政策/客服。只有落地页有页脚是不够的——真正需要
            它们的时刻（支付出问题、想删账号、想知道数据存在哪）都发生在登录之后，
            而登录态下用户根本不会想到退出去看首页。
            刻意做得极轻：一行小字，不与底部 Tab 抢注意力。
            下方内边距要清掉手机端固定底栏（.lg-tabbar 是 lg:hidden，所以 lg 以下
            都要留出空间），否则最后一行会被压在底栏底下点不到。
            Terms / policy / support have to be reachable once logged in too. A
            landing-page-only footer isn't enough: the moments people actually need
            them (a payment goes wrong, they want their account deleted, they want
            to know where their data lives) all happen after login, and nobody
            thinks to log out and go read the homepage.
            Deliberately featherweight — one line of small text that doesn't
            compete with the bottom tab bar. The bottom padding clears the fixed
            mobile tab bar (.lg-tabbar is lg:hidden, so every width below lg needs
            the room) or the last row ends up trapped under it and untappable.
            .clears-tabbar 读的是实测的底栏占位（含手势条安全区），不再写死 96px——
            那个数在全面屏手机上不够，footer 折成两行后下半行被底栏压住。
            .clears-tabbar reads the measured tab-bar footprint (gesture-bar safe
            area included) instead of a hard-coded 96px, which fell short on
            full-screen phones and left the footer's second row under the bar. */}
        {!isTerminal && (
        <footer className="clears-tabbar mx-auto w-full max-w-7xl px-4 sm:px-6 lg:pb-6">
          {/* slate → neutral：slate 是带蓝调的灰，与本设计系统的中性 zinc 灰不同族，
              两者同屏时冷暖不一致。全站统一到 neutral。
              slate → neutral: slate is a blue-tinted grey from a different family than
              this system's neutral zinc greys, and the two read as mismatched
              temperatures side by side. Unified on neutral throughout. */}
          <div className="relative flex flex-wrap items-center justify-center gap-x-5 gap-y-2 border-t border-white/[0.06] pt-5 text-xs text-neutral-500">
            <FestivalGround sit />
            <span>© {new Date().getFullYear()} PRISMX</span>
            {(['terms', 'privacy', 'risk'] as const).map((d) => (
              <NavLink key={d} to={`/${d}`} className="transition-colors hover:text-neutral-300">
                {t(`legal.${d}.title`)}
              </NavLink>
            ))}
            <NavLink to="/support" className="transition-colors hover:text-neutral-300">
              {t('nav.support')}
            </NavLink>
            {/* 社交入口接在这一行末尾而不是自成一行：这排图标在信息层级上和
                「条款/客服」是同一档的次要链接，另起一行会把它抬成一个独立区块，
                与这条页脚刻意做轻的初衷相反。一个都没配时组件自己不渲染。
                The social row joins this line rather than getting its own: these
                icons sit at the same level as the terms/support links, and a
                separate row would promote them into a block of their own, against
                the point of a deliberately featherweight footer. The component
                renders nothing when no platform is configured. */}
            <SocialLinks className="gap-3" size={15} />
          </div>
        </footer>
        )}

        {/* 移动端底部导航栏 / mobile bottom nav */}
        <nav ref={setTabbarRef} className="lg-tabbar lg:hidden" aria-label={t('nav.primary')}>
          <div className="lg-tabbar-inner">
            {mobileTabs.map((tab) => (
              <TabItem key={tab.to} to={tab.to} icon={tab.icon} label={tab.label} />
            ))}
            <button
              type="button"
              className={`lg-tab ${moreActive ? 'on' : ''}`}
              onClick={() => {
                setMoreOpen(true)
                onMoreOpen?.(moreItems.map((it) => it.to))
              }}
              aria-label={t('nav.more')}
              aria-haspopup="dialog"
              aria-expanded={moreOpen}
            >
              <span className="lg-ico">
                <TabIcon name="more" />
              </span>
              <span className="lg-tab-label leading-none">{t('nav.more')}</span>
            </button>
          </div>
        </nav>

        {/* 「其他」弹出面板 / "More" bottom sheet
            遮罩是独立的一层（拖动时单独变淡），只有顶部把手行起拖。
            The scrim is its own layer (it fades on its own during a drag); only the
            handle row starts a drag. */}
        {moreSheet.shown && (
          <div className={`lg-sheet-overlay lg:hidden${moreSheet.closing ? ' closing' : ''}`}>
            <div ref={moreScrimRef} className="lg-sheet-scrim" onClick={() => setMoreOpen(false)} />
            <div
              ref={moreSheetRef}
              className="lg-sheet"
              onClick={(e) => e.stopPropagation()}
              role="dialog"
              aria-modal="true"
              aria-label={t('nav.more')}
              tabIndex={-1}
            >
              <div className="lg-sheet-grab" {...moreDrag}>
                <div className="lg-sheet-handle" />
              </div>
              <div className="lg-sheet-grid">
                {moreItems.map((it) => (
                  <NavLink
                    key={it.to}
                    to={it.to}
                    className={({ isActive }) => `lg-sheet-item ${isActive || ('match' in it && isOn(it)) ? 'on' : ''}`}
                    // 点的就是当前页：路径不变，上面「路由切换时关闭」不会触发，面板原样挂着，
                    // 像是点了没反应。直接收起，且不做同址导航（那会 replace 掉面板的返回占位）。
                    // Tapping the current page: the path doesn't change, so the close-on-navigation
                    // effect never fires and the sheet just stays — a tap that seems to do nothing.
                    // Close it, and skip the same-path navigation (it would replace the sheet's
                    // back placeholder).
                    onClick={(e) => {
                      if (location.pathname === it.to || ('match' in it && isOn(it))) {
                        e.preventDefault()
                        setMoreOpen(false)
                      }
                    }}
                  >
                    <TabIcon name={it.icon} />
                    <span>{it.label}</span>
                  </NavLink>
                ))}
              </div>
              <div className="mt-3 flex items-center justify-between px-1 text-sm text-neutral-300">
                <span>{t('netSignal.language')}</span>
                <LanguageToggle placement="up" />
              </div>
              <button type="button" className="lg-sheet-logout" onClick={() => setConfirmLogout(true)}>
                {t('nav.logout')}
              </button>
            </div>
          </div>
        )}

        {confirmLogout && (
          <ConfirmModal
            title={t('nav.logout')}
            message={t('nav.logoutConfirm')}
            confirmLabel={t('nav.logout')}
            danger
            onConfirm={handleLogout}
            onCancel={() => setConfirmLogout(false)}
          />
        )}

        <AnnouncementPopup />
        <LiveRegions />
      </div>
    </LiveProvider>
  )
}
