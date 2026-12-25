// PRISMX Signal Lab · Service Worker
// ① Web Push：接收推送事件，弹系统通知，点击后打开或聚焦 /app。
// ② 离线壳：断网时导航请求回落到一张自带样式的离线页，而不是浏览器的报错页。
// ③ 推送心跳：记录最后一次收到推送的时间戳，供前端切回前台时评估 SW 存活状态。

// ---------- 离线壳 / offline shell ----------
//
// 加这一段之前，把站点装成 PWA 之后断网打开主屏图标，看到的是浏览器的
// "无法访问此网站"——一个装了图标、起了名字的应用，掉线时露出的却是浏览器的
// 错误页，观感上等同于「这个 App 坏了」。
//
// 设计上刻意保守，因为一个坏掉的 Service Worker 能把整个站点缓存死：
//
// 1. **只缓存离线页本身**（以及它需要的图标），不缓存 /assets/ 下带 hash 的
//    构建产物（2026-11-11 起有例外：只在网络失败时兜底用，见下方 ASSET_CACHE）。那些文件由 Vercel 的 CDN 负责，且文件名随内容变化天然安全；
//    在 SW 里再缓存一层只会多一个「用户拿到旧版本」的失效路径，收益却很小。
// 2. **导航请求一律 network-first**，只有网络真的失败才回落到离线页。绝不
//    cache-first：那会让用户在有网的情况下看到缓存的旧页面。
// 3. **非导航请求完全不拦截**（直接 return，不调用 respondWith），API、
//    WebSocket、图片全部走原生路径，SW 不参与。
// 4. skipWaiting + clients.claim：新版本立即接管，不必等所有标签页关闭。
//    没有这两句，改完 SW 之后用户可能好几天都跑在旧的那份上。
// 5. 缓存名带版本号，activate 时删掉其它版本，不留垃圾。
//
// Before this, installing the site as a PWA and opening it offline showed the
// browser's "can't reach this site" page — an app with its own icon and name
// exposing a browser error page, which reads as "this app is broken".
//
// Deliberately conservative, because a broken service worker can cache a site
// into a corner:
//
// 1. **Only the offline page itself is cached** (plus the icon it needs), never
//    the hashed build output under /assets/. Those are the CDN's job and are
//    inherently safe by filename; caching them again here would only add another
//    way for a user to get stuck on an old build, for very little gain.
// 2. **Navigations are always network-first**, falling back to the offline page
//    only when the network genuinely fails. Never cache-first — that would serve
//    a stale page to someone who is online.
// 3. **Non-navigation requests aren't intercepted at all** (plain return, no
//    respondWith), so API calls, WebSockets and images take their native path.
// 4. skipWaiting + clients.claim so a new version takes over immediately instead
//    of waiting for every tab to close — without them a user can run the old
//    worker for days after a change.
// 5. The cache name is versioned and other versions are deleted on activate.
//
// 2026-09-29 补充：网络真失败（fetch / 导航预加载 reject）时，先用缓存的 SPA 壳
// /app.html 兜底，再没有才回 offline.html。仍是 network-first——在线时永远拿最新页面，
// 不做「限时竞速」，所以不会给在线用户旧壳。壳只在 activate 时单独 fetch 一份放进缓存，
// 不缓存任何导航响应（/ 与公开页是预渲染 HTML，不是壳）。壳里引用的带 hash 资源仍靠浏览器
// 自己的 HTTP 缓存；缓存里没有壳、或壳起不来时，最坏情况和以前一样是一张空白/加载页，
// 由 lazyRetry 的整页重载兜底。缓存版本号随之升到 v2。
// Added 2026-09-29: on a genuine network failure (fetch / navigation preload reject) the
// cached SPA shell /app.html is tried first, offline.html only if that is missing. Still
// network-first — online users always get the latest page, no timed race, so no stale
// shell for them. The shell is fetched once on activate; no navigation response is ever
// cached (/ and the public pages are prerendered HTML, not the shell). Cache bumped to v2.
// v3（2026-12-22）：从这一版起存进来的壳一定成套；旧的 v2 壳可能缺文件，不能拿来做超时兜底，直接丢掉重拉。
// v3 (2026-12-22): shells stored from here on are always complete; a v2 one may miss files, so it is dropped.
const CACHE = "prismx-shell-v3"
const OFFLINE_URL = "/offline.html"
const APP_SHELL_URL = "/app.html"
const SHELL = [OFFLINE_URL, "/icons/icon-192.png"]

