// 手动策略（2026-12-21，样稿 03 页面样稿/assets/mstrat.js）：全站共用一份——策略页、图表下单、交易页的持仓 / 历史 / 报告都读它。
// 只是标签：贴在单子上，报告按它分开算成绩。标签按 (MT5 账号, 仓位编号) 存在后端；下单那一刻没有单号，按 clientOrderId 记，后端补。
//
// Manual strategies, shared app-wide (strategies page, chart ticket, trade page positions / history / report).
// Labels only. Tags live on the backend keyed by (MT5 login, position ticket); at order time there is no ticket
// yet, so the order is tagged by clientOrderId and the backend fills the ticket in.
import { useEffect, useSyncExternalStore } from 'react'
import { ApiHttpError, getToken, manualStrategyApi } from '../api/client'
import type { ManualStrategy, ManualStrategyList } from '../api/types'

export const MS_COLORS = ['#e4be6a', '#62b6ff', '#4fd6dc', '#ff9f55', '#ff86c0', '#a3abc0']
export const MS_NAME_MAX = 16
export const MS_RULES_MAX = 300

export interface MsState {
  loaded: boolean
  items: ManualStrategy[]
  tags: Map<string, string>
  /** 跟信号 / 自动策略下的单（login:ticket）/ signal & automated-strategy trades */
  auto: Set<string>
  limit: number
  /** 后端还没有这个功能（列表接口 404 / 405）：前端把手动策略的入口全部藏起来。
   *  上线时后端比前端晚几分钟到（Vercel 先发好、后端还在跑测试部署），这段时间不该露出一个点了就报错的功能。
   *  The backend doesn't have this yet (the list endpoint is 404 / 405): hide every manual-strategy entry point.
   *  On release the backend can land minutes after the frontend; don't show a feature that would only error. */
  off: boolean
}

const EMPTY: MsState = { loaded: false, items: [], tags: new Map(), auto: new Set(), limit: 2, off: false }
let st: MsState = EMPTY
// 这份数据属于哪个登录（token）。换了人 / 登出后读到的一律是空的，再重新拉——不会把上一个人的策略给下一个人看。
// Which session (token) this data belongs to; after a sign-out or account switch reads come back empty until refetched.
let owner: string | null = null
const mine = () => owner === getToken()
const subs = new Set<() => void>()
const emit = (next: Partial<MsState>) => { st = { ...st, ...next }; subs.forEach((f) => f()) }
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f) } }
let inflight: Promise<void> | null = null

export const msKey = (login: string | null | undefined, ticket: number | null | undefined) => `${login ?? ''}:${ticket ?? ''}`

function apply(r: ManualStrategyList) {
  emit({
    loaded: true, items: r.items, limit: r.limit, off: false,
    tags: new Map(r.tags.map((t) => [msKey(t.login, t.ticket), t.strategyId])),
    auto: new Set((r.auto ?? []).map((a) => msKey(a.login, a.ticket))),
  })
}

export function loadManualStrategies(force = false): Promise<void> {
  if (!mine()) { st = EMPTY; owner = getToken(); inflight = null }
  if (inflight) return inflight
  if (st.loaded && !force) return Promise.resolve()
  if (!owner) return Promise.resolve()
  const who = owner
  inflight = manualStrategyApi.list().then(
    (r) => { if (owner === who) apply(r) },
    (e) => {
      if (owner !== who) return
      const off = e instanceof ApiHttpError && (e.status === 404 || e.status === 405)
      if (off) emit({ loaded: true, off: true, items: [], tags: new Map(), auto: new Set() })
      else if (!st.loaded) emit({ loaded: true })
    },
  ).finally(() => { inflight = null })
  return inflight
}

/** 退出登录 / 换账号时清掉 / clear on sign-out or account switch */
export function resetManualStrategies() { owner = null; emit(EMPTY) }

export function useManualStrategies(): MsState {
  const s = useSyncExternalStore(subscribe, () => (mine() ? st : EMPTY), () => EMPTY)
  useEffect(() => { void loadManualStrategies() })
  return s
}

export const msGet = (id: string | null | undefined) => (id && mine() ? st.items.find((s) => s.id === id) ?? null : null)
export const msActive = (s: MsState = st) => s.items.filter((x) => !x.archived)

/** 一笔单贴的是哪个策略（策略已删就当没贴）/ the strategy tagged on a trade, if it still exists */
export function msTagOf(s: MsState, login: string | null | undefined, ticket: number | null | undefined): ManualStrategy | null {
  if (!login || !ticket) return null
  const id = s.tags.get(msKey(login, ticket))
  return id ? s.items.find((x) => x.id === id) ?? null : null
}

