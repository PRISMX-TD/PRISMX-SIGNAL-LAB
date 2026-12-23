// 专业版终端顶栏（2.0 照样稿「专业版终端」）。桌面一行，一组按钮一颗玻璃胶囊：导航 ┊ 品种（点开命令面板搜品种）┊
// 常用周期 · 更多周期 ┊ 图表类型 · 布局 · 对比 · 回放 ┊ 指标 · 警报 ……… 搜索 ┊ 设置 · 截图 · 专注 · 全屏 ┊ 经典版。
// 手机两行：第一行 导航 · 品种与价格 · 警报 · 更多；第二行周期分段 + 图表类型 · 布局 · 对比 · 回放。
// 跳价只重渲染价格那一小块（ProPrice 自己订阅当前品种报价）。
// Pro terminal top bar (2.0, after the pro-terminal sample). Desktop is one row with one glass capsule per
// group: nav ┊ symbol (opens the command palette on symbols) ┊ favourite intervals · more ┊ chart type ·
// layout · compare · replay ┊ indicators · alerts ……… search ┊ settings · screenshot · focus · fullscreen ┊
// classic. Phone, two rows: nav · symbol & price · alerts · more; then the interval segment + chart type ·
// layout · compare · replay. A tick repaints only ProPrice.
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isRtl } from '../../../i18n'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../../../store/auth'
import { useGlobalQuote } from '../../../store/live'
import SymbolLogo from './SymbolLogo'
import { displaySymbol } from '../../../api/utils'
import { EMPTY } from '../../../utils/format'
import ChartPopover from '../ChartPopover'
import IntervalMenu from '../IntervalMenu'
import ChartTypeMenu from '../ChartTypeMenu'
import { intervalLabel } from '../intervals'
import type { ChartType } from '../chartPrefs'
import type { DayStats } from '../SymbolHeader'
import LQ from '../../../lib/liquid/liquid.js'
import { LOGO_SRC, LOGO_SRCSET } from '../../Logo'
import type { ProLayout } from './proPrefs'
import {
  IcBell2, IcCalendar, IcChevron, IcClassic, IcCollapse, IcFull, IcFx, IcHome, IcKeyboard, IcMore, IcOrders,
  IcSearch, IcShot, IcSignal, IcSliders, IcTrophy, IcZen,
} from './icons'

interface Props {
  desktop: boolean
  // 手机横着拿：两排并成一排（.pt-land）/ phone in landscape: both rows merge into one (.pt-land)
  land?: boolean
  symbol: string
  interval: string
  digits: number
  dayStats: DayStats | null
  fallbackPrice: number
  quotesDown: boolean
  favIntervals: string[]
  onInterval: (code: string) => void
  onFavIntervals: (codes: string[]) => void
  chartType: ChartType
  onChartType: (t: ChartType) => void
  onIndicators: () => void
  onAlerts: () => void
  alertCount: number
  onCommand: () => void
  onSymbol: () => void
  onShot: () => void
  onSettings: () => void
  onKeys: () => void
  focus: boolean
  onFocus: () => void
  fullscreen: boolean
  onFullscreen: () => void
  onLayout: (l: ProLayout) => void
  // 多图布局按钮（≥768px 才有；阶段 6）/ the multi-chart layout button (≥768px only; phase 6)
  layoutMenu?: React.ReactNode
  // 对比 / 回放按钮（当前格，阶段 6）/ compare / replay buttons (the active cell, phase 6)
  tools?: React.ReactNode
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)

// 2.0（样稿「专业版终端」）：一组按钮一颗玻璃胶囊（代替 TradingView 的竖分隔线），胶囊用液态玻璃引擎的 bar。
// 周期是一条带透镜选中块的分段，选中块在按钮之间弹簧滑动（LQ.lens）。
// 2.0 (the pro-terminal sample): one glass capsule per button group (instead of TradingView's rules), mounted by
// the liquid-glass engine as bars. The intervals are a segmented row whose lens thumb springs between buttons.
const GLASS = { 'data-lq': 'bar', 'data-lq-refract': '0' } as const

