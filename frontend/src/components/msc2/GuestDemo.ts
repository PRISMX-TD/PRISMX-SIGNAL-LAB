// 游客预览的演示数据（2026-12-19 起）：游客拿不到的那几样——走势历史、今日涨跌、技术面、基本面、今日财经、
// 结算记录——照样稿 02 仪表盘样稿/assets/demo.js 的那一套演示数据补上，让每张卡都是满的。
// 报价、多周期趋势、多空情绪、时段胜率、活跃信号这些公开快照里有的，一律用真的；演示的部分在卡上标「演示数据」，
// 抬头那句话也说清楚。走势用样稿同一个可复现的随机游走，终点对齐到真实现价，所以和报价接得上。
//
// Demo data for the guest preview: what a guest can't get (price history, today's change, technicals,
// fundamentals, today's calendar, settled results) is filled from the sample's demo set so every tile is
// complete. Everything the public snapshot has (quotes, trends, sentiment, win rates, live signals) stays
// real; demo parts carry a "Demo data" tag. The walk is the sample's reproducible one, anchored to the live price.
import type { FundBias, SentimentRatio, Signal, Trend, TrendDir } from '../../api/types'
import type { TechSummary } from '../charts/tech/techModel'
import type { RangeKey } from '../dash2/data'
import { TREND_TFS } from '../signals/SignalView'

/* ───────── 样稿的小工具 / the sample's helpers ───────── */
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function hash(str: string) {
  let h = 2166136261
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) }
  return h >>> 0
}
function gauss(r: () => number) { let u = 0, v = 0; while (u === 0) u = r(); while (v === 0) v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v) }

/* ───────── 品种画像（样稿 demo.js 的 SYMS，周期换成产品的 M1…H4）/ per-symbol profiles ───────── */
interface Profile {
  chg: number                 // 今日涨跌（比例）/ today's change as a ratio
  trend: number[]             // TREND_TFS 顺序，1 上 −1 下 0 平 / in TREND_TFS order
  tech: { rating: number; buy: number; neutral: number; sell: number }
  senti: number               // 看多的百分比 / % long
  fund: -1 | 0 | 1
}
const P: Record<string, Profile> = {
  XAUUSD: { chg: 0.0042, trend: [1, 1, 1, 1, 1, 0], tech: { rating: 1, buy: 12, neutral: 10, sell: 4 }, senti: 62, fund: 1 },
  XAGUSD: { chg: 0.0065, trend: [1, 1, 0, 1, 1, 1], tech: { rating: 1, buy: 11, neutral: 10, sell: 5 }, senti: 66, fund: 1 },
  EURUSD: { chg: -0.0034, trend: [-1, -1, -1, -1, -1, -1], tech: { rating: -1, buy: 5, neutral: 9, sell: 12 }, senti: 44, fund: 0 },
  GBPUSD: { chg: 0.0007, trend: [1, 1, -1, 0, 1, -1], tech: { rating: 0, buy: 8, neutral: 11, sell: 7 }, senti: 51, fund: 0 },
  USDJPY: { chg: 0.0018, trend: [0, -1, 1, 1, 1, 1], tech: { rating: 2, buy: 16, neutral: 7, sell: 3 }, senti: 38, fund: 1 },
  BTCUSD: { chg: 0.0127, trend: [1, 1, 1, 1, 1, 1], tech: { rating: 1, buy: 13, neutral: 9, sell: 4 }, senti: 58, fund: 0 },
  NAS100: { chg: -0.0049, trend: [-1, -1, -1, 0, -1, -1], tech: { rating: -1, buy: 6, neutral: 8, sell: 12 }, senti: 57, fund: -1 },
}
// 别的品种：按名字算出一份固定的画像，每次打开都一样 / other symbols: a fixed profile derived from the name
function profileOf(sym: string): Profile {
  const k = sym.toUpperCase().replace(/USDT$/, 'USD').replace(/[^A-Z0-9]/g, '')
  const hit = P[k] ?? P[k.slice(0, 6)]
  if (hit) return hit
  const r = rng(hash(k))
  const dir = r() < 0.55 ? 1 : -1
  const rating = Math.round((r() * 2 - 0.4) * dir)
  const buy = 6 + Math.floor(r() * 10), sell = 3 + Math.floor(r() * 9)
  return {
    chg: dir * (0.0008 + r() * 0.006),
    trend: TREND_TFS.map(() => { const x = r(); return x < 0.62 ? dir : x < 0.82 ? 0 : -dir }),
    tech: { rating: Math.max(-2, Math.min(2, rating)), buy: dir > 0 ? Math.max(buy, sell) : Math.min(buy, sell), neutral: 6 + Math.floor(r() * 6), sell: dir > 0 ? Math.min(buy, sell) : Math.max(buy, sell) },
    senti: Math.round(50 + dir * (4 + r() * 16)),
    fund: r() < 0.4 ? 0 : (dir as 1 | -1),
  }
}

