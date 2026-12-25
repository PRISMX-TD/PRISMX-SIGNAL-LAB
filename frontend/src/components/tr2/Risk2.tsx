// 2.0 交易页「智能风控」（样稿 03 页面样稿/交易.html 的智能风控页签）：
//   左：总开关 + 三条规则（自动保本 / 追踪止损 / 分批止盈），数值用滑杆，改了就在底下浮出「保存 / 放弃」；
//   右：推演一下——四种典型走法下，按现在（含未保存）的规则落袋多少 R，和什么都不设对比；
//       现在的持仓——每一笔下一步会被哪条规则动到。
// 读取、保存、非 PRO 的暂停提示都和旧 AutoManageCard 一样（每用户一条、对全部绑定账号生效）。
//
// 2.0 trade page "Smart risk": master switch and three rules with sliders and a floating save bar on the left;
// on the right a simulator (four typical moves, with vs without the rules, in R) and what happens next to each
// open position. Load / save / the lapsed-PRO notice are unchanged from AutoManageCard (one config per user).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { automationApi } from '../../api/client'
import { displaySymbol, localizeApiError } from '../../api/utils'
import type { AutoManageSettings, Position } from '../../api/types'
import { usePositions } from '../../store/live'
import Switch from '../lq/LqSwitch'
import LqSlider from '../lq/LqSlider'
import SymbolLogo from '../charts/pro/SymbolLogo'
import Ic from '../dash2/Ic'
import { parseTyped } from './riskInput'
import { UPGRADE_CONTACT } from '../../utils/upgradeContact'

const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))
const rTxt = (r: number) => `${r > 0.004 ? '+' : r < -0.004 ? '−' : ''}${Math.abs(r).toFixed(2)}R`
const tone = (r: number) => (r > 0.004 ? 'dsh-is-up' : r < -0.004 ? 'dsh-is-down' : '')

/* ───────── 推演 / simulator ───────── */

const PATHS = [
  [0, 0.35, 0.1, 0.62, 0.4, 1.06, 0.72, 1.3, 1.02, 1.62, 1.35, 1.85, 1.5, 1.62, 1.1, 0.7, 0.85, 0.3, 0.42, -0.2, -0.55, -0.4, -1],
  [0, 0.3, 0.05, 0.55, 0.32, 0.84, 0.5, 1.12, 0.82, 1.32, 1.12, 1.66, 1.38, 1.82, 2],
  [0, 0.4, 0.2, 0.72, 0.5, 1.05, 0.6, 0.35, 0.1, -0.08, 0.22, 0.6, 0.42, 1.1, 0.95, 1.5, 1.3, 2],
  [0, 0.22, -0.12, 0.1, -0.35, -0.2, -0.62, -0.48, -0.85, -1],
]
type Ev = { k: number; r: number; key: string; p?: number; end?: boolean }
/** 一步一步走：止损怎么动、什么时候先平一部分、最后落袋多少 R（止盈固定 2R）。
 *  Step through the path: where the stop moves, when part is closed, what is kept (target fixed at 2R). */
function run(path: number[], c: AutoManageSettings | null) {
  const pts: number[] = []
  const seg = 10
  for (let i = 1; i < path.length; i++) for (let j = i === 1 ? 0 : 1; j <= seg; j++) pts.push(path[i - 1] + ((path[i] - path[i - 1]) * j) / seg)
  let stop = -1, left = 1, got = 0, peak = 0, end = -1, cut = false, moved = false, trail = false
  const ss: number[] = [], ev: Ev[] = []
  pts.forEach((r, k) => {
    if (end >= 0) return
    if (r > peak) peak = r
    if (c && c.enabled) {
      if (c.ptpEnabled && !cut && r >= c.ptpTriggerR) { cut = true; got += c.ptpTriggerR * c.ptpFraction; left -= c.ptpFraction; ev.push({ k, r: c.ptpTriggerR, key: 'evPs', p: Math.round(c.ptpFraction * 100) }) }
      if (c.beEnabled && !moved && r >= c.beTriggerR) { moved = true; if (stop < 0) { stop = 0; ev.push({ k, r, key: 'evBe' }) } }
      if (c.trailEnabled && peak >= c.trailTriggerR) { if (!trail) { trail = true; ev.push({ k, r, key: 'evTr' }) } stop = Math.max(stop, peak - c.trailDistanceR) }
    }
    ss.push(stop)
    if (r <= stop + 1e-9) { got += left * stop; end = k; ev.push({ k, r: stop, key: stop < -0.99 ? 'evSl' : stop > 0.02 ? 'evTrOut' : 'evBeOut', end: true }) }
    else if (r >= 2 - 1e-9) { got += left * 2; end = k; ev.push({ k, r: 2, key: 'evTp', end: true }) }
  })
  return { pts, ss, end: end < 0 ? pts.length - 1 : end, got, ev }
}
const textW = (s: string) => [...s].reduce((w, ch) => w + (ch.charCodeAt(0) > 0x2e80 ? 12 : 6.6), 0) + 14

