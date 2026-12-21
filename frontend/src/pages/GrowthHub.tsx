// 「竞技场」外壳（2026-11-02 前叫「成长」）：成就（等级勋章）/ 排行榜 / 交易比赛 / 幸运轮盘 四页共用的一个页头 + 页签。
//
// 2026-09-07 起顶栏只留一个「成长」入口，三页各自的路由（/achievements、
// /leaderboard、/competitions）全部保留，只是都套进这个壳里、由 tab 决定高亮
// 哪个页签——站内既有链接（用户菜单的等级药丸、仪表盘胜率卡）一条不用改。
// 三页原来各自的页标题已撤掉，否则会出现「壳标题 + 页签 + 页内标题」三层。
//
// 2026-10-22 起加入第四页：幸运轮盘（/lucky，开关 luckyWheelVisible）。
//
// 页签按各自的内测开关显隐（与 Layout / UserMenu 的入口门控同一套判断）；
// 直接打 URL 进了一个开关未开的页，页面自己会退化成一条内测提示（各页的
// forbidden 分支），这里不拦。不足两个可见页签时不画页签条。
//
// 2026-12 换成 2.0（样稿 03 页面样稿/竞技场.html）：四个页签是左上角一条分段胶囊，右边放这一页的次要动作
// （等级勋章页是「查看我的公开主页」；其他页签要放工具时挂进 #dsh-ar-tools）；不再限宽 1100，跟全站内容区一样宽。
// 标题在桌面上只给读屏（页签已经说明在哪），手机上显示「竞技场」，次要动作在它右边。
//
// The "Growth" shell: one header + one tab strip shared by achievements (level &
// badges), leaderboard, competitions and (since 2026-10-22) the lucky wheel. Since 2026-09-07 the top nav carries a
// single "Growth" entry; the three routes are kept as-is and simply render
// inside this shell, with `tab` picking the highlighted segment — so no
// existing in-app link (user-menu level chip, dashboard win-rate card) had to
// change. The pages' own titles were removed to avoid a three-deep
// shell-title / tabs / page-title stack.
//
// Tabs show or hide per the three beta switches (the same checks Layout /
// UserMenu use for entry points); a direct URL into a switched-off page is
// left to that page's own forbidden branch. Fewer than two visible tabs → no
// tab strip.
//
// 2026-12: 2.0 — the tabs are a segmented pill at the top left with the page's secondary actions on the right
// ("view my public profile" on the badges tab; other tabs can portal tools into #dsh-ar-tools); no 1100px cap.
// The title is screen-reader-only on desktop (the tabs already say where you are) and visible on phones.
import { useEffect, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router-dom'
import { userApi } from '../api/client'
import { useAuth } from '../store/auth'
import { useOverflowHint } from '../utils/useOverflowHint'
import { onRovingFocusKeyDown } from '../utils/rovingTabs'

export type GrowthTab = 'achievements' | 'leaderboard' | 'competitions' | 'lucky'

const TABS: { key: GrowthTab; to: string; labelKey: string; flag: 'gamificationVisible' | 'leaderboardVisible' | 'competitionsVisible' | 'luckyWheelVisible' }[] = [
  { key: 'achievements', to: '/achievements', labelKey: 'nav.growthBadges', flag: 'gamificationVisible' },
  { key: 'leaderboard', to: '/leaderboard', labelKey: 'leaderboard.title', flag: 'leaderboardVisible' },
  { key: 'competitions', to: '/competitions', labelKey: 'competition.title', flag: 'competitionsVisible' },
  { key: 'lucky', to: '/lucky', labelKey: 'lucky.title', flag: 'luckyWheelVisible' },
]

// 「查看我的公开主页」要 publicId，登录态里没有，只在等级勋章页取一次；关了公开主页（退出榜单）就不给入口。
// The public-profile link needs publicId, which the auth store lacks: fetched on the badges tab only,
// and hidden when the user opted out of the public profile.
export function useMyProfileId(on: boolean): string | null {
  const [id, setId] = useState<string | null>(null)
  useEffect(() => {
    if (!on) return
    let alive = true
    userApi.me().then((m) => { if (alive) setId(m.leaderboardOptOut ? null : m.publicId ?? null) }).catch(() => {})
    return () => { alive = false }
  }, [on])
  return on ? id : null
}

export default function GrowthHub({ tab, children }: { tab: GrowthTab; children: ReactNode }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { user } = useAuth()
  // 当前页即便开关未开也保留在页签里——否则用户明明在这一页，页签条却没有
  // 一个是亮的。The current page stays in the strip even when its switch is
  // off; otherwise the user is on a page no tab lights up for.
  const visible = TABS.filter((x) => x.key === tab || !!user?.[x.flag])
  const tabsHintRef = useOverflowHint<HTMLDivElement>()
  const profileId = useMyProfileId(tab === 'achievements')

  return (
    <div className="dsh dsh-ah">
      <h1 className="dsh-ah-h1">{t('nav.growth')}</h1>
      <div className="dsh-ah-bar">
        {visible.length > 1 && (
          <div ref={tabsHintRef} className="dsh-sgm dsh-lg" role="tablist" aria-label={t('nav.growth')} onKeyDown={onRovingFocusKeyDown}>
            {visible.map((x) => (
              <button
                key={x.key}
                type="button"
                role="tab"
                aria-selected={x.key === tab}
                aria-pressed={x.key === tab}
                tabIndex={x.key === tab ? 0 : -1}
                onClick={() => {
                  if (x.key !== tab) navigate(x.to)
                }}
              >
                {t(x.labelKey)}
              </button>
            ))}
          </div>
        )}
        {/* 这一页的次要动作 / the page's secondary actions */}
        <div className="dsh-ah-tools" id="dsh-ar-tools">
          {profileId && (
            <Link className="dsh-tbtn dsh-sm dsh-ah-me" to={`/u/${encodeURIComponent(profileId)}`}>{t('ar2a.viewMine')}</Link>
          )}
        </div>
      </div>
      {children}
    </div>
  )
}
