// 2.0 交易报告最上面的「交易人格」整块（样稿 03 页面样稿/交易.html 的交易报告页签，assets/persona.js）。
// 骨架照原版 PersonaPage：家族色的舞台、插画（手办 / 海报）、大称号、点评、四个主轴、走向。
// 合并掉重复的：四个字母搬到四个主轴上（字母填到多满就是偏得多明显）；走向画成「上月 → 现在 → 下月」三张小像，
// 每条主轴上再用空心圈标出此刻的位置。家族色只在这一块里用。
// 另外两种样子：还没解锁（四个灰人影 + 解锁进度）、只有模拟盘（模拟盘预览或开通实盘的钩子）。
// 「16 种人格」弹窗（图鉴 + 怎么算的）也在这里，停在屏幕正中，从按下的按钮里飞出来。
//
// 2.0 persona block at the top of the trading report (sample assets/persona.js). The skeleton follows the original
// PersonaPage: family-tinted stage, art (voxel / poster), big title, roast, four axes and the outlook. Letters live on
// the axes (fill = how strong), the outlook is three faces (last month → now → next month) and each axis marks where
// it stands right now with a hollow ring. Also the locked and demo-only states, and the "16 personas" dialog.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import type { Persona, PersonaAxisKey, PersonaOutlook, PersonaProgress } from '../../api/personaTypes'
import { useDialogA11y } from '../../utils/useDialogA11y'
import { useBackToClose } from '../../utils/useBackToClose'
import Ic from '../dash2/Ic'
import { num, pct, type T } from './fmt'
import { AXES, FAMILY_COLOR, PERSONA_CODES, artUrl, familyOf, type ArtStyle } from './personaMeta'

const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))
const calm = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

/** 家族色三个变量 / the three family-colour variables */
export function famTint(code: string): CSSProperties {
  const f = FAMILY_COLOR[familyOf(code)]
  return { '--fam': f.main, '--fam-k': f.dark, '--fam-d': f.deep } as CSSProperties
}
/** 两个人格差哪几个字母（[原来的极, 变成的极]）/ which letters differ between two codes */
function turn(a: string, b: string): [string, string][] {
  const o: [string, string][] = []
  for (let i = 0; i < 4; i++) if (a[i] !== b[i]) o.push([a[i], b[i]])
  return o
}
const TEASE = ['AGLZ', 'AXQM', 'RGQZ', 'RXQM']

export type HeroMode = 'ok' | 'lock' | 'none' | 'demo'
export interface HeroProps {
  mode: HeroMode
  persona?: Persona | null          // ok：正式 / 初测人格；demo：模拟盘预览出来的人格
  was?: string | null               // 上个月的人格 / last month's code
  outlook?: PersonaOutlook | null   // 如果今天结算 / if the month closed today
  months?: [string, string, string] // 上月、本月、下月的名字 / last, this and next month labels
  progress?: PersonaProgress | null // lock：实盘解锁进度；none：模拟盘上的进度 / unlock progress
  style: ArtStyle
  onStyle: (s: ArtStyle) => void
  onShare?: () => void
  sharing?: boolean
  client?: boolean
  onBook: (from: HTMLElement, code?: string) => void
}

function axisFact(t: T, key: PersonaAxisKey, ax: Persona['axes'][PersonaAxisKey] | undefined) {
  if (!ax) return ''
  if (key === 'judge') return t('persona.axes.judge.fact', { p: pct(ax.share) })
  if (key === 'risk') return t('persona.axes.risk.fact', { r: num(ax.holdRatio, 1), p: num(ax.payoff, 2) })
  if (key === 'tempo') return t('persona.axes.tempo.fact', { m: num(ax.medianHoldMin, 1), n: num(ax.perDay, 1) })
  return t('persona.axes.manage.fact', { p: pct(ax.share) })
}

