// 图表：画线、布局、交易时段、提醒 / charts: drawings, layouts, sessions, alerts
import type { Candle } from './trade'

// 图表画线（后端 rev 55，表 chart_drawings，每个用户每个品种一行）。画线对象在接口层是不透明的
// unknown[]，具体结构由 DrawLayer 自己定。updatedAt 是 UTC ISO 字符串（毫秒），没有行时为 null。
// Chart drawings (backend rev 55, table chart_drawings, one row per user and symbol). Drawing
// objects are opaque unknown[] at the API layer; DrawLayer owns their shape. updatedAt is a UTC
// ISO string (milliseconds), null when there is no row.
export interface ChartDrawingsOut {
  symbol: string
  drawings: unknown[]
  updatedAt: string | null
}

// 图表布局（后端 rev 57，表 chart_layouts）。data 是前端自定的布局 JSON（≤64KB），接口层不透明。
// Chart layouts (backend rev 57, table chart_layouts). data is a frontend-owned layout JSON (≤64KB), opaque here.
export interface ChartLayout {
  id: string
  name: string
  data: unknown
  createdAt: string
  updatedAt: string
}

// K 线批量 / 按时间范围（阶段 6）/ batch and time-range candles (phase 6)
export interface ChartRangeOut {
  symbol: string
  interval: string
  bars: Candle[]
  // 范围内还有更多没返回（被 limit 截断）/ more bars exist in the range than limit allowed
  truncated: boolean
  // 数据库里该品种该周期最早一根的时间（回放可选范围用），没有数据为 null
  // earliest stored bar time for this symbol/interval (replay range), null when none
  earliest: number | null
}

export interface ChartBatchOut {
  interval: string
  series: Record<string, { bars: Candle[]; hasMore: boolean }>
}

// 交易时段（网关透传）。day: 0=周日…6=周六；open/close 是服务器时间当天分钟数（0–1440）。
// Trading sessions (gateway passthrough). day 0=Sun…6=Sat; open/close are minutes of the server-time day.
export interface ChartSessions {
  symbol: string
  known: boolean
  openNow: boolean | null
  holiday: boolean
  nextOpenAt: string | null
  serverUtcOffsetSec: number | null
  sessions: { day: number; open: number; close: number }[]
  source: string
}

// 品种规格。拿不到的字段为 null / symbol spec; unknown fields are null
export interface ChartSymbolSpec {
  symbol: string
  digits: number | null
  contractSize: number | null
  tickSize: number | null
  tickValue: number | null
  volumeMin: number | null
  volumeMax: number | null
  volumeStep: number | null
  currencyBase: string | null
  currencyProfit: string | null
  currencyMargin: string | null
  description: string | null
  source: string
}

// 日内涨跌基准：当前券商日线的开盘价和前一根日线收盘价 / day-change reference from broker daily bars
export interface ChartDayRef {
  open: number
  prevClose: number | null
  t: number
}

export interface ChartDrawingsSaved {
  symbol: string
  // 空数组 = 删除，此时为 null / null after an empty save (the row is deleted)
  updatedAt: string | null
}

// 图表警报（后端 rev 56，表 chart_alerts）。spec 按 kind 不同：
//   price：{level} 或 {lo, hi}（通道类）或 {value, bars}（按幅度移动）；
//   drawing：{lines: [{t1,p1,t2,p2,extL,extR}], win?: [t1, t2], label}；
//   indicator：{ind: {type, inputs, plot}, target: {kind:'value',v} | {kind:'band',lo,hi} | {kind:'plot',plot} | {kind:'price'}}。
// 都可带 ref（建 / 改那一刻的价格，服务端拿它当「上一跳」）与 label（显示用）。
// Chart alerts (backend rev 56). spec depends on kind (see above); ref = the price at create / edit
// time (the server's first "previous tick"), label = display only.
export type ChartAlertKind = 'price' | 'drawing' | 'indicator'
export type ChartAlertCond =
  | 'cross' | 'crossUp' | 'crossDown' | 'gt' | 'lt'
  | 'enter' | 'exit' | 'inside' | 'outside'
  | 'moveUp' | 'moveDown' | 'moveUpPct' | 'moveDownPct'
export type ChartAlertTrigger = 'once' | 'bar' | 'close'
export type ChartAlertStatus = 'active' | 'paused' | 'fired' | 'expired'
export interface ChartAlertIn {
  symbol: string
  kind: ChartAlertKind
  cond: ChartAlertCond
  spec: Record<string, unknown>
  trigger: ChartAlertTrigger
  interval: string
  message: string
  push: boolean
  email: boolean
  expiresAt: string | null
  drawingId: string | null
  active: boolean
}
export interface ChartAlert extends Omit<ChartAlertIn, 'active'> {
  id: string
  status: ChartAlertStatus
  fireCount: number
  lastFiredAt: string | null
  createdAt: string
  updatedAt: string
}
export interface ChartAlertLogItem {
  id: string
  alertId: string | null
  symbol: string
  price: number | null
  message: string
  firedAt: string
}
// WS CHART_ALERT_FIRED 的 data / the data of WS CHART_ALERT_FIRED
export interface ChartAlertFired {
  id: string
  symbol: string
  price: number
  message: string
  firedAt: string
  status: ChartAlertStatus
}

// WS CHART_DRAWINGS_UPDATE 的 data，也是 window 事件 prismx:chart-drawings-update 的 detail。
// 不带画线本身：正开着这个品种的设备自己再 getDrawings 一次。
// The data of WS CHART_DRAWINGS_UPDATE and the detail of the window event
// prismx:chart-drawings-update. No drawings payload: a device showing that symbol refetches.
export interface ChartDrawingsUpdate {
  symbol: string
  updatedAt: string | null
}

// ── PRO 图表指标（POST /chart/pro-indicators，后端 routers/chart_pro.py）/ PRO chart indicators ──
export type ProIndItem =
  | { type: 'macandle'; period: number; delay: number }
  // seed = 接着上次的结果算 / continue from earlier results
  | { type: 'shenlong'; period: number; seed?: [number, number] }
  | { type: 'kpsq' }
export interface ProIndicatorsIn { o: number[]; h: number[]; l: number[]; c: number[]; items: ProIndItem[] }
// sig = [K 线下标, 信号]；zones = [起点, 上沿, 下沿, 1 压力 / -1 支撑]；shenlong 各列从第 start 根开始
// sig = [bar index, signal]; zones = [start, top, bottom, 1 resistance / -1 support]; shenlong columns start at `start`
export type ProIndResult =
  | { type: 'macandle'; sig: [number, number][] }
  | { type: 'kpsq'; zones: [number, number, number, number][] }
  | {
    type: 'shenlong'; start: number; lo: number[]; hi: number[]; sellLine: number[]; buyLine: number[]
    beltHi: number[]; beltLo: number[]; kind: (number | null)[]; sig: [number, number][]
  }