// 2026-11-11 补充：/assets/ 下带 hash 的构建产物也进缓存，但**只在网络失败时才用**。
// 起因：泉州等地按域名拦截我们的网站（换新域名也拦），已装 PWA 的 iOS 用户打开图标时导航失败、
// 回落到缓存的壳，可壳引用的 JS/CSS 只在浏览器 HTTP 缓存里——iOS 常清掉，于是白屏。壳能起来，
// 前端就会按 apiBase.ts 自动换到 IP 入口继续用。所以：
//   · 仍是 network-first：在线时永远走网络、拿最新文件，缓存只是失败后的兜底，不会把人钉在旧版；
//   · 每次成功拿到的 /assets/ 文件顺手存一份（懒加载的页面分块也就跟着进来了），
//     刷新壳时把壳里直接引用的那些预先拉齐；
//   · 只存 JS / CSS / 字体等非 HTML 响应（Vercel 对不存在的 /assets/ 会回 app.html，不能存）；
//   · 条目上限 ASSET_MAX，超了按存入先后删最旧的，旧版本的文件自然被挤掉。
// Added 2026-11-11: hashed /assets/ files are cached too, but **only used when the network
// fails**. Quanzhou and similar regions block our site by domain (fresh domains too); an
// installed iOS PWA then falls back to the cached shell, whose JS/CSS lived only in the HTTP
// cache that iOS often clears — blank screen. Once the shell boots, the frontend switches to the
// IP entry by itself (apiBase.ts). Network-first stays: online users always get fresh files.
// Every successful /assets/ response is stored (lazy chunks included) and the shell's direct
// references are prefetched when the shell refreshes; HTML responses are never stored (Vercel
// answers missing /assets/ with app.html); capped at ASSET_MAX, oldest first out.
//
// 2026-12-22 改：/assets/ 改为缓存优先，页面导航加超时（上面几段里与此不同的说法以这里为准）。
//   · 文件名带内容哈希，同名必同内容，本地有就直接用，不会把人钉在旧版——版本由 HTML 决定，
//     而 HTML 仍是先走网络。浏览器强制刷新（cache: reload / no-cache）照样走网络。
//   · 导航先等网络，超过 NAV_TIMEOUT_MS 还没应答、且本地有成套的壳，才先用壳打开；这次的网络响应
//     到了以后立刻刷新壳，下次打开就是新版。用户主动刷新、地址带扩展名的不走超时，一直等网络。
//   · 壳和它直接引用的文件成套：文件全部到手才换壳，缺一个就保留旧壳；清理时不删当前壳引用的文件。
//   · 接口、登录响应从来不进缓存：这里只碰本站 /assets/ 和 /app.html。
// Changed 2026-12-22 (supersedes the notes above where they differ): /assets/ is cache-first, navigations time out.
//   · Names carry a content hash, so a local copy is always right and never pins anyone to an old build: the
//     HTML decides the version and is still network-first. A forced refresh still goes to the network.
//   · Navigations wait for the network; only after NAV_TIMEOUT_MS, and only with a complete shell cached, does
//     the shell open first. When the network answers, the shell is refreshed at once, so the next open is
//     current. User reloads and addresses with a file extension never time out.
//   · The shell and its files are one set: it is replaced only once every file is in, else the old one stays,
//     and trimming never drops files the current shell references.
//   · API and auth responses are never cached: only same-origin /assets/ and /app.html are touched.
//
// 2026-12-24 改：主域名连不上时，页面和 /assets/ 改从备用域名拿（接口早就会自动换入口，见 apiBase.ts）。
//   · 起因：有的网络按名字拦主域名。接口走备用入口照常能用，页面却只能用本机存的旧壳；发版后旧壳要的
//     文件哪里都没有了，没打开过的页面一直「加载失败」，刷新多少次都还是旧版。
//   · 顺序：主域名失败就立刻换；一直没应答，页面等 NAV_BACKUP_MS、文件等 ASSET_BACKUP_MS 后同时去问备用的，
//     谁先到用谁。主域名正常时一个多余的请求都不发。
//   · 备用域名的响应重新包一层再交给页面：不包的话它带着别的域名的地址，会被页面的 CSP 拦下，模块之间的
//     相对引用也会指到别的域名去。只带路径，不带查询串（重设密码之类的链接里有口令）。
//   · 备用域名回的网页必须带着 CSP（vercel.json 用 Access-Control-Expose-Headers 放行读取），否则不用。
//   · 只列已经公开的域名：新买的不要加在这里，理由见 apiBase.ts 文件头。IP 入口由页面发消息告诉这里
//     （BACKUP_ORIGINS），存在缓存里。fetch 受 sw.js 自己的 CSP 约束，新增主机还要进 vercel.json 的 connect-src。
// Changed 2026-12-24: when the main domain is unreachable, pages and /assets/ come from a backup domain (the API
// already fails over, see apiBase.ts).
//   · Some networks block the main domain by name. The API kept working through its backups while pages were stuck on
//     the cached old shell, whose files no longer exist anywhere after a release: endless "failed to load".
//   · On failure switch at once; on silence, ask the backups too after NAV_BACKUP_MS (pages) / ASSET_BACKUP_MS (files)
//     and take whichever answers first. Nothing extra is requested while the main domain works.
//   · Backup responses are re-wrapped: otherwise they carry another origin's URL, which the page's CSP rejects and
//     which breaks relative module imports. Only the path is sent, never the query (reset links carry tokens).
//   · A backup page must come with its CSP (readable via Access-Control-Expose-Headers in vercel.json), else unused.
//   · Public domains only; do not add newly bought ones (see the header of apiBase.ts). The page tells us the IP
//     entries by message (BACKUP_ORIGINS). fetch() here obeys sw.js's own CSP: new hosts need connect-src too.
//
// 2026-12-25 改（安全审计 #54）：备用来源给的页面和文件，先按构建时生成的指纹清单 /site-files.json 核对，
// 对不上的不用；否则谁拿到一个备用域名，谁就能替换主站页面、拿走登录状态。
//   · 清单平时从主域名拿，跟着壳一起刷新，留最近两版。内容在本机这份里的直接用。
//   · 本机清单里没有（主域名不通又刚发了新版）：同时问所有备用来源要清单，两家给的一模一样才信。
//   · 其他来源全都没应答时只能信唯一应答的那家（不然只剩一个 IP 通的地区发版后就打不开新页面）。
//     这是剩下的风险；这种清单只放内存，不存。
//   · 页面的 CSP 用清单里的，其余响应头只留下面 KEEP_HEADERS 这几个。
// Changed 2026-12-25 (security audit #54): whatever a backup gives us is checked against /site-files.json, the
// fingerprint list written at build time; otherwise whoever gets hold of one backup domain could replace the main
// site's pages and take the login.
//   · The list normally comes from the main domain, refreshed with the shell, last two versions kept. Content found
//     in this local copy is used straight away.
//   · Not in it (main down right after a release): every backup is asked for its list, and it counts only if two of
//     them give the very same one.
//   · If every other backup is silent, the only one that answers has to do (regions where a single IP gets through
//     would lose new releases otherwise). That is the remaining risk; such a list stays in memory, never stored.
//   · A page gets its CSP from the list; of the other headers only KEEP_HEADERS survive.
const ASSET_CACHE = "prismx-assets-v1"
const ASSET_MAX = 400
const NAV_TIMEOUT_MS = 5000
const SITE_ORIGINS = [
  "https://www.prismxsignallab.com",
  "https://www.pmxsl.com",
  "https://www.ljlhxhsys.com",
  "https://www.xhljlh.com",
  "https://www.shbywz.com",
]
const EXTRA_ORIGINS_KEY = "/__backup-origins"
const NAV_BACKUP_MS = 3000
const ASSET_BACKUP_MS = 4000
// 前一个备用域名多久没应答就同时问下一个 / how long one backup gets before the next is asked too
const BACKUP_GAP_MS = 1500
// 页面主请求已经失败时，最多再等备用域名多久才用本机的壳：平常打开 / 主动刷新（必须是新版，多等一会）
// Once the main request failed, how long the backups get before the cached shell: normal open / reload (wants fresh)
const NAV_FAILED_GRACE_MS = 2000
const RELOAD_FAILED_GRACE_MS = 8000
// 主域名刚失败过：这段时间里文件先问备用域名 / main just failed: files ask the backups first for this long
const MAIN_DOWN_MS = 2 * 60 * 1000
const FILES_URL = "/site-files.json"
const FILES_KEY = "/__site-files"
// 问备用来源要清单最多等多久 / 没核对上时隔多久可以再问一次
// How long the backups get to send their lists / how soon they may be asked again after a mismatch
const FILES_WAIT_MS = 3000
const FILES_RETRY_MS = 10 * 1000
const KEEP_HEADERS = ["content-type", "cache-control", "referrer-policy", "permissions-policy", "x-content-type-options", "x-frame-options"]
const STATIC_PATH = /^\/(?:fonts|icons|persona-art)\/|^\/logo[\w-]*\.png$/
let _mainDownUntil = 0
let _goodBackup = ""

