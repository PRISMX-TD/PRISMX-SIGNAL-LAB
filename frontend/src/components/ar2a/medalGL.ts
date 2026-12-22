// 立体勋章（WebGL2），照搬样稿 03 页面样稿/assets/medal-gl.js：勋章的 SVG 原样当贴图，从亮度推出浮雕，
// 按轮廓挤出有厚度的金属边；背面同一个轮廓填金属、刻字（名字、档位、日期）。
// 拖动转，松手有惯性，停下回到正面或背面；双击（或 flip）翻面。系统要求减少动效时不自己晃。
// 开不了 WebGL2（Safari 12 之类）时 mount 返回 null，调用方继续显示平面勋章。
//
// 3D medal (WebGL2), ported from the sample's medal-gl.js: the medal SVG becomes the texture, relief comes
// from luminance, the outline is extruded into a metal rim, and the back is the same silhouette engraved
// with a few lines. Drag to turn (with inertia), double-click / flip() to turn over. Calm under reduced
// motion. Without WebGL2 mount() returns null and the caller keeps the flat SVG.
import { isCalm } from '../../utils/calm'

export interface MedalBack { name?: string; line?: string; who?: string; foot?: string }
export interface MedalOpts {
  /** 完整的 <svg …>（带 width / height / viewBox）/ the full <svg> markup */
  svg: string
  /** 缓存键：同一枚勋章同一份背面就复用贴图 / cache key for the built textures */
  key: string
  earned?: boolean
  back?: MedalBack
  /** 画一面倒影地板 / draw the mirrored floor */
  floor?: boolean
  /** 进场转几圈、灯慢慢亮 / spin in and fade the light up */
  intro?: boolean
  /** 币在画布里放大多少 / how much to scale the coin inside the canvas */
  zoom?: number
  interactive?: boolean
  onTurn?: (back: boolean) => void
}
export interface MedalApi {
  el: HTMLCanvasElement | null
  set: (o: MedalOpts, spin?: number | false) => void
  flip: () => boolean
  front: () => void
  back: () => boolean
  /** 陀螺仪：-1..1 / gyroscope aim, -1..1 */
  aim: (x: number, y: number) => void
  destroy: () => void
  ready: Promise<void> | null
  gone?: boolean
}

const doc = typeof document !== 'undefined' ? document : (null as unknown as Document)
// 动不动听账户偏好（lq-calm），不看系统设置 / motion follows the account preference, not the OS
const calm = isCalm
const HEAD = '#version 300 es\nprecision highp float;\n'
const N = 512, TEX = 1024, T = 0.085 // 法线贴图分辨率、颜色贴图分辨率、半厚度 / normal-map size, colour-map size, half thickness

