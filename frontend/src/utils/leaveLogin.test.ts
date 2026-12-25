import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mustReloadAfterLogin, reloadInto, takeIntroSeen } from './leaveLogin'

const store = () => {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }
}

describe('leaveLogin', () => {
  let win: Record<string, unknown>
  let intro = false
  const replace = vi.fn()
  beforeEach(() => {
    replace.mockClear()
    intro = false
    win = { localStorage: store(), sessionStorage: store(), location: { replace } }
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', { documentElement: { hasAttribute: () => intro } })
  })
  afterEach(() => void vi.unstubAllGlobals())

  it('只有统计脚本真的在跑、token 也存住了才整页跳 / only with the script running and the token stored', () => {
    const local = win.localStorage as ReturnType<typeof store>
    local.setItem('prismx_token', 't')
    expect(mustReloadAfterLogin()).toBe(false)
    win.fbq = () => {} // 只有占位函数，脚本没到 / only the stub
    expect(mustReloadAfterLogin()).toBe(false)
    win.fbq = Object.assign(() => {}, { callMethod: () => {} })
    expect(mustReloadAfterLogin()).toBe(true)
    local.removeItem('prismx_token')
    expect(mustReloadAfterLogin()).toBe(false)
  })

  it('开场播过才记，读一次就清 / the intro flag is set only if it played, and read once', () => {
    reloadInto('/dashboard')
    expect(replace).toHaveBeenCalledWith('/dashboard')
    expect(takeIntroSeen()).toBe(false)
    intro = true
    reloadInto('/dashboard')
    expect(takeIntroSeen()).toBe(true)
    expect(takeIntroSeen()).toBe(false)
  })
})
