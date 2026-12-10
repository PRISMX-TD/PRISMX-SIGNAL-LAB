// 图表页的常量、类型与纯函数：价格精度表、周期表、轮询/分页参数、指标开关
// 类型、图例类型、K 线 → lightweight-charts 点位换算、行情头日内统计。
// 2026-09-06 从 pages/ChartsPage.tsx 搬出（那文件 2222 行，拆成
// chartConfig / useChartEngine / useChartData / 若干小组件），内容逐行原样。
// Constants, types and pure helpers for the charts page, moved out of
// pages/ChartsPage.tsx on 2026-09-06 verbatim.
import type { HandleScrollOptions, UTCTimestamp } from 'lightweight-charts'
import type { Candle, Quote } from '../../api/types'
import type { DayStats } from './SymbolHeader'
import { baseSymbol } from '../../api/utils'
import { DAY_TZ_OFFSET_SEC } from '../../utils/indicators'
import { DOWN_COLOR, UP_COLOR } from './canvasColors'
import { EMPTY } from '../../utils/format'
import { intervalLabel, isBrokerAnchored, isValidInterval, nextMinuteBarOpen, parseInterval } from './intervals'

// 价格精度的**兜底**表，不是真源。真源是券商随报价上报的 Quote.digits（桥接
// v1.3.23 起按账户报价携带，EA 全站报价也带），走 priceDigits() 取。
// 这张表只在还没收到任何报价时用（切品种的头一两拍、休市无推送）。
// 键一律是 baseSymbol() 归一后的名字：券商后缀（XAUUSD.s）与信号名（BTCUSDT）
// 都会先被归一，所以这里只写基础名。
//
// 2026-09-19：原表只有 7 条，且按**原始** symbol 查——券商品种表里真实存在的
// AUDUSD / NZDUSD / USDCHF / USDCAD / EURGBP / EURJPY / GBPJPY / ETHUSD 全部漏
// 查、一律按 2 位，后果不止是显示：点差 = 价差 × 10^digits 恒为 0、止损点数算成
// 千分之一、价格轴 minMove 被压成 0.01 让 K 线变阶梯，而图上拖动止损线时按这个
// 位数取整的价格是**真发给 MT5** 的（见 PositionOverlay）。
//
// Price-precision *fallback* table — not the source of truth. The broker's own
// Quote.digits (bridge >= 1.3.23 per-account quotes, plus the EA site-wide feed)
// is authoritative; read it through priceDigits(). This table only covers the
// window before any quote has arrived (first ticks after a symbol switch, or a
// closed market with no pushes). Keys are baseSymbol()-normalized names.
export const SYMBOL_DECIMALS: Record<string, number> = {
  XAUUSD: 2,
  XAGUSD: 3,
  WTI: 2,
  EURUSD: 5,
  GBPUSD: 5,
  AUDUSD: 5,
  NZDUSD: 5,
  USDCHF: 5,
  USDCAD: 5,
  EURGBP: 5,
  USDJPY: 3,
  EURJPY: 3,
  GBPJPY: 3,
  BTCUSD: 2,
  ETHUSD: 2,
}

// 拿不到任何精度线索时的最后兜底 / last-resort precision with no clue at all
export const FALLBACK_DECIMALS = 2

// 券商上报的精度，拿不到时返回 null。返回 null 的含义是"我不知道这个品种几位"，
// 调用方据此决定是显示兜底位数，还是干脆不做取整（改单价格就属于后者——宁可原样
// 发给 MT5 让券商自己截断，也不能按一个猜的位数把止损挪走几十个点）。
// The broker-reported precision, or null when unknown. null means "we don't know
// this symbol's digits", letting callers choose between a display fallback and
// not rounding at all (a modify price takes the latter: better to send the raw
// value and let the broker truncate than to move a stop by tens of points).
export function resolvePriceDigits(symbol: string, quote?: Quote | null): number | null {
  const d = quote?.digits
  // 0 位是合法精度（有些指数/加密 CFD 就是整数报价），所以只能判类型与范围，
  // 不能用 `quote?.digits ||`。/ 0 is a valid precision, so check the type and
  // range rather than truthiness.
  if (typeof d === 'number' && Number.isFinite(d) && d >= 0 && d <= 10) return Math.trunc(d)
  const fallback = SYMBOL_DECIMALS[baseSymbol(symbol)]
  return fallback ?? null
}

