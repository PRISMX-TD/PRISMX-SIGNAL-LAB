// WebGL 开场的预热 / warm-up shared by the WebGL intros
//
// 时间线停在 0，先把每个着色器真正画一遍；每画一遍放一道栅栏问「画完没有」，不干等。连着 12 帧稳了就开演；满 3 秒还不够稳也开演，但显卡必须已经画完，否则会冻在第一帧。
// 只看回调间隔不够：显卡忙着编译时回调照样准时。这期间页面没变暗、照常能点（见 core.ts 的 fx-intro-warm）。
// The timeline is held at 0 while every shader is really drawn; a fence after each pass is polled, never waited on. The
// show starts after 12 steady frames, or after 3 s even if unsteady, but never while the GPU is still busy: it would freeze. Callback spacing alone is not enough: callbacks stay on time while
// the GPU is busy compiling. The page is undimmed and usable meanwhile (fx-intro-warm in core.ts).
const WARM_MAX = 3000
// 满 3 秒时显卡可能正好卡在两次编译中间，这时开演，开头就会停 0.3 秒。所以还要连着 12 帧没有大停顿；一直等不到，7 秒也开演。
// At 3 s the GPU may simply be between two compiles, and starting there froze the opening for 0.3 s. So also ask for 12
// frames in a row without a compile-sized gap, or start at 7 s regardless. A slow but even device still starts at 3 s.
const STALL = 120
const WARM_LIMIT = 7000

/**
 * draw：画一遍开场里最全的一帧。idle：显卡闲下来以后每帧叫一次，量速度、取回数据用。返回 true 就可以开演了。
 * draw: paint one frame that uses every shader. idle: called once the GPU has gone quiet (timing, readbacks).
 * The returned step gives true when the show may start.
 */
export function warmUp(gl: WebGL2RenderingContext, draw: () => void, idle?: () => void): (now: number) => boolean {
  let startAt = 0, prevNow = 0, steady = 0, smooth = 0
  let fence: WebGLSync | null = null
  return (now) => {
    const clock = performance.now() // 页面刚卡过时回调给的 now 偏旧，不能拿来计时 / the callback's now is stale after a stall
    if (!startAt) startAt = clock
    if (fence) {
      if (gl.getSyncParameter(fence, gl.SYNC_STATUS) !== gl.SIGNALED) { steady = 0; if (now - prevNow >= STALL) smooth = 0; return false }
      gl.deleteSync(fence); fence = null
      steady = now - prevNow < 40 ? steady + 1 : 0
      smooth = now - prevNow < STALL ? smooth + 1 : 0
      if ((clock - startAt > WARM_MAX && smooth >= 12) || clock - startAt > WARM_LIMIT) return true
    }
    prevNow = now
    if (steady >= 12) return true
    if (steady >= 4 && idle) idle()
    draw()
    fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
    gl.flush()
    return false
  }
}

export interface Linker {
  add(vs: string, fs: string, attr0?: string): WebGLProgram
  ready(): boolean
  check(): void
}

/**
 * 所有着色器先一起交给驱动编译，最后再查结果；边交边查会一个个排队等。ready() 只问不等，check() 有错就抛。
 * Hand every shader to the driver first and check afterwards; checking each one in turn makes them queue.
 * ready() polls without blocking (always true where the browser can't tell); check() throws on a failed program.
 */
export function linker(gl: WebGL2RenderingContext): Linker {
  const ext = gl.getExtension('KHR_parallel_shader_compile') as { COMPLETION_STATUS_KHR: number } | null
  const list: { p: WebGLProgram; s: WebGLShader[] }[] = []
  const made: Record<string, WebGLShader> = {}
  const shader = (type: number, src: string) => {
    const k = type + src
    if (made[k]) return made[k]
    const s = gl.createShader(type) as WebGLShader
    gl.shaderSource(s, src); gl.compileShader(s)
    return (made[k] = s)
  }
  return {
    add(vs, fs, attr0) {
      const p = gl.createProgram() as WebGLProgram
      const s = [shader(gl.VERTEX_SHADER, vs), shader(gl.FRAGMENT_SHADER, fs)]
      s.forEach((x) => gl.attachShader(p, x))
      if (attr0) gl.bindAttribLocation(p, 0, attr0)
      gl.linkProgram(p)
      list.push({ p, s })
      return p
    },
    ready: () => !ext || list.every((q) => gl.getProgramParameter(q.p, ext.COMPLETION_STATUS_KHR) !== false),
    check() {
      list.forEach((q) => {
        if (gl.getProgramParameter(q.p, gl.LINK_STATUS)) return
        const log = q.s.map((x) => gl.getShaderInfoLog(x)).filter(Boolean).join('\n')
        throw new Error(log || gl.getProgramInfoLog(q.p) || 'link')
      })
    },
  }
}

/**
 * 预热时画的不是透明帧，就先把画布藏到看不见（还是会真的画）；返回的函数在开演那一刻把它露出来，不带淡入。
 * For intros whose warm-up frame isn't transparent: hide the canvas while still really drawing it. The returned function
 * shows it again at the start of the show, without a fade.
 */
export function veil(canvas: HTMLElement): () => void {
  const st = canvas.style
  st.transition = 'none'
  st.opacity = '.001'
  return () => {
    st.opacity = ''
    void canvas.offsetWidth
    st.transition = ''
  }
}

/**
 * 把挂饰复制一份，按不透明画在一层看不见的图层里，让浏览器在开场之前就编好露出挂饰要用的画图程序。
 * 真的挂饰这时是 opacity: .001，透明度会折进颜色里，用的是另一套程序，编了也没用。sync()：挂饰晚到就补；off()：开演前拿掉。
 * Paints copies of the ornaments, opaque, inside one invisible layer, so the drawing programs their reveal needs are
 * compiled before the show. The real ones sit at opacity .001, which folds into every colour and uses different programs.
 * sync(): pick up late ornaments; off(): remove it before the show.
 *
 * sample：再放一个这种样式的小块，给开场里才会用到的效果（比如滤镜）预先编好。
 * sample: also adds a small block in this style, for an effect that only appears during the show (a filter, say).
 */
export function prime(selector: string, sample?: string): { sync: () => void; off: () => void } {
  const box = document.createElement('div')
  box.className = 'fx-prime'
  box.setAttribute('aria-hidden', 'true')
  if (sample) {
    const cell = document.createElement('i')
    const block = document.createElement('b')
    block.style.cssText = 'display:block;width:40px;height:40px;' + sample
    cell.appendChild(block)
    box.appendChild(cell)
  }
  document.body.appendChild(box)
  const done = new Set<Element>()
  return {
    sync() {
      document.querySelectorAll<HTMLElement>(selector).forEach((el) => {
        if (done.has(el) || box.contains(el)) return
        done.add(el)
        const cell = document.createElement('i')
        const copy = el.cloneNode(true) as HTMLElement
        copy.style.cssText = 'opacity:1;translate:none;transform:none;display:block;left:0;top:0;right:auto;bottom:auto;width:' + (el.offsetWidth || 64) + 'px;height:' + (el.offsetHeight || 64) + 'px'
        cell.appendChild(copy)
        box.appendChild(cell)
      })
    },
    off() {
      box.remove()
    },
  }
}
