// public/sw.js 不经打包、原样上线，这里在沙箱里跑真文件，钉住缓存规则。
// public/sw.js ships as-is; the real file runs in a sandbox here to pin its caching rules.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FRONTEND_ROOT } from './check-csp-hashes.mjs'

const ORIGIN = 'https://www.example.test'
const code = readFileSync(join(FRONTEND_ROOT, 'public/sw.js'), 'utf8')
const abs = (r) => new URL(typeof r === 'string' ? r : r.url, ORIGIN).href

function fakeCaches() {
  const stores = new Map()
  const open = async (name) => {
    if (!stores.has(name)) stores.set(name, new Map())
    const m = stores.get(name)
    return {
      match: async (r) => m.get(abs(r))?.clone(),
      put: async (r, res) => void m.set(abs(r), res),
      delete: async (r) => m.delete(abs(r)),
      keys: async () => [...m.keys()].map((url) => ({ url })),
      addAll: async (list) => list.forEach((u) => m.set(abs(u), new Response('static'))),
    }
  }
  return {
    stores,
    open,
    keys: async () => [...stores.keys()],
    delete: async (n) => stores.delete(n),
    match: async (r, opt) => {
      for (const n of opt?.cacheName ? [opt.cacheName] : stores.keys()) {
        const hit = await (await open(n)).match(r)
        if (hit) return hit
      }
    },
  }
}

const html = (body) => new Response(body, { headers: { 'content-type': 'text/html' } })
const js = (body) => new Response(body, { headers: { 'content-type': 'text/javascript' } })
const shellOf = (v) => `<script src="/assets/index-${v}.js"></script><script type="application/json">{"f":["Page-${v}.js"],"core":["/assets/Layout-${v}.js"]}</script>`

// net(path, req, origin, init) → Response | Promise；site 是「线上」 / net answers for the live site
function boot(net, origin = ORIGIN) {
  const on = {}
  const caches = fakeCaches()
  const calls = []
  const fetch = vi.fn((r, init) => {
    const url = new URL(typeof r === 'string' ? r : r.url, origin)
    calls.push(url.origin === origin ? url.pathname : url.href)
    return Promise.resolve().then(() => net(url.pathname, r, url.origin, init))
  })
  const self = {
    addEventListener: (t, fn) => void (on[t] = fn),
    location: { origin },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
    registration: {},
  }
  vm.runInNewContext(code, { self, caches, fetch, URL, Response, Headers, AbortController, Set, Promise, Date, console, setTimeout: (...a) => setTimeout(...a), clearTimeout: (t) => clearTimeout(t) })
  const fire = (type, extra = {}) => {
    const waits = []
    let answer
    on[type]({ waitUntil: (p) => void waits.push(p), respondWith: (p) => void (answer = Promise.resolve(p)), ...extra })
    return { answer, done: async () => { for (let i = 0; i < waits.length; i++) await waits[i] } }
  }
  const request = (path, over = {}) => fire('fetch', { request: { url: origin + path, method: 'GET', mode: 'cors', cache: 'default', ...over } })
  const nav = (path, over = {}) => request(path, { mode: 'navigate', ...over })
  const install = async () => { await fire('install').done(); await fire('activate').done() }
  const message = (data) => fire('message', { data }).done()
  return { caches, calls, install, request, nav, message }
}

const site = (v) => (path) => {
  if (path === '/app.html') return html(shellOf(v))
  if (path.startsWith('/assets/')) return path.includes(`-${v}.`) ? js(path) : new Response('gone', { status: 404 })
  return html(`page ${v}`)
}

