// 节日特效 2.0 的框架 / the festival-effects 2.0 framework
//
// 照样稿（02 仪表盘样稿/assets/fx/fx-core.js）移植。三层：
//   开场：全屏 3–5 秒的短片，只在刚打开网页 / 刚进 App 时播一次，站内换页不播；点一下或按 Esc 跳过。
//   常驻场景：页面内容后面的一张全屏画布，慢、淡、只在边缘看得见。
//   挂饰：挂在 Logo、头像、铃铛、底栏、页脚和各页面板边角上的小物件，不挡数字、不改点击范围。
// 每个节日一个文件（spring.ts 等），默认导出 FxDef；这里按需 import()，一个节日一个 chunk。
// 减少动效（LQ.calm，账户偏好里可关动效）时：不播开场，常驻场景只画一帧，挂饰不动。
//
// Ported from the design sample. Three layers: a 3–5 s full-screen intro played once per fresh load / app
// launch (never on in-app navigation; a tap or Esc skips it), a quiet ambient canvas behind the content,
// and small ornaments on the shell and on panel edges that never cover numbers or change hit areas.
// One file per festival, default-exporting an FxDef, each its own chunk. Under LQ.calm: no intro, a still
// ambient frame, no ornament motion.
import LQ from '../../lib/liquid/liquid.js'
import type { FestivalKey } from '../calendar'
import type { Scene, Size } from './amb/env'
import { prepareAmbient, releaseAmbient, runAmbient } from './amb/host'
import { hideWhenLost } from './lost'
import './fx.css'

export interface FxText {
  // 开场里的问候：主句和一行小字，已按当前语言翻好。/ the intro greeting, already localised
  title: string
  sub: string
}

export interface Anchor {
  x: number
  y: number
  w: number
  h: number
}

export interface IntroCtx {
  canvas: HTMLCanvasElement
  w: number
  h: number
  dpr: number
  calm: boolean
  lang: string
  year: number // 即将到来 / 正在过的公历新年，如 2027 / the (coming) Gregorian new year, e.g. 2027
  text: FxText
  done: () => void
  reveal: () => void // 东西飞向界面之前调用：页面先亮起来 / call before the hand-off flight
  ready?: () => void // 预热好了、开演（见 FxDef.warm）/ warmed up, start (see FxDef.warm)
  anchors: () => { logo: Anchor | null; avatar: Anchor | null; bell: Anchor | null; hero: Anchor | null }
}

export interface DecorApi {
  root: HTMLElement
  logo: HTMLElement | null // Logo 图（会裁切的外框）/ the logo mark
  brand: HTMLElement | null // Logo + 字（不裁切，挂 Logo 饰品用）/ logo + wordmark, unclipped
  avatar: HTMLElement | null
  bell: HTMLElement | null
  tabs: HTMLElement[] // 手机底栏的页签 / phone tab-bar links
  header: HTMLElement | null
  footer: HTMLElement | null
  main: HTMLElement | null
  page: string // 当前路由，如 /dashboard、/app / current route
  calm: boolean
  add: (host: Element | null, html: string, cls?: string) => HTMLElement | null
}

export interface FxDef {
  // 开场要先预热：页面先不变暗、点击照常，等它调 ctx.ready() 才算开演
  // The intro warms up first: the page stays undimmed and usable until it calls ctx.ready()
  warm?: boolean
  intro?: (ctx: IntroCtx) => (() => void) | void
  // 常驻场景（amb/ 下，能在 Worker 里跑）和它要页面帮忙的几件事，见 amb/env.ts、amb/host.ts
  // The ambient scene (under amb/, able to run in a worker) and what it needs from the page: see amb/env.ts, amb/host.ts
  ambient?: Scene
  background?: string
  scrolls?: boolean
  asset?: (cb: (data: unknown, cached: boolean) => void) => void
  spot?: (x: number, y: number) => boolean
  decor?: (api: DecorApi) => (() => void) | void
}

