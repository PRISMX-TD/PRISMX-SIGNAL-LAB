// 2.0 的居中弹窗 = 样稿的 LQ.pop（anchor: 'center'）：一块液态玻璃从按下的那颗钮里长出来、飞到屏幕正中，
// 一边长一边从清玻璃「变厚」成磨砂（字才读得清），关掉时原路缩回那颗钮。遮罩、Esc、点外面、Tab 困在里面、
// 关掉还焦点、锁页面滚动都由引擎做；这里只把 React 的内容渲染进引擎面板里的容器（portal），再接上产品自己的
// 弹窗栈（读屏）和安卓返回键。
// 为什么不再用 CSS 动画：面板或它的祖先只要带着 opacity 动画（哪怕已经播完停在 1），浏览器就把它当成
// 「背景取样的边界」，玻璃的 backdrop-filter 什么也取不到——页面原样透出来，字压在页面上读不清。
//
// The 2.0 centred dialog is the sample's LQ.pop (anchor 'center'): one liquid-glass panel grows out of the
// pressed control, flies to the centre and thickens from clear glass to frost on the way; it shrinks back on
// close. Scrim, Escape, outside click, focus trap and return, and scroll lock come from the engine; this file
// portals React content into a host inside the engine panel and hooks up the product's dialog stack (screen
// readers) and the Android back gesture.
// Why no CSS animation any more: an opacity animation on the panel or an ancestor (even a finished one held
// at 1) makes that element the backdrop root, so the glass's backdrop-filter samples nothing and the page
// shows straight through.
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { isTopDialog, popDialog, pushDialog } from '../../utils/dialogStack'
import { useBackToClose } from '../../utils/hooks/useBackToClose'

export interface Mat {
  blur: number; dim: number; tint: number[]
  /** 上半截反光有多亮（紫钮 .2）/ the top sheen (.2 on the violet button) */
  sheen?: number
  /** 影子 [往下, 多散, r, g, b, a]；贴身那圈影子的透明度 / shadow [y, blur, r, g, b, a]; alpha of the tight one */
  shade?: number[]
  edge?: number
  /** 边缘那圈高光的透明度：普通按钮没有，给 0 / opacity of the rim light: 0 for a plain button */
  spec?: number
}
interface PopO {
  modal?: boolean
  anchor?: unknown
  radius?: unknown
  margin?: unknown
  width?: unknown
  keep?: boolean
  trigger?: () => HTMLElement | null
  guard?: () => boolean
  render?: (inner: HTMLElement) => void
  onClose?: () => void
}
interface PopInst {
  state: number
  o: PopO
  panel: HTMLElement
  inner: HTMLElement
  ghost: HTMLElement
  from: Mat
  open(): void
  close(): void
  refit(): void
  onKey: (e: KeyboardEvent) => void
  onDown: (e: Event) => void
  // 本文件挂上的 / ours
  _use?: boolean
  _dlg?: number
  _force?: boolean
  _onStart?: () => void
}
// 引擎在启动时由 lib/liquid/wire.ts 装好（window.LQ）；这里不直接 import，免得没有 window 的单元测试一引用确认框就崩
// the engine is installed at boot by lib/liquid/wire.ts (window.LQ); not imported here so window-less unit tests
// that merely import ConfirmModal don't crash
const makePop = (o: PopO) => (window as unknown as { LQ: { pop: (o: PopO) => PopInst } }).LQ.pop(o)

