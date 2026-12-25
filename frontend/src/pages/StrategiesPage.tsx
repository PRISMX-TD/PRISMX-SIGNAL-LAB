// 自定义策略页：挑条件 → 查数据覆盖 → 回测 → 启用 → 触发个人信号 → 一键下单。
// 只触发这个用户自己的信号（strategy_signals 表，与全站信号表完全独立），一键下单
// 复用图表页同款的手动下单弹窗（ChartOrderModal + placeManualOrder），不经过
// signalId，没有任何 Order 相关的后端改动。
//
// 本页只做编排：状态管理、数据加载、弹窗接线。条件编辑器、回测面板、策略卡片、
// 信号列表都在 components/strategies/ 下——此前这些全挤在本文件的 1321 行里，
// 加入条件编辑器与成本/样本外展示后必然失控。
//
// Custom strategies page: pick conditions, check data coverage, backtest,
// enable, get personal signals on trigger, one-click order. Fires only this
// user's own signals (the strategy_signals table, fully separate from the shared
// signals table); one-click order reuses the charts page's manual-order modal
// (ChartOrderModal + placeManualOrder) — no signalId involved, no Order-side
// backend changes.
//
// This page is orchestration only: state, data loading, modal wiring. The
// condition editor, backtest panel, strategy card and signal list all live under
// components/strategies/ — they used to be crammed into this file's 1321 lines,
// which adding a condition editor plus cost/out-of-sample views would have made
// unmanageable.
import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router-dom'
import { useAuth } from '../store/auth'
import { useLive } from '../store/live'
import { ApiHttpError, strategyApi } from '../api/client'
import { localizeApiError } from '../api/utils'
import type {
  StopLossMethod,
  StrategyBacktestResult,
  StrategyPerformance,
  StrategyPresets,
  StrategySessionFilter,
  StrategySignal,
  StrategyTemplateKey,
  TakeProfitMethod,
  UserStrategy,
} from '../api/types'
import ChartOrderModal from '../components/order/ChartOrderModal'
import ConfirmModal from '../components/ui/ConfirmModal'
import Ic from '../components/dash2/Ic'
import StratCard, { StratHow, StratSkeleton, StratSlot } from '../components/msc2/StratCard'
import StratEditor from '../components/msc2/StratEditor'
import { PLUS } from '../components/msc2/StratParts'
import StratPresets from '../components/msc2/StratPresets'
import StratSignals from '../components/msc2/StratSignals'
import {
  defaultParams,
  type ConditionPayload,
  type UsageCatalog,
} from '../components/strategies/conditionTypes'
import { useOrderPlacement } from '../components/signals/hooks'
import { usePollWhileVisible, winratePollMs } from '../utils/hooks/usePollWhileVisible'
import { useBackToClose } from '../utils/hooks/useBackToClose'
import { usePresence, SHEET_EXIT_MS } from '../utils/hooks/usePresence'
import { useDocumentTitle } from '../utils/hooks/useDocumentTitle'
import { appTitle } from '../utils/routeTitle'
import { TEMPLATE_LABEL_KEYS } from '../utils/strategyTemplates'
import Toast from '../components/ui/Toast'
import { nextExpiryIn } from '../components/strategies/strategyExpiry'
import MsManual from '../components/ms2/MsManual'
import { msActive, useManualStrategies } from '../utils/manualStrategies'
import { useToastState } from '../utils/hooks/useToastState'
import { learnStrategyLimit, readStrategyLimit } from '../utils/strategyLimit'
import { UPGRADE_CONTACT } from '../utils/upgradeContact'

// 每个预设的一句话说明。这些文案 i18n 里一直有（templateXxxDesc），但自从模板
// 参数表单被条件编辑器取代后就没有出口了——预设选择器只显示名字，"MACD 金叉死叉"
// 对新手不构成信息。推荐卡片把它们放回界面上。
// One-line description per preset. These strings have always existed in i18n
// (templateXxxDesc) but lost their surface when the template param form gave way
// to the condition editor: the picker showed names only, and "MACD Cross" tells a
// beginner nothing. The recommendation cards put them back on screen.
const TEMPLATE_DESC_KEYS: Record<StrategyTemplateKey, string> = {
  ma_trend: 'strategy.templateMaTrendDesc',
  macd_cross: 'strategy.templateMacdCrossDesc',
  rsi_reversal: 'strategy.templateRsiReversalDesc',
  bollinger_breakout: 'strategy.templateBollingerBreakoutDesc',
  donchian_breakout: 'strategy.templateDonchianBreakoutDesc',
  macd_rsi_combo: 'strategy.templateMacdRsiComboDesc',
}

// 未保存草稿的回测结果归属键。用一个不可能与 UUID 冲突的字面量。
// Key under which an unsaved draft's backtest result is stored; a literal that
// can't collide with a UUID.
const NEW_DRAFT_KEY = '__draft__'

