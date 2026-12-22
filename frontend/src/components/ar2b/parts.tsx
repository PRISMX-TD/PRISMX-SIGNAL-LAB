// 竞技场 B（交易比赛、幸运轮盘、比赛公开页）2.0 共用的小零件：倒计时格子、赛程线、状态行、成绩写法、领奖台。
// 样稿：03 页面样稿/竞技场.html（交易比赛 AC 融合版、幸运轮盘 D 地平线）和 比赛公开页.html。
//
// Small shared pieces for the 2.0 arena pages (competitions, lucky wheel, public competition page):
// countdown cells, the phase line, the status row, score formatting and the podium.
import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import type { TFunction } from 'i18next'
import { fmtScorePct, fmtStamp, parseTime } from '../../api/utils'
import type { CompetitionMetric, CompetitionSummary } from '../../api/types'
import { podSvg } from '../ar2a/art'
import { badgeOf } from '../competition/ScoreText'
import { startSide } from '../../i18n'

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

// 成绩：收益榜有正负，用涨跌色；胜率榜只有大小，不上色。
// Score: return boards carry a sign and take up/down colour; win-rate boards are plain.
export const scoreTone = (metric: CompetitionMetric, v: number) =>
  metric === 'return_pct' ? (v > 0 ? 'dsh-is-up' : v < 0 ? 'dsh-is-down' : '') : ''
// 两个成绩之间差多少（百分点）/ gap between two scores, in points
export const fmtGap = (v: number) => `${(Math.abs(v) * 100).toFixed(2)}%`
export { fmtScorePct }
// 样稿的成绩写法：收益榜两位小数（公开页再带正负号），胜率榜一位小数。数值是小数（0.1286 = 12.86%）。
// The sample's score format: two decimals on return boards (signed on the public page), one on win rate.
export function fmtCompPct(metric: CompetitionMetric, v: number, signed = false): string {
  if (metric !== 'return_pct') return fmtScorePct(v)
  const p = Math.abs(v * 100).toFixed(2)
  return (v > 0 && signed ? '+' : v < 0 ? '\u2212' : '') + p + '%'
}

