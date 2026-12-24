// 交易报告里改本月目标的编辑框：指标 + 目标值，外加可选的目标人格。文案全在 i18n 的 persona.* 下。
//
// The monthly-goal editor of the trading report: metric + target rows plus an optional target persona.
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { personaApi } from '../../api/client'
import type { PersonaFeatures, PersonaGoal, PersonaGoalKey } from '../../api/personaTypes'
import { localizeApiError } from '../../api/utils'
import type { T } from './fmt'
import { PERSONA_CODES } from './personaMeta'

// ---------------------------------------------------------------- 本月目标 / monthly goals
const GOAL_KEYS: PersonaGoalKey[] = ['unprotected', 'heldLoser', 'revenge', 'movedStop', 'winRate', 'payoff', 'score', 'maxDrawdown', 'trades']
const COUNT_GOALS = new Set<PersonaGoalKey>(['unprotected', 'heldLoser', 'revenge', 'movedStop', 'trades'])

// 四个标签类目标直接用标签自己的名字，和「每笔单的标签」那一块叫法一致。
// The four tag goals reuse the tag names, so they read the same as the tagged-trades panel.
const TAG_GOALS = new Set<PersonaGoalKey>(['unprotected', 'heldLoser', 'revenge', 'movedStop'])
const goalName = (t: T, key: PersonaGoalKey) => (TAG_GOALS.has(key) ? t(`persona.tags.${key}.name`) : t(`persona.goal.metric.${key}`))

// 输入框里的数：胜率按百分数填。/ What the input holds: win rate is typed as a percentage.
const toInput = (key: PersonaGoalKey, v: number) => (key === 'winRate' ? String(Math.round(v * 100)) : String(v))
const fromInput = (key: PersonaGoalKey, raw: string) => {
  const n = Number(raw)
  if (!Number.isFinite(n)) return null
  return key === 'winRate' ? n / 100 : n
}
const DEFAULT_TARGET: Record<PersonaGoalKey, number> = {
  unprotected: 0, heldLoser: 2, revenge: 0, movedStop: 0, winRate: 0.5, payoff: 1.5, score: 60, maxDrawdown: 200, trades: 60,
}

interface Draft { key: PersonaGoalKey; raw: string }

export function GoalEditor({ goal, features, onDone, onCancel }: {
  goal: PersonaGoal | null; features: PersonaFeatures; onDone: () => void; onCancel: () => void
}) {
  const { t } = useTranslation()
  const menu = features.goalMenu
  const [rows, setRows] = useState<Draft[]>(() => (goal?.goals ?? []).map((g) => ({ key: g.key, raw: toInput(g.key, g.target) })))
  const [code, setCode] = useState<string>(goal?.target?.code ?? '')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  if (!menu) return null
  const free = GOAL_KEYS.filter((k) => !rows.some((r) => r.key === k))
  const add = () => { if (free.length && rows.length < features.goalsMax) setRows((r) => [...r, { key: free[0], raw: toInput(free[0], DEFAULT_TARGET[free[0]]) }]) }
  const save = async () => {
    const goals: { key: string; target: number }[] = []
    for (const r of rows) {
      const v = fromInput(r.key, r.raw)
      const m = menu[r.key]
      if (v == null || !m || v < m.min || v > m.max) { setErr(t('persona.goal.invalid', { name: goalName(t, r.key) })); return }
      goals.push({ key: r.key, target: v })
    }
    setBusy(true)
    setErr(null)
    try {
      await personaApi.setGoal(goals, code || null)
      onDone()
    } catch (e) {
      setErr(e instanceof Error ? localizeApiError(e.message) : t('common.error'))
      setBusy(false)
    }
  }
  return (
    <div className="pr-goal-edit">
      {rows.map((r, i) => (
        <div key={r.key} className="pr-goal-line">
          <select className="input" value={r.key} aria-label={t('persona.goal.pick')}
            onChange={(e) => { const k = e.target.value as PersonaGoalKey; setRows((x) => x.map((y, j) => (j === i ? { key: k, raw: toInput(k, DEFAULT_TARGET[k]) } : y))) }}>
            {[r.key, ...free].map((k) => <option key={k} value={k}>{goalName(t, k)}</option>)}
          </select>
          <span className="pr-goal-dir">{t(`persona.goal.dir.${menu[r.key]?.dir ?? 'le'}`)}</span>
          <input className="input num" inputMode="decimal" value={r.raw} aria-label={goalName(t, r.key)}
            onChange={(e) => setRows((x) => x.map((y, j) => (j === i ? { ...y, raw: e.target.value.replace(/[^0-9.]/g, '') } : y)))} />
          <span className="pr-goal-unit">{r.key === 'winRate' ? '%' : r.key === 'maxDrawdown' ? '$' : COUNT_GOALS.has(r.key) ? t('persona.goal.unitCount') : ''}</span>
          <button type="button" className="pr-goal-x" onClick={() => setRows((x) => x.filter((_, j) => j !== i))} aria-label={t('persona.goal.remove')}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
          </button>
        </div>
      ))}
      {rows.length < features.goalsMax && free.length > 0 && (
        <button type="button" className="pr-link" onClick={add}>{t('persona.goal.add', { n: features.goalsMax })}</button>
      )}
      <label className="pr-goal-target">
        <span>{t('persona.goal.target')}</span>
        <select className="input" value={code} onChange={(e) => setCode(e.target.value)}>
          <option value="">{t('persona.goal.targetNone')}</option>
          {PERSONA_CODES.map((c) => <option key={c} value={c}>{c} · {t(`persona.types.${c}.title`)}</option>)}
        </select>
      </label>
      {err && <p className="pr-err" role="alert">{err}</p>}
      <div className="pr-goal-actions">
        <button type="button" className="btn-primary pr-btn" onClick={() => void save()} disabled={busy}>{t('persona.goal.save')}</button>
        <button type="button" className="btn-ghost pr-btn" onClick={onCancel} disabled={busy}>{t('persona.goal.cancel')}</button>
      </div>
      <p className="pr-small">{t('persona.goal.editNote')}</p>
    </div>
  )
}
