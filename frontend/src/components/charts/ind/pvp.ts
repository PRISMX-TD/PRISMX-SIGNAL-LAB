// PVP-R 周期成交量分布的计算：照用户给的 Pine v6 脚本「Periodic Volume Profile (Replica)」逐段移植。纯函数。
// · 细格：每个周期用固定大小 g 的价格格子（g = 上一个周期的高低差 ÷ (行数 × 4)），从价格 0 数起；
//   每根小周期 K 线把量平均分给它高低区间碰到的每一格（收涨全算涨、收跌全算跌、平盘各半），格子再按中心归到行。
// · POC = 最重的一行（相等取上面），价值区每次往量大的一侧并两行。
// · 新周期的价值区整个落在上一个里面时，两个分布合并重算。
// · POC / VAH / VAL 被后面的 K 线碰到即「已触及」。
// · 日 / 周 / 月另有一套独立累计，给表格和警报用。
// PVP-R periodic volume profile math, ported block by block from the user's Pine v6 script
// "Periodic Volume Profile (Replica)". Pure functions.
// · Fine lattice: each period works on price bins of a fixed size g (g = previous period's range ÷ (rows × 4)),
//   counted from price zero; a lower-timeframe bar puts an equal share of its volume into every bin its range
//   touches (up bar = all up, down bar = all down, flat = half and half); bins go to rows by their centre.
// · POC = heaviest row (ties go up); the value area grows two rows at a time towards the heavier pair.
// · A new period whose value area lies inside the previous one is merged with it and recomputed.
// · A level is mitigated by the first later bar that trades through it.
// · Day / week / month have their own accumulators, used by the table and the alerts.
import type { Candle } from '../../../api/types'
import { brokerBucketStart, isBrokerAnchored, minuteSource, parseInterval } from '../intervals'
import { inSession, parseSession } from './crp'
import { barSeconds, brokerDay, brokerMonth, brokerWeek, tfKeyFn } from './periods'

// ── 一个分布 / one profile ──
export interface GridOpt { ticks: boolean; rowSize: number; tick: number; vaPct: number }
// 量单位（小周期 K 线，或图上 K 线自己）：高、低、量、算涨的份额 / volume units (lower-timeframe bars, or chart bars): high, low, volume, up share
export interface Units { h: number[]; l: number[]; v: number[]; s: number[] }
// poc / vah / val 是价格；up / dn 是每行的涨跌量 / poc, vah, val are prices; up / dn hold each row's volume
export interface Prof { n: number; step: number; base: number; poc: number; vah: number; val: number; up: Float64Array; dn: Float64Array }

const MAX_ROWS = 500
const SUB = 4

export function gridOf(hi: number, lo: number, o: GridOpt): { n: number; step: number; base: number } {
  const rng = Math.max(hi - lo, o.tick)
  let n = Math.min(o.rowSize, MAX_ROWS)
  let step = rng / n
  let base = lo
  if (o.ticks) {
    step = o.rowSize * o.tick
    base = Math.floor(lo / step) * step
    n = Math.max(1, Math.ceil((hi - base) / step))
    if (n > MAX_ROWS) { n = MAX_ROWS; base = lo; step = rng / n }
  }
  return { n, step, base }
}
export const fineOf = (hi: number, lo: number, o: GridOpt) => gridOf(hi, lo, o).step / SUB

