// 信号页（2.0）：实时信号（队列 + 依据）、策略介绍、策略分析三个页签
// Signals page (2.0): live queue with evidence, strategy guide, strategy analysis
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router-dom'
import { useAuth } from '../store/auth'
import { useLive } from '../store/live'
import SignalsLive from '../components/sig2/SignalsLive'
import Analysis2 from '../components/sig2/Analysis2'
import { StrategyList } from '../components/sig2/StrategyGuide2'
import { SigMHead, SigTabBar, type SignalsTab } from '../components/sig2/SigTabs'
import { signalApi } from '../api/client'
import type { AdminStrategyWinRate } from '../api/types'
import { SkeletonPage } from '../components/ui/Skeleton'
import Toast from '../components/ui/Toast'
import { useSignalTrade } from '../components/signals/useSignalTrade'
import { strategySignalToDisplay } from '../components/signals/SignalView'
import { useDelayedFlag } from '../utils/hooks/useDelayedFlag'
import { useToastState } from '../utils/hooks/useToastState'
import { useSearchTarget } from '../lib/searchBus'
import { displaySymbol } from '../api/utils'

export default function SignalsPage() {
  const { t } = useTranslation()
  const { user } = useAuth()
  const { signals, strategySignals, activeSymbols, loaded } = useLive()
  // 骨架延迟 200ms 出现、出现后至少停 400ms（utils/hooks/useDelayedFlag）。/ Flicker-guarded skeleton.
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
  const { openTrade, orderLayer } = useSignalTrade()

  // 个人策略信号混进普通信号网格一起展示——同样的卡片、按时间统一排序，
  // 不再单独占一块地方。/ Personal strategy signals are folded into the
  // normal signal grid — same card, sorted into the same chronological
  // order, no separate section.
  const combinedSignals = useMemo(
    () => [...signals, ...strategySignals.map((s) => strategySignalToDisplay(s, t('strategy.myStrategyBadge')))],
    [signals, strategySignals, t]
  )

  // 策略分析的数据：详情里的「此刻胜率」要用，取一次 / strategy analysis, for the detail's hour rate
  const [wr, setWr] = useState<AdminStrategyWinRate | null>(null)
  useEffect(() => {
    let alive = true
    signalApi.strategyAnalysis().then((r) => { if (alive) setWr(r) }).catch(() => {})
    return () => { alive = false }
  }, [])
  // 外壳上的「搜索品种」选了一个品种：回到实时页签，它有可执行信号就选中那一条，没有就提示一句（样稿 signals.js）
  // The shell's symbol search: back to the live tab and select that symbol's signal, or say it has none
  const [want, setWant] = useState<{ sym: string; n: number } | null>(null)
  const pickToast = useToastState()
  useSearchTarget((sym) => { setActiveTab('signals'); setWant({ sym, n: Date.now() }) }, null)
  const onMiss = useCallback((sym: string) => pickToast.showToast(String(t('dock.noSig', { sym: displaySymbol(sym) })), 'info'), [pickToast.showToast, t])
  return (
    <div className="dsh dsh-sg">
      <SigMHead />
      {/* 2.0：页签和筛选在同一行（样稿 03 页面样稿/信号.html）；加载态只换数据区，页签常驻。
          2.0: tabs and filters share one bar; only the data area swaps to a skeleton. */}
      <SigTabBar active={activeTab} onPick={setActiveTab} tools={<div className="dsh-sg-tools" id="dsh-sg-tools" hidden={activeTab !== 'signals'} />} />

      <div role="tabpanel" id="signals-panel" aria-labelledby={`signals-tab-${activeTab}`}>
        {showSkel && activeTab === 'signals' ? (
          <SkeletonPage cards={3} />
        ) : !loaded && activeTab === 'signals' ? null : activeTab === 'signals' ? (
          <SignalsLive signals={combinedSignals} userPlan={user?.plan} activeSymbols={activeSymbols} wr={wr} onTrade={openTrade} want={want} onMiss={onMiss} />
        ) : activeTab === 'strategies' ? (
          <div className="dsh-sg-strats"><StrategyList /></div>
        ) : (
          <Analysis2 />
        )}
      </div>
      {orderLayer}
      {pickToast.toast && <Toast key={pickToast.toast.id} toast={pickToast.toast} />}
    </div>
  )
}
