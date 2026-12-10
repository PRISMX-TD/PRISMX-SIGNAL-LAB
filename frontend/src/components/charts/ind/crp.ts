// CRP 投影价位（照用户的 Pine v6 脚本移植）。
// 统计：看涨 K 线（收 > 开）与看跌 K 线（收 < 开）各取最近 N 根已收盘的大周期 K 线。
//   看涨：假突破 = 开 − 低，主行情 = 高 − 开；看跌相反。幅度按当根开盘价的比例记，再乘回本期开盘价。
//   Typical = 中位数，Average = 平均数，Both = 两者之间画成区域。
//   延伸位：±1.5 = 主行情超过 1.0 中位数的那些 K 线的中位数 / 平均数；±2.0 = 主行情超过 1.5 平均数的那些。
//   「Z-Score σ」= 旧算法：开盘价 × (1 ± k·σ)，σ = 最近 N 根 (收−开)/开 的总体标准差。
// 级别数值来自大周期自己的 K 线；「先假突破」和典型时间要知道高低点的先后与时刻，改用引擎周期（小一级）的 K 线逐根跟踪。
// 自定义时段：每段时段自己一套开盘价、级别和时间，样本是之前的同名时段。
// CRP projection levels (ported from the user's Pine v6 script).
// Statistics: the latest N closed HTF bullish bars (close > open) and N bearish bars (close < open).
//   Bullish: fake-out = open − low, run = high − open; bearish the other way round. Moves are kept as a
//   fraction of that bar's open and multiplied back onto this period's open.
//   Typical = median, Average = mean, Both = a zone between the two.
//   Extensions: ±1.5 = median / mean of the runs beyond the 1.0 median; ±2.0 = of the runs beyond the 1.5 mean.
//   "Z-Score σ" = the old engine: open × (1 ± k·σ), σ = population stdev of the last N (close − open) / open.
// Level values come from the HTF's own bars; "fake-out first" and typical times need the order and time of
// the high and low, so they track the engine timeframe's (lower) bars one by one.
// Custom sessions: each session gets its own open, levels and times, sampled from earlier sessions.
import type { Candle } from '../../../api/types'
import { brokerOffsetSec, parseInterval } from '../intervals'
import { periodEnd, periodRanges } from './math4'
import { barSeconds, tfKeyFn } from './periods'
import type { CompOut, IndCtx, IndExtras, Inputs } from './types'

// ── 统计 / statistics ──
// 一根已收盘的大周期 K 线（或一段时段）：上下幅度、涨跌、高低点先后（1 = 先低后高）、到高 / 低点用了几秒、相似键
// One closed HTF bar (or session): up / down move, direction, order of extremes (1 = low first), seconds to the high / low, similarity key
export interface CrpRec { up: number; dn: number; ret: number; dir: number; seq: number; tH: number; tL: number; key: number }
export interface CrpStat {
  fkMd: number | null; fkMn: number | null; rnMd: number | null; rnMn: number | null
  e1Md: number | null; e1Mn: number | null; e2Md: number | null; e2Mn: number | null
  tF: number | null; tR: number | null; n: number
}

// 中位数（偶数个取中间两个的平均，同 Pine）/ median (mean of the middle two for an even count, as Pine)
export function median(a: number[]): number | null {
  if (a.length === 0) return null
  const s = [...a].sort((x, y) => x - y)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const mean = (a: number[]): number | null => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null)

// 一边的统计：从 recs[end-1] 往前挑方向对的（相似键、先假突破可选），挑够 n 个为止
// One side's statistics: walk back from recs[end-1] taking matching bars (optionally same key / fake-out first) until n
export function crpSide(recs: CrpRec[], end: number, want: 1 | -1, opt: { n: number; key: number | null; seq: boolean; times: boolean }): CrpStat {
  const fk: number[] = []
  const rn: number[] = []
  const tf: number[] = []
  const tr: number[] = []
  for (let i = Math.min(end, recs.length) - 1; i >= 0 && fk.length < opt.n; i--) {
    const r = recs[i]
    if (r.dir !== want || (opt.key != null && r.key !== opt.key) || (opt.seq && r.seq !== want)) continue
    fk.push(want === 1 ? r.dn : r.up)
    rn.push(want === 1 ? r.up : r.dn)
    if (opt.times) { tf.push(want === 1 ? r.tL : r.tH); tr.push(want === 1 ? r.tH : r.tL) }
  }
  const rnMd = median(rn)
  const x1 = rnMd == null ? [] : rn.filter((v) => v > rnMd)
  const e1Mn = mean(x1)
  const x2 = e1Mn == null ? [] : rn.filter((v) => v > e1Mn)
  return {
    fkMd: median(fk), fkMn: mean(fk), rnMd, rnMn: mean(rn), e1Md: median(x1), e1Mn, e2Md: median(x2), e2Mn: mean(x2),
    tF: median(tf), tR: median(tr), n: fk.length,
  }
}

