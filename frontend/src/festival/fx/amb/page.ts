// 在页面里跑常驻场景：减少动态效果时、浏览器不支持时、Worker 出问题时 / runs a scene on the page: calm mode, unsupported browsers, worker trouble
import LQ from '../../../lib/liquid/liquid.js'
import { APP_BACKGROUND_EVENT, APP_FOREGROUND_EVENT, isAppHidden } from '../../../utils/appVisibility'
import { pacer } from '../pace'
import { spotOk, type AmbientCtx, type Scene, type Size } from './env'

export interface PageHooks {
  asset?: (cb: (data: unknown, cached: boolean) => void) => void
  spot?: (x: number, y: number) => boolean
}

export function introCovers(): boolean {
  const c = document.documentElement.classList
  return c.contains('fx-intro-on') && !c.contains('fx-intro-warm')
}

export function runOnPage(scene: Scene, canvas: HTMLCanvasElement, m: Size, calm: boolean, hooks: PageHooks) {
  let sized: ((m: Size) => void) | null = null
  const offs: (() => void)[] = []
  const ric = window.requestIdleCallback as typeof window.requestIdleCallback | undefined
  const fit = (n: Size) => {
    canvas.width = Math.round(n.w * n.dpr)
    canvas.height = Math.round(n.h * n.dpr)
  }
  const ctx: AmbientCtx = {
    canvas,
    ...m,
    calm,
    resize: (fn) => { sized = fn },
    mk: (w, h) => {
      const c = document.createElement('canvas')
      if (w) c.width = w
      if (h) c.height = h
      return c
    },
    pacer,
    busy: () => LQ.busy(),
    // App 切后台时 document.hidden 往往不变，要问 isAppHidden / document.hidden often stays false in a backgrounded App
    hidden: isAppHidden,
    covered: introCovers,
    scroll: () => window.pageYOffset || 0,
    onScroll: (fn) => {
      window.addEventListener('scroll', fn, { passive: true })
      offs.push(() => window.removeEventListener('scroll', fn))
    },
    onVisible: (fn) => {
      document.addEventListener('visibilitychange', fn)
      window.addEventListener(APP_BACKGROUND_EVENT, fn)
      window.addEventListener(APP_FOREGROUND_EVENT, fn)
      offs.push(() => {
        document.removeEventListener('visibilitychange', fn)
        window.removeEventListener(APP_BACKGROUND_EVENT, fn)
        window.removeEventListener(APP_FOREGROUND_EVENT, fn)
      })
    },
    idle: (fn) => {
      if (ric) {
        const id = ric(fn, { timeout: 400 })
        return () => window.cancelIdleCallback(id)
      }
      const id = window.setTimeout(fn, 60)
      return () => window.clearTimeout(id)
    },
    asset: (cb) => (hooks.asset ? hooks.asset(cb) : cb(null, false)),
    spot: (gen, tries, cb) => {
      let p: [number, number] = [0, 0]
      let ok = false
      for (let i = 0; i < tries && !ok; i++) {
        p = gen()
        ok = !hooks.spot || spotOk(hooks.spot, p[0], p[1])
      }
      cb(p[0], p[1], ok)
    },
  }
  fit(m)
  const stop = scene(ctx)
  return {
    resize(n: Size) {
      fit(n)
      if (sized) sized(n)
    },
    stop() {
      offs.forEach((f) => f())
      if (stop) stop()
    },
  }
}
