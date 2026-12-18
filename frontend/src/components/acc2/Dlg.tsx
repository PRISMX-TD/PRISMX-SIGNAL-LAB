// 2.0 账户区的弹窗：停在屏幕正中，从按下的那颗按钮里飞出来；玻璃面、Esc / 点外面 / 安卓返回键都能关。
// 2.0 account-area dialog: centred, flies out of the button that opened it; glass panel; closes on Esc,
// outside click and the Android back gesture.
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useDialogA11y } from '../../utils/useDialogA11y'
import { useBackToClose } from '../../utils/useBackToClose'

export default function Dlg({ open, onClose, from, label, width = 440, busy, className, children }: {
  open: boolean
  onClose: () => void
  from?: HTMLElement | null      // 按下的那颗按钮 / the trigger
  label: string
  width?: number
  busy?: boolean                 // 进行中不让关 / can't close while busy
  className?: string
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const close = () => { if (!busy) onClose() }
  useDialogA11y(ref, close, { open })
  useBackToClose(open, close)
  // 起飞点：按钮中心相对屏幕中心的位移 / launch offset: trigger centre relative to the viewport centre
  const [fly, setFly] = useState<CSSProperties>({})
  useLayoutEffect(() => {
    if (!open || !from) { setFly({}); return }
    const r = from.getBoundingClientRect()
    setFly({ '--fx': `${Math.round(r.left + r.width / 2 - window.innerWidth / 2)}px`, '--fy': `${Math.round(r.top + r.height / 2 - window.innerHeight / 2)}px` } as CSSProperties)
  }, [open, from])
  if (!open) return null
  return createPortal(
    <div className="dsh dsh-a2-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) close() }}>
      <div
        ref={ref}
        className={'gl dsh-a2-dlg' + (className ? ' ' + className : '')}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        style={{ width: `min(${width}px, calc(100vw - 24px))`, ...fly }}
      >
        {children}
      </div>
    </div>,
    document.body,
  )
}
