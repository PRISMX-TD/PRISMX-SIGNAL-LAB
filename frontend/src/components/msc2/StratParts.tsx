// 2.0 自定义策略页的小零件（样稿 03 页面样稿/自定义策略.html）：把规则说成人话、出场设置的一串短语、
// 加减号数字框、居中弹窗、时间的说法。卡片、编辑器、回测结果共用。
//
// Small parts of the 2.0 custom-strategy page: rules in plain words, the exit phrases, the −/+ number box,
// the centred dialog and time wording. Shared by the cards, the editor and the backtest results.
import { useEffect, useId, useState, type ReactNode } from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { StopLossMethod, StrategySessionFilter, TakeProfitMethod } from '../../api/types'
import { LOCALE_TAG, currentLang } from '../../i18n'
import Ic from '../dash2/Ic'
import GlassPop from '../pops/GlassPop'
import {
  intervalLabel, paramLabelKey, usageLabelKey,
  type ConditionLogic, type IndicatorSpec, type StrategyCondition, type UsageCatalog, type UsageSpec,
} from '../strategies/conditionTypes'

export const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')

// 条件在图上和列表里的颜色，按先后分（和样稿同一组）/ per-condition colours, by order (the sample's set)
export const COND_COLORS = ['#e7c36a', '#6fb1ff', '#d48cf0', '#7fd1c7', '#f0a07a', '#a8c97f']
export const condColor = (i: number) => COND_COLORS[i % COND_COLORS.length]

// 周期的说法：「5 分钟」「1 小时」；目录里没登记的回退到 5m 这种短写
// Interval wording ("5 min", "1 hour"); unknown codes fall back to the short form
export function ivName(t: TFunction, code: string): string {
  return t(`msc2.strat.iv.${code}`, { defaultValue: intervalLabel(code) })
}

export function findUsage(catalog: UsageCatalog | null, c: StrategyCondition): UsageSpec | undefined {
  return catalog?.indicators.find((i) => i.key === c.indicator)?.usages.find((u) => u.key === c.usage)
}
export function findIndicator(catalog: UsageCatalog | null, key: string): IndicatorSpec | undefined {
  return catalog?.indicators.find((i) => i.key === key)
}

// 参数的简写：均线类型这种选项在前，数字在后——「EMA 20」「12, 26, 9」
// Compact params: options first, then numbers — "EMA 20", "12, 26, 9"
function paramShort(c: StrategyCondition, usage?: UsageSpec): string {
  const names = usage ? Object.keys(usage.params) : Object.keys(c.params)
  const enums: string[] = [], nums: string[] = []
  for (const n of names) {
    const v = c.params[n] ?? usage?.params[n]?.default
    if (v == null || v === '') continue
    if (typeof v === 'string' && !/^-?\d+(\.\d+)?$/.test(v)) enums.push(v)
    else nums.push(String(v))
  }
  return [enums.join(' '), nums.join(', ')].filter(Boolean).join(' ')
}

// 一个条件的人话：「价格上穿均线 · EMA 20」/ one condition in words
// 样稿的说法是一句话：「价格上穿 EMA 20」「创 20 根新高」（msc2.strat.say.<用法>，用法自带指标前缀）；目录里有、文案里没有的新用法退回「名字 · 参数」。
// The sample says it as one phrase (msc2.strat.say.<usage>, usage carries the indicator prefix); a usage without a phrase falls back to "label · params".
export function sayCond(t: TFunction, c: StrategyCondition, usage?: UsageSpec): string {
  const p = paramShort(c, usage)
  const vals: Record<string, string | number> = {}
  for (const n of usage ? Object.keys(usage.params) : Object.keys(c.params)) vals[n] = c.params[n] ?? usage?.params[n]?.default ?? ''
  const fallback = `${t(usageLabelKey(c.usage), { defaultValue: c.usage })}${p ? ` · ${p}` : ''}`
  return t(`msc2.strat.say.${c.usage}`, { ...vals, defaultValue: fallback })
}

// 参数逐个写出名字：「周期长度 20 · 阈值 35」/ every param with its name
export function sayParams(t: TFunction, c: StrategyCondition, usage?: UsageSpec): string {
  const names = usage ? Object.keys(usage.params) : Object.keys(c.params)
  return names.map((n) => `${t(paramLabelKey(n), { defaultValue: n })} ${c.params[n] ?? usage?.params[n]?.default ?? ''}`).join(' · ')
}