const VS = HEAD + [
  'layout(location=0) in vec3 aP; layout(location=1) in vec3 aN; layout(location=2) in vec2 aU;',
  'uniform mat4 uM, uVP; uniform float uMir, uFl; out vec3 vW, vN, vL; out vec2 vU;',
  'void main(){ vec4 w = uM * vec4(aP, 1.); if (uMir > .5) w.y = 2. * uFl - w.y;',
  '  vW = w.xyz; vN = aN; vL = aP; vU = aU; gl_Position = uVP * w; }',
].join('\n')
const FS = HEAD + [
  'in vec3 vW, vN, vL; in vec2 vU; uniform sampler2D uC, uNm, uBC, uBN; uniform mat4 uM; uniform vec3 uCam, uRim; uniform float uSide, uEarn, uMir, uFl, uT, uLit; out vec4 o;',
  'vec3 rotY(vec3 v, float a){ float c = cos(a), s = sin(a); return vec3(c * v.x + s * v.z, v.y, -s * v.x + c * v.z); }',
  'float box(vec3 R, vec3 d, vec2 s, float e){ float k = dot(R, d); if (k <= 0.) return 0.; vec3 u = normalize(cross(vec3(0., 1., 0.), d)); vec3 v = cross(d, u);',
  '  float x = dot(R, u) / k, y = dot(R, v) / k; return (1. - smoothstep(s.x - e, s.x + e, abs(x))) * (1. - smoothstep(s.y - e, s.y + e, abs(y))); }',
  'vec3 env(vec3 R, float ro){ R = rotY(R, .28 * sin(uT * .23)); float e = .05 + ro;',
  '  vec3 c = vec3(.010, .010, .014) + vec3(.05, .05, .056) * smoothstep(-.3, .7, R.y);',
  '  c += vec3(1., .975, .95) * 2.3 * box(R, normalize(vec3(-.55, .42, .72)), vec2(.5, .36), e);',
  '  c += vec3(.86, .9, 1.) * 1.7 * box(R, normalize(vec3(.92, .12, -.36)), vec2(.07, .95), e * .6);',
  '  c += vec3(1.) * .9 * box(R, normalize(vec3(.08, 1., .12)), vec2(.55, .5), e);',
  '  c += vec3(1., .99, .97) * .16 * box(R, normalize(vec3(.25, -.25, 1.)), vec2(1.1, .2), e + .2);',
  '  c += vec3(.42, .3, 1.) * .55 * box(R, normalize(vec3(-.85, -.05, -.5)), vec2(.06, .8), e);',
  '  return c; }',
  'vec3 tone(vec3 c){ vec3 k = step(.78, c); return mix(c, .78 + .22 * (1. - exp(-(c - .78) * 4.5)), k); }',
  'void main(){',
  '  vec3 V = normalize(uCam - vW), Nn; vec3 alb; float a = 1., metal = 1., ro = .06;',
  '  if (uSide < 1.5) {',
  '    bool bk = uSide > .5; vec2 uv = bk ? vec2(1. - vU.x, vU.y) : vU; vec4 cs = bk ? texture(uBC, uv) : texture(uC, uv); vec3 nt = (bk ? texture(uBN, uv) : texture(uNm, uv)).rgb * 2. - 1.;',
  '    a = cs.a; alb = cs.rgb; vec3 nm = bk ? vec3(-nt.x, -nt.y, -nt.z) : vec3(nt.x, -nt.y, nt.z); Nn = normalize(mat3(uM) * nm);',
  '    float lum = dot(alb, vec3(.3, .59, .11)); metal = smoothstep(.16, .46, lum); ro = mix(.22, .05, metal);',
  '  } else {',
  '    alb = uRim; float z = clamp(vL.z / ' + T.toFixed(3) + ', -1., 1.); Nn = normalize(mat3(uM) * normalize(vec3(vN.xy, z * .6))); ro = .1;',
  '  }',
  '  if (uMir > .5) Nn.y = -Nn.y;',
  '  if (dot(Nn, V) < 0. && uSide > 1.5) Nn = -Nn;',
  '  if (uEarn < .5) { float l = dot(alb, vec3(.3, .59, .11)); alb = vec3(l) * vec3(.34, .34, .38) + .012; metal *= .55; ro += .18; }',
  '  vec3 R = reflect(-V, Nn); float nv = max(dot(Nn, V), 0.), fr = pow(1. - nv, 5.);',
  '  vec3 F0 = mix(vec3(.05), alb, metal), F = F0 + (1. - F0) * fr * .8;',
  '  vec3 key = normalize(vec3(-.55, .42, .72)); float df = max(dot(Nn, key), 0.);',
  '  vec3 c = alb * (.5 + .55 * df) * uLit + F * env(R, ro) * (uSide > 1.5 ? 1.05 : .78) * uLit;',
  '  if (uSide > 1.5) c *= .82;',
  '  c = tone(c);',
  '  float cov = uSide > 1.5 ? 1. : smoothstep(.38, .62, a);',
  '  if (uMir > .5) { float f = exp(-(uFl - vW.y) * 2.4) * .2 * cov; o = vec4(c * f, f); return; }',
  '  if (cov < .01) discard;',
  '  o = vec4(c * cov, cov); }',
].join('\n')

type M4 = number[]
function persp(fov: number, asp: number, n: number, f: number): M4 { const t = 1 / Math.tan(fov / 2); return [t / asp, 0, 0, 0, 0, t, 0, 0, 0, 0, (f + n) / (n - f), -1, 0, 0, (2 * f * n) / (n - f), 0] }
function mul(a: M4, b: M4): M4 { const r = new Array(16); for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + j] * b[i * 4 + k]; r[i * 4 + j] = s } return r }
function trans(x: number, y: number, z: number): M4 { return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1] }
function rot(ry: number, rx: number): M4 { const cy = Math.cos(ry), sy = Math.sin(ry), cx = Math.cos(rx), sx = Math.sin(rx); return [cy, sx * sy, -cx * sy, 0, 0, cx, sx, 0, sy, -sx * cy, cx * cy, 0, 0, 0, 0, 1] }