/* 面板出发时的材质（样稿 V4.GLASS / VIOLET / solidOf）/ the material the panel starts from */
export const GLASS: Mat = { blur: 3.5, dim: 0.68, tint: [255, 255, 255, 0.07] }
export const VIOLET: Mat = { blur: 0, dim: 1, tint: [92, 40, 240, 1], sheen: 0.2, shade: [10, 26, 70, 30, 200, 0.3], edge: 0 }
const nums = (s: string) => { const m = /rgba?\(([^)]+)\)/.exec(s); return m ? m[1].split(/[,\s/]+/).filter(Boolean).map(Number) : [] }
const alpha = (c: number[]) => (c.length > 3 ? c[3] : 1)
// 钮自己的影子：最散的一层当起点的影子，另一层当贴身那一圈；没有影子就从没有开始
// The button's own shadow: its softest layer is the starting shadow, the next one the tight edge; none means starting from none
export function shadeOf(css: string): { shade: number[]; edge: number } {
  const all = [...css.matchAll(/(rgba?\([^)]+\))\s+-?[\d.]+px\s+(-?[\d.]+)px\s+([\d.]+)px\s+-?[\d.]+px(\s+inset)?/g)]
    .filter((m) => !m[4] && Number(m[3]) > 1)
    .map((m) => ({ c: nums(m[1]), y: Number(m[2]), blur: Number(m[3]) }))
    .sort((a, b) => b.blur - a.blur)
  const [a, b] = all
  return { shade: a ? [a.y, a.blur, a.c[0], a.c[1], a.c[2], alpha(a.c)] : [0, 0, 0, 0, 0, 0], edge: b ? alpha(b.c) : 0 }
}
// 第一帧要和眼前那颗钮一模一样，最后一帧也是（关上时换回真的钮）：差一点颜色、一点反光、一点影子，头尾就各闪一下
// The first frame must look exactly like the button on screen, and so must the last, when the real one comes back:
// a slightly different colour, sheen or shadow is a blink at each end
export function matOf(el: HTMLElement | null): Mat {
  if (!el) return GLASS
  // 打开弹窗的同一刻，按钮的 className 常常也变了（加上「已打开」），React 一写就把引擎加的 lq 冲掉，引擎要下一拍才补回来。
  // 这时去读，读到的是一颗没有玻璃的按钮，第一帧就突然变亮（专业版的紫色「下单」）：先补上再读
  // Opening a popup often changes the button's className in the same commit, and React then wipes the engine's lq class until the next
  // microtask. Reading right now would see a button without its glass, and the first frame flashed brighter: put it back first
  if (el.querySelector(':scope > .lq-b')) el.classList.add('lq')
  const cs = getComputedStyle(el), violet = el.matches('[data-lq-tone="violet"], .dsh-btn.dsh-primary, .dsh-lq-go')
  if (el.classList.contains('lq')) {
    const t = nums(cs.getPropertyValue('--lq-tint')), flat = el.getAttribute('data-lq-refract') === '0'
    const of = (k: string, d: number) => { const n = parseFloat(cs.getPropertyValue(k)); return Number.isFinite(n) ? n : d }
    if (t.length > 2) return { blur: flat ? 0 : of('--lq-blur', 3.5), dim: flat ? 1 : of('--lq-dim', 0.68), tint: [t[0], t[1], t[2], alpha(t)], sheen: violet ? 0.2 : 0, ...shadeOf(cs.boxShadow) }
  }
  if (violet) return VIOLET
  if (el.classList.contains('lq') || el.classList.contains('gl') || el.closest('[data-lq="bar"]')) return GLASS
  const p = nums(cs.backgroundColor), a = alpha(p)
  // 透明的行、文字钮：当清玻璃起步；有底色的普通按钮：照它自己的颜色和透明度起步，不带玻璃的压暗、模糊和高光
  // transparent rows / text buttons start as clear glass; a plain filled button starts as its own fill, without the glass's dimming, blur or rim
  if (!p.length || a < 0.04) return GLASS
  return { blur: 0, dim: 1, tint: [p[0], p[1], p[2], a >= 0.98 ? 1 : a], spec: 0, ...shadeOf(cs.boxShadow) }
}

/* 用完的面板留着下次再用：引擎里的面板没有销毁的接口 / panels are pooled: the engine has no destroy */
const pool: PopInst[] = []
let opening: PopInst | null = null
function scrimOn() {
  // 叠着的弹窗关掉上面那层时，引擎会把共用的遮罩收掉；下面那层还开着就再打开
  // the engine drops the shared scrim when any modal closes; restore it while another one stays open
  if (!pool.some((p) => p._use && p.state === 1 && p.o.modal)) return
  document.querySelector('.lq-scrim')?.classList.add('on')
  document.documentElement.classList.add('lq-lock')
}
function acquire(): PopInst {
  let p = pool.find((x) => !x._use && x.state === 0)
  if (!p) {
    const o: PopO = {}
    p = makePop(o)
    const inst = p
    const protoClose = Object.getPrototypeOf(inst).close as () => void
    inst.close = function () {
      const was = inst.state
      protoClose.call(inst)
      if (was === 1 && inst.state === 2) { inst._onStart?.(); scrimOn() }
    }
    // 产品自己的弹窗（确认框）叠在上面时，键盘和点击归它 / a product dialog on top owns keys and clicks
    const key = inst.onKey, down = inst.onDown
    inst.onKey = (e) => { if (inst._dlg == null || isTopDialog(inst._dlg)) key(e) }
    inst.onDown = (e) => { if (inst._dlg == null || isTopDialog(inst._dlg)) down(e) }
    pool.push(inst)
  }
  p._use = true
  document.body.appendChild(p.panel)   // 放到最后，叠在已经开着的弹窗上面 / last in body: above open ones
  return p
}

