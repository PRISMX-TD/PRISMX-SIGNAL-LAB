// 连接 MT5 页账户卡的卡面线纹（样稿 assets/bind-card.js）：账号里每一位数字画一圈防伪线纹，
// 数字决定这一圈几个瓣、瓣多深，整串账号决定花心在哪、疏密怎样，两个账号不会长得一样。
// 填账号时每多一位就多长出一圈；核对时线圈慢慢转；绑定失效时卡面从中间错开，重新连上两半合回去。
// 鼠标经过时线纹上的光跟着走。只有几条细线，没有光晕。
// Card guilloché for the Connect MT5 page (sample bind-card.js): one ring per login digit, shaped by the digit;
// the whole login places the centre and density, so no two accounts look alike. A ring grows per typed digit,
// rings turn while verifying, and a revoked binding splits the face in two until it is re-verified.
import LQ from '../../lib/liquid/liquid.js'
import { useEffect, useRef } from 'react'

const TAU = Math.PI * 2, STEP = 220, COPY = 5, MAXN = 10
export type ArtTone = 'real' | 'demo' | 'blank' | 'dead'
const TONE: Record<ArtTone, { base: string; hot: string }> = {
  real: { base: 'rgba(160, 147, 255, 0.30)', hot: 'rgba(222, 216, 255, 0.95)' },
  demo: { base: 'rgba(255, 255, 255, 0.15)', hot: 'rgba(255, 255, 255, 0.72)' },
  blank: { base: 'rgba(200, 192, 255, 0.22)', hot: 'rgba(222, 216, 255, 0.8)' },
  dead: { base: 'rgba(232, 161, 58, 0.22)', hot: 'rgba(240, 190, 110, 0.6)' },
}
function mix(s: string) {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
  h ^= h >>> 15; h = Math.imul(h, 2246822507); h ^= h >>> 13
  return h >>> 0
}
/* 整串账号定的四样：花心左右、花心上下、花心留多大、瓣的深浅 / centre x, centre y, hole size, lobe depth */
function trait(s: string) {
  const h = mix(s || '0')
  const u = [h & 255, (h >>> 8) & 255, (h >>> 16) & 255, (h >>> 24) & 255].map((x) => x / 255)
  return [0.66 + 0.24 * u[0], 0.2 + 0.6 * u[1], 0.06 + 0.3 * u[2], 0.55 + 1.15 * u[3]]
}

