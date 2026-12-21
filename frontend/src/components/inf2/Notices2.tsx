// 2.0 公告列表（样稿 03 页面样稿/公告.html）：内容是主角。带封面的置顶公告放最上面一大张，
// 封面按原图比例完整显示、不裁；其余的置顶公告紧跟着一组，再往下按月份分组、日期写成大号日子。
// 未读用紫点。「全部已读」和铃铛里那颗是同一个接口（站内通知和公告一起清），行为和原来一样。
// 2.0 announcement list: the pinned post with a cover leads as one big card (cover shown whole, never
// cropped); other pinned posts follow as a group, then the rest grouped by month. Unread = violet dot.
// "Mark all read" is the bell's endpoint (feed + announcements together), unchanged.
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Trans, useTranslation } from 'react-i18next'
import { announcementApi, notificationApi } from '../../api/client'
import { useLive } from '../../store/live'
import { SITE_TZ, fmtStamp, localizeApiError, parseTime } from '../../api/utils'
import { LOCALE_TAG, currentLang } from '../../i18n'
import { safeHttpUrl } from '../../utils/safeUrl'
import type { Announcement } from '../../api/types'
import Ic from '../dash2/Ic'

export function NtEmptyIcon() {
  return (
    <span className="dsh-nt-eic" aria-hidden="true">
      {/* 样稿的空状态：一颗不带底的铃铛 / the sample's empty state: a bare bell */}
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2.2h-15L6 16ZM10 20.5a2 2 0 0 0 4 0" />
      </svg>
    </span>
  )
}

/** 后台内容只存中英两份：中文界面取中文，其余语言取英文 / zh UI reads zh, every other UI reads en */
export function usePick() {
  const { i18n } = useTranslation()
  const isZh = !!i18n.language?.startsWith('zh')
  return { isZh, pick: (zh: string, en: string) => (isZh ? zh || en : en || zh) }
}

