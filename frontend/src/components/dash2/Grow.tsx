// 从按下的那颗钮里长出来的玻璃菜单（样稿 v4.js 的 LQ.pop：通知、账户、其他、时段胜率的策略 / 品种、账户切换）。
// 面板从钮的位置、大小、圆角出发，宽高各一根弹簧长到自己的尺寸，一边长一边从钮的材质（玻璃钮 = 清玻璃，
// 实色的钮 = 它自己的底色）变成磨砂；关上时原路缩回钮里。内容照常用 React 写，渲染进引擎面板里的容器（portal）。
// 点外面、Esc、安卓返回键都能关；同一时间只开一个（引擎自己会把别的收起来）。
//
// Glass menus that grow out of the pressed button (the sample's LQ.pop in v4.js). The panel starts at the
// button's box, radius and material (glass buttons = clear glass, solid chips = their own fill) and springs
// to its own size while thickening to frost; it shrinks back on close. Content is plain React, portalled
// into a host inside the engine panel. Outside click, Escape and Android back close it; one open at a time.
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import LQ from '../../lib/liquid/liquid.js'
import type { LqPop, LqPopAnchor, LqPopLook, LqPopOpts } from '../../lib/liquid/liquid.js'
import { useBackToClose } from '../../utils/hooks/useBackToClose'
import { lockScroll } from '../../utils/scrollLock'
import { GLASS, matOf, type Mat } from '../pops/GlassPop'

export const isPhone = () => typeof window !== 'undefined' && window.innerWidth <= 760

