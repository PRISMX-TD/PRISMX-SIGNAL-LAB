// 客服工单（2.0，样稿 03 页面样稿/客服.html，样式在 styles/v2-support.css 的 .dsh-su-*）。
// 左边是工单，右边是对话；提交工单是一扇弹窗，从那颗按钮里飞出来，关掉时写到一半的留着。
// 还没选工单时右边直接从分类开始写。对话按天分段，同一个人连着说的几条并成一串；输入条浮在对话上面，
// 加图、粘贴截图、拖进来都行（useTicketImages：选中就开始传，发的时候只带对象键）。
// 手机上一次只看一边：点一张工单整屏推进来，返回键退回列表。
// 数据流与接口沿用原来那一套：ticketApi.list / get / create / reply；关掉的工单回复即重开（reopen）。
// ?ticket=<id>：站内通知「工单有新回复」一步落到那条工单上，进页读一次就从地址栏抹掉（replace）。
// ?upgrade=1：全站的「联系客服升级 / 续费」都到这里（utils/upgradeContact），直接弹出写好的工单，能领试用的顺便给试用。
//
// Support tickets (2.0). Tickets on the left, the conversation on the right; "new ticket" is a dialog that
// flies out of its button and keeps the draft when closed. With no ticket selected the right side starts from
// the categories. The thread is split by day with runs from the same author grouped; the composer floats over
// it and takes picked, pasted or dropped images (uploaded on selection). On phones one side at a time: a ticket
// slides in full screen and Back returns to the list. Data flow and API calls are unchanged; replying to a
// closed ticket reopens it. ?ticket=<id> opens that thread once and is then stripped from the URL. ?upgrade=1 is
// where every "contact support to upgrade / renew" lands: the dialog opens pre-filled, with the trial if eligible.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import SocialLinks from '../components/shell/SocialLinks'
import { ticketApi } from '../api/client'
import TrialOffer from '../components/support/TrialOffer'
import { TicketImageGrid, useTicketImages, MAX_TICKET_IMAGES, type TicketImagesState } from '../components/support/TicketImages'
import { fmtStamp, parseTime } from '../api/utils'
import type { Ticket, TicketCategory, TicketListItem, TicketPriority, TicketReply, TicketStatus } from '../api/types'
import { useAuth } from '../store/auth'
import { useLive, usePositions } from '../store/live'
import { useBackToClose } from '../utils/hooks/useBackToClose'
import { clearUpgradeIntent } from '../utils/upgradeContact'
import Dlg from '../components/acc2/Dlg'
import Ic from '../components/dash2/Ic'

type TFn = ReturnType<typeof useTranslation>['t']
const CATEGORY_OPTIONS: Exclude<TicketCategory, 'follow_up'>[] = ['technical', 'account', 'payment', 'claim', 'feature']
const NARROW = '(max-width: 900px)'

// 分类图标（样稿 sup-data.js）/ category icons from the sample
const CAT_IC: Record<string, JSX.Element> = {
  technical: <path d="M14.7 6.3a4 4 0 0 0-5.3 5L4 16.7 7.3 20l5.4-5.4a4 4 0 0 0 5-5.3l-2.4 2.4-2.6-.4-.4-2.6Z" />,
  account: <><circle cx="12" cy="8.5" r="3.6" /><path d="M4.8 20c.9-3.6 3.7-5.4 7.2-5.4s6.3 1.8 7.2 5.4" /></>,
  payment: <><rect x="3.5" y="6" width="17" height="12.5" rx="3" /><path d="M3.5 10.5h17M7.5 14.8h3" /></>,
  claim: <path d="M4.5 11h15v8.5h-15zM3.5 7.5h17V11h-17zM12 7.5v12M12 7.5c-1.2-3.6-5.5-4-5.5-1.5 0 1.5 2.5 1.5 5.5 1.5Zm0 0c1.2-3.6 5.5-4 5.5-1.5 0 1.5-2.5 1.5-5.5 1.5Z" />,
  feature: <path d="M9 17.5h6M10 20.5h4M12 3.5a6 6 0 0 0-3.6 10.8c.6.5.9 1 1 1.7h5.2c.1-.7.4-1.2 1-1.7A6 6 0 0 0 12 3.5Z" />,
}
const svg = (p: JSX.Element, cls = 'dsh-i') => (
  <svg className={cls} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{p}</svg>
)
const PLUS = <path d="M12 5.5v13M5.5 12h13" />
const UP = <path d="M12 19V5.5M6.5 11 12 5.5l5.5 5.5" />
const PIC = <><rect x="4" y="5" width="16" height="14" rx="3" /><circle cx="9" cy="10" r="1.6" /><path d="m4.5 17 4.8-4.3 3.2 2.7 3-2.6 4 3.7" /></>

