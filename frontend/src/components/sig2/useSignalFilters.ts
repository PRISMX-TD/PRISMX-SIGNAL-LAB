// 2.0 信号页的筛选和排序：和原来的信号网格同一套规则、同一组偏好（signals.symbolsF / strategiesF / sortF），
// 用户原来选好的筛选换了新界面照样生效。规则沿用原信号网格：
// · 品种按展示名去重、按展示名比对（BTCUSD / BTCUSDT 是同一个）；
// · 策略只列管理员公开的（/signals/strategy-names），个人策略的信号合成一项「我的策略」；
// · 存下来的选项已经不在清单里就当没选；
// · PRO 看不到已过期的（判出结果的进「刚结束」，那里有自己的品种 / 策略选择），FREE 只看得到已过期的。
//
// Filters and sort for the 2.0 signals page: the same rules and the same prefs as the old signal grid,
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
import { useStrategyName } from '../../store/guides'

const NO_STRATEGY_KEY = '__none__'
export type SortKey = 'latest' | 'expiry'
// sub：菜单里每一行下面那行小字（品种的中文名 / 这个策略现在在发信号的品种）/ the menu row's second line
export interface Opt { value: string; label: string; symbol?: string; sub?: string }

function asStringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

// 「刚结束」按结束时间排（行里写的就是「几分钟前结束」）/ the just-ended list sorts by when each ended
const endMs = (s: Signal) => parseTime(s.resolvedAt ?? s.expireAt)?.getTime() ?? 0
const byEnded = (a: Signal, b: Signal) => endMs(b) - endMs(a)
const byCreated = (a: Signal, b: Signal) => (parseTime(b.createdAt)?.getTime() ?? 0) - (parseTime(a.createdAt)?.getTime() ?? 0)

export function useSignalFilters(signals: Signal[], activeSymbols: string[], isFree: boolean) {
  const { t } = useTranslation()
  const sn = useStrategyName()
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
    const label = (k: string) => (k === MY_STRATEGY_KEY ? String(t('strategy.myStrategyBadge')) : k === NO_STRATEGY_KEY ? String(t('signals.indicatorNone')) : sn(k))
    const sub = (k: string) => (k === MY_STRATEGY_KEY ? String(t('sig2.myStratSub')) : symsOf.get(k)?.join(String(t('sig2.g.listSep'))) || String(t('sig2.noSigNow')))
    const rows = [...keys].map((k) => ({ value: k, label: label(k), sub: sub(k) }))
    rows.sort((a, b) => (a.value === MY_STRATEGY_KEY ? 1 : b.value === MY_STRATEGY_KEY ? -1 : a.label.localeCompare(b.label)))
    return rows
  }, [signals, strategiesF, publishedNames, isFree, t, sn])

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
  const { queue, resolved, liveCount } = useMemo(() => {
    const now = tick
    const live: Signal[] = [], done: Signal[] = []
    for (const s of signals) (effectiveStatus(s, now) === 'EXPIRED' ? done : live).push(s)
    let q = isFree ? done.filter(passes) : live.filter(passes)
    if (!isFree && sortF === 'expiry') q = q.sort((a, b) => (parseTime(a.expireAt)?.getTime() ?? 0) - (parseTime(b.expireAt)?.getTime() ?? 0))
    else q = q.sort(byCreated)
    // 「刚结束」只放判出输赢的（打到止盈 / 止损）；「结果判定中」和「追踪中断」（没计入胜率）都不放
    // The just-ended list holds only signals that hit TP or SL; pending and stale (tracking lost) ones stay out
    const res = isFree ? [] : done.filter((s) => s.result === 'HIT_TP' || s.result === 'HIT_SL').sort(byEnded)
    return { queue: q, resolved: res, liveCount: live.length }
  }, [signals, passes, sortF, isFree, tick])

  // 「刚结束」自己的品种 / 策略选择，和上面的筛选分开存（signals.endedSymsF / endedStratsF），默认全部；
  // 菜单只列已判出结果的信号里出现过的品种和策略。
  // The just-ended list has its own symbol / strategy picks, stored apart from the queue's, default all;
  // the menus list only what appears among the resolved signals.
  const endedSymsF = asStringList(getPref<unknown>('signals', 'endedSymsF', []))
  const endedStratsF = asStringList(getPref<unknown>('signals', 'endedStratsF', []))
  const endedSymOptions = useMemo<Opt[]>(() => {
    const seen = new Map<string, string>()
    for (const sig of resolved) if (!seen.has(displaySymbol(sig.symbol))) seen.set(displaySymbol(sig.symbol), sig.symbol)
    return [...seen.keys()].sort().map((name) => {
      const sym = seen.get(name)!
      return { value: name, label: name, symbol: sym, sub: String(t(`signals.symbolNames.${sym}`, { defaultValue: t(`signals.symbolNames.${name}`, { defaultValue: '' }) })) }
    })
  }, [resolved, t])
  const endedStratOptions = useMemo<Opt[]>(() => {
    const symsOf = new Map<string, string[]>()
    for (const sig of resolved) {
      const k = strategyKeyOf(sig)
      const l = symsOf.get(k) ?? []
      if (!l.includes(displaySymbol(sig.symbol))) l.push(displaySymbol(sig.symbol))
      symsOf.set(k, l)
    }
    const label = (k: string) => (k === MY_STRATEGY_KEY ? String(t('strategy.myStrategyBadge')) : k === NO_STRATEGY_KEY ? String(t('signals.indicatorNone')) : sn(k))
    const rows = [...symsOf.keys()].map((k) => ({ value: k, label: label(k), sub: symsOf.get(k)!.join(String(t('sig2.g.listSep'))) }))
    rows.sort((a, b) => (a.value === MY_STRATEGY_KEY ? 1 : b.value === MY_STRATEGY_KEY ? -1 : a.label.localeCompare(b.label)))
    return rows
  }, [resolved, t, sn])
  const eSyms = endedSymsF.filter((v) => endedSymOptions.some((o) => o.value === v))
  const eStrats = endedStratsF.filter((v) => endedStratOptions.some((o) => o.value === v))
  const eKey = eSyms.join('|') + '#' + eStrats.join('|')
  const ended = useMemo(() => resolved.filter((s) =>
    (!eSyms.length || eSyms.includes(displaySymbol(s.symbol))) && (!eStrats.length || eStrats.includes(strategyKeyOf(s)))).slice(0, 6),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [resolved, eKey])

  return {
    symbolOptions, strategyOptions, syms: effSyms, strats: effStrats, sort: sortF,
    queue, ended, liveCount, hasResolved: resolved.length > 0,
    endedSymOptions, endedStratOptions, endedSyms: eSyms, endedStrats: eStrats, endedFiltered: eSyms.length + eStrats.length > 0,
    setEndedSyms: (v: string[]) => setPref('signals', 'endedSymsF', v),
    setEndedStrats: (v: string[]) => setPref('signals', 'endedStratsF', v),
    clearEnded: () => { setPref('signals', 'endedSymsF', []); setPref('signals', 'endedStratsF', []) },
    filtered: effSyms.length + effStrats.length > 0, resetKey: effKey + ':' + sortF,
    setSyms: (v: string[]) => setPref('signals', 'symbolsF', v),
    setStrats: (v: string[]) => setPref('signals', 'strategiesF', v),
    setSort: (v: SortKey) => setPref('signals', 'sortF', v),
    clear: () => { setPref('signals', 'symbolsF', []); setPref('signals', 'strategiesF', []) },
  }
}