// σ：recs[end-len .. end-1] 涨跌幅的总体标准差，不到 2 个时 null / population stdev of the returns, null under two
export function crpSig(recs: CrpRec[], end: number, len: number): number | null {
  const e = Math.min(end, recs.length)
  const a = recs.slice(Math.max(0, e - len), e).map((r) => r.ret)
  if (a.length < 2) return null
  const m = a.reduce((x, y) => x + y, 0) / a.length
  return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / a.length)
}

const dirOf = (c: number, o: number) => (c > o ? 1 : c < o ? -1 : 0)

// 相似键（券商时间）：日内周期取开盘时刻（分钟），日线及以上取星期几
// Similarity key (broker time): the opening minute for intraday timeframes, else the weekday
export function crpKey(t: number, keyTime: boolean): number {
  const l = t + brokerOffsetSec(t)
  return keyTime ? Math.floor((((l % 86400) + 86400) % 86400) / 60) : (Math.floor(l / 86400) + 4) % 7
}

// 大周期自己的 K 线逐根成记录（没有先后与时刻）/ the HTF's own bars as records (no order or timing)
export function crpHtfRecs(htf: Candle[], keyTime: boolean): CrpRec[] {
  return htf.map((b) => ({
    up: b.o ? (b.h - b.o) / b.o : 0, dn: b.o ? (b.o - b.l) / b.o : 0, ret: b.o ? (b.c - b.o) / b.o : 0,
    dir: dirOf(b.c, b.o), seq: 0, tH: 0, tL: 0, key: crpKey(b.t, keyTime),
  }))
}

// 引擎：在小周期 K 线上逐根跟踪每一段（大周期的一根，或一段时段），段结束时成一条记录。
// starts 记下每段的开始时刻、开始前已有几条记录、相似键（统计用开始前的记录，所以不偷看）。
// Engine: track each span (one HTF bar, or one session) bar by bar on lower-timeframe bars, recording it
// when it ends. starts holds each span's start time, how many records existed before it and its key
// (statistics use only the records before, so nothing looks ahead).
export function crpEngine(bars: Candle[], isStart: (i: number) => boolean, inWin: (i: number) => boolean, keyTime: boolean) {
  const recs: CrpRec[] = []
  const starts: { t: number; end: number; key: number }[] = []
  let on = false
  let pO = 0, pH = 0, pL = 0, pT = 0, tH = 0, tL = 0, pKey = 0
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]
    const st = isStart(i)
    const w = inWin(i)
    if (on && (st || !w)) {
      const cl = bars[i - 1].c
      recs.push({
        up: pO ? (pH - pO) / pO : 0, dn: pO ? (pO - pL) / pO : 0, ret: pO ? (cl - pO) / pO : 0, dir: dirOf(cl, pO),
        seq: tL < tH ? 1 : tH < tL ? -1 : 0, tH: tH - pT, tL: tL - pT, key: pKey,
      })
      on = false
    }
    if (st) {
      on = true
      pO = b.o; pH = b.h; pL = b.l; pT = b.t; tH = b.t; tL = b.t
      pKey = crpKey(b.t, keyTime)
      starts.push({ t: b.t, end: recs.length, key: pKey })
    } else if (on && w) {
      if (b.h > pH) { pH = b.h; tH = b.t }
      if (b.l < pL) { pL = b.l; tL = b.t }
    }
  }
  return { recs, starts }
}

// ── 时区与时段 / time zones and sessions ──
export const CRP_TZS = ['UTC', 'UTC+8', 'UTC+9', 'UTC-5', 'America/New_York', 'America/Chicago', 'Europe/London', 'Europe/Berlin', 'Asia/Tokyo', 'Asia/Hong_Kong', 'Asia/Singapore', 'Asia/Kuala_Lumpur', 'Australia/Sydney']
const fmts = new Map<string, Intl.DateTimeFormat | null>()
const offCache = new Map<string, number>()

