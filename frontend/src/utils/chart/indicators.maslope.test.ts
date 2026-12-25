import { describe, expect, it } from 'vitest'
import { maSlope } from './indicators'

describe('maSlope', () => {
  it('gives each point the direction of the segment that starts there', () => {
    expect(maSlope([1, 2, 3, 4, 3, 2, 1])).toEqual([1, 1, 1, -1, -1, -1, -1])
  })
  it('counts flat as up and leaves the warm-up empty', () => {
    expect(maSlope([null, null, 5, 5, 4])).toEqual([null, null, 1, -1, -1])
    expect(maSlope([null, 5])).toEqual([null, null])
    expect(maSlope([])).toEqual([])
  })
})
