// 比赛时钟 / 状态标签的纯函数（从 CompetitionsPage 抽出，公开页与站内页共用）。
// Pure competition clock / status-tag helpers shared by the public and in-app pages.
import { describe, expect, it } from 'vitest'
import type { TFunction } from 'i18next'
import { countdownOf, statusTagKey, type CompTiming } from './compClock'

const t = ((k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k)) as unknown as TFunction
const NOW = Date.parse('2026-10-10T00:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()
const MIN = 60_000

function comp(over: Partial<CompTiming> = {}): CompTiming {
  return {
    status: 'upcoming',
    enrollment: 'signup',
    startsAt: iso(NOW + 2 * 1440 * MIN + 3 * 60 * MIN + 4 * MIN + 30_000),
    endsAt: iso(NOW + 10 * 1440 * MIN),
    regOpensAt: iso(NOW - 1440 * MIN),
    regClosesAt: iso(NOW + 1440 * MIN),
    ...over,
  }
}

describe('statusTagKey', () => {
  it('narrows upcoming + open signup window to regOpen', () => {
    expect(statusTagKey(comp(), NOW)).toBe('regOpen')
  })
  it('keeps upcoming when the window is not open yet', () => {
    expect(statusTagKey(comp({ regOpensAt: iso(NOW + MIN) }), NOW)).toBe('upcoming')
  })
  it('maps ended to finished and copies the rest', () => {
    expect(statusTagKey(comp({ status: 'ended' }), NOW)).toBe('finished')
    expect(statusTagKey(comp({ status: 'running' }), NOW)).toBe('running')
    expect(statusTagKey(comp({ status: 'settled' }), NOW)).toBe('settled')
  })
})

describe('countdownOf', () => {
  it('formats via fmtCountdown with the right label', () => {
    expect(countdownOf(comp(), NOW, t)).toEqual({ label: 'competition.cd.toStart', value: 'competition.cd.dh:{"d":2,"h":3}' })
    expect(countdownOf(comp({ status: 'ended' }), NOW, t)).toBeNull()
  })
})
