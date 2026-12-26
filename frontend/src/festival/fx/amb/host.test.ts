// 常驻场景在 Worker 和页面之间怎么选、出问题怎么换回来 / choosing worker or page for the ambient scene, and falling back
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spotOk, type AmbientCtx } from './env'

type Msg = { t: string; id?: number; [k: string]: unknown }
class FakeCanvas {
  style: Record<string, string> = {}
  width = 0
  height = 0
  parentNode: { replaceChild: (n: FakeCanvas, o: FakeCanvas) => void } | null
  given = false
  constructor(private page: FakeCanvas[]) {
    page.push(this)
    this.parentNode = { replaceChild: (n, o) => { page.splice(page.indexOf(n), 1); page[page.indexOf(o)] = n } }
  }
  remove() { const i = this.page.indexOf(this); if (i >= 0) this.page.splice(i, 1) }
  transferControlToOffscreen() {
    if (this.given) throw new Error('already transferred')
    this.given = true
    return { off: true }
  }
}
let workers: FakeWorker[] = []
class FakeWorker {
  onmessage: ((e: { data: Msg }) => void) | null = null
  onerror: ((e: { preventDefault: () => void }) => void) | null = null
  onmessageerror: (() => void) | null = null
  sent: Msg[] = []
  dead = false
  constructor() { workers.push(this) }
  postMessage(m: Msg) { this.sent.push(m) }
  terminate() { this.dead = true }
  say(m: Msg) { if (this.onmessage) this.onmessage({ data: m }) }
  types() { return this.sent.map((m) => m.t) }
}
const lq = vi.hoisted(() => ({ busy: false }))
vi.mock('../../../lib/liquid/liquid.js', () => ({ default: { busy: () => lq.busy } }))

let page: FakeCanvas[] = []
let drawn: AmbientCtx[] = []
let stopped = 0
const scene = (ctx: AmbientCtx) => { drawn.push(ctx); return () => { stopped++ } }
const size = { w: 390, h: 844, dpr: 2 }
const opts = (o = {}) => ({ key: 'christmas' as const, scene, make: () => new FakeCanvas(page) as unknown as HTMLCanvasElement, size, calm: false, ...o })
const ready = { t: 'ready', ok: true, filter: true }

