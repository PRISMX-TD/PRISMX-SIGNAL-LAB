// 客服没发出去的回复：按「账号 + 界面 + 工单」记在内存里，返回列表再点开还在。刷新或换账号就清掉，不落盘
// （里面可能有客户资料）。「内部备注」开关必须一起记：丢了它，备注会被当成回复发给用户。
// Unsent staff replies, kept in memory per account + screen + ticket, so going back to the list doesn't lose
// them. Gone on reload or account change and never written to disk (they may hold customer details). The
// internal-note switch is part of the draft: without it a note could go out to the user as a reply.
import type { TicketPriority, TicketStatus } from '../../api/types'
import type { PendingImage } from '../TicketImages'

export interface TicketDraft {
  text: string
  internal: boolean
  status: TicketStatus | ''
  priority: TicketPriority | ''
  /** 只留已经传完的 / only finished uploads */
  images: PendingImage[]
}

const EMPTY: TicketDraft = { text: '', internal: false, status: '', priority: '', images: [] }
const drafts = new Map<string, TicketDraft>()
let owner = ''

const isEmpty = (d: TicketDraft) => !d.text.trim() && !d.images.length && !d.status && !d.priority

function forget(d: TicketDraft | undefined) {
  d?.images.forEach((p) => URL.revokeObjectURL(p.preview))
}

export interface DraftSlot {
  read(): TicketDraft
  save(patch: Partial<TicketDraft>): void
  /** 开始发送：先从记录里拿走，途中重新点开看到的是空框，不会再发一遍
   *  Sending starts: take it out, so reopening the ticket meanwhile can't send it twice */
  begin(): void
  /** 发送结束；失败就放回去（期间写了新的就不覆盖）/ sending ended; a failure puts it back unless a newer one exists */
  end(ok: boolean): void
}

export function draftSlot(screen: 'desk' | 'admin', account: string, ticketId: string): DraftSlot {
  if (owner !== account) {
    drafts.forEach(forget)
    drafts.clear()
    owner = account
  }
  const key = `${screen}:${ticketId}`
  let current: TicketDraft = drafts.get(key) ?? EMPTY
  let sending = false
  const store = () => {
    if (owner !== account) return
    if (isEmpty(current)) drafts.delete(key)
    else drafts.set(key, current)
  }
  return {
    read: () => current,
    save(patch) {
      current = { ...current, ...patch }
      if (!sending) store()
    },
    begin() {
      sending = true
      if (drafts.get(key) === current) drafts.delete(key)
    },
    end(ok) {
      sending = false
      if (ok) current = EMPTY
      else if (!drafts.has(key)) store()
    },
  }
}
