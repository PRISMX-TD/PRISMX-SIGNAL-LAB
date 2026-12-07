// 指标注册表第五批（2 种，照用户给的 Pine 脚本移植）：
// · DFVP DeltaFlow 成交量分布：最近 N 根按收盘价落进 N 个价格箱（与原脚本一样，收盘价离箱中点不超过一个
//   箱高就算，所以一根会进两三个箱），在最新 K 线右边 100 + 偏移 根处画：差值热力图（向左铺开）、总量条、
//   多 / 空两半条（带百分比）、右侧「Δ 差值%」标签，量最大的箱框出 POC 并标量。
// · FLOW Flow Delta 气泡：每根的净主动量（小周期 K 线按涨跌归类，同 TradingView 的 requestVolumeDelta；
//   没有小周期数据时用收盘价在高低区间里的位置估算），按 z 分数分五档画气泡，可按 |z| 或成交量分位数过滤；
//   大量而净差接近 0 记为吸收（菱形 + ABS），|z| 过阈值给箭头；右上角可开信息表。
// Indicator registry batch 5 (two kinds, ported from the user's Pine scripts):
// · DFVP DeltaFlow volume profile: the last N bars dropped into price bins by close (as in the script, a
//   bin takes the bar when the close is within one bin height of its middle, so a bar lands in two or three
//   bins), drawn 100 + offset bars right of the newest bar: a delta heat map spreading left, total bars,
//   bull / bear half bars with percentages, a "Δ delta%" tag on the right, and the POC bin outlined.
// · FLOW Flow delta bubbles: each bar's net aggressive volume (lower-timeframe bars classified up / down as
//   in TradingView's requestVolumeDelta; estimated from the close's place in the range when no lower
//   timeframe is available), bubbles sized in five z-score tiers, filtered by |z| or volume percentile;
//   high volume with near-zero delta is absorption (diamond + ABS), |z| over the threshold gives arrows;
//   an optional info table top-right.
import type { Candle } from '../../../api/types'
import { parseInterval } from '../intervals'
import { atr, sma, stdev } from './math'
import { barSeconds, brokerDay } from './periods'
import type { CompOut, FillDef, IndCtx, IndDef, IndExtras, Inputs } from './types'

const num = (inp: Inputs, k: string) => Number(inp[k])
const str = (inp: Inputs, k: string) => String(inp[k])
const NONE: CompOut = {}
const fill = (key: string, color: string, opacity: number, label = key): FillDef => ({ key, a: '', b: '', color, opacity, label })
// 两个填充色之间按 t 混色、再乘透明度（引擎解析）；solid = 不管样式页的填充透明度，只用 alpha（Pine 的 color.new 会覆盖透明度）
// Blend two fill colours at t, times an alpha (resolved by the engine); solid = ignore the style tab's fill opacity
// and use alpha alone (Pine's color.new overrides the transparency)
const mix = (a: string, b: string, t: number, alpha: number, solid = false) => `g:${a},${b},${+t.toFixed(4)},${+alpha.toFixed(4)}${solid ? ',1' : ''}`
const clamp01 = (x: number) => Math.max(0, Math.min(1, x))
const trim = (x: number) => String(Math.round(x * 100) / 100)

// 12601 → 12.6K，-10080 → -10.08K（同原脚本的 fmt；DFVP 的 POC 量也用它）
// 12601 → 12.6K, -10080 → -10.08K (the script's fmt; also used for DFVP's POC volume)
export function fmtVol(x: number): string {
  const ax = Math.abs(x)
  const s = ax >= 1e9 ? trim(ax / 1e9) + 'B' : ax >= 1e6 ? trim(ax / 1e6) + 'M' : ax >= 1e3 ? trim(ax / 1e3) + 'K' : String(Math.round(ax))
  return x < 0 ? '-' + s : s
}

// ───────────────────────── DFVP ─────────────────────────

export interface DfBins { bot: number; step: number; vol: number[]; bull: number[]; bear: number[] }

