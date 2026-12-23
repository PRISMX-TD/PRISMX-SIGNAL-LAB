// PVP-R 的画法。原脚本 behind_chart = true：横条、方框、线、标签都画在 K 线下面；表格画在最上面。
// 横坐标是 K 线中心（同 Pine 的 box / line），图表左边没加载的那段用负下标外推。
// Painting PVP-R. The script has behind_chart = true: bars, boxes, lines and labels sit under the candles; the table on top.
// X positions are bar centres (as Pine's box / line); the stretch left of the loaded chart uses negative indices.
import type { LineDash } from './types'
import type { PvpScene, PvpTableRow } from './pvpView'

type Ctx = CanvasRenderingContext2D
const FAMILY = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif'
const DASHES: Record<LineDash, number[]> = { solid: [], dashed: [6, 4], dotted: [1.5, 3] }

export function paintPvp(ctx: Ctx, s: PvpScene, width: number, height: number, X: (i: number) => number | null, Y: (p: number) => number | null) {
  const c = s.color ?? {}
  // 半透明的相邻横条对齐到物理像素，接缝处不重叠也不留缝 / translucent neighbours snap to device pixels: no overlap, no gap at the seams
  const k = ctx.getTransform().d || 1
  const snap = (v: number) => Math.round(v * k) / k

  for (const b of s.bars) {
    const col = b.up ? c.up : c.dn
    if (!col || b.tr >= 100) continue
    const x1 = X(b.i1)
    const x2 = X(b.i2)
    if (x1 == null || x2 == null || x2 < 0 || x1 > width) continue
    const ya = Y(b.a)
    const yb = Y(b.b)
    if (ya == null || yb == null) continue
    const t = snap(Math.min(ya, yb))
    const h = snap(Math.max(ya, yb)) - t
    if (h <= 0 || t > height || t + h < 0) continue
    ctx.globalAlpha = (100 - b.tr) / 100
    ctx.fillStyle = col
    const l = snap(Math.max(-2, x1))
    ctx.fillRect(l, t, Math.max(1 / k, snap(Math.min(width + 2, x2)) - l), h)
  }
  ctx.globalAlpha = 1

  for (const b of s.boxes) {
    const x1 = X(b.i1)
    const x2 = X(b.i2)
    const ya = Y(b.top)
    const yb = Y(b.bottom)
    if (x1 == null || x2 == null || ya == null || yb == null || x2 < 0 || x1 > width) continue
    const t = Math.min(ya, yb)
    const h = Math.abs(yb - ya)
    if (c.box) { ctx.fillStyle = c.box; ctx.fillRect(x1, t, x2 - x1, h) }
    if (s.boxBorder > 0 && c.boxBorder) { ctx.strokeStyle = c.boxBorder; ctx.lineWidth = s.boxBorder; ctx.strokeRect(x1, t, x2 - x1, h) }
    if (b.text && c.boxText) {
      ctx.font = `11px ${FAMILY}`
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      ctx.fillStyle = c.boxText
      ctx.fillText(b.text, x1 + 4, t + 4)
    }
  }

  const ln = s.line ?? {}
  for (const g of s.lines) {
    const col = g.up == null ? c.line : g.up ? c.up : c.dn
    if (!col) continue
    ctx.strokeStyle = col
    ctx.lineWidth = ln.line?.width ?? 1
    ctx.lineJoin = 'round'
    ctx.setLineDash([])
    ctx.beginPath()
    let started = false
    for (const [i, p] of g.pts) {
      const x = X(i)
      const y = Y(p)
      if (x == null || y == null) continue
      if (started) ctx.lineTo(x, y)
      else { ctx.moveTo(x, y); started = true }
    }
    ctx.stroke()
  }

  for (const g of s.levels) {
    const col = c[g.k]
    if (!col) continue
    const x1 = X(g.i1)
    const x2 = X(g.i2)
    const y = Y(g.p)
    if (x1 == null || x2 == null || y == null || x2 < 0 || x1 > width || y < -4 || y > height + 4) continue
    const w = ln[g.k]?.width ?? 1
    const dash = DASHES[ln[g.k]?.dash ?? 'solid'].map((v) => v * Math.max(1, w * 0.75))
    const l = Math.max(-20, x1)
    ctx.strokeStyle = col
    ctx.lineWidth = w
    ctx.setLineDash(dash)
    // 左端裁到屏幕边时虚线的相位跟着走，拖动图表不会「爬」/ keep the dash phase when the left end is clipped, so panning doesn't make dashes crawl
    ctx.lineDashOffset = dash.length ? l - x1 : 0
    const yy = w % 2 === 1 ? Math.round(y) + 0.5 : Math.round(y)
    ctx.beginPath()
    ctx.moveTo(l, yy)
    ctx.lineTo(Math.min(width + 20, Math.max(x2, x1 + 1)), yy)
    ctx.stroke()
  }
  ctx.setLineDash([])
  ctx.lineDashOffset = 0

  // 标签：右下角（VAL 是右上角）对着线的右端，没有底色 / labels: lower right corner (upper right for VAL) at the line's right end, no background
  ctx.font = `${s.tagSize}px ${FAMILY}`
  ctx.textAlign = 'right'
  for (const g of s.tags) {
    const col = c[g.k]
    const x = X(g.i)
    const y = Y(g.p)
    if (!col || x == null || y == null || x < 0 || x - 160 > width) continue
    ctx.fillStyle = col
    ctx.textBaseline = g.below ? 'top' : 'bottom'
    ctx.fillText(g.text, x - 4, g.below ? y + 4 : y - 3)
  }
}

