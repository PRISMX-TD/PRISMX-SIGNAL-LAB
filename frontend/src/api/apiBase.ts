// API 基础地址与多入口自动切换。
//
// 生产用 VITE_API_BASE 指向线上后端，开发留空走 Vite 代理（留空时本文件什么都不做）。
// 后端有九个入口，都到同一个新加坡后端：
//   · 主域名 api.prismxsignallab.com —— 大陆经香港边缘节点（ops/hk-edge），海外直连新加坡；
//   · 备用域名 api.pmxsl.com —— 也经香港，防的是「主域名被拉黑」；
//   · 第三域名 api.ljlhxhsys.com —— 也经香港，名字与平台毫无关联。2026-11-11 泉州（电信 / 移动）
//     按域名拉黑了前两个——连同它们的所有子域名，指向哪台服务器都一样；同一台服务器换个无关的
//     名字就能打开。
//   · **以后新买的备用域名不要加在这里**（2026-12-21 Rex 定）：这里的入口和 vercel.json 的 CSP
//     谁打开网站都看得到，2026-12 已有脚本照着这份清单逐个探测、注册假号。新域名只进安卓 App：
//     APP Pack 的 apppack.config.json → source.env 设 APP_ONLY_API_ENTRIES（见 vite.config.ts 与
//     下面的 appOnlyEntries），网页 / iOS PWA 用户由我们人工发新网址。
//   · 第四、第五域名 api.xhljlh.com、api.shbywz.com（2026-12-09）—— 同样经香港，接在第三域名后面；
//     第五个先当冷备，不对外发。
//   · 直连入口 api2.prismxsignallab.com、api2.pmxsl.com —— 不经香港、直接解析到新加坡源站，
//     原本防「香港节点 IP 被封」；泉州实测是按名字拦，这两个名字一样被拦（香港 IP 没封），
//     留给只拦了旧名字的地区。比香港慢，排在所有香港入口之后。
//   · IP 入口 https://43.134.110.47/_b —— 完全不用域名，直连新加坡源站，证书是签给 IP 本身的
//     （Let's Encrypt 短期 IP 证书，ops/sg-direct）。2026-11-11 泉州连当天新买的第三域名也拦
//     （指向新加坡也一样），只有不带我们域名的访问能通——没有名字可拉黑。永远排最后。
//     路径前缀 /_b：同一个 IP 的 `/` 给网页（IP 直开的网页入口），后端挪到 /_b/ 下，nginx 去掉
//     前缀再转发；所有调用方都是 `${API_BASE}/api…`、`/ws/client`、`/ops…` 这样拼，带前缀不影响。
//   · 香港 IP 入口 https://124.156.167.169/_b —— 同样不用域名，经香港边缘转新加坡（ops/hk-edge 的
//     default_server）。2026-11-11 泉州实测香港这台的 IP 没被封（封的只是名字），大陆走它比新加坡
//     IP 快，所以两个 IP 入口里它在前。
// 后端 CORS 与 vercel.json 的 CSP 全都已放行，任何页面（网站各域名、App 的 https://localhost）
// 连哪一个都行。
//
// 切换规则：
//   · 优先级：页面从哪个域名打开，就把那个域名的入口排最前（www2.* → 直连在前）；
//     其余按 主域名 → 备用 → 第三域名 → 直连。
//   · 上次探测出来能用的那个记在 localStorage，下次启动直接用它（App 里尤其重要：
//     入口被封后，不必每次冷启动都先撞一次墙）。
//   · 请求遇到网络层失败（连不上 / 超时，不是 HTTP 错误码）时，调用方报一次
//     reportApiFailure()：并发探测所有入口的根路径 `/`，**按优先级**取能用的那个——排在前面的
//     还没出结果就等它（最多 6 秒），不再是「谁先应答用谁」。否则大陆某些线路上新加坡偶尔
//     比香港先回，用户就被平白换到慢的那条。同一时刻只探一次，失败后 30 秒内不重复探。
//   · 只读请求（2026-12-22）用更快的两档，写请求、WebSocket 仍是上面那套：
//       'failed' 读请求已经失败：有备用入口应答后，排在前面的只再等 0.8 秒；
//       'slow'   读请求迟迟没有响应头：先单独问当前入口 0.5 秒，它答得上来就是「慢但通」，不换；
//                否则再探其余入口，规则同 'failed'。探测期间当前入口只要应答过任何请求，也不换。
//   · 当前不在首选入口上时，启动 15 秒后、之后每 5 分钟回头探一次排在前面的入口，通了就换回去
//     ——一次网络抖动落到后面入口的用户不会一直留在那里。
//   · API_BASE 是 `export let`：ES 模块的导出是活绑定，切换后所有 import 它的模块
//     下一次读取就是新值（REST、WebSocket 重连、遥测都不用改调用方式）。
//
// 管理员追加的入口（2026-11-11）：后台「运营设置 → 备用入口」填的地址，从 GET /api/site/entries
// 拉（启动 20 秒后、之后每 6 小时，能连上的时候），存 localStorage 的 prismx.apiEntries。现有名字和
// IP 都被封时，事先加好的新入口不用发版本就能接上；但只对拉到过列表的客户端有效，新入口也得先在
// 服务器上搭好。注意网页 / PWA 受 vercel.json 的 CSP 限制：新主机还要加进 connect-src 才能连
// （App 的 CSP 放行任意 https，不受影响）。
//
// 名单没有签名，盗到管理员账号的人也能填，所以按主机分两种（2026-12-25 安全审计 #19 / #34）：
//   · 内置域名（含子域）和内置 IP 上的：排在内置入口前面，页面自己的入口仍在最前；
//   · 其他主机（下面叫「陌生入口」）：排在全部内置入口之后，只有内置的一个都连不上、复查一遍仍不通
//     才用。用着它时每分钟回头探内置入口，通了就换回；冷启动也从内置入口开始，不直接用上次记住的；
//     名单只从内置入口拉，陌生入口下发的不认，后台删掉的地址回到内置入口后就会消失。
//
// Admin-added entries (2026-11-11): fetched from GET /api/site/entries (20 s after start, then
// every 6 h while reachable), stored in localStorage prismx.apiEntries. Only clients that fetched
// the list benefit; the web/PWA additionally needs the new host in vercel.json's CSP connect-src
// (the App's CSP allows any https).
// The list is unsigned, so a stolen admin account can fill it in. Hence two kinds (2026-12-25 audit
// #19 / #34): entries on a built-in domain (or subdomain) or IP go ahead of the built-ins, the page's
// own entry still first; any other host ("stranger" below) goes after every built-in and is used only
// when none of them answers, twice in a row. While on a stranger the built-ins are re-probed every
// minute, a cold start begins from the built-ins rather than the remembered stranger, and the list is
// only ever taken from a built-in entry.
//
// 单独成一个无依赖的小模块：clientErrorReport 在出错路径上也要用，不能拖进整个 client。
//
// API base and automatic failover across entry points.
//
// Prod points VITE_API_BASE at the backend; dev leaves it empty for the Vite proxy (this module
// then does nothing). Seven entry points, all reaching the same Singapore backend:
//   · main api.prismxsignallab.com — via the HK edge in mainland China (ops/hk-edge), direct abroad;
//   · backup api.pmxsl.com — also via HK; covers "the main domain is blacklisted";
//   · third api.ljlhxhsys.com — also via HK, a name unrelated to the product. On 2026-11-11
//     Quanzhou (China Telecom / Mobile) blacklisted the first two by name, every subdomain included,
//     whatever server they point at; the same server under an unrelated name opened fine. If this
//     one is blacklisted too, buy another domain — but do NOT add it here (2026-12-21, Rex): this
//     list and the vercel.json CSP are readable by anyone, and in 2026-12 a script walked it to
//     probe every domain. New domains go only into the Android App via APP_ONLY_API_ENTRIES (see
//     vite.config.ts and appOnlyEntries below); web / iOS PWA users get new addresses from us by hand.
//   · direct api2.prismxsignallab.com and api2.pmxsl.com — straight to the SG origin, no HK; cover
//     "the HK edge IP is blocked"; Quanzhou turned out to block by name (these names too, not the
//     HK IP), so they help only where just the old names are blocked. Slower; after every HK entry.
//   · IP entry https://43.134.110.47/_b — no domain at all, straight to the SG origin with a
//     certificate issued to the IP itself (Let's Encrypt short-lived IP cert, ops/sg-direct). On
//     2026-11-11 Quanzhou blocked even the third domain bought that day (pointed at SG too); only
//     access without one of our names got through — there is no name to blacklist. Always last.
//     The /_b prefix: `/` on that IP serves the website (the IP web entry), so the backend moves
//     under /_b/ and nginx strips it; every caller builds `${API_BASE}/api…`, `/ws/client`,
//     `/ops…`, so the prefix changes nothing for them.
//   · HK IP entry https://124.156.167.169/_b — no domain either, through the HK edge to SG (the
//     default_server in ops/hk-edge). Quanzhou does not block the HK IP itself (tested 2026-11-11),
//     and from the mainland it is faster than the SG IP, so it comes first of the two IP entries.
// Backend CORS and the vercel.json CSP allow all of them, so any page may use any of them.
//
// Rules:
//   · Priority: the entry of the domain the page was opened from goes first (www2.* → direct
//     first); the rest follow main → backup → third → direct.
//   · The last base a probe found working is kept in localStorage and used on the next start.
//   · On a network-level failure callers call reportApiFailure(): all entry points' `/` are probed
//     in parallel and the highest-priority one that answers wins — a higher-priority probe still
//     in flight is waited for (up to 6 s) instead of "first to answer wins", which on some
//     mainland routes would let SG beat HK and move users to the slow path for no reason.
//     One probe at a time, and none within 30 s of the last.
//   · Reads (2026-12-22) use two quicker modes; writes and the WebSocket keep the rule above:
//       'failed' the read already failed: once a backup answers, those ahead get only 0.8 s more;
//       'slow'   no response headers yet: ask the current base alone for 0.5 s first — if it answers
//                it is slow but working and we stay; otherwise probe the rest as in 'failed'. Any
//                response from the current base while probing also keeps us on it.
//   · While not on the preferred base, the higher-priority ones are re-probed 15 s after start and
//     every 5 min after; the first that answers is switched back to, so a blip doesn't leave a
//     user on a later entry for good.
//   · API_BASE is `export let`: ES module exports are live bindings, so every importer reads
//     the new value on its next access (REST, WebSocket reconnects and telemetry need no change).
//
// A dependency-free module so clientErrorReport can use it on the error path without pulling in client.