// 最近 lookBack + 1 根的分箱（同原脚本：按收盘价、|中点 − 收盘| ≤ 箱高就计入，收 < 开算空）
// Bins over the last lookBack + 1 bars (as the script: by close, counted when |mid − close| ≤ bin height, close < open is bear)
export function deltaFlowBins(bars: Candle[], lookBack: number, bins: number): DfBins | null {
  const n = bars.length
  if (n === 0 || bins < 1) return null
  const from = Math.max(0, n - 1 - lookBack)
  let top = -Infinity
  let bot = Infinity
  for (let i = from; i < n; i++) { if (bars[i].h > top) top = bars[i].h; if (bars[i].l < bot) bot = bars[i].l }
  const step = (top - bot) / bins
  if (!(step > 0)) return null
  const vol = new Array<number>(bins).fill(0)
  const bull = new Array<number>(bins).fill(0)
  const bear = new Array<number>(bins).fill(0)
  for (let i = from; i < n; i++) {
    const b = bars[i]
    const v = b.v || 0
    const isBear = b.c < b.o
    for (let k = 0; k < bins; k++) {
      const mid = bot + step * k + step / 2
      if (Math.abs(mid - b.c) <= step) {
        vol[k] += v
        if (isBear) bear[k] += v
        else bull[k] += v
      }
    }
  }
  return { bot, step, vol, bull, bear }
}

function dfvp(ctx: IndCtx, inp: Inputs): CompOut {
  const { bars } = ctx
  const lookBack = Math.max(1, num(inp, 'lookback'))
  const B = deltaFlowBins(bars, lookBack, num(inp, 'dfBins'))
  if (!B) return NONE
  const max = Math.max(...B.vol)
  if (!(max > 0)) return NONE
  const start = bars.length - 1 + 100 + num(inp, 'offset')
  const x: Required<Pick<IndExtras, 'rects'>> = { rects: [] }
  const heat: IndExtras['rects'] = []
  for (let k = 0; k < B.vol.length; k++) {
    const lower = B.bot + B.step * k
    const upper = lower + B.step
    const mid = lower + B.step / 2
    // 宽度都按「最大箱 = 100 根」换算（原脚本的 int / math.floor）/ widths in bars, the biggest bin = 100 (the script's int / math.floor)
    const vol = Math.trunc((B.vol[k] / max) * 100)
    const bullV = Math.floor((B.bull[k] / max) * 100)
    const bearV = Math.floor((B.bear[k] / max) * 100)
    // 原脚本 vol = 0 时百分比是 na；这里当 0 / the script's percentages are na when vol = 0; 0 here
    const bullsP = vol > 0 ? Math.min(100, (bullV / vol) * 100) : 0
    const bearsP = vol > 0 ? (bearV / vol) * 100 : 0
    const delta = bullsP - bearsP
    const t = clamp01((delta + 30) / 60)
    const dc = (alpha: number) => mix('bear', 'bull', t, alpha)
    // 热力图在 K 线下面，其余在上面（原脚本按建框顺序叠放）/ heat map under the candles, the rest on top (the script stacks in creation order)
    if (inp.dfHeat !== false && vol > 0) heat.push({ i1: start - lookBack - 50 - vol, i2: start, top: upper, bottom: lower, fill: dc((0.3 * vol) / 100), back: true, ctr: true })
    if (vol === 100 && inp.dfPoc !== false) x.rects.push({ i1: start - lookBack - 50 - vol, i2: start, top: upper, bottom: lower, stroke: 'f:poc', text: fmtVol(B.vol[k]), ctr: true })
    if (inp.dfDelta !== false) x.rects.push({ i1: start, i2: start + 15, top: upper, bottom: lower, fill: dc(0.2), text: `Δ ${delta.toFixed(2)}%`, textColor: dc(1), gap: true, ctr: true })
    x.rects.push({ i1: start - vol, i2: start, top: upper, bottom: lower, fill: dc(0.5), gap: true, ctr: true })
    if (inp.dfBars !== false) {
      x.rects.push({ i1: start - bullV, i2: start, top: mid, bottom: lower, fill: 'f:bull', text: `${bullsP.toFixed(2)}%`, textAlign: 'right', gap: true, ctr: true })
      x.rects.push({ i1: start - bearV, i2: start, top: upper, bottom: mid, fill: 'f:bear', text: `${bearsP.toFixed(2)}%`, textAlign: 'right', gap: true, ctr: true })
    }
  }
  x.rects.unshift(...heat)
  return { __x: x }
}

// ───────────────────────── FLOW ─────────────────────────