// 展示用精度：拿不到就退回 2 位 / display precision, falling back to 2
export function priceDigits(symbol: string, quote?: Quote | null): number {
  return resolvePriceDigits(symbol, quote) ?? FALLBACK_DECIMALS
}
// ---------- 周期 / intervals ----------
// 周期语法、标签、分类、预设、券商时钟都在 intervals.ts，这里转出去，老的 import 路径照用。
// Grammar, labels, kinds, presets and the broker clock live in intervals.ts, re-exported
// here so existing imports keep working.
export {
  INTERVAL_LIMITS, INTERVAL_PRESETS, MAX_DERIVE_FACTOR, NATIVE_INTERVALS,
  brokerOffsetSec, intervalCode, intervalKind, intervalLabel, isNativeInterval, isValidInterval,
  normalizeIntervalInput, parseInterval,
  type IntervalGroup, type IntervalKind, type IntervalUnit, type ParsedInterval,
} from './intervals'

// 老的 8 个常用周期（现有分段按钮在用）。标签由 intervalLabel 生成：1m 5m 15m 30m 1H 4H 1D 1M。
// The original 8 everyday intervals (the existing segmented control uses them); labels
// come from intervalLabel: 1m 5m 15m 30m 1H 4H 1D 1M.
export const INTERVALS: { code: string; label: string }[] =
  ['1', '5', '15', '30', '60', '240', 'D', 'M'].map((code) => ({ code, label: intervalLabel(code) }))

// 除 6 个原生周期外都是派生周期：库里不存，前端从原生周期现场合成（见 derivedIntervals.ts）。
// 云端偏好或本地存储里的周期先过这一道：任何合法代码都认（自定义周期也能记住），不合法的
// （坏值、以后下线的写法）回落到默认。
// Everything but the 6 native intervals is derived client-side (derivedIntervals.ts).
// Stored interval prefs pass through this first: any valid code is accepted (so custom
// intervals persist); invalid ones (garbage, retired spellings) fall back to the default.
export function isKnownInterval(code: string | null | undefined): code is string {
  return isValidInterval(code)
}

// 向后兼容的 localStorage key / backward-compat localStorage keys
export const INTERVAL_KEY = 'prismx.charts.interval'
export const SYMBOL_KEY = 'prismx.charts.symbol'

// 最新价轮询间隔（毫秒）/ latest-price poll interval (ms)
// 没有 WS 报价时 3 秒：EA 每 3 秒才推一次 K 线，2 秒轮询里约 1/3 拿回的和上次一样。
// Without WS quotes: 3s — the EA pushes candles only every 3s, so ~1/3 of 2s polls returned
// nothing new.
export const POLL_MS = 3000
// 有 WS 报价时放慢到 10 秒：形成中那根 bar 的 close/high/low 已由 WS 报价逐帧维护
// （withLiveClose），轮询只剩「校正 H/L」与「发现新 bar」，新 bar 靠下面的边界补拉。
// With live WS quotes: 10s — the forming bar's close/high/low are already maintained per quote
// frame (withLiveClose), so polling only corrects H/L and discovers new bars, the latter covered
// by the boundary catch-up below.
export const POLL_SLOW_MS = 10_000
// WS 报价被认为「新鲜」的最大帧间隔 / max gap between WS frames to count as live
export const WS_FRESH_MS = 5_000
// K 线边界补拉：EA 每 3 秒才推一次 K 线增量，边界后 300ms 时 Redis 里多半还是上一根，
// 所以等 3.3 秒再拉；拉不到新 bar 就每 3 秒再试，最多 2 次。
// Boundary catch-up: the EA pushes candle deltas only every 3s, so 300ms after the boundary
// Redis usually still holds the previous bar — wait 3.3s, then retry every 3s (at most twice)
// until the new bar shows up.
export const BOUNDARY_SETTLE_MS = 3300
export const BOUNDARY_RETRY_MS = 3000
export const BOUNDARY_RETRIES = 2

