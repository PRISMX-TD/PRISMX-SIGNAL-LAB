// 公告详情页（/announcements/:id）：单栏 760px 的文章版式。
// GET 详情的同时后端记已读；上一条 / 下一条来自同一份已发布清单。
//
// 正文是后台富文本框的产物，交给 RichText 按白名单解成 React 节点；2026-09-21
// 之前写的公告还是四种内容块，在 announcementRichBody 里现转成同一种形态，
// 详情页不必同时养两套渲染路径。
//
// 图片一律不裁切：封面图与正文里的图都按原图比例完整展示，最多缩到栏宽。
// 公告配图往往是一整张海报，切掉下半截等于把活动细则切掉。
//
// Announcement detail (/announcements/:id) as one 760px article column. Fetching
// the detail marks it read on the backend; prev/next come from the same published
// list.
//
// The body is what the admin's rich-text box produced, handed to RichText to be
// parsed into React nodes against a whitelist. Posts written before 2026-09-21 are
// still four kinds of content block and are converted on the fly by
// announcementRichBody, so this page keeps only one rendering path.
//
// No image is ever cropped: the cover and any image in the body show in full at
// their own aspect ratio, scaled down only to fit the column. Announcement art is
// usually a whole poster, and cutting the bottom off cuts the terms off with it.
//
// 未登录访客也能打开（2026-12-07）：公告链接常被转发到群里。App.tsx 的 Protected 对这个
// 地址放行但不套 Layout，本页改走公开接口（裸 fetch、不带 token、不记已读），套一层轻量
// 公开外壳（2.0 的 PubChrome：logo、语言、登录/注册），不显示「全部公告」与上一条/下一条（列表要登录）。
// Logged-out visitors can open it too: announcement links get forwarded around. Protected
// lets this path through without Layout; the page then uses the public endpoint (bare fetch,
// no token, no read mark) inside a light public frame, without the list-based back link and
// prev/next (the list needs a login).
import { useAuth } from '../store/auth'
import Notice2 from '../components/inf2/Notice2'
import { PublicFrame } from '../components/msc2/PubChrome'

export default function AnnouncementPage() {
  const { isAuthed } = useAuth()
  // 2026-12-18 起正文换成 2.0（components/inf2/Notice2）；12-21 起没登录时的外壳也换成 2.0 公开页外壳（PubChrome）
  // 2.0 body since 12-18; from 12-21 the logged-out frame is the 2.0 public chrome too
  const body = <div className="dsh dsh-info dsh-nt"><Notice2 isAuthed={isAuthed} /></div>
  return isAuthed ? body : <PublicFrame authed={false}>{body}</PublicFrame>
}