const LTF_OPT: Record<string, string> = { m1: '1', m5: '5', m15: '15', h1: '60', h4: '240' }
// 小周期最多取多少根（30 页 /chart/history；1 分钟线库里只留约 30 天，30000 根差不多就是全部）。
// 原脚本在任何日内图上都用 1 分钟线，为了和 TradingView 数值一致，这里不再往上换周期，而是多取数据。
// Most lower-timeframe bars to load (30 /chart/history pages; 1-minute bars are kept about 30 days, so
// 30000 is roughly all of them). The script uses 1-minute bars on every intraday chart; to match
// TradingView's numbers we load more instead of stepping up the timeframe.
export const FLOW_LTF_MAX = 30000
// 小周期数据要盖住最近多少根图表 K 线 / how many recent chart bars the lower-timeframe data should cover
export const FLOW_COVER = 300
// 气泡直径（px）：tiny / small / normal / large / huge / bubble diameters (px)
export const FLOW_SIZES = [7, 11, 16, 24, 34]
// 信息表的文字 key（charts.ind.mk.*）/ info table text keys (charts.ind.mk.*)
export const FLOW_MK = ['fl_src', 'fl_intrabar', 'fl_synthetic', 'fl_delta', 'fl_z', 'fl_sess', 'fl_sig', 'fl_abs', 'fl_buy', 'fl_sell', 'fl_yes', 'fl_no']

/** 原脚本的小周期规则：日内 1 分钟、日线 5 分钟、其余 60 分钟（自定义优先）/ the script's rule: intraday 1m, daily 5m, else 60m (custom wins) */
export function flowLtf(interval: string, custom: string | null): string {
  if (custom) return custom
  const p = parseInterval(interval)
  return !p || p.unit === 'min' ? '1' : p.unit === 'D' ? '5' : '60'
}

// 原脚本的 fmt：12601 → 12.6K，没有 B 档（10 亿显示成 1000M）
// The script's fmt: 12601 → 12.6K, no B tier (a billion shows as 1000M)
export function fmtFlow(x: number): string {
  const ax = Math.abs(x)
  const s = ax >= 1e6 ? trim(ax / 1e6) + 'M' : ax >= 1e3 ? trim(ax / 1e3) + 'K' : String(Math.round(ax))
  return x < 0 ? '-' + s : s
}

/**
 * 小周期 K 线按涨跌归类后的每根净量与 VWAP（同 ta.requestVolumeDelta：收涨算买、收跌算卖，平盘看和上一根
 * 小周期收盘比，再平就沿用上一次；状态跨图表 K 线连续）。没有数据的 K 线为 null。
 * Per-bar net volume and VWAP from lower-timeframe bars classified up / down (as ta.requestVolumeDelta: an up
 * close is buying, a down close selling, a flat one compares with the previous close and else keeps the last
 * direction; the state runs across chart bars). Null where a bar has no data.
 */
export function intrabarDelta(bars: Candle[], ltf: Candle[]): { d: (number | null)[]; vw: (number | null)[] } {
  const n = bars.length
  const d = new Array<number | null>(n).fill(null)
  const vw = new Array<number | null>(n).fill(null)
  const sv = new Array<number>(n).fill(0)
  const spv = new Array<number>(n).fill(0)
  let isBuy = true
  let prev: number | null = null
  let i = -1
  for (const b of ltf) {
    if (b.c > b.o) isBuy = true
    else if (b.c < b.o) isBuy = false
    else if (prev != null && b.c > prev) isBuy = true
    else if (prev != null && b.c < prev) isBuy = false
    prev = b.c
    while (i + 1 < n && bars[i + 1].t <= b.t) i++
    if (i < 0) continue
    const v = b.v || 0
    d[i] = (d[i] ?? 0) + (isBuy ? v : -v)
    sv[i] += v
    spv[i] += (v * (b.h + b.l + b.c)) / 3
  }
  for (let j = 0; j < n; j++) if (d[j] != null && sv[j] > 0) vw[j] = spv[j] / sv[j]
  return { d, vw }
}