let _backups
// 本页可用的备用域名，按优先级排；本地开发、预览部署等不认识的域名上是空的。
// Backups usable from this origin, in priority order; empty on origins we don't know (dev, preview deploys).
function backupOrigins() {
  if (!_backups) {
    _backups = caches
      .match(EXTRA_ORIGINS_KEY, { cacheName: CACHE })
      .then((r) => (r ? r.json() : []))
      .catch(() => [])
      .then((extra) => {
        const all = SITE_ORIGINS.concat(extra)
        return all.includes(self.location.origin) ? all.filter((o) => o !== self.location.origin) : []
      })
  }
  return _backups.then((list) => {
    if (self.navigator && self.navigator.onLine === false) return []
    return _goodBackup ? [_goodBackup].concat(list.filter((o) => o !== _goodBackup)) : list
  })
}

// 依次试：前一个失败、或 gapMs 没结果，就开始下一个；第一个成功的算数，全部失败才 reject。
// 有了结果就取消还在下载的其他几个（慢网络上不重复占带宽）；外层取消时整组停下。
// Try in turn: the next starts when one fails or stays silent for gapMs; first success wins, rejects if all fail.
// The others are cancelled once one wins (no double download on a slow line); an outer abort stops them all.
function inTurn(tries, gapMs, outer) {
  return new Promise((resolve, reject) => {
    let next = 0
    let running = 0
    let timer
    let lastErr = new TypeError("no backup")
    const controllers = []
    const stop = (keep) => {
      next = tries.length
      clearTimeout(timer)
      controllers.forEach((c) => { if (c !== keep) c.abort() })
    }
    if (outer) outer.addEventListener("abort", () => { stop(); reject(new TypeError("cancelled")) })
    const start = () => {
      clearTimeout(timer)
      if (next >= tries.length) {
        if (!running) reject(lastErr)
        return
      }
      const attempt = tries[next++]
      const controller = new AbortController()
      controllers.push(controller)
      running++
      if (next < tries.length) timer = setTimeout(start, gapMs)
      attempt(controller.signal).then(
        (v) => {
          stop(controller)
          resolve(v)
        },
        (err) => {
          running--
          lastErr = err
          start()
        }
      )
    }
    start()
  })
}

function parseFiles(text) {
  const v = JSON.parse(text)
  if (!v || typeof v.csp !== "string" || !Array.isArray(v.html) || !v.files || typeof v.files !== "object") {
    throw new TypeError("bad file list")
  }
  return v
}

let _known
// 本机存的清单，新的在前，最多两版 / the stored lists, newest first, two at most
function knownFiles() {
  if (!_known) {
    _known = caches
      .match(FILES_KEY, { cacheName: CACHE })
      .then((r) => (r ? r.json() : []))
      .catch(() => [])
  }
  return _known
}

function rememberFiles(list) {
  return knownFiles()
    .then((old) => {
      if (old.length && JSON.stringify(old[0]) === JSON.stringify(list)) return
      const next = [list].concat(old.slice(0, 1))
      _known = Promise.resolve(next)
      return caches.open(CACHE).then((c) => c.put(FILES_KEY, new Response(JSON.stringify(next))))
    })
    .catch(() => {})
}

