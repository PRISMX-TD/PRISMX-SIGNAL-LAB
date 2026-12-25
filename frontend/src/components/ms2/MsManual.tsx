// 自定义策略 ·「手动」页签（2026-12-21，样稿 assets/strat-manual.js）。
// 手动策略 = 自己的打法起个名字 + 一段可选的规则说明。不出信号；下单时贴上，交易页按它算成绩。
// 卡片上的成绩是当前账号近 90 天已平仓的单（和交易页「历史」里按策略看的数对得上）。
//
// Strategies page, "Manual" tab: a name for one of the user's own setups plus optional rules. No signals;
// tagged when ordering, scored on the trade page. Card figures: the current account's last 90 days.
import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import type { ManualStrategy, MT5Account } from '../../api/types'
import { localizeApiError } from '../../api/utils'
import ConfirmModal from '../ui/ConfirmModal'
import AcctPick from '../tr2/AcctPick'
import { useCurrentAccount } from '../dash2/data'
import Ic from '../dash2/Ic'
import { PLUS, StratDialog, TRASH } from '../msc2/StratParts'
import {
  MS_COLORS, MS_MIN_SAMPLE, MS_NAME_MAX, MS_RULES_MAX, msActive, msCreate, msPerf, msRemove, msUpdate, useManualStrategies,
} from '../../utils/manualStrategies'
import { useMsTrades, type MsRow } from '../../utils/hooks/useMsTrades'
import { NONE } from './MsPick'
import { UPGRADE_CONTACT } from '../../utils/upgradeContact'

