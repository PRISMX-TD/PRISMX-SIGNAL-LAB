// 手机图表全屏「强制横屏」的 CSS 旋转版（2026-12-22）。
// iOS 没有锁屏方向的接口（screen.orientation.lock 在 iPhone 上一律失败），竖着拿手机时只能把全屏容器
// 用 CSS 转 90°。转了之后浏览器给的坐标还是竖屏的：触摸点的 clientX/Y、元素的 getBoundingClientRect
// 都和画面对不上，图表（lightweight-charts）和画线层就点歪了。这里在旋转期间做两件事：
//   1. 容器里面的元素量位置时，换算成「横过来的屏幕」里的坐标；
//   2. 落在容器里的真实触摸 / 指针事件，坐标也换算过去。
// 两边用同一套坐标，图表、画线、弹出层都不用改。只换算容器里面的东西，容器外（挂在 body 上的弹窗）照旧。
// Rotating the phone chart's fullscreen with CSS when the orientation can't be locked (iOS).
// While rotated, element rects inside the container and trusted pointer / touch events that land in it
// are converted into the rotated ("landscape") frame, so the chart, the drawing layer and popups agree.
//
// 换算：内容顺时针转 90°。竖屏的屏幕点 (sx, sy) → 横屏坐标 (x, y) = (sy, W − sx)，W 是竖屏视口宽。
// Content turns 90° clockwise: screen (sx, sy) maps to (sy, W − sx), W = the portrait viewport width.

let root: HTMLElement | null = null
let W = 0
let H = 0
const origRect = typeof Element !== 'undefined' ? Element.prototype.getBoundingClientRect : null

function inside(n: unknown): boolean {
  return !!root && n instanceof Node && (n === root || root.contains(n))
}

function rect(this: Element): DOMRect {
  const r = origRect!.call(this)
  if (!inside(this)) return r
  return new DOMRect(r.top, W - r.right, r.height, r.width)
}

const EVENTS = [
  'pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'pointerover', 'pointerout', 'pointerenter', 'pointerleave',
  'gotpointercapture', 'lostpointercapture',
  'mousedown', 'mousemove', 'mouseup', 'mouseover', 'mouseout', 'click', 'dblclick', 'contextmenu', 'wheel',
  'touchstart', 'touchmove', 'touchend', 'touchcancel',
]
const fixed = new WeakSet<object>()
type Pt = { clientX: number; clientY: number }
function fix(o: Pt) {
  if (fixed.has(o)) return
  fixed.add(o)
  const x = o.clientY, y = W - o.clientX
  const def = (k: string, v: number) => { try { Object.defineProperty(o, k, { value: v, configurable: true }) } catch { /* 只读就算了 / leave it */ } }
  def('clientX', x); def('clientY', y)
  def('pageX', x + window.scrollX); def('pageY', y + window.scrollY)
  if ('x' in o) { def('x', x); def('y', y) }
}
function onEvent(e: Event) {
  // 只换真实事件：代码自己派发的事件（拿已经换算过的坐标造的）再换一次就错了
  // Only trusted events: synthetic ones are built from coordinates that are already converted
  if (!root || !e.isTrusted || !inside(e.target)) return
  const te = e as TouchEvent
  if (te.changedTouches) {
    for (const list of [te.touches, te.changedTouches, te.targetTouches]) {
      if (!list) continue
      for (let i = 0; i < list.length; i++) fix(list[i] as unknown as Pt)
    }
  } else if ('clientX' in e) fix(e as unknown as Pt)
}

/** 开始 / 更新旋转：el 是被转的全屏容器，w / h 是竖屏视口大小 / start or update; w, h = the portrait viewport */
export function rotateOn(el: HTMLElement, w: number, h: number) {
  W = w; H = h
  if (root === el) return
  if (!root) {
    Element.prototype.getBoundingClientRect = rect
    for (const t of EVENTS) window.addEventListener(t, onEvent, { capture: true, passive: true })
  }
  root = el
}

export function rotateOff() {
  if (!root) return
  root = null
  if (origRect) Element.prototype.getBoundingClientRect = origRect
  for (const t of EVENTS) window.removeEventListener(t, onEvent, { capture: true })
}

/** 这个坐标上是哪个元素；旋转期间传进来的是换算过的坐标，要先换回屏幕坐标再问浏览器。
 *  The element at a point; while rotated the point is in the rotated frame, so it is mapped back first. */
export function elementAt(x: number, y: number): Element | null {
  return root ? document.elementFromPoint(W - y, x) : document.elementFromPoint(x, y)
}

/** 视口大小（旋转时是横过来的那一个）：给弹出层夹边用 / the viewport size, the rotated one while rotated */
export function viewSize(): { w: number; h: number } {
  return root ? { w: H, h: W } : { w: window.innerWidth, h: window.innerHeight }
}
