// 2.0 信号页的筛选和排序：和原来的信号网格同一套规则、同一组偏好（signals.symbolsF / strategiesF / sortF），
// 用户原来选好的筛选换了新界面照样生效。规则照搬 SignalGrid：
// · 品种按展示名去重、按展示名比对（BTCUSD / BTCUSDT 是同一个）；
// · 策略只列管理员公开的（/signals/strategy-names），个人策略的信号合成一项「我的策略」；
// · 存下来的选项已经不在清单里就当没选；
// · PRO 看不到已过期的（它们进「刚结束」），FREE 只看得到已过期的。
//
// Filters and sort for the 2.0 signals page: the same rules and the same prefs as SignalGrid,
// so a user's saved filters carry over to the new layout.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { signalApi } from '../../api/client'
import type { Signal } from '../../api/types'
import { displaySymbol, parseTime } from '../../api/utils'
import { usePrefs } from '../../store/prefs'
import { MY_STRATEGY_KEY, strategyKeyOf } from '../signals/SignalGrid'
import { useBucketedNow } from '../signals/hooks'
import { effectiveStatus } from '../signals/SignalView'

const NO_STRATEGY_KEY = '__none__'
export type SortKey = 'latest' | 'expiry'
// sub：菜单里每一行下面那行小字（品种的中文名 / 这个策略现在在发信号的品种）/ the menu row's second line
export interface Opt { value: string; label: string; symbol?: string; sub?: string }

function asStringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

const byCreated = (a: Signal, b: Signal) => (parseTime(b.createdAt)?.getTime() ?? 0) - (parseTime(a.createdAt)?.getTime() ?? 0)

export function useSignalFilters(signals: Signal[], activeSymbols: string[], isFree: boolean) {
  const { t } = useTranslation()
  const { getPref, setPref } = usePrefs()
  const savedSyms = getPref<unknown>('signals', 'symbolsF', null)
  const legacy = getPref<string>('signals', 'symbolF', 'ALL')
  const symbolsF = savedSyms != null ? asStringList(savedSyms) : legacy && legacy !== 'ALL' ? [legacy] : []
  const strategiesF = asStringList(getPref<unknown>('signals', 'strategiesF', []))
  const sortF = (getPref<string>('signals', 'sortF', 'latest') === 'expiry' ? 'expiry' : 'latest') as SortKey

  const [publishedNames, setPublishedNames] = useState<string[] | null>(null)
  useEffect(() => {
    let alive = true
    signalApi.strategyNames().then((r) => { if (alive) setPublishedNames(asStringList(r.names)) }).catch(() => {})
    return () => { alive = false }
  }, [])

  const symbolOptions = useMemo<Opt[]>(() => {
    const now = Date.now()
    const seen = new Map<string, string>()
    for (const s of activeSymbols) if (!seen.has(displaySymbol(s))) seen.set(displaySymbol(s), s)
    for (const sig of signals) {
      if (!isFree && effectiveStatus(sig, now) === 'EXPIRED') continue
      if (!seen.has(displaySymbol(sig.symbol))) seen.set(displaySymbol(sig.symbol), sig.symbol)
    }
    return [...seen.keys()].sort().map((name) => {
      const sym = seen.get(name)!
      return { value: name, label: name, symbol: sym, sub: String(t(`signals.symbolNames.${sym}`, { defaultValue: t(`signals.symbolNames.${name}`, { defaultValue: '' }) })) }
    })
  }, [signals, activeSymbols, isFree, t])

  const strategyOptions = useMemo<Opt[]>(() => {
    const now = Date.now()
    const keys = new Set<string>(publishedNames ?? strategiesF)
    // 每个策略现在在哪些品种上有信号（菜单里那行小字）/ which symbols each strategy is signalling now
    const symsOf = new Map<string, string[]>()
    for (const sig of signals) {
      if (!isFree && effectiveStatus(sig, now) === 'EXPIRED') continue
      const k = strategyKeyOf(sig)
      if (publishedNames == null || k === MY_STRATEGY_KEY) keys.add(k)
      if (effectiveStatus(sig, now) !== 'EXPIRED') {
        const l = symsOf.get(k) ?? []
        if (!l.includes(displaySymbol(sig.symbol))) l.push(displaySymbol(sig.symbol))
        symsOf.set(k, l)
      }
    }
    if (strategiesF.includes(MY_STRATEGY_KEY)) keys.add(MY_STRATEGY_KEY)
    const label = (k: string) => (k === MY_STRATEGY_KEY ? String(t('strategy.myStrategyBadge')) : k === NO_STRATEGY_KEY ? String(t('signals.indicatorNone')) : k)
    const sub = (k: string) => (k === MY_STRATEGY_KEY ? String(t('sig2.myStratSub')) : symsOf.get(k)?.join('、') || String(t('sig2.noSigNow')))
    const rows = [...keys].map((k) => ({ value: k, label: label(k), sub: sub(k) }))
    rows.sort((a, b) => (a.value === MY_STRATEGY_KEY ? 1 : b.value === MY_STRATEGY_KEY ? -1 : a.label.localeCompare(b.label)))
    return rows
  }, [signals, strategiesF, publishedNames, isFree, t])

  const effSyms = useMemo(() => symbolsF.filter((v) => symbolOptions.some((o) => o.value === v)), [symbolsF, symbolOptions])
  const effStrats = useMemo(() => strategiesF.filter((v) => strategyOptions.some((o) => o.value === v)), [strategiesF, strategyOptions])
  const effKey = effSyms.join('|') + '#' + effStrats.join('|')

  const passes = useCallback((s: Signal) =>
    (!effSyms.length || effSyms.includes(displaySymbol(s.symbol))) && (!effStrats.length || effStrats.includes(strategyKeyOf(s))),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [effKey])

  // 可执行（PRO）或已过期（FREE）的队列，和「刚结束」 / the queue, and the just-ended list
  // 每 5 秒重算一次：倒计时走完的信号从队列挪进「刚结束」，不用等列表下一次更新
  // Re-evaluated every 5 s so a signal whose countdown ran out moves to the ended list.
  const tick = useBucketedNow(5_000)
  const { queue, ended, liveCount } = useMemo(() => {
    const now = tick
    const live: Signal[] = [], done: Signal[] = []
    for (const s of signals) (effectiveStatus(s, now) === 'EXPIRED' ? done : live).push(s)
    let q = isFree ? done.filter(passes) : live.filter(passes)
    if (!isFree && sortF === 'expiry') q = q.sort((a, b) => (parseTime(a.expireAt)?.getTime() ?? 0) - (parseTime(b.expireAt)?.getTime() ?? 0))
    else q = q.sort(byCreated)
    return { queue: q, ended: isFree ? [] : done.filter(passes).sort(byCreated).slice(0, 6), liveCount: live.length }
  }, [signals, passes, sortF, isFree, tick])

  return {
    symbolOptions, strategyOptions, syms: effSyms, strats: effStrats, sort: sortF,
    queue, ended, liveCount, filtered: effSyms.length + effStrats.length > 0, resetKey: effKey + ':' + sortF,
    setSyms: (v: string[]) => setPref('signals', 'symbolsF', v),
    setStrats: (v: string[]) => setPref('signals', 'strategiesF', v),
    setSort: (v: SortKey) => setPref('signals', 'sortF', v),
    clear: () => { setPref('signals', 'symbolsF', []); setPref('signals', 'strategiesF', []) },
  }
}
