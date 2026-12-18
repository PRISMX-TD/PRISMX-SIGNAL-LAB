// 信号页（2.0）：实时信号（队列 + 依据）、策略介绍、策略分析三个页签
// Signals page (2.0): live queue with evidence, strategy guide, strategy analysis
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useOverflowHint } from '../utils/useOverflowHint'
import { useTranslation } from 'react-i18next'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useAuth } from '../store/auth'
import { useLive } from '../store/live'
import SignalsLive from '../components/sig2/SignalsLive'
import Analysis2 from '../components/sig2/Analysis2'
import { StrategyList, useGuides } from '../components/sig2/StrategyGuide2'
import { signalApi } from '../api/client'
import type { AdminStrategyWinRate } from '../api/types'
import { SkeletonPage } from '../components/Skeleton'
import Toast from '../components/Toast'
import SlideOrderModal from '../components/SlideOrderModal'
import { useOrderPlacement } from '../components/signals/hooks'
import { effectiveStatus, strategySignalToDisplay, type DisplaySignal } from '../components/signals/SignalView'
import { useBackToClose } from '../utils/useBackToClose'
import { usePresence, SHEET_EXIT_MS } from '../utils/usePresence'
import { useDelayedFlag } from '../utils/useDelayedFlag'
import { onRovingKeyDown } from '../utils/rovingTabs'

type SignalsTab = 'signals' | 'strategies' | 'analysis'

