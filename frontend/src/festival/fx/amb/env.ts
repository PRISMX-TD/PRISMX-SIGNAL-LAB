// 常驻场景跟页面之间的全部接口 / everything an ambient scene may ask of the page
//
// 场景（amb/christmas.ts 等）只用这里的东西，不碰 document / window。这样同一份代码有两个跑法：
//   amb.worker.ts：在 Worker 里画（OffscreenCanvas），页面再忙它也照常动；
//   page.ts：老浏览器或 Worker 出问题时在页面里画，画出来一样。
// Scenes use only this and never touch document / window, so one source runs in two places: in a worker on an
// OffscreenCanvas (keeps moving however busy the page is), or on the page itself as an identical-looking fallback.
export interface Size {
  w: number
  h: number
  dpr: number
}
export type Canvas2D = HTMLCanvasElement | OffscreenCanvas
export interface AmbientCtx extends Size {
  canvas: Canvas2D
  calm: boolean
  resize: (fn: (m: Size) => void) => void
  mk: (w?: number, h?: number) => Canvas2D
  pacer: (fn: (now: number) => void) => { next: () => void; stop: () => void }
  busy: () => boolean // 弹窗正在长大（LQ.busy）/ a popup is animating
  hidden: () => boolean
  covered: () => boolean // 开场整屏盖着 / the intro covers the screen
  scroll: () => number
  onScroll: (fn: () => void) => void
  onVisible: (fn: () => void) => void
  idle: (fn: () => void) => () => void // 空闲时做，返回取消 / run when idle; returns cancel
  asset: (cb: (data: unknown, cached: boolean) => void) => void // 只有页面有的东西（FxDef.asset）/ something only the page has
  // 逐个试 gen() 给的点，回答第一个露出背景的；都不行就给最后一个、ok=false
  // Tries points from gen() and answers the first on bare background, or the last one with ok=false
  spot: (gen: () => [number, number], tries: number, cb: (x: number, y: number, ok: boolean) => void) => void
}
export type Scene = (ctx: AmbientCtx) => (() => void) | void
export type SceneKey = 'spring' | 'midautumn' | 'halloween' | 'christmas' | 'newyear'

// 某点和它旁边都露出背景才算数 / the point and a neighbour must both be bare background
export function spotOk(bg: (x: number, y: number) => boolean, x: number, y: number): boolean {
  return bg(x, y) && (bg(x, y - 14) || bg(x + 10, y) || bg(x - 10, y))
}