let host: typeof import('./host')
beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  workers = []; page = []; drawn = []; stopped = 0; lq.busy = false
  const target = { addEventListener: vi.fn(), removeEventListener: vi.fn() }
  vi.stubGlobal('window', { ...target, pageYOffset: 0, setTimeout, clearTimeout, setInterval, clearInterval })
  vi.stubGlobal('document', { ...target, hidden: false, documentElement: { classList: { contains: () => false } } })
  vi.stubGlobal('Worker', FakeWorker)
  vi.stubGlobal('OffscreenCanvas', class {})
  vi.stubGlobal('HTMLCanvasElement', FakeCanvas)
  vi.stubGlobal('CanvasRenderingContext2D', class { get filter() { return '' } })
  host = await import('./host')
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('runAmbient', () => {
  it('hands a fresh canvas to one shared worker on every start', () => {
    const a = host.runAmbient(opts())
    expect(page[0].given).toBe(false)
    workers[0].say(ready)
    expect(page[0].given).toBe(true)
    a.stop()
    expect(page).toHaveLength(0)
    const b = host.runAmbient(opts())
    expect(workers).toHaveLength(1)
    expect(workers[0].types()).toEqual(['start', 'stop', 'start'])
    b.stop()
    host.releaseAmbient()
    expect(workers[0].dead).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    expect(drawn).toHaveLength(0)
  })

  it('never starts a scene that was stopped while the worker loaded', () => {
    host.runAmbient(opts()).stop()
    workers[0].say(ready)
    expect(workers[0].sent).toEqual([])
    expect(drawn).toHaveLength(0)
  })

  it('draws on the page in calm mode, without a worker', () => {
    host.runAmbient(opts({ calm: true }))
    expect(workers).toHaveLength(0)
    expect(drawn[0].calm).toBe(true)
  })

  it.each([
    ['script error', () => workers[0].onerror?.({ preventDefault() {} })],
    ['context loss', () => workers[0].say({ t: 'lost', id: 1 })],
    ['silence after the hand-over', () => vi.advanceTimersByTime(5000)],
  ])('replaces the canvas and draws on the page after %s, and does not retry', (_n, breakIt) => {
    const a = host.runAmbient(opts())
    workers[0].say(ready)
    const old = page[0]
    breakIt()
    expect(workers[0].dead).toBe(true)
    expect(page).toHaveLength(1)
    expect(page[0]).not.toBe(old)
    expect(drawn).toHaveLength(1)
    a.stop()
    expect(stopped).toBe(1)
    expect(page).toHaveLength(0)
    host.runAmbient(opts())
    expect(workers).toHaveLength(1)
    expect(drawn).toHaveLength(2)
  })

  it('draws on the page when the script is slow, and uses the worker on the next start', () => {
    const a = host.runAmbient(opts())
    vi.advanceTimersByTime(2600)
    expect(drawn).toHaveLength(1)
    workers[0].say(ready)
    expect(page[0].given).toBe(false)
    a.stop()
    host.runAmbient(opts())
    expect(page[0].given).toBe(true)
    expect(drawn).toHaveLength(1)
  })

  it('stays on the page when the worker lacks canvas filters the page has', () => {
    host.runAmbient(opts())
    workers[0].say({ t: 'ready', ok: true, filter: false })
    expect(drawn).toHaveLength(1)
  })

  it('pauses when the App shell reports background even though document.hidden stays false', async () => {
    const { APP_BACKGROUND_EVENT, APP_FOREGROUND_EVENT } = await import('../../../utils/appVisibility')
    const listen = (window.addEventListener as unknown as ReturnType<typeof vi.fn>).mock.calls as [string, () => void][]
    const tell = (name: string) => listen.filter(([n]) => n === name).forEach(([, fn]) => fn())
    host.runAmbient(opts())
    workers[0].say(ready)
    workers[0].say({ t: 'alive', id: 1 })
    tell(APP_BACKGROUND_EVENT)
    vi.advanceTimersByTime(100)
    expect(workers[0].sent.slice(-1)[0]).toMatchObject({ t: 'state', state: { hidden: true } })
    tell(APP_FOREGROUND_EVENT)
    vi.advanceTimersByTime(100)
    expect(workers[0].sent.slice(-1)[0]).toMatchObject({ t: 'state', state: { hidden: false } })
  })

  it('forwards popup pauses, resizes and page-only answers', () => {
    const a = host.runAmbient(opts({ asset: (cb: (d: unknown, c: boolean) => void) => cb('moon', true), spot: (x: number) => x > 5 }))
    workers[0].say(ready)
    workers[0].say({ t: 'alive', id: 1 })
    lq.busy = true
    vi.advanceTimersByTime(100)
    expect(workers[0].sent[1]).toMatchObject({ t: 'state', state: { busy: true } })
    a.resize({ w: 800, h: 600, dpr: 1 })
    workers[0].say({ t: 'asset', id: 1 })
    workers[0].say({ t: 'spot', id: 1, pts: [[1, 1], [20, 1]] })
    expect(workers[0].sent.slice(2)).toEqual([
      { t: 'resize', id: 1, size: { w: 800, h: 600, dpr: 1 } },
      { t: 'asset', id: 1, data: 'moon', cached: true },
      { t: 'spot', id: 1, i: 1 },
    ])
    expect(page[0].style.width).toBe('800px')
  })
})

describe('spotOk', () => {
  it('needs the point and one neighbour on bare background', () => {
    expect(spotOk(() => true, 5, 5)).toBe(true)
    expect(spotOk((x, y) => x === 5 && y === 5, 5, 5)).toBe(false)
    expect(spotOk((x, y) => (x === 5 || x === -5) && y === 5, 5, 5)).toBe(true)
    expect(spotOk((x) => x !== 5, 5, 5)).toBe(false)
  })
})
