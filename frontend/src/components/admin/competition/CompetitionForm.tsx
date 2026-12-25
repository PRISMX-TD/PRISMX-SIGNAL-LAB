// 比赛的创建 / 编辑表单。草稿、保存中、报错都在这里，打字只重渲染表单，不带动参赛名单与榜单。
// 哪些字段在开赛后锁定、patch 里不能出现哪些键，见 CompetitionsPanel 文件头。
// The competition create / edit form. It owns the draft, saving and error state, so typing re-renders
// only the form, not the participant table or board. Locking and patch rules: see CompetitionsPanel's header.
import { memo, useLayoutEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { adminApi } from '../../../api/client'
import { localizeApiError } from '../../../api/utils'
import type {
  CompetitionAdminRow,
  CompetitionEnrollment,
  CompetitionMetric,
  CompetitionPatch,
  CompetitionTrack,
  GamificationSettings,
} from '../../../api/types'
import Select from '../../ui/Select'
import Switch from '../../ui/Switch'
import { DESC_MAX, baselineRange, gateValue, localInputToIso, type BaselineRange, type FormDraft } from './formDraft'
import { formPromoIssues, openAccountUrlValue } from './promoLogic'

const TRACKS: CompetitionTrack[] = ['real', 'demo']
const METRICS: CompetitionMetric[] = ['return_pct', 'win_rate']
const ENROLLMENTS: CompetitionEnrollment[] = ['signup', 'auto']

// 上层要把表单换成另一份内容时给一个新对象；keepError 用于推进状态后回填，不动已有报错。
// A new object replaces the form's content; keepError is for the refill after a status change.
export interface FormSeed {
  draft: FormDraft
  keepError?: boolean
}

export default memo(function CompetitionForm({
  seed,
  mode,
  editingComp,
  gSettings,
  onCreated,
  onUpdated,
  onCancel,
}: {
  seed: FormSeed
  mode: 'create' | 'edit'
  editingComp: CompetitionAdminRow | null
  gSettings: GamificationSettings | null
  onCreated: (comp: CompetitionAdminRow) => void
  onUpdated: (comp: CompetitionAdminRow) => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  const [form, setForm] = useState<FormDraft>(seed.draft)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  // 绘制前换好内容，不闪一帧旧草稿 / swapped before paint so the old draft never flashes
  useLayoutEffect(() => {
    setForm(seed.draft)
    if (!seed.keepError) setFormError(null)
  }, [seed])

  // draft 之外锁定 metric/enrollment/startsAt/endsAt，只读展示原值。
  // Locked outside draft: these render read-only rather than as live controls.
  const fieldsLocked = mode === 'edit' && editingComp != null && editingComp.status !== 'draft'
  // 锁定时 form.track / form.enrollment 就是这场比赛的原值，校验口径不变。
  // When locked, form.track / enrollment hold the competition's own values.
  const publicIssues = formPromoIssues(form)

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (!form.name.trim()) return
    if (baselineRange(form.minBaselineUsd, form.maxBaselineUsd).kind === 'invalid') {
      setFormError(t('competition.admin.fields.rangeInvalid'))
      return
    }
    if (publicIssues.length > 0) {
      setFormError(publicIssues.map((i) => t(`admin.competitionPromo.issue.${i}`)).join('；'))
      return
    }
    setSaving(true)
    setFormError(null)
    try {
      if (mode === 'create') {
        const startsIso = localInputToIso(form.startsAt)
        const endsIso = localInputToIso(form.endsAt)
        if (!startsIso || !endsIso) {
          setFormError(t('common.error'))
          return
        }
        const created = await adminApi.createCompetition({
          name: form.name.trim(),
          description: form.description.trim() || null,
          metric: form.metric,
          enrollment: form.enrollment,
          regOpensAt: form.enrollment === 'signup' ? localInputToIso(form.regOpensAt) : null,
          regClosesAt: form.enrollment === 'signup' ? localInputToIso(form.regClosesAt) : null,
          startsAt: startsIso,
          endsAt: endsIso,
          prizeNote: form.prizeNote.trim() || null,
          track: form.track,
          minBaselineUsd: gateValue(form.minBaselineUsd),
          maxBaselineUsd: gateValue(form.maxBaselineUsd),
          minTrades: gateValue(form.minTrades),
          publicView: form.publicView,
          openAccountUrl: openAccountUrlValue(form.openAccountUrl),
        })
        onCreated(created)
      } else if (editingComp) {
        let patch: CompetitionPatch
        if (editingComp.status === 'draft') {
          const startsIso = localInputToIso(form.startsAt)
          const endsIso = localInputToIso(form.endsAt)
          if (!startsIso || !endsIso) {
            setFormError(t('common.error'))
            return
          }
          patch = {
            name: form.name.trim(),
            description: form.description.trim() || null,
            metric: form.metric,
            enrollment: form.enrollment,
            regOpensAt: form.enrollment === 'signup' ? localInputToIso(form.regOpensAt) : null,
            regClosesAt: form.enrollment === 'signup' ? localInputToIso(form.regClosesAt) : null,
            startsAt: startsIso,
            endsAt: endsIso,
            prizeNote: form.prizeNote.trim() || null,
            track: form.track,
            minBaselineUsd: gateValue(form.minBaselineUsd),
            maxBaselineUsd: gateValue(form.maxBaselineUsd),
            minTrades: gateValue(form.minTrades),
            publicView: form.publicView,
            openAccountUrl: openAccountUrlValue(form.openAccountUrl),
          }
        } else {
          // 非 draft：patch 对象里绝不出现 metric/enrollment/startsAt/endsAt 的
          // 键，哪怕值没变——后端按键存在与否判 400，见文件头注释。publicView /
          // openAccountUrl 在白名单里，照常带上。
          // Non-draft: the patch object never carries the
          // metric/enrollment/startsAt/endsAt keys at all, even unchanged —
          // the backend 400s on key presence, see the file header. publicView /
          // openAccountUrl are allow-listed and always sent.
          patch = {
            name: form.name.trim(),
            description: form.description.trim() || null,
            prizeNote: form.prizeNote.trim() || null,
            publicView: form.publicView,
            openAccountUrl: openAccountUrlValue(form.openAccountUrl),
            ...(editingComp.enrollment === 'signup'
              ? {
                  regOpensAt: localInputToIso(form.regOpensAt),
                  regClosesAt: localInputToIso(form.regClosesAt),
                }
              : {}),
          }
        }
        const updated = await adminApi.updateCompetition(editingComp.id, patch)
        onUpdated(updated)
      }
    } catch (err) {
      setFormError(err instanceof Error ? localizeApiError(err.message) : t('admin.saveError'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="glass p-5">
      <h3 className="font-display text-lg font-semibold text-neutral-100">
        {mode === 'create' ? t('competition.admin.create') : t('competition.admin.edit')}
      </h3>
      {fieldsLocked && <p className="mt-1 text-xs text-neutral-500">{t('competition.admin.lockedHint')}</p>}
      <form onSubmit={handleSubmit} className="mt-3 space-y-4">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <label className="label">{t('competition.admin.fields.name')}</label>
            <input
              className="input"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              maxLength={200}
              required
            />
          </div>
          <div>
            <label className="label">{t('competition.admin.fields.prizeNote')}</label>
            <input
              className="input"
              value={form.prizeNote}
              onChange={(e) => setForm({ ...form, prizeNote: e.target.value })}
              maxLength={500}
            />
          </div>
        </div>

        <div>
          <label className="label">{t('competition.admin.fields.description')}</label>
          {/* 上限原来是 2000：完整赛规一粘贴，超出部分被浏览器静默丢掉，前台弹窗看着像
              「被截断」。后端这一列是 Text，不限长；这里放宽到 DESC_MAX 并显示字数，
              贴满了一眼能看出来。rounded-card 盖掉 .input 的胶囊圆角——多行文本框用
              胶囊形，四角会被切掉一大块。
              The cap used to be 2000: pasting full rules silently dropped the overflow,
              which read as a "truncated" dialog on the page. The column is Text (no
              length limit); widen to DESC_MAX and show a counter so a full box is
              obvious. rounded-card overrides .input's pill radius, which clips the
              corners of a multi-line box. */}
          <textarea
            className="input min-h-[160px] w-full resize-y rounded-card"
            value={form.description}
            onChange={(e) => setForm({ ...form, description: e.target.value })}
            maxLength={DESC_MAX}
          />
          <p className={`mt-1 text-right text-xs num ${form.description.length >= DESC_MAX ? 'text-red-400' : 'text-neutral-500'}`}>
            {form.description.length} / {DESC_MAX}
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <label className="label">{t('competition.admin.fields.metric')}</label>
            {fieldsLocked ? (
              <p className="input flex items-center text-neutral-400">{t(`leaderboard.boards.${form.metric}`)}</p>
            ) : (
              <Select
                value={form.metric}
                onChange={(v) => setForm({ ...form, metric: v as CompetitionMetric })}
                options={METRICS.map((m) => ({ value: m, label: t(`leaderboard.boards.${m}`) }))}
              />
            )}
          </div>
          <div>
            <label className="label">{t('competition.admin.fields.enrollment')}</label>
            {fieldsLocked ? (
              <p className="input flex items-center text-neutral-400">
                {t(`competition.enrollment.${form.enrollment}`)}
              </p>
            ) : (
              <Select
                value={form.enrollment}
                onChange={(v) => setForm({ ...form, enrollment: v as CompetitionEnrollment })}
                options={ENROLLMENTS.map((en) => ({ value: en, label: t(`competition.enrollment.${en}`) }))}
              />
            )}
          </div>
        </div>

        {/* 赛道与本场门槛：与 metric/enrollment 同属"开赛后不可改"的一组，
            锁定时同样只读展示原值，不塞进 patch（见文件头注释）。
            Track and this competition's gates belong to the same "frozen after
            draft" group as metric/enrollment: when locked they render read-only
            and never enter the patch (see the file header). */}
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
          <div>
            <label className="label">{t('competition.admin.fields.track')}</label>
            {fieldsLocked ? (
              <p className="input flex items-center text-neutral-400">
                {t(`competition.track.${form.track}`)}
              </p>
            ) : (
              <Select
                value={form.track}
                onChange={(v) => setForm({ ...form, track: v as CompetitionTrack })}
                options={TRACKS.map((tr) => ({ value: tr, label: t(`competition.track.${tr}`) }))}
              />
            )}
          </div>
          <div>
            <label className="label">{t('competition.admin.fields.minBaselineUsd')}</label>
            <input
              type="number"
              min="0"
              step="any"
              className="input disabled:opacity-50"
              placeholder={t('competition.admin.fields.gateFollowGlobal')}
              value={form.minBaselineUsd}
              onChange={(e) => setForm({ ...form, minBaselineUsd: e.target.value })}
              disabled={fieldsLocked}
            />
          </div>
          <div>
            <label className="label">{t('competition.admin.fields.maxBaselineUsd')}</label>
            <input
              type="number"
              min="0"
              step="any"
              className="input disabled:opacity-50"
              placeholder={t('competition.admin.fields.gateNoCeiling')}
              value={form.maxBaselineUsd}
              onChange={(e) => setForm({ ...form, maxBaselineUsd: e.target.value })}
              disabled={fieldsLocked}
            />
          </div>
          <div>
            <label className="label">{t('competition.admin.fields.minTrades')}</label>
            <input
              type="number"
              min="1"
              step="1"
              className="input disabled:opacity-50"
              placeholder={t('competition.admin.fields.gateFollowGlobal')}
              value={form.minTrades}
              onChange={(e) => setForm({ ...form, minTrades: e.target.value })}
              disabled={fieldsLocked}
            />
          </div>
          <BaselineRangeLine range={baselineRange(form.minBaselineUsd, form.maxBaselineUsd)} />
          <p className="text-xs text-neutral-500 md:col-span-2 xl:col-span-4">
            {t('competition.admin.fields.gateHint')}
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <label className="label">{t('competition.admin.fields.startsAt')}</label>
            <input
              type="datetime-local"
              className="input disabled:opacity-50"
              value={form.startsAt}
              onChange={(e) => setForm({ ...form, startsAt: e.target.value })}
              disabled={fieldsLocked}
              required={!fieldsLocked}
            />
          </div>
          <div>
            <label className="label">{t('competition.admin.fields.endsAt')}</label>
            <input
              type="datetime-local"
              className="input disabled:opacity-50"
              value={form.endsAt}
              onChange={(e) => setForm({ ...form, endsAt: e.target.value })}
              disabled={fieldsLocked}
              required={!fieldsLocked}
            />
          </div>
        </div>

        {form.enrollment === 'signup' && (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div>
              <label className="label">{t('competition.admin.fields.regOpensAt')}</label>
              <input
                type="datetime-local"
                className="input"
                value={form.regOpensAt}
                onChange={(e) => setForm({ ...form, regOpensAt: e.target.value })}
                required
              />
            </div>
            <div>
              <label className="label">{t('competition.admin.fields.regClosesAt')}</label>
              <input
                type="datetime-local"
                className="input"
                value={form.regClosesAt}
                onChange={(e) => setForm({ ...form, regClosesAt: e.target.value })}
                required
              />
            </div>
          </div>
        )}

        {/* 公开推广（§1.7）：开关 + 开户链接，随「保存」提交；开赛后仍可改。
            总开关没开时提示一句——否则管理员开了这里却看到 404，只会以为坏了。
            Public promotion (§1.7): saved with the form, editable after draft. The
            global-switch hint saves an admin from reading a 404 as a bug. */}
        <fieldset className="space-y-3 rounded-card border border-white/10 p-4">
          <legend className="px-1 text-sm font-semibold text-neutral-200">{t('admin.competitionPromo.title')}</legend>
          {gSettings && !gSettings.competitionsPublicEnabled && (
            <p className="text-xs text-warn">{t('admin.competitionPromo.globalOff')}</p>
          )}
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm text-neutral-200">{t('admin.competitionPromo.publicView')}</p>
              <p className="mt-0.5 text-xs leading-relaxed text-neutral-500">{t('admin.competitionPromo.publicViewHint')}</p>
            </div>
            <Switch
              checked={form.publicView}
              onChange={(v) => setForm({ ...form, publicView: v })}
              aria-label={t('admin.competitionPromo.publicView')}
            />
          </div>
          <div>
            <label className="label">{t('admin.competitionPromo.openAccountUrl')}</label>
            <input
              className="input"
              inputMode="url"
              placeholder="https://"
              value={form.openAccountUrl}
              maxLength={500}
              onChange={(e) => setForm({ ...form, openAccountUrl: e.target.value })}
            />
            <p className="mt-1 text-xs text-neutral-500">{t('admin.competitionPromo.openAccountUrlHint')}</p>
          </div>
          {publicIssues.length > 0 && (
            <ul className="space-y-0.5 text-xs text-red-400">
              {publicIssues.map((i) => (
                <li key={i}>{t(`admin.competitionPromo.issue.${i}`)}</li>
              ))}
            </ul>
          )}
          {fieldsLocked && <p className="text-xs text-neutral-500">{t('admin.competitionPromo.editableHint')}</p>}
        </fieldset>

        {formError && <p className="text-sm text-down">{formError}</p>}

        <div className="flex items-center gap-2">
          <button
            type="submit"
            className="btn-primary px-5 py-2 text-sm disabled:opacity-40"
            disabled={saving || !form.name.trim()}
          >
            {saving ? t('common.loading') : t('common.save')}
          </button>
          {mode === 'edit' && (
            <button type="button" className="btn-ghost px-4 py-2 text-sm" onClick={onCancel}>
              {t('common.cancel')}
            </button>
          )}
        </div>
      </form>
    </div>
  )
})

function BaselineRangeLine({ range }: { range: BaselineRange }) {
  const { t } = useTranslation()
  if (range.kind === 'none') return null
  const text =
    range.kind === 'invalid' ? t('competition.admin.fields.rangeInvalid')
      : range.kind === 'exact' ? t('competition.admin.fields.rangeExact', { usd: range.usd })
        : range.kind === 'between' ? t('competition.admin.fields.rangeBetween', { min: range.min, max: range.max })
          : t('competition.admin.fields.rangeMaxOnly', { max: range.max })
  return (
    <p className={`text-xs font-medium md:col-span-2 xl:col-span-4 ${range.kind === 'invalid' ? 'text-red-400' : 'text-prism-300'}`}>
      {text}
    </p>
  )
}
