// request() 的网络层行为：GET/HEAD 3 秒门槛切换备用域名、带幂等号的写请求自动重发、
// AbortError / 非幂等写请求 / HTTP 错误绝不重发。jsdom 未安装，window / localStorage 用桩。
// Network behaviour of request(): the 3s header gate for GET/HEAD, automatic resend of
// idempotent writes, and never resending AbortError / non-idempotent writes / HTTP errors.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const MAIN = 'https://api.prismxsignallab.com'
const BACKUP = 'https://api.pmxsl.com'

interface Mods {
  api: typeof import('./client')
  base: typeof import('./apiBase')
}

async function load(): Promise<Mods> {
  vi.resetModules()
  vi.stubEnv('VITE_API_BASE', MAIN)
  vi.stubGlobal('location', { hostname: 'localhost' })
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  })
  vi.stubGlobal('window', {
    setTimeout: (...a: Parameters<typeof setTimeout>) => setTimeout(...a),
    clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
  })
  const base = await import('./apiBase')
  const api = await import('./client')
  return { api, base }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function abortError() {
  const e = new Error('The operation was aborted')
  e.name = 'AbortError'
  return e
}

// 探测根路径：只有 upBases 里的入口应答 / probe `/`: only bases in upBases answer
function probeAnswer(url: string, upBases: string[]): Response {
  if (upBases.some((b) => url === `${b}/`)) return json({ status: 'ok' })
  throw new TypeError('Failed to fetch')
}