/* ───────── 方向共振的四项 / the four confluence inputs ───────── */
const DIR: Record<number, TrendDir> = { 1: 'UP', [-1]: 'DOWN', 0: 'FLAT' } as Record<number, TrendDir>
export function demoTrend(sym: string): Trend {
  const p = profileOf(sym)
  return { symbol: sym, timeframes: Object.fromEntries(TREND_TFS.map((tf, i) => [tf, DIR[p.trend[i]]])) }
}
export function demoSenti(sym: string): SentimentRatio {
  const l = profileOf(sym).senti
  return { longPct: l, shortPct: 100 - l }
}
// useFactors 只读 all / band / counts.all：其余字段给空值 / useFactors only reads all, band and counts.all
export function demoTech(sym: string): TechSummary {
  const { rating, buy, neutral, sell } = profileOf(sym).tech
  const tally = { buy, neutral, sell }
  return {
    all: rating / 2, ma: null, osc: null, band: (rating + 2) as TechSummary['band'], maBand: null, oscBand: null,
    counts: { all: tally, ma: tally, osc: tally }, items: [], rsi: null, adx: null, trail: [], streak: 0, t: 0,
  } as unknown as TechSummary
}
export function demoFund(sym: string): FundBias {
  const f = profileOf(sym).fund
  return f > 0 ? 'bull' : f < 0 ? 'bear' : 'neutral'
}

/* ───────── 走势：样稿 demo.js 的 series()，终点对齐到真实现价 / the sample's walk, anchored to the live price ───────── */
const RANGES: Record<RangeKey, { n: number; step: number; amp: number; back: number }> = {
  '1H': { n: 60, step: 1, amp: 0.5, back: 0.18 }, '4H': { n: 48, step: 5, amp: 0.9, back: 0.45 },
  '1D': { n: 96, step: 15, amp: 1.5, back: 1 }, '1W': { n: 84, step: 120, amp: 3.4, back: 2.3 },
}
// 每个品种第一次看到的价当锚，之后不再动：走势不会每 4 秒重画一遍 / the first price seen is the anchor, so the walk stays put
const anchors: Record<string, number> = {}
const cache: Record<string, { t: number; v: number }[]> = {}
const T0 = Date.now()
function anchorOf(sym: string, px: number | null): number | null {
  if (anchors[sym] == null && px != null && Number.isFinite(px) && px > 0) anchors[sym] = px
  return anchors[sym] ?? null
}
export function demoSeries(sym: string, range: RangeKey, px: number | null): { t: number; v: number }[] {
  const anchor = anchorOf(sym, px)
  if (anchor == null) return []
  const key = `${sym}:${range}`
  if (cache[key]) return cache[key]
  const R = RANGES[range], chg = profileOf(sym).chg, open = anchor / (1 + chg), r = rng(hash(key)), sub = 4, N = R.n * sub
  const start = range === '1D' ? open : anchor * (1 - chg * R.back * (range === '1W' ? 0.6 : 1))
  const w = [0]
  for (let i = 1; i <= N; i++) w.push(w[i - 1] + gauss(r))
  const A = anchor * 0.0034 * R.amp / Math.sqrt(N)
  const out: { t: number; v: number }[] = []
  for (let k = 0; k < R.n; k++) {
    const i = k * sub + sub
    out.push({ t: T0 - (R.n - 1 - k) * R.step * 60000, v: start + (anchor - start) * (i / N) + (w[i] - (i / N) * w[N]) * A })
  }
  cache[key] = out
  return out
}
// 自选行情的迷你走势：1D 那条抽稀 / the rail sparkline: the 1D walk thinned out
export function demoSpark(sym: string, px: number | null): number[] {
  const s = demoSeries(sym, '1D', px)
  const out: number[] = []
  for (let i = 0; i < s.length; i += 3) out.push(s[i].v)
  if (px != null) out.push(px)
  return out
}
// 今日涨跌：现价对演示的开盘价 / today's change: live price against the demo open
export function demoDayChange(sym: string, px: number | null): { chg: number; pct: number } | null {
  const anchor = anchorOf(sym, px)
  if (anchor == null || px == null) return null
  const open = anchor / (1 + profileOf(sym).chg)
  return { chg: px - open, pct: (px - open) / open * 100 }
}