// ranges = 量单位的 [起, 止) 成对平铺（合并的周期、断开的时段会有几段）
// ranges = flat [from, to) pairs into the units (merged periods and split sessions have several)
export function profOf(U: Units, ranges: number[], hi: number, lo: number, g: number | null, o: GridOpt): Prof {
  const { n, step, base } = gridOf(hi, lo, o)
  const up = new Float64Array(n)
  const dn = new Float64Array(n)
  let gg = g == null || g <= 0 ? step / SUB : g
  if ((hi - lo) / gg > 60000) gg = (hi - lo) / 60000
  const m0 = Math.floor(lo / gg + 1e-9)
  const nf = Math.floor(hi / gg + 1e-9) - m0 + 1
  const du = new Float64Array(nf + 1)
  const dd = new Float64Array(nf + 1)
  for (let r = 0; r < ranges.length; r += 2) {
    for (let j = ranges[r]; j < ranges[r + 1]; j++) {
      const v = U.v[j]
      if (!(v > 0)) continue
      const i0 = Math.max(0, Math.min(nf - 1, Math.floor(U.l[j] / gg + 1e-9) - m0))
      const i1 = Math.max(i0, Math.min(nf - 1, Math.floor(U.h[j] / gg + 1e-9) - m0))
      const unit = v / (i1 - i0 + 1)
      const u = unit * U.s[j]
      const d = unit - u
      du[i0] += u
      du[i1 + 1] -= u
      dd[i0] += d
      dd[i1 + 1] -= d
    }
  }
  let ru = 0
  let rd = 0
  for (let i = 0; i < nf; i++) {
    ru += du[i]
    rd += dd[i]
    const r = Math.max(0, Math.min(n - 1, Math.floor(((m0 + i + 0.5) * gg - base) / step + 1e-9)))
    if (ru > 0) up[r] += ru
    if (rd > 0) dn[r] += rd
  }
  const tot = new Float64Array(n)
  let total = 0
  let best = -1
  let poc = 0
  for (let i = 0; i < n; i++) {
    const t = up[i] + dn[i]
    tot[i] = t
    total += t
    if (t >= best * (1 - 1e-9)) { best = Math.max(best, t); poc = i }
  }
  const [lo2, hi2] = valueArea(tot, poc, (total * o.vaPct) / 100)
  return { n, step, base, poc: base + (poc + 0.5) * step, vah: base + (hi2 + 1) * step, val: base + lo2 * step, up, dn }
}

// 价值区：上面两行之和与下面两行之和比，并入大的一边（相等往上；一边只剩一行就只算一行）；够数就停
// Value area: two rows above vs two rows below, take the bigger pair (ties go up; one row counts alone); stop once the target is reached
export function valueArea(tot: ArrayLike<number>, poc: number, target: number): [number, number] {
  const n = tot.length
  let lo = poc
  let hi = poc
  let acc = tot[poc] ?? 0
  while (acc < target && (lo > 0 || hi < n - 1)) {
    const above = hi < n - 1 ? tot[hi + 1] + (hi < n - 2 ? tot[hi + 2] : 0) : -1
    const below = lo > 0 ? tot[lo - 1] + (lo > 1 ? tot[lo - 2] : 0) : -1
    if (above >= below) { hi = Math.min(n - 1, hi + 2); acc += above } else { lo = Math.max(0, lo - 2); acc += below }
  }
  return [lo, hi]
}

// ── K 线帧：图上 K 线 + 图表左边还没加载的那段历史（由小周期 K 线合成）/ frames: chart bars plus the history left of the chart (built from lower-timeframe bars) ──
// i = 图上的 K 线下标，图表左边的是负数；u0[k]..u0[k+1] = 这一帧的量单位
// i = bar index on the chart, negative left of it; u0[k]..u0[k+1] = the frame's volume units
export interface Frames { t: number[]; o: number[]; h: number[]; l: number[]; c: number[]; i: number[]; u0: number[]; U: Units }

