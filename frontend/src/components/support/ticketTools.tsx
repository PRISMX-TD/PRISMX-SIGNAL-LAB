// 工单会话里工作人员共用的小工具（2026-10-28）：客服后台的会话与管理端的工单详情都用。
// - fillTemplate：快捷回复里的 {nickname} / {email} / {ticket} 换成这张工单的值；
// - TicketMetaEditor：改分类、改标题（客服也能改，后端 PATCH /admin/tickets/{id} 记审计）；
// - SaveTemplateButton：把回复框里写好的话存成快捷回复（admin 与内部客服，外包不显示）；
// - EditTemplatesButton：改已有的快捷回复（同样只给 admin 与内部客服；删除仍只在管理端）。
// Small staff tools for a ticket thread (2026-10-28), used by the support desk thread and the
// admin ticket detail:
// - fillTemplate: swaps {nickname} / {email} / {ticket} in a canned reply for this ticket's values;
// - TicketMetaEditor: change category and title (agents too; the backend PATCH audits it);
// - SaveTemplateButton: save the composer's text as a canned reply (admins and internal agents);
// - EditTemplatesButton: edit an existing canned reply (same people; deleting stays admin-only).
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { adminApi, adminSupportApi, supportApi } from '../../api/client'
import type { SupportTemplate } from '../../api/supportTypes'
import type { Ticket, TicketCategory } from '../../api/types'
import { APP_LANGS } from '../../i18n'
import Select from '../ui/Select'
import { SkeletonLine } from '../ui/Skeleton'
import { DeskModal, errText } from './supportUi'

export const TICKET_CATEGORIES: TicketCategory[] = ['account', 'payment', 'claim', 'technical', 'feature', 'follow_up']

// 改分类下拉里能选的分类：客服看不到 follow_up（只有管理员能改进改出，见 TicketMetaEditor）。
// Categories offered when editing a ticket: agents don't get follow_up (admins only).
export function editableCategories(canEditFollowUp: boolean): TicketCategory[] {
  return canEditFollowUp ? TICKET_CATEGORIES : TICKET_CATEGORIES.filter((c) => c !== 'follow_up')
}

export function fillTemplate(body: string, ticket: Pick<Ticket, 'userEmail' | 'title' | 'userNickname'> | null): string {
  if (!ticket) return body
  const nickname = ticket.userNickname || (ticket.userEmail || '').split('@')[0] || ''
  return body
    .replace(/\{nickname\}/g, nickname)
    .replace(/\{email\}/g, ticket.userEmail || '')
    .replace(/\{ticket\}/g, ticket.title || '')
}

