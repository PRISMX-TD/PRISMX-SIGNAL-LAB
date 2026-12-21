// 登录注册这一组页面（登录 / 注册、找回密码、验证邮箱、补资料）共用的 2.0 零件（样稿 03 页面样稿/登录注册.html）：
//   外壳：背景是立体 K 线（AuthStage），左上回首页、右上换语言，中间一块玻璃，底下三份条款；
//   一格输入、出错写在那一格下面（收放的一行）、密码强度、区号菜单（可搜）、语言菜单。
// Shared 2.0 parts of the auth pages: the shell (3D-candle backdrop, home + language on top, one glass card, legal
// links below), a field with its message right under it, password strength, a searchable dial-code menu, language menu.
import { forwardRef, useCallback, type Ref, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { APP_LANGS, currentLang, setLanguage, type AppLang } from '../../i18n'
import { usePrefs } from '../../store/prefs'
import { DIAL_CODES } from '../../data/dialCodes'
import { LOGO_SRC, LOGO_SRCSET } from '../Logo'
import Ic from '../dash2/Ic'
import AuthStage, { type AuthHero, type AuthStageHandle } from './AuthStage'
import LQ from '../../lib/liquid/liquid.js'
import { useBackToClose } from '../../utils/useBackToClose'

export const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')
const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)'
// 动不动听液态玻璃引擎的 LQ.calm，和全站一个口径 / motion follows the glass engine's LQ.calm, one policy site-wide
const calm = () => !!LQ.calm
const isNarrow = () => window.matchMedia('(max-width: 760px)').matches

/* 和后端同一套写法规则（只挡明显的错，真正的闸门在后端）/ same shape rule as the backend; it stays the real gate */
export const mailOk = (v: string) => /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(v)
export function pwPower(v: string): number {
  if (v.length < 8) return 0
  let n = 1
  if (v.length >= 12) n++
  if (/[a-z]/i.test(v) && /\d/.test(v)) n++
  if (/[^a-z0-9]/i.test(v)) n++
  return n
}
/* 出错时那一格抖一下 / shake the offending box */
export function shake(el: Element | null | undefined) {
  if (!el || calm() || !(el as HTMLElement).animate) return
  ;(el as HTMLElement).animate([0, -8, 7, -5, 4, -2, 0].map((x) => ({ transform: `translateX(${x}px)` })), { duration: 400, easing: 'ease-out' })
}
export const legalPath = (doc: 'terms' | 'privacy' | 'risk') => (currentLang() === 'en' ? `/en/${doc}` : `/${doc}`)

/* ───────── 图标（Ic 里没有的几个）/ icons missing from Ic ───────── */
const svgP = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true, focusable: false }
export const GlobeIc = () => <svg className="dsh-i" {...svgP}><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c2.4 2.3 3.6 5.1 3.6 8.5s-1.2 6.2-3.6 8.5c-2.4-2.3-3.6-5.1-3.6-8.5S9.6 5.8 12 3.5Z" /></svg>
export const GiftIc = () => <svg className="dsh-i" {...svgP}><path d="M4.5 11.5h15V19a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 19zM3.5 8h17v3.5h-17zM12 8v12.5M12 8c-1.5 0-4.5-.4-4.5-2.5S11 3.5 12 8c1-4.5 4.5-4.6 4.5-2.5S13.5 8 12 8z" /></svg>
export const TrophyIc = () => <svg className="dsh-i" {...svgP}><path d="M7.5 4.5h9v5a4.5 4.5 0 0 1-9 0zM7.5 6.5H4.5a3 3 0 0 0 3 3.5M16.5 6.5h3a3 3 0 0 1-3 3.5M12 14v3.5M8.5 20.5h7M9.5 17.5h5" /></svg>
export const SearchIc = () => <svg className="dsh-i" {...svgP}><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></svg>
export const OkMark = ({ bad }: { bad?: boolean }) => (
  <svg className={cls('dsh-au-ok', bad && 'dsh-no')} viewBox="0 0 24 24" aria-hidden="true">{bad ? <path d="M12 6.5v7M12 17.2v.1" /> : <path d="m5 12.5 4.5 4.5L19 7.5" />}</svg>
)