// 时区在 t（UTC 秒）时比 UTC 快多少秒；按小时缓存 / the zone's offset from UTC at t (s), cached per hour
export function tzOffset(tz: string, t: number): number {
  if (tz === 'UTC') return 0
  const m = /^UTC([+-]\d{1,2})$/.exec(tz)
  if (m) return Number(m[1]) * 3600
  const ck = `${tz}|${Math.floor(t / 3600)}`
  const hit = offCache.get(ck)
  if (hit != null) return hit
  let f = fmts.get(tz)
  if (f === undefined) {
    try { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }) } catch { f = null }
    fmts.set(tz, f)
  }
  if (!f) return 0
  const p: Record<string, number> = {}
  for (const x of f.formatToParts(new Date(Math.floor(t / 3600) * 3600_000))) if (x.type !== 'literal') p[x.type] = Number(x.value)
  const off = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) / 1000 - Math.floor(t / 3600) * 3600
  if (offCache.size > 5000) offCache.clear()
  offCache.set(ck, off)
  return off
}

// 'HH:mm'（某时区）/ 'HH:mm' in a time zone
export function crpHhmm(t: number, tz: string): string {
  const l = t + tzOffset(tz, t)
  const s = ((Math.floor(l) % 86400) + 86400) % 86400
  const p2 = (x: number) => String(x).padStart(2, '0')
  return `${p2(Math.floor(s / 3600))}:${p2(Math.floor((s % 3600) / 60))}`
}

// 'HHMM-HHMM' → 起止分钟；格式不对 null / start and end minutes; null when malformed
export function parseSession(s: string): { a: number; b: number } | null {
  const m = /^\s*(\d{2})(\d{2})\s*-\s*(\d{2})(\d{2})\s*$/.exec(s)
  if (!m) return null
  const [h1, m1, h2, m2] = m.slice(1).map(Number)
  if (h1 > 23 || h2 > 24 || m1 > 59 || m2 > 59) return null
  return { a: h1 * 60 + m1, b: h2 * 60 + m2 }
}

// K 线开盘时刻是否落在时段里（跨午夜的时段也行；起止相同 = 全天）/ is t inside the session (overnight works; equal ends = all day)
export function inSession(t: number, ses: { a: number; b: number }, tz: string): boolean {
  const l = t + tzOffset(tz, t)
  const mn = Math.floor((((l % 86400) + 86400) % 86400) / 60)
  if (ses.a === ses.b) return true
  return ses.a < ses.b ? mn >= ses.a && mn < ses.b : mn >= ses.a || mn < ses.b
}

// ── 计算 / compute ──
const TF_CODES: Record<string, string> = { m5: '5', m15: '15', h1: '60', h4: '240', d1: 'D', w1: 'W', mn1: 'M' }
const TF_TEXT: Record<string, string> = { h1: '1H', h4: '4H', d1: '1D', w1: '1W', mn1: '1M' }
const SIZES: Record<string, number> = { tiny: 9, small: 11, normal: 13, large: 16, huge: 20 }
const PERIODS = 60
const SES_NAMES = ['Asia', 'London', 'New York']

interface Model {
  pre: string; o: number; h: number; l: number; c: number; b: number; t0: number; tEnd: number | null
  bull: CrpStat | null; bear: CrpStat | null; sig: number | null; e: number
}
// 级别：k 倍数，p1 / p2 两个统计值（不同就是区域），样式键，典型时间（秒），槽位
// A level: multiple k, two statistics p1 / p2 (a zone when they differ), style key, typical time (s), slot
interface Lvl { k: number; p1: number | null; p2: number | null; st: 'open' | 'l05' | 'l10' | 'lExt'; tOff: number | null }

const num = (inp: Inputs, k: string) => Number(inp[k])
const str = (inp: Inputs, k: string) => String(inp[k])

function barsOf(ctx: IndCtx, code: string): Candle[] | null {
  const pI = parseInterval(ctx.interval)
  const pC = parseInterval(code)
  if (pI && pC && pI.unit === pC.unit && pI.n === pC.n) return ctx.bars
  return ctx.symbol && ctx.other ? ctx.other(ctx.symbol, code) : null
}