// 草稿：编辑中的策略。template 只记录"从哪个预设起步"，从零搭起时为 null。
// A draft strategy being edited. `template` only records which preset it started
// from, and is null when built from scratch.
interface Draft {
  id?: string
  template: StrategyTemplateKey | null
  name: string
  // rules 里也带着 symbol / interval，必须与下面两个字段始终相等——后端把不一致
  // 当 400。所以改品种或周期的地方必须同时改这三处。
  // `rules` carries its own symbol/interval, which must always equal the two
  // fields below: the backend 400s on a mismatch. Every place that changes the
  // symbol or interval therefore has to update all three.
  rules: ConditionPayload
  // 这条策略是从旧 AST 结构载入的，条件已被换成初始值，需要用户重新配置后再保存。
  // 只用于在编辑器里显示提示，不参与提交。
  // This draft was loaded from a legacy AST strategy and its conditions were
  // replaced with a starting value, so the user has to reconfigure before saving.
  // Display-only; never submitted.
  legacyRules?: boolean
  symbol: string
  interval: string
  stopLossMethod: StopLossMethod
  stopLossValue: number
  takeProfitMethod: TakeProfitMethod
  takeProfitValue: number
  oneTradeAtATime: boolean
  exitTimeoutBars: number | null
  dailySignalCap: number | null
  cooldownMinutes: number | null
  sessionFilter: StrategySessionFilter | null
}

// 新草稿的初始条件只能由后端目录给出：合法的 (指标, 用法, 参数) 组合与参数默认值
// 都登记在 usages 里，前端凭空造一条就是在复制一份会漂移的副本。所以 emptyDraft
// 要求先拿到目录，页面在目录到手之前不渲染编辑器。
// A new draft's first condition can only come from the backend catalogue: the
// legal (indicator, usage, params) combinations and their defaults are registered
// in `usages`, and inventing one here would be a second copy that drifts. So
// emptyDraft demands the catalogue, and the page holds the editor back until it
// has arrived.
function emptyDraft(symbol: string, interval: string, catalog: UsageCatalog): Draft {
  const indicator = catalog.indicators[0]
  const usage = indicator?.usages[0]
  return {
    template: null,
    name: '',
    rules: {
      logic: 'AND',
      symbol,
      interval,
      conditions:
        indicator && usage
          ? [{ indicator: indicator.key, usage: usage.key, params: defaultParams(usage) }]
          : [],
    },
    symbol,
    interval,
    stopLossMethod: 'percent',
    stopLossValue: 1.0,
    takeProfitMethod: 'rr',
    takeProfitValue: 2.0,
    oneTradeAtATime: true,
    exitTimeoutBars: null,
    dailySignalCap: null,
    cooldownMinutes: null,
    sessionFilter: null,
  }
}

// 旧 AST 结构的策略在库里原样留着：迁移只把它们停用，没有重写 rules（旧 AST 的
// 表达力超出新结构，自动映射只能是猜测）。所以接口照样会把 { long, short } 这种
// 形状发过来，编辑器一读 rules.conditions 就是 undefined。
// 这里识别出来并换成一条合法初始条件，配合 legacyRules 提示让用户重新配置——直接
// 放行会让「点编辑就白屏」，而白屏比要求重配一次坏得多。
// Legacy-AST strategies stay in the database as-is: the migration only disabled
// them and left `rules` untouched (the old AST out-expresses the new structure,
// so any mapping would be guesswork). The API therefore still serves shapes like
// { long, short }, where the editor reads rules.conditions as undefined.
// This detects them and substitutes one valid starting condition, paired with the
// legacyRules notice so the user reconfigures — passing them through would mean a
// blank screen on clicking edit, which is far worse than asking for a redo.
const isLegacyRules = (rules: ConditionPayload | undefined | null): boolean =>
  !rules || !Array.isArray(rules.conditions) || rules.conditions.length === 0

function draftFromStrategy(s: UserStrategy, catalog: UsageCatalog): Draft {
  const legacy = isLegacyRules(s.rules)
  const base = emptyDraft(s.symbol, s.interval, catalog)
  return {
    id: s.id,
    template: s.template,
    name: s.name ?? '',
    rules: legacy ? base.rules : { ...s.rules, symbol: s.symbol, interval: s.interval },
    legacyRules: legacy,
    symbol: s.symbol,
    interval: s.interval,
    stopLossMethod: s.stopLossMethod,
    stopLossValue: s.stopLossValue,
    takeProfitMethod: s.takeProfitMethod,
    takeProfitValue: s.takeProfitValue,
    oneTradeAtATime: s.oneTradeAtATime,
    exitTimeoutBars: s.exitTimeoutBars,
    dailySignalCap: s.dailySignalCap,
    cooldownMinutes: s.cooldownMinutes,
    sessionFilter: s.sessionFilter,
  }
}

// 预设条件必须深拷贝再进 Draft：`templates()` 的响应被缓存在页面 state 里，
// 直接把同一个对象引用塞进 Draft，用户改条件参数时会就地改掉这份缓存——下次再
// 从同一个预设起步就不是原始预设了。
// Deep-copy a preset's conditions before they enter a Draft: the templates()
// response is cached in page state, so handing the same object reference to the
// Draft would let param edits mutate that cache in place — starting from the same
// preset a second time would no longer give the original.
function cloneEnvelope(payload: ConditionPayload): ConditionPayload {
  return JSON.parse(JSON.stringify(payload)) as ConditionPayload
}

