import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { signalApi } from '../api/client'
import type { PlatformStrategy } from '../api/types'
import { localizeApiError } from '../api/utils'

/* ───────── 平台策略介绍：列表、详情、页签条数、各处策略名共用 / platform write-ups, shared ───────── */

let cache: PlatformStrategy[] | null = null
let inflight: Promise<PlatformStrategy[]> | null = null
const subs = new Set<(x: PlatformStrategy[]) => void>()
function loadGuides(): Promise<PlatformStrategy[]> {
  if (!inflight) {
    inflight = signalApi.platformStrategies()
      .then((r) => {
        const next = [...r.items].sort((a, b) => a.order - b.order)
        cache = next
        subs.forEach((f) => f(next))
        return next
      })
      .finally(() => { inflight = null })
  }
  return inflight
}
export function useGuides() {
  const [items, setItems] = useState<PlatformStrategy[] | null>(cache)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    const onFresh = (x: PlatformStrategy[]) => { if (alive) { setItems(x); setError(null) } }
    subs.add(onFresh)
    loadGuides().catch((e: unknown) => {
      // 重拉失败时手上的缓存照常显示；没有缓存才落成空列表 + 原因
      // A failed refetch keeps showing the cache; only with nothing cached does it fall back to empty + reason
      if (alive) { setError(localizeApiError(e instanceof Error ? e.message : String(e))); setItems((v) => v ?? []) }
    })
    return () => { alive = false; subs.delete(onFresh) }
  }, [])
  return { items, error }
}

// 后台的介绍和信号上的策略名不是同一个字段（介绍里没有信号策略的 id）：「AIFT 超级突破系统」对「AIFT」、「棱镜突破」对「棱镜突破策略」。
// 先按名字精确对（去掉空格、忽略大小写后相等）；对不上才退回「一方包含另一方」，而且只在两头都唯一时才算：
// 只有一个信号名对得上这条介绍，且这个信号名不和别的介绍对得上。以前取「包含里最长的」，可能对到别的策略上。
// The write-up and the signals name strategies separately (the write-up carries no signal-strategy id). An exact name
// match (ignoring spaces and case) wins; otherwise fall back to one-contains-the-other only when it is unique both ways:
// one signal name fits this write-up and that name fits no other write-up. It used to take the longest containment,
// which could land on the wrong strategy.
const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase()
const ownNames = (s: PlatformStrategy) => [s.nameZh, s.nameEn].map(norm).filter(Boolean)
const loose = (s: PlatformStrategy, n: string) => { const k = norm(n); return !!k && ownNames(s).some((o) => o.includes(k) || k.includes(o)) }
export function signalNameOf(s: PlatformStrategy, names: string[], all: PlatformStrategy[] = [s]): string | null {
  const own = ownNames(s)
  const exact = names.find((n) => own.includes(norm(n)))
  if (exact) return exact
  const hit = names.filter((n) => loose(s, n) && !all.some((g) => g.id !== s.id && loose(g, n)))
  return hit.length === 1 ? hit[0] : null
}

/* ───────── 策略显示名 / strategy display name ─────────
   信号、胜率统计里的策略名是后台的原名（多数是中文，如「棱镜突破策略」「响尾蛇」）。中文界面原样显示；
   其他语言下，名字里有汉字时，按上面同一套规则对上平台介绍，显示介绍里的英文名；对不上、或介绍没填英文名，
   就还是原名。「AIFT」这种本来就是拉丁字母的名字不动。中文界面不去拉介绍列表。
   Signal and win-rate strategy names are the backend's raw names (mostly Chinese). Chinese UIs show them as is;
   other languages map a name containing CJK to its platform write-up (same matching as above) and show its
   English name, falling back to the raw name. Latin names such as "AIFT" are kept. Chinese UIs fetch nothing. */
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/
export function strategyLabel(raw: string, guides: PlatformStrategy[] | null, zh: boolean): string {
  if (zh || !raw || !guides?.length || !CJK.test(raw)) return raw
  const g = guides.find((s) => signalNameOf(s, [raw], guides) === raw)
  return g?.nameEn?.trim() || raw
}

export function useStrategyName(): (raw: string | null | undefined) => string {
  const { i18n } = useTranslation()
  const zh = (i18n.resolvedLanguage || i18n.language || '').toLowerCase().startsWith('zh')
  const [items, setItems] = useState<PlatformStrategy[] | null>(cache)
  useEffect(() => {
    if (zh) return
    let alive = true
    const onFresh = (x: PlatformStrategy[]) => { if (alive) setItems(x) }
    subs.add(onFresh)
    if (!cache) loadGuides().catch(() => { /* 拉不到就显示原名 / raw names on failure */ })
    return () => { alive = false; subs.delete(onFresh) }
  }, [zh])
  return useCallback((raw) => strategyLabel(raw ?? '', items, zh), [items, zh])
}
