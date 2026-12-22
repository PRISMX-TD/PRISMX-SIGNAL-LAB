// 报价的外部 store 和写入规则，从 live.tsx 拆出来单独可测。写入是同步的：set 返回时 get() 就是最新价，
// 不必等 React 提交，下单时读到的价因此不会比收到的慢。
// The external quote store and its write rules, split out of live.tsx so they can be unit-tested. Writes are
// synchronous: once set returns, get() is the newest price without waiting for a React commit.
import { keepIfEqual } from './keepIfEqual'

export interface SnapshotStore<T> {
  get: () => T
  set: (v: T) => void
  subscribe: (cb: () => void) => () => void
}

export function createSnapshotStore<T>(initial: T): SnapshotStore<T> {
  let value = initial
  const subs = new Set<() => void>()
  return {
    get: () => value,
    set: (v) => {
      if (v === value) return
      value = v
      subs.forEach((fn) => fn())
    },
    subscribe: (cb) => {
      subs.add(cb)
      return () => { subs.delete(cb) }
    },
  }
}

type BySymbol<Q> = Record<string, Q>

/** 推送：后到的盖住先到的，没推到的品种保持同一个引用 / a push: later wins, untouched symbols keep their reference */
export function pushQuotes<Q extends { symbol: string }>(store: SnapshotStore<BySymbol<Q>>, list: Q[]): void {
  if (!list.length) return
  const next = { ...store.get() }
  for (const q of list) next[q.symbol] = q
  store.set(next)
}

/** 首屏快照：只补还没有的品种，绝不盖住推送来的价 / first-screen snapshot: fills gaps, never overwrites a pushed price */
export function fillQuotes<Q extends { symbol: string }>(store: SnapshotStore<BySymbol<Q>>, list: Q[]): void {
  const prev = store.get()
  store.set(keepIfEqual(prev, { ...Object.fromEntries(list.map((q) => [q.symbol, q])), ...prev }))
}

/** 整份刷新：以快照为准，但请求发出后推来的价更新，保留推送的 / full refresh: the snapshot wins, except for prices pushed after the request left */
export function refreshQuotes<Q extends { symbol: string }>(store: SnapshotStore<BySymbol<Q>>, before: BySymbol<Q>, list: Q[]): void {
  const now = store.get()
  const next: BySymbol<Q> = Object.fromEntries(list.map((q) => [q.symbol, q]))
  for (const s of Object.keys(now)) if (now[s] !== before[s]) next[s] = now[s]
  store.set(keepIfEqual(now, next))
}
