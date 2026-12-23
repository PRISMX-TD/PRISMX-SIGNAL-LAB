import { afterEach, describe, expect, it, vi } from 'vitest'
import { setStatusBar } from './statusBar'

const plug = (bar: unknown) => vi.stubGlobal('window', { Capacitor: { Plugins: { StatusBar: bar } } })
afterEach(() => { vi.unstubAllGlobals() })

describe('setStatusBar', () => {
  it('App 里叫原生插件藏 / 显示 / calls the native plugin in the App', () => {
    const bar = { hide: vi.fn(() => Promise.resolve()), show: vi.fn(() => Promise.resolve()) }
    plug(bar)
    expect(setStatusBar(false)).toBe(true)
    expect(bar.hide).toHaveBeenCalledTimes(1)
    expect(bar.show).not.toHaveBeenCalled()
    expect(setStatusBar(true)).toBe(true)
    expect(bar.show).toHaveBeenCalledTimes(1)
  })
  it('插件对象没注入上：走原生桥 / no injected object: goes through the bridge', () => {
    const nativePromise = vi.fn(() => Promise.resolve())
    vi.stubGlobal('window', { Capacitor: { Plugins: {}, nativePromise } })
    expect(setStatusBar(false)).toBe(true)
    expect(nativePromise).toHaveBeenCalledWith('StatusBar', 'hide', {})
    expect(setStatusBar(true)).toBe(true)
    expect(nativePromise).toHaveBeenLastCalledWith('StatusBar', 'show', {})
  })
  it('网页里没有插件：什么都不做 / on the web there is no plugin and nothing happens', () => {
    vi.stubGlobal('window', {})
    expect(setStatusBar(false)).toBe(false)
  })
  it('原生报错不影响页面 / native failures never reach the page', async () => {
    plug({ hide: () => Promise.reject(new Error('x')), show: () => { throw new Error('y') } })
    expect(setStatusBar(false)).toBe(true)
    expect(setStatusBar(true)).toBe(false)
    await Promise.resolve()
  })
})
