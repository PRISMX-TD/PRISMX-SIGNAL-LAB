// 持仓线：配色、标签摆放、线的编号 / position lines: colours, label placement, line keys
import type { Position, PendingOrder } from '../../../api/types'

// 触摸屏放宽命中容差（手指没有像素级精度）/ looser hit tolerance on touch screens
export const isTouchDevice = typeof window !== 'undefined'
  && (window.matchMedia?.('(pointer: coarse)').matches ?? false)
export const TOL = isTouchDevice ? 14 : 6
// 按钮的命中外扩：手指按不准，鼠标也给 2px 余量 / button hit padding
export const BTN_PAD = isTouchDevice ? 6 : 2

// 起拖阈值：按下后竖向走出这么远才算拖。没有它，单击一下线、或平移时从线附近起手，
// 松手价已经偏了几个像素，就会弹出一个用户没选过价的改单确认。
// Drag threshold: without it a click on a line, or a pan starting near one, ends a few
// pixels off and pops a modify confirm with a price nobody chose.
export const DRAG_SLOP_MOUSE = 4
export const DRAG_SLOP_TOUCH = 8

// 触摸、以及粗指针设备上的笔，都没有「悬停」，改走「点一下选中」。
// Touch, and a pen on a coarse-pointer device, have no hover; they use tap-to-select.
export const isTouchLike = (pointerType: string) => pointerType === 'touch' || (pointerType === 'pen' && isTouchDevice)

// 入场线青色是这一层独有的；涨跌色来自 canvasColors（tokens.css 的 --up-canvas / --down-canvas）。
// The cyan entry colour is local to this layer; up/down come from canvasColors.
export const ENTRY_COLOR = '#22d3ee'
// 挂单：触发价琥珀色，止损止盈保持红 / 绿色相但调浅——「浅一档 + 点线」就是「还没生效」。
// Pending: amber trigger, lighter tints of red / green for SL / TP.
export const PENDING_COLOR = '#f5a524'
export const PENDING_DOWN_COLOR = '#ff9db0'
export const PENDING_UP_COLOR = '#8fe3b4'
// 投影单：品牌紫，和真单一眼分开 / projected order: brand violet, unmistakable against real ones
export const DRAFT_COLOR = '#a78bfa'

// 持仓长虚线、挂单点线、投影单短虚线：颜色之外再给一个形状上的差别（色觉障碍、压缩过的截图）。
// Positions dash, pending dot, drafts short-dash: a non-colour channel as well.
export const DASH_ENTRY = [2, 3]
export const DASH_LEVEL = [6, 4]
export const DASH_PENDING = [2, 4]
export const DASH_DRAFT = [4, 3]

// 已被占用的矩形：本帧已画出的标签，以及主图指标图例（真实上下边界，图例会换行）。
// An occupied rect: labels drawn this frame, plus the main indicator legend (real bounds).
export interface LabelBox { x: number; w: number; top: number; bottom: number }

export function measureLegendBox(host: HTMLElement, el: HTMLElement): LabelBox | null {
  const hr = host.getBoundingClientRect()
  const r = el.getBoundingClientRect()
  if (r.width === 0 || r.height === 0) return null
  return { x: r.left - hr.left - 4, w: r.width + 8, top: r.top - hr.top - 4, bottom: r.bottom - hr.top + 4 }
}

export const LABEL_H = 16
const LABEL_X0 = 6
export const BTN_W = 17
// 靠左时右边留给价格轴的最新价气泡；靠右时离右边缘留一点空。
// Left-aligned labels keep clear of the last-price bubble; right-aligned ones keep a margin.
const LABEL_RIGHT_GUARD = 70
const LABEL_RIGHT_MARGIN = 10

/**
 * 给标签找一个不与本帧已画标签重叠的横向位置：靠左时从最左往右跳，靠右时从最右往左跳，
 * 实在放不下就原地压着画（叠一下总好过推到价格轴上或推出画布）。
 * Find a horizontal slot that does not overlap the labels already drawn: hop right from
 * the left edge, or left from the right edge; with no room, fall back to the first slot.
 */
