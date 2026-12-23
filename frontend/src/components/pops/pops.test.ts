// 弹窗起步的材质要和眼前那颗钮一模一样；第一次打开之前的排练只在没人碰屏幕时做
// A popup starts looking exactly like the button on screen; the rehearsal before the first opening only runs while nobody touches it
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ rehearse: vi.fn(), stopped: vi.fn(), busy: false, refract: true, words: {} as Record<string, string>, more: vi.fn(() => Promise.resolve()) }))
vi.mock('../../i18n', () => ({ default: { t: (k: string) => h.words[k] ?? k }, ensureMoreLocale: () => h.more() }))
vi.mock('../../lib/liquid/liquid.js', () => ({ default: { get refract() { return h.refract }, busy: () => h.busy } }))
vi.mock('../../utils/idle', () => ({ onIdle: (f: () => void) => { const t = setTimeout(f, 1); return () => clearTimeout(t) } }))

/* eslint-disable @typescript-eslint/no-explicit-any */
describe('what the popup starts from', () => {
  const el = (o: { cls?: string; css?: Record<string, string>; vars?: Record<string, string>; violet?: boolean; flat?: boolean; bar?: boolean; glass?: boolean }) => {
    const cls = new Set((o.cls ?? '').split(' ').filter(Boolean))
    vi.stubGlobal('getComputedStyle', () => ({ backgroundColor: 'rgba(0, 0, 0, 0)', boxShadow: 'none', getPropertyValue: (k: string) => o.vars?.[k] ?? '', ...o.css }))
    return { classList: { contains: (c: string) => cls.has(c), add: (c: string) => { cls.add(c) } }, querySelector: () => (o.glass ? {} : null), matches: () => !!o.violet, closest: () => (o.bar ? {} : null), getAttribute: () => (o.flat ? '0' : null) } as any
  }
  afterEach(() => { vi.unstubAllGlobals() })

  it('reads the button’s own shadow: the soft layer, then the tight one, never the inset ones', async () => {
    const { shadeOf } = await import('./GlassPop')
    expect(shadeOf('rgba(70, 30, 200, 0.3) 0px 10px 26px 0px, rgba(0, 0, 0, 0.25) 0px 1px 3px 0px, rgba(255, 255, 255, 0.2) 0px 1px 9px 0px inset'))
      .toEqual({ shade: [10, 26, 70, 30, 200, 0.3], edge: 0.25 })
    expect(shadeOf('none')).toEqual({ shade: [0, 0, 0, 0, 0, 0], edge: 0 })
    expect(shadeOf('rgb(0, 0, 0) 0px 2px 8px 0px')).toEqual({ shade: [2, 8, 0, 0, 0, 1], edge: 0 })
  })

  it('a filled button starts as its own fill: no blur, no dimming, no rim', async () => {
    const { matOf } = await import('./GlassPop')
    expect(matOf(el({ css: { backgroundColor: 'rgba(255, 255, 255, 0.12)' } }))).toMatchObject({ blur: 0, dim: 1, tint: [255, 255, 255, 0.12], spec: 0 })
    expect(matOf(el({ css: { backgroundColor: 'rgb(40, 40, 48)' } }))).toMatchObject({ tint: [40, 40, 48, 1] })
  })

  it('a glass button starts from its own glass, a flat one without blur', async () => {
    const { matOf } = await import('./GlassPop')
    const vars = { '--lq-tint': 'rgba(255, 255, 255, 0.09)', '--lq-blur': '6px', '--lq-dim': '0.8' }
    expect(matOf(el({ cls: 'lq', vars }))).toMatchObject({ blur: 6, dim: 0.8, tint: [255, 255, 255, 0.09], sheen: 0 })
    expect(matOf(el({ cls: 'lq', vars, flat: true }))).toMatchObject({ blur: 0, dim: 1 })
    expect(matOf(el({ cls: 'lq', vars: { '--lq-tint': 'rgba(92, 40, 240, 1)' }, violet: true }))).toMatchObject({ tint: [92, 40, 240, 1], sheen: 0.2 })
  })

  it('still reads a glass button whose class React wiped in the same commit', async () => {
    const { matOf } = await import('./GlassPop')
    const b = el({ glass: true, violet: true, vars: { '--lq-tint': 'rgba(92, 40, 240, 0.8)', '--lq-blur': '3px', '--lq-dim': '0.7' } })
    expect(matOf(b)).toMatchObject({ blur: 3, dim: 0.7, tint: [92, 40, 240, 0.8], sheen: 0.2 })
    expect(b.classList.contains('lq')).toBe(true)
  })

  it('violet buttons, clear rows and no button at all fall back to the fixed looks', async () => {
    const { matOf, GLASS, VIOLET } = await import('./GlassPop')
    expect(matOf(el({ violet: true }))).toBe(VIOLET)
    expect(matOf(el({}))).toBe(GLASS)
    expect(matOf(el({ bar: true, css: { backgroundColor: 'rgb(1, 2, 3)' } }))).toBe(GLASS)
    expect(matOf(null)).toBe(GLASS)
  })
})

