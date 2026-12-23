// 图表页通用弹出层：portal 到 body、按锚点 fixed 定位（放不下就往上翻）、点外面 / Esc /
// 安卓返回键关闭。抽自原齿轮小菜单（ChartSettingsMenu，已删）的同一套逻辑，周期菜单、图表类型菜单、时区菜单共用。
// Shared chart popover: portalled to body, fixed-positioned from its anchor (flips above when
// it doesn't fit), closed by an outside click / Escape / Android back. The same logic as the old gear menu
// (ChartSettingsMenu, now deleted), factored out for the interval, chart-type and timezone menus.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import LQ from '../../lib/liquid/liquid.js'
import { useBackToClose } from '../../utils/useBackToClose'
import { usePopoverEscape } from '../../utils/usePopoverEscape'
import { PRO_LAND_MQ } from './pro/proPrefs'

interface Props {
  open: boolean
  onClose: () => void
  anchorRef: RefObject<HTMLElement>
  width: number
  align?: 'start' | 'end'
  label: string
  className?: string
  /** 从按钮里长出来的玻璃面板（LQ.pop，样稿 mkMenu）。不传时：专业版外壳在（html.is-pro）就用，否则照旧
   *  Morph out of the trigger as a glass panel (LQ.pop, sample mkMenu). Default: on while the pro shell is up */
  morph?: boolean
  children: ReactNode
}

interface PopInst { state: number; panel: HTMLElement; inner: HTMLElement; open(): void; close(): void; finishClose(): void; refit(): void }
const makePop = (o: Record<string, unknown>) => (LQ as unknown as { pop: (o: Record<string, unknown>) => PopInst }).pop(o)
// 专业版手机横屏照电脑版挂在按钮下面，不铺满整屏 / the pro phone in landscape hangs menus like the desktop instead of filling the screen
const land = () => document.documentElement.classList.contains('is-pro') && window.matchMedia(PRO_LAND_MQ).matches
const phone = () => window.innerWidth <= 760 && !land()
// 专业版桌面：菜单挂在按钮下面、按钮不动；其余（经典版、手机）从按钮里长出来、盖住按钮（样稿 mkMenu）
// Pro desktop hangs the menu below a button that stays; elsewhere it grows out of and over the button (sample mkMenu)
const hang = () => !phone() && document.documentElement.classList.contains('is-pro')
const proOn = () => typeof document !== 'undefined' && document.documentElement.classList.contains('is-pro')
// 2.0 图表页（专业版外壳或经典版 .dsh-ch）里的按钮 / a trigger inside the 2.0 chart page (pro shell or classic .dsh-ch)
const v2At = (a: RefObject<HTMLElement>) => proOn() || !!a.current?.closest('.dsh-ch')

export default function ChartPopover(props: Props) {
  // 打开的那一下（渲染时）就决定走哪条路，开着的时候不换。不能等 effect 再换：两套各挂一次「返回键关闭」，
  // 先挂的那套卸掉时会退一格历史，把刚开的这套又关掉。
  // Decided during the render that opens it and never swapped while open. Not in an effect: each mode registers
  // its own back-to-close, and unmounting the first would pop history and close the one just opened.
  const was = useRef<{ open: boolean; morph: boolean } | null>(null)
  if (!was.current || (props.open && !was.current.open)) was.current = { open: props.open, morph: props.morph ?? v2At(props.anchorRef) }
  else was.current.open = props.open
  const morph = was.current.morph
  return morph ? <MorphPopover {...props} /> : <FixedPopover {...props} />
}

