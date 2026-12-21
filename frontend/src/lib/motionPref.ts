// 动效开关（2.0）：默认播放，跟样稿一样；用户在「账户 → 偏好 → 减少动效」里可以关，记在本机。
// 产品里很多地方原来直接问系统「减少动效」（matchMedia 和 CSS 的 prefers-reduced-motion）。这里在一切模块加载之前
// 把这条查询改成回答「用户在本应用里的选择」，CSS 那一半由 postcss.config.js 在构建时改写成 html.lq-calm。
// Motion switch: plays by default like the sample; users can turn it off in Account → Preferences (stored on this
// device). Code that asked the OS directly (matchMedia, CSS prefers-reduced-motion) now gets the in-app choice:
// matchMedia is answered here before any module loads; CSS is rewritten to html.lq-calm by postcss.config.js.
export const MOTION_KEY = 'sl-motion'

function read(): boolean {
  try { return window.localStorage.getItem(MOTION_KEY) === '0' } catch { return false }
}

export const MOTION_CALM = typeof window !== 'undefined' ? read() : false

export function setMotionCalm(calm: boolean): void {
  try { window.localStorage.setItem(MOTION_KEY, calm ? '0' : '1') } catch { /* 存不了就算了 / storage blocked */ }
  window.location.reload()
}

if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  const real = window.matchMedia.bind(window)
  window.matchMedia = (q: string): MediaQueryList => {
    if (!/prefers-reduced-motion/.test(q)) return real(q)
    const wantsReduce = /reduce/.test(q)
    // 'all' 永远成立、'not all' 永远不成立，拿到的是真的 MediaQueryList / real lists that always / never match
    return real(wantsReduce === MOTION_CALM ? 'all' : 'not all')
  }
  document.documentElement.classList.toggle('lq-calm', MOTION_CALM)
}