const LOAD: Record<FestivalKey, () => Promise<{ default: FxDef }>> = {
  spring: () => import('./spring'),
  midautumn: () => import('./midautumn'),
  halloween: () => import('./halloween'),
  christmas: () => import('./christmas'),
  newyear: () => import('./newyear'),
}

const doc = document
const root = doc.documentElement

function calm(): boolean {
  return !!LQ.calm
}
function dpr(): number {
  return Math.min(2, window.devicePixelRatio || 1)
}

function mkCanvas(cls: string): HTMLCanvasElement {
  const c = doc.createElement('canvas')
  c.className = cls
  c.setAttribute('aria-hidden', 'true')
  hideWhenLost(c)
  doc.body.appendChild(c)
  return c
}
function fit(c: HTMLCanvasElement) {
  const w = window.innerWidth
  const h = window.innerHeight
  const r = dpr()
  c.width = Math.round(w * r)
  c.height = Math.round(h * r)
  c.style.width = w + 'px'
  c.style.height = h + 'px'
  return { w, h, dpr: r }
}

function q<T extends HTMLElement = HTMLElement>(sel: string): T | null {
  return doc.querySelector<T>(sel)
}
function rect(el: Element | null): Anchor | null {
  if (!el) return null
  const b = el.getBoundingClientRect()
  return b.width ? { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height } : null
}
function anchors() {
  return {
    logo: rect(q('[data-fx-a="logo"]')),
    avatar: rect(q('[data-fx-a="acct"]')),
    bell: rect(q('[data-fx-a="bell"]')),
    hero: rect(q('main')),
  }
}

// ── 状态 / state ──
let cur: FestivalKey | null = null
let def: FxDef | null = null
let gen = 0
let introPlayed = false // 本次打开网页 / App 里播过没有 / played during this page load?
let introStop: (() => void) | null = null
let introC: HTMLCanvasElement | null = null
let introTimer = 0
let introOff: (() => void) | null = null
let dim: HTMLDivElement | null = null
let amb: ReturnType<typeof runAmbient> | null = null
let decorStop: (() => void) | null = null
let opts: StartOpts | null = null

function setDim(on: boolean) {
  if (on) {
    if (!dim) {
      dim = doc.createElement('div')
      dim.className = 'fx-dim'
      dim.setAttribute('aria-hidden', 'true')
      doc.body.appendChild(dim)
    }
    void dim.offsetWidth
    root.classList.add('fx-intro-on')
  } else {
    root.classList.remove('fx-intro-on')
  }
}

function stopIntro() {
  window.clearTimeout(introTimer)
  introTimer = 0
  if (introOff) {
    introOff()
    introOff = null
  }
  if (introStop) {
    try {
      introStop()
    } catch {
      /* 节日文件出错不该拖垮页面 / a festival file's error must not take the page down */
    }
    introStop = null
  }
  root.classList.remove('fx-intro-warm')
  if (introC) {
    const c = introC
    introC = null
    c.classList.add('is-out')
    window.setTimeout(() => c.remove(), 900)
  }
  setDim(false)
}