// 从主域名刷新清单 / refresh the list from the main domain
function refreshFiles() {
  if (Date.now() < _mainDownUntil) return Promise.resolve()
  return fetch(FILES_URL, { cache: "no-cache" })
    .then((res) => (res.ok && !res.redirected ? res.text() : ""))
    .then((text) => rememberFiles(parseFiles(text)))
    .catch(() => {})
}

let _agreed
let _agreedAt = 0
let _agreedOk = false
// 备用来源公认的清单；maxAge 内问过就用上次的结果 / the list the backups agree on; reused within maxAge
function agreedFiles(maxAge) {
  if (_agreed && Date.now() - _agreedAt < (_agreedOk ? maxAge : FILES_RETRY_MS)) return _agreed
  _agreedAt = Date.now()
  _agreedOk = true
  _agreed = backupOrigins().then((origins) => new Promise((resolve, reject) => {
    const seen = new Map()
    const controller = new AbortController()
    let left = origins.length
    let timer
    const finish = () => {
      clearTimeout(timer)
      controller.abort()
      if (seen.size === 1) resolve(seen.values().next().value)
      else reject(new TypeError("no agreed file list"))
    }
    timer = setTimeout(finish, FILES_WAIT_MS)
    if (!left) return finish()
    origins.forEach((origin) => {
      fetch(origin + FILES_URL, { mode: "cors", credentials: "omit", cache: "no-cache", signal: controller.signal })
        .then((res) => {
          if (!res.ok || res.redirected) throw new TypeError("no file list")
          return res.text()
        })
        .then((text) => {
          const list = parseFiles(text)
          if (!seen.has(text)) return void seen.set(text, list)
          clearTimeout(timer)
          controller.abort()
          rememberFiles(list)
          resolve(list)
        })
        .catch(() => {})
        .then(() => { if (!--left) finish() })
    })
  }))
  _agreed.catch(() => { _agreedOk = false })
  return _agreed
}

// 与 scripts/site-files.mjs 的算法一致：SHA-256 前 128 位的 base64 / same as scripts/site-files.mjs
function fingerprint(buf) {
  return self.crypto.subtle
    .digest("SHA-256", buf)
    .then((d) => btoa(String.fromCharCode.apply(null, new Uint8Array(d, 0, 16))).slice(0, 22))
}

// 内容在哪份清单里，都没有就 reject。页面不分路径，是本站的任何一页都行。
// The list the content is in; rejects if none. Pages are matched by content alone: any page of ours will do.
function listed(path, buf, isPage) {
  return fingerprint(buf).then((hash) => {
    const find = (lists) => lists.find((l) => (isPage ? l.html.includes(hash) : l.files[path] === hash))
    const need = (l) => {
      if (l) return l
      throw new TypeError("not our file")
    }
    return knownFiles().then(
      (known) =>
        find(known) ||
        agreedFiles(MAIN_DOWN_MS)
          .then((l) => find([l]) || agreedFiles(FILES_RETRY_MS).then((l2) => find([l2])))
          .then(need)
    )
  })
}

// 从备用域名拿一份，accept 不认的（被劫持的页面、防抓取的空白页）、和清单对不上的换下一家。
// Fetch from the backups; what accept refuses (hijacked or anti-crawler pages) or the list doesn't know moves on.
function fromBackup(path, accept, cache, outer) {
  return backupOrigins().then((origins) =>
    inTurn(
      origins.map((origin) => (signal) =>
        fetch(origin + path, { mode: "cors", credentials: "omit", cache, signal }).then((res) => {
          if (!accept(res)) throw new TypeError("backup refused " + res.status)
          const isPage = accept === isBackupPage
          return res.arrayBuffer().then((body) =>
            listed(path, body, isPage).then((list) => {
              const headers = new Headers()
              KEEP_HEADERS.forEach((h) => { if (res.headers.has(h)) headers.set(h, res.headers.get(h)) })
              if (isPage) headers.set("content-security-policy", list.csp)
              _goodBackup = origin
              return new Response(body, { status: 200, headers })
            })
          )
        })
      ),
      BACKUP_GAP_MS,
      outer
    )
  )
}

function isBackupPage(res) {
  return (
    res.ok &&
    !res.redirected &&
    (res.headers.get("content-type") || "").includes("text/html") &&
    res.headers.has("content-security-policy")
  )
}
const pageFromBackup = (path) => fromBackup(path, isBackupPage, "no-cache")

// 一个 /assets/ 文件：主域名，不行再备用域名 / one /assets/ file: the main domain, else the backups
function fetchAsset(req, path) {
  let cancelled = false
  // 备用的也都不行时，页面看到的仍是主域名那次的结果 / if the backups fail too, the page still sees main's own outcome
  let serverError
  let mainErr
  const main = () =>
    fetch(req).then(
      (res) => {
        if (res.status < 500) return res
        serverError = res
        throw new TypeError("HTTP " + res.status)
      },
      (err) => {
        // 页面自己取消的，不是连不上 / cancelled by the page, not a dead line
        cancelled = !!err && err.name === "AbortError"
        mainErr = err
        throw err
      }
    )
  const backup = (signal) =>
    cancelled
      ? Promise.reject(new TypeError("cancelled"))
      : fromBackup(path, isStorableAsset, "default", signal).then((res) => {
          _mainDownUntil = Date.now() + MAIN_DOWN_MS
          return res
        })
  return inTurn(Date.now() < _mainDownUntil ? [backup, main] : [main, backup], ASSET_BACKUP_MS).catch((err) => {
    if (serverError) return serverError
    throw mainErr || err
  })
}