const MAIN_DOMAIN = 'prismxsignallab.com'
const BACKUP_DOMAIN = 'pmxsl.com'
const THIRD_DOMAIN = 'ljlhxhsys.com'
// 第四、第五域名（2026-12-09）：同样经香港、名字与平台无关。第五个先当冷备，不对外发。
// Fourth and fifth domains (2026-12-09): via HK too, unrelated names; the fifth is a cold spare.
const FOURTH_DOMAIN = 'xhljlh.com'
const FIFTH_DOMAIN = 'shbywz.com'
// 经香港的备用域名，按优先级排（主域名 configured 不在内，它永远第一）。
// Backup domains served via HK, in priority order (the main one, `configured`, always leads).
const HK_DOMAINS = [BACKUP_DOMAIN, THIRD_DOMAIN, FOURTH_DOMAIN, FIFTH_DOMAIN]
const hkBase = (domain: string) => `https://api.${domain}`

// 构建时由 vite.config.ts 注入（只有 App 打包有值）；vitest 里不存在。
// Injected by vite.config.ts at build time (non-empty only in the App build); absent under vitest.
declare const __APP_ONLY_ENTRIES__: string | undefined

// App 专用入口：编码过的列表解出来再过 sanitizeEntries，坏了就当没有（绝不影响内置入口）。
// App-only entries: decode, then sanitizeEntries; anything malformed yields none (built-ins unaffected).
function appOnlyEntries(): string[] {
  const encoded = typeof __APP_ONLY_ENTRIES__ === 'string' ? __APP_ONLY_ENTRIES__ : ''
  if (!encoded) return []
  try {
    return sanitizeEntries(JSON.parse([...atob(encoded)].reverse().join('')))
  } catch {
    return []
  }
}
// 两个直连入口都解析到新加坡源站，名字分属两个域名。
// Both direct entries resolve to the SG origin, under different domains.
const DIRECT_MAIN_BASE = `https://api2.${MAIN_DOMAIN}`
const DIRECT_BACKUP_BASE = `https://api2.${BACKUP_DOMAIN}`
const DIRECT_WEB_HOSTS = [`www2.${MAIN_DOMAIN}`, `www2.${BACKUP_DOMAIN}`]
const SG_IP = '43.134.110.47'
const IP_BASE = `https://${SG_IP}/_b`
const HK_IP = '124.156.167.169'
const HK_IP_BASE = `https://${HK_IP}/_b`
// 两个 IP 的 `/` 就是网页。Service Worker 在主域名连不上时用它们兜底（main.tsx 发给 sw.js）。
// Both IPs serve the website at `/`; the service worker falls back to them when the main domain is
// unreachable (main.tsx passes them to sw.js).
export const IP_WEB_ORIGINS: readonly string[] = [`https://${HK_IP}`, `https://${SG_IP}`]
const STORAGE_KEY = 'prismx.apiBase'
// 管理员在后台追加的入口（GET /api/site/entries），能连上时拉取、记在本地。
// Admin-added entries (GET /api/site/entries), fetched while connected and kept locally.
const ENTRIES_KEY = 'prismx.apiEntries'
const ENTRIES_MAX = 20
const ENTRIES_FIRST_MS = 20_000
const ENTRIES_EVERY_MS = 6 * 60 * 60_000
const PROBE_TIMEOUT_MS = 6_000
const PROBE_COOLDOWN_MS = 30_000
// 只读请求的快档：备用入口应答后再等前面的多久 / 'slow' 时先单独问当前入口多久
// Quick modes for reads: how long those ahead get after a backup answers / the current base's head start
export const BACKUP_GRACE_MS = 800
export const CURRENT_HEAD_START_MS = 500
const RECHECK_FIRST_MS = 15_000
const RECHECK_EVERY_MS = 5 * 60_000
// 用着陌生入口时回头探内置入口的间隔 / how often the built-ins are re-probed while on a stranger
const RECHECK_STRANGER_MS = 60_000
// 从陌生入口换回内置入口时发这个事件，长连接据此立刻重连 / fired on leaving a stranger; the WebSocket reconnects
export const API_BASE_RESTORED_EVENT = 'prismx:api-base-restored'

