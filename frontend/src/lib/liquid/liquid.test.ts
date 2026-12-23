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
  removeEventListener(k: string, f: (e: any) => void) { this.on[k] = (this.on[k] ?? []).filter((x) => x !== f) }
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
const winOn: Record<string, ((e: any) => void)[]> = {}
const tick = (ms = 16) => { clock += ms; vi.advanceTimersByTime(ms); const l = rafs; rafs = []; l.forEach((f) => f(clock)) }

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const root = new El('html'), body = new El('body')
  root.offsetWidth = 1000; (root as any).clientWidth = 1000
  const document: any = new El('#document')
  Object.assign(document, { documentElement: root, body, createElement: (t: string) => new El(t), createElementNS: (_: string, t: string) => new El(t), activeElement: null })
  const win: any = {
    document, performance: { now: () => clock }, innerHeight: 800, innerWidth: 1000, WeakMap,
    CSS: { supports: () => true }, requestAnimationFrame: (f: any) => rafs.push(f), removeEventListener() {}, setTimeout: (f: any, ms: number) => setTimeout(f, ms),
    addEventListener: (k: string, f: (e: any) => void) => { (winOn[k] ??= []).push(f) }, DeviceOrientationEvent: class {},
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

describe('popup: nothing on screen changes that does not have to', () => {
  const doc = () => (globalThis as any).document
  /** 一直走到停稳 / run until it lands */
  const rest = (n = 260) => { for (let i = 0; i < n; i++) tick() }
  function make(o: Record<string, unknown> = {}) {
    const trig = new El('button'); trig.offsetLeft = 200; trig.offsetTop = 500; trig.offsetWidth = 80; trig.offsetHeight = 40
    const p = LQ.pop({ trigger: () => trig, anchor: 'center', width: 300, radius: 26, ...o }), st = LQ.state(p.panel)
    p.inner.offsetHeight = 200
    return { trig, p, st }
  }

  it('looks at the button only when opening and closing, never when the content changes height', () => {
    const { trig, p } = make(), box = trig.getBoundingClientRect.bind(trig)
    let looks = 0
    trig.getBoundingClientRect = () => { looks++; return box() }
    p.open(); rest(); p.inner.offsetHeight = 260; p.refit(); rest()
    expect(looks).toBe(1)
    p.close()
    expect(looks).toBe(2)
    rest()
    expect(p.state).toBe(0)
  })

  it('writes the changing material on the glass layer, not on the panel every element inside inherits from', () => {
    const { p, st } = make()
    p.open(); rest()
    expect(st.body.style['--lq-blur']).toBe('20px')
    expect(st.body.style['--lq-tint']).toBe('rgba(26,26,33,0.560)')
    for (const k of ['--lq-blur', '--lq-dim', '--lq-tint', '--lq-shadow']) expect(p.panel.style[k]).toBeUndefined()
    p.close(); rest()
  })

  it('passes through whole-pixel blurs only: every radius is a program the GPU has to compile', () => {
    const { p, st } = make(), seen = new Set<string>()
    p.open()
    for (let i = 0; i < 260; i++) { tick(); seen.add(st.body.style['--lq-blur']) }
    seen.delete('3.5px')   // 起点那颗玻璃自己的 / the starting glass's own
    expect([...seen].every((v) => /^\d+px$/.test(v))).toBe(true)
    p.close(); rest()
  })

  it('carries no mask of its own: the corner radius clips it', () => {
    const { p, st } = make(), wide = new El(); wide.setAttribute('data-lq-pad', '6'); wide.offsetWidth = 200; wide.offsetHeight = 60
    const ref = LQ.apply(wide, 'pill')
    p.open(); rest()
    p.panel.offsetWidth = 300; p.panel.offsetHeight = 200
    LQ.refresh()   // 假页面里没有 ResizeObserver，替它量一次 / no ResizeObserver here: measure on its behalf
    expect([st.w, st.h]).toEqual([300, 200])
    expect(st.body.style.maskImage).toBeUndefined(); expect(st.body.style.webkitMaskImage).toBeUndefined()
    expect(ref.body.style.maskImage).toContain('radial-gradient')   // 玻璃体比形状大出一圈的，照旧要裁 / glass that reaches past its shape still needs one
    p.close(); rest()
  })

  it('keeps the scroll position while measuring, and does nothing when the size did not change', () => {
    const { p } = make()
    let sc = 0, h = ''
    Object.defineProperty(p.inner.style, 'height', { get: () => h, set: (v: string) => { h = v; if (v === 'auto') sc = 0 } })
    Object.defineProperty(p.inner, 'scrollTop', { get: () => sc, set: (v: number) => { sc = v } })
    p.open(); rest(); sc = 120
    const paint = vi.spyOn(p, 'paint')
    p.refit()
    expect(sc).toBe(120); expect(paint).not.toHaveBeenCalled()
    p.inner.offsetHeight = 240; p.refit()
    expect(sc).toBe(120); expect(paint).toHaveBeenCalled()
    p.close(); rest()
  })

  it('shows its content at full size while still invisible, so it is painted once', () => {
    const { p } = make()
    p.open()
    for (let i = 0; i < 260; i++) {
      if (Number(p.inner.style.opacity || 1) <= 0.001) expect(p.inner.style.transform).not.toContain('scale(')
      tick()
    }
    p.close(); rest()
  })

  it('lets the content go fully opaque only once it has landed, or when a finger comes down inside', () => {
    const { p } = make()
    p.open()
    let top = 0
    for (let i = 0; i < 260 && p.inner.style.opacity !== ''; i++) { top = Math.max(top, Number(p.inner.style.opacity)); tick() }
    expect(top).toBe(0.999)
    expect(p.inner.style.opacity).toBe('')
    expect(p.px.x).toBe(1)   // 弹簧已经停下 / the spring has come to rest
    p.close(); rest()
    p.open()
    while (Number(p.inner.style.opacity) < 0.999) tick()
    expect(p.px.v).not.toBe(0)
    p.panel.on.pointerdown.forEach((f: any) => f({ target: p.panel, button: 0 }))
    expect(p.inner.style.opacity).toBe('')
    p.close()
    expect(p.still).toBe(false)
    rest()
  })

  it('draws its rim from strokes that follow the size', () => {
    const { p, st } = make(), g1 = () => ['x', 'y', 'width', 'height'].map((k) => Number(st.rim.el[0].attrs[k]))
    p.open(); rest()
    expect(st.spec.cls.has('is-rim')).toBe(true)
    expect(g1()).toEqual([6, 6, 288, 188])   // 12 像素宽的一圈，框往里收一半 / a 12 px stroke, inset by half of that
    p.inner.offsetHeight = 260; p.refit(); rest()
    expect(g1()).toEqual([6, 6, 288, 248])
    p.close(); rest()
  })

  it('keeps its large shadow on a layer right below the panel, in the page only while open', () => {
    const { p } = make(), kids = () => doc().body.children
    expect(p.sh.parentNode).toBeNull()
    p.open()
    expect(kids().indexOf(p.sh)).toBe(kids().indexOf(p.panel) - 1)
    rest()
    expect([p.sh.style.width, p.sh.style.height]).toEqual(['300px', '200px'])
    expect(p.sh.style.transform).not.toContain('scale(')
    expect(p.panel.style.boxShadow).toBe('0 0 0 .5px rgba(0,0,0,0.50)')
    p.close(); rest()
    expect(p.sh.parentNode).toBeNull()
    // 组件没关就被拆掉：清点时把影子也收走 / its component vanished without closing: the sweep takes the shadow too
    p.open(); tick()
    Object.defineProperty(p.panel, 'isConnected', { value: false, configurable: true })
    LQ.prune()
    expect(p.sh.parentNode).toBeNull()
    delete p.panel.isConnected
    p.close(); rest()
  })

  it('starts as the plain button it grew from, then turns to glass before the page shows through', () => {
    const { p, st } = make({ from: { blur: 0, dim: 1, tint: [255, 255, 255, 0.1], spec: 0 } }), look = () => [parseFloat(st.body.style['--lq-blur']), Number(st.body.style['--lq-dim'])]
    p.open()
    expect(look()).toEqual([0, 1])
    const q = (v: number) => { for (const s of [p.px, p.py, p.tx, p.ty]) s.x = v; p.paint(); return look() }
    expect(q(0.1)[0]).toBeGreaterThanOrEqual(3); expect(q(0.3)[1]).toBeLessThanOrEqual(0.68)
    let last = 1
    for (let v = 0; v <= 1; v += 0.05) { const d = q(v)[1]; expect(d).toBeLessThanOrEqual(last); last = d }   // 只会越来越暗，不会来回 / only ever darker, never back and forth
    p.close(); rest()
    expect(look()).toEqual([0, 1])
  })

  it('carries the glow of the press along on the glass itself, soft at the edges, and lets it dissolve', () => {
    const { trig, p, st } = make(), sp = LQ.apply(trig, 'pill').spec.style
    trig.tagName = 'BUTTON'; trig.closest = ((s: string) => (s === '[data-lq-live]' ? trig : null)) as any
    sp.getPropertyValue = (k: string) => sp[k] ?? ''
    const touch = (k: string) => (document as any).on[k].slice().forEach((f: any) => f({ target: trig, button: 0, pointerType: 'touch', clientX: trig.offsetLeft + 30, clientY: trig.offsetTop + 12 }))
    touch('pointerdown'); touch('pointerup')
    trig.className = 'on'   // 点下去的同一刻 React 把 lq 冲掉了 / React wipes lq in the same commit
    p.open()
    expect(trig.cls.has('lq')).toBe(true)
    expect(st.body.style.backgroundImage).toContain('130px circle at 30.0px 12.0px,rgba(255,255,255,0.280)')
    expect(p.ghost.style.backgroundImage ?? '').toBe('')
    rest()
    expect(st.body.style.backgroundImage).toBe('')
    p.close()
    expect(st.body.style.backgroundImage).toBe('')
    rest()
    touch('pointerdown'); touch('pointerup'); tick(250)   // 松手一会儿才打开：光已经暗下去一半多 / opened a moment later: the glow has mostly faded
    p.open()
    expect(Number(/rgba\(255,255,255,([\d.]+)\)/.exec(st.body.style.backgroundImage)![1])).toBeCloseTo(0.28 * 0.5 ** 1.7, 2)
    p.close(); rest()
    p.open()   // 键盘打开、没人按过：没有光 / opened from the keyboard: no glow
    expect(st.body.style.backgroundImage).toBe('')
    p.close(); rest()
  })

  it('a solid button thins out over the growing panel instead of filling it', () => {
    const { p, st } = make({ from: { blur: 0, dim: 1, tint: [92, 40, 240, 1] } })
    p.open()
    expect(st.body.style['--lq-tint']).toBe('rgba(92,40,240,1.000)')
    let most = 0
    for (let i = 0; i < 260; i++) {
      tick()
      const w = parseFloat(p.panel.style.width), h = parseFloat(p.panel.style.height)
      const [r, g, b, a] = st.body.style['--lq-tint'].match(/[\d.]+/g).map(Number)
      if (w * h > 30000 && b - (r + g) / 2 > 30) most = Math.max(most, a * (b - (r + g) / 2) / 174)   // 半块弹窗那么大时还剩多少紫 / how much violet is left at half the panel's size
    }
    expect(most).toBeLessThan(0.25)
    p.close(); rest()
    expect(st.body.style['--lq-tint']).not.toBe('')
  })
})

describe('popup rehearsal', () => {
  const doc = () => (globalThis as any).document
  function start() {
    const p = LQ.pop({ trigger: () => null, anchor: 'center', width: 300 }), done = vi.fn(), lens = new El('i')
    lens.setAttribute('data-rehearse', 'lens')
    p.inner.offsetHeight = 400
    p.inner.querySelectorAll = (sel: string) => (sel === '[data-rehearse]' ? [lens] : [])
    tick(3000)
    const stop = LQ.rehearse(p, '<b>x</b>', done)
    return { p, done, lens, stop, st: LQ.state(p.panel) }
  }
  const clean = (p: any) => {
    expect(p.panel.parentNode).toBe(doc().body); expect(p.panel.hidden).toBe(true); expect(p.inner.innerHTML).toBe('')
    expect(p.sh.parentNode).toBeNull(); expect(p.state).toBe(0); expect(p.A).toBeNull()
  }

  it('draws every blur radius and the lenses once, out of sight, then hands the panel back', () => {
    const { p, done, lens, st } = start(), blurs = new Set<string>()
    let shell: any = null
    for (let i = 0; i < 900 && !done.mock.calls.length; i++) {
      tick()
      if (!p.panel.hidden) { shell = p.panel.parentNode; blurs.add(st.body.style['--lq-blur']) }
    }
    expect(done.mock.calls).toEqual([[true]])
    expect(shell.style.cssText).toContain('opacity:.001'); expect(shell.attrs['aria-hidden']).toBe('true'); expect('data-lq-skip' in shell.attrs).toBe(true)
    expect(blurs.size).toBe(21)
    expect(lens.cls.has('lq')).toBe(true)
    expect(shell.parentNode).toBeNull()
    clean(p)
    // 排练过的面板照常能用 / the rehearsed panel then works as usual
    const trig = new El('button'); trig.offsetWidth = 80; trig.offsetHeight = 40; p.o.trigger = () => trig
    p.open()
    for (let i = 0; i < 260; i++) tick()
    expect(p.state).toBe(1); expect(parseFloat(p.panel.style.width)).toBe(300)
    p.close()
    for (let i = 0; i < 260; i++) tick()
  })

  it('packs up the moment anybody touches the screen', () => {
    const { p, done } = start()
    for (let i = 0; i < 60; i++) tick()
    expect(p.panel.hidden).toBe(false)
    doc().on.pointerdown.slice().forEach((f: any) => f({ target: doc().body }))
    expect(done.mock.calls).toEqual([[false]])
    clean(p)
    for (let i = 0; i < 300; i++) tick()
    expect(done).toHaveBeenCalledTimes(1); expect(p.panel.hidden).toBe(true)
  })
})

describe('glint', () => {
  const glass = () => { const e = new El(); e.offsetWidth = 200; e.offsetHeight = 60; return LQ.apply(e, 'pill') }
  const lean = (beta: number, gamma: number) => { tick(40); winOn.deviceorientation.forEach((f) => f({ beta, gamma })); for (let i = 0; i < 120; i++) tick() }

  it('follows how far the phone leans, and does not jump when gamma flips on an upright phone', () => {
    const st = glass()
    lean(30, 20)
    const x = Number(st.lx)
    expect(Math.abs(x)).toBeGreaterThan(5)
    lean(90, 89); const a = Number(st.lx)
    lean(90, -89)
    expect(Math.abs(Number(st.lx) - a)).toBeLessThan(1)
    lean(0, 0)
  })

  it('leaves the glasses under an open modal alone and lets them catch up when it closes', () => {
    const st = glass(), trig = new El('button'); trig.offsetWidth = 80; trig.offsetHeight = 40
    const p = LQ.pop({ trigger: () => trig, anchor: 'center', width: 300, modal: true })
    p.inner.offsetHeight = 200
    p.open(); for (let i = 0; i < 120; i++) tick()
    const was = st.lx
    lean(30, 25)
    expect(st.lx).toBe(was)
    p.close()
    expect(st.lx).not.toBe(was)
    for (let i = 0; i < 200; i++) tick()
    lean(0, 0)
  })
})