/** 拿一块闲着的面板排练一遍（见 liquid.js 的 rehearse），用完放回去，第一次真的打开时用的就是它。返回「马上停」
 *  Rehearse with an idle panel (see rehearse in liquid.js) and put it back; the first real opening then uses it. Returns a stop function */
export function rehearsePop(html: string, done: (ok: boolean) => void): () => void {
  const LQ = (window as unknown as { LQ: { rehearse: (p: PopInst, html: string, done: (ok: boolean) => void) => () => void } }).LQ
  const inst = acquire()
  return LQ.rehearse(inst, html, (ok) => { inst._use = false; done(ok) })
}

// 没有触发钮（或已经不在页面上）时，从屏幕正中长出来 / no trigger: grow out of the screen centre
let mid: HTMLElement | null = null
function centre(): HTMLElement {
  if (!mid) {
    mid = document.createElement('i')
    mid.setAttribute('aria-hidden', 'true')
    mid.style.cssText = 'position:fixed;left:50%;top:50%;width:48px;height:48px;margin:-24px 0 0 -24px;border-radius:24px;pointer-events:none;visibility:hidden'
    document.body.appendChild(mid)
  }
  return mid
}
const live = (el: HTMLElement | null | undefined) => !!el && el.isConnected && el.getClientRects().length > 0

export interface GlassPopProps {
  open: boolean
  onClose: () => void
  /** 按下的那颗钮：从它里面长出来 / the control it grows out of */
  from?: HTMLElement | null
  label?: string
  labelledBy?: string
  /** 桌面宽度，手机上屏宽 − 24 / desktop width; viewport − 24 on phones */
  width: number
  radius?: number
  /** 进行中不让关 / can't close while busy */
  busy?: boolean
  /** 面板里容器的类名：旧弹窗的类 + 调用方的类，里面的样式照旧生效 / classes on the content host */
  className: string
  /** 起步材质，默认看触发钮 / starting material, read from the trigger by default */
  mat?: Mat
  describedBy?: string
  /** 确认框：压在抽屉、菜单之上（遮罩也跟着抬上去）/ confirmations: above sheets and menus, scrim raised too */
  top?: boolean
  /** 安卓返回键由调用方自己挂（ConfirmModal 的老规矩）/ the caller owns the back gesture (ConfirmModal's convention) */
  noBack?: boolean
  children: ReactNode
}

let tops = 0
function topOn(on: boolean) {
  tops = Math.max(0, tops + (on ? 1 : -1))
  document.documentElement.classList.toggle('dsh-gpop-top-on', tops > 0)
}