function pageHost(): string {
  return typeof location === 'undefined' ? '' : location.hostname
}

function onDomain(domain: string): boolean {
  const host = pageHost()
  return host === domain || host.endsWith(`.${domain}`)
}

function readStored(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

function writeStored(base: string) {
  try {
    localStorage.setItem(STORAGE_KEY, base)
  } catch {
    // 隐私模式 / 配额满：记不住就下次再探一次，不影响本次。
    // Private mode / full quota: we just probe again next time.
  }
}

const configured = ((import.meta.env.VITE_API_BASE as string | undefined) ?? '').replace(/\/$/, '')

// 只认 https 基址：主机名或 IPv4、可选端口与路径前缀，无查询串 / 片段 / 结尾斜杠（与后端
// settings_store.normalize_api_entry 同一条规则）。本地存的值也过一遍：坏了就当没有。
// https bases only — hostname or IPv4, optional port and path prefix, no query / fragment /
// trailing slash (same rule as the backend's normalize_api_entry). Stored values are re-checked.
const ENTRY_RE =
  /^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~-]+)*$/

export function sanitizeEntries(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length > 200 || !ENTRY_RE.test(item)) continue
    if (!out.includes(item)) out.push(item)
    if (out.length >= ENTRIES_MAX) break
  }
  return out
}

