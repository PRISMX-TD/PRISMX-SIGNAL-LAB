// 排行榜页：两榜（收益率/胜率）× 周/月。2026-12 换成 2.0「MNO 融合」（components/ar2a/Board2）：
// 铺满窗口宽的领奖台（冠亚季军三枚立体勋章）、左边「你」、右边名单、最下面规则，手机上另有钉在底栏上方的名次条。
// 数据流与旧版相同：board/period 状态、按 (榜, 周期) 缓存、403 门控退化、加载失败重试、gates 由后端下发、
// 分享只在收益榜。入口本身按 leaderboardVisible 门控（见 Layout/UserMenu），这里只处理直接打 URL 的情况。
// 旧的黑金卡（components/leaderboard/BoardStage、styles/leaderboard-board.css）文件还在，这一页不再用。
//
// Leaderboard page: two boards (return / win rate) x week/month. 2026-12: switched to the 2.0 "MNO fusion"
// (components/ar2a/Board2) — a full-width podium with three 3D medals, the "you" card, the roster, the rules,
// and the phone rank bar. The data flow is unchanged: board/period state, a cache per (board, period), the
// 403-gate degradation, retry on a failed load, gates from the backend, sharing on the return board only.
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiHttpError, gamificationApi } from '../api/client'
import { SkeletonBlock } from '../components/Skeleton'
import type { LeaderboardBoard, LeaderboardPayload } from '../api/types'
import { fmtStamp, localizeApiError } from '../api/utils'
import ShareSheet, { type ShareSpec } from '../components/share/ShareSheet'
import { compCard } from '../components/share/cardData'
import { fmtCountdown, useNowTicker } from '../utils/competitionTime'
import Board2, { BoardControls, type Period } from '../components/ar2a/Board2'

const BOARDS: LeaderboardBoard[] = ['return_pct', 'win_rate']
const PERIODS: Period[] = ['week', 'month']

// 上榜门槛由后端 payload 的 gates 下发（管理端可调）。DEFAULT_GATES 只在首个 payload 到达前
// 当占位，免得加载阶段闪出未插值的 "{{n}}"。
// Entry gates come from the payload's gates (admin-adjustable). DEFAULT_GATES only stands in
// before the first payload so the loading phase never flashes a raw "{{n}}".
const DEFAULT_GATES = { minTradesReturn: 5, minTradesWinrate: 20, minBaselineUsd: 500,
                        winrateRequireProfit: false }

// 周期边界/封存时间一律按 UTC 自然周/月（见后端 periods.py），日期跟着用 UTC。
// Period bounds and the seal are defined in UTC (backend periods.py), so dates render in UTC.
const fmtUtcShortDate = (iso: string): string => fmtStamp(new Date(iso), { tz: 'UTC', year: 'never' })
const fmtUtcClock = (iso: string): string => `${fmtStamp(new Date(iso), { tz: 'UTC', year: 'never', clock: 'hm' })} UTC`

function parsePeriodKey(key: string, period: Period): { year: string; week: string; month: string } {
  if (period === 'week') {
    const [y, w] = key.split('-W')
    return { year: y, week: String(Number(w)), month: '' }
  }
  const [y, m] = key.split('-')
  return { year: y, week: '', month: String(Number(m)) }
}

