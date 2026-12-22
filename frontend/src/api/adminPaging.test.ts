// 前后端分开上线：新前端遇到旧后端时，工单角标与参赛名单都要照常工作。
// Frontend and backend deploy separately: badges and the participant list must work on an older backend.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiHttpError, adminApi, countTicketsOrList, pageParticipants } from './client'
import type { ParticipantAdminRow, TicketListItem } from './types'

afterEach(() => vi.restoreAllMocks())

const row = (id: string, over: Partial<ParticipantAdminRow> = {}) =>
  ({ id, login: `10${id}`, email: `${id}@t.co`, nickname: null, status: 'ranked', ...over }) as ParticipantAdminRow

describe('countTicketsOrList', () => {
  const filter = { assignee: 'none', status: 'active' }

  it('有计数接口就不拉列表 / uses the count endpoint alone when it exists', async () => {
    vi.spyOn(adminApi, 'ticketCount').mockResolvedValue(73)
    const list = vi.spyOn(adminApi, 'listTickets')
    expect(await countTicketsOrList(filter)).toBe(73)
    expect(list).not.toHaveBeenCalled()
  })

  it('404 时退回数列表 / falls back to the list on 404', async () => {
    vi.spyOn(adminApi, 'ticketCount').mockRejectedValue(new ApiHttpError('x', 404))
    const list = vi.spyOn(adminApi, 'listTickets').mockResolvedValue([{}, {}] as TicketListItem[])
    expect(await countTicketsOrList(filter)).toBe(2)
    expect(list).toHaveBeenCalledWith({ ...filter, limit: 50, offset: 0 })
  })

  it('其他错误照常抛出 / other errors still throw', async () => {
    vi.spyOn(adminApi, 'ticketCount').mockRejectedValue(new ApiHttpError('x', 403))
    const list = vi.spyOn(adminApi, 'listTickets')
    await expect(countTicketsOrList(filter)).rejects.toThrow()
    expect(list).not.toHaveBeenCalled()
  })
})

describe('pageParticipants', () => {
  const rows = [row('1'), row('2', { nickname: 'Rex' }), row('3', { status: 'pending' }), row('4')]

  it('切页并给总数 / slices and reports the total', () => {
    const page = pageParticipants(rows, { limit: 2, offset: 2 })
    expect(page.total).toBe(4)
    expect(page.items.map((r) => r.id)).toEqual(['3', '4'])
  })

  it('搜索与状态 / search and status', () => {
    const ids = (q?: string, status?: 'pending') => pageParticipants(rows, { limit: 9, offset: 0, q, status }).items.map((r) => r.id)
    expect(ids('REX')).toEqual(['2'])
    expect(ids('104')).toEqual(['4'])
    expect(ids(undefined, 'pending')).toEqual(['3'])
  })
})