// ta.percentile_linear_interpolation：最近 len 个值（含当前）排序后，在第 q·len − 0.5 位（从 0 数，夹在两端）
// 线性插值——与 TradingView 逐位对过（XAUUSD 1 小时 70 根，|z| 与成交量的 60 / 90 分位误差为 0）；不够 len 个为 null
// ta.percentile_linear_interpolation: sort the last len values (current included) and interpolate at rank
// q·len − 0.5 (0-based, clamped) — checked against TradingView (XAUUSD 1h, 70 bars, |z| and volume at 60 / 90:
// zero difference); null until len exist
export function rollingPercentile(s: number[], len: number, pct: number): (number | null)[] {
  const out = new Array<number | null>(s.length).fill(null)
  const L = Math.max(1, Math.floor(len))
  const q = clamp01(pct / 100)
  for (let i = L - 1; i < s.length; i++) {
    const w = s.slice(i - L + 1, i + 1).sort((a, b) => a - b)
    const r = Math.max(0, Math.min(L - 1, q * L - 0.5))
    const lo = Math.floor(r)
    const hi = Math.min(L - 1, lo + 1)
    out[i] = w[lo] + (w[hi] - w[lo]) * (r - lo)
  }
  return out
}

function flow(ctx: IndCtx, inp: Inputs): CompOut {
  const { bars, interval } = ctx
  const n = bars.length
  if (n === 0) return NONE
  const srcMode = str(inp, 'flSrc')
  const zLen = Math.max(2, num(inp, 'flZLen'))

  // ── 净量 / net delta ──
  let ib: { d: (number | null)[]; vw: (number | null)[] } | null = null
  let ltfName = ''
  if (srcMode !== 'synthetic') {
    const code = flowLtf(interval, inp.flCustom === true ? LTF_OPT[str(inp, 'flLtf')] ?? '1' : null)
    const sec = barSeconds(code)
    const chartSec = barSeconds(interval)
    if (sec >= chartSec) {
      // 小周期不比图表小：一根就是它自己（原脚本 ltf = timeframe.period）/ not lower than the chart: each bar is its own intrabar
      ib = intrabarDelta(bars, bars)
      ltfName = interval
    } else if (ctx.intrabar && ctx.symbol) {
      // 从最近 FLOW_COVER 根起取，最多 FLOW_LTF_MAX 根；库里不够早的部分没有小周期，按原脚本退回估算
      // From the last FLOW_COVER bars, at most FLOW_LTF_MAX bars; where the database has nothing that early,
      // bars fall back to the estimate as in the script
      const from = Math.max(bars[Math.max(0, n - FLOW_COVER)].t, Date.now() / 1000 + chartSec - FLOW_LTF_MAX * sec)
      const s = bars.findIndex((b) => b.t >= from)
      if (s >= 0) {
        const t0 = bars[s].t
        const ltf = ctx.intrabar(code, t0, `flow|${code}`, { max: FLOW_LTF_MAX, partial: true })
        if (ltf) { ib = intrabarDelta(bars, ltf); ltfName = code }
      }
    }
  }
  const vol = bars.map((b) => b.v || 0)
  const useLtf = bars.map((_, i) => srcMode === 'intrabar' || (srcMode === 'auto' && ib?.d[i] != null))
  const delta = bars.map((b, i) => {
    if (useLtf[i]) return ib?.d[i] ?? 0
    const rng = b.h - b.l
    return rng > 0 ? vol[i] * ((2 * (b.c - b.l)) / rng - 1) : 0
  })

  // ── 统计 / statistics ──
  const dMean = sma(delta, zLen)
  const dSd = stdev(delta, zLen)
  const z = delta.map((d, i) => (dSd[i] != null && dSd[i]! > 0 ? (d - dMean[i]!) / dSd[i]! : 0))
  const az = z.map(Math.abs)
  const bubPct = num(inp, 'flBubPct')
  const lblPct = num(inp, 'flLblPct')
  const strThr = rollingPercentile(az, zLen, bubPct)
  const volThr = rollingPercentile(vol, zLen, bubPct)
  const strLbl = rollingPercentile(az, zLen, lblPct)
  const volLbl = rollingPercentile(vol, zLen, lblPct)
  const volAvg = sma(vol, zLen)
  const atr14 = atr(bars, 14)
  const ge = (a: number, b: number | null) => b != null && a >= b
  const filter = str(inp, 'flFilter')
  const show = str(inp, 'flShow')
  const sigThr = num(inp, 'flSigThr')
  const absMult = num(inp, 'flAbsMult')
  const absMaxZ = num(inp, 'flAbsMaxZ')
  const minimal = inp.flMinimal === true
  const alpha = clamp01((100 - num(inp, 'flBubTr')) / 100)
  const placement = str(inp, 'flPlace')

  const dots: NonNullable<IndExtras['dots']> = []
  let cum = 0
  let isAbsLast = false
  for (let i = 0; i < n; i++) {
    const b = bars[i]
    const d = delta[i]
    if (i === 0 || brokerDay(b.t) !== brokerDay(bars[i - 1].t)) cum = d
    else cum += d
    const v = vol[i]
    const pass = filter === 'strength' ? ge(az[i], strThr[i]) : filter === 'volume' ? ge(v, volThr[i]) : filter === 'both' ? ge(az[i], strThr[i]) && ge(v, volThr[i]) : true
    const passLbl = filter === 'volume' ? ge(v, volLbl[i]) : filter === 'both' ? ge(az[i], strLbl[i]) && ge(v, volLbl[i]) : ge(az[i], strLbl[i])
    const isBuy = d > 0
    const sideOk = show === 'all' ? true : show === 'buyOnly' ? isBuy : show === 'sellOnly' ? d < 0 : false
    const isAbs = inp.flAbs !== false && v > 0 && volAvg[i] != null && v > volAvg[i]! * absMult && az[i] <= absMaxZ
    if (i === n - 1) isAbsLast = isAbs
    const showBub = v > 0 && sideOk && pass && d !== 0 && !isAbs
    const vw = useLtf[i] ? ib?.vw[i] ?? null : null
    const y = placement === 'bodyMid' ? (b.o + b.c) / 2 : placement === 'hl2' ? (b.h + b.l) / 2 : placement === 'close' ? b.c : vw ?? (b.h + b.l + b.c) / 3
    if (showBub) {
      const tier = az[i] < 0.5 ? 0 : az[i] < 1 ? 1 : az[i] < 1.5 ? 2 : az[i] < 2 ? 3 : 4
      const key = isBuy ? (az[i] >= sigThr ? 'aggB' : 'pasB') : (az[i] >= sigThr ? 'aggS' : 'pasS')
      const text = inp.flNums !== false && !minimal && passLbl ? fmtFlow(d) : undefined
      dots.push({ i, p: y, size: FLOW_SIZES[minimal ? 0 : tier], shape: 'circle', color: mix(key, key, 0, alpha, true), text, textColor: '#ffffff', textSize: 11, bold: true })
    }
    if (isAbs) dots.push({ i, p: y, size: 11, shape: 'diamond', color: mix('abs', 'abs', 0, alpha, true), text: 'ABS', textColor: 'f:abs', textSize: 9, bold: true })
    if (inp.flArrows === true && atr14[i] != null) {
      if (z[i] >= sigThr) dots.push({ i, p: b.l - atr14[i]! * 0.5, size: 11, shape: 'triUp', color: 'f:sigB' })
      else if (z[i] <= -sigThr) dots.push({ i, p: b.h + atr14[i]! * 0.5, size: 11, shape: 'triDn', color: 'f:sigS' })
    }
  }
  const x: IndExtras = { dots }
  if (inp.flTable === true) {
    const i = n - 1
    const d = delta[i]
    const sig = z[i] >= sigThr ? 1 : z[i] <= -sigThr ? -1 : 0
    x.table = {
      pos: 'tr',
      rows: [
        { k: 'mk.fl_src', v: useLtf[i] ? `${ctxText('mk.fl_intrabar')} (${ltfName || '—'})` : 'mk.fl_synthetic' },
        { k: 'mk.fl_delta', v: fmtFlow(d), color: d > 0 ? 'f:aggB' : 'f:aggS' },
        { k: 'mk.fl_z', v: z[i].toFixed(2) },
        { k: 'mk.fl_sess', v: inp.flCum === false ? '—' : fmtFlow(cum), color: inp.flCum === false ? undefined : cum >= 0 ? 'f:aggB' : 'f:aggS' },
        { k: 'mk.fl_sig', v: sig === 1 ? 'mk.fl_buy' : sig === -1 ? 'mk.fl_sell' : '—', color: sig === 1 ? 'f:sigB' : sig === -1 ? 'f:sigS' : undefined },
        { k: 'mk.fl_abs', v: isAbsLast ? 'mk.fl_yes' : 'mk.fl_no', color: isAbsLast ? 'f:abs' : undefined },
      ],
    }
  }
  return { __x: x }
}