export function TicketMetaEditor({
  ticket,
  onSaved,
  onToast,
  inputClass = 'adm-input',
  canEditFollowUp = false,
}: {
  ticket: Ticket
  onSaved: (next: Ticket) => void
  onToast: (kind: 'ok' | 'err', text: string) => void
  inputClass?: string
  // 「客服来信」(follow_up) 分类只有管理员能改进改出（后端 PATCH /admin/tickets/{id} 对客服回 403）。
  // 客服这边不给这个选项；本来就是客服来信的工单，分类下拉直接锁住。
  // Only admins may move a ticket into or out of follow_up (the backend 403s agents), so agents
  // don't get that option, and a ticket that already is one has its category locked.
  canEditFollowUp?: boolean
}) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState(ticket.title)
  const [busy, setBusy] = useState(false)

  const patch = async (p: { category?: TicketCategory; title?: string }, okMsg: string) => {
    setBusy(true)
    try {
      onSaved(await adminApi.updateTicket(ticket.id, p))
      onToast('ok', okMsg)
      setEditing(false)
    } catch (err) {
      onToast('err', errText(err, t('common.error')))
    } finally {
      setBusy(false)
    }
  }

  if (editing) {
    return (
      <div className="flex w-full flex-wrap items-center gap-2">
        <input
          className={`${inputClass} min-w-0 flex-1`}
          value={title}
          maxLength={200}
          autoFocus
          aria-label={t('supportDesk.ticketEdit.editTitle')}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && title.trim()) void patch({ title: title.trim() }, t('supportDesk.ticketEdit.titleSaved'))
            if (e.key === 'Escape') setEditing(false)
          }}
        />
        <button
          type="button"
          className="btn btn-primary h-8 px-3 text-xs"
          disabled={busy || !title.trim() || title.trim() === ticket.title}
          onClick={() => void patch({ title: title.trim() }, t('supportDesk.ticketEdit.titleSaved'))}
        >
          {t('supportDesk.ticketEdit.save')}
        </button>
        <button type="button" className="btn btn-ghost h-8 px-3 text-xs" onClick={() => setEditing(false)}>
          {t('supportDesk.ticketEdit.cancel')}
        </button>
      </div>
    )
  }

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      {!canEditFollowUp && ticket.category === 'follow_up' ? (
        <span className="rounded-control border border-[var(--line)] px-2.5 py-1 text-neutral-400">
          {t('tickets.category.follow_up')}
        </span>
      ) : (
        <Select
          value={ticket.category}
          onChange={(v) => v !== ticket.category && void patch({ category: v as TicketCategory }, t('supportDesk.ticketEdit.categorySaved'))}
          className="select-tight"
          ariaLabel={t('supportDesk.ticketEdit.category')}
          options={editableCategories(canEditFollowUp).map((c) => ({ value: c, label: t(`tickets.category.${c}`) }))}
        />
      )}
      <button
        type="button"
        className="rounded-control border border-[var(--line-hi)] px-2.5 py-1 text-xs text-neutral-300 transition hover:bg-white/[0.05]"
        onClick={() => {
          setTitle(ticket.title)
          setEditing(true)
        }}
      >
        {t('supportDesk.ticketEdit.editTitle')}
      </button>
    </div>
  )
}

export function SaveTemplateButton({
  body,
  admin,
  onSaved,
  onToast,
}: {
  body: string
  // 管理员走 /admin/support/templates，内部客服走 /support/templates / admins vs internal agents
  admin: boolean
  onSaved?: () => void
  onToast: (kind: 'ok' | 'err', text: string) => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(false)
  if (!body.trim()) return null

  const save = async () => {
    if (!title.trim()) return
    setBusy(true)
    try {
      const tpl = { title: title.trim(), body: body.trim(), lang: null }
      if (admin) {
        await adminSupportApi.createTemplate(tpl)
      } else {
        await supportApi.createTemplate(tpl)
      }
      onToast('ok', t('supportDesk.ticketEdit.templateSaved'))
      setOpen(false)
      setTitle('')
      onSaved?.()
    } catch (err) {
      onToast('err', errText(err, t('common.error')))
    } finally {
      setBusy(false)
    }
  }

  if (!open) {
    return (
      <button type="button" className="text-xs font-medium text-[var(--purple-hi)] hover:underline" onClick={() => setOpen(true)}>
        {t('supportDesk.ticketEdit.saveTemplate')}
      </button>
    )
  }
  return (
    <span className="inline-flex items-center gap-1.5">
      <input
        className="h-7 w-40 rounded-lg border border-[var(--line-hi)] bg-transparent px-2 text-xs text-neutral-100 outline-none placeholder:text-neutral-500"
        placeholder={t('supportDesk.ticketEdit.templateTitle')}
        aria-label={t('supportDesk.ticketEdit.templateTitle')}
        maxLength={100}
        autoFocus
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            void save()
          }
          if (e.key === 'Escape') setOpen(false)
        }}
      />
      <button type="button" className="text-xs font-semibold text-[var(--purple-hi)] disabled:opacity-50" disabled={busy || !title.trim()} onClick={() => void save()}>
        {t('supportDesk.ticketEdit.save')}
      </button>
      <button type="button" className="text-xs text-neutral-500" onClick={() => setOpen(false)}>
        {t('supportDesk.ticketEdit.cancel')}
      </button>
    </span>
  )
}

export function EditTemplatesButton({
  onSaved,
  onToast,
}: {
  onSaved?: () => void
  onToast: (kind: 'ok' | 'err', text: string) => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" className="text-xs font-medium text-[var(--purple-hi)] hover:underline" onClick={() => setOpen(true)}>
        {t('supportDesk.ticketEdit.editTemplates')}
      </button>
      {open && <EditTemplatesModal onClose={() => setOpen(false)} onSaved={onSaved} onToast={onToast} />}
    </>
  )
}