class Art {
  cv: HTMLCanvasElement
  login = ''; keep = ''; tone: ArtTone = 'blank'
  p: number[] = []; rot = 0; spin = 0; spinTo = 0; cut = 0; cutTo = 0
  lx = 0.94; lxTo = 0.94; ly = 0.96; lyTo = 0.96; raf = 0; last = 0; dim = 1
  trTo = trait(''); tr = this.trTo.slice()
  calm: boolean
  constructor(cv: HTMLCanvasElement) {
    this.cv = cv
    this.calm = LQ.calm   // 动不动听液态玻璃引擎 / motion follows the glass engine
  }
  set(o: { login?: string; tone?: ArtTone; spin?: boolean; cut?: boolean; dim?: number }, now = false) {
    if (o.login != null) { this.login = String(o.login).replace(/\D/g, '').slice(0, MAXN); if (this.login) this.trTo = trait(this.login) }
    if (o.tone) this.tone = o.tone
    if (o.spin != null) this.spinTo = o.spin ? 1 : 0
    if (o.cut != null) this.cutTo = o.cut ? 1 : 0
    if (o.dim != null) this.dim = o.dim
    if (now || this.calm) {
      for (let i = 0; i < MAXN; i++) this.p[i] = i < this.login.length ? 1 : 0
      this.tr = this.trTo.slice(); this.cut = this.cutTo; this.spin = this.calm ? 0 : this.spinTo; this.keep = this.login
    }
    // 删数字时，最后那圈缩回去之前还要知道它原来几瓣 / remember the digit while its ring shrinks away
    if (this.login.length >= this.keep.length) this.keep = this.login
    this.go()
  }
  light(x: number, y: number) { this.lxTo = x; this.lyTo = y; this.go() }
  go() {
    if (this.raf) return
    this.last = 0
    const f = (t: number) => { this.raf = 0; if (this.step(t)) this.raf = requestAnimationFrame(f) }
    this.raf = requestAnimationFrame(f)
  }
  stop() { if (this.raf) cancelAnimationFrame(this.raf); this.raf = 0 }
  step(t: number) {
    if (!this.cv.isConnected) return false
    const dt = this.last ? Math.min(0.05, (t - this.last) / 1000) : 0.016
    let live = false, k: number
    const n = this.login.length
    this.last = t
    for (let i = 0; i < MAXN; i++) {
      k = (i < n ? 1 : 0) - (this.p[i] || 0)
      if (Math.abs(k) > 0.002) { this.p[i] = (this.p[i] || 0) + k * (1 - Math.exp(-dt * 9)); live = true } else this.p[i] = i < n ? 1 : 0
    }
    k = this.spinTo - this.spin
    if (Math.abs(k) > 0.002) { this.spin += k * (1 - Math.exp(-dt * 3.2)); live = true } else this.spin = this.spinTo
    if (this.calm) this.spin = 0
    if (this.spin > 0) { this.rot += dt * this.spin * 0.55; live = true }
    k = this.cutTo - this.cut
    if (Math.abs(k) > 0.002) { this.cut += k * (1 - Math.exp(-dt * 6)); live = true } else this.cut = this.cutTo
    k = this.lxTo - this.lx
    const q = this.lyTo - this.ly
    if (Math.abs(k) + Math.abs(q) > 0.004) { this.lx += k * (1 - Math.exp(-dt * 11)); this.ly += q * (1 - Math.exp(-dt * 11)); live = true }
    for (let i = 0; i < 4; i++) { k = this.trTo[i] - this.tr[i]; if (Math.abs(k) > 0.001) { this.tr[i] += k * (1 - Math.exp(-dt * 7)); live = true } }
    this.draw()
    return live
  }
  draw() {
    const cv = this.cv, w = cv.clientWidth, h = cv.clientHeight, r = Math.min(window.devicePixelRatio || 1, 3)
    if (!w || !h) return
    if (cv.width !== Math.round(w * r) || cv.height !== Math.round(h * r)) { cv.width = Math.round(w * r); cv.height = Math.round(h * r) }
    const c = cv.getContext('2d')
    if (!c) return
    c.setTransform(r, 0, 0, r, 0, 0); c.clearRect(0, 0, w, h)
    c.globalAlpha = this.dim
    if (this.cut < 0.004) this.rings(c, w, h)
    else {
      // 从卡面中线错开：上半往右、下半往左 / split along the middle: top half right, bottom half left
      const m = h * 0.5, d = this.cut * w * 0.075, gap = this.cut * 2.2
      c.save(); c.beginPath(); c.rect(0, 0, w, m - gap); c.clip(); c.translate(d, 0); this.rings(c, w, h); c.restore()
      c.save(); c.beginPath(); c.rect(0, m + gap, w, h); c.clip(); c.translate(-d, 0); this.rings(c, w, h); c.restore()
    }
    // 左边淡下去，别和卡上的字抢 / fade the left so it doesn't fight the text
    c.globalAlpha = 1; c.globalCompositeOperation = 'destination-in'
    const f = c.createLinearGradient(0, 0, w, 0)
    f.addColorStop(0, 'rgba(0,0,0,0.10)'); f.addColorStop(0.34, 'rgba(0,0,0,0.34)'); f.addColorStop(0.72, 'rgba(0,0,0,1)')
    c.fillStyle = f; c.fillRect(0, 0, w, h); c.globalCompositeOperation = 'source-over'
  }
  rings(c: CanvasRenderingContext2D, w: number, h: number) {
    const T = TONE[this.tone], q4 = this.tr, cx = w * q4[0], cy = h * q4[1], R = h * 0.8, dg = this.keep || this.login
    const lg = c.createRadialGradient(this.lx * w, this.ly * h, 0, this.lx * w, this.ly * h, w * 0.42)
    lg.addColorStop(0, T.hot); lg.addColorStop(0.5, T.base); lg.addColorStop(1, T.base)
    c.lineWidth = 0.75; c.strokeStyle = lg; c.lineJoin = 'round'
    for (let i = 0; i < MAXN; i++) {
      const p = this.p[i] || 0
      if (p < 0.004) continue
      const d = +(dg[i] || 0), m = 2 + d, amp = (0.07 + 0.035 * ((d * 7 + i * 3) % 6)) * q4[3]
      const r0 = R * (q4[2] + 0.105 * i) * (0.35 + 0.65 * p), turn = this.rot * (i % 2 ? -1 : 1) * (1 + 0.12 * d) + i * 0.61 + d * 0.37
      c.save(); c.globalAlpha *= p
      for (let j = 0; j < COPY; j++) {
        const ph = (j * TAU) / COPY
        c.beginPath()
        for (let s = 0; s <= STEP; s++) {
          const a = (s / STEP) * TAU, q = r0 * (1 + amp * Math.cos(m * a + ph)), x = cx + q * Math.cos(a + turn), y = cy + q * Math.sin(a + turn)
          if (s) c.lineTo(x, y); else c.moveTo(x, y)
        }
        c.stroke()
      }
      c.restore()
    }
  }
}

export default function BindArt({ login, tone, spin = false, cut = false, dim = 1 }: { login: string; tone: ArtTone; spin?: boolean; cut?: boolean; dim?: number }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const art = useRef<Art | null>(null)
  // 第一次直接到位，之后的变化都有过渡 / first paint lands directly; later changes animate
  useEffect(() => {
    const cv = ref.current
    if (!cv) return
    const a = new Art(cv)
    art.current = a
    a.set({ login, tone, spin, cut, dim }, true)
    const card = cv.parentElement
    const hover = window.matchMedia?.('(hover: hover)').matches
    const move = (e: PointerEvent) => { const r = cv.getBoundingClientRect(); a.light((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height) }
    const leave = () => a.light(0.94, 0.96)
    if (card && hover) { card.addEventListener('pointermove', move); card.addEventListener('pointerleave', leave) }
    // 卡面上的字按卡宽排：把卡宽的 1% 写成 --q（样稿用 cqw，老内核不认）
    // Card text scales with the card: publish 1% of its width as --q (the sample's cqw).
    const fit = () => { if (card) card.style.setProperty('--q', card.clientWidth / 100 + 'px') }
    fit()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => { fit(); a.go() }) : null
    ro?.observe(cv)
    return () => {
      a.stop(); ro?.disconnect()
      if (card && hover) { card.removeEventListener('pointermove', move); card.removeEventListener('pointerleave', leave) }
      art.current = null
    }
    // 只在挂载时建一次；后面的变化走下面那个 effect / built once; changes go through the effect below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => { art.current?.set({ login, tone, spin, cut, dim }) }, [login, tone, spin, cut, dim])
  return <canvas ref={ref} className="dsh-bd-art" aria-hidden="true" />
}