/* ───────── 外壳 / shell ───────── */
export function AuthShell({ hero = 'none', heroContent, heroKey = '', lit = 1, grey = false, viewKey, stageRef, children }: {
  hero?: AuthHero
  heroContent?: ReactNode
  heroKey?: string
  lit?: number
  grey?: boolean
  viewKey: string
  stageRef?: Ref<AuthStageHandle>
  children: ReactNode
}) {
  const { t } = useTranslation()
  return (
    <div className="dsh dsh-au">
      <div className="dsh-au-s">
        <AuthStage ref={stageRef} hero={hero} heroContent={heroContent} heroKey={heroKey} lit={lit} grey={grey} buyLabel={t('msc2.auth.buy')} tpLabel={t('msc2.auth.tp')} />
        <header className="dsh-au-g dsh-au-top">
          <Link className="dsh-au-brand" to="/" aria-label={t('msc2.auth.home')}>
            <span className="dsh-au-mark"><img src={LOGO_SRC} srcSet={LOGO_SRCSET} sizes="32px" alt="" /></span>
            <span>Signal Lab</span>
          </Link>
          <AuthLang />
        </header>
        <main className="dsh-au-g dsh-au-m" id="main">
          <AuthCard viewKey={viewKey}>{children}</AuthCard>
        </main>
        <footer className="dsh-au-g dsh-au-f">
          <Link to={legalPath('terms')}>{t('msc2.auth.terms')}</Link>
          <Link to={legalPath('privacy')}>{t('msc2.auth.privacy')}</Link>
          <Link to={legalPath('risk')}>{t('msc2.auth.risk')}</Link>
        </footer>
      </div>
    </div>
  )
}

/* 一块玻璃：换内容时高度跟着长，新内容从下面浮上来 / the glass card: height eases to the new content, which rises in */
function AuthCard({ viewKey, children }: { viewKey: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const last = useRef(0)
  const first = useRef(true)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => { if (!el.getAnimations || !el.getAnimations().length) last.current = el.offsetHeight })
    ro.observe(el)
    last.current = el.offsetHeight
    return () => ro.disconnect()
  }, [])
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    if (first.current) { first.current = false; return }
    const h0 = last.current, h1 = el.offsetHeight
    if (h0 && h0 !== h1 && !calm() && el.animate) el.animate([{ height: `${h0}px` }, { height: `${h1}px` }], { duration: 460, easing: EASE })
    last.current = h1
  }, [viewKey])
  return (
    <div className="dsh-au-c gl" ref={box}>
      <div key={viewKey} className={cls('dsh-au-v', !first.current && 'dsh-in')}>{children}</div>
    </div>
  )
}

/* ───────── 收放的一行：高度从 0 长到自己的大小 / a row that grows from zero height ───────── */
export function Grow({ on, children, className }: { on: boolean; children: ReactNode; className?: string }) {
  return (
    <div className={cls('dsh-au-x', on && 'dsh-on', className)} aria-hidden={!on || undefined} {...(!on ? { inert: '' } : {})}>
      <div>{children}</div>
    </div>
  )
}

/* 写在那一格下面的话：出错是琥珀色，提示是灰的 / the line under a field: amber for an error, grey for a hint */
export type Msg = { text: ReactNode; plain?: boolean } | null
export function FieldMsg({ id, msg }: { id: string; msg: Msg }) {
  // 收起来时留着上一条，免得字在收的过程中消失 / keep the last text while collapsing
  const keep = useRef<Msg>(msg)
  if (msg) keep.current = msg
  const m = msg ?? keep.current
  return (
    <Grow on={!!msg} className="dsh-au-e">
      <p id={`e-${id}`} role={msg && !msg.plain ? 'alert' : undefined} className={cls(m?.plain && 'dsh-plain')}>{m?.text}</p>
    </Grow>
  )
}

export function Field({ id, label, extra, msg, children, className }: { id: string; label: ReactNode; extra?: ReactNode; msg?: Msg; children: ReactNode; className?: string }) {
  return (
    <div className={cls('dsh-au-f0', className)}>
      <div className="dsh-au-l"><label htmlFor={id}>{label}</label>{extra}</div>
      {children}
      <FieldMsg id={id} msg={msg ?? null} />
    </div>
  )
}

/* 输入框外面那一圈：焦点紫、出错琥珀 / the box around an input: violet focus, amber when wrong */
export const InBox = forwardRef<HTMLDivElement, { bad?: boolean; children: ReactNode; className?: string }>(function InBox({ bad, children, className }, ref) {
  return <div ref={ref} className={cls('dsh-au-i', bad && 'dsh-bad', className)}>{children}</div>
})

export function EyeBtn({ shown, onToggle }: { shown: boolean; onToggle: () => void }) {
  const { t } = useTranslation()
  return (
    <button className="dsh-au-eye" type="button" aria-pressed={shown} aria-label={shown ? t('auth.hidePassword') : t('auth.showPassword')} onClick={onToggle}>
      <Ic n={shown ? 'eyeoff' : 'eye'} />
    </button>
  )
}

export function PwMeter({ value }: { value: string }) {
  const { t } = useTranslation()
  const p = pwPower(value)
  return (
    <div className="dsh-au-pw" data-p={p} aria-live="polite">
      <i /><i /><i /><i /><span>{t(`msc2.auth.p${p}`)}</span>
    </div>
  )
}