describe('request(): network layer', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('退出登录：带旧 token 发出，后端报错或回 401 都不影响此刻的登录状态', async () => {
    const { api } = await load()
    Object.assign(window, { localStorage })
    api.setToken('new-session')
    const onUnauthorized = vi.fn()
    api.setUnauthorizedHandler(onUnauthorized)
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => json({ detail: 'x' }, 401))
    vi.stubGlobal('fetch', fetchMock)
    await expect(api.authApi.logout('old-session')).rejects.toThrow()
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(`${MAIN}/api/auth/logout`)
    expect(init?.method).toBe('POST')
    expect(init?.body).toBeUndefined()
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer old-session')
    expect(api.getToken()).toBe('new-session')
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('后端限流（429）：把说明原样给出来，不清登录状态、不重发', async () => {
    const { api } = await load()
    Object.assign(window, { localStorage })
    api.setToken('t')
    const detail = '操作过于频繁，请稍后再试 / Too many requests, try again shortly'
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => json({ detail }, 429))
    vi.stubGlobal('fetch', fetchMock)
    for (const call of [
      () => api.orderApi.closeAll({ clientOrderId: 'co_9' }),
      () => api.orderApi.marketStatus('XAUUSD'),
      () => api.adminApi.getTicket('t1'),
      () => api.paymentApi.create('PRO', 'usdttrc20'),
    ]) {
      fetchMock.mockClear()
      await expect(call()).rejects.toMatchObject({ status: 429, message: detail })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    }
    expect(api.getToken()).toBe('t')
  })

  it('GET 响应头 3 秒没到：探测到备用入口后 abort 挂着的请求并用新入口重发', async () => {
    const { api, base } = await load()
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith('/')) return Promise.resolve(probeAnswer(url, [BACKUP]))
      calls.push(url)
      if (url.startsWith(MAIN)) {
        // 黑洞：既不应答也不报错，直到被 abort / black hole until aborted
        return new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => rej(abortError()))
        })
      }
      return Promise.resolve(json({ signals: [] }))
    }))
    const p = api.signalApi.list()
    await vi.advanceTimersByTimeAsync(2_900)
    expect(calls).toEqual([`${MAIN}/api/signals`])
    await vi.advanceTimersByTimeAsync(200)
    await expect(p).resolves.toEqual({ signals: [] })
    expect(base.API_BASE).toBe(BACKUP)
    expect(calls).toEqual([`${MAIN}/api/signals`, `${BACKUP}/api/signals`])
  })

  it('当前入口像黑洞一样不应答：约 4.3 秒内换到备用入口（3 秒 + 0.5 秒 + 0.8 秒）', async () => {
    const { api, base } = await load()
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url === `${BACKUP}/`) return Promise.resolve(json({ status: 'ok' }))
      if (url.startsWith(BACKUP)) return Promise.resolve(json({ signals: [] }))
      return new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(abortError()))
      })
    }))
    const p = api.signalApi.list()
    await vi.advanceTimersByTimeAsync(4_350)
    expect(base.API_BASE).toBe(BACKUP)
    await expect(p).resolves.toEqual({ signals: [] })
  })

  it('慢但通的线路不切换：响应 9 秒才到，入口探测答得上来，只发一次', async () => {
    const { api, base } = await load()
    const calls: string[] = []
    const probes: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/')) { probes.push(url); await new Promise((r) => setTimeout(r, 400)); return json({ status: 'ok' }) }
      calls.push(url)
      await new Promise((r) => setTimeout(r, 9_000))
      return json({ signals: [] })
    }))
    const p = api.signalApi.list()
    await vi.advanceTimersByTimeAsync(9_100)
    await expect(p).resolves.toEqual({ signals: [] })
    expect(base.API_BASE).toBe(MAIN)
    expect(calls).toHaveLength(1)
    // 只问了当前入口，没有去探其余入口 / only the current entry was asked
    expect(probes).toEqual([`${MAIN}/`])
  })

  it('弱网：探测途中当前入口应答了请求，备用入口再快也不切换', async () => {
    const { api, base } = await load()
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/')) {
        if (!url.startsWith(BACKUP)) await new Promise((r) => setTimeout(r, 5_000))
        return json({ status: 'ok' })
      }
      calls.push(url)
      await new Promise((r) => setTimeout(r, 3_900))
      return json({ signals: [] })
    }))
    const p = api.signalApi.list()
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(p).resolves.toEqual({ signals: [] })
    expect(base.API_BASE).toBe(MAIN)
    expect(calls).toEqual([`${MAIN}/api/signals`])
  })

  it('别的请求已经换了入口：还挂在旧入口上的 GET 到门槛就用新入口重发', async () => {
    const { api, base } = await load()
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith('/')) return Promise.resolve().then(() => probeAnswer(url, [BACKUP]))
      calls.push(url)
      if (url.startsWith(BACKUP)) return Promise.resolve(json({ signals: [] }))
      return new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(abortError()))
      })
    }))
    const p = api.signalApi.list()
    await vi.advanceTimersByTimeAsync(1_000)
    await base.reportApiFailure()
    expect(base.API_BASE).toBe(BACKUP)
    await vi.advanceTimersByTimeAsync(2_100)
    await expect(p).resolves.toEqual({ signals: [] })
    expect(calls).toEqual([`${MAIN}/api/signals`, `${BACKUP}/api/signals`])
  })

  it('写请求失败仍用原来的耐心规则：备用入口先应答也要等主入口，不走 0.8 秒快档', async () => {
    const { api, base } = await load()
    const orders: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/')) {
        if (url === `${MAIN}/`) await new Promise((r) => setTimeout(r, 3_000))
        return json({ status: 'ok' })
      }
      orders.push(url)
      if (orders.length === 1) throw new TypeError('Failed to fetch')
      return json({ id: 'o1', status: 'PENDING' })
    }))
    const p = api.orderApi.place({ signalId: null, symbol: 'XAUUSD', side: 'BUY', volume: 0.1, clientOrderId: 'co_1' })
    await vi.advanceTimersByTimeAsync(2_500)
    expect(orders).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(p).resolves.toMatchObject({ id: 'o1' })
    expect(base.API_BASE).toBe(MAIN)
    expect(orders).toEqual([`${MAIN}/api/orders`, `${MAIN}/api/orders`])
  })

  it('写操作不走 3 秒门槛：POST 挂着时不会被中途重发', async () => {
    const { api } = await load()
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith('/')) return Promise.resolve(probeAnswer(url, [BACKUP]))
      // 入口列表在启动 20 秒后后台拉一次，不算业务请求。/ The background entry-list fetch isn't a business request.
      if (url.endsWith('/api/site/entries')) return Promise.reject(new TypeError('Failed to fetch'))
      calls.push(url)
      return new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(abortError()))
      })
    }))
    const p = api.orderApi.place({
      signalId: null, symbol: 'XAUUSD', side: 'BUY', volume: 0.1, clientOrderId: 'co_1',
    })
    const settled = p.then(() => 'ok', (e: Error) => e.name)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(110_000)
    expect(await settled).toBe('AbortError')
    expect(calls).toHaveLength(1)
  })

  it('幂等 POST 遇到 TypeError 且入口没切换：800ms 后重发一次', async () => {
    const { api } = await load()
    let n = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/')) throw new TypeError('down') // 两个入口都探不通 / no entry answers
      n += 1
      if (n === 1) throw new TypeError('Failed to fetch')
      return json({ id: 'o1', status: 'PENDING' })
    }))
    const p = api.orderApi.place({
      signalId: null, symbol: 'XAUUSD', side: 'BUY', volume: 0.1, clientOrderId: 'co_1',
    })
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(p).resolves.toMatchObject({ id: 'o1' })
    expect(n).toBe(2)
  })

  it('幂等 POST 遇到 TypeError 且探测切换了入口：立即用新入口重发', async () => {
    const { api, base } = await load()
    const orderUrls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/')) return probeAnswer(url, [BACKUP])
      orderUrls.push(url)
      if (url.startsWith(MAIN)) throw new TypeError('Failed to fetch')
      return json({ id: 'o1', status: 'FILLED' })
    }))
    const p = api.orderApi.close({
      clientOrderId: 'co_2', ticket: 1, symbol: 'XAUUSD', side: 'BUY',
    })
    await vi.advanceTimersByTimeAsync(100)
    await expect(p).resolves.toMatchObject({ status: 'FILLED' })
    expect(base.API_BASE).toBe(BACKUP)
    expect(orderUrls).toEqual([`${MAIN}/api/orders/close`, `${BACKUP}/api/orders/close`])
  })

  it('AbortError 绝不重发（幂等 POST 也一样）', async () => {
    const { api } = await load()
    let n = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/')) return probeAnswer(url, [MAIN, BACKUP])
      n += 1
      throw abortError()
    }))
    const p = api.orderApi.place({
      signalId: null, symbol: 'XAUUSD', side: 'BUY', volume: 0.1, clientOrderId: 'co_1',
    })
    const settled = p.then(() => 'ok', (e: Error) => e.name)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await settled).toBe('AbortError')
    expect(n).toBe(1)
  })

  it('非幂等 POST 遇到 TypeError：不重发、不等探测直接抛', async () => {
    const { api } = await load()
    let n = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/')) return probeAnswer(url, [BACKUP])
      n += 1
      throw new TypeError('Failed to fetch')
    }))
    const p = api.orderApi.cancel('some-id')
    const settled = p.then(() => 'ok', (e: Error) => e.name)
    await vi.advanceTimersByTimeAsync(0)
    expect(await settled).toBe('TypeError')
    expect(n).toBe(1)
  })

  // 2026-11-23：用户在 App 登录页看到裸的 "Failed to fetch"。登录重发没有副作用，所以和
  // 幂等写请求一样：探测出能用的入口就在同一次点击里重发。
  // A user saw a bare "Failed to fetch" on the App's login page. Resending a login is
  // harmless, so it behaves like an idempotent write: fail over and resend within the same tap.
  it('登录遇到 TypeError 且探测切换了入口：同一次调用用新入口重发', async () => {
    const { api, base } = await load()
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/')) return probeAnswer(url, [BACKUP])
      urls.push(url)
      if (url.startsWith(MAIN)) throw new TypeError('Failed to fetch')
      return json({ token: 'T', user: { id: 'u1' } })
    }))
    const p = api.authApi.login('a@b.c', 'password1')
    await vi.advanceTimersByTimeAsync(100)
    await expect(p).resolves.toMatchObject({ token: 'T' })
    expect(base.API_BASE).toBe(BACKUP)
    expect(urls).toEqual([`${MAIN}/api/auth/login`, `${BACKUP}/api/auth/login`])
  })

  it('登录遇到 TypeError 且入口没切换：800ms 后重发一次，还不通才报错', async () => {
    const { api } = await load()
    let n = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/')) throw new TypeError('down')
      n += 1
      throw new TypeError('Failed to fetch')
    }))
    const settled = api.authApi.login('a@b.c', 'password1').then(() => 'ok', (e: Error) => e.message)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await settled).toBe('Failed to fetch')
    expect(n).toBe(2)
  })

  it('注册不是幂等的：遇到 TypeError 不重发', async () => {
    const { api } = await load()
    let n = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/')) return probeAnswer(url, [BACKUP])
      n += 1
      throw new TypeError('Failed to fetch')
    }))
    const settled = api.authApi
      .register('a@b.c', 'password1', '+86', '13800000000')
      .then(() => 'ok', (e: Error) => e.name)
    await vi.advanceTimersByTimeAsync(0)
    expect(await settled).toBe('TypeError')
    expect(n).toBe(1)
  })

  it('HTTP 错误是「拿到了响应」：不重发，且 hasHttpResponse 为真', async () => {
    const { api } = await load()
    let n = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      n += 1
      return json({ detail: 'rejected' }, 400)
    }))
    const err = await api.orderApi
      .close({ clientOrderId: 'co_3', ticket: 1, symbol: 'XAUUSD', side: 'BUY' })
      .catch((e: unknown) => e)
    expect(n).toBe(1)
    expect(api.hasHttpResponse(err)).toBe(true)
    expect(api.hasHttpResponse(new TypeError('x'))).toBe(false)
  })
})

