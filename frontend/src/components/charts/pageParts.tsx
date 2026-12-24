// 行情图表页的小件：只在自己这一层订阅高频数据，页面本体不跟着重渲染 / chart page parts that subscribe to fast data on their own, so the page itself does not re-render
import { useSyncExternalStore, useMemo, useRef, type ComponentProps, type ReactNode, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { useGlobalQuote } from '../../store/live'
import SymbolHeader from './SymbolHeader'
import PositionsDock from './PositionsDock'
import type { IndLayout } from './ind/types'
import { normalizeLayout } from './ind/store'
import { CHART_TYPE_GROUPS } from './chartPrefs'
import type { Quote } from '../../api/types'
import type { Side } from '../order/useOrderForm'
import type { CandleColors as DwCandle } from './chartConfig'
import { useVisualViewportVars } from '../order/useVisualViewportVars'
import { fmtPx } from './v2/fmt'
import { EMPTY } from '../../utils/format'
import { useScopedPositions, useScopedPendingOrders, type PaneInfo } from './ChartPane'
import type { CompareHandle } from './compare/useCompare'
import DataWindow from './datawin/DataWindow'

// ── 高频数据下放 / high-frequency data pushed down ──────────────────────────────
// 本页以前在顶层订阅全部报价（全站 + 按账户）、持仓与挂单：任何一个品种跳一下价、
// 任何一张仓位的浮盈动一下，整页——图表外壳、工具条、自选、下单票、停靠区——全部
// 重渲染。现在顶层只订阅「低频」的东西（账户、订单、当前品种的价格精度），报价与
// 持仓由真正要用它们的叶子组件各自订阅：下单票自己读按账户报价、报价条 / 交易条按
// 当前品种读一条全站报价、持仓标记层与停靠区自己读持仓并按账户过滤。图上的持仓线、
// 挂单线照旧随推送实时更新——它们的订阅只是挪进了 LiveOverlay。
// This page used to subscribe at the top to every quote (site-wide and per
// account), positions and pending orders, so any symbol ticking or any position's
// P/L moving re-rendered everything — chart shell, toolbar, watchlist, ticket, dock.
// The top level now subscribes only to low-frequency data (accounts, orders, the
// active symbol's precision); quotes and positions are read by the leaves that use
// them. The on-chart position / pending lines still update live — their
// subscription simply moved into LiveOverlay.

// 全部品种的「品种:精度」签名：只有新品种出现、或券商精度变了它才变，于是
// digitsFor 不会因为每一跳价换新引用。/ A "symbol:digits" signature over all quotes;
// it changes only when a symbol appears or a broker's precision changes, so
// digitsFor keeps its identity across ticks.
export function digitsSignature(quotes: Record<string, Quote>): string {
  let sig = ''
  for (const k in quotes) sig += `${k}:${quotes[k]?.digits ?? ''}|`
  return sig
}
type DockProps = Omit<ComponentProps<typeof PositionsDock>, 'positions' | 'pendingOrders'> & { scopeLogin: string | null }
export function LiveDock({ scopeLogin, ...rest }: DockProps) {
  const positions = useScopedPositions(scopeLogin)
  const pendingOrders = useScopedPendingOrders(scopeLogin)
  return <PositionsDock {...rest} positions={positions} pendingOrders={pendingOrders} />
}

// 只渲染持仓数的小叶子（工具条按钮 / 抽屉抬头）/ a leaf that renders just the count
export function PositionsCount({ scopeLogin }: { scopeLogin: string | null }) {
  return <>{useScopedPositions(scopeLogin).length}</>
}
// 专业版图标上的持仓数角标：0 时不画 / the pro icons' position-count badge, hidden at 0
export function PositionsBadge({ scopeLogin, className }: { scopeLogin: string | null; className: string }) {
  const n = useScopedPositions(scopeLogin).length
  return n > 0 ? <b className={className}>{n}</b> : null
}

// 报价条：只订阅当前品种那一条全站报价 / quote strip reading just the active symbol's quote
export function LiveSymbolHeader(props: Omit<ComponentProps<typeof SymbolHeader>, 'bid' | 'ask'>) {
  const q = useGlobalQuote(props.symbol)
  return <SymbolHeader {...props} bid={q?.bid ?? null} ask={q?.ask ?? null} />
}

// 多图里 1–3 号格的指标：格子自己存 {list, panes, mainH}，收藏 / 最近 / 模板 / 默认参数仍跟全局走。
// 按原始对象缓存洗过的结果，别的格子一变不会让这一格的指标列表换引用（否则引擎会白白重算）。
// Indicators of cells 1–3: each stores its own {list, panes, mainH}; favourites / recent / templates /
// defaults stay global. Normalised results are cached by the raw object, so another cell's change doesn't
// give this cell a new list identity (the engine would recompute for nothing).
const indNormCache = new WeakMap<object, IndLayout>()
export function paneIndOf(global: IndLayout, raw: unknown, merged: WeakMap<object, { g: IndLayout; v: IndLayout }>): IndLayout {
  if (!raw || typeof raw !== 'object') return global
  let n = indNormCache.get(raw)
  if (!n) { n = normalizeLayout(raw); indNormCache.set(raw, n) }
  const hit = merged.get(raw)
  if (hit && hit.g === global) return hit.v
  const v: IndLayout = { ...global, list: n.list, panes: n.panes, mainH: n.mainH }
  merged.set(raw, { g: global, v })
  return v
}
export const indPart = (l: IndLayout) => ({ list: l.list, panes: l.panes, mainH: l.mainH })
export const CHART_TYPES: ReadonlySet<string> = new Set(CHART_TYPE_GROUPS.flat())

// 数据窗口（当前格）：对比品种的值来自 useCompare 的行仓库（十字线那根），隐藏的不列
// The data window (active cell): compare values come from useCompare's row store (the crosshair bar); hidden ones are skipped
const NO_ROWS = { rows: [], leftInset: 0 }
const noSub = () => () => {}
export function LiveDataWindow({ info, timezone, candle }: { info: PaneInfo; timezone: string; candle: DwCandle }) {
  const cmp: CompareHandle | null = info.compare
  const snap = useSyncExternalStore(cmp ? cmp.rows.subscribe : noSub, cmp ? cmp.rows.get : () => NO_ROWS)
  const compare = useMemo(
    () => snap.rows.filter((r) => !r.hidden).map((r) => ({ symbol: r.symbol, color: r.color, value: r.value, decimals: r.digits })),
    [snap],
  )
  if (!info.ohlcStore || !info.legendStore) return null
  return (
    <DataWindow ohlcStore={info.ohlcStore} legendStore={info.legendStore} list={info.list} symbol={info.symbol} interval={info.interval}
      decimals={info.decimals} timezone={timezone} candle={candle} compare={compare} />
  )
}

// 快速下单弹窗的外框：标题和关闭钮钉在上面，内容比屏幕（或键盘以上那一块）长时只滚下面，关闭钮永远点得到。
// The quick-order frame: the head stays put and only the body scrolls when the content is taller than the visible area.
export function TicketFrame({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useVisualViewportVars(ref)
  return <div ref={ref} className="dsh-ch-tkp-f">{children}</div>
}

// 手机端底部交易条：卖 | 点差 | 买。自己订阅当前品种的报价，跳价只重画这一条。
// Mobile trade bar: sell | spread | buy. Subscribes to the active symbol's quote itself,
// so a tick repaints just this bar.
export function MobileTradeBar({ barRef, symbol, decimals, lastPrice, onTrade, quotesDown }: {
  barRef?: RefObject<HTMLDivElement>
  symbol: string
  decimals: number
  lastPrice: number
  onTrade: (side: Side, el?: HTMLElement | null) => void
  quotesDown: boolean
}) {
  const { t } = useTranslation()
  const q = useGlobalQuote(symbol)
  const px = (v: number | null | undefined) => fmtPx(v != null ? v : lastPrice || null, decimals)
  const spreadPts = q && q.ask >= q.bid ? Math.round((q.ask - q.bid) * Math.pow(10, decimals)) : null
  // 2.0：玻璃买卖条（样稿 .ch-tbar）：卖出 | 点差 | 买入，「卖出 / 买入」和价格在各自的按钮里居中
  // 2.0: the glass trade bar (the sample's .ch-tbar): sell | spread | buy, centred in each button
  return (
    <div ref={barRef} className={`term-mbar dsh-ch-tbar dsh-lq-bar ${quotesDown ? 'quotes-down' : ''}`}>
      {/* 断线只能写在这里（手机报价头不写状态）/ the disconnect is stated here on phones */}
      {quotesDown && <p className="term-mbar-down">{t('charts.quotesDown')}</p>}
      {/* 包一层：中等宽度上整条长成下单弹窗时，引擎把它的内容抄进变形用的影子里，靠这层排版
          A wrapper: at mid widths the engine copies the bar into the morph ghost, and this layer lays it out there */}
      <div className="dsh-tb-in">
        <button type="button" className="sell" data-lq="pill" data-lq-live="" data-lq-refract="0" aria-haspopup="dialog" onClick={(e) => onTrade('SELL', e.currentTarget)}>
          <small>{t('charts.ticket.sell')}</small>
          <b className="num">{px(q?.bid)}</b>
        </button>
        <div className="sp"><b className="num">{spreadPts ?? EMPTY}</b><small>{t('charts.ticket.spreadUnit')}</small></div>
        <button type="button" className="buy" data-lq="pill" data-lq-live="" data-lq-refract="0" aria-haspopup="dialog" onClick={(e) => onTrade('BUY', e.currentTarget)}>
          <small>{t('charts.ticket.buy')}</small>
          <b className="num">{px(q?.ask)}</b>
        </button>
      </div>
    </div>
  )
}