const newFrames = (): Frames => ({ t: [], o: [], h: [], l: [], c: [], i: [], u0: [0], U: { h: [], l: [], v: [], s: [] } })
const pushUnit = (U: Units, b: Candle) => { U.h.push(b.h); U.l.push(b.l); U.v.push(b.v ?? 0); U.s.push(b.c > b.o ? 1 : b.c < b.o ? 0 : 0.5) }
function pushFrame(F: Frames, b: Candle, i: number, units: Candle[] | null) {
  F.t.push(b.t); F.o.push(b.o); F.h.push(b.h); F.l.push(b.l); F.c.push(b.c); F.i.push(i)
  if (units && units.length) for (const u of units) pushUnit(F.U, u)
  else pushUnit(F.U, b)
  F.u0.push(F.U.v.length)
}
function truncFrames(F: Frames, n: number) {
  F.t.length = n; F.o.length = n; F.h.length = n; F.l.length = n; F.c.length = n; F.i.length = n
  F.u0.length = n + 1
  const m = F.u0[n]
  F.U.h.length = m; F.U.l.length = m; F.U.v.length = m; F.U.s.length = m
}

// 一段 K 线按 key 合成更大的 K 线 / fold bars into bigger ones by key
export function foldBars(src: Candle[], key: (t: number) => number): { b: Candle; src: Candle[] }[] {
  const out: { b: Candle; src: Candle[] }[] = []
  let cur = NaN
  for (const x of src) {
    const k = key(x.t)
    if (k !== cur) { cur = k; out.push({ b: { t: x.t, o: x.o, h: x.h, l: x.l, c: x.c, v: x.v ?? 0 }, src: [x] }); continue }
    const g = out[out.length - 1]
    if (x.h > g.b.h) g.b.h = x.h
    if (x.l < g.b.l) g.b.l = x.l
    g.b.c = x.c
    g.b.v += x.v ?? 0
    g.src.push(x)
  }
  return out
}

// ── 取数方案 / which bars to load ──
const RES: Record<string, number> = { m1: 60, m3: 180, m5: 300, m15: 900, m30: 1800, h1: 3600, h4: 14400 }
const NATIVE: Record<number, string> = { 60: '1', 300: '5', 900: '15', 3600: '60', 14400: '240' }
export interface LoadPlan {
  // 主要用的小周期；fold = 库里没有的 3 / 30 分钟要先合成 / the main lower timeframe; fold = 3m / 30m aren't stored and get folded first
  a: { code: string; sec: number; fold: number | null } | null
  // 更早的历史用的大一级周期 / a coarser timeframe for older history
  b: { code: string; sec: number } | null
  // true = 量单位就是图表 K 线（分辨率不低于图表周期，或轻量模式）/ true = chart bars are the volume units
  self: boolean
}
export function pvpPlan(res: string, light: boolean, interval: string): LoadPlan {
  const chart = barSeconds(interval)
  const auto = chart <= 60 ? chart : chart <= 900 ? 60 : chart <= 3600 ? 300 : chart <= 14400 ? 900 : chart <= 86400 ? 3600 : 14400
  const want = res === 'resChart' ? chart : RES[res] ?? auto
  const self = light || want >= chart
  let sec: number
  let fold: number | null = null
  if (self) {
    const p = parseInterval(interval)
    if (!p || p.unit !== 'min') return { a: null, b: null, self }
    sec = minuteSource(p.n) * 60
  } else if (NATIVE[want]) sec = want
  else { sec = want === 180 ? 60 : 900; fold = want }
  const code = NATIVE[sec]
  if (!code) return { a: null, b: null, self }
  const up = [900, 3600, 14400].find((s) => s > sec)
  return { a: { code, sec, fold }, b: up ? { code: NATIVE[up], sec: up } : null, self }
}

// ── 逐根推进的状态 / bar-by-bar state ──
export interface Period extends Prof {
  // 起止、触及都是帧下标 / start, end and mitigation are frame indices
  f0: number; f1: number; hi: number; lo: number; g: number | null
  pocMit: number | null; vahMit: number | null; valMit: number | null
}
export interface Acc {
  from: number; hi: number | null; lo: number; op: number; g: number | null
  pPc: number | null; pVH: number | null; pVL: number | null; eVH: number | null; eVL: number | null
}
interface State {
  acc: Acc[]; keys: number[]; pKey: number; was: boolean
  active: boolean; f0: number; f1: number; hi: number | null; lo: number; cur: number[]; last: number[]
  lastBars: number | null; g: number | null; hist: Period[]
}
export type PvpUnit = 'minute' | 'hour' | 'day' | 'week' | 'month' | 'custom' | 'rolling'
export interface EngineOpt extends GridOpt {
  unit: PvpUnit; mult: number; merge: boolean; keep: number; rollLen: number; ses: string; tz: string
}