// 续期头 / 401 只作用于「发请求时的那个 token 仍是当前 token」的会话：慢请求在登出、换号
// 之后才回来，不能把旧 token 写回去，也不能把新会话清掉。
// The renewal header / 401 only act on the session that still holds the token the request was
// sent with: a slow response landing after logout or an account switch must neither write the
// old token back nor wipe the new session.
describe('request(): token renewal / 401 follow the sending session', () => {
  // safeStorage 读的是 window.localStorage：load() 桩出的 window 不带它，这里补上。
  // safeStorage reads window.localStorage, which load()'s stubbed window lacks; add it.
  async function loadWithStorage() {
    const mods = await load()
    vi.stubGlobal('window', {
      setTimeout: (...a: Parameters<typeof setTimeout>) => setTimeout(...a),
      clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
      localStorage: globalThis.localStorage,
    })
    return mods
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  // fetch 挂起，直到测试手动放行 / fetch hangs until the test releases it
  function deferredFetch() {
    let release: (r: Response) => void = () => {}
    const headers: Record<string, string>[] = []
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      headers.push((init?.headers ?? {}) as Record<string, string>)
      return new Promise<Response>((res) => { release = res })
    }))
    return { release: (r: Response) => release(r), headers }
  }

  it('同一会话：接受 X-Refreshed-Token / same session accepts the renewal', async () => {
    const { api } = await loadWithStorage()
    api.setToken('A')
    const f = deferredFetch()
    const p = api.signalApi.list()
    await Promise.resolve()
    f.release(new Response(JSON.stringify({ signals: [] }), { status: 200, headers: { 'X-Refreshed-Token': 'A2' } }))
    await p
    expect(api.getToken()).toBe('A2')
  })

  it('请求在途时换了号：不把旧会话的续期 token 写回 / renewal ignored after an account switch', async () => {
    const { api } = await loadWithStorage()
    api.setToken('A')
    const f = deferredFetch()
    const p = api.signalApi.list()
    await Promise.resolve()
    api.setToken('B')
    f.release(new Response(JSON.stringify({ signals: [] }), { status: 200, headers: { 'X-Refreshed-Token': 'A2' } }))
    await p
    expect(api.getToken()).toBe('B')
  })

  it('请求在途时登出：续期不会「重新登录」/ renewal ignored after logout', async () => {
    const { api } = await loadWithStorage()
    api.setToken('A')
    const f = deferredFetch()
    const p = api.signalApi.list()
    await Promise.resolve()
    api.clearToken()
    f.release(new Response(JSON.stringify({ signals: [] }), { status: 200, headers: { 'X-Refreshed-Token': 'A2' } }))
    await p
    expect(api.getToken()).toBeNull()
  })

  it('旧会话的 401 不清新会话 / a stale 401 leaves the new session alone', async () => {
    const { api } = await loadWithStorage()
    const onUnauthorized = vi.fn()
    api.setUnauthorizedHandler(onUnauthorized)
    api.setToken('A')
    const f = deferredFetch()
    const p = api.signalApi.list().catch((e: unknown) => e)
    await Promise.resolve()
    api.setToken('B')
    f.release(json({ detail: 'expired' }, 401))
    await p
    expect(api.getToken()).toBe('B')
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('当前会话的 401 照常清登录态 / a current-session 401 still clears', async () => {
    const { api } = await loadWithStorage()
    const onUnauthorized = vi.fn()
    api.setUnauthorizedHandler(onUnauthorized)
    api.setToken('A')
    vi.stubGlobal('fetch', vi.fn(async () => json({ detail: 'expired' }, 401)))
    await api.signalApi.list().catch(() => {})
    expect(api.getToken()).toBeNull()
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })

  it('pushApi.unsubscribe 可用登出前的 token，401 不触发登出回调 / explicit token, no logout callback', async () => {
    const { api } = await loadWithStorage()
    const onUnauthorized = vi.fn()
    api.setUnauthorizedHandler(onUnauthorized)
    const seen: Record<string, string>[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      seen.push((init?.headers ?? {}) as Record<string, string>)
      return json({ detail: 'expired' }, 401)
    }))
    await api.pushApi.unsubscribe('https://push.example/x', { p256dh: 'p', auth: 'a' }, 'OLD').catch(() => {})
    expect(seen[0].Authorization).toBe('Bearer OLD')
    expect(onUnauthorized).not.toHaveBeenCalled()
  })
  it('没带 token 的 401（如登录密码错）不触发登出回调 / a 401 on a token-less request never fires onUnauthorized', async () => {
    const { api } = await loadWithStorage()
    const onUnauthorized = vi.fn()
    api.setUnauthorizedHandler(onUnauthorized)
    const seen: Record<string, string>[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      seen.push((init?.headers ?? {}) as Record<string, string>)
      return json({ detail: 'bad credentials' }, 401)
    }))
    await expect(api.authApi.login('a@b.c', 'wrong')).rejects.toThrow('bad credentials')
    expect(seen[0].Authorization).toBeUndefined()
    expect(onUnauthorized).not.toHaveBeenCalled()
  })
})

