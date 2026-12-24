// 持仓线的画法：组件把每条线算好交给它，它只管画 / draws the lines the component has already laid out
import type { CanvasRenderingTarget2D } from 'fancy-canvas'
import type { IChartApi, IPrimitivePaneView, Logical, AutoscaleInfo, IPrimitivePaneRenderer } from 'lightweight-charts'
import type { MainSeriesApi } from '../useChartEngine'
import { UP_COLOR, DOWN_COLOR } from '../canvasColors'
import { DRAFT_COLOR, COMPACT_W, compactLabel, LABEL_H, BTN_W, placeLabel, type LabelBox } from './labels'

// ── 画法规格：组件把每条线算好交给 primitive，primitive 只管画 ──
// Paint specs: the component resolves each line, the primitive only paints.
type Glyph = 'close' | 'rev' | 'be' | 'tp' | 'sl' | 'x' | 'ok'
export interface BtnSpec { id: string; glyph: Glyph; tip: string }
export interface LineSpec {
  /** 可拖的线才有 / draggable lines only */
  key: string | null
  price: number
  color: string
  dash: number[]
  label: string
  extra: { text: string; color: string } | null
  buttons: BtnSpec[]
  /** 2.0 画法用的色调（专业版不看）/ the tone for the 2.0 look (ignored by pro) */
  tone: Tone
}
export interface BtnHit { id: string; tip: string; x: number; y: number; w: number; h: number }
export interface Readout { price: number; text: string; color: string }

export interface RenderModel {
  lines: LineSpec[]
  hovered: string | null
  hoveredBtn: string | null
  dragging: string | null
  readout: Readout | null
  align: 'left' | 'right'
  labels: 'full' | 'line'
  legendBox: () => LabelBox | null
  look: 'pro' | 'v2'
  digits: number
}

const FONT = '10px ui-monospace, SFMono-Regular, Menlo, monospace'

// ── 2.0 经典图表的画法（照样稿「行情图表」）──
// 标签是线左端一颗圆角小牌：持仓「买 0.01  +$1.19」、止损「止损  −$3.96」、止盈「止盈  +$8.12」；
// 入场实线、止损止盈虚线、挂单点线；右边价格轴上挂一颗同色的价格牌。专业版终端照 TradingView，不走这里。
// The 2.0 classic look (per the mockup): a rounded chip at the line's left end, a solid entry line,
// dashed SL / TP, dotted pending, and a matching tag on the price axis. The pro terminal keeps its own look.
type Tone = 'pos' | 'up' | 'down' | 'warn' | 'draft'
const V2_FAMILY = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans", "Microsoft YaHei", system-ui, sans-serif'
const V2_FONT = `11px ${V2_FAMILY}`
const V2_FONT_B = `600 11px ${V2_FAMILY}`
const V2_H = 22
const V2_R = 7
const V2_PAD = 8
const V2_GAP = 6
const V2_X0 = 10
const V2_BTN = 22
const V2_WARN = '#e8a13a'
export const V2_LINE: Record<Tone, string> = { pos: 'rgba(255, 255, 255, 0.5)', up: UP_COLOR, down: DOWN_COLOR, warn: V2_WARN, draft: DRAFT_COLOR }
export const V2_TEXT: Record<Tone, string> = { pos: '#ffffff', up: '#5addbb', down: '#ff907d', warn: '#f0b65e', draft: '#c3bbff' }
const V2_PLATE: Record<Tone, string> = { pos: '#1e1e24', up: '#101013', down: '#101013', warn: '#101013', draft: '#101013' }
const V2_TAG_BG: Record<Tone, string> = { pos: '#1e1e24', up: '#12382f', down: '#45211b', warn: '#44330f', draft: '#2b2460' }
const V2_TAG_FG: Record<Tone, string> = { pos: 'rgba(255, 255, 255, 0.8)', up: '#5addbb', down: '#ff907d', warn: '#f0b65e', draft: '#c3bbff' }
export const V2_DASH_LEVEL = [6, 4]
export const V2_DASH_PENDING = [2, 4]

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.min(r, h / 2, w / 2)
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.arcTo(x + w, y, x + w, y + h, rr)
  ctx.arcTo(x + w, y + h, x, y + h, rr)
  ctx.arcTo(x, y + h, x, y, rr)
  ctx.arcTo(x, y, x + w, y, rr)
  ctx.closePath()
}