function readEntries(): string[] {
  try {
    const raw = localStorage.getItem(ENTRIES_KEY)
    return raw ? sanitizeEntries(JSON.parse(raw)) : []
  } catch {
    return []
  }
}

function writeEntries(entries: string[]) {
  try {
    if (entries.length) localStorage.setItem(ENTRIES_KEY, JSON.stringify(entries))
    else localStorage.removeItem(ENTRIES_KEY)
  } catch {
    // 记不住就下次再拉。/ Can't persist: fetched again next time.
  }
}

function candidateOrder(): string[] {
  const direct = [DIRECT_MAIN_BASE, DIRECT_BACKUP_BASE]
  // App 专用入口紧跟主域名：主域名能用照旧用它；被封时先试这些还没暴露的新域名。
  // App-only entries right after the main one: main stays first while it works; when it is
  // blocked these not-yet-exposed domains are tried before the old backups.
  const hk = [configured, ...appOnlyEntries(), ...HK_DOMAINS.map(hkBase)]
  const ips = [HK_IP_BASE, IP_BASE]
  if (pageHost() === HK_IP) return [HK_IP_BASE, IP_BASE, ...hk, ...direct]
  if (pageHost() === SG_IP) return [IP_BASE, HK_IP_BASE, ...hk, ...direct]
  if (DIRECT_WEB_HOSTS.includes(pageHost())) return [...direct, ...hk, ...ips]
  // 页面所在域名的入口提前，其余顺序不变（Set 去重留第一次出现的位置）。
  // The page's own domain entry first, the rest in order (the Set keeps first occurrences).
  const own = HK_DOMAINS.find(onDomain)
  if (own) return [hkBase(own), ...hk, ...direct, ...ips]
  return [...hk, ...direct, ...ips]
}

