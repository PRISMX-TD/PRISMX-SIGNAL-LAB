// 从按钮里长出来的小菜单（账户切换、时段胜率的策略 / 品种）。
// 定位在按钮下方，transform-origin 落在按钮那一角，打开时从按钮的位置放大出来、关上时缩回去。
// 点外面、按 Esc 关；关上后焦点回到按钮。
//
// A small menu that grows out of its button (account switch, win-rate pickers). Anchored under the
// button with transform-origin at the button's corner; closes on outside click or Escape and
// returns focus to the button.
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useBackToClose } from '../../utils/hooks/useBackToClose'

export function usePop() {
  const [open, setOpen] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  // 手机返回键先关菜单，不离开页面（12-21）/ the phone back button closes the menu instead of leaving the page
  useBackToClose(open, () => setOpen(false))
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node
      if (panel.current?.contains(t) || btn.current?.contains(t)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setOpen(false); btn.current?.focus() }
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey) }
  }, [open])
  return { open, setOpen, btn, panel, close: () => { setOpen(false); btn.current?.focus() } }
}

export function PopPanel({ open, panel, align = 'right', label, className, children }: {
  open: boolean
  panel: RefObject<HTMLDivElement>
  align?: 'left' | 'right'
  label: string
  className?: string
  children: ReactNode
}) {
  // 关上时留一拍给收回的动画 / keep it mounted for the closing animation
  const [shown, setShown] = useState(open)
  useEffect(() => {
    if (open) { setShown(true); return }
    const id = window.setTimeout(() => setShown(false), 180)
    return () => window.clearTimeout(id)
  }, [open])
  useEffect(() => {
    if (open) panel.current?.querySelector<HTMLElement>('[aria-checked="true"], button:not(:disabled)')?.focus()
  }, [open, panel])
  if (!shown) return null
  return (
    <div ref={panel} role="dialog" aria-label={label} className={`dsh-pop dsh-lq-panel dsh-pop-${align}${open ? ' dsh-on' : ''}${className ? ' ' + className : ''}`}>
      {children}
    </div>
  )
}
