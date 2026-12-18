// 竞技场 2.0 的弹窗（样稿 arena.js 的 openDlg / LQ.pop）：停在屏幕正中，从按下的那颗按钮里飞出来，
// 玻璃面、圆角 32、四边留 12px；Esc / 点外面 / 安卓返回键都能关。手机上也是居中的，不是底部抽屉。
//
// The arena 2.0 dialog (sample openDlg / LQ.pop): centred, flies out of the control that opened it, glass,
// radius 32, 12px margin; closes on Esc, outside click and the Android back gesture. Centred on phones too.
import { useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useDialogA11y } from '../../utils/useDialogA11y'
import { useBackToClose } from '../../utils/useBackToClose'

export default function ArDlg({ from, label, labelledBy, width = 420, onClose, className, children }: {
  from?: HTMLElement | null
  label?: string
  labelledBy?: string
  width?: number
  onClose: () => void
  className?: string
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useDialogA11y(ref, onClose)
  useBackToClose(true, onClose)
  // 起飞点：按钮中心相对屏幕中心的位移（只在打开那一刻量一次）/ launch offset, measured once on open
  const [fly] = useState<CSSProperties>(() => {
    if (!from || typeof window === 'undefined') return {}
    const r = from.getBoundingClientRect()
    return { '--fx': `${Math.round(r.left + r.width / 2 - window.innerWidth / 2)}px`, '--fy': `${Math.round(r.top + r.height / 2 - window.innerHeight / 2)}px` } as CSSProperties
  })
  return createPortal(
    <div className="dsh dsh-ara-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div ref={ref} className={'gl dsh-ara-dlg' + (className ? ' ' + className : '')} role="dialog" aria-modal="true"
        aria-label={labelledBy ? undefined : label} aria-labelledby={labelledBy} tabIndex={-1}
        style={{ width: `min(${width}px, calc(100vw - 24px))`, ...fly }}>
        {children}
      </div>
    </div>,
    document.body,
  )
}
