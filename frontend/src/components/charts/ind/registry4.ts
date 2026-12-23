// 指标注册表第四批（2 种，照用户给的 Pine 脚本移植）：
// · PVP-R 周期成交量分布：定义与图形在 pvpView.ts，计算在 pvp.ts，画在 pvpPaint.ts。
// · CRP 投影价位：按历史看涨 / 看跌 K 线的假突破与主行情幅度（中位数 / 平均数）给大周期开盘价画 ±0.5 / ±1.0 / ±1.5 / ±2.0，
//   可选旧版 σ 算法、典型时间、自定义时段；「大周期 K 线」模式画右侧面板，「图表」模式按周期画线。计算在 crp.ts。
// Indicator registry batch 4 (two kinds, ported from the user's Pine scripts):
// · PVP-R periodic volume profile: definition and shapes in pvpView.ts, math in pvp.ts, painting in pvpPaint.ts.
// · CRP projection levels: ±0.5 / ±1.0 / ±1.5 / ±2.0 around the HTF open from past bullish / bearish bars' fake-out
//   and run sizes (median / mean), with the old σ engine, typical times and custom sessions as options; "HTF candles"
//   mode draws a panel on the right, "chart" mode draws lines per period. The math lives in crp.ts.
import { CRP_TZS, crpCompute } from './crp'
import { PVPR_DEF } from './pvpView'
import type { FillDef, IndDef, Inputs, InputDef, PlotDef } from './types'

const str = (inp: Inputs, k: string) => String(inp[k])
const fill = (key: string, color: string, opacity: number, label = key): FillDef => ({ key, a: '', b: '', color, opacity, label })
const shapeLine = (key: string, color: string, label: string, width: number, dash: PlotDef['dash']): PlotDef =>
  ({ key, kind: 'line', color, label, width, dash, shape: true, noLegend: true })
const TF_TEXT: Record<string, string> = { h1: '1H', h4: '4H', d1: '1D', w1: '1W', mn1: '1M' }

const TF_OPTS = ['h1', 'h4', 'd1', 'w1', 'mn1']
// CRP 三个自定义时段的默认名字、时间、时区 / CRP's three custom sessions: default name, time and zone
const CRP_SES: [string, string, string][] = [['Asia', '1400-1600', 'UTC+8'], ['London', '0800-1000', 'Europe/London'], ['New York', '0930-1130', 'America/New_York']]

export const DEFS4: IndDef[] = [
  PVPR_DEF,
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
