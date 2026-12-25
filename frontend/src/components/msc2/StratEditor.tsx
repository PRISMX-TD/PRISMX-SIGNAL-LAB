// 2.0 策略编辑器（样稿 自定义策略.html 的 .sg-ed）：顶上返回、名字、取消 / 保存；下面四步的步骤条（每步带一句
// 现在的设置）；左栏是这一步要填的东西，右栏一直摆着证据——前三步是这个品种和周期真实的 K 线、条件用到的
// 指标线和能用多少天历史，第四步换成回测结果。
// 规则照旧（见 pages/StrategiesPage.tsx 原来的 StrategyEditor）：新建时一步步走、保存按钮只在最后一步出现；
// 编辑已有的四步全开、每一步都能存；条件删空不让往后走；品种 / 周期改动同时写进 rules。
// 样稿右栏的「触发带」和「过去会发多少次」靠前端引擎当场算，产品没有这台引擎，这里不画，触发点要跑完回测才看得到。
//
// 2.0 strategy editor: back, name, cancel / save on top; a four-step bar (each step shows its current setting);
// the step's fields on the left and the evidence always on the right — real candles of the symbol / interval with
// the condition indicators and available history for steps 1–3, the backtest results for step 4.
// Same rules as the old StrategyEditor: new drafts walk the steps and only the last step saves; existing ones open
// every step and save from any; an empty condition list blocks progress; symbol / interval also go into `rules`.
// The sample's trigger strips and "how often it would fire" come from a client engine the product doesn't have,
// so they're left out; trigger points appear once a backtest has run.
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { chartApi, strategyApi } from '../../api/client'
import type { Candle, StrategyBacktestResult, StrategyCoverage, StrategyTemplateKey, UserStrategy } from '../../api/types'
import { displaySymbol, localizeApiError } from '../../api/utils'
import Switch from '../lq/LqSwitch'
import LqSlider from '../lq/LqSlider'
import SymbolLogo from '../charts/pro/SymbolLogo'
import Ic from '../dash2/Ic'
import { PopPanel, usePop } from '../dash2/Pop'
import { BacktestChart } from '../strategies/BacktestPanel'
import { deriveOverlays } from '../strategies/conditionOverlays'
import {
  clampParam, defaultParams, indicatorLabelKey, paramLabelKey, usageLabelKey,
  type ConditionPayload, type StrategyCondition, type UsageCatalog, type UsageParamSpec,
} from '../strategies/conditionTypes'
import { BtResults, BtSettings, useBacktest } from './StratBacktest'
import { useMediaQuery } from '../../utils/hooks/useMediaQuery'
import {
  ExitLine, NumRow, PLUS, amtOf, RuleText, StratDialog, cls, condColor, findIndicator, findUsage, ivName, mirrorOf, sayCond, sayParams, splitConds,
  type ExitLike,
} from './StratParts'

export interface StratDraft extends ExitLike {
  id?: string
  template: StrategyTemplateKey | null
  name: string
  rules: ConditionPayload
  legacyRules?: boolean
  symbol: string
  interval: string
}

const HOURS = Array.from({ length: 24 }, (_, h) => h)
const hh = (h: number) => `${String(h).padStart(2, '0')}:00`
const DEFAULT_SESSION = { startHour: 15, endHour: 4 }

/* ───────── 交易时段的小时选择 / session hour picker ───────── */

// 以前是浏览器原生下拉，展开后是系统样式；换成 2.0 的玻璃小菜单（dash2/Pop），从按钮里长出来，点外面 / Esc / 返回键关
// Used to be a native <select> whose open list is system-styled; now the 2.0 glass pop (dash2/Pop) that grows out of
// the button and closes on outside click / Escape / back
function HourPick({ label, value, exclude, align, onPick }: { label: string; value: number; exclude: number; align: 'left' | 'right'; onPick: (h: number) => void }) {
  const pop = usePop()
  return (
    <div className="dsh-cs-hrf">
      <span>{label}</span>
      <button ref={pop.btn} type="button" className="dsh-cs-hrb num" aria-haspopup="dialog" aria-expanded={pop.open} aria-label={`${label} ${hh(value)}`}
        onClick={() => pop.setOpen((o) => !o)}>
        {hh(value)}<Ic n="chevd" />
      </button>
      <PopPanel open={pop.open} panel={pop.panel} align={align} label={label} className="dsh-cs-hrp">
        <div role="radiogroup" aria-label={label}>
          {HOURS.filter((h) => h !== exclude).map((h) => (
            <button key={h} type="button" role="radio" aria-checked={h === value} className="dsh-pop-row num" onClick={() => { onPick(h); pop.close() }}>{hh(h)}</button>
          ))}
        </div>
      </PopPanel>
    </div>
  )
}

/* ───────── 右栏：真实 K 线和条件用到的指标 / right column: real candles with the condition indicators ───────── */

