// 信号页的页头：手机上的日期 + 大标题（样稿 .m-head，桌面上不出），和「实时信号｜策略介绍｜策略分析」那条页签。
// 信号页和策略详情页（/app/strategy/:id）共用：样稿里策略详情就开在「策略介绍」页签下面，页签一直在。
// The signals page head: the phone-only date + large title, and the three-tab bar. Shared with the
// strategy detail route, which the sample shows under the "strategies" tab with the bar still in place.
import { useMemo, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useAuth } from '../../store/auth'
import { useLive } from '../../store/live'
import { useOverflowHint } from '../../utils/hooks/useOverflowHint'
import { onRovingKeyDown } from '../../utils/rovingTabs'
import { effectiveStatus, strategySignalToDisplay } from '../signals/SignalView'
import { useNow } from '../dash2/FocusHero'
import { useGuides } from './StrategyGuide2'

export type SignalsTab = 'signals' | 'strategies' | 'analysis'

// 「12 月 18 日 · 星期五」；别的语言交给 Intl / other languages use Intl
function dateLabel(lang: string, d: Date): string {
  let wk = ''
  try { wk = new Intl.DateTimeFormat(lang, { weekday: 'long' }).format(d) } catch { /* 语言不认识 / unknown locale */ }
  if (lang.startsWith('zh')) return `${d.getMonth() + 1} 月 ${d.getDate()} 日 · ${wk}`
  try { return new Intl.DateTimeFormat(lang, { weekday: 'long', month: 'short', day: 'numeric' }).format(d) } catch { return d.toDateString() }
}

export function SigMHead() {
  const { t, i18n } = useTranslation()
  const now = useNow(60_000)
  return (
    <div className="dsh-sg-mhead">
      <p className="dsh-sg-mdate">{dateLabel(i18n.language || 'zh', new Date(now))}</p>
      <h1>{t('nav.signals')}</h1>
    </div>
  )
}

// 页签上的两个数：进行中的信号（FREE 为 0）、平台策略几条 / the two tab counts
export function useSigTabCounts() {
  const { t } = useTranslation()
  const { user } = useAuth()
  const { signals, strategySignals } = useLive()
  const { items: guides } = useGuides()
  const now = useNow(5_000)
  const live = useMemo(() => {
    if (user?.plan === 'FREE') return 0
    const all = [...signals, ...strategySignals.map((s) => strategySignalToDisplay(s, t('strategy.myStrategyBadge')))]
    return all.filter((s) => effectiveStatus(s, now) !== 'EXPIRED').length
  }, [signals, strategySignals, user?.plan, now, t])
  return { live, guides: guides?.length ?? 0 }
}

export function SigTabBar({ active, onPick, tools }: { active: SignalsTab; onPick: (k: SignalsTab) => void; tools?: ReactNode }) {
  const { t } = useTranslation()
  const tabsHintRef = useOverflowHint<HTMLDivElement>()
  const c = useSigTabCounts()
  const tabs: [SignalsTab, string, number | null][] = [
    ['signals', t('signals.tabs.realtime'), c.live || null],
    ['strategies', t('signals.tabs.platformStrategies'), c.guides || null],
    ['analysis', t('signals.tabs.analysis'), null],
  ]
  return (
    <div className="dsh-sg-bar">
      <div ref={tabsHintRef} className="dsh-sgm dsh-lg dsh-sg-tabs" role="tablist" aria-label={t('sig2.tabsAria')} onKeyDown={onRovingKeyDown}>
        {tabs.map(([k, label, n]) => (
          <button key={k} type="button" role="tab" id={`signals-tab-${k}`} aria-selected={active === k} aria-pressed={active === k}
            tabIndex={active === k ? 0 : -1} aria-controls="signals-panel" onClick={() => onPick(k)}>
            {label}{n != null && <span className="dsh-n num">{n}</span>}
          </button>
        ))}
      </div>
      {tools}
    </div>
  )
}
