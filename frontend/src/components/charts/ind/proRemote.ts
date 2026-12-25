// PRO 指标（HY / SL / KP）的公式只在后端（backend/app/services/pro_indicators.py），这里只负责取结果：
// 图上算指标是同步的，第一次要时返回 null 并把 K 线发过去，结果到了通知引擎重算；没到之前沿用上一份。
//   · 换品种 / 周期 / 参数、左拖加载了历史、新 K 线收盘：发整段；
//   · 盘中跳动：HY 和 KP 只看已收盘的 K 线，不用问；SL 最近几十根会变，每 3 秒发一次最后一小段接着算；
//   · 每个图表一份，请求一个接一个，永远用发送那一刻最新的 K 线。
// The formulas for the PRO indicators live only on the backend; this fetches their results. Indicator
// compute is synchronous: the first ask returns null and posts the bars, and the engine is told to
// recompute when the answer lands; until then the previous answer stays.
//   · symbol / interval / input changes, older history, a closed bar: post the whole series;
//   · ticks: HY and KP only use closed bars, so nothing; SL's latest bars move, so its short tail goes
//     every 3 s and continues from the known values;
//   · one instance per chart, one request at a time, always with the bars as they are when sending.
import { chartApi, ApiHttpError } from '../../../api/client'
import type { Candle, ProIndItem, ProIndResult, ProIndicatorsIn } from '../../../api/types'

// 与后端 routers/chart_pro.py 的 MAX_BARS 一致 / keep in step with the backend's MAX_BARS
export const MAX_BARS = 20_000
const TICK_MS = 3000
const GAP_MS = 250
const RETRY_MIN_MS = 2000
const RETRY_MAX_MS = 60_000

interface Entry {
  item: ProIndItem
  gen: number
  res: ProIndResult | null
  // 这份结果对应的 K 线：首尾时间、根数、已收盘部分与最后一根的校验值
  // The bars behind the result: first / last time, count, checksums of the closed part and the last bar
  t0: number
  tLast: number
  n: number
  closed: number
  last: number
  tickAt: number
}

export interface ProRemote {
  /** 一轮重算开始；这一轮没再要的指标之后就不取了 / a recompute starts; indicators not asked for again are dropped */
  begin(scope: string): void
  /** off = 结果第 0 项对应 bars 的第几根 / off = the bar index of the result's item 0 */
  get(item: ProIndItem, bars: Candle[]): { res: ProIndResult; off: number } | null
  reset(): void
}

const mix = (h: number, v: number) => Math.imul(h ^ Math.round((v % 1e4) * 1e5), 16777619)
function sum(bars: readonly Candle[], from: number, to: number): number {
  let h = 2166136261
  for (let i = from; i < to; i++) { const b = bars[i]; h = mix(mix(mix(mix(h, b.o), b.h), b.l), b.c) }
  return h
}
// 从第几根开始发：超过上限时按整千跳，免得每来一根起点就变 / first bar to send; steps by thousands past the cap
const baseOf = (len: number) => (len <= MAX_BARS ? 0 : Math.ceil((len - MAX_BARS) / 1000) * 1000)
function indexOfTime(bars: readonly Candle[], t: number): number {
  let a = 0
  let b = bars.length - 1
  while (a <= b) {
    const m = (a + b) >> 1
    if (bars[m].t === t) return m
    if (bars[m].t < t) a = m + 1; else b = m - 1
  }
  return -1
}
// 最后一根变动时，SL 往前多少根会跟着变；接着算还要再往前带多少根（后端 shenlong_reach）
// How far back SL moves when the last bar does; and how many earlier bars a continued run needs
const slBack = (period: number) => 2 * Math.floor(period / 2)
const slReach = (period: number) => Math.max(slBack(period), 20) + 1

function body(bars: readonly Candle[], from: number, items: ProIndItem[]): ProIndicatorsIn {
  const o: number[] = []; const h: number[] = []; const l: number[] = []; const c: number[] = []
  for (let i = from; i < bars.length; i++) { const b = bars[i]; o.push(b.o); h.push(b.h); l.push(b.l); c.push(b.c) }
  return { o, h, l, c, items }
}