function Evidence({ symbol, interval, conds, coverage, onRun }: { symbol: string; interval: string; conds: StrategyCondition[]; coverage: StrategyCoverage | null; onRun: (() => void) | null }) {
  const { t } = useTranslation()
  const [bars, setBars] = useState<Candle[] | null>(null)
  useEffect(() => {
    let alive = true
    setBars(null)
    chartApi.history(symbol, interval, 300).then((r) => { if (alive) setBars(r.bars ?? []) }).catch(() => { if (alive) setBars([]) })
    return () => { alive = false }
  }, [symbol, interval])
  const ovs = useMemo(() => deriveOverlays(conds), [conds])
  const colorOf = useCallback((id: string) => condColor(Math.max(0, ovs.findIndex((o) => o.id === id))), [ovs])
  // 跟着窗口变：手机横竖屏一转就换高度（以前只在打开时量一次）/ follows the viewport, so rotating a phone re-sizes it (used to be measured once)
  const h = useMediaQuery('(max-width: 760px)') ? 224 : 340
  return (
    <section className="dsh-tile dsh-cs-ev" aria-label={t('msc2.strat.evAria')}>
      <header>
        <div className="dsh-cs-ev-h">
          <SymbolLogo symbol={symbol} size={40} />
          <div>
            <h2>{displaySymbol(symbol)}<small>{ivName(t, interval)}</small></h2>
            <p className="num">{coverage ? t('msc2.strat.evCover', { d: Math.floor(coverage.spanDays), n: coverage.bars.toLocaleString('en-US') }) : '\u00a0'}</p>
          </div>
        </div>
      </header>
      {ovs.length > 0 && <p className="dsh-cs-leg">{ovs.map((o) => <span key={o.id}><i className="dsh-cs-dot" style={{ background: colorOf(o.id) }} />{o.label}</span>)}</p>}
      <div className="dsh-cs-kl">
        {bars == null ? <span className="dsh-cs-klsk" /> : bars.length === 0 ? <p className="dsh-cs-hint">{t('msc2.strat.evNoBars')}</p> : (
          <BacktestChart bars={bars} trades={[]} openPositions={[]} overlays={ovs} colorOf={colorOf} baseHeight={h} />
        )}
      </div>
      <p className="dsh-cs-fire">
        {t('msc2.strat.evNote')}
        {onRun && <button className="dsh-link" type="button" onClick={onRun}>{t('msc2.strat.evGo')}<Ic n="right" /></button>}
      </p>
    </section>
  )
}

/* ───────── 条件 / conditions ───────── */

function ParamRow({ name, spec, value, onChange }: { name: string; spec: UsageParamSpec; value: string | number | undefined; onChange: (v: string | number) => void }) {
  const { t } = useTranslation()
  const label = t(paramLabelKey(name), { defaultValue: name })
  if (spec.kind === 'enum') {
    return (
      <div className="dsh-cs-nr">
        <label>{label}</label>
        <div className="dsh-sgm dsh-sm" role="group" aria-label={label}>
          {(spec.options ?? []).map((o) => <button key={o} type="button" aria-pressed={String(value ?? spec.default) === o} onClick={() => onChange(o)}>{o}</button>)}
        </div>
      </div>
    )
  }
  const cur = typeof value === 'number' ? value : Number(spec.default)
  const lo = spec.min ?? 0, hi = spec.max ?? Math.max(cur * 4, 100)
  const isFloat = spec.kind === 'float'
  return (
    <div className="dsh-cs-nrw">
      <NumRow label={label} sub={spec.min != null && spec.max != null ? `${spec.min}–${spec.max}` : undefined} value={cur} min={lo} max={hi} step={isFloat ? 0.1 : 1} isFloat={isFloat}
        onChange={(v) => onChange(clampParam(v, spec))} />
      {spec.min != null && spec.max != null && (
        <LqSlider className="dsh-cs-range" min={lo} max={hi} step={isFloat ? 0.1 : 1} value={cur} aria-label={label}
          onChange={(v) => onChange(clampParam(isFloat ? v : Math.round(v), spec))} />
      )}
    </div>
  )
}

