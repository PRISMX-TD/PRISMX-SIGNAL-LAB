// 专业版按需加载：chunk 和样式都到了才算好；拉不到只抛错、不重载页面，之后还能再拉。
// The pro kit is ready only with both chunk and CSS; a failure just rejects (no page reload) and can be retried.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const css = vi.hoisted(() => ({ load: vi.fn<(p: string) => Promise<void>>() }))
vi.mock('./proKit', () => ({ marker: 1 }))
vi.mock('../../../styles/cssGroups', () => ({ loadPageCss: css.load }))

const reload = vi.fn()
let loader: typeof import('./proLoader')
beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  css.load.mockReset()
  reload.mockReset()
  vi.stubGlobal('location', { reload, hostname: 'localhost' }) // 设了 VITE_API_BASE（Vercel）时 apiBase 一加载就读域名 / read at import when VITE_API_BASE is set
  loader = await import('./proLoader')
  return () => { vi.useRealTimers(); vi.unstubAllGlobals() }
})

describe('loadProKit', () => {
  it('样式没到之前不算好 / waits for the CSS', async () => {
    let done!: () => void
    css.load.mockReturnValue(new Promise((r) => { done = r }))
    const p = loader.loadProKit()
    await vi.advanceTimersByTimeAsync(50)
    expect(loader.proKitNow()).toBeNull()
    done()
    expect((await p) as unknown).toMatchObject({ marker: 1 })
    expect(loader.proKitNow()).not.toBeNull()
    expect(css.load).toHaveBeenCalledWith('ChartsPro')
  })
  it('重试用完就抛错、不重载；再调一次重新拉 / rejects after the retries without reloading, then fetches again', async () => {
    css.load.mockRejectedValue(new Error('Unable to preload CSS for /assets/css-pro.css'))
    const p = loader.loadProKit()
    const got = p.catch((e: Error) => e.message)
    expect(loader.loadProKit()).toBe(p)
    await vi.advanceTimersByTimeAsync(7000)
    expect(await got).toMatch(/Unable to preload/)
    expect(css.load).toHaveBeenCalledTimes(4)
    expect(reload).not.toHaveBeenCalled()
    css.load.mockResolvedValue(undefined)
    await loader.loadProKit()
    expect(loader.proKitNow()).not.toBeNull()
  })
})
