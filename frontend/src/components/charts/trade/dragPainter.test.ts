import { describe, expect, it } from 'vitest'
import { createDragPainter } from './dragPainter'

function setup() {
  const painted: number[] = []
  const frames = new Map<number, () => void>()
  let id = 0
  const p = createDragPainter((v) => { painted.push(v) }, (cb) => { frames.set(++id, cb); return id }, (i) => { frames.delete(i) })
  const frame = () => { const f = [...frames.values()]; frames.clear(); f.forEach((cb) => cb()) }
  return { p, painted, frame, frames }
}

describe('drag painter', () => {
  it('the price is updated on every event, the paint once per frame', () => {
    const { p, painted, frame } = setup()
    const drag = { price: 1 }
    p.move(drag, 1.1)
    expect(painted).toEqual([1.1]) // 第一下当场画 / the first move paints at once
    for (const v of [1.2, 1.3, 1.4]) { p.move(drag, v); expect(drag.price).toBe(v) }
    expect(painted).toEqual([1.1])
    frame()
    expect(painted).toEqual([1.1, 1.4])
    frame()
    expect(painted).toEqual([1.1, 1.4])
  })

  it('one event per frame paints in the event itself, never a frame late', () => {
    const { p, painted, frame } = setup()
    const drag = { price: 0 }
    for (let i = 1; i <= 5; i++) {
      p.move(drag, i)
      expect(painted).toHaveLength(i)
      frame()
      expect(painted).toHaveLength(i)
    }
  })

  it('release before the frame: the submitted value is the last pointer position', () => {
    const { p, painted, frame, frames } = setup()
    const drag = { price: 2000 }
    p.move(drag, 2001)
    p.move(drag, 2002.5)
    p.move(drag, 1998.37)
    p.end()
    expect(drag.price).toBe(1998.37)
    expect(painted[painted.length - 1]).toBe(1998.37)
    expect(frames.size).toBe(0)
    const n = painted.length
    frame()
    expect(painted).toHaveLength(n) // 没有迟到的一帧 / no late frame
  })

  it('any interleaving of events and frames ends on the last pointer price', () => {
    let x = 11
    const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648)
    for (let k = 0; k < 300; k++) {
      const { p, painted, frame } = setup()
      const drag = { price: 0 }
      let last = 0
      const n = 1 + Math.floor(rnd() * 30)
      for (let i = 0; i < n; i++) {
        last = 1000 + rnd() * 100
        p.move(drag, last)
        if (rnd() < 0.3) frame()
      }
      p.end()
      expect(drag.price).toBe(last)
      expect(painted[painted.length - 1]).toBe(last)
    }
  })

  it('dropped (hidden / unmounted): nothing paints later, and the next drag starts fresh', () => {
    const { p, painted, frame } = setup()
    const drag = { price: 0 }
    p.move(drag, 1)
    p.move(drag, 2)
    p.drop()
    frame()
    expect(painted).toEqual([1])
    p.move(drag, 3)
    expect(painted).toEqual([1, 3])
  })
})
