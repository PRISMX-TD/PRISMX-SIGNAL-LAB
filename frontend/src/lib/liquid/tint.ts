// 弹窗材质的过渡色：从起点的玻璃（很淡的白）到停下时的磨砂（半透的黑）。
// 颜色先乘上透明度再过渡。分开过渡的话，半路上是「半透的灰白」，比两头都亮一倍：黑底页面上每个弹窗打开、收回都闪一块灰。
// Tint of a morphing popup, from the starting glass (a faint white) to the resting frost (translucent near-black).
// Colours are mixed premultiplied. Mixing colour and alpha separately passes through a half-opaque light grey twice as
// bright as either end, so on the dark pages every popup flashed a grey slab while opening and closing.
export type Tint = readonly number[] // r, g, b (0-255), a (0-1)

// 颜色按面积摊薄：实心的钮长成大面板，同样多的颜色摊在大得多的一块上，很快就淡了，像一滴墨化进水里。
// 不摊薄的话半路上是一大块实心紫，打开、收回各闪一次。面积在钮的 1.4 倍以内保持原色，头尾才和钮对得上。
// m 是材质走到哪了（0 = 钮，1 = 停下时的磨砂），start / now 是钮的面积和面板此刻的面积。
// Spread a solid start colour over the growing area, like a drop of ink in water. Without it a full-size slab of solid
// violet flashed on every open and close. Within 1.4x the button's area the colour stays put, so both ends match the button.
export function dilute(m: number, start: number, now: number): number {
  return 1 - (1 - m) * Math.min(1, (1.4 * start) / Math.max(1, now))
}

export function mixTint(from: Tint, to: Tint, k: number): string {
  const a = from[3] + (to[3] - from[3]) * k
  const c = (i: number) => {
    const p = from[i] * from[3] + (to[i] * to[3] - from[i] * from[3]) * k
    return a > 0 ? Math.min(255, Math.max(0, Math.round(p / a))) : 0
  }
  return `rgba(${c(0)},${c(1)},${c(2)},${a.toFixed(3)})`
}