function hostOf(base: string): string {
  try {
    return new URL(base).hostname.toLowerCase()
  } catch {
    return ''
  }
}

// 不在内置域名（含子域）、内置 IP 上的入口。App 专用入口也算内置：它随签过名的包下发。
// An entry outside the built-in domains (subdomains included) and IPs. App-only entries count as
// built-in: they ship inside the signed bundle.
function isStranger(base: string): boolean {
  if (!configured) return false
  const host = hostOf(base)
  if (host === HK_IP || host === SG_IP || candidateOrder().some((b) => hostOf(b) === host)) return false
  return ![MAIN_DOMAIN, ...HK_DOMAINS].some((d) => host === d || host.endsWith(`.${d}`))
}

// 合并顺序：页面不是从主域名打开时，页面自己那个入口仍排第一（同源最稳）；然后是管理员追加的、
// 在内置域名上的入口（按管理员排的顺序）；接上全部内置入口——列表写坏了或被清空，也丢不了内置的；
// 陌生入口垫底。
// Merge order: when the page isn't on the main domain its own entry stays first (same origin is
// the safest); then admin-added entries on built-in domains, in admin order; then every built-in
// entry, so a bad or empty list never loses them; strangers last.
function mergeCandidates(extra: readonly string[]): string[] {
  const builtin = candidateOrder()
  const own = builtin[0] !== configured ? [builtin[0]] : []
  const known = extra.filter((b) => !isStranger(b))
  return [...new Set([...own, ...known, ...builtin, ...extra])]
}

