import { beforeEach, describe, expect, it, vi } from 'vitest'
import { draftSlot } from './ticketDraft'

const revoke = vi.fn()
beforeEach(() => {
  vi.stubGlobal('URL', { revokeObjectURL: revoke })
  revoke.mockClear()
  draftSlot('desk', 'reset-' + Math.random(), 'x')
})
const img = { id: 1, preview: 'blob:1', key: 'k1' }

describe('ticket drafts', () => {
  it('comes back with text, images and the internal-note switch, per ticket and per screen', () => {
    draftSlot('desk', 'me', 'A').save({ text: 'secret note', internal: true, images: [img] })
    expect(draftSlot('desk', 'me', 'A').read()).toMatchObject({ text: 'secret note', internal: true, images: [img] })
    expect(draftSlot('desk', 'me', 'B').read()).toMatchObject({ text: '', internal: false, images: [] })
    expect(draftSlot('admin', 'me', 'A').read().text).toBe('')
  })
  it('is not shown to another account', () => {
    draftSlot('desk', 'me', 'A').save({ text: 'x', images: [img] })
    expect(draftSlot('desk', 'other', 'A').read().text).toBe('')
    expect(revoke).toHaveBeenCalledWith('blob:1')
    expect(draftSlot('desk', 'me', 'A').read().text).toBe('')
  })
  it('cannot be sent twice: hidden while sending, gone after success', () => {
    const s = draftSlot('desk', 'me', 'A')
    s.save({ text: 'hi' })
    s.begin()
    expect(draftSlot('desk', 'me', 'A').read().text).toBe('')
    s.save({ text: 'hi' })
    s.end(true)
    expect(draftSlot('desk', 'me', 'A').read().text).toBe('')
  })
  it('comes back after a failed send, unless a newer one was written', () => {
    const s = draftSlot('desk', 'me', 'A')
    s.save({ text: 'hi', internal: true })
    s.begin()
    s.end(false)
    expect(draftSlot('desk', 'me', 'A').read()).toMatchObject({ text: 'hi', internal: true })
    s.begin()
    draftSlot('desk', 'me', 'A').save({ text: 'newer' })
    s.end(false)
    expect(draftSlot('desk', 'me', 'A').read().text).toBe('newer')
  })
  it('a success does not remove a newer draft', () => {
    const s = draftSlot('desk', 'me', 'A')
    s.save({ text: 'hi' })
    s.begin()
    draftSlot('desk', 'me', 'A').save({ text: 'newer' })
    s.end(true)
    expect(draftSlot('desk', 'me', 'A').read().text).toBe('newer')
  })
})
