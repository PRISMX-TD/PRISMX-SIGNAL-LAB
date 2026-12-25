// 2.0 经典图表：从按下的那颗按钮里长出来的玻璃菜单（样稿 charts.js 的 mkMenu / LQ.pop）。
// 面板从按钮的位置、大小、圆角出发，宽高各一根弹簧长到自己的尺寸，玻璃一边长一边变厚；关上时原路缩回按钮里。
// 内容照常用 React 写：渲染进一个挂在面板里的容器（portal），所以状态、翻译、点击都和别处一样。
// 点外面、Esc、安卓返回键都能关；同一时间只开一个（引擎自己会把别的收起来）。
// The 2.0 classic chart's glass menus that grow out of the pressed button (sample mkMenu / LQ.pop).
// Content is plain React, portalled into a host that lives inside the engine's panel.
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import LQ from '../../../lib/liquid/liquid.js'
import { useBackToClose } from '../../../utils/hooks/useBackToClose'
import Ic from '../../dash2/Ic'

interface LqPopInst {
  state: number
  panel: HTMLElement
  inner: HTMLElement
  open(): void
  close(): void
  refit(): void
}
type PopFactory = (o: Record<string, unknown>) => LqPopInst
const makePop = (o: Record<string, unknown>) => (LQ as unknown as { pop: PopFactory }).pop(o)

export interface LqMenuOpts {
  label: string
  /** 桌面上的宽度；手机上是屏宽 − 24（样稿）/ desktop width; phones get the viewport − 24 */
  width: number
  /** 额外的类名（面板上）/ extra class on the panel */
  cls?: string
  /** 打开后先聚焦哪个元素 / what to focus once open */
  focus?: string
  onClose?: () => void
  /** 触发它的不是 btn 这颗钮时给出（例如报价头的品种钮）/ when the trigger isn't `btn` (e.g. the quote header's symbol button) */
  trigger?: () => HTMLElement | null
  /** 固定从左上角展开（样稿 wlPop 的 'tl'）；不给就看按钮在屏幕哪边 / force 'tl' (the sample's wlPop); default picks by side */
  anchor?: 'tl' | 'tr'
  /** 面板圆角，默认 26 / panel radius, default 26 */
  radius?: number
}

export interface LqMenu {
  btn: RefObject<HTMLButtonElement>
  open: boolean
  toggle: () => void
  close: () => void
  refit: () => void
  host: HTMLDivElement | null
}

const isPhone = () => window.innerWidth <= 760

export function useLqMenu(opts: LqMenuOpts): LqMenu {
  const btn = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [host] = useState<HTMLDivElement | null>(() => (typeof document === 'undefined' ? null : document.createElement('div')))
  const pop = useRef<LqPopInst | null>(null)
  const o = useRef(opts)
  o.current = opts

  useEffect(() => {
    if (!host) return
    host.className = 'dsh-chm-host'
    const trig = () => (o.current.trigger ? o.current.trigger() : btn.current)
    const p = makePop({
      cls: 'menu dsh-chm' + (o.current.cls ? ' ' + o.current.cls : ''),
      label: o.current.label,
      radius: () => o.current.radius ?? 26,
      margin: 12,
      // 按钮在屏幕右边四成里就靠右对齐，否则靠左（样稿）/ right-aligned when the button sits in the right 40%
      anchor: (vw: number) => {
        if (o.current.anchor) return o.current.anchor
        const b = trig()?.getBoundingClientRect()
        return b && b.left + b.width / 2 > vw * 0.6 ? 'tr' : 'tl'
      },
      width: (vw: number) => (isPhone() ? vw - 24 : o.current.width),
      trigger: trig,
      focus: () => o.current.focus ?? null,
      render: (inner: HTMLElement) => { if (host.parentNode !== inner) inner.appendChild(host) },
      onOpen: () => setOpen(true),
      onClose: () => { setOpen(false); o.current.onClose?.() },
    })
    pop.current = p
    return () => {
      if (p.state === 1) p.close()
      // 按钮被藏起来的那一下要还原 / un-hide the trigger the engine hid while open
      const tb = trig()
      if (tb) tb.style.visibility = ''
      p.panel.remove()
      pop.current = null
    }
  }, [host])

  const close = useCallback(() => { pop.current?.close() }, [])
  const toggle = useCallback(() => {
    const p = pop.current
    if (!p) return
    if (p.state === 1) p.close()
    else if (p.state === 0) p.open()
  }, [])
  const refit = useCallback(() => { pop.current?.refit() }, [])
  useBackToClose(open, close)
  return { btn, open, toggle, close, refit, host }
}

/** 菜单的内容：渲染进引擎面板里的容器 / the menu's content, rendered into the engine panel */
export function LqMenuBody({ menu, children }: { menu: LqMenu; children: ReactNode }) {
  if (!menu.host) return null
  return createPortal(children, menu.host)
}

/** 菜单头：标题 + 关闭钮（样稿 .pp-head）/ the menu header: title + close (sample .pp-head) */
export function LqMenuHead({ title, closeLabel, onClose }: { title: string; closeLabel: string; onClose: () => void }) {
  return (
    <header className="dsh-chm-head">
      <h2>{title}</h2>
      <button type="button" className="dsh-chm-x" data-lq-live="" aria-label={closeLabel} onClick={onClose}>
        <Ic n="x" />
      </button>
    </header>
  )
}
