// 管理控制台「客服 › 工单」：按状态 / 分类筛的工单列表 + 单条会话与回复。2026-10-17 从 AdminPage 拆出来，
// 视觉改成客服后台的语言（一整块列表面、点 + 词的状态、左右气泡、底部回复框）。管理员不再进客服后台
// （2026-10-17），所以把工单指派给某个客服、收回认领也在这里做。
// The console's Support › Tickets: a list filtered by status / category plus one thread with a
// reply box. Split out of AdminPage on 2026-10-17 and restyled in the support console's language
// (one list plane, dot-and-word status, left / right bubbles, composer at the bottom). Admins no
// longer enter the support console (2026-10-17), so assigning a ticket to an agent or clearing a
// claim happens here too.
import { memo, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router-dom'
import { adminApi, adminSupportApi, isAbortError } from '../../api/client'
import type { SupportMember, SupportTemplate } from '../../api/supportTypes'
import { fmtDate, fmtDay } from '../../api/utils'
import type { Ticket, TicketCategory, TicketListItem, TicketPriority, TicketStatus as TicketStatusValue } from '../../api/types'
import ConfirmModal from '../ui/ConfirmModal'
import Copyable from '../ui/Copyable'
import CopyableText from '../ui/CopyableText'
import Select from '../ui/Select'
import { SkeletonLine } from '../ui/Skeleton'
import { TicketImageGrid, TicketImagePicker, useTicketImages } from '../support/TicketImages'
import { useAuth } from '../../store/auth'
import { Avatar, TicketStatus } from '../support/supportUi'
import { draftSlot } from '../support/ticketDraft'
import { SaveTemplateButton, TICKET_CATEGORIES, TicketMetaEditor, fillTemplate } from '../support/ticketTools'
import { OpenUserButton, UserOverviewBody, useUserDrawer } from './users/UserOverview'
import { useFirstReveal } from '../../utils/hooks/useFirstReveal'

const STATUSES: TicketStatusValue[] = ['open', 'in_progress', 'closed']
// 每页张数，与客服后台的队列一致 / rows per page, same as the support queue
const PAGE = 50
const PRIORITIES: TicketPriority[] = ['low', 'normal', 'urgent']
const CATEGORIES: TicketCategory[] = TICKET_CATEGORIES

const PRIORITY_PILL: Record<string, string> = {
  low: '',
  normal: 'is-info',
  urgent: 'is-down',
}

export default function AdminTicketsPanel({ onToast }: { onToast: (kind: 'ok' | 'err', text: string) => void }) {
  const { t } = useTranslation()
  const { user } = useAuth()
  const [tickets, setTickets] = useState<TicketListItem[]>([])
  const [staff, setStaff] = useState<SupportMember[]>([])
  const [templates, setTemplates] = useState<SupportTemplate[]>([])
  const drawer = useUserDrawer()
  const [loading, setLoading] = useState(true)
  // 行进场只在这次挂载里第一次加载完时播；之后换筛选重新加载，行直接出现。
  // Rows animate in only after the first load of this mount; later filtered reloads show them at once.
  const rowsReveal = useFirstReveal(!loading)
  const [statusFilter, setStatusFilter] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('')
  const [page, setPage] = useState(0)
  // 符合筛选的总张数；null = 后端还没有计数接口 / total matching the filters; null = the backend has no count endpoint yet
  const [total, setTotal] = useState<number | null>(null)
  const [detail, setDetail] = useState<Ticket | null>(null)
  const [deleteConfirm, setDeleteConfirm] = useState(false)
  const [deleting, setDeleting] = useState(false)
  // 当前打开的工单 id，给在途的删除请求回来时核对 / the open ticket's id, checked when a delete returns
  const openId = useRef<string | null>(null)
  useEffect(() => { openId.current = detail?.id ?? null }, [detail])

  // 每次加载中止上一次：两个筛选下拉是最容易连点的地方，先发的响应后到就会把
  // 当前筛选的结果覆盖掉，表格与筛选条对不上且没有任何提示。中止之后 fetch 会以
  // AbortError 拒绝，用 isAbortError 认出来直接忽略——那不是故障，是我们自己取消的。
  // 组件卸载时也中止，顺带解决卸载后 setState 的告警。
  // Every load aborts the previous one: the two filter selects are the easiest
  // thing to click through quickly, and an earlier response landing last
  // overwrites the current filter's results with no sign that it happened. After
  // an abort fetch rejects with AbortError, which isAbortError recognises and
  // drops — that is not a failure, it is our own cancellation. The same
  // controller aborts on unmount, which also removes the setState-after-unmount
  // warning.
  const loadCtrl = useRef<AbortController | null>(null)
  // 回复发送途中可能已回列表翻了页：重新加载要按眼下的筛选和页码 / a save may finish after paging elsewhere: reload the current view
  const view = useRef({ statusFilter, categoryFilter, page })
  view.current = { statusFilter, categoryFilter, page }

  const load = async () => {
    loadCtrl.current?.abort()
    const ctrl = new AbortController()
    loadCtrl.current = ctrl
    setLoading(true)
    try {
      const { statusFilter, categoryFilter, page } = view.current
      const filter = { status: statusFilter || undefined, category: categoryFilter || undefined }
      const [rows, count] = await Promise.all([
        adminApi.listTickets({ ...filter, limit: PAGE, offset: page * PAGE }, ctrl.signal),
        // 计数拿不到不影响列表 / the list still shows when the count fails
        adminApi.ticketCount(filter, ctrl.signal).catch(() => null),
      ])
      if (loadCtrl.current !== ctrl) return
      // 这一页空了（最后一张被删或改了状态）：退回上一页 / the page emptied out: step back
      if (rows.length === 0 && page > 0) {
        setPage(count === null ? page - 1 : Math.min(page - 1, Math.max(0, Math.ceil(count / PAGE) - 1)))
        return
      }
      setTickets(rows)
      setTotal(count)
    } catch (err) {
      if (isAbortError(err)) return
      onToast('err', err instanceof Error ? err.message : 'Load failed')
    } finally {
      // 只有仍是最新那一次才收起加载态：被中止的那次在这里把 loading 关掉，
      // 会让接替它的请求在途中却显示成「加载完了、但表是空的」。
      // Only the still-current request clears the loading flag: letting an
      // aborted one do it would show "loaded, but empty" while its replacement
      // is still in flight.
      if (loadCtrl.current === ctrl) setLoading(false)
    }
  }

  useEffect(() => { void load() }, [statusFilter, categoryFilter, page])
  useEffect(() => () => loadCtrl.current?.abort(), [])
  useEffect(() => {
    adminSupportApi.members().then((r) => setStaff(r.items.filter((m) => !m.disabled))).catch(() => {})
    loadTemplates()
  }, [])

  const loadTemplates = () => {
    adminSupportApi.templates().then((r) => setTemplates(r.items)).catch(() => {})
  }

  // 通知里的深链：?ticket=<id> 直接打开那条工单（新工单通知会带上）。参数打开后
  // 就抹掉，避免在页内退回列表后一刷新又被弹回详情。
  // Deep link from a notification: ?ticket=<id> opens that thread (the new-ticket
  // notification carries one). The param is cleared once used, so backing out to
  // the list and refreshing doesn't bounce back into the detail.
  const [searchParams, setSearchParams] = useSearchParams()
  // 依赖参数本身：用户档案里点工单时本面板可能已经开着 / keyed on the param: the user drawer can link here while this panel is open
  const deepTicket = searchParams.get('ticket')
  useEffect(() => {
    const id = deepTicket
    if (!id) return
    const next = new URLSearchParams(searchParams)
    next.delete('ticket')
    setSearchParams(next, { replace: true })
    adminApi.getTicket(id).then(setDetail).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deepTicket])

  const openDetail = async (id: string) => {
    try {
      setDetail(await adminApi.getTicket(id))
    } catch (err) {
      onToast('err', err instanceof Error ? err.message : 'Load failed')
    }
  }

  const updateMeta = async (patch: { status?: TicketStatusValue; priority?: TicketPriority }) => {
    if (!detail) return
    try {
      setDetail(await adminApi.updateTicket(detail.id, patch))
      onToast('ok', t('tickets.admin.statusUpdated'))
      void load()
    } catch (err) {
      onToast('err', err instanceof Error ? err.message : 'Save failed')
    }
  }

  // 指派给某个客服 / 自己，或清空认领 / assign to an agent or yourself, or clear the claim
  const assign = async (assigneeId: string | null) => {
    if (!detail || (detail.assigneeId ?? null) === assigneeId) return
    try {
      setDetail(await adminApi.assignTicket(detail.id, assigneeId))
      onToast('ok', t('supportDesk.thread.assigned'))
      void load()
    } catch (err) {
      onToast('err', err instanceof Error ? err.message : 'Save failed')
    }
  }

  // 删除：工单、回复、附图、相关通知一起删，回到列表 / delete the ticket with its replies, images and notifications, back to the list
  const deleteTicket = async () => {
    if (!detail) return
    const id = detail.id
    setDeleting(true)
    try {
      await adminApi.deleteTicket(id)
      onToast('ok', t('admin.ticketDelete.done'))
      // 只在打开的还是这张工单时才退回列表 / only leave the detail view if this ticket is still the open one
      if (openId.current === id) setDetail(null)
      void load()
    } catch (err) {
      onToast('err', err instanceof Error ? err.message : 'Delete failed')
    } finally {
      setDeleting(false)
      setDeleteConfirm(false)
    }
  }

  const hasNext = total === null ? tickets.length === PAGE : (page + 1) * PAGE < total

  if (detail) {
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <button type="button" onClick={() => setDetail(null)} className="adm-btn is-quiet">
            &larr; {t('tickets.backToList')}
          </button>
          <button type="button" className="adm-btn is-danger" disabled={deleting} onClick={() => setDeleteConfirm(true)}>
            {t('admin.ticketDelete.action')}
          </button>
        </div>

        {/* 宽屏右边直接放用户档案：核对比赛名次、转盘奖品不用离开工单（2026-10-28）
            Wide screens show the user profile beside the thread, so ranks and prizes are checked in place */}
        <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="adm-card overflow-hidden p-0">
          <header className="border-b border-[var(--line)] px-5 py-4 sm:px-6">
            <h2 className="font-display text-[18px] font-semibold leading-snug text-neutral-50">{detail.title}</h2>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <TicketStatus status={detail.status} label={t(`tickets.status.${detail.status}`)} />
              <span className={`adm-pill ${PRIORITY_PILL[detail.priority] ?? ''}`}>{t(`tickets.priority.${detail.priority}`)}</span>
              <span className="adm-pill">{t(`tickets.category.${detail.category}`)}</span>
              <span className="ml-auto flex min-w-0 items-center gap-2 text-xs text-neutral-500">
                {detail.userNickname && <Copyable text={detail.userNickname} label={t('supportDesk.copy.nickname')} className="truncate text-neutral-300" />}
                <Copyable text={detail.userEmail} label={t('supportDesk.copy.email')} className="truncate font-mono" />
                {drawer && (
                  <button type="button" className="adm-link-btn xl:hidden" onClick={() => drawer.openUser(detail.userId)}>
                    {t('admin.userDrawer.open')}
                  </button>
                )}
              </span>
            </div>
            <div className="mt-3">
              <TicketMetaEditor canEditFollowUp ticket={detail} onSaved={(next) => { setDetail(next); void load() }} onToast={onToast} />
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <div className="adm-seg w-max" role="group" aria-label={t('tickets.admin.colStatus')}>
                {STATUSES.map((s) => (
                  <button key={s} type="button" aria-pressed={detail.status === s} className={detail.status === s ? 'is-on' : ''} onClick={() => void updateMeta({ status: s })}>
                    {t(`tickets.status.${s}`)}
                  </button>
                ))}
              </div>
              <div className="adm-filter">
                <span>{t('supportDesk.thread.assignTo')}</span>
                <Select
                  value={detail.assigneeId ?? ''}
                  onChange={(v) => void assign(v || null)}
                  className="select-tight"
                  ariaLabel={t('supportDesk.thread.assignTo')}
                  options={[
                    { value: '', label: t('supportDesk.thread.unassign') },
                    ...(user ? [{ value: user.id, label: t('supportDesk.thread.me') }] : []),
                    ...staff.filter((m) => m.id !== user?.id).map((m) => ({ value: m.id, label: m.nickname || m.email })),
                    // 认领人已不在成员表里（停用等）时仍显示名字 / keep the name when the holder left the roster
                    ...(detail.assigneeId && detail.assigneeId !== user?.id && !staff.some((m) => m.id === detail.assigneeId)
                      ? [{ value: detail.assigneeId, label: detail.assigneeName || detail.assigneeId }]
                      : []),
                  ]}
                />
              </div>
            </div>
          </header>

          <AdminMessages replies={detail.replies} />

          {/* 草稿跟着各自的工单走，换工单不会把写给甲的带到乙 / each draft stays with its own ticket */}
          <AdminComposer
            key={detail.id}
            account={user?.id ?? ''}
            detail={detail}
            templates={templates}
            onTemplatesChanged={loadTemplates}
            onSent={(updated) => {
              // 发送途中已离开这张工单就不拉回来，免得正在给别人写的草稿落到这张下面
              // Left this ticket mid-send: don't pull it back, or a draft for another one would end up under it
              if (openId.current === updated.id) setDetail(updated)
              onToast('ok', t('tickets.admin.replySent'))
              void load()
            }}
            onToast={onToast}
          />
        </div>

        <aside className="adm-card hidden p-5 xl:block">
          <UserOverviewBody key={detail.userId} userId={detail.userId} compact />
        </aside>
        </div>

        {deleteConfirm && (
          <ConfirmModal
            danger
            busy={deleting}
            title={t('admin.ticketDelete.title')}
            message={t('admin.ticketDelete.body')}
            confirmLabel={t('admin.ticketDelete.action')}
            onConfirm={() => void deleteTicket()}
            // 删除请求在途时不让点遮罩关掉，免得退回列表点开别的工单 / no backdrop dismiss while the delete is in flight
            onCancel={() => { if (!deleting) setDeleteConfirm(false) }}
          />
        )}
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="adm-toolbar">
        <div className="adm-filter">
          <span>{t('tickets.admin.colStatus')}</span>
          <Select
            value={statusFilter}
            onChange={(v) => { setStatusFilter(v); setPage(0) }}
            ariaLabel={t('tickets.admin.colStatus')}
            options={[{ value: '', label: t('tickets.admin.all') }, ...STATUSES.map((s) => ({ value: s, label: t(`tickets.status.${s}`) }))]}
          />
        </div>
        <div className="adm-filter">
          <span>{t('tickets.admin.colCategory')}</span>
          <Select
            value={categoryFilter}
            onChange={(v) => { setCategoryFilter(v); setPage(0) }}
            ariaLabel={t('tickets.admin.colCategory')}
            options={[{ value: '', label: t('tickets.admin.all') }, ...CATEGORIES.map((c) => ({ value: c, label: t(`tickets.category.${c}`) }))]}
          />
        </div>
        {!loading && (
          <div className="adm-toolbar-end">
            <span className="adm-count">{t('admin.console.ticketCount', { n: total ?? tickets.length })}</span>
          </div>
        )}
      </div>

      <div className="adm-card overflow-hidden p-0">
        {loading ? (
          <div className="flex flex-col gap-3 p-6">
            <SkeletonLine width="60%" height={14} />
            <SkeletonLine />
            <SkeletonLine width="75%" />
          </div>
        ) : tickets.length === 0 ? (
          <div className="adm-empty">
            <p className="adm-empty-title">{t('tickets.empty')}</p>
          </div>
        ) : (
          <ul className="divide-y divide-[var(--line)]">
            {tickets.map((ticket, i) => (
              <li key={ticket.id} className={rowsReveal ? 'adm-rise' : undefined} style={rowsReveal ? { ['--i' as string]: Math.min(i, 5) } : undefined}>
                <button
                  type="button"
                  onClick={() => void openDetail(ticket.id)}
                  className="adm-row grid w-full grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3.5 gap-y-1 px-5 py-4 text-left sm:grid-cols-[auto_minmax(0,1fr)_auto]"
                >
                  <OpenUserButton userId={ticket.userId}>
                    <Avatar name={ticket.userEmail || ticket.title} size={34} />
                  </OpenUserButton>
                  <span className="min-w-0">
                    <span className="block truncate text-[14px] font-medium text-neutral-50">{ticket.title}</span>
                    <span className="mt-0.5 block truncate font-mono text-xs text-neutral-500">
                      {ticket.userEmail ? <Copyable text={ticket.userEmail} label={t('supportDesk.copy.email')} /> : '-'}
                    </span>
                    {ticket.latestReply && (
                      <span className="mt-1.5 block truncate text-xs text-neutral-400">
                        {ticket.latestReply.authorEmail}: {ticket.latestReply.body || t('tickets.images.preview')}
                      </span>
                    )}
                  </span>
                  <span className="col-start-2 flex flex-wrap items-center gap-2 sm:col-start-3 sm:flex-col sm:items-end">
                    <TicketStatus status={ticket.status} label={t(`tickets.status.${ticket.status}`)} />
                    <span className="flex items-center gap-1.5">
                      <span className="adm-pill">{t(`tickets.category.${ticket.category}`)}</span>
                      <span className={`adm-pill ${PRIORITY_PILL[ticket.priority] ?? ''}`}>{t(`tickets.priority.${ticket.priority}`)}</span>
                    </span>
                    {ticket.assigneeName && (
                      <span className="max-w-[160px] truncate text-xs text-neutral-500">
                        {t('supportDesk.queue.assignedTo', { name: ticket.assigneeName })}
                      </span>
                    )}
                    {/* fmtDay 固定 UTC+8 / fmtDay pins UTC+8 */}
                    <span className="num text-xs text-neutral-500">{fmtDay(ticket.updatedAt)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {(page > 0 || hasNext) && (
        <div className="flex items-center justify-center gap-3 pt-1 text-xs">
          <button type="button" className="adm-btn" disabled={page === 0 || loading} onClick={() => setPage(page - 1)}>{t('common.prevPage')}</button>
          <span className="num text-neutral-500">{page + 1}{total !== null && ` / ${Math.max(page + 1, Math.ceil(total / PAGE))}`}</span>
          <button type="button" className="adm-btn" disabled={!hasNext || loading} onClick={() => setPage(page + 1)}>{t('common.nextPage')}</button>
        </div>
      )}
    </div>
  )
}

// 会话内容。单独 memo，打字不重画 / the thread, memoised so typing never re-renders it
const AdminMessages = memo(function AdminMessages({ replies }: { replies: Ticket['replies'] }) {
  const { t } = useTranslation()
  return (
    <div className="adm-well space-y-4 px-4 py-5 sm:px-6">
      {replies.map((r) => {
        const fromStaff = r.authorRole !== 'user'
        const name = fromStaff && r.authorName ? r.authorName : r.authorEmail
        return (
          <div key={r.id} className={`flex gap-2.5 ${fromStaff ? 'flex-row-reverse' : ''}`}>
            <Avatar name={name} size={28} tone={r.internal ? 'note' : fromStaff ? 'staff' : 'neutral'} />
            <div className={`flex min-w-0 max-w-[85%] flex-col sm:max-w-[72%] ${fromStaff ? 'items-end' : 'items-start'}`}>
              <div className={`mb-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 px-1 text-xs text-neutral-500 ${fromStaff ? 'justify-end' : ''}`}>
                <span className="max-w-full truncate font-medium text-neutral-300">{name}</span>
                {fromStaff && <span className="adm-pill is-brand">{r.authorRole === 'support' ? t('supportDesk.role.support') : t('admin.staff')}</span>}
                {/* 内部备注（rev 41）：用户永远看不到 / internal notes (rev 41): never user-visible */}
                {r.internal && <span className="adm-pill is-warn">{t('supportDesk.thread.internalTag')}</span>}
                {/* 统一走 api/utils 的格式化（固定 UTC+8）：裸 toLocaleString 按浏览器时区渲染，
                    欧美时区的管理员看到的时刻整段偏移，且没有任何后缀说明。
                    Formatted through api/utils (pinned to UTC+8): a bare toLocaleString
                    renders in the browser's zone with nothing saying which. */}
                <span className="num">{fmtDate(r.createdAt)}</span>
              </div>
              <div
                className={`rounded-panel px-3.5 py-2.5 ${
                  r.internal
                    ? 'rounded-tr-lg border border-dashed border-warn/45 bg-warn/[0.07]'
                    : fromStaff
                      ? 'rounded-tr-lg border border-[rgb(var(--purple-rgb)/0.38)] bg-[rgb(var(--purple-rgb)/0.2)]'
                      : 'rounded-tl-lg bg-[var(--surface-2)]'
                }`}
              >
                {r.body && (
                  <p className="selectable whitespace-pre-wrap break-words text-sm leading-relaxed text-neutral-100">
                    <CopyableText text={r.body} />
                  </p>
                )}
                <TicketImageGrid urls={r.images} count={r.imageCount} />
              </div>
            </div>
          </div>
        )
      })}
    </div>
  )
})

// 回复框：草稿、附图、随回复改的状态 / 优先级都在这里 / the composer owns the draft, images and the status / priority sent with it
function AdminComposer({
  account,
  detail,
  templates,
  onTemplatesChanged,
  onSent,
  onToast,
}: {
  account: string
  detail: Ticket
  templates: SupportTemplate[]
  onTemplatesChanged: () => void
  onSent: (updated: Ticket) => void
  onToast: (kind: 'ok' | 'err', text: string) => void
}) {
  const { t } = useTranslation()
  const [slot] = useState(() => draftSlot('admin', account, detail.id))
  const [replyText, setReplyText] = useState(() => slot.read().text)
  const [replyStatus, setReplyStatus] = useState<TicketStatusValue | ''>(() => slot.read().status)
  const [replyPriority, setReplyPriority] = useState<TicketPriority | ''>(() => slot.read().priority)
  const [sending, setSending] = useState(false)
  const replyImages = useTicketImages((msg) => onToast('err', msg), { initial: slot.read().images, save: (items) => slot.save({ images: items }) })
  useEffect(() => { slot.save({ text: replyText, status: replyStatus, priority: replyPriority }) }, [slot, replyText, replyStatus, replyPriority])

  const canSend = (!!replyText.trim() || replyImages.keys.length > 0) && !replyImages.uploading

  const sendReply = async () => {
    if (!canSend) return
    setSending(true)
    slot.begin()
    try {
      const updated = await adminApi.replyTicket(detail.id, replyText.trim(), {
        ...(replyStatus ? { status: replyStatus as TicketStatusValue } : {}),
        ...(replyPriority ? { priority: replyPriority as TicketPriority } : {}),
        images: replyImages.keys,
      })
      slot.end(true)
      setReplyText('')
      replyImages.clear()
      setReplyStatus('')
      setReplyPriority('')
      onSent(updated)
    } catch (err) {
      slot.end(false)
      onToast('err', err instanceof Error ? err.message : 'Save failed')
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="border-t border-[var(--line)] p-4 sm:p-5" {...replyImages.dropProps}>
      <div className="adm-composer">
        <textarea
          rows={3}
          value={replyText}
          onChange={(e) => setReplyText(e.target.value)}
          onPaste={replyImages.onPaste}
          placeholder={t('tickets.replyPlaceholder')}
          aria-label={t('tickets.replyPlaceholder')}
          maxLength={5000}
        />
        <div className="flex flex-wrap items-center gap-3 px-3 pb-2">
          <div className="min-w-0 flex-1">
            <TicketImagePicker state={replyImages} disabled={sending} />
          </div>
          <SaveTemplateButton body={replyText} admin onSaved={onTemplatesChanged} onToast={onToast} />
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--line)] px-3 py-2.5">
          {templates.length > 0 && (
            <Select
              value=""
              onChange={(id) => {
                const tpl = templates.find((x) => x.id === id)
                if (!tpl) return
                const body = fillTemplate(tpl.body, detail)
                setReplyText((prev) => (prev.trim() ? `${prev}\n${body}` : body))
              }}
              openUpward
              className="select-tight"
              ariaLabel={t('supportDesk.thread.insertTemplate')}
              options={[{ value: '', label: t('supportDesk.thread.insertTemplate') }, ...templates.map((x) => ({ value: x.id, label: x.title }))]}
            />
          )}
          <div className="adm-filter">
            <span>{t('tickets.admin.colStatus')}</span>
            <Select
              value={replyStatus}
              onChange={(v) => setReplyStatus(v as TicketStatusValue | '')}
              openUpward
              className="select-tight"
              ariaLabel={t('tickets.admin.colStatus')}
              options={[{ value: '', label: t('common.noChange') }, ...STATUSES.map((s) => ({ value: s, label: t(`tickets.status.${s}`) }))]}
            />
          </div>
          <div className="adm-filter">
            <span>{t('tickets.admin.colPriority')}</span>
            <Select
              value={replyPriority}
              onChange={(v) => setReplyPriority(v as TicketPriority | '')}
              openUpward
              className="select-tight"
              ariaLabel={t('tickets.admin.colPriority')}
              options={[{ value: '', label: t('common.noChange') }, ...PRIORITIES.map((p) => ({ value: p, label: t(`tickets.priority.${p}`) }))]}
            />
          </div>
          <button type="button" onClick={() => void sendReply()} className="adm-btn is-primary ml-auto" disabled={sending || !canSend}>
            {sending ? t('common.loading') : replyImages.uploading ? t('tickets.images.uploading') : t('tickets.reply')}
          </button>
        </div>
      </div>
    </div>
  )
}