// 表格值里夹带的文字 key：引擎只翻译整段以 'mk.' 开头的，这里拼接的用 {{mk.*}} 占位
// Text keys inside a table value: the engine translates whole 'mk.' strings only, so spliced ones use a {{mk.*}} placeholder
const ctxText = (k: string) => `{{${k}}}`

export const DEFS5: IndDef[] = [
  {
    id: 'dfvp', abbr: 'DFVP', group: 'volume', overlay: true, noTf: true,
    inputs: [
      { key: 'lookback', kind: 'int', def: 200, min: 10, max: 2000 },
      { key: 'dfBins', kind: 'int', def: 30, min: 10, max: 100 },
      { key: 'offset', kind: 'int', def: 5, min: -100, max: 500 },
      { key: 'dfHeat', kind: 'bool', def: true },
      { key: 'dfDelta', kind: 'bool', def: true },
      { key: 'dfBars', kind: 'bool', def: true },
      { key: 'dfPoc', kind: 'bool', def: true },
    ],
    plots: [],
    fills: [fill('bull', '#089981', 100, 'dfBull'), fill('bear', '#e6961e', 100, 'dfBear'), fill('poc', '#00b7ff', 100, 'poc')],
    title: (inp) => `${inp.lookback} ${inp.dfBins}`,
    compute: dfvp,
  },
  {
    id: 'flow', abbr: 'FLOW', group: 'volume', overlay: true, noTf: true,
    inputs: [
      { key: 'flShow', kind: 'select', def: 'all', options: ['all', 'buyOnly', 'sellOnly', 'off'] },
      { key: 'flBubPct', kind: 'float', def: 60, min: 0, max: 100, step: 1 },
      { key: 'flBubTr', kind: 'int', def: 70, min: 0, max: 100 },
      { key: 'flFilter', kind: 'select', def: 'strength', options: ['strength', 'volume', 'both', 'noFilter'] },
      { key: 'flPlace', kind: 'select', def: 'vwap', options: ['vwap', 'bodyMid', 'hl2', 'close'] },
      { key: 'flMinimal', kind: 'bool', def: false },
      { key: 'flZLen', kind: 'int', def: 20, min: 5, max: 500 },
      { key: 'flCustom', kind: 'bool', def: false },
      { key: 'flLtf', kind: 'select', def: 'm1', options: ['m1', 'm5', 'm15', 'h1', 'h4'] },
      { key: 'flSrc', kind: 'select', def: 'auto', options: ['auto', 'intrabar', 'synthetic'] },
      { key: 'flAbs', kind: 'bool', def: true },
      { key: 'flAbsMult', kind: 'float', def: 1.5, min: 0.1, max: 20, step: 0.1 },
      { key: 'flAbsMaxZ', kind: 'float', def: 0.5, min: 0, max: 10, step: 0.1 },
      { key: 'flCum', kind: 'bool', def: true },
      { key: 'flArrows', kind: 'bool', def: false },
      { key: 'flSigThr', kind: 'float', def: 1.5, min: 0.1, max: 10, step: 0.1 },
      { key: 'flNums', kind: 'bool', def: true },
      { key: 'flLblPct', kind: 'float', def: 90, min: 0, max: 100, step: 1 },
      { key: 'flTable', kind: 'bool', def: false },
    ],
    plots: [],
    fills: [
      fill('aggB', '#2dee0c', 100, 'flAggB'), fill('aggS', '#fc1212', 100, 'flAggS'),
      fill('pasB', '#2dee0c', 50, 'flPasB'), fill('pasS', '#fc1212', 50, 'flPasS'),
      fill('abs', '#ffd700', 100, 'flAbs'), fill('sigB', '#00b0ff', 100, 'flSigB'), fill('sigS', '#ff3d3d', 100, 'flSigS'),
    ],
    title: (inp) => `${inp.flZLen} ${inp.flBubPct}`,
    compute: flow,
  },
]