function Sim({ cfg }: { cfg: AutoManageSettings | null }) {
  const { t } = useTranslation()
  const [k, setK] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const [W, setW] = useState(560)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setW(Math.max(280, el.clientWidth)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const a = useMemo(() => run(PATHS[k], cfg), [k, cfg])
  const b = useMemo(() => run(PATHS[k], null), [k])
  const H = W < 420 ? 230 : 270
  const n = a.pts.length, pl = 34, pr = 14, top = 14, bot = 14, lo = -1.5, hi = 2.5
  const X = (i: number) => pl + ((W - pl - pr) * i) / (n - 1)
  const Y = (r: number) => top + (H - top - bot) * (1 - (r - lo) / (hi - lo))
  const line = (arr: number[], i0: number, i1: number) => { let d = ''; for (let i = i0; i <= i1; i++) d += `${d ? 'L' : 'M'}${X(i).toFixed(1)} ${Y(arr[i]).toFixed(1)}`; return d }
  let sd = ''
  a.ss.forEach((v, i) => { if (i && v !== a.ss[i - 1]) sd += `L${X(i).toFixed(1)} ${Y(a.ss[i - 1]).toFixed(1)}`; sd += `${sd ? 'L' : 'M'}${X(i).toFixed(1)} ${Y(v).toFixed(1)}` })
  let area = line(a.pts, 0, a.end)
  for (let i = a.end; i >= 0; i--) area += `L${X(i).toFixed(1)} ${Y(a.ss[i]).toFixed(1)}`
  const placed: [number, number, number][] = []
  const labels = a.ev.map((e) => {
    const text = t(`tr2.rk.${e.key}`, { p: e.p })
    const x = X(e.k), y = Y(e.r), w = textW(text)
    const tx = clamp(e.end && e.r < 1.9 ? x + 10 : x - w / 2, pl, W - pr - w)
    let ty = e.end && e.r < -0.5 ? y + 10 : y - 34
    placed.forEach((q) => { if (Math.abs(q[0] - tx) < Math.max(w, q[2]) + 4 && Math.abs(q[1] - ty) < 24) ty = q[1] - 25 })
    if (ty + 22 > H) ty = y - 34
    if (ty < 0) ty = y + 12
    placed.push([tx, ty, w])
    return { e, text, x, y, w, tx, ty }
  })
  const df = a.got - b.got
  return (
    <article className="dsh-tile dsh-rk-sim">
      <header className="dsh-tile-h"><h2>{t('tr2.rk.simTitle')}</h2><span className="dsh-meta">{t('tr2.rk.simMeta')}</span></header>
      <div className="dsh-sgm dsh-on-tile" role="group" aria-label={t('tr2.rk.simAria')}>
        {PATHS.map((_, i) => <button key={i} type="button" aria-pressed={i === k} onClick={() => setK(i)}>{t(`tr2.rk.p${i}`)}</button>)}
      </div>
      <p className="dsh-sim-d">{t(`tr2.rk.p${k}d`)}</p>
      <div className="dsh-sim-v" ref={box}>
        <svg viewBox={`0 0 ${W} ${H}`} style={{ height: H }} role="img" aria-label={`${t(`tr2.rk.p${k}d`)} · ${t('tr2.rk.withRules')} ${rTxt(a.got)} · ${t('tr2.rk.noRules')} ${rTxt(b.got)}`}>
          {[-1, 0, 1, 2].map((r) => {
            const y = Math.round(Y(r)) + 0.5
            return (
              <g key={r}>
                <line className={cls('dsh-sim-g', r === 0 && 'dsh-z')} x1={pl} x2={W - pr} y1={y} y2={y} />
                <text className="dsh-cv-a" x={0} y={y + 4}>{`${r > 0 ? '+' : r < 0 ? '−' : ''}${Math.abs(r)}R`}</text>
              </g>
            )
          })}
          <path className="dsh-sim-a" d={`${area}Z`} />
          {a.end < n - 1 && <path className="dsh-sim-p dsh-dim" d={line(a.pts, a.end, n - 1)} />}
          <path className="dsh-sim-s" d={sd} />
          <path className="dsh-sim-p" d={line(a.pts, 0, a.end)} />
          {labels.map(({ e, text, x, y, w, tx, ty }, i) => (
            <g key={i} className={e.end ? 'dsh-end' : undefined}>
              <circle className="dsh-sim-dot" cx={x} cy={y} r={e.end ? 5.5 : 4} />
              <rect className="dsh-sim-b" x={tx} y={ty} width={w} height={22} rx={7} />
              <text className="dsh-sim-t" x={tx + w / 2} y={ty + 15} textAnchor="middle">{text}</text>
            </g>
          ))}
        </svg>
      </div>
      <div className="dsh-sim-r num">
        <div className="dsh-on"><small>{t('tr2.rk.withRules')}</small><b className={tone(a.got)}>{rTxt(a.got)}</b></div>
        <div><small>{t('tr2.rk.noRules')}</small><b className={tone(b.got)}>{rTxt(b.got)}</b></div>
        <p>
          {Math.abs(df) < 0.02 ? t('tr2.rk.same') : df > 0 ? t('tr2.rk.more', { r: `${df.toFixed(2)}R` }) : t('tr2.rk.less', { r: `${(-df).toFixed(2)}R` })}
          <span>{t('tr2.rk.simNote')}</span>
        </p>
      </div>
    </article>
  )
}

/* ───────── 现在的持仓：下一步会被哪条规则动到 / what happens next ───────── */

export function nextOf(p: Position, c: AutoManageSettings | null, t: (k: string, o?: Record<string, unknown>) => string) {
  if (p.platform === false) return { r: null as number | null, text: t('tr2.rk.manual') }
  const entry = p.entryPrice, cur = p.currentPrice, sl = p.stopLoss || null
  if (!sl || !entry || !cur) return { r: null, text: t('tr2.rk.noSl') }
  const dir = p.side === 'BUY' ? 1 : -1
  if ((sl - entry) * dir >= 0) return { r: null, text: t('tr2.rk.locked') }
  const r = ((cur - entry) * dir) / Math.abs(entry - sl)
  if (!c || !c.enabled) return { r, text: t('tr2.rk.off') }
  const next = [
    c.beEnabled && { at: c.beTriggerR, text: t('tr2.rk.nextBe', { r: rTxt(c.beTriggerR) }) },
    c.ptpEnabled && { at: c.ptpTriggerR, text: t('tr2.rk.nextPs', { r: rTxt(c.ptpTriggerR), p: Math.round(c.ptpFraction * 100) }) },
    c.trailEnabled && { at: c.trailTriggerR, text: t('tr2.rk.nextTr', { r: rTxt(c.trailTriggerR) }) },
  ].filter((x): x is { at: number; text: string } => !!x && x.at > r).sort((x, y) => x.at - y.at)[0]
  if (next) return { r, text: next.text }
  if (c.trailEnabled && r >= c.trailTriggerR) return { r, text: t('tr2.rk.trOn', { d: `${c.trailDistanceR.toFixed(1)}R` }) }
  return { r, text: t('tr2.rk.nextNone') }
}

function Now({ cfg, dirty, locked }: { cfg: AutoManageSettings | null; dirty: boolean; locked: boolean }) {
  const { t } = useTranslation()
  const positions = usePositions()
  // 规则对全部账号生效，所以这里列全部账号的持仓；多个账号时每笔标上账号，免得以为是当前选的那个
  // Rules apply to every account, so every account's positions are listed; with several accounts each row names its account
  const multi = new Set(positions.map((p) => p.login)).size > 1
  const ticks = cfg?.enabled ? [cfg.beEnabled && cfg.beTriggerR, cfg.ptpEnabled && cfg.ptpTriggerR, cfg.trailEnabled && cfg.trailTriggerR].filter((x): x is number => typeof x === 'number') : []
  return (
    <article className="dsh-tile dsh-rk-now">
      <header className="dsh-tile-h"><h2>{t('tr2.rk.nowTitle')}</h2><span className="dsh-meta">{locked ? t('tr2.rk.nowLocked') : dirty ? t('tr2.rk.nowDirty') : t('tr2.rk.nowMeta')}</span></header>
      {positions.length === 0 ? (
        <p className="dsh-rk-none">{t('tr2.rk.nowNone')}</p>
      ) : (
        <ul className="dsh-rn">
          {positions.map((p) => {
            const n = nextOf(p, cfg, t)
            const hi = 2.2, lo = -1
            const w = (v: number) => `${(clamp((v - lo) / (hi - lo), 0, 1) * 100).toFixed(1)}%`
            return (
              <li key={`${p.login}:${p.ticket}`}>
                <SymbolLogo symbol={p.symbol} size={30} />
                <div className="dsh-rn-t">
                  <p>
                    <b>{displaySymbol(p.symbol)}</b>
                    <span className={cls('dsh-hx-sd', p.side === 'BUY' ? 'dsh-up' : 'dsh-down')}>{p.side === 'BUY' ? t('common.buy') : t('common.sell')}</span>
                    {n.r != null && <span className={cls('num', tone(n.r))}>{rTxt(n.r)}</span>}
                    {multi && p.login && <span className="dsh-rn-acct">#{p.login}</span>}
                  </p>
                  <small>{n.text}</small>
                  {n.r != null && (
                    <span dir="ltr" className="dsh-rn-b" aria-hidden="true">
                      <i className="dsh-rn-z" style={{ left: w(0) }} />
                      {ticks.map((x, i) => <i key={i} className="dsh-rn-k" style={{ left: w(x) }} />)}
                      <i className={cls('dsh-rn-n', tone(n.r))} style={{ left: w(n.r) }} />
                    </span>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </article>
  )
}

/* ───────── 规则 / rules ───────── */

// 滑杆 + 可直接输入的数值：拖动和输入改的是同一个值。输入按后端允许的范围（hard）卡住，失焦或回车生效，Esc 放弃；
// 输入超过滑杆右端时，滑杆右端跟着延长到这个值。
// A slider plus a typed value, both editing the same number. Typing is clamped to the server's range (hard), applied on
// blur or Enter, dropped on Esc; a value past the slider's end stretches the slider to it.
export function Slide({ label, value, min, max, step, hard, dp, unit, fmt, onChange }: {
  label: string; value: number; min: number; max: number; step: number
  hard: [number, number]; dp: number; unit: string
  fmt: (v: number) => string; onChange: (v: number) => void
}) {
  const hiV = Math.max(max, value)
  const [draft, setDraft] = useState<string | null>(null)
  const cancel = useRef(false)
  const txt = value.toFixed(dp)
  const commit = () => {
    const d = draft
    setDraft(null)
    if (cancel.current) { cancel.current = false; return }
    if (d == null) return
    const v = parseTyped(d, hard, dp)
    if (v != null) onChange(v)
  }
  const shown = draft ?? txt
  return (
    <div className="dsh-rk-s">
      <p>
        <span>{label}</span>
        <label className="dsh-rk-in">
          <input
            className="num"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            value={shown}
            aria-label={`${label} (${unit})`}
            style={{ width: `${Math.max(2, shown.length) + 0.4}ch` }}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setDraft(e.target.value.replace(/[^0-9.,]/g, ''))}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
              else if (e.key === 'Escape') { cancel.current = true; e.currentTarget.blur() }
            }}
          />
          <b aria-hidden="true">{unit}</b>
        </label>
      </p>
      <LqSlider
        className="dsh-rk-range"
        min={min}
        max={hiV}
        step={step}
        value={value}
        aria-label={label}
        valueText={fmt}
        onChange={(v) => onChange(Math.round(Math.round(v / step) * step * 10 ** dp) / 10 ** dp)}
      />
    </div>
  )
}

export default function Risk2({ isPro, scopeHint }: { isPro: boolean; scopeHint: string }) {
  const { t } = useTranslation()
  const [cfg, setCfg] = useState<AutoManageSettings | null>(null)
  const [saved, setSaved] = useState<AutoManageSettings | null>(null)
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const load = useCallback(() => {
    setLoadFailed(false)
    automationApi.getSettings().then((s) => { setCfg(s); setSaved(s) }).catch(() => setLoadFailed(true))
  }, [])
  // 非 PRO 也读一次：PRO 到期的用户总开关可能还存着「开」，要告诉他现在已暂停。
  // Non-PRO reads too: a lapsed PRO may still have the switch saved on; tell them it is paused.
  useEffect(() => {
    if (isPro) load()
    else automationApi.getSettings().then((s) => { setCfg(s); setSaved(s) }).catch(() => {})
  }, [isPro, load])

  const edit = (patch: Partial<AutoManageSettings>) => { setCfg((c) => (c ? { ...c, ...patch } : c)); setMsg(null) }
  const dirty = cfg != null && saved != null && (Object.keys(cfg) as (keyof AutoManageSettings)[]).some((k) => cfg[k] !== saved[k])
  async function save() {
    if (!cfg) return
    setSaving(true)
    setMsg(null)
    try {
      const u = await automationApi.putSettings(cfg)
      setCfg(u)
      setSaved(u)
      setMsg({ kind: 'ok', text: t('account.autoSaved') })
    } catch (err: unknown) {
      setMsg({ kind: 'err', text: err instanceof Error ? localizeApiError(err.message) : t('account.autoSaveError') })
    } finally {
      setSaving(false)
    }
  }

  // 推演和「现在的持仓」用的设置：没读到时用产品默认值演示（非 PRO 也能先试）
  // Settings for the simulator / next-step list; product defaults when none were read (non-PRO can try it)
  const demo: AutoManageSettings = cfg ?? { enabled: true, beEnabled: true, beTriggerR: 1, trailEnabled: true, trailTriggerR: 1.5, trailDistanceR: 1, ptpEnabled: false, ptpTriggerR: 1, ptpFraction: 0.5 }
  const simCfg = isPro ? demo : { ...demo, enabled: true }
  const off = !isPro || !cfg || !cfg.enabled
  const R = (v: number) => `${v.toFixed(1)}R`
  const rule = (key: 'be' | 'tr' | 'ps', name: string, line: string, on: boolean, toggle: (v: boolean) => void, body: JSX.Element) => (
    <article className={cls('dsh-tile dsh-rk-c', (!on || off) && 'dsh-is-off')} data-rk={key}>
      <header>
        <div><h2>{name}</h2><p>{line}</p></div>
        <Switch checked={on} onChange={toggle} disabled={off} aria-label={name} />
      </header>
      {on && !off && <div className="dsh-rk-ct">{body}</div>}
    </article>
  )

  return (
    <div className="dsh-rk-2">
      <div className="dsh-rk-l">
        {!isPro && (
          <article className="dsh-tile dsh-rk-lock">
            <span className="dsh-rk-lic" aria-hidden="true"><Ic n="lock" /></span>
            <div>
              <b>{t('tr2.rk.lockTitle')}</b>
              <small role={cfg?.enabled ? 'status' : undefined}>{cfg?.enabled ? t('account.autoPausedNotPro') : t('tr2.rk.lockBody')}</small>
            </div>
            <Link to={UPGRADE_CONTACT} className="dsh-btn dsh-primary">{t('nav.upgrade')}</Link>
          </article>
        )}
        {isPro && !cfg && loadFailed ? (
          <article className="dsh-tile dsh-rk-m" role="alert">
            <p className="dsh-is-down">{t('common.loadFailed')}</p>
            <button type="button" className="dsh-tbtn dsh-sm" onClick={load}>{t('connStatus.retry')}</button>
          </article>
        ) : isPro && !cfg ? (
          <>
            <div className="dsh-tile"><span className="skeleton" style={{ display: 'block', height: 44 }} /></div>
            <div className="dsh-tile"><span className="skeleton" style={{ display: 'block', height: 44 }} /></div>
          </>
        ) : (
          <>
            <article className={cls('dsh-tile dsh-rk-m', off && 'dsh-is-off')}>
              <div>
                <h2>{t('account.autoTitle')}</h2>
                <p>{t('account.autoScopeNote')}</p>
                <small>{scopeHint}</small>
              </div>
              <Switch checked={!!cfg?.enabled && isPro} onChange={(v) => edit({ enabled: v })} disabled={!isPro || !cfg} aria-label={t('account.autoEnable')} />
            </article>
            {rule('be', t('account.autoBe'), t('tr2.rk.beLine'), !!cfg?.beEnabled, (v) => edit({ beEnabled: v }),
              <Slide label={t('tr2.rk.beAt')} hard={[0.1, 10]} dp={1} unit="R" value={cfg?.beTriggerR ?? 1} min={0.1} max={5} step={0.1} fmt={R} onChange={(v) => edit({ beTriggerR: v })} />)}
            {rule('tr', t('account.autoTrail'), t('tr2.rk.trLine'), !!cfg?.trailEnabled, (v) => edit({ trailEnabled: v }),
              <>
                <Slide label={t('tr2.rk.trAt')} hard={[0.1, 10]} dp={1} unit="R" value={cfg?.trailTriggerR ?? 1.5} min={0.1} max={5} step={0.1} fmt={R} onChange={(v) => edit({ trailTriggerR: v })} />
                <Slide label={t('tr2.rk.trDist')} hard={[0.1, 10]} dp={1} unit="R" value={cfg?.trailDistanceR ?? 1} min={0.1} max={5} step={0.1} fmt={R} onChange={(v) => edit({ trailDistanceR: v })} />
              </>)}
            {rule('ps', t('account.autoPtp'), t('tr2.rk.psLine'), !!cfg?.ptpEnabled, (v) => edit({ ptpEnabled: v }),
              <>
                <Slide label={t('tr2.rk.psAt')} hard={[0.1, 10]} dp={1} unit="R" value={cfg?.ptpTriggerR ?? 1} min={0.1} max={5} step={0.1} fmt={R} onChange={(v) => edit({ ptpTriggerR: v })} />
                <Slide label={t('tr2.rk.psPct')} hard={[10, 90]} dp={0} unit="%" value={Math.round((cfg?.ptpFraction ?? 0.5) * 100)} min={10} max={90} step={5} fmt={(v) => `${v}%`} onChange={(v) => edit({ ptpFraction: v / 100 })} />
              </>)}
          </>
        )}
        <p className="dsh-rk-what"><b>{t('tr2.rk.rWhat')}</b>{t('account.autoHint')}</p>
        {isPro && cfg && (dirty || msg) && (
          <div className={cls('dsh-rk-save', !dirty && 'dsh-done')} role={msg?.kind === 'err' ? 'alert' : 'status'}>
            <p className={msg?.kind === 'err' ? 'dsh-is-down' : undefined}>{msg ? msg.text : t('tr2.rk.unsaved')}</p>
            {dirty && (
              <>
                <button type="button" className="dsh-tbtn" disabled={saving} onClick={() => { setCfg(saved); setMsg(null) }}>{t('tr2.rk.discard')}</button>
                <button type="button" className="dsh-btn dsh-primary" disabled={saving} onClick={save}>{saving ? t('account.autoSaving') : t('tr2.rk.save')}</button>
              </>
            )}
          </div>
        )}
      </div>
      <div className="dsh-rk-r">
        <Sim cfg={simCfg} />
        <Now cfg={simCfg} dirty={dirty} locked={!isPro} />
      </div>
    </div>
  )
}
