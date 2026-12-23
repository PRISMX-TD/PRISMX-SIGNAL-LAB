// liquid.js 的类型 / types for the ported liquid-glass engine
export interface LqLensOpts {
  /** 哪些子元素算一项（默认 'a,button'）/ which children are items */
  items?: string
  /** 跟着鼓、被带偏的那条栏（默认轨道自己）/ the bar that swells and drifts (defaults to the track) */
  bar?: Element | null
  growX?: number
  growY?: number
  barGrow?: number
  /** false：整条栏不跟着有反应 / false: the bar does not react */
  react?: boolean
  /** 停在非当前项上多久再弹回（毫秒）/ how long the lens waits on a non-current item before returning (ms) */
  dwell?: number
  inset?: number
  variant?: string
  enabled?: () => boolean
  [k: string]: unknown
}
export interface LqLens {
  sync(animate?: boolean): void
  go(item: Element): void
  thumb: HTMLElement
  track: HTMLElement
}
export interface LqToggleOpts { onChange?: (v: boolean) => void }
export interface LqToggle {
  on: boolean
  el: HTMLElement
  o: LqToggleOpts
  set(v: boolean, user?: boolean): void
  paint(): void
}
export interface LqSliderOpts {
  min?: number
  max?: number
  step?: number
  value?: number
  text?: (v: number) => string
  onInput?: (v: number) => void
}
export interface LqSlider {
  min: number
  max: number
  step: number
  value: number
  el: HTMLElement
  o: LqSliderOpts
  set(v: number, user?: boolean): void
  paint(): void
}
export interface LqConfirmOpts {
  /** 轨道上的字 / the track label */
  text?: string
  /** 钮里的图标 HTML（带 .go / .ok 两个，成交后换成 .ok）/ knob icon HTML (.go and .ok, swapped when done) */
  icon?: string
  onConfirm?: () => void
}
export interface LqConfirm {
  done: boolean
  el: HTMLElement
  knob: HTMLElement
  finish(): void
  paint(): void
}
type Val<T, A = number> = T | ((arg: A) => T)
export type LqPopAnchor = 'tl' | 'tr' | 'bc' | 'br' | 'r' | 'bl' | 'be' | 'al' | 'ae' | 'center' | 'bottom'
export interface LqPopLook {
  blur: number; dim: number; tint: [number, number, number, number]
  /** 起点专用：上半截反光有多亮；影子 [往下, 多散, r, g, b, a]；贴身那圈影子的透明度；边缘高光的透明度
   *  start only: top sheen; shadow [y, blur, r, g, b, a]; the tight shadow's alpha; the rim light's opacity */
  sheen?: number; shade?: number[]; edge?: number; spec?: number
}
export interface LqPopOpts {
  /** 触发它的元素（变形的起点）/ the element it grows from */
  trigger: Val<HTMLElement | null | undefined, void>
  /** 打开时往面板里画内容 / fill the panel when opening */
  render?: (inner: HTMLElement, pop: LqPop) => void
  /** 面板刚长出来时里面那份拷贝；false 不要 / the ghost copy shown while growing; false for none */
  ghost?: false | ((trigger: HTMLElement) => string)
  /** 「已展开」标在谁身上 / which element gets aria-expanded */
  mark?: (trigger: HTMLElement) => HTMLElement | null
  width?: Val<number>
  margin?: Val<number>
  radius?: Val<number, void>
  anchor?: Val<LqPopAnchor>
  /** 触发它的按钮留在原地（下拉菜单）/ keep the trigger visible (dropdowns) */
  keep?: Val<boolean, void>
  /** 打开后聚焦的选择器 / selector to focus on open */
  focus?: Val<string | null | undefined, void>
  modal?: boolean
  /** 手机上按住顶部往下拖可关 / drag-down to dismiss on phones */
  dismiss?: Val<boolean, void>
  /** 返回 false 拦住关闭 / return false to block closing */
  guard?: (pop: LqPop) => boolean
  onOpen?: (pop: LqPop) => void
  onClose?: (pop: LqPop) => void
  cls?: string
  ghostCls?: string
  role?: string
  label?: string
  variant?: string
  /** 单个面板改玻璃参数（写成 data-lq-*）/ per-panel glass overrides, written as data-lq-* */
  lq?: Partial<Record<'bezel' | 'depth' | 'mag' | 'disp' | 'curve' | 'pad', number>>
  from?: LqPopLook
  to?: LqPopLook
}
export interface LqPop {
  /** 0 关着，1 正在开 / 开着，2 正在关 / 0 closed, 1 opening or open, 2 closing */
  state: 0 | 1 | 2
  panel: HTMLElement
  inner: HTMLElement
  ghost: HTMLElement
  trig: HTMLElement | null
  o: LqPopOpts
  open(): void
  close(): void
  toggle(): void
  /** 内容变高变矮后重新量尺寸 / re-measure after the content changed size */
  refit(): void
}
export interface LqApi {
  refract: boolean
  calm: boolean
  strength: number
  mount(scope?: ParentNode): void
  apply(el: Element, variant?: string): unknown
  auto(sel: string, variant: string, attrs?: Record<string, string>): void
  autoLens(sel: string, o?: LqLensOpts | ((el: Element) => LqLensOpts)): void
  lens(track: Element | null, o?: LqLensOpts): LqLens | null
  toggle(el: Element | null, o?: LqToggleOpts): LqToggle | null
  slider(el: Element | null, o?: LqSliderOpts): LqSlider | null
  confirm(el: Element | null, o?: LqConfirmOpts): LqConfirm | null
  pop(o: LqPopOpts): LqPop
  /** 第一次打开之前在看不见的地方画一遍，返回「马上停」/ draw a panel once out of sight before its first opening; returns a stop function */
  rehearse(pop: LqPop, html: string, done: (ok: boolean) => void): () => void
  /** 状态栏、底部横条此刻占掉的高度 / heights taken by the status bar and the home indicator right now */
  safe(): { t: number; b: number }
  closeAll(except?: LqPop): void
  /** 接下来 ms 毫秒算「弹窗正在动」，节日常驻动画先停 / treat the next ms as a popup animating: festival ambient holds still */
  hold(ms?: number): void
  /** 有弹窗正在长大或收回 / a popup is growing or shrinking right now */
  busy(): boolean
  mark(sel: string, attrs: Record<string, string>): void
  watch(): void
  refresh(): void
  prune(): void
  state(el: Element): unknown
}
declare const LQ: LqApi
export default LQ
