// 2.0 公告详情（样稿 03 页面样稿/公告.html 的详情态）：左边一条返回，中间 760 宽的文章，右边「其他公告」。
// 打开详情的同时后端记已读（和原来一样）；没登录走公开接口、不记已读、不显示返回 / 上下条 / 其他公告。
// 图片一律不裁：封面按原图比例完整显示；竖长的海报放在黑底上、按高度收住，点开看大图。
// 正文仍然交给 RichText（白名单解析、旧公告的内容块现转），排版类名照旧是 ann-rich。
// 2.0 announcement detail: back rail, a 760px article, "other announcements" on the right. Fetching marks
// it read on the backend as before; logged-out visitors use the public endpoint with no list-based links.
// Images are never cropped; a tall poster sits on black, capped by height, and opens full size on click.
// The body still goes through RichText (whitelist, legacy blocks converted); its typography class stays ann-rich.
import { useEffect, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { announcementApi } from '../../api/client'
import { PublicHttpError, publicGetJson } from '../../api/publicCompetition'
import { fmtStamp as fmtSiteStamp, localizeApiError, parseTime } from '../../api/utils'
import { safeHttpUrl } from '../../utils/safeUrl'
import { useDocumentTitle } from '../../utils/hooks/useDocumentTitle'
import { appTitle } from '../../utils/routeTitle'
import RichText from '../ui/RichText'
import { announcementRichBody, imageSizeProps } from '../../utils/richText'
import { useDelayedFlag } from '../../utils/hooks/useDelayedFlag'
import type { Announcement } from '../../api/types'
import Ic from '../dash2/Ic'
import Dlg, { XBtn } from './Dlg'
import { copyToClipboard } from '../ui/Copyable'
import { NtEmptyIcon, usePick } from './Notices2'

function fmtStamp(iso: string | null, clock = true): string {
  const d = iso ? parseTime(iso) : null
  // 正文的发布时间写全年份（样稿 2026-12-17 10:00）；侧栏短日期照旧 / the article stamp carries the year (as in the sample); the rail's short dates don't
  return d ? fmtSiteStamp(d, clock ? { clock: 'hm', year: 'always' } : {}) : ''
}

const LINK_PATH = 'M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1'

export default function Notice2({ isAuthed }: { isAuthed: boolean }) {
  const { t } = useTranslation()
  const { isZh, pick } = usePick()
  const { id } = useParams<{ id: string }>()
  const [item, setItem] = useState<Announcement | null>(null)
  const [list, setList] = useState<Announcement[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // 复制结果：成功打勾、失败说明一句（以前失败也显示「已复制」）/ copy result: tick on success, a note on failure (it used to claim success)
  const [copied, setCopied] = useState<false | 'ok' | 'fail'>(false)
  const [tall, setTall] = useState(false)
  const [ratio, setRatio] = useState(1)
  const [zoom, setZoom] = useState(false)
  const coverBtn = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!id) return
    let alive = true
    setLoading(true)
    setError(null)
    setTall(false)
    setZoom(false)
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
        // 公开接口 404 → 「公告不存在」；其余（429/5xx/断网）给通用提示
        // Public 404 → the "not found" copy; anything else gets the generic message
        if (err instanceof PublicHttpError) setError(err.status === 404 ? null : t('common.loadFailed'))
        else if (!isAuthed) setError(t('common.networkError'))
        else setError(localizeApiError(err instanceof Error ? err.message : String(err)))
        setItem(null)
      })
      .finally(() => { if (alive) setLoading(false) })
    window.scrollTo({ top: 0 })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, isAuthed])

  useEffect(() => {
    if (!copied) return
    const h = window.setTimeout(() => setCopied(false), 1800)
    return () => window.clearTimeout(h)
  }, [copied])

  const title = item ? pick(item.titleZh, item.titleEn) : ''
  useDocumentTitle(appTitle(title || t('announcements.title')))
  const showSkel = useDelayedFlag(loading)

  const rail = isAuthed ? (
    <div className="dsh-nt-rail">
      <Link to="/announcements" className="dsh-link"><Ic n="left" />{t('announcements.back')}</Link>
    </div>
  ) : <span />

  if (loading || showSkel) {
    return (
      <div className={`dsh-nt-d${isAuthed ? '' : ' dsh-pub'}`} aria-busy="true">
        {rail}
        {showSkel ? (
          <div className="dsh-nt-a">
            <span className="dsh-nt-skb" style={{ width: '82%', height: 44 }} />
            <span className="dsh-nt-skb" style={{ width: '40%', height: 16, marginTop: 20 }} />
            <span className="dsh-nt-skb" style={{ width: '100%', height: 280, marginTop: 30, borderRadius: 28 }} />
          </div>
        ) : <span />}
      </div>
    )
  }
  if (error || !item) {
    return (
      <div className="dsh-tile dsh-nt-0 dsh-nt-miss">
        <NtEmptyIcon />
        <b>{error || t('announcements.notFound')}</b>
        {isAuthed
          ? <Link to="/announcements" className="dsh-tbtn">{t('announcements.back')}</Link>
          : <Link to="/login" className="dsh-tbtn">{t('landing.signIn')}</Link>}
      </div>
    )
  }

  const summary = pick(item.summaryZh, item.summaryEn)
  const cover = safeHttpUrl(item.coverImageUrl)
  const index = list.findIndex((a) => a.id === item.id)
  const prev = index > 0 ? list[index - 1] : null
  const next = index >= 0 && index < list.length - 1 ? list[index + 1] : null
  const others = list.filter((a) => a.id !== item.id).slice(0, 4)
  const size = cover ? imageSizeProps(cover) : {}

  const copy = () => {
    const url = window.location.href
    void copyToClipboard(url).then((ok) => setCopied(ok ? 'ok' : 'fail'))
  }

  return (
    <div className={`dsh-nt-d${isAuthed ? '' : ' dsh-pub'}`}>
      {rail}
      <article className="dsh-nt-a">
        <h1 className={/^[「『“]/.test(title) ? 'dsh-hang' : undefined}>{title}</h1>
        <p className="dsh-nt-m">
          {item.pinned && <span className="dsh-nt-pin">{t('announcements.pinned')}</span>}
          <span>{t('announcements.publishedAt')} <time className="num" dateTime={item.publishedAt ?? undefined}>{fmtStamp(item.publishedAt ?? item.createdAt)}</time></span>
          <button type="button" className={`dsh-nt-cp${copied === 'ok' ? ' dsh-ok' : ''}`} onClick={copy}>
            <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={copied === 'ok' ? 'M5 12.5l4.5 4.5L19 7.5' : LINK_PATH} /></svg>
            <span aria-live="polite">{copied === 'ok' ? t('inf2.nt.copied') : copied === 'fail' ? t('inf2.nt.copyFail') : t('inf2.nt.copy')}</span>
          </button>
        </p>
        {summary && <p className="dsh-nt-s">{summary}</p>}
        {cover && (
          <button
            ref={coverBtn}
            type="button"
            className={`dsh-nt-f${tall ? ' dsh-tall' : ''}`}
            aria-label={t('inf2.nt.zoom')}
            onClick={() => setZoom(true)}
          >
            {tall && <img className="dsh-nt-w" src={cover} alt="" aria-hidden="true" />}
            <img
              className="dsh-nt-i"
              src={cover}
              alt={title}
              width={size.width}
              height={size.height}
              onLoad={(e) => {
                const im = e.currentTarget
                if (!im.naturalWidth) return
                setRatio(im.naturalWidth / im.naturalHeight)
                setTall(im.naturalHeight > im.naturalWidth)
              }}
            />
          </button>
        )}
        <div className="dsh-nt-b">
          <RichText html={announcementRichBody(item.blocks, isZh ? 'zh' : 'en')} />
        </div>
        {(prev || next) && (
          <nav className="dsh-nt-p" aria-label={`${t('announcements.prev')} / ${t('announcements.next')}`}>
            {prev ? (
              <Link to={`/announcements/${prev.id}`} className="dsh-tile">
                <small><Ic n="left" />{t('announcements.prev')}</small>
                <b>{pick(prev.titleZh, prev.titleEn)}</b>
              </Link>
            ) : <span />}
            {next ? (
              <Link to={`/announcements/${next.id}`} className="dsh-tile dsh-n">
                <small>{t('announcements.next')}<Ic n="right" /></small>
                <b>{pick(next.titleZh, next.titleEn)}</b>
              </Link>
            ) : <span />}
          </nav>
        )}
      </article>
      {isAuthed && others.length > 0 ? (
        <aside className="dsh-nt-o" aria-label={t('inf2.nt.others')}>
          <h2>{t('inf2.nt.others')}</h2>
          <ul>
            {others.map((x) => (
              <li key={x.id}>
                <Link to={`/announcements/${x.id}`}>
                  {!x.read && <i className="dsh-nt-dot"><span className="sr-only">{t('announcements.unread')}</span></i>}
                  {pick(x.titleZh, x.titleEn)}
                  <small className="num">{fmtStamp(x.publishedAt ?? x.createdAt, false)}</small>
                </Link>
              </li>
            ))}
          </ul>
        </aside>
      ) : <span />}
      {cover && (
        <Dlg
          open={zoom}
          onClose={() => setZoom(false)}
          from={coverBtn.current}
          label={title}
          className="dsh-nt-z"
          width={Math.round(Math.min(1400, (window.innerHeight - 24) * ratio))}
        >
          <img src={cover} alt={title} />
          <XBtn label={t('common.close')} onClick={() => setZoom(false)} />
        </Dlg>
      )}
    </div>
  )
}