export function placeLabel(taken: LabelBox[], top: number, bottom: number, w: number, bw: number, align: 'left' | 'right', x0 = LABEL_X0, stack = false): { x: number; dy: number } {
  const first = align === 'left' ? x0 : Math.max(x0, w - LABEL_RIGHT_MARGIN - bw)
  const hitAt = (x: number, dy = 0) => taken.find((b) => top + dy < b.bottom && bottom + dy > b.top && x < b.x + b.w && x + bw > b.x)
  if (!hitAt(first)) return { x: first, dy: 0 }
  // 靠右：撞了就在右边上下错开叠放（交替往下 / 往上），不往左挤进 K 线。
  // Right-aligned: on a collision stack the plate below / above at the right edge instead of
  // pushing it left over the candles.
  // 2.0 画法（stack）靠左也一样上下错开：几笔价位挨着的持仓，牌子一颗颗排开，不往右挤进 K 线。
  // The 2.0 look (stack) stacks vertically on the left too, so close-together positions list down instead of across.
  if (align === 'right' || stack) {
    const step = bottom - top + 2
    for (let i = 1; i <= 6; i++) {
      for (const dy of [step * i, -step * i]) if (!hitAt(first, dy)) return { x: first, dy }
    }
    return { x: first, dy: 0 }
  }
  let x = first
  for (let i = 0; i < 8; i++) {
    const hit = hitAt(x)
    if (!hit) return { x, dy: 0 }
    const next = hit.x + hit.w + 4
    if (next + bw > w - LABEL_RIGHT_GUARD) break
    x = next
  }
  // 这一侧跳不开（窄屏常见）：试试另一头，还不行才压着画。
  const far = Math.max(LABEL_X0, w - LABEL_RIGHT_GUARD - bw)
  return { x: hitAt(far) ? first : far, dy: 0 }
}

// 窄图（手机竖屏）上标签去掉价格部分，线本身就在那个价位上；省下的宽度让几条挨着的线不叠在一起。
// On narrow panes (phones) labels drop the price: the line sits at it anyway, and the saved
// width keeps neighbouring labels apart.
export const COMPACT_W = 560
export const compactLabel = (s: string) => s.replace(/ @ \S+$/, '').replace(/^(SL|TP) \S+$/, '$1')

// 改单指令已发出、桥接还没报回新值的这段时间里先按拖到的值显示，免得线弹回旧价位像没生效。
// While a modify is in flight keep showing the dragged value so the line does not snap back.
export const OVERRIDE_TTL_MS = 60_000

// 'price' 只属于挂单与投影单（触发价）；持仓的入场价是既成事实，改不了。
// 'price' belongs to pending orders and drafts only; a position's entry already happened.
export type LineKind = 'sl' | 'tp' | 'price'
// 键里带上类别：持仓票号与挂单票号来自 MT5 不同的编号空间，可能撞号。投影单票号恒为 0。
// The key carries the family: position and order tickets can collide. Drafts use ticket 0.
export type LineScope = 'pos' | 'ord' | 'draft'

export interface LineHit { key: string; scope: LineScope; ticket: number; kind: LineKind; dist: number; price: number }

export interface Marker { ticket: number; pos: Position; entry: number; sl: number | null; tp: number | null }
export interface PendingMarker { ticket: number; label: string; order: PendingOrder; price: number; sl: number | null; tp: number | null }

export const keyOf = (scope: LineScope, ticket: number, kind: LineKind) => `${scope}:${ticket}:${kind}`
export function parseKey(key: string): { scope: LineScope; ticket: number; kind: LineKind } {
  const [scope, ticket, kind] = key.split(':')
  return { scope: scope as LineScope, ticket: Number(ticket), kind: kind as LineKind }
}
