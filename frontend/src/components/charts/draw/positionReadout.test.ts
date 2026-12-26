import { describe, expect, it } from 'vitest'
import { CHIP_H, layoutReadout, type Chip } from './positionReadout'

const view = { w: 800, h: 400 }
const w = { target: 100, entry: 90, stop: 100 }
const apart = (a: Chip | null, b: Chip | null) => !a || !b || Math.abs(a.y - b.y) >= CHIP_H

describe('position readout layout', () => {
  it('sits inside the zones, right-aligned, clear of the handles', () => {
    const r = layoutReadout({ xL: 200, xR: 500, yE: 200, yT: 100, yS: 300 }, w, view)
    expect(r.target!.y).toBeGreaterThan(100)
    expect(r.target!.y + CHIP_H).toBeLessThan(200)
    expect(r.stop!.y).toBeGreaterThan(200)
    expect(r.stop!.y + CHIP_H).toBeLessThan(300)
    expect(r.target!.x + 100).toBeLessThan(500)
    expect(r.entry!.x + 90).toBeLessThanOrEqual(500 - 10)
  })

  it('moves outside when a zone is too thin, and never overlaps the entry chip', () => {
    for (const thin of [0, 4, 12, 20, 34, 36, 60]) {
      for (const up of [1, -1]) {
        const r = layoutReadout({ xL: 200, xR: 500, yE: 200, yT: 200 - thin * up, yS: 200 + thin * up }, w, view)
        if (thin === 0) continue
        expect(r.target, String(thin)).not.toBeNull()
        expect(r.stop, String(thin)).not.toBeNull()
        expect(apart(r.target, r.entry) && apart(r.stop, r.entry) && apart(r.target, r.stop), String(thin)).toBe(true)
      }
    }
  })

  it('stays inside the pane, and shows nothing when the position is off screen', () => {
    const r = layoutReadout({ xL: 700, xR: 1200, yE: 200, yT: -80, yS: 700 }, w, view)
    for (const c of [r.target, r.entry, r.stop]) {
      expect(c!.x).toBeGreaterThanOrEqual(0)
      expect(c!.x + c!.w).toBeLessThanOrEqual(800)
      expect(c!.y).toBeGreaterThanOrEqual(0)
      expect(c!.y + CHIP_H).toBeLessThanOrEqual(400)
    }
    expect(layoutReadout({ xL: 900, xR: 1000, yE: 200, yT: 100, yS: 300 }, w, view)).toEqual({ target: null, entry: null, stop: null })
  })

  it('goes beside a box too narrow for the chips, on whichever side has room', () => {
    const r = layoutReadout({ xL: 300, xR: 340, yE: 200, yT: 100, yS: 300 }, w, view)
    for (const c of [r.target, r.entry, r.stop]) expect(c!.x).toBeGreaterThan(345)
    const l = layoutReadout({ xL: 740, xR: 780, yE: 200, yT: 100, yS: 300 }, w, view)
    for (const c of [l.target, l.entry, l.stop]) expect(c!.x + c!.w).toBeLessThan(735)
  })
})
