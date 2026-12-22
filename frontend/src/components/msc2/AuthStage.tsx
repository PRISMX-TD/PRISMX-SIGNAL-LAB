// 登录注册页的背景（样稿 03 页面样稿/登录注册.html 的 auth-stage.js）：一条走到止盈的信号，K 线画成立体的
// （authBars.ts，WebGL2）；没有 WebGL2 的浏览器换成同一条信号的平面版（canvas 2D）。品种和价位两块字贴在 K 线上。
// 电脑上信号在登录框左边，左下角放一段字（注册：免费能用什么；补资料：边打边出现的昵称）；窄屏信号在上面一段。
// 这是一张装饰图：价位是固定的示意，不是行情，所以整块对读屏隐藏。
//
// Backdrop of the auth pages: one signal running to take-profit, drawn as 3D candlesticks (WebGL2) or, without it,
// the same signal flat on a 2D canvas, with two labels pinned to it. Decorative (the prices are a fixed illustration,
// not quotes), so it is hidden from screen readers.
import { memo, useEffect, useImperativeHandle, useRef, forwardRef, type ReactNode } from 'react'
import SymbolLogo from '../charts/pro/SymbolLogo'
import Ic from '../dash2/Ic'
import { authBars } from './authBars'
import LQ from '../../lib/liquid/liquid.js'

export type AuthHero = 'none' | 'free' | 'id'
export interface AuthStageHandle { jolt: () => void }

type Bar = { o: number; c: number; h: number; l: number }
const isM = () => window.matchMedia('(max-width: 760px)').matches
const one = () => window.matchMedia('(max-width: 1000px)').matches
// 动不动听液态玻璃引擎的 LQ.calm，和全站一个口径 / motion follows the glass engine's LQ.calm, one policy site-wide
const calm = () => !!LQ.calm
const money = (v: number) => v.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

/* 数据：走势的骨架加一点随机，入场在低点之后第一根，止盈在这段涨幅的顶上
   data: a fixed skeleton plus a little noise; entry right after the low, take-profit at the top of the run */
function build() {
  const P = [[0, 13], [6, 9.5], [10, 11], [18, 4.2], [21, 2.2], [33, 15.6], [37, 17.2], [42, 14.2], [47, 16.4], [54, 12.4], [60, 14], [68, 19.5], [76, 16.6], [84, 21], [96, 18], [110, 24]]
  const n = 110, K: Bar[] = []
  let seed = 41
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
  const at = (u: number) => {
    for (let j = 1; j < P.length; j++) if (u <= P[j][0]) { const a = P[j - 1], b = P[j]; let t = (u - a[0]) / (b[0] - a[0]); t = t * t * (3 - 2 * t); return a[1] + (b[1] - a[1]) * t }
    return P[P.length - 1][1]
  }
  const run = [3.1, -0.9, 1.5, 0.5, 1.9, -0.7, 1.2, 2.6, -0.5, 0.9, 2.2, 1.6]
  const wk = [[0.5, 0.9], [0.7, 0.4], [0.3, 0.8], [0.9, 0.5], [0.5, 0.3], [0.4, 0.9], [0.8, 0.4], [0.4, 0.6], [0.6, 0.7], [0.5, 0.4], [0.4, 0.7], [1.0, 0.4]]
  const a = 21, en = 2.2
  let prev = at(0)
  for (let i = 0; i < n; i++) {
    const q = i - a, j = q >= 0 && q < run.length
    let c = i === a - 1 ? en : j ? prev + run[q] : at(i + 1) + (rnd() - 0.5) * 2.1
    const u = j ? wk[q] : [0.2 + rnd() * 0.9, 0.2 + rnd() * 0.9]
    if (Math.abs(c - prev) < 0.35 && !j) c = prev + (c < prev ? -0.35 : 0.35)
    K.push({ o: prev, c, h: Math.max(prev, c) + u[0], l: Math.min(prev, c) - u[1] })
    prev = c
  }
  const z = a + run.length - 1, tp = K[z].c + 0.35, sl = Math.min(K[a - 1].l, K[a - 2].l) - 0.4
  return { k: K, a, z, en, tp, sl, fl: 0.35, price: (y: number) => 4203.4 + y * 0.98 }
}
type Q3 = ReturnType<typeof build>

