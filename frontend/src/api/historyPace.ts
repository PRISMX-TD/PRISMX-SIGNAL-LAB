// 往左翻历史（/chart/history 带 before）的排队。后端按用户限 120 次 / 分钟（chart.py CHART_HISTORY_RATE_LIMIT）：
// 订单流这类指标一次要翻几十页小周期 K 线，再连着换几个品种就会撞上，之后每次重画又从头拉，越拉越超。
// 这里在发出前就数着：一分钟内用掉的次数到了上限就等，等到有空位再发；后台补数据的上限更低，给拖动翻页留位置。
// 万一还是被限流（多个标签页、多台设备共用一个额度），歇一会儿再重发同一页，调用方不用从头来。
// 首屏（不带 before）从不排队，只计数。
// Queue for paging history left (/chart/history with `before`). The backend allows 120 a minute per user:
// an order-flow indicator pages dozens of lower-timeframe screens, so switching a few symbols hit the limit,
// and every repaint then restarted from page one. Requests are counted before they leave: at the cap they
// wait for a free slot, and background fills have a lower cap so panning keeps room. If the server still
// answers 429 (several tabs or devices share one budget), rest and resend the same page. First pages (no
// `before`) never wait, they are only counted.
const WINDOW_MS = 60_000
export const PACE_PAN = 100
export const PACE_BACKGROUND = 70
export const REST_MS = 15_000
const MAX_RESENDS = 4

let sent: number[] = []
let restUntil = 0

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function waitMs(cap: number): number {
  const now = Date.now()
  sent = sent.filter((t) => now - t < WINDOW_MS && t <= now)
  const slot = sent.length < cap ? 0 : sent[sent.length - cap] + WINDOW_MS - now
  return Math.max(slot, restUntil - now, 0)
}

const isRateLimited = (e: unknown) => (e as { status?: number } | null)?.status === 429

/** 首屏请求：只计数，不等 / a first page: counted, never held */
export function countHistory(): void { sent.push(Date.now()) }

/** 翻页请求：有空位才发，被限流就歇一会儿重发 / a paging request: sent when there is room, resent after a rest on 429 */
export async function pacedHistory<T>(send: () => Promise<T>, background = false): Promise<T> {
  const cap = background ? PACE_BACKGROUND : PACE_PAN
  for (let tries = 0; ; tries++) {
    for (let w = waitMs(cap); w > 0; w = waitMs(cap)) await sleep(w)
    sent.push(Date.now())
    try {
      return await send()
    } catch (e) {
      if (!isRateLimited(e) || tries >= MAX_RESENDS) throw e
      restUntil = Math.max(restUntil, Date.now() + REST_MS)
    }
  }
}

// 测试用 / for tests
export function resetHistoryPace(): void { sent = []; restUntil = 0 }