// 邀请归因的 ref 历史：最多 5 个、新的在前、去重、30 天过期；注册 / Google 同时发 ref 与 refs。
// Invite-attribution ref history: ≤5, newest first, deduped, 30-day TTL; register / Google
// send both ref and refs.
describe('invite ref history', () => {
  const T0 = new Date('2026-10-08T00:00:00Z').getTime()
  const DAY = 24 * 60 * 60 * 1000

  async function loadWithStorage() {
    const mods = await load()
    vi.stubGlobal('window', {
      setTimeout: (...a: Parameters<typeof setTimeout>) => setTimeout(...a),
      clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
      localStorage: globalThis.localStorage,
    })
    return mods
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T0)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  const authOk = () => json({ token: 'T', user: { id: 'u1', email: 'a@b.c', role: 'user', plan: 'FREE' } })

  function captureBodies() {
    const bodies: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')))
      return authOk()
    }))
    return bodies
  }

  it('keeps at most 5 distinct codes, newest first', async () => {
    const { api } = await loadWithStorage()
    ;['a', 'b', 'c', 'd', 'e', 'f'].forEach((c, i) => {
      vi.setSystemTime(T0 + i * 1000)
      api.storeRef(c)
    })
    expect(api.readRefs()).toEqual(['f', 'e', 'd', 'c', 'b'])
    expect(api.readRef()).toBe('f')
  })

  it('clicking a code again moves it to the front without duplicating it', async () => {
    const { api } = await loadWithStorage()
    api.storeRef('a')
    vi.setSystemTime(T0 + 1000)
    api.storeRef('b')
    vi.setSystemTime(T0 + 2000)
    api.storeRef('a')
    expect(api.readRefs()).toEqual(['a', 'b'])
  })

  it('drops entries older than 30 days', async () => {
    const { api } = await loadWithStorage()
    api.storeRef('old')
    vi.setSystemTime(T0 + 20 * DAY)
    api.storeRef('new')
    vi.setSystemTime(T0 + 31 * DAY)
    expect(api.readRefs()).toEqual(['new'])
    vi.setSystemTime(T0 + 51 * DAY)
    expect(api.readRefs()).toEqual([])
    expect(api.readRef()).toBeNull()
  })

  it('folds in a legacy single prismx.ref written by an older build', async () => {
    const { api } = await loadWithStorage()
    globalThis.localStorage.setItem('prismx.ref', JSON.stringify({ code: 'legacy', ts: T0 }))
    expect(api.readRefs()).toEqual(['legacy'])
    vi.setSystemTime(T0 + 1000)
    api.storeRef('x')
    expect(api.readRefs()).toEqual(['x', 'legacy'])
    // 老键始终镜像最新一个 / the legacy key mirrors the newest code
    expect(JSON.parse(globalThis.localStorage.getItem('prismx.ref') ?? 'null')).toEqual({ code: 'x', ts: T0 + 1000 })
  })

  it('ignores malformed entries and corrupt JSON', async () => {
    const { api } = await loadWithStorage()
    globalThis.localStorage.setItem('prismx.refs', JSON.stringify([
      { code: 5, ts: T0 }, null, 'x', { code: 'y'.repeat(33), ts: T0 }, { code: '', ts: T0 }, { code: 'nots' }, { code: 'ok', ts: T0 },
    ]))
    expect(api.readRefs()).toEqual(['ok'])
    globalThis.localStorage.setItem('prismx.refs', '{not json')
    expect(api.readRefs()).toEqual([])
  })

  it('refuses empty or over-long codes', async () => {
    const { api } = await loadWithStorage()
    api.storeRef('')
    api.storeRef('z'.repeat(33))
    expect(api.readRefs()).toEqual([])
  })

  it('clearRef wipes both keys', async () => {
    const { api } = await loadWithStorage()
    api.storeRef('a')
    api.clearRef()
    expect(globalThis.localStorage.getItem('prismx.ref')).toBeNull()
    expect(globalThis.localStorage.getItem('prismx.refs')).toBeNull()
    expect(api.readRefs()).toEqual([])
  })

  it('register sends ref (newest) + refs, then clears them', async () => {
    const { api } = await loadWithStorage()
    api.storeRef('agent1')
    vi.setSystemTime(T0 + 1000)
    api.storeRef('comp1')
    const bodies = captureBodies()
    await api.authApi.register('a@b.c', 'password1', '+86', '13800000000')
    expect(bodies[0].ref).toBe('comp1')
    expect(bodies[0].refs).toEqual(['comp1', 'agent1'])
    expect(api.readRefs()).toEqual([])
  })

  it('google sends ref + refs, then clears them', async () => {
    const { api } = await loadWithStorage()
    api.storeRef('agent1')
    const bodies = captureBodies()
    await api.authApi.google('cred')
    expect(bodies[0]).toEqual({ credential: 'cred', ref: 'agent1', refs: ['agent1'] })
    expect(api.readRefs()).toEqual([])
  })

  it('without any ref the body carries neither field (unchanged wire format)', async () => {
    const { api } = await loadWithStorage()
    const bodies = captureBodies()
    await api.authApi.register('a@b.c', 'password1', '+86', '13800000000')
    expect('ref' in bodies[0]).toBe(false)
    expect('refs' in bodies[0]).toBe(false)
  })
})