/* 大写锁定：只在密码框里、且这一格没在报错时提醒 / Caps Lock note for password boxes */
export function useCaps(): [boolean, (e: KeyboardEvent<HTMLInputElement>) => void] {
  const [caps, setCaps] = useState(false)
  const onKey = useCallback((e: KeyboardEvent<HTMLInputElement>) => {
    if (e.getModifierState) setCaps(e.getModifierState('CapsLock'))
  }, [])
  return [caps, onKey]
}

export function GoBtn({ busy, busyText, children, disabled, type = 'submit', onClick }: { busy?: boolean; busyText?: ReactNode; children: ReactNode; disabled?: boolean; type?: 'submit' | 'button'; onClick?: () => void }) {
  return (
    <button className="dsh-btn dsh-primary dsh-au-go" type={type} disabled={disabled} aria-busy={busy || undefined} onClick={onClick}>
      {busy && <i className="dsh-au-sp" aria-hidden="true" />}
      <span>{busy ? busyText : children}</span>
    </button>
  )
}

export function BackBtn({ to, children }: { to: string; children: ReactNode }) {
  return <Link className="dsh-au-back" to={to}><Ic n="left" />{children}</Link>
}

/* ───────── 浮层：电脑上贴着按钮，手机上居中 / popover: anchored on desktop, centred on phones ───────── */
function Pop({ anchor, align, width, center, label, onClose, children }: {
  anchor: HTMLElement | null
  align: 'left' | 'right'
  width: number
  center?: boolean
  label: string
  onClose: () => void
  children: ReactNode
}) {
  const [pos, setPos] = useState<CSSProperties | null>(null)
  const panel = useRef<HTMLDivElement>(null)
  // 手机返回键先关弹层，不离开页面（12-21）/ the phone back button closes the popover instead of leaving the page
  useBackToClose(true, onClose)
  useLayoutEffect(() => {
    const place = () => {
      const vw = window.innerWidth
      const w = Math.min(width, vw - 24)
      if (center || !anchor) { setPos({ width: w, left: (vw - w) / 2, top: Math.max(24, window.innerHeight * 0.14) }); return }
      const r = anchor.getBoundingClientRect()
      const left = align === 'left' ? Math.min(Math.max(12, r.left), vw - w - 12) : Math.min(Math.max(12, r.right - w), vw - w - 12)
      // 下面放不下就翻到按钮上面 / flip above the trigger when it doesn't fit below
      const ph = panel.current?.offsetHeight ?? 0
      const below = r.bottom + 10, above = r.top - 10 - ph
      setPos({ width: w, left, top: below + ph > window.innerHeight - 12 && above > 12 ? above : below })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true) }
  }, [anchor, align, width, center])
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); anchor?.focus() } }
    const onDown = (e: MouseEvent | TouchEvent) => {
      const tg = e.target as Node
      if (panel.current?.contains(tg) || anchor?.contains(tg)) return
      onClose()
    }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('touchstart', onDown)
    return () => { document.removeEventListener('keydown', onKey, true); document.removeEventListener('mousedown', onDown); document.removeEventListener('touchstart', onDown) }
  }, [anchor, onClose])
  return createPortal(
    <div className="dsh dsh-au-pop-root">
      {center && <div className="dsh-au-scrim" aria-hidden="true" />}
      <div ref={panel} className="dsh-au-pop gl" role="dialog" aria-label={label} style={pos ?? { visibility: 'hidden' }}>{children}</div>
    </div>,
    document.body,
  )
}

/* ───────── 语言 / language ───────── */
function AuthLang() {
  const { t } = useTranslation()
  const { setPref } = usePrefs()
  const lang = currentLang()
  const cur = APP_LANGS.find((l) => l.code === lang) ?? APP_LANGS[0]
  const [open, setOpen] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  const close = useCallback(() => setOpen(false), [])
  const choose = (next: AppLang) => {
    setOpen(false)
    btn.current?.focus({ preventScroll: true })
    if (next === lang) return
    // 时间戳与语言一起进云端（同 LanguageToggle）/ timestamp goes up with the language, as in LanguageToggle
    const at = Date.now()
    setLanguage(next, at)
    setPref('lang', 'lang', next)
    setPref('lang', 'at', at)
  }
  return (
    <>
      <button ref={btn} className="dsh-au-lang gl" type="button" aria-haspopup="dialog" aria-expanded={open} aria-label={`${t('msc2.auth.lang')}: ${cur.label}`} onClick={() => setOpen((v) => !v)}>
        <GlobeIc /><span>{cur.label}</span>
      </button>
      {open && (
        <Pop anchor={btn.current} align="right" width={230} label={t('msc2.auth.lang')} onClose={close}>
          <ul className="dsh-au-menu">
            {APP_LANGS.map((l) => (
              <li key={l.code}>
                <button type="button" lang={l.code} aria-pressed={l.code === lang} onClick={() => choose(l.code)}>
                  <b>{l.label}</b><Ic n="check" />
                </button>
              </li>
            ))}
          </ul>
        </Pop>
      )}
    </>
  )
}

