// 2.0 账户区的弹窗：停在屏幕正中，从按下的那颗按钮里飞出来；玻璃面、Esc / 点外面 / 安卓返回键都能关。
// 材质和动效交给样稿的 LQ.pop（见 pops/GlassPop）：一路从清玻璃变厚成磨砂，页面不再从弹窗里透出来。
// 2.0 account-area dialog: centred, flies out of the button that opened it; glass panel; closes on Esc,
// outside click and the Android back gesture. Material and motion are the sample's LQ.pop (pops/GlassPop).
import type { ReactNode } from 'react'
import GlassPop from '../pops/GlassPop'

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
  return (
    <GlassPop open={open} onClose={onClose} from={from} label={label} width={width} radius={30} busy={busy}
      className={'dsh-a2-dlg' + (className ? ' ' + className : '')}>
      {children}
    </GlassPop>
  )
}