function isStorableAsset(res) {
  if (!res || !res.ok || res.redirected) return false
  return !(res.headers.get("content-type") || "").includes("text/html")
}

function shellAssetUrls(html) {
  return Array.from(new Set(html.match(/\/assets\/[^"'\s)]+/g) || []))
}

// 壳连同它直接引用的文件都在本地才返回壳，否则 undefined
// The cached shell, only if every file it references is cached too; else undefined
function completeShell() {
  return caches.match(APP_SHELL_URL, { cacheName: CACHE }).then((shell) => {
    if (!shell) return undefined
    return Promise.all([shell.clone().text(), caches.open(ASSET_CACHE)])
      .then(([html, c]) => Promise.all(shellAssetUrls(html).map((u) => c.match(u))))
      .then((hits) => (hits.every(Boolean) ? shell : undefined))
  })
}

function trimAssets() {
  return caches.open(ASSET_CACHE).then((c) =>
    c.keys().then((keys) => {
      const extra = keys.length - ASSET_MAX
      if (extra <= 0) return
      return caches
        .match(APP_SHELL_URL, { cacheName: CACHE })
        .then((r) => (r ? r.text() : ""))
        .then((html) => {
          const keep = new Set(shellAssetUrls(html))
          const old = keys.filter((k) => !keep.has(new URL(k.url).pathname))
          return Promise.all(old.slice(0, extra).map((k) => c.delete(k)))
        })
    })
  )
}

// 把壳里直接引用的 /assets/ 文件拉进缓存（已有的跳过）。返回是否全部到手。
// Prefetch the /assets/ files the shell references directly (skipping cached ones); resolves to
// whether every one of them is in.
function cacheShellAssets(html) {
  return caches
    .open(ASSET_CACHE)
    .then((c) =>
      Promise.all(
        shellAssetUrls(html).map((u) =>
          c.match(u).then((hit) => {
            if (hit) return true
            return fetchAsset(u, u)
              .then((res) => (isStorableAsset(res) ? c.put(u, res).then(() => true) : false))
              .catch(() => false)
          })
        )
      )
    )
    .then((got) => got.every(Boolean))
    .catch(() => false)
}

// 拉一份最新的 SPA 壳进缓存。失败不影响任何流程（离线时最多少一个兜底）。
// Fetch a fresh SPA shell into the cache. Failure changes nothing else.
function cacheAppShell() {
  return Promise.all([refreshShell(), refreshFiles()])
}

function refreshShell() {
  const main = () => fetch(APP_SHELL_URL, { cache: "no-cache" })
  const backup = () => pageFromBackup(APP_SHELL_URL)
  return inTurn(Date.now() < _mainDownUntil ? [backup, main] : [main, backup], ASSET_BACKUP_MS)
    .then((res) => {
      // 重定向（如公共 WiFi 认证页）或非 HTML 的响应不能当壳缓存
      // A redirected (e.g. captive portal) or non-HTML response must not become the shell
      if (!res || !res.ok || res.redirected) return
      if (!(res.headers.get("content-type") || "").includes("text/html")) return
      const copy = res.clone()
      return copy
        .text()
        .then(cacheShellAssets)
        .then((complete) => {
          // 缺文件就不换壳，下次导航再试 / incomplete: keep the old shell, retry on the next navigation
          if (!complete) {
            _shellRefreshedAt = 0
            return
          }
          return caches.open(CACHE).then((c) => c.put(APP_SHELL_URL, res)).then(trimAssets)
        })
    })
    .catch(() => {})
}

// 壳只在 activate 时拉一次的话，部署了新版本而 sw.js 没变时 SW 不会重新激活，缓存里那份
// 壳会一直引用已被删掉的旧 hash 资源，离线兜底打开就是白屏。所以每次导航成功（说明在线）
// 后在后台顺手刷新一次壳，跟上部署；按时间节流，避免每次整页导航都多一个请求。
// SW 被回收后节流计时归零，只会多刷一次，无害。
// Fetching the shell only on activate goes stale: a deploy that leaves sw.js unchanged never
// re-activates the worker, so the cached shell keeps pointing at deleted hashed chunks and the
// offline fallback opens blank. So after each successful (hence online) navigation the shell is
// refreshed in the background to track deploys, throttled so not every full navigation costs an
// extra request. The throttle resets if the worker is recycled — just one extra refresh.
const SHELL_REFRESH_MIN_MS = 5 * 60 * 1000
let _shellRefreshedAt = 0
function maybeRefreshAppShell() {
  const now = Date.now()
  if (now - _shellRefreshedAt < SHELL_REFRESH_MIN_MS) return Promise.resolve()
  _shellRefreshedAt = now
  return cacheAppShell()
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(SHELL))
      // 壳缓存失败不能阻止安装：装不上 SW 就连推送也一起没了，而推送才是这个
      // SW 最初存在的理由。离线页缺失只是少一个兜底。
      // A failed shell cache must not block installation: without the worker
      // there's no push either, and push is why this worker exists at all. A
      // missing offline page only costs the fallback.
      .catch(() => {})
      .then(() => self.skipWaiting())
  )
})

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(names.filter((n) => n !== CACHE && n !== ASSET_CACHE).map((n) => caches.delete(n)))
      )
      // 导航预加载：SW 被系统杀掉后，下一次导航要先把 SW 冷启动起来才能发请求——
      // 开了它，浏览器在启动 SW 的同时就把导航请求发出去，fetch 里用 preloadResponse
      // 接住，省掉「等 SW 启动」那一段串行（老手机上是几十到几百毫秒）。
      // 存在性判断：Safari 15.4 以前、Firefox 没有 navigationPreload。enable 失败也不能
      // 挡住 claim，所以单独 catch。
      // Navigation preload: when the worker was killed, the next navigation has to
      // boot it before any request goes out; with preload the browser starts the
      // navigation request in parallel and fetch() picks it up via preloadResponse.
      // Feature-checked (absent before Safari 15.4 and in Firefox); a failed enable
      // must not block claim, hence its own catch.
      .then(() => {
        if (self.registration.navigationPreload) {
          return self.registration.navigationPreload.enable().catch(() => {})
        }
      })
      .then(() => self.clients.claim())
      // claim 之后再去拉壳：不拖慢接管；waitUntil 保证 SW 不会在它完成前被回收。
      // Shell fetch after claim so takeover isn't delayed; waitUntil keeps the worker alive.
      .then(() => {
        _shellRefreshedAt = Date.now()
        return cacheAppShell()
      })
  )
})

