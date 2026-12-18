// 财经日历（用户端，2026-11-21 对登录用户开放）：和管理台同一份数据，只读。入口在仪表盘的
// 「今日财经」卡片、手机「其他」面板和电脑的用户菜单。
// 2026-12-18 起换成 2.0 版（components/inf2/Calendar2）；管理台还是原来的 EconCalendarPanel。
// The economic calendar for users: the same data as the admin console, read-only. Reached from
// the dashboard today card, the mobile More sheet and the desktop user menu.
// Since 2026-12-18 it is the 2.0 version (components/inf2/Calendar2); the admin console keeps EconCalendarPanel.
import { useTranslation } from 'react-i18next'
import { LOCALE_TAG, currentLang } from '../i18n'
import Calendar2 from '../components/inf2/Calendar2'

export default function CalendarPage() {
  const { t } = useTranslation()
  // 手机上页面顶部写今天的日期和页名（样稿的 m-head）；电脑上只给读屏 / phones show today's date and the page name; desktop keeps it for screen readers
  const d = new Date()
  const loc = LOCALE_TAG[currentLang()]
  const date = /^zh/.test(loc)
    ? `${d.getMonth() + 1} 月 ${d.getDate()} 日 · 星期${'日一二三四五六'.charAt(d.getDay())}`
    : d.toLocaleDateString(loc, { month: 'long', day: 'numeric', weekday: 'long' })
  return (
    <div className="dsh dsh-info">
      <div className="dsh-fc-mh">
        <p>{date}</p>
        <h1>{t('nav.calendar')}</h1>
      </div>
      <Calendar2 />
    </div>
  )
}