// 做空时这一条换成什么。RSI 的阈值类用法后端会把阈值镜像成 100 − 阈值（conditions.py 的 mirror_level_flip），
// 这里照样写出来，否则「RSI 上穿 35」的反面会被说成「RSI 下穿 35」。
// What this condition becomes for shorts. The backend flips RSI level usages to 100 − level
// (conditions.py mirror_level_flip); said the same here, or "RSI crosses above 35" would mirror to "below 35".
export function mirrorOf(c: StrategyCondition, usage?: UsageSpec): StrategyCondition | null {
  if (!usage || !usage.mirror) return null
  const params = { ...c.params }
  if (c.indicator === 'rsi' && typeof params.level === 'number' && /level/.test(c.usage)) params.level = 100 - params.level
  return { indicator: c.indicator, usage: usage.mirror, params }
}

// 带方向的条件和只过滤的条件（ATR 波动没有方向）分开说。目录没到手时全当有方向。
// Directional vs gate conditions (ATR volatility has no direction); without the catalogue all count as directional.
export function splitConds(conds: StrategyCondition[], catalog: UsageCatalog | null) {
  const dir: StrategyCondition[] = [], gate: StrategyCondition[] = []
  for (const c of conds) (catalog && findUsage(catalog, c)?.mirror === null ? gate : dir).push(c)
  return { dir, gate }
}

// 整条规则的人话（买入那一面）：每个条件一段，React 节点，条件本身加重
// The whole rule in words (the buy side): one fragment per condition, the conditions emphasised
export function RuleText({ conds, logic, catalog, short = false }: { conds: StrategyCondition[]; logic: ConditionLogic; catalog: UsageCatalog | null; short?: boolean }) {
  const { t } = useTranslation()
  const { dir, gate } = splitConds(conds, catalog)
  const em = (c: StrategyCondition, k: number) => {
    const u = findUsage(catalog, c)
    const shown = short ? mirrorOf(c, u) ?? c : c
    return <em key={k}>{sayCond(t, shown, short ? findUsage(catalog, shown) ?? u : u)}</em>
  }
  if (!conds.length) return <>{t('msc2.strat.noConds')}</>
  const parts: ReactNode[] = []
  dir.forEach((c, i) => {
    if (i) parts.push(logic === 'OR' ? t('msc2.strat.joinOr') : t('msc2.strat.joinAnd'))
    parts.push(em(c, i))
  })
  gate.forEach((c, i) => {
    if (i || dir.length) parts.push(t('msc2.strat.joinGate'))
    parts.push(em(c, 100 + i))
  })
  if (short) return <>{parts}</>
  return <>{t('msc2.strat.ruleHead')}{parts}{dir.length ? t('msc2.strat.ruleTail') : t('msc2.strat.ruleTailGate')}</>
}

const hh = (h: number) => `${String(h).padStart(2, '0')}:00`
const trim = (v: number) => String(Math.round(v * 1e4) / 1e4)

// 止损 / 止盈的量：0.4%、2R、2 倍 ATR、150 点 / an SL / TP amount
export function amtOf(t: TFunction, m: StopLossMethod | TakeProfitMethod, v: number): string {
  if (m === 'percent') return `${trim(v)}%`
  if (m === 'rr') return `${trim(v)}R`
  if (m === 'atr') return t('msc2.strat.amtAtr', { v: trim(v) })
  return t('msc2.strat.amtSteps', { v: Math.round(v).toLocaleString('en-US') })
}

export interface ExitLike {
  stopLossMethod: StopLossMethod
  stopLossValue: number
  takeProfitMethod: TakeProfitMethod
  takeProfitValue: number
  oneTradeAtATime: boolean
  exitTimeoutBars: number | null
  dailySignalCap: number | null
  cooldownMinutes: number | null
  sessionFilter: StrategySessionFilter | null
}

// 出场和限制的一串短语：止损 0.4% · 止盈 2R · 一次一单 · 只在 15:00 – 04:00 发 …
// The exit / limit phrases: SL 0.4% · TP 2R · one at a time · only 15:00 – 04:00 …
export function exitPhrases(t: TFunction, x: ExitLike): string[] {
  const a = [t('msc2.strat.exSl', { v: amtOf(t, x.stopLossMethod, x.stopLossValue) }), t('msc2.strat.exTp', { v: amtOf(t, x.takeProfitMethod, x.takeProfitValue) })]
  if (x.oneTradeAtATime) a.push(t('msc2.strat.exOne'))
  if (x.exitTimeoutBars) a.push(t('msc2.strat.exTimeout', { n: x.exitTimeoutBars }))
  if (x.sessionFilter) a.push(t('msc2.strat.exSession', { from: hh(x.sessionFilter.startHour), to: hh(x.sessionFilter.endHour) }))
  if (x.dailySignalCap) a.push(t('msc2.strat.exCap', { n: x.dailySignalCap }))
  if (x.cooldownMinutes) a.push(t('msc2.strat.exCool', { n: x.cooldownMinutes }))
  return a
}

export function ExitLine({ x }: { x: ExitLike }) {
  const { t } = useTranslation()
  return <p className="dsh-cs-exit">{exitPhrases(t, x).map((s, i) => <span key={i}>{s}</span>)}</p>
}

