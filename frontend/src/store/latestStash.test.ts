import { describe, expect, it } from 'vitest'
import { createLatestStash } from './latestStash'

const make = () => createLatestStash<{ login?: string; symbol: string; bid: number }>((q) => `${q.login ?? ''}|${q.symbol}`)

describe('createLatestStash', () => {
  it('每个品种只留最新一条，别的品种不受影响 / keeps the latest per symbol', () => {
    const s = make()
    s.put([{ symbol: 'XAUUSD', bid: 1 }, { symbol: 'EURUSD', bid: 5 }])
    s.put([{ symbol: 'XAUUSD', bid: 2 }])
    expect(s.take()).toEqual([{ symbol: 'XAUUSD', bid: 2 }, { symbol: 'EURUSD', bid: 5 }])
  })

  it('不同账户的同一品种分开存 / same symbol on two accounts stays separate', () => {
    const s = make()
    s.put([{ login: '1', symbol: 'XAUUSD', bid: 1 }, { login: '2', symbol: 'XAUUSD', bid: 2 }])
    expect(s.take()).toHaveLength(2)
  })

  it('取走后清空，旧价不会再盖回来 / empties on take so an old price cannot come back', () => {
    const s = make()
    s.put([{ symbol: 'XAUUSD', bid: 1 }])
    s.take()
    expect(s.take()).toEqual([])
  })
})
