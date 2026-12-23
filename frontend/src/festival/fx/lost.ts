// 画布的显卡画面一丢，就先把画布藏起来 / hide a canvas the moment its GPU context is lost
//
// 丢了画面的画布，浏览器会画成一整块白色，左上角加一张哭脸。节日的开场画布和常驻画布都盖满全屏，
// 看上去就是整个屏幕闪一下白光。丢的原因有两种：自己释放得太早（圣诞以前就是：开场一播完就释放，画布却还要再淡出
// 0.8 秒），或者手机切到后台、显存不够时被系统收走。恢复以后再露出来。
// The browser paints a canvas whose context is lost as a solid white box with a sad face. The festival intro and ambient
// canvases cover the whole screen, so that reads as the screen flashing white. A context goes away either because we
// released it too early (Christmas used to: right when the intro ended, while the canvas still had 0.8 s of fade-out to
// go) or because the system reclaimed it (app in the background, low memory). Shown again once restored.
export function hideWhenLost(c: Pick<HTMLCanvasElement, 'addEventListener' | 'style'>) {
  for (const n of ['webglcontextlost', 'contextlost']) c.addEventListener(n, () => { c.style.visibility = 'hidden' })
  for (const n of ['webglcontextrestored', 'contextrestored']) c.addEventListener(n, () => { c.style.visibility = '' })
}
