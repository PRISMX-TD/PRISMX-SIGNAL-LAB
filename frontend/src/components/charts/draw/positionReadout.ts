// 多头 / 空头仓位选中后的三块读数。价格轴上已经有入场、目标、止损三个价，这里只写轴上没有的：
// 目标、止损各写金额和点数，入场线上写盈亏比和手数。小标签放在色块里面靠右，不往外伸，
// 免得压住图表顶上的工具栏、底下的收藏栏和左边的 K 线。色块太薄就上下挪出去，太窄就整组挪到旁边。
// The three readouts of a selected long / short position. The price axis already shows the entry, target
// and stop prices, so these say only what it doesn't: money and pips at the target and stop, R:R and lots
// on the entry line. Small chips sit inside the zones on the right, clear of the toolbar above, the
// favourites bar below and the candles on the left. A thin zone pushes its chip above / below; a narrow
// position puts all three beside it.
import { DOWN, UP, handleROf, withAlpha, type DrawEnv } from './paint'

export const CHIP_H = 18
const PAD = 6
const GAP = 4
const PART_GAP = 6

export interface ReadoutBox { xL: number; xR: number; yE: number; yT: number; yS: number }
export interface Chip { x: number; y: number; w: number }

/** 三块标签放哪；放不下（出了画面、和别的叠上）的为 null / where the chips go; null = off screen or no room */
export function layoutReadout(b: ReadoutBox, w: { target: number; entry: number; stop: number }, view: { w: number; h: number }, handleR = 5): { target: Chip | null; entry: Chip | null; stop: Chip | null } {
  const top = Math.min(b.yT, b.yS), bottom = Math.max(b.yT, b.yS)
  if (b.xR < 0 || b.xL > view.w || bottom < 0 || top > view.h) return { target: null, entry: null, stop: null }
  const right = Math.min(b.xR, view.w), left = Math.max(b.xL, 0)
  // 靠右放在里面。太窄时手柄会盖住字，整组挪到右边，右边没地方就放左边
  // Right-aligned inside. When too narrow the handles would cover the text: all go to the right, or the left if there's no room
  const inset = handleR + 7
  const widest = Math.max(w.target, w.entry, w.stop)
  const narrow = right - left < widest + inset * 2
  const goRight = right + inset + widest <= view.w - 2
  const xOf = (cw: number, pad: number) => {
    const x = !narrow ? right - pad - cw : goRight ? right + inset : left - inset - cw
    return Math.max(2, Math.min(x, view.w - cw - 2))
  }
  const clampY = (y: number) => Math.max(2, Math.min(y, view.h - CHIP_H - 2))
  const entryOn = b.yE >= 0 && b.yE <= view.h
  const eY = clampY(b.yE - CHIP_H / 2)
  const edge = (y: number, cw: number): Chip | null => {
    const above = y < b.yE
    const room = Math.abs(y - b.yE) >= CHIP_H * 1.5 + GAP * 2
    // 放不下时挪到边线外面，并且离入场那块至少留一点缝 / outside when thin, still clear of the entry chip
    const raw = room ? (above ? y + GAP : y - GAP - CHIP_H)
      : above ? Math.min(y - GAP, b.yE - CHIP_H / 2 - 2) - CHIP_H : Math.max(y + GAP, b.yE + CHIP_H / 2 + 2)
    const cy = clampY(raw)
    if (entryOn && Math.abs(cy - eY) < CHIP_H) return null
    return { x: xOf(cw, PAD), y: cy, w: cw }
  }
  return {
    target: edge(b.yT, w.target),
    entry: entryOn ? { x: xOf(w.entry, inset), y: eY, w: w.entry } : null,
    stop: edge(b.yS, w.stop),
  }
}

interface Part { s: string; font: string; color: string }
const STRONG = '600 11px Archivo, system-ui, sans-serif'
const SOFT = '400 11px Archivo, system-ui, sans-serif'

const num = (v: number, n = 2) => v.toFixed(n)

export function paintReadout(ctx: CanvasRenderingContext2D, env: DrawEnv, b: ReadoutBox, v: { rr: number; qty: number | null; win: number | null; loss: number | null; pipsT: number | null; pipsS: number | null; pctT: number; pctS: number }) {
  const lightBg = env.theme.bg === '#ffffff'
  const up = lightBg ? '#087a43' : UP, down = lightBg ? '#c81e3c' : DOWN
  const main = lightBg ? '#131722' : '#f5f5f7', soft = lightBg ? '#4b5563' : '#a1a1aa'
  // 有金额先写金额；算不出金额就用点数顶上，再不行写百分比 / money first; else pips, else percent
  const side = (sign: string, money: number | null, pips: number | null, pct: number, color: string): Part[] => {
    const p = pips != null ? `${num(pips, 1)} ${env.L.pips}` : `${num(pct)}%`
    return money != null && Number.isFinite(money)
      ? [{ s: `${sign}${num(money)}`, font: STRONG, color }, { s: p, font: SOFT, color: soft }]
      : [{ s: p, font: STRONG, color }]
  }
  const parts = {
    target: side('+', v.win, v.pipsT, v.pctT, up),
    entry: [{ s: `1:${num(v.rr)}`, font: STRONG, color: main }, ...(v.qty != null ? [{ s: env.L.lots(num(v.qty)), font: SOFT, color: soft }] : [])],
    stop: side('−', v.loss, v.pipsS, v.pctS, down),
  }
  ctx.save()
  ctx.setLineDash([])
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  const widths = (ps: Part[]) => ps.map((p) => { ctx.font = p.font; return ctx.measureText(p.s).width })
  const ws = { target: widths(parts.target), entry: widths(parts.entry), stop: widths(parts.stop) }
  const total = (a: number[]) => Math.ceil(a.reduce((x, y) => x + y, 0) + (a.length - 1) * PART_GAP + PAD * 2)
  const at = layoutReadout(b, { target: total(ws.target), entry: total(ws.entry), stop: total(ws.stop) }, env, handleROf(env))
  for (const k of ['target', 'stop', 'entry'] as const) {
    const c = at[k]
    if (!c) continue
    ctx.fillStyle = withAlpha(env.theme.bg, 0.86)
    ctx.beginPath()
    ctx.roundRect?.(c.x, c.y, c.w, CHIP_H, 6) ?? ctx.rect(c.x, c.y, c.w, CHIP_H)
    ctx.fill()
    let x = c.x + PAD
    parts[k].forEach((p, i) => {
      ctx.font = p.font
      ctx.fillStyle = p.color
      ctx.fillText(p.s, x, c.y + CHIP_H / 2 + 0.5)
      x += ws[k][i] + PART_GAP
    })
  }
  ctx.restore()
}