function CondCard({ c, i, open, catalog, joiner, onToggle, onChange, onRemove }: {
  c: StrategyCondition; i: number; open: boolean; catalog: UsageCatalog; joiner: string | null
  onToggle: () => void; onChange: (c: StrategyCondition) => void; onRemove: (() => void) | null
}) {
  const { t } = useTranslation()
  const ind = findIndicator(catalog, c.indicator)
  const usage = findUsage(catalog, c)
  const mir = mirrorOf(c, usage)
  const said = sayCond(t, c, usage)
  return (
    <>
      {joiner && <li className="dsh-cs-j" aria-hidden="true">{joiner}</li>}
      <li className={cls('dsh-cs-cd', open && 'dsh-is-open')}>
        <div className="dsh-cs-cd-h">
          <button type="button" onClick={onToggle} aria-expanded={open}>
            <i className="dsh-cs-dot" style={{ background: condColor(i) }} />
            <span><b>{said}</b><small>{t(indicatorLabelKey(c.indicator), { defaultValue: c.indicator })}{usage && Object.keys(usage.params).length > 0 ? ` · ${sayParams(t, c, usage)}` : ''}</small></span>
            <Ic n="chevd" />
          </button>
          {onRemove && <button className="dsh-cs-x" type="button" onClick={onRemove} aria-label={t('msc2.strat.condRm', { c: said })} title={t('strategy.condRemove')}><Ic n="x" /></button>}
        </div>
        {open && (
          <div className="dsh-cs-cd-b">
            {/* 指标也能在这里换（旧编辑器每一行都有指标下拉）/ the indicator can be switched here too (the old row had a select) */}
            <div className="dsh-cs-use" role="group" aria-label={t('strategy.condIndicator')}>
              {catalog.indicators.map((x) => (
                <button key={x.key} type="button" className="dsh-ind" aria-pressed={x.key === c.indicator}
                  onClick={() => { if (x.key === c.indicator || !x.usages[0]) return; onChange({ indicator: x.key, usage: x.usages[0].key, params: defaultParams(x.usages[0]) }) }}>
                  {t(indicatorLabelKey(x.key), { defaultValue: x.key })}
                </button>
              ))}
            </div>
            <div className="dsh-cs-use" role="group" aria-label={t('strategy.condUsage')}>
              {(ind?.usages ?? []).map((u) => (
                <button key={u.key} type="button" aria-pressed={u.key === c.usage} onClick={() => { if (u.key !== c.usage) onChange({ ...c, usage: u.key, params: defaultParams(u) }) }}>
                  {t(usageLabelKey(u.key), { defaultValue: u.key })}
                </button>
              ))}
            </div>
            {usage && Object.entries(usage.params).map(([n, spec]) => (
              <ParamRow key={n} name={n} spec={spec} value={c.params[n]} onChange={(v) => onChange({ ...c, params: { ...c.params, [n]: v } })} />
            ))}
            <p className="dsh-cs-mir">{mir ? <>{t('msc2.strat.mirror')}<b>{sayCond(t, mir, findUsage(catalog, mir))}</b></> : t('strategy.condBothDirections')}</p>
          </div>
        )}
      </li>
    </>
  )
}

// 添加条件：先挑指标，再挑用法（样稿的小图靠前端引擎，这里只列名字）
// Add a condition: pick the indicator, then the usage (the sample's thumbnails need its engine; names only here)
function AddCond({ catalog, symbol, interval, onAdd, onClose }: { catalog: UsageCatalog; symbol: string; interval: string; onAdd: (c: StrategyCondition) => void; onClose: () => void }) {
  const { t } = useTranslation()
  const [ind, setInd] = useState(catalog.indicators[0]?.key ?? '')
  const spec = findIndicator(catalog, ind)
  return (
    <StratDialog title={t('msc2.strat.addTitle')} sub={t('msc2.strat.addSub', { sym: displaySymbol(symbol), iv: ivName(t, interval) })} onClose={onClose} wide>
      <div className="dsh-cs-pk-t">
        <div className="dsh-sgm" role="group" aria-label={t('strategy.condIndicator')}>
          {catalog.indicators.map((x) => <button key={x.key} type="button" aria-pressed={x.key === ind} onClick={() => setInd(x.key)}>{t(indicatorLabelKey(x.key), { defaultValue: x.key })}</button>)}
        </div>
      </div>
      <div className="dsh-cs-pk-g">
        {(spec?.usages ?? []).map((u) => {
          const c: StrategyCondition = { indicator: ind, usage: u.key, params: defaultParams(u) }
          return (
            <button key={u.key} type="button" onClick={() => onAdd(c)}>
              <b>{t(usageLabelKey(u.key), { defaultValue: u.key })}</b>
              <small>{Object.keys(u.params).length ? sayParams(t, c, u) : ''}</small>
              <small>{u.mirror ? t('msc2.strat.addMirror', { c: t(usageLabelKey(u.mirror), { defaultValue: u.mirror }) }) : t('strategy.condBothDirections')}</small>
            </button>
          )
        })}
      </div>
    </StratDialog>
  )
}

/* ───────── 编辑器 / editor ───────── */

