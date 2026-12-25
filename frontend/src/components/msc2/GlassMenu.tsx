// 公开页的菜单 = 样稿的 LQ.pop：按下的那颗玻璃钮自己变形成面板（钮的位置、大小、圆角出发，宽高各一根弹簧，
// 玻璃一边长一边变厚），关上时原路缩回钮里。用在首页的语言 / 菜单（home.js langPop / menuPop）和条款页的
// 目录浮钮（legal.js 的 pop，从底部那颗胶囊往上长）。内容照常用 React 写，渲染进引擎面板里的容器（portal）。
// 点外面、Esc、安卓返回键都能关。
// Public-page menus = the sample's LQ.pop: the pressed glass button morphs into the panel and shrinks back
// on close. Used by the home language / menu pops and the legal page's contents pill. Content is plain
// React, portalled into a host inside the engine panel.
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { LqApi, LqPop, LqPopAnchor } from '../../lib/liquid/liquid.js'
import { useBackToClose } from '../../utils/hooks/useBackToClose'

// 引擎在启动时装好（window.LQ）；这里不直接 import：公开页要在 Node 里预渲染，liquid.js 一加载就要 window
// the engine is installed at boot (window.LQ); not imported here because the public pages are prerendered in
// Node and liquid.js touches window as soon as it loads
export const lq = (): LqApi | null => (typeof window === 'undefined' ? null : (window as unknown as { LQ?: LqApi }).LQ ?? null)

export interface GlassMenuOpts {
  label: string
  radius: number
  /** 宽度；给函数时参数是屏宽 / width, or a function of the viewport width */
  width: number | ((vw: number) => number)
  anchor: LqPopAnchor
  /** 带遮罩、锁滚动 / with a scrim and scroll lock */
  modal?: boolean
}

export interface GlassMenu<T extends HTMLElement = HTMLButtonElement> {
  btn: RefObject<T>
  open: boolean
  toggle: () => void
  close: () => void
  host: HTMLDivElement | null
}

export function useGlassMenu<T extends HTMLElement = HTMLButtonElement>(opts: GlassMenuOpts): GlassMenu<T> {
  const btn = useRef<T>(null)
  const [open, setOpen] = useState(false)
  const [host] = useState<HTMLDivElement | null>(() => (typeof document === 'undefined' ? null : document.createElement('div')))
  const pop = useRef<LqPop | null>(null)
  const o = useRef(opts)
  o.current = opts

  useEffect(() => {
    const LQ = lq()
    if (!host || !LQ) return
    host.className = 'dsh dsh-gmn-host'
    const p = LQ.pop({
      cls: 'menu dsh-gmn',
      label: o.current.label,
      radius: () => o.current.radius,
      margin: 12,
      modal: !!o.current.modal,
      anchor: o.current.anchor,
      width: (vw: number) => { const w = o.current.width; return typeof w === 'function' ? w(vw) : w },
      trigger: () => btn.current,
      render: (inner: HTMLElement) => { if (host.parentNode !== inner) inner.appendChild(host) },
      onOpen: () => setOpen(true),
      onClose: () => setOpen(false),
    })
    pop.current = p
    return () => {
      if (p.state === 1) p.close()
      // 打开时引擎把触发钮藏了起来，卸载的那一下要还原 / un-hide the trigger the engine hid while open
      if (btn.current) btn.current.style.visibility = ''
      p.panel.remove()
      pop.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host])

  const close = useCallback(() => { const p = pop.current; if (p && p.state === 1) p.close() }, [])
  const toggle = useCallback(() => {
    const p = pop.current
    if (!p) return
    if (p.state === 1) p.close()
    else if (p.state === 0) p.open()
  }, [])
  useBackToClose(open, close)
  return { btn, open, toggle, close, host }
}

/** 菜单的内容：渲染进引擎面板里的容器 / the menu's content, rendered into the engine panel */
export function GlassMenuBody({ menu, children }: { menu: GlassMenu<HTMLElement>; children: ReactNode }) {
  if (!menu.host) return null
  return createPortal(children, menu.host)
}