/* ───────── 手机号：区号按钮在框里，点开能搜 / phone: dial-code button inside the box, searchable menu ───────── */
export interface PhoneVal { iso: string; national: string }
export function AuthPhone({ id, value, onChange, bad, autoFocus, describedBy }: { id: string; value: PhoneVal; onChange: (v: PhoneVal) => void; bad?: boolean; autoFocus?: boolean; describedBy?: string }) {
  const { t, i18n } = useTranslation()
  const zh = i18n.language?.startsWith('zh')
  const [open, setOpen] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const d = DIAL_CODES.find((x) => x.iso === value.iso) ?? DIAL_CODES[0]
  const close = useCallback(() => setOpen(false), [])
  const pick = (iso: string) => {
    onChange({ ...value, iso })
    setOpen(false)
    window.setTimeout(() => { if (window.matchMedia('(hover: hover)').matches) input.current?.focus() }, 60)
  }
  return (
    <InBox bad={bad} className="dsh-au-ph">
      <button ref={btn} className="dsh-au-dl num" type="button" aria-haspopup="dialog" aria-expanded={open} aria-label={`${t('auth.dialCode')} ${zh ? d.zh : d.en} +${d.code}`} onClick={() => setOpen((v) => !v)}>
        <em>{d.iso}</em>+{d.code}<Ic n="chevd" />
      </button>
      <input
        ref={input}
        id={id}
        type="tel"
        name="phone"
        inputMode="tel"
        autoComplete="tel-national"
        autoFocus={autoFocus}
        placeholder={t('msc2.auth.phonePh')}
        value={value.national}
        aria-invalid={bad || undefined}
        aria-describedby={describedBy}
        // 只留数字与常见分隔符；位数由后端按 E.164 判（同 PhoneField）/ digits and separators only; length is the backend's call
        onChange={(e) => onChange({ ...value, national: e.target.value.replace(/[^\d\s\-()]/g, '') })}
      />
      {open && (
        <Pop anchor={btn.current} align="left" width={340} center={isNarrow()} label={t('auth.dialCode')} onClose={close}>
          <DialMenu cur={value.iso} zh={!!zh} onPick={pick} />
        </Pop>
      )}
    </InBox>
  )
}

function DialMenu({ cur, zh, onPick }: { cur: string; zh: boolean; onPick: (iso: string) => void }) {
  const { t } = useTranslation()
  const [q, setQ] = useState('')
  const [at, setAt] = useState(-1)
  const ul = useRef<HTMLUListElement>(null)
  const list = useMemo(() => {
    const k = q.trim().toLowerCase().replace(/^\+/, '')
    return DIAL_CODES.filter((d) => !k || d.iso.toLowerCase() === k || d.code.indexOf(k) === 0 || d.zh.indexOf(q.trim()) >= 0 || d.en.toLowerCase().indexOf(k) >= 0)
  }, [q])
  useEffect(() => { setAt(q.trim() && list.length ? 0 : -1); if (ul.current) ul.current.scrollTop = 0 }, [q, list.length])
  useEffect(() => { ul.current?.querySelector('.dsh-at')?.scrollIntoView({ block: 'nearest' }) }, [at])
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') { e.preventDefault(); if (list[at]) onPick(list[at].iso); return }
    if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || !list.length) return
    e.preventDefault()
    setAt((a) => Math.max(0, Math.min(list.length - 1, a + (e.key === 'ArrowDown' ? 1 : -1))))
  }
  return (
    <div className="dsh-au-dm">
      <div className="dsh-au-i">
        <SearchIc />
        <input type="text" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} placeholder={t('msc2.auth.dialFind')} aria-label={t('msc2.auth.dialFind')} autoComplete="off" spellCheck={false} autoFocus={window.matchMedia('(hover: hover)').matches} />
      </div>
      <ul ref={ul}>
        {list.length ? list.map((d, i) => (
          <li key={d.iso}>
            <button type="button" aria-pressed={d.iso === cur} className={cls(i === at && 'dsh-at')} onClick={() => onPick(d.iso)}>
              <em>{d.iso}</em>{zh ? d.zh : d.en}<span className="num">+{d.code}</span><Ic n="check" />
            </button>
          </li>
        )) : <li className="dsh-none">{t('msc2.auth.dialNone')}</li>}
      </ul>
    </div>
  )
}

/* 一行提醒（邀请送 PRO、从比赛来）/ a one-line note (invite trial, coming from a competition) */
export function AuthNote({ gift, icon, children }: { gift?: boolean; icon: ReactNode; children: ReactNode }) {
  return <p className={cls('dsh-au-nt', gift && 'dsh-gift')}>{icon}<span>{children}</span></p>
}