const TONE = { up: '#26a69a', down: '#ef5350' }
export interface PvpTableBlock { rows: PvpTableRow[]; x: number; y: number; w1: number; w2: number }
// 表格怎么摆：平常一竖条（原脚本的样子）。窗格又矮又宽时（手机横屏、上下分屏）一竖条会从顶盖到底、把最新的 K 线全遮住，
// 改成日、周、月三块并排，内容不变，只占上面一小条；左边留 230 给卖买钮和图例，摆不下就还是一竖条。坐标从表格左上角算。
// How the table is laid out: one column as in the script. On a short, wide pane (a phone in landscape, a stacked split) that
// column runs from top to bottom over the newest candles, so day, week and month sit side by side instead: same content, a
// short strip. 230px stay free for the sell / buy buttons and the legend; if it does not fit, one column again.
export function pvpTableLayout(rows: PvpTableRow[], w1: number, w2: number, rowH: number, width: number, height: number): { w: number; h: number; blocks: PvpTableBlock[] } {
  const one = { w: w1 + w2, h: rows.length * rowH, blocks: [{ rows, x: 0, y: 0, w1, w2 }] }
  const groups: PvpTableRow[][] = []
  for (const r of rows.slice(1)) { if (r.v == null) groups.push([r]); else groups[groups.length - 1]?.push(r) }
  const w = groups.length * (w1 + w2)
  if (groups.length < 2 || one.h < height * 0.62 || w + 10 > width - 230) return one
  const half = Math.round(w / 2)
  return {
    w,
    h: (1 + Math.max(...groups.map((g) => g.length))) * rowH,
    blocks: [{ rows: rows.slice(0, 1), x: 0, y: 0, w1: half, w2: w - half }, ...groups.map((g, i) => ({ rows: g, x: i * (w1 + w2), y: rowH, w1, w2 }))],
  }
}

// 表格：两列、带格线、标题金色（原脚本的颜色）。窄屏自动缩小，窗格放不下时再缩
// The table: two columns with cell borders and gold titles (the script's colours). Smaller on narrow panes, and again when the pane is too short
export function paintPvpTable(ctx: Ctx, tb: NonNullable<PvpScene['table']>, width: number, height: number, topAt: number) {
  const n = tb.rows.length
  if (n === 0) return
  const top = tb.pos.startsWith('t') ? topAt : 10
  const room = height - top - 10
  const padX = width < 520 ? 5 : 8
  const lay = (fs: number, rowH: number) => {
    ctx.font = `${fs}px ${FAMILY}`
    let w1 = 0
    let w2 = 0
    for (const r of tb.rows) {
      if (r.v == null) continue
      w1 = Math.max(w1, ctx.measureText(r.k).width)
      w2 = Math.max(w2, ctx.measureText(r.v).width)
    }
    return { rowH, ...pvpTableLayout(tb.rows, Math.ceil(w1 + padX * 2), Math.ceil(w2 + padX * 2), rowH, width, height) }
  }
  const fs = width < 520 ? Math.max(8, tb.size - 2) : tb.size
  let box = lay(fs, fs + (width < 520 ? 5 : 7))
  if (box.h > room) { const f = Math.max(7, Math.min(fs, Math.floor(room / n) - 3)); box = lay(f, f + 3) }
  const { w, h, blocks, rowH } = box
  const v = tb.pos[0]
  const a = tb.pos[1]
  const x = Math.round(a === 'l' ? 10 : a === 'c' ? (width - w) / 2 : width - w - 10)
  const y = Math.round(v === 't' ? top : v === 'm' ? (height - h) / 2 : height - h - 10)
  for (const b of blocks) paintTableBlock(ctx, b, x + b.x, y + b.y, rowH)
}

function paintTableBlock(ctx: Ctx, { rows, w1, w2 }: PvpTableBlock, x: number, y: number, rowH: number) {
  const n = rows.length
  const w = w1 + w2
  const h = n * rowH
  ctx.fillStyle = '#232323'
  ctx.fillRect(x, y, w, h)
  ctx.strokeStyle = '#606060'
  ctx.lineWidth = 1
  ctx.setLineDash([])
  ctx.beginPath()
  for (let i = 0; i <= n; i++) { const yy = y + i * rowH + 0.5; ctx.moveTo(x, yy); ctx.lineTo(x + w + 1, yy) }
  for (const xx of [x + 0.5, x + w + 0.5]) { ctx.moveTo(xx, y); ctx.lineTo(xx, y + h + 1) }
  rows.forEach((r, i) => { if (r.v != null) { ctx.moveTo(x + w1 + 0.5, y + i * rowH); ctx.lineTo(x + w1 + 0.5, y + (i + 1) * rowH) } })
  ctx.stroke()
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  rows.forEach((r, i) => {
    const yy = y + i * rowH + rowH / 2 + 1
    ctx.fillStyle = r.head ? '#ffc107' : '#ffffff'
    ctx.fillText(r.k, r.v == null ? x + w / 2 : x + w1 / 2, yy)
    if (r.v == null) return
    if (!r.head) ctx.fillStyle = r.tone ? TONE[r.tone] : '#ffffff'
    ctx.fillText(r.v, x + w1 + w2 / 2, yy)
  })
}
