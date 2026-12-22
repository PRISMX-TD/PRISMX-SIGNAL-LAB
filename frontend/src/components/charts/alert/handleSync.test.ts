import { describe, expect, it, vi } from 'vitest'
import { HandleSync } from './handleSync'

describe('alert handle sync', () => {
  it('places on every chart draw and at no other time', () => {
    const place = vi.fn()
    const requestUpdate = vi.fn()
    const s = new HandleSync(place)
    s.attached({ requestUpdate } as never)
    expect(requestUpdate).toHaveBeenCalledTimes(1)
    const [view] = s.paneViews()
    expect(view.zOrder?.()).toBe('normal') // 'top' 会跟着十字线重画 / 'top' would repaint with the crosshair
    expect(place).not.toHaveBeenCalled()
    view.renderer()!.draw({} as never)
    view.renderer()!.draw({} as never)
    expect(place).toHaveBeenCalledTimes(2)
  })
})