// 周期代码 → 秒。只认与时区无关、按 epoch 对齐的周期：整除 60 的分钟数（1/2/3/4/5/6/10/12/
// 15/20/30）与 60。其余（45m、2H、4H、日线、周、月…）的边界取决于券商服务器时区（月线还长短
// 不一），返回 null（不做边界补拉、不在本地按报价开新 bar，靠慢轮询发现新 bar）。
// Interval code → seconds. Only epoch-aligned, timezone-independent intervals: minute
// counts dividing 60 (1/2/3/4/5/6/10/12/15/20/30) and 60 itself. Everything else (45m, 2H,
// 4H, daily, weekly, monthly…) has broker-timezone boundaries (months also vary in length),
// so null (no boundary catch-up and no local bar opening on ticks; the slow poll finds it).
export function intervalSeconds(code: string): number | null {
  const p = parseInterval(code)
  if (!p || p.unit !== 'min' || isBrokerAnchored(p.n)) return null
  return p.n * 60
}

// 相邻两根 bar 的间距（秒）——只用来判断「中间缺了 bar」与收线倒计时，不涉及边界对齐。
// · 所有分钟周期都有（含按券商时间锚定的 45m / 2H / 4H / 12H）：每天从券商零点重起的周期
//   （7m 等）当天最后一桶短一些，n 分钟是相邻 bar 间距的上界，缺一整根一定超过它。
// · 'D' 86400（周末照旧会被当成缺口，只多一次限频的尾部重拉，沿用老行为）。
// · 多日 / 周 / 月返回 null：按日历分组、遇到周末与节假日间距不规则，按固定间距会把正常的
//   周末误判成缺口；也不显示收线倒计时（源日线的洞由 derivedIntervals 自己补）。
// Spacing between consecutive bars (seconds) — used only to spot missing bars and for the
// countdown, never for boundary alignment.
// · Every minute code has one (broker-anchored 45m / 2H / 4H / 12H included). Codes that
//   restart at broker midnight (7m…) have a shorter last bucket, so n minutes is an upper
//   bound on adjacent spacing and a whole missing bar always exceeds it.
// · 'D' is 86400 (weekends still read as a hole and cost one rate-limited tail refill — the
//   old behaviour).
// · Multi-day / weekly / monthly are null: calendar grouping around weekends and holidays
//   makes the spacing irregular and a fixed value would flag normal weekends as holes; no
//   countdown either (derivedIntervals patches holes in the daily source itself).
export function barSpacingSeconds(code: string): number | null {
  const p = parseInterval(code)
  if (!p) return null
  if (p.unit === 'min') return p.n * 60
  if (p.unit === 'D' && p.n === 1) return 86400
  return null
}

// 发现 K 线中间有洞（App 冻在后台、回前台只拿到最新两根）时重拉尾部历史的最短间隔，防止反复重拉。
// Minimum spacing between tail refills when a hole is found (the app froze in the background and
// came back to only the latest two bars), so a persistent hole can't trigger a refill loop.
export const TAIL_REFILL_MIN_GAP_MS = 15_000
// 尾部重拉接不上本地数据时，最多再往前翻几页（每页 HISTORY_PAGE_SIZE）/ extra pages a tail refill may fetch to reach the local data
export const TAIL_REFILL_MAX_PAGES = 4
// 定期校验最近一页历史的间隔 / how often the newest history page is re-checked
export const TAIL_VERIFY_MS = 5 * 60_000
// 首页历史失败的重试次数（退避 1.5s、3s、6s…封顶 15s）/ first-page history retries (backoff 1.5s, 3s, 6s… capped at 15s)
export const HISTORY_RETRIES = 5
// 缺口审计（chartDataSession）：数据并进来后多久开始查、两次查询的间隔（全应用共用）、每张图每个有效期最多查几次、
// 「这是休市」的结论记多久（过期后重查一次，服务器后来补齐的 K 线才有机会出现）。
// Gap audit (chartDataSession): delay after a merge, pace between requests (app-wide), cap per chart per verdict window, and
// how long a "this is a closure" verdict is kept (rechecked after that, so bars the server filled in
// later get a chance to appear).
export const GAP_AUDIT_DELAY_MS = 400
export const GAP_AUDIT_PACE_MS = 2500
export const GAP_AUDIT_MAX = 20
export const GAP_VERDICT_TTL_MS = 30 * 60_000