/* ── 贴图：SVG → 图片 → 颜色、法线、轮廓 / textures: SVG → image → colour, normals, outline ── */
function img(svg: string): Promise<HTMLImageElement> {
  return new Promise((ok, no) => {
    let s = svg.indexOf('xmlns=') < 0 ? svg.replace(/<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"') : svg
    s = s.replace(/width="[\d.]+"/, `width="${TEX}"`).replace(/height="[\d.]+"/, `height="${TEX}"`)
    const im = new Image()
    im.onload = () => ok(im)
    im.onerror = no
    im.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(s)
  })
}
function canvas(w: number, h?: number) { const c = doc.createElement('canvas'); c.width = w; c.height = h || w; return c }
// 每个图案画两份：大的只当颜色贴图、从不读回；小的放内存里读像素（读回大图要干等显卡，一枚就一百多毫秒）。
// Two copies per picture: the big one is only uploaded, the small CPU one is read back (reading the big one stalls).
function pen(c: HTMLCanvasElement) { return c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D }
function blur(src: Float32Array, w: number, r: number, it: number) {
  const a = Float32Array.from(src), b = new Float32Array(a.length), col = new Float64Array(w), k = 1 / (2 * r + 1), m = w - 1
  let x: number, y: number, s: number, row: number, p: number, q: number
  for (let n = 0; n < it; n++) {
    for (y = 0; y < w; y++) {
      row = y * w; s = a[row] * (r + 1); for (x = 1; x <= r; x++) s += a[row + (x < m ? x : m)]
      for (x = 0; x < w; x++) { b[row + x] = s * k; p = x + r + 1; q = x - r; s += a[row + (p < m ? p : m)] - a[row + (q > 0 ? q : 0)] }
    }
    for (x = 0; x < w; x++) col[x] = b[x] * (r + 1)
    for (y = 1; y <= r; y++) { row = (y < m ? y : m) * w; for (x = 0; x < w; x++) col[x] += b[row + x] }
    for (y = 0; y < w; y++) {
      row = y * w; p = y + r + 1; q = y - r; p = (p < m ? p : m) * w; q = (q > 0 ? q : 0) * w
      for (x = 0; x < w; x++) { a[row + x] = col[x] * k; col[x] += b[p + x] - b[q + x] }
    }
  }
  return a
}
interface Field { A: Float32Array; L: Float32Array; d: Uint8ClampedArray }
function field(c: HTMLCanvasElement): Field {
  const d = pen(c).getImageData(0, 0, N, N).data, A = new Float32Array(N * N), L = new Float32Array(N * N)
  for (let i = 0; i < N * N; i++) { A[i] = d[i * 4 + 3] / 255; L[i] = ((d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11) / 255) * A[i] }
  return { A, L, d }
}
function normals(f: Field, relief: number) {
  const bev = blur(f.A, N, 9, 3), det = blur(f.L, N, 1, 2), h = new Float32Array(N * N), out = new Uint8Array(N * N * 4)
  for (let i = 0; i < N * N; i++) h[i] = Math.min(1, bev[i] * 1.6) * 0.9 + det[i] * relief
  const k = N / 64
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const i2 = y * N + x, l = h[y * N + Math.max(0, x - 1)], r = h[y * N + Math.min(N - 1, x + 1)], u = h[Math.max(0, y - 1) * N + x], dn = h[Math.min(N - 1, y + 1) * N + x]
    const nx = (l - r) * k, ny = (u - dn) * k, nz = 1, m = Math.sqrt(nx * nx + ny * ny + 1)
    out[i2 * 4] = ((nx / m) * 0.5 + 0.5) * 255; out[i2 * 4 + 1] = ((ny / m) * 0.5 + 0.5) * 255; out[i2 * 4 + 2] = ((nz / m) * 0.5 + 0.5) * 255; out[i2 * 4 + 3] = f.A[i2] * 255
  }
  return out
}
function rimColor(f: Field): [number, number, number] {
  let r = 0, gg = 0, b = 0, n = 0
  const d = f.d
  for (let i = 0; i < N * N; i++) { const a = d[i * 4 + 3] / 255, L = (d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11) / 255; if (a > 0.9 && L > 0.42) { r += d[i * 4]; gg += d[i * 4 + 1]; b += d[i * 4 + 2]; n++ } }
  return n ? [r / n / 255, gg / n / 255, b / n / 255] : [0.6, 0.6, 0.62]
}
// 轮廓：透明度场上走一遍 marching squares，每段挤成侧壁 / marching squares on alpha, each segment extruded into a wall
function contour(A: Float32Array) {
  const G = 200, s = N / G, sm = blur(A, N, 3, 2), v: number[] = []
  const at = (x: number, y: number) => { x = Math.min(N - 1, Math.max(0, Math.round(x))); y = Math.min(N - 1, Math.max(0, Math.round(y))); return A[y * N + x] }
  const gr = (px: number, py: number) => { const x = Math.min(N - 2, Math.max(1, Math.round(px))), y = Math.min(N - 2, Math.max(1, Math.round(py))); const gx = sm[y * N + x + 1] - sm[y * N + x - 1], gy = sm[(y + 1) * N + x] - sm[(y - 1) * N + x], m = Math.hypot(gx, gy) || 1; return [-gx / m, gy / m] }
  const lerp = (p: number[], q: number[], a: number, b: number) => { const t = (0.5 - a) / (b - a || 1e-6); return [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t] }
  const push = (p: number[]) => { const n = gr(p[0], p[1]); return [(p[0] / N) * 2 - 1, 1 - (p[1] / N) * 2, n[0], n[1], p[0] / N - n[0] * 0.012, p[1] / N + n[1] * 0.012] }
  const seg = (a: number[], b: number[]) => {
    const A1 = push(a), B1 = push(b)
    for (const [p, z] of [[A1, -T], [B1, -T], [B1, T], [A1, -T], [B1, T], [A1, T]] as [number[], number][]) v.push(p[0], p[1], z, p[2], p[3], 0, p[4], p[5])
  }
  for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
    const x0 = i * s, y0 = j * s, x1 = x0 + s, y1 = y0 + s, a = at(x0, y0), b = at(x1, y0), c = at(x1, y1), d = at(x0, y1)
    const k = (a > 0.5 ? 8 : 0) | (b > 0.5 ? 4 : 0) | (c > 0.5 ? 2 : 0) | (d > 0.5 ? 1 : 0)
    if (k === 0 || k === 15) continue
    const T0 = lerp([x0, y0], [x1, y0], a, b), R0 = lerp([x1, y0], [x1, y1], b, c), B0 = lerp([x0, y1], [x1, y1], d, c), L0 = lerp([x0, y0], [x0, y1], a, d)
    switch (k) {
      case 1: case 14: seg(L0, B0); break
      case 2: case 13: seg(B0, R0); break
      case 3: case 12: seg(L0, R0); break
      case 4: case 11: seg(T0, R0); break
      case 6: case 9: seg(T0, B0); break
      case 7: case 8: seg(L0, T0); break
      case 5: seg(L0, T0); seg(B0, R0); break
      case 10: seg(T0, R0); seg(L0, B0); break
    }
  }
  return new Float32Array(v)
}
// 背面：同一个轮廓填金属、车削纹、刻字 / the back: same silhouette, turned metal, engraved lines
function backArt(front: HTMLCanvasElement, rim: number[], b: MedalBack, S: number, cpu: boolean) {
  const ctx = (cv: HTMLCanvasElement) => (cpu ? pen(cv) : (cv.getContext('2d') as CanvasRenderingContext2D))
  const c = canvas(S), x = ctx(c), m = canvas(S), mx = ctx(m), mk = canvas(S), kx = ctx(mk)
  mx.translate(S, 0); mx.scale(-1, 1); mx.drawImage(front, 0, 0, S, S)
  mx.setTransform(1, 0, 0, 1, 0, 0); mx.globalCompositeOperation = 'source-in'; mx.fillStyle = '#fff'; mx.fillRect(0, 0, S, S)
  kx.drawImage(m, 0, 0); kx.globalCompositeOperation = 'source-in'; kx.fillStyle = '#000'; kx.fillRect(0, 0, S, S)
  x.scale(S / TEX, S / TEX)
  const hex = (k: number) => 'rgb(' + rim.map((v) => Math.round(Math.min(255, v * 255 * k))).join(',') + ')'
  x.drawImage(m, 0, 0, TEX, TEX); x.globalCompositeOperation = 'source-in'
  const gr = x.createRadialGradient(TEX * 0.42, TEX * 0.36, 0, TEX / 2, TEX / 2, TEX * 0.55)
  gr.addColorStop(0, hex(0.98)); gr.addColorStop(0.65, hex(0.7)); gr.addColorStop(1, hex(0.46)); x.fillStyle = gr; x.fillRect(0, 0, TEX, TEX)
  x.globalCompositeOperation = 'source-atop'; x.lineWidth = 1.6
  let sd = 7
  for (let rr = 4; rr < TEX * 0.72; rr += 2.2) {
    sd = (sd * 9301 + 49297) % 233280
    const q = sd / 233280
    x.strokeStyle = q > 0.5 ? 'rgba(255,255,255,' + (0.02 + q * 0.07).toFixed(3) + ')' : 'rgba(0,0,0,' + (0.03 + q * 0.12).toFixed(3) + ')'
    x.beginPath(); x.arc(TEX / 2, TEX / 2, rr, 0, Math.PI * 2); x.stroke()
  }
  const inset = (k: number, dy: number, white: boolean, al: number) => { x.save(); x.globalAlpha = al; x.translate(TEX / 2, TEX / 2 + dy); x.scale(k, k); x.translate(-TEX / 2, -TEX / 2); x.drawImage(white ? m : mk, 0, 0, TEX, TEX); x.restore() }
  inset(0.865, 3, true, 0.22); inset(0.86, 0, false, 0.2)
  const dark = hex(0.26), lip = hex(1.25), F = '"Archivo", "PingFang SC", "Microsoft YaHei", sans-serif'
  const line = (t: string, y: number, px: number, wgt?: number, ls?: number) => {
    x.font = (wgt || 600) + ' ' + px + 'px ' + F; x.textAlign = 'center'; x.textBaseline = 'middle'
    if ('letterSpacing' in x) (x as unknown as { letterSpacing: string }).letterSpacing = (ls || 0) + 'px'
    const w = x.measureText(t).width, k = Math.min(1, (TEX * 0.56) / (w || 1))
    x.save(); x.translate(TEX / 2, y); x.scale(k, 1)
    x.fillStyle = lip; x.globalAlpha = 0.5; x.fillText(t, 0, 3); x.fillStyle = dark; x.globalAlpha = 0.92; x.fillText(t, 0, 0); x.restore()
  }
  x.globalAlpha = 1; line('SIGNAL LAB · ARENA', TEX * 0.3, 30, 600, 6)
  line(b.name || '', TEX * 0.41, 84, 700)
  line(b.line || '', TEX * 0.5, 38, 500, 2)
  x.save(); x.fillStyle = dark; x.globalAlpha = 0.55; x.fillRect(TEX * 0.4, TEX * 0.555, TEX * 0.2, 3); x.restore()
  line(b.who || '', TEX * 0.62, 70, 700)
  line(b.foot || '', TEX * 0.705, 32, 500, 2)
  return c
}
// 一枚的贴图分四段做、几枚排成一队、每段之间等浏览器空下来——一口气做完一枚要 150ms，三枚连着顿三下。
// Built in four idle-separated steps and queued, so three medals don't freeze the page three times.
interface Built { fc: HTMLCanvasElement; fn: Uint8Array; bc: HTMLCanvasElement; bn: Uint8Array; rim: number[]; side: Float32Array }
const cache: Record<string, Promise<Built>> = {}
let queue: Promise<unknown> = Promise.resolve()
type IdleWin = Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }
function rest() {
  return new Promise<void>((ok) => {
    const w = window as IdleWin
    const go = () => { if (w.requestIdleCallback) w.requestIdleCallback(() => ok(), { timeout: 250 }); else setTimeout(ok, 30) }
    if (doc.hidden) setTimeout(ok, 30); else requestAnimationFrame(go)
  })
}
const keyOf = (o: MedalOpts) => o.key + '|' + (o.back ? JSON.stringify(o.back) : '')
function build(o: MedalOpts): Promise<Built> {
  const key = keyOf(o)
  if (key in cache) return cache[key]
  const pic = img(o.svg)
  let fc: HTMLCanvasElement, f5: HTMLCanvasElement, bc: HTMLCanvasElement, b5: HTMLCanvasElement, f: Field, rim: number[], fn: Uint8Array, side: Float32Array
  const p = queue.catch(() => {}).then(rest).then(() => pic).then((im) => {
    fc = canvas(TEX); (fc.getContext('2d') as CanvasRenderingContext2D).drawImage(im, 0, 0, TEX, TEX)
    f5 = canvas(N); pen(f5).drawImage(im, 0, 0, N, N); f = field(f5); rim = rimColor(f)
  }).then(rest).then(() => {
    fn = normals(f, 0.5); side = contour(f.A)
  }).then(rest).then(() => {
    bc = backArt(fc, rim, o.back || {}, TEX, false); b5 = backArt(f5, rim, o.back || {}, N, true)
  }).then(rest).then(() => ({ fc, fn, bc, bn: normals(field(b5), 0.55), rim, side }))
  p.catch(() => { delete cache[key] })
  queue = p
  return (cache[key] = p)
}