// 宽度由 GrowthHub 外壳统一约束 / width belongs to the GrowthHub shell
export default function LeaderboardPage() {
  const { t } = useTranslation()
  const [board, setBoard] = useState<LeaderboardBoard>('return_pct')
  const [period, setPeriod] = useState<Period>('month')
  // 按 (榜单, 周期) 缓存：看过的组合直接出内容并后台静默刷新；没看过的只把主体换成骨架。
  // Cache per (board, period): a seen combo renders at once and refreshes quietly; an unseen
  // one swaps only the body for a skeleton.
  const [cache, setCache] = useState<Partial<Record<string, LeaderboardPayload>>>({})
  const [forbidden, setForbidden] = useState(false)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [share, setShare] = useState<ShareSpec | null>(null)
  const now = useNowTicker(30_000)
  const key = `${board}:${period}`
  const data = cache[key]

  useEffect(() => {
    let cancelled = false
    const k = `${board}:${period}`
    setLoadErr(null)
    gamificationApi
      .leaderboard(board, period)
      .then((res) => {
        if (!cancelled) setCache((c) => ({ ...c, [k]: res }))
      })
      .catch((err: unknown) => {
        if (cancelled) return
        // 只有 403 退化成内测提示；其余失败交给重试卡。
        // Only a 403 degrades to the beta hint; anything else gets the retry card.
        if (err instanceof ApiHttpError && err.status === 403) setForbidden(true)
        else setLoadErr(err instanceof Error ? localizeApiError(err.message) : '')
      })
    return () => {
      cancelled = true
    }
  }, [board, period, reloadKey])

  if (forbidden) {
    return (
      <div className="dsh-tile dsh-tp-empty dsh-xd-msg">
        <p>{t('gamification.admin.visibleOff')}</p>
      </div>
    )
  }

  // 榜规不随榜单 / 周期变，周期区间不随榜单变：任一已到的 payload 都能先顶上。
  // Gates don't vary by board / period and the range doesn't vary by board, so any payload
  // already in hand can stand in.
  const anyPayload = data ?? Object.values(cache).find(Boolean)
  const periodSrc = data ?? BOARDS.map((b) => cache[`${b}:${period}`]).find(Boolean)
  const gates = anyPayload?.gates ?? DEFAULT_GATES
  const isReturn = board === 'return_pct'

  const { year, week, month } = parsePeriodKey(periodSrc?.periodKey ?? '', period)
  const periodLabel = period === 'week' ? t('leaderboard.periodWeek', { year, week }) : t('leaderboard.periodMonth', { year, month })
  // 样稿眉题用短写（第 51 周 / 12 月），前面带榜名（周榜 / 月榜）/ the sample's eyebrows use the short form after the period name
  const periodShort = period === 'week' ? t('ar2a.lb.perWeek', { week }) : t('ar2a.lb.perMonth', { month })
  const periodEye = `${t(`leaderboard.periods.${period}`)} · ${periodShort}`
  const range = periodSrc?.periodStart && periodSrc.periodEnd
    ? `${fmtUtcShortDate(periodSrc.periodStart)} – ${fmtUtcShortDate(new Date(new Date(periodSrc.periodEnd).getTime() - 86400000).toISOString())} UTC`
    : null
  // 封存：进行中显示倒计时，到点或没有封存时间显示「已封存」。
  // Seal: a countdown while running; "sealed" once past or when no seal time is known.
  const sealLeft = periodSrc?.sealAt ? new Date(periodSrc.sealAt).getTime() - now : 0
  const countdown = sealLeft > 0 ? fmtCountdown(sealLeft, t) : ''

  // 上了收益榜的人可以把名次分享成卡片（同比赛名次卡，type D）。
  // Ranked users on the return board can share their rank as a card (the competition D card).
  const onShare = data?.me && isReturn
    ? () => setShare({ type: 'D', variants: [{ key: key, label: '', input: { comp: compCard(
        `${t('leaderboard.boards.return_pct')} · ${periodLabel}`, data.me!.rank, data.me!.score * 100,
        Math.max(data.rows.length, data.me!.rank)) } }] })
    : undefined

  let body
  if (data) {
    body = (
      <Board2 c={{
        data, board, gates, periodLabel, periodShort, periodEye, range, ckey: key,
        sealText: countdown || t('leaderboard.sealed'),
        sealed: !countdown,
        baselineAt: data.periodStart ? fmtUtcClock(data.periodStart) : '',
        onShare,
      }} />
    )
  } else if (loadErr != null) {
    body = (
      <div className="dsh-lbx-err" role="alert">
        <b>{t('common.loadFailed')}</b>
        {loadErr && <span>{loadErr}</span>}
        <button type="button" className="dsh-tbtn" onClick={() => setReloadKey((k) => k + 1)}>
          {t('common.retry')}
        </button>
      </div>
    )
  } else {
    // 骨架就是一座空领奖台（同样高度），台子落上去页面不跳。
    // The skeleton is the bare podium at its real height, so nothing jumps when it lands.
    body = (
      <div className="dsh-lf-skel" aria-hidden>
        <SkeletonBlock height={520} radius={28} />
      </div>
    )
  }

  return (
    <div className="dsh-lf-page">
      <ShareSheet spec={share} onClose={() => setShare(null)} />
      <BoardControls board={board} period={period} boards={BOARDS} periods={PERIODS} onBoard={setBoard} onPeriod={setPeriod} />
      {body}
    </div>
  )
}