// 距下一根 bar 开盘后 BOUNDARY_SETTLE_MS 还要多久（毫秒）；只支持 intervalSeconds 认的
// epoch 对齐周期，其余 null（与 4H 一样靠慢轮询发现新 bar）。
// ms until BOUNDARY_SETTLE_MS after the next bar opens; only the epoch-aligned codes
// intervalSeconds knows, null otherwise (the slow poll finds the new bar, as with 4H).
export function nextBoundaryPollDelayMs(code: string, nowMs: number): number | null {
  const iv = intervalSeconds(code)
  if (iv == null) return null
  const nextOpenMs = (Math.floor(nowMs / 1000 / iv) + 1) * iv * 1000
  return nextOpenMs - nowMs + BOUNDARY_SETTLE_MS
}
// 超过这么久没收到喂价更新，视为数据延迟 / no feed update for this long => stale
export const STALE_MS = 30_000
// 客户端保留的最大 K 线根数。以前是 500（对齐后端内存缓存的硬上限），现在
// /chart/history 直接读数据库、可以用 before 游标一直往左翻，这个数决定的是
// "往左能拉多远"——超出就会把最早的裁掉、再往左拉又得重新请求。
// 取 20000：约等于两年的 1 小时线或半年的 15 分钟线，够深；同时每根 bar 在
// 内存里只是几个 number，两万根的量级对浏览器无压力，指标重算也仍在毫秒级。
// max bars kept client-side. This used to be 500 (matching the backend's
// in-memory cache cap); now that /chart/history reads the database and can page
// backwards via the `before` cursor, this number decides how far left the user
// can scroll before the earliest bars get trimmed and have to be re-fetched.
// 20000 ≈ two years of hourly or six months of 15-minute bars — deep enough,
// while each bar is just a few numbers in memory, so this size is no strain on
// the browser and indicator recomputation stays in the millisecond range.
export const MAX_CLIENT_BARS = 20000

// 每页请求多少根，以及还剩多少根就触发下一页。
// 触发阈值取 200：用户拖到距离最左边还有 200 根时就开始预取，等他拖到边缘时
// 数据通常已经到位，不会看到空白。
// Bars per page, and how many remaining bars trigger the next page.
// The 200-bar threshold prefetches while the user is still 200 bars away from
// the left edge, so data is usually in place by the time they reach it and no
// blank gap shows.
//
// 2026-08-06：首屏只取 300 根（够填满典型屏幕宽度，多数用户看不了那么远
// 就会切品种/周期），往左拖时每页取 500。之前是首屏 1000 + 翻页 1000，
// 但用户实际能看到的首屏可能只有 100 根左右，其余是预加载的流量浪费——
// Egress 单月 724 GB，猜测图表历史是主要贡献者之一。这两个数字的取舍：
// ① 首屏 50 刚好够填满屏幕（约 1 小时线两天、15 分钟线半天），不影响
// 体验又最大化节省流量（相比之前 300 降低 83%）；② 翻页 500 保证拖动
// 顺滑（预取触发点 200 + 页大小 500 = 拖到边缘时有 300 根缓冲，不会
// 穿帮）；③ 后端上限已改为 1000（chart.py），远超一页所需，纯属安全
// 上限。可视深度无影响——MAX_CLIENT_BARS 仍是 20000，只是不再预先
// 浪费流量拉那些可能永远不会被看的历史。
// Was 1000 for both; now 50 first page + 500 per scroll-triggered page.
// Most users see ~100 bars on first load; the rest was wasted egress
// (724 GB/mo; chart history suspected as a major source). Trade-offs:
// ① 50 bars just fills the screen (≈ 2 days hourly / half-day 15m) —
// smooth UX with 83% less first-page egress vs. old 300; ② 500 per
// page still smooth (200 prefetch + 500 page = 300-bar buffer at edge,
// no blank gaps); ③ backend cap now 1000 (chart.py), comfortably above
// one page. Viewable depth (MAX_CLIENT_BARS=20k) unchanged — just no
// longer pre-wastes egress on bars that might never be scrolled to.
export const HISTORY_FIRST_PAGE = 50
export const HISTORY_PAGE_SIZE = 500
export const HISTORY_PREFETCH_BARS = 200

