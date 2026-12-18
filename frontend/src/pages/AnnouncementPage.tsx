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
// 公开外壳（logo、语言、登录/注册），不显示「全部公告」与上一条/下一条（列表要登录）。
// Logged-out visitors can open it too: announcement links get forwarded around. Protected
// lets this path through without Layout; the page then uses the public endpoint (bare fetch,
// no token, no read mark) inside a light public frame, without the list-based back link and
// prev/next (the list needs a login).
import { type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useAuth } from '../store/auth'
import { currentLang, syncLanguage } from '../i18n'
import { localePath } from '../seo/meta'
import { legalLang } from '../utils/publicLang'
import Logo from '../components/Logo'
import LanguageMenu from '../components/LanguageMenu'
import Notice2 from '../components/inf2/Notice2'

// 未登录时的外壳：与公开比赛页同款的轻页头 + 法务页脚。语言切换只 syncLanguage，不写偏好。
// Logged-out frame: the public competition page's light header + legal footer. Switching
// language only calls syncLanguage and never persists a preference.
function PublicFrame({ children }: { children: ReactNode }) {
  const { t, i18n } = useTranslation()
  const lang = i18n.language ? currentLang() : 'zh'
  return (
    <div className="min-h-screen bg-ink-950 text-neutral-200">
      <header className="fixed inset-x-0 top-0 z-nav border-b border-white/[0.07] bg-ink-950/85 pt-[env(safe-area-inset-top)] backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-[1100px] items-center gap-3 px-4 sm:px-6">
          <Link to="/" className="flex min-w-0 items-center gap-2.5">
            <Logo size={28} />
            <span className="hidden font-display text-base font-bold tracking-tight text-white sm:inline">Signal Lab</span>
          </Link>
          <div className="ml-auto flex shrink-0 items-center gap-2 sm:gap-3">
            <LanguageMenu value={lang} onChoose={(l) => void syncLanguage(l)} />
            <Link to="/login" className="px-1.5 text-sm text-neutral-400 transition-colors hover:text-white">
              {t('landing.signIn')}
            </Link>
            <Link to="/login?mode=register" className="btn btn-primary h-9 px-3.5 text-sm">
              {t('competition.pub.signUp')}
            </Link>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-[1100px] px-4 pb-14 pt-[calc(5.5rem+env(safe-area-inset-top))] sm:px-6">
        {children}
      </main>
      <footer className="border-t border-white/[0.07]">
        <div className="mx-auto flex max-w-[1100px] flex-col gap-3 px-4 py-8 text-xs text-neutral-500 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <nav className="flex flex-wrap gap-x-5 gap-y-2">
            {(['terms', 'privacy', 'risk'] as const).map((d) => (
              <Link key={d} to={localePath(legalLang(lang), `/${d}`)} className="transition-colors hover:text-white">
                {t(`legal.${d}.title`)}
              </Link>
            ))}
          </nav>
          <p>© {new Date().getFullYear()} PRISMX · {t('landing.footerRights')}</p>
        </div>
      </footer>
    </div>
  )
}

export default function AnnouncementPage() {
  const { isAuthed } = useAuth()
  // 2026-12-18 起正文换成 2.0（components/inf2/Notice2）；没登录时的外壳不变
  // Switched to the 2.0 view on 2026-12-18; the logged-out frame is unchanged
  const body = <div className="dsh dsh-info dsh-nt"><Notice2 isAuthed={isAuthed} /></div>
  return isAuthed ? body : <PublicFrame>{body}</PublicFrame>
}
