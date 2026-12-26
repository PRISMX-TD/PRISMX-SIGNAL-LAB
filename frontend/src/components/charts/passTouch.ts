// 把这一次触摸还给底下的图表。
//
// 点选了一条线或一个画图后，覆盖层会接管触摸，好让下一下按在线上就能拖。但下一下若按在空白处，这根
// 手指的事件从头到尾都归覆盖层，图表收不到，表现就是「点完线后第一次滑图，图表不动」。浏览器在按下
// 那一刻就定好了触摸归谁，事后改 pointer-events 只对下一根手指有效，所以要补发一个 touchstart。
// 只补这一个就够：图表库在 touchstart 之后去整页（documentElement）上听 touchmove / touchend，按手指编号
// 认，真实的后续事件会从覆盖层冒泡上去。pointer-events 同时关掉，第二根手指直接落在图表上，双指缩放也正常。
//
// Hand the current touch back to the chart underneath. After a tap selects a line, the overlay takes
// touches so the next press can drag it; a next press on empty chart then belonged to the overlay for its
// whole life and the first swipe did nothing. The browser fixes a touch's target on press, so turning
// pointer-events off only helps the next finger, and a touchstart has to be re-sent. That one event is
// enough: the chart library then listens for touchmove / touchend on documentElement by touch id, and the
// real ones bubble up there from the overlay. A second finger lands on the chart itself, so pinch works.
import { elementAt } from '../../lib/rotateView'

export function passTouchToChart(overlay: HTMLElement, e: TouchEvent) {
  overlay.style.pointerEvents = 'none'
  const t = e.changedTouches[0]
  const under = t && elementAt(t.clientX, t.clientY)
  if (!under || overlay.contains(under)) return
  under.dispatchEvent(new TouchEvent('touchstart', {
    bubbles: true, cancelable: true, composed: true,
    touches: [...e.touches], targetTouches: [...e.targetTouches], changedTouches: [...e.changedTouches],
  }))
}