// 时间都按全站的 UTC+8 走（见 api/utils 头注）/ everything in the site's UTC+8
const dayKey = (d: Date) => fmtStamp(d, { year: 'always' })
const hm = (d: Date) => fmtStamp(d, { clock: 'hm', year: 'never' }).slice(-5)
function dayLabel(d: Date, t: TFn): string {
  const now = new Date()
  if (dayKey(d) === dayKey(now)) return t('acc2.su.today')
  if (dayKey(d) === dayKey(new Date(now.getTime() - 864e5))) return t('acc2.su.yday')
  return mdOf(d, t)
}
// 日期照样稿写成「12 月 18 日」（不是年份的话带上年）；仍按全站的 UTC+8 取年月日
// Dates read "Dec 18"-style per locale as in the sample (with the year when it isn't this year), still in UTC+8.
function mdOf(d: Date, t: TFn): string {
  const parts = fmtStamp(d).split("-").map(Number)
  const [y, m, dd] = parts.length === 3 ? parts : [0, parts[0], parts[1]]
  return y ? t("acc2.su.ymd", { y, m, d: dd }) : t("acc2.su.md", { m, d: dd })
}
const isStaff = (r: Pick<TicketReply, 'authorRole'>) => r.authorRole !== 'user'

// 状态点 + 状态词 / status dot + word
function Status({ s, t }: { s: TicketStatus; t: TFn }) {
  return <span className={'dsh-su-s dsh-is-' + s}><i aria-hidden="true" />{t(`tickets.status.${s}`)}</span>
}
// 分类与优先级：普通优先级不写（它是默认值）/ category and priority; "normal" isn't shown
function Tags({ c, p, t }: { c: TicketCategory; p: TicketPriority; t: TFn }) {
  return (
    <>
      <span className="dsh-su-tag">{t(`tickets.category.${c}`)}</span>
      {p !== 'normal' && <span className={'dsh-su-tag' + (p === 'urgent' ? ' dsh-is-u' : '')}>{t(`tickets.priority.${p}`)}</span>}
    </>
  )
}
const Mark = () => <span className="dsh-su-mk"><img src="/logo-128.png" alt="" /></span>

// 待发的图：缩略图一排，传着的转圈，点 × 拿掉 / pending images: a row of thumbnails, spinning while uploading
function Pending({ s }: { s: TicketImagesState }) {
  const { t } = useTranslation()
  if (!s.items.length) return null
  return (
    <ul className="dsh-su-ps">
      {s.items.map((p) => (
        <li key={p.id} className={'dsh-su-p' + (p.key ? '' : ' dsh-is-up')}>
          <img src={p.preview} alt="" />
          {!p.key && <span className="sr-only" role="status">{t('tickets.images.uploading')}</span>}
          <button type="button" onClick={() => s.remove(p.id)} aria-label={t('tickets.images.remove')}><Ic n="x" /></button>
        </li>
      ))}
    </ul>
  )
}
// 隐藏的选图框 / the hidden file input
function useFilePick(s: TicketImagesState) {
  const ref = useRef<HTMLInputElement>(null)
  // accept 用 image/*：写死四种 MIME 在部分安卓上会弹文件管理器而不是相册。
  // accept="image/*": listing four MIME types opens a file manager instead of the gallery on some Android builds.
  const input = <input ref={ref} type="file" accept="image/*" multiple hidden onChange={(e) => { s.add(Array.from(e.target.files ?? [])); e.target.value = '' }} />
  return { input, open: () => ref.current?.click() }
}


