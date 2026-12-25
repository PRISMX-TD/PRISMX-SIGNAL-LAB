// 下单弹窗里那条「正在重连」要不要画出来。手机网络换个基站、App 从后台切回来，都会断一两秒马上又连上；
// 一断就画，弹窗就变高、重新居中，一连上又缩回去，看上去就是整块弹窗跳两下。所以断满 2.5 秒才画，连上立刻撤掉。
// 打开弹窗时就已经断着的，直接画。只管这一条要占地方的提示：价格旁边「现价 / 参考价」的字一断就改，不等。
// Whether to draw the "reconnecting" strip inside an order popup. Phones drop for a second or two all the time (cell handover,
// the app returning from the background); drawing it at once made the popup grow, re-centre and shrink back: two jolts. It waits
// 2.5 s and leaves at once. If the feed was already down when the popup opened, it shows immediately. Only this space-taking strip
// waits: the "current / reference price" label changes the moment the feed drops.
import { useRef } from 'react'
import { useDelayedFlag } from '../../utils/hooks/useDelayedFlag'

const WAIT = { delay: 2500, minVisible: 0 }

export function useDownNotice(down: boolean): boolean {
  const born = useRef(down)
  if (!down) born.current = false
  const late = useDelayedFlag(down, WAIT)
  return down && (born.current || late)
}