self.addEventListener("fetch", (event) => {
  const req = event.request
  // 本站 /assets/ 构建产物：本地有就用，没有再下并存一份（见顶部 2026-12-22）。
  // Same-origin /assets/: local copy first, else fetch and store (see top, 2026-12-22).
  if (req.method === "GET" && req.mode !== "navigate") {
    const url = new URL(req.url)
    if (url.origin === self.location.origin && url.pathname.startsWith("/assets/")) {
      const local = () => caches.match(url.pathname, { cacheName: ASSET_CACHE }).catch(() => undefined)
      const fromNetwork = () =>
        fetchAsset(req, url.pathname).then((res) => {
          if (isStorableAsset(res)) {
            const copy = res.clone()
            const stored = caches
              .open(ASSET_CACHE)
              .then((c) => c.put(url.pathname, copy))
              .then(trimAssets)
              .catch(() => {})
            // 事件可能已经结束，那就不等存完 / the event may be over; then don't hold it open
            try { event.waitUntil(stored) } catch (e) { /* ignore */ }
          }
          return res
        })
      if (req.cache === "reload" || req.cache === "no-cache" || req.cache === "no-store") {
        event.respondWith(
          fromNetwork().catch((err) =>
            local().then((hit) => {
              if (hit) return hit
              throw err
            })
          )
        )
      } else {
        event.respondWith(local().then((hit) => hit || fromNetwork()))
      }
      return
    }
    // 主域名刚失败过：字体、图标、插画也去备用域名拿；平时不碰，浏览器自己处理
    // Main just failed: fonts, icons and artwork come from the backups too; otherwise left to the browser
    if (url.origin === self.location.origin && Date.now() < _mainDownUntil && STATIC_PATH.test(url.pathname)) {
      event.respondWith(fetchAsset(req, url.pathname))
      return
    }
  }
  // 其余只管页面导航。API / WS / 图片等一概不碰——不调用
  // respondWith 就等于把它们交回浏览器原生处理。
  // Otherwise navigations only. API / WS / images are left alone —
  // not calling respondWith hands the request back to the browser untouched.
  if (req.mode !== "navigate") return
  // /dl/ 是 APK 下载跳转（vercel.json 按国家 307 到腾讯云 / GitHub），交给浏览器原生处理：
  // 万一 SW 里的 fetch 失败，下面的兜底会回 app.html，用户扫码就只看到网页、下不到 APK。
  // /dl/ is the APK download redirect; leave it to the browser so a failed fetch can never
  // fall back to the app shell (scan → just the website, no APK).
  const path = new URL(req.url).pathname
  if (path.startsWith("/dl/")) return
  let servedShell = false
  let mainOk = false
  const network =
    // 先用导航预加载的响应（activate 里开的），没有（不支持 / 没开上）再自己 fetch。
    // preloadResponse 在不支持的浏览器上是 undefined，Promise.resolve 一并接住。
    // 仍是 network-first：预加载失败（断网）与 fetch 失败一样落到离线页。
    // Prefer the navigation-preload response (enabled on activate), else fetch.
    // preloadResponse is undefined where unsupported; Promise.resolve covers it.
    // Still network-first: a failed preload falls back to the offline page like fetch.
    // 冷启动拿到的壳可能已经旧了：超时先用了壳的那次，网络到了要立刻刷新壳，不受节流限制。
    // If the shell was served on timeout, refresh it right away once the network answers, unthrottled.
    Promise.resolve(event.preloadResponse)
      .then((pre) => pre || fetch(req))
      .then((res) => {
        // 在线导航成功：后台刷新缓存的壳（不阻塞本次响应）。
        // Online navigation succeeded: refresh the cached shell in the background.
        // waitUntil 在 respondWith 的 promise 解决前调用，事件仍处于活跃期；保险起见仍包 try。
        // Called before respondWith's promise settles, so the event is still active; try anyway.
        if (res && res.ok) {
          mainOk = true
          _mainDownUntil = 0
          if (servedShell) _shellRefreshedAt = 0
          try { event.waitUntil(maybeRefreshAppShell()) } catch (e) { /* ignore */ }
        }
        return res
      })
  const fallback = () =>
    // 缓存的 SPA 壳 → 离线页 → 纯文本 503 / cached SPA shell → offline page → plain 503
    caches
      .match(APP_SHELL_URL)
      .then((r) => r || caches.match(OFFLINE_URL))
      .then((r) => r || new Response("offline", { status: 503 }))
  // 主动刷新（含 lazyRetry 发版后的整页重载）必须拿到新页面；带扩展名的是文件，不是站内页面。
  // A reload (lazyRetry's post-release one included) must get the fresh page; a path with an extension is a file.
  const isReload = req.cache === "reload" || req.cache === "no-cache" || req.isReloadNavigation === true
  const canTimeOut = req.method === "GET" && !isReload && !/\.[^/]*$/.test(path)
  // 带扩展名的是文件，不去备用域名找网页 / a path with an extension is a file, not a page the backups can give
  const wantsBackup = req.method === "GET" && !/\.[^/]*$/.test(path)
  let backup
  // 只问一次；拿到后顺手把本机的壳也换成新版 / asked once; a success also refreshes the cached shell
  const askBackup = () =>
    backup ||
    (backup = pageFromBackup(path).then((res) => {
      if (!mainOk) _mainDownUntil = Date.now() + MAIN_DOWN_MS
      try { event.waitUntil(maybeRefreshAppShell()) } catch (e) { /* ignore */ }
      return res
    }))
  event.respondWith(
    new Promise((resolve) => {
      let timer
      let backupTimer
      const done = (res) => {
        clearTimeout(timer)
        clearTimeout(backupTimer)
        resolve(res)
      }
      if (wantsBackup) {
        const wait = Date.now() < _mainDownUntil ? 0 : NAV_BACKUP_MS
        backupTimer = setTimeout(() => askBackup().then(done, () => {}), wait)
      }
      network.then(done, () => {
        clearTimeout(timer)
        clearTimeout(backupTimer)
        if (!wantsBackup) return done(fallback())
        // 备用域名有限时：先到用新页面，到点或失败就用本机的壳
        // The backups get a limited time: a fresh page if it arrives, else the cached shell
        timer = setTimeout(() => done(fallback()), isReload ? RELOAD_FAILED_GRACE_MS : NAV_FAILED_GRACE_MS)
        askBackup().then(done, () => done(fallback()))
      })
      if (!canTimeOut) return
      timer = setTimeout(() => {
        completeShell().then((shell) => {
          // 没有成套的壳就接着等网络 / no complete shell: keep waiting for the network
          if (!shell) return
          servedShell = true
          done(shell)
        }).catch(() => {})
      }, NAV_TIMEOUT_MS)
    })
  )
  // 先用壳打开后，仍让网络请求跑完，好把壳刷新到新版
  // Let the network request finish even after the shell was served, so the shell gets refreshed
  event.waitUntil(network.catch(() => {}))
})