export function createProRemote(
  notify: () => void,
  post: (b: ProIndicatorsIn) => Promise<{ items: ProIndResult[] }> = chartApi.proIndicators,
): ProRemote {
  const entries = new Map<string, Entry>()
  let scope = ''
  let gen = 0
  let run = 0
  let bars: Candle[] = []
  let busy = false
  let nextAt = 0
  let fails = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let queued = false

  const wake = (ms: number) => {
    if (timer != null) clearTimeout(timer)
    timer = setTimeout(() => { timer = null; pump() }, Math.max(0, ms))
  }

  const reset = () => {
    entries.clear()
    run++
    busy = false
    bars = []
    if (timer != null) { clearTimeout(timer); timer = null }
  }

  function send(from: number, base: number, list: Entry[], tail: boolean) {
    const items = list.map((e) => {
      if (!tail || e.item.type !== 'shenlong' || e.res?.type !== 'shenlong') return e.item
      const k = from - base + slReach(e.item.period) - 1
      return { ...e.item, seed: [e.res.beltHi[k - e.res.start], e.res.beltLo[k - e.res.start]] as [number, number] }
    })
    const n = bars.length - base
    const mark = {
      t0: bars[base].t, tLast: bars[bars.length - 1].t, n,
      closed: sum(bars, base, bars.length - 1), last: sum(bars, bars.length - 1, bars.length),
    }
    const mine = run
    busy = true
    for (const e of list) e.tickAt = Date.now() + TICK_MS
    post(body(bars, from, items)).then((r) => {
      if (mine !== run) return
      list.forEach((e, i) => {
        const got = r.items[i]
        e.res = tail ? splice(e.res, got, from - base) : got
        Object.assign(e, mark)
      })
      fails = 0
      nextAt = Date.now() + GAP_MS
      busy = false
      notify()
      wake(GAP_MS)
    }).catch((err: unknown) => {
      if (mine !== run) return
      busy = false
      const status = err instanceof ApiHttpError ? err.status : 0
      // 不是 PRO 了：图上那份也撤掉 / no longer PRO: take the drawn result away too
      if (status === 403) { entries.forEach((e) => { e.res = null }); notify() }
      const wait = status >= 400 && status < 500 && status !== 429 ? RETRY_MAX_MS : Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** fails)
      fails++
      nextAt = Date.now() + wait
      wake(wait)
    })
  }

  function pump() {
    if (busy || bars.length === 0) return
    const now = Date.now()
    if (now < nextAt) { wake(nextAt - now); return }
    const base = baseOf(bars.length)
    const n = bars.length - base
    const full: Entry[] = []
    let tail: { e: Entry; from: number } | null = null
    let later = Infinity
    let closed: number | null = null
    let last: number | null = null
    for (const [k, e] of entries) {
      if (e.gen !== gen) { entries.delete(k); continue }
      const kept = e.res != null && bars[base].t === e.t0 && n >= e.n
        && (n === e.n ? (closed ??= sum(bars, base, bars.length - 1)) : sum(bars, base, base + e.n - 1)) === e.closed
      if (!kept) { full.push(e); continue }
      if (n === e.n) {
        // 只有最后一根动了 / only the forming bar moved
        if (e.item.type !== 'shenlong' || (last ??= sum(bars, bars.length - 1, bars.length)) === e.last) continue
        if (now < e.tickAt) { later = Math.min(later, e.tickAt - now); continue }
      } else if (e.item.type !== 'shenlong') { full.push(e); continue }
      const period = (e.item as { period: number }).period
      const from = e.n - 1 - slBack(period) - slReach(period)
      if (from < 0) full.push(e)
      else tail ??= { e, from: base + from }
    }
    if (full.length) send(base, base, full.slice(0, 8), false)
    else if (tail) send(tail.from, base, [tail.e], true)
    else if (later < Infinity) wake(later)
  }

  return {
    reset,
    begin(s) {
      if (s !== scope) { reset(); scope = s; nextAt = 0; fails = 0 }
      gen++
    },
    get(item, b) {
      bars = b
      const k = JSON.stringify(item)
      let e = entries.get(k)
      if (!e) { e = { item, gen, res: null, t0: 0, tLast: 0, n: 0, closed: 0, last: 0, tickAt: 0 }; entries.set(k, e) }
      e.gen = gen
      // 等这一轮所有指标都要过了再发，合成一个请求 / wait for the whole pass, then send one request
      if (!queued) { queued = true; setTimeout(() => { queued = false; pump() }, 0) }
      if (!e.res || b.length === 0) return null
      const off = b[0].t === e.t0 ? 0 : indexOfTime(b, e.t0)
      // 对不上（换了数据、回放退回去了）就当没有，绝不画到别的 K 线上 / never draw it on other bars
      if (off < 0 || b[off + e.n - 1]?.t !== e.tLast) return null
      return { res: e.res, off }
    },
  }
}

// 把接着算的那一小段换进旧结果；from = 小段第 0 根在整段里的下标 / splice a continued tail into the old result
function splice(old: ProIndResult | null, got: ProIndResult, from: number): ProIndResult {
  if (old?.type !== 'shenlong' || got.type !== 'shenlong') return got
  const first = from + got.start
  const cut = <T,>(a: T[], b: T[]) => a.slice(0, first - old.start).concat(b)
  return {
    type: 'shenlong', start: old.start,
    lo: cut(old.lo, got.lo), hi: cut(old.hi, got.hi),
    sellLine: cut(old.sellLine, got.sellLine), buyLine: cut(old.buyLine, got.buyLine),
    beltHi: cut(old.beltHi, got.beltHi), beltLo: cut(old.beltLo, got.beltLo), kind: cut(old.kind, got.kind),
    sig: [...old.sig.filter(([i]) => i < first), ...got.sig.map(([i, s]): [number, number] => [i + from, s])],
  }
}