// 级别正负号文字：0 / +1.0 / −0.5 / sign text
export const crpKeyTxt = (k: number) => (k === 0 ? '0' : `${k > 0 ? '+' : '−'}${Math.abs(k).toFixed(1)}`)

export function crpCompute(ctx: IndCtx, inp: Inputs): CompOut {
  const { bars, interval, digits } = ctx
  const n = bars.length
  if (n === 0) return {}
  const tfOpt = str(inp, 'tf')
  const code = TF_CODES[tfOpt] ?? 'D'
  const key = tfKeyFn(code)
  const chartSec = barSeconds(interval)
  if (!key || barSeconds(code) < chartSec) return {}
  const keyTime = barSeconds(code) < 86400
  const zLen = Math.max(5, num(inp, 'crpSamples'))
  const nUse = str(inp, 'calcMode') === 'crpLight' ? Math.max(10, Math.round(zLen / 2)) : zLen
  const sim = inp.simOn === true
  const fakeFirst = inp.fakeFirst === true
  const showTT = inp.showTT === true
  const native = str(inp, 'lvlEngine') !== 'crpZ'
  const style = str(inp, 'statStyle')
  const last = n - 1

  // 大周期 K 线的记录 / HTF bar records
  const htf = barsOf(ctx, code)
  const hRecs = htf ? crpHtfRecs(htf, keyTime) : []
  const hIdx = new Map<number, number>()
  htf?.forEach((b, j) => hIdx.set(key(b.t), j))
  // 引擎周期：比大周期大就用大周期 / engine timeframe, capped at the HTF
  let eng: ReturnType<typeof crpEngine> | null = null
  const eStart = new Map<number, { t: number; end: number; key: number }>()
  if (fakeFirst || showTT) {
    let eCode = TF_CODES[str(inp, 'engTf')] ?? '60'
    if (barSeconds(eCode) > barSeconds(code)) eCode = code
    const eb = barsOf(ctx, eCode)
    if (eb) {
      eng = crpEngine(eb, (i) => i === 0 || key(eb[i].t) !== key(eb[i - 1].t), () => true, keyTime)
      for (const s of eng.starts) eStart.set(key(s.t), s)
    }
  }

  const pre = TF_TEXT[tfOpt] ?? code
  const ranges = periodRanges(bars, key).slice(-PERIODS)
  const ps: Model[] = ranges.map(([s, e]) => {
    let h = -Infinity
    let l = Infinity
    for (let i = s; i <= e; i++) { if (bars[i].h > h) h = bars[i].h; if (bars[i].l < l) l = bars[i].l }
    return { pre, o: bars[s].o, h, l, c: bars[e].c, b: s, e, t0: bars[s].t, tEnd: periodEnd(code, bars[s].t), bull: null, bear: null, sig: null }
  })
  const np = ps.length
  if (np === 0) return {}
  // 只给要画的那几期算统计 / statistics only for the periods drawn
  const need = Math.max(num(inp, 'nCandles'), num(inp, 'histModels'))
  for (let p = Math.max(0, np - need); p < np; p++) {
    const m = ps[p]
    const pk = key(m.t0)
    const j = hIdx.get(pk)
    const es = eStart.get(pk)
    const eOpt = es && eng ? { n: nUse, key: sim ? es.key : null, seq: fakeFirst, times: true } : null
    const eBull = eOpt ? crpSide(eng!.recs, es!.end, 1, eOpt) : null
    const eBear = eOpt ? crpSide(eng!.recs, es!.end, -1, eOpt) : null
    if (fakeFirst) {
      m.bull = eBull; m.bear = eBear; m.sig = es && eng ? crpSig(eng.recs, es.end, zLen) : null
    } else if (j != null) {
      const hOpt = { n: nUse, key: sim ? hRecs[j].key : null, seq: false, times: false }
      m.bull = { ...crpSide(hRecs, j, 1, hOpt), tF: eBull?.tF ?? null, tR: eBull?.tR ?? null }
      m.bear = { ...crpSide(hRecs, j, -1, hOpt), tF: eBear?.tF ?? null, tR: eBear?.tR ?? null }
      m.sig = crpSig(hRecs, j, zLen)
    }
  }

  // 级别 / levels
  const extMode = str(inp, 'extMode')
  const levels = (m: Model): Lvl[] => {
    const out: Lvl[] = []
    const o = m.o
    const fIn = (md: number | null, mn: number | null, k: number) => (native ? (style === 'crpAverage' ? mn : md) : m.sig == null ? null : k * m.sig)
    const fOut = (md: number | null, mn: number | null, k: number) => (native ? (style === 'crpTypical' ? md : mn) : m.sig == null ? null : k * m.sig)
    const px = (sgn: number, v: number | null) => (v == null ? null : o * (1 + sgn * v))
    if (inp.showOpen !== false) out.push({ k: 0, p1: o, p2: o, st: 'open', tOff: null })
    const b = m.bull
    const e = m.bear
    if (inp.bullOn !== false && b) {
      out.push({ k: -0.5, p1: px(-1, fIn(b.fkMd, b.fkMn, 0.5)), p2: px(-1, fOut(b.fkMd, b.fkMn, 0.5)), st: 'l05', tOff: b.tF })
      const up1 = px(1, fIn(b.rnMd, b.rnMn, 1))
      out.push({ k: 1, p1: up1, p2: px(1, fOut(b.rnMd, b.rnMn, 1)), st: 'l10', tOff: b.tR })
      if (extMode === 'crpAlways' || (extMode === 'crpAfterBreak' && up1 != null && m.h >= up1)) {
        out.push({ k: 1.5, p1: px(1, fIn(b.e1Md, b.e1Mn, 1.5)), p2: px(1, fOut(b.e1Md, b.e1Mn, 1.5)), st: 'lExt', tOff: null })
        out.push({ k: 2, p1: px(1, fIn(b.e2Md, b.e2Mn, 2)), p2: px(1, fOut(b.e2Md, b.e2Mn, 2)), st: 'lExt', tOff: null })
      }
    }
    if (inp.bearOn !== false && e) {
      out.push({ k: 0.5, p1: px(1, fIn(e.fkMd, e.fkMn, 0.5)), p2: px(1, fOut(e.fkMd, e.fkMn, 0.5)), st: 'l05', tOff: e.tF })
      const dn1 = px(-1, fIn(e.rnMd, e.rnMn, 1))
      out.push({ k: -1, p1: dn1, p2: px(-1, fOut(e.rnMd, e.rnMn, 1)), st: 'l10', tOff: e.tR })
      if (extMode === 'crpAlways' || (extMode === 'crpAfterBreak' && dn1 != null && m.l <= dn1)) {
        out.push({ k: -1.5, p1: px(-1, fIn(e.e1Md, e.e1Mn, 1.5)), p2: px(-1, fOut(e.e1Md, e.e1Mn, 1.5)), st: 'lExt', tOff: null })
        out.push({ k: -2, p1: px(-1, fIn(e.e2Md, e.e2Mn, 2)), p2: px(-1, fOut(e.e2Md, e.e2Mn, 2)), st: 'lExt', tOff: null })
      }
    }
    return out
  }

  // 时间 → K 线下标（可带小数；最新一根之后按图表周期往右推）/ time → bar index (fractional; extrapolated past the newest bar)
  const idxOf = (t: number): number => {
    if (t >= bars[last].t) return last + (t - bars[last].t) / chartSec
    if (t <= bars[0].t) return 0
    let lo = 0
    let hi = last
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (bars[mid].t <= t) lo = mid; else hi = mid - 1 }
    return lo + Math.min(1, (t - bars[lo].t) / chartSec)
  }

  const dg = Math.max(0, Math.min(8, digits))
  const showPx = inp.showPx !== false
  const prefixTf = inp.prefixTf !== false
  const zoneEdges = inp.zoneEdges === true
  const lblSize = SIZES[str(inp, 'lblSize')] ?? 11
  const ttDisp = str(inp, 'ttDisp')
  const ttFull = str(inp, 'ttSpan') === 'ttFullRange'
  const ttTz = str(inp, 'ttTz')
  const x: Required<Pick<IndExtras, 'rects' | 'segs' | 'labels'>> = { rects: [], segs: [], labels: [] }

  // 第一次碰到某价位的 K 线（本期内）/ first bar reaching a level within the model's span
  const tapOf = (m: Model, k: number, p: number, end: number): number | null => {
    for (let i = m.b; i <= end; i++) if (k > 0 ? bars[i].h >= p : bars[i].l <= p) return i
    return null
  }

  // x1 / x2 起止；lbl 画标签与典型时间；uni 统一样式；taps 非空 = 各级从第一次触碰画起（没碰到只画在面板 xPanel 起）
  // x1 / x2 span; lbl draws labels and typical times; uni = uniform style; taps = start each level at its first touch (untouched: from xPanel)
  const drawModel = (m: Model, x1: number, x2: number, lbl: boolean, uni: boolean, tapEnd: number | null, xPanel: number, forcePre: boolean) => {
    const lv = levels(m).filter((L) => L.p1 != null)
    let lo = Infinity
    let hi = -Infinity
    for (const L of lv) { lo = Math.min(lo, L.p1!); hi = Math.max(hi, L.p1!) }
    for (const L of lv) {
      const p1 = L.p1!
      let xa = x1
      if (tapEnd != null && L.k !== 0) xa = tapOf(m, L.k, p1, tapEnd) ?? xPanel
      const c = L.k === 0 ? 'p:open' : uni ? 'p:uni' : `p:${L.st}`
      const zone = L.p2 != null && L.p2 !== p1
      if (!zone) x.segs.push({ i1: xa, p1, i2: x2, p2: p1, color: c })
      else {
        x.rects.push({ i1: xa, i2: x2, top: Math.max(p1, L.p2!), bottom: Math.min(p1, L.p2!), fill: uni ? 'f:zUni' : `f:z${L.st.slice(1)}`, back: true, ctr: true })
        if (zoneEdges) for (const p of [p1, L.p2!]) x.segs.push({ i1: xa, p1: p, i2: x2, p2: p, color: c })
      }
      const tt = showTT && L.tOff != null ? m.t0 + L.tOff : null
      if (lbl) {
        const reached = L.k > 0 ? m.h >= p1 : L.k < 0 ? m.l <= p1 : false
        const nTxt = L.k === 0 && m.bull && m.bear ? `  n ${m.bull.n}↑ / ${m.bear.n}↓` : ''
        const text = (prefixTf || forcePre ? `${m.pre} ` : '') + crpKeyTxt(L.k) + (showPx ? `  (${p1.toFixed(dg)})` : '') + (reached ? ' ✓' : '')
          + (tt != null && ttDisp !== 'ttLine' ? `  ${crpHhmm(tt, ttTz)}` : '') + nTxt
        x.labels.push({ i: x2, p: p1, text, color: c, align: 'left', size: lblSize })
      }
      if (lbl && tt != null && ttDisp !== 'ttLabel') {
        const xt = idxOf(tt)
        x.segs.push({ i1: xt, p1: ttFull ? lo : m.o, i2: xt, p2: ttFull ? hi : p1, color: 'p:tt' })
        if (inp.ttTag !== false) x.labels.push({ i: xt, p: p1, text: crpHhmm(tt, ttTz), color: 'p:tt', align: 'center', pos: L.k > 0 ? 'above' : 'below', size: 9 })
      }
    }
  }

  const cur = ps[np - 1]
  const uni = str(inp, 'lvlStyle') === 'uniform'
  const offMin = num(inp, 'offMin')
  const dist = num(inp, 'dist')
  if (str(inp, 'crpMode') === 'legacy') {
    const hist = num(inp, 'histModels')
    for (let p = Math.max(0, np - hist); p < np; p++) {
      const m = ps[p]
      const isLast = p === np - 1
      const xs = idxOf(m.t0 + offMin * 60)
      const xe = isLast && str(inp, 'projTo') === 'crpCurBar' ? last + dist : m.tEnd != null ? idxOf(m.tEnd) : last
      drawModel(m, xs, xe, isLast, false, null, xs, false)
    }
  } else {
    // 大周期 K 线面板 / the HTF candle panel
    const cw = Math.max(1, num(inp, 'candleW'))
    const step = 2 * cw + Math.max(0, num(inp, 'spacing'))
    const base = last + dist
    const first = Math.max(0, np - num(inp, 'nCandles'))
    const cnt = np - first
    const anchor = str(inp, 'leftAnchor')
    let top = -Infinity
    let bot = Infinity
    for (let i = 0; i < cnt; i++) {
      const p = first + i
      const m = ps[p]
      const cx = base + cw + i * step
      const up = m.c >= m.o
      const hiB = Math.max(m.o, m.c)
      const loB = Math.min(m.o, m.c)
      x.rects.push({ i1: cx - cw, i2: cx + cw, top: hiB, bottom: loB, fill: up ? (inp.hollow === true ? undefined : 'f:bodyUp') : (inp.hollow === true ? undefined : 'f:bodyDn'), stroke: up ? 'f:brdUp' : 'f:brdDn', ctr: true })
      x.segs.push({ i1: cx, p1: m.h, i2: cx, p2: hiB, color: up ? 'f:wkUp' : 'f:wkDn' })
      x.segs.push({ i1: cx, p1: loB, i2: cx, p2: m.l, color: up ? 'f:wkUp' : 'f:wkDn' })
      top = Math.max(top, m.h)
      bot = Math.min(bot, m.l)
      if (inp.project !== false && str(inp, 'applyTo') === 'all' && p < np - 1) {
        const xo = str(inp, 'anchorTo') === 'all' && anchor !== 'panel' ? m.b : cx - cw
        drawModel(m, xo, cx + cw, false, uni, null, cx - cw, false)
      }
    }
    const lastCx = base + cw + (cnt - 1) * step
    if (inp.project !== false) {
      const xPanel = lastCx - cw
      const xStart = anchor === 'panel' ? xPanel : cur.b + Math.round((offMin * 60) / chartSec)
      drawModel(cur, xStart, lastCx + cw + num(inp, 'rExt'), true, uni, anchor === 'tap' ? last : null, xPanel, false)
    }
    if (inp.tfLabel !== false) {
      const above = str(inp, 'tlPos') !== 'below'
      x.labels.push({
        i: base + Math.floor((cnt * step) / 2), p: above ? top : bot, text: pre, color: 'f:tl', align: 'center', pos: above ? 'above' : 'below',
        size: SIZES[str(inp, 'tlSize')] ?? 16, cd: inp.countdown !== false ? cur.tEnd ?? undefined : undefined,
      })
    }
  }

  // 自定义时段：各自的开盘价、级别和时间，从时段开始画到时段结束（只画最近一段）
  // Custom sessions: their own open, levels and times, drawn from session start to end (latest one only)
  if (chartSec < 86400) {
    for (let s = 1; s <= 3; s++) {
      if (inp[`sesOn${s}`] !== true) continue
      const ses = parseSession(str(inp, `sesTime${s}`))
      if (!ses) continue
      const tz = str(inp, `sesTz${s}`)
      const inS = (t: number) => inSession(t, ses, tz)
      let st = -1
      for (let i = last; i >= 0; i--) if (inS(bars[i].t) && (i === 0 || !inS(bars[i - 1].t))) { st = i; break }
      if (st < 0) continue
      let h = -Infinity
      let l = Infinity
      let e = st
      for (let i = st; i <= last && inS(bars[i].t); i++) { e = i; if (bars[i].h > h) h = bars[i].h; if (bars[i].l < l) l = bars[i].l }
      const t0 = bars[st].t
      const day = t0 + tzOffset(tz, t0)
      let tEnd = Math.floor(day / 86400) * 86400 + ses.b * 60 - tzOffset(tz, t0)
      if (tEnd <= t0) tEnd += 86400
      const name = String(inp[`sesName${s}`] ?? '').trim() || SES_NAMES[s - 1]
      const m: Model = { pre: name, o: bars[st].o, h, l, c: bars[e].c, b: st, e, t0, tEnd, bull: null, bear: null, sig: null }
      const sb = barsOf(ctx, TF_CODES[str(inp, 'sesTf')] ?? '15')
      if (sb) {
        const se = crpEngine(sb, (i) => inS(sb[i].t) && (i === 0 || !inS(sb[i - 1].t)), (i) => inS(sb[i].t), false)
        let ss: (typeof se.starts)[number] | undefined
        for (const z of se.starts) if (z.t < t0 + chartSec) ss = z
        if (ss) {
          const opt = { n: nUse, key: sim ? ss.key : null, seq: fakeFirst, times: true }
          m.bull = crpSide(se.recs, ss.end, 1, opt)
          m.bear = crpSide(se.recs, ss.end, -1, opt)
          m.sig = crpSig(se.recs, ss.end, zLen)
        }
      }
      drawModel(m, idxOf(t0), idxOf(tEnd), true, false, null, idxOf(t0), true)
    }
  }
  return { __x: x }
}
