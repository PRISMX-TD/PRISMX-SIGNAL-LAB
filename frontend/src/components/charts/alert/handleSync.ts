// 借图表自己的重画来摆 DOM 把手：主序列上挂一个什么也不画的 primitive，它的 draw 就在图表这一帧的
// 绘制里被调用，此时价格轴与时间轴都已是这一帧的最终值，把手和画布同一帧到位；图不动就不会被调用。
// Place DOM handles from the chart's own redraw: a primitive on the main series that paints nothing,
// whose draw runs inside the chart's paint for that frame — scales are final by then, so handles and
// canvas land in the same frame, and a still chart never calls it.
import type { IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesPrimitive, PrimitivePaneViewZOrder, SeriesAttachedParameter, Time } from 'lightweight-charts'

export class HandleSync implements ISeriesPrimitive<Time> {
  private views: readonly IPrimitivePaneView[]
  constructor(place: () => void) {
    const renderer: IPrimitivePaneRenderer = { draw: () => place() }
    // 不能用 'top'：那一层在上层画布，每次十字线移动都会重画 / not 'top': that layer repaints on every crosshair move
    const view: IPrimitivePaneView = { zOrder: (): PrimitivePaneViewZOrder => 'normal', renderer: () => renderer }
    this.views = [view]
  }
  // 挂上后要一次重画，先把位置摆好 / ask for one redraw on attach so handles get placed
  attached(p: SeriesAttachedParameter<Time>) { p.requestUpdate() }
  paneViews() { return this.views }
}