/* 构图：焦点（信号那一段的中间）放在画面的哪里。电脑上在登录框左边，窄屏在登录框上面
   framing: where the focus (middle of the signal) sits — left of the card on desktop, above it on narrow screens */
function view(Q: Q3) {
  return (w: number, h: number) => {
    const vh = Math.min(h, window.innerHeight), m = isM(), o = one(), c = (Q.a + Q.z) / 2
    if (o) {
      const lowp = m && vh < 780, tall = !m && vh > 1040
      return { at: [c, 8.4, 0], x: m ? 0.45 : 0.44, y: (m ? (lowp ? 162 : 188) : tall ? 268 : 232) / h, unit: m ? (lowp ? 9.4 : Math.min(12, w * 0.0305)) : tall ? 19.5 : 16, yaw: 0.6, pitch: 0.06, dist: 46, blur: m ? 10 : 16, sh: [0.1, 1.2, 0] }
    }
    return { at: [c, 8.4, 0], x: w > 1500 ? 0.34 : 0.325, y: (vh * 0.437) / h, unit: Math.min(vh * 0.0395, w * 0.0275), yaw: 0.66, pitch: 0.055, dist: 42, blur: vh * 0.024, sh: [0.1, 0.93, 0.7] }
  }
}

interface Api { hero: (k: AuthHero, lit: number) => void; grey: (on: boolean) => void; jolt: () => void; aim: (x: number, y: number) => void; off: () => void }

/* ───────── 立体版 / 3D ───────── */
function chart3d(stage: HTMLElement, cv: HTMLCanvasElement, ta: HTMLElement, tb: HTMLElement, lay: HTMLElement, Q: Q3, onFail: () => void): Api | null {
  const put = (el: HTMLElement, p: number[]) => { el.style.transform = `translate3d(${p[0].toFixed(2)}px,${p[1].toFixed(2)}px,0)` }
  const B = authBars(window).make(cv, Q, view(Q), calm(), (pr: (x: number, y: number, z: number) => number[]) => { put(ta, pr(Q.z + 0.5, Q.en, -0.5)); put(tb, pr(Q.z + 0.5, Q.tp, -0.5)) },
    // 着色器编好、K 线开始长的时候两块字才一起出来 / the labels come in with the bars, once the shaders are ready
    onFail, () => lay.classList.add(calm() ? 'dsh-on' : 'dsh-in'))
  if (!B) return null
  let rt = 0
  const ro = new ResizeObserver(() => {
    window.clearTimeout(rt)
    rt = window.setTimeout(() => { const r = stage.getBoundingClientRect(), d = B.dim(); if (Math.round(r.width) !== d[0] || Math.round(r.height) !== d[1]) B.size() }, 100)
  })
  ro.observe(stage)
  return {
    hero: (k, lit) => B.set({ yaw: k === 'none' ? 0 : k === 'free' ? -0.1 : 0.08, lit }),
    grey: (on) => { B.set({ grey: on ? 1 : 0 }); lay.style.opacity = on ? '0.5' : '' },
    jolt: B.jolt, aim: B.aim,
    off: () => { window.clearTimeout(rt); ro.disconnect(); B.kill() },
  }
}