// 按优先级排好的全部入口；开发期（configured 为空）只有空串，不切换。`let`：拉到新列表后
// 整个换掉（ES 模块活绑定，导入方下次读就是新的）。
// All entry points in priority order; in dev (configured empty) just '' and no failover. `let`
// so a fetched list replaces it (live binding: importers see the new array on their next read).
export let API_CANDIDATES: readonly string[] = !configured ? [''] : mergeCandidates(readEntries())

function initialBase(): string {
  const stored = readStored()
  if (stored && API_CANDIDATES.includes(stored) && !isStranger(stored)) return stored
  return API_CANDIDATES[0]
}

export let API_BASE = initialBase()

let probing: Promise<void> | null = null
let lastProbeAt = -Infinity
let lastSlowProbeAt = -Infinity
// 正在进行的那次探测的提速开关 / switches the probe in flight to the quick rule
let hurryProbe: (() => void) | null = null
// 当前入口应答过的次数（client.ts 收到响应头时加一）/ responses seen from the current base
let aliveCount = 0

/** 某个入口刚应答了一个业务请求 / an entry point has just answered a real request */
export function noteApiAlive(base: string) {
  if (base === API_BASE) aliveCount++
}
let recheckTimer: ReturnType<typeof setTimeout> | undefined

async function probe(base: string): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
  try {
    // 根路径返回 {"app": ..., "status": "ok"}：不查库、不鉴权，最便宜的"后端活着"信号。
    // `/` answers {"app": ..., "status": "ok"} with no DB or auth: the cheapest liveness signal.
    const res = await fetch(`${base}/`, { signal: controller.signal, cache: 'no-store' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return base
  } finally {
    clearTimeout(timer)
  }
}

// 并发探测，按传入顺序（优先级）取第一个通的：排在它前面的都失败了才算数，所以一个更靠前的
// 还在探就等它。全部失败才 reject。
// Probe in parallel and take the first in the given (priority) order that answers: it only counts
// once every base ahead of it has failed, so a higher-priority probe still in flight is waited for.
// Rejects only if all fail.
// first：先单独探它，应答就用它；失败或 CURRENT_HEAD_START_MS 没答再探其余的。
// hurry()：改用快档，有入口应答后排在前面的只再等 BACKUP_GRACE_MS（中途调用也生效）。
// first: probe it alone; if it answers it wins, else the rest start on failure or after the head start.
// hurry(): quick rule — once any base answers, those ahead get only BACKUP_GRACE_MS (works mid-race).
function raceByPriority(bases: readonly string[], first?: string): { best: Promise<string>; hurry: () => void } {
  let hurry = () => {}
  const best = new Promise<string>((resolve, reject) => {
    const state: (boolean | undefined)[] = bases.map(() => undefined)
    const started = bases.map(() => false)
    let quick = false
    let grace: ReturnType<typeof setTimeout> | undefined
    const settle = () => {
      for (let i = 0; i < bases.length; i++) {
        if (state[i] === undefined) {
          if (quick && grace === undefined && state.includes(true)) {
            grace = setTimeout(() => resolve(bases[state.indexOf(true)]), BACKUP_GRACE_MS)
          }
          return
        }
        if (state[i]) {
          if (grace !== undefined) clearTimeout(grace)
          return resolve(bases[i])
        }
      }
      reject(new Error('all failed'))
    }
    const start = (i: number, onDone?: (ok: boolean) => void) => {
      if (started[i]) return
      started[i] = true
      const done = (ok: boolean) => {
        state[i] = ok
        onDone?.(ok)
        settle()
      }
      probe(bases[i]).then(() => done(true), () => done(false))
    }
    const startAll = () => bases.forEach((_, i) => start(i))
    hurry = () => {
      quick = true
      settle()
    }
    const lead = first === undefined ? -1 : bases.indexOf(first)
    if (lead < 0) return startAll()
    let fanned = false
    const fan = () => {
      if (fanned) return
      fanned = true
      startAll()
    }
    const head = setTimeout(fan, CURRENT_HEAD_START_MS)
    start(lead, (ok) => {
      if (fanned) return
      clearTimeout(head)
      if (ok) {
        fanned = true
        resolve(bases[lead])
      } else fan()
    })
  })
  return { best, hurry: () => hurry() }
}

function switchTo(base: string) {
  if (base !== API_BASE && import.meta.env.DEV) console.info('[api] switching to', base)
  const restored = isStranger(API_BASE) && !isStranger(base)
  API_BASE = base
  writeStored(base)
  scheduleRecheck(RECHECK_EVERY_MS)
  if (!restored) return
  // 回到内置入口：马上拉一次名单（后台可能已经删掉那个地址），长连接也换回来
  // Back on a built-in: refetch the list (that address may be gone) and move the WebSocket back too
  void refreshEntries()
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(API_BASE_RESTORED_EVENT))
  }
}