/* ───────── 今日财经（样稿 demo.js 的 EVENTS，时间相对打开页面那一刻）/ today's calendar, relative to page open ───────── */
export interface DemoEvent { id: string; at: number; ccy: string; key: string; imp: number; actual?: string; fcst?: string; prev?: string }
const EV: { id: string; inMin: number; ccy: string; key: string; imp: number; actual?: string; fcst?: string; prev?: string }[] = [
  { id: 'e5', inMin: -390, ccy: 'JPY', key: 'boj', imp: 3, actual: '0.75%', fcst: '0.75%' },
  { id: 'e4', inMin: -210, ccy: 'GBP', key: 'ukJobless', imp: 2, actual: '4.4%', fcst: '4.3%' },
  { id: 'e3', inMin: -95, ccy: 'EUR', key: 'euGdp', imp: 2, actual: '0.3%', fcst: '0.2%' },
  { id: 'e1', inMin: 42, ccy: 'USD', key: 'usCpi', imp: 3, fcst: '2.9%', prev: '3.0%' },
  { id: 'e2', inMin: 155, ccy: 'USD', key: 'fedSpeech', imp: 3 },
]
export const DEMO_EVENTS: DemoEvent[] = EV.map((e) => ({ ...e, at: T0 + e.inMin * 60000 }))

/* ───────── 最近结算的信号（样稿 guest.js 的 DONE）/ recently settled, the sample's DONE set ───────── */
export interface DemoDone { id: string; symbol: string; side: 'BUY' | 'SELL'; strategy: string; entry: number; exit: number; tp: boolean; mins: number; digits: number }
export const DEMO_DONE: DemoDone[] = [
  { id: 'd1', symbol: 'XAUUSD', side: 'BUY', strategy: '响尾蛇', entry: 4352.1, exit: 4366.1, tp: true, mins: 12, digits: 2 },
  { id: 'd2', symbol: 'GBPUSD', side: 'SELL', strategy: 'AIFT', entry: 1.33912, exit: 1.34062, tp: false, mins: 31, digits: 5 },
  { id: 'd3', symbol: 'BTCUSD', side: 'BUY', strategy: '响尾蛇', entry: 95210, exit: 96810, tp: true, mins: 60, digits: 2 },
  { id: 'd4', symbol: 'USDJPY', side: 'SELL', strategy: 'AIFT', entry: 152.86, exit: 152.31, tp: true, mins: 120, digits: 3 },
]

/* ───────── 演示信号：此刻一条活跃信号都没有时，焦点品种的信号卡用它（价位照样锁着）─────────
   方向跟着这个品种的演示画像，策略、盈亏比、有效期照样稿 SIGS；有效期到了就接着下一轮，一直是「进行中」。
   A demo signal for the focus symbol when there are no live signals at all (prices locked as usual). */
const SIG_P: Record<string, { strategy: string; rr: number; total: number }> = {
  XAUUSD: { strategy: '响尾蛇', rr: 2, total: 900 }, EURUSD: { strategy: '棱镜突破策略', rr: 1.7, total: 900 },
  USDJPY: { strategy: 'AIFT', rr: 1.5, total: 900 }, BTCUSD: { strategy: '响尾蛇', rr: 1.6, total: 1800 },
}
export const DEMO_SIG_PREFIX = 'demo-'
export function demoSignal(sym: string, now: number): Signal {
  const k = sym.toUpperCase().replace(/USDT$/, 'USD')
  const sp = SIG_P[k] ?? { strategy: 'AIFT', rr: 1.5 + (hash(k) % 6) / 10, total: 900 }
  const p = profileOf(sym)
  const dir = p.tech.rating + p.trend.reduce((a, b) => a + b, 0) >= 0 ? 'BUY' : 'SELL'
  const span = sp.total * 1000, phase = (now + (hash(k) % 600) * 1000) % span
  const born = now - Math.max(60_000, phase)
  return {
    id: `${DEMO_SIG_PREFIX}${sym}`, symbol: sym, side: dir, entry: null, stopLoss: null, takeProfit: null, indicator: sp.strategy,
    status: 'ACTIVE', createdAt: new Date(born).toISOString(), expireAt: new Date(born + span).toISOString(), result: 'PENDING', resolvedAt: null,
    locked: { rr: sp.rr, riskFrac: 1 / (1 + sp.rr) },
  } as Signal
}