// 判定"视图还贴在最新那根上"的容差，单位是**根**（逻辑下标），不是秒。
// subscribeVisibleLogicalRangeChange 给的 from/to 是逻辑下标（0 起、可越界到
// 空白区），拿它和 epoch 秒相减永远得到天文数字——这正是"自动跟随实时"长期
// 失效的原因。3 根给的是"用户只是随手拖了一点点"的余量。
// Tolerance for "the viewport is still pinned to the newest bar", measured in
// BARS (logical indices), not seconds: the logical range is an index range, and
// subtracting an epoch timestamp from it can never be small.
export const FOLLOW_LIVE_SLACK_BARS = 3

// 涨跌配色默认值：画布色板，取值见 canvasColors.ts（读 tokens.css 的 --up-canvas /
// --down-canvas）。2026-10-11 起 K 线颜色可由用户改（见 CandleColors），这两个常量是
// 「绿涨红跌」方案的取值与兜底。（原注释说「与 SignalView 的 FOCUS_DOT 一致」，而
// FOCUS_DOT 的涨跌是 var(--up) / var(--down)，从来不是这两个值，已删。）
// Default up/down colours: the canvas palette from canvasColors.ts (tokens.css
// --up-canvas / --down-canvas). Since 2026-10-11 candle colours are user-configurable
// (see CandleColors); these are the green-up scheme's values and the fallback.
export { DOWN_COLOR, UP_COLOR }

// ---------- K 线配色 / candle colors ----------
// 两套预设：绿涨红跌（国际习惯，默认）与红涨绿跌（国内习惯）；也可以自选涨色 / 跌色。
// 存在云端偏好 charts.candleColors。只管 K 线实体 / 影线与成交量柱——图上持仓的止损线
// 恒红、止盈线恒绿，那是「止损 / 止盈」的语义色，不跟涨跌方案走。
// Two presets — green-up (international, default) and red-up (mainland habit) — or
// a custom pair, stored in the charts.candleColors pref. Only candles and volume
// bars follow it; the on-chart SL (red) / TP (green) lines carry stop/target
// semantics and stay fixed.
// dir：自选 K 线颜色时，现价标签 / 倒计时 / 涨跌幅这些「涨跌提示」用哪套红绿（见 dirColorsOf）。
// dir: with custom candle colours, which red/green pair the up/down cues use (see dirColorsOf).
export interface CandleColors { up: string; down: string; dir?: CandleScheme }
export const CANDLE_SCHEMES = {
  greenUp: { up: UP_COLOR, down: DOWN_COLOR },
  redUp: { up: DOWN_COLOR, down: UP_COLOR },
} as const satisfies Record<string, { up: string; down: string }>
export type CandleScheme = keyof typeof CANDLE_SCHEMES
export const DEFAULT_CANDLE_COLORS: CandleColors = CANDLE_SCHEMES.greenUp
// 自选颜色的色板：几档绿、几档红，再加几个中性 / 冷色，给不想要红绿的人。
// Custom palette: a few greens and reds plus some neutrals for people avoiding red/green.
export const CANDLE_COLOR_PRESETS = [
  '#2ee07e', '#22c55e', '#14b8a6',
  '#ff4d67', '#ef4444', '#f97316',
  '#38bdf8', '#a78bfa', '#f5c451',
  '#e5e7eb', '#94a3b8', '#64748b',
]

