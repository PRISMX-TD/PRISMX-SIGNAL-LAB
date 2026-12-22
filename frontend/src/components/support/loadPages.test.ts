import { describe, expect, it } from 'vitest'
import { loadRemainingPages } from './loadPages'

const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: String(from + i) }))
const opts = { pageSize: 2, maxPages: 10, parallel: 2 }

describe('loadRemainingPages', () => {
  it('keeps page order when later pages answer first, within the parallel limit', async () => {
    let active = 0
    let peak = 0
    const out = await loadRemainingPages({ total: 9, items: rows(0, 2) }, async (offset) => {
      peak = Math.max(peak, ++active)
      await new Promise((r) => setTimeout(r, 12 - offset))
      active--
      return { items: rows(offset, Math.min(2, 9 - offset)) }
    }, opts)
    expect(out.map((r) => r.id)).toEqual(['0', '1', '2', '3', '4', '5', '6', '7', '8'])
    expect(peak).toBe(2)
  })

  it('drops rows repeated across pages', async () => {
    const out = await loadRemainingPages({ total: 4, items: rows(0, 2) }, async () => ({ items: rows(1, 2) }), opts)
    expect(out.map((r) => r.id)).toEqual(['0', '1', '2'])
  })

  it('caps the pages and requests nothing when the first page is everything', async () => {
    const offsets: number[] = []
    const fetchPage = async (offset: number) => { offsets.push(offset); return { items: rows(offset, 2) } }
    await loadRemainingPages({ total: 2, items: rows(0, 2) }, fetchPage, opts)
    expect(offsets).toEqual([])
    await loadRemainingPages({ total: 100, items: rows(0, 2) }, fetchPage, { ...opts, maxPages: 3 })
    expect(offsets).toEqual([2, 4])
  })

  it('stops paging once superseded, and rejects when a page fails', async () => {
    let calls = 0
    await loadRemainingPages({ total: 20, items: rows(0, 2) }, async (o) => { calls++; return { items: rows(o, 2) } },
      { ...opts, parallel: 1, isCurrent: () => calls < 2 })
    expect(calls).toBe(2)
    await expect(loadRemainingPages({ total: 4, items: rows(0, 2) }, async () => { throw new Error('x') }, opts)).rejects.toThrow('x')
  })
})
