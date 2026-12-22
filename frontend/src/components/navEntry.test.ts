import { describe, expect, it } from 'vitest'
import { isSameEntry } from './navEntry'

const at = (pathname: string, key: string, search = '') => ({ pathname, search, hash: '', key })

describe('isSameEntry', () => {
  it('skips the pop made by closing a popup', () => {
    expect(isSameEntry('POP', at('/app', 'k1'), at('/app', 'k1'))).toBe(true)
  })
  it('never skips real navigations', () => {
    expect(isSameEntry('PUSH', at('/app', 'k1'), at('/app', 'k1'))).toBe(false)
    expect(isSameEntry('REPLACE', at('/app', 'k1'), at('/app', 'k1'))).toBe(false)
    expect(isSameEntry('POP', at('/app', 'k0'), at('/app', 'k1'))).toBe(false)
    expect(isSameEntry('POP', at('/orders', 'default'), at('/app', 'default'))).toBe(false)
    expect(isSameEntry('POP', at('/app', 'k1', '?a=1'), at('/app', 'k1'))).toBe(false)
  })
})