const HEX_RE = /^#[0-9a-fA-F]{6}$/
// 云端读回来的值逐项校验：坏了就退回默认，绝不把一个非颜色字符串交给图表库。
// Validate what comes back from the cloud; anything malformed falls back to the default.
export function normalizeCandleColors(raw: unknown): CandleColors {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<'up' | 'down', unknown>>
  const out: CandleColors = {
    up: typeof r.up === 'string' && HEX_RE.test(r.up) ? r.up : DEFAULT_CANDLE_COLORS.up,
    down: typeof r.down === 'string' && HEX_RE.test(r.down) ? r.down : DEFAULT_CANDLE_COLORS.down,
  }
  const dir = (raw && typeof raw === 'object' ? (raw as { dir?: unknown }).dir : undefined)
  if (dir === 'greenUp' || dir === 'redUp') out.dir = dir
  return out
}

// 偏红：色相落在红色一段、且不是灰 / reddish: hue in the red band and not a grey
function isReddish(hex: string): boolean {
  const n = parseInt(hex.slice(1), 16)
  const r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  if (max - min < 0.25 || max !== r) return false
  const hue = (((g - b) / (max - min)) * 60 + 360) % 360
  return hue <= 30 || hue >= 330
}

// 涨跌提示用哪套红绿：选了预设就跟预设；自选颜色看用户另选的 dir；都没有就按涨色猜（涨色偏红 = 红涨绿跌）。
// Which red/green pair the up/down cues use: a preset follows itself; custom colours use the
// user's dir; failing that, guess from the up colour (a reddish up colour = red-up).
export function dirSchemeOf(c: CandleColors): CandleScheme {
  const s = candleSchemeOf(c)
  if (s !== 'custom') return s
  if (c.dir) return c.dir
  return isReddish(c.up) && !isReddish(c.down) ? 'redUp' : 'greenUp'
}

// 价格涨跌的提示色（现价标签、收线倒计时、图例涨跌、测量）：永远是红 / 绿，不跟自选的 K 线颜色走——
// 用户把 K 线改成黑白后，现价标签不该也变成白的看不出涨跌。
// Up/down cue colours (last-price label, bar countdown, legend change, measure): always red /
// green, never the custom candle colours — black-and-white candles must not turn the last-price
// label white and hide the direction.
export function dirColorsOf(c: CandleColors): { up: string; down: string } {
  return CANDLE_SCHEMES[dirSchemeOf(c)]
}

// 色块上的字用深还是浅 / dark or light text on a colour chip
export function textOnColor(hex: string): string {
  const n = parseInt(hex.replace('#', '').slice(0, 6), 16)
  if (!Number.isFinite(n)) return '#ffffff'
  const lin = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4) }
  const L = 0.2126 * lin(n >> 16) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255)
  return L > 0.4 ? '#0b0b0f' : '#ffffff'
}

// 当前颜色对应哪套预设；都不是就是自选 / which preset the pair matches, or 'custom'
export function candleSchemeOf(c: CandleColors): CandleScheme | 'custom' {
  for (const k of Object.keys(CANDLE_SCHEMES) as CandleScheme[]) {
    const p = CANDLE_SCHEMES[k]
    if (p.up.toLowerCase() === c.up.toLowerCase() && p.down.toLowerCase() === c.down.toLowerCase()) return k
  }
  return 'custom'
}

