import { beforeEach, describe, expect, it, vi } from 'vitest'

const latest = vi.fn()
const history = vi.fn()
vi.mock('../../../api/client', () => ({ chartApi: { history: (...a: unknown[]) => history(...a), latest: (...a: unknown[]) => latest(...a) } }))

import { intrabarBars, resetIntrabar } from './intrabar'
import { DrawingsPrimitive } from './primitive'

describe('DrawingsPrimitive subscription', () => {
  beforeEach(() => { vi.useFakeTimers(); resetIntrabar(); return () => { vi.useRealTimers() } })

  it('stops asking for repaints once disposed, even when the chart never called detached()', async () => {
    const t0 = 1_700_000_000
    history.mockResolvedValue({ bars: Array.from({ length: 30 }, (_, i) => ({ t: t0 + i * 60, o: 1, h: 2, l: 0.5, c: 1.5, v: 1 })), hasMore: true })
    const live = vi.fn(), gone = vi.fn()
    const a = new DrawingsPrimitive({} as never), b = new DrawingsPrimitive({} as never)
    a.attached({ chart: {}, series: {}, requestUpdate: live } as never)
    b.attached({ chart: {}, series: {}, requestUpdate: gone } as never)
    b.dispose()
    intrabarBars('EURUSD', '60', t0, t0 + 1200, 'k')
    await vi.advanceTimersByTimeAsync(400)
    expect(live).toHaveBeenCalled()
    expect(gone).not.toHaveBeenCalled()
  })
})