export default function GlassPop({ open, onClose, from, label, labelledBy, describedBy, width, radius = 30, busy, className, mat, top, noBack, children }: GlassPopProps) {
  const [host] = useState<HTMLDivElement | null>(() => (typeof document === 'undefined' ? null : document.createElement('div')))
  const pop = useRef<PopInst | null>(null)
  const [shown, setShown] = useState(false)
  const tall = useRef(0)   // 打开时内容多高 / content height at open
  const alive = useRef(true)
  // 关上的那一拍里内容不能变空（调用方常常一关就把数据清掉）：留着最后一次打开时的内容
  // keep the last open content while shrinking (callers often clear their data on close)
  const kids = useRef<ReactNode>(children)
  if (open) kids.current = children
  const p = useRef({ onClose, busy, width, radius, from, label, labelledBy, describedBy, mat, top })
  p.current = { onClose, busy, width, radius, from, label, labelledBy, describedBy, mat, top }

  if (host) host.className = 'dsh dsh-gpop-host ' + className

  useLayoutEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      const inst = pop.current
      if (!inst || !host) return
      // 调用方一关就把弹窗拆了：拍一张内容的快照放进面板，让它带着内容缩回去
      // the caller unmounted us on close: leave a snapshot of the content in the panel while it shrinks
      if (inst.state !== 0) {
        const snap = host.cloneNode(true) as HTMLElement
        snap.setAttribute('aria-hidden', 'true')
        // 快照里的玻璃已经画好了：别让引擎再接管一遍，叠上第二层 / its glass is already drawn: keep the engine from claiming it and adding a second layer
        snap.setAttribute('data-lq-skip', '')
        snap.inert = true
        queueMicrotask(() => { inst.inner.appendChild(snap) })
        inst.o.onClose = () => { snap.remove(); release(inst) }
        if (inst.state === 1) { inst._force = true; inst.close(); inst._force = false }
      } else release(inst)
      pop.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function release(inst: PopInst) {
    if (inst._dlg != null) { popDialog(inst._dlg); inst._dlg = undefined }
    inst._onStart = undefined
    if (host && host.parentNode === inst.inner) inst.inner.removeChild(host)
    inst.panel.removeAttribute('aria-label'); inst.panel.removeAttribute('aria-labelledby'); inst.panel.removeAttribute('aria-describedby')
    inst.panel.classList.remove('dsh-gpop-top')
    inst._use = false
  }

  // 打开 / 关上跟着 open 走 / open and close follow the prop
  useLayoutEffect(() => {
    if (!host) return
    if (open) {
      if (!pop.current) {
        const inst = acquire()
        pop.current = inst
        const o = inst.o
        o.modal = true; o.anchor = 'center'; o.margin = 12; o.keep = false
        o.radius = () => p.current.radius
        o.width = (vw: number) => Math.min(p.current.width, vw - 24)
        o.trigger = () => (live(p.current.from) ? p.current.from! : centre())
        o.guard = () => !!inst._force || (!p.current.busy && opening == null)
        o.render = (inner) => { if (host.parentNode !== inner) inner.appendChild(host) }
        o.onClose = () => { release(inst); pop.current = null; if (alive.current) setShown(false) }
        inst._onStart = () => {
          if (inst._dlg != null) { popDialog(inst._dlg); inst._dlg = undefined }
          if (inst.panel.classList.contains('dsh-gpop-top')) { inst.panel.classList.remove('dsh-gpop-top'); topOn(false) }
          if (!inst._force) p.current.onClose()
        }
      }
      const inst = pop.current
      if (inst.state === 1) return
      setShown(true)
      inst.panel.classList.add('dsh', 'dsh-gpop')   // 引擎的 lq 类要留着 / keep the engine's own classes
      if (p.current.labelledBy) inst.panel.setAttribute('aria-labelledby', p.current.labelledBy)
      else if (p.current.label) inst.panel.setAttribute('aria-label', p.current.label)
      if (p.current.describedBy) inst.panel.setAttribute('aria-describedby', p.current.describedBy)
      if (p.current.top && !inst.panel.classList.contains('dsh-gpop-top')) { inst.panel.classList.add('dsh-gpop-top'); topOn(true) }
      const f = live(p.current.from) ? p.current.from! : null
      inst.from = p.current.mat ?? matOf(f)
      opening = inst
      try { inst.open() } finally { opening = null }
      tall.current = host.offsetHeight
      if (inst.state === 1 && inst._dlg == null) inst._dlg = pushDialog(inst.panel)
    } else {
      const inst = pop.current
      if (inst && inst.state === 1) { inst._force = true; inst.close(); inst._force = false }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, host])

  // 第一次渲染时内容还没进容器：内容一到就量一次；之后内容变高变矮（换页签、图片加载完）面板跟着变
  // re-measure once the content lands, then whenever it changes height (tab switch, images loading)
  useLayoutEffect(() => {
    if (!shown || !host || typeof ResizeObserver === 'undefined') return
    let raf = 0
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        // 高度没变就不量：刚盯上时一定会先报一次，那时面板正在长大，量一次就卡一下
        // Same height, nothing to measure: the observer always reports once at the start, while the panel is growing
        const inst = pop.current, h = host.offsetHeight
        if (!inst || inst.state !== 1 || h === tall.current) return
        tall.current = h
        inst.refit()
      })
    })
    ro.observe(host)
    return () => { ro.disconnect(); cancelAnimationFrame(raf) }
  }, [shown, host])

  useBackToClose(open && shown && !noBack, () => pop.current?.close())

  if (!host || !(open || shown)) return null
  return createPortal(open ? children : kids.current, host)
}