// 首屏预取（prefetch.ts）接在 request() 上：首屏那一次 bootstrap 带回的 GET 不再发网络请求，
// 用过一次之后照常走网络；换号后的同路径请求不吃上一位的预取。
// The first-screen prefetch through request(): GETs that came with the first bootstrap don't
// hit the network; after one use they do; another session never gets the previous one's data.

// 预取按 token 绑定，测试里 safeStorage 要能真读写（load() 的 window 桩没有 localStorage）。
// The prefetch is token-bound, so safeStorage must really read/write (load()'s window stub has none).
function stubWindowStorage() {
  const store = new Map<string, string>()
  vi.stubGlobal('window', {
    setTimeout: (...a: Parameters<typeof setTimeout>) => setTimeout(...a),
    clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  })
}

describe('request(): first-screen prefetch', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('serves component GETs from the first-load bootstrap, once', async () => {
    const { api } = await load()
    const { clearPrefetch } = await import('./prefetch')
    clearPrefetch()
    stubWindowStorage()
    api.setToken('tok-a')
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      calls.push(url)
      if (url.endsWith('/api/bootstrap?extras=1')) {
        return Promise.resolve(json({
          signals: null, accounts: null, trends: null, quotes: null, symbols: null, failed: [],
          extras: { '/orders': { orders: [], total: 0 }, '/site/social': { telegramUrl: 'tg' } },
        }))
      }
      return Promise.resolve(json({ orders: [{ id: 'net' }], total: 1 }))
    }))
    const boot = api.bootstrapApi.firstLoad()
    // 组件在 bootstrap 回来之前就发起请求：要等它，而不是另发一个
    // A component asks before the bootstrap lands: it waits instead of firing its own request
    const orders = api.orderApi.list()
    await boot
    await expect(orders).resolves.toEqual({ orders: [], total: 0 })
    await expect(api.siteApi.getSocial()).resolves.toEqual({ telegramUrl: 'tg' })
    expect(calls).toEqual([`${MAIN}/api/bootstrap?extras=1`])
    // 第二次（轮询）照常走网络 / the next poll goes to the network
    await expect(api.orderApi.list()).resolves.toEqual({ orders: [{ id: 'net' }], total: 1 })
    expect(calls).toEqual([`${MAIN}/api/bootstrap?extras=1`, `${MAIN}/api/orders`])
  })

  it('a prefetch fetched for one session is never served to another', async () => {
    const { api } = await load()
    const { clearPrefetch } = await import('./prefetch')
    clearPrefetch()
    stubWindowStorage()
    api.setToken('tok-a')
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      calls.push(url)
      if (url.includes('/api/bootstrap')) {
        return Promise.resolve(json({ failed: [], extras: { '/auth/me': { email: 'a@x' } } }))
      }
      return Promise.resolve(json({ email: 'b@x' }))
    }))
    await api.bootstrapApi.firstLoad()
    api.setToken('tok-b')
    await expect(api.userApi.me()).resolves.toEqual({ email: 'b@x' })
    expect(calls.some((u) => u.endsWith('/api/auth/me'))).toBe(true)
  })
})