const newAcc = (): Acc => ({ from: -1, hi: null, lo: 0, op: 0, g: null, pPc: null, pVH: null, pVL: null, eVH: null, eVL: null })
const newState = (): State => ({
  acc: [newAcc(), newAcc(), newAcc()], keys: [NaN, NaN, NaN], pKey: NaN, was: false,
  active: false, f0: -1, f1: -1, hi: null, lo: 0, cur: [], last: [], lastBars: null, g: null, hist: [],
})
const cloneState = (s: State): State => ({
  ...s, acc: s.acc.map((a) => ({ ...a })), keys: [...s.keys], cur: [...s.cur], last: [...s.last], hist: s.hist.map((p) => ({ ...p })),
})

export function periodKey(unit: PvpUnit, mult: number): (t: number) => number {
  if (unit === 'week') return (t) => Math.floor(brokerWeek(t) / mult)
  if (unit === 'month') return (t) => Math.floor(brokerMonth(t) / mult)
  if (unit === 'minute' || unit === 'hour') {
    const n = unit === 'hour' ? mult * 60 : mult
    if (n < 1440) return isBrokerAnchored(n) ? (t) => brokerBucketStart(n, t) : (t) => Math.floor(t / (n * 60))
    return (t) => Math.floor(brokerDay(t) / Math.max(1, Math.round(n / 1440)))
  }
  return (t) => Math.floor(brokerDay(t) / mult)
}
const ACC_KEYS = [brokerDay, brokerWeek, brokerMonth]

const extend = (r: number[], a: number, b: number) => {
  if (b <= a) return
  if (r.length && r[r.length - 1] === a) r[r.length - 1] = b
  else r.push(a, b)
}

// 日 / 周 / 月累计走一根 / one bar through a day / week / month accumulator
function accStep(a: Acc, isNew: boolean, F: Frames, k: number, o: GridOpt) {
  const from = F.u0[k]
  if (isNew && a.hi != null && from > a.from) {
    const p = profOf(F.U, [a.from, from], a.hi, a.lo, a.g, o)
    a.eVH = a.pVH
    a.eVL = a.pVL
    a.pPc = p.poc
    a.pVH = p.vah
    a.pVL = p.val
    a.g = fineOf(a.hi, a.lo, o)
    a.hi = null
  }
  if (a.hi == null) { a.from = from; a.hi = F.h[k]; a.lo = F.l[k]; a.op = F.o[k] } else {
    a.hi = Math.max(a.hi, F.h[k])
    a.lo = Math.min(a.lo, F.l[k])
  }
}