/* 画布连同显卡里的东西用完不扔，收在池里；同一枚再来直接拿回去（重开 WebGL 要顿大半秒）。
   Canvases and their GPU state are pooled; the same medal coming back reuses them (a fresh context stalls). */
interface Vao { a: WebGLVertexArrayObject; b: WebGLBuffer; n: number }
interface Tex4 { fc: WebGLTexture; fn: WebGLTexture; bc: WebGLTexture; bn: WebGLTexture }
interface Rig {
  cv: HTMLCanvasElement; gl: WebGL2RenderingContext; P: WebGLProgram; U: Record<string, WebGLUniformLocation | null>
  vao: (d: Float32Array) => Vao; FR: Vao; BK: Vao; SD: Vao | null; M: Tex4 | null; key: string; rim: number[] | null; lost: boolean; onLost: (() => void) | null
}
let POOL: Rig[] = []
let RIGS = 0
const RIG_MAX = 6
function face(z: number, nz: number) { return new Float32Array([-1, -1, z, 0, 0, nz, 0, 1, 1, -1, z, 0, 0, nz, 1, 1, 1, 1, z, 0, 0, nz, 1, 0, -1, -1, z, 0, 0, nz, 0, 1, 1, 1, z, 0, 0, nz, 1, 0, -1, 1, z, 0, 0, nz, 0, 0]) }
function rig(): Rig | null {
  const cv = canvas(2, 2)
  const gl = cv.getContext('webgl2', { antialias: true, alpha: true, premultipliedAlpha: true, powerPreference: 'high-performance' }) as WebGL2RenderingContext | null
  if (!gl) return null
  cv.className = 'dsh-mg-cv'
  const sh = (t: number, s: string) => { const x = gl.createShader(t) as WebGLShader; gl.shaderSource(x, s); gl.compileShader(x); if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(x) || 'shader'); return x }
  const P = gl.createProgram() as WebGLProgram
  gl.attachShader(P, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(P, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(P)
  if (!gl.getProgramParameter(P, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(P) || 'link')
  const U: Record<string, WebGLUniformLocation | null> = {}
  ;['uM', 'uVP', 'uMir', 'uFl', 'uC', 'uNm', 'uBC', 'uBN', 'uCam', 'uRim', 'uSide', 'uEarn', 'uT', 'uLit'].forEach((k) => { U[k] = gl.getUniformLocation(P, k) })
  const vao = (data: Float32Array): Vao => {
    const a = gl.createVertexArray() as WebGLVertexArrayObject, b = gl.createBuffer() as WebGLBuffer
    gl.bindVertexArray(a); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 32, 0)
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 32, 12)
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 32, 24)
    gl.bindVertexArray(null)
    return { a, b, n: data.length / 8 }
  }
  const R: Rig = { cv, gl, P, U, vao, FR: vao(face(T, 1)), BK: vao(face(-T, -1)), SD: null, M: null, key: '', rim: null, lost: false, onLost: null }
  cv.addEventListener('webglcontextlost', (e) => { e.preventDefault(); R.lost = true; RIGS--; if (R.onLost) R.onLost() })
  RIGS++
  return R
}
function same(key: string) { POOL = POOL.filter((r) => !r.lost); for (let i = 0; i < POOL.length; i++) if (POOL[i].key === key) return POOL.splice(i, 1)[0]; return null }
function take(key: string): Rig | null {
  const r = same(key)
  if (r) return r
  if (RIGS < RIG_MAX || !POOL.length) { try { return rig() } catch { return null } }
  return POOL.shift() ?? null
}
let CAN: boolean | null = null // 开不了 WebGL2 就记住，不再试 / remember a device without WebGL2

