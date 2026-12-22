// 用一份最小的假 DOM 跑真的引擎：选中块的飞行、位移图缓存、弹窗停稳后解锁
// Runs the real engine on a minimal fake DOM: lens flights, the map cache, popups that never rebuild their glass
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMapCache } from './mapCache'
import { flightLength, planFlight, sampleFlight } from './flight'

/* eslint-disable @typescript-eslint/no-explicit-any */
let clock = 0
let rafs: ((t: number) => void)[] = []
let encodes = 0
const anims: any[] = []

class El {
  nodeType = 1; tagName: string; parentNode: any = null; children: any[] = []
  attrs: Record<string, string> = {}; cls = new Set<string>(); on: Record<string, ((e: any) => void)[]> = {}
  offsetLeft = 0; offsetTop = 0; offsetWidth = 0; offsetHeight = 0; clientLeft = 0; clientTop = 0; offsetParent: any = null
  style: any; hidden = false; innerHTML = ''; complete = true; naturalWidth = 1; width = 0; height = 0
  constructor(tag = 'div') {
    this.tagName = tag
    const st: any = {}
    st.setProperty = (k: string, v: string) => { st[k] = v }
    this.style = st
  }
  get className() { return [...this.cls].join(' ') }
  set className(v: string) { this.cls = new Set(v.split(/\s+/).filter(Boolean)) }
  get classList() {
    const c = this.cls
    return {
      add: (...n: string[]) => n.forEach((x) => c.add(x)), remove: (...n: string[]) => n.forEach((x) => c.delete(x)), contains: (n: string) => c.has(n),
      toggle: (n: string, v?: boolean) => { if (v ?? !c.has(n)) c.add(n); else c.delete(n) },
    }
  }
  get firstChild() { return this.children[0] ?? null }
  get attributes() { return [] }
  get isConnected() { return true }
  setAttribute(k: string, v: unknown) { this.attrs[k] = String(v) }
  setAttributeNS(_: string, k: string, v: unknown) { this.attrs[k] = String(v) }
  getAttribute(k: string) { return this.attrs[k] ?? null }
  hasAttribute(k: string) { return k in this.attrs }
  removeAttribute(k: string) { delete this.attrs[k] }
  appendChild(n: any) { return this.insertBefore(n, null) }
  insertBefore(n: any, ref: any) {
    n.parentNode?.removeChild(n)
    const i = ref ? this.children.indexOf(ref) : -1
    if (i < 0) this.children.push(n); else this.children.splice(i, 0, n)
    n.parentNode = this
    return n
  }
  removeChild(n: any) { this.children = this.children.filter((c) => c !== n); n.parentNode = null }
  contains(n: any): boolean { return n === this || this.children.some((c) => c.contains(n)) }
  querySelectorAll(sel: string) { return sel === 'a' ? this.children.filter((c) => c.tagName === 'a') : [] }
  querySelector() { return null }
  closest() { return null }
  matches() { return false }
  addEventListener(k: string, f: (e: any) => void) { (this.on[k] ??= []).push(f) }
  removeEventListener() {}
  focus() {}
  getBoundingClientRect() { return { left: this.offsetLeft, top: this.offsetTop, width: this.offsetWidth, height: this.offsetHeight } }
  getContext() { return { scale() {}, fillRect() {}, drawImage() {}, putImageData() {}, createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }) } }
  toDataURL() { encodes++; return 'data:' + encodes }
  animate(frames: any[], o: any) {
    const a = { frames, o, t0: clock, dead: false, get currentTime() { return Math.min(o.duration, clock - a.t0) }, get playState() { return clock - a.t0 >= o.duration ? 'finished' : 'running' }, cancel() { a.dead = true } }
    anims.push(a)
    return a
  }
}

let LQ: any
const tick = (ms = 16) => { clock += ms; vi.advanceTimersByTime(ms); const l = rafs; rafs = []; l.forEach((f) => f(clock)) }

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const root = new El('html'), body = new El('body')
  root.offsetWidth = 1000
  const document: any = new El('#document')
  Object.assign(document, { documentElement: root, body, createElement: (t: string) => new El(t), createElementNS: (_: string, t: string) => new El(t), activeElement: null })
  const win: any = {
    document, performance: { now: () => clock }, innerHeight: 800, innerWidth: 1000, WeakMap,
    CSS: { supports: () => true }, requestAnimationFrame: (f: any) => rafs.push(f), addEventListener() {}, removeEventListener() {},
    getComputedStyle: (e: El) => ({ borderTopLeftRadius: e.style.borderRadius || '20px', getPropertyValue: () => '', position: 'relative', paddingTop: '0', paddingBottom: '0' }),
    localStorage: { getItem: () => null }, sessionStorage: { getItem: () => null, setItem() {} },
  }
  vi.stubGlobal('window', win); vi.stubGlobal('document', document); vi.stubGlobal('CSS', win.CSS)
  vi.stubGlobal('performance', win.performance); vi.stubGlobal('getComputedStyle', win.getComputedStyle)
  vi.stubGlobal('navigator', { userAgent: 'Chrome/120' }); vi.stubGlobal('Image', class extends El {})
  // @ts-ignore 引擎是纯 JS / plain JS engine
  LQ = (await import('./liquid.js')).default
})
beforeEach(() => { anims.length = 0; for (let i = 0; i < 200 && rafs.length; i++) tick() })

