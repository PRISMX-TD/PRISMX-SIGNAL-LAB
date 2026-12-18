// 2.0 图表页的数字写法：价格带千分位（4,386.42），和样稿、仪表盘一致。
// Number formats for the 2.0 chart page: prices carry thousands separators, as in the sample.
import { EMPTY } from '../../../utils/format'

export function fmtPx(v: number | null | undefined, digits: number): string {
  if (v == null || !Number.isFinite(v)) return EMPTY
  return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

/** 带符号：+18.32 / −0.40 / signed, with a real minus sign */
export function fmtSigned(v: number | null | undefined, digits: number): string {
  if (v == null || !Number.isFinite(v)) return EMPTY
  const s = fmtPx(Math.abs(v), digits)
  if (Number(Math.abs(v).toFixed(digits)) === 0) return s
  return `${v >= 0 ? '+' : '−'}${s}`
}

/** 金额：−$141.00 / +$294.00；非美元账户写成 −141.00 EUR / money with the account currency */
export function fmtCash(v: number | null | undefined, ccy: string, signed = false): string {
  if (v == null || !Number.isFinite(v)) return EMPTY
  const a = fmtPx(Math.abs(v), 2)
  const sign = signed ? (v >= 0 ? '+' : '−') : v < 0 ? '−' : ''
  return !ccy || ccy === 'USD' ? `${sign}$${a}` : `${sign}${a} ${ccy}`
}
