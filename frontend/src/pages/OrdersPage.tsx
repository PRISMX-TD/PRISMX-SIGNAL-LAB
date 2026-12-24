// 订单与回执页 / Orders & receipts page
//
// 2026-09-08 重做视觉（样式见 styles/orders.css）：三个页签共用页头（眉题 + 标题 +
// 账号药丸 + 光谱线）；操作记录从表格改成「一行一张回执单」；绩效分析只剩净盈亏、
// 胜率、品种盈亏三样加已平仓明细；持仓页签的账户信息改成账本条。数据流与筛选 /
// 分页逻辑没有变，下面那些注释仍然有效。
// Visual redesign 2026-09-08 (styles in styles/orders.css): one shared head; the
// activity log became one receipt slip per order; the performance tab is just
// net P&L, win rate, P&L by symbol plus the closed-trade list; the account bar
// became a ledger strip. Data flow, filtering and paging are unchanged.
//
// 2026-09-11 手机版重设计（≤767px 走另一棵 DOM，桌面不变）：手机上页头药丸 + 六格
// 账本条 + 两张就占满一屏的仓位卡，第一屏见不到自己的单子。现在手机版是
//   页头（只有标题）→ 账户抬头（AccountMast：切换 / 净值大数 / 余额·浮动·杠杆 / 账户名）
//   → 页签 → 手机卡（PositionCard mobile：抬头 + 价格轨 + 动作）→ 作用范围小字
//   → 自动仓管。
// 分支靠 utils/useMediaQuery 的 useIsPhone；桌面仍是页头药丸 + 账本条 + 仓位卡。
// Mobile redesign 2026-09-11 (≤767px renders a different tree; desktop unchanged):
// head (title only) → AccountMast (switcher / big equity / balance·floating·leverage /
// account name) → tabs → phone cards (PositionCard mobile: header + price rail +
// actions) → scope note → auto-manage. Branching via useIsPhone;
// desktop keeps the head pills, the ledger strip and the position cards.
import { Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { SkeletonCard } from '../components/Skeleton'
import { useOverflowHint } from '../utils/useOverflowHint'
import type { CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation } from 'react-router-dom'
import Pager from '../components/Pager'
import { useAuth } from '../store/auth'
import { useLive } from '../store/live'
import { orderApi } from '../api/client'
import { useFirstReveal } from '../utils/useFirstReveal'
import { baseSymbol, displaySymbol, fmtLots, localizeApiError, parseTime } from '../api/utils'
import { LOCALE_TAG, currentLang } from '../i18n'
import type { Order, OrderStatus } from '../api/types'
import Toast from '../components/Toast'
import { useToastState } from '../utils/useToastState'
import ConfirmModal from '../components/ConfirmModal'
import Ic from '../components/dash2/Ic'
import History2 from '../components/tr2/History2'
import DateRange from '../components/tr2/DateRange'
import type { PositionRow } from '../components/ClosedTradesList'
import ShareSheet, { type ShareSpec } from '../components/share/ShareSheet'
import { loadMonthOfficial, loadTradePath, loadTradeReturn, monthCard, tradeCard } from '../components/share/cardData'
import Risk2 from '../components/tr2/Risk2'
import AcctPick from '../components/tr2/AcctPick'
import OnboardingCard from '../components/OnboardingCard'
import { usePartnerBroker } from '../components/PartnerBrokerCard'
import { readStorage, writeStorage } from '../utils/safeStorage'
import { useClosedTrades } from '../utils/useClosedTrades'
import { onRovingKeyDown } from '../utils/rovingTabs'
// 本页专属样式：跟着本页 chunk 按需加载，不进首屏的全站 CSS（见 styles/index.css 文件头）。
import '../styles/orders.css'
import { EMPTY } from '../utils/format'
import { useLastAccount } from '../utils/useLastAccount'
import { orderLogBucket, visibleStatusFilters, type StatusFilter } from '../utils/orderLogBucket'
import { TABS, TAB_STORAGE_KEY, dayKeyOf, parseIso, TZ, DONE_STAMP, priceParts, clockOf, PosCount, OrdersMHead, LiveBook, PersonaPage, type OrdersTab } from '../components/tr2/ordersPageParts'

export default function OrdersPage() {
  const { t, i18n } = useTranslation()
  const { user, refreshUser } = useAuth()
  const { orders, accounts, upsertOrder, closedTradeTick, wsConnected } = useLive()
  // gateway 账号不落库券商名，账户横条的券商列回落到合作券商名（与绑定页一致）
  // Gateway rows don't store a company; the account bar's broker falls back to
  // the partner broker name, matching the bind page.
  const { name: brokerName } = usePartnerBroker()
  // 停留时长按种类（成功 3 秒 / 信息 4 秒 / 错误 6 秒），见 utils/useToastState。
  // showToast 是稳定引用（useCallback []）：它作为 onActionDone 传给每张持仓卡，PositionCard
  // 已 memo，每次渲染换一个新函数会让所有卡跟着重渲染。
  // 平仓 / 改单 / 撤单只可能改变订单行：回执由各动作直接 upsertOrder 并入本地列表，
  // 持仓与挂单随 WS 推送，这里不再重拉 /orders。
  // Durations per kind (success 3s / info 4s / error 6s), see utils/useToastState.
  // showToast is stable (useCallback []): it goes to every position card as onActionDone and
  // PositionCard is memoized, so a fresh function per render would re-render every card.
  // Close / modify / cancel can only change order rows: each action merges its receipt with
  // upsertOrder, positions and pending orders ride the WS, so no /orders refetch here.
  const { toast, showToast } = useToastState()
  const tabsHintRef = useOverflowHint<HTMLDivElement>()
  const [cancellingId, setCancellingId] = useState<string | null>(null)

  const [statusF, setStatusF] = useState<StatusFilter>('ALL')
  const [symbolF, setSymbolF] = useState('')
  // 切进日期区间时把状态 / 品种筛选清回默认：那两个在服务端分页下只作用于当前页，
  // 留着值会让页面与分页器互相矛盾（见筛选条上的说明）。
  // Reset the status/symbol filters when switching into a date range: they only
  // apply to the current server page there, which contradicts the pager.
  const clearRowFilters = () => { setStatusF('ALL'); setSymbolF('') }

  // 全页只有一个账号选择器：页头选中的账号同时决定账户横条、持仓、胜率卡、
  // 纪律分、已平仓明细和操作记录。以前账户卡和绩效区各有一套，点了上面那套
  // 发现下面数字没变，很容易误解成数据不对。声明放在最前面，因为下面的订单
  // 请求和各处派生值都要用它。
  // One account selector for the whole page: the header choice drives the
  // account bar, positions, win-rate card, closed trades and
  // the activity log alike. Previously the account card and the performance
  // section each had their own, so clicking one left the other's numbers
  // unchanged — easy to misread as bad data. Declared first because the order
  // fetch and several derived values below depend on it.
  //
  // 记住用户最后点的账号（按用户存后端、跨设备），下次进来默认还是它。只在用户点击时写入；
  // 下面那条"选中的账号不在列表里就回落"是代码纠正状态，不写记忆（与 useLastAccount 同一原则）。
  // Remembers the last clicked account (server-side per user); written only on an explicit click,
  // the fallback below never writes, so a transient dropout can't erase the preference.
  // 2026-12-04 起与下单 / 行情图表共用 trade.lastAccount：在图表用哪个账户交易，
  // 这里就默认显示哪个；这里点了哪个，图表也默认用哪个。
  // Since 2026-12-04 this shares trade.lastAccount with the order ticket / charts page,
  // so the account last traded on the chart opens here, and a pick here becomes the chart's default.
  const { lastLogin: rememberedLogin, rememberAccount } = useLastAccount()
  const [selectedLogin, setSelectedLogin] = useState<string | null>(() => rememberedLogin || null)
  const touchedRef = useRef(false)
  const chooseLogin = (login: string) => { touchedRef.current = true; setSelectedLogin(login); rememberAccount(login) }
  useEffect(() => {
    if (accounts.length === 0) return
    const remembered = rememberedLogin && accounts.some((a) => a.login === rememberedLogin) ? rememberedLogin : null
    if (selectedLogin === null || !accounts.some((a) => a.login === selectedLogin)) {
      setSelectedLogin(remembered ?? accounts[0].login)
    } else if (!touchedRef.current && remembered && remembered !== selectedLogin) {
      // 记忆从云端晚到（新设备没本地缓存）：用户还没点过就补应用
      // Memory arriving late from the cloud (fresh device): apply it if the user hasn't clicked yet
      setSelectedLogin(remembered)
    }
  }, [accounts, selectedLogin, rememberedLogin])
  // 记忆在别处（图表下单）改了：跟过去 / the memory changed elsewhere (chart ticket): follow it
  useEffect(() => {
    if (rememberedLogin && accounts.some((a) => a.login === rememberedLogin)) setSelectedLogin(rememberedLogin)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rememberedLogin])
  const activeAccount = accounts.find((a) => a.login === selectedLogin) ?? accounts[0]

  // 读写都走 safeStorage：裸 localStorage 的属性访问在隐私模式 / 站点数据被禁用
  // 时会抛 SecurityError，而这里的读发生在 useState 的初始化器里（渲染路径上），
  // 抛出来就是整页错误卡。读不到退回默认页签，写不进只是刷新后不记得停在哪个
  // 页签——都远好过看不到订单。见 utils/safeStorage.ts 的开头。
  // Both sides go through safeStorage: a bare localStorage property access throws
  // SecurityError in private mode or with site data blocked, and the read here
  // runs inside a useState initialiser (on the render path), so a throw is a
  // full-page error card. A failed read falls back to the default tab and a
  // failed write merely forgets which tab you were on — both far better than
  // not seeing your orders. See utils/safeStorage.ts.
  // 别的页面可以带着 `state.tab` 跳过来指定落在哪个页签（跟信号下完单之后就是这么
  // 跳的）。它只覆盖**这一次进入**：随后 setTab 照常写 localStorage，所以用户的
  // 长期选择不会被一次跳转改掉——「带我去看这一笔」不该等于「以后都从这儿开始」。
  // Another page can navigate here with `state.tab` to land on a specific tab (that is
  // how placing from a signal arrives). It overrides this entry only; later setTab calls
  // still persist normally, so a one-off jump never rewrites the user's standing choice.
  const jumpTab = (useLocation().state as { tab?: OrdersTab } | null)?.tab
  const personaOn = !!user?.personaVisible
  const tabs = useMemo(() => (personaOn ? TABS : TABS.filter((k) => k !== 'persona')), [personaOn])
  const [tab, setTab] = useState<OrdersTab>(() => {
    if (jumpTab && tabs.includes(jumpTab)) return jumpTab
    const saved = readStorage(TAB_STORAGE_KEY)
    return tabs.includes(saved as OrdersTab) ? (saved as OrdersTab) : 'positions'
  })
  // 开关被关掉时，停在交易人格页签上的人退回持仓。/ If the switch goes off, fall back to positions.
  useEffect(() => { if (!tabs.includes(tab)) setTab('positions') }, [tabs, tab])
  useEffect(() => { writeStorage(TAB_STORAGE_KEY, tab) }, [tab])

  // 操作记录：每页 10 条。不设日期筛选时用 useLive().orders（WS 实时更新、秒级
  // 新鲜，覆盖最近约 100 条），在本地按 10 条一页切片——下单/成交能即时看到，
  // 翻页也不发请求。一旦设了日期区间，改成向后端按 offset/limit(=10) 请求那段
  // 历史（可翻到实时那 100 条之外的旧单），不影响实时跟踪用的那份 orders 状态。
  // Activity log: 10 rows per page. With no date filter it uses
  // useLive().orders (WS-live, always fresh, ~latest 100) and client-slices by
  // 10 — new fills show instantly and paging costs no request. Once a date
  // range is set it switches to a backend fetch (offset/limit=10) for that
  // window, reaching history beyond the live 100, without touching the orders
  // state used for real-time tracking.
  const ORDERS_PAGE_SIZE = 10
  const [sinceF, setSinceF] = useState('')
  const [untilF, setUntilF] = useState('')
  const [page, setPage] = useState(0)
  const [serverOrders, setServerOrders] = useState<Order[] | null>(null)
  const [serverTotal, setServerTotal] = useState(0)
  const [pageLoading, setPageLoading] = useState(false)
  const dateFilterActive = !!sinceF || !!untilF

  useEffect(() => {
    if (!dateFilterActive) { setServerOrders(null); return }
    let alive = true
    setPageLoading(true)
    // until 传"选中截止日 + 1 天"的零点，让用户选的截止日本身也算在内
    // (后端用 < 而非 <=)。/ pass "selected end date + 1 day" at midnight so
    // the picked end date itself is included (backend uses < not <=).
    const untilParam = untilF
      ? new Date(new Date(untilF + 'T00:00:00Z').getTime() + 24 * 3600 * 1000).toISOString()
      : undefined
    orderApi.list({
      limit: ORDERS_PAGE_SIZE,
      offset: page * ORDERS_PAGE_SIZE,
      since: sinceF ? `${sinceF}T00:00:00Z` : undefined,
      until: untilParam,
      login: selectedLogin ?? undefined,
    })
      .then((r) => { if (alive) { setServerOrders(r.orders); setServerTotal(r.total) } })
      .catch(() => { if (alive) { setServerOrders([]); setServerTotal(0) } })
      .finally(() => { if (alive) setPageLoading(false) })
    return () => { alive = false }
  }, [dateFilterActive, page, sinceF, untilF, selectedLogin])

  // 账号过滤分两条路：设了日期筛选走后端（login 参数，见上），否则在实时集合上
  // 本地过滤。两条路都限定在选中的那个账号内，页码统计也跟着走。
  // Account filtering takes two paths: with a date filter the backend does it
  // (login param, above); otherwise filter the live set locally. Both stay
  // within the selected account, and the page counts follow suit.
  const baseOrders = useMemo(() => {
    const source = dateFilterActive ? (serverOrders ?? []) : orders
    if (dateFilterActive || !selectedLogin) return source
    return source.filter((o) => String(o.mt5Login ?? '') === String(selectedLogin))
  }, [dateFilterActive, serverOrders, orders, selectedLogin])

  const isPro = user?.plan === 'PRO'

  useEffect(() => {
    refreshUser()                        // 每次进入页面刷新 plan，确保管理员升级后即时生效
  }, [])

  // 已平仓明细一次拉全（接口不分页），按页头选中的账号在前端过滤——与胜率卡、
  // 纪律分用的是同一份数据源，所以数字和明细永远对得上。
  // 2026-11-24：已平仓明细按页头选中的账号向后端取、可以一直往前翻（utils/useClosedTrades）。
  // 以前是一次取「所有账号合计最新 200 条」再在这里按账号筛，一个账号平仓多就把另一个账号
  // 的记录挤掉。
  // 只在「绩效」页签才拉：唯一的消费者是那个页签里的 ClosedTradesList，停在持仓页签却定时
  // 拉已平仓明细纯属浪费。
  // Closed trades are fetched for the header's account and paged with no cap
  // (utils/useClosedTrades). They used to be the newest 200 legs across every account,
  // filtered here, so a busy account crowded the others out. Only fetched while the
  // Performance tab is showing — its ClosedTradesList is the sole consumer.
  const closed = useClosedTrades(selectedLogin, {
    enabled: tab === 'performance',
    tick: closedTradeTick,
    wsConnected,
  })
  const trades = closed.trades

  // 后端已经按账号给了；这层筛选只为新旧版本交错的那一小段时间（新前端 + 还没更新的后端
  // 会忽略 login 参数，返回全部账号）。
  // The backend already scopes by account; this guards the deploy window where an older
  // backend ignores `login` and returns every account.
  const visibleTrades = useMemo(() => {
    if (!trades) return trades
    return selectedLogin ? trades.filter((tr) => tr.mt5Login === selectedLogin) : trades
  }, [trades, selectedLogin])

  // 分享卡：单笔战报（平仓明细里点分享）与月度成绩单（本月 / 上月）。收益率一律向后端取收益榜同口径的值，
  // 不在前端估算；取不到就不显示百分比。月份按 UTC 自然月，与月榜周期一致。
  // Share cards: single trade (Share in the closed list) and monthly report (this / last month). Returns
  // always come from the backend on the return board's definition, never estimated here; UTC months match the board.
  const [share, setShare] = useState<ShareSpec | null>(null)
  const shareTrade = (row: PositionRow) => setShare({
    type: 'A',
    variants: [{ key: row.key, label: '', input: { trade: tradeCard(t, row) } }],
    enhance: async (inp) => {
      if (!inp.trade) return inp
      const [path, pct] = await Promise.all([
        loadTradePath(row).catch(() => null),
        loadTradeReturn(row.legs[0]?.mt5Login, row).catch(() => null),
      ])
      return { trade: { ...inp.trade, ...(path ? { path } : {}), pct } }
    },
  })
  const monthVariants = useMemo(() => {
    if (!visibleTrades?.length) return []
    const now = new Date()
    const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
    return [
      { key: 'this', label: t('share.thisMonth'), m: monthCard(visibleTrades, now.getUTCFullYear(), now.getUTCMonth() + 1) },
      { key: 'last', label: t('share.lastMonth'), m: monthCard(visibleTrades, prev.getUTCFullYear(), prev.getUTCMonth() + 1) },
    ].filter((v) => v.m).map((v) => ({ key: v.key, label: v.label, input: { month: v.m! } }))
  }, [visibleTrades, t])
  const monthEnhance = async (inp: { month?: import('../components/share/cardData').MonthCard }) =>
    inp.month ? { month: await loadMonthOfficial(selectedLogin ?? undefined, inp.month).catch(() => inp.month!) } : inp

  // 品种搜索框按用户看到的名字来，BTCUSD 展示成 BTCUSDT 后，搜索框也得认
  // "BTCUSDT" 才能搜出那些行，不能只匹配后端原始的 BTCUSD 字符串。
  // The symbol search box should match what the user actually sees — now
  // that BTCUSD displays as BTCUSDT, typing "BTCUSDT" must still find
  // those rows, not just the raw backend BTCUSD string.
  const symbolQuery = symbolF.trim().toLowerCase()
  const matchesSymbol = (o: Order) =>
    !symbolQuery || o.symbol.toLowerCase().includes(symbolQuery) || displaySymbol(o.symbol).toLowerCase().includes(symbolQuery)

  const filteredOrders = useMemo(() => {
    return baseOrders.filter((o) => {
      if (statusF !== 'ALL' && orderLogBucket(o) !== statusF) return false
      return matchesSymbol(o)
    })
  }, [baseOrders, statusF, symbolQuery])

  // 状态筛选芯片上的计数：按品种筛完、还没按状态筛的那一份来数。日期筛选时集合
  // 在服务端分页，前端只拿到一页，数不出全量——那时不显示计数。
  // Counts on the status chips come from the set after the symbol filter but
  // before the status filter. Under a date filter the set is server-paged and
  // only one page is here, so no counts are shown.
  const statusCounts = useMemo(() => {
    if (dateFilterActive) return null
    const c: Partial<Record<StatusFilter, number>> = { ALL: 0 }
    for (const o of baseOrders) {
      if (!matchesSymbol(o)) continue
      c.ALL = (c.ALL ?? 0) + 1
      const b = orderLogBucket(o)
      c[b] = (c[b] ?? 0) + 1
    }
    return c
  }, [baseOrders, symbolQuery, dateFilterActive])

  // 状态/品种筛选变化时回到第一页，避免停在一个筛选后已不存在的页码上。
  // 日期筛选的回第一页放在各自的 onChange 里同步做（见下方日期输入框），这样切到
  // 服务端分页时不会先按旧页码多发一次请求。
  // Reset to page 0 when the status/symbol filters change. Date-filter
  // resets happen synchronously in their own onChange handlers (see the date
  // inputs below) so switching into server pagination doesn't fire an extra
  // request at the stale page first.
  useEffect(() => { setPage(0) }, [statusF, symbolF, selectedLogin])

  // 分页派生：日期筛选时服务端每页只取 10 条（serverTotal 为该区间总数）；否则在
  // 实时集合上本地切 10 条一页。safePage 夹紧，防止数据刷新后停在越界页码。
  // Pagination: with a date filter the server returns 10 per page (serverTotal
  // is the range total); otherwise slice the live set locally, 10 per page.
  // safePage clamps so a live refresh can't leave us on an out-of-range page.
  const totalPages = dateFilterActive
    ? Math.max(1, Math.ceil(serverTotal / ORDERS_PAGE_SIZE))
    : Math.max(1, Math.ceil(filteredOrders.length / ORDERS_PAGE_SIZE))
  const safePage = Math.min(page, totalPages - 1)
  const visibleOrders = dateFilterActive
    ? filteredOrders
    : filteredOrders.slice(safePage * ORDERS_PAGE_SIZE, safePage * ORDERS_PAGE_SIZE + ORDERS_PAGE_SIZE)
  const pageTotal = dateFilterActive ? serverTotal : filteredOrders.length
  // 回执单只在这次打开 App 后第一次出现时错峰进场；翻页、切回交易页、实时推来的新单都
  // 直接出现。新单的「新」由印章动画表达（.ord-stamp.land），不靠整张单进场。
  // Slips stagger in only the first time they appear this app session; page flips,
  // returning to the tab and live-pushed orders appear at once. A new order's "new"
  // is carried by the stamp animation (.ord-stamp.land), not a slip entrance.
  const slipReveal = useFirstReveal(visibleOrders.length > 0, 'orders-slips')

  // 回执单按日分组（UTC+8）：今天 / 昨天 / MM-DD 周几。
  // Slips grouped by day (UTC+8): today / yesterday / MM-DD weekday.
  const dayGroups = useMemo(() => {
    const now = new Date()
    const todayKey = dayKeyOf(now)
    const yesterdayKey = dayKeyOf(new Date(now.getTime() - 86_400_000))
    const locale = LOCALE_TAG[currentLang()]
    const groups: { key: string; label: string; sub: string; items: Order[] }[] = []
    for (const o of visibleOrders) {
      const d = parseIso(o.createdAt)
      const key = dayKeyOf(d)
      let g = groups[groups.length - 1]
      if (!g || g.key !== key) {
        const md = key.slice(5)
        const weekday = d.toLocaleDateString(locale, { timeZone: TZ, weekday: 'short' })
        g = key === todayKey
          ? { key, label: t('orders.day.today'), sub: `${md} ${weekday}`, items: [] }
          : key === yesterdayKey
            ? { key, label: t('orders.day.yesterday'), sub: `${md} ${weekday}`, items: [] }
            : { key, label: md, sub: weekday, items: [] }
        groups.push(g)
      }
      g.items.push(o)
    }
    return groups
  }, [visibleOrders, i18n.language, t])

  // 印章落下的动画只在状态真的变了（WS 推来回执）时播一次：记住每条上次渲染的
  // 状态，本次不同就给印章加 land。首屏没有"上次"，所以不播。
  // The stamp-drop animation plays only when a status actually changed (a
  // receipt arrived over WS): remember each order's last rendered status and
  // mark the stamp when it differs. First paint has no "last", so nothing plays.
  const seenStatus = useRef<Map<string, OrderStatus>>(new Map())
  const landed = new Set<string>()
  for (const o of visibleOrders) {
    const prev = seenStatus.current.get(o.id)
    if (prev && prev !== o.status) landed.add(o.id)
  }
  useEffect(() => {
    for (const o of visibleOrders) seenStatus.current.set(o.id, o.status)
  })

  // 撤单同样是不可逆动作，却是全站唯一没有二次确认的那个（全平有 ConfirmModal、
  // 拖动改止损有确认框、图表页的部分平仓与撤单 2026-09-19 也补齐了）。
  // Cancelling is irreversible too and was the last such action with no confirm
  // step (full close, drag-to-modify and the charts dock all ask first).
  const [confirmCancel, setConfirmCancel] = useState<Order | null>(null)

  const doCancel = async (id: string) => {
    setCancellingId(id)
    try {
      const res = await orderApi.cancel(id)
      upsertOrder(res)
      showToast(t('orders.cancelSent'), 'info')
    } catch (e) {
      showToast(e instanceof Error ? localizeApiError(e.message) : t('charts.dock.cancelFailed'), 'error')
    } finally {
      setCancellingId(null)
    }
  }

  const accountLabel = activeAccount
    ? `${activeAccount.login} · ${activeAccount.company || (activeAccount.source === 'gateway' ? brokerName : '')}`.replace(/ · $/, '')
    : ''

  // 一张回执单 / one receipt slip
  const renderSlip = (o: Order, i: number) => {
    const shown = displaySymbol(o.symbol)
    const zhName = t(`signals.symbolNames.${baseSymbol(o.symbol)}`, { defaultValue: '' })
    // 后端将来若加了新状态，前端没跟上时显示原始状态码，而不是把 i18n 键名打出来。
    // If the backend adds a status the frontend hasn't caught up with, show the raw
    // code rather than printing the i18n key path.
    const act = o.action ?? 'ORDER'
    // 平仓 / 改单 / 撤挂单成功在后端也记作 FILLED，但对用户来说那不是「成交」——撤掉一张
    // 挂单显示「已成交」会让人以为它触发了（体验报告 M4）。按动作换成各自的完成语。
    // A successful close / modify / cancel is stored as FILLED too, but "filled" misleads
    // there — a cancelled pending order reading "Filled" looks triggered (QA report M4).
    const doneCode = o.status === 'FILLED' ? DONE_STAMP[act] : undefined
    const stamp = doneCode ?? o.status
    const statusLabel = doneCode
      ? t(`orders.statusDone.${act}`, { defaultValue: doneCode })
      : t(`orders.status.${o.status}`, { defaultValue: o.status })
    const bad = o.status === 'REJECTED' || o.status === 'FAILED'
    const msg = o.message ? localizeApiError(o.message) : o.status === 'PENDING' ? t('orders.awaitingReceipt') : null
    const price = o.filledPrice != null ? priceParts(o.filledPrice) : null
    // 改持仓的止损止盈没有自己的成交单号（库里记 0），回执上显示被改的那笔持仓的单号，
    // 与改挂单、撤挂单一致，不再是「–」。
    // A position SL/TP change has no deal ticket of its own (stored as 0): show the ticket of
    // the position it changed, as modify / cancel pending already do, instead of "–".
    const slipTicket = o.mt5Ticket || (act === 'MODIFY' ? o.ticket : null) || null
    const created = parseTime(o.createdAt)?.getTime() ?? NaN
    const updated = parseTime(o.updatedAt)?.getTime() ?? NaN
    // 执行用时：回执落地时间减下单时间；还没回执、或者隔得太久（补录、重扫）就不写
    // Execution time: receipt minus submit; omitted while pending or when implausibly long (backfills)
    const took = o.status !== 'PENDING' && Number.isFinite(created) && Number.isFinite(updated) && updated > created && updated - created < 600000
      ? updated - created : null
    const tone = bad ? 'dsh-is-down' : o.status === 'PENDING' ? 'dsh-is-warn' : o.status === 'CANCELLED' ? 'dsh-is-mute' : ''
    // 图标跟着动作走（样稿 AIC），没成功只换颜色 / the icon follows the action (sample AIC); a failure only changes its tone
    const ic = ({ ORDER: 'arrow', CLOSE: 'check', MODIFY: 'target', PENDING: 'clock', MODIFY_PENDING: 'target', CANCEL_PENDING: 'x' } as const)[act] ?? 'arrow'
    const pend = o.action === 'PENDING' && o.price != null ? priceParts(o.price) : null
    return (
      <article key={o.id} className={`dsh-lg-r${slipReveal ? ' is-in' : ''}`} data-status={o.status} style={{ '--i': Math.min(i, 5) } as CSSProperties}>
        {/* 样稿只写到分钟；秒放在悬停提示里 / the sample shows minutes only; seconds live in the tooltip */}
        <time className="dsh-lg-t num" dateTime={o.createdAt} title={clockOf(o.createdAt)}>{clockOf(o.createdAt, false)}</time>
        <span className={`dsh-lg-ic ${tone}`} aria-hidden="true"><Ic n={ic} /></span>
        <div className="dsh-lg-m">
          {/* 本地库里有少量旧行 action 是 'OPEN'（不在 OrderAction 枚举里），兜底成「开仓」。
              A few legacy rows carry action 'OPEN'; fall back to "Open" rather than the raw key. */}
          <p className="dsh-lg-l">
            <b>{t(`orders.action.${o.action ?? 'ORDER'}`, { defaultValue: t('orders.action.ORDER') })}</b>
            <span>{shown}</span>
            <span className={o.side === 'BUY' ? 'dsh-up' : 'dsh-down'}>{o.side === 'BUY' ? t('common.buy') : t('common.sell')}</span>
            {/* 全平 / 改单 / 撤挂单的指令行不带手数（存的是 0），不写「0 手」。
                Full-close / modify / cancel rows carry no volume (stored as 0): no "0 lots". */}
            {o.volume > 0 ? (
              <span className="num">{fmtLots(o.volume)} {t('positions.lots')}</span>
            ) : act === 'CLOSE' ? (
              <span>{t('orders.fullClose')}</span>
            ) : null}
            {price && <span className="num">@ {price.int}{price.frac != null && <>.{price.frac}</>}</span>}
            {/* 反向信号单：与下单弹窗里「反向信号」同一个琥珀色 / reverse-signal order, amber as in the order sheet */}
            {o.reverse && <span className="dsh-lg-rev" title={t('orders.reverseHint')}>{t('orders.reverse')}</span>}
          </p>
          <small className="num">
            {/* 手机上时间挪到这一行最前（样稿 .lr-tm）/ on phones the time leads this line (sample .lr-tm) */}
            <span className="dsh-lg-tm">{clockOf(o.createdAt, false)} · </span>
            {[zhName && zhName !== shown ? zhName : null, pend ? `${t('tr2.restsAt')} ${pend.int}${pend.frac != null ? '.' + pend.frac : ''}` : null, slipTicket ? `#${slipTicket}` : null].filter(Boolean).join(' · ') || EMPTY}
          </small>
          {msg && <p className={`dsh-lg-msg${bad ? ' dsh-bad' : ''}`}>{msg}</p>}
        </div>
        <div className="dsh-lg-s">
          {o.status === 'PENDING' && (
            <button type="button" onClick={() => setConfirmCancel(o)} disabled={cancellingId === o.id} className="dsh-tbtn dsh-sm dsh-lg-x">
              {cancellingId === o.id ? t('orders.cancelling') : t('common.cancel')}
            </button>
          )}
          <span className="dsh-lg-st">
            <b key={o.status} className={`${tone}${landed.has(o.id) ? ' dsh-land' : ''}`} title={stamp}>{statusLabel}</b>
            {took != null && <small className="num">{took < 1000 ? t('tr2.lg.ms', { n: Math.round(took) }) : t('tr2.lg.sec', { n: (took / 1000).toFixed(1) })}</small>}
          </span>
        </div>
      </article>
    )
  }

  // 日期筛选请求中的骨架：贴合回执单的形状 / date-filter loading: slip-shaped skeletons
  const skeletonSlips = (
    <div className="dsh-lg-day" aria-hidden>
      {[0, 1, 2].map((i) => (
        <div key={i} className="dsh-lg-r dsh-skel">
          <span className="skeleton" style={{ display: 'block', width: 60, height: 12 }} />
          <span className="skeleton" style={{ display: 'block', width: 30, height: 30, borderRadius: '50%' }} />
          <span className="skeleton" style={{ display: 'block', width: '46%', height: 14 }} />
          <span className="skeleton" style={{ display: 'block', width: 56, height: 14, marginLeft: 'auto' }} />
        </div>
      ))}
    </div>
  )

  // 页签条在这里建好、作为节点交给 LiveBook：LiveBook 随行情重渲染时它是同一个元素，
  // React 直接跳过，不会每 0.3 秒重建四个按钮。
  // The tab bar is built here and handed to LiveBook as a node: when LiveBook re-renders
  // with the market it is the same element, so React skips it instead of rebuilding four
  // buttons every 0.3s.
  // Tab 导航 / tab navigation
  const tabsNav = (
    <div className="dsh-tp-bar">
      <div ref={tabsHintRef} className="dsh-sgm dsh-lg" role="tablist" onKeyDown={onRovingKeyDown}>
        {tabs.map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            aria-pressed={tab === key}
            tabIndex={tab === key ? 0 : -1}
            aria-label={key === 'risk' || key === 'persona' ? t(`orders.tab.${key}`) : undefined}
            onClick={() => setTab(key)}
          >
            {key === 'risk' || key === 'persona' ? (
              // 手机上只留后半截（风控 / 报告），和样稿一样 / phones show the short label, as in the sample
              <><span className="dsh-tl-full">{t(`orders.tab.${key}`)}</span><span className="dsh-tl-short" aria-hidden="true">{t(`tr2.tabShort.${key}`)}</span></>
            ) : t(`orders.tab.${key}`)}
            {key === 'positions' && <PosCount />}
          </button>
        ))}
      </div>
      {/* 当前页签自己的工具（历史：时间段、月度成绩单）从这里长出来 / the active tab's own tools render here */}
      <div className={tab === 'persona' ? 'dsh-tp-tools dsh-is-up' : 'dsh-tp-tools'} id="dsh-tp-tools" />
      {/* 账号：两个以上才能切；手机上其余页签还有账户抬头可以切 / accounts: switchable with two or more */}
      {accounts.length > 1 && (
        <AcctPick accounts={accounts} selected={selectedLogin} onChoose={chooseLogin} />
      )}
    </div>
  )

  return (
    <div className="dsh dsh-tp">
      <OrdersMHead />
      {/* 页头：全站统一的 PageHead，右侧是全页统一的账号切换器。原来这页自带一套
          「等宽大写眉题 + 42px 标题 + 光谱线」，2026-09-08 统一掉。
          Page head: the site-wide PageHead with the page-wide account switcher on
          the right. This page used to carry its own mono-caps eyebrow, 42px title
          and spectral rule; unified 2026-09-08. */}
      {/* 2026-11-02 起去掉标题与副题（界面精简），页头只剩桌面账号切换器。
          Since 2026-11-02 the title and subtitle are gone (UI trim); only the desktop account switcher remains. */}

      <LiveBook
        tab={tab}
        activeAccount={activeAccount}
        selectedLogin={selectedLogin}
        accountLabel={accountLabel}
        showToast={showToast}
        tabsNav={tabsNav}
        onboarding={<OnboardingCard />}
        onRisk={() => setTab('risk')}
      />

      {/* 智能风控（原自动仓位管理）：每用户一条的全局配置（AutoManageSettings 的 user_id
          上有 unique 约束），不跟随账号选择器，所以保留作用范围说明。
          Smart risk (formerly auto position management): one per-user config (unique on
          AutoManageSettings.user_id) that does not follow the account selector, so the
          scope note stays. */}
      {tab === 'risk' && <Risk2 isPro={isPro} scopeHint={t('orders.autoManageScopeHint')} />}

      {/* 交易人格：按用户算（全部实盘账号），不跟随页头的账号选择。
          Trading persona: per user (all real accounts), independent of the account selector. */}
      {tab === 'persona' && (
        <Suspense fallback={<SkeletonCard />}>
          <PersonaPage />
        </Suspense>
      )}

      {/* 绩效分析：净盈亏 / 胜率 / 品种盈亏 + 已平仓明细，都跟着页头选中的账号
          （纪律分已于 2026-09-07 整体撤销）/ Performance: net P&L, win rate, P&L by
          symbol and the closed-trade list, all following the account selected in
          the page head (the discipline score was withdrawn on 2026-09-07) */}
      {tab === 'performance' && (
        <>
          {/* 2.0：这段时间（7 / 30 / 90 天）的净盈亏和曲线、品种盈亏、按天分组的每一笔（components/tr2/History2）。
              2.0: net P/L and curve for the range, P/L by symbol, every trade grouped by day. */}
          <History2
            trades={visibleTrades}
            hasMore={closed.hasMore}
            loadingMore={closed.loadingMore}
            onLoadMore={closed.loadMore}
            error={closed.error}
            moreFailed={closed.moreFailed}
            onRetry={closed.reload}
            onShare={shareTrade}
            resetKey={selectedLogin}
            monthButton={monthVariants.length > 0 ? (
              <button type="button" className="dsh-tbtn dsh-sm" onClick={() => setShare({ type: 'C', variants: monthVariants, enhance: monthEnhance })}>
                {t('share.monthButton')}
              </button>
            ) : null}
          />
          <ShareSheet spec={share} onClose={() => setShare(null)} />
        </>
      )}

      {tab === 'activity' && (
        <>
          {/* 筛选条：状态芯片（带计数）+ 品种 + 日期区间 / filter bar */}
          <div className="ord-tb dsh-lg-tb">
            <div className="ord-chips" role="tablist" aria-label={t('orders.filterStatus')} onKeyDown={onRovingKeyDown}>
              {visibleStatusFilters(statusCounts, statusF).map((s) => (
                <button
                  key={s}
                  type="button"
                  role="tab"
                  aria-selected={statusF === s}
                  tabIndex={statusF === s ? 0 : -1}
                  onClick={() => setStatusF(s)}
                  // 日期筛选下后端只回当前这一页（orderApi.list 不接受 status /
                  // symbol 参数），再在这 10 条上本地过滤就会出现「页面上只剩 2 行、
                  // 分页器却写着共 137 条 / 14 页，翻下一页又是随机几行」，用户会以
                  // 为数据丢了。两个筛选因此在日期区间下禁用（切进去时一并清空），
                  // 而不是留着给出一个自相矛盾的画面。
                  // Under a date filter the backend returns one page only
                  // (orderApi.list takes no status/symbol), so filtering those 10
                  // rows locally left 2 rows under a pager claiming "137 items /
                  // 14 pages". Both filters are therefore disabled (and cleared)
                  // while a date range is set, rather than contradicting the pager.
                  disabled={dateFilterActive}
                  className={`ord-chip ${statusF === s ? 'on' : ''} ${dateFilterActive ? 'opacity-40' : ''}`}
                >
                  {s === 'ALL' ? t('signals.all') : t(`orders.status.${s}`)}
                  {statusCounts && statusCounts[s] != null && <b>{statusCounts[s]}</b>}
                </button>
              ))}
            </div>
            <div className="ord-tb-r">
              {/* 同上：日期区间下这个框也禁用，见状态芯片处的说明。
                  Disabled under a date range as well; see the status chips. */}
              <input
                value={symbolF}
                onChange={(e) => setSymbolF(e.target.value)}
                placeholder={t('orders.symbolPlaceholder')}
                aria-label={t('orders.filterSymbol')}
                disabled={dateFilterActive}
                className={`input ord-in-sym w-36 ${dateFilterActive ? 'opacity-40' : ''}`}
              />
              {/* 自己画的月历（components/tr2/DateRange），不用浏览器自带的日期框 / hand-drawn calendar, not the native picker */}
              <DateRange
                from={sinceF}
                to={untilF}
                fromLabel={t('orders.filterFrom')}
                toLabel={t('orders.filterTo')}
                onFrom={(v) => { setSinceF(v); clearRowFilters(); setPage(0) }}
                onTo={(v) => { setUntilF(v); clearRowFilters(); setPage(0) }}
              />
              {dateFilterActive && (
                <button
                  type="button"
                  onClick={() => { setSinceF(''); setUntilF(''); setPage(0) }}
                  className="btn btn-ghost h-8 px-3 text-xs"
                >
                  {t('orders.clearDateFilter')}
                </button>
              )}
            </div>
          </div>

          {/* 禁用需要配一句说明。此前状态芯片与品种框在日期区间下只是变灰、不可点，
              没有任何文字告诉人为什么——而灰掉的控件最常见的解读是"坏了"，不是
              "这个组合不支持"。disabled 元素在 Chrome 上不派发鼠标事件，title 提示
              根本弹不出来，所以必须是一行可见的文字。
              role="status" 让读屏在切进日期区间时把这句话读出来，否则视障用户只会
              发现焦点跳过了那几个控件。
              A disabled control needs a sentence next to it. The status chips and
              symbol box merely greyed out under a date range with nothing saying
              why — and a greyed control reads as "broken" far more often than as
              "unsupported combination". A title tooltip cannot work here: Chrome
              dispatches no mouse events on disabled elements, so it has to be
              visible text. role="status" makes a screen reader announce it when
              the date range goes on, otherwise those controls just silently drop
              out of the tab order. */}
          {dateFilterActive && (
            <p role="status" className="mt-2 text-xs text-neutral-500">
              {t('orders.filterDisabledUnderDate')}
            </p>
          )}

          {pageLoading && visibleOrders.length === 0 ? (
            skeletonSlips
          ) : visibleOrders.length === 0 ? (
            <div className="dsh-tile dsh-tp-empty">
              <span className="dsh-tp-eic" aria-hidden="true"><Ic n="clock" /></span>
              <p>{t('orders.empty')}</p>
              <small>{t('orders.emptyHint')}</small>
            </div>
          ) : (
            dayGroups.map((g, gi) => {
              // 错峰序号跨日期组连续往下数（renderSlip 里再封顶 5）。以前是 gi × 10 + i：
              // 第二组从第 10 位起算，第三组要等 900ms 才开始出现。
              // The stagger index runs on across day groups (capped at 5 in renderSlip). It
              // used to be gi × 10 + i: the second group started at slot 10 and the third
              // waited 900ms before appearing.
              const start = dayGroups.slice(0, gi).reduce((n, x) => n + x.items.length, 0)
              return (
                <section key={g.key} className="dsh-lg-day">
                  <header className="dsh-hs-dh"><b>{g.label}</b><span>{g.sub}</span><span>{t('tr2.lg.dayCount', { n: g.items.length })}</span></header>
                  {g.items.map((o, i) => renderSlip(o, start + i))}
                </section>
              )
            })
          )}

          {/* 分页：每页 10 条。不设日期筛选时在实时集合上本地翻页（新单即时可见）；
              设了日期筛选则向后端按页请求，可翻到实时那 100 条之外的历史订单。
              Pagination: 10 per page. Without a date filter, page the live set
              locally (new orders show instantly); with a date filter, page via the
              backend, reaching history beyond the live 100. */}
          {(visibleOrders.length > 0 || dateFilterActive) && (
            <Pager
              page={safePage}
              totalPages={totalPages}
              total={pageTotal}
              loading={pageLoading}
              onPrev={() => setPage(Math.max(0, safePage - 1))}
              onNext={() => setPage(Math.min(totalPages - 1, safePage + 1))}
              v2
            />
          )}
        </>
      )}

      {confirmCancel && (
        <ConfirmModal
          // 标题问一句、确认写动词、放弃写「保留」：以前三处都是「取消 / 关闭」，用户分不清
          // 按哪个才是撤单。被撤的是 PENDING（待执行）的平台指令，不是券商挂单，所以不叫「挂单」。
          // A question for the title, a verb to confirm, "keep" to back out: all three used to
          // read cancel / close and nobody could tell which one cancelled the order. This is a
          // PENDING platform order, not a broker pending order, hence no "pending order" wording.
          title={t('orders.cancelConfirm.title')}
          // 把要撤的那一单原样复述一遍（品种 · 方向 手数 · 单号），不另造文案。
          // Restate what's about to be cancelled; no new copy invented.
          message={`${displaySymbol(confirmCancel.symbol)} · ${confirmCancel.side === 'BUY' ? t('common.buy') : t('common.sell')} ${fmtLots(confirmCancel.volume)}${confirmCancel.mt5Ticket ? ` · #${confirmCancel.mt5Ticket}` : ''}`}
          confirmLabel={t('orders.cancelConfirm.confirm')}
          cancelLabel={t('orders.cancelConfirm.keep')}
          danger
          busy={cancellingId === confirmCancel.id}
          onConfirm={() => {
            const o = confirmCancel
            setConfirmCancel(null)
            void doCancel(o.id)
          }}
          onCancel={() => setConfirmCancel(null)}
        />
      )}

      {toast && <Toast key={toast.id} toast={toast} />}
    </div>
  )
}
