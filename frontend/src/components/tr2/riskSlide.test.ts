import { describe, expect, it } from 'vitest'
import { parseTyped } from './riskInput'

describe('智能风控滑杆的输入 / typed risk values', () => {
  it('按 R 取一位小数 / rounds R to one decimal', () => {
    expect(parseTyped('1.25', [0.1, 10], 1)).toBe(1.3)
    expect(parseTyped('2', [0.1, 10], 1)).toBe(2)
  })
  it('卡在后端允许的范围里 / clamps to the server range', () => {
    expect(parseTyped('0', [0.1, 10], 1)).toBe(0.1)
    expect(parseTyped('25', [0.1, 10], 1)).toBe(10)
    expect(parseTyped('5', [10, 90], 0)).toBe(10)
    expect(parseTyped('95', [10, 90], 0)).toBe(90)
  })
  it('接受逗号小数点，读不出数字时不改 / accepts a comma, ignores junk', () => {
    expect(parseTyped('1,5', [0.1, 10], 1)).toBe(1.5)
    expect(parseTyped('', [0.1, 10], 1)).toBeNull()
    expect(parseTyped('.', [0.1, 10], 1)).toBeNull()
  })
  it('百分比取整 / percent rounds to whole numbers', () => {
    expect(parseTyped('33.6', [10, 90], 0)).toBe(34)
  })
})
