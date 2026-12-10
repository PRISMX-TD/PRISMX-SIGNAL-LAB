// 指标注册表第四批（2 种，照用户给的 Pine 脚本移植）：
// · PVP-R 周期成交量分布：按日 / 周 / 月（或 1 / 4 小时）切开，每段一个分布；上涨/下跌、总量、差值三种画法；
//   有小周期 K 线时用它把量落到真正成交的价位上（规则同原脚本），旧的、小周期够不着的周期退回图上 K 线。
// · CRP 投影价位：按历史看涨 / 看跌 K 线的假突破与主行情幅度（中位数 / 平均数）给大周期开盘价画 ±0.5 / ±1.0 / ±1.5 / ±2.0，
//   可选旧版 σ 算法、典型时间、自定义时段；「大周期 K 线」模式画右侧面板，「图表」模式按周期画线。计算在 crp.ts。
// Indicator registry batch 4 (two kinds, ported from the user's Pine scripts):
// · PVP-R periodic volume profile: one profile per day / week / month (or 1h / 4h) with up/down,
//   total or delta histograms; lower-timeframe bars place the volume where it traded (the script's
//   rule), and older periods the lower timeframe can't reach fall back to chart bars.
// · CRP projection levels: ±0.5 / ±1.0 / ±1.5 / ±2.0 around the HTF open from past bullish / bearish bars' fake-out
//   and run sizes (median / mean), with the old σ engine, typical times and custom sessions as options; "HTF candles"
//   mode draws a panel on the right, "chart" mode draws lines per period. The math lives in crp.ts.
import type { Candle } from '../../../api/types'
import { CRP_TZS, crpCompute } from './crp'
import { periodRanges, pvpLtfLadder, pvpProfile, toUnits, type VolMode } from './math4'
import { barSeconds, tfKeyFn } from './periods'
import type { CompOut, FillDef, IndDef, IndExtras, Inputs, InputDef, PlotDef } from './types'

const num = (inp: Inputs, k: string) => Number(inp[k])
const str = (inp: Inputs, k: string) => String(inp[k])
const NONE: CompOut = {}
const fill = (key: string, color: string, opacity: number, label = key): FillDef => ({ key, a: '', b: '', color, opacity, label })
const shapeLine = (key: string, color: string, label: string, width: number, dash: PlotDef['dash']): PlotDef =>
  ({ key, kind: 'line', color, label, width, dash, shape: true, noLegend: true })

// 周期选项 → 周期代码 / period option → interval code
const TF_CODES: Record<string, string> = { h1: '60', h4: '240', d1: 'D', w1: 'W', mn1: 'M' }
const TF_TEXT: Record<string, string> = { h1: '1H', h4: '4H', d1: '1D', w1: '1W', mn1: '1M' }
// 小周期最多取多少根（与画线的成交量分布同一上限：三页 /chart/history）
// Most lower-timeframe bars to load (the same cap as the drawing tools' volume profiles: three /chart/history pages)
const LTF_MAX = 3000
const PERIODS = 60

// ── PVP-R ──
function pvpr(ctx: Parameters<IndDef['compute']>[0], inp: Inputs): CompOut {
  const { bars, interval, digits } = ctx
  const n = bars.length
  if (n === 0) return NONE
  const key = tfKeyFn(TF_CODES[str(inp, 'period')] ?? 'D')
  if (!key) return NONE
  let ranges = periodRanges(bars, key).slice(-PERIODS)
  // 最后一段是还没走完的周期 / the last range is the period still in progress
  if (inp.hideLive === true) ranges = ranges.slice(0, -1)
  if (ranges.length === 0) return NONE
  const chartSec = barSeconds(interval)
  // 小周期：从规则给的那一级起，挑第一级能盖住至少最新一个周期的；起点取它够得着的最早周期开头
  // Lower timeframe: from the rule's level up, the first that covers at least the newest period; start at the earliest period it reaches
  let ltf: Candle[] | null = null
  let ltfFrom = Infinity
  if (ctx.intrabar && ctx.symbol) {
    const now = Date.now() / 1000
    for (const { code, sec } of pvpLtfLadder(chartSec)) {
      const fit = ranges.find(([s]) => (now + chartSec - bars[s].t) / sec <= LTF_MAX)
      if (!fit) continue
      ltfFrom = bars[fit[0]].t
      ltf = ctx.intrabar(code, ltfFrom, `pvpr|${code}|${ltfFrom}`)
      break
    }
  }
  const mode = str(inp, 'volMode') as VolMode
  const opt = { mode, vaPct: num(inp, 'vaPct'), layout: (str(inp, 'rowLayout') === 'ticks' ? 'ticks' : 'rows') as 'rows' | 'ticks', rowSize: num(inp, 'rowSize'), tick: 10 ** -Math.max(0, Math.min(10, digits)) }
  const prev = { c: null as number | null }
  let k = 0
  const profiles: NonNullable<IndExtras['profiles']> = []
  for (const [s, e] of ranges) {
    let hi = -Infinity
    let lo = Infinity
    for (let i = s; i <= e; i++) { if (bars[i].h > hi) hi = bars[i].h; if (bars[i].l < lo) lo = bars[i].l }
    // 同原脚本：逐根图上 K 线取它时间段里的小周期 K 线，哪根取不到就用这根图上 K 线本身
    // As in the script: per chart bar take the lower-timeframe bars inside its span; a bar with none counts as itself
    const src: Candle[] = []
    for (let i = s; i <= e; i++) {
      const end = i + 1 < n ? bars[i + 1].t : Infinity
      let got = false
      if (ltf) {
        while (k < ltf.length && ltf[k].t < bars[i].t) k++
        for (; k < ltf.length && ltf[k].t < end; k++) { src.push(ltf[k]); got = true }
      }
      if (!got) src.push(bars[i])
    }
    const p = pvpProfile(toUnits(src, prev), hi, lo, { ...opt, i1: s, i2: e })
    profiles.push({
      p, anchor: str(inp, 'placement') === 'right' ? 'right' : 'left', width: num(inp, 'width') / 100,
      up: 'f:up', dn: 'f:dn', vaUp: 'f:vaUp', vaDn: 'f:vaDn', poc: 'p:poc', vah: 'p:vah', val: 'p:val', box: 'f:box',
      mode, hist: inp.showVP !== false,
      ext: { poc: inp.extPoc === true, vah: inp.extVah === true, val: inp.extVal === true },
    })
  }
  return { __x: { profiles } }
}