const DAYS = 90
const usd = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const tone = (v: number) => (v > 0 ? 'dsh-up' : v < 0 ? 'dsh-down' : undefined)
const rTxt = (v: number, d = 2) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(d)}R`
const ARCH = <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="4" rx="1" /><path d="M5.5 8.5V19h13V8.5M10 12.5h4" /></svg>

/** 累计 R 的小曲线 / running total of R */
export function MsSpark({ curve, color, w = 240, h = 40 }: { curve: number[]; color: string; w?: number; h?: number }) {
  if (curve.length < 2) return <svg className="dsh-ms-sp" viewBox={`0 0 ${w} ${h}`} aria-hidden="true"><path d={`M0 ${h / 2}H${w}`} stroke="rgba(255,255,255,.16)" strokeDasharray="3 4" /></svg>
  const pts = [0, ...curve], lo = Math.min(...pts), hi = Math.max(...pts), span = hi - lo || 1
  const xy = pts.map((v, i) => [(i / (pts.length - 1)) * w, h - 3 - ((v - lo) / span) * (h - 6)])
  const d = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join('')
  const zero = h - 3 - ((0 - lo) / span) * (h - 6)
  return (
    <svg className="dsh-ms-sp" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <path d={`M0 ${zero.toFixed(1)}H${w}`} stroke="rgba(255,255,255,.14)" strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />
      <path d={d} fill="none" stroke={color} strokeWidth="1.8" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

function ago(t: (k: string, o?: Record<string, unknown>) => string, ms: number) {
  const d = Math.floor((Date.now() - ms) / 86400000)
  return d <= 0 ? t('ms2.today') : d === 1 ? t('ms2.yesterday') : t('ms2.daysAgo', { n: d })
}

function Card({ s, rows, index, onEdit, onArchive, onOpen }: {
  s: ManualStrategy; rows: MsRow[] | null; index: number; onEdit: () => void; onArchive: () => void; onOpen: () => void
}) {
  const { t } = useTranslation()
  const mine = rows ? rows.filter((x) => x.strategyId === s.id) : []
  const p = msPerf(mine)
  const last = mine.reduce((a, x) => Math.max(a, x.closeMs), 0)
  const few = p.n < MS_MIN_SAMPLE
  const sumR = p.curve.length ? p.curve[p.curve.length - 1] : null
  return (
    <article className="dsh-tile dsh-cs-c dsh-ms-c" style={{ '--ms': s.color, '--i': Math.min(index, 5) } as CSSProperties}>
      <header className="dsh-ms-ch">
        <i className="dsh-ms-dot" aria-hidden="true" />
        <div>
          <h2 title={s.name}>{s.name}</h2>
          <p className="num">{rows == null ? t('common.loading') : p.n ? t('ms2.cardSub', { d: DAYS, n: p.n, ago: ago(t, last) }) : t('ms2.cardNone')}</p>
        </div>
        <button className="dsh-cs-del" type="button" onClick={onArchive} aria-label={t('ms2.archiveAria', { name: s.name })} title={t('ms2.archive')} aria-haspopup="dialog">{ARCH}</button>
      </header>
      {s.rules
        ? <p className="dsh-ms-rule">{s.rules}</p>
        : <p className="dsh-ms-rule dsh-is-empty">{t('ms2.noRules')}<button type="button" className="dsh-ms-link" onClick={onEdit} aria-haspopup="dialog">{t('ms2.writeRules')}</button></p>}
      {p.n ? (
        <>
          <div className="dsh-ms-cv">
            <p><span>{t('ms2.cum')}</span><b className="num">{sumR == null || p.avgR == null ? '–' : rTxt(sumR, 1)}</b></p>
            <MsSpark curve={p.curve} color={s.color} />
          </div>
          <dl className="dsh-cs-dl dsh-ms-dl num">
            <div><dt>{t('ms2.rate')}</dt><dd>{few ? <span className="dsh-dim">{t('ms2.thin')}</span> : `${Math.round(p.rate * 100)}%`}</dd></div>
            <div><dt>{t('ms2.avgR')}</dt><dd>{p.avgR == null ? '–' : rTxt(p.avgR)}</dd></div>
            <div><dt>{t('ms2.net')}</dt><dd className={tone(p.net)}>{usd(p.net)}</dd></div>
          </dl>
          {few && <p className="dsh-ms-few num">{t('ms2.few', { n: MS_MIN_SAMPLE - p.n })}</p>}
        </>
      ) : (
        <div className="dsh-ms-zero"><p>{t('ms2.zero', { name: s.name })}</p></div>
      )}
      <footer>
        <button className="dsh-tbtn" type="button" onClick={onOpen} disabled={!p.n}>{t('ms2.seeAll')}</button>
        <button className="dsh-tbtn dsh-line" type="button" onClick={onEdit} aria-haspopup="dialog">{t('ms2.edit')}</button>
      </footer>
    </article>
  )
}

function Editor({ s, used, onClose }: { s: ManualStrategy | null; used: string[]; onClose: (saved?: string) => void }) {
  const { t } = useTranslation()
  const [name, setName] = useState(s?.name ?? '')
  const [color, setColor] = useState(s?.color ?? (MS_COLORS.find((c) => !used.includes(c)) ?? MS_COLORS[0]))
  const [rules, setRules] = useState(s?.rules ?? '')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const n = name.trim()
    if (!n) { setErr(t('ms2.errName')); return }
    setBusy(true)
    try {
      if (s) await msUpdate(s.id, { name: n, color, rules: rules.trim() })
      else await msCreate({ name: n, color, rules: rules.trim() })
      onClose(n)
    } catch (x) {
      const m = x instanceof Error ? x.message : ''
      setErr(m === 'duplicate_name' ? t('ms2.errDup', { name: n }) : m === 'limit_reached' ? t('ms2.errFull') : m ? localizeApiError(m) : t('common.error'))
      setBusy(false)
    }
  }
  return (
    <StratDialog title={s ? t('ms2.editTitle') : t('ms2.newTitle')} onClose={() => onClose()} width={460}>
      <form className="dsh-ms-ed" onSubmit={submit} noValidate>
        <label className="dsh-ms-f">
          <span>{t('ms2.name')}</span>
          <input autoFocus maxLength={MS_NAME_MAX} autoComplete="off" placeholder={t('ms2.namePh')} value={name} onChange={(e) => { setName(e.target.value); if (err) setErr('') }} />
          <small className="num">{name.length} / {MS_NAME_MAX}</small>
        </label>
        {err && <p className="dsh-ms-err" role="alert">{err}</p>}
        <div className="dsh-ms-f">
          <span id="dsh-ms-cl">{t('ms2.color')}</span>
          <div className="dsh-ms-sw" role="radiogroup" aria-labelledby="dsh-ms-cl">
            {MS_COLORS.map((c, i) => (
              <button key={c} type="button" role="radio" aria-checked={c === color} aria-label={t('ms2.colorN', { n: i + 1 })} style={{ '--ms': c } as CSSProperties} onClick={() => setColor(c)} />
            ))}
          </div>
        </div>
        <label className="dsh-ms-f">
          <span>{t('ms2.rules')}<em>{t('ms2.optional')}</em></span>
          <textarea rows={4} maxLength={MS_RULES_MAX} placeholder={t('ms2.rulesPh')} value={rules} onChange={(e) => setRules(e.target.value)} />
        </label>
        <p className="dsh-ms-tip">{t('ms2.edTip')}{s ? ` ${t('ms2.edTipEdit')}` : ''}</p>
        <footer>
          <button className="dsh-tbtn dsh-line" type="button" onClick={() => onClose()}>{t('common.cancel')}</button>
          <button className="dsh-tbtn dsh-go" type="submit" disabled={busy}>{busy ? t('common.processing') : s ? t('common.save') : t('ms2.create')}</button>
        </footer>
      </form>
    </StratDialog>
  )
}

type Ask = { kind: 'archive' | 'delete'; s: ManualStrategy; n: number }

export default function MsManual({ accounts, isPro, notify, newReq }: {
  accounts: MT5Account[]; isPro: boolean; notify: (msg: string, kind?: 'success' | 'error') => void
  /** 页头「新建」每按一次加 1 / bumped by the page head's New button */
  newReq: number
}) {
  const { t } = useTranslation()
  const nav = useNavigate()
  const ms = useManualStrategies()
  const { acct, login, choose } = useCurrentAccount(accounts)
  const { rows } = useMsTrades(acct ? login : null, DAYS)
  const [ed, setEd] = useState<ManualStrategy | 'new' | null>(null)
  const [ask, setAsk] = useState<Ask | null>(null)
  const [busy, setBusy] = useState(false)
  const [askErr, setAskErr] = useState('')
  const active = msActive(ms)
  const arch = ms.items.filter((s) => s.archived)
  const full = active.length >= ms.limit
  const untagged = rows ? rows.filter((x) => x.manual && !x.strategyId).length : 0
  const count = (id: string) => (rows ? rows.filter((x) => x.strategyId === id).length : 0)
  const toTrades = (ms2: string) => nav('/orders', { state: { tab: 'performance', ms: ms2 } })
  const openNew = () => { if (full) { notify(t('ms2.fullToast', { n: ms.limit }), 'error'); return } setEd('new') }
  const seen = useRef(newReq)
  useEffect(() => { if (newReq !== seen.current) { seen.current = newReq; openNew() } })

  const runAsk = async () => {
    if (!ask) return
    setBusy(true); setAskErr('')
    try {
      if (ask.kind === 'archive') { await msUpdate(ask.s.id, { archived: true }); notify(t('ms2.archived1', { name: ask.s.name })) }
      else { await msRemove(ask.s.id); notify(t('ms2.deleted1', { name: ask.s.name })) }
      setAsk(null)
    } catch (x) { setAskErr(x instanceof Error ? x.message : t('common.error')) }
    setBusy(false)
  }
  const restore = async (s: ManualStrategy) => {
    if (full) { notify(t('ms2.fullRestore', { n: ms.limit }), 'error'); return }
    try { await msUpdate(s.id, { archived: false }); notify(t('ms2.restored1', { name: s.name })) } catch (x) { notify(x instanceof Error && x.message !== 'limit_reached' ? x.message : t('ms2.fullRestore', { n: ms.limit }), 'error') }
  }

  return (
    <>
      {accounts.length > 1 && (
        <div className="dsh-ms-acct"><span>{t('ms2.acctNote', { d: DAYS })}</span><AcctPick accounts={accounts} selected={login} onChoose={choose} /></div>
      )}
      {!ms.loaded ? (
        <div className="dsh-cs-grid" aria-busy="true">{[0, 1].map((i) => <div key={i} className="dsh-tile dsh-cs-c dsh-cs-sk" aria-hidden="true"><i /><i /><i /><i /></div>)}</div>
      ) : !active.length && !arch.length ? (
        <>
          <section className="dsh-tile dsh-cs-how dsh-ms-how" aria-label={t('ms2.howAria')}>
            <ol>
              {[1, 2, 3].map((k) => (
                <li key={k}><span className="dsh-ms-n num">{k}</span><h2>{t(`ms2.how${k}`)}</h2><p>{t(`ms2.how${k}Text`)}</p></li>
              ))}
            </ol>
          </section>
          <div className="dsh-cs-start"><button className="dsh-tbtn dsh-go dsh-lg" type="button" onClick={openNew} aria-haspopup="dialog">{t('ms2.first')}</button></div>
        </>
      ) : (
        <div className="dsh-cs-grid">
          {active.map((s, i) => (
            <Card key={s.id} s={s} rows={rows} index={i} onEdit={() => setEd(s)} onOpen={() => toTrades(s.id)}
              onArchive={() => { setAskErr(''); setAsk({ kind: 'archive', s, n: count(s.id) }) }} />
          ))}
          {full ? (
            <article className="dsh-cs-c dsh-cs-slot dsh-ms-slot">
              <div>
                <h2>{t('ms2.fullTitle', { n: ms.limit })}</h2>
                <p>{isPro ? t('ms2.fullPro', { n: ms.limit }) : t('ms2.fullFree', { n: ms.limit })}</p>
                {!isPro && <button className="dsh-tbtn dsh-go" type="button" onClick={() => nav(UPGRADE_CONTACT)}>{t('nav.upgrade')}</button>}
              </div>
            </article>
          ) : (
            <article className="dsh-cs-c dsh-cs-slot dsh-ms-slot">
              <div>
                <span className="dsh-cs-plus">{PLUS}</span>
                <h2>{t('ms2.slotTitle')}</h2>
                <p>{t('ms2.slotText')}</p>
                <button className="dsh-tbtn" type="button" onClick={openNew} aria-haspopup="dialog">{t('ms2.newTitle')}</button>
              </div>
            </article>
          )}
        </div>
      )}

      {untagged > 0 && active.length > 0 && (
        <div className="dsh-cs-note dsh-ms-un">
          <p>{t('ms2.untaggedNote', { n: untagged })}</p>
          <button className="dsh-tbtn dsh-sm" type="button" onClick={() => toTrades(NONE)}>{t('ms2.tagNow')}</button>
        </div>
      )}

      {arch.length > 0 && (
        <details className="dsh-tile dsh-ms-arch">
          <summary><span>{t('ms2.archivedTitle')}</span><b className="num">{arch.length}</b><small>{t('ms2.archivedSub')}</small><Ic n="chevd" /></summary>
          <ul>
            {arch.map((s) => {
              const p = msPerf(rows ? rows.filter((x) => x.strategyId === s.id) : [])
              return (
                <li key={s.id}>
                  <span className="dsh-ms-chip" style={{ '--ms': s.color } as CSSProperties}><i aria-hidden="true" /><span>{s.name}</span></span>
                  <span className="num">{t('ms2.nTrades', { n: p.n })} · <b className={tone(p.net)}>{usd(p.net)}</b></span>
                  <button className="dsh-tbtn dsh-sm" type="button" onClick={() => { void restore(s) }}>{t('ms2.restore')}</button>
                  <button className="dsh-cs-del" type="button" onClick={() => { setAskErr(''); setAsk({ kind: 'delete', s, n: count(s.id) }) }} aria-label={t('ms2.deleteAria', { name: s.name })} title={t('ms2.delete')} aria-haspopup="dialog">{TRASH}</button>
                </li>
              )
            })}
          </ul>
        </details>
      )}

      {ed && (
        <Editor s={ed === 'new' ? null : ed} used={ms.items.map((x) => x.color)}
          onClose={(saved) => { const was = ed; setEd(null); if (saved) notify(was === 'new' ? t('ms2.created1', { name: saved }) : t('ms2.saved1', { name: saved })) }} />
      )}
      {ask && (
        <ConfirmModal
          title={ask.kind === 'archive' ? t('ms2.archiveTitle', { name: ask.s.name }) : t('ms2.deleteTitle', { name: ask.s.name })}
          message={ask.kind === 'archive' ? t('ms2.archiveText') : `${ask.n ? t('ms2.deleteTextN', { n: ask.n }) : ''}${t('ms2.deleteText')}`}
          confirmLabel={ask.kind === 'archive' ? t('ms2.archive') : t('ms2.delete')}
          danger={ask.kind === 'delete'}
          busy={busy}
          onConfirm={() => { void runAsk() }}
          onCancel={() => setAsk(null)}
        >
          {askErr && <p className="mt-3 text-sm text-down" role="alert">{askErr}</p>}
        </ConfirmModal>
      )}
    </>
  )
}