export default function SupportPage() {
  const { t } = useTranslation()
  const { user } = useAuth()
  const { accounts } = useLive()
  const positions = usePositions()
  const [tickets, setTickets] = useState<TicketListItem[]>([])
  const [loading, setLoading] = useState(true)
  const [ticket, setTicket] = useState<Ticket | null>(null)
  const [opening, setOpening] = useState<string | null>(null)

  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(NARROW).matches)
  useEffect(() => {
    const mq = window.matchMedia?.(NARROW)
    if (!mq) return
    const on = () => setNarrow(mq.matches)
    mq.addEventListener?.('change', on)
    return () => mq.removeEventListener?.('change', on)
  }, [])

  // 提示：出错用警告色，成功（提交好了、重开了）用普通色；4 秒后自己消失
  // Notes: warnings for errors, plain for success; they clear after 4s.
  const [note, setNote] = useState<{ text: string; warn: boolean } | null>(null)
  const noteTimer = useRef(0)
  const say = (text: string, warn = true) => {
    setNote({ text, warn })
    window.clearTimeout(noteTimer.current)
    noteTimer.current = window.setTimeout(() => setNote(null), 4000)
  }
  useEffect(() => () => window.clearTimeout(noteTimer.current), [])
  const showError = (msg: string) => say(msg, true)

  // 新建表单与回复框各一组附图，互不串 / one set of pending images per composer
  const formImages = useTicketImages(showError)
  const replyImages = useTicketImages(showError)

  const loadTickets = async () => {
    try {
      setTickets(await ticketApi.list())
    } catch {
      showError(t('common.error'))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { void loadTickets() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // 列表按最后动静排，最新的在上 / most recent activity first
  const sorted = tickets.slice().sort((a, b) => (parseTime(b.updatedAt)?.getTime() ?? 0) - (parseTime(a.updatedAt)?.getTime() ?? 0))

  const open = async (id: string | null) => {
    // 换一张工单时丢掉回复框里没发的图和字，免得跟着发到另一张去。
    // Switching tickets drops the unsent reply text and images so they can't ride along into another ticket.
    if (!id) { replyImages.clear(); setReplyText(''); setTicket(null); return }
    if (ticket?.id === id) return
    setOpening(id)
    try {
      const tk = await ticketApi.get(id)
      replyImages.clear()
      setReplyText('')
      setTicket(tk)
    } catch {
      showError(t('common.error'))
    } finally {
      setOpening(null)
    }
  }

  // 通知里的深链：?ticket=<id> 直接打开那条工单。取不到（被删、不是自己的）就静静留在列表。
  // 只删 ticket 这一个键，不清空整个查询串。
  // Deep link: ?ticket=<id> opens that thread; a miss quietly leaves the list. Only the ticket key is removed.
  const [searchParams, setSearchParams] = useSearchParams()
  const deep = useRef(searchParams.get('ticket'))
  useEffect(() => {
    const id = deep.current
    if (!id) return
    const next = new URLSearchParams(searchParams)
    next.delete('ticket')
    setSearchParams(next, { replace: true })
    ticketApi.get(id).then((tk) => setTicket(tk)).catch(() => {})
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // 宽屏上默认打开最近的那张（读一次详情，不改任何东西）/ wide screens open the most recent ticket (a read only)
  const auto = useRef(false)
  useEffect(() => {
    if (auto.current || loading || narrow || ticket || deep.current || !sorted.length) return
    auto.current = true
    void open(sorted[0].id)
  }) // eslint-disable-line react-hooks/exhaustive-deps

  // ---------- 回复 / reply ----------
  const [replyText, setReplyText] = useState('')
  const [replying, setReplying] = useState(false)
  const canSendReply = (!!replyText.trim() || replyImages.keys.length > 0) && !replyImages.uploading
  // 关掉的工单：回复即重开（后端拒绝不带 reopen 的回复）/ closed tickets: replying reopens them
  const handleReply = async () => {
    if (!ticket || !canSendReply || replying) return
    const closed = ticket.status === 'closed'
    setReplying(true)
    try {
      const tk = await ticketApi.reply(ticket.id, replyText.trim(), closed, replyImages.keys)
      setTicket(tk)
      setReplyText('')
      replyImages.clear()
      if (closed) say(t('acc2.su.reopened'), false)
      void loadTickets()
    } catch {
      showError(t('common.error'))
    } finally {
      setReplying(false)
    }
  }
  const onReplyKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // 电脑上回车发送、Shift+回车换行；手机上回车就是换行 / Enter sends on desktop; phones keep Enter as newline
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !narrow) {
      e.preventDefault()
      void handleReply()
    }
  }

  // ---------- 提交工单 / new ticket ----------
  const [newFrom, setNewFrom] = useState<HTMLElement | null>(null)
  const [title, setTitle] = useState('')
  const [category, setCategory] = useState<TicketCategory>('technical')
  const [body, setBody] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const draft = !!(title || body || formImages.items.length)
  // 找客服升级 / 续费来的：弹窗换成对应的标题，顶上多一张试用卡 / came to upgrade or renew: own heading, trial card on top
  const [ask, setAsk] = useState<'up' | 'renew' | null>(null)
  const openNew = (el: HTMLElement, c?: TicketCategory) => { if (c) { setCategory(c); setAsk(null) } setNewFrom(el) }
  const newRef = useRef<HTMLButtonElement>(null)
  const wantsUpgrade = searchParams.has('upgrade')
  useEffect(() => {
    if (!wantsUpgrade) return
    clearUpgradeIntent()
    const next = new URLSearchParams(searchParams)
    next.delete('upgrade')
    setSearchParams(next, { replace: true })
    const kind = user?.plan === 'PRO' && !user.planIsTrial ? 'renew' : 'up'
    setAsk(kind)
    // 正写着别的工单就不动它的字 / never overwrite a ticket already being written
    if (!draft) { setCategory('payment'); setTitle(t(`upgrade.ask.${kind}T`)); setBody(t(`upgrade.ask.${kind}B`)) }
    setNewFrom(newRef.current)
  }, [wantsUpgrade]) // eslint-disable-line react-hooks/exhaustive-deps
  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!title.trim() || (!body.trim() && !formImages.keys.length) || formImages.uploading || submitting) return
    setSubmitting(true)
    try {
      const tk = await ticketApi.create({ title: title.trim(), category, body: body.trim(), images: formImages.keys })
      formImages.clear()
      setTitle('')
      setBody('')
      setCategory('technical')
      setAsk(null)
      setNewFrom(null)
      replyImages.clear()
      setReplyText('')
      setTicket(tk)
      say(t('acc2.su.sent'), false)
      void loadTickets()
    } catch {
      showError(t('common.error'))
    } finally {
      setSubmitting(false)
    }
  }

  // 每一类可以一键填进去的现成信息：账户、方案、持仓 / ready-made facts to insert per category
  const kindWord = (m?: number | null) => t(`acc2.bd.kind.${m === 2 ? 'real' : m === 1 ? 'contest' : 'demo'}`)
  const acctChips = accounts.slice(0, 2).map((a) => t('acc2.su.acct', {
    login: a.login, kind: kindWord(a.tradeMode),
    state: a.needsReverify ? t('acc2.su.needRe') : a.online ? t('acc2.su.connected') : t('acc2.su.offline'),
  }))
  const pos = positions[0]
  const posChip = pos ? t('acc2.su.pos', { sym: pos.symbol, side: pos.side === 'BUY' ? t('acc2.su.buy') : t('acc2.su.sell'), vol: pos.volume.toFixed(2) }) : null
  const until = parseTime(user?.planExpiresAt ?? null)
  const planChip = user?.plan ? (until ? t('acc2.su.planUntil', { plan: user.plan, d: fmtStamp(until, { year: 'always' }) }) : t('acc2.su.planNow', { plan: user.plan })) : null
  const chips: string[] =
    category === 'technical' ? [...acctChips.slice(0, 1), ...(posChip ? [posChip] : [])]
      : category === 'account' ? acctChips
      : category === 'payment' ? (planChip ? [planChip] : [])
      : []
  const bodyRef = useRef<HTMLTextAreaElement>(null)
  const insert = (s: string) => {
    setBody((b) => (b ? b.replace(/\s*$/, '\n') : '') + s + '\n')
    bodyRef.current?.focus()
  }

  // ---------- 对话：滚到底、输入条高度 / thread: scroll to the end, composer height ----------
  const msRef = useRef<HTMLOListElement>(null)
  const cRef = useRef<HTMLFormElement>(null)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const [scr, setScr] = useState(false)
  const [ch, setCh] = useState(78)
  const nReplies = ticket?.replies.length ?? 0
  useLayoutEffect(() => {
    const m = msRef.current
    if (m) m.scrollTop = m.scrollHeight
  }, [ticket?.id, nReplies])
  useLayoutEffect(() => {
    const ta = taRef.current
    if (ta) { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 148) + 'px' }
    if (cRef.current) setCh(cRef.current.offsetHeight)
  }, [replyText, replyImages.items.length, ticket?.id, ticket?.status])

  // 手机上打开一张工单：整屏推进来，锁住背后的页面，返回键退回列表
  // Phones: the thread slides in full screen, the page behind is locked, Back returns to the list.
  const full = narrow && !!ticket
  useBackToClose(full, () => void open(null))
  useEffect(() => {
    if (!full) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.body.classList.add('dsh-su-open')
    return () => { document.body.style.overflow = prev; document.body.classList.remove('dsh-su-open') }
  }, [full])

  // 对话：按天分段，同一个人一小时内连着说的并成一串，串尾才写时刻
  // Thread: day separators; consecutive replies by the same side within an hour form a run, time on the last.
  const thread: JSX.Element[] = []
  if (ticket) {
    let prevDay = ''
    let prevStaff: boolean | null = null
    ticket.replies.forEach((r, i) => {
      const d = parseTime(r.createdAt) ?? new Date(NaN)
      const staff = isStaff(r)
      const nx = ticket.replies[i + 1]
      const nd = nx ? parseTime(nx.createdAt) : null
      const end = !nx || isStaff(nx) !== staff || !nd || nd.getTime() - d.getTime() > 36e5 || dayKey(nd) !== dayKey(d)
      if (dayKey(d) !== prevDay) {
        thread.push(<li key={'d' + r.id} className="dsh-su-d num">{dayLabel(d, t)}</li>)
        prevDay = dayKey(d)
        prevStaff = null
      }
      const cont = prevStaff === staff
      thread.push(
        <li key={r.id} className={'dsh-su-m' + (staff ? '' : ' dsh-is-me') + (cont ? ' dsh-is-f' : '')}>
          {staff && <span className="dsh-su-av" aria-hidden="true">{!cont && <Mark />}</span>}
          <div>
            {staff && !cont && <p className="dsh-su-n">{t('tickets.staffLabel')}</p>}
            {!staff && <span className="sr-only">{t('acc2.su.me')}</span>}
            {r.body && <p className="dsh-su-b selectable">{r.body}</p>}
            <TicketImageGrid urls={r.images} count={r.imageCount} />
            {end && <time className="num" dateTime={r.createdAt}>{hm(d)}</time>}
          </div>
        </li>,
      )
      prevStaff = staff
    })
  }

  const closed = ticket?.status === 'closed'
  const created = ticket ? parseTime(ticket.createdAt) : null
  const replyPick = useFilePick(replyImages)
  const formPick = useFilePick(formImages)

  return (
    <div className="dsh dsh-su">
      <div className="dsh-su-g">
        {/* 左：工单 / left: tickets */}
        <section className="dsh-su-l" aria-label={t('tickets.listTitle')}>
          <header className="dsh-su-h">
            <div>
              <h1>{t('tickets.title')}</h1>
              {!loading && tickets.length > 0 && <p className="num">{t('acc2.su.count', { count: tickets.length })}</p>}
            </div>
            <button ref={newRef} type="button" className="dsh-su-new dsh-lq-go" aria-haspopup="dialog" aria-expanded={!!newFrom} onClick={(e) => openNew(e.currentTarget)}>
              {draft ? t('acc2.su.goOn') : t('tickets.newTicket')}
            </button>
          </header>
          {loading ? (
            <ul className="dsh-tile dsh-su-ul" aria-busy="true">
              {[52, 70, 44].map((w) => (
                <li key={w} className="dsh-su-sk" aria-hidden="true"><span style={{ width: w + '%', height: 17 }} /><span style={{ width: '84%', height: 13 }} /></li>
              ))}
            </ul>
          ) : tickets.length === 0 ? (
            <div className="dsh-tile dsh-su-0">
              <span className="dsh-su-0i" aria-hidden="true">{svg(<path d="M6 13h3.5l1.5 3h2l1.5-3H18M6 13v5.5A1.5 1.5 0 0 0 7.5 20h9a1.5 1.5 0 0 0 1.5-1.5V13l-2.6-7.2A1.5 1.5 0 0 0 14 5h-4a1.5 1.5 0 0 0-1.4.8L6 13Z" />)}</span>
              <b>{t('tickets.empty')}</b>
              <p>{t('acc2.su.emptyD')}</p>
            </div>
          ) : (
            <ul className="dsh-tile dsh-su-ul">
              {sorted.map((x) => {
                const lr = x.latestReply
                const at = parseTime(lr?.createdAt ?? x.updatedAt)
                return (
                  <li key={x.id}>
                    <button type="button" className={'dsh-su-r' + (opening === x.id ? ' dsh-is-busy' : '')} aria-current={ticket?.id === x.id ? 'true' : undefined} onClick={() => void open(x.id)}>
                      <span className="dsh-su-r1">
                        <b>{x.title}</b>
                        {at && <time className="num" dateTime={x.updatedAt}>{dayKey(at) === dayKey(new Date()) ? hm(at) : dayLabel(at, t)}</time>}
                      </span>
                      {/* 冒号随语言：中文、日文全角，其他半角加空格 / the colon follows the language */}
                      {lr && <span className="dsh-su-r2">{t('acc2.su.lastFrom', { who: isStaff(lr) ? t('acc2.su.staff') : t('acc2.su.me'), text: lr.body || t('tickets.images.preview') })}</span>}
                      <span className="dsh-su-r3"><Status s={x.status} t={t} /><Tags c={x.category} p={x.priority} t={t} /></span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          {/* 工单之外的联系方式：放在列表下面，工单才是这一页的主路径。
              Contact routes beyond tickets, below the list: filing a ticket stays the main path. */}
          <div className="dsh-su-f">
            <Link className="dsh-su-lk" to="/faq">{t('acc2.su.faq')}<Ic n="right" /></Link>
            <span>{t('social.findUs')}<SocialLinks size={19} /></span>
          </div>
        </section>

        {/* 右：对话；还没选工单就从分类开始 / right: the conversation, or start from a category */}
        <section className={'dsh-tile dsh-su-t' + (ticket ? '' : ' dsh-is-none') + (scr ? ' dsh-is-scr' : '') + (full ? ' dsh-is-full' : '')} aria-label={t('tickets.thread')}
          style={{ '--ch': ch + 'px' } as CSSProperties} {...(ticket ? replyImages.dropProps : {})}>
          {!ticket ? (
            !loading && (
              <div className="dsh-su-st">
                <h2>{t('acc2.su.startT')}</h2>
                <p>{t('acc2.su.startD')}</p>
                <div>
                  {CATEGORY_OPTIONS.map((k) => (
                    <button key={k} type="button" aria-haspopup="dialog" onClick={(e) => openNew(e.currentTarget, k)}>
                      {svg(CAT_IC[k])}<b>{t(`tickets.category.${k}`)}</b><small>{t(`acc2.su.hint.${k}`)}</small>
                    </button>
                  ))}
                </div>
              </div>
            )
          ) : (
            <>
              <header className="dsh-su-th">
                <button type="button" className="dsh-su-bk dsh-lq-btn" onClick={() => void open(null)} aria-label={t('acc2.su.back')}><Ic n="left" /></button>
                <div>
                  <h2>{ticket.title}</h2>
                  <p>
                    <Status s={ticket.status} t={t} /><Tags c={ticket.category} p={ticket.priority} t={t} />
                    {created && <span className="num">{t('tickets.openedAt')} {mdOf(created, t)} {hm(created)}</span>}
                  </p>
                </div>
              </header>
              <ol ref={msRef} className="dsh-su-ms" tabIndex={0} aria-label={t('acc2.su.msgs')} onScroll={(e) => setScr(e.currentTarget.scrollTop > 6)}>
                {ticket.replies.length === 0 ? <li className="dsh-su-d">{t('tickets.empty')}</li> : thread}
              </ol>
              <form ref={cRef} className="gl dsh-su-c" onSubmit={(e) => { e.preventDefault(); void handleReply() }}>
                {closed && <p className="dsh-su-cl">{t('acc2.su.closedNote')}</p>}
                <Pending s={replyImages} />
                <div className="dsh-su-cr">
                  <button type="button" className="dsh-su-add" onClick={replyPick.open} disabled={replying || replyImages.items.length >= MAX_TICKET_IMAGES}
                    aria-label={t('acc2.su.addPic')} title={t('acc2.su.picHint', { max: MAX_TICKET_IMAGES })}>{svg(PLUS)}</button>
                  {replyPick.input}
                  <textarea ref={taRef} rows={1} maxLength={5000} value={replyText} placeholder={t('acc2.su.replyPh')} aria-label={t('tickets.reply')}
                    onChange={(e) => setReplyText(e.target.value)} onPaste={replyImages.onPaste} onKeyDown={onReplyKey} />
                  <button type="submit" className={'dsh-su-go' + (closed ? ' dsh-is-w' : '') + (replying ? ' dsh-is-b' : '')} disabled={replying || !canSendReply}>
                    {closed ? t('acc2.su.sendReopen') : <>{svg(UP)}<span className="sr-only">{replyImages.uploading ? t('tickets.images.uploading') : t('acc2.su.send')}</span></>}
                  </button>
                </div>
              </form>
            </>
          )}
        </section>
      </div>

      {note && !newFrom && <p className={'gl dsh-su-toast' + (note.warn ? ' dsh-is-w' : '')} role={note.warn ? 'alert' : 'status'}>{note.text}</p>}

      {/* 提交工单：关掉不丢草稿 / new ticket; closing keeps the draft */}
      <Dlg open={!!newFrom} from={newFrom} onClose={() => setNewFrom(null)} busy={submitting} width={660} label={t('tickets.newTicket')} className="dsh-su-dlg">
        <div {...formImages.dropProps}>
          <header className="dsh-su-dh">
            <h2>{ask === 'up' ? t('nav.upgrade') : ask === 'renew' ? t('planExpiry.renew') : t('tickets.newTicket')}</h2>
            <button type="button" className="dsh-a2-x" onClick={() => setNewFrom(null)} aria-label={t('acc2.su.closeKeep')}><Ic n="x" /></button>
          </header>
          <form className="dsh-su-db" onSubmit={handleSubmit} noValidate>
            {ask === 'up' && <TrialOffer />}
            <div className="dsh-su-k" role="group" aria-label={t('acc2.su.catAria')}>
              {CATEGORY_OPTIONS.map((k) => (
                <button key={k} type="button" aria-pressed={category === k} onClick={() => setCategory(k)}>{svg(CAT_IC[k])}{t(`tickets.category.${k}`)}</button>
              ))}
            </div>
            <label className="dsh-su-lb" htmlFor="ticket-title">{t('tickets.form.title')}</label>
            <input id="ticket-title" className="dsh-su-i" value={title} maxLength={200} autoComplete="off" placeholder={t('tickets.form.titlePlaceholder')} onChange={(e) => setTitle(e.target.value)} />
            <label className="dsh-su-lb" htmlFor="ticket-body">{t('tickets.form.content')}</label>
            <textarea ref={bodyRef} id="ticket-body" className="dsh-su-i" rows={5} maxLength={5000} value={body}
              placeholder={category === 'follow_up' ? t('tickets.form.contentPlaceholder') : t(`acc2.su.hint.${category}`)}
              onChange={(e) => setBody(e.target.value)} onPaste={formImages.onPaste} />
            {chips.length > 0 && (
              <div className="dsh-su-chips">
                {chips.map((s) => <button key={s} type="button" disabled={body.includes(s)} onClick={() => insert(s)}>{svg(PLUS)}{s}</button>)}
              </div>
            )}
            <div className="dsh-su-z">
              <Pending s={formImages} />
              {formImages.items.length < MAX_TICKET_IMAGES && (
                <button type="button" className={'dsh-su-a' + (formImages.items.length ? '' : ' dsh-is-w')} onClick={formPick.open} disabled={submitting} aria-label={t('acc2.su.addPic')}>
                  {svg(PIC)}
                  {!formImages.items.length && <span>{t('acc2.su.addPic')}<small>{t('acc2.su.picHint', { max: MAX_TICKET_IMAGES })}</small></span>}
                </button>
              )}
              {formPick.input}
            </div>
            <p className="dsh-su-de" role="status">{note?.warn ? note.text : ''}</p>
            <button type="submit" className="dsh-btn dsh-primary" disabled={submitting || formImages.uploading || !title.trim() || (!body.trim() && !formImages.keys.length)}>
              {submitting && <i className="dsh-a2-spin" aria-hidden="true" />}
              {submitting ? t('tickets.form.submitting') : formImages.uploading ? t('tickets.images.uploading') : t('tickets.form.submit')}
            </button>
          </form>
        </div>
      </Dlg>
    </div>
  )
}