// ---------- K 线收线倒计时 / bar-close countdown ----------
// 当前这根 K 线还有几秒收线；拿不准时返回 null（调用方就不显示）。
// · epoch 对齐的分钟周期（intervalSeconds 认的）直接算下一个整点边界，不依赖最后一根有没有到。
// · 其余有固定间距的（45m / 2H / 4H / 12H / 日线…）边界取决于券商服务器时区，用「最后一根的
//   开盘时间 + 周期」推：EA 推上来的时间已换算成真 UTC（见 ea/PRISMX_MarketFeed.mq5），派生
//   bar 的 t 也是桶的理论起点，所以开盘时间就在真实网格上；每天从券商零点重起的周期（7m 等）
//   最后一桶在券商零点收（nextMinuteBarOpen）。最后一根还没被新 bar 取代（刚跨边界、轮询还没
//   拉到）时顺推一根；落后超过一根说明数据断档或休市，不猜。多日 / 周 / 月没有固定间距，不显示。
// Seconds until the current bar closes, or null when unsure (caller hides it).
// · Epoch-aligned minute codes (intervalSeconds): next boundary straight from the clock.
// · Other fixed-spacing codes (45m / 2H / 4H / 12H / daily…) depend on the broker's timezone:
//   last bar's open + spacing (EA bar times are true UTC and derived bars carry the bucket's
//   theoretical start, so opens sit on the real grid); codes restarting at broker midnight
//   (7m…) close their last bucket at broker midnight (nextMinuteBarOpen). Roll forward one bar
//   if the boundary just passed; more than one bar behind means a hole or a closed market —
//   don't guess. Multi-day / weekly / monthly have no fixed spacing: hidden.
export function barCloseCountdownSec(code: string, lastBarT: number | null, nowMs: number): number | null {
  const nowSec = nowMs / 1000
  const iv = intervalSeconds(code)
  if (iv != null) return Math.max(0, Math.ceil((Math.floor(nowSec / iv) + 1) * iv - nowSec))
  const spacing = barSpacingSeconds(code)
  if (spacing == null || lastBarT == null || lastBarT <= 0) return null
  const p = parseInterval(code)
  const next = (t: number) => (p?.unit === 'min' ? nextMinuteBarOpen(p.n, t) : t + spacing)
  let close = next(lastBarT)
  if (close <= nowSec) close = next(close)
  if (close <= nowSec || close - nowSec > spacing) return null
  return Math.max(0, Math.ceil(close - nowSec))
}