/* ───────── 平面版（没有 WebGL2 的浏览器）/ flat fallback ───────── */
function chartFlat(stage: HTMLElement, cv: HTMLCanvasElement, ca: HTMLElement, ct: HTMLElement, cp: HTMLElement, lay: HTMLElement): Api | null {
  const x = cv.getContext('2d')
  if (!x) return null
  let w = 0, hh = 0, vh = 0, K: Bar[] = [], seed = 7, live = 0
  const Q = { st: 0, b: 0, n: 0, a: 0, z: 0, en: 0, sl: 0, tp: 0 }
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
  const px = (y: number) => 4218.6 - (y / vh) * 46 // 画面高度对应 46 美元 / the view spans $46
  const f = (v: number) => money(px(v))
  const rr = (X: number, y: number, bw: number, bh: number, r: number) => {
    // roundRect 是新 API（Chrome 99 / Safari 16），老的退成直角 / older engines get square bodies
    const c = x as CanvasRenderingContext2D & { roundRect?: (a: number, b: number, c: number, d: number, e: number) => void }
    c.beginPath()
    if (c.roundRect) c.roundRect(X, y, bw, bh, r); else c.rect(X, y, bw, bh)
    c.fill()
  }
  function draw() {
    if (!x) return
    x.clearRect(0, 0, w, hh)
    x.fillStyle = 'rgba(255,255,255,0.045)'
    const gap = isM() ? 56 : 92
    for (let y = gap * 0.9; y < hh; y += gap) x.fillRect(0, Math.round(y), w, 1)
    const ax = Q.a * Q.st, zx = (Q.z + 1) * Q.st
    const box = (a: number, b: number, col: string) => { x.fillStyle = col; x.fillRect(ax, Math.min(a, b), zx - ax, Math.abs(a - b)) }
    box(Q.en, Q.tp, 'rgba(108,72,255,0.17)'); box(Q.en, Q.sl, 'rgba(255,255,255,0.055)')
    ;([[Q.tp, '#9284ff'], [Q.en, 'rgba(255,255,255,0.55)'], [Q.sl, 'rgba(255,255,255,0.24)']] as [number, string][]).forEach(([y, c]) => { x.fillStyle = c; x.fillRect(ax, Math.round(y), zx - ax, 1.5) })
    K.forEach((k, i) => {
      const X = i * Q.st + (Q.st - Q.b) / 2, up = k.c <= k.o, in2 = i >= Q.a && i <= Q.z, fa = 0.35 + 0.65 * Math.min(1, i / (Q.n * 0.12))
      x.fillStyle = in2 ? (up ? '#a79bff' : '#4b3a9e') : up ? `rgba(255,255,255,${0.82 * fa})` : `rgba(255,255,255,${0.26 * fa})`
      x.fillRect(Math.round(X + Q.b / 2) - 0.75, k.h, 1.5, k.l - k.h)
      const t = Math.min(k.o, k.c), hgt = Math.max(2, Math.abs(k.c - k.o))
      rr(X, t, Q.b, hgt, Math.min(2.5, hgt / 2))
    })
    const ly = K[Q.n - 1].c
    x.strokeStyle = 'rgba(255,255,255,0.4)'; x.setLineDash([3, 5]); x.beginPath(); x.moveTo(Q.n * Q.st + 2, ly); x.lineTo(w, ly); x.stroke(); x.setLineDash([])
  }
  function label() {
    const ax = Q.a * Q.st
    if (one()) { ca.style.left = '18px'; ca.style.top = `${isM() ? 68 : 84}px` } else { ca.style.left = `${ax}px`; ca.style.top = `${Q.sl}px` }
    ca.querySelector('small')!.textContent = `${ca.dataset.buy ?? ''} ${f(Q.en)}`
    ct.style.left = `${(Q.z + 1) * Q.st}px`; ct.style.top = `${Q.tp}px`
    ct.querySelector('span')!.textContent = `${ct.dataset.tp ?? ''} ${f(Q.tp)}`
    tag()
  }
  function tag() { cp.style.top = `${K[Q.n - 1].c}px`; cp.textContent = money(px(K[Q.n - 1].c)) }
  function make() {
    const r = stage.getBoundingClientRect(), m = isM(), o = one(), dpr = Math.min(window.devicePixelRatio || 1, 2)
    w = Math.round(r.width); hh = Math.round(r.height); vh = Math.min(hh, window.innerHeight)
    cv.style.height = `${hh}px`; cv.width = w * dpr; cv.height = hh * dpr; x!.setTransform(dpr, 0, 0, dpr, 0, 0); seed = 11; K = []
    const top = o ? (m ? 96 : 110) : vh * 0.13, bot = o ? (m ? 340 : 430) : vh * 0.76, st = m ? 11 : 17, n = Math.ceil((w - (m ? 58 : 96)) / st)
    const P = m ? [[0, 0.3], [0.14, 0.52], [0.24, 0.42], [0.34, 0.66], [0.62, 0.16], [0.75, 0.3], [0.88, 0.1], [1, 0.2]]
      : [[0, 0.42], [0.06, 0.6], [0.11, 0.5], [0.165, 0.8], [0.31, 0.34], [0.37, 0.42], [0.47, 0.22], [0.57, 0.5], [0.66, 0.62], [0.74, 0.44], [0.82, 0.54], [0.93, 0.12], [1, 0.2]]
    const at = (u: number) => {
      for (let i = 1; i < P.length; i++) if (u <= P[i][0]) { const a = P[i - 1], b = P[i]; let t = (u - a[0]) / (b[0] - a[0]); t = t * t * (3 - 2 * t); return a[1] + (b[1] - a[1]) * t }
      return P[P.length - 1][1]
    }
    const H = bot - top, am = H * (m ? 0.05 : 0.034)
    let prev = top + at(0) * H
    for (let i = 0; i < n; i++) {
      const c = top + at((i + 1) / n) * H + (rnd() - 0.5) * am * 2
      K.push({ o: prev, c, h: Math.min(prev, c) - rnd() * am * 1.1, l: Math.max(prev, c) + rnd() * am * 1.1 })
      prev = c
    }
    Object.assign(Q, { st, b: Math.round(st * 0.62), n, a: 0, z: 0 })
    let lo2 = 0
    const u0 = m ? 0.28 : 0.13, u1 = m ? 0.42 : 0.2
    for (let i = Math.floor(n * u0); i < n * u1; i++) if (!lo2 || K[i].l > K[lo2].l) lo2 = i
    Q.a = lo2 + 2; Q.en = K[Q.a].c; Q.sl = K[lo2].l + am * 0.9
    let pk = Q.en
    for (let i = Q.a; i < Math.min(n, Q.a + n * (m ? 0.3 : 0.17)); i++) pk = Math.min(pk, K[i].h)
    // 止盈定在第一段涨幅里，屏幕多宽都在登录框左边走完 / take-profit inside the first leg so it always finishes left of the card
    Q.tp = Q.en - (Q.en - pk) * (m ? 0.82 : 0.86)
    for (let i = Q.a + 1; i < n; i++) if (K[i].h <= Q.tp) { Q.z = i; break }
    if (!Q.z) Q.z = Math.min(n - 2, Q.a + 10)
    live = K[n - 1].c
    draw(); label()
  }
  function tick() {
    if (document.hidden) return
    const k = K[Q.n - 1], a = isM() ? 5 : 11
    k.c = live + (k.c - live) * 0.7 + (Math.random() - 0.5) * a; k.h = Math.min(k.h, k.c, k.o); k.l = Math.max(k.l, k.c, k.o)
    draw(); tag()
  }
  make()
  const tm = calm() ? 0 : window.setInterval(tick, 900)
  let rt = 0
  const ro = new ResizeObserver(() => {
    window.clearTimeout(rt)
    rt = window.setTimeout(() => { const r = stage.getBoundingClientRect(); if (Math.round(r.width) !== w || Math.round(r.height) !== hh) make() }, 120)
  })
  ro.observe(stage)
  return {
    hero: () => label(),
    grey: (on) => { cv.style.opacity = on ? '0.4' : '1'; lay.style.opacity = on ? '0.4' : '1' },
    jolt: () => {}, aim: () => {},
    off: () => { window.clearInterval(tm); window.clearTimeout(rt); ro.disconnect() },
  }
}