function step(S: State, F: Frames, k: number, o: EngineOpt, key: (t: number) => number, inSes: ((t: number) => boolean) | null) {
  const t = F.t[k]
  for (let j = 0; j < 3; j++) {
    const kk = ACC_KEYS[j](t)
    accStep(S.acc[j], kk !== S.keys[j], F, k, o)
    S.keys[j] = kk
  }
  if (o.unit === 'rolling') return
  const isSes = inSes != null
  const inS = isSes ? inSes(t) : true
  const pk = isSes ? 0 : key(t)
  const start = isSes ? inS && !S.was : pk !== S.pKey
  const close = S.active && (isSes ? !inS || start : start)
  S.was = inS
  S.pKey = pk
  if (close && S.cur.length && S.hi != null) {
    const p = profOf(F.U, S.cur, S.hi, S.lo, S.g, o)
    const q = S.hist[S.hist.length - 1]
    if (o.merge && q && S.last.length && p.val >= q.val && p.vah <= q.vah) {
      for (let r = 0; r < S.cur.length; r += 2) extend(S.last, S.cur[r], S.cur[r + 1])
      const hi = Math.max(q.hi, S.hi)
      const lo = Math.min(q.lo, S.lo)
      Object.assign(q, profOf(F.U, S.last, hi, lo, q.g, o), { f1: S.f1, hi, lo, pocMit: null, vahMit: null, valMit: null })
    } else {
      S.hist.push({ ...p, f0: S.f0, f1: S.f1, hi: S.hi, lo: S.lo, g: S.g, pocMit: null, vahMit: null, valMit: null })
      S.last = [...S.cur]
      while (S.hist.length > o.keep) S.hist.shift()
    }
    S.lastBars = F.i[S.f1] - F.i[S.f0] + 1
    S.g = fineOf(S.hi, S.lo, o)
    S.cur = []
    S.active = false
  }
  if (start || (!isSes && S.f0 < 0)) {
    S.active = true
    S.f0 = k
    S.hi = F.h[k]
    S.lo = F.l[k]
    S.cur = []
  }
  if (S.active && inS) {
    S.f1 = k
    S.hi = Math.max(S.hi ?? F.h[k], F.h[k])
    S.lo = Math.min(S.lo, F.l[k])
    extend(S.cur, F.u0[k], F.u0[k + 1])
  }
  const h = F.h[k]
  const l = F.l[k]
  for (const p of S.hist) {
    if (k <= p.f1) continue
    if (p.pocMit == null && l <= p.poc && h >= p.poc) p.pocMit = k
    if (p.vahMit == null && l <= p.vah && h >= p.vah) p.vahMit = k
    if (p.valMit == null && l <= p.val && h >= p.val) p.valMit = k
  }
}

// ── 引擎入口 / engine entry ──
export interface EngineIn {
  bars: Candle[]; interval: string
  // 小周期 K 线（主要的、更早的）；还没到时给 null / lower-timeframe bars (main, older); null while loading
  a: Candle[] | null; b: Candle[] | null; plan: LoadPlan
  // 缓存键：品种 / cache key: the symbol
  symbol: string
}
export interface VaBlock { cVH: number | null; cVL: number | null; pPc: number | null; pVH: number | null; pVL: number | null; eVH: number | null; eVL: number | null; op: number | null }
export interface EngineOut {
  F: Frames
  // 已走完的周期，旧到新 / completed periods, oldest first
  hist: Period[]
  // 进行中的周期（滚动模式 = 最近 N 根）/ the developing period (rolling mode = the last N bars)
  dev: (Prof & { i0: number }) | null
  lastBars: number | null
  // 日、周、月 / day, week, month
  va: VaBlock[]
  // 最后一根图上 K 线里有几根小周期 K 线 / lower-timeframe bars inside the last chart bar
  units: number
}

const hash = (h: number, b: Candle) => (h * 31 + Math.round(b.c * 1000) + Math.round(b.h * 7000) + Math.round(b.l * 13000) + Math.round((b.v ?? 0) * 10)) % 2147483647
const sigOf = (arr: Candle[] | null, end: number) => {
  if (!arr) return '-'
  let h = 7
  let n = 0
  for (const b of arr) { if (b.t >= end) break; h = hash(h, b); n++ }
  return `${n}.${h}`
}

interface Cached { F: Frames; S: State; n: number }
const cache = new Map<string, Cached>()
const CACHE_MAX = 10
export const resetPvpCache = () => cache.clear()

