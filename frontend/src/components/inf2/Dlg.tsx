// 2.0 信息页的居中弹窗：停在屏幕正中间，从按下去的那一行（或那颗钮）放大出来，关掉缩回去。
// 挂到 body 上（页面里有 transform / backdrop-filter 的祖先会把 fixed 困住），Esc、返回手势、点遮罩都能关。
// A centred dialog for the 2.0 info pages: it grows out of the row or button that opened it and shrinks
// back on close. Portalled to body (transformed / blurred ancestors would trap position:fixed);
// Escape, the back gesture and a backdrop tap all close it.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useDialogA11y } from '../../utils/useDialogA11y'
import { useBackToClose } from '../../utils/useBackToClose'

export default function Dlg({ open, onClose, from, label, width = 460, className, children }: {
  open: boolean
  onClose: () => void
  /** 从哪里长出来 / the element it grows out of */
  from: HTMLElement | null
  label: string
  width?: number
  className?: string
  children: ReactNode
}) {
  // 关上时留一拍给缩回的动画 / stay mounted for the closing animation
  const [shown, setShown] = useState(open)
  useEffect(() => {
    if (open) { setShown(true); return }
    const id = window.setTimeout(() => setShown(false), 200)
    return () => window.clearTimeout(id)
  }, [open])
  const panel = useRef<HTMLDivElement>(null)
  const [origin, setOrigin] = useState('50% 50%')
  useLayoutEffect(() => {
    if (!open || !panel.current) return
    const p = panel.current.getBoundingClientRect()
    const r = from?.getBoundingClientRect()
    if (!r || !r.width) { setOrigin('50% 50%'); return }
    setOrigin(`${(r.left + r.width / 2 - p.left).toFixed(0)}px ${(r.top + r.height / 2 - p.top).toFixed(0)}px`)
  }, [open, from, shown])
  useDialogA11y(panel, onClose, { open: open && shown, initialFocus: 'container' })
  useBackToClose(open, onClose)
  if (!shown) return null
  return createPortal(
    <div className={`dsh dsh-if-scrim${open ? ' dsh-on' : ''}`} onClick={onClose}>
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        className={`dsh-if-dlg${open ? ' dsh-on' : ''}${className ? ' ' + className : ''}`}
        style={{ width: `min(${width}px, calc(100vw - 24px))`, transformOrigin: origin } as CSSProperties}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>,
    document.body,
  )
}

export function XBtn({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="dsh-if-x" aria-label={label} onClick={onClick}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
    </button>
  )
}
