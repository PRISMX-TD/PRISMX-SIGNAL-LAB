// 弹窗材质的过渡色：从起点的玻璃（很淡的白）到停下时的磨砂（半透的黑）。
// 颜色先乘上透明度再过渡。分开过渡的话，半路上是「半透的灰白」，比两头都亮一倍：黑底页面上每个弹窗打开、收回都闪一块灰。
// Tint of a morphing popup, from the starting glass (a faint white) to the resting frost (translucent near-black).
// Colours are mixed premultiplied. Mixing colour and alpha separately passes through a half-opaque light grey twice as
// bright as either end, so on the dark pages every popup flashed a grey slab while opening and closing.
export type Tint = readonly number[] // r, g, b (0-255), a (0-1)

export function mixTint(from: Tint, to: Tint, k: number): string {
  const a = from[3] + (to[3] - from[3]) * k
  const c = (i: number) => {
    const p = from[i] * from[3] + (to[i] * to[3] - from[i] * from[3]) * k
    return a > 0 ? Math.min(255, Math.max(0, Math.round(p / a))) : 0
  }
  return `rgba(${c(0)},${c(1)},${c(2)},${a.toFixed(3)})`
}