export function mountMedal(host: HTMLElement, o0: MedalOpts): MedalApi | null {
  if (CAN === false || !doc) return null
  let o = o0
  const now = take(keyOf(o))
  if (!now) { CAN = false; return null }
  CAN = true
  let R = now, cv = now.cv, gl = now.gl, P = now.P, U = now.U, vao = now.vao, FR = now.FR, BK = now.BK, SD = now.SD
  let M: Tex4 | null = now.M
  const tex = (src: TexImageSource | Uint8Array, w?: number) => {
    const t = gl.createTexture() as WebGLTexture
    gl.bindTexture(gl.TEXTURE_2D, t); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    if (w) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, w, 0, gl.RGBA, gl.UNSIGNED_BYTE, src as Uint8Array)
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src as TexImageSource)
    gl.generateMipmap(gl.TEXTURE_2D); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    const an = gl.getExtension('EXT_texture_filter_anisotropic')
    if (an) gl.texParameterf(gl.TEXTURE_2D, an.TEXTURE_MAX_ANISOTROPY_EXT, 8)
    return t
  }
  let ok = !!M && R.key === keyOf(o), earned = o.earned !== false, rimC = R.rim || [0.6, 0.6, 0.62]
  const intro = !!o.intro && !calm()
  const S = { ry: intro ? -Math.PI * 2.4 : 0, vy: 0, rx: 0, vx: 0, face: 0, drag: false, free: false, t: 0, idle: 0, ax: 0, ay: 0, gx: 0, gy: 0, lit: intro ? 0 : 1, swap: null as MedalOpts | null, sc: 1 }
  let W = 2, H = 2, raf = 0, last = 0, on = true, dead = false, vis = true
  function load(oo: MedalOpts) {
    const k = keyOf(oo)
    return build(oo).then((m) => {
      if (dead) return
      if (!(M && R.key === k)) {
        const old = M
        M = { fc: tex(m.fc), fn: tex(m.fn, N), bc: tex(m.bc), bn: tex(m.bn, N) }
        if (SD) { gl.deleteBuffer(SD.b); gl.deleteVertexArray(SD.a) }
        SD = vao(m.side)
        if (old) [old.fc, old.fn, old.bc, old.bn].forEach((t) => gl.deleteTexture(t))
        R.M = M; R.SD = SD; R.key = k
      }
      rimC = R.rim = m.rim; earned = oo.earned !== false; ok = true
      if (W === 2 && H === 2) size()
      draw(); host.classList.add('dsh-is-gl'); wake()
    }).catch(() => {})
  }
  function size() { const r = host.getBoundingClientRect(), d = Math.min(window.devicePixelRatio || 1, 2); W = Math.max(2, Math.round(r.width * d)); H = Math.max(2, Math.round(r.height * d)); cv.width = W; cv.height = H; wake() }
  function draw() {
    gl.viewport(0, 0, W, H); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    if (!M || !SD || !ok) return
    const Mx = M, Sd = SD
    const asp = W / H, fl = o.floor ? 1 : 0, ty = fl ? -0.34 : 0, fov = 0.5, dist = (fl ? 1.62 : 1.2) / Math.tan(fov / 2) / Math.min(1, asp) / (o.zoom || 1)
    const VP = mul(persp(fov, asp, 0.5, 30), trans(0, -ty, -dist)), MM = mul(rot(S.ry, S.rx), [S.sc, 0, 0, 0, 0, S.sc, 0, 0, 0, 0, S.sc, 0, 0, 0, 0, 1])
    gl.useProgram(P); gl.uniformMatrix4fv(U.uVP, false, VP); gl.uniformMatrix4fv(U.uM, false, MM); gl.uniform3f(U.uCam, 0, ty, dist); gl.uniform3fv(U.uRim, rimC)
    gl.uniform1f(U.uEarn, earned ? 1 : 0); gl.uniform1f(U.uT, S.t); gl.uniform1f(U.uLit, S.lit); gl.uniform1f(U.uFl, -1.04)
    ;([['uC', Mx.fc], ['uNm', Mx.fn], ['uBC', Mx.bc], ['uBN', Mx.bn]] as [string, WebGLTexture][]).forEach((p, i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, p[1]); gl.uniform1i(U[p[0]], i) })
    const pass = (mir: number) => {
      gl.uniform1f(U.uMir, mir)
      ;([[FR, 0], [BK, 1], [Sd, 2]] as [Vao, number][]).forEach((p) => { gl.uniform1f(U.uSide, p[1]); gl.bindVertexArray(p[0].a); gl.drawArrays(gl.TRIANGLES, 0, p[0].n) })
    }
    gl.disable(gl.CULL_FACE)
    if (fl) { gl.disable(gl.DEPTH_TEST); gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); pass(1) }
    gl.disable(gl.BLEND); gl.enable(gl.DEPTH_TEST); gl.clear(gl.DEPTH_BUFFER_BIT); gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE); pass(0); gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE)
    gl.bindVertexArray(null)
  }
  const PI = Math.PI
  function tick(ts: number) {
    raf = 0
    if (dead) return
    // 自己慢慢摆的时候 60 帧就够，高刷屏不用每次刷新都画；手拖、转动、亮起来时照样满帧。间隔 9.5 毫秒：120 Hz 隔一帧画一次，90 Hz 以下不受影响
    // The idle sway needs only 60 fps on high-refresh screens; dragging, spinning and lighting up still run at full rate.
    // The 9.5 ms gate draws every other refresh at 120 Hz and never touches screens of 100 Hz or less.
    const idle = !S.drag && !S.free && !S.swap && S.lit >= 1 && Math.abs(S.vy) < 0.2 && Math.abs(S.vx) < 0.2
    if (idle && last && ts - last < 9.5) { raf = requestAnimationFrame(tick); return }
    const dt = last ? Math.min(0.05, (ts - last) / 1000) : 0.016
    last = ts
    const c = calm()
    S.t += dt
    if (S.lit < 1) S.lit = Math.min(1, S.lit + dt / 0.9)
    if (!S.drag) {
      S.idle += dt
      if (S.free) {
        S.ry += S.vy * dt; S.vy *= Math.exp(-dt * 1.8)
        if (Math.abs(S.vy) < 3) { S.free = false; S.face = Math.round((S.ry + S.vy * 0.2) / PI) }
      } else {
        const sway = c || S.idle < 1.6 ? 0 : 0.26 * Math.sin((S.idle - 1.6) * 0.55) * Math.min(1, (S.idle - 1.6) / 2)
        const aim = c ? 0 : (S.ax + S.gx) * 0.22
        const tgt = S.face * PI + sway + aim, k = 26, d = 2 * Math.sqrt(k) * 0.82
        S.vy += ((tgt - S.ry) * k - S.vy * d) * dt; S.ry += S.vy * dt
      }
      const tx = c ? 0 : -(S.ay + S.gy) * 0.16
      S.vx += ((tx - S.rx) * 30 - S.vx * 2 * Math.sqrt(30) * 0.9) * dt; S.rx += S.vx * dt
    }
    if (S.swap && Math.abs(Math.cos(S.ry)) < 0.18) { const q = S.swap; S.swap = null; void load(q) }
    draw()
    const busy = S.drag || S.free || Math.abs(S.vy) > 0.002 || Math.abs(S.vx) > 0.002 || S.lit < 1 || Math.abs(S.ry - S.face * PI) > 0.002 || Math.abs(S.rx) > 0.002
    if (on && vis && (!c || busy)) raf = requestAnimationFrame(tick)
  }
  function wake() { if (!raf && !dead) { last = 0; raf = requestAnimationFrame(tick) } }
  let px = 0, pt = 0, py = 0, moved = 0
  function down(e: PointerEvent) { if (e.button > 0) return; S.drag = true; S.free = false; S.idle = 0; px = e.clientX; py = e.clientY; pt = e.timeStamp; moved = 0; S.vy = 0; try { cv.setPointerCapture(e.pointerId) } catch { /* 已经松开 / already released */ } host.classList.add('dsh-is-drag'); wake() }
  function move(e: PointerEvent) {
    const r = host.getBoundingClientRect()
    S.ax = ((e.clientX - r.left) / r.width - 0.5) * 2; S.ay = ((e.clientY - r.top) / r.height - 0.5) * 2
    if (!S.drag) { S.idle = Math.min(S.idle, 1.6); wake(); return }
    const dx = e.clientX - px, dt = Math.max(1, e.timeStamp - pt) / 1000
    moved += Math.abs(dx) + Math.abs(e.clientY - py)
    const dd = dx * 0.0115
    S.ry += dd; S.vy = S.vy * 0.4 + (dd / dt) * 0.6; S.rx = Math.max(-0.4, Math.min(0.4, S.rx + (e.clientY - py) * 0.004))
    px = e.clientX; py = e.clientY; pt = e.timeStamp; wake()
  }
  function up(e: PointerEvent) {
    if (!S.drag) return
    S.drag = false; S.idle = 0; host.classList.remove('dsh-is-drag')
    if (e.timeStamp - pt > 90) S.vy *= 0.2
    S.vy = Math.max(-24, Math.min(24, S.vy))
    if (Math.abs(S.vy) > 4) S.free = true; else { S.face = Math.round((S.ry + S.vy * 0.28) / PI); S.vy *= 0.5 }
    wake()
    if (moved > 6 && o.onTurn) o.onTurn(api.back())
  }
  function leave() { S.ax = 0; S.ay = 0; wake() }
  function dbl() { api.flip() }
  const EV = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'pointerleave', 'dblclick'] as const
  const FN = [down, move, up, up, leave, dbl] as ((e: PointerEvent) => void)[]
  function attach(r: Rig) {
    R = r; cv = r.cv; gl = r.gl; P = r.P; U = r.U; vao = r.vao; FR = r.FR; BK = r.BK; SD = r.SD; M = r.M
    ok = !!M && r.key === keyOf(o)
    if (r.rim) rimC = r.rim
    host.appendChild(cv); api.el = cv
    if (W > 2 || H > 2) { cv.width = W; cv.height = H }
    if (o.interactive !== false) { EV.forEach((n, i) => cv.addEventListener(n, FN[i] as EventListener)); cv.style.touchAction = 'pan-y' }
    R.onLost = () => { dead = true; host.classList.remove('dsh-is-gl') }
  }
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(size) : null
  if (ro) ro.observe(host); else { window.addEventListener('resize', size); size() }
  const io = typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver((l) => { vis = l[l.length - 1].isIntersecting; if (vis) wake() }) : null
  if (io) io.observe(host)
  const docVis = () => { on = !doc.hidden; if (on) wake() }
  doc.addEventListener('visibilitychange', docVis)
  const api: MedalApi = {
    el: null,
    set(oo, spin) {
      o = { ...oo, floor: o.floor, zoom: oo.zoom ?? o.zoom }
      void build(oo)
      if (!M || calm() || spin === false) { void load(oo); return }
      const dir = (spin ?? 1) < 0 ? -1 : 1
      S.swap = oo; S.face += 2 * dir; S.vy += 7 * dir; S.idle = 0; wake()
    },
    flip() { S.free = false; S.face = Math.round(S.face) + 1; S.idle = 0; if (calm()) S.ry = S.face * PI; wake(); if (o.onTurn) o.onTurn(api.back()); return api.back() },
    front() { if (api.back()) api.flip() },
    back() { return Math.abs(Math.round(S.face)) % 2 === 1 },
    aim(x, y) { S.gx = Math.max(-1, Math.min(1, x)); S.gy = Math.max(-1, Math.min(1, y)); wake() },
    destroy() {
      if (api.gone) return
      api.gone = true; dead = true
      if (raf) cancelAnimationFrame(raf)
      if (ro) ro.disconnect(); else window.removeEventListener('resize', size)
      if (io) io.disconnect()
      doc.removeEventListener('visibilitychange', docVis)
      host.classList.remove('dsh-is-gl', 'dsh-is-drag')
      EV.forEach((n, i) => cv.removeEventListener(n, FN[i] as EventListener))
      cv.remove(); R.onLost = null
      if (!R.lost && POOL.length < RIG_MAX) POOL.push(R)
      else if (!R.lost) { const x = gl.getExtension('WEBGL_lose_context'); if (x) x.loseContext() }
    },
    ready: null,
  }
  attach(now)
  api.ready = load(o)
  return api
}
