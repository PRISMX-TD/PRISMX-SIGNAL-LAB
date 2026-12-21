// 竞技场 2.0 的弹窗（样稿 arena.js 的 openDlg / LQ.pop）：停在屏幕正中，从按下的那颗按钮里飞出来，
// 玻璃面、圆角 30（和关闭钮同心）、四边留 12px；Esc / 点外面 / 安卓返回键都能关。手机上也是居中的，不是底部抽屉。
// 材质和动效就是样稿的 LQ.pop（见 pops/GlassPop）。调用方关掉时直接把它拆掉，GlassPop 会带着内容的快照缩回去。
//
// The arena 2.0 dialog (sample openDlg / LQ.pop): centred, flies out of the control that opened it, glass,
// radius 30 (concentric with the close button), 12px margin; closes on Esc, outside click and the Android back gesture. Centred on phones too.
// Material and motion are the sample's LQ.pop (pops/GlassPop); callers unmount it on close and GlassPop
// shrinks back with a snapshot of the content.
import type { ReactNode } from 'react'
import GlassPop from '../pops/GlassPop'

export default function ArDlg({ from, label, labelledBy, width = 420, onClose, className, children }: {
  from?: HTMLElement | null
  label?: string
  labelledBy?: string
  width?: number
  onClose: () => void
  className?: string
  children: ReactNode
}) {
  return (
    <GlassPop open onClose={onClose} from={from} label={label} labelledBy={labelledBy} width={width} radius={30}
      className={'dsh-ara-dlg' + (className ? ' ' + className : '')}>
      {children}
    </GlassPop>
  )
}