export default function Notices2() {
  const { t } = useTranslation()
  const { pick } = usePick()
  const [items, setItems] = useState<Announcement[] | null>(null)
  const [unread, setUnread] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [readingAll, setReadingAll] = useState(false)
  const [seq, setSeq] = useState(0)
  const { refreshNotifications } = useLive()

  // 一键已读与铃铛面板里那颗按钮是同一个接口：站内通知与已发布公告一起清。乐观更新，失败就把列表拉回来。
  // Same endpoint as the bell's button: clears the feed and announcements together. Optimistic, refetch on failure.
  const markAllRead = async () => {
    if (readingAll) return
    setReadingAll(true)
    const before = items
    setUnread(0)
    setItems((prev) => (prev ? prev.map((a) => ({ ...a, read: true })) : prev))
    try {
      await notificationApi.readAll()
      // 这一按同时清掉了站内通知，铃铛得知道 / the same press cleared the feed; tell the bell
      refreshNotifications()
    } catch (err: unknown) {
      setItems(before)
      announcementApi.list().then((res) => { setItems(res.items); setUnread(res.unreadCount) }).catch(() => {})
      setError(localizeApiError(err instanceof Error ? err.message : String(err)))
    } finally {
      setReadingAll(false)
    }
  }

  useEffect(() => {
    let alive = true
    setError(null)
    announcementApi
      .list()
      .then((res) => {
        if (!alive) return
        setItems(res.items)
        setUnread(res.unreadCount)
      })
      .catch((err: unknown) => {
        if (alive) setError(localizeApiError(err instanceof Error ? err.message : String(err)))
      })
    return () => { alive = false }
  }, [seq])

  const loc = LOCALE_TAG[currentLang()]
  const fmt = useMemo(() => ({
    day: new Intl.DateTimeFormat(loc, { day: 'numeric', timeZone: SITE_TZ }),
    wk: new Intl.DateTimeFormat(loc, { weekday: 'short', timeZone: SITE_TZ }),
    // 中文、日文写「12月」，别的语言写月份名 / zh and ja read 12月, others the month name
    mo: new Intl.DateTimeFormat(loc, { month: /^(zh|ja)/.test(loc) ? 'numeric' : 'long', timeZone: SITE_TZ }),
    md: new Intl.DateTimeFormat(loc, { month: 'short', timeZone: SITE_TZ }),
    // 年份只写数字（样稿「2026」，不写「2026年」）/ the year as bare digits
    yr: new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: SITE_TZ }),
    key: new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', timeZone: SITE_TZ }),
  }), [loc])
  const when = (a: Announcement) => parseTime(a.publishedAt ?? a.createdAt)

  // 带封面的第一条置顶当头条；其余置顶一组；剩下的按月份 / lead, other pinned, then by month
  const groups = useMemo(() => {
    if (!items) return null
    const lead = items.find((a) => a.pinned && safeHttpUrl(a.coverImageUrl)) ?? null
    const rest = items.filter((a) => a !== lead)
    const pinned = rest.filter((a) => a.pinned)
    const byMonth: { key: string; d: Date | null; list: Announcement[] }[] = []
    const dated = rest.filter((a) => !a.pinned).sort((a, b) => (when(b)?.getTime() ?? 0) - (when(a)?.getTime() ?? 0))
    for (const a of dated) {
      const d = when(a)
      const key = d ? fmt.key.format(d) : '-'
      const last = byMonth[byMonth.length - 1]
      if (last && last.key === key) last.list.push(a)
      else byMonth.push({ key, d, list: [a] })
    }
    return { lead, pinned, byMonth }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, fmt])

  // 置顶那组不按月份排，日子下面写月份而不是星期 / the pinned group is not by month, so it shows the month under the day
  const row = (a: Announcement, withMonth = false) => {
    const d = when(a)
    const cover = safeHttpUrl(a.coverImageUrl)
    const title = pick(a.titleZh, a.titleEn)
    const sum = pick(a.summaryZh, a.summaryEn)
    return (
      <li key={a.id}>
        <Link to={`/announcements/${a.id}`} className={`dsh-nt-r${a.read ? '' : ' dsh-new'}`}>
          <span className="dsh-nt-day num">{d && <><b>{fmt.day.format(d).replace(/\D+$/, '')}</b>{withMonth ? fmt.md.format(d) : fmt.wk.format(d)}</>}</span>
          <span className="dsh-nt-t">
            <b>
              {!a.read && <i className="dsh-nt-dot"><span className="sr-only">{t('announcements.unread')}</span></i>}
              {/* 在「置顶」那组里就不再重复标 / not repeated inside the pinned group */}
              {a.pinned && !withMonth && <span className="dsh-nt-pin">{t('announcements.pinned')}</span>}
              <span>{title}</span>
            </b>
            {sum && <small>{sum}</small>}
          </span>
          {cover && <span className="dsh-nt-th"><img src={cover} alt="" loading="lazy" /></span>}
          <Ic n="right" />
        </Link>
      </li>
    )
  }

  let body: ReactNode
  if (items == null && error) {
    body = (
      <div className="dsh-tile dsh-nt-0" role="alert">
        <NtEmptyIcon />
        <b>{t('inf2.nt.errTitle')}</b>
        <p>{error}</p>
        <button type="button" className="dsh-tbtn" onClick={() => setSeq((n) => n + 1)}>{t('common.retry')}</button>
      </div>
    )
  } else if (items == null || !groups) {
    body = (
      <div className="dsh-tile dsh-nt-lead dsh-nt-sk" aria-busy="true">
        <span className="dsh-nt-skb" style={{ aspectRatio: '16 / 9' }} />
        <div>
          <span className="dsh-nt-skb" style={{ width: '80%', height: 34 }} />
          <span className="dsh-nt-skb" style={{ width: '100%', height: 16 }} />
          <span className="dsh-nt-skb" style={{ width: '64%', height: 16 }} />
        </div>
      </div>
    )
  } else if (items.length === 0) {
    body = (
      <div className="dsh-tile dsh-nt-0">
        <NtEmptyIcon />
        <b>{t('announcements.empty')}</b>
        <p>{t('announcements.emptyHint')}</p>
      </div>
    )
  } else {
    const { lead, pinned, byMonth } = groups
    const ld = lead ? when(lead) : null
    body = (
      <>
        {lead && (
          <Link to={`/announcements/${lead.id}`} className="dsh-tile dsh-nt-lead">
            <span className="dsh-nt-cv"><img src={safeHttpUrl(lead.coverImageUrl)} alt="" /></span>
            <div>
              <p className="dsh-nt-m">
                <span className="dsh-nt-pin">{t('announcements.pinned')}</span>
                {ld && <time className="num" dateTime={lead.publishedAt ?? undefined}>{fmtStamp(ld, { clock: 'hm' })}</time>}
                {!lead.read && <><i className="dsh-nt-dot" />{t('announcements.unread')}</>}
              </p>
              <h2 className={/^[「『“]/.test(pick(lead.titleZh, lead.titleEn)) ? 'dsh-hang' : undefined}>{pick(lead.titleZh, lead.titleEn)}</h2>
              {(lead.summaryZh || lead.summaryEn) && <p>{pick(lead.summaryZh, lead.summaryEn)}</p>}
              <span className="dsh-nt-go">{t('inf2.nt.read')}<Ic n="right" /></span>
            </div>
          </Link>
        )}
        {pinned.length > 0 && (
          <section className="dsh-nt-mo">
            <h2><b>{t('announcements.pinned')}</b></h2>
            <ol className="dsh-tile">{pinned.map((a) => row(a, true))}</ol>
          </section>
        )}
        {byMonth.map((m) => (
          <section key={m.key} className="dsh-nt-mo">
            <h2>{m.d ? <><b className="num">{/^zh/.test(loc) ? fmt.mo.format(m.d).replace(/\s*月$/, ' 月') : fmt.mo.format(m.d)}</b><span className="num">{fmt.yr.format(m.d)}</span></> : <b>—</b>}</h2>
            <ol className="dsh-tile">{m.list.map((a) => row(a))}</ol>
          </section>
        ))}
      </>
    )
  }

  return (
    <>
      <header className="dsh-nt-h">
        <h1>{t('announcements.title')}</h1>
        {unread > 0 && (
          <>
            <p><Trans i18nKey="inf2.nt.unreadB" values={{ n: unread }} components={{ b: <b className="num" /> }} /></p>
            <button type="button" className="dsh-tbtn" onClick={() => void markAllRead()} disabled={readingAll}>
              {t('notifPanel.markAllRead')}
            </button>
          </>
        )}
      </header>
      {error && items != null && <div className="dsh-nt-err" role="alert">{error}</div>}
      {body}
    </>
  )
}
