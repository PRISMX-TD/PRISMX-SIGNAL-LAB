// 闸门的判据：带闸门一路跑下来，任何时刻留在图上的结果都必须和「每次都重算」一模一样。
// The criterion: at every step the result kept behind the gate must equal recomputing every time.
import { describe, expect, it } from 'vitest'
import type { Candle } from '../../../api/types'
import { computeAll, type InstResult } from './compute'
import { RecomputeGate } from './recomputeGate'
import { IND_IDS, defOf, defaultInputs } from './registry'
import type { IndInstance } from './types'

function makeBars(n: number): Candle[] {
  let x = 7
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648)
  const out: Candle[] = []
  let c = 2600
  for (let i = 0; i < n; i++) {
    const o = c
    c = o + (rnd() - 0.48) * 6
    out.push({ t: 1_760_000_400 + i * 900, o, h: Math.max(o, c) + rnd() * 3, l: Math.min(o, c) - rnd() * 3, c, v: 10 + Math.floor(rnd() * 500) })
  }
  return out
}
const inst = (type: string): IndInstance => ({ uid: type, type, inputs: defaultInputs(defOf(type)!), styles: {}, pane: 'main' })
const plain = (m: Map<string, InstResult>) => [...m].map(([k, r]) => [k, r.out, r.offsets, r.extras])

function harness(ids: string[]) {
  const gate = new RecomputeGate()
  const state = { bars: makeBars(400), list: ids.map(inst), digits: 2, symbol: 'XAUUSD', runs: 0 }
  let kept = new Map<string, InstResult>()
  const calc = (onExternal: () => void) => computeAll({
    list: state.list, bars: state.bars, interval: '15', digits: state.digits, priceBased: false, symbol: state.symbol,
    other: () => { onExternal(); return null }, intrabar: () => { onExternal(); return null },
  })
  // 与引擎里同样的顺序 / the same order as the engine
  const recompute = () => {
    const refs = [state.symbol, state.digits, ...state.list]
    if (gate.same(state.bars, refs)) return
    let external = false
    kept = calc(() => { external = true })
    gate.done(state.bars, refs, external)
    state.runs++
  }
  const check = () => { recompute(); expect(plain(kept)).toEqual(plain(calc(() => {}))) }
  return { state, recompute, check, gate }
}

// 不看图外 K 线的指标 / indicators that never look outside the chart's bars
const pureIds = IND_IDS.filter((id) => {
  let ext = false
  computeAll({ list: [inst(id)], bars: makeBars(400), interval: '15', digits: 2, priceBased: false, symbol: 'XAUUSD', other: () => { ext = true; return null }, intrabar: () => { ext = true; return null } })
  return !ext
})

describe('recompute gate', () => {
  it('covers most indicators', () => { expect(pureIds.length).toBeGreaterThan(20) })

  it('runs once while nothing changes', () => {
    const { state, recompute, check } = harness(pureIds)
    check()
    // 轮询换来的是数值相同的新对象 / a poll brings new objects with equal values
    state.bars[state.bars.length - 1] = { ...state.bars[state.bars.length - 1] }
    recompute()
    state.bars = state.bars.map((b) => ({ ...b }))
    recompute()
    expect(state.runs).toBe(1)
  })

  it('same numbers as recomputing every time, through every kind of change', () => {
    const { state, check } = harness(pureIds)
    check()
    const at = (i: number) => (i < 0 ? state.bars.length + i : i)
    const edit = (i: number, p: Partial<Candle>) => { state.bars[at(i)] = { ...state.bars[at(i)], ...p } }
    const last = () => state.bars[state.bars.length - 1]
    const steps: (() => void)[] = [
      () => edit(-1, { c: last().c + 0.01 }),                       // 一跳 / one tick
      () => edit(-1, { h: last().h + 5 }),
      () => edit(-1, { l: last().l - 5 }),
      () => edit(-1, { v: last().v + 1 }),
      () => edit(-1, { o: last().o + 0.5 }),
      () => { last().c += 0.02 },                                    // 原地改 / in place
      () => state.bars.push({ ...last(), t: last().t + 900 }),       // 新 K 线 / a new bar
      () => { state.bars.push({ ...last(), t: last().t + 900 }); state.bars.shift() }, // 满了，根数不变 / full: same count
      () => edit(-3, { c: state.bars[at(-3)].c + 1 }),               // 服务器改正 / server correction
      () => edit(0, { c: state.bars[0].c + 1 }),
      () => { state.bars = [{ ...state.bars[0], t: state.bars[0].t - 900 }, ...state.bars] }, // 往左翻页 / older page
      () => { state.bars.splice(200, 1) },
      () => { state.list = state.list.map((i) => ({ ...i, inputs: { ...i.inputs, ...(typeof i.inputs.len === 'number' ? { len: i.inputs.len + 3 } : {}) } })) },
      () => { state.digits = 3 },
      () => { state.list = state.list.slice(1) },
      () => { state.symbol = 'EURUSD' },
    ]
    for (const s of steps) {
      const before = state.runs
      s()
      check()
      expect(state.runs).toBe(before + 1)
    }
  })

  it('never skips after a run that used bars from outside the chart', () => {
    const ext = IND_IDS.filter((id) => !pureIds.includes(id))
    expect(ext.length).toBeGreaterThan(0)
    const { state, recompute } = harness([ext[0]])
    recompute(); recompute(); recompute()
    expect(state.runs).toBe(3)
  })

  it('reset forces the next run', () => {
    const { state, recompute, gate } = harness(['ema'].filter((id) => defOf(id)))
    recompute(); gate.reset(); recompute()
    expect(state.runs).toBe(2)
  })
})