const TF_OPTS = ['h1', 'h4', 'd1', 'w1', 'mn1']
// CRP 三个自定义时段的默认名字、时间、时区 / CRP's three custom sessions: default name, time and zone
const CRP_SES: [string, string, string][] = [['Asia', '1400-1600', 'UTC+8'], ['London', '0800-1000', 'Europe/London'], ['New York', '0930-1130', 'America/New_York']]

export const DEFS4: IndDef[] = [
  {
    id: 'pvpr', abbr: 'PVP', group: 'volume', overlay: true, noTf: true,
    inputs: [
      { key: 'period', kind: 'select', def: 'd1', options: TF_OPTS },
      { key: 'volMode', kind: 'select', def: 'delta', options: ['updown', 'total', 'delta'] },
      { key: 'vaPct', kind: 'int', def: 70, min: 1, max: 100 },
      { key: 'rowLayout', kind: 'select', def: 'rows', options: ['rows', 'ticks'] },
      { key: 'rowSize', kind: 'int', def: 24, min: 1, max: 100000 },
      { key: 'extPoc', kind: 'bool', def: false }, { key: 'extVah', kind: 'bool', def: false }, { key: 'extVal', kind: 'bool', def: false },
      { key: 'hideLive', kind: 'bool', def: false },
      { key: 'showVP', kind: 'bool', def: true },
      { key: 'width', kind: 'int', def: 50, min: 1, max: 100 },
      { key: 'placement', kind: 'select', def: 'left', options: ['left', 'right'] },
    ],
    // VAH / VAL / POC 是图形线样式：颜色、粗细、线型都能在样式页改 / style-only lines: colour, width and dash are editable
    plots: [shapeLine('vah', '#787b86', 'vah', 1, 'dotted'), shapeLine('val', '#787b86', 'val', 1, 'dotted'), shapeLine('poc', '#f23645', 'poc', 1, 'solid')],
    fills: [
      fill('up', '#26a69a', 20, 'upVol'), fill('dn', '#ab47bc', 20, 'downVol'),
      fill('vaUp', '#26a69a', 40, 'vaUp'), fill('vaDn', '#ab47bc', 40, 'vaDown'),
      fill('box', '#000000', 0, 'boxBg'),
    ],
    title: (inp) => `${TF_TEXT[str(inp, 'period')] ?? ''} ${inp.rowSize}`,
    compute: pvpr,
  },
  {
    id: 'crp', abbr: 'CRP', group: 'levels', overlay: true, noTf: true,
    inputs: [
      // 核心 / core
      { key: 'crpMode', kind: 'select', def: 'htfCandles', options: ['htfCandles', 'legacy'] },
      { key: 'tf', kind: 'select', def: 'd1', options: TF_OPTS },
      { key: 'engTf', kind: 'select', def: 'h1', options: ['m5', 'm15', 'h1', 'h4'] },
      { key: 'crpSamples', kind: 'int', def: 90, min: 5, max: 500 },
      { key: 'histModels', kind: 'int', def: 1, min: 1, max: 20 },
      { key: 'calcMode', kind: 'select', def: 'crpFull', options: ['crpFull', 'crpLight'] },
      // 自定义时段 / custom sessions
      ...CRP_SES.flatMap(([name, t, tz], j): InputDef[] => [
        { key: `sesOn${j + 1}`, kind: 'bool', def: false },
        { key: `sesName${j + 1}`, kind: 'text', def: name },
        { key: `sesTime${j + 1}`, kind: 'text', def: t },
        { key: `sesTz${j + 1}`, kind: 'select', def: tz, options: CRP_TZS },
      ]),
      { key: 'sesTf', kind: 'select', def: 'm15', options: ['m5', 'm15', 'h1'] },
      // 投影价位 / projection levels
      { key: 'statStyle', kind: 'select', def: 'crpBoth', options: ['crpTypical', 'crpAverage', 'crpBoth'] },
      { key: 'lvlEngine', kind: 'select', def: 'crpNative', options: ['crpNative', 'crpZ'] },
      { key: 'fakeFirst', kind: 'bool', def: false },
      { key: 'simOn', kind: 'bool', def: false },
      { key: 'extMode', kind: 'select', def: 'crpAfterBreak', options: ['crpAfterBreak', 'crpAlways', 'off'] },
      { key: 'bullOn', kind: 'bool', def: true }, { key: 'bearOn', kind: 'bool', def: true }, { key: 'showOpen', kind: 'bool', def: true },
      { key: 'zoneEdges', kind: 'bool', def: false },
      { key: 'prefixTf', kind: 'bool', def: true },
      // 典型时间 / typical time
      { key: 'showTT', kind: 'bool', def: false },
      { key: 'ttDisp', kind: 'select', def: 'ttLine', options: ['ttLine', 'ttLabel', 'ttBoth'] },
      { key: 'ttSpan', kind: 'select', def: 'ttOpenLevel', options: ['ttOpenLevel', 'ttFullRange'] },
      { key: 'ttTag', kind: 'bool', def: true },
      { key: 'ttTz', kind: 'select', def: 'Asia/Kuala_Lumpur', options: CRP_TZS },
      // 图上显示 / chart display
      { key: 'offMin', kind: 'int', def: 0, min: -10000, max: 10000 },
      { key: 'projTo', kind: 'select', def: 'crpHtfClose', options: ['crpHtfClose', 'crpCurBar'] },
      { key: 'dist', kind: 'int', def: 10, min: 0, max: 500 },
      { key: 'showPx', kind: 'bool', def: true },
      { key: 'lblSize', kind: 'select', def: 'small', options: ['tiny', 'small', 'normal', 'large'] },
      // 面板 K 线 / panel candles
      { key: 'nCandles', kind: 'int', def: 5, min: 1, max: 20 },
      { key: 'spacing', kind: 'int', def: 1, min: 0, max: 50 },
      { key: 'candleW', kind: 'int', def: 1, min: 1, max: 20 },
      { key: 'hollow', kind: 'bool', def: false },
      { key: 'tfLabel', kind: 'bool', def: true },
      { key: 'tlSize', kind: 'select', def: 'large', options: ['tiny', 'small', 'normal', 'large', 'huge'] },
      { key: 'tlPos', kind: 'select', def: 'above', options: ['above', 'below'] },
      { key: 'countdown', kind: 'bool', def: true },
      // 价位投影到面板 / level projection onto the panel
      { key: 'project', kind: 'bool', def: true },
      { key: 'applyTo', kind: 'select', def: 'latest', options: ['latest', 'all'] },
      { key: 'leftAnchor', kind: 'select', def: 'start', options: ['start', 'tap', 'panel'] },
      { key: 'anchorTo', kind: 'select', def: 'latest', options: ['latest', 'all'] },
      { key: 'rExt', kind: 'int', def: 3, min: 0, max: 200 },
      { key: 'lvlStyle', kind: 'select', def: 'perLevel', options: ['perLevel', 'uniform'] },
    ],
    // 价位颜色、粗细、线型都在样式页改；区域透明度 = 填充透明度 / level colour, width and dash live in the style tab; zone transparency = fill opacity
    plots: [
      shapeLine('open', '#ff9800', 'crpOpen', 2, 'solid'),
      shapeLine('l05', '#787b86', 'crp05', 2, 'solid'),
      shapeLine('l10', '#787b86', 'crp10', 2, 'solid'),
      shapeLine('lExt', '#787b86', 'crpExt', 2, 'solid'),
      shapeLine('uni', '#787b86', 'uniform', 1, 'dotted'),
      shapeLine('tt', '#787b86', 'ttLine', 1, 'dotted'),
    ],
    fills: [
      fill('z05', '#787b86', 40, 'zone05'), fill('z10', '#787b86', 40, 'zone10'), fill('zExt', '#787b86', 40, 'zoneExt'), fill('zUni', '#787b86', 40, 'zoneUni'),
      fill('bodyUp', '#ffffff', 100, 'bodyUp'), fill('bodyDn', '#673ab7', 100, 'bodyDn'),
      fill('brdUp', '#ffffff', 100, 'borderUp'), fill('brdDn', '#ffffff', 100, 'borderDn'),
      fill('wkUp', '#ffffff', 100, 'wickUp'), fill('wkDn', '#ffffff', 100, 'wickDn'),
      fill('tl', '#ffffff', 100, 'tfLabel'),
    ],
    title: (inp) => `${TF_TEXT[str(inp, 'tf')] ?? ''} ${inp.crpSamples}`,
    compute: crpCompute,
  },
]