/** 「手动单」= 不是跟信号、也不是自动策略下的单（图表下的、直接在 MT5 里下的都算）。来源由后端按订单记录给，
 *  平仓记录的备注是平仓那一笔的（止损触发会写成 [sl …]），分不出来源。跟信号 / 自动策略的单也能贴，只是不算「没贴」。
 *  A manual trade is anything not from a signal or an automated strategy (chart and MT5-direct trades alike). The
 *  backend says which from its order records: a closed trade's comment belongs to the closing deal. */
export const msIsManual = (s: MsState, login: string | null | undefined, ticket: number | null | undefined) =>
  !!login && !!ticket && !s.auto.has(msKey(login, ticket))

// ───────── 改动：先改本地，再发请求，失败就重新拉一次 / optimistic, then refetch on failure ─────────

export async function msCreate(p: { name: string; color: string; rules?: string | null }) {
  const s = await manualStrategyApi.create(p)
  emit({ items: [...st.items, s] })
  return s
}

export async function msUpdate(id: string, p: { name?: string; color?: string; rules?: string; archived?: boolean }) {
  const s = await manualStrategyApi.update(id, p)
  emit({ items: st.items.map((x) => (x.id === id ? s : x)) })
  return s
}

export async function msRemove(id: string) {
  await manualStrategyApi.remove(id)
  const tags = new Map([...st.tags].filter(([, v]) => v !== id))
  emit({ items: st.items.filter((x) => x.id !== id), tags })
}

export async function msSetTag(login: string, ticket: number, strategyId: string | null) {
  const k = msKey(login, ticket), prev = st.tags.get(k)
  const tags = new Map(st.tags)
  if (strategyId) tags.set(k, strategyId); else tags.delete(k)
  emit({ tags })
  try { await manualStrategyApi.tag(login, ticket, strategyId) } catch (e) {
    const back = new Map(st.tags); if (prev) back.set(k, prev); else back.delete(k); emit({ tags: back })
    throw e
  }
}

/** 刚下的单：按 clientOrderId 记下；单号要等成交回来，过几秒再拉两次 / tag a just-placed order, then refetch twice */
export async function msTagOrder(clientOrderId: string, strategyId: string) {
  await manualStrategyApi.tagOrder(clientOrderId, strategyId)
  void loadManualStrategies(true)
  setTimeout(() => { void loadManualStrategies(true) }, 4000)
  setTimeout(() => { void loadManualStrategies(true) }, 15000)
}

// ───────── 每个品种记住上次选的策略（本机）/ last strategy per symbol, on this device ─────────

// prismx 开头：登出时 clearUserScopedStorage 会一起清掉 / prismx-prefixed so sign-out clears it
const LAST_KEY = 'prismx.msLast'
const readLast = (): Record<string, string> => { try { return JSON.parse(localStorage.getItem(LAST_KEY) || '{}') } catch { return {} } }
export function msLastFor(symbol: string): string {
  const v = readLast()[symbol]
  const s = v ? msGet(v) : null
  return s && !s.archived ? s.id : ''
}
export function msRemember(symbol: string, id: string) {
  try { const m = readLast(); if (id) m[symbol] = id; else delete m[symbol]; localStorage.setItem(LAST_KEY, JSON.stringify(m)) } catch { /* 隐身模式存不了就不记 / private mode: skip */ }
}

// ───────── 成绩 / performance ─────────

export interface MsTrade { net: number; r: number | null; closeMs: number; holdMs: number; symbol: string; session?: string }
export interface MsPerf {
  n: number; w: number; net: number; rate: number; avgR: number | null; payoff: number | null
  dd: number; curve: number[]; noSl: number; hold: number; aw: number; al: number
}

export function msPerf(list: MsTrade[]): MsPerf {
  let w = 0, net = 0, gw = 0, gl = 0, rs = 0, rn = 0, noSl = 0, hold = 0, cum = 0, peak = 0, dd = 0, cr = 0
  const curve: number[] = []
  for (const x of [...list].sort((a, b) => a.closeMs - b.closeMs)) {
    net += x.net
    if (x.net > 0) { w++; gw += x.net } else gl -= x.net
    if (x.r == null) noSl++; else { rs += x.r; rn++; cr += x.r }
    cum += x.net; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum)
    curve.push(cr); hold += x.holdMs
  }
  const n = list.length, aw = w ? gw / w : 0, al = n - w ? gl / (n - w) : 0
  return { n, w, net, rate: n ? w / n : 0, avgR: rn ? rs / rn : null, payoff: al ? aw / al : null, dd, curve, noSl, hold: n ? hold / n : 0, aw, al }
}

/** 少于这么多笔不比胜率 / below this many trades, win rate isn't shown */
export const MS_MIN_SAMPLE = 10
