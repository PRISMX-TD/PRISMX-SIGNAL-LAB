// 仪表盘底部的信号条（样稿 v4.js rDock / .dock）：一直在。焦点品种有信号就显示它（买卖、品种、盈亏比、剩余时间、下单），
// 没有就指到最紧急的那一条（「XAUUSD 暂无信号 · 最紧急的是 EURUSD 卖出 · 剩余 11:20」+ 去看）。
// 主卡里那颗下单钮看得见时这里的钮是中性的，滚出视线才变紫（同一屏只留一个紫色动作）。
// 电脑上居中，宽度跟着内容用弹簧变；手机上在底栏上面，往下滚时落到两颗圆钮中间（Layout 给 html 加 v2-tb-min）。
// 下单走仪表盘原来那一套（SlideOrderModal）：data-pop-from 让弹窗从整条信号条里长出来。
//
// The dashboard's signal dock (the sample's rDock): the focus symbol's signal, or a pointer to the most urgent one.
// Neutral while the hero's order button is in view, violet once it scrolls away. Centred with a springy width on
// desktop; above the tab bar on phones, dropping between the two round buttons when collapsed (html.v2-tb-min).
// Ordering is the dashboard's existing flow; data-pop-from makes the popup grow out of the whole dock.
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as RME, type PointerEvent as RPE } from 'react'
import { useTranslation } from 'react-i18next'
import { calcRiskReward, displaySymbol, parseTime } from '../../api/utils'
import LQ from '../../lib/liquid/liquid.js'
import { EXPIRING_THRESHOLD_MS, type DisplaySignal } from '../signals/SignalView'
import Ic from './Ic'
import { useNow } from './FocusHero'

interface SpringT { x: number; to: number; step(dt: number): boolean; snap(v: number): void }
const E = LQ as unknown as { calm: boolean; run(fn: (dt: number) => boolean): void; Spring: new (x: number, w: number, z: number, eps: number) => SpringT }

const phone = () => window.innerWidth < 1024
// 宽屏（iPad 横屏）上信号条靠 translate(-50%) 居中，划动要在这个基础上加；读算好的值，阿拉伯语镜像后也对。手机上没有这一段
// On wide screens (iPad landscape) the dock is centred by translate(-50%), so a swipe adds to it. Read the computed value so the RTL mirror works too
const baseX = (d: HTMLElement) => {
  if (phone()) return 0
  const m = /^matrix(3d)?\(([^)]+)\)/.exec(getComputedStyle(d).transform)
  return m ? Number(m[2].split(',')[m[1] ? 12 : 4]) || 0 : 0
}

