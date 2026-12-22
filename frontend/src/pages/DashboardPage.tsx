// 仪表盘页（2.0，版本四「浮层」，样稿见桌面「Signal Lab 全新UI设计/02 仪表盘样稿/v4-float.html」）
//   提示位（比赛 / 财经走马灯、新手引导、通知设备、抽奖券，各自按条件出现）
//   账户条 → 自选行情 → 焦点品种（走势 · 方向共振 · 可执行信号）
//   时段胜率 | 今日财经
//   当前持仓 | 我的交易表现
// 手机上：账户、自选、走势、方向共振、可执行信号、今日财经、当前持仓、时段胜率、交易表现（第二十九、三十一轮）。
// 整页只有一个焦点品种：自选行情、持仓、左右箭头都改它。原来的「其他活跃信号」按用户要求从仪表盘拿掉（第二十八轮），
// 完整信号列表在信号页。下单流程（SlideOrderModal）和原来完全一样。
//
// Dashboard (2.0). One focus symbol drives the chart, confluence, signal and win-rate tiles.
// The order flow is unchanged from the previous dashboard.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router-dom'
import { useGlobalQuote, useLive } from '../store/live'
import { useAuth } from '../store/auth'
import { useSentiment } from '../api/useSentiment'
import { fundamentalsApi, signalApi } from '../api/client'
import type { AdminStrategyWinRate, FundBias } from '../api/types'
import NotifDeviceBanner from '../components/NotifDeviceBanner'
import OnboardingCard from '../components/OnboardingCard'
import CompetitionMarquee from '../components/CompetitionMarquee'
import LuckyTicketsCard from '../components/lucky/LuckyTicketsCard'
import { SkeletonPage } from '../components/Skeleton'
import { useHeroSymbols } from '../components/signals/SymbolTabs'
import Toast from '../components/Toast'
import SlideOrderModal from '../components/SlideOrderModal'
import { useBucketedNow, useFocusEntries, useOrderPlacement } from '../components/signals/hooks'
import { strategySignalToDisplay, type DisplaySignal } from '../components/signals/SignalView'
import { useDayRefs } from '../components/charts/useDayChange'
import { useTechSummaries } from '../components/charts/tech/useTech'
import AcctStrip from '../components/dash2/AcctStrip'
import FocusPicker from '../components/dash2/QuoteRail'
import FocusHero from '../components/dash2/FocusHero'
import WinrateTile from '../components/dash2/WinrateTile'
import EconTile from '../components/dash2/EconTile'
import Dock from '../components/dash2/Dock'
import { useSearchTarget } from '../lib/searchBus'
import { parseTime } from '../api/utils'
import { hourRateOf, useAcctFigures, useClosedSummary, useCurrentAccount, useFocusSeries, useSparks, type RangeKey } from '../components/dash2/data'
import { useBackToClose } from '../utils/useBackToClose'
import { usePresence, SHEET_EXIT_MS } from '../utils/usePresence'
import { useDelayedFlag } from '../utils/useDelayedFlag'
import { usePrefs } from '../store/prefs'

const TECH_TF = ['60'] as const

