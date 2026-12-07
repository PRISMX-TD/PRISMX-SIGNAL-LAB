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
import { useEffect, useState, type ReactNode } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { announcementApi } from '../api/client'
import { PublicHttpError, publicGetJson } from '../api/publicCompetition'
import { useAuth } from '../store/auth'
import { currentLang, syncLanguage } from '../i18n'
import { localePath } from '../seo/meta'
import { legalLang } from '../utils/publicLang'
import Logo from '../components/Logo'
import LanguageMenu from '../components/LanguageMenu'
import { fmtStamp as fmtSiteStamp, localizeApiError, parseTime } from '../api/utils'
import { safeHttpUrl } from '../utils/safeUrl'
import { useDocumentTitle } from '../utils/useDocumentTitle'
import { appTitle } from '../utils/routeTitle'
import RichText from '../components/RichText'
import { announcementRichBody, imageSizeProps } from '../utils/richText'
import { SkeletonPage } from '../components/Skeleton'
import { useDelayedFlag } from '../utils/useDelayedFlag'
import type { Announcement } from '../api/types'

function fmtStamp(iso: string | null): string {
  const d = iso ? parseTime(iso) : null
  return d ? fmtSiteStamp(d, { clock: 'hm' }) : ''
}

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
  const body = <AnnouncementView isAuthed={isAuthed} />
  return isAuthed ? body : <PublicFrame>{body}</PublicFrame>
}

function AnnouncementView({ isAuthed }: { isAuthed: boolean }) {
  const { t, i18n } = useTranslation()
  // 后台内容只存中英两份：只有中文界面取中文，其余语言（含 ja / th / vi）取英文。
  // Admin content is stored in zh + en only: the zh UI reads zh, every other UI reads en.
  const isZh = !!i18n.language?.startsWith('zh')
  const pick = (zh: string, en: string) => (isZh ? zh || en : en || zh)
  const { id } = useParams<{ id: string }>()
  const [item, setItem] = useState<Announcement | null>(null)
  const [list, setList] = useState<Announcement[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!id) return
    let alive = true
    setLoading(true)
    setError(null)
    const load = isAuthed
      ? Promise.all([announcementApi.get(id), announcementApi.list().catch(() => null)])
      : publicGetJson<Announcement>(`/public/announcements/${encodeURIComponent(id)}`).then((a) => [a, null] as const)
    load
      .then(([a, l]) => {
        if (!alive) return
        setItem(a)
        setList(l ? l.items : [])
      })
      .catch((err: unknown) => {
        if (!alive) return
        // 公开接口 404 → 走下面的「公告不存在」文案；其余（429/5xx/断网）给通用提示。
        // Public 404 → the "not found" copy below; anything else gets the generic message.
        if (err instanceof PublicHttpError) setError(err.status === 404 ? null : t('common.loadFailed'))
        else if (!isAuthed) setError(t('common.networkError'))
        else setError(localizeApiError(err instanceof Error ? err.message : String(err)))
        setItem(null)
      })
      .finally(() => { if (alive) setLoading(false) })
    window.scrollTo({ top: 0 })
    return () => { alive = false }
  }, [id, isAuthed])

  const title = item ? pick(item.titleZh, item.titleEn) : ''
  useDocumentTitle(appTitle(title || t('announcements.title')))
  const showSkel = useDelayedFlag(loading)

  if (loading || showSkel) {
    return (
      <div className="ann-detail">
        {showSkel && <SkeletonPage cards={2} />}
      </div>
    )
  }
  if (error || !item) {
    return (
      <div className="ann-notfound">
        <p>{error || t('announcements.notFound')}</p>
        {isAuthed
          ? <Link to="/announcements" className="btn btn-ghost mt-5 inline-flex">{t('announcements.back')}</Link>
          : <Link to="/login" className="btn btn-ghost mt-5 inline-flex">{t('landing.signIn')}</Link>}
      </div>
    )
  }

  const summary = pick(item.summaryZh, item.summaryEn)
  const cover = safeHttpUrl(item.coverImageUrl)
  const index = list.findIndex((a) => a.id === item.id)
  const prev = index > 0 ? list[index - 1] : null
  const next = index >= 0 && index < list.length - 1 ? list[index + 1] : null

  return (
    <div className="ann-detail">
      {isAuthed && (
        <Link to="/announcements" className="guide-back">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6" /></svg>
          {t('announcements.back')}
        </Link>
      )}

      <header className="guide-detail-head">
        <h1 className="font-display-xl">{title}</h1>
        <div className="ann-meta">
          {item.pinned && <span className="ann-pin">{t('announcements.pinned')}</span>}
          <span>
            {t('announcements.publishedAt')} <time className="num" dateTime={item.publishedAt ?? undefined}>{fmtStamp(item.publishedAt ?? item.createdAt)}</time>
          </span>
        </div>
        {summary && <p className="lede">{summary}</p>}
      </header>

      <article className="ann-body">
        {cover && <img src={cover} alt={title} className="ann-cover" {...imageSizeProps(cover)} />}
        <RichText html={announcementRichBody(item.blocks, isZh ? 'zh' : 'en')} />
      </article>

      {(prev || next) && (
        <nav className="guide-pager" aria-label={`${t('announcements.prev')} / ${t('announcements.next')}`}>
          {prev ? (
            <Link to={`/announcements/${prev.id}`} className="card glass prev">
              <span className="cap">{t('announcements.prev')}</span>
              <b className="font-display">{pick(prev.titleZh, prev.titleEn)}</b>
            </Link>
          ) : <span />}
          {next ? (
            <Link to={`/announcements/${next.id}`} className="card glass next">
              <span className="cap">{t('announcements.next')}</span>
              <b className="font-display">{pick(next.titleZh, next.titleEn)}</b>
            </Link>
          ) : <span />}
        </nav>
      )}
    </div>
  )
}
