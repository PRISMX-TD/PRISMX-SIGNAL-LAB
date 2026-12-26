import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PACE_BACKGROUND, PACE_PAN, REST_MS, countHistory, pacedHistory, resetHistoryPace } from './historyPace'

const limited = () => Promise.reject(Object.assign(new Error('rate limited'), { status: 429 }))

describe('history paging pace', () => {
  beforeEach(() => { vi.useFakeTimers(); resetHistoryPace() })
  afterEach(() => { vi.useRealTimers() })

  it('holds background pages at their cap, leaves room for panning, and resumes when the minute rolls over', async () => {
    const bg = vi.fn().mockResolvedValue(1)
    const pan = vi.fn().mockResolvedValue(2)
    for (let i = 0; i < PACE_BACKGROUND + 5; i++) void pacedHistory(bg, true)
    await vi.advanceTimersByTimeAsync(0)
    expect(bg).toHaveBeenCalledTimes(PACE_BACKGROUND)
    void pacedHistory(pan)
    await vi.advanceTimersByTimeAsync(0)
    expect(pan).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(bg).toHaveBeenCalledTimes(PACE_BACKGROUND + 5)
  })

  it('counts first pages towards the budget', async () => {
    for (let i = 0; i < PACE_PAN; i++) countHistory()
    const send = vi.fn().mockResolvedValue(1)
    void pacedHistory(send)
    await vi.advanceTimersByTimeAsync(59_000)
    expect(send).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('rests and resends the same page after a 429, holding other pages meanwhile', async () => {
    const send = vi.fn().mockImplementationOnce(limited).mockResolvedValue('page')
    const p = pacedHistory(send)
    await vi.advanceTimersByTimeAsync(0)
    const other = vi.fn().mockResolvedValue(1)
    void pacedHistory(other)
    await vi.advanceTimersByTimeAsync(REST_MS - 1)
    expect(send).toHaveBeenCalledTimes(1)
    expect(other).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await expect(p).resolves.toBe('page')
    expect(other).toHaveBeenCalledTimes(1)
  })

  it('passes other failures straight through', async () => {
    const send = vi.fn().mockRejectedValue(Object.assign(new Error('down'), { status: 503 }))
    await expect(pacedHistory(send)).rejects.toThrow('down')
    expect(send).toHaveBeenCalledTimes(1)
  })
})