// 「+$812.00」「−$396.00」：美元账户用 $，其它币种把代码写在后面 / $ for USD accounts, the code after otherwise
export function moneyV2(n: number, currency: string): string {
  const abs = Math.abs(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const sign = n > 0 ? '+' : n < 0 ? '\u2212' : ''
  return !currency || currency === 'USD' ? `${sign}$${abs}` : `${sign}${abs} ${currency}`
}

// 价格轴上的那颗牌（lightweight-charts 的 ISeriesPrimitiveAxisView）/ the price-axis tag
class V2AxisTag {
  constructor(private _y: () => number, private _text: string, private _tone: Tone) {}
  coordinate() { return this._y() }
  text() { return this._text }
  textColor() { return V2_TAG_FG[this._tone] }
  backColor() { return V2_TAG_BG[this._tone] }
  visible() { return true }
  tickVisible() { return false }
}
const FONT_BTN = 'bold 8px ui-monospace, SFMono-Regular, Menlo, monospace'

function drawGlyph(ctx: CanvasRenderingContext2D, g: Glyph, cx: number, cy: number, color: string) {
  ctx.save()
  ctx.strokeStyle = color
  ctx.fillStyle = color
  ctx.lineWidth = 1.4
  ctx.lineCap = 'round'
  ctx.beginPath()
  switch (g) {
    case 'close': case 'x':
      ctx.moveTo(cx - 3, cy - 3); ctx.lineTo(cx + 3, cy + 3)
      ctx.moveTo(cx + 3, cy - 3); ctx.lineTo(cx - 3, cy + 3)
      ctx.stroke()
      break
    case 'ok':
      ctx.moveTo(cx - 3.5, cy); ctx.lineTo(cx - 1, cy + 2.5); ctx.lineTo(cx + 3.5, cy - 2.5)
      ctx.stroke()
      break
    case 'rev':
      ctx.moveTo(cx - 2.5, cy + 4); ctx.lineTo(cx - 2.5, cy - 4)
      ctx.moveTo(cx - 5, cy - 1.5); ctx.lineTo(cx - 2.5, cy - 4); ctx.lineTo(cx, cy - 1.5)
      ctx.moveTo(cx + 2.5, cy - 4); ctx.lineTo(cx + 2.5, cy + 4)
      ctx.moveTo(cx, cy + 1.5); ctx.lineTo(cx + 2.5, cy + 4); ctx.lineTo(cx + 5, cy + 1.5)
      ctx.stroke()
      break
    default:
      ctx.font = FONT_BTN
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(g === 'be' ? 'BE' : g === 'tp' ? 'TP' : 'SL', cx, cy + 0.5)
  }
  ctx.restore()
}

export class PosPrimitive {
  private _series: MainSeriesApi | null = null
  private _ru: (() => void) | null = null
  private _get: () => RenderModel
  _pv: PosPaneView
  /** 本帧画出的按钮位置，命中判定直接读 / button rects painted this frame, read by hit-testing */
  hits: BtnHit[] = []

  constructor(get: () => RenderModel) {
    this._get = get
    this._pv = new PosPaneView(this)
  }

  attached(p: { chart: IChartApi; series: MainSeriesApi; requestUpdate: () => void }) {
    this._series = p.series
    this._ru = p.requestUpdate
  }

  detached() {
    this._series = null
    this._ru = null
  }

  paneViews(): readonly IPrimitivePaneView[] { return [this._pv] }
  private _axis: V2AxisTag[] = []
  priceAxisViews(): readonly V2AxisTag[] { return this._axis }
  // 渲染器每帧直接读实时状态；这里只按 2.0 画法重建价格轴上的牌（专业版不挂）。
  // The renderer reads live state; this only rebuilds the 2.0 price-axis tags (none in pro).
  updateAllViews() {
    const m = this._get()
    const series = this._series
    if (m.look !== 'v2' || !series) { this._axis = []; return }
    this._axis = m.lines.map((l) => new V2AxisTag(
      () => (series.priceToCoordinate(l.price) as number | null) ?? -1000, l.price.toFixed(m.digits), l.tone,
    ))
  }
  // 不参与价格轴自动缩放：远处的止损会把价格范围撑大、把 K 线压扁。
  // Opt out of autoscale: a far-away SL would stretch the range and squash the candles.
  autoscaleInfo(_s: Logical, _e: Logical): AutoscaleInfo | null { return null }
  requestUpdate() { this._ru?.() }

  _render(ctx: CanvasRenderingContext2D, w: number, h: number) {
    const series = this._series
    if (!series) return
    const m = this._get()
    const hits: BtnHit[] = []
    const taken: LabelBox[] = []
    const legend = m.legendBox()
    if (legend) taken.push(legend)
    for (const spec of m.lines) {
      const k = spec.key
      if (m.look === 'v2') {
        this._lineV2(ctx, w, h, series, spec, k != null && m.hovered === k, k != null && m.dragging === k, m.hoveredBtn, taken, hits, m.labels)
        continue
      }
      this._line(ctx, w, h, series, spec, k != null && m.hovered === k, k != null && m.dragging === k, m.hoveredBtn, taken, m.align, hits, m.labels)
    }
    if (m.readout) this._readout(ctx, w, h, series, m.readout)
    this.hits = hits
  }

  private _line(
    ctx: CanvasRenderingContext2D, w: number, h: number, series: MainSeriesApi, spec: LineSpec,
    hovered: boolean, dragging: boolean, hoveredBtn: string | null, taken: LabelBox[], align: 'left' | 'right', hits: BtnHit[], labels: 'full' | 'line' = 'full',
  ) {
    const y = series.priceToCoordinate(spec.price) as number | null
    if (y == null) return
    // 可见区间之外整条不画：线会被裁掉，标签牌却会卡在顶 / 底边上留半截碎片。
    // Outside the visible range: skip entirely, or a half-cut label plate sticks to the edge.
    if (y < 0 || y > h) return
    const active = hovered || dragging
    ctx.save()
    ctx.strokeStyle = spec.color
    ctx.globalAlpha = active ? 1 : 0.85
    ctx.lineWidth = active ? 2 : 1
    ctx.setLineDash(spec.dash)
    ctx.beginPath()
    ctx.moveTo(0, y)
    ctx.lineTo(w, y)
    ctx.stroke()
    ctx.setLineDash([])
    // 「只显示横线」：不画标签牌和按钮 / line-only mode: no label plate, no buttons
    if (labels === 'line') { ctx.restore(); return }

    ctx.font = FONT
    ctx.textBaseline = 'middle'
    const label = w < COMPACT_W ? compactLabel(spec.label) : spec.label
    const tw = ctx.measureText(label).width
    const ew = spec.extra ? ctx.measureText(spec.extra.text).width : 0
    const textW = 5 + tw + (spec.extra ? 8 + ew : 0) + 5
    const bh = LABEL_H, bw = textW + spec.buttons.length * BTN_W
    const at = placeLabel(taken, y - bh / 2, y + bh / 2, w, bw, align)
    const bx = at.x
    const ly = y + at.dy
    const top = ly - bh / 2
    taken.push({ x: bx, w: bw, top, bottom: top + bh })
    ctx.globalAlpha = 1
    ctx.fillStyle = 'rgba(9, 9, 11, 0.86)'
    ctx.fillRect(bx, top, bw, bh)
    ctx.fillStyle = spec.color
    ctx.fillText(label, bx + 5, ly + 0.5)
    if (spec.extra) {
      ctx.fillStyle = spec.extra.color
      ctx.fillText(spec.extra.text, bx + 5 + tw + 8, ly + 0.5)
    }
    spec.buttons.forEach((b, i) => {
      const x0 = bx + textW + i * BTN_W
      if (hoveredBtn === b.id) {
        ctx.fillStyle = spec.color
        ctx.globalAlpha = 0.22
        ctx.fillRect(x0, top, BTN_W, bh)
        ctx.globalAlpha = 1
      }
      ctx.strokeStyle = spec.color
      ctx.globalAlpha = 0.35
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(x0 + 0.5, top + 2)
      ctx.lineTo(x0 + 0.5, top + bh - 2)
      ctx.stroke()
      ctx.globalAlpha = 1
      drawGlyph(ctx, b.glyph, x0 + BTN_W / 2 + 0.5, ly, b.glyph === 'close' || b.glyph === 'x' ? '#e4e4e7' : spec.color)
      hits.push({ id: b.id, tip: b.tip, x: x0, y: top, w: BTN_W, h: bh })
    })
    ctx.strokeStyle = spec.color
    ctx.lineWidth = 1
    ctx.globalAlpha = active ? 1 : 0.6
    ctx.strokeRect(bx + 0.5, top + 0.5, bw - 1, bh - 1)
    // 错开叠放的标签用一小段竖线连回自己的线 / a stacked plate gets a short tie back to its line
    if (at.dy !== 0) {
      const tx = bx + bw - 6
      ctx.beginPath()
      ctx.moveTo(tx + 0.5, y)
      ctx.lineTo(tx + 0.5, at.dy > 0 ? top : top + bh)
      ctx.stroke()
    }

    // 抓手：可拖的线悬停 / 拖动时画在标签对侧，提示「这条能拖」
    // Grip on the side opposite the label while a draggable line is hovered / dragged.
    if (spec.key && active) {
      const gx = align === 'right' ? 10 : w - 16
      ctx.globalAlpha = 1
      ctx.fillStyle = spec.color
      for (let i = 0; i < 3; i++) ctx.fillRect(gx + i * 4, y - 4, 2, 8)
    }
    ctx.restore()
  }

  // 2.0 画法：线 + 左端圆角小牌（按钮跟在牌子里）/ the 2.0 look: line + a rounded chip at the left, buttons inside it
  private _lineV2(
    ctx: CanvasRenderingContext2D, w: number, h: number, series: MainSeriesApi, spec: LineSpec,
    hovered: boolean, dragging: boolean, hoveredBtn: string | null, taken: LabelBox[], hits: BtnHit[], labels: 'full' | 'line',
  ) {
    const y = series.priceToCoordinate(spec.price) as number | null
    if (y == null || y < 0 || y > h) return
    const active = hovered || dragging
    const tone = spec.tone
    const ink = V2_TEXT[tone]
    ctx.save()
    ctx.strokeStyle = spec.color
    ctx.globalAlpha = active ? 1 : 0.9
    ctx.lineWidth = tone === 'pos' || active ? 1.5 : 1
    ctx.setLineDash(spec.dash)
    ctx.beginPath()
    ctx.moveTo(0, y)
    ctx.lineTo(w, y)
    ctx.stroke()
    ctx.setLineDash([])
    if (labels === 'line') { ctx.restore(); return }

    ctx.textBaseline = 'middle'
    ctx.font = V2_FONT_B
    const tw = ctx.measureText(spec.label).width
    ctx.font = V2_FONT
    const ew = spec.extra ? ctx.measureText(spec.extra.text).width : 0
    const textW = V2_PAD + tw + (spec.extra ? V2_GAP + ew : 0) + V2_PAD
    const bh = V2_H, bw = textW + spec.buttons.length * V2_BTN
    const at = placeLabel(taken, y - bh / 2, y + bh / 2, w, bw, 'left', V2_X0, true)
    const bx = at.x
    const ly = y + at.dy
    const top = ly - bh / 2
    taken.push({ x: bx, w: bw, top, bottom: top + bh })
    ctx.globalAlpha = 1
    roundRectPath(ctx, bx, top, bw, bh, V2_R)
    ctx.fillStyle = V2_PLATE[tone]
    ctx.fill()
    if (active) {
      ctx.strokeStyle = spec.color
      ctx.lineWidth = 1
      roundRectPath(ctx, bx + 0.5, top + 0.5, bw - 1, bh - 1, V2_R)
      ctx.stroke()
    }
    ctx.font = V2_FONT_B
    ctx.fillStyle = ink
    ctx.fillText(spec.label, bx + V2_PAD, ly + 0.5)
    if (spec.extra) {
      ctx.font = V2_FONT
      ctx.fillStyle = spec.extra.color
      ctx.fillText(spec.extra.text, bx + V2_PAD + tw + V2_GAP, ly + 0.5)
    }
    spec.buttons.forEach((b, i) => {
      const x0 = bx + textW + i * V2_BTN
      if (hoveredBtn === b.id) {
        ctx.save()
        ctx.beginPath()
        ctx.rect(x0, top, V2_BTN, bh)
        ctx.clip()
        roundRectPath(ctx, bx, top, bw, bh, V2_R)
        ctx.fillStyle = ink
        ctx.globalAlpha = 0.16
        ctx.fill()
        ctx.restore()
      }
      ctx.strokeStyle = ink
      ctx.globalAlpha = 0.18
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(x0 + 0.5, top + 5)
      ctx.lineTo(x0 + 0.5, top + bh - 5)
      ctx.stroke()
      ctx.globalAlpha = 1
      drawGlyph(ctx, b.glyph, x0 + V2_BTN / 2 + 0.5, ly, b.glyph === 'close' || b.glyph === 'x' ? 'rgba(255, 255, 255, 0.72)' : ink)
      hits.push({ id: b.id, tip: b.tip, x: x0, y: top, w: V2_BTN, h: bh })
    })
    if (at.dy !== 0) {
      ctx.strokeStyle = spec.color
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(bx + 12.5, y)
      ctx.lineTo(bx + 12.5, at.dy > 0 ? top : top + bh)
      ctx.stroke()
    }
    if (spec.key && active) {
      ctx.fillStyle = spec.color
      for (let i = 0; i < 3; i++) ctx.fillRect(w - 16 + i * 4, y - 4, 2, 8)
    }
    ctx.restore()
  }

  // 拖动读数：画在线上方居中，顶到边上就翻到下方。/ Drag readout above the line, flipped below near the top.
  private _readout(ctx: CanvasRenderingContext2D, w: number, h: number, series: MainSeriesApi, r: Readout) {
    const y = series.priceToCoordinate(r.price) as number | null
    if (y == null || y < 0 || y > h) return
    ctx.save()
    ctx.font = 'bold 11px ui-monospace, SFMono-Regular, Menlo, monospace'
    ctx.textBaseline = 'middle'
    const tw = ctx.measureText(r.text).width
    const bw = tw + 14, bh = 20
    const bx = Math.max(6, Math.min(w / 2 - bw / 2, w - bw - 6))
    const by = y - bh - 8 < 4 ? y + 8 : y - bh - 8
    ctx.fillStyle = 'rgba(9, 9, 11, 0.92)'
    ctx.fillRect(bx, by, bw, bh)
    ctx.strokeStyle = r.color
    ctx.lineWidth = 1
    ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1)
    ctx.fillStyle = r.color
    ctx.fillText(r.text, bx + 7, by + bh / 2 + 0.5)
    ctx.restore()
  }
}

class PosPaneView implements IPrimitivePaneView {
  _renderer: PosRenderer
  constructor(prim: PosPrimitive) { this._renderer = new PosRenderer(prim) }
  renderer(): IPrimitivePaneRenderer | null { return this._renderer }
}

class PosRenderer implements IPrimitivePaneRenderer {
  private _prim: PosPrimitive
  constructor(prim: PosPrimitive) { this._prim = prim }
  draw(target: CanvasRenderingTarget2D): void {
    target.useMediaCoordinateSpace((scope) => {
      this._prim._render(scope.context, scope.mediaSize.width, scope.mediaSize.height)
    })
  }
}