export interface GrowOpts {
  label: string
  /** 桌面宽度；手机上默认屏宽 − 24（样稿 menuW）/ desktop width; phones get vw − 24 unless given */
  width: number | ((vw: number) => number)
  radius?: number
  margin?: number | ((vw: number) => number)
  /** 默认：钮在屏幕左半边就左上角对齐，否则右上角（样稿 acct / wr 菜单）/ default: tl when the button sits left of centre, else tr */
  anchor?: (vw: number) => LqPopAnchor
  /** 面板上的类 / classes on the panel */
  cls?: string
  /** 长出来那一下里钮的拷贝用的类（样稿 g-chip / g-wr）/ class for the ghost copy of the button */
  ghostCls?: string
  /** 起步材质：glass = 玻璃钮；不给就看钮自己 / starting material; read from the button by default */
  from?: 'glass' | Mat
  /** 开到底的材质（不给 = 引擎默认的磨砂）/ the fully-open material (engine default when omitted) */
  to?: LqPopLook
  /** 这块面板的玻璃参数（边缘弯曲宽度、深度…）/ glass overrides for this panel */
  lq?: LqPopOpts['lq']
  focus?: string
  /** 返回 false 拦住关闭 / return false to keep it open */
  guard?: () => boolean
  /** 手机上按住 [data-pop-grab] 往下拖可关（引擎的 dismiss）/ drag [data-pop-grab] down to dismiss */
  dismiss?: () => boolean
  /** 开着时 Tab 困在面板里、背后的页面不滚（不加遮罩，和引擎的 modal 不同）
   *  while open: Tab stays inside the panel and the page behind doesn't scroll (no scrim, unlike the engine's modal) */
  trap?: boolean
  onOpen?: () => void
  onClose?: () => void
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export interface Grow {
  btn: RefObject<HTMLButtonElement>
  open: boolean
  toggle: () => void
  setOpen: (v: boolean) => void
  close: () => void
  /** 选完一项：等钮里的字换好，再缩回钮现在的样子（样稿 wrDone）/ after a pick: let the button re-render, then shrink into its new shape */
  closeAfterPick: () => void
  refit: () => void
  host: HTMLDivElement | null
}

/** 选品种面板常常盖在 K 线上：边缘弯曲窄一点、浅一点，底色厚一点，边缘才干净（样稿 v4.js fxPop）
 *  The symbol picker often sits over the chart: a thinner, gentler bezel and a denser tint keep its edge clean */
export const PICK_GLASS: Pick<GrowOpts, 'lq' | 'to'> = { lq: { bezel: 10, depth: 8 }, to: { blur: 24, dim: 0.5, tint: [22, 22, 28, 0.74] } }

export function useGrow(opts: GrowOpts): Grow {
  const btn = useRef<HTMLButtonElement>(null)
  const [open, setOpenS] = useState(false)
  const [host] = useState<HTMLDivElement | null>(() => (typeof document === 'undefined' ? null : document.createElement('div')))
  const pop = useRef<LqPop | null>(null)
  // 返回手势关掉的那一次已经用掉了历史记录；缩回途中又打开，要重新压一条（onOpen 里置回 true）
  // A close by the back gesture has spent its history entry; reopening while it shrinks must push a new one (reset in onOpen)
  const [owed, setOwed] = useState(true)
  const o = useRef(opts)
  o.current = opts

  useEffect(() => {
    if (!host) return
    host.className = 'dsh-grow-host'
    const p = LQ.pop({
      cls: 'menu dsh-grow' + (o.current.cls ? ' ' + o.current.cls : ''),
      label: o.current.label,
      ...(o.current.lq ? { lq: o.current.lq } : {}),
      ...(o.current.to ? { to: o.current.to } : {}),
      radius: () => o.current.radius ?? 28,
      margin: (vw: number) => { const m = o.current.margin; return typeof m === 'function' ? m(vw) : m ?? 12 },
      anchor: (vw: number) => {
        if (o.current.anchor) return o.current.anchor(vw)
        const b = btn.current?.getBoundingClientRect()
        return b && b.left + b.width / 2 < document.documentElement.clientWidth / 2 ? 'tl' : 'tr'
      },
      width: (vw: number) => { const w = o.current.width; return typeof w === 'function' ? w(vw) : isPhone() ? vw - 24 : w },
      trigger: () => btn.current,
      focus: () => o.current.focus ?? null,
      guard: () => (o.current.guard ? o.current.guard() : true),
      dismiss: () => !!o.current.dismiss?.(),
      render: (inner: HTMLElement) => { if (host.parentNode !== inner) inner.appendChild(host) },
      onOpen: () => { setOpenS(true); setOwed(true); o.current.onOpen?.() },
      onClose: () => { setOpenS(false); o.current.onClose?.() },
    })
    pop.current = p
    return () => {
      if (p.state === 1) p.close()
      if (btn.current) btn.current.style.visibility = ''
      p.panel.remove()
      pop.current = null
    }
  }, [host])

  const close = useCallback(() => { pop.current?.close() }, [])
  const doOpen = useCallback(() => {
    const p = pop.current, b = btn.current
    if (!p || !b || p.state === 1) return
    // 正在缩回去：从当下的大小重新长开 / still shrinking: grow back from where it is
    if (p.state === 2) { p.open(); return }
    // 起步材质 + 钮的拷贝的样子 / starting material and the ghost's look
    const f = o.current.from
    ;(p as unknown as { from: Mat }).from = f === 'glass' ? GLASS : f ?? matOf(b)
    p.ghost.className = 'lq-pop-ghost' + (o.current.ghostCls ? ' ' + o.current.ghostCls : '')
    p.open()
  }, [])
  const toggle = useCallback(() => {
    const p = pop.current
    if (!p) return
    if (p.state === 1) p.close()
    else doOpen()
  }, [doOpen])
  const setOpen = useCallback((v: boolean) => {
    const p = pop.current
    if (!p) return
    if (v) doOpen()
    else if (p.state === 1) p.close()
  }, [doOpen])
  const closeAfterPick = useCallback(() => {
    requestAnimationFrame(() => {
      const p = pop.current as (LqPop & { A?: { l: number; t: number; w: number; h: number } }) | null, b = btn.current
      if (!p || p.state !== 1) return
      if (b && b.isConnected) {
        const r = b.getBoundingClientRect()
        p.A = { l: r.left, t: r.top, w: r.width, h: r.height }
        p.ghost.style.width = r.width + 'px'; p.ghost.style.height = r.height + 'px'
        p.ghost.innerHTML = b.innerHTML
        p.ghost.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'))
      }
      p.close()
    })
  }, [])
  const refit = useCallback(() => { pop.current?.refit() }, [])
  const closeByBack = useCallback(() => { setOwed(false); pop.current?.close() }, [])
  useBackToClose(open && owed, closeByBack)
  // 面板缩回去的那一下里，钮还藏着、点不到：点在它的位置上就当点了它，立刻重新长开
  // While the panel shrinks the button is still hidden and can't be hit: a tap on its spot counts as pressing it
  useEffect(() => {
    let id = -1, swallow = 0
    const hit = (e: MouseEvent) => {
      const b = btn.current
      if (!b || !b.isConnected || b.disabled) return false
      // 点在盖着它的别的弹窗上不算 / a tap on another popup covering it doesn't count
      const over = e.target instanceof Element ? e.target.closest('.lq-pop, .lq-scrim') : null
      if (over && !over.contains(b)) return false
      const r = b.getBoundingClientRect()
      return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom
    }
    const down = (e: PointerEvent) => { id = !e.button && pop.current?.state === 2 && hit(e) ? e.pointerId : -1 }
    const up = (e: PointerEvent) => {
      if (id < 0 || e.pointerId !== id) return
      id = -1
      if (!hit(e)) return
      swallow = performance.now() + 380
      doOpen()
    }
    const cancel = () => { id = -1 }
    // 松手后补来的那一下点击不再算一次（触屏上来得晚）/ the click that follows must not toggle it again
    const click = (e: MouseEvent) => {
      if (performance.now() >= swallow) return
      const b = btn.current?.getBoundingClientRect()
      if (!b || e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) return
      swallow = 0; e.preventDefault(); e.stopPropagation()
    }
    document.addEventListener('pointerdown', down, true)
    document.addEventListener('pointerup', up, true)
    document.addEventListener('pointercancel', cancel, true)
    document.addEventListener('click', click, true)
    return () => {
      document.removeEventListener('pointerdown', down, true)
      document.removeEventListener('pointerup', up, true)
      document.removeEventListener('pointercancel', cancel, true)
      document.removeEventListener('click', click, true)
    }
  }, [doOpen])
  // trap：Tab 在面板里转圈（跳过长出来那一下的钮拷贝）；焦点跑到外面就拉回第一个
  // trap: Tab cycles inside the panel (skipping the growing ghost); focus that got outside comes back to the first item
  const trap = !!opts.trap
  useEffect(() => {
    if (!open || !trap) return
    // 锁滚动时滚动条那条留着，页面不横跳（同 v2-pops.css 的 html.lq-lock）/ keep the scrollbar gutter so the page doesn't jump sideways
    const root = document.documentElement, gutter = root.style.getPropertyValue('scrollbar-gutter')
    root.style.setProperty('scrollbar-gutter', 'stable')
    const unlock = lockScroll()
    const onKey = (e: KeyboardEvent) => {
      const p = pop.current
      if (e.key !== 'Tab' || !p || p.state !== 1) return
      const panel = p.panel
      const f = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((n) => n.offsetWidth > 0 && !p.ghost.contains(n))
      if (!f.length) { e.preventDefault(); return }
      const first = f[0], last = f[f.length - 1], act = document.activeElement
      if (!act || !panel.contains(act)) { e.preventDefault(); first.focus() }
      else if (e.shiftKey && (act === first || act === panel)) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && act === last) { e.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      unlock()
      if (gutter) root.style.setProperty('scrollbar-gutter', gutter)
      else root.style.removeProperty('scrollbar-gutter')
    }
  }, [open, trap])
  return { btn, open, toggle, setOpen, close, closeAfterPick, refit, host }
}

/** 菜单的内容：渲染进引擎面板里的容器 / the menu content, portalled into the engine panel */
export function GrowBody({ g, children }: { g: Grow; children: ReactNode }) {
  // 内容变高变矮（展开语言、加载完列表）面板跟着变 / refit when the content changes height
  useEffect(() => {
    if (!g.open || !g.host || typeof ResizeObserver === 'undefined') return
    let raf = 0
    const ro = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(g.refit) })
    ro.observe(g.host)
    return () => { ro.disconnect(); cancelAnimationFrame(raf) }
  }, [g.open, g.host, g.refit])
  if (!g.host) return null
  return createPortal(children, g.host)
}
