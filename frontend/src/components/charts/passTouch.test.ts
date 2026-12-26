import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { passTouchToChart } from './passTouch'

type Init = { bubbles: boolean; touches: unknown[]; changedTouches: unknown[] }
class FakeTouchEvent { constructor(public type: string, public init: Init) {} }
const touch = { identifier: 7, clientX: 30, clientY: 40 }
const event = { touches: [touch], targetTouches: [touch], changedTouches: [touch] } as unknown as TouchEvent
const inside = {}
const overlay = () => ({ style: { pointerEvents: 'auto' }, contains: (n: unknown) => n === inside }) as unknown as HTMLElement

describe('passTouchToChart', () => {
  let under: { dispatchEvent: ReturnType<typeof vi.fn> } | object | null
  beforeEach(() => {
    vi.stubGlobal('TouchEvent', FakeTouchEvent)
    vi.stubGlobal('document', { elementFromPoint: (x: number, y: number) => (x === 30 && y === 40 ? under : null) })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('re-sends the press, with the same finger, to what lies underneath', () => {
    const el = overlay()
    const seen: string[] = []
    const dispatchEvent = vi.fn(() => { seen.push(el.style.pointerEvents); return true })
    under = { dispatchEvent }
    passTouchToChart(el, event)
    const sent = (dispatchEvent.mock.calls as unknown as [FakeTouchEvent][])[0][0]
    expect(sent.type).toBe('touchstart')
    expect(sent.init.bubbles).toBe(true)
    expect(sent.init.changedTouches[0]).toBe(touch)
    // 先让开再找底下是谁，不然找到的是自己 / steps aside before looking, or it would find itself
    expect(seen).toEqual(['none'])
  })

  it('steps aside without looping when only the overlay itself is there', () => {
    const el = overlay()
    under = inside
    expect(() => passTouchToChart(el, event)).not.toThrow()
    under = null
    passTouchToChart(el, event)
    expect(el.style.pointerEvents).toBe('none')
  })
})
