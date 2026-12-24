import { describe, expect, it } from 'vitest'
import type { LuckyDraw, LuckyState } from './luckyTypes'
import { localizeDraw, localizeState, zhUi } from './luckyText'

const state: LuckyState = {
  rounds: [{
    round: { id: 'r', name: '圣诞期', nameEn: 'Christmas', startsAt: '', endsAt: '', phase: 'active' },
    prizes: [
      { id: 'a', name: '周边 T 恤', nameEn: 'T-shirt', description: '限量', descriptionEn: ' Limited ', imageUrl: null, color: null, kind: 'custom', proDays: null },
      { id: 'b', name: '谢谢参与', nameEn: null, description: null, imageUrl: null, color: null, kind: 'none', proDays: null },
    ],
    tickets: { unused: 0, batches: [] },
  }],
}

describe('luckyText', () => {
  it('zhUi', () => {
    expect(zhUi('zh')).toBe(true)
    expect(zhUi('zh-TW')).toBe(true)
    expect(zhUi('ar')).toBe(false)
  })
  it('中文界面原样 / Chinese UI unchanged', () => {
    expect(localizeState(state, true)).toBe(state)
  })
  it('其他语言换上英文版，没填的保留中文 / English copies elsewhere, Chinese where blank', () => {
    const s = localizeState(state, false).rounds[0]
    expect(s.round.name).toBe('Christmas')
    expect(s.prizes.map((p) => p.name)).toEqual(['T-shirt', '谢谢参与'])
    expect(s.prizes[0].description).toBe('Limited')
    expect(s.prizes[0].id).toBe('a')                 // 其余字段不动 / other fields kept
    expect(state.rounds[0].round.name).toBe('圣诞期')  // 不改原对象 / the input is not mutated
  })
  it('抽奖记录：奖品、提示、期名 / draws: prize, hint and round name', () => {
    const d = {
      id: 'd', createdAt: '', slotIndex: null, fulfillmentStatus: 'pending', claimInfo: null, supportTicketId: null,
      adminNote: null, soldOut: false, roundId: 'r', roundName: '圣诞期', roundNameEn: 'Christmas',
      prize: { id: 'a', name: '周边 T 恤', nameEn: 'T-shirt', description: null, imageUrl: null, color: null, kind: 'custom',
        proDays: null, claimMode: 'form', claimHint: '填尺码', claimHintEn: 'Your size' },
    } as LuckyDraw
    const o = localizeDraw(d, false)
    expect([o.prize.name, o.prize.claimHint, o.roundName]).toEqual(['T-shirt', 'Your size', 'Christmas'])
    const old = localizeDraw({ ...d, roundNameEn: undefined, prize: { ...d.prize, nameEn: undefined, claimHintEn: undefined } }, false)
    expect([old.prize.name, old.prize.claimHint, old.roundName]).toEqual(['周边 T 恤', '填尺码', '圣诞期'])
  })
})
