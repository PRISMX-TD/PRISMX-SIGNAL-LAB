import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { watchSession } from './sessionWatch'

const doc = Object.assign(new EventTarget(), { hidden: false })
const win = new EventTarget()
const storage = (key: string | null) => win.dispatchEvent(Object.assign(new Event('storage'), { key }))

describe('watchSession', () => {
  let token: string | null
  let stored: string | undefined
  let hadToken: boolean
  const onSignedOut = vi.fn()
  const onSwitched = vi.fn()
  let stop: () => void

  beforeEach(() => {
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', doc)
    doc.hidden = false
    token = 't1'
    stored = 'u1'
    hadToken = true
    onSignedOut.mockClear()
    onSwitched.mockClear()
    stop = watchSession({ token: () => token, storedId: () => stored, shownId: () => 'u1', hadToken: () => hadToken, onSignedOut, onSwitched })
  })
  afterEach(() => {
    stop()
    vi.unstubAllGlobals()
  })

  it('别的标签页退出：这页也退出 / signed out elsewhere', () => {
    token = null
    stored = undefined
    storage('prismx_other')
    expect(onSignedOut).not.toHaveBeenCalled()
    storage('prismx_token')
    expect(onSignedOut).toHaveBeenCalledTimes(1)
  })

  it('页面冻结时错过了事件：回到页面时补上 / a missed event is caught on return', () => {
    token = null
    doc.hidden = true
    doc.dispatchEvent(new Event('visibilitychange'))
    expect(onSignedOut).not.toHaveBeenCalled()
    doc.hidden = false
    doc.dispatchEvent(new Event('visibilitychange'))
    win.dispatchEvent(new Event('pageshow'))
    expect(onSignedOut).toHaveBeenCalledTimes(2)
  })

  it('别的标签页换了账号：整页重来 / another account elsewhere', () => {
    token = 't2'
    storage('prismx_token')
    expect(onSwitched).not.toHaveBeenCalled()
    stored = 'u2'
    storage('prismx_user')
    expect(onSwitched).toHaveBeenCalledTimes(1)
    expect(onSignedOut).not.toHaveBeenCalled()
  })

  it('同一个人续期、存储被禁用：什么都不做 / renewal or blocked storage: nothing', () => {
    token = 't1-renewed'
    storage('prismx_token')
    token = null
    hadToken = false
    win.dispatchEvent(new Event('pageshow'))
    expect(onSignedOut).not.toHaveBeenCalled()
    expect(onSwitched).not.toHaveBeenCalled()
  })
})