// 列出全部语言的快捷回复（回复框的下拉只列当前语言的），显示原文：{nickname} 这类占位符保持原样，
// 不按这张工单替换，否则会把某个客户的名字存进去。
// Lists every language (the composer's menu shows only the current one) and edits the raw text: placeholders
// such as {nickname} stay as written, or one customer's name would be saved into the template.
function EditTemplatesModal({
  onClose,
  onSaved,
  onToast,
}: {
  onClose: () => void
  onSaved?: () => void
  onToast: (kind: 'ok' | 'err', text: string) => void
}) {
  const { t } = useTranslation()
  const [rows, setRows] = useState<SupportTemplate[] | null>(null)
  const [draft, setDraft] = useState<{ id: string; title: string; body: string; lang: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const pick = (r: SupportTemplate | undefined) => setDraft(r ? { id: r.id, title: r.title, body: r.body, lang: r.lang ?? '' } : null)

  useEffect(() => {
    let off = false
    supportApi.templates()
      .then((r) => { if (!off) { setRows(r.items); pick(r.items[0]) } })
      .catch((err) => { if (!off) { onToast('err', errText(err, t('common.error'))); onClose() } })
    return () => { off = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const save = async () => {
    if (!draft) return
    setBusy(true)
    try {
      await supportApi.updateTemplate(draft.id, { title: draft.title.trim(), body: draft.body.trim(), lang: draft.lang || null })
      onToast('ok', t('supportDesk.ticketEdit.templateUpdated'))
      onSaved?.()
      onClose()
    } catch (err) {
      onToast('err', errText(err, t('common.error')))
      setBusy(false)
    }
  }

  return (
    <DeskModal
      title={t('supportDesk.ticketEdit.editTemplates')}
      confirmLabel={t('supportDesk.ticketEdit.save')}
      busy={busy}
      disabled={!draft || !draft.title.trim() || !draft.body.trim()}
      onClose={onClose}
      onConfirm={() => void save()}
    >
      {!rows ? (
        <div className="space-y-3"><SkeletonLine /><SkeletonLine width="70%" /></div>
      ) : !draft ? (
        <p className="text-neutral-400">{t('supportDesk.ticketEdit.noTemplates')}</p>
      ) : (
        <>
          <Select
            value={draft.id}
            onChange={(id) => pick(rows.find((r) => r.id === id))}
            ariaLabel={t('supportDesk.ticketEdit.pickTemplate')}
            options={rows.map((r) => ({ value: r.id, label: r.lang ? `${r.title} · ${langLabel(r.lang)}` : r.title }))}
          />
          <input
            className="input w-full"
            value={draft.title}
            maxLength={100}
            aria-label={t('supportDesk.ticketEdit.templateTitle')}
            placeholder={t('supportDesk.ticketEdit.templateTitle')}
            onChange={(e) => setDraft({ ...draft, title: e.target.value })}
          />
          <textarea
            className="input min-h-[140px] w-full rounded-panel py-2 leading-relaxed"
            value={draft.body}
            maxLength={5000}
            aria-label={t('supportDesk.ticketEdit.templateBody')}
            placeholder={t('supportDesk.ticketEdit.templateBody')}
            onChange={(e) => setDraft({ ...draft, body: e.target.value })}
          />
          <p className="text-xs text-neutral-500">{t('supportDesk.ticketEdit.templateHint')}</p>
          <Select
            value={draft.lang}
            onChange={(v) => setDraft({ ...draft, lang: v })}
            ariaLabel={t('supportDesk.ticketEdit.templateLang')}
            options={[{ value: '', label: t('supportDesk.ticketEdit.templateAnyLang') }, ...APP_LANGS.map((l) => ({ value: l.code, label: l.label }))]}
          />
        </>
      )}
    </DeskModal>
  )
}

const langLabel = (code: string) => APP_LANGS.find((l) => l.code === code)?.label ?? code
