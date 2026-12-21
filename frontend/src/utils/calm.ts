// 2.0 的动效开关：默认播放，账户偏好里关了（液态玻璃引擎给 <html> 加 lq-calm）才停；不看系统的「减少动态效果」。
// 2.0 motion switch: on by default, off only when the account preference is off (the glass engine puts lq-calm on <html>);
// the OS reduced-motion setting is not consulted.
export function isCalm(): boolean {
  return typeof document !== 'undefined' && document.documentElement.classList.contains('lq-calm')
}
