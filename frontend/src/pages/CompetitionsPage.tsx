// 比赛页（Phase 3）：列表（三组分区：即将开始/进行中/已结束）+ 详情。
// 列表 ↔ 详情仍在同一条路由上，但打开哪一场记在查询参数 ?c=<id> 里而不是组件
// state——这样它进浏览器历史，安卓 App / PWA 的系统返回键才会回到列表而不是
// 直接离开比赛页（详见下面 useSearchParams 处的说明）。
// 入口本身按 competitionsVisible 门控（见 Layout/UserMenu），这里只处理直接打
// URL 绕过入口的情况——理论上只有内测期的普通用户会撞上 403，兜底成一句提示
// 而不是把接口错误糊在脸上（照 AchievementsPage/LeaderboardPage 的先例）。
//
// Competitions page (Phase 3): a list (three sections: upcoming/running/
// finished) + a detail view. Both stay on one route, but which competition is
// open lives in the ?c=<id> query parameter rather than component state, so it
// enters browser history and the Android app / PWA back button returns to the
// list instead of leaving the page (see the useSearchParams note below). The
// entry point itself is gated on competitionsVisible (see Layout/UserMenu);
// this only handles someone hitting the URL directly — in practice only a
// regular user during the beta window, degraded to one line of copy instead
// of a raw API error (same precedent as AchievementsPage/LeaderboardPage).
import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { competitionApi } from '../api/client'
import { classifyDetailError, type DetailLoadError } from '../utils/competition/compPrep'
import { SkeletonPage } from '../components/ui/Skeleton'
import CompList2 from '../components/ar2b/CompList2'
import CompDetail2 from '../components/ar2b/CompDetail2'
import type { CompetitionListGrouped } from '../api/types'

// 宽度由 GrowthHub 外壳统一约束（mx-auto max-w-[1100px]），本页不再自己套一层。
// 三条路由都是 <GrowthHub><Page/></GrowthHub>（见 App.tsx），外壳一定在。两个来源时
// 改壳会漏改这里，且没有任何视觉差别可以提醒人。
// Width belongs to the GrowthHub shell; all three routes are
// <GrowthHub><Page/></GrowthHub> (see App.tsx) so the shell is always present. With
// two sources, changing the shell silently misses this one and nothing looks wrong.
export default function CompetitionsPage() {
  const { t } = useTranslation()
  /* 列表 ↔ 详情放在查询参数里，而不是纯组件 state。
     原来是 `useState<'list' | {id}>`，切换不进浏览器历史。本站有安卓 App（WebView）
     和 PWA standalone，系统返回键/返回手势走的就是 history——在 App 里点开一场比赛
     详情后按返回，会**直接离开比赛页**（退到上一个页面甚至退出 App），而不是回到
     比赛列表。这是移动端最容易被当成 bug 的一类行为。

     用 ?c=<id> 而不是新开一条 /competitions/:id 子路由：路由表在 App.tsx 里，而
     查询参数留在同一条路由上，既拿到了历史记录条目（返回键回列表），又不必改动
     路由表，也不会与 react-router 的 history 打架——参数的读写全部经由 react-router
     自己的 useSearchParams。
     顺带还有一个好处：详情页现在可以被分享和刷新了，以前 URL 永远只是 /competitions。

     List <-> detail lives in a query parameter rather than plain component state.
     It used to be `useState<'list' | {id}>`, which never entered browser history.
     This site ships an Android WebView app and a standalone PWA, where the system
     back button and back gesture drive history — so opening a competition and
     pressing back left the competitions page entirely instead of returning to the
     list, which is the classic mobile "that's a bug" behaviour.
     ?c=<id> rather than a new /competitions/:id child route: the route table lives
     in App.tsx, while a query parameter stays on the same route, still produces a
     history entry, and is read and written through react-router's own
     useSearchParams so nothing fights its history. It also makes a detail view
     shareable and reload-safe, which it never was. */
  const [params, setParams] = useSearchParams()
  const openId = params.get('c')
  const view: 'list' | { id: string } = openId ? { id: openId } : 'list'
  const openDetail = (id: string) => setParams({ c: id })
  const backToList = () => setParams({})
  const [listData, setListData] = useState<CompetitionListGrouped | null>(null)
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState<DetailLoadError | null>(null)
  const [listAttempt, setListAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    setListLoading(true)
    setListError(null)
    competitionApi
      .list()
      .then((res) => {
        if (!cancelled) setListData(res)
      })
      .catch((err) => {
        if (!cancelled) setListError(classifyDetailError(err))
      })
      .finally(() => {
        if (!cancelled) setListLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [listAttempt])

  // 2.0（2026-12-18）：列表和详情换成 components/ar2b 里的新画法；旧的列表、详情、选账户弹窗的写法见 git 历史。
  // 2.0 (2026-12-18): list and detail now render from components/ar2b; the old markup lives in git history.
  if (typeof view === 'object') {
    return (
      <div className="dsh dsh-ab pb-10">
        <CompDetail2 id={view.id} onBack={backToList} t={t} />
      </div>
    )
  }

  return (
    <div className="dsh dsh-ab pb-10">
      {listLoading ? (
        <SkeletonPage cards={3} />
      ) : listError || !listData ? (
        <div className="dsh-ab-err">
          <b>{listError === 'forbidden' ? t('gamification.admin.visibleOff') : t('competition.err.retry')}</b>
          {listError !== 'forbidden' && (
            <button type="button" onClick={() => setListAttempt((n) => n + 1)} className="dsh-tbtn">
              {t('competition.err.retryBtn')}
            </button>
          )}
        </div>
      ) : (
        <CompList2 data={listData} onOpen={openDetail} t={t} />
      )}
    </div>
  )
}
