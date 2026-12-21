// 2.0 信息页的居中弹窗：停在屏幕正中间，从按下去的那一行（或那颗钮）长出来，关掉缩回去。
// 材质和动效就是样稿的 LQ.pop（见 pops/GlassPop）：原来的不透明底色 + CSS 缩放换成从清玻璃变厚的磨砂。
// A centred dialog for the 2.0 info pages: it grows out of the row or button that opened it and shrinks
// back on close. Material and motion are the sample's LQ.pop (pops/GlassPop).
import type { ReactNode } from 'react'
import GlassPop from '../pops/GlassPop'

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
  // 看大图（样稿 annzoom）圆角 24，其余 30 / the picture zoom (sample annzoom) is radius 24, the rest 30
  const zoom = !!className && className.split(' ').includes('dsh-nt-z')
  return (
    <GlassPop open={open} onClose={onClose} from={from} label={label} width={width} radius={zoom ? 24 : 30}
      className={'dsh-if-dlg' + (className ? ' ' + className : '')}>
      {children}
    </GlassPop>
  )
}

export function XBtn({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="dsh-if-x" aria-label={label} onClick={onClick}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
    </button>
  )
}
