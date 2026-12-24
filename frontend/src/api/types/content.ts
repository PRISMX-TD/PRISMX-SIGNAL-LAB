// 公告、站内通知、工单、经济数据 / announcements, notifications, tickets, economic data
import type { PlatformStrategyBlockKind } from './strategy'

// ---------- 公告 / Announcements ----------
// 正文：2026-09-21 起新内容只有一种形态——一块 kind: 'rich'，textZh / textEn
// 里是一段受限 HTML（后台富文本框的产物，白名单见 utils/richText）。
// 前四种 kind 是之前的分块模型，保留只为读：库里已经存着的公告不该因为
// 换了编辑器就变成空白页，管理员下次打开并保存一次就并成一块 rich。
// The body: from 2026-09-21 new content has one shape only — a single
// kind: 'rich' block whose textZh / textEn hold restricted HTML (what the admin's
// rich-text box produces; the whitelist lives in utils/richText). The other four
// kinds are the older block model, kept for reading: rows already stored must not
// turn into blank pages because the editor changed, and one save collapses them.
export type AnnouncementBlockKind = PlatformStrategyBlockKind | 'rich'

export interface AnnouncementBlock {
  kind: AnnouncementBlockKind
  textZh: string
  textEn: string
  imageUrl: string
}
export interface Announcement {
  id: string
  titleZh: string
  titleEn: string
  summaryZh: string
  summaryEn: string
  blocks: AnnouncementBlock[]
  coverImageUrl: string
  pinned: boolean
  published: boolean
  // 发布后弹一张整图卡片。只对填了封面图的公告成立——弹窗主体就是那张图。
  // Show the cover image as a full-card modal after publishing; only meaningful
  // with a cover image, since the image is the popup.
  popup: boolean
  publishedAt: string | null
  createdAt: string
  updatedAt: string
  // 当前用户是否已读（管理端列表恒为 true）/ read by the current user (always true on the admin list)
  read: boolean
}

export interface AnnouncementList {
  items: Announcement[]
  unreadCount: number
  total: number
}

// 当前该弹的那条公告；没有可弹的就是 null。只带弹窗渲染要用的字段。
// The announcement to pop right now, or null. Only what the modal renders.
export interface AnnouncementPopup {
  id: string
  titleZh: string
  titleEn: string
  coverImageUrl: string
}

// 管理员新建 / 修改用；notify 只在本次把 published 翻到 true 时生效。
// Admin create/update payload; notify only acts when this request flips published to true.
export interface AnnouncementInput {
  titleZh: string
  titleEn: string
  summaryZh: string
  summaryEn: string
  blocks: AnnouncementBlock[]
  coverImageUrl: string
  pinned: boolean
  published: boolean
  notify: boolean
  // 没填封面图时后端会把它归一成 false —— 弹窗主体就是那张图。
  // Normalised to false by the backend without a cover image: the image is the popup.
  popup: boolean
}

// 站内通知（铃铛面板的「消息」段）。标题不在数据里——按 kind 取 i18n 文案，
// 后端刻意不存文案，否则切语言只对新通知生效。
// In-app notifications (the bell panel's "messages" section). No title in the
// data: it comes from `kind` via i18n. The backend deliberately stores no copy,
// otherwise switching language would only affect newly created rows.
export type NotificationKind = 'ticket_reply' | 'ticket_new' | 'comp_public_name' | 'support_reminder' | 'support_alert'
  | 'lucky_ticket' | 'lucky_ticket_expiring' | 'lucky_prize_delivered' | 'lucky_prize_cancelled'

export interface NotificationFeedItem {
  id: string
  kind: NotificationKind
  // 这件事发生在什么上面（工单标题等），作为副标题显示。
  // What it happened to (a ticket title, …), rendered as the subtitle.
  text: string
  link: string
  read: boolean
  createdAt: string
}

export interface NotificationFeed {
  items: NotificationFeedItem[]
  unreadCount: number
}

// 工单系统 / ticket system
// follow_up = 客服主动来信（rev 41），用户提交表单不提供这一项。
// follow_up = a letter opened by support staff (rev 41); never offered on the user form.
export type TicketCategory = 'account' | 'payment' | 'claim' | 'technical' | 'feature' | 'follow_up'
export type TicketPriority = 'low' | 'normal' | 'urgent'
export type TicketStatus = 'open' | 'in_progress' | 'closed'

export interface TicketReply {
  id: string
  authorId: string
  authorEmail: string
  authorRole: 'user' | 'support' | 'admin'
  // 工作人员昵称：只下发给工作人员视角（用户侧一律只显示「Signal Lab 客服」）；用户本人的回复为 null。
  // Staff nickname, sent to staff viewers only (users just see "Signal Lab Support"); null on user replies.
  authorName?: string | null
  // 内部备注：只有工作人员视角会收到 / internal note: only ever sent to staff
  internal?: boolean
  body: string
  // 附图的签名 URL（几小时后过期，别存）；签不出来的那几张只算进 imageCount。
  // 列表预览里 images 恒为空，只有 imageCount。
  // Signed image URLs (expire after a few hours; don't persist). Images that couldn't be
  // signed only count towards imageCount. List previews carry imageCount alone.
  images?: string[]
  imageCount?: number
  createdAt: string
}

export interface Ticket {
  id: string
  userId: string
  userEmail: string
  title: string
  category: TicketCategory
  priority: TicketPriority
  status: TicketStatus
  createdAt: string
  updatedAt: string
  replies: TicketReply[]
  // 指派（rev 41）：只在工作人员视角下有值 / assignment, staff view only
  assigneeId?: string | null
  assigneeName?: string | null
  // 提交人昵称，工作人员视角才有（快捷回复 {nickname} 用）/ submitter nickname, staff view only
  userNickname?: string | null
}

export interface TicketListItem {
  id: string
  userEmail: string
  title: string
  category: TicketCategory
  priority: TicketPriority
  status: TicketStatus
  updatedAt: string
  latestReply: TicketReply | null
  userId?: string | null
  assigneeId?: string | null
  assigneeName?: string | null
}

// ---- 经济数据面（2026-12-10，后端 services/fundamentals）/ Economic-data panel ----
export type FundBias = 'strong_bull' | 'bull' | 'neutral' | 'bear' | 'strong_bear' | 'insufficient'
export type FundSource = 'fred' | 'cftc' | 'gdelt' | 'fxssi' | 'calendar' | 'quotes'
export interface FundFactor {
  key: string
  // -1 ~ +1，正 = 对这个品种利多；null = 暂缺 / positive = bullish for the symbol; null = missing
  score: number | null
  weight: number
  detail: Record<string, number | string | null>
  asOf: string | null
  source: FundSource | null
}
export interface FundSymbol {
  symbol: string
  status: 'ok' | 'unsupported'
  score?: number | null
  bias?: FundBias
  coverage?: number
  factors?: FundFactor[]
  drivers?: { up: string[]; down: string[] }
}
export interface FundamentalsData {
  ready: boolean
  public: boolean
  updatedAt?: string
  symbols?: FundSymbol[]
  sourceStatus?: { fred: string | null; cftc: string | null; gdelt: string | null; calendar: boolean; quotes: string[] }
  credits?: { key: FundSource; name: string; url: string | null }[]
}
