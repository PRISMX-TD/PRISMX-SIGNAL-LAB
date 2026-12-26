// 决定常驻场景在哪儿画：能用 Worker 就用，不能或出问题就在页面里画 / decides where the ambient scene is drawn: worker if possible, page otherwise
//
// 画布的控制权只能交一次，所以每次开场景都用一张新画布；Worker 半路出问题（脚本拉不下来、报错、显卡重置）时
// 换一张新画布在页面里接着画，这次打开网页期间不再试 Worker。
// A canvas can be transferred only once, so every start uses a fresh one. If the worker fails at any point (script
// blocked, error, GPU reset) a new canvas takes its place on the page, and the worker isn't tried again this load.
import LQ from '../../../lib/liquid/liquid.js'
import { isAppHidden } from '../../../utils/appVisibility'
import { spotOk, type Scene, type SceneKey, type Size } from './env'
import { introCovers, runOnPage, type PageHooks } from './page'

export interface PageState {
  hidden: boolean
  busy: boolean
  covered: boolean
  scroll: number
}
export type ToWorker =
  | { t: 'start'; id: number; key: SceneKey; canvas: OffscreenCanvas; size: Size; state: PageState }
  | { t: 'stop'; id: number }
  | { t: 'resize'; id: number; size: Size }
  | { t: 'state'; id: number; state: PageState }
  | { t: 'asset'; id: number; data: unknown; cached: boolean }
  | { t: 'spot'; id: number; i: number }
export type FromWorker =
  | { t: 'ready'; ok: boolean; filter: boolean }
  | { t: 'alive'; id: number }
  | { t: 'lost'; id: number }
  | { t: 'asset'; id: number }
  | { t: 'spot'; id: number; pts: [number, number][] }

// 等脚本多久。网慢等不到就先在页面里画；脚本后来到了，下次开场景再用
// How long to wait for the script. On a slow network the page draws meanwhile, and the worker serves the next start once it's there
const LOAD_MS = 2500
const ALIVE_MS = 4000 // 交出画布后多久没动静就换回来 / silence after the hand-over before taking it back

let worker: Worker | null = null
let phase: 'off' | 'loading' | 'ready' | 'bad' = 'off'
let waiting: ((ok: boolean) => void) | null = null // 等 Worker 就绪的那个场景 / the scene waiting for the worker
let onMsg: ((m: FromWorker) => void) | null = null
let onFail: (() => void) | null = null
let loadTimer = 0
let slow = false
let ids = 0

function settle(ok: boolean) {
  window.clearTimeout(loadTimer)
  const w = waiting
  waiting = null
  if (w) w(ok)
}
function kill(next: 'off' | 'bad') {
  window.clearTimeout(loadTimer)
  if (worker) {
    worker.onmessage = worker.onerror = worker.onmessageerror = null
    worker.terminate()
  }
  worker = null
  slow = false
  phase = next
}
function fail() {
  if (phase === 'bad') return
  kill('bad')
  const f = onFail
  settle(false)
  if (f) f()
}

// 提前把 Worker 拉起来，跟节日脚本并行下载 / start the worker early, in parallel with the festival chunk
export function prepareAmbient() {
  if (phase !== 'off') return
  if (typeof Worker !== 'function' || typeof OffscreenCanvas !== 'function' || !('transferControlToOffscreen' in HTMLCanvasElement.prototype)) {
    phase = 'bad'
    return
  }
  phase = 'loading'
  try {
    worker = new Worker(new URL('./amb.worker.ts', import.meta.url), { type: 'module' })
  } catch {
    phase = 'bad'
    return
  }
  worker.onerror = (e) => { e.preventDefault(); fail() }
  worker.onmessageerror = fail
  worker.onmessage = (e: MessageEvent<FromWorker>) => {
    const m = e.data
    if (m.t !== 'ready') { if (onMsg) onMsg(m); return }
    // 页面里能用滤镜、Worker 里不能：画出来会不一样，不用 / the page has canvas filters but the worker doesn't: it would look different
    if (!m.ok || (!m.filter && 'filter' in CanvasRenderingContext2D.prototype)) { fail(); return }
    phase = 'ready'
    settle(true)
  }
}
// 节日收起时关掉 Worker / shut the worker down when the festival ends
export function releaseAmbient() {
  if (phase !== 'bad') kill('off')
}

export interface AmbientOpts extends PageHooks {
  key: SceneKey
  scene: Scene
  background?: string // 画布的 CSS 底色 / the canvas's CSS background
  scrolls?: boolean // 场景跟着页面滚动走 / the scene follows page scroll
  make: () => HTMLCanvasElement
  size: Size
  calm: boolean
}

