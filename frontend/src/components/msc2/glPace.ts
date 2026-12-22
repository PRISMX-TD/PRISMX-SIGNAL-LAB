// 首页影片和登录背景共用：内部分辨率、画得慢时怎么降、着色器一起编译 / shared by the home film and the login backdrop
import { linker } from '../../festival/fx/warm'

const MAX_PX = 3.4e6

/**
 * 内部渲染倍率：细线要多画一些再缩下来才干净，所以任何屏幕都按满清晰度起步，真的跑不动了才由 governor 往下降。
 * Internal render scale: thin lines need supersampling, so every screen starts at full sharpness; only the governor
 * lowers it, and only when frames are actually slow.
 */
export function renderScale(w: number, h: number, slow: number, maxPx = MAX_PX): number {
  return Math.min(2, Math.sqrt(maxPx * slow / (w * h)))
}

const N = 24
const FLOOR = 0.3

/**
 * 盯着帧间隔，慢了就降分辨率。step 传「这一帧隔了多久 / 该多久」，返回新的面积倍率，不用改就返回 0。
 * 连降两级还没快一成，说明慢的不是显卡（例如手机省电模式锁 30 帧）：恢复原来的清晰度，以后不再降。
 * Watches frame spacing and lowers the resolution when frames are slow. Feed step() with interval / allowed interval; it
 * returns a new area factor, or 0 for no change. If two steps down gain under 10 %, the GPU isn't the limit (e.g. a phone
 * capped to 30 fps): full sharpness comes back and it stops trying.
 */
export function governor(): (ratio: number) => number {
  let slow = 1, base = 0, downs = 0, skip = 6, off = false, fresh = false
  let win: number[] = []
  return (ratio) => {
    if (off) return 0
    if (skip > 0) { skip--; return 0 } // 刚开场、刚换分辨率的几帧不算 / ignore the frames right after a start or a change
    win.push(ratio)
    if (win.length < N) return 0
    // 取中间一半的平均，偶尔卡一下不算 / mean of the middle half, so a lone hitch doesn't count
    const mid = win.sort((a, b) => a - b).slice(N / 4, N - N / 4)
    const av = mid.reduce((a, b) => a + b, 0) / mid.length
    win = []
    const judge = fresh // 只看刚降完的那一段，免得以后偶尔忙一阵被误判 / judge only right after a step down
    fresh = false
    if (judge && downs >= 2 && av > base * 0.9) { off = true; slow = 1; return slow }
    if (av <= 1 || slow <= FLOOR) return 0
    if (!downs) base = av
    downs++
    fresh = true
    slow = Math.max(FLOOR, slow * 0.65)
    skip = 6
    return slow
  }
}

export interface Prog { p: WebGLProgram; u: Record<string, WebGLUniformLocation | null> }

/**
 * 一次把全部着色器交给驱动编译。返回的函数：还没编好给 null，好了给程序表，出错就抛。
 * Hands every shader to the driver at once. The returned function gives null while compiling, then the programs; throws on error.
 */
export function programs(gl: WebGL2RenderingContext, src: Record<string, [string, string]>): () => Record<string, Prog> | null {
  const L = linker(gl)
  const made = Object.keys(src).map((k) => [k, L.add(src[k][0], src[k][1])] as const)
  return () => {
    if (!L.ready()) return null
    L.check()
    const out: Record<string, Prog> = {}
    made.forEach(([k, p]) => {
      const u: Prog['u'] = {}
      const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) as number
      for (let i = 0; i < n; i++) { const a = gl.getActiveUniform(p, i); if (a) u[a.name] = gl.getUniformLocation(p, a.name) }
      out[k] = { p, u }
    })
    return out
  }
}