// 每次报价只有最后一根在变：它之前的全部推进结果缓存下来，只重走最后一根
// Only the last bar changes on a tick: everything before it is cached and just the last bar is stepped again
export function pvpEngine(x: EngineIn, o: EngineOpt): EngineOut | null {
  const { bars, interval, plan } = x
  const n = bars.length
  if (n === 0) return null
  const lastBar = bars[n - 1]
  const key = periodKey(o.unit, o.mult)
  const ses = o.unit === 'custom' ? parseSession(o.ses) : null
  const inSes = o.unit === 'custom' ? (t: number) => (ses ? inSession(t, ses, o.tz) : false) : null
  const chartKey = tfKeyFn(interval) ?? ((t: number) => t)
  const a = plan.a && x.a?.length ? x.a : null
  const b = plan.b && x.b?.length ? x.b : null
  const ck = [
    x.symbol, interval, plan.self, plan.a?.code, plan.a?.fold, plan.b?.code, o.ticks, o.rowSize, o.tick, o.vaPct, o.unit, o.mult, o.merge, o.keep, o.unit === 'custom' ? `${o.ses}@${o.tz}` : '',
    n, bars[0].t, sigOf(bars, lastBar.t), sigOf(a, lastBar.t), sigOf(b, lastBar.t),
  ].join('|')

  // 每一帧的小周期 K 线：先用主要的，没有就用更早那份（比图表周期小才行），再没有就是图上 K 线自己
  // A frame's lower-timeframe bars: the main ones, else the older set (only if finer than the chart), else the chart bar itself
  const chartSec = barSeconds(interval)
  const foldA = plan.a?.fold ? ((len: number) => (t: number) => Math.floor(t / len))(plan.a.fold) : null
  const unitsOf = (src: Candle[]) => (plan.self ? null : foldA ? foldBars(src, foldA).map((g) => g.b) : src)

  let c = cache.get(ck)
  if (!c) {
    const F = newFrames()
    // 图表左边的历史 / history left of the chart
    const t0 = bars[0].t
    const aFrom = a ? a[0].t : t0
    const preB = b ? b.filter((y) => y.t < aFrom && y.t < t0) : []
    const preA = a ? a.filter((y) => y.t < t0) : []
    const pre: { b: Candle; u: Candle[] | null; w: number }[] = []
    if (plan.b && plan.b.sec >= chartSec) for (const y of preB) pre.push({ b: y, u: null, w: plan.b.sec / chartSec })
    else for (const g of foldBars(preB, chartKey)) pre.push({ b: g.b, u: plan.self ? null : g.src, w: 1 })
    for (const g of foldBars(preA, chartKey)) pre.push({ b: g.b, u: unitsOf(g.src), w: 1 })
    let i = 0
    for (let k = pre.length - 1; k >= 0; k--) { i -= pre[k].w; pre[k].w = Math.round(i) }
    for (const y of pre) pushFrame(F, y.b, y.w, y.u)
    // 图上 K 线（最后一根除外）/ the chart bars, except the last
    let ka = 0
    let kb = 0
    for (let j = 0; j < n - 1; j++) {
      let u: Candle[] | null = null
      if (!plan.self) {
        const s = bars[j].t
        const e = bars[j + 1].t
        const take = (arr: Candle[] | null, k: number): [Candle[], number] => {
          const got: Candle[] = []
          if (arr) {
            while (k < arr.length && arr[k].t < s) k++
            for (; k < arr.length && arr[k].t < e; k++) got.push(arr[k])
          }
          return [got, k]
        }
        let got: Candle[]
        ;[got, ka] = take(a, ka)
        if (got.length) u = unitsOf(got)
        else if (plan.b && plan.b.sec < chartSec) { [got, kb] = take(b, kb); u = got }
      }
      pushFrame(F, bars[j], j, u)
    }
    const S = newState()
    for (let k = 0; k < F.t.length; k++) step(S, F, k, o, key, inSes)
    c = { F, S, n: F.t.length }
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!)
  } else {
    cache.delete(ck)
    truncFrames(c.F, c.n)
  }
  cache.set(ck, c)

  const F = c.F
  let u: Candle[] | null = null
  if (!plan.self && a) {
    // 只收这一根时间段里的（回放时不能把后面的数据算进来）/ only this bar's span (replay must not see later data)
    const kNow = chartKey(lastBar.t)
    const got: Candle[] = []
    for (let k = a.length - 1; k >= 0 && a[k].t >= lastBar.t; k--) if (chartKey(a[k].t) === kNow) got.push(a[k])
    u = unitsOf(got.reverse())
  }
  pushFrame(F, lastBar, n - 1, u)
  const S = cloneState(c.S)
  const last = F.t.length - 1
  step(S, F, last, o, key, inSes)

  let dev: EngineOut['dev'] = null
  if (o.unit === 'rolling') {
    let f0 = last
    let hi = -Infinity
    let lo = Infinity
    while (f0 >= 0 && F.i[f0] > n - 1 - o.rollLen) { hi = Math.max(hi, F.h[f0]); lo = Math.min(lo, F.l[f0]); f0-- }
    f0++
    dev = { ...profOf(F.U, [F.u0[f0], F.u0[last + 1]], hi, lo, null, o), i0: F.i[f0] }
  } else if (S.active && S.cur.length && S.hi != null) {
    dev = { ...profOf(F.U, S.cur, S.hi, S.lo, S.g, o), i0: F.i[S.f0] }
  }
  const va = S.acc.map((v): VaBlock => {
    const end = F.u0[last + 1]
    const p = v.hi != null && end > v.from ? profOf(F.U, [v.from, end], v.hi, v.lo, v.g, o) : null
    return { cVH: p?.vah ?? null, cVL: p?.val ?? null, pPc: v.pPc, pVH: v.pVH, pVL: v.pVL, eVH: v.eVH, eVL: v.eVL, op: v.hi != null ? v.op : null }
  })
  return { F, hist: S.hist, dev, lastBars: S.lastBars, va, units: u?.length ?? (plan.self ? 1 : 0) }
}