export default function StratEditor({ draft, src, tplLabel, activeSymbols, allSymbols, catalog, onChange, onCancel, onSaved, onBacktestResult, onCreateError }: {
  draft: StratDraft
  src: UserStrategy | null
  tplLabel: string | null
  activeSymbols: string[]
  allSymbols: string[]
  catalog: UsageCatalog
  onChange: (d: StratDraft) => void
  onCancel: () => void
  onSaved: (s: UserStrategy) => void
  onBacktestResult: (strategyId: string | null, result: StrategyBacktestResult) => void
  /** 新建被拒时把后端原文交给页面（页面从里面认出策略数上限）/ hands a create refusal's raw text to the page (it learns the cap from it) */
  onCreateError?: (raw: string) => void
}) {
  const { t } = useTranslation()
  const editing = draft.id != null
  const [step, setStep] = useState(0)
  const [stepError, setStepError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [openCond, setOpenCond] = useState<number | null>(0)
  const [adding, setAdding] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(() => !!(draft.exitTimeoutBars || draft.dailySignalCap || draft.cooldownMinutes || draft.sessionFilter))
  const [ivCover, setIvCover] = useState<Record<string, StrategyCoverage>>({})
  const conds = draft.rules.conditions
  const canSave = conds.length > 0 && draft.symbol !== '' && draft.interval !== ''

  const bt = useBacktest({
    rules: draft.rules, symbol: draft.symbol, interval: draft.interval,
    stopLossMethod: draft.stopLossMethod, stopLossValue: draft.stopLossValue,
    takeProfitMethod: draft.takeProfitMethod, takeProfitValue: draft.takeProfitValue,
    oneTradeAtATime: draft.oneTradeAtATime, exitTimeoutBars: draft.exitTimeoutBars,
  }, (res) => onBacktestResult(draft.id ?? null, res))

  // 每个周期能拿来回测的天数（第 1 步周期按钮下面那条）/ days of history per interval for the step-1 buttons
  useEffect(() => {
    let alive = true
    setIvCover({})
    strategyApi.coverage([draft.symbol]).then((r) => {
      if (!alive) return
      const m: Record<string, StrategyCoverage> = {}
      r.coverage.forEach((c) => { m[c.interval] = c })
      setIvCover(m)
    }).catch(() => {})
    return () => { alive = false }
  }, [draft.symbol])

  // 品种和周期各改三处：顶层两个字段 + rules 里那一份（后端要求相等）
  // Symbol / interval change three places: the two top-level fields plus the copy in rules (backend requires equality)
  const pickSymbol = (symbol: string) => onChange({ ...draft, symbol, rules: { ...draft.rules, symbol } })
  const pickInterval = (interval: string) => onChange({ ...draft, interval, rules: { ...draft.rules, interval } })
  const setConds = (next: StrategyCondition[], logic = draft.rules.logic) => onChange({ ...draft, rules: { ...draft.rules, logic, conditions: next } })

  const save = async (enabled: boolean) => {
    setSaving(true)
    setSaveError(null)
    try {
      const payload = {
        name: draft.name.trim() || null,
        rules: draft.rules,
        symbol: draft.symbol,
        interval: draft.interval,
        stopLossMethod: draft.stopLossMethod,
        stopLossValue: draft.stopLossValue,
        takeProfitMethod: draft.takeProfitMethod,
        takeProfitValue: draft.takeProfitValue,
        oneTradeAtATime: draft.oneTradeAtATime,
        exitTimeoutBars: draft.exitTimeoutBars,
        dailySignalCap: draft.dailySignalCap,
        cooldownMinutes: draft.cooldownMinutes,
        // 恒定传出（含 null）：显式 null 才能把已设的时段清回不限制
        // Always sent (null included): an explicit null is what clears a set session
        sessionFilter: draft.sessionFilter,
      }
      let saved: UserStrategy
      if (draft.id) {
        saved = await strategyApi.update(draft.id, { ...payload, enabled })
      } else {
        saved = await strategyApi.create({ ...payload, template: draft.template }).catch((e: unknown) => {
          if (e instanceof Error) onCreateError?.(e.message)
          throw e
        })
        if (enabled) saved = await strategyApi.update(saved.id, { enabled: true })
      }
      onSaved(saved)
    } catch (e) {
      setSaveError(e instanceof Error ? localizeApiError(e.message) : t('common.error'))
    } finally {
      setSaving(false)
    }
  }

  const STEPS = ['stepBasics', 'stepConditions', 'stepRisk', 'stepReview'] as const
  const go = (n: number) => {
    if (n > 1 && conds.length === 0) { setStep(1); setStepError(t('strategy.stepNeedConditions')); return }
    setStepError(null)
    setStep(Math.max(0, Math.min(3, n)))
    window.scrollTo({ top: 0 })
  }
  const reachable = (i: number) => editing || i <= step

  const r = bt.result
  const summaries = [
    `${displaySymbol(draft.symbol)} · ${ivName(t, draft.interval)}`,
    conds.length ? (conds.length > 1 ? t('msc2.strat.sumConds', { n: conds.length, logic: draft.rules.logic === 'OR' ? t('strategy.condLogicOr') : t('strategy.condLogicAnd') }) : sayCond(t, conds[0], findUsage(catalog, conds[0]))) : t('msc2.strat.noConds'),
    `${t('msc2.strat.exSl', { v: amtOf(t, draft.stopLossMethod, draft.stopLossValue) })} · ${t('msc2.strat.exTp', { v: amtOf(t, draft.takeProfitMethod, draft.takeProfitValue) })}`,
    r && !r.insufficientData && r.summary.winRate != null
      ? t(bt.stale ? 'msc2.strat.sumBtOld' : 'msc2.strat.sumBt', { wr: `${Math.round(r.summary.winRate * 100)}%`, ret: `${r.summary.returnPct >= 0 ? '+' : '−'}${Math.abs(r.summary.returnPct).toFixed(1)}%` })
      : t('msc2.strat.sumBtNone'),
  ]
  const title = draft.name.trim() || tplLabel || (editing ? t('strategy.nameplaceholderCustom') : t('msc2.strat.newTitle'))
  const { dir } = splitConds(conds, catalog)
  const rr = draft.takeProfitMethod === 'rr' ? draft.takeProfitValue : null

  // 窄屏（< 1180）编辑时：顶上的按钮和每步底下的上一步/下一步收进底部一条玻璃坞，App 的底栏让开（样稿 .sg-dock / sg-editing）
  // Narrow screens (< 1180) while editing: the top actions and per-step footer move into a bottom glass dock
  // and the app's tab bar steps aside (the sample's .sg-dock / sg-editing)
  useEffect(() => {
    const root = document.documentElement
    root.classList.add('dsh-cs-editing')
    return () => root.classList.remove('dsh-cs-editing')
  }, [])
  const dock = createPortal(
    <div className="dsh dsh-cs-dock" data-lq="bar">
      <div>
        {step > 0
          ? <button className="dsh-tbtn" type="button" onClick={() => go(step - 1)} disabled={saving}>{t('strategy.stepPrev')}</button>
          : <button className="dsh-tbtn" type="button" onClick={onCancel} disabled={saving}>{t('common.cancel')}</button>}
        {step < 3 ? (
          <>
            {/* 「保存」只存改动、不动开关：停用的策略改个数字不会被顺手打开（12-21 修；原来是 save(true)）。
                要启用走第 4 步的「保存并启用」。
                "Save" keeps the on/off state as it was, so editing a stopped strategy no longer starts it
                (was save(true)); turning it on is step 4's "Save and enable". */}
            {editing && <button className="dsh-tbtn" type="button" onClick={() => save(!!src?.enabled)} disabled={saving || !canSave}>{t('common.save')}</button>}
            <button className="dsh-tbtn dsh-go" type="button" onClick={() => go(step + 1)}>{t('strategy.stepNext')}</button>
          </>
        ) : (
          <>
            <button className="dsh-tbtn" type="button" onClick={() => save(false)} disabled={saving || !canSave}>{t('msc2.strat.saveShort')}</button>
            <button className="dsh-tbtn dsh-go" type="button" onClick={() => save(true)} disabled={saving || !canSave}>{t('strategy.saveAndEnable')}</button>
          </>
        )}
      </div>
    </div>,
    document.body,
  )

  const foot = (next: string | null) => (
    <footer className="dsh-cs-pf">
      {step > 0 ? <button className="dsh-tbtn" type="button" onClick={() => go(step - 1)} disabled={saving}>{t('strategy.stepPrev')}</button> : <span />}
      {next && <button className="dsh-tbtn dsh-go" type="button" onClick={() => go(step + 1)}>{next}<Ic n="arrow" /></button>}
    </footer>
  )

  return (
    <div className="dsh-cs-ed" data-step={step + 1}>
      <header className="dsh-cs-top">
        <button className="dsh-cs-back" type="button" onClick={onCancel} disabled={saving} aria-label={t('msc2.strat.back')}><Ic n="left" /></button>
        <div className="dsh-cs-top-t">
          <h1>{title}</h1>
          <p>{displaySymbol(draft.symbol)} · {ivName(t, draft.interval)}{src && ` · ${src.enabled ? t('strategy.enabled') : t('strategy.disabled')}`}</p>
        </div>
        <div className="dsh-cs-acts">
          <button className="dsh-tbtn dsh-line" type="button" onClick={onCancel} disabled={saving}>{t('common.cancel')}</button>
          {/* 新建只在最后一步出现保存（先回测再启用）；编辑时每一步都能存
              New drafts only save on the last step (backtest before enabling); existing ones save from any step */}
          {(editing || step === 3) && (
            <>
              <button className="dsh-tbtn" type="button" onClick={() => save(false)} disabled={saving || !canSave}>{t('msc2.strat.saveOnly2')}</button>
              <button className="dsh-tbtn dsh-go" type="button" onClick={() => save(true)} disabled={saving || !canSave}>{t('strategy.saveAndEnable')}</button>
            </>
          )}
        </div>
      </header>
      {saveError && <p className="dsh-tile dsh-cs-note dsh-bad" role="alert">{saveError}</p>}

      <div className="dsh-cs-steps" role="group" aria-label={t('msc2.strat.stepsAria')}>
        {STEPS.map((k, i) => (
          <button key={k} type="button" aria-pressed={i === step} aria-current={i === step ? 'step' : undefined} disabled={!reachable(i)}
            className={cls((i < step || (editing && i !== step)) && 'dsh-done')} onClick={() => { if (reachable(i)) go(i) }}>
            <span className="num">{i + 1}</span>
            <span><b>{t(`strategy.${k}`)}</b><b className="dsh-s">{t(`msc2.strat.stepS${i + 1}`)}</b><small>{summaries[i]}</small></span>
          </button>
        ))}
      </div>

      <div className={cls('dsh-cs-body', step === 3 && 'dsh-is-res')}>
        <div className="dsh-cs-left">
          <section className="dsh-tile dsh-cs-panel">
            {step === 0 && (
              <>
                <label className="dsh-cs-fld">
                  <span>{t('msc2.strat.nameLbl')}</span>
                  <input type="text" maxLength={60} autoComplete="off" value={draft.name} onChange={(e) => onChange({ ...draft, name: e.target.value })}
                    placeholder={tplLabel ?? t('strategy.nameplaceholderCustom')} />
                </label>
                {!draft.id && draft.template && <p className="dsh-cs-hint dsh-vi">{t('strategy.presetLoaded')}</p>}
                <div className="dsh-cs-fld">
                  <span id="cs-sym">{t('strategy.symbolLabel')}</span>
                  {/* 没在推行情的品种置灰并说明（spec 验收标准第 4 条）/ unfed symbols greyed with the reason (spec criterion 4) */}
                  <div className="dsh-cs-syms" role="radiogroup" aria-labelledby="cs-sym">
                    {allSymbols.map((sym) => {
                      const fed = activeSymbols.includes(sym)
                      return (
                        <button key={sym} type="button" role="radio" aria-checked={draft.symbol === sym} aria-pressed={draft.symbol === sym} disabled={!fed}
                          title={fed ? undefined : t('strategy.symbolNotFed')} onClick={() => pickSymbol(sym)}>
                          <SymbolLogo symbol={sym} size={30} />
                          {/* 代码下面一行写中文名（样稿如此），没推行情的写原因 / the plain name under the code (as in the sample); unfed ones give the reason */}
                          <span><b>{displaySymbol(sym)}</b>{fed ? (t(`signals.symbolNames.${sym}`, { defaultValue: '' }) && <small>{t(`signals.symbolNames.${sym}`)}</small>) : <small>{t('strategy.symbolNotFedShort')}</small>}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>
                <div className="dsh-cs-fld">
                  <span id="cs-iv">{t('strategy.intervalLabel')}</span>
                  <div className="dsh-cs-ivs" role="radiogroup" aria-labelledby="cs-iv">
                    {catalog.intervals.map((code) => {
                      const c = ivCover[code]
                      const d = c ? Math.floor(c.spanDays) : null
                      return (
                        <button key={code} type="button" role="radio" aria-checked={draft.interval === code} aria-pressed={draft.interval === code} onClick={() => pickInterval(code)}>
                          <b>{ivName(t, code)}</b>
                          {d != null && <small className="num">{t('tr2.h.days', { n: d })}</small>}
                          {d != null && <i style={{ '--w': Math.sqrt(Math.min(1, d / 730)).toFixed(3) } as CSSProperties} />}
                        </button>
                      )
                    })}
                  </div>
                  {/* 有历史天数时照样稿说天数的意思，没有时说一条策略只盯一个组合 / explain the day counts as the sample does; without them, the one-pair note */}
                  <p className="dsh-cs-hint">{Object.keys(ivCover).length ? t('msc2.strat.ivDaysHint2') : t('strategy.singlePairHint')}</p>
                </div>
                {foot(t('strategy.stepConditions'))}
              </>
            )}

            {step === 1 && (
              <>
                <div className="dsh-cs-ph">
                  <h2>{t('msc2.strat.whenBuy')}</h2>
                  {dir.length > 1 && (
                    <div className="dsh-sgm" role="group" aria-label={t('strategy.condLogic')}>
                      <button type="button" aria-pressed={draft.rules.logic !== 'OR'} onClick={() => setConds(conds, 'AND')}>{t('strategy.condLogicAnd')}</button>
                      <button type="button" aria-pressed={draft.rules.logic === 'OR'} onClick={() => setConds(conds, 'OR')}>{t('strategy.condLogicOr')}</button>
                    </div>
                  )}
                </div>
                {draft.legacyRules && <p className="dsh-cs-hint dsh-warn">{t('strategy.legacyRulesReset')}</p>}
                {!conds.length && <div className="dsh-cs-empty dsh-sm"><p>{t('msc2.strat.condFirst')}</p><small>{t('strategy.stepConditionsHint')}</small></div>}
                <ul className="dsh-cs-cds">
                  {conds.map((c, i) => {
                    const u = findUsage(catalog, c)
                    const dirBefore = conds.slice(0, i).some((q) => findUsage(catalog, q)?.mirror !== null)
                    const joiner = i === 0 ? null : u?.mirror === null ? t('msc2.strat.jGate') : draft.rules.logic === 'OR' && dirBefore ? t('msc2.strat.jOr') : t('msc2.strat.jAnd')
                    // key 带指标和用法：删掉中间一条时别把输入框的中间态串到下一条（同 ConditionList）
                    // key carries indicator and usage so a deletion doesn't hand a half-typed value to the next row
                    return (
                      <CondCard key={`${i}-${c.indicator}-${c.usage}`} c={c} i={i} open={openCond === i} catalog={catalog} joiner={joiner}
                        onToggle={() => setOpenCond((x) => (x === i ? null : i))}
                        onChange={(next) => setConds(conds.map((q, k) => (k === i ? next : q)))}
                        onRemove={conds.length > 1 ? () => { setConds(conds.filter((_, k) => k !== i)); setOpenCond(null) } : null} />
                    )
                  })}
                </ul>
                {conds.length < catalog.maxConditions ? (
                  <button className="dsh-cs-addc" type="button" onClick={() => setAdding(true)} aria-haspopup="dialog">
                    <span className="dsh-cs-plus">{PLUS}</span>{t('msc2.strat.addTitle')}<small className="num">{conds.length} / {catalog.maxConditions}</small>
                  </button>
                ) : <p className="dsh-cs-hint dsh-warn">{t('strategy.condLimit', { max: catalog.maxConditions })}</p>}
                {conds.length > 0 && dir.length === 0 && <p className="dsh-cs-hint dsh-warn">{t('msc2.strat.onlyGate')}</p>}
                {dir.length > 0 && <p className="dsh-cs-short"><b>{t('msc2.strat.whenSell')}</b><RuleText conds={conds} logic={draft.rules.logic} catalog={catalog} short /></p>}
                <p className="dsh-cs-hint">{t('strategy.condShortHint')}</p>
                {foot(t('strategy.stepRisk'))}
              </>
            )}

            {step === 2 && (
              <>
                <div className="dsh-cs-x1">
                  <div className="dsh-cs-ph">
                    <h2><i className="dsh-cs-dot dsh-dn" />{t('msc2.strat.sl')}</h2>
                    <div className="dsh-sgm dsh-sm" role="group" aria-label={t('strategy.stopLossMethod')}>
                      {(['percent', 'steps', 'atr'] as const).map((m) => <button key={m} type="button" aria-pressed={draft.stopLossMethod === m} onClick={() => onChange({ ...draft, stopLossMethod: m })}>{t(`msc2.strat.m_${m}`)}</button>)}
                    </div>
                  </div>
                  <NumRow label={t('msc2.strat.fromEntry')} sub={t('strategy.stopLossHint')} value={draft.stopLossValue}
                    min={draft.stopLossMethod === 'steps' ? 1 : 0.1} max={draft.stopLossMethod === 'steps' ? 1000000 : 10}
                    step={draft.stopLossMethod === 'steps' ? 10 : 0.1} isFloat={draft.stopLossMethod !== 'steps'}
                    unit={draft.stopLossMethod === 'percent' ? '%' : draft.stopLossMethod === 'atr' ? '×ATR' : t('msc2.strat.pts')}
                    onChange={(v) => onChange({ ...draft, stopLossValue: v })} />
                </div>
                <div className="dsh-cs-x1">
                  <div className="dsh-cs-ph">
                    <h2><i className="dsh-cs-dot dsh-upd" />{t('msc2.strat.tp')}</h2>
                    <div className="dsh-sgm dsh-sm" role="group" aria-label={t('strategy.takeProfitMethod')}>
                      {(['rr', 'percent', 'steps', 'atr'] as const).map((m) => <button key={m} type="button" aria-pressed={draft.takeProfitMethod === m} onClick={() => onChange({ ...draft, takeProfitMethod: m })}>{t(`msc2.strat.m_${m}`)}</button>)}
                    </div>
                  </div>
                  <NumRow label={draft.takeProfitMethod === 'rr' ? t('msc2.strat.timesSl') : t('msc2.strat.fromEntry')} sub={t('strategy.takeProfitHint')} value={draft.takeProfitValue}
                    min={draft.takeProfitMethod === 'steps' ? 1 : draft.takeProfitMethod === 'rr' ? 0.5 : 0.1}
                    max={draft.takeProfitMethod === 'steps' ? 1000000 : draft.takeProfitMethod === 'percent' ? 50 : 10}
                    step={draft.takeProfitMethod === 'steps' ? 10 : draft.takeProfitMethod === 'rr' ? 0.5 : 0.1} isFloat={draft.takeProfitMethod !== 'steps'}
                    unit={draft.takeProfitMethod === 'rr' ? 'R' : draft.takeProfitMethod === 'percent' ? '%' : draft.takeProfitMethod === 'atr' ? '×ATR' : t('msc2.strat.pts')}
                    onChange={(v) => onChange({ ...draft, takeProfitValue: v })} />
                </div>
                {/* 止盈按止损倍数算时，保本胜率就是 1 / (1 + R)：用户自己填的数算出来的，不是行情
                    With TP in multiples of the SL the break-even win rate is 1 / (1 + R) — from the user's own input */}
                {rr != null && <p className="dsh-cs-be">{t('msc2.strat.beLine', { rr: rr.toFixed(2), be: `${Math.round(100 / (1 + rr))}%` })}</p>}
                <div className="dsh-cs-sw">
                  <span><b>{t('strategy.oneTradeAtATime')}</b><small>{draft.oneTradeAtATime ? t('strategy.oneTradeAtATimeOnHint') : t('strategy.oneTradeAtATimeOffHint')}</small></span>
                  <Switch checked={draft.oneTradeAtATime} onChange={(v) => onChange({ ...draft, oneTradeAtATime: v })} aria-label={t('strategy.oneTradeAtATime')} />
                </div>
                <p className="dsh-cs-hint dsh-vi">{t('strategy.oneTradeHint')}</p>
                <button className="dsh-cs-adv" type="button" onClick={() => setShowAdvanced((v) => !v)} aria-expanded={showAdvanced}>
                  <span><b>{t('strategy.advancedToggle')}</b><small>{draft.sessionFilter ? `${hh(draft.sessionFilter.startHour)} – ${hh(draft.sessionFilter.endHour)}` : t('strategy.advancedHint')}</small></span>
                  <Ic n="chevd" />
                </button>
                {showAdvanced && (
                  <div className="dsh-cs-advb">
                    {/* 三个可空设定：0 = 不启用（写 null）/ three nullable settings: 0 = off (sent as null) */}
                    <NumRow label={t('strategy.exitTimeoutBars')} sub={t('msc2.strat.zeroOff')} value={draft.exitTimeoutBars ?? 0} min={0} max={1000} onChange={(v) => onChange({ ...draft, exitTimeoutBars: v > 0 ? v : null })} />
                    <NumRow label={t('strategy.dailySignalCap')} sub={t('msc2.strat.zeroOff')} value={draft.dailySignalCap ?? 0} min={0} max={100} onChange={(v) => onChange({ ...draft, dailySignalCap: v > 0 ? v : null })} />
                    <NumRow label={t('strategy.cooldownMinutes')} sub={t('msc2.strat.zeroOff')} value={draft.cooldownMinutes ?? 0} min={0} max={1440} step={5} onChange={(v) => onChange({ ...draft, cooldownMinutes: v > 0 ? v : null })} />
                    <p className="dsh-cs-hint">{t('strategy.optionalZeroHint')}</p>
                    <div className="dsh-cs-sw">
                      <span><b>{t('msc2.strat.sessOnly')}</b><small>{t('strategy.sessionTzNote')}</small></span>
                      <Switch checked={draft.sessionFilter != null} onChange={(v) => onChange({ ...draft, sessionFilter: v ? DEFAULT_SESSION : null })} aria-label={t('strategy.sessionFilter')} />
                    </div>
                    {draft.sessionFilter && (() => {
                      const { startHour: a, endHour: b } = draft.sessionFilter
                      const wraps = a > b
                      const n = wraps ? 24 - a + b : b - a
                      const inS = (h: number) => (wraps ? h >= a || h < b : h >= a && h < b)
                      return (
                        <>
                          <div className="dsh-cs-hr" aria-hidden="true">{HOURS.map((h) => <i key={h} className={inS(h) ? 'dsh-on' : undefined} />)}</div>
                          <div className="dsh-cs-hrs">
                            <HourPick label={t('strategy.sessionFrom')} value={a} exclude={b} align="left"
                              onPick={(h) => onChange({ ...draft, sessionFilter: { startHour: h, endHour: b } })} />
                            <HourPick label={t('strategy.sessionTo')} value={b} exclude={a} align="right"
                              onPick={(h) => onChange({ ...draft, sessionFilter: { startHour: a, endHour: h } })} />
                          </div>
                          <p className="dsh-cs-hint">{t('strategy.sessionHours', { count: n })} · {wraps ? t('strategy.sessionWrapHint') : t('strategy.sessionHint')}</p>
                        </>
                      )
                    })()}
                    <p className="dsh-cs-hint">{t('msc2.strat.liveOnly')}</p>
                  </div>
                )}
                {foot(t('msc2.strat.toBacktest'))}
              </>
            )}

            {step === 3 && (
              <>
                <BtSettings bt={bt} symbol={draft.symbol} interval={draft.interval} />
                <div className="dsh-cs-recap">
                  <h3>{t('msc2.strat.recap')}</h3>
                  <p className="dsh-cs-rule"><RuleText conds={conds} logic={draft.rules.logic} catalog={catalog} /></p>
                  <ExitLine x={draft} />
                  <p className="dsh-cs-hint">{t('msc2.strat.signalOnly')}</p>
                </div>
                {foot(null)}
              </>
            )}
            {stepError && <p className="dsh-cs-hint dsh-warn" role="alert">{stepError}</p>}
          </section>
        </div>
        <div className="dsh-cs-stage">
          {step === 3
            ? <BtResults bt={bt} rules={draft.rules} symbol={draft.symbol} interval={draft.interval} />
            : <Evidence symbol={draft.symbol} interval={draft.interval} conds={conds} coverage={bt.coverage} onRun={reachable(3) && conds.length ? () => go(3) : null} />}
        </div>
      </div>

      {adding && (
        <AddCond catalog={catalog} symbol={draft.symbol} interval={draft.interval} onClose={() => setAdding(false)}
          onAdd={(c) => { setConds([...conds, c]); setOpenCond(conds.length); setAdding(false) }} />
      )}
      {dock}
    </div>
  )
}