// 「天 时 分 秒」一格一个单位的倒计时（金属数字）。
// Countdown, one cell per unit (metallic digits).
export function CdCells({ ms, t, className, seconds = true }: { ms: number; t: TFunction; className?: string; seconds?: boolean }) {
  const p = splitMs(ms)
  const cells: [string, string][] = [
    [String(p.d), t('lucky.unitD')], [pad2(p.h), t('lucky.unitH')], [pad2(p.m), t('lucky.unitM')],
    ...(seconds ? [[pad2(p.s), t('lucky.unitS')] as [string, string]] : []),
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

// 状态行：状态药丸 + 计分口径 · 账户类型 · 参赛方式
// Status row: status pill + metric · track · enrollment
export function StatusRow({ c, tagKey, t }: { c: Pick<CompetitionSummary, 'metric' | 'track' | 'enrollment'>; tagKey: string; t: TFunction }) {
  const live = tagKey === 'running'
  const open = tagKey === 'regOpen'
  return (
    <p className="dsh-ab-st">
      <span className={cls('dsh-ab-s', (live || open) && 'is-live', tagKey === 'finished' && 'is-warn')}>
        {(live || open) && <i aria-hidden="true" />}
        {tagKey === 'finished' ? t('competition.settling') : t(`competition.status.${tagKey}`)}
      </span>
      <span>{t(`leaderboard.boards.${c.metric}`)}</span>
      <span>{t(`competition.track.${c.track}`)}</span>
      <span>{t(`competition.enrollment.${c.enrollment}`)}</span>
    </p>
  )
}

// 赛期的短写「12-04 – 12-23」（样稿 R.md）/ the short period "12-04 – 12-23" (sample R.md)
export function mdRange(c: { startsAt: string | null; endsAt: string | null }): string {
  const md = (v: string | null) => { const d = parseTime(v); return d ? fmtStamp(d, { clock: 'hm' }).split(' ')[0] : '' }
  return `${md(c.startsAt)} – ${md(c.endsAt)}`
}

// 赛程线：报名、开赛、结束、终审四个点按真实时长摊开，现在走到哪就亮到哪。终审最早在结束后 24 小时（后端规则）。
// Phase line: registration, start, end and settlement spread by real time, lit up to now. Settlement can
// start 24 h after the end at the earliest (backend rule).
export function PhaseLine({ c, nowMs, t }: { c: CompetitionSummary; nowMs: number; t: TFunction }) {
  const starts = parseTime(c.startsAt)?.getTime() ?? null
  const ends = parseTime(c.endsAt)?.getTime() ?? null
  if (starts == null || ends == null) return null
  const reg = c.enrollment === 'signup' ? parseTime(c.regOpensAt)?.getTime() ?? null : null
  const settled = c.status === 'settled'
  const pts: { k: string; at: number; label: string; sub: string }[] = [
    ...(reg != null ? [{ k: 'reg', at: reg, label: t('ar2b.c.tl.reg'), sub: '' }] : []),
    { k: 'start', at: starts, label: t('ar2b.c.tl.start'), sub: '' },
    { k: 'end', at: ends, label: t('ar2b.c.tl.end'), sub: '' },
    { k: 'fin', at: ends + DAY_MS, label: t('ar2b.c.tl.settle'), sub: settled ? '' : t('ar2b.c.tl.settleAfter') },
  ]
  const k = pts.length - 1
  let f = 0
  for (let i = 0; i < k; i++) {
    if (nowMs >= pts[i + 1].at) f = i + 1
    else if (nowMs >= pts[i].at) { f = i + (nowMs - pts[i].at) / Math.max(1, pts[i + 1].at - pts[i].at); break } else break
  }
  if (settled) f = k
  else if (c.status === 'ended') f = Math.min(f, k - 0.12)
  const stamp = (ms: number) => fmtStamp(new Date(ms), { clock: 'hm' })
  return (
    <ol className="dsh-ab-tl num" style={{ ['--f' as string]: `${((f / k) * 100).toFixed(2)}%` } as CSSProperties}>
      {pts.map((p, i) => (
        <li key={p.k} className={f >= i ? 'is-on' : ''} style={{ [startSide()]: `${(i / k) * 100}%` }}>
          <b>{p.label}</b>
          <small>{p.sub || stamp(p.at)}</small>
        </li>
      ))}
    </ol>
  )
}

// 现在该数到哪一刻：开赛前数开赛，进行中数结束，结束后数终审（结束 + 24 小时）；终审时刻已过但还没终审 → 「复核中」。
// What to count down to: the start, then the end, then settlement (end + 24 h); past that but not
// yet settled → "under review".
export function goalOf(c: CompetitionSummary, nowMs: number, t: TFunction):
    { at: number | null; label: string; sub: string } | null {
  const starts = parseTime(c.startsAt)?.getTime() ?? null
  const ends = parseTime(c.endsAt)?.getTime() ?? null
  if (c.status === 'settled') return null
  if (c.status === 'ended') {
    if (ends != null && nowMs < ends + DAY_MS) return { at: ends + DAY_MS, label: t('ar2b.c.toSettle'), sub: t('ar2b.c.subSettle') }
    return { at: null, label: t('competition.settling'), sub: t('ar2b.c.subReview') }
  }
  if (starts != null && nowMs < starts) {
    return { at: starts, label: t('competition.cd.toStart'), sub: t(c.enrollment === 'auto' ? 'ar2b.c.subAuto' : 'ar2b.c.subSignup') }
  }
  if (ends != null && nowMs < ends) return { at: ends, label: t('competition.cd.toEnd'), sub: t('ar2b.c.subRun') }
  return null
}

// ── 领奖台 / podium ──
export interface PodiumSeat {
  name: ReactNode
  score: number
  badgeId?: string | null
  badgeTier?: number | null
  isSelf?: boolean
  sub?: ReactNode
}

// 一场比赛的领奖台：亚军、冠军、季军三块玻璃台阶，冠军在中间最高；台上站着名次铸币。
// The competition podium: three glass plinths (runner-up, champion, third), champion tallest in the middle.
export function Podium({ seats, mode, t, kicker, compact = false, metric }: {
  metric?: CompetitionMetric
  seats: (PodiumSeat | null)[]
  // pre：还没开赛；empty：结束了但这一名没人
  // pre: not started yet; empty: over and nobody holds this place
  mode: 'live' | 'pre' | 'final'
  t: TFunction
  kicker?: ReactNode
  compact?: boolean
}) {
  const medal = (k: number) => (compact ? [0, 112, 84, 84][k] : [0, 196, 148, 138][k])
  // 台上站的是竞技场的金银铜奖章（样稿 pod），不是名次铸币 / the arena podium medals (sample pod), not rank coins
  const svgs = useMemo(() => ([1, 2, 3] as const).map((k) => podSvg(k, medal(k), t(`ar2b.c.place${k}`))), [compact, t])
  return (
    <section className={cls('dsh-cz-pod', mode === 'pre' && 'is-pre', compact && 'is-mini')} aria-label={t('ar2b.c.podium')}>
      {kicker && <p className="dsh-ab-k dsh-cz-podk">{kicker}</p>}
      <div className="dsh-cz-spot" aria-hidden="true" />
      <div className="dsh-cz-pods">
        {[1, 2, 3].map((k) => {
          const s = seats[k - 1] ?? null
          const prev = k > 1 ? seats[k - 2] : null
          const next = k === 1 ? seats[1] : null
          return (
            <div key={k} className={cls('dsh-cz-pc', `k${k}`, !s && 'is-open', s?.isSelf && 'is-me')}>
              <div className="dsh-cz-pm" aria-hidden="true" dangerouslySetInnerHTML={{ __html: svgs[k - 1] }} />
              <div className="dsh-cz-pd">
                <p className="dsh-cz-pk num">{t(`ar2b.c.place${k}`)}{compact ? '' : ' · No. ' + k}</p>
                {s ? (
                  <>
                    <div className="dsh-cz-cn">
                      {badgeOf(s.badgeId, s.badgeTier)}
                      <span className="dsh-cz-cn-t">{s.name}</span>
                      {s.isSelf && <span className="dsh-ab-you">{t('leaderboard.youTag')}</span>}
                    </div>
                    {s.sub && <p className="dsh-cz-cm num">{s.sub}</p>}
                    <p className="dsh-cz-cs num">{metric ? fmtCompPct(metric, s.score, true) : fmtScorePct(s.score)}</p>
                    {!compact && prev && (
                      <p className="dsh-cz-cg num">{t('ar2b.c.behind', { who: t(`ar2b.c.place${k - 1}`) })} <b>{fmtGap(prev.score - s.score)}</b></p>
                    )}
                    {!compact && next && (
                      <p className="dsh-cz-cg num">{t('ar2b.c.ahead')} <b>{fmtGap(s.score - next.score)}</b></p>
                    )}
                  </>
                ) : (
                  <>
                    <p className="dsh-cz-cn is-open">{mode === 'final' ? t('ar2b.c.vacantFinal') : t('ar2b.c.vacant')}</p>
                    {mode === 'final' && !compact && <p className="dsh-cz-pp is-0">{t('ar2b.c.noneHint')}</p>}
                  </>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}
