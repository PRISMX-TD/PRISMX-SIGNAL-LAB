import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const MAIN = 'https://api.prismxsignallab.com'
const BACKUP = 'https://api.pmxsl.com'
const THIRD = 'https://api.ljlhxhsys.com'
const FOURTH = 'https://api.xhljlh.com'
const FIFTH = 'https://api.shbywz.com'
const IP = 'https://43.134.110.47/_b'
const HK_IP = 'https://124.156.167.169/_b'
const DIRECT_MAIN = 'https://api2.prismxsignallab.com'
const DIRECT = 'https://api2.pmxsl.com'

// apiBase 在模块加载时读 env / localStorage，每个用例重新加载一份。
// apiBase reads env / localStorage at load time, so each case loads a fresh copy.
async function load() {
  vi.resetModules()
  return import('./apiBase')
}

function stubStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  })
  return data
}

// 只有 up 里的入口应答，其余一律网络失败。
// Only the bases in `up` answer; everything else fails at the network level.
function stubFetch(up: string[]) {
  const fetchMock = vi.fn(async (url: string) => {
    if (up.some((b) => url === `${b}/`)) return new Response('{"status":"ok"}', { status: 200 })
    throw new TypeError('Failed to fetch')
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('apiBase failover', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_API_BASE', MAIN)
    vi.stubGlobal('location', { hostname: 'localhost' })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('starts on the main domain with the backup as second candidate', async () => {
    stubStorage()
    const m = await load()
    expect(m.API_BASE).toBe(MAIN)
    expect(m.API_CANDIDATES).toEqual([MAIN, BACKUP, THIRD, FOURTH, FIFTH, DIRECT_MAIN, DIRECT, HK_IP, IP])
  })

  it('prefers the direct entries when the page is served from www2', async () => {
    stubStorage()
    vi.stubGlobal('location', { hostname: 'www2.prismxsignallab.com' })
    const m = await load()
    expect(m.API_BASE).toBe(DIRECT_MAIN)
    expect(m.API_CANDIDATES).toEqual([DIRECT_MAIN, DIRECT, MAIN, BACKUP, THIRD, FOURTH, FIFTH, HK_IP, IP])
  })

  it('falls back to the direct entry when both HK entries are blocked', async () => {
    const storage = stubStorage()
    stubFetch([DIRECT_MAIN, DIRECT])
    const m = await load()
    await m.reportApiFailure()
    expect(m.API_BASE).toBe(DIRECT_MAIN)
    expect(storage.get('prismx.apiBase')).toBe(DIRECT_MAIN)
  })

  it('uses the pmxsl direct entry when the main-domain name is blocked too', async () => {
    stubStorage()
    stubFetch([DIRECT])
    const m = await load()
    await m.reportApiFailure()
    expect(m.API_BASE).toBe(DIRECT)
  })

  it('falls back to the third domain when both old names are blacklisted', async () => {
    const storage = stubStorage()
    stubFetch([THIRD, DIRECT_MAIN, DIRECT])
    const m = await load()
    await m.reportApiFailure()
    expect(m.API_BASE).toBe(THIRD)
    expect(storage.get('prismx.apiBase')).toBe(THIRD)
  })

  it('prefers the third domain when the page is served from it', async () => {
    stubStorage()
    vi.stubGlobal('location', { hostname: 'www.ljlhxhsys.com' })
    const m = await load()
    expect(m.API_BASE).toBe(THIRD)
    expect(m.API_CANDIDATES).toEqual([THIRD, MAIN, BACKUP, FOURTH, FIFTH, DIRECT_MAIN, DIRECT, HK_IP, IP])
  })

  it('prefers the fourth and fifth domains when the page is served from them', async () => {
    for (const [host, own, rest] of [
      ['www.xhljlh.com', FOURTH, [MAIN, BACKUP, THIRD, FIFTH]],
      ['www.shbywz.com', FIFTH, [MAIN, BACKUP, THIRD, FOURTH]],
    ] as const) {
      stubStorage()
      vi.stubGlobal('location', { hostname: host })
      const m = await load()
      expect(m.API_BASE).toBe(own)
      expect(m.API_CANDIDATES).toEqual([own, ...rest, DIRECT_MAIN, DIRECT, HK_IP, IP])
    }
  })

  it('falls back to the IP entry when every domain is blocked', async () => {
    const storage = stubStorage()
    stubFetch([IP])
    const m = await load()
    await m.reportApiFailure()
    expect(m.API_BASE).toBe(IP)
    expect(storage.get('prismx.apiBase')).toBe(IP)
  })

  it('prefers the IP entry when the page is opened by IP', async () => {
    stubStorage()
    vi.stubGlobal('location', { hostname: '43.134.110.47' })
    const m = await load()
    expect(m.API_BASE).toBe(IP)
    expect(m.API_CANDIDATES).toEqual([IP, HK_IP, MAIN, BACKUP, THIRD, FOURTH, FIFTH, DIRECT_MAIN, DIRECT])
  })

  it('prefers the HK IP entry over the SG IP when every domain is blocked', async () => {
    const storage = stubStorage()
    stubFetch([IP, HK_IP])
    const m = await load()
    await m.reportApiFailure()
    expect(m.API_BASE).toBe(HK_IP)
    expect(storage.get('prismx.apiBase')).toBe(HK_IP)
  })

  it('prefers the HK IP entry when the page is opened by the HK IP', async () => {
    stubStorage()
    vi.stubGlobal('location', { hostname: '124.156.167.169' })
    const m = await load()
    expect(m.API_BASE).toBe(HK_IP)
    expect(m.API_CANDIDATES).toEqual([HK_IP, IP, MAIN, BACKUP, THIRD, FOURTH, FIFTH, DIRECT_MAIN, DIRECT])
  })

  it('picks by priority, not by who answers first', async () => {
    stubStorage()
    // 新加坡先回、香港后回：仍应选香港 / SG answers first, HK later: HK must still win
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === `${MAIN}/`) await new Promise((r) => setTimeout(r, 30))
        return new Response('{"status":"ok"}', { status: 200 })
      }),
    )
    const m = await load()
    await m.reportApiFailure()
    expect(m.API_BASE).toBe(MAIN)
  })

  it('switches back to HK once it is reachable again', async () => {
    vi.useFakeTimers()
    try {
      const storage = stubStorage({ 'prismx.apiBase': DIRECT })
      stubFetch([DIRECT])
      const m = await load()
      expect(m.API_BASE).toBe(DIRECT)

      // 首次回头探：香港仍不通，留在直连 / first recheck: HK still down, stay direct
      await vi.advanceTimersByTimeAsync(15_000)
      expect(m.API_BASE).toBe(DIRECT)

      // 香港恢复：下一轮换回主域名 / HK back: the next round switches to main
      stubFetch([MAIN, BACKUP, DIRECT])
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(m.API_BASE).toBe(MAIN)
      expect(storage.get('prismx.apiBase')).toBe(MAIN)
    } finally {
      vi.useRealTimers()
    }
  })

  it('prefers the backup when the page is served from pmxsl.com', async () => {
    stubStorage()
    vi.stubGlobal('location', { hostname: 'www.pmxsl.com' })
    const m = await load()
    expect(m.API_BASE).toBe(BACKUP)
  })

  it('switches to the backup when the main domain is unreachable, and remembers it', async () => {
    const storage = stubStorage()
    stubFetch([BACKUP])
    const m = await load()
    await m.reportApiFailure()
    expect(m.API_BASE).toBe(BACKUP)
    expect(storage.get('prismx.apiBase')).toBe(BACKUP)

    // 下次启动直接用记下的入口 / the next start uses the remembered base
    const again = await load()
    expect(again.API_BASE).toBe(BACKUP)
  })

  it('keeps the current base when nothing is reachable', async () => {
    stubStorage()
    stubFetch([])
    const m = await load()
    await m.reportApiFailure()
    expect(m.API_BASE).toBe(MAIN)
  })

  it('ignores a stored base that is not a known candidate', async () => {
    stubStorage({ 'prismx.apiBase': 'https://evil.example' })
    const m = await load()
    expect(m.API_BASE).toBe(MAIN)
  })

  it('does not probe again within the cooldown', async () => {
    stubStorage()
    const fetchMock = stubFetch([MAIN])
    const m = await load()
    await m.reportApiFailure()
    const calls = fetchMock.mock.calls.length
    await m.reportApiFailure()
    expect(fetchMock.mock.calls.length).toBe(calls)
  })

  // 只读请求的两个快档 / the two quick modes used by reads
  describe('quick modes', () => {
    beforeEach(() => void vi.useFakeTimers())
    afterEach(() => void vi.useRealTimers())

    // delays[base] 毫秒后应答；没列出的永远不答 / answers after delays[base] ms; unlisted bases never answer
    function stubDelays(delays: Record<string, number>) {
      const mock = vi.fn((url: string, init?: RequestInit) => new Promise<Response>((res, rej) => {
        const d = delays[url.slice(0, -1)]
        if (d !== undefined) setTimeout(() => res(new Response('{}', { status: 200 })), d)
        init?.signal?.addEventListener('abort', () => rej(new Error('aborted')))
      }))
      vi.stubGlobal('fetch', mock)
      return mock
    }

    it('failed: waits only 0.8s for the main one after a backup answers', async () => {
      stubStorage()
      stubDelays({ [THIRD]: 100, [BACKUP]: 500 })
      const m = await load()
      void m.reportApiFailure('failed')
      await vi.advanceTimersByTimeAsync(850)
      expect(m.API_BASE).toBe(MAIN)
      await vi.advanceTimersByTimeAsync(100)
      // 宽限期内答上来的里面仍按优先级取 / priority still decides among those that answered
      expect(m.API_BASE).toBe(BACKUP)
    })

    it('default (writes, WebSocket): still waits the full probe timeout for the main one', async () => {
      stubStorage()
      stubDelays({ [BACKUP]: 100 })
      const m = await load()
      void m.reportApiFailure()
      await vi.advanceTimersByTimeAsync(5_900)
      expect(m.API_BASE).toBe(MAIN)
      await vi.advanceTimersByTimeAsync(200)
      expect(m.API_BASE).toBe(BACKUP)
    })

    it('slow: a current base that answers is kept without probing the others', async () => {
      stubStorage()
      const mock = stubDelays({ [MAIN]: 450, [BACKUP]: 1 })
      const m = await load()
      void m.reportApiFailure('slow')
      await vi.advanceTimersByTimeAsync(3_000)
      expect(m.API_BASE).toBe(MAIN)
      expect(mock).toHaveBeenCalledTimes(1)
    })

    it('slow: a "still working" verdict does not block a real failure reported right after', async () => {
      stubStorage()
      stubDelays({ [MAIN]: 10 })
      const m = await load()
      void m.reportApiFailure('slow')
      await vi.advanceTimersByTimeAsync(100)
      stubFetch([BACKUP])
      void m.reportApiFailure('failed')
      await vi.advanceTimersByTimeAsync(100)
      expect(m.API_BASE).toBe(BACKUP)
    })
  })

  it('does nothing in dev (no VITE_API_BASE)', async () => {
    vi.stubEnv('VITE_API_BASE', '')
    stubStorage()
    const fetchMock = stubFetch([])
    const m = await load()
    await m.reportApiFailure()
    expect(m.API_BASE).toBe('')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('admin entry list', () => {
  const NEW = 'https://5.6.7.8/_b' // 陌生主机 / a stranger host
  const NEW2 = 'https://api.fresh.com'
  const KNOWN = 'https://api3.pmxsl.com' // 内置域名的子域 / a subdomain of a built-in domain
  const BUILTIN = [MAIN, BACKUP, THIRD, FOURTH, FIFTH, DIRECT_MAIN, DIRECT, HK_IP, IP]

  beforeEach(() => {
    vi.stubEnv('VITE_API_BASE', MAIN)
    vi.stubGlobal('location', { hostname: 'localhost' })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  // 入口列表接口回 body；其余同 stubFetch。
  // The entries endpoint answers `body`; everything else as stubFetch.
  function stubWithEntries(up: string[], body: unknown) {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/api/site/entries')) return new Response(JSON.stringify(body), { status: 200 })
      if (up.some((b) => url === `${b}/`)) return new Response('{"status":"ok"}', { status: 200 })
      throw new TypeError('Failed to fetch')
    })
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  it('entries on a built-in domain or IP go first, stranger hosts after every built-in', async () => {
    const hkPort = 'https://124.156.167.169:8443/_b'
    stubStorage({ 'prismx.apiEntries': JSON.stringify([NEW, KNOWN, NEW2, hkPort]) })
    const m = await load()
    expect(m.API_CANDIDATES).toEqual([KNOWN, hkPort, ...BUILTIN, NEW, NEW2])
  })

  it('look-alike hosts count as strangers', async () => {
    const fakes = ['https://api.evilpmxsl.com', 'https://pmxsl.com.evil.net', 'https://api.evil.net/pmxsl.com']
    stubStorage({ 'prismx.apiEntries': JSON.stringify(fakes) })
    const m = await load()
    expect(m.API_CANDIDATES).toEqual([...BUILTIN, ...fakes])
  })

  it('ignores a corrupted or unsafe stored list', async () => {
    stubStorage({ 'prismx.apiEntries': JSON.stringify(['http://plain.com', 'javascript:x', 7]) })
    const m = await load()
    expect(m.API_CANDIDATES[0]).toBe(MAIN)
    stubStorage({ 'prismx.apiEntries': '{not json' })
    const m2 = await load()
    expect(m2.API_CANDIDATES[0]).toBe(MAIN)
  })

  it('keeps the page own entry first when opened from an IP', async () => {
    stubStorage({ 'prismx.apiEntries': JSON.stringify([NEW]) })
    vi.stubGlobal('location', { hostname: '124.156.167.169' })
    const m = await load()
    expect(m.API_CANDIDATES.slice(0, 3)).toEqual([HK_IP, IP, MAIN])
    expect(m.API_CANDIDATES.slice(-1)[0]).toBe(NEW)
  })

  it('fetches the list, drops invalid entries, stores it and re-ranks', async () => {
    const storage = stubStorage()
    stubWithEntries([MAIN], { entries: [NEW, 'http://bad.com', NEW2] })
    const m = await load()
    await m.refreshEntries()
    expect(m.API_CANDIDATES).toEqual([...BUILTIN, NEW, NEW2])
    expect(JSON.parse(storage.get('prismx.apiEntries') ?? '[]')).toEqual([NEW, NEW2])
  })

  it('an empty list from the server clears the stored one', async () => {
    const storage = stubStorage({ 'prismx.apiEntries': JSON.stringify([NEW]) })
    stubWithEntries([MAIN], { entries: [] })
    const m = await load()
    await m.refreshEntries()
    expect(m.API_CANDIDATES).toEqual(BUILTIN)
    expect(storage.has('prismx.apiEntries')).toBe(false)
  })

  it('a malformed response changes nothing', async () => {
    const storage = stubStorage({ 'prismx.apiEntries': JSON.stringify([NEW]) })
    stubWithEntries([MAIN], { nope: true })
    const m = await load()
    await m.refreshEntries()
    expect(m.API_CANDIDATES.slice(-1)[0]).toBe(NEW)
    expect(storage.has('prismx.apiEntries')).toBe(true)
  })

  it('fails over to an admin entry when every built-in entry is blocked', async () => {
    stubStorage({ 'prismx.apiEntries': JSON.stringify([NEW]), 'prismx.apiBase': IP })
    stubFetch([NEW])
    const m = await load()
    expect(m.API_BASE).toBe(IP)
    await m.reportApiFailure()
    expect(m.API_BASE).toBe(NEW)
  })

  it('a stranger never wins while any built-in answers, however slow it is', async () => {
    vi.useFakeTimers()
    try {
      for (const mode of [undefined, 'failed', 'slow'] as const) {
        stubStorage({ 'prismx.apiEntries': JSON.stringify([NEW]) })
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
          if (url === `${NEW}/`) return new Response('{}', { status: 200 })
          if (url !== `${IP}/`) throw new TypeError('Failed to fetch')
          await new Promise((r) => setTimeout(r, 5_000))
          return new Response('{}', { status: 200 })
        }))
        const m = await load()
        void m.reportApiFailure(mode)
        await vi.advanceTimersByTimeAsync(5_100)
        expect(m.API_BASE).toBe(IP)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('the network coming back mid-probe does not hand the session to a stranger', async () => {
    stubStorage({ 'prismx.apiEntries': JSON.stringify([NEW]) })
    let strangerAsked = false
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === `${NEW}/`) {
        strangerAsked = true
        return new Response('{}', { status: 200 })
      }
      if (strangerAsked && url === `${MAIN}/`) return new Response('{}', { status: 200 })
      throw new TypeError('Failed to fetch')
    }))
    const m = await load()
    await m.reportApiFailure()
    expect(strangerAsked).toBe(true)
    expect(m.API_BASE).toBe(MAIN)
  })

  it('a remembered stranger is not used at start; the built-ins are probed at once', async () => {
    stubStorage({ 'prismx.apiEntries': JSON.stringify([NEW]), 'prismx.apiBase': NEW })
    vi.stubGlobal('window', new EventTarget())
    const up = stubFetch([MAIN, NEW])
    const m = await load()
    expect(m.API_BASE).toBe(MAIN)
    await m.reportApiFailure()
    expect(m.API_BASE).toBe(MAIN)
    expect(up).not.toHaveBeenCalledWith(`${NEW}/`, expect.anything())
    // 内置的仍然全不通：不等请求失败就接回陌生入口 / built-ins still dead: back on the stranger without waiting for a failure
    stubStorage({ 'prismx.apiEntries': JSON.stringify([NEW]), 'prismx.apiBase': NEW })
    stubFetch([NEW])
    const m2 = await load()
    await m2.reportApiFailure()
    expect(m2.API_BASE).toBe(NEW)
  })

  it('on a stranger: its own list is ignored; a recovered built-in is taken back within a minute and the list refetched', async () => {
    vi.useFakeTimers()
    try {
      const storage = stubStorage({ 'prismx.apiEntries': JSON.stringify([NEW]) })
      const fetchMock = stubWithEntries([NEW], { entries: [NEW, NEW2] })
      const win = new EventTarget()
      const restored = vi.fn()
      win.addEventListener('prismx:api-base-restored', restored)
      vi.stubGlobal('window', win)
      const m = await load()
      await m.reportApiFailure()
      expect(m.API_BASE).toBe(NEW)
      await m.refreshEntries()
      expect(fetchMock).not.toHaveBeenCalledWith(`${NEW}/api/site/entries`, expect.anything())
      expect(m.API_CANDIDATES.slice(-1)[0]).toBe(NEW)
      expect(restored).not.toHaveBeenCalled()
      // 内置恢复，后台已把那个地址删掉 / a built-in is back and the admin has removed that address
      stubWithEntries([BACKUP], { entries: [] })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(m.API_BASE).toBe(BACKUP)
      expect(restored).toHaveBeenCalledTimes(1)
      expect(m.API_CANDIDATES).toEqual(BUILTIN)
      expect(storage.has('prismx.apiEntries')).toBe(false)
      expect(storage.get('prismx.apiBase')).toBe(BACKUP)
    } finally {
      vi.useRealTimers()
    }
  })

  it('never schedules the fetch outside a browser (build-time prerender must exit)', async () => {
    vi.useFakeTimers()
    try {
      stubStorage()
      const fetchMock = stubWithEntries([MAIN], { entries: [NEW] })
      await load()
      await vi.advanceTimersByTimeAsync(7 * 3600_000)
      expect(fetchMock).not.toHaveBeenCalledWith(`${MAIN}/api/site/entries`, expect.anything())
    } finally {
      vi.useRealTimers()
    }
  })

  it('fetches the list on its own about 20 seconds after start', async () => {
    vi.useFakeTimers()
    try {
      stubStorage()
      const fetchMock = stubWithEntries([MAIN], { entries: [NEW] })
      vi.stubGlobal('window', {})
      const m = await load()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(fetchMock).toHaveBeenCalledWith(`${MAIN}/api/site/entries`, expect.anything())
      expect(m.API_CANDIDATES.slice(-1)[0]).toBe(NEW)
    } finally {
      vi.useRealTimers()
    }
  })

  it('sanitizeEntries keeps https bases only, deduped and capped at 20', async () => {
    const m = await load()
    const many = Array.from({ length: 30 }, (_, i) => `https://h${i}.com`)
    expect(m.sanitizeEntries(many)).toHaveLength(20)
    expect(m.sanitizeEntries([NEW, NEW, 'https://a.com/', 'https://u@a.com', 'https://a.com?x=1'])).toEqual([NEW])
    expect(m.sanitizeEntries('nope')).toEqual([])
  })
})

