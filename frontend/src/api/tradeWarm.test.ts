import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ token: 'tok' as string | null, hidden: false }))
vi.mock('./client/http', () => ({ getToken: () => state.token }))
vi.mock('./apiBase', () => ({ API_BASE: 'https://api.test' }))
vi.mock('../utils/appVisibility', () => ({ isAppHidden: () => state.hidden, onForeground: () => () => {} }))

import { CONNECTION_IDLE_MS, PREFLIGHT_TTL_MS, resetTradeWarm, warmTrade } from './tradeWarm'

const T = 1_000_000_000
let fetchMock: ReturnType<typeof vi.fn>
const urls = () => fetchMock.mock.calls.map((c) => c[0])

beforeEach(() => {
  resetTradeWarm()
  state.token = 'tok'
  state.hidden = false
  fetchMock = vi.fn(() => Promise.resolve({ ok: true }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

describe('warmTrade', () => {
  it('sends an OPTIONS per URL with the headers a real trade request carries', () => {
    warmTrade(['/orders/close', '/orders/modify'], T)
    expect(urls()).toEqual(['https://api.test/api/orders/close', 'https://api.test/api/orders/modify'])
    const init = fetchMock.mock.calls[0][1]
    expect(init.method).toBe('OPTIONS')
    expect(Object.keys(init.headers).sort()).toEqual(['Authorization', 'Content-Type'])
    expect(init.body).toBeUndefined()
  })

  it('stays quiet while fresh, then refreshes the connection, then the preflight', () => {
    warmTrade(['/orders/close', '/orders/modify'], T)
    warmTrade(['/orders/close', '/orders/modify'], T + CONNECTION_IDLE_MS - 1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    warmTrade(['/orders/close', '/orders/modify'], T + CONNECTION_IDLE_MS)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    warmTrade(['/orders/modify'], T + PREFLIGHT_TTL_MS)
    expect(urls().pop()).toBe('https://api.test/api/orders/modify')
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('does nothing when signed out or in the background', () => {
    state.token = null
    warmTrade(['/orders'], T)
    state.token = 'tok'
    state.hidden = true
    warmTrade(['/orders'], T)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('swallows failures and tries again next time', async () => {
    fetchMock.mockImplementationOnce(() => Promise.reject(new Error('offline')))
    warmTrade(['/orders'], T)
    await new Promise((r) => setTimeout(r, 0))
    warmTrade(['/orders'], T + 1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