// 时间的说法：今天 11:35 / 昨天 13:35 / 12月15日 18:45 / when: today / yesterday / a date, plus the clock
export function whenOf(t: TFunction, ms: number): string {
  if (!Number.isFinite(ms)) return '—'
  const d = new Date(ms), now = new Date()
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const hm = d.toTimeString().slice(0, 5)
  const diff = Math.round((day(now) - day(d)) / 86400000)
  if (diff === 0) return `${t('tr2.h.today')} ${hm}`
  if (diff === 1) return `${t('tr2.h.yesterday')} ${hm}`
  return `${new Intl.DateTimeFormat(LOCALE_TAG[currentLang()], { month: 'short', day: 'numeric' }).format(d)} ${hm}`
}

/* ───────── 加减号数字框 / −/+ number box ───────── */

// 编辑中的文本是本地状态，失焦或回车才解析、夹到范围里再交出去（与 NumberField / ConditionRow 的 NumParam
// 同一个道理：受控数字框按退格删不掉最后一位、按小数点被抹掉）。加减号一下走一个 step。
// The text being typed is local; it is parsed, clamped and handed up only on blur / Enter (same reason as
// NumberField and ConditionRow's NumParam). The − / + buttons move one step.
export function Stepper({ value, min, max, step = 1, isFloat = false, unit, label, onChange, disabled }: {
  value: number; min: number; max: number; step?: number; isFloat?: boolean; unit?: string; label: string
  onChange: (v: number) => void; disabled?: boolean
}) {
  const [text, setText] = useState(String(value))
  useEffect(() => { setText(String(value)) }, [value])
  const clamp = (v: number) => Math.min(max, Math.max(min, v))
  const round = (v: number) => (isFloat ? Math.round(v * 1000) / 1000 : Math.round(v))
  const commit = () => {
    const n = isFloat ? parseFloat(text) : parseInt(text, 10)
    const next = Number.isFinite(n) ? clamp(round(n)) : value
    setText(String(next))
    if (next !== value) onChange(next)
  }
  const bump = (d: number) => { const next = clamp(round(value + d * step)); if (next !== value) onChange(next) }
  return (
    <span className={cls('dsh-cs-num', disabled && 'dsh-off')}>
      <button type="button" onClick={() => bump(-1)} disabled={disabled || value <= min} aria-label={`${label} −`}>−</button>
      <span>
        <input
          type="text"
          inputMode={isFloat ? 'decimal' : 'numeric'}
          value={text}
          aria-label={label}
          disabled={disabled}
          onChange={(e) => setText(e.target.value.replace(isFloat ? /[^0-9.-]/g : /[^0-9-]/g, ''))}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
          size={Math.max(2, text.length)}
        />
        {unit && <i>{unit}</i>}
      </span>
      <button type="button" onClick={() => bump(1)} disabled={disabled || value >= max} aria-label={`${label} +`}>+</button>
    </span>
  )
}

// 一行：左边名字和一句说明，右边加减号框 / one row: name and hint on the left, the stepper on the right
export function NumRow({ label, sub, ...p }: Parameters<typeof Stepper>[0] & { sub?: ReactNode }) {
  return (
    <div className="dsh-cs-nr">
      <label>{label}{sub != null && sub !== '' && <small>{sub}</small>}</label>
      <Stepper label={label} {...p} />
    </div>
  )
}

/* ───────── 居中弹窗 / centred dialog ───────── */

// 弹窗 = 样稿 sg-dlg 的 LQ.pop（见 pops/GlassPop）：从按下的那颗钮里长出来、停在正中，玻璃从清变厚
// the dialog is the sample sg-dlg LQ.pop (pops/GlassPop): grows out of the pressed button, settles centred
export function StratDialog({ title, sub, onClose, wide, width, children }: { title: string; sub?: ReactNode; onClose: () => void; wide?: boolean; width?: number; children: ReactNode }) {
  const { t } = useTranslation()
  const id = useId()
  const [from] = useState<HTMLElement | null>(() => {
    const el = typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null)
    return el && el !== document.body ? el : null
  })
  return (
    <GlassPop open onClose={onClose} from={from} labelledBy={id} width={width ?? (wide ? 880 : 640)} radius={30} className={cls('dsh-cs-dlg', wide && 'dsh-wide', width != null && width < 640 && 'dsh-narrow')}>
      <header>
        <div>
          <h2 id={id}>{title}</h2>
          {sub && <p>{sub}</p>}
        </div>
        <button className="dsh-cs-x" type="button" onClick={onClose} aria-label={t('common.close')}><Ic n="x" /></button>
      </header>
      {children}
    </GlassPop>
  )
}

export const PLUS = <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
export const TRASH = <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l.8 12.5h9.4L17.5 7M10.2 10.5v5.5M13.8 10.5v5.5" /></svg>
