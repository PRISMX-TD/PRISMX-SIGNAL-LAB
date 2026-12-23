// 专业版终端的布局偏好：用哪套界面、右侧开着哪个面板、面板宽度、交易面板高度与开合。
// 单独存在 chartv2 / pro 一个键里，不进 ChartPrefs（模板只管图表外观，不该带走窗口布局）。
// Pro terminal layout prefs: which shell, the open right-side widget, its width, and the
// trading panel's height / open state. Stored under its own chartv2 / pro key, not in
// ChartPrefs (templates carry the chart's look, never the window layout).
import { useCallback, useMemo, useRef } from 'react'
import { usePrefs } from '../../../store/prefs'
import { CHART_PREFS_NS } from '../useChartPrefs'

export const PRO_PREFS_KEY = 'pro'

export type ProLayout = 'classic' | 'pro'
// data = 数据窗口，tree = 画线对象树（阶段 6）/ data = data window, tree = drawing object tree (phase 6)
// details = 品种详情单独一页（自选页下半截的同一张卡，占满整个面板）/ details = the symbol card on a page of its own
export type ProWidget = 'watch' | 'details' | 'trade' | 'alerts' | 'data' | 'tree'
export const PRO_WIDGETS: readonly ProWidget[] = ['watch', 'details', 'trade', 'alerts', 'data', 'tree']

export interface ProPrefs {
  layout: ProLayout
  // null = 右侧面板收起 / null = the side panel is collapsed
  widget: ProWidget | null
  panelW: number
  dockOpen: boolean
  dockH: number
  // 专注模式：收起画线竖轨、右侧面板与交易面板 / focus mode: hide the rail, side panel and trading panel
  focus: boolean
  // 自选表显示哪些列：趋势格、最新价 / which watchlist columns show: trend cells, last price
  wlTrend: boolean
  wlPrice: boolean
  // 品种详情卡里「交易时段」「合约规格」两段是否展开（收起后刷新也记得）
  // Whether the symbol card's sessions / spec sections are expanded (a collapse survives a reload)
  metaSess: boolean
  metaSpec: boolean
  // 详情卡「技术指标」「区间表现」两段是否展开；techTf 是技术指标用的周期，chart = 跟随图表
  // Whether the card's technicals / performance sections are expanded; techTf is the technicals
  // timeframe, chart = follow the chart
  metaTech: boolean
  metaPerf: boolean
  techTf: string
  // 自选页里详情卡占面板高度的百分比（拖分隔条改）；0 = 收起，只留行情列表
  // The detail card's share of the watchlist panel height (drag the divider); 0 = collapsed, list only
  detPct: number
  // 手机横屏左边那条画线栏：照 TradingView 默认常驻，可收起并记住
  // The draw rail on a phone in landscape: always there by default as in TradingView; folding it is remembered
  landRail: boolean
}

const TECH_TF_CODES = ['chart', '5', '15', '30', '60', '240', 'D', 'W']

// 手机横着拿：高度只有三四百，版面照 TradingView 换成一条平的顶栏 + 左画线栏 + 右图标栏（CSS 在 v2-pro.css 的 .pt-land）。
// min-width 防的是竖屏弹出键盘：视口变矮、宽大于高，浏览器也会报成横屏。
// Phone held in landscape: only 300–400px tall, so the shell becomes TradingView's: one flat toolbar, draw rail left, icon
// strip right (.pt-land in v2-pro.css). min-width guards the portrait keyboard case, where the shrunken viewport also reports landscape.
export const PRO_LAND_MQ = '(orientation: landscape) and (min-width: 560px) and (max-width: 1023.98px) and (max-height: 540px)'

export const PANEL_MIN = 260
export const PANEL_MAX = 520
export const DOCK_MIN = 140
export const DOCK_MAX = 520
export const DET_MAX = 80
// 拖到这个百分比以下就收起详情卡 / dragging below this share collapses the card
export const DET_SNAP = 12

export const DEFAULT_PRO_PREFS: ProPrefs = {
  layout: 'classic',
  widget: 'watch',
  panelW: 312,
  dockOpen: true,
  dockH: 220,
  focus: false,
  wlTrend: true,
  wlPrice: true,
  metaSess: true,
  metaSpec: true,
  metaTech: true,
  metaPerf: true,
  techTf: 'chart',
  detPct: 55,
  landRail: true,
}

const clamp = (v: unknown, d: number, lo: number, hi: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(hi, Math.max(lo, v))) : d

export const clampDet = (v: number) => { const p = Math.round(Math.min(DET_MAX, Math.max(0, v))); return p < DET_SNAP ? 0 : p }

export function normalizeProPrefs(raw: unknown): ProPrefs {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const d = DEFAULT_PRO_PREFS
  return {
    layout: r.layout === 'pro' ? 'pro' : 'classic',
    widget: r.widget === null ? null : PRO_WIDGETS.includes(r.widget as ProWidget) ? (r.widget as ProWidget) : d.widget,
    panelW: clamp(r.panelW, d.panelW, PANEL_MIN, PANEL_MAX),
    dockOpen: typeof r.dockOpen === 'boolean' ? r.dockOpen : d.dockOpen,
    dockH: clamp(r.dockH, d.dockH, DOCK_MIN, DOCK_MAX),
    focus: typeof r.focus === 'boolean' ? r.focus : d.focus,
    wlTrend: typeof r.wlTrend === 'boolean' ? r.wlTrend : d.wlTrend,
    wlPrice: typeof r.wlPrice === 'boolean' ? r.wlPrice : d.wlPrice,
    metaSess: typeof r.metaSess === 'boolean' ? r.metaSess : d.metaSess,
    metaSpec: typeof r.metaSpec === 'boolean' ? r.metaSpec : d.metaSpec,
    metaTech: typeof r.metaTech === 'boolean' ? r.metaTech : d.metaTech,
    metaPerf: typeof r.metaPerf === 'boolean' ? r.metaPerf : d.metaPerf,
    techTf: typeof r.techTf === 'string' && TECH_TF_CODES.includes(r.techTf) ? r.techTf : d.techTf,
    detPct: clampDet(clamp(r.detPct, d.detPct, 0, DET_MAX)),
    landRail: typeof r.landRail === 'boolean' ? r.landRail : d.landRail,
  }
}

export function useProPrefs(): [ProPrefs, (u: Partial<ProPrefs> | ((p: ProPrefs) => ProPrefs)) => void] {
  const { getPref, setPref } = usePrefs()
  const raw = getPref<unknown>(CHART_PREFS_NS, PRO_PREFS_KEY, null)
  const prefs = useMemo(() => normalizeProPrefs(raw), [raw])
  const ref = useRef(prefs)
  ref.current = prefs
  const update = useCallback((u: Partial<ProPrefs> | ((p: ProPrefs) => ProPrefs)) => {
    const next = typeof u === 'function' ? u(ref.current) : { ...ref.current, ...u }
    ref.current = next
    setPref(CHART_PREFS_NS, PRO_PREFS_KEY, next)
  }, [setPref])
  return [prefs, update]
}
