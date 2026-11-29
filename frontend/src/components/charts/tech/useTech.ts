// 技术评级的数据钩子。
//   useTechBars    —— 取某个品种若干周期的 K 线（走指标共用的 otherBars 缓存：首次拉一页，之后 30 秒补最新）。
//   useTechSummary —— 在这些 K 线上算评级摘要；同一份 K 线数组只算一次。
//   useTechNote    —— 按评级状态向后端要 AI 一句话解读；同一种状态本页只请求一次，状态稳定 1.2 秒后才发，
//                     免得档位在边界上来回跳时连发请求。
// Data hooks for the technical rating: bars per interval through the shared otherBars cache (one page,
// then a 30 s latest refresh), the rating summary memoised per bars array, and the AI note fetched once
// per state after the state has been stable for 1.2 s.
import { useEffect, useMemo, useReducer } from 'react'
import { useTranslation } from 'react-i18next'
import type { Candle } from '../../../api/types'
import { chartApi } from '../../../api/client'
import { otherBars, subscribeOtherBars } from '../ind/otherBars'
import { noteSig, summarize, type NoteState, type TechSummary } from './techModel'

const TICK_MS = 30_000

export function useTechBars(symbol: string, intervals: readonly string[], on = true): Record<string, Candle[] | null> {
  const [tick, bump] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    if (!on) return
    const off = subscribeOtherBars(bump)
    const id = window.setInterval(bump, TICK_MS)
    return () => { off(); window.clearInterval(id) }
  }, [on])
  const key = intervals.join(',')
  return useMemo(() => {
    const out: Record<string, Candle[] | null> = {}
    if (on && symbol) for (const iv of key.split(',')) if (iv) out[iv] = otherBars(symbol, iv)
    return out
  // eslint-disable-next-line react-hooks/exhaustive-deps -- tick re-reads the cache
  }, [symbol, key, on, tick])
}

const sumCache = new WeakMap<Candle[], TechSummary | null>()
export function summaryOf(bars: Candle[] | null | undefined): TechSummary | null {
  if (!bars) return null
  if (sumCache.has(bars)) return sumCache.get(bars) ?? null
  const s = summarize(bars)
  sumCache.set(bars, s)
  return s
}

export function useTechSummaries(symbol: string, intervals: readonly string[], on = true): Record<string, TechSummary | null> {
  const bars = useTechBars(symbol, intervals, on)
  return useMemo(() => {
    const out: Record<string, TechSummary | null> = {}
    for (const k of Object.keys(bars)) out[k] = summaryOf(bars[k])
    return out
  }, [bars])
}

// ── AI 一句话解读 / the AI one-liner ──
type Texts = Record<string, string>
const notes = new Map<string, Texts | null>()
const pending = new Map<string, Promise<Texts | null>>()
const NOTE_DELAY_MS = 1200

function loadNote(s: NoteState): Promise<Texts | null> {
  const sig = noteSig(s)
  const hit = pending.get(sig)
  if (hit) return hit
  const p = chartApi.techNote(s)
    .then((r) => { notes.set(sig, r.texts ?? null); return r.texts ?? null })
    .catch(() => null)
    .finally(() => { pending.delete(sig) })
  pending.set(sig, p)
  return p
}

export function useTechNote(state: NoteState | null): string | null {
  const { i18n } = useTranslation()
  const sig = state ? noteSig(state) : ''
  const [, bump] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    if (!state || !sig || notes.has(sig)) return
    let alive = true
    const id = window.setTimeout(() => { void loadNote(state).then(() => { if (alive) bump() }) }, NOTE_DELAY_MS)
    return () => { alive = false; window.clearTimeout(id) }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- sig stands for state
  }, [sig])
  // 只显示当前状态自己的那句；还没到（或没有）就返回 null，由调用方显示规则句子——绝不拿别的状态的话顶上
  // Only this state's own note; null until it lands (or when there is none) so the caller shows the rule
  // sentence — never another state's text
  const texts = notes.get(sig) ?? null
  if (!texts) return null
  const lang = (i18n.language || 'zh').slice(0, 2)
  return texts[lang] ?? texts.en ?? null
}

// 测试用 / for tests
export function resetTechNotes() { notes.clear(); pending.clear() }