export default function DashboardPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { user } = useAuth()
  const { signals, strategySignals, accounts, loaded, trends, activeSymbols } = useLive()
  const showSkel = useDelayedFlag(!loaded)
  const [cameFromSkeleton] = useState(!loaded)
  const now = useBucketedNow(10_000)
  const { sentiment } = useSentiment()
  const { getPref, setPref } = usePrefs()

  const combinedSignals = useMemo(
    () => [...signals, ...strategySignals.map((s) => strategySignalToDisplay(s, t('strategy.myStrategyBadge')))],
    [signals, strategySignals, t],
  )
  const railSymbols = useHeroSymbols(activeSymbols)
  const focusEntries = useFocusEntries(combinedSignals, now, railSymbols)

  /* 焦点品种 / the focus symbol */
  // 从别的页面的「搜索品种」过来：路由 state 里带着选中的品种 / arriving from another page's symbol search
  const location = useLocation()
  // 用户自己选过的品种记在云端偏好里（每个账号各记各的），刷新、换设备都还是它；没选过才用默认
  // The user's last pick lives in the cloud prefs (per account), so a refresh or another device keeps it; the default applies only before any pick
  const [routePick] = useState<string | null>(() => (location.state as { focusSym?: string } | null)?.focusSym ?? null)
  const savedPick = getPref<string | null>('dash', 'focus', null)
  const [livePick, setLivePick] = useState<string | null>(routePick)
  const picked = livePick ?? savedPick
  const setPicked = useCallback((s: string) => {
    setLivePick(s)
    if (s !== getPref<string | null>('dash', 'focus', null)) setPref('dash', 'focus', s)
  }, [getPref, setPref])
  // 从别的页面搜索过来的那个品种也算用户选的 / a symbol picked from another page's search counts as a pick
  // 只在进页面时写一次（setPicked 跟着偏好换引用，放进依赖会把之后的选择盖回去）/ once on entry only
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (routePick) setPicked(routePick) }, [])
  // 信号所在品种也认（「去看最紧急的信号」可能指向不在自选、也不在行情里的品种，以前点了没反应）
  // A signal's own symbol counts too (the "most urgent signal" jump can point outside favourites and the feed)
  const focus = picked && (railSymbols.includes(picked) || activeSymbols.includes(picked) || focusEntries.some((e) => e.symbol === picked))
    ? picked
    : (focusEntries.find((e) => e.signal)?.symbol ?? railSymbols[0] ?? activeSymbols[0] ?? null)
  const entry = focus ? focusEntries.find((e) => e.symbol === focus) : undefined
  const signal = (entry?.signal ?? null) as DisplaySignal | null
  // 往前 / 往后一个是谁（只有一个品种时没有）/ who is one step back or forward (none with a single symbol)
  const stepSym = useCallback((d: number): string | null => {
    const list = railSymbols.length ? railSymbols : activeSymbols
    if (!list.length) return null
    const i = focus ? list.indexOf(focus) : -1
    // 焦点不在列表里（比如从「最紧急的信号」跳来）：往后是第一个、往前是最后一个
    // Focus not in the list (e.g. jumped to via the most urgent signal): next = first, prev = last
    const s = list[((i < 0 ? (d > 0 ? 0 : -1) : i + d) + list.length) % list.length]
    return s === focus ? null : s
  }, [railSymbols, activeSymbols, focus])
  const step = useCallback((d: number) => { const s = stepSym(d); if (s) setPicked(s) }, [stepSym, setPicked])
  // 最紧急的那条信号：焦点品种没有信号时，主卡里给一个「去看 XX 的信号」
  // The most urgent signal, offered when the focus symbol has none
  const urgentSig = useMemo(() => {
    const at = (e: (typeof focusEntries)[number]) => parseTime(e.signal!.expireAt)?.getTime() ?? Infinity
    const live = focusEntries.filter((e) => e.signal?.expireAt && at(e) > Date.now())
    live.sort((a, b) => at(a) - at(b))
    return (live[0]?.signal ?? null) as DisplaySignal | null
  }, [focusEntries])
  const urgent = urgentSig?.symbol ?? null

  /* 走势 / series */
  const range = getPref<RangeKey>('dash', 'range', '1D')
  const bars = useFocusSeries(focus, range)
  const series = useMemo(() => (bars ?? []).map((b) => ({ t: b.t * 1000, v: b.c })), [bars])
  const quote = useGlobalQuote(focus)
  const refs = useDayRefs()
  const sparks = useSparks(railSymbols)

  /* 方向共振的依据 / confluence inputs */
  const tech = useTechSummaries(focus ?? '', TECH_TF, !!focus)['60'] ?? null
  const showFund = !!user?.fundamentalsVisible
  const [fund, setFund] = useState<Record<string, FundBias>>({})
  useEffect(() => {
    if (!showFund) return
    let alive = true
    fundamentalsApi.get().then((r) => {
      if (!alive) return
      const m: Record<string, FundBias> = {}
      for (const s of r.symbols ?? []) if (s.bias) m[s.symbol] = s.bias
      setFund(m)
    }).catch(() => {})
    return () => { alive = false }
  }, [showFund])

  /* 时段胜率（时段胜率卡和信号卡的「此刻胜率」共用一份）/ strategy analysis, shared */
  const [wrData, setWrData] = useState<AdminStrategyWinRate | null>(null)
  const [wrLoading, setWrLoading] = useState(true)
  useEffect(() => {
    let alive = true
    signalApi.strategyAnalysis().then((r) => { if (alive) setWrData(r) }).catch(() => {}).finally(() => { if (alive) setWrLoading(false) })
    return () => { alive = false }
  }, [])
  const hourRate = signal && focus ? hourRateOf(wrData, signal.indicator, focus) : null

  /* 账户 / account */
  const { acct, login, choose } = useCurrentAccount(accounts)
  const figs = useAcctFigures(acct)
  const closed = useClosedSummary(acct ? login : null)

  /* 下单（和原来一样）/ ordering, unchanged */
  const { toast, placeOrder, placeStrategyOrder } = useOrderPlacement()
  const [activeSignal, setActiveSignal] = useState<DisplaySignal | null>(null)
  const placedRef = useRef(false)
  useBackToClose(activeSignal != null, () => { placedRef.current = false; setActiveSignal(null) })
  const orderPresence = usePresence(activeSignal, SHEET_EXIT_MS)
  const openTrade = useCallback((s: DisplaySignal) => { placedRef.current = false; setActiveSignal(s) }, [])
  const closeTrade = () => {
    setActiveSignal(null)
    const placed = placedRef.current
    placedRef.current = false
    if (placed) navigate('/orders', { state: { tab: 'positions' } })
  }
  const handleConfirm = async (volume: number, mt5Login: string | null, stopLoss: number | null, takeProfit: number | null, clientOrderId: string, reverse = false) => {
    if (!activeSignal) throw new Error(String(t('common.error')))
    const sig = activeSignal
    if (sig.strategySignal) {
      await placeStrategyOrder(sig.symbol, reverse ? (sig.side === 'BUY' ? 'SELL' : 'BUY') : sig.side, volume, mt5Login, stopLoss, takeProfit, clientOrderId)
    } else {
      await placeOrder(sig, volume, mt5Login, stopLoss, takeProfit, clientOrderId, reverse)
    }
    placedRef.current = true
  }
  const onFocus = useCallback((s: string) => setPicked(s), [setPicked])
  // 外壳上的「搜索品种」选了一个品种：设成焦点（样稿 D.setFocus）/ the shell's symbol search sets the focus
  useSearchTarget(onFocus, focus)

  return (
    <div className="dsh">
      <h1 className="sr-only">{t('nav.dashboard')}</h1>
      <div className="dsh-hints">
        <NotifDeviceBanner />
        {/* 新手引导排在最前：登录落地就在这一页，没绑账号的人先看到「下一步做什么」。
            Onboarding first: login lands here, so a new user sees what to do next. */}
        <OnboardingCard />
        <CompetitionMarquee />
        <LuckyTicketsCard />
      </div>
      {showSkel ? (
        <SkeletonPage cards={3} />
      ) : !loaded ? null : (
        <div className={cameFromSkeleton ? 'content-fade' : undefined}>
          {acct && <AcctStrip acct={acct} accounts={accounts} figs={figs} todayClosed={closed.today} monthClosed={closed.month} onChoose={choose} />}
          {focus && (
            <FocusHero
              symbol={focus}
              quote={quote}
              refs={refs}
              series={series}
              range={range}
              onRange={(r) => setPref('dash', 'range', r)}
              onPrev={() => step(-1)}
              onNext={() => step(1)}
              prevSym={stepSym(-1)}
              nextSym={stepSym(1)}
              signal={signal}
              trend={trends[focus]}
              tech={tech}
              senti={sentiment[focus] ?? null}
              fund={fund[focus] ?? null}
              showFund={showFund}
              hourRate={hourRate}
              onTrade={openTrade}
              urgent={urgent}
              onFocus={onFocus}
              picker={<FocusPicker symbol={focus} symbols={railSymbols} sparks={sparks} refs={refs} onPick={onFocus} />}
            />
          )}
          <div className="dsh-grid">
            <WinrateTile data={wrData} loading={wrLoading} focusSym={focus} focusStrategy={signal?.indicator ?? null} />
            <EconTile focusSym={focus} />
          </div>
        </div>
      )}
      {/* 底部信号条（样稿 .dock）/ the bottom signal dock */}
      {loaded && focus && <Dock symbol={focus} signal={signal} urgent={urgentSig} onTrade={openTrade} onFocus={onFocus} />}
      {orderPresence.shown && <SlideOrderModal key={`${orderPresence.shown.id}:${orderPresence.openSeq}`} signal={orderPresence.shown} accounts={accounts} onCancel={closeTrade} onConfirm={handleConfirm} closing={orderPresence.closing} />}
      {toast && <Toast key={toast.id} toast={toast} />}
    </div>
  )
}