// 08:42 / 1:08:42 / 23:59:59——超过一小时才带小时位。/ hours only when ≥ 1h
export function fmtCountdown(sec: number): string {
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

// ---------- 指标 / indicators ----------
// 2026-11-25 阶段 4 起指标是实例列表，见 ind/（旧开关只在 ind/store.ts 的迁移里读一次）。
// Since phase 4 indicators are an instance list, see ind/ (legacy toggles are only read once by
// the migration in ind/store.ts).
// 十字准线/触摸拖动悬停时展示的各指标"当前值"（按指标 → series key），不悬停时
// 回退到最新一根的值（见 recomputeIndicators 与 subscribeCrosshairMove 的说明）。
// The indicator values shown while hovering the crosshair (indicator → series
// key → value); falls back to the latest bar's values when not hovering.
// 2026-11-25 阶段 4：键是指标实例 uid / phase 4: keyed by indicator instance uid
export type LegendValues = Record<string, Record<string, number | null>>
export const EMPTY_LEGEND: LegendValues = {}

export function toLwPoint(b: Candle) {
  return { time: b.t as UTCTimestamp, open: b.o, high: b.h, low: b.l, close: b.c }
}

// toLinePoints / fmtChartTime 与回测面板共用：utils/chartSeries.ts。
// toLinePoints / fmtChartTime are shared with the backtest panel: utils/chartSeries.ts.

// MACD 柱状图：同上但带正负配色 / MACD histogram: same, but colored by sign
export function toHistPoints(
  times: UTCTimestamp[],
  values: (number | null)[],
  upColor: string,
  downColor: string
): { time: UTCTimestamp; value: number; color: string }[] {
  const out: { time: UTCTimestamp; value: number; color: string }[] = []
  for (let i = 0; i < values.length; i++) {
    const v = values[i]
    if (v != null) out.push({ time: times[i], value: v, color: v >= 0 ? upColor : downColor })
  }
  return out
}

// 数字格式化：null 显示为占位符 / format a number for the legend; null renders as a placeholder
export function fmtLegendNum(v: number | null | undefined, digits: number): string {
  return v == null ? EMPTY : v.toFixed(digits)
}

// 从 K 线窗口算行情头的日内高低 + 涨跌幅，按自然日（UTC+8，与图表坐标轴
// 同一时区）取当日 K 线：high/low 为当日极值，涨跌幅以当日首根开盘价为基准
// （(最新收 − 当日开)/当日开）。这样统计口径与所选周期无关，切 1m 还是 1H
// 看到的都是"今天涨跌多少"，而不是"当前窗口首尾涨跌多少"。当日暂无 K 线时
// （如日线周期一天才一根、或数据早于今日）退回整窗口，避免显示空。
// Compute the header's day range + change% from the candle window, scoped to
// the current natural day (UTC+8, same timezone as the chart axis): high/low
// are today's extremes, change% uses today's first open as the reference
// ((latest close − today's open)/today's open). This makes the figures
// interval-independent — 1m or 1H both show "how much today is up/down" rather
// than "first vs last of the current window". Falls back to the whole window
// when there are no bars for today yet (e.g. a daily interval, or data older
// than today), so it never renders empty.
export function computeDayStats(bars: { t: number; o: number; h: number; l: number; c: number }[]): DayStats | null {
  if (bars.length === 0) return null
  // UTC+8 无夏令时，当日零点的 epoch 秒。口径与 VWAP 共用同一个常量（见
  // utils/indicators.ts 的 DAY_TZ_OFFSET_SEC），不再各写一份。
  // UTC+8 has no DST; epoch of today's midnight. Shares one constant with VWAP.
  const TZ_OFFSET = DAY_TZ_OFFSET_SEC
  const nowSec = Date.now() / 1000
  const dayStart = Math.floor((nowSec + TZ_OFFSET) / 86400) * 86400 - TZ_OFFSET
  const today = bars.filter((b) => b.t >= dayStart)
  const use = today.length > 0 ? today : bars
  let high = -Infinity
  let low = Infinity
  for (const b of use) {
    if (b.h > high) high = b.h
    if (b.l < low) low = b.l
  }
  const open = use[0].o
  const close = use[use.length - 1].c
  const changePct = open > 0 ? (close - open) / open : 0
  return { high, low, changePct }
}

// 时间轴刻度（timeScale.tickMarkFormatter）与十字准线悬停（localization.timeFormatter）
// 必须用同一个格式化函数，否则悬停显示浏览器本地时区、轴上是 UTC+8——那正是当年
// "图表时间还是不对"的根因。函数本体在 utils/chartSeries.ts。
// Axis ticks and crosshair hover must share one formatter or they disagree on
// timezone (the original "chart time is still wrong" bug). See utils/chartSeries.ts.

// 图上拖止盈 / 止损线时临时关掉图表自身的拖动平移，松手后**原样**恢复拖线前的设置。
// 2026-10-18：以前松手时硬写 vertTouchDrag: false，把 useChartEngine 为手机价格轴打开的
// vertTouchDrag: true 又关掉了——拖过一次线，价格轴就又拉不动（踩坑 #221 回归）。
// 拿不到拖线前的值时退回与 useChartEngine 建图一致的「全开」。
// While a TP/SL line is dragged the chart's own drag-pan is off; on release restore exactly
// what was there before. 2026-10-18: release used to hard-code vertTouchDrag: false, undoing the
// vertTouchDrag: true useChartEngine sets for the phone price axis (pitfall #221 regression).
// Without a snapshot, fall back to everything on, matching useChartEngine's build.
// 返回的总是新对象：chart.options() 给的是内部对象本身，会被之后的 applyOptions 就地改掉，
// 记快照时也要过一遍这里拷贝。
// Always returns a fresh object: chart.options() hands out the live internal object that later
// applyOptions calls mutate in place, so snapshots go through here too.
export const DRAG_LOCK_SCROLL: Partial<HandleScrollOptions> = { pressedMouseMove: false, horzTouchDrag: false, vertTouchDrag: false }
export const DEFAULT_SCROLL: HandleScrollOptions = { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true }

export function scrollAfterDrag(before: HandleScrollOptions | boolean | null | undefined): HandleScrollOptions | boolean {
  if (before == null) return { ...DEFAULT_SCROLL }
  return typeof before === 'boolean' ? before : { ...before }
}
