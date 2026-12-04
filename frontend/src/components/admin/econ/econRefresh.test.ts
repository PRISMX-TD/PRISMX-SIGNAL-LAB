import { describe, expect, it } from 'vitest'
import type { EconGroup } from '../../../api/econTypes'
import { econHot } from './econShared'

const NOW = Date.parse('2026-12-04T13:35:00Z')

function group(at: string, values: EconGroup['values'], extra: Partial<EconGroup> = {}): EconGroup {
  return { key: at, country: 'USA', currency: 'USD', at, date: null, allDay: false, indicative: false, importance: 3,
    status: 'scheduled', releases: [], values, primaryMeasure: null, outcome: null, preview: null, ...extra } as EconGroup
}

describe('econHot（公布前后才加速刷新 / speed up only around releases）', () => {
  const pending = [{ measure: 'nonfarm_payrolls_change', consensus: '90', previous: '165' }]

  it('刚公布还缺公布值 / just released and still missing', () => {
    expect(econHot([group('2026-12-04T13:30:00Z', pending)], NOW)).toBe(true)
  })
  it('有公布值了就不加速 / not once the figure lands', () => {
    expect(econHot([group('2026-12-04T13:30:00Z', [{ ...pending[0], actual: '-6' }])], NOW)).toBe(false)
  })
  it('马上公布 / imminent', () => {
    expect(econHot([group('2026-12-04T13:35:30Z', pending)], NOW)).toBe(true)
  })
  it('超过 15 分钟、黄色、取消、没预期值的都不算 / stale, low, cancelled or bare groups do not count', () => {
    expect(econHot([group('2026-12-04T13:10:00Z', pending)], NOW)).toBe(false)
    expect(econHot([group('2026-12-04T13:30:00Z', pending, { importance: 1 })], NOW)).toBe(false)
    expect(econHot([group('2026-12-04T13:30:00Z', pending, { status: 'cancelled' })], NOW)).toBe(false)
    expect(econHot([group('2026-12-04T13:30:00Z', [{ measure: 'speech' }])], NOW)).toBe(false)
    expect(econHot(null, NOW)).toBe(false)
  })
})
