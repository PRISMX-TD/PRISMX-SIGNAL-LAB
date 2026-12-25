import { describe, expect, it } from 'vitest'
import type { User } from '../api/types'
import { meFields, type UserMe } from './meFields'

const prev = { id: 'u1', email: 'a@example.com', role: 'support', plan: 'FREE', phone: '1' } as User
const me = {
  id: 'u1', email: 'a@example.com', plan: 'PRO', planIsTrial: false, planExpiresAt: null,
  gamificationVisible: true, leaderboardVisible: true, competitionsVisible: true,
  luckyWheelVisible: true, luckyTickets: 3, personaVisible: true, fundamentalsVisible: true,
  gamificationLevel: 7, gamificationTitle: 'x', needsNickname: false, isAgent: true, emailVerified: true,
} as unknown as UserMe

describe('meFields', () => {
  it('brings back every entry switch and badge field', () => {
    // 少一个，对应的入口刷新后就不见了 / drop one and its entry vanishes after a refresh
    expect(Object.keys(meFields(me, prev)).sort()).toEqual([
      'competitionsVisible', 'emailVerified', 'fundamentalsVisible', 'gamificationLevel', 'gamificationTitle',
      'gamificationVisible', 'isAgent', 'leaderboardVisible', 'luckyTickets', 'luckyWheelVisible', 'needsNickname',
      'pendingCompetition', 'personaVisible', 'plan', 'planExpiresAt', 'planIsTrial', 'role',
    ])
    expect(meFields(me, prev)).toMatchObject({ plan: 'PRO', luckyWheelVisible: true, luckyTickets: 3, isAgent: true })
  })

  it('keeps the known role and nulls the pending competition when an older backend omits them', () => {
    expect(meFields(me, prev)).toMatchObject({ role: 'support', pendingCompetition: null })
  })
})
