// 拖止损 / 止盈 / 挂单线时的画面更新：价格每个指针事件都立刻写进 drag.price（松手提交的就是它），
// 重画则一帧最多一次、画最新的价。每帧的第一个事件当场画（跟手程度和以前一样），同一帧里多出来的
// 才合并到下一帧；松手 / 取消时先结清没画的那次，之后不会再有迟到的一帧把拖动价又画回来。
// Painting while an SL / TP / order line is dragged: every pointer event writes drag.price at once
// (that is what a release submits); redraws happen at most once per frame, with the newest price. The
// first event of a frame paints immediately (as responsive as before) and only the extra ones in the
// same frame are merged into the next; release / cancel settles the pending paint first, so no late
// frame can bring the drag price back.
export interface DragPainter {
  move: (drag: { price: number }, price: number) => void
  /** 松手 / 取消：结清没画的 / release or cancel: settle the pending paint */
  end: () => void
  /** 隐藏 / 卸载：丢掉没画的 / hidden or unmounted: drop it */
  drop: () => void
}

export function createDragPainter(
  paint: (price: number) => void,
  schedule: (cb: () => void) => number = (cb) => window.requestAnimationFrame(cb),
  cancel: (id: number) => void = (id) => window.cancelAnimationFrame(id),
): DragPainter {
  let queued: number | null = null
  let frame: number | null = null
  const drop = () => {
    if (frame !== null) cancel(frame)
    frame = null
    queued = null
  }
  const onFrame = () => {
    frame = null
    if (queued === null) return
    const p = queued
    queued = null
    frame = schedule(onFrame)
    paint(p)
  }
  return {
    move: (drag, price) => {
      drag.price = price
      if (frame !== null) { queued = price; return }
      frame = schedule(onFrame)
      paint(price)
    },
    end: () => {
      const p = queued
      drop()
      if (p !== null) paint(p)
    },
    drop,
  }
}