// 划掉 / 关掉的信号条记在本机：同一条信号（没信号时指着的那一条）不再出现，来了新信号才重新显示。
// Dismissed docks are remembered on this device by signal id; a new signal brings the dock back.
const GONE_KEY = 'sl-dock-x'
function readGone(): string[] {
  try { const v = JSON.parse(localStorage.getItem(GONE_KEY) ?? '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [] } catch { return [] }
}
function addGone(id: string) {
  try { localStorage.setItem(GONE_KEY, JSON.stringify([...readGone().filter((x) => x !== id), id].slice(-60))) } catch { /* 存不下就只在这次隐藏 / storage full: hide for this visit only */ }
}

function Left({ expireAt }: { expireAt: string | null }) {
  const now = useNow(1000)
  const end = parseTime(expireAt)?.getTime() ?? NaN
  const left = Number.isFinite(end) ? Math.max(0, end - now) : null
  const s = left == null ? null : Math.ceil(left / 1000)
  const txt = s == null ? '--:--' : `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
  return <span className={'num' + (left != null && left <= EXPIRING_THRESHOLD_MS ? ' dsh-is-warn' : '')}>{txt}</span>
}

export default function Dock({ symbol, signal, urgent, onTrade, onFocus }: {
  symbol: string
  signal: DisplaySignal | null
  /** 最紧急的那条（焦点品种没有信号时指过去）/ the most urgent signal, pointed at when the focus has none */
  urgent: DisplaySignal | null
  onTrade: (s: DisplaySignal) => void
  onFocus: (s: string) => void
}) {
  const { t } = useTranslation()
  const dock = useRef<HTMLElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const [seen, setSeen] = useState(true)
  const [ready, setReady] = useState(false)
  const first = useRef(true)
  const key = signal ? `s:${signal.id}` : `n:${symbol}:${urgent?.id ?? ''}`
  // 这条信号条代表哪条信号：焦点的信号，没有就是指过去的那条，都没有就是「全都没信号」
  // What this dock stands for: the focus signal, else the urgent one, else "no signals at all"
  const goneId = String(signal?.id ?? urgent?.id ?? 'none')
  const [gone, setGone] = useState<string[]>(readGone)
  const hidden = gone.includes(goneId)
  const [leaving, setLeaving] = useState(false)
  useEffect(() => { setLeaving(false) }, [goneId])
  const dismiss = (dx = 0, base = 0) => {
    const d = dock.current
    const done = () => { addGone(goneId); setGone(readGone()) }
    if (!d || E.calm) { done(); return }
    setLeaving(true)
    d.style.transition = 'transform 0.26s cubic-bezier(.3,.7,.4,1), opacity 0.26s ease-out'
    if (dx) d.style.transform = `translateX(${base + (dx > 0 ? 1 : -1) * window.innerWidth}px)`
    d.style.opacity = '0'
    window.setTimeout(() => { if (dock.current) { dock.current.style.transition = ''; dock.current.style.transform = ''; dock.current.style.opacity = '' } done() }, 270)
  }
  // 手机上左右划：条跟着手指走，划过三分之一或甩一下就划掉，不然弹回去
  // Phone swipe: the dock follows the finger; past a third of its width (or a flick) dismisses it, otherwise it springs back
  const drag = useRef<{ x: number; y: number; t: number; dx: number; on: boolean; id: number; base: number } | null>(null)
  const onDown = (e: RPE) => {
    if (e.pointerType !== 'touch' || leaving) return
    drag.current = { x: e.clientX, y: e.clientY, t: performance.now(), dx: 0, on: false, id: e.pointerId, base: 0 }
  }
  const onMove = (e: RPE) => {
    const g = drag.current, d = dock.current
    if (!g || !d || e.pointerId !== g.id) return
    const dx = e.clientX - g.x, dy = e.clientY - g.y
    if (!g.on) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { drag.current = null; return }
      if (Math.abs(dx) < 8) return
      g.on = true
      g.base = baseX(d)
      d.setPointerCapture?.(e.pointerId)
      d.style.transition = 'none'
    }
    g.dx = dx
    d.style.transform = `translateX(${g.base + dx}px)`
    d.style.opacity = String(Math.max(0.25, 1 - Math.abs(dx) / (d.offsetWidth * 1.2)))
  }
  const onUp = (e: RPE) => {
    const g = drag.current, d = dock.current
    drag.current = null
    if (!g || !g.on || !d || e.pointerId !== g.id) return
    const v = Math.abs(g.dx) / Math.max(1, performance.now() - g.t)
    if (Math.abs(g.dx) > d.offsetWidth / 3 || (v > 0.6 && Math.abs(g.dx) > 60)) { dismiss(g.dx, g.base); return }
    d.style.transition = 'transform 0.32s cubic-bezier(.3,1.4,.5,1), opacity 0.2s'
    d.style.transform = ''
    d.style.opacity = ''
    window.setTimeout(() => { if (dock.current && !drag.current) dock.current.style.transition = '' }, 340)
  }
  // 划动过后手指抬起会补一个 click：吞掉它，免得顺手点到「下单」
  // A swipe ends with a synthetic click: swallow it so it doesn't hit the order button
  const onClickCap = (e: RME) => { if (d0.current) { e.stopPropagation(); e.preventDefault(); d0.current = false } }
  const d0 = useRef(false)
  // 第一次之后每换一次内容，字先糊一下再清楚（样稿 .dock-txt.swap）/ after the first content, each change blurs in
  const initKey = useRef(key)
  const changed = useRef(false)
  if (key !== initKey.current) changed.current = true

  // 页脚给信号条留出位置（v2-shell.css）/ the footer leaves room for the dock
  useEffect(() => {
    if (hidden) return
    document.documentElement.classList.add('v2-has-dock')
    return () => document.documentElement.classList.remove('v2-has-dock')
  }, [hidden])
  // 入场：从底部升上来（样稿 html.is-ready .dock）/ entrance: rises from the bottom
  useEffect(() => {
    let b = 0
    const a = requestAnimationFrame(() => { b = requestAnimationFrame(() => setReady(true)) })
    return () => { cancelAnimationFrame(a); cancelAnimationFrame(b) }
  }, [])

  // 主卡里那颗下单钮此刻看不看得见（没被顶栏、底部几件玻璃挡住）/ is the hero's order button in view
  useEffect(() => {
    let raf = 0
    const check = () => {
      raf = 0
      const b = document.querySelector('.dsh-hero-sig .dsh-btn.dsh-primary')
      if (!b) { setSeen(false); return }
      const r = b.getBoundingClientRect(), m = phone(), min = document.documentElement.classList.contains('v2-tb-min')
      setSeen(r.width > 0 && r.bottom > (m ? 64 : 76) + 8 && r.top < window.innerHeight - (m ? (min ? 96 : 152) : 92))
    }
    const q = () => { if (!raf) raf = requestAnimationFrame(check) }
    check()
    window.addEventListener('scroll', q, { passive: true })
    window.addEventListener('resize', q)
    const mo = new MutationObserver(q)
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    return () => { window.removeEventListener('scroll', q); window.removeEventListener('resize', q); mo.disconnect(); if (raf) cancelAnimationFrame(raf) }
  }, [key])

  // 电脑上条的宽度跟着内容，用弹簧过渡（样稿 dockFit）/ desktop width follows the content on a spring
  const spring = useRef<SpringT | null>(null)
  useLayoutEffect(() => {
    const d = dock.current, i = inner.current
    if (!d || !i) return
    if (phone()) { d.style.width = ''; return }
    const w = i.offsetWidth
    if (!w) return
    const sp = spring.current ?? (spring.current = new E.Spring(0, 14, 0.62, 0.05))
    sp.to = w
    if (first.current || E.calm || !sp.x) { sp.snap(w); d.style.width = w + 'px' }
    else E.run((dt) => { const on = sp.step(dt); if (dock.current) dock.current.style.width = sp.x.toFixed(2) + 'px'; return on })
  }, [key, t])
  useEffect(() => {
    const fit = () => {
      const d = dock.current, i = inner.current
      if (!d || !i) return
      if (phone()) { d.style.width = ''; return }
      const w = i.offsetWidth
      if (w) { spring.current?.snap(w); d.style.width = w + 'px' }
    }
    window.addEventListener('resize', fit)
    document.fonts?.ready.then(fit).catch(() => {})
    return () => window.removeEventListener('resize', fit)
  }, [])
  useEffect(() => { first.current = false }, [])

  const violet = !!signal && !seen
  const swapCls = changed.current ? ' swap' : ''

  let body
  if (signal) {
    const buy = signal.side === 'BUY'
    const rr = signal.locked ? signal.locked.rr : calcRiskReward(signal.symbol, signal.entry, signal.stopLoss, signal.takeProfit)?.rr ?? null
    body = (
      <>
        <span key={key} className={'v2-dock-txt' + swapCls}>
          <span className={`dsh-side ${buy ? 'dsh-up' : 'dsh-down'}`}>{buy ? t('dock.buy') : t('dock.sell')}</span>
          <span className="v2-dock-id">
            <b>{displaySymbol(signal.symbol)}</b>
            <small>
              <span className="v2-dock-rr">{t('dock.rr', { rr: rr != null ? `1 : ${rr.toFixed(2)}` : '—' })}<i /></span>
              {t('dock.left')} <Left expireAt={signal.expireAt} />
            </small>
          </span>
        </span>
        <button
          className="v2-dock-go"
          type="button"
          data-lq="pill"
          data-lq-live=""
          data-lq-refract="0"
          data-lq-tone={violet ? 'violet' : undefined}
          aria-haspopup="dialog"
          onClick={() => onTrade(signal)}
        >
          {t('dock.order')}
        </button>
      </>
    )
  } else {
    const u = urgent
    body = (
      <>
        <span key={key} className={'v2-dock-txt' + swapCls}>
          <span className="v2-dock-ic"><Ic n="signal" /></span>
          <span className="v2-dock-id">
            <b>
              <span className="v2-dock-x">{t('dock.noneLong', { sym: displaySymbol(symbol) })}</span>
              <span className="v2-dock-nx">{t('dock.noneShort', { sym: displaySymbol(symbol) })}</span>
            </b>
            {u ? (
              <small>
                <span className="v2-dock-pre">{t('dock.urgentPre')} </span>{displaySymbol(u.symbol)}
                <span className="v2-dock-x"> {u.side === 'BUY' ? t('dock.buyW') : t('dock.sellW')}</span> · <span className="v2-dock-x">{t('dock.left')} </span><Left expireAt={u.expireAt} />
              </small>
            ) : <small>{t('dock.noneAll')}</small>}
          </span>
        </span>
        {u && (
          <button className="v2-dock-go" type="button" data-lq="pill" data-lq-live="" data-lq-refract="0" onClick={() => onFocus(u.symbol)} aria-label={t('dock.goAria', { sym: displaySymbol(u.symbol) })}>
            {t('dock.go')}
          </button>
        )}
      </>
    )
  }

  if (hidden) return null
  return (
    <aside
      ref={dock}
      className="v2-dock"
      data-in={ready ? '' : undefined}
      data-lq="bar"
      data-pop-from=""
      aria-label={t('dock.label')}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={(e) => { if (drag.current?.on) d0.current = true; onUp(e) }}
      onPointerCancel={onUp}
      onClickCapture={onClickCap}
    >
      <div ref={inner} className={'v2-dock-in' + (violet ? ' is-violet' : '') + (signal || urgent ? '' : ' is-bare')}>
        {body}
        <button className="v2-dock-x-btn" type="button" aria-label={t('dock.close')} title={t('dock.close')} onClick={() => dismiss()}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17" /></svg>
        </button>
      </div>
    </aside>
  )
}
