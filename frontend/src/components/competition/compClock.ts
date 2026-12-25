// 比赛时钟与状态标签的纯函数：站内比赛页（CompetitionsPage）与公开比赛页
// （PublicCompetitionPage）共用。不依赖 React，也不 import 任何会拉起 useLive /
// Layout 的模块——公开页的 chunk 不该为几个函数背上站内页的依赖。
// Pure clock / status-tag helpers shared by the in-app competitions page and the
// public competition page. React-free, and nothing here pulls in useLive / Layout:
// the public page's chunk must not carry the in-app page's dependencies.
import type { TFunction } from 'i18next'
import { parseTime } from '../../api/utils'
import { fmtCountdown, regState } from '../../utils/competition/competitionTime'
import type { CompetitionSummary } from '../../api/types'

// 时钟与标签只读这几个字段；公开载荷（PublicCompetition）与站内概览都满足。
// The clock and tag read only these fields; both the public payload and the in-app summary satisfy it.
export type CompTiming = Pick<CompetitionSummary, 'status' | 'startsAt' | 'endsAt' | 'enrollment' | 'regOpensAt' | 'regClosesAt'>

// 倒计时指向哪个时刻：未开赛看开赛，进行中看结束，已结束不再倒计时。
// Which instant the countdown targets: start before it begins, end while running,
// nothing once it's over.
export function countdownOf(c: CompTiming, nowMs: number, t: TFunction):
    { label: string; value: string } | null {
  if (c.status === 'ended' || c.status === 'settled') return null
  // parseTime 返回 Date，倒计时要的是毫秒差，先取时间戳。
  // parseTime returns a Date; the countdown needs a millisecond delta, so take the stamp.
  const starts = parseTime(c.startsAt)?.getTime() ?? null
  const ends = parseTime(c.endsAt)?.getTime() ?? null
  if (starts != null && nowMs < starts) {
    return { label: t('competition.cd.toStart'), value: fmtCountdown(starts - nowMs, t) }
  }
  if (ends != null && nowMs < ends) {
    return { label: t('competition.cd.toEnd'), value: fmtCountdown(ends - nowMs, t) }
  }
  return null
}

// 状态 tag 的取值集合与 i18n competition.status 的键一一对应：upcoming/running/
// settled 直接照抄 comp.status；仅两处不直接照抄——comp.status=="ended" 对应
// i18n 键是 "finished"（用户端措辞，不是内部状态名）；comp.status=="upcoming"
// 且报名制、当前恰好在报名窗口内时，细分成 "regOpen"，比笼统的"即将开始"更
// 有信息量（该干嘛写在 tag 上，用户不用点进详情才知道能不能报名）。
//
// The status-tag value set maps 1:1 onto the i18n competition.status keys:
// upcoming/running/settled are copied straight from comp.status. Two are not:
// comp.status=="ended" maps to the i18n key "finished" (user-facing wording,
// not the internal state name); and comp.status=="upcoming" with signup
// enrollment currently inside its registration window is narrowed to
// "regOpen" — more informative than a blanket "upcoming" tag, since it tells
// the user whether they can register without opening the detail view.
export function statusTagKey(c: CompTiming, nowMs: number): string {
  if (c.status === 'upcoming' && regState(c, nowMs) === 'open') return 'regOpen'
  if (c.status === 'ended') return 'finished'
  return c.status
}