// 选入口：先问内置的，全都不通才问陌生的。陌生的应答了还要把内置的再问一遍——刚从断网恢复时，
// 内置的那轮探测正好全失败、陌生的却探通了，不能就这么换过去。
// Pick an entry: the built-ins first, strangers only if none of them answers. A stranger that answers
// still waits for a second round of the built-ins: a network coming back mid-probe would otherwise
// fail every built-in and hand the session to the stranger.
function pickBase(mode: 'failed' | 'slow' | undefined, from: string): Promise<string> {
  const run = (bases: readonly string[], first?: string) => {
    const race = raceByPriority(bases, first)
    hurryProbe = race.hurry
    if (mode) race.hurry()
    return race.best
  }
  const known = API_CANDIDATES.filter((b) => !isStranger(b))
  const strangers = API_CANDIDATES.filter(isStranger)
  const best = run(known, mode === 'slow' ? from : undefined)
  if (!strangers.length) return best
  return best.catch(async () => {
    const stranger = await run(strangers)
    return run(known).catch(() => stranger)
  })
}

// 不在首选入口上时，定时回头探排在前面的入口，通了就换回去；已在首选上就什么都不排。
// While off the preferred base, periodically re-probe the ones ahead of it and switch back to the
// first that answers; nothing is scheduled once on the preferred base.
function scheduleRecheck(delay: number) {
  if (recheckTimer !== undefined) clearTimeout(recheckTimer)
  recheckTimer = undefined
  if (API_CANDIDATES.length < 2 || API_BASE === API_CANDIDATES[0]) return
  recheckTimer = setTimeout(recheck, isStranger(API_BASE) ? Math.min(delay, RECHECK_STRANGER_MS) : delay)
}

async function recheck() {
  recheckTimer = undefined
  const idx = API_CANDIDATES.indexOf(API_BASE)
  const better = API_CANDIDATES.slice(0, idx < 0 ? API_CANDIDATES.length : idx).filter((b) => !isStranger(b))
  // 正在为一次失败探测：它结束时会自己决定入口，这里下一轮再来。
  // A failure probe is running and will pick the base itself; try again next round.
  if (probing || better.length === 0) return scheduleRecheck(RECHECK_EVERY_MS)
  try {
    switchTo(await raceByPriority(better).best)
  } catch {
    scheduleRecheck(RECHECK_EVERY_MS)
  }
}

scheduleRecheck(RECHECK_FIRST_MS)