// App 专用入口（vite.config.ts 构建时注入 __APP_ONLY_ENTRIES__，网页构建为空）。
// App-only entries (vite.config.ts injects __APP_ONLY_ENTRIES__ at build time; empty on the web).
describe('apiBase App-only entries', () => {
  const NEW1 = 'https://api.newspare-one.com'
  const NEW2 = 'https://api.newspare-two.net'
  // 与 vite.config.ts 同一种编码：JSON → 反转 → base64。/ Same encoding as vite.config.ts.
  const encode = (list: string[]) => btoa([...JSON.stringify(list)].reverse().join(''))

  beforeEach(() => {
    vi.stubEnv('VITE_API_BASE', MAIN)
    vi.stubGlobal('location', { hostname: 'localhost' })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('web build (no define): candidates are exactly the built-ins', async () => {
    stubStorage()
    const m = await load()
    expect(m.API_CANDIDATES).toEqual([MAIN, BACKUP, THIRD, FOURTH, FIFTH, DIRECT_MAIN, DIRECT, HK_IP, IP])
  })

  it('App build: new entries go right after the main domain, built-ins kept', async () => {
    stubStorage()
    vi.stubGlobal('__APP_ONLY_ENTRIES__', encode([NEW1, NEW2]))
    const m = await load()
    expect(m.API_BASE).toBe(MAIN)
    expect(m.API_CANDIDATES).toEqual([MAIN, NEW1, NEW2, BACKUP, THIRD, FOURTH, FIFTH, DIRECT_MAIN, DIRECT, HK_IP, IP])
  })

  it('the encoded value does not contain the domain in plain text', () => {
    const enc = encode([NEW1])
    expect(enc).not.toContain('newspare')
    expect(atob(enc)).not.toContain('newspare-one')
  })

  it('fails over to an App-only entry when main and old backups are blocked', async () => {
    stubStorage()
    vi.stubGlobal('__APP_ONLY_ENTRIES__', encode([NEW1]))
    stubFetch([NEW1, IP])
    const m = await load()
    await m.reportApiFailure()
    expect(m.API_BASE).toBe(NEW1)
  })

  it('malformed or non-https values are ignored without losing built-ins', async () => {
    for (const bad of ['not-base64!!', encode(['http://plain.example.com']), btoa('{oops')]) {
      stubStorage()
      vi.stubGlobal('__APP_ONLY_ENTRIES__', bad)
      const m = await load()
      expect(m.API_CANDIDATES).toEqual([MAIN, BACKUP, THIRD, FOURTH, FIFTH, DIRECT_MAIN, DIRECT, HK_IP, IP])
    }
  })
})