const AuthStage = forwardRef<AuthStageHandle, {
  hero: AuthHero
  heroContent: ReactNode
  heroKey: string
  grey?: boolean
  lit?: number
  buyLabel: string
  tpLabel: string
}>(function AuthStage({ hero, heroContent, heroKey, grey = false, lit = 1, buyLabel, tpLabel }, ref) {
  const stageRef = useRef<HTMLDivElement>(null)
  const layRef = useRef<HTMLDivElement>(null)
  const aRef = useRef<HTMLDivElement>(null)
  const tRef = useRef<HTMLDivElement>(null)
  const flatRef = useRef<HTMLDivElement>(null)
  const caRef = useRef<HTMLDivElement>(null)
  const ctRef = useRef<HTMLDivElement>(null)
  const cpRef = useRef<HTMLDivElement>(null)
  const api = useRef<Api | null>(null)
  const Q = useRef<Q3 | null>(null)
  if (!Q.current) Q.current = build()
  const now = useRef({ hero, lit, grey })
  now.current = { hero, lit, grey }

  useImperativeHandle(ref, () => ({ jolt: () => api.current?.jolt() }), [])

  useEffect(() => {
    const s = stageRef.current
    if (!s) return
    // canvas 每次挂载现做一块：StrictMode 会挂两次，第一次 kill() 丢掉的 WebGL 上下文不能再用
    // a fresh canvas per mount: StrictMode mounts twice and the first kill() loses that WebGL context for good
    const mk = () => { const c = document.createElement('canvas'); c.className = 'dsh-au-cv'; c.setAttribute('aria-hidden', 'true'); s.insertBefore(c, s.firstChild); return c }
    let cv = mk()
    let a: Api | null = null
    const flat = () => {
      // 拿过 webgl2 上下文的 canvas 不能再拿 2d，平面版换一块 / a canvas that tried webgl2 can't give a 2d context
      cv.remove(); cv = mk()
      layRef.current!.hidden = true; flatRef.current!.hidden = false
      a = chartFlat(s, cv, caRef.current!, ctRef.current!, cpRef.current!, flatRef.current!)
    }
    // 着色器在后台编译，编不过要晚一点才知道，那时再换平面版 / shaders compile in the background, so a failure shows up late
    const late = () => {
      a?.off(); flat(); api.current = a
      a?.hero(now.current.hero, now.current.lit); a?.grey(now.current.grey)
    }
    try { a = chart3d(s, cv, aRef.current!, tRef.current!, layRef.current!, Q.current!, late) } catch { a = null }
    if (a) flatRef.current!.hidden = true
    else flat()
    api.current = a
    const onMove = (e: PointerEvent) => { if (e.pointerType !== 'touch') a?.aim((e.clientX / window.innerWidth) * 2 - 1, (e.clientY / window.innerHeight) * 2 - 1) }
    window.addEventListener('pointermove', onMove, { passive: true })
    return () => { window.removeEventListener('pointermove', onMove); a?.off(); api.current = null; cv.remove() }
  }, [])

  useEffect(() => { api.current?.hero(hero, lit) }, [hero, lit, buyLabel, tpLabel])
  useEffect(() => { api.current?.grey(grey) }, [grey])

  const Q0 = Q.current
  return (
    <div className="dsh-au-st" ref={stageRef}>
      <div className="dsh-au-bk" ref={layRef} aria-hidden="true">
        <div className="dsh-au-bka" ref={aRef}>
          <div>
            <SymbolLogo symbol="XAUUSD" size={34} />
            <span><b>XAUUSD</b><small className="num">{buyLabel} {money(Q0.price(Q0.en))}</small></span>
          </div>
        </div>
        <div className="dsh-au-bkt" ref={tRef}>
          <div className="num"><Ic n="check" />{tpLabel} {money(Q0.price(Q0.tp))}</div>
        </div>
      </div>
      <div className="dsh-au-ck" ref={flatRef} aria-hidden="true">
        <div className="dsh-au-cka" ref={caRef} data-buy={buyLabel}><SymbolLogo symbol="XAUUSD" size={32} /><span><b>XAUUSD</b><small className="num" /></span></div>
        <div className="dsh-au-ckt num" ref={ctRef} data-tp={tpLabel}><Ic n="check" /><span /></div>
        <div className="dsh-au-ckp num" ref={cpRef} />
      </div>
      <div className="dsh-au-g">
        <section className="dsh-au-h">{hero !== 'none' && <div key={heroKey} className="dsh-au-hv">{heroContent}</div>}</section>
      </div>
    </div>
  )
})

export default memo(AuthStage)