describe('the rehearsal sample', () => {
  it('escapes translated text and carries both lenses and the knob', async () => {
    h.words = { 'order.slideToConfirm': '<b>滑</b> & 确认' }
    const { warmSample } = await import('./warmSample')
    const s = warmSample()
    expect(s).toContain('&lt;b&gt;滑&lt;/b&gt; &amp; 确认'); expect(s).not.toContain('<b>滑')
    expect(s.match(/data-rehearse="lens"/g)).toHaveLength(2)
    expect(s.match(/data-rehearse="knob"/g)).toHaveLength(1)
    // 透镜没写高度就是零高，等于没画 / without a height a lens is zero pixels tall and nothing gets drawn
    for (const m of s.matchAll(/data-rehearse="lens" style="([^"]+)"/g)) expect(m[1]).toMatch(/height:\d+px/)
    h.words = {}
  })
})

describe('warmPops', () => {
  let on: Record<string, (() => void)[]>, intro: boolean, warmPops: () => () => void
  const panel = () => ({ hidden: true, classList: { add() {} } })
  beforeEach(async () => {
    vi.useFakeTimers(); vi.resetModules()
    on = {}; intro = false; h.busy = false; h.refract = true
    h.rehearse.mockReset(); h.stopped.mockReset(); h.more.mockClear(); h.rehearse.mockReturnValue(h.stopped)
    const doc: any = {
      hidden: false, body: { appendChild() {} }, querySelector: () => (intro ? {} : null),
      addEventListener: (k: string, f: () => void) => { (on[k] ??= []).push(f) },
      removeEventListener: (k: string, f: () => void) => { on[k] = (on[k] ?? []).filter((x) => x !== f) },
    }
    vi.stubGlobal('document', doc)
    vi.stubGlobal('window', { setTimeout, clearTimeout, LQ: { rehearse: h.rehearse, pop: () => ({ state: 0, o: {}, panel: panel(), close() {}, onKey() {}, onDown() {} }) } })
    ;({ warmPops } = await import('./warmPops'))
  })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
  const finish = (ok: boolean) => h.rehearse.mock.calls[h.rehearse.mock.calls.length - 1][2](ok)
  /** 走时间，顺带等样板下载完 / let time pass and the sample arrive */
  const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await vi.dynamicImportSettled(); await vi.advanceTimersByTimeAsync(2) }

  it('rehearses once when the page is quiet, then never again', async () => {
    warmPops(); await pass(2600)
    expect(h.rehearse).toHaveBeenCalledTimes(1)
    expect(h.rehearse.mock.calls[0][1]).toContain('dsh-os-form')
    finish(true); await pass(60_000); warmPops(); await pass(60_000)
    expect(h.rehearse).toHaveBeenCalledTimes(1)
    expect(Object.values(on).flat()).toHaveLength(0)
  })

  it('waits for the festival intro, a touch just now and a popup in motion', async () => {
    intro = true; warmPops(); await pass(9000)
    expect(h.rehearse).not.toHaveBeenCalled()
    expect(h.more).not.toHaveBeenCalled()   // 还没到时候，什么都不下载 / nothing is downloaded before its time
    intro = false; h.busy = true; await pass(4000)
    expect(h.rehearse).not.toHaveBeenCalled()
    h.busy = false
    for (let i = 0; i < 6; i++) { on.pointerdown.forEach((f) => f()); await pass(900) }
    expect(h.rehearse).not.toHaveBeenCalled()
    await pass(4000)
    expect(h.rehearse).toHaveBeenCalledTimes(1)
  })

  it('a touch while the sample is still downloading holds it back too', async () => {
    let ready = () => {}
    h.more.mockReturnValueOnce(new Promise<void>((r) => { ready = r }))
    warmPops(); await pass(2600)
    on.pointerdown.forEach((f) => f()); ready(); await pass(1000)
    expect(h.rehearse).not.toHaveBeenCalled()
    await pass(4000)
    expect(h.rehearse).toHaveBeenCalledTimes(1)
  })

  it('a failed download is tried again', async () => {
    h.more.mockImplementationOnce(() => Promise.reject(new Error('offline')))
    warmPops(); await pass(2600)
    expect(h.rehearse).not.toHaveBeenCalled()
    await pass(2100)
    expect(h.rehearse).toHaveBeenCalledTimes(1)
  })

  it('tries again after an interruption, five times at most', async () => {
    warmPops()
    for (let i = 0; i < 12; i++) { await pass(4000); if (h.rehearse.mock.calls.length > i) finish(false) }
    expect(h.rehearse).toHaveBeenCalledTimes(5)
  })

  it('leaving the page stops it, and browsers without refraction skip it', async () => {
    const stop = warmPops(); await pass(2600); stop()
    expect(h.stopped).toHaveBeenCalledTimes(1)
    h.rehearse.mockClear(); h.refract = false
    warmPops(); await pass(20_000)
    expect(h.rehearse).not.toHaveBeenCalled()
  })
})