function TfSeg({ value, options, onChange, label, reveal = false }: { value: string; options: { value: string; label: string }[]; onChange: (v: string) => void; label: string; reveal?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el || el.classList.contains('lq-track')) return
    LQ.lens(el, { items: 'button', bar: el.closest('[data-lq]') || el, growX: 4, growY: 4, barGrow: 3 })
  }, [])
  // 横屏时周期这一段最窄，选中的可能在看不见的那头：滚到露出来
  // In landscape the segment is at its narrowest and the selection can sit out of view: scroll it in
  useEffect(() => {
    const el = ref.current, on = el?.querySelector<HTMLElement>('button.on')
    if (!reveal || !el || !on) return
    const show = () => { el.scrollLeft = on.offsetLeft - (el.clientWidth - on.offsetWidth) / 2 }
    show()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(show)
    ro.observe(el)
    return () => ro.disconnect()
  }, [reveal, value])
  return (
    <div ref={ref} className="pt-ivs dsh-pt-tfs no-sb" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={o.value === value} className={o.value === value ? 'on' : undefined} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

export default function ProTopBar(p: Props) {
  const { t, i18n } = useTranslation()
  const tt = (k: string, o?: Record<string, unknown>) => String(t(k, o))
  // 阿拉伯语：外框照 TradingView 不镜像（dir=ltr），这一块的文字恢复从右往左 / Arabic: the frame stays LTR like TradingView's; this block's text goes back to RTL
  const uiDir = isRtl(i18n.language) ? 'rtl' : 'ltr'
  const ivOptions = useMemo(() => {
    const codes = p.favIntervals.includes(p.interval) ? p.favIntervals : [...p.favIntervals, p.interval]
    return codes.map((c) => ({ value: c, label: intervalLabel(c) }))
  }, [p.favIntervals, p.interval])
  if (!p.desktop) return <MobileBar {...p} ivOptions={ivOptions} />

  // 桌面（照样稿）：菜单 ┊ 品种 ┊ 周期 · 更多周期 ┊ 图表类型 · 布局 · 对比 · 回放 ┊ 指标 · 警报 …… 搜索 ┊ 设置 · 截图 · 专注 · 全屏 ┊ 经典版。
  // 实时价不放顶栏（图上图例和右侧详情卡都有）。
  // Desktop (as the sample): menu ┊ symbol ┊ intervals · more ┊ chart type · layout · compare · replay ┊
  // indicators · alerts …… search ┊ settings · screenshot · focus · fullscreen ┊ classic. No live price up here.
  return (
    <header className="pt-top dsh-pt-top" dir={uiDir}>
      <div className="dsh-pt-g dsh-pt-gid">
        <AppMenu onLayout={p.onLayout} onKeys={p.onKeys} />
      </div>
      <div className="dsh-pt-g dsh-pt-gs" {...GLASS}>
        <button type="button" className="pt-sym dsh-pt-sym" onClick={p.onSymbol} title={tt('charts.pro.cmd.symbolTip')} aria-haspopup="dialog">
          {p.symbol && <SymbolLogo symbol={p.symbol} size={20} className="dsh-pt-glyph" />}
          <b className="pt-sym-name">{p.symbol || EMPTY}</b>
          <IcChevron size={13} className="dsh-pt-dn" />
        </button>
      </div>
      <div className="dsh-pt-strip no-sb" role="toolbar" aria-label={tt('charts.pro.toolbar')}>
        <div className="dsh-pt-g dsh-pt-tf" {...GLASS}>
          <TfSeg value={p.interval} options={ivOptions} onChange={p.onInterval} label={tt('charts.pro.interval')} />
          <IntervalMenu value={p.interval} onChange={p.onInterval} favorites={p.favIntervals} onFavorites={p.onFavIntervals} />
        </div>
        <div className="dsh-pt-g dsh-pt-ch" {...GLASS}>
          <ChartTypeMenu value={p.chartType} onChange={p.onChartType} />
          {p.layoutMenu}
          {p.tools}
        </div>
        <div className="dsh-pt-g dsh-pt-in" {...GLASS}>
          <button type="button" className="pt-btn dsh-pt-tl" onClick={p.onIndicators} title={tt('charts.indicators.button')}>
            <span className="dsh-pt-fx" aria-hidden>ƒx</span><span className="dsh-pt-w">{tt('charts.indicators.short')}</span>
          </button>
          <button type="button" className="pt-btn dsh-pt-tl" onClick={p.onAlerts} title={`${tt('charts.alert.manager')} (Alt+A)`}>
            <IcBell2 size={18} /><span className="dsh-pt-w">{tt('charts.pro.alerts')}</span>
            {p.alertCount > 0 && <b className="pt-count dsh-pt-n num">{p.alertCount}</b>}
          </button>
        </div>
      </div>
      <button type="button" className="dsh-pt-g dsh-pt-q" {...GLASS} data-lq-live="" onClick={p.onCommand} title={`${tt('charts.pro.cmd.open')} (${isMac ? '⌘' : 'Ctrl'}+K)`} aria-label={tt('charts.pro.cmd.open')} aria-haspopup="dialog">
        <IcSearch size={16} />
        <span>{tt('charts.pro.cmd.open')}</span>
        <kbd>{isMac ? '⌘' : 'Ctrl'} K</kbd>
      </button>
      <div className="dsh-pt-g dsh-pt-act" {...GLASS}>
        <button type="button" className="dsh-pt-i" onClick={p.onSettings} title={tt('charts.settings.title')} aria-label={tt('charts.settings.title')} aria-haspopup="dialog"><IcSliders size={18} /></button>
        <button type="button" className="dsh-pt-i" onClick={p.onShot} title={`${tt('charts.shot.save')} (Ctrl+Alt+S)`} aria-label={tt('charts.shot.save')}><IcShot size={18} /></button>
        <button type="button" className={`dsh-pt-i ${p.focus ? 'on' : ''}`} onClick={p.onFocus} aria-pressed={p.focus} title={tt(p.focus ? 'charts.pro.focusOff' : 'charts.pro.focusOn')} aria-label={tt('charts.pro.focus')}><IcZen size={18} /></button>
        <button type="button" className="dsh-pt-i" onClick={p.onFullscreen} aria-pressed={p.fullscreen} title={tt(p.fullscreen ? 'charts.fullscreen.exit' : 'charts.fullscreen.enter')} aria-label={tt(p.fullscreen ? 'charts.fullscreen.exit' : 'charts.fullscreen.enter')}>
          {p.fullscreen ? <IcCollapse size={18} /> : <IcFull size={18} />}
        </button>
      </div>
      <button type="button" className="dsh-pt-g dsh-pt-c" {...GLASS} data-lq-live="" onClick={() => p.onLayout('classic')} title={tt('charts.pro.toClassic')}>
        {tt('charts.pro.classic')}
      </button>
    </header>
  )
}

// 手机（照样稿）：第一行 菜单 ┊ 品种 + 现价 + 涨跌 ┊ 警报 · 更多；第二行 周期分段（透镜）· 更多周期 ┊ 图表类型 · 布局 · 对比 · 回放。
// 指标在底部玻璃栏（「指标」），顶栏不再重复。
// Phone (as the sample): menu ┊ symbol + price + change ┊ alerts · more; then the interval segment (lens) ·
// more intervals ┊ chart type · layout · compare · replay. Indicators live in the bottom glass bar.
function MobileBar(p: Props & { ivOptions: { value: string; label: string }[] }) {
  const { t } = useTranslation()
  const tt = (k: string) => String(t(k))
  const moreRef = useRef<HTMLButtonElement>(null)
  const [more, setMore] = useState(false)
  const pick = (fn: () => void) => () => { setMore(false); fn() }
  return (
    <header className="pt-top pt-top--m dsh-pt-top dsh-pt-topm">
      <div className="pt-top-row dsh-pt-row">
        <div className="dsh-pt-g dsh-pt-gid">
          <AppMenu onLayout={p.onLayout} onKeys={null} />
        </div>
        <div className="dsh-pt-g dsh-pt-gs" {...GLASS}>
          <button type="button" className="pt-sym dsh-pt-sym" onClick={p.onSymbol} aria-haspopup="dialog">
            {p.symbol && <SymbolLogo symbol={p.symbol} size={26} className="dsh-pt-glyph" />}
            <b className="pt-sym-name">{p.symbol || EMPTY}</b>
            <ProPrice symbol={p.symbol} digits={p.digits} dayStats={p.dayStats} fallback={p.fallbackPrice} down={p.quotesDown} compact />
            <IcChevron size={13} className="dsh-pt-dn" />
          </button>
        </div>
        <div className="dsh-pt-g dsh-pt-act" {...GLASS}>
          <button type="button" className="dsh-pt-i" onClick={p.onAlerts} aria-label={tt('charts.alert.manager')}>
            <IcBell2 size={20} />
            {p.alertCount > 0 && <b className="pt-dot-count dsh-pt-badge num">{p.alertCount}</b>}
          </button>
          <button ref={moreRef} type="button" className={`dsh-pt-i ${more ? 'on' : ''}`} onClick={() => setMore((v) => !v)} aria-label={tt('charts.pro.more')} aria-haspopup="menu" aria-expanded={more}>
            <IcMore size={20} />
          </button>
        </div>
        <ChartPopover open={more} onClose={() => setMore(false)} anchorRef={moreRef} width={232} align="end" label={tt('charts.pro.more')} className="pt-menu">
          <div className="pt-menu-list" role="menu">
            <MenuItem icon={<IcSearch />} label={tt('charts.pro.cmd.open')} onClick={pick(p.onCommand)} />
            <MenuItem icon={<IcShot />} label={tt('charts.shot.save')} onClick={pick(p.onShot)} />
            <MenuItem icon={<IcSliders />} label={tt('charts.settings.title')} onClick={pick(p.onSettings)} />
            <MenuItem icon={<IcFull />} label={tt('charts.fullscreen.enter')} onClick={pick(p.onFullscreen)} />
            <hr />
            <MenuItem icon={<IcClassic />} label={tt('charts.pro.toClassic')} onClick={pick(() => p.onLayout('classic'))} />
          </div>
        </ChartPopover>
      </div>
      <div className="pt-top-row pt-top-row--tools dsh-pt-row dsh-pt-strip">
        <div className="dsh-pt-g dsh-pt-tf" {...GLASS}>
          <TfSeg value={p.interval} options={p.ivOptions} onChange={p.onInterval} label={tt('charts.pro.interval')} reveal={p.land} />
          <IntervalMenu value={p.interval} onChange={p.onInterval} favorites={p.favIntervals} onFavorites={p.onFavIntervals} />
        </div>
        <div className="dsh-pt-g dsh-pt-ch" {...GLASS}>
          <ChartTypeMenu value={p.chartType} onChange={p.onChartType} />
          {p.layoutMenu}
          {p.tools}
          <button type="button" className="pt-icon dsh-pt-fxi" onClick={p.onIndicators} aria-label={tt('charts.indicators.button')}><IcFx size={17} /></button>
        </div>
      </div>
    </header>
  )
}

// 左上角导航：回到站内其它页面，或切回经典版。专业版盖住了全站顶栏，这里是出口。2.0 按钮是品牌标 + 小箭头（样稿 .cap-app）。
// Top-left navigation: the way back to the app's other pages or the classic layout. The pro terminal covers
// the site header, so this is the exit. In 2.0 the button is the brand mark + a chevron (the sample's .cap-app).
function AppMenu({ onLayout, onKeys }: { onLayout: (l: ProLayout) => void; onKeys: (() => void) | null }) {
  const { t } = useTranslation()
  const tt = (k: string) => String(t(k))
  const nav = useNavigate()
  const { user } = useAuth()
  const ref = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const arena = user?.gamificationVisible ? '/achievements' : user?.leaderboardVisible ? '/leaderboard' : user?.competitionsVisible ? '/competitions' : '/lucky'
  const go = (to: string) => () => { setOpen(false); nav(to) }
  return (
    <>
      <button ref={ref} type="button" className={`pt-apps dsh-pt-app ${open ? 'on' : ''}`} onClick={() => setOpen((v) => !v)} aria-label={tt('charts.pro.menu')} aria-haspopup="menu" aria-expanded={open}>
        <span className="dsh-pt-mark" aria-hidden><img src={LOGO_SRC} srcSet={LOGO_SRCSET} sizes="40px" alt="" draggable={false} /></span>
        <IcChevron size={13} className="dsh-pt-dn" />
      </button>
      <ChartPopover open={open} onClose={() => setOpen(false)} anchorRef={ref} width={236} label={tt('charts.pro.menu')} className="pt-menu">
        <div className="pt-menu-list" role="menu">
          <p className="pt-menu-cap">{tt('charts.pro.name')}</p>
          <MenuItem icon={<IcSignal />} label={tt('nav.signals')} onClick={go('/app')} />
          <MenuItem icon={<IcHome />} label={tt('nav.dashboard')} onClick={go('/dashboard')} />
          <MenuItem icon={<IcOrders />} label={tt('nav.orders')} onClick={go('/orders')} />
          <MenuItem icon={<IcTrophy />} label={tt('nav.growth')} onClick={go(arena)} />
          <MenuItem icon={<IcCalendar />} label={tt('nav.calendar')} onClick={go('/calendar')} />
          <hr />
          {onKeys && <MenuItem icon={<IcKeyboard />} label={tt('charts.keys.title')} onClick={() => { setOpen(false); onKeys() }} />}
          <MenuItem icon={<IcClassic />} label={tt('charts.pro.toClassic')} onClick={() => { setOpen(false); onLayout('classic') }} />
        </div>
      </ChartPopover>
    </>
  )
}

export function MenuItem({ icon, label, onClick, hint }: { icon: React.ReactNode; label: string; onClick: () => void; hint?: string }) {
  return (
    <button type="button" role="menuitem" className="pt-menu-item" onClick={onClick}>
      <span>{label}</span>
      {hint && <kbd>{hint}</kbd>}
      {icon}
    </button>
  )
}

// 和自选表同一套品种图标；尺寸由 .pt-ava 各处的 CSS 决定 / same logos as the watchlist; CSS sizes it
export function SymAvatar({ symbol }: { symbol: string }) {
  return <SymbolLogo symbol={symbol} size={24} className="pt-ava" />
}

// 实时价：大字用 bid（与图上最新价、经典版报价条一致）+ 涨跌幅胶囊。只订阅当前品种一条报价。
// Live price: the bid (matching the chart's last price and the classic strip) + a change
// capsule. Subscribes to the active symbol's quote only.
function ProPrice({ symbol, digits, dayStats, fallback, down, compact = false }: { symbol: string; digits: number; dayStats: DayStats | null; fallback: number; down: boolean; compact?: boolean }) {
  const q = useGlobalQuote(symbol)
  const px = q?.bid ?? (fallback || null)
  const chg = dayStats?.changePct ?? null
  const up = chg != null && chg >= 0
  return (
    <span className={`pt-px ${compact ? 'compact' : ''} ${down ? 'down-feed' : ''}`} title={symbol ? displaySymbol(symbol) : undefined}>
      <span className="pt-px-v">{px == null ? EMPTY : px.toFixed(digits)}</span>
      <span className={`pt-chg ${chg == null ? '' : up ? 'up' : 'dn'}`}>{chg == null ? EMPTY : `${up ? '+' : ''}${(chg * 100).toFixed(2)}%`}</span>
    </span>
  )
}