// 样稿 charts.js mkMenu：专业版桌面挂在按钮下面、按钮不动（照 TradingView），靠右的按钮右对齐；
// 经典版和手机从按钮里长出来，手机宽 = 屏宽 − 24。点外面、Esc 由引擎关，安卓返回键这里关。
// The sample's mkMenu: on pro desktop it hangs below the button and the button stays (TradingView);
// in classic and on phones it grows out of the button (phones: viewport − 24 wide). Outside click / Esc are the engine's; Android back is ours.
function MorphPopover({ open, onClose, anchorRef, width, align = 'start', label, className = '', children }: Props) {
  const [host] = useState(() => document.createElement('div'))
  const pop = useRef<PopInst | null>(null)
  const o = useRef({ onClose, width, align, anchorRef })
  o.current = { onClose, width, align, anchorRef }
  // 关的动画放完之前内容还要在 / keep the content while the close animation plays
  const [mounted, setMounted] = useState(false)
  useBackToClose(open, onClose)
  host.className = `chart-pop chart-pop-lq ${className}`

  // 先于下面的「开 / 关」建好：父组件可能一挂上就是开着的 / built before the open effect: it may mount already open
  useLayoutEffect(() => {
    // 卸掉的那个面板（含开发模式 StrictMode 先挂再卸的那一遍）收尾时不能再去关外面的菜单
    // A torn-down panel (StrictMode's mount-unmount pass included) must not close the owner's menu when it settles
    let alive = true
    const p = makePop({
      cls: 'menu chart-pop-lqp', label, radius: 22, margin: 12,
      anchor: (vw: number) => {
        const b = o.current.anchorRef.current?.getBoundingClientRect()
        const right = o.current.align === 'end' || (b ? b.left + b.width / 2 > vw * 0.6 : false)
        return hang() ? (right ? 'be' : 'bl') : (right ? 'tr' : 'tl')
      },
      keep: hang,
      width: (vw: number) => (phone() ? vw - 24 : Math.min(o.current.width, vw - 16)),
      trigger: () => o.current.anchorRef.current,
      render: (inner: HTMLElement) => { if (host.parentNode !== inner) inner.appendChild(host) },
      // 引擎自己关掉（点外面、Esc）时告诉外面 / tell the owner when the engine closed it (outside click, Esc)
      onClose: () => { if (!alive) return; setMounted(false); o.current.onClose() },
    })
    pop.current = p
    return () => {
      alive = false
      const t = o.current.anchorRef.current
      // 立刻收掉（不放动画），免得它晚一步把按钮的显示、aria-expanded 改回去 / settle at once so it can't restore the trigger later
      if (p.state === 1) p.close()
      p.finishClose()
      if (t) t.style.visibility = ''
      p.panel.remove()
      pop.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host])

  useLayoutEffect(() => {
    const p = pop.current
    if (!p) return
    if (open && p.state !== 1) {
      // 桌面挂在按钮下面：高度不超过按钮下方剩的地方（长列表在里面滚），别盖住按钮那一排
      // Desktop hangs below the button: cap the height to the room underneath (long lists scroll inside)
      const r = anchorRef.current?.getBoundingClientRect()
      host.style.maxHeight = hang() && r ? Math.max(200, window.innerHeight - r.bottom - 8 - 12 - LQ.safe().b) + 'px' : ''
      setMounted(true)
      p.open()
    }
    else if (!open && p.state === 1) p.close()
  }, [open])

  // 内容变高变矮时面板跟着长 / the panel follows its content's height
  useEffect(() => {
    if (!open || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => pop.current?.refit())
    ro.observe(host)
    return () => ro.disconnect()
  }, [open, host])

  if (!open && !mounted) return null
  return createPortal(children, host)
}

function FixedPopover({ open, onClose, anchorRef, width, align = 'start', label, className = '', children }: Props) {
  const menuRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight?: number }>({ top: -9999, left: -9999 })
  useBackToClose(open, onClose)

  useLayoutEffect(() => {
    if (!open || !anchorRef.current) return
    const r = anchorRef.current.getBoundingClientRect()
    const w = Math.min(width, window.innerWidth - 16)
    const x = align === 'end' ? r.right - w : r.left
    const left = Math.max(8, Math.min(window.innerWidth - w - 8, x))
    const tabbar = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--app-tabbar')) || 0
    const h = menuRef.current?.offsetHeight ?? 0
    const below = window.innerHeight - tabbar - 8 - (r.bottom + 6)
    const above = r.top - 6 - 8
    if (h <= below || below >= above) setPos({ top: r.bottom + 6, left, maxHeight: below })
    else setPos({ top: Math.max(8, r.top - 6 - Math.min(h, above)), left, maxHeight: above })
  }, [open, width, align, anchorRef])

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      const n = e.target as Node
      if (menuRef.current?.contains(n) || anchorRef.current?.contains(n)) return
      onClose()
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [open, onClose, anchorRef])
  usePopoverEscape(open, onClose, anchorRef as RefObject<HTMLButtonElement>, menuRef)

  if (!open) return null
  return createPortal(
    <div
      ref={menuRef}
      className={`chart-pop ${className}`}
      role="dialog"
      aria-label={label}
      style={{ top: pos.top, left: pos.left, width: Math.min(width, window.innerWidth - 16), maxHeight: pos.maxHeight }}
    >
      {children}
    </div>,
    document.body,
  )
}