export function runAmbient(o: AmbientOpts): { resize: (m: Size) => void; stop: () => void } {
  let size = o.size
  let page: ReturnType<typeof runOnPage> | null = null
  let live: { post: (m: ToWorker) => void; id: number; off: () => void } | null = null
  let dead = false
  let canvas = o.make()
  const style = () => {
    canvas.style.width = size.w + 'px'
    canvas.style.height = size.h + 'px'
    if (o.background) canvas.style.background = o.background
  }
  style()

  const onPage = () => { page = runOnPage(o.scene, canvas, size, o.calm, o) }
  const inWorker = () => {
    const w = worker as Worker
    const id = ++ids
    const read = (): PageState => ({ hidden: isAppHidden(), busy: LQ.busy(), covered: introCovers(), scroll: o.scrolls ? window.pageYOffset || 0 : 0 })
    let state = read()
    let alive = false
    const post = (m: ToWorker) => w.postMessage(m)
    const sync = () => {
      const n = read()
      if (n.hidden === state.hidden && n.busy === state.busy && n.covered === state.covered && n.scroll === state.scroll) return
      state = n
      post({ t: 'state', id, state })
    }
    const soon = () => { window.setTimeout(sync, 0) }
    // LQ.busy 没有通知，只能问；点击后立刻问一次，弹窗多半是点出来的。只是一个定时器，不会让页面重画
    // LQ.busy has no event, so poll, and ask right after a click, which is what opens most popups. A bare timer: no page frame
    const poll = window.setInterval(sync, 100)
    window.addEventListener('click', soon, true)
    document.addEventListener('visibilitychange', sync)
    if (o.scrolls) window.addEventListener('scroll', sync, { passive: true })
    let aliveTimer = 0
    const watch = () => {
      aliveTimer = window.setTimeout(() => {
        // 页面自己卡过的话，消息可能排在后面，让它先进来 / if the page itself stalled the message may be queued behind this timer
        aliveTimer = window.setTimeout(() => { if (!alive) { if (isAppHidden()) watch(); else fail() } }, 300)
      }, ALIVE_MS)
    }
    watch()
    onMsg = (m) => {
      if (m.t === 'ready' || m.id !== id) return
      if (m.t === 'alive') alive = true
      else if (m.t === 'lost') fail()
      else if (m.t === 'asset') {
        const reply = (data: unknown, cached: boolean) => { if (live && live.id === id) post({ t: 'asset', id, data, cached }) }
        if (o.asset) o.asset(reply)
        else reply(null, false)
      } else if (m.t === 'spot') {
        const bg = o.spot
        post({ t: 'spot', id, i: m.pts.findIndex((p) => !bg || spotOk(bg, p[0], p[1])) })
      }
    }
    const off = () => {
      window.clearInterval(poll)
      window.clearTimeout(aliveTimer)
      window.removeEventListener('click', soon, true)
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('scroll', sync)
      onMsg = null
      onFail = null
    }
    onFail = () => {
      off()
      live = null
      if (dead) return
      const old = canvas
      canvas = o.make()
      style()
      if (old.parentNode) old.parentNode.replaceChild(canvas, old)
      onPage()
    }
    live = { post, id, off }
    const c = canvas.transferControlToOffscreen()
    w.postMessage({ t: 'start', id, key: o.key, canvas: c, size, state } as ToWorker, [c])
  }

  // 减少动态效果时只画一帧，不用 Worker / calm mode draws one still frame: no worker
  if (o.calm) onPage()
  else {
    prepareAmbient()
    const go = (ok: boolean) => {
      if (dead) return
      if (!ok) { onPage(); return }
      try { inWorker() } catch { fail() }
    }
    if (phase === 'loading' && !slow) {
      waiting = go
      window.clearTimeout(loadTimer)
      loadTimer = window.setTimeout(() => { slow = true; settle(false) }, LOAD_MS)
    } else go(phase === 'ready')
  }

  return {
    resize(m) {
      size = m
      style()
      if (live) live.post({ t: 'resize', id: live.id, size: m })
      else if (page) page.resize(m)
    },
    stop() {
      dead = true
      waiting = null
      if (live) {
        live.off()
        live.post({ t: 'stop', id: live.id })
        live = null
      }
      if (page) {
        try { page.stop() } catch { /* 节日文件出错不该拖垮页面 / a festival file's error must not take the page down */ }
        page = null
      }
      canvas.remove()
    },
  }
}
