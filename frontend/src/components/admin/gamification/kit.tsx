// 等级勋章后台共用的小件 / small pieces shared by the gamification admin
import type { TFunction } from 'i18next'
import { fmtStamp, fmtProgressNum } from '../../../api/utils'
import Switch from '../../ui/Switch'
import type { GamificationMe, LeaderboardBoard, AdminLeaderboardPeriod, GamificationTask } from '../../../api/types'

export type SelectedUser = GamificationMe & { email: string }

export type PreviewPeriod = 'week' | 'month'

// 预览周期下拉的选项固定为周/月，与用户端 LeaderboardPage 的 PERIODS 一致——
// 后端 period 参数本身是自由字符串，但目前只有这两档口径，管理端没必要开放
// 任意输入。
// The preview period dropdown is fixed to week/month, matching
// LeaderboardPage's PERIODS on the user side — the backend's period param is
// a free string, but only these two cadences exist today, so there's no
// reason to open up arbitrary input here.
export const PREVIEW_PERIODS: PreviewPeriod[] = ['week', 'month']
export const PREVIEW_BOARDS: LeaderboardBoard[] = ['return_pct', 'win_rate']

// 期数下拉的文案：「2026-W44 · 10-26–11-01」。end 是开区间，显示时退一天；按 UTC，
// 与周期 key 的切法一致（services/gamification/periods.py）。
// Issue label "2026-W44 · 10-26–11-01"; end is exclusive so step back a day; UTC,
// the same calendar the period keys are cut on.
export function periodLabel(p: AdminLeaderboardPeriod): string {
  const md = (d: Date) => fmtStamp(d, { tz: 'UTC', year: 'never' })
  const start = new Date(p.start)
  const last = new Date(new Date(p.end).getTime() - 86_400_000)
  return `${p.periodKey} · ${md(start)}–${md(last)}`
}

// 单条开关行：三个可翻开关（等级勋章 / 排行榜 / 比赛）共用的布局——翻开要
// confirm、只升不降的纪律在各自的 toggle 处理函数里，这个组件只管展示。
// One toggle row: shared layout for the three flippable switches (badges/
// levels, leaderboard, competitions). The confirm-on-open / up-only
// discipline lives in each toggle handler; this component only renders.
export function SettingsToggleRow({
  label,
  checked,
  saving,
  onLabel,
  offLabel,
  onChange,
}: {
  label: string
  checked: boolean
  saving: boolean
  onLabel: string
  offLabel: string
  onChange: (next: boolean) => void
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <span className="text-sm text-neutral-300">{label}</span>
      <label className="flex cursor-pointer items-center gap-3">
        <span className={`text-xs ${checked ? 'text-up' : 'text-neutral-500'}`}>
          {checked ? onLabel : offLabel}
        </span>
        <Switch checked={checked} disabled={saving} onChange={onChange} />
      </label>
    </div>
  )
}

function CheckIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--up)" strokeWidth="2.4"
         strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 13l4 4L19 7" />
    </svg>
  )
}

function taskStateTagClass(state: 'locked' | 'pending' | 'done'): string {
  if (state === 'pending') return 'bg-white/[0.06] text-neutral-300'
  return 'bg-white/[0.03] text-neutral-500'
}

// 一行紧凑条件：名字 + 完成勾 / 状态标签 / 进度数字，三选一。
// One compact condition row: name plus a done check, a state tag, or a
// progress fraction — whichever applies.
export function CompactTask({ task, t }: { task: GamificationTask; t: TFunction }) {
  const isWinrate = task.state !== undefined
  return (
    <li className="flex items-center justify-between gap-2 text-xs">
      <span className={task.done ? 'text-neutral-300' : 'text-neutral-500'}>
        {t(`gamification.tasks.${task.id}`)}
      </span>
      {task.done ? (
        <CheckIcon />
      ) : isWinrate && task.state ? (
        <span className={`tag shrink-0 text-xs ${taskStateTagClass(task.state)}`}>
          {t(`gamification.taskState.${task.state}`)}
        </span>
      ) : task.progressTarget != null ? (
        <span className="num shrink-0 text-xs text-neutral-500">
          {fmtProgressNum(task.progressNow ?? 0)}/{fmtProgressNum(task.progressTarget)}
        </span>
      ) : (
        <span className="tag shrink-0 bg-white/[0.03] text-xs text-neutral-500">—</span>
      )}
    </li>
  )
}