/* 鼠标在舞台上移动时插画跟着轻微转（原版就有）；触屏没有 / the art tilts with the mouse (as in the original) */
function useTilt<E extends HTMLElement>() {
  const ref = useRef<E>(null)
  useEffect(() => {
    const el = ref.current
    if (!el || calm() || !window.matchMedia?.('(hover: hover) and (pointer: fine)').matches) return
    let raf = 0, x = 0, y = 0
    const go = () => { raf = 0; el.style.setProperty('--tx', x.toFixed(3)); el.style.setProperty('--ty', y.toFixed(3)) }
    const move = (e: PointerEvent) => { const r = el.getBoundingClientRect(); x = ((e.clientX - r.left) / r.width - 0.5) * 2; y = ((e.clientY - r.top) / r.height - 0.5) * 2; if (!raf) raf = requestAnimationFrame(go) }
    const leave = () => { x = 0; y = 0; if (!raf) raf = requestAnimationFrame(go) }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerleave', leave)
    return () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerleave', leave); if (raf) cancelAnimationFrame(raf) }
  }, [])
  return ref
}

/* 主轴滚到眼前才「填字母」、数字从 0 数上去，只一次 / the axes fill and count up once, when scrolled into view */
function useReveal<E extends HTMLElement>(): [React.RefObject<E>, 'wait' | 'in' | 'now'] {
  const ref = useRef<E>(null)
  const [st, setSt] = useState<'wait' | 'in' | 'now'>(() => (calm() || typeof IntersectionObserver === 'undefined' ? 'now' : 'wait'))
  useEffect(() => {
    const el = ref.current
    if (!el || st !== 'wait') return
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { io.disconnect(); setSt('in') } }, { rootMargin: '0px 0px -8% 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [st])
  return [ref, st]
}
function CountUp({ to, i, st }: { to: number; i: number; st: 'wait' | 'in' | 'now' }) {
  const run = st === 'in'
  const [v, setV] = useState(st === 'now' ? to : 0)
  useEffect(() => {
    if (st === 'wait') return
    if (!run) { setV(to); return }
    let raf = 0
    const t0 = performance.now() + i * 90
    const f = (now: number) => { const p = clamp((now - t0) / 900, 0, 1); setV(Math.round(to * (1 - Math.pow(1 - p, 4)))); if (p < 1) raf = requestAnimationFrame(f) }
    raf = requestAnimationFrame(f)
    return () => cancelAnimationFrame(raf)
  }, [to, i, run, st])
  return <>{v}</>
}

function ArtSwitch({ style, onStyle, className }: { style: ArtStyle; onStyle: (s: ArtStyle) => void; className?: string }) {
  const { t } = useTranslation()
  return (
    <div className={cls('dsh-sgm dsh-sm', className)} role="group" aria-label={t('persona.art.label')}>
      {(['voxel', 'poster'] as ArtStyle[]).map((s) => (
        <button key={s} type="button" aria-pressed={s === style} onClick={() => onStyle(s)}>{t(`persona.art.${s}`)}</button>
      ))}
    </div>
  )
}

function Prog({ k, have, need }: { k: string; have: number; need: number }) {
  const ok = have >= need
  return (
    <li className={ok ? 'dsh-ok' : undefined}>
      <p><span>{k}</span><b className="num">{Math.min(have, need)} / {need}{ok && <Ic n="check" />}</b></p>
      <span className="dsh-ps-pb" aria-hidden="true"><i style={{ width: `${(clamp(need ? have / need : 0, 0, 1) * 100).toFixed(1)}%` }} /></span>
    </li>
  )
}

export function PersonaHero(p: HeroProps) {
  const { t } = useTranslation()
  const tilt = useTilt<HTMLDivElement>()
  const [axRef, rv] = useReveal<HTMLOListElement>()
  const lit = (p.mode === 'ok' || p.mode === 'demo') && !!p.persona
  const code = lit ? p.persona!.code : ''
  const name = (c: string) => t(`persona.types.${c}.title`)
  const pv = p.mode === 'demo'
  const bind = <Link className="dsh-btn dsh-primary" to="/bind">{t('tr2.ps.bind')}</Link>
  const bookBtn = (label: string) => (
    <button className="dsh-tbtn" type="button" aria-haspopup="dialog" onClick={(e) => p.onBook(e.currentTarget, code || undefined)}>{label}</button>
  )

  // 走向：上月 → 现在 → 下月预计 / outlook faces
  const next = p.outlook?.code ?? null
  const face = (c: string, k: string, kind: 'was' | 'me' | 'next') => (
    <li className={`dsh-ps-${kind}`}>
      <button type="button" aria-haspopup="dialog" aria-label={t('tr2.ps.faceAria', { k, name: name(c) })} style={famTint(c)} onClick={(e) => p.onBook(e.currentTarget, c)}>
        <img src={artUrl(c, p.style)} alt="" width={84} height={97} />
      </button>
      <b>{name(c)}</b>
      <small className="num">{k}</small>
    </li>
  )
  const link = (a: string, b: string, isNext: boolean) => {
    const tt = turn(a, b)
    return (
      <li className={cls('dsh-ps-ln', isNext && 'dsh-is-next', tt.length > 0 && 'dsh-is-turn')} aria-hidden="true">
        <i /><em>{tt.length ? tt.map((x) => t(`persona.pole.${x[1]}`)).join(t('tr2.ps.sep')) : t('tr2.ps.same')}</em>
      </li>
    )
  }
  const ms = p.months ?? ['', '', '']

  let way: ReactNode
  if (p.mode === 'ok' && p.persona) {
    way = (
      <div className="dsh-ps-way">
        <h3>{t('tr2.ps.way')}</h3>
        <ol>
          {p.was && face(p.was, ms[0], 'was')}
          {p.was && link(p.was, code, false)}
          {face(code, ms[1], 'me')}
          {next && link(code, next, true)}
          {next && face(next, t('tr2.ps.nextOf', { m: ms[2] }), 'next')}
        </ol>
        {next && <p>{next === code ? t('persona.outlook.same', { name: name(code) }) : t('persona.outlook.changed', { from: name(code), to: name(next) })}</p>}
        {next && <small className="num">{t('persona.outlook.note')}</small>}
      </div>
    )
  } else {
    const r = p.progress
    const demoProg = p.mode === 'none' && !!r
    way = (
      <div className="dsh-ps-way">
        <h3>{pv ? t('tr2.ps.realNeed') : demoProg ? t('tr2.ps.demoFirst') : t('tr2.ps.progress')}</h3>
        {!pv && (
          <ul className="dsh-ps-pg">
            <Prog k={demoProg ? t('tr2.ps.demoActions') : t('persona.locked.actions')} have={r?.actions ?? 0} need={r?.actionsNeed ?? 20} />
            <Prog k={t('persona.locked.days')} have={r?.days ?? 0} need={r?.daysNeed ?? 3} />
          </ul>
        )}
        {pv ? <p>{t('tr2.ps.demoNext')}</p> : demoProg ? <p>{t('persona.preview.progressLead')}</p> : null}
        {r?.needMore && <p>{t('persona.locked.needMore')}</p>}
        <small>{t('persona.locked.actionHelp')}</small>
      </div>
    )
  }

  let who: ReactNode
  if (lit && p.persona) {
    const pe = p.persona
    who = (
      <div className="dsh-ps-who">
        <p className="dsh-ps-fam"><i aria-hidden="true" />{t(`persona.family.${familyOf(code)}`)}</p>
        <h2>{name(code)}</h2>
        <p className="dsh-ps-say">{t(`persona.types.${code}.say`)}</p>
        <p className="dsh-ps-meta num">
          {pv ? <><span className="dsh-on">{t('persona.preview.pill')}</span><span>{t('tr2.ps.demoN', { n: pe.positions })}</span></>
            : !pe.provisional ? <><span className="dsh-on">{t('tr2.ps.formal')}</span><span>{t('tr2.ps.formalN', { n: pe.positions })}</span></>
              : <><span className="dsh-on">{t('tr2.ps.early')}</span><span>{t('tr2.ps.earlyN', { n: pe.positions, need: 50 })}</span></>}
        </p>
        <div className="dsh-ps-act">
          {pv ? <>{!p.client && bind}{p.onShare && <button className="dsh-tbtn" type="button" aria-haspopup="dialog" disabled={p.sharing} onClick={p.onShare}>{p.sharing ? t('share.generating') : t('tr2.ps.sharePv')}</button>}</>
            : p.onShare && <button className="dsh-btn dsh-primary" type="button" aria-haspopup="dialog" disabled={p.sharing} onClick={p.onShare}>{p.sharing ? t('share.generating') : t('persona.share.button')}</button>}
          {bookBtn(t('tr2.ps.book'))}
        </div>
        <p className="dsh-ps-note">{pv ? t('tr2.ps.notePv') : t('persona.window')}</p>
      </div>
    )
  } else {
    const none = p.mode === 'none'
    who = (
      <div className="dsh-ps-who dsh-is-lock">
        <p className="dsh-ps-fam"><i aria-hidden="true" />{t('tr2.ps.lockFam')}</p>
        <h2>{p.client ? t(none ? 'persona.client.demo' : 'persona.client.locked') : t(none ? 'persona.demo.title' : 'persona.locked.title')}</h2>
        <p className="dsh-ps-say">{t(none ? 'persona.demo.lead' : 'persona.locked.lead')}</p>
        <div className="dsh-ps-act">
          {none && !p.client && bind}
          {bookBtn(t('tr2.ps.bookAll'))}
        </div>
      </div>
    )
  }

  const axes = (
    <ol ref={axRef} className={cls('dsh-ps-ax', rv !== 'wait' && 'dsh-is-in', rv === 'now' && 'dsh-is-now')} aria-label={t('persona.axes.title')}>
      {AXES.map((a, i) => {
        const L = a.poles[0], R = a.poles[1]
        const help = t(`persona.axes.${a.key}.help`)
        if (!lit || !p.persona) {
          return (
            <li key={a.key} className="dsh-is-q">
              <p className="dsh-ps-an">{t(`persona.axes.${a.key}.name`)}</p>
              <p className="dsh-ps-ap"><b>{t(`persona.pole.${L}`)}</b><span>{t('tr2.ps.or')}</span><b>{t(`persona.pole.${R}`)}</b></p>
              <span className="dsh-ps-l" aria-hidden="true"><i>?</i></span>
              <p className="dsh-ps-fa">{help}</p>
            </li>
          )
        }
        const ax = p.persona.axes[a.key]
        const v = clamp(ax?.value ?? 50, 2, 98)
        const rt = v >= 50
        const l = rt ? R : L
        const pc = Math.round(rt ? v : 100 - v)
        const nowRaw = p.outlook?.axes?.[a.key]?.value
        const now = nowRaw == null ? v : clamp(nowRaw, 2, 98)
        const d = Math.round(now - v)
        const flip = (now >= 50) !== rt
        return (
          <li key={a.key} className={flip ? 'dsh-is-flip' : undefined} style={{ '--i': i } as CSSProperties}>
            <p className="dsh-ps-an" title={help} tabIndex={0}>{t(`persona.axes.${a.key}.name`)}</p>
            <p className="dsh-ps-ap"><b className="num"><CountUp to={pc} i={i} st={rv} /><small>%</small></b><span>{t(`persona.pole.${l}`)}</span></p>
            <span className="dsh-ps-l" aria-hidden="true" style={{ '--f': `${pc}%` } as CSSProperties}><i>{l}</i><b>{l}</b></span>
            <span className="dsh-ps-tr" role="img" aria-label={`${t(`persona.pole.${L}`)} ${Math.round(100 - v)}, ${t(`persona.pole.${R}`)} ${Math.round(v)}`}>
              <i style={{ left: `${rt ? 50 : v}%`, width: `${Math.max(1, Math.abs(v - 50)).toFixed(1)}%`, transformOrigin: rt ? 'left' : 'right' }} />
              {d !== 0 && <u style={{ left: `${now}%` }} />}
              <s style={{ left: `${v}%` }} />
            </span>
            <p className="dsh-ps-po" aria-hidden="true"><span className={rt ? undefined : 'dsh-on'}>{t(`persona.pole.${L}`)}</span><span className={rt ? 'dsh-on' : undefined}>{t(`persona.pole.${R}`)}</span></p>
            <p className="dsh-ps-fa num">{axisFact(t, a.key, ax)}</p>
            {p.mode === 'ok' && p.outlook && (
              <p className="dsh-ps-dr num">
                {d ? <><i aria-hidden="true" />{flip ? <b>{t('tr2.ps.flipTo', { pole: t(`persona.pole.${rt ? L : R}`) })}</b> : <b><span>{t('tr2.ps.nowWord')}</span>{t('persona.outlook.drift', { pole: t(`persona.pole.${d > 0 ? R : L}`), n: Math.abs(d) })}</b>}</> : t('tr2.ps.sameAsStart')}
              </p>
            )}
          </li>
        )
      })}
    </ol>
  )

  return (
    <section className={cls('dsh-ps', lit ? `dsh-is-${p.style}` : 'dsh-is-lock')} aria-label={t('tr2.ps.aria')} style={lit ? famTint(code) : undefined}>
      <div ref={tilt} className="dsh-ps-top">
        {lit ? (
          <div className="dsh-ps-fig">
            <div className="dsh-ps-art"><img key={`${code}${p.style}`} src={artUrl(code, p.style)} alt={t('tr2.ps.artAlt', { name: name(code) })} width={300} height={345} /></div>
            <ArtSwitch style={p.style} onStyle={p.onStyle} className="dsh-ps-sty" />
          </div>
        ) : (
          <div className="dsh-ps-fig dsh-ps-tease" aria-hidden="true">
            {TEASE.map((c) => <img key={c} src={artUrl(c, 'voxel')} alt="" width={150} height={172} />)}
          </div>
        )}
        {who}
        {way}
      </div>
      {axes}
    </section>
  )
}

/* ═════════ 「16 种人格」弹窗 / the 16-persona dialog ═════════ */

function Dlg({ open, onClose, from, label, width, children }: { open: boolean; onClose: () => void; from: HTMLElement | null; label: string; width: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useDialogA11y(ref, onClose, { open, initialFocus: 'container' })
  useBackToClose(open, onClose)
  const [fly, setFly] = useState<CSSProperties>({})
  useLayoutEffect(() => {
    if (!open || !from) { setFly({}); return }
    const r = from.getBoundingClientRect()
    setFly({ '--fx': `${Math.round(r.left + r.width / 2 - window.innerWidth / 2)}px`, '--fy': `${Math.round(r.top + r.height / 2 - window.innerHeight / 2)}px` } as CSSProperties)
  }, [open, from])
  if (!open) return null
  return createPortal(
    <div className="dsh dsh-trd-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div ref={ref} className="gl dsh-trd-dlg" role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} style={{ width: `min(${width}px, calc(100vw - 24px))`, ...fly }}>
        {children}
      </div>
    </div>,
    document.body,
  )
}

const ROW = ['AG', 'AX', 'RG', 'RX']
const COL = ['LZ', 'LM', 'QZ', 'QM']

export function PersonaBook({ open, from, start, mine, style, onClose }: {
  open: boolean; from: HTMLElement | null; start: string; mine: string | null; style: ArtStyle; onClose: () => void
}) {
  const { t } = useTranslation()
  const [tab, setTab] = useState<'all' | 'how'>('all')
  const [code, setCode] = useState(start)
  const detailRef = useRef<HTMLElement>(null)
  useEffect(() => { if (open) { setTab('all'); setCode(start) } }, [open, start])
  const name = (c: string) => t(`persona.types.${c}.title`)
  const pick = (c: string) => {
    setCode(c)
    // 手机上图鉴在下面：点了滚回顶上看详情 / on phones the grid is below the detail: scroll back up
    if (window.innerWidth < 761) detailRef.current?.closest('.dsh-trd-dlg')?.scrollTo({ top: 0, behavior: calm() ? 'auto' : 'smooth' })
  }
  const dif = mine ? turn(mine, code) : []
  return (
    <Dlg open={open} onClose={onClose} from={from} label={t('tr2.ps.bookTitle')} width={980}>
      <div className="dsh-pb2">
        <header className="dsh-pb2-head">
          <h2>{t('tr2.ps.bookTitle')}</h2>
          <div className="dsh-sgm dsh-sm" role="group" aria-label={t('tr2.ps.bookTitle')}>
            <button type="button" aria-pressed={tab === 'all'} onClick={() => setTab('all')}>{t('tr2.ps.tabAll')}</button>
            <button type="button" aria-pressed={tab === 'how'} onClick={() => setTab('how')}>{t('tr2.ps.tabHow')}</button>
          </div>
          <button className="dsh-trd-x" type="button" aria-label={t('common.close')} onClick={onClose}><Ic n="x" /></button>
        </header>
        {tab === 'all' ? (
          <div className="dsh-pb2-b">
            <section ref={detailRef} className="dsh-pb2-d" aria-live="polite" style={famTint(code)}>
              <div className={`dsh-pb2-art dsh-is-${style}`}><img src={artUrl(code, style)} alt={t('tr2.ps.artAlt', { name: name(code) })} width={200} height={230} /></div>
              <div className="dsh-pb2-t">
                <p className="dsh-ps-fam"><i aria-hidden="true" />{t(`persona.family.${familyOf(code)}`)}<span className="num">{code}</span></p>
                <h3>{name(code)}</h3>
                <p>{t(`persona.types.${code}.say`)}</p>
              </div>
              <ul className="dsh-pb2-sw">
                {AXES.map((a, i) => (
                  <li key={a.key}>
                    <span>{t(`persona.axes.${a.key}.name`)}</span>
                    <div className="dsh-pb2-two" role="group" aria-label={t(`persona.axes.${a.key}.name`)}>
                      {a.poles.map((l) => (
                        <button key={l} type="button" aria-pressed={code[i] === l} onClick={() => setCode(code.slice(0, i) + l + code.slice(i + 1))}>{t(`persona.pole.${l}`)}</button>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
              <div className="dsh-pb2-f">
                <p>{!mine ? t('tr2.ps.dial') : code === mine ? t('tr2.ps.thisIsYou') : t('tr2.ps.diff', { n: dif.length, list: dif.map((x) => t('tr2.ps.swapTo', { a: t(`persona.pole.${x[0]}`), b: t(`persona.pole.${x[1]}`) })).join(t('tr2.ps.sep2')) })}</p>
              </div>
            </section>
            <div className="dsh-pb2-g" role="group" aria-label={t('persona.gallery.title')}>
              <span />
              {COL.map((k) => <span key={k} className="dsh-pb2-c">{t(`persona.pole.${k[0]}`)}<i />{t(`persona.pole.${k[1]}`)}</span>)}
              {ROW.map((r) => (
                <RowCells key={r} r={r} code={code} mine={mine} style={style} name={name} onPick={pick} t={t} />
              ))}
            </div>
          </div>
        ) : (
          <div className="dsh-pb2-how">
            <p>{t('persona.intro.how')}</p>
            <dl>
              {AXES.map((a) => (
                <div key={a.key}>
                  <dt>{t(`persona.axes.${a.key}.name`)}</dt>
                  <dd>
                    <p>{a.poles.map((l) => <span key={l}><b>{l}</b>{t(`persona.pole.${l}`)}</span>)}</p>
                    <p>{t(`persona.axes.${a.key}.help`)}</p>
                  </dd>
                </div>
              ))}
            </dl>
            <p>{t('tr2.ps.unlockRule')}</p>
          </div>
        )}
      </div>
    </Dlg>
  )
}

function RowCells({ r, code, mine, style, name, onPick, t }: { r: string; code: string; mine: string | null; style: ArtStyle; name: (c: string) => string; onPick: (c: string) => void; t: T }) {
  return (
    <>
      <span className="dsh-pb2-r" style={famTint(`${r}LZ`)}><b>{t(`persona.family.${familyOf(`${r}LZ`)}`)}</b><small>{t(`persona.pole.${r[0]}`)}<i />{t(`persona.pole.${r[1]}`)}</small></span>
      {COL.map((k) => {
        const c = r + k
        if (!(PERSONA_CODES as readonly string[]).includes(c)) return null
        return (
          <button key={c} type="button" style={famTint(c)} aria-pressed={c === code} onClick={() => onPick(c)}>
            <span><img src={artUrl(c, style)} alt="" width={112} height={129} loading="lazy" /></span>
            <b>{name(c)}</b>
            {c === mine && <em>{t('persona.gallery.me')}</em>}
          </button>
        )
      })}
    </>
  )
}
