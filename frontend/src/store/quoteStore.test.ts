import { describe, expect, it, vi } from 'vitest'
import { createLatestStash } from './latestStash'
import { createSnapshotStore, fillQuotes, pushQuotes, refreshQuotes } from './quoteStore'

type Q = { symbol: string; bid: number }
const make = () => createSnapshotStore<Record<string, Q>>({})

describe('quoteStore', () => {
  it('写完立刻读到最新价 / the newest price is readable as soon as the write returns', () => {
    const s = make()
    const seen: number[] = []
    s.subscribe(() => seen.push(s.get().XAUUSD.bid))
    pushQuotes(s, [{ symbol: 'XAUUSD', bid: 1 }])
    expect(s.get().XAUUSD.bid).toBe(1)
    pushQuotes(s, [{ symbol: 'XAUUSD', bid: 2 }, { symbol: 'XAUUSD', bid: 3 }])
    expect(s.get().XAUUSD.bid).toBe(3)
    expect(seen).toEqual([1, 3])
  })

  it('没推到的品种保持同一个引用 / untouched symbols keep their reference', () => {
    const s = make()
    pushQuotes(s, [{ symbol: 'XAUUSD', bid: 1 }, { symbol: 'EURUSD', bid: 5 }])
    const eur = s.get().EURUSD
    pushQuotes(s, [{ symbol: 'XAUUSD', bid: 2 }])
    expect(s.get().EURUSD).toBe(eur)
  })

  it('晚到的首屏快照只补缺，不盖推送价 / a late snapshot fills gaps but never overwrites a push', () => {
    const s = make()
    pushQuotes(s, [{ symbol: 'XAUUSD', bid: 9 }])
    fillQuotes(s, [{ symbol: 'XAUUSD', bid: 1 }, { symbol: 'EURUSD', bid: 5 }])
    expect(s.get()).toEqual({ XAUUSD: { symbol: 'XAUUSD', bid: 9 }, EURUSD: { symbol: 'EURUSD', bid: 5 } })
    const cb = vi.fn()
    s.subscribe(cb)
    fillQuotes(s, [{ symbol: 'EURUSD', bid: 4 }])
    expect(cb).not.toHaveBeenCalled()
  })

  it('回前台：先补后台存的，再盖上新到的 / on return: stash first, then the newer frame on top', () => {
    const s = make()
    const stash = createLatestStash<Q>((q) => q.symbol)
    pushQuotes(s, [{ symbol: 'XAUUSD', bid: 1 }, { symbol: 'EURUSD', bid: 5 }])
    stash.put([{ symbol: 'XAUUSD', bid: 2 }, { symbol: 'EURUSD', bid: 6 }])
    pushQuotes(s, [...stash.take(), { symbol: 'XAUUSD', bid: 3 }])
    expect(s.get().XAUUSD.bid).toBe(3)
    expect(s.get().EURUSD.bid).toBe(6)
    pushQuotes(s, stash.take())
    expect(s.get().XAUUSD.bid).toBe(3)
  })

  it('整份刷新：请求途中推来的价不被盖，其余照快照 / a full refresh keeps prices pushed while it was in flight', () => {
    const s = make()
    pushQuotes(s, [{ symbol: 'XAUUSD', bid: 1 }, { symbol: 'EURUSD', bid: 5 }, { symbol: 'GONE', bid: 7 }])
    const before = s.get()
    pushQuotes(s, [{ symbol: 'XAUUSD', bid: 2 }, { symbol: 'NEW', bid: 8 }])
    refreshQuotes(s, before, [{ symbol: 'XAUUSD', bid: 1 }, { symbol: 'EURUSD', bid: 6 }])
    expect(Object.values(s.get()).map((q) => [q.symbol, q.bid]).sort()).toEqual([['EURUSD', 6], ['NEW', 8], ['XAUUSD', 2]])
  })
})
