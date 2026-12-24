// 持仓页签共用的小件：确认计时、点差换算、进出场、折叠 / small helpers shared by the positions tab
import { useState, useEffect, useRef, useLayoutEffect, useCallback } from 'react'
import type { Position, PendingOrder } from '../../../api/types'
import { useGlobalQuotesSelect } from '../../../store/live'

/** 样稿 trade.js armed()：第一下变成「再点一下…」，三秒不点就还原 / sample armed(): the first tap arms, 3 s later it resets */
export function useArm(): [boolean, (v: boolean) => void] {
  const [on, setOn] = useState(false)
  useEffect(() => {
    if (!on) return
    const id = window.setTimeout(() => setOn(false), 3000)
    return () => window.clearTimeout(id)
  }, [on])
  return [on, setOn]
}

export const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')
export type Toast = (msg: string, kind?: 'success' | 'error' | 'info') => void
export type Item = { k: 'pos'; p: Position } | { k: 'ord'; o: PendingOrder }

export const noop = () => {}
export const posKey = (p: Position) => `p:${p.login ?? ''}:${p.ticket ?? p.symbol}`
export const ordKey = (o: PendingOrder) => `o:${o.login ?? ''}:${o.ticket}`
export const dirOf = (side: 'BUY' | 'SELL') => (side === 'BUY' ? 1 : -1)
export const num = (v: number | null | undefined) => (v == null || !Number.isFinite(v) || v === 0 ? null : v)
// 品种报价的小数位：报价里有就用报价的，没有就看开仓价写了几位 / quote digits, else guessed from the entry
export function guessDigits(v: number | null | undefined): number {
  if (v == null) return 2
  const s = String(v)
  const i = s.indexOf('.')
  return i < 0 ? 0 : Math.min(5, s.length - i - 1)
}
export function useDigits(symbol: string, sample: number | null | undefined) {
  // 只订阅小数位，报价每跳一下不必重画这张卡（现价来自持仓本身）/ digits only: the card's price comes from the position, not the quote
  return useGlobalQuotesSelect((qs) => qs[symbol]?.digits) ?? guessDigits(sample)
}

// 这一笔走到某个价位时是多少钱：按现在的浮盈和价差反推每一个价位值多少钱（手数、合约大小、汇率都在里面）。
// 现价贴着开仓价、或者浮盈和价差对不上（隔夜利息之类）时算不出，就不算。
// What this position is worth at a given price, from the money-per-price implied by its current profit and
// distance from entry (lots, contract size and FX already folded in). Unknown while price sits on the entry.
function perUnit(p: Position): number | null {
  const e = p.entryPrice, c = p.currentPrice
  if (e == null || c == null) return null
  const d = (c - e) * dirOf(p.side)
  if (Math.abs(d) < 1e-9) return null
  const k = p.profit / d
  return Number.isFinite(k) && k > 0 ? k : null
}
export function atPrice(p: Position, price: number): number | null {
  const k = perUnit(p)
  return k == null || p.entryPrice == null ? null : (price - p.entryPrice) * dirOf(p.side) * k
}
export function rOf(p: Position): number | null {
  const sl = num(p.stopLoss), e = p.entryPrice, c = p.currentPrice
  if (sl == null || e == null || c == null || sl === e) return null
  return ((c - e) * dirOf(p.side)) / Math.abs(e - sl)
}
export const rTxt = (r: number) => (r > 0.004 ? '+' : r < -0.004 ? '−' : '') + Math.abs(r).toFixed(2) + 'R'

/* ───────── 左：一笔一张卡 ───────── */

// 样稿的卡片进出：新来的一笔从上面落下来（t-in），平掉的那一笔先收起来再消失（gone，0.43 秒）。
// 「减少动效」打开时都不动。/ Sample card motion: a new trade drops in (t-in); a closed one folds away (gone, 0.43s).
const calmNow = () => typeof document !== 'undefined' && document.documentElement.classList.contains('lq-calm')
const OUT_MS = 430

// 第一次渲染时已有的不算新来的；之后第一次出现的记成新来的（记一次，之后不变）
// Rows present on the first render are not new; a key first seen later is new (decided once)
// 页面刚打开时列表常常先是空的、一会儿才到：第一批非空的都不算新来的
// The list is often empty for a moment on load: the first non-empty batch is not new
export function useBorn(keys: string[]): (k: string) => boolean {
  const seen = useRef<Map<string, boolean> | null>(null)
  const prev = useRef<string[]>([])
  const t0 = useRef(Date.now())
  // 和上一帧一个都对不上（换账户）也整批不算新来的 / no overlap with the previous frame (account switch): not new either
  const swapped = prev.current.length > 0 && keys.length > 0 && !keys.some((k) => prev.current.includes(k))
  if ((seen.current == null && (keys.length > 0 || Date.now() - t0.current > 1500)) || swapped) seen.current = new Map(keys.map((k) => [k, false]))
  prev.current = keys
  const m = seen.current
  if (m) {
    const calm = calmNow()
    for (const k of keys) if (!m.has(k)) m.set(k, !calm)
  }
  return (k) => m?.get(k) === true
}

// 刚从列表里消失的那几笔留 0.43 秒，在原来的位置上收起来 / rows that just left stay 0.43s, folding in place
export function useLeaving<T>(list: T[], keyOf: (x: T) => string): { x: T; out: boolean }[] {
  const prev = useRef<T[]>(list)
  const timers = useRef<number[]>([])
  const [ghosts, setGhosts] = useState<{ x: T; i: number; k: string }[]>([])
  useEffect(() => {
    const now = new Set(list.map(keyOf))
    const left = calmNow() ? [] : prev.current.map((x, i) => ({ x, i, k: keyOf(x) })).filter((g) => !now.has(g.k))
    prev.current = list
    setGhosts((gs) => (gs.some((g) => now.has(g.k)) ? gs.filter((g) => !now.has(g.k)) : gs))
    if (!left.length) return
    setGhosts((gs) => [...gs.filter((g) => !left.some((l) => l.k === g.k)), ...left])
    timers.current.push(window.setTimeout(() => setGhosts((gs) => gs.filter((g) => !left.some((l) => l.k === g.k))), OUT_MS))
  // keyOf 是模块级的纯函数 / keyOf is a module-level pure function
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list])
  useEffect(() => () => timers.current.forEach((id) => window.clearTimeout(id)), [])
  if (!ghosts.length) return list.map((x) => ({ x, out: false }))
  const out = list.map((x) => ({ x, out: false }))
  for (const g of [...ghosts].sort((a, b) => a.i - b.i)) out.splice(Math.min(g.i, out.length), 0, { x: g.x, out: true })
  return out
}

// 收起：先把现在的高度写死，下一帧改成 0，交给 CSS 过渡 / fold: pin the current height, then 0, CSS animates
export function useFold(out: boolean) {
  const ref = useRef<HTMLLIElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!out || !el) return
    el.style.height = el.offsetHeight + 'px'
    void el.offsetWidth
    el.style.height = '0px'
  }, [out])
  return ref
}

// 详情最下面的 K 线开 / 收：默认收起，记在本机（样稿 sl-trade-k）/ the detail chart's fold state, folded by default, remembered locally
const K_KEY = 'sl-trade-k'
export function useKOpen(): [boolean, (v: boolean) => void] {
  const [open, setOpen] = useState(() => { try { return localStorage.getItem(K_KEY) === '1' } catch { return false } })
  const set = useCallback((v: boolean) => { setOpen(v); try { localStorage.setItem(K_KEY, v ? '1' : '0') } catch { /* 存不了就算了 */ } }, [])
  return [open, set]
}
