// 2.0 财经日历的小工具：状态判断、时间格式、影响标记、三角形。和仪表盘「今日财经」用同一套
// 影响标记（.dsh-imp 三根柱子），日历里按级别再分灰 / 浅琥珀 / 琥珀。
// Helpers for the 2.0 calendar: release state, time formats, the impact mark (the same .dsh-imp
// three bars as the dashboard tile, graded grey / pale amber / amber here) and the triangles.
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { EconGroup, EconOutcome, EconValue } from '../../api/econTypes'
import { parseTime } from '../../api/utils'
import { filled, ymd } from '../admin/econ/econShared'

export const DAY = 86_400_000
// 公布后这么久还没有数值，算「等待公布」；和自动刷新的「热」窗口一样长
// No figure yet this long after release time counts as "awaiting"; same span as the hot refresh window
const WAIT_MS = 15 * 60_000

export type CalState = 'todo' | 'wait' | 'done' | 'off'

export const atMs = (g: EconGroup) => parseTime(g.at)?.getTime() ?? NaN
export const dayOf = (g: EconGroup) => {
  const ms = atMs(g)
  return Number.isFinite(ms) ? ymd(new Date(ms)) : (g.date ?? '')
}
export const parseDay = (day: string) => new Date(`${day}T00:00:00`)
const pad = (n: number) => String(n).padStart(2, '0')
export const hm = (ms: number) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}` }

export function stateOf(g: EconGroup, now: number): CalState {
  if (g.status === 'cancelled') return 'off'
  const at = atMs(g)
  if (g.allDay || !Number.isFinite(at)) return (g.date ?? '') < ymd(new Date(now)) ? 'done' : 'todo'
  if (at > now) return 'todo'
  const waiting = now - at < WAIT_MS && !g.values.some((v) => filled(v.actual)) &&
    g.values.some((v) => filled(v.consensus) || filled(v.previous))
  return waiting ? 'wait' : 'done'
}

/** 两个数比大小（公布对预期、前值对预期）；有一边不是数字就不比 / compare two figures, null when either is not a number */
export function compare(a: EconValue['actual'], b: EconValue['actual']): EconOutcome | null {
  if (!filled(a) || !filled(b)) return null
  const x = Number(a), y = Number(b)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return Math.abs(x - y) < 1e-9 ? 'inline' : x > y ? 'above' : 'below'
}

export function Imp({ n, label }: { n: number; label?: string }) {
  const l = Math.max(1, Math.min(3, n))
  return (
    <span className={`dsh-imp dsh-fc-l${l}`} role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      {[1, 2, 3].map((i) => <i key={i} className={i <= l ? 'dsh-on' : undefined} />)}
    </span>
  )
}

// 高于 / 低于 / 持平：只用形状和文字，不上红绿（失业率高于预期是坏消息）
// Above / below / in line: shape and words only, never red / green (a higher jobless rate is bad news)
export function Tri({ o, label }: { o: EconOutcome; label?: string }) {
  return (
    <svg className={`dsh-fc-tri dsh-fc-t-${o}`} viewBox="0 0 12 12" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      {o === 'above' ? <path d="M6 2.5 10.5 9h-9z" /> : o === 'below' ? <path d="M6 9.5 1.5 3h9z" /> : <path d="M2 4.2h8M2 7.8h8" />}
    </svg>
  )
}

/** 货币对应的看图品种（详情右上角的「图表」链接）/ the chart symbol a currency points at */
export const CCY_SYM: Record<string, string> = {
  USD: 'XAUUSD', EUR: 'EURUSD', GBP: 'GBPUSD', JPY: 'USDJPY', AUD: 'AUDUSD', CAD: 'USDCAD', CHF: 'USDCHF', NZD: 'NZDUSD',
}

/** 倒计时：一天以上「几天几小时」，一小时以上 h:mm:ss，否则 mm:ss；自己每秒走，不带动父组件。
 *  Countdown: days and hours past a day, h:mm:ss past an hour, else mm:ss; ticks on its own. */
export function Cd({ to, className }: { to: number; className?: string }) {
  const { t } = useTranslation()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])
  const s = Math.max(0, Math.ceil((to - now) / 1000))
  const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60
  const text = d ? t('econ.countdownDays', { d, h }) : h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`
  return <span className={className}>{text}</span>
}
