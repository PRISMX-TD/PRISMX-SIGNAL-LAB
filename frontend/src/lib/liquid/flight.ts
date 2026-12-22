// 选中块的一次飞行：三根弹簧（位置 X、宽 W、浮起 K）提前算完，交给浏览器的合成层播，主线程忙着渲染新页面时也不停。
// 每一步存下位置和速度：半路被按住或改去别处，从当下这一点原速接上。
// One lens flight: the three springs (position X, width W, lift K) are solved up front and played by the
// compositor, so it keeps moving while the main thread renders the next page. Positions and velocities are
// kept per step so an interruption picks up exactly where the lens is.

export interface FlightSpring { x: number; to: number; v: number; step(dt: number): boolean }
export interface FlightSample { x: number; xv: number; w: number; wv: number; k: number; kv: number }
export interface Flight {
  /** 相邻两步隔多少毫秒 / ms between samples */
  ms: number
  /** 落地（开始放下）的那一步 / index at which it lands and starts to settle */
  land: number
  s: FlightSample[]
}

const STEP = 1 / 120
const MAX = 360   // 3 秒封顶 / 3 s cap

/** 传进来的弹簧会被推着走，给拷贝 / the springs are advanced: pass copies */
export function planFlight(X: FlightSpring, W: FlightSpring, K: FlightSpring, slow = 1): Flight {
  const s: FlightSample[] = []
  const push = () => { s.push({ x: X.x, xv: X.v, w: W.x, wv: W.v, k: K.x, kv: K.v }) }
  let land = -1
  push()
  for (let i = 1; i <= MAX; i++) {
    const a = X.step(STEP), b = W.step(STEP)
    let c = K.step(STEP)
    // 和引擎逐帧跑时同一条落地规则 / same landing rule as the frame-by-frame path
    if (land < 0 && Math.abs(X.x - X.to) < 3 && Math.abs(X.v) < 320) { land = i; K.to = 0; c = true }
    push()
    if (land >= 0 && !a && !b && !c) break
  }
  if (land < 0) land = s.length - 1
  // 收尾落在准确的终点上 / end exactly on the target
  s.push({ x: X.to, xv: 0, w: W.to, wv: 0, k: 0, kv: 0 })
  return { ms: STEP * 1000 * slow, land, s }
}

export function flightLength(f: Flight): number { return (f.s.length - 1) * f.ms }

/** 第 t 毫秒时在哪、多快 / where it is and how fast at t ms */
export function sampleFlight(f: Flight, t: number): FlightSample {
  const n = f.s.length - 1, p = Math.max(0, Math.min(n, t / f.ms)), i = Math.min(n, Math.floor(p)), q = p - i
  const a = f.s[i], b = f.s[Math.min(n, i + 1)]
  const m = (u: number, v: number) => u + (v - u) * q
  return { x: m(a.x, b.x), xv: m(a.xv, b.xv), w: m(a.w, b.w), wv: m(a.wv, b.wv), k: m(a.k, b.k), kv: m(a.kv, b.kv) }
}