function playIntro() {
  stopIntro()
  const d = def
  if (!d || !d.intro || !opts || calm() || doc.hidden) return
  const c = mkCanvas('fx-intro')
  introC = c
  const m = fit(c)
  setDim(true)
  root.classList.toggle('fx-intro-warm', !!d.warm)
  let done = false
  const finish = () => {
    if (done) return
    done = true
    stopIntro()
  }
  try {
    introStop =
      d.intro({
        canvas: c,
        w: m.w,
        h: m.h,
        dpr: m.dpr,
        calm: false,
        lang: opts.lang,
        year: opts.year,
        text: opts.text,
        done: finish,
        anchors,
        reveal: () => setDim(false),
        ready: () => {
          if (done) return
          root.classList.remove('fx-intro-warm')
          window.clearTimeout(introTimer)
          introTimer = window.setTimeout(finish, 7000) // 预热不占开场的 7 秒 / warm-up doesn't eat into the 7 s
        },
      }) || null
  } catch {
    finish()
    return
  }
  // 点一下或按 Esc 跳过；这一下只用来跳过，不落到下面的按钮上。最长 7 秒兜底。
  // A tap or Esc skips; that tap is swallowed so it never lands on a button underneath. 7 s fallback.
  const skip = (e: Event) => {
    if (e.type === 'keydown' && (e as KeyboardEvent).key !== 'Escape') return
    // 还在预热：开场没露面，这一下就是冲着页面去的，不能吞；人已经在用了，开场也不再播
    // Still warming up: nothing is showing, so the tap is meant for the page. Let it through and drop the intro.
    if (e.type === 'pointerdown' && !root.classList.contains('fx-intro-warm')) {
      e.preventDefault()
      e.stopPropagation()
      const eat = (ev: Event) => {
        ev.preventDefault()
        ev.stopPropagation()
      }
      window.addEventListener('click', eat, true)
      window.setTimeout(() => window.removeEventListener('click', eat, true), 700)
    }
    finish()
  }
  introOff = () => {
    window.removeEventListener('pointerdown', skip, true)
    window.removeEventListener('keydown', skip, true)
  }
  window.addEventListener('pointerdown', skip, true)
  window.addEventListener('keydown', skip, true)
  // 预热期间页面照常能用，多给些时间；还没好就这次不播 / the page is usable while warming, so allow longer; after that, skip this time
  introTimer = window.setTimeout(finish, d.warm ? 12000 : 7000)
}

function stopAmb() {
  if (amb) amb.stop()
  amb = null
  root.classList.remove('fx-amb-on')
}
function view(): Size {
  return { w: window.innerWidth, h: window.innerHeight, dpr: dpr() }
}
// 行情图表页的图是透明底，常驻场景会从 K 线后面透出来，这一页不放。
// The chart page's plot is transparent, so the ambient scene would show through the candles: none there.
function ambAllowed(): boolean {
  return !/^\/charts(\/|$)/.test(window.location.pathname)
}
function startAmb() {
  stopAmb()
  const d = def
  if (!d || !d.ambient || !ambAllowed()) return
  root.classList.add('fx-amb-on')
  try {
    amb = runAmbient({
      key: cur as FestivalKey,
      scene: d.ambient,
      background: d.background,
      scrolls: d.scrolls,
      asset: d.asset,
      spot: d.spot,
      make: () => mkCanvas('fx-amb'),
      size: view(),
      calm: calm(),
    })
  } catch {
    stopAmb()
    doc.querySelectorAll('.fx-amb').forEach((n) => n.remove())
  }
}
function onResize() {
  if (amb) amb.resize(view())
}

