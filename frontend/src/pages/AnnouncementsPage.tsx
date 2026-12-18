// 公告列表页（/announcements）。2026-12-18 起换成 2.0（components/inf2/Notices2）：带封面的置顶公告当头条，
// 其余按月份分组，未读带紫点；「全部已读」仍和铃铛里那颗是同一个接口。
// Announcement list (/announcements). Switched to the 2.0 layout on 2026-12-18: the pinned post with a cover
// leads, the rest are grouped by month, unread rows carry a violet dot; "mark all read" is still the bell's endpoint.
import { useTranslation } from 'react-i18next'
import { fmtDayShort } from '../api/utils'
import { useDocumentTitle } from '../utils/useDocumentTitle'
import { appTitle } from '../utils/routeTitle'
import Notices2 from '../components/inf2/Notices2'

export function fmtAnnDay(iso: string | null): string {
  return fmtDayShort(iso)
}

export default function AnnouncementsPage() {
  const { t } = useTranslation()
  useDocumentTitle(appTitle(t('announcements.title')))
  return (
    <div className="dsh dsh-info dsh-nt">
      <Notices2 />
    </div>
  )
}