// 从当前入口拉一次管理员的入口列表；变了就记下并重排候选。失败（断网、旧后端没有这个接口、
// 返回不是合法列表）一律静默，下一轮再来。
// Fetch the admin entry list from the current base; if it changed, persist and re-rank the
// candidates. Any failure (offline, an old backend without the endpoint, a malformed body) is
// silent and retried next round.
// 正用着陌生入口就不拉：名单只认内置入口下发的。
// Skipped while on a stranger: the list is only taken from a built-in entry.
export async function refreshEntries(): Promise<void> {
  if (!configured || isStranger(API_BASE)) return
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
  try {
    const res = await fetch(`${API_BASE}/api/site/entries`, { signal: controller.signal, cache: 'no-store' })
    if (!res.ok) return
    const body: unknown = await res.json()
    const raw = body && typeof body === 'object' ? (body as { entries?: unknown }).entries : undefined
    if (!Array.isArray(raw)) return
    const entries = sanitizeEntries(raw)
    if (JSON.stringify(entries) === JSON.stringify(readEntries())) return
    writeEntries(entries)
    API_CANDIDATES = mergeCandidates(entries)
    // 拉的这会儿恰好换到了一个刚被删掉的陌生入口 / meanwhile we moved to a stranger that was just removed
    if (isStranger(API_BASE) && !API_CANDIDATES.includes(API_BASE)) switchTo(API_CANDIDATES[0])
    scheduleRecheck(RECHECK_EVERY_MS)
  } catch {
    // 下一轮再拉。/ Retry next round.
  } finally {
    clearTimeout(timer)
  }
}

function scheduleEntries(delay: number) {
  // 只在浏览器 / App 里排：构建时的预渲染（Node 里 import 这个模块）若排上这个永不停的定时器，
  // 进程就退不出去，Vercel 与 App 打包会一直卡在 prerender。
  // Browser/App only: in the build-time prerender (Node imports this module) this never-ending
  // timer would keep the process alive and hang Vercel and the App build at prerender.
  if (!configured || typeof window === 'undefined') return
  setTimeout(() => {
    void refreshEntries().finally(() => scheduleEntries(ENTRIES_EVERY_MS))
  }, delay)
}

scheduleEntries(ENTRIES_FIRST_MS)

// 报告一次网络层失败，按需切换入口。返回的 Promise 在探测结束后 resolve（从不 reject），
// 调用方可以 await 它再重试，也可以不管。
// Report a network-level failure and switch entry points if needed. The promise resolves once
// probing is done (never rejects); callers may await it before retrying, or ignore it.
// mode 只给只读请求用（见文件头）；不传就是原来的规则。
// mode is for reads only (see the header); omitted means the original rule.
export function reportApiFailure(mode?: 'failed' | 'slow'): Promise<void> {
  if (API_CANDIDATES.length < 2) return Promise.resolve()
  if (probing) {
    if (mode) hurryProbe?.()
    return probing
  }
  const now = performance.now()
  if (now - lastProbeAt < PROBE_COOLDOWN_MS) return Promise.resolve()
  // 'slow' 的冷却单独记：它判定「慢但通」之后线路真断了，失败上报仍能马上探。
  // 'slow' has its own cooldown, so a real failure right after a "slow but working" verdict still probes.
  if (mode === 'slow') {
    if (now - lastSlowProbeAt < PROBE_COOLDOWN_MS) return Promise.resolve()
    lastSlowProbeAt = now
  } else lastProbeAt = now
  const from = API_BASE
  const alive = aliveCount
  probing = pickBase(mode, from)
    .then((best) => {
      // 慢线路保护：探测期间当前入口应答过，就不往后面的入口换。
      // Slow-line guard: never move to a later entry if the current one answered while probing.
      const later = API_CANDIDATES.indexOf(best) > API_CANDIDATES.indexOf(from)
      if (mode === 'slow' && later && API_BASE === from && aliveCount !== alive) return
      switchTo(best)
    })
    .catch(() => {
      // 全都连不上：多半是用户自己断网了，保持现状。
      // Nothing reachable: most likely the user is offline; keep the current base.
    })
    .finally(() => {
      probing = null
      hurryProbe = null
    })
  return probing
}

// 上次用的是陌生入口：说明内置的多半还不通。从内置入口起步，但马上探一轮，不等第一个请求失败。
// Last run ended on a stranger, so the built-ins are probably still unreachable: start from them, but
// probe right away instead of waiting for the first request to fail.
if (typeof window !== 'undefined' && configured) {
  const last = readStored()
  if (last && isStranger(last) && API_CANDIDATES.includes(last)) void reportApiFailure()
}