// ---------- Web Push ----------
// 最后一次收到推送的时间戳（毫秒），供前端评估 SW 存活。
// Timestamp (ms) of the last received push; used by the frontend to check SW liveness.
let _lastPushAt = 0
self.addEventListener("push", (event) => {
  _lastPushAt = Date.now()
  let data = { title: "PRISMX Signal", body: "新信号" }
  if (event.data) {
    try {
      data = event.data.json()
    } catch {
      // 非 JSON 载荷（如 DevTools 手动推送）回退为纯文本 / fallback for non-JSON payload
      data = { title: "PRISMX Signal", body: event.data.text() }
    }
  }
  // 载荷是合法 JSON 但不是对象（如数字 / null）时也要有标题可用。
  // A valid-JSON payload that isn't an object still needs a usable title.
  if (!data || typeof data !== "object") data = { body: String(data) }
  const title = typeof data.title === "string" && data.title ? data.title : "PRISMX Signal"
  const body = typeof data.body === "string" ? data.body : ""
  const promise = self.registration
    .showNotification(title, {
      body: body,
      icon: data.icon || "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      // 每条信号用唯一 tag，避免后一条覆盖前一条导致“丢通知”；renotify 确保每条都提醒。
      // Unique tag per signal so a new one doesn't replace the previous; renotify alerts each time.
      tag: data.tag || `prismx-signal-${Date.now()}`,
      renotify: true,
      requireInteraction: false,
      data: { url: data.url || "/app" },
    })
    // 带全套选项那次弹失败了（某个选项在这个引擎上不被接受），退回只带标题正文再弹一次。
    // 这一步不是锦上添花：Web Push 订阅是 userVisibleOnly 的，收到推送却没弹出任何通知，
    // Safari（iOS 主屏 Web App）会把这个订阅直接作废、Chrome 会改弹一条「本站已在后台更新」——
    // 前者等于这台 iPhone 从此再也收不到推送，而且没有任何报错。
    // If the full-options call fails (an option this engine rejects), retry with just title
    // and body. Not a nicety: subscriptions are userVisibleOnly, and a push that shows nothing
    // gets the subscription revoked by Safari (iOS home-screen apps) or a generic "site
    // updated in the background" from Chrome — the former silently ends push on that iPhone.
    .catch(() => self.registration.showNotification(title, { body: body, data: { url: "/app" } }))
  event.waitUntil(promise)
})

// 浏览器可能主动轮换/作废推送订阅（Chrome 尤其常见）。不处理这个事件的话，
// 旧 endpoint 推送时 410、被后端清理，这台设备就静默"失聪"了，直到用户手动
// 重开开关。这里用旧订阅同一把公钥立即重订阅；新 endpoint 的 JSON 通过
// postMessage 广播给所有打开的前端页面，由它们立即上报后端——此前只重新订阅，
// 新 endpoint 不上报，要等用户下次打开站点 Layout 的 ensure 逻辑才补，
// Chrome 轮换后可能几天收不到通知。
// Browsers can rotate/expire a push subscription on their own (Chrome
// especially). Re-subscribe immediately with the same key; broadcast the new
// endpoint JSON to every open client so they can report it to the backend
// immediately — previously the new endpoint was never reported, and the user
// had to wait until the next site visit for Layout's ensure logic to catch
// up, potentially losing notifications for days after a Chrome rotation.
self.addEventListener("pushsubscriptionchange", (event) => {
  // 不用 ?. / ??：这份文件不经 Vite 转译、原样跑在浏览器引擎上，Chrome 80 以下
  // 见到这两个运算符会整份语法错误、注册失败，推送与离线壳一起没了。
  // No ?. / ?? here: this file is served as-is (not transpiled by Vite), and a
  // syntax error on Chrome < 80 fails registration — push and offline shell alike.
  const oldSub = event.oldSubscription
  const key = oldSub && oldSub.options ? oldSub.options.applicationServerKey : undefined
  if (!key) return
  event.waitUntil(
    self.registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: key,
    }).then((sub) => {
      const raw = sub.toJSON()
      // broadcast to open clients so they immediately report the new subscription
      return self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
        for (const client of clients) {
          client.postMessage({ type: "PUSH_SUB_RENEWED", endpoint: raw.endpoint, keys: raw.keys })
        }
      })
    })
  )
})