describe('sw.js', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('带哈希的文件：下过一次就用本地的 / hashed assets: local after the first download', async () => {
    const sw = boot(site('a'))
    const first = sw.request('/assets/Page-a.js')
    expect(await (await first.answer).text()).toBe('/assets/Page-a.js')
    await first.done()
    sw.calls.length = 0
    expect(await (await sw.request('/assets/Page-a.js').answer).text()).toBe('/assets/Page-a.js')
    expect(sw.calls).toEqual([])
    // 强制刷新仍走网络 / a forced refresh still hits the network
    await sw.request('/assets/Page-a.js', { cache: 'reload' }).answer
    expect(sw.calls).toEqual(['/assets/Page-a.js'])
  })

  it('404 和 HTML 冒充的资源不入缓存 / a 404 or an HTML page posing as an asset is never stored', async () => {
    const sw = boot((p) => (p.includes('x') ? html('captive portal') : new Response('no', { status: 404 })))
    for (const p of ['/assets/x.js', '/assets/b.js']) {
      const r = sw.request(p)
      await r.answer
      await r.done()
      expect(await sw.caches.match(p)).toBeUndefined()
    }
  })

  it('接口、登录、非 GET 一概不碰 / API, auth and non-GET requests are not touched', () => {
    const sw = boot(site('a'))
    expect(sw.request('/api/auth/me').answer).toBeUndefined()
    expect(sw.request('/api/auth/login', { method: 'POST' }).answer).toBeUndefined()
    expect(sw.request('/assets/a.js', { method: 'POST' }).answer).toBeUndefined()
    expect(sw.nav('/dl/SignalLab.apk').answer).toBeUndefined()
  })

  it('安装后备好成套的壳，只下 core，不下全部页面 / a complete shell with core files only', async () => {
    const sw = boot(site('a'))
    await sw.install()
    expect(await sw.caches.match('/app.html')).toBeDefined()
    expect(await sw.caches.match('/assets/index-a.js')).toBeDefined()
    expect(await sw.caches.match('/assets/Layout-a.js')).toBeDefined()
    expect(await sw.caches.match('/assets/Page-a.js')).toBeUndefined()
  })

  it('网络正常：总是用线上页面，发版后壳随之更新 / online: always the live page; the shell follows a release', async () => {
    let live = site('a')
    const sw = boot((p, r) => live(p, r))
    await sw.install()
    live = site('b')
    vi.setSystemTime(Date.now() + 6 * 60_000)
    const n = sw.nav('/orders')
    expect(await (await n.answer).text()).toBe('page b')
    await n.done()
    expect(await (await sw.caches.match('/app.html')).text()).toBe(shellOf('b'))
    expect(await sw.caches.match('/assets/index-b.js')).toBeDefined()
  })

  it('新版文件没下全：保留旧壳，不混用两版 / incomplete new files: the old shell stays', async () => {
    let live = site('a')
    const sw = boot((p, r) => live(p, r))
    await sw.install()
    live = (p) => { if (p === '/assets/Layout-b.js') throw new TypeError('down'); return site('b')(p) }
    vi.setSystemTime(Date.now() + 6 * 60_000)
    const n = sw.nav('/orders')
    await n.answer
    await n.done()
    expect(await (await sw.caches.match('/app.html')).text()).toBe(shellOf('a'))
    expect(await sw.caches.match('/assets/index-a.js')).toBeDefined()
  })

  it('导航 5 秒没应答：先用成套的壳，网络到了马上换成新壳 / slow navigation: shell first, then refreshed', async () => {
    let live = site('a')
    const sw = boot((p, r) => live(p, r))
    await sw.install()
    let arrive
    live = (p) => (p === '/orders' ? new Promise((r) => { arrive = () => r(html('page b')) }) : site('b')(p))
    const n = sw.nav('/orders')
    let got
    n.answer.then((r) => { got = r })
    await vi.advanceTimersByTimeAsync(4_900)
    expect(got).toBeUndefined()
    await vi.advanceTimersByTimeAsync(200)
    expect(await got.text()).toBe(shellOf('a'))
    arrive()
    await n.done()
    expect(await (await sw.caches.match('/app.html')).text()).toBe(shellOf('b'))
  })

  it('主动刷新、没有成套的壳：一直等网络 / a reload, or no complete shell: keep waiting for the network', async () => {
    let live = site('a')
    const sw = boot((p, r) => live(p, r))
    await sw.install()
    live = () => new Promise((r) => setTimeout(() => r(html('late')), 20_000))
    const reload = sw.nav('/orders', { cache: 'no-cache' }).answer
    await vi.advanceTimersByTimeAsync(20_100)
    expect(await (await reload).text()).toBe('late')
    sw.caches.stores.get('prismx-assets-v1').delete(`${ORIGIN}/assets/Layout-a.js`)
    const broken = sw.nav('/orders').answer
    await vi.advanceTimersByTimeAsync(20_100)
    expect(await (await broken).text()).toBe('late')
  })

  it('断网：壳兜底，没有壳用离线页 / offline: the shell, else the offline page', async () => {
    let live = site('a')
    const sw = boot((p, r) => live(p, r))
    await sw.install()
    live = () => { throw new TypeError('down') }
    expect(await (await sw.nav('/orders').answer).text()).toBe(shellOf('a'))
    sw.caches.stores.get('prismx-shell-v3').delete(`${ORIGIN}/app.html`)
    expect(await (await sw.nav('/orders').answer).text()).toBe('static')
  })

  it('超过上限时清旧文件，但不删当前壳引用的 / trimming keeps what the current shell references', async () => {
    const sw = boot((p) => (p === '/app.html' ? html(shellOf('a')) : js(p)))
    await sw.install()
    const store = sw.caches.stores.get('prismx-assets-v1')
    for (let i = 0; i < 400; i++) store.set(`${ORIGIN}/assets/old${i}.js`, js('x'))
    const r = sw.request('/assets/new.js')
    await r.answer
    await r.done()
    expect(store.size).toBe(400)
    expect(store.has(`${ORIGIN}/assets/index-a.js`)).toBe(true)
    expect(store.has(`${ORIGIN}/assets/Layout-a.js`)).toBe(true)
    expect(store.has(`${ORIGIN}/assets/old0.js`)).toBe(false)
    expect(store.has(`${ORIGIN}/assets/new.js`)).toBe(true)
  })
})

