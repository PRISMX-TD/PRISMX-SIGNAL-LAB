// 常驻场景的 Worker：画布的控制权交过来以后，页面主线程卡住也不影响它画
// The ambient worker: once it owns the canvas, a stalled main thread no longer stops the animation
import { pacer } from '../pace'
import { ambient as christmas } from './christmas'
import { ambient as halloween } from './halloween'
import { ambient as midautumn } from './midautumn'
import { ambient as newyear } from './newyear'
import { ambient as spring } from './spring'
import type { AmbientCtx, Scene, SceneKey, Size } from './env'
import type { FromWorker, PageState, ToWorker } from './host'

const SCENES: Record<SceneKey, Scene> = { christmas, halloween, midautumn, newyear, spring }
const port = self as unknown as { postMessage: (m: FromWorker) => void; onmessage: ((e: MessageEvent<ToWorker>) => void) | null }

interface Run {
  id: number
  canvas: OffscreenCanvas
  stop: (() => void) | void
  sized: ((m: Size) => void) | null
  scrolled: (() => void) | null
  visible: (() => void)[]
  wake: (() => void) | null // 藏起来时停下的节拍 / the pacer parked while the page is hidden
  asset: ((d: unknown, cached: boolean) => void) | null
  spot: ((i: number) => void) | null
}
let run: Run | null = null
let st: PageState = { hidden: false, busy: false, covered: false, scroll: 0 }

function size(c: OffscreenCanvas, m: Size) {
  c.width = Math.round(m.w * m.dpr)
  c.height = Math.round(m.h * m.dpr)
}

function start(m: Extract<ToWorker, { t: 'start' }>) {
  const r: Run = { id: m.id, canvas: m.canvas, stop: undefined, sized: null, scrolled: null, visible: [], wake: null, asset: null, spot: null }
  run = r
  st = m.state
  m.canvas.addEventListener('contextlost', () => { if (run === r) port.postMessage({ t: 'lost', id: r.id }) })
  size(m.canvas, m.size)
  const ctx: AmbientCtx = {
    canvas: m.canvas,
    ...m.size,
    calm: false,
    resize: (fn) => { r.sized = fn },
    mk: (w, h) => new OffscreenCanvas(w || 300, h || 150),
    pacer: (fn) => {
      const p = pacer(fn)
      return {
        // Worker 不一定跟着页面一起歇，藏起来时自己停 / a worker may not be throttled with the page, so park while hidden
        next: () => { if (st.hidden) r.wake = p.next; else p.next() },
        stop: () => { r.wake = null; p.stop() },
      }
    },
    busy: () => st.busy,
    hidden: () => st.hidden,
    covered: () => st.covered,
    scroll: () => st.scroll,
    onScroll: (fn) => { r.scrolled = fn },
    onVisible: (fn) => { r.visible.push(fn) },
    idle: (fn) => {
      const id = setTimeout(fn, 0)
      return () => clearTimeout(id)
    },
    asset: (cb) => {
      r.asset = cb
      port.postMessage({ t: 'asset', id: r.id })
    },
    spot: (gen, tries, cb) => {
      const pts: [number, number][] = []
      for (let i = 0; i < tries; i++) pts.push(gen())
      r.spot = (i) => { const p = pts[i < 0 ? tries - 1 : i]; cb(p[0], p[1], i >= 0) }
      port.postMessage({ t: 'spot', id: r.id, pts })
    },
  }
  r.stop = SCENES[m.key](ctx)
  requestAnimationFrame(() => { if (run === r) port.postMessage({ t: 'alive', id: r.id }) })
}

function stop() {
  const r = run
  run = null
  if (!r) return
  if (r.stop) r.stop()
  r.canvas.width = r.canvas.height = 1
}

port.onmessage = (e) => {
  const m = e.data
  if (m.t === 'start') { stop(); start(m); return }
  const r = run
  if (!r || m.id !== r.id) return
  if (m.t === 'stop') stop()
  else if (m.t === 'resize') {
    size(r.canvas, m.size)
    if (r.sized) r.sized(m.size)
  } else if (m.t === 'state') {
    const was = st
    st = m.state
    if (was.hidden !== st.hidden) {
      r.visible.forEach((f) => f())
      if (!st.hidden && r.wake) { const w = r.wake; r.wake = null; w() }
    }
    if (was.scroll !== st.scroll && r.scrolled) r.scrolled()
  } else if (m.t === 'asset') {
    if (r.asset) r.asset(m.data, m.cached)
  } else if (m.t === 'spot') {
    if (r.spot) r.spot(m.i)
  }
}

// 报告这里能不能画出跟页面里一样的东西 / report whether this worker can draw what the page would
let filter = false
let ok = false
try {
  const c = new OffscreenCanvas(1, 1).getContext('2d')
  ok = !!c && typeof requestAnimationFrame === 'function'
  filter = !!c && 'filter' in c
} catch {
  ok = false
}
port.postMessage({ t: 'ready', ok, filter })
