import { describe, expect, it } from 'vitest'
import { nextExpiryIn } from './strategyExpiry'

const NOW = Date.parse('2026-12-22T10:00:00Z')

describe('nextExpiryIn', () => {
  it('取最近要到期的那条，后端时间不带 Z 也按 UTC / the soonest one; naive backend times are UTC', () => {
    expect(nextExpiryIn(['2026-12-22T09:55:00', '2026-12-22T09:52:00Z'], NOW)).toBe(2 * 60_000)
  })
  it('正好到期和已过期的都不算，避免原地打转 / due or past ones are skipped, so it never loops', () => {
    expect(nextExpiryIn(['2026-12-22T09:50:00Z', '2026-12-22T08:00:00Z', null, 'bad'], NOW)).toBeNull()
    expect(nextExpiryIn([], NOW)).toBeNull()
  })
})
