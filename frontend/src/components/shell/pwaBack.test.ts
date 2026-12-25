import { describe, expect, it } from 'vitest'
import { backMove } from './pwaBack'

describe('back onto the launch entries', () => {
  it('returns to the page the app was opened on', () => {
    for (const p of ['/support-desk/tickets', '/charts', '/admin/users', '/competitions/abc']) expect(backMove({ __pwaGuard: true }, p)).toBe('stay')
  })
  it('keeps the guard at home and on pre-login pages', () => {
    for (const p of ['/app', '/', '/login', '/reset-password']) expect(backMove({ __pwaGuard: true }, p)).toBe('home-guarded')
  })
  it('one more back goes home, then the app can exit', () => {
    expect(backMove({ __pwaRoot: true }, '/charts')).toBe('home')
    expect(backMove({ __pwaRoot: true }, '/app')).toBe('stay')
  })
  it('ignores ordinary entries', () => {
    expect(backMove({}, '/charts')).toBe('stay')
    expect(backMove(null, '/charts')).toBe('stay')
  })
})
