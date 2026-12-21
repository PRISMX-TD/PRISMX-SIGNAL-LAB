// 智能风控滑杆旁的输入框：把输入的字解析成值（单独成文件，测试不必加载整个组件）。
// Typed risk values, parsed apart from the component so tests need not load it.
/** 输入框里的字 → 卡在 [lo, hi] 里、按 dp 位小数取整的值；读不出数字返回 null。/ typed text → clamped, rounded value, or null */
export function parseTyped(d: string, hard: [number, number], dp: number): number | null {
  const n = parseFloat(d.replace(',', '.'))
  if (!Number.isFinite(n)) return null
  const q = 10 ** dp
  return Math.round(Math.min(hard[1], Math.max(hard[0], n)) * q) / q
}
