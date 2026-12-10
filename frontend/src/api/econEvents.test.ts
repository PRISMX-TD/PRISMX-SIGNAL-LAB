import { describe, expect, it } from 'vitest'
import { notifyEconUpdate, subscribeEconUpdate } from './econEvents'

describe('econEvents（WS ECON_UPDATE 转给日历视图 / relays ECON_UPDATE to calendar views）', () => {
  it('订阅者收到通知，退订后不再收到，单个出错不影响其它 / delivers, unsubscribes, isolates errors', () => {
    const got: string[] = []
    const offA = subscribeEconUpdate(() => got.push('a'))
    const offBad = subscribeEconUpdate(() => {
      throw new Error('boom')
    })
    const offB = subscribeEconUpdate(() => got.push('b'))
    notifyEconUpdate()
    expect(got).toEqual(['a', 'b'])
    offA()
    offBad()
    notifyEconUpdate()
    expect(got).toEqual(['a', 'b', 'b'])
    offB()
  })
})
