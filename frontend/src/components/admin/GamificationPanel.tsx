// 管理后台「游戏化」页签：设置卡（三开关 + 下限）+ 榜单预览 + 用户检查器。
//
// 两个可翻开关（等级勋章 / 排行榜）走「只升不降、发出不收回」的铁律（见
// client.ts 的 updateGamificationSettings 注释）
// ——后端接口本身仍接受传 false，真正的闸门只有一处：翻到「开」之前必须
// window.confirm 一次。翻回「关」不设二次确认，与任务书口径一致（这不是
// 后端强制的单向锁，是前端刻意做的最后一道人工关卡）。比赛开关自 Phase 3
// 上线起与前两个走同一套纪律（曾是 Phase 2 留下的禁用占位，488cf41 激活）。
//
// 榜单预览卡不受任何开关限制——管理员打 /admin/gamification/leaderboard
// 本身就不看 leaderboardVisible，专为内测期核对数字用。
//
// 用户检查器复用成就页（AchievementsPage）的数据形状（GamificationMe），
// 但渲染成管理员要的"紧凑排查视图"：称号/等级一行、五组条件缩成勾/状态标签、
// 勋章墙缩成 40px 缩略图、胜率表不带折叠。没有抽取 AchievementsPage 的
// TaskRow/CheckIcon 复用——两边字号、有无进度条的诉求都不同，抽出来的公共
// 组件反而要塞一堆 variant props，不如各自维护一份简单的。
//
// The admin "gamification" tab: a settings card (three switches + baseline),
// a leaderboard preview, and a user inspector.
//
// The two flippable switches (badges/levels, leaderboard) follow the "up
// only, never revoked" rule (see the comment on
// updateGamificationSettings in client.ts) — the backend endpoint itself
// still accepts false; the one real gate is the confirm() before flipping to
// true. Flipping back to false needs no second confirmation, per the task
// brief (this is a deliberate front-end-only last check, not a
// backend-enforced one-way lock). The competitions switch follows the same
// discipline since Phase 3 shipped (it was a disabled Phase 2 placeholder
// until 488cf41).
//
// The leaderboard preview card isn't gated on any switch — the admin's own
// call to /admin/gamification/leaderboard doesn't consult
// leaderboardVisible; it exists specifically for verifying numbers during
// the beta window.
//
// The user inspector reuses AchievementsPage's data shape (GamificationMe) but
// renders it as the compact view an admin wants: title/level on one line, the
// five condition groups collapsed to check/state tags, the badge wall shrunk
// to 40px thumbnails, and the win-rate table always expanded (no toggle).
// AchievementsPage's TaskRow/CheckIcon aren't extracted for reuse — the two
// views want different sizing and progress-bar needs, and a shared component
// would just grow a pile of variant props instead of two small local ones.
import { memo, useEffect, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { adminApi } from '../../api/client'
import { localizeApiError, fmtScorePct, fmtProgressNum, fmtStamp } from '../../api/utils'
import { fmtPct } from '../winrate/shared'
import { SkeletonLine } from '../Skeleton'
import BadgeIcon from '../badges/BadgeIcon'
import Select from '../Select'
import Switch from '../Switch'
import ConfirmModal from '../ConfirmModal'
import type {
  AdminBoardHistory,
  AdminLeaderboardPeriod,
  AdminUser,
  GamificationMe,
  GamificationSettings,
  GamificationTask,
  LeaderboardBoard,
  LeaderboardPayload,
} from '../../api/types'
import Copyable from '../Copyable'

type SelectedUser = GamificationMe & { email: string }

type PreviewPeriod = 'week' | 'month'

// 预览周期下拉的选项固定为周/月，与用户端 LeaderboardPage 的 PERIODS 一致——
// 后端 period 参数本身是自由字符串，但目前只有这两档口径，管理端没必要开放
// 任意输入。
// The preview period dropdown is fixed to week/month, matching
// LeaderboardPage's PERIODS on the user side — the backend's period param is
// a free string, but only these two cadences exist today, so there's no
// reason to open up arbitrary input here.
const PREVIEW_PERIODS: PreviewPeriod[] = ['week', 'month']
const PREVIEW_BOARDS: LeaderboardBoard[] = ['return_pct', 'win_rate']

// 期数下拉的文案：「2026-W44 · 10-26–11-01」。end 是开区间，显示时退一天；按 UTC，
// 与周期 key 的切法一致（services/gamification/periods.py）。
// Issue label "2026-W44 · 10-26–11-01"; end is exclusive so step back a day; UTC,
// the same calendar the period keys are cut on.
function periodLabel(p: AdminLeaderboardPeriod): string {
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
function SettingsToggleRow({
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
function CompactTask({ task, t }: { task: GamificationTask; t: TFunction }) {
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

export default function GamificationPanel() {
  const { t } = useTranslation()

  // ---- 设置组：三开关 + 下限 / settings group: three switches + baseline ----
  // 与旧版单开关不同，这里改走 gamificationSettings/updateGamificationSettings
  // （Task 8 落地的 settings 端点），旧的 /visibility 端点留在 client.ts 里
  // 不删——它和 settings 共用同一份存储记录，读-合并-写不会互相清空。
  // Unlike the old single-switch version, this reads/writes through
  // gamificationSettings/updateGamificationSettings (the settings endpoint
  // from Task 8); the old /visibility endpoint stays in client.ts unused —
  // it shares the same stored record via read-merge-write, so nothing gets
  // clobbered either way.
  const [settings, setSettings] = useState<GamificationSettings | null>(null)
  const [settingsLoading, setSettingsLoading] = useState(true)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [savingUserVisible, setSavingUserVisible] = useState(false)
  const [savingLeaderboardVisible, setSavingLeaderboardVisible] = useState(false)
  const [savingCompetitionsVisible, setSavingCompetitionsVisible] = useState(false)
  const [savingPublicEnabled, setSavingPublicEnabled] = useState(false)
  const [baselineDraft, setBaselineDraft] = useState('')
  const [savingBaseline, setSavingBaseline] = useState(false)
  const [minTradesReturnDraft, setMinTradesReturnDraft] = useState('')
  const [minTradesWinrateDraft, setMinTradesWinrateDraft] = useState('')
  const [savingTradeGates, setSavingTradeGates] = useState(false)
  const [savingWrProfit, setSavingWrProfit] = useState(false)
  const [savingPersona, setSavingPersona] = useState<null | 'visible' | 'ai' | 'personaDemoPreview' | 'personaGoals' | 'personaAgentBoard' | 'personaWeekAi'>(null)

  useEffect(() => {
    let cancelled = false
    adminApi
      .gamificationSettings()
      .then((res) => {
        if (!cancelled) {
          setSettings(res)
          setBaselineDraft(String(res.minBaselineUsd))
          setMinTradesReturnDraft(String(res.minTradesReturn))
          setMinTradesWinrateDraft(String(res.minTradesWinrate))
        }
      })
      .catch((err) => {
        if (!cancelled) setSettingsError(err instanceof Error ? localizeApiError(err.message) : 'Load failed')
      })
      .finally(() => {
        if (!cancelled) setSettingsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // 翻到「开」之前必须过 confirm 这一关；翻回「关」不设置二次确认——两个开关
  // 各自用各自领域的确认文案（等级勋章沿用旧版 confirmOpen，排行榜用新增的
  // confirmOpenBoard），见文件头注释里「只升不降、发出不收回」的口径。
  // Flipping to "open" must pass this confirm; flipping back needs none —
  // each switch uses its own domain's confirm copy (badges/levels reuses the
  // legacy confirmOpen, the leaderboard uses the new confirmOpenBoard). See
  // the file header for the "up only, never revoked" framing.
  // 翻开哪一个开关正等着确认（站内 ConfirmModal，不再用 window.confirm）。
  // Which switch is waiting for its open-confirmation.
  const [pendingOpen, setPendingOpen] = useState<null | 'user' | 'board' | 'comps' | 'public'>(null)

  const applyUserVisible = async (next: boolean) => {
    setSavingUserVisible(true)
    setSettingsError(null)
    try {
      setSettings(await adminApi.updateGamificationSettings({ userVisible: next }))
    } catch (err) {
      setSettingsError(err instanceof Error ? localizeApiError(err.message) : 'Save failed')
    } finally {
      setSavingUserVisible(false)
    }
  }

  const applyLeaderboardVisible = async (next: boolean) => {
    setSavingLeaderboardVisible(true)
    setSettingsError(null)
    try {
      setSettings(await adminApi.updateGamificationSettings({ leaderboardVisible: next }))
    } catch (err) {
      setSettingsError(err instanceof Error ? localizeApiError(err.message) : 'Save failed')
    } finally {
      setSavingLeaderboardVisible(false)
    }
  }

  const applyCompetitionsVisible = async (next: boolean) => {
    setSavingCompetitionsVisible(true)
    setSettingsError(null)
    try {
      setSettings(await adminApi.updateGamificationSettings({ competitionsVisible: next }))
    } catch (err) {
      setSettingsError(err instanceof Error ? localizeApiError(err.message) : 'Save failed')
    } finally {
      setSavingCompetitionsVisible(false)
    }
  }

  // 公开比赛页总开关（设计 §1.7）：应急闸，打开要确认、关闭立即生效且随时可关——
  // 与上面「只升不降」的三个开关不同，出问题时第一步就是关它（§6 回滚）。
  // Public competition pages kill switch (§1.7): confirm to open, close instantly and at
  // any time — unlike the up-only switches above, closing it is the first rollback step.
  const applyPublicEnabled = async (next: boolean) => {
    setSavingPublicEnabled(true)
    setSettingsError(null)
    try {
      setSettings(await adminApi.updateGamificationSettings({ competitionsPublicEnabled: next }))
    } catch (err) {
      setSettingsError(err instanceof Error ? localizeApiError(err.message) : 'Save failed')
    } finally {
      setSavingPublicEnabled(false)
    }
  }

  // 翻开 → 先弹确认；翻回关 → 直接生效（与任务书口径一致：不设二次确认）。
  // Opening asks first; closing applies immediately.
  const toggleUserVisible = (next: boolean) => (next ? setPendingOpen('user') : void applyUserVisible(false))
  const toggleLeaderboardVisible = (next: boolean) => (next ? setPendingOpen('board') : void applyLeaderboardVisible(false))
  const toggleCompetitionsVisible = (next: boolean) => (next ? setPendingOpen('comps') : void applyCompetitionsVisible(false))
  const togglePublicEnabled = (next: boolean) => (next ? setPendingOpen('public') : void applyPublicEnabled(false))

  // 下限输入框自己的保存按钮，只在数值合法且与当前设置不同时才可点——两个开关
  // 各自单字段 PATCH 已经天然「只送变更字段」，这里的 dirty 判断是同一条铁律
  // 用在数字输入上的版本：没改就不送。
  // The baseline input has its own save button, enabled only when the value
  // is valid and differs from the current setting — the two switches already
  // send single-field PATCHes naturally; this dirty check is the same "only
  // send what changed" rule applied to the numeric input.
  // 后端拒绝 0（下限必须为正数），>= 0 会放过 0 让保存按钮可点、点了却被 400
  // 打回来——校验口径改成 > 0，和后端一致，按钮直接在 0 上就disable。
  // The backend rejects 0 (the baseline must be positive); >= 0 would let 0
  // through and enable Save only to get bounced by a 400. Validation now
  // matches the backend at > 0, so the button disables right at 0.
  const baselineNum = Number(baselineDraft)
  const baselineValid = baselineDraft.trim() !== '' && Number.isFinite(baselineNum) && baselineNum > 0
  const baselineDirty = settings != null && baselineValid && baselineNum !== settings.minBaselineUsd

  const saveBaseline = async () => {
    if (!baselineDirty) return
    setSavingBaseline(true)
    setSettingsError(null)
    try {
      const res = await adminApi.updateGamificationSettings({ minBaselineUsd: baselineNum })
      setSettings(res)
      setBaselineDraft(String(res.minBaselineUsd))
    } catch (err) {
      setSettingsError(err instanceof Error ? localizeApiError(err.message) : 'Save failed')
    } finally {
      setSavingBaseline(false)
    }
  }

  // 入榜笔数门槛（收益榜/胜率榜各一个），同下限输入框一样的 dirty-gated 保存：
  // 只在整数 >= 1 时视为合法（后端 400 的边界同这里一致），只把真的改过的字段
  // 塞进 PATCH——两个字段没必要拆两个按钮，一次 PATCH 只带变更的那些即可。
  // Trade-count gates for the two boards, same dirty-gated save as the
  // baseline input: valid only as an integer >= 1 (matches the backend's 400
  // boundary), and only the fields actually changed go into the PATCH — no
  // need for two separate buttons since a single PATCH already omits the
  // untouched one.
  const minTradesReturnNum = Number(minTradesReturnDraft)
  const minTradesReturnValid =
    minTradesReturnDraft.trim() !== '' && Number.isInteger(minTradesReturnNum) && minTradesReturnNum >= 1
  const minTradesReturnDirty =
    settings != null && minTradesReturnValid && minTradesReturnNum !== settings.minTradesReturn

  const minTradesWinrateNum = Number(minTradesWinrateDraft)
  const minTradesWinrateValid =
    minTradesWinrateDraft.trim() !== '' && Number.isInteger(minTradesWinrateNum) && minTradesWinrateNum >= 1
  const minTradesWinrateDirty =
    settings != null && minTradesWinrateValid && minTradesWinrateNum !== settings.minTradesWinrate

  const tradeGatesDirty = minTradesReturnDirty || minTradesWinrateDirty
  const tradeGatesValid = minTradesReturnValid && minTradesWinrateValid

  // 胜率榜盈亏正闸：单开关即存，不跟着「保存」按钮走——它没有草稿态，
  // 与三个可见性开关同一种交互。
  // The win-rate profit gate saves on toggle rather than via the Save button: it has
  // no draft state, matching how the three visibility switches behave.
  // 交易报告 + 交易人格（2026-11-22）：两个开关都是点了即存，开关两个方向都不用确认。
  // Trading report + persona: both switches save on toggle, no confirmation either way.
  type PersonaField = 'personaVisible' | 'personaAiComment' | 'personaDemoPreview' | 'personaGoals' | 'personaAgentBoard' | 'personaWeekAi'
  const togglePersona = async (field: PersonaField, next: boolean) => {
    setSavingPersona(field === 'personaVisible' ? 'visible' : field === 'personaAiComment' ? 'ai' : field)
    setSettingsError(null)
    try {
      setSettings(await adminApi.updateGamificationSettings({ [field]: next }))
    } catch (err) {
      setSettingsError(err instanceof Error ? localizeApiError(err.message) : 'Save failed')
    } finally {
      setSavingPersona(null)
    }
  }

  const toggleWrProfit = async (next: boolean) => {
    setSavingWrProfit(true)
    setSettingsError(null)
    try {
      setSettings(await adminApi.updateGamificationSettings({ winrateRequireProfit: next }))
    } catch (err) {
      setSettingsError(err instanceof Error ? localizeApiError(err.message) : 'Save failed')
    } finally {
      setSavingWrProfit(false)
    }
  }

  const saveTradeGates = async () => {
    if (!tradeGatesDirty || !tradeGatesValid) return
    setSavingTradeGates(true)
    setSettingsError(null)
    try {
      const patch: { minTradesReturn?: number; minTradesWinrate?: number } = {}
      if (minTradesReturnDirty) patch.minTradesReturn = minTradesReturnNum
      if (minTradesWinrateDirty) patch.minTradesWinrate = minTradesWinrateNum
      const res = await adminApi.updateGamificationSettings(patch)
      setSettings(res)
      setMinTradesReturnDraft(String(res.minTradesReturn))
      setMinTradesWinrateDraft(String(res.minTradesWinrate))
    } catch (err) {
      setSettingsError(err instanceof Error ? localizeApiError(err.message) : 'Save failed')
    } finally {
      setSavingTradeGates(false)
    }
  }

  return (
    <div className="space-y-5">
      {/* 设置卡：三开关 + 下限 / settings card: three switches + baseline */}
      <div className="glass p-5">
        <h3 className="font-display text-lg font-semibold text-neutral-100">
          {t('gamification.admin.visibility')}
        </h3>
        {settingsLoading ? (
          <div className="mt-3 space-y-3">
            <SkeletonLine width="80%" />
            <SkeletonLine width="80%" />
            <SkeletonLine width="80%" />
          </div>
        ) : (
          <div className="mt-3 space-y-3">
            <SettingsToggleRow
              label={t('gamification.admin.visibility')}
              checked={!!settings?.userVisible}
              saving={savingUserVisible}
              onLabel={t('gamification.admin.visibleOn')}
              offLabel={t('gamification.admin.visibleOff')}
              onChange={toggleUserVisible}
            />
            <SettingsToggleRow
              label={t('leaderboard.admin.leaderboardSwitch')}
              checked={!!settings?.leaderboardVisible}
              saving={savingLeaderboardVisible}
              onLabel={t('gamification.admin.visibleOn')}
              offLabel={t('gamification.admin.visibleOff')}
              onChange={toggleLeaderboardVisible}
            />
            {/* 比赛开关：Phase 3 已上线，与前两个开关同一套「翻开要 confirm、只升不降」。
                这里曾是 Phase 2 留的禁用占位，Phase 3 合并时漏了激活——完整性审计抓出。 */}
            {/* Competitions switch: live since Phase 3, same confirm-on-open discipline
                as the other two. Was a disabled placeholder left over from Phase 2. */}
            <SettingsToggleRow
              label={t('leaderboard.admin.competitionsSwitch')}
              checked={!!settings?.competitionsVisible}
              saving={savingCompetitionsVisible}
              onLabel={t('gamification.admin.visibleOn')}
              offLabel={t('gamification.admin.visibleOff')}
              onChange={toggleCompetitionsVisible}
            />
            <SettingsToggleRow
              label={t('admin.competitionPromo.publicSwitch')}
              checked={!!settings?.competitionsPublicEnabled}
              saving={savingPublicEnabled}
              onLabel={t('gamification.admin.visibleOn')}
              offLabel={t('gamification.admin.visibleOff')}
              onChange={togglePublicEnabled}
            />
            <p className="-mt-1 text-xs text-neutral-500">{t('admin.competitionPromo.publicSwitchHint')}</p>
            {pendingOpen && (
              <ConfirmModal
                center
                title={
                  pendingOpen === 'user'
                    ? t('gamification.admin.visibility')
                    : pendingOpen === 'board'
                      ? t('leaderboard.admin.leaderboardSwitch')
                      : pendingOpen === 'comps'
                        ? t('leaderboard.admin.competitionsSwitch')
                        : t('admin.competitionPromo.publicSwitch')
                }
                message={
                  pendingOpen === 'user'
                    ? t('gamification.admin.confirmOpen')
                    : pendingOpen === 'board'
                      ? t('leaderboard.admin.confirmOpenBoard')
                      : pendingOpen === 'comps'
                        ? t('leaderboard.admin.confirmOpenCompetitions')
                        : t('admin.competitionPromo.confirmPublic')
                }
                onCancel={() => setPendingOpen(null)}
                onConfirm={() => {
                  const k = pendingOpen
                  setPendingOpen(null)
                  if (k === 'user') void applyUserVisible(true)
                  else if (k === 'board') void applyLeaderboardVisible(true)
                  else if (k === 'comps') void applyCompetitionsVisible(true)
                  else void applyPublicEnabled(true)
                }}
              />
            )}

            <div className="flex flex-wrap items-end gap-3 border-t border-white/5 pt-3">
              <label className="flex flex-col gap-1 text-xs text-neutral-500">
                {t('leaderboard.admin.minBaseline')}
                <input
                  type="number"
                  min="0"
                  className="input w-40"
                  value={baselineDraft}
                  onChange={(e) => setBaselineDraft(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="btn-primary px-4 py-1.5 text-xs disabled:opacity-40"
                disabled={!baselineDirty || savingBaseline}
                onClick={saveBaseline}
              >
                {savingBaseline ? t('common.loading') : t('common.save')}
              </button>
            </div>

            {/* 入榜笔数门槛：内测期放松用，正式面向用户前记得改回默认值（见 hint 文案）。 */}
            {/* Trade-count board gates: loosen these for the beta, remember to restore
                the defaults before opening the boards to real users (see the hint copy). */}
            <div className="flex flex-wrap items-end gap-3 border-t border-white/5 pt-3">
              <label className="flex flex-col gap-1 text-xs text-neutral-500">
                {t('leaderboard.admin.minTradesReturn')}
                <input
                  type="number"
                  min="1"
                  step="1"
                  className="input w-40"
                  value={minTradesReturnDraft}
                  onChange={(e) => setMinTradesReturnDraft(e.target.value)}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs text-neutral-500">
                {t('leaderboard.admin.minTradesWinrate')}
                <input
                  type="number"
                  min="1"
                  step="1"
                  className="input w-40"
                  value={minTradesWinrateDraft}
                  onChange={(e) => setMinTradesWinrateDraft(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="btn-primary px-4 py-1.5 text-xs disabled:opacity-40"
                disabled={!tradeGatesDirty || !tradeGatesValid || savingTradeGates}
                onClick={saveTradeGates}
              >
                {savingTradeGates ? t('common.loading') : t('common.save')}
              </button>
              <p className="w-full text-xs text-neutral-500">{t('leaderboard.admin.minTradesHint')}</p>
            </div>

            {/* 盈亏正闸：默认关（内测期样本小，开着几乎没人上胜率榜）；公开前建议打开。 */}
            {/* Profit gate: off by default (tiny beta samples leave the win-rate board
                almost empty when it's on); recommended back on before going public. */}
            <div className="border-t border-white/5 pt-3">
              <SettingsToggleRow
                label={t('leaderboard.admin.winrateRequireProfit')}
                checked={settings?.winrateRequireProfit ?? false}
                saving={savingWrProfit}
                onLabel={t('leaderboard.admin.gateOn')}
                offLabel={t('leaderboard.admin.gateOff')}
                onChange={toggleWrProfit}
              />
              <p className="mt-2 text-xs text-neutral-500">{t('leaderboard.admin.winrateRequireProfitHint')}</p>
            </div>
          </div>
        )}
        {settingsError && <p className="mt-2 text-sm text-down">{settingsError}</p>}
      </div>

      {/* 交易报告（2026-11-22）：在「交易」页的「交易报告」页签。开关只管普通用户，管理员一直看得到。
          Trading report (the Orders page's report tab). The switch gates regular users only; admins always see it. */}
      <div className="glass p-5">
        <h3 className="font-display text-lg font-semibold text-neutral-100">{t('admin.persona.title')}</h3>
        {settingsLoading ? (
          <div className="mt-3 space-y-3"><SkeletonLine width="80%" /><SkeletonLine width="80%" /></div>
        ) : (
          <div className="mt-3 space-y-3">
            <SettingsToggleRow
              label={t('admin.persona.visible')}
              checked={!!settings?.personaVisible}
              saving={savingPersona === 'visible'}
              onLabel={t('gamification.admin.visibleOn')}
              offLabel={t('gamification.admin.visibleOff')}
              onChange={(v) => void togglePersona('personaVisible', v)}
            />
            <p className="-mt-1 text-xs text-neutral-500">{t('admin.persona.visibleHint')}</p>
            <SettingsToggleRow
              label={t('admin.persona.aiComment')}
              checked={!!settings?.personaAiComment}
              saving={savingPersona === 'ai'}
              onLabel={t('admin.persona.aiOn')}
              offLabel={t('admin.persona.aiOff')}
              onChange={(v) => void togglePersona('personaAiComment', v)}
            />
            <p className="-mt-1 text-xs text-neutral-500">{t('admin.persona.hint')}</p>
            {/* 2026-11-28 的三个功能开关，都默认关；管理员自己不受限制，可以先看效果再打开。
                Three feature switches (off by default); admins are never gated, so they can preview first. */}
            {(['personaWeekAi', 'personaDemoPreview', 'personaGoals', 'personaAgentBoard'] as const).map((f) => (
              <div key={f} className="space-y-2">
                <SettingsToggleRow
                  label={t(`admin.persona.${f}`)}
                  checked={!!settings?.[f]}
                  saving={savingPersona === f}
                  onLabel={t('gamification.admin.visibleOn')}
                  offLabel={t('gamification.admin.visibleOff')}
                  onChange={(v) => void togglePersona(f, v)}
                />
                <p className="text-xs text-neutral-500">{t(`admin.persona.${f}Hint`)}</p>
              </div>
            ))}
          </div>
        )}
      </div>

      <LeaderboardPreview />
      <UserInspector />
    </div>
  )
}

// 榜单预览、用户检查器各管各的状态并 memo：调设置、搜人打字时互不重画。
// The preview and the inspector own their state and are memoised, so editing settings or typing a
// search never re-renders the other cards.
const LeaderboardPreview = memo(function LeaderboardPreview() {
  const { t } = useTranslation()
  // ---- 榜单预览 / leaderboard preview ----
  // 内测核数工具：开关关着也能看，因为管理员打这条接口本身不受
  // leaderboardVisible 门控（见 client.ts 的 gamificationLeaderboard 注释）。
  // A beta-window verification tool: usable while the switch is off, because
  // the admin's own call to this endpoint isn't gated on leaderboardVisible
  // (see the comment on gamificationLeaderboard in client.ts).
  const [previewBoard, setPreviewBoard] = useState<LeaderboardBoard>('return_pct')
  const [previewPeriod, setPreviewPeriod] = useState<PreviewPeriod>('week')
  const [previewData, setPreviewData] = useState<LeaderboardPayload | null>(null)
  const [previewLoading, setPreviewLoading] = useState(true)
  const [previewError, setPreviewError] = useState<string | null>(null)
  // 期数：'' = 进行中的那一期；选了往期就是显式 key（快照永不清理，封存后的名次都在）。
  // Issue: '' = the running period; a past one is its explicit key (snapshots are kept).
  const [previewKey, setPreviewKey] = useState('')
  const [periodOptions, setPeriodOptions] = useState<AdminLeaderboardPeriod[]>([])

  useEffect(() => {
    let cancelled = false
    setPreviewKey('')
    setPeriodOptions([])
    adminApi
      .gamificationLeaderboardPeriods(previewPeriod)
      .then((res) => {
        if (!cancelled) setPeriodOptions(res.periods)
      })
      .catch(() => {
        // 下拉拉不到就只剩「本期」，榜单本身照常 / without the list only "current" remains
      })
    return () => {
      cancelled = true
    }
  }, [previewPeriod])

  useEffect(() => {
    let cancelled = false
    setPreviewLoading(true)
    setPreviewError(null)
    adminApi
      .gamificationLeaderboard(previewBoard, previewKey || previewPeriod)
      .then((res) => {
        if (!cancelled) setPreviewData(res)
      })
      .catch((err) => {
        if (!cancelled) {
          setPreviewError(err instanceof Error ? localizeApiError(err.message) : 'Load failed')
          setPreviewData(null)
        }
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [previewBoard, previewPeriod, previewKey])

  // ---- 某人的周 / 月榜历史 / one user's board history ----
  const [history, setHistory] = useState<AdminBoardHistory | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)

  // 连点两个人或点开又关掉时，只认最后一次 / only the latest open counts, and closing drops a pending one
  const historySeq = useRef(0)
  const openHistory = (userId: string) => {
    const mine = ++historySeq.current
    const latest = () => mine === historySeq.current
    setHistoryLoading(true)
    setHistoryError(null)
    setHistory(null)
    adminApi
      .gamificationBoardHistory(userId)
      .then((h) => { if (latest()) setHistory(h) })
      .catch((err) => { if (latest()) setHistoryError(err instanceof Error ? localizeApiError(err.message) : 'Load failed') })
      .finally(() => { if (latest()) setHistoryLoading(false) })
  }
  const closeHistory = () => {
    historySeq.current++
    setHistory(null)
    setHistoryError(null)
    setHistoryLoading(false)
  }

  return (
    <div className="glass p-5">
      <h3 className="font-display text-lg font-semibold text-neutral-100">
        {t('leaderboard.admin.preview')}
      </h3>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Select
          ariaLabel={t('leaderboard.admin.pickBoard')}
          value={previewBoard}
          options={PREVIEW_BOARDS.map((b) => ({ value: b, label: t(`leaderboard.boards.${b}`) }))}
          onChange={(v) => setPreviewBoard(v as LeaderboardBoard)}
        />
        <Select
          ariaLabel={t('leaderboard.admin.pickPeriod')}
          value={previewPeriod}
          options={PREVIEW_PERIODS.map((p) => ({ value: p, label: t(`leaderboard.periods.${p}`) }))}
          onChange={(v) => setPreviewPeriod(v as PreviewPeriod)}
        />
        <Select
          ariaLabel={t('leaderboard.admin.pickPeriodKey')}
          value={previewKey}
          options={[
            { value: '', label: t('leaderboard.admin.currentPeriod') },
            ...periodOptions
              .filter((p) => !p.current)
              .map((p) => ({ value: p.periodKey, label: `${periodLabel(p)} (${p.counts[previewBoard]})` })),
          ]}
          onChange={setPreviewKey}
        />
      </div>
      {previewData?.periodKey && (
        <p className="mt-2 text-xs text-neutral-500">{previewData.periodKey}</p>
      )}

      {previewError && <p className="mt-2 text-sm text-down">{previewError}</p>}

      {previewLoading ? (
        <div className="mt-4 space-y-2" aria-busy="true">
          <SkeletonLine width="100%" />
          <SkeletonLine width="100%" />
          <SkeletonLine width="100%" />
        </div>
      ) : previewData && previewData.rows.length > 0 ? (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="text-neutral-500">
                <th className="py-1.5 pr-4 font-medium">{t('leaderboard.colRank')}</th>
                <th className="py-1.5 pr-4 font-medium">{t('leaderboard.colTrader')}</th>
                <th className="py-1.5 pr-4 font-medium">{t('leaderboard.admin.colIdentity')}</th>
                <th className="py-1.5 pr-4 font-medium">{t('leaderboard.colAccount')}</th>
                <th className="py-1.5 pr-4 font-medium">{t(`leaderboard.colScore.${previewBoard}`)}</th>
                <th className="py-1.5 pr-4 font-medium">{t('leaderboard.colSample')}</th>
                <th className="py-1.5 font-medium">{t('leaderboard.admin.colHistory')}</th>
              </tr>
            </thead>
            <tbody>
              {previewData.rows.map((row) => (
                <tr key={row.rank} className="border-t border-white/5">
                  <td className="num py-1.5 pr-4 text-neutral-300">{row.rank}</td>
                  <td className="py-1.5 pr-4 text-neutral-200"><Copyable text={row.displayName} /></td>
                  {/* 管理端看真实身份（后端 reveal=True 下发）：昵称原文优先，没设昵称
                      就显示邮箱，两者都缺才回落展示名。
                      Admins see the real identity (backend sends it with reveal=True):
                      raw nickname first, email when no nickname is set, falling back to
                      the display name only if both are absent. */}
                  <td className="py-1.5 pr-4 font-mono text-xs text-neutral-400">
                    <span className="block truncate">{row.nickname || row.email || row.displayName}</span>
                    {row.nickname && row.email && (
                      <span className="block truncate text-neutral-500"><Copyable text={row.email} label={t('supportDesk.copy.email')} /></span>
                    )}
                  </td>
                  <td className="num py-1.5 pr-4 text-neutral-400">
                    {row.login}
                    {/* 实盘身份只是桥接自报、没经过券商组名或后台规则核实的账户，标出来供抽查。
                        Accounts whose real-account status is only self-reported by the
                        bridge (not verified by broker group / admin rule) get a tag. */}
                    {row.tradeModeSource === 'self' && (
                      <span
                        className="ml-1.5 rounded border border-warn/40 px-1 py-px text-xs font-medium text-warn"
                        title={t('leaderboard.admin.selfReportedHint')}
                      >
                        {t('leaderboard.admin.selfReported')}
                      </span>
                    )}
                  </td>
                  <td className="num py-1.5 pr-4 text-neutral-100">{fmtScorePct(row.score)}</td>
                  <td className="num py-1.5 pr-4 text-neutral-500">{row.sample}</td>
                  <td className="py-1.5">
                    {row.userId && (
                      <button
                        type="button"
                        className="text-prism-300 hover:text-prism-200"
                        onClick={() => openHistory(row.userId!)}
                      >
                        {t('leaderboard.admin.viewHistory')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        !previewError && <p className="mt-4 text-sm text-neutral-400">{t('leaderboard.empty')}</p>
      )}

      {(history || historyLoading || historyError) && (
        <div className="mt-5 rounded-lg border border-white/5 p-4">
          <div className="flex items-center justify-between gap-3">
            <h4 className="text-sm font-semibold text-neutral-100">
              {history
                ? t('leaderboard.admin.historyTitle', { name: history.displayName })
                : t('leaderboard.admin.colHistory')}
            </h4>
            <button type="button" className="text-xs text-neutral-400 hover:text-neutral-200" onClick={closeHistory}>
              {t('leaderboard.admin.closeHistory')}
            </button>
          </div>
          {history && (
            <p className="mt-1 font-mono text-xs text-neutral-500">
              <Copyable text={history.email} label={t('supportDesk.copy.email')} />
            </p>
          )}
          {historyError && <p className="mt-2 text-sm text-down">{historyError}</p>}
          {historyLoading ? (
            <div className="mt-3 space-y-2" aria-busy="true">
              <SkeletonLine width="100%" />
              <SkeletonLine width="100%" />
            </div>
          ) : history && history.entries.length > 0 ? (
            <div className="mt-3 max-h-96 overflow-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="text-neutral-500">
                    <th className="py-1.5 pr-4 font-medium">{t('leaderboard.admin.colPeriod')}</th>
                    <th className="py-1.5 pr-4 font-medium">{t('leaderboard.admin.colBoard')}</th>
                    <th className="py-1.5 pr-4 font-medium">{t('leaderboard.colAccount')}</th>
                    <th className="py-1.5 pr-4 font-medium">{t('leaderboard.colRank')}</th>
                    <th className="py-1.5 pr-4 font-medium">{t(`leaderboard.colScore.return_pct`)} / {t(`leaderboard.colScore.win_rate`)}</th>
                    <th className="py-1.5 font-medium">{t('leaderboard.colSample')}</th>
                  </tr>
                </thead>
                <tbody>
                  {history.entries.map((e) => (
                    <tr key={`${e.periodKey}:${e.board}:${e.login}`} className="border-t border-white/5">
                      <td className="num py-1.5 pr-4 text-neutral-300">
                        {e.periodKey}
                        <span className="ml-1.5 text-neutral-500">{t(`leaderboard.periods.${e.kind}`)}</span>
                      </td>
                      <td className="py-1.5 pr-4 text-neutral-300">{t(`leaderboard.boards.${e.board}`)}</td>
                      <td className="num py-1.5 pr-4 text-neutral-400">{e.login}</td>
                      <td className="num py-1.5 pr-4 text-neutral-100">
                        {e.rank}
                        <span className="text-neutral-500"> / {e.total}</span>
                      </td>
                      <td className="num py-1.5 pr-4 text-neutral-100">{fmtScorePct(e.score)}</td>
                      <td className="num py-1.5 text-neutral-500">{e.sample ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            history && <p className="mt-3 text-sm text-neutral-400">{t('leaderboard.admin.historyEmpty')}</p>
          )}
          <p className="mt-3 text-xs text-neutral-500">{t('leaderboard.admin.historyHint')}</p>
        </div>
      )}
    </div>
  )
})

const UserInspector = memo(function UserInspector() {
  const { t } = useTranslation()
  // ---- 用户检查器 / user inspector ----
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<AdminUser[]>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selected, setSelected] = useState<SelectedUser | null>(null)
  const [selectedLoading, setSelectedLoading] = useState(false)
  const [selectedError, setSelectedError] = useState<string | null>(null)

  const handleSearch = async (e: FormEvent) => {
    e.preventDefault()
    if (!query.trim()) return
    setSearching(true)
    setSearchError(null)
    try {
      const res = await adminApi.listUsers({ q: query.trim(), limit: 20 })
      setResults(res.users)
    } catch (err) {
      setSearchError(err instanceof Error ? localizeApiError(err.message) : 'Load failed')
    } finally {
      setSearching(false)
    }
  }

  // 连点两个人时，先点的那个晚到也不能盖掉后点的 / a slow earlier pick must not overwrite the latest one
  const selectSeq = useRef(0)
  const selectUser = async (id: string) => {
    const mine = ++selectSeq.current
    setSelectedId(id)
    setSelected(null)
    setSelectedError(null)
    setSelectedLoading(true)
    try {
      const next = await adminApi.gamificationUser(id)
      if (mine === selectSeq.current) setSelected(next)
    } catch (err) {
      if (mine === selectSeq.current) setSelectedError(err instanceof Error ? localizeApiError(err.message) : 'Load failed')
    } finally {
      if (mine === selectSeq.current) setSelectedLoading(false)
    }
  }

  return (
    <div className="glass p-5">
      <h3 className="font-display text-lg font-semibold text-neutral-100">{t('gamification.admin.inspect')}</h3>
      <form onSubmit={handleSearch} className="mt-3 flex flex-wrap items-center gap-3">
        <input
          className="input flex-1 sm:max-w-xs"
          placeholder={t('gamification.admin.searchUser')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="submit" className="btn-primary px-5 py-2 text-sm disabled:opacity-40" disabled={searching}>
          {searching ? t('common.loading') : t('admin.search')}
        </button>
      </form>
      {searchError && <p className="mt-2 text-sm text-down">{searchError}</p>}

      {results.length > 0 && (
        <ul className="mt-3 max-h-64 divide-y divide-white/5 overflow-y-auto rounded-lg border border-white/5">
          {results.map((u) => (
            <li key={u.id}>
              <button
                type="button"
                onClick={() => selectUser(u.id)}
                className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm transition hover:bg-white/[0.03] ${
                  selectedId === u.id ? 'bg-prism-600/[0.08] text-prism-200' : 'text-neutral-300'
                }`}
              >
                <span className="truncate font-mono text-xs">{u.email}</span>
                <span className="flex shrink-0 items-center gap-2">
                  <span className="tag bg-white/5 text-xs text-neutral-400">{u.role}</span>
                  <span className="tag bg-white/5 text-xs text-neutral-400">{u.plan}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {selectedLoading && (
        <div className="mt-4 space-y-3" aria-busy="true">
          <SkeletonLine width="60%" /><SkeletonLine width="90%" /><SkeletonLine width="80%" />
        </div>
      )}
      {selectedError && <p className="mt-3 text-sm text-down">{selectedError}</p>}

      {selected && !selectedLoading && (
        <div className="mt-4 space-y-4 border-t border-white/5 pt-4">
          <div className="flex flex-wrap items-center gap-3">
            <span className="truncate font-mono text-xs text-neutral-400">{selected.email}</span>
            <span className="tag bg-prism-600/20 text-xs text-prism-300">
              {t('gamification.levelLabel')} L{selected.level}
            </span>
            <span className="text-sm font-semibold text-neutral-100">
              {t(`gamification.titles.${selected.title}`)}
            </span>
          </div>

          {/* 五组条件完成态 / the five condition groups */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {selected.groups.map((group) => (
              <div key={group.group} className="rounded-lg bg-white/[0.02] p-3">
                <p className="text-xs font-semibold text-neutral-500">
                  {t(`gamification.groups.${group.group}`)}
                </p>
                <ul className="mt-2 space-y-1.5">
                  {group.tasks.map((task) => (
                    <CompactTask key={task.id} task={task} t={t} />
                  ))}
                </ul>
              </div>
            ))}
          </div>

          {/* 勋章墙缩略 / badge wall thumbnails */}
          <div>
            <p className="text-xs font-semibold text-neutral-500">
              {t('gamification.badgeWall')}
            </p>
            <div className="mt-2 grid grid-cols-6 gap-2 sm:grid-cols-8 md:grid-cols-10">
              {selected.badges.map((b) => (
                <div key={b.id} className="flex flex-col items-center gap-1" title={t(`gamification.badges.${b.id}.name`)}>
                  <BadgeIcon id={b.id} tier={b.tier} earned={b.earned} size={40} />
                </div>
              ))}
            </div>
          </div>

          {/* 综合胜率 + perLogin 构成表 / combined win rate + per-login table */}
          <div>
            <div className="flex items-center justify-between">
              <span className="text-xs text-neutral-500">{t('gamification.winRateCard.combined')}</span>
              <span className="num text-lg font-bold text-up">
                {selected.winRate.value != null ? fmtPct(selected.winRate.value) : '—'}
              </span>
            </div>
            {selected.winRate.perLogin.length > 0 && (
              <div className="mt-2 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="text-neutral-500">
                      <th className="py-1.5 pr-4 font-medium">{t('gamification.winRateCard.colLogin')}</th>
                      <th className="py-1.5 pr-4 font-medium">{t('gamification.winRateCard.colTrades')}</th>
                      <th className="py-1.5 pr-4 font-medium">{t('gamification.winRateCard.colWins')}</th>
                      <th className="py-1.5 pr-4 font-medium">{t('gamification.winRateCard.colWinRate')}</th>
                      <th className="py-1.5 font-medium">{t('gamification.winRateCard.colExcluded')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selected.winRate.perLogin.map((row) => (
                      <tr key={row.login} className="border-t border-white/5">
                        <td className="num py-1.5 pr-4 text-neutral-200"><Copyable text={row.login} label={t('supportDesk.copy.account')} /></td>
                        <td className="num py-1.5 pr-4 text-neutral-300">{row.trades}</td>
                        <td className="num py-1.5 pr-4 text-neutral-300">{row.wins}</td>
                        <td className="num py-1.5 pr-4 text-neutral-300">
                          {row.winRate != null ? fmtPct(row.winRate) : '—'}
                        </td>
                        <td className="num py-1.5 text-neutral-500">{row.excluded}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
})
