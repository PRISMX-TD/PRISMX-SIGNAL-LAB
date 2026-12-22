// 烤好的位移图按尺寸存着，同样大小的玻璃共用一张，换页回来不用再画、再转 PNG。张数和总像素都有上限，最久没用的先丢。
// Baked displacement maps kept by size: same-sized glasses share one, and coming back to a page skips the
// draw + PNG encode. Capped by count and total pixels; least recently used goes first.
export interface MapCache<T> { get(key: string): T | undefined; set(key: string, value: T, px: number): void }

export function createMapCache<T>(maxCount: number, maxPx: number): MapCache<T> {
  const m = new Map<string, { v: T; px: number }>()
  let sum = 0
  const drop = (key: string) => { const e = m.get(key); if (e) { sum -= e.px; m.delete(key) } }
  return {
    get(key) {
      const e = m.get(key)
      if (!e) return undefined
      m.delete(key); m.set(key, e)   // 挪到最新 / move to most recent
      return e.v
    },
    set(key, v, px) {
      drop(key)
      if (px > maxPx) return
      m.set(key, { v, px }); sum += px
      while (m.size > maxCount || sum > maxPx) drop(m.keys().next().value as string)
    },
  }
}