describe('sw.js：主域名连不上时用备用域名 / backup domains when the main one is unreachable', () => {
  const MAIN = 'https://www.prismxsignallab.com'
  const B1 = 'https://www.pmxsl.com'
  const B2 = 'https://www.ljlhxhsys.com'
  const page = (v, csp = true) =>
    new Response(`page ${v}`, { headers: { 'content-type': 'text/html', ...(csp && { 'content-security-policy': "default-src 'self'" }) } })
  const shell = (v) => new Response(shellOf(v), { headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'self'" } })
  const live = (v) => (p) => (p === '/app.html' ? shell(v) : p.startsWith('/assets/') ? site(v)(p) : p.startsWith('/fonts/') ? js('font') : page(v))
  const dead = () => { throw new TypeError('Failed to fetch') }
  const hang = () => new Promise(() => {})
  const external = (sw) => sw.calls.filter((u) => u.startsWith('https:'))
  // 装好 a 版后，换成 net / install version a, then switch to net
  const installed = async (net) => {
    let cur = live('a')
    const sw = boot((...a) => cur(...a), MAIN)
    await sw.install()
    sw.calls.length = 0
    cur = net
    vi.setSystemTime(Date.now() + 6 * 60_000)
    return Object.assign(sw, { set: (n) => void (cur = n) })
  }
  const byOrigin = (map) => (p, r, o, init) => (map[o] ?? dead)(p, r, o, init)

  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('主域名正常：一个多余的请求都不发 / main works: no extra request', async () => {
    const sw = await installed(live('a'))
    const n = sw.nav('/orders')
    expect(await (await n.answer).text()).toBe('page a')
    await n.done()
    const r = sw.request('/assets/Page-a.js')
    await r.answer
    await r.done()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(external(sw)).toEqual([])
    expect(sw.request('/fonts/x.woff2').answer).toBeUndefined()
  })

  it('发版后主域名连不上：页面、文件、壳都换成备用域名上的新版 / released + blocked: page, files and shell go new', async () => {
    const sw = await installed(byOrigin({ [B1]: live('b') }))
    const n = sw.nav('/orders')
    const res = await n.answer
    expect(await res.text()).toBe('page b')
    // 重新包过：不带别的域名的地址，CSP 还在 / re-wrapped: no foreign URL, CSP kept
    expect(res.url).toBe('')
    expect(res.headers.get('content-security-policy')).toBe("default-src 'self'")
    await n.done()
    expect(await (await sw.caches.match('/app.html')).text()).toBe(shellOf('b'))
    const r = sw.request('/assets/Page-b.js')
    expect(await (await r.answer).text()).toBe('/assets/Page-b.js')
    await r.done()
    expect(await sw.caches.match('/assets/Page-b.js')).toBeDefined()
    // 知道主域名不通后，字体图标也走备用 / fonts and icons follow once main is known to be down
    expect(await (await sw.request('/fonts/x.woff2').answer).text()).toBe('font')
    expect(sw.request('/api/x').answer).toBeUndefined()
  })

  it('主动刷新时也拿新版 / a reload gets the new version too', async () => {
    const sw = await installed(byOrigin({ [B1]: live('b') }))
    expect(await (await sw.nav('/orders', { cache: 'no-cache' }).answer).text()).toBe('page b')
  })

  it('链接里的查询串不发给备用域名 / the query string is never sent to a backup', async () => {
    const sw = await installed(byOrigin({ [B1]: live('b') }))
    await sw.nav('/reset-password?token=secret').answer
    expect(external(sw)).toContain(`${B1}/reset-password`)
    expect(external(sw).join()).not.toContain('secret')
  })

  it('主域名一直没应答：3 秒后问备用，不等到超时 / a silent main domain: the backup is asked after 3 s', async () => {
    const sw = await installed(byOrigin({ [MAIN]: hang, [B1]: live('b') }))
    let got
    sw.nav('/orders').answer.then((r) => { got = r })
    await vi.advanceTimersByTimeAsync(2_900)
    expect(external(sw)).toEqual([])
    await vi.advanceTimersByTimeAsync(200)
    expect(await got.text()).toBe('page b')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await (await sw.caches.match('/app.html')).text()).toBe(shellOf('b'))
  })

  it('没有 CSP 的网页、冒充文件的网页都不用，换下一家 / pages without CSP and HTML posing as files are refused', async () => {
    const hijack = () => page('hijacked', false)
    const sw = await installed(byOrigin({ [B1]: hijack, [B2]: live('b') }))
    expect(await (await sw.nav('/orders').answer).text()).toBe('page b')
    expect(await (await sw.request('/assets/Page-b.js').answer).text()).toBe('/assets/Page-b.js')
  })

  it('备用的也都不通：照旧用本机的壳，文件照旧报错 / every backup down too: the cached shell, files still fail', async () => {
    const sw = await installed(dead)
    expect(await (await sw.nav('/orders').answer).text()).toBe(shellOf('a'))
    await expect(sw.request('/assets/Page-a.js').answer).rejects.toThrow('Failed to fetch')
  })

  it('备用的没反应：平常打开最多多等 2 秒就用壳 / silent backups: a normal open waits 2 s at most', async () => {
    const sw = await installed(byOrigin({ [B1]: hang, [B2]: hang, 'https://www.xhljlh.com': hang, 'https://www.shbywz.com': hang }))
    let got
    sw.nav('/orders').answer.then((r) => { got = r })
    await vi.advanceTimersByTimeAsync(1_900)
    expect(got).toBeUndefined()
    await vi.advanceTimersByTimeAsync(200)
    expect(await got.text()).toBe(shellOf('a'))
  })

  it('旧文件线上已经没有：主域名的 404 照样交给页面 / a 404 from a reachable main is passed on', async () => {
    const sw = await installed(live('b'))
    expect((await sw.request('/assets/Page-a.js').answer).status).toBe(404)
    expect(external(sw)).toEqual([])
  })

  it('主域名先到就取消备用的下载 / a backup download is cancelled once main answers', async () => {
    let arrive
    let signal
    const sw = await installed(byOrigin({
      [MAIN]: () => new Promise((r) => { arrive = () => r(js('main')) }),
      [B1]: (p, r, o, init) => new Promise(() => { signal = init.signal }),
    }))
    const slow = sw.request('/assets/Page-a.js')
    await vi.advanceTimersByTimeAsync(4_100)
    expect(external(sw)).toEqual([`${B1}/assets/Page-a.js`])
    expect(signal.aborted).toBe(false)
    arrive()
    expect(await (await slow.answer).text()).toBe('main')
    expect(signal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(external(sw)).toHaveLength(1)
  })

  it('页面告诉的 IP 入口排在域名后面，乱写的不收 / IP entries from the page come last; junk is ignored', async () => {
    const IP = 'https://192.0.2.7'
    const sw = await installed(byOrigin({ [IP]: live('b') }))
    await sw.message({ type: 'BACKUP_ORIGINS', origins: [IP, 'http://x.test', 'https://x.test/path', 7] })
    expect(await (await sw.nav('/orders', { cache: 'no-cache' }).answer).text()).toBe('page b')
    const asked = external(sw).filter((u) => u.endsWith('/orders'))
    expect(asked[0]).toBe(`${B1}/orders`)
    expect(asked.at(-1)).toBe(`${IP}/orders`)
    expect(asked.join()).not.toContain('x.test')
  })

  it('不认识的域名（预览部署、本地、App）上什么都不做 / unknown origins never use backups', async () => {
    const sw = boot((p, r, o) => (o === ORIGIN ? dead() : page('b')))
    await expect(sw.request('/assets/a.js').answer).rejects.toThrow()
    expect(sw.calls).toEqual(['/assets/a.js'])
  })
})
