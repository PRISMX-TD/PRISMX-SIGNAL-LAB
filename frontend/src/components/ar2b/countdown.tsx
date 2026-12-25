// 竞技场 B 的倒计时，和拼类名的小工具。从 parts.tsx 分出来：抽奖页和后台抽奖页只用得到这些，
// 不必为它们把领奖台和奖牌一起下载。
// Arena-B countdowns plus the class-name helper. Kept apart from parts.tsx because the lucky-wheel pages need
// only these and shouldn't download the podium and medals with them.
import { useEffect, useState } from 'react'
import type { TFunction } from 'i18next'

export const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')
export const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n))
export const DAY_MS = 86_400_000

// 每秒走一次的时钟，只给需要秒的倒计时用 / a once-a-second clock, only for countdowns that show seconds
export function useSecond(on = true): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [on])
  return now
}

export function splitMs(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000))
  return { d: Math.floor(s / 86400), h: Math.floor(s / 3600) % 24, m: Math.floor(s / 60) % 60, s: s % 60 }
}

// 「天 时 分 秒」一格一个单位的倒计时（金属数字）。
// Countdown, one cell per unit (metallic digits).
export function CdCells({ ms, t, className }: { ms: number; t: TFunction; className?: string }) {
  const p = splitMs(ms)
  const cells: [string, string][] = [
    [String(p.d), t('lucky.unitD')], [pad2(p.h), t('lucky.unitH')], [pad2(p.m), t('lucky.unitM')],
    [pad2(p.s), t('lucky.unitS')],
  ]
  return (
    <span className={cls('dsh-ab-cd num', className)} aria-hidden="true">
      {cells.map(([v, u]) => (
        <span key={u} className="dsh-ab-u"><b>{v}</b><small>{u}</small></span>
      ))}
    </span>
  )
}
// 读屏用的一句话 / the sentence a screen reader hears
export function cdAria(label: string, ms: number, t: TFunction): string {
  const p = splitMs(ms)
  return `${label} ${p.d} ${t('lucky.unitD')} ${pad2(p.h)}:${pad2(p.m)}:${pad2(p.s)}`
}