// 每秒走一次的时钟只推信号列表（到期实时置灰），不再带着整页重画
// The 1s clock drives only the signal list (live grey-out on expiry), not the whole page
function ClockedSignals(props: Omit<ComponentProps<typeof StratSignals>, 'now'>) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  return <StratSignals {...props} now={now} />
}

export default function StrategiesPage() {
  const { t } = useTranslation()
  const { user } = useAuth()
  const { accounts, activeSymbols, refreshAll, wsConnected } = useLive()
  const { toast, placeStrategyOrder } = useOrderPlacement()
  // 「自动 / 手动」两个页签（手动策略 2026-12-21）：?k=manual 落在手动，别的页面（下单面板的「管理手动策略」）就是这么跳过来的。
  // Auto / Manual tabs; ?k=manual lands on Manual (how the order ticket's "manage" link arrives).
  const [sp, setSp] = useSearchParams()
  const msState = useManualStrategies()
  // 后端还没有手动策略时（msState.off）只有「自动」，页签也不画 / with no backend support only Auto exists and no tabs show
  const kind: 'auto' | 'manual' = sp.get('k') === 'manual' && !msState.off ? 'manual' : 'auto'
  const setKind = (k: 'auto' | 'manual') => setSp(k === 'manual' ? { k: 'manual' } : {}, { replace: true })
  const msCount = msActive(msState).length
  const { toast: msToast, showToast: msShow } = useToastState()
  const [msNew, setMsNew] = useState(0)

  const [strategies, setStrategies] = useState<UserStrategy[]>([])
  const [signals, setSignals] = useState<StrategySignal[]>([])
  // 每个策略一份实盘绩效。按 id 存 map 而不是塞进 strategies：绩效来自另一个端点，
  // 混进策略对象会让"策略没变但绩效变了"也触发整列表重渲染。
  // One live-performance record per strategy, keyed by id rather than merged into
  // `strategies`: it comes from a separate endpoint, and merging would re-render
  // the whole list whenever only a win rate moved.
  const [performance, setPerformance] = useState<Record<string, StrategyPerformance>>({})
  // 本次会话内每个策略最近一次回测的胜率。key 用 strategy id；新建（未保存）策略
  // 的回测结果无处归属，用 NEW_DRAFT_KEY 兜着，保存后不迁移——它对比的是"这一版
  // 规则"，保存后的策略应该重新跑一次才有意义。
  // Win rate of the latest backtest per strategy in this session, keyed by id. A
  // run on an unsaved draft has no id, so it lands under NEW_DRAFT_KEY and is not
  // migrated on save: it reflects that draft's rules, and a saved strategy
  // deserves a fresh run.
  const [backtestWinRates, setBacktestWinRates] = useState<Record<string, number | null>>({})
  const [allSymbols, setAllSymbols] = useState<string[]>([])
  // 分区加载态而非全页一个开关。此前是 Promise.all 全部落地才渲染，任何一个请求
  // 慢下来整页就是白屏加转圈——策略列表明明已经到手也不上屏。
  // 「已加载」与「数据为空」必须是两个独立状态：合成一个的话，新用户会先闪一次
  // 「还没有创建任何策略」，老用户会看到自己的策略凭空出现。
  // Per-section loading rather than one page-wide switch. It used to wait for all
  // of Promise.all before rendering, so one slow request meant a blank page with
  // a spinner even though the strategy list had already arrived.
  // "Loaded" and "empty" must stay separate: conflated, a new user sees a flash
  // of "no strategies yet" and an existing one watches their strategies pop in.
  const [strategiesLoaded, setStrategiesLoaded] = useState(false)
  const [signalsLoaded, setSignalsLoaded] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const [signalsError, setSignalsError] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [presets, setPresets] = useState<StrategyPresets | null>(null)
  const [presetError, setPresetError] = useState<string | null>(null)
  // 指标与用法目录。新建草稿的初始条件、可选周期、条件数上限都要用它，所以目录
  // 没到手之前不能进编辑器——凭空造条件就是在前端复制一份会漂移的规格副本。
  // The indicator/usage catalogue. A new draft's first condition, the selectable
  // intervals and the condition cap all come from it, so the editor stays shut
  // until it arrives: inventing a condition here would fork the spec.
  const [catalog, setCatalog] = useState<UsageCatalog | null>(null)
  // 目录拉取失败必须能看见。此前这里是静默 catch，结果是「点按钮毫无反应」——
  // 编辑器靠 catalog 才能开，拿不到就每次点击都被挡掉，而用户看不到任何原因。
  // A failed catalogue fetch has to be visible. This used to be a silent catch,
  // which surfaced as buttons that simply do nothing: the editor needs the
  // catalogue to open, so every click was refused with no reason shown.
  const [catalogError, setCatalogError] = useState<string | null>(null)
  // 打开「新建」时先进预设选择，选完才进编辑器 / show the preset picker first
  const [picking, setPicking] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<UserStrategy | null>(null)
  // 删除进行中（确认框转忙碌态、关不掉）与删除失败的原因（留在确认框里，可以再点一次）。
  // Delete in flight (the confirm goes busy and can't be dismissed) and why it failed (kept in
  // the confirm so the user can try again).
  const [deleting, setDeleting] = useState(false)
  const [deleteErr, setDeleteErr] = useState<string | null>(null)
  // 启用 / 停用失败时列表上方的一行说明。/ The line above the list when enable / disable fails.
  const [toggleErr, setToggleErr] = useState<string | null>(null)
  // 切换请求还没回来的策略 id（见 toggleEnabled）。/ Strategy ids with a toggle in flight.
  const togglingRef = useRef(new Set<string>())
  const [orderTarget, setOrderTarget] = useState<StrategySignal | null>(null)
  const [clearingSignals, setClearingSignals] = useState(false)
  const [confirmClearSignals, setConfirmClearSignals] = useState(false)

  useBackToClose(draft != null, () => setDraft(null))
  // 预设弹窗不在这里挂：它的底层 GlassPop 自己挂了返回键，两处都挂会压两条历史、返回一次关不掉
  // The preset picker's back gesture is owned by its GlassPop; registering here too pushed a second entry
  useBackToClose(deleteTarget != null, () => setDeleteTarget(null))
  useBackToClose(orderTarget != null, () => setOrderTarget(null))
  // 下单弹窗关闭后多留 240ms 播退场。/ The order sheet stays 240ms after closing for its exit.
  // key 带打开次数的理由见 signals/useSignalTrade。/ Why the key carries the open count: see signals/useSignalTrade.
  const orderPresence = usePresence(orderTarget, SHEET_EXIT_MS)
  useBackToClose(confirmClearSignals, () => setConfirmClearSignals(false))

  const isPro = user?.plan === 'PRO'
  // 后台「仅 PRO」开关（pro_only）普通用户读不到，但 /strategies/symbols 受同一个开关管：免费用户拿到 200 = 开关关着，
  // 403 = 只给 PRO。页面本来就要拉这个接口，顺手记下结果；没判出来之前照旧按 PRO 处理。
  // The admin pro_only switch isn't readable by users, but /strategies/symbols sits behind the same gate: a 200 for a
  // free user means the switch is off, a 403 means PRO only. The page fetches it anyway; until known, PRO-only as before.
  const [openToAll, setOpenToAll] = useState<boolean | null>(null)
  const canUse = isPro || openToAll === true
  // 每人策略数上限：策略列表直接带（maxStrategies）。老后端不带时，退回从保存被拒的原文里认（见 utils/strategyLimit）
  // The per-user cap comes with the strategy list (maxStrategies); an older backend without it falls back to learning
  // it from a create refusal (utils/strategyLimit)
  const [limit, setLimit] = useState<number | null>(() => readStrategyLimit(user?.id))
  useEffect(() => { setLimit(readStrategyLimit(user?.id)) }, [user?.id])
  const onCreateError = (raw: string) => { if (learnStrategyLimit(user?.id, raw)) setLimit(readStrategyLimit(user?.id)) }

  const load = useCallback(async () => {
    // 每个请求自己落地、自己报错、自己结束加载态。不用 Promise.all 的返回值：
    // 那样又会退回"等最慢的那个"。此前 list/signals/coverage 三个共用失败路径，
    // 任一失败即整页空白且没有任何提示。
    // Each request lands, reports and clears its own loading state. The
    // Promise.all result isn't used, since that would go back to waiting for the
    // slowest. list/signals/coverage used to share a failure path, so any one of
    // them failing left the whole page blank with nothing explaining why.
    const list = strategyApi
      .list()
      .then((r) => {
        setStrategies(r.strategies)
        if (typeof r.maxStrategies === 'number' && r.maxStrategies > 0) setLimit(r.maxStrategies)
        setListError(null)
      })
      .catch((e) => {
        setListError(e instanceof Error ? localizeApiError(e.message) : t('common.error'))
      })
      .finally(() => setStrategiesLoaded(true))

    const signals = strategyApi
      .signals(20)
      .then((r) => {
        setSignals(r.signals)
        setSignalsError(null)
      })
      .catch((e) => {
        setSignalsError(e instanceof Error ? localizeApiError(e.message) : t('common.error'))
      })
      .finally(() => setSignalsLoaded(true))

    // 品种名单走专用端点：coverage 不传参会对每个 (品种, 周期) 组合各算一行
    // （42 个），而这里只需要品种名。统计数字由回测面板按当前选中的那一对单独拉取。
    // The symbol list comes from a dedicated endpoint: an argument-less coverage
    // computes a row per (symbol, interval) pair (42 of them) when all that's
    // needed here are the names. The statistics are fetched by the backtest panel
    // for the one pair it's showing.
    const symbols = strategyApi
      .symbolsWithHistory()
      .then((r) => {
        // 候选集取并集：刚接入、还没落下第一根收盘 K 线的品种在推但表里没有，
        // 不能因此从候选里消失；反之断线品种表里有、不在推，正是要被置灰的那些。
        // Union of both: a freshly fed symbol with no closed bar yet is pushing
        // but absent from the table and must not vanish from the candidates; a
        // disconnected one is in the table but not pushing, which is exactly
        // what gets greyed out.
        setAllSymbols(Array.from(new Set([...r.symbols, ...r.activeSymbols])))
        setOpenToAll(true)
      })
      // 名单拿不到只影响编辑器里的品种按钮，页面其余部分照常。编辑器那边有
      // activeSymbols 兜底（见渲染处的 allSymbols.length > 0 判断）。
      // A missing list only affects the editor's symbol buttons; the rest of the
      // page carries on. The editor falls back to activeSymbols (see the
      // allSymbols.length > 0 check at the render site).
      .catch((e) => { if (e instanceof ApiHttpError && e.status === 403) setOpenToAll(false) })

    // 预设与目录各自 catch，语义与此前一致：预设拿不到不该让整页失败，目录拿不到
    // 只该挡住编辑器。
    // Presets and the catalogue each catch on their own, as before: missing
    // presets must not fail the page, and a missing catalogue should only hold
    // the editor back.
    const templates = strategyApi
      .templates()
      .then((r) => {
        setPresets(r.presets)
        setPresetError(null)
      })
      .catch((e) => {
        setPresetError(e instanceof Error ? localizeApiError(e.message) : t('common.error'))
      })

    const usages = strategyApi
      .usages()
      .then((r) => {
        setCatalog(r)
        setCatalogError(null)
      })
      .catch((e) => {
        setCatalogError(e instanceof Error ? localizeApiError(e.message) : t('common.error'))
      })

    await Promise.all([list, signals, symbols, templates, usages])
  }, [])

  useDocumentTitle(appTitle(t('strategy.title')))
  useEffect(() => { load() }, [load])

  // 绩效逐个策略拉取（端点是 /{id}/performance，没有批量形态）。失败的那个静默跳过，
  // 不能因为一个策略的绩效 500 就让整页没有绩效。
  // Performance is fetched per strategy (the endpoint is /{id}/performance, with no
  // batch form). A failing one is skipped silently: one strategy's 500 must not
  // strip performance from the whole page.
  useEffect(() => {
    if (strategies.length === 0) return
    let cancelled = false
    strategyApi
      .allPerformance()
      .then((r) => {
        if (cancelled) return
        const next: Record<string, StrategyPerformance> = {}
        r.performance.forEach((p) => { next[p.strategyId] = p })
        setPerformance(next)
      })
      // 绩效拿不到只让卡片少一行数字，策略本身照常可看可编辑。
      // Missing performance only costs the cards a line of numbers; the
      // strategies stay readable and editable.
      .catch(() => {})
    return () => { cancelled = true }
    // 依赖策略数量而非 strategies 本身：这个数组每次 load() 都是新引用，
    // 依赖它会让每轮 45 秒轮询都重拉一次绩效。数量变了才需要重拉。
    // Keyed on the count rather than `strategies`: that array is a fresh
    // reference after every load(), so depending on it would refetch on each
    // 45s poll. Only a change in count needs a refetch.
  }, [strategies.length])

  // 策略卡上的「刚触发」到时间要自己消失：只在下一条信号到期那一刻重画一次
  // The cards' "just fired" mark must clear by itself: re-render once, when the next signal expires
  const [expiryTick, setExpiryTick] = useState(0)
  useEffect(() => {
    const wait = nextExpiryIn(signals.map((x) => x.createdAt), Date.now())
    if (wait == null) return
    const timer = window.setTimeout(() => setExpiryTick((n) => n + 1), wait)
    return () => window.clearTimeout(timer)
  }, [signals, expiryTick])

  // 我的策略信号轮询：前台才轮询，回前台立即刷（2 秒去重）；WS 在线 3 分钟兜底、断线 45 秒
  // （与胜率卡同一节奏，见 winratePollMs）。
  // Poll my strategy signals only while visible, refresh on return (2s de-dupe); 3 min fallback with
  // the WS up, 45 s without (same cadence as the win-rate card, see winratePollMs).
  usePollWhileVisible(
    (isCurrent) => {
      // 把 Promise 交回去：失败时 usePollWhileVisible 记下，回前台立刻重拉。
      // Hand the Promise back: on failure usePollWhileVisible retries on return to the foreground.
      return strategyApi.signals(20).then((r) => { if (isCurrent()) setSignals(r.signals) })
    },
    () => winratePollMs(wsConnected),
    [],
    { immediate: false },
  )

  const openNewDraft = () => {
    if (full) return
    setPresetError(null)
    setPicking(true)
  }

  // template 为 null 表示从空白开始；否则载入该预设的条件列表（深拷贝）。
  // 预设只有 logic + conditions，品种与周期得用草稿当前选中的那一对补齐才是一份
  // 完整的 rules——后端要求 rules 里的两项与顶层完全相等。
  // A null template means start blank; otherwise load that preset's conditions
  // (deep-copied). A preset carries only logic + conditions, so the draft's own
  // symbol/interval are spliced in to make a complete `rules`: the backend
  // requires those two to equal the top-level fields exactly.
  const startFromPreset = (template: StrategyTemplateKey | null) => {
    if (!catalog) return
    // 默认周期优先 15m：目录按周期长短排序，第一项是 1m，而 1m 上噪声远多于信号，
    // 拿它当新手默认值只会让第一次回测看起来一塌糊涂。目录里没有 15 才退回首项。
    // Default to 15m when offered: the catalogue is ordered by length so the first
    // entry is 1m, where noise swamps signal — a poor default that would make a
    // beginner's first backtest look broken. Falls back to the first entry.
    const interval = catalog.intervals.includes('15') ? '15' : catalog.intervals[0] ?? '15'
    const base = emptyDraft(activeSymbols[0] ?? allSymbols[0] ?? 'XAUUSD', interval, catalog)
    const preset = template != null ? presets?.[template] : null
    setDraft(
      preset != null
        ? {
            ...base,
            template,
            rules: cloneEnvelope({ ...preset, symbol: base.symbol, interval: base.interval }),
          }
        : base,
    )
    setPicking(false)
  }

  // 目录未到手时不开编辑器：旧结构策略要靠目录才能拿到合法的替代条件，没有它就
  // 只能塞一份空条件，反而把「点编辑就崩」换成「保存必然 400」。
  // Don't open the editor before the catalogue arrives: a legacy-structure
  // strategy needs it to obtain a valid replacement condition, and without one
  // we'd only trade "crashes on edit" for "guaranteed 400 on save".
  const openEditDraft = (s: UserStrategy) => {
    if (!catalog) return
    setDraft(draftFromStrategy(s, catalog))
  }

  const onSaved = (s: UserStrategy) => {
    setStrategies((prev) => {
      const idx = prev.findIndex((p) => p.id === s.id)
      if (idx === -1) return [...prev, s]
      const next = [...prev]
      next[idx] = s
      return next
    })
    setDraft(null)
  }

  // 回测结果只取胜率一项存下来供卡片对比。insufficientData 时 summary 缺席，
  // 必须先判这一项，否则读到 undefined。
  // Only the win rate is kept for the card comparison. With insufficientData the
  // summary is absent, so that flag has to be checked first or this reads undefined.
  const onBacktestResult = (strategyId: string | null, result: StrategyBacktestResult) => {
    const rate = result.insufficientData ? null : result.summary.winRate
    setBacktestWinRates((prev) => ({ ...prev, [strategyId ?? NEW_DRAFT_KEY]: rate }))
  }

  // 未命名策略的显示名（按模板），卡片与切换失败的提示共用。/ Unnamed strategies' display name, shared.
  const fallbackNameOf = (s: UserStrategy) => (s.template ? t(TEMPLATE_LABEL_KEYS[s.template]) : t('strategy.nameplaceholderCustom'))

  // 启用 / 停用：先乐观地翻转，再落库；失败就只把这一条翻回去，并在列表上方说明原因。
  // 同一条策略的请求没回来之前再点会被忽略：两个相反的请求可能乱序到达，最后落库的
  // 就不是屏幕上显示的那个状态。
  // Enable / disable: flip optimistically, then persist; on failure flip just that one back and
  // say why above the list. Taps on the same strategy while its request is in flight are
  // ignored: two opposite requests can land out of order and leave the server disagreeing
  // with the screen.
  const toggleEnabled = async (s: UserStrategy) => {
    if (togglingRef.current.has(s.id)) return
    togglingRef.current.add(s.id)
    const next = !s.enabled
    setToggleErr(null)
    setStrategies((prev) => prev.map((p) => (p.id === s.id ? { ...p, enabled: next } : p)))
    try {
      const updated = await strategyApi.update(s.id, { enabled: next })
      setStrategies((prev) => prev.map((p) => (p.id === s.id ? updated : p)))
    } catch (err: unknown) {
      setStrategies((prev) => prev.map((p) => (p.id === s.id ? { ...p, enabled: s.enabled } : p)))
      const detail = err instanceof Error ? localizeApiError(err.message) : ''
      setToggleErr(`${t('strategy.toggleFailed', { name: s.name?.trim() || fallbackNameOf(s) })}${detail ? ` ${detail}` : ''}`)
    } finally {
      togglingRef.current.delete(s.id)
    }
  }

  // 删除不做乐观：确认框转忙碌态等结果；失败把原因留在确认框里，用户可以再点一次或取消。
  // 以前没有 try/catch，失败时确认框停着没有任何反应，按钮还能一直点。
  // Delete is not optimistic: the confirm goes busy until the result; a failure stays in the
  // confirm so the user can retry or cancel. There was no try/catch, so a failure left the
  // dialog sitting there with no reaction and the button still live.
  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return
    const target = deleteTarget
    setDeleting(true)
    setDeleteErr(null)
    try {
      await strategyApi.remove(target.id)
      setStrategies((prev) => prev.filter((p) => p.id !== target.id))
      setDeleteTarget(null)
    } catch (err: unknown) {
      setDeleteErr(err instanceof Error ? localizeApiError(err.message) : t('common.error'))
    } finally {
      setDeleting(false)
    }
  }

  const doClearSignals = async () => {
    setClearingSignals(true)
    try {
      await strategyApi.clearSignals()
      setSignals([])
      // 仪表盘/信号面板页也读同一份 strategySignals（live.tsx），一并刷新，
      // 避免清空后那两处还挂着旧数据。
      // The dashboard/signals page read the same strategySignals slice
      // (live.tsx); refresh it too, so cleared signals don't linger there.
      await refreshAll()
    } finally {
      setClearingSignals(false)
      setConfirmClearSignals(false)
    }
  }

  const handleOrderConfirm = async (
    volume: number, mt5Login: string | null, stopLoss: number | null,
    takeProfit: number | null, clientOrderId: string,
  ) => {
    // 抛错而不是 return：OrderSheet 的契约是「Promise 正常 resolve = 已提交」，
    // 提前 return 也算 resolve，于是一单都没发、界面却渲染出「已提交」回执。
    // Throw rather than return: OrderSheet treats a resolved promise as "submitted"
    // and renders a receipt, so an early return fabricates a confirmation.
    if (!orderTarget) throw new Error(String(t('common.error')))
    await placeStrategyOrder(orderTarget.symbol, orderTarget.side, volume, mt5Login, stopLoss, takeProfit, clientOrderId)
  }

  const src = draft?.id ? strategies.find((s) => s.id === draft.id) ?? null : null
  // 已经满了（上限已知时）：新建入口直接拦住并说明，不让用户走完四步才在保存时被拒
  // Full (when the cap is known): stop at the entry with the reason instead of a refusal after four steps
  const full = limit != null && strategiesLoaded && !listError && strategies.length >= limit
  const canNew = canUse && catalog != null && !full

  // 编辑器换掉列表整页显示，打开时回到顶上 / the editor replaces the list, so open it at the top
  const editorOpen = draft != null
  useEffect(() => { if (editorOpen) window.scrollTo({ top: 0 }) }, [editorOpen])

  const autoN = strategiesLoaded && canUse && !listError ? strategies.length : 0
  const kinds = msState.off ? null : (
    <div className="dsh-sgm dsh-ms-kind" role="group" aria-label={t('ms2.kindAria')}>
      <button type="button" aria-pressed={kind === 'auto'} onClick={() => setKind('auto')}>{t('ms2.kAuto')}{autoN > 0 && <span className="num">{autoN}</span>}</button>
      <button type="button" aria-pressed={kind === 'manual'} onClick={() => setKind('manual')}>{t('ms2.kManual')}{msCount > 0 && <span className="num">{msCount}</span>}</button>
    </div>
  )

  return (
    <div className="dsh dsh-cs">
      {draft ? (
        // 目录未到手（拉取失败）时不渲染编辑器：指标清单、可选周期、条件数上限全靠它。
        // No editor without the catalogue: the indicator list, intervals and condition cap all come from it.
        catalog ? (
          <StratEditor
            draft={draft}
            src={src}
            tplLabel={draft.template ? t(TEMPLATE_LABEL_KEYS[draft.template]) : null}
            activeSymbols={activeSymbols}
            allSymbols={allSymbols.length > 0 ? allSymbols : activeSymbols}
            catalog={catalog}
            onChange={setDraft}
            onCancel={() => setDraft(null)}
            onSaved={onSaved}
            onBacktestResult={onBacktestResult}
            onCreateError={onCreateError}
          />
        ) : (
          <section className="dsh-tile dsh-cs-empty dsh-lg">{t('common.loading')}</section>
        )
      ) : (
        kind === 'manual' ? (
          <>
            <header className="dsh-cs-head">
              <div>
                <h1>{t('strategy.title')}{msCount > 0 && <span className="num">{msCount}</span>}</h1>
                <p>{t('ms2.sub')}</p>
              </div>
              {msCount > 0 && (
                <button className="dsh-tbtn dsh-go dsh-lg" type="button" aria-haspopup="dialog"
                  onClick={() => setMsNew((n) => n + 1)}>
                  {PLUS}{t('ms2.newTitle')}
                </button>
              )}
            </header>
            {kinds}
            <MsManual accounts={accounts} isPro={isPro} notify={msShow} newReq={msNew} />
          </>
        ) : (
        <>
          <header className="dsh-cs-head">
            <div>
              <h1>{t('strategy.title')}{strategiesLoaded && canUse && !listError && (
                <span className="num">
                  {limit != null ? `${strategies.length} / ${limit}` : strategies.length}
                </span>
              )}</h1>
              <p>{t('msc2.strat.sub')}</p>
            </div>
            {/* 新建按钮：目录拿不到时禁用——新草稿的第一条条件必须由目录给出
                Disabled without the catalogue, since a new draft's first condition has to come from it */}
            {canUse && strategiesLoaded && strategies.length > 0 && (
              <button className="dsh-tbtn dsh-go dsh-lg" type="button" onClick={openNewDraft} disabled={!catalog || full} aria-haspopup="dialog">
                {PLUS}{t('strategy.newStrategy').replace(/^\+\s*/, '')}
              </button>
            )}
          </header>
          {kinds}

          {!canUse && (
            <div className="dsh-tile dsh-cs-pro">
              <span className="dsh-tp-eic" aria-hidden="true"><Ic n="lock" /></span>
              <p>{t('strategy.proOnlyHint')}</p>
              <Link className="dsh-tbtn dsh-go" to={UPGRADE_CONTACT}>{t('nav.upgrade')}</Link>
            </div>
          )}

          {/* 目录拉不到时新建与编辑都开不了，原因要摆出来（此前静默失败，按钮点了没反应）
              Without the catalogue nothing can open, so say why (it used to fail silently) */}
          {catalogError && (
            <div className="dsh-cs-note dsh-warn" role="alert">
              <p>{t('strategy.catalogUnavailable')} {catalogError}</p>
              <button className="dsh-tbtn dsh-sm" type="button" onClick={() => { void load() }}>{t('common.retry')}</button>
            </div>
          )}
          {full && (
            <div className="dsh-cs-note dsh-warn" role="status">
              <p>{t('msc2.strat.limitFull', { max: limit })}</p>
            </div>
          )}
          {toggleErr && (
            <div className="dsh-cs-note dsh-bad" role="alert">
              <p>{toggleErr}</p>
              <button className="dsh-cs-x" type="button" onClick={() => setToggleErr(null)} aria-label={t('common.close')}><Ic n="x" /></button>
            </div>
          )}

          {/* 四态：未加载骨架、失败说原因、加载完为空才说没有策略、有就列出来
              Four states: skeleton, the reason on failure, empty only once loaded, else the list */}
          {!strategiesLoaded ? (
            <div className="dsh-cs-grid" aria-busy="true">{[0, 1, 2].map((i) => <StratSkeleton key={i} />)}</div>
          ) : listError ? (
            <div className="dsh-tile dsh-cs-empty" role="alert">
              <p>{t('msc2.strat.listErr')}</p>
              <small>{t('strategy.listUnavailable')} {listError}</small>
              <button className="dsh-tbtn" type="button" onClick={() => { void load() }}>{t('common.retry')}</button>
            </div>
          ) : strategies.length === 0 ? (
            canUse ? (
              <>
                {/* 还没有策略：先讲清楚流程是「挑条件 → 回测 → 才启用」，而不是「建好就等着赚钱」
                    No strategy yet: explain pick → backtest → only then enable, not "build it and wait" */}
                <StratHow />
                <div className="dsh-cs-start">
                  <button className="dsh-tbtn dsh-go dsh-lg" type="button" onClick={openNewDraft} disabled={!canNew} aria-haspopup="dialog">{t('msc2.strat.startPresets')}</button>
                  <button className="dsh-tbtn dsh-lg dsh-line" type="button" onClick={() => startFromPreset(null)} disabled={!canNew}>{t('msc2.strat.startBlank')}</button>
                </div>
              </>
            ) : (
              <div className="dsh-tile dsh-cs-empty"><p>{t('strategy.noStrategies')}</p></div>
            )
          ) : (
            <div className="dsh-cs-grid">
              {strategies.map((s, i) => (
                <StratCard
                  key={s.id}
                  index={i}
                  s={s}
                  perf={performance[s.id] ?? null}
                  bt={backtestWinRates[s.id] ?? null}
                  name={fallbackNameOf(s)}
                  catalog={catalog}
                  signals={signals}
                  legacy={isLegacyRules(s.rules)}
                  onEdit={catalog ? () => openEditDraft(s) : null}
                  onToggle={() => toggleEnabled(s)}
                  onDelete={() => { setDeleteErr(null); setDeleteTarget(s) }}
                />
              ))}
              {canUse && !full && <StratSlot onPick={openNewDraft} onBlank={() => startFromPreset(null)} disabled={!canNew} />}
            </div>
          )}

          <ClockedSignals
            signals={signals}
            loaded={signalsLoaded}
            error={signalsError}
            strategies={strategies}
            nameOf={(s) => s.name?.trim() || fallbackNameOf(s)}
            onOrder={setOrderTarget}
            onClear={() => setConfirmClearSignals(true)}
            onRetry={() => { void load() }}
          />
        </>
        )
      )}

      <p className="dsh-cs-disc">{kind === 'manual' ? t('ms2.disc') : t('strategy.disclaimer')}</p>

      {picking && (
        <StratPresets
          options={
            presets
              ? (Object.keys(presets) as StrategyTemplateKey[]).map((key) => ({
                  key,
                  label: t(TEMPLATE_LABEL_KEYS[key]),
                  desc: t(TEMPLATE_DESC_KEYS[key]),
                }))
              : []
          }
          presets={presets}
          symbols={activeSymbols}
          loading={presets == null && presetError == null}
          error={presetError}
          onStart={startFromPreset}
          onCancel={() => setPicking(false)}
        />
      )}

      {confirmClearSignals && (
        <ConfirmModal
          title={t('strategy.clearSignals')}
          message={t('strategy.clearSignalsConfirm')}
          danger
          busy={clearingSignals}
          onConfirm={doClearSignals}
          onCancel={() => setConfirmClearSignals(false)}
        />
      )}

      {deleteTarget && (
        <ConfirmModal
          title={t('strategy.delete')}
          message={t('strategy.deleteConfirm')}
          danger
          busy={deleting}
          onConfirm={confirmDelete}
          onCancel={() => setDeleteTarget(null)}
        >
          {deleteErr && <p className="dsh-cs-err" role="alert">{deleteErr}</p>}
        </ConfirmModal>
      )}

      {orderPresence.shown && (
        <ChartOrderModal
          key={`${orderPresence.shown.id}:${orderPresence.openSeq}`}
          symbol={orderPresence.shown.symbol}
          side={orderPresence.shown.side}
          accounts={accounts}
          refPrice={orderPresence.shown.entry}
          initialStopLoss={orderPresence.shown.stopLoss}
          initialTakeProfit={orderPresence.shown.takeProfit}
          closing={orderPresence.closing}
          onCancel={() => setOrderTarget(null)}
          onConfirm={handleOrderConfirm}
        />
      )}

      {toast && (
        <Toast key={toast.id} toast={toast} />
      )}
      {msToast && <Toast key={msToast.id} toast={msToast} />}
    </div>
  )
}