const springs = () => [new LQ.Spring(0, 15, 0.78, 0.03), new LQ.Spring(80, 24, 0.86, 0.03), new LQ.Spring(0, 16, 0.6, 0.003)]
function track() {
  const tr = new El('nav')
  tr.offsetWidth = 300
  const items = [[0, 80], [80, 100], [180, 120]].map(([x, w], i) => {
    const a = new El('a')
    a.offsetLeft = x; a.offsetWidth = w; a.offsetHeight = 40; a.offsetParent = tr
    if (!i) a.setAttribute('aria-current', 'page')
    return tr.appendChild(a)
  })
  return { tr, items, lens: LQ.lens(tr, { items: 'a' }) }
}
const select = (items: El[], i: number) => items.forEach((a, k) => { if (k === i) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current') })
const parse = (s: string) => s.match(/-?\d+(\.\d+)?/g)!.filter((_, i) => i !== 0).map(Number)   // 去掉 translate3d 里的 3 / drop the 3 of translate3d

describe('planFlight', () => {
  it('follows the live springs and ends on the target', () => {
    const [X, W, K] = springs(); X.to = 200; W.to = 120; K.to = 1
    const [x] = springs(); x.to = 200
    const f = planFlight(X, W, K)
    for (let i = 0; i < 30; i++) x.step(1 / 60)
    expect(sampleFlight(f, 500).x).toBeCloseTo(x.x, 3)
    expect(sampleFlight(f, flightLength(f))).toEqual({ x: 200, xv: 0, w: 120, wv: 0, k: 0, kv: 0 })
    expect(f.land).toBeGreaterThan(0)
    expect(flightLength(f)).toBeLessThan(2000)
  })
})

describe('lens', () => {
  it('plays on the compositor, looks as wide as the spring says, and rests on the target', () => {
    const { items, lens } = track()
    select(items, 2); lens.go(items[2])
    expect(anims).toHaveLength(1)
    expect(lens.thumb.style.width).toBe('120.00px')
    const [x, , , sx] = parse(anims[0].frames[0].transform)
    // 第一帧看上去仍是原来那一项：左边 0、宽 80 / first frame still looks like the old item
    expect(120 * sx).toBeCloseTo(80, 1)
    expect(x + 60 - (120 * sx) / 2).toBeCloseTo(0, 1)
    tick(5000)   // 主线程堵了很久 / a long main-thread stall
    expect(lens.flight).toBeNull()
    expect(lens.fly).toBe(false)
    expect(lens.X.x).toBe(180)
    expect(parse(lens.thumb.style.transform)).toEqual([180, 0, 0, 1, 1])
  })
  it('redirects from where it is, at the speed it has', () => {
    const { items, lens } = track()
    lens.go(items[2]); tick(); tick(100)
    const x = lens.X.x, v = lens.X.v
    expect(x).toBeGreaterThan(10); expect(v).toBeGreaterThan(0)
    lens.go(items[1])
    expect(anims[0].dead).toBe(true)
    expect(lens.flight.plan.s[0].x).toBeCloseTo(x, 5)
    expect(lens.flight.plan.s[0].xv).toBeCloseTo(v, 5)
    lens.go(items[1])   // 同一个目标不重来 / same target: no restart
    expect(anims).toHaveLength(2)
  })
  it('falls back to frame-by-frame springs without Element.animate', () => {
    const { items, lens } = track()
    lens.thumb.animate = undefined
    select(items, 1); lens.go(items[1])
    for (let i = 0; i < 200; i++) tick()
    expect(lens.X.x).toBe(80)
    expect(lens.thumb.style.width).toBe('100.00px')
  })
})

describe('baked maps', () => {
  const glass = () => { const e = new El(); e.offsetWidth = 200; e.offsetHeight = 60; return LQ.apply(e, 'pill') }
  it('is drawn once per size and shared', () => {
    const a = glass()
    expect(a.baked).toBeFalsy()
    tick(500); tick(100)
    expect(a.baked).toBe(true)
    const n = encodes, b = glass()
    expect(b.baked).toBe(true)
    expect(encodes).toBe(n)
  })
  it('LRU respects count and pixel caps', () => {
    const c = createMapCache<number>(2, 100)
    c.set('a', 1, 40); c.set('b', 2, 40); c.get('a'); c.set('c', 3, 40)
    expect([c.get('a'), c.get('b'), c.get('c')]).toEqual([1, undefined, 3])
    c.set('d', 4, 90)
    expect([c.get('a'), c.get('c'), c.get('d')]).toEqual([undefined, undefined, 4])
    c.set('e', 5, 101)
    expect(c.get('e')).toBeUndefined()
  })
})

describe('popup glass', () => {
  it('the first modal of a page load fades its scrim in: the transparent state is committed before .on', () => {
    // 遮罩是第一次开弹窗才建的；不先读一次样式，浏览器没有「透明」这个起点，整屏一帧变暗（手机上的那一闪）
    const seen: boolean[] = [], raw = (globalThis as any).window.getComputedStyle
    ;(globalThis as any).window.getComputedStyle = (e: El) => {
      const cs = raw(e)
      if (e.cls.has('lq-scrim')) Object.defineProperty(cs, 'opacity', { get: () => { seen.push(e.cls.has('on')); return '0' } })
      return cs
    }
    const trig = new El('button'); trig.offsetWidth = 80; trig.offsetHeight = 40
    const p = LQ.pop({ trigger: () => trig, width: 300, modal: true })
    p.open()
    ;(globalThis as any).window.getComputedStyle = raw
    expect(seen).toEqual([false])
    p.close()
  })

  it('never rebuilds its filter while open or at rest, and reopens mid-close', () => {
    // 停下来也不换滤镜：换就是当着人的面拆装一遍，点里面的按钮改了高度还要再来两遍
    const trig = new El('button')
    trig.offsetWidth = 40; trig.offsetHeight = 40
    const closed = vi.fn()
    const p = LQ.pop({ trigger: () => trig, width: 300, onClose: closed }), st = LQ.state(p.panel)
    p.inner.offsetHeight = 200
    p.open(); tick()
    expect(st.lock).toBe(true)
    for (let i = 0; i < 200; i++) tick()
    expect(st.lock).toBe(true); expect(st.baked).toBeFalsy(); expect(st.bt).toBeFalsy()
    p.inner.offsetHeight = 260; p.refit()
    for (let i = 0; i < 200; i++) tick()
    expect(st.lock).toBe(true); expect(st.baked).toBeFalsy(); expect(st.bt).toBeFalsy()
    p.close(); tick()
    p.open()
    for (let i = 0; i < 200; i++) tick()
    expect(p.state).toBe(1); expect(closed).not.toHaveBeenCalled()
    p.close()
    for (let i = 0; i < 200; i++) tick()
    expect(p.state).toBe(0); expect(closed).toHaveBeenCalledTimes(1)
  })

  it('fades its glass in and out on a trigger with no surface of its own, not on a filled one', () => {
    const raw = (globalThis as any).window.getComputedStyle
    let bg = 'rgba(0, 0, 0, 0)'
    const css = (e: El) => Object.assign(raw(e), { backgroundColor: bg, backgroundImage: 'none' })
    ;(globalThis as any).window.getComputedStyle = css; vi.stubGlobal('getComputedStyle', css)
    const run = () => {
      const trig = new El('button'); trig.offsetWidth = 40; trig.offsetHeight = 40
      const p = LQ.pop({ trigger: () => trig, width: 300 }), st = LQ.state(p.panel)
      p.inner.offsetHeight = 200
      p.open()
      const first = st.body.style.opacity
      for (let i = 0; i < 200; i++) tick()
      const rest = st.body.style.opacity
      p.close()
      let last = ''
      for (let i = 0; i < 200 && p.state; i++) { last = st.body.style.opacity; tick() }
      return [first, rest, last]
    }
    const [first, rest, last] = run()
    expect(Number(first)).toBe(0); expect(rest).toBe(''); expect(last).not.toBe(''); expect(Number(last)).toBeLessThan(0.1)
    bg = 'rgba(255, 255, 255, 0.12)'
    expect(run().every((v) => !v)).toBe(true)
    ;(globalThis as any).window.getComputedStyle = raw; vi.stubGlobal('getComputedStyle', raw)
  })
})
