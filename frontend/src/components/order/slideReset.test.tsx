// 下单弹窗里不闪的两条规矩（2026-12-23 手机上弹窗闪烁那次）：
// 1. 换手数、换方向时滑块只是回到起点，还是同一颗；拆掉重建那一帧玻璃要重装，手机上就闪一下。
// 2. 「正在重连」要占一行地方，断满 2.5 秒才画出来，不然断一秒弹窗就跳两下。
// Two rules that keep the order popup from blinking: the knob returns to the start but stays the same element, and the
// "reconnecting" strip, which takes up a line, waits 2.5 s before it appears.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { installFakeDom, newRoot, type FakeNode } from '../tr2/fakeDom'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_: string, d?: string) => d ?? '' }) }))

/* eslint-disable @typescript-eslint/no-explicit-any */
let React: typeof import('react')
let createRoot: typeof import('react-dom/client').createRoot
let SlideToConfirm: typeof import('./SlideToConfirm').default
let useDownNotice: typeof import('./useDownNotice').useDownNotice

beforeAll(async () => {
  installFakeDom()
  // 滑块要用到的几样，那份最小 DOM 里没有 / a few things the slider needs on top of the minimal DOM
  const make = document.createElement
  document.createElement = ((n: string) => {
    const el: any = make(n), read = () => new Set<string>((el.attrs.class ?? '').split(' ').filter(Boolean))
    const write = (s: Set<string>) => { el.attrs.class = [...s].join(' ') }
    el.classList = {
      contains: (c: string) => read().has(c),
      add: (...c: string[]) => { const s = read(); c.forEach((x) => s.add(x)); write(s) },
      remove: (...c: string[]) => { const s = read(); c.forEach((x) => s.delete(x)); write(s) },
      toggle: (c: string, on: boolean) => { const s = read(); if (on) s.add(c); else s.delete(c); write(s) },
    }
    el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 58 })
    el.setPointerCapture = () => {}
    return el
  }) as typeof document.createElement
  vi.stubGlobal('getComputedStyle', () => ({ direction: 'ltr', transform: 'none' }))
  React = await import('react')
  ;({ createRoot } = await import('react-dom/client'))
  ;({ default: SlideToConfirm } = await import('./SlideToConfirm'))
  ;({ useDownNotice } = await import('./useDownNotice'))
}, 60_000)

const roots: { unmount: () => void }[] = []
function mount() {
  const el = newRoot(), root = createRoot(el as unknown as Element)
  roots.push(root)
  return { el, draw: (node: import('react').ReactNode) => React.act(() => root.render(node)) }
}
afterEach(() => { React.act(() => roots.splice(0).forEach((r) => r.unmount())); vi.useRealTimers() })

const has = (n: FakeNode, c: string) => (n.attrs.class ?? '').split(' ').includes(c)
const find = (el: FakeNode, c: string) => el.all((n) => has(n, c))[0]

describe('SlideToConfirm', () => {
  const confirm = vi.fn()
  beforeEach(() => confirm.mockReset())
  function slider() {
    const { el, draw } = mount()
    const show = (resetKey: string, lots: string) => draw(React.createElement(SlideToConfirm, { disabled: false, onConfirm: () => confirm(lots), resetKey, lots, knobSpace: 58 }))
    show('buy|1', '0.10')
    const knob: any = find(el, 'slide-knob'), track = find(el, 'slide-track')
    const send = (type: 'Down' | 'Move' | 'Up', x: number) => {
      const props = knob[Object.keys(knob).find((k) => k.startsWith('__reactProps$'))!]
      React.act(() => { props['onPointer' + type]({ pointerId: 1, isPrimary: true, pointerType: 'touch', button: 0, clientX: x, preventDefault() {}, currentTarget: knob }) })
    }
    const at = () => Number(/translate\((-?[\d.]+)px/.exec(knob.style.transform ?? '')?.[1] ?? 0)
    return { el, show, knob, track, send, at }
  }

  it('changing the lots or the side never swaps the knob for a new one', () => {
    const { el, show, knob, track } = slider()
    show('buy|1', '0.20'); show('sell|1', '0.20'); show('sell|2', '0.30')
    expect(find(el, 'slide-knob')).toBe(knob); expect(find(el, 'slide-track')).toBe(track)
  })

  it('new lots do not interrupt a drag, and the order that goes out is the one on screen', () => {
    const { show, track, send, at } = slider()
    send('Down', 29); send('Move', 150)
    const x = at()
    expect(x).toBeCloseTo(121, 5)
    show('buy|1', '0.12')
    expect(at()).toBe(x); expect(has(track, 'dragging')).toBe(true)
    send('Move', 290)
    expect(confirm.mock.calls).toEqual([['0.12']])
  })

  it('a new side or account voids a drag halfway: the finger still down no longer counts', () => {
    const { show, track, send, at } = slider()
    send('Down', 29); send('Move', 150)
    show('sell|1', '0.10')
    expect(at()).toBe(0); expect(has(track, 'dragging')).toBe(false)
    send('Move', 290); send('Up', 290)
    expect(confirm).not.toHaveBeenCalled(); expect(at()).toBe(0)
  })

  it('can be slid again after the order changes', () => {
    const { show, track, send, at } = slider()
    send('Down', 29); send('Move', 290)
    expect(confirm).toHaveBeenCalledTimes(1); expect(has(track, 'done')).toBe(true)
    send('Up', 290); send('Down', 29); send('Move', 290)
    expect(confirm).toHaveBeenCalledTimes(1)   // 同一单不会成交两次 / the same order never fires twice
    send('Up', 290)
    show('buy|1', '0.50')
    expect(at()).toBe(0); expect(has(track, 'done')).toBe(false)
    send('Down', 29); send('Move', 290)
    expect(confirm.mock.calls).toEqual([['0.10'], ['0.50']])
  })
})

describe('useDownNotice', () => {
  function probe() {
    const { el, draw } = mount()
    const P = ({ down }: { down: boolean }) => (useDownNotice(down) ? 'on' : 'off')
    return { set: (down: boolean) => draw(React.createElement(P, { down })), now: () => el.textContent }
  }
  const pass = (ms: number) => React.act(() => { vi.advanceTimersByTime(ms) })

  it('a one-second drop never shows; a long one shows after 2.5 s and leaves at once', () => {
    vi.useFakeTimers()
    const { set, now } = probe()
    set(false); expect(now()).toBe('off')
    set(true); pass(1000); expect(now()).toBe('off')
    set(false); pass(5000); expect(now()).toBe('off')
    set(true); pass(2499); expect(now()).toBe('off')
    pass(1); expect(now()).toBe('on')
    set(false); expect(now()).toBe('off')
  })

  it('shows at once when the feed was already down as the popup opened', () => {
    vi.useFakeTimers()
    const { set, now } = probe()
    set(true); expect(now()).toBe('on')
    set(false); expect(now()).toBe('off')
    set(true); expect(now()).toBe('off')   // 之后再断，就照新断的算 / a later drop waits like any other
    pass(2500); expect(now()).toBe('on')
  })
})
