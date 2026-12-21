// 交易终端：自选品种列表（左栏 / 手机抽屉）/ Trading terminal: watchlist.
//
// 品种来自 EA 正在推送的活跃列表（useLive().activeSymbols），实时价来自全站
// 统一报价。价格按最近一次报价跳动方向上色（涨绿跌红）；价格下面一行是日内涨跌幅：
// 现价对前一交易日收盘（后端 /chart/day-refs 给每个品种的券商日开盘与前收，useDayChange
// 每 60 秒共享轮询一次；没有前收就对今开），红绿跟图表设置的涨跌提示色。旁边一条迷你走势
// 画的是**页面打开后收到的报价序列**——真实数据，只是窗口短；没收到两笔以上
// 之前空着，不编。点击整行切换主图品种。
// Symbols come from the EA's active list; live prices from the site-wide quote
// feed. The price is coloured by its last tick direction; under it sits the day
// change %: live bid vs the previous close (the backend's /chart/day-refs gives each
// symbol's broker-day open and previous close, polled once per 60 s by the shared
// useDayChange; today's open when there's no previous close), tinted with the chart's
// up/down cue colours. The sparkline plots the ticks received since the page opened
// (real data, short window; blank until there are at least two). Clicking a row
// switches the chart symbol.
//
// 渲染范围（2026-11-15）：面板本身不随报价重渲染。跳价簿（watchTicks.ts）跟着全站
// 报价 store 走，每一行（WatchRow）只订阅自己那个品种在簿里的那一格：一帧报价只
// 重渲染真正跳了价（或颜色该褪回）的那几行，迷你走势也只在自己的点变了才重算。
// 以前面板读整张报价表（Context），每一帧都把整张表连同每条走势的 min/max 重算一遍。
// Render scope (2026-11-15): the panel itself never re-renders for quotes. A tick book
// (watchTicks.ts) follows the site-wide quote store and each row (WatchRow) subscribes to
// its own symbol's cell, so a quote frame re-renders only the rows that ticked (or whose
// colour fades back) and a sparkline recomputes only when its own points change. The panel
// used to read the whole quote map (a context) and redo every row and sparkline per frame.
import { memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { useGlobalQuotesPeek, useGlobalQuotesSubscribe } from '../../store/live'
import { displaySymbol } from '../../api/utils'
import SymbolLogo from './pro/SymbolLogo'
import { FavoriteStar, useSymbolTabs } from '../signals/SymbolTabs'
import { onRovingKeyDown } from '../../utils/rovingTabs'
import { fmtPx } from './v2/fmt'
import { createWatchTicks, type Dir, type WatchTicks } from './watchTicks'
import { EMPTY } from '../../utils/format'
import type { ChartDayRef } from '../../api/types'
import { calcDayChange, fmtPct, useDayRefs, useDirColors } from './useDayChange'

// 侧栏图标：一个窗框，左边一条竖栏 / a sidebar glyph: a frame with a left rail
export function PanelIcon() {
  return (
    <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="4.5" width="17" height="15" rx="3.5" />
      <path d="M9.5 4.5v15" />
    </svg>
  )
}

interface Props {
  symbols: string[]
  active: string
  onSelect: (symbol: string) => void
  digitsFor: (symbol: string) => number
  className?: string
  // WebSocket 断线：价格停在最后一跳，变灰并在列表上方说明。/ WebSocket lost: prices freeze; grey them and say so.
  quotesDown?: boolean
  // 2.0 宽屏：标题右边的「收起行情栏」；不传就没有这颗钮 / 2.0 wide: the fold button beside the title
  onFold?: () => void
}

// 2.0：46 × 22 的迷你走势，颜色跟日内涨跌（样稿 .wl-sp）/ 2.0: a 46 × 22 sparkline tinted by the day change
const SPARK_W = 46
const SPARK_H = 22

export default function WatchlistPanel({ symbols, active, onSelect, digitsFor, quotesDown = false, className = '', onFold }: Props) {
  const { t } = useTranslation()
  // 跳价簿：挂载时先吃一次当前报价，之后全站报价 store 每更新一次就喂一次。簿只通知
  // 真正变了的那几个品种的行，面板本身不会因为跳价重渲染。
  // The tick book: seeded with the current quotes on mount, then fed on every quote-store
  // update. It notifies only the rows whose symbol changed; the panel never re-renders for a tick.
  const peekQuotes = useGlobalQuotesPeek()
  const subscribeQuotes = useGlobalQuotesSubscribe()
  const [ticks] = useState(() => {
    const book = createWatchTicks()
    book.ingest(peekQuotes())
    return book
  })
  useEffect(() => {
    // 渲染与订阅之间可能已经来过一帧，先补喂一次（同一张表重复喂入不会有任何变化）。
    // A frame may have arrived between render and subscribe; feed once more (re-feeding the same map is a no-op).
    ticks.ingest(peekQuotes())
    return subscribeQuotes(() => ticks.ingest(peekQuotes()))
  }, [ticks, peekQuotes, subscribeQuotes])
  const [query, setQuery] = useState('')
  // 分类标签 + 自选（见 SymbolTabs）；搜索时不看标签，在全部品种里找。
  // Category tabs + favorites (see SymbolTabs); a search ignores the tab and looks through all symbols.
  // 自选的星标：报价头上一颗，列表每行也一颗（12-21 起行里放回来）/ a star on the quote header and on every row again
  const { tabs, tab, setTab, visible, favEnabled, favSet, toggleFavorite } = useSymbolTabs(symbols, 'watchlistTab')
  const dayRefs = useDayRefs()
  const dirColors = useDirColors()

  const filtered = query.trim()
    ? symbols.filter((s) => s.toUpperCase().includes(query.trim().toUpperCase()))
    : visible
  const emptyText = symbols.length === 0
    ? t('charts.watchlist.loading')
    : query.trim()
      ? t('charts.watchlist.noMatch')
      : tab === 'fav' ? t('signals.symbolTabs.favEmpty') : t('signals.symbolTabs.empty')

  return (
    <div className={`term-col-inner dsh-chwl ${quotesDown ? 'quotes-down' : ''} ${className}`}>
      <div className="dsh-chwl-hr">
        <h2 className="dsh-chwl-h">{t('charts.watchlist.title')}</h2>
        {onFold && (
          <button type="button" className="dsh-chwl-fold" onClick={onFold} aria-label={String(t('chv2.wlFold'))} data-tip={String(t('chv2.wlFold'))} aria-expanded="true">
            <PanelIcon />
          </button>
        )}
      </div>
      <label className="term-wls dsh-chwl-q">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
          <circle cx="11" cy="11" r="6.5" />
          <path d="m16 16 4.5 4.5" />
        </svg>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={String(t('charts.watchlist.searchPlaceholder'))}
          aria-label={String(t('charts.watchlist.searchLabel'))}
        />
      </label>
      {/* 分类：一条分段控件（样稿 .wl-cat）。产品多一个「全部」，留着 / categories as one segmented control; the product keeps "All" */}
      {symbols.length > 0 && !query.trim() && (
        <div className="dsh-sgm dsh-sm dsh-chwl-cat no-sb" role="tablist" aria-label={String(t('chv2.cats'))} onKeyDown={onRovingKeyDown}>
          {tabs.map((k) => (
            <button key={k} type="button" role="tab" aria-selected={k === tab} aria-pressed={k === tab} tabIndex={k === tab ? 0 : -1} onClick={() => setTab(k)}>
              {k === 'crypto' ? t('chv2.catCrypto') : t(`signals.symbolTabs.${k}`)}
            </button>
          ))}
        </div>
      )}
      {quotesDown && <p className="term-wl-down">{t('charts.quotesDown')}</p>}
      <ul className="term-wl no-sb" aria-label={String(t('charts.watchlist.title'))}>
        {filtered.length === 0 ? (
          <li className="term-wl-empty">{emptyText}</li>
        ) : (
          filtered.map((sym) => (
            <WatchRow
              key={sym}
              sym={sym}
              ticks={ticks}
              digits={digitsFor(sym)}
              active={sym === active}
              dayRef={dayRefs[sym]}
              colors={dirColors}
              onSelect={onSelect}
              fav={favEnabled ? favSet.has(sym) : null}
              onToggleFav={toggleFavorite}
            />
          ))
        )}
      </ul>
    </div>
  )
}

// 一行自选：只订阅自己那个品种在跳价簿里的那一格（价、方向、走势点）；memo 让父级
// 重渲染（切品种、改自选、精度变化）时没变的行不动。onSelect / onToggleFav 在调用方
// 都是稳定引用（useState 的 setter、useCallback），memo 才成立。
// 每行是普通列表项：选品种是品种代码上的真按钮，它的 ::after 铺满整行
// （terminal.css 的 .term-wr-pick），星标是旁边独立的按钮。以前整行是
// option 角色，option 的子元素对读屏是展示性的，星标按钮等于不存在。
// One watchlist row: subscribes only to its own symbol's cell in the tick book (price,
// direction, sparkline points); memo keeps unchanged rows still when the parent renders
// (symbol switch, favourites, precision). onSelect / onToggleFav are stable at the call
// sites (a useState setter, a useCallback), which is what makes memo hold.
// Each row is a plain list item: picking the symbol is a real button on the symbol
// code whose ::after covers the row (.term-wr-pick in terminal.css), and the star is a
// separate button beside it. The row used to have the option role, whose children are
// presentational to screen readers, so the star button effectively did not exist.
const WatchRow = memo(function WatchRow({ sym, ticks, digits, active, dayRef, colors, onSelect, fav, onToggleFav }: {
  sym: string
  ticks: WatchTicks
  digits: number
  active: boolean
  dayRef: ChartDayRef | undefined
  colors: { up: string; down: string }
  onSelect: (symbol: string) => void
  /** null：没登录、用不了自选 / null when favourites are unavailable */
  fav: boolean | null
  onToggleFav: (symbol: string) => void
}) {
  const { t } = useTranslation()
  const subscribe = useCallback((cb: () => void) => ticks.subscribe(sym, cb), [ticks, sym])
  const get = useCallback(() => ticks.get(sym), [ticks, sym])
  const { bid, dir, hist } = useSyncExternalStore(subscribe, get, get)
  const chg = calcDayChange(bid, dayRef)
  return (
    <li className={`term-wr ${active ? 'on' : ''}`}>
      <SymbolLogo symbol={sym} size={30} className="sym-ava" />
      <span>
        <button
          type="button"
          className="term-wr-pick term-wr-sym block"
          aria-current={active ? 'true' : undefined}
          onClick={() => onSelect(sym)}
        >
          {sym}
        </button>
        <span className="term-wr-nm block">{t(`signals.symbolNames.${sym}`, { defaultValue: displaySymbol(sym) })}</span>
      </span>
      <Spark points={hist} dir={chg ? (chg.pct >= 0 ? 'up' : 'down') : dir} />
      <span className="term-wr-pxw">
        <span className={`term-wr-px ${dir ?? ''}`}>{fmtPx(bid, digits)}</span>
        <span className="term-wr-chg" style={chg && Math.abs(chg.pct) >= 0.005 ? { color: chg.pct > 0 ? colors.up : colors.down } : undefined}>
          {chg ? fmtPct(chg.pct) : EMPTY}
        </span>
      </span>
      {fav != null && <FavoriteStar on={fav} onToggle={() => onToggleFav(sym)} symbol={sym} />}
    </li>
  )
})

// 迷你走势：几何只跟 points 走（跳价簿只在这个品种跳价时换新数组），颜色褪回
// （dir → null）时不重算 min/max 与折线。
// Sparkline: geometry depends on points only (the tick book swaps the array only when this
// symbol ticks), so fading the colour (dir → null) doesn't recompute min/max or the polyline.
const Spark = memo(function Spark({ points, dir }: { points: number[]; dir: Dir }) {
  const geo = useMemo(() => {
    if (points.length < 2) return null
    const min = Math.min(...points)
    const max = Math.max(...points)
    const span = max - min || 1
    const pts = points.map((p, i) => {
      const x = (i / (points.length - 1)) * SPARK_W
      const y = SPARK_H - 2 - ((p - min) / span) * (SPARK_H - 4)
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    const last = pts[pts.length - 1].split(',')
    return { line: pts.join(' '), cx: last[0], cy: last[1] }
  }, [points])
  if (!geo) return <span className="term-wr-spark" aria-hidden />
  const color = dir === 'down' ? 'var(--down)' : dir === 'up' ? 'var(--up)' : 'var(--text-3)'
  return (
    <svg className="term-wr-spark" viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} aria-hidden>
      <polyline points={geo.line} fill="none" stroke={color} strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  )
})