// ── 直方图：折成最多 dispRows 行、每行的长度（根数）、哪边占优、热度 / histogram: folded to at most dispRows rows; length in bars, side and heat per row ──
export interface HistRow { r0: number; r1: number; len: number; lenU: number; up: boolean; tr: number }
export function histRows(p: Prof, nBars: number, o: { mode: 'updown' | 'total' | 'delta'; lenPct: number; heatPeak: number; heatFall: number; dispRows: number }): HistRow[] {
  const nb = Math.min(p.n, o.dispRows)
  const at = (j: number) => Math.floor((j * p.n) / nb + 1e-9)
  const U = new Float64Array(nb)
  const D = new Float64Array(nb)
  let maxQ = 0
  let maxT = 0
  for (let j = 0; j < nb; j++) {
    for (let i = at(j); i < at(j + 1); i++) { U[j] += p.up[i]; D[j] += p.dn[i] }
    maxQ = Math.max(maxQ, o.mode === 'delta' ? Math.abs(U[j] - D[j]) : U[j] + D[j])
    maxT = Math.max(maxT, U[j] + D[j])
  }
  if (!(maxT > 0)) return []
  const lf = Math.max(1, ((nBars - 1) * o.lenPct) / 100)
  const span = Math.max(0, 97 - o.heatPeak)
  const out: HistRow[] = []
  for (let j = 0; j < nb; j++) {
    const t = U[j] + D[j]
    const q = o.mode === 'delta' ? Math.abs(U[j] - D[j]) : t
    const len = t > 0 ? Math.max(1, Math.ceil((maxQ > 0 ? q / maxQ : 0) * lf - 1e-9)) : 0
    const lenU = o.mode === 'updown' && t > 0 ? Math.round((len * U[j]) / t) : 0
    out.push({ r0: at(j), r1: at(j + 1), len, lenU, up: U[j] >= D[j], tr: Math.min(100, Math.max(0, Math.round(o.heatPeak + span * (1 - Math.pow(t / maxT, o.heatFall))))) })
  }
  return out
}
