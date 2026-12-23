// 登录后的外壳挂上以后调一次：等页面静下来、没人碰屏幕，就把弹窗在看不见的地方排练一遍（为什么要排练见 liquid.js 的 rehearse）。
// 节日开场还盖着、切到了后台、刚碰过屏幕，都再等等；被打断最多重来几次。只有带折射的浏览器（安卓 App、Chrome 一类）要做。
// 样板连同它的文案、样式到这时候才去取，不占首屏。
// Called once by the signed-in shell: when the page is quiet and nobody is touching it, rehearse a popup out of sight (why: see
// rehearse in liquid.js). It waits while the festival intro covers the page, while hidden and right after a touch, and retries a few
// times if interrupted. Only for browsers with refraction (the Android app, Chrome and friends). The sample, its texts and its styles
// are fetched only then, so the first screen doesn't pay for them.
import LQ from '../../lib/liquid/liquid.js'
import { ensureMoreLocale } from '../../i18n'
import { onIdle } from '../../utils/idle'
import { rehearsePop } from './GlassPop'

const FIRST = 2500, AGAIN = 2000, QUIET = 1200, TRIES = 5

let done = false
export function warmPops(): () => void {
  if (done || !LQ.refract) return () => {}
  let timer = 0, tries = 0, touched = 0, off = false, html = '', cancel: (() => void) | null = null
  const touch = () => { touched = Date.now() }
  const evs = ['pointerdown', 'wheel', 'keydown', 'scroll'] as const
  const stop = () => {
    if (off) return
    off = true
    window.clearTimeout(timer)
    cancel?.()
    evs.forEach((e) => document.removeEventListener(e, touch, true))
  }
  const again = () => { if (!off) timer = window.setTimeout(go, AGAIN) }
  const over = (ok: boolean) => { if (ok || ++tries >= TRIES) { done = true; stop() } else again() }
  const go = () => {
    if (off) return
    if (document.hidden || LQ.busy() || Date.now() - touched < QUIET || document.querySelector('.fx-intro, .lq-pop:not([hidden])')) return again()
    // 取回来要一会儿，这期间可能有人碰了屏幕：从头再看一遍条件 / fetching takes a moment and someone may touch the screen meanwhile: check again from the top
    if (!html) { void Promise.all([import('./warmSample'), ensureMoreLocale()]).then(([m]) => { html = m.warmSample(); go() }, () => { if (!off) over(false) }); return }
    cancel = onIdle(() => {
      if (off) return
      cancel = rehearsePop(html, (ok) => { cancel = null; if (!off) over(ok) })
    }, 1500)
  }
  evs.forEach((e) => document.addEventListener(e, touch, { capture: true, passive: true }))
  timer = window.setTimeout(go, FIRST)
  return stop
}