function decorApi(): DecorApi {
  return {
    root,
    logo: q('[data-fx-a="logo"]'),
    brand: q('.v2-brand'),
    avatar: q('[data-fx-a="acct"]'),
    bell: q('[data-fx-a="bell"]'),
    tabs: Array.from(doc.querySelectorAll<HTMLElement>('.lg-tab')),
    header: q('header.v2-top'),
    footer: q('footer.v2-wrap'),
    main: q('main'),
    page: window.location.pathname,
    calm: calm(),
    add(host, html, cls) {
      if (!host) return null
      const s = doc.createElement('span')
      s.className = 'fx-piece ' + (cls || '')
      s.setAttribute('aria-hidden', 'true')
      s.innerHTML = html
      if (getComputedStyle(host).position === 'static') {
        const h = host as HTMLElement
        if (!raised.has(h)) raised.set(h, h.style.position)
        h.style.position = 'relative'
      }
      host.appendChild(s)
      return s
    },
  }
}
// add() 为了定位改成 relative 的宿主，收尾时还原。/ hosts add() made relative, restored on cleanup
const raised = new Map<HTMLElement, string>()
// ── 压在玻璃上的挂饰先停 / ornaments over glass hold still ──
// 挂饰（小灯闪、星星转、球晃）每动一帧，跟它叠在一起的折射玻璃（顶栏、底栏、下单条、浮钮、图表工具条）就要整块重算一次，
// 图表页上这样一闪一闪能把帧率拖到三十几。叠在玻璃上的那几件先停住（亮着、不闪），滚开了再接着动；
// 主按钮那种不折射的玻璃（data-lq-refract=0）不算，按钮上的流光照旧。
// Each frame an ornament animates, any refracting glass it overlaps (header, tab bar, order bar, FAB, chart toolbars)
// re-renders whole; on the chart page that held the page in the 30s fps. Pieces overlapping such glass pause (lit, not
// blinking) and resume once they scroll clear. Non-refracting glass (primary buttons, data-lq-refract=0) keeps its shimmer.
let stillCand: HTMLElement[] = []
let stillAt = 0
let stillRaf = 0
let stillTimer = 0
// 只算真正的小挂饰：节日脚本也会把 fxchristmas-hold、fxmidautumn-show 这类状态类挂在 <html> 上，
// <html> 当然压着玻璃——12-22 那一版就因此把整页动画（弹窗长大、开关滑动）全停住了。
// 所以 <html>、<body>、整屏的图层（面积超过半屏）、里面包着玻璃的容器，一律不算。
// Only real ornaments count. Festival scripts also put state classes (fxchristmas-hold, fxmidautumn-show) on
// <html>, which of course overlaps the glass: the 12-22 build froze every animation on the page that way.
// <html>, <body>, full-screen layers (over half the viewport) and containers holding glass never count.
const stillMarked = new Set<HTMLElement>()
function stillOk(n: Element): n is HTMLElement {
  if (!(n instanceof HTMLElement) || n === doc.documentElement || n === doc.body) return false
  if (n.querySelector('.lq')) return false
  return true
}
function stillCollect(): HTMLElement[] {
  const sel = '.fx-piece, [class*="fd-"]' + (cur ? ', [class*="fx' + cur + '-"]' : '')
  const out: HTMLElement[] = []
  doc.querySelectorAll(sel).forEach((n) => { if (out.length < 400 && stillOk(n)) out.push(n) })
  return out
}
function stillMark(el: HTMLElement, on: boolean) {
  if (on) { el.classList.add('fx-still'); stillMarked.add(el) } else { el.classList.remove('fx-still'); stillMarked.delete(el) }
}
function stillPass() {
  stillRaf = 0
  if (!cur || calm()) { stillClear(); return }
  const now = performance.now()
  if (now - stillAt > 1500) { stillAt = now; stillCand = stillCollect() }
  const vw = window.innerWidth, vh = window.innerHeight
  const glass: DOMRect[] = []
  doc.querySelectorAll<HTMLElement>('.lq:not([data-lq-refract="0"])').forEach((e) => {
    const r = e.getBoundingClientRect()
    if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh) glass.push(r)
  })
  const keep = new Set<HTMLElement>()
  for (const el of stillCand) {
    if (!el.isConnected) continue
    const r = el.getBoundingClientRect()
    if (r.width * r.height > vw * vh * 0.5) continue   // 整屏的图层不算 / a full-screen layer is not an ornament
    let over = false
    if (r.width > 0 && r.height > 0) for (const g of glass) { if (r.left < g.right && r.right > g.left && r.top < g.bottom && r.bottom > g.top) { over = true; break } }
    if (over) keep.add(el)
  }
  // 上一轮停住、这一轮不再算数的（换了类名、离开玻璃、被移走）一律放开
  // Anything held last pass that no longer qualifies (class changed, moved clear, removed) is released.
  stillMarked.forEach((el) => { if (!keep.has(el)) stillMark(el, false) })
  keep.forEach((el) => { if (!stillMarked.has(el)) stillMark(el, true) })
}
function stillClear() {
  stillMarked.forEach((el) => el.classList.remove('fx-still'))
  stillMarked.clear()
}
function stillQueue() { if (!stillRaf) stillRaf = requestAnimationFrame(stillPass) }
function stillStart() {
  stillStop()
  stillAt = 0
  window.addEventListener('scroll', stillQueue, { passive: true })
  stillTimer = window.setInterval(() => { if (!doc.hidden) stillQueue() }, 1000)
  window.setTimeout(stillQueue, 120)   // 挂饰刚摆好 / right after the ornaments are placed
}
function stillStop() {
  window.removeEventListener('scroll', stillQueue)
  window.clearInterval(stillTimer)
  stillTimer = 0
  if (stillRaf) cancelAnimationFrame(stillRaf)
  stillRaf = 0
  stillCand = []
  stillClear()
  doc.querySelectorAll('.fx-still').forEach((n) => n.classList.remove('fx-still'))
}

