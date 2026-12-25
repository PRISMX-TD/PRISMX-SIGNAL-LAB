import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { postAuthDestination, storeCompIntent } from './competition/compIntent'
import { clearUpgradeIntent, hasUpgradeIntent, markUpgradeIntent, UPGRADE_CONTACT } from './upgradeContact'

const COMP = 'caf4c14f-af1f-4e0c-bf79-9f2224a84cc0'

// 首页点「联系客服升级」→ 注册 / 登录 → 客服页 / home page "contact support to upgrade" → sign up or in → support
describe('upgradeContact', () => {
  beforeEach(() => {
    const m = new Map<string, string>()
    vi.stubGlobal('window', { localStorage: {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
    } })
    vi.useFakeTimers()
  })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

  it('点过才送去客服页，到了清掉就恢复原样 / only after pressing, and not once cleared', () => {
    expect(postAuthDestination(null)).toBe('/dashboard')
    markUpgradeIntent()
    expect(postAuthDestination(null)).toBe(UPGRADE_CONTACT)
    clearUpgradeIntent()
    expect(postAuthDestination(null)).toBe('/dashboard')
  })
  it('刚点的升级排在比赛意图前面，比赛意图不丢 / comes before a competition intent, which is kept', () => {
    storeCompIntent(COMP)
    markUpgradeIntent()
    expect(postAuthDestination(null)).toBe(UPGRADE_CONTACT)
    clearUpgradeIntent()
    expect(postAuthDestination(null)).toBe(`/competitions?c=${COMP}`)
  })
  it('一小时后作废，坏值当没有 / lapses after an hour; garbage counts as none', () => {
    markUpgradeIntent()
    vi.advanceTimersByTime(61 * 60 * 1000)
    expect(hasUpgradeIntent()).toBe(false)
    window.localStorage.setItem('prismx.upgradeIntent', '"x"')
    expect(hasUpgradeIntent()).toBe(false)
  })
})