export default function SignalsPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { user } = useAuth()
  const { signals, strategySignals, accounts, activeSymbols, loaded } = useLive()
  // 骨架延迟 200ms 出现、出现后至少停 400ms（utils/useDelayedFlag）。/ Flicker-guarded skeleton.
  const showSkel = useDelayedFlag(!loaded)
  // 页签放在 URL 的 ?tab= 上，不放 useState：仪表盘的「当前时段胜率」卡要能直接
  // 跳到「策略分析」（/app?tab=analysis），页签只活在组件里就跳不过来。顺带这一
  // 页也变得可分享、可收藏。用 replace 换页签——切页签不该在浏览器历史里堆一层，
  // 从分析页按返回应该回仪表盘，而不是回上一个页签。
  // The tab lives in ?tab= rather than in useState so the dashboard's session
  // win-rate card can deep-link to the analysis tab (/app?tab=analysis); a tab
  // kept in component state has no address to link to. Switching replaces rather
  // than pushes: back from the analysis tab should return to wherever the user
  // came from, not step through the tabs they clicked.
  const [searchParams, setSearchParams] = useSearchParams()
  const tabParam = searchParams.get('tab')
  const activeTab: SignalsTab = tabParam === 'strategies' || tabParam === 'analysis' ? tabParam : 'signals'
  const setActiveTab = useCallback((tab: SignalsTab) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      // 默认页签不写进 URL，/app 保持干净；其余 query 参数原样带着走。
      // The default tab stays out of the URL; any other params are preserved.
      if (tab === 'signals') next.delete('tab')
      else next.set('tab', tab)
      return next
    }, { replace: true })
  }, [setSearchParams])
  const [activeSignal, setActiveSignal] = useState<DisplaySignal | null>(null)
  // 跟信号下完单之后，弹窗自己收起来的那一刻把用户带到「订单回执 · 持仓与账户」。
  //
  // 为什么挂在关闭回调上而不是下单成功那一刻：SlideOrderModal 成功后会先展示一张
  // "已提交"的回执卡片，2 秒后才自己调 onCancel。提交成功就立刻 navigate 会在那张
  // 卡片渲染出来之前把整个弹窗卸载掉，用户永远看不到自己那一单被受理了。
  //
  // 用 ref 而不是 state：这个标记只在回调之间传一次，进 state 会白白多一轮渲染。
  //
  // After placing from a signal, land the user on the Orders page's positions tab at the
  // moment the modal closes itself. Hooked on the close rather than on success because
  // the modal shows a "submitted" receipt card for ~2s first, and navigating on success
  // would unmount it before the user ever sees that their order was accepted. A ref, not
  // state: the flag only travels between callbacks and would cost a render as state.
  const placedRef = useRef(false)
  const tabsHintRef = useOverflowHint<HTMLDivElement>()
  // 下单弹窗是全屏的，手机上划返回应该先关掉弹窗、而不是直接退出信号面板页
  // （见 useBackToClose 的说明）。/ The order modal is full-screen; on
  // mobile, swiping back should close it first rather than exiting the
  // signals page outright (see useBackToClose's comment).
  // 划返回关闭也清掉「刚下过单」的标记，理由见 DashboardPage 同一处的注释。
  // A back-swipe close clears the "just placed" flag too; see DashboardPage.
  useBackToClose(activeSignal != null, () => { placedRef.current = false; setActiveSignal(null) })
  // 下单弹窗关闭后多留 240ms 播退场，所有关闭途径都走这里。/ The order sheet stays 240ms after closing for its exit; every close path comes through here.
  // 按信号 id 加 key 的理由见 DashboardPage 同一处。/ Keyed by signal id: see the same spot in DashboardPage.
  const orderPresence = usePresence(activeSignal, SHEET_EXIT_MS)
  const { toast, placeOrder, placeStrategyOrder } = useOrderPlacement()

  // 个人策略信号混进普通信号网格一起展示——同样的卡片、按时间统一排序，
  // 不再单独占一块地方。/ Personal strategy signals are folded into the
  // normal signal grid — same card, sorted into the same chronological
  // order, no separate section.
  const combinedSignals = useMemo(
    () => [...signals, ...strategySignals.map((s) => strategySignalToDisplay(s, t('strategy.myStrategyBadge')))],
    [signals, strategySignals, t]
  )

  // 每次打开都从干净的标记开始 / every open starts with a clean flag
  const openTrade = useCallback((s: DisplaySignal) => { placedRef.current = false; setActiveSignal(s) }, [])
  const closeTrade = () => {
    setActiveSignal(null)
    const placed = placedRef.current
    placedRef.current = false
    if (placed) navigate('/orders', { state: { tab: 'positions' } })
  }

  const handleConfirm = async (volume: number, mt5Login: string | null, stopLoss: number | null, takeProfit: number | null, clientOrderId: string, reverse = false) => {
    // 抛错而不是 return：OrderSheet 的契约是「Promise 正常 resolve = 已提交」，它会
    // 据此渲染「已提交」回执卡。提前 return 也算正常 resolve，于是一单都没发出去、
    // 界面却给了确认——这是假回执。弹窗打开时 activeSignal 不会为空，但契约上的这个
    // 洞值得堵上：同一契约下任何提前 return 都会变成假回执。
    // Throw rather than return: OrderSheet's contract is "the promise resolving
    // means submitted", and it renders a "submitted" receipt on that. An early
    // return also resolves, producing a confirmation for an order that was never
    // sent. activeSignal can't be null while the modal is open, but the hole in
    // the contract is worth closing.
    if (!activeSignal) throw new Error(String(t('common.error')))
    const sig = activeSignal
    // 提交成功后不在这里关弹窗：SlideOrderModal 自己会展示"已提交"回执卡片，
    // 再等 2 秒调用 onCancel 关闭。这里若立刻 setActiveSignal(null)，弹窗会
    // 在回执卡片渲染出来之前就被卸载，用户永远看不到提交确认。
    // Don't close the modal here on success: SlideOrderModal shows its own
    // "submitted" receipt card and calls onCancel itself ~2s later. Closing it
    // immediately here used to unmount the modal before the receipt card ever
    // got to render, so the user never saw a submit confirmation.
    // 个人策略信号没有真实 signalId,走不带 signalId 的手动下单路径,避免
    // 污染平台胜率统计;平台信号照常走 placeOrder。
    // Personal strategy signals have no real signalId — submit through the
    // signalId-less manual path so they never pollute the platform win-rate
    // stats; platform signals still go through placeOrder as before.
    if (sig.strategySignal) {
      await placeStrategyOrder(sig.symbol, reverse ? (sig.side === 'BUY' ? 'SELL' : 'BUY') : sig.side, volume, mt5Login, stopLoss, takeProfit, clientOrderId)
    } else {
      await placeOrder(sig, volume, mt5Login, stopLoss, takeProfit, clientOrderId, reverse)
    }
    // 走到这里说明指令已经被后端受理（失败会抛，OrderSheet 靠这个 promise 判成败）。
    // 打上标记，等弹窗自己收起来时带用户去看这一单。
    // Reaching here means the backend accepted it (a failure throws, which is how
    // OrderSheet tells the two apart). Flag it so the close takes the user to it.
    placedRef.current = true
  }

  // 策略分析的数据：详情里的「此刻胜率」要用，取一次 / strategy analysis, for the detail's hour rate
  const [wr, setWr] = useState<AdminStrategyWinRate | null>(null)
  useEffect(() => {
    let alive = true
    signalApi.strategyAnalysis().then((r) => { if (alive) setWr(r) }).catch(() => {})
    return () => { alive = false }
  }, [])
  const liveCount = useMemo(() => {
    if (user?.plan === 'FREE') return 0
    const now = Date.now()
    return combinedSignals.filter((s) => effectiveStatus(s, now) !== 'EXPIRED').length
  }, [combinedSignals, user?.plan])

  const { items: guides } = useGuides()
  const tabs: [SignalsTab, string, number | null][] = [
    ['signals', t('signals.tabs.realtime'), liveCount || null],
    ['strategies', t('signals.tabs.platformStrategies'), guides?.length || null],
    ['analysis', t('signals.tabs.analysis'), null],
  ]
  return (
    <div className="dsh dsh-sg">
      <h1 className="sr-only">{t('nav.signals')}</h1>
      {/* 2.0：页签和筛选在同一行（样稿 03 页面样稿/信号.html）；加载态只换数据区，页签常驻。
          2.0: tabs and filters share one bar; only the data area swaps to a skeleton. */}
      <div className="dsh-sg-bar">
        <div ref={tabsHintRef} className="dsh-sgm dsh-lg" role="tablist" aria-label={t('sig2.tabsAria')} onKeyDown={onRovingKeyDown}>
          {tabs.map(([k, label, n]) => (
            <button key={k} type="button" role="tab" id={`signals-tab-${k}`} aria-selected={activeTab === k} aria-pressed={activeTab === k}
              tabIndex={activeTab === k ? 0 : -1} aria-controls="signals-panel" onClick={() => setActiveTab(k)}>
              {label}{n != null && <span className="dsh-n num">{n}</span>}
            </button>
          ))}
        </div>
        <div className="dsh-sg-tools" id="dsh-sg-tools" hidden={activeTab !== 'signals'} />
      </div>

      <div role="tabpanel" id="signals-panel" aria-labelledby={`signals-tab-${activeTab}`}>
        {showSkel && activeTab === 'signals' ? (
          <SkeletonPage cards={3} />
        ) : !loaded && activeTab === 'signals' ? null : activeTab === 'signals' ? (
          <SignalsLive signals={combinedSignals} userPlan={user?.plan} activeSymbols={activeSymbols} wr={wr} onTrade={openTrade} />
        ) : activeTab === 'strategies' ? (
          <div className="dsh-sg-strats"><StrategyList /></div>
        ) : (
          <Analysis2 />
        )}
      </div>
      {orderPresence.shown && <SlideOrderModal key={`${orderPresence.shown.id}:${orderPresence.openSeq}`} signal={orderPresence.shown} accounts={accounts} onCancel={closeTrade} onConfirm={handleConfirm} closing={orderPresence.closing} />}
      {toast && <Toast key={toast.id} toast={toast} />}
    </div>
  )
}