// 比赛列表几秒内共用一个请求（2026-11-16 体验报告 L2）：导航角标和首页跑马灯在同一毫秒各调一次。
// The competition list is shared for a few seconds (QA report L2): the nav badge and the home
// marquee each call it in the same millisecond.
describe('competitionApi.list: shared within a few seconds', () => {
  const LIST = { running: [], upcoming: [], finished: [] }
  const isList = (u: string) => u.endsWith('/api/competitions')

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-16T10:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('同时调两次只发一个请求；过了窗口再调才发第二个', async () => {
    const { api } = await load()
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(url)
      return json(LIST)
    }))
    const [a, b] = await Promise.all([api.competitionApi.list(), api.competitionApi.list()])
    expect(a).toEqual(LIST)
    expect(b).toBe(a)
    expect(calls.filter(isList)).toHaveLength(1)
    vi.setSystemTime(new Date('2026-11-16T10:00:02Z'))
    await api.competitionApi.list()
    expect(calls.filter(isList)).toHaveLength(1)
    vi.setSystemTime(new Date('2026-11-16T10:00:04Z'))
    await api.competitionApi.list()
    expect(calls.filter(isList)).toHaveLength(2)
  })

  it('失败的那次不被复用：下一次调用重新发', async () => {
    const { api } = await load()
    let n = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (!isList(url)) return json({})
      n += 1
      return n === 1 ? json({ detail: 'boom' }, 500) : json(LIST)
    }))
    await expect(api.competitionApi.list()).rejects.toBeTruthy()
    await expect(api.competitionApi.list()).resolves.toEqual(LIST)
    expect(n).toBe(2)
  })

  it('报名之后立刻再读要拿到新的一份', async () => {
    const { api } = await load()
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(url)
      return json(isList(url) ? LIST : { ok: true })
    }))
    await api.competitionApi.list()
    await api.competitionApi.register('c1', '123452')
    await api.competitionApi.list()
    expect(calls.filter(isList)).toHaveLength(2)
  })

  it('换了登录账号不复用上一个账号的结果', async () => {
    const { api } = await load()
    stubWindowStorage()
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(url)
      return json(LIST)
    }))
    api.setToken('tok-a')
    await api.competitionApi.list()
    api.setToken('tok-b')
    await api.competitionApi.list()
    expect(calls.filter(isList)).toHaveLength(2)
  })
})
