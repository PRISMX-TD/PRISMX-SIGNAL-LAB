// 常驻画布的节拍：只在真要画的那一帧才叫醒页面 / wake the page only for the frames an ambient scene really draws
//
// 这些画布一秒只画 30 次，但以前每次屏幕刷新都 requestAnimationFrame 一遍（60 / 120 次），多数回来就直接退出。
// 空跑也不便宜：主线程只要起一帧，整页的样式、动画都要过一遍。先睡 28 毫秒再要下一帧，画的次数不变，空跑没了。
//
// The ambient canvases draw 30 times a second but used to request a frame on every refresh (60 / 120 Hz) and return
// early on most. An empty main-thread frame still ticks every style and animation on the page. Sleeping 28 ms before
// asking for the next frame draws just as often without the empty ones. Also runs inside the ambient worker.
export function pacer(fn: (now: number) => void): { next: () => void; stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  let raf = 0
  return {
    next() {
      clearTimeout(timer)
      timer = setTimeout(() => { raf = requestAnimationFrame(fn) }, 28)
    },
    stop() {
      clearTimeout(timer)
      cancelAnimationFrame(raf)
    },
  }
}