function clearDecor() {
  stillStop()
  if (decorStop) {
    try {
      decorStop()
    } catch {
      /* ignore */
    }
    decorStop = null
  }
  doc.querySelectorAll('.fx-piece').forEach((n) => n.remove())
  raised.forEach((v, h) => {
    h.style.position = v
  })
  raised.clear()
}
function startDecor() {
  clearDecor()
  if (!def || !def.decor) return
  try {
    decorStop = def.decor(decorApi()) || null
  } catch {
    clearDecor()
    return
  }
  stillStart()
}

export interface StartOpts {
  lang: string
  year: number
  text: FxText
  // 允许播开场（本次打开还没播过时才真的播）/ intro allowed (plays only if not yet played this load)
  intro: boolean
}

// 开一个节日（或换节日）。重复调用同一个节日只更新文字，不重来。
// Start (or switch) a festival. Calling again with the same key only refreshes the text.
export async function startFx(key: FestivalKey, o: StartOpts): Promise<void> {
  opts = o
  if (key === cur && def) return
  stopFx()
  const my = ++gen
  cur = key
  if (!calm() && ambAllowed()) prepareAmbient()
  let mod: { default: FxDef }
  try {
    mod = await LOAD[key]()
  } catch {
    return // chunk 拉不下来就不装饰 / chunk failed: no decoration
  }
  if (my !== gen) return
  def = mod.default
  root.setAttribute('data-fx', key)
  window.addEventListener('resize', onResize)
  startDecor()
  startAmb()
  if (o.intro && !introPlayed) {
    introPlayed = true
    playIntro()
  }
}

export function stopFx(): void {
  gen++
  stopIntro()
  stopAmb()
  releaseAmbient()
  clearDecor()
  window.removeEventListener('resize', onResize)
  if (dim) {
    dim.remove()
    dim = null
  }
  root.removeAttribute('data-fx')
  cur = null
  def = null
}

// 换页之后重新挂饰（新页面的面板不一样）。/ re-dress after a route change (new page, new panels)
export function refreshDecor(): void {
  if (!def) return
  if (ambAllowed() !== !!amb) startAmb()
  startDecor()
}

// 只给开发预览面板用：再播一次开场。/ dev preview only: replay the intro
export function replayIntro(): void {
  playIntro()
}

// 别人（如偏好里切换「减少动效」）改了 calm 之后，重开常驻和挂饰。
// Restart ambient and ornaments after calm changes.
export function restartQuiet(): void {
  if (!def) return
  startAmb()
  startDecor()
}

// 开发环境：控制台里 __fxReplay() 重播开场（热更新后 import 会拿到另一份模块，挂在 window 上才稳）。
// Dev only: __fxReplay() in the console replays the intro (after HMR a fresh import gets a different module copy).
if (import.meta.env.DEV) (window as unknown as { __fxReplay?: () => void }).__fxReplay = playIntro
