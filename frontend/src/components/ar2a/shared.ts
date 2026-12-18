// 竞技场 2.0（等级勋章 / 排行榜）共用的小工具。
// Small helpers shared by the arena 2.0 badge and board tabs.
import { useEffect, useState } from 'react'
import type { TFunction } from 'i18next'
import type { GamificationBadge } from '../../api/types'
import { fmtDay } from '../../api/utils'
import { materialOf } from '../badges/medal'

export const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')

// 系统要求减少动效时不做进场、数数、翻转动画 / no entrance, counting or spin under reduced motion
export function useMotion(): boolean {
  const [ok, setOk] = useState(() => typeof window === 'undefined' || !window.matchMedia || !window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  useEffect(() => {
    if (!window.matchMedia) return
    const q = window.matchMedia('(prefers-reduced-motion: reduce)')
    const on = () => setOk(!q.matches)
    q.addEventListener?.('change', on)
    return () => q.removeEventListener?.('change', on)
  }, [])
  return ok
}

// 2026-12-02 这样的日子写成 2026.12.02（样稿的写法）/ dotted dates as in the sample
export const dotDay = (iso: string | null | undefined) => fmtDay(iso, '').replace(/-/g, '.')

// 勋章的材质词：进阶勋章写档位（铜 / 银 / 金），特殊与绝版写它固定的材质。
// The material word: the tier for tiered badges, the fixed material for the others.
export function matWord(t: TFunction, b: GamificationBadge): string {
  if (!b.earned) return t('gamification.notEarned')
  return b.maxTier > 0 ? t('ar2a.tierBadge', { t: t(`gamification.tier.${b.tier}`) }) : t(`gamification.material.${materialOf(b.id, b.tier)}`)
}
export function matKey(b: GamificationBadge): string {
  return b.earned ? materialOf(b.id, b.tier) : 'none'
}

// 进度比例：只用后端给的下一档进度 / progress toward the next tier, backend numbers only
export function nextProg(b: GamificationBadge): { value: number; target: number; unit: string } | null {
  if (b.maxTier <= 0 || b.tier >= b.maxTier || !b.progress) return null
  const p = b.progress[b.tier]
  return p && p.target > 0 ? p : null
}

// 一枚都没戴时，展台上放拿到的最好那枚；一枚都没拿到，放离你最近的那枚。
// With nothing worn the stage shows the best earned badge; with nothing earned, the closest one.
export function bestBadge(list: GamificationBadge[]): GamificationBadge | null {
  const got = list.filter((b) => b.earned)
  if (got.length) {
    const sc = (b: GamificationBadge) => (b.shelf === 'limited' ? 3.5 : b.maxTier > 0 ? b.tier : 2.5)
    return [...got].sort((a, b) => sc(b) - sc(a) || (b.awardedAt ?? '').localeCompare(a.awardedAt ?? ''))[0]
  }
  return nearBadge(list)
}
export function nearBadge(list: GamificationBadge[]): GamificationBadge | null {
  let best: GamificationBadge | null = null
  let bv = -1
  for (const b of list) {
    const p = nextProg(b)
    const v = p ? Math.min(1, p.value / p.target) : -0.5
    if (!b.earned && v > bv) { bv = v; best = b }
  }
  return best ?? list[0] ?? null
}

// 大数字从 0 数上去（样稿的 count）：只改元素第一个文本节点，数完写回原值；React 中途改了值就停手。
// Count a big number up from 0 (the sample's count): only the element's first text node is touched and the
// original value is written back at the end; stops if React changes the value mid-way.
export function countUp(el: Element | null, ms: number, fmt?: (v: number) => string, from = 0): void {
  const node = el?.firstChild
  if (!node || node.nodeType !== 3) return
  const raw = node.nodeValue ?? ''
  const plain = raw.replace(/,/g, '')
  if (!fmt && !/^\d+(\.\d+)?$/.test(plain)) return
  const to = parseFloat(plain.replace(/[^\d.]/g, ''))
  if (!isFinite(to)) return
  const dec = (plain.split('.')[1] || '').replace(/\D.*$/, '').length
  const show = fmt ?? ((v: number) => v.toFixed(dec))
  let t0 = 0, last = show(from)
  node.nodeValue = last
  const step = (ts: number) => {
    if (node.nodeValue !== last) return
    if (!t0) t0 = ts
    const k = Math.min(1, (ts - t0) / ms), e = 1 - Math.pow(1 - k, 3)
    last = k < 1 ? show(from + (to - from) * e) : raw
    node.nodeValue = last
    if (k < 1 && document.contains(node)) requestAnimationFrame(step)
  }
  requestAnimationFrame(step)
}
