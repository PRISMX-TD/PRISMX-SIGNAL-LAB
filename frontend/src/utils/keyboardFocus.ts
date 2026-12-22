// 手机上的焦点框：关掉弹层时程序把焦点还给原来那颗钮（读屏要靠它），安卓返回键也算「按键」，浏览器就当成键盘操作，
// 给钮套上一圈紫框（底栏的「仪表盘」最常见）。这里认真按过 Tab / 方向键才在 <html> 上加 kb-nav，手指一碰就拿掉；
// 触屏上没有 kb-nav 时不画框（layer-base.css）。电脑不受影响，接了键盘的平板按 Tab 照样有框。
// Focus rings on touch devices: closing a layer returns focus to its trigger (screen readers need that) and Android's
// back key counts as a key press, so the browser draws a violet ring around the button. kb-nav is set on <html> only
// after a real Tab / arrow press and dropped on touch; layer-base.css hides the ring on touch devices without it.
// Desktops are unaffected, and a tablet with a keyboard still gets its ring.
const NAV = /^(Tab|Arrow(Up|Down|Left|Right))$/

export function trackKeyboardNav(doc: Document = document): void {
  const c = doc.documentElement.classList
  doc.addEventListener('keydown', (e) => { if (NAV.test(e.key)) c.add('kb-nav') }, true)
  doc.addEventListener('pointerdown', () => { if (c.contains('kb-nav')) c.remove('kb-nav') }, { capture: true, passive: true })
}