// 推送载荷里的跳转地址只接受本站的相对路径。
//
// data.url 来自推送消息，而推送消息的可信度取决于后端与 VAPID 私钥——一旦其中任何
// 一环失守，攻击者就能推一条通知，用户点一下便被带去任意外站（典型是一个仿本站的
// 钓鱼登录页，而且它是"从通知点进来的"，比一条陌生链接更容易取信）。正常业务永远
// 只跳站内页面，所以限制成相对路径不损失任何功能。
//
// 以 "/" 开头不等于站内：`//evil.example`、`/\evil.example`、中间夹制表符的写法都会被解析成外站，
// 所以按 URL 标准解析后比来源，不数字符。跳转也只用解析后的完整地址。
//
// Only same-origin relative paths from the push payload are honoured. data.url
// arrives in the push message, whose trustworthiness rests on the backend and the
// VAPID key; if either is compromised, a pushed notification becomes a one-click
// trip to any external site — typically a lookalike login page, made more
// convincing by arriving through a notification. Real notifications only ever
// link to in-app pages, so this costs nothing. A leading "/" proves nothing:
// `//evil.example`, `/\evil.example` and variants with a tab inside all resolve to
// another site, so the URL is parsed and its origin compared, and only the parsed
// absolute address is ever opened.
function safeNotificationUrl(raw) {
  if (typeof raw !== "string" || !raw.startsWith("/")) return "/app"
  try {
    return new URL(raw, self.location.origin).origin === self.location.origin ? raw : "/app"
  } catch (e) {
    return "/app"
  }
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close()
  const data = event.notification.data
  const url = safeNotificationUrl(data ? data.url : undefined)
  const target = new URL(url, self.location.origin).href
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clients) => {
        // 复用任意一个本站已开窗口，聚焦后再导航到目标页。
        //
        // 原来的判据是 client.url.includes(url)：命中就只 focus 不导航，于是停在
        // /app/orders 的窗口收到指向 /app/signals 的通知时，因为 URL 里含 "/app"
        // 而被判为"已经在目标页"，聚焦后仍停在订单页——点了通知却没去该去的地方。
        // 不命中则新开一个窗口，同一个应用因此可能开出好几个。
        //
        // 改成"先找同源窗口，聚焦，再导航"两件事同时解决：不会重复开窗，落点也一
        // 定正确。navigate 需要窗口受本 SW 控制，不可用时退回 openWindow。
        //
        // Reuse any existing window for this origin, focus it, then navigate.
        // The old test was client.url.includes(url), which focused without
        // navigating: a window sitting on /app/orders receiving a notification
        // for /app/signals matched merely because the URL contains "/app", so it
        // was focused and stayed on the orders page — the click went nowhere. A
        // miss opened another window, so the app could end up with several.
        // Focus-then-navigate fixes both: no duplicate windows, and the landing
        // page is always right. navigate() needs a client this SW controls; fall
        // back to openWindow when it isn't available.
        for (const client of clients) {
          if (new URL(client.url).origin !== self.location.origin) continue
          if ("focus" in client) {
            const focused = client.focus()
            if ("navigate" in client && client.url !== target) {
              return Promise.resolve(focused)
                .then(() => client.navigate(target))
                .catch(() => self.clients.openWindow(target))
            }
            return focused
          }
        }
        return self.clients.openWindow(target)
      })
  )
})

// 响应前端的 SW 存活查询：返回最后一次收到推送的时间。
// 前端切回前台时发消息请求这个值，若间隔过大说明 SW 可能被 OS 杀死后重建过。
// Respond to the frontend's SW-liveness query: returns the most recent push
// timestamp. When the gap is too large after returning to foreground, the SW
// was likely killed by the OS and re-spawned — the frontend uses this to
// decide whether to silently re-subscribe.
self.addEventListener("message", (event) => {
  // 页面告诉我们 IP 入口（不写在这个文件里），存起来：SW 随时会被系统回收
  // The page tells us the IP entries (kept out of this file); stored because the worker can be killed any time
  if (event.data && event.data.type === "BACKUP_ORIGINS" && Array.isArray(event.data.origins)) {
    const origins = event.data.origins.filter((o) => typeof o === "string" && /^https:\/\/[\w.-]+$/.test(o)).slice(0, 10)
    _backups = undefined
    event.waitUntil(
      caches.open(CACHE).then((c) => c.put(EXTRA_ORIGINS_KEY, new Response(JSON.stringify(origins))))
        .then(() => { _backups = undefined })
        .catch(() => {})
    )
    return
  }
  if (event.data && event.data.type === "PING_PUSH_HEARTBEAT") {
    const p = event.ports ? event.ports[0] : undefined
    if (p) p.postMessage({ lastPushAt: _lastPushAt })
  }
})


