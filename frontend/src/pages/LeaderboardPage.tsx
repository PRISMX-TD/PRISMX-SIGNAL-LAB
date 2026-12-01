// 排行榜页（2026-12-02 改版「黑金卡」）：两榜（收益率/胜率）× 周/月 + 舞台（前三名各一张
// 金属会员卡，见 components/leaderboard/BoardStage）+ 名次表（第 4 名起，手机列到第 8、桌面
// 列到第 15，其余收在「展开全部」后面）+「我的名次」（已上榜 / 未上榜有进度 / 未上榜无基线
// 三态，手机上前两态是钉在底栏上方的名次条）+「上榜条件」（门槛逐条列出，底部接「收益率
// 怎么算」）。版式全在 styles/leaderboard-board.css。
// 数据流与旧版相同：board/period 状态、按 (榜, 周期) 缓存、403 门控退化、加载失败重试、
// gates 由后端下发、分享只在收益榜。
// 入口本身按 leaderboardVisible 门控（见 Layout/UserMenu），这里只处理直接打 URL 绕过入口
// 的情况（照成就页 AchievementsPage 的模式）。
//
// Leaderboard page (redesigned 2026-12-02, "black-gold cards"): two boards (return / win
// rate) x week/month, a stage with one metal member card per top-three rank (see
// components/leaderboard/BoardStage), the list from 4th place (down to 8th on phones and
// 15th on desktop, the rest behind "show all"), "my rank" (ranked / unranked with progress /
// unranked without a baseline; on phones the first two are the bar pinned above the tab bar)
// and the entry rules (each gate on its own line, closed by the scoring explainer). Layout
// lives in styles/leaderboard-board.css.
// The data flow is unchanged: board/period state, a cache per (board, period), the 403-gate
// degradation, retry on a failed load, gates from the backend, sharing on the return board only.
// The entry point itself is gated on leaderboardVisible (see Layout/UserMenu); this only
// handles someone hitting the URL directly (same pattern as AchievementsPage).
import { useEffect, useState } from 'react'
import { useOverflowHint } from '../utils/useOverflowHint'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import ProfileLink from '../components/ProfileLink'
import { ApiHttpError, gamificationApi } from '../api/client'
import { SkeletonLine } from '../components/Skeleton'
import BadgeIcon from '../components/badges/BadgeIcon'
import RankCoin from '../components/badges/RankCoin'
import CashflowRules from '../components/CashflowRules'
import BoardStage from '../components/leaderboard/BoardStage'
import type { LeaderboardBoard, LeaderboardPayload, LeaderboardProgress, LeaderboardRow } from '../api/types'
import { fmtScorePct, fmtStamp, fmtUsd, localizeApiError } from '../api/utils'
import ShareSheet, { type ShareSpec } from '../components/share/ShareSheet'
import { compCard } from '../components/share/cardData'
import { onRovingKeyDown } from '../utils/rovingTabs'
import { fmtCountdown, useNowTicker } from '../utils/competitionTime'
import '../styles/leaderboard-board.css'

const BOARDS: LeaderboardBoard[] = ['return_pct', 'win_rate']
type Period = 'week' | 'month'
const PERIODS: Period[] = ['week', 'month']

// 上榜门槛由后端 payload 的 gates 下发（管理端可调）。DEFAULT_GATES 只在首个 payload 到达前
// 当占位，免得加载阶段闪出未插值的 "{{n}}"。
// Entry gates come from the payload's gates (admin-adjustable). DEFAULT_GATES only stands in
// before the first payload so the loading phase never flashes a raw "{{n}}".
const DEFAULT_GATES = { minTradesReturn: 5, minTradesWinrate: 20, minBaselineUsd: 500,
                        winrateRequireProfit: false }

// 名次表默认列到第几名：手机第 8、桌面第 15（CSS 按 is-xs-extra 收起 9–15）。
// How far the list goes by default: 8th on phones, 15th on desktop (CSS folds 9–15 via is-xs-extra).
const LIST_XS = 8
const LIST_DESK = 15
// 门槛笔数不超过这个数时进度条一格一笔，再多退回一条连续的（格子太碎就读不出来了）。
// Up to this many required trades the bar has one segment per trade; beyond it, one continuous bar.
const MAX_SEGMENTS = 20

// score 是分数（0.124 = 12.4%）。收益榜带正负号，胜率榜不带（永远非负）。
// score is a fraction (0.124 = 12.4%); signed on the return board, unsigned on win rate.
const fmtScoreSigned = (v: number): string => `${v > 0 ? '+' : ''}${(v * 100).toFixed(1)}%`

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

function scoreColorClass(board: LeaderboardBoard, v: number): string {
  if (board !== 'return_pct') return 'text-neutral-100'
  return v >= 0 ? 'text-up' : 'text-down'
}
function fmtScore(board: LeaderboardBoard, v: number): string {
  return board === 'return_pct' ? fmtScoreSigned(v) : fmtScorePct(v)
}

// 追赶提示：第一名说「保持住」，其余说离上一名还差多少。
// The catch-up line: "hold on" for first place, otherwise the gap to the rank above.
function catchUp(data: LeaderboardPayload, board: LeaderboardBoard, t: (k: string, o?: Record<string, unknown>) => string): string | null {
  const me = data.me
  if (!me) return null
  if (me.rank === 1) return t('leaderboard.atTop')
  const above = data.rows.find((r) => r.rank === me.rank - 1)
  if (!above) return null
  return t('leaderboard.gapToNext', { gap: fmtScore(board, above.score - me.score), rank: me.rank - 1 })
}

function progressLines(p: LeaderboardProgress, t: (k: string, o?: Record<string, unknown>) => string): [string, string] {
  const count = t('leaderboard.progressCount', { s: p.sample, n: p.minTrades })
  const base = p.baselineUsd < p.minBaselineUsd
    ? t('leaderboard.progressBaselineLow', { usd: fmtUsd(p.baselineUsd), gap: fmtUsd(p.minBaselineUsd - p.baselineUsd) })
    : t('leaderboard.progressBaselineOk', { usd: fmtUsd(p.baselineUsd) })
  return [count, base]
}

// 一格一笔的进度条；门槛太多时是一条连续的。
// One segment per required trade, or a continuous bar when the gate is large.
function Segments({ done, total }: { done: number; total: number }) {
  const n = Math.max(1, total)
  if (n > MAX_SEGMENTS) {
    const pct = Math.max(0, Math.min(100, (done / n) * 100))
    return <div className="lb-segs is-solid" aria-hidden><i style={{ width: `${pct}%` }} /></div>
  }
  return (
    <div className="lb-segs" aria-hidden>
      {Array.from({ length: n }, (_, i) => <i key={i} className={i < done ? 'on' : undefined} />)}
    </div>
  )
}

// ── 名次表（第 4 名起）/ the ranked list from 4th place ──
function BoardList({ rows, board }: { rows: LeaderboardRow[]; board: LeaderboardBoard }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const shown = open ? rows : rows.filter((r) => r.rank <= LIST_DESK)
  const total = rows.length + 3
  const moreDesk = !open && rows.some((r) => r.rank > LIST_DESK)
  const moreXs = !open && rows.some((r) => r.rank > LIST_XS)
  return (
    <section className={`lb-list glass${open ? ' is-open' : ''}`}>
      <div className="lb-th">
        <span>{t('leaderboard.colRank')}</span>
        <span>{t('leaderboard.colTrader')}</span>
        <span>{t('leaderboard.colAccount')}</span>
        <span>{t(`leaderboard.colScore.${board}`)}</span>
      </div>
      {shown.map((row) => (
        <div key={row.rank} className={`lb-tr${row.isSelf ? ' is-me' : ''}${row.rank > LIST_XS ? ' is-xs-extra' : ''}`}>
          <span className="lb-rk num">{String(row.rank).padStart(2, '0')}</span>
          <span className="lb-who">
            {row.equippedBadge && (
              <BadgeIcon id={row.equippedBadge} tier={row.equippedBadgeTier ?? 0} earned size={18} />
            )}
            <ProfileLink profileId={row.profileId} className="lb-who-name">{row.displayName}</ProfileLink>
            {row.isSelf && <span className="tag bg-prism-600/25 text-xs text-prism-300">{t('leaderboard.youTag')}</span>}
          </span>
          <span className="lb-tr-acct num">{row.login}</span>
          <b className={`lb-sc num ${scoreColorClass(board, row.score)}`}>{fmtScore(board, row.score)}</b>
        </div>
      ))}
      {(moreDesk || moreXs) && (
        <button type="button" className={`lb-more${moreDesk ? '' : ' is-xs-only'}`} onClick={() => setOpen(true)}>
          {t('leaderboard.showAll', { n: total })}
        </button>
      )}
    </section>
  )
}

// ── 「我的名次」卡 / the "my rank" card ──
function MineCard({ data, board, rankThreshold, onShare }: {
  data: LeaderboardPayload
  board: LeaderboardBoard
  rankThreshold: number
  onShare?: () => void
}) {
  const { t } = useTranslation()
  if (data.me) {
    const cta = catchUp(data, board, t)
    return (
      <section className="lb-mine is-ranked">
        <div className="lb-mine-h">
          <h3>{t('leaderboard.myRank')}</h3>
          <span className="num">{data.me.login}</span>
        </div>
        <div className="lb-mine-main">
          <RankCoin rank={data.me.rank} size={56} />
          <span className="lb-mine-rank num">#{data.me.rank}</span>
          <span className="lb-mine-score">
            <small>{t(`leaderboard.colScore.${board}`)}</small>
            <b className={`num ${scoreColorClass(board, data.me.score)}`}>{fmtScore(board, data.me.score)}</b>
          </span>
        </div>
        {cta && <p className="lb-mine-gap">{cta}</p>}
        {onShare && (
          <button type="button" className="lb-mine-share" onClick={onShare}>{t('share.button')}</button>
        )}
      </section>
    )
  }
  if (data.progress) {
    const p = data.progress
    const [count, base] = progressLines(p, t)
    return (
      <section className="lb-mine is-prog">
        <div className="lb-mine-h"><h3>{t('leaderboard.myRank')}</h3></div>
        <b className="lb-mine-nr">{t('leaderboard.notRankedShort')}</b>
        <p className="lb-mine-pc">{count} · {base}</p>
        <Segments done={p.sample} total={p.minTrades} />
        {data.periodStart && (
          <p className="lb-mine-note">{t('leaderboard.progressNote', { time: fmtUtcClock(data.periodStart) })}</p>
        )}
      </section>
    )
  }
  return (
    <section className="lb-mine is-none">
      <div className="lb-mine-h"><h3>{t('leaderboard.myRank')}</h3></div>
      <b className="lb-mine-nr">{t('leaderboard.notRankedShort')}</b>
      <p className="lb-mine-pc">{t('leaderboard.notRanked', { n: rankThreshold })}</p>
    </section>
  )
}

// 手机：钉在底栏上方的名次条。挂到 body：页面外层 .page-enter 有 transform 动画，会成为
// fixed 的包含块（同 SlideOrderModal 的注释）。bottom 读 Layout 实测的底栏占位 --app-tabbar。
// 不透明实色、不做背景模糊：离底栏玻璃只有 10px，两层 backdrop-filter 叠着在低端安卓上掉帧。
// Phones: the rank bar pinned above the tab bar. Portaled to body because .page-enter's
// transform would otherwise become the containing block for fixed (see SlideOrderModal).
// bottom reads Layout's measured --app-tabbar. Opaque, no backdrop blur: 10px above the
// glass tab bar, two stacked backdrop-filters drop frames on low-end Android.
const BAR_BOTTOM = 'calc(var(--app-tabbar, calc(env(safe-area-inset-bottom, 0px) + 90px)) + 10px)'

function RankBar({ data, board, onShare }: { data: LeaderboardPayload; board: LeaderboardBoard; onShare?: () => void }) {
  const { t } = useTranslation()
  if (data.me) {
    const cta = catchUp(data, board, t)
    return createPortal(
      <div className={`lb-bar${onShare ? '' : ' is-plain'}`} style={{ bottom: BAR_BOTTOM }}>
        <RankCoin rank={data.me.rank} size={32} />
        <span className="lb-bar-rank num">#{data.me.rank}</span>
        <b className={`lb-bar-score num ${scoreColorClass(board, data.me.score)}`}>{fmtScore(board, data.me.score)}</b>
        <span className="lb-bar-cta">{cta}</span>
        {onShare && (
          <button type="button" onClick={onShare}
            className="shrink-0 rounded-control bg-prism-600/20 px-2.5 py-1 text-xs font-semibold text-prism-300 transition hover:bg-prism-600/30">
            {t('share.button')}
          </button>
        )}
      </div>,
      document.body,
    )
  }
  if (data.progress) {
    const p = data.progress
    const [count, base] = progressLines(p, t)
    return createPortal(
      <div className="lb-bar is-prog" style={{ bottom: BAR_BOTTOM }}>
        <span className="lb-bar-nr">
          <b>{t('leaderboard.notRankedShort')}</b>
          <Segments done={p.sample} total={p.minTrades} />
        </span>
        <span className="lb-bar-pt"><span>{count}</span><span>{base}</span></span>
      </div>,
      document.body,
    )
  }
  return null
}

// ── 「上榜条件」卡 / the entry-rules card ──
function RulesCard({ board, gates, range }: {
  board: LeaderboardBoard
  gates: typeof DEFAULT_GATES
  range: string | null
}) {
  const { t } = useTranslation()
  const isReturn = board === 'return_pct'
  const items = isReturn
    ? [
        t('leaderboard.gates.minTradesReturn', { n: gates.minTradesReturn }),
        t('leaderboard.gates.minBaseline', { usd: fmtUsd(gates.minBaselineUsd) }),
        t('leaderboard.gates.deposits'),
        t('leaderboard.gates.identity'),
      ]
    : [
        t('leaderboard.gates.minTradesWinrate', { n: gates.minTradesWinrate }),
        // 盈亏正闸可配（管理端默认关），关着时这条不成立，不能列出来。
        // The profit gate is configurable (off by default); while off the rule isn't true.
        ...(gates.winrateRequireProfit ? [t('leaderboard.gates.positive')] : []),
        t('leaderboard.gates.identity'),
      ]
  return (
    <section className="lb-rules glass">
      <div className="lb-rules-h">
        <h3>{t('leaderboard.rulesTitle')}</h3>
        {range && <span className="num">{range}</span>}
      </div>
      {isReturn && <p className="lb-rules-lead">{t('leaderboard.gates.returnMetric')}</p>}
      <ul>{items.map((s) => <li key={s}>{s}</li>)}</ul>
      <CashflowRules minBaselineUsd={gates.minBaselineUsd} variant="board" plain />
    </section>
  )
}

/* 分段单选控件（两榜 / 周-月），radiogroup + roving tabindex（方向键见 utils/rovingTabs）。
   A segmented single-choice control: radiogroup with a roving tabindex (arrows via utils/rovingTabs). */
function SegChoice<T extends string>({
  label,
  options,
  value,
  onChange,
  renderLabel,
  className = '',
}: {
  label?: string
  options: readonly T[]
  value: T
  onChange: (v: T) => void
  renderLabel: (v: T) => string
  className?: string
}) {
  const hintRef = useOverflowHint<HTMLDivElement>()
  return (
    <div ref={hintRef} className={`seg-tabs ${className}`} role="radiogroup" aria-label={label} onKeyDown={onRovingKeyDown}>
      {options.map((o) => (
        <button
          key={o}
          type="button"
          role="radio"
          aria-checked={value === o}
          tabIndex={value === o ? 0 : -1}
          onClick={() => onChange(o)}
          className={`flex-1 sm:flex-none ${value === o ? 'on' : ''}`}
        >
          {renderLabel(o)}
        </button>
      ))}
    </div>
  )
}

// 宽度由 GrowthHub 外壳统一约束（mx-auto max-w-[1100px]），本页不再自己套一层。
// Width belongs to the GrowthHub shell (mx-auto max-w-[1100px]).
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
      <div className="flex min-h-[40vh] items-center justify-center">
        <p className="card glass p-6 text-center text-sm text-neutral-400">
          {t('gamification.admin.visibleOff')}
        </p>
      </div>
    )
  }

  // 榜规不随榜单 / 周期变，周期区间不随榜单变：任一已到的 payload 都能先顶上。
  // Gates don't vary by board / period and the range doesn't vary by board, so any payload
  // already in hand can stand in.
  const anyPayload = data ?? Object.values(cache).find(Boolean)
  const periodSrc = data ?? BOARDS.map((b) => cache[`${b}:${period}`]).find(Boolean)
  const gates = anyPayload?.gates ?? DEFAULT_GATES
  const rankThreshold = board === 'return_pct' ? gates.minTradesReturn : gates.minTradesWinrate
  const isReturn = board === 'return_pct'

  const { year, week, month } = parsePeriodKey(periodSrc?.periodKey ?? '', period)
  const periodLabel = period === 'week' ? t('leaderboard.periodWeek', { year, week }) : t('leaderboard.periodMonth', { year, month })
  const range = periodSrc?.periodStart && periodSrc.periodEnd
    ? `${fmtUtcShortDate(periodSrc.periodStart)} – ${fmtUtcShortDate(new Date(new Date(periodSrc.periodEnd).getTime() - 86400000).toISOString())} UTC`
    : null
  // 封存：进行中显示倒计时（「距封存 X 天 Y 小时」），到点或没有封存时间显示「已封存」。
  // Seal: a countdown while running; "sealed" once past or when no seal time is known.
  const sealLeft = periodSrc?.sealAt ? new Date(periodSrc.sealAt).getTime() - now : 0
  const countdown = sealLeft > 0 ? fmtCountdown(sealLeft, t) : ''
  const sealed = !countdown
  const sealText = sealed ? t('leaderboard.sealed') : t('leaderboard.sealIn', { time: countdown })
  const sealChip = (
    <span className="inline-flex items-center gap-1.5">
      <i aria-hidden className={`h-1.5 w-1.5 rounded-full ${sealed ? 'bg-neutral-500' : 'bg-up shadow-[0_0_0_3px_rgb(var(--up-rgb)/0.15)]'}`} />
      {sealText}
    </span>
  )

  // 上了收益榜的人可以把名次分享成卡片（同比赛名次卡，type D）。
  // Ranked users on the return board can share their rank as a card (the competition D card).
  const onShare = data?.me && isReturn
    ? () => setShare({ type: 'D', variants: [{ key: key, label: '', input: { comp: compCard(
        `${t('leaderboard.boards.return_pct')} · ${periodLabel}`, data.me!.rank, data.me!.score * 100,
        Math.max(data.rows.length, data.me!.rank)) } }] })
    : undefined

  const fmt = (v: number) => fmtScore(board, v)
  let body
  if (data) {
    const top = data.rows.slice(0, 3)
    const rest = data.rows.slice(3)
    const r1 = data.rows.find((r) => r.rank === 1)
    const r2 = data.rows.find((r) => r.rank === 2)
    body = (
      // key 跟着 (榜单, 周期) 走：换组合时主体整块淡入（名次表的展开状态也随之复位）。
      // Keyed by (board, period): a new combo fades in and the list's expanded state resets.
      <div key={key} className="content-fade lb-page">
        <BoardStage
          rows={top}
          fmt={fmt}
          lead={r1 && r2 ? fmtScore(board, r1.score - r2.score) : undefined}
          caption={range ? { period: periodLabel, seal: sealChip } : undefined}
          empty={{
            heading: t('leaderboard.emptyHeading'),
            body: data.periodStart
              ? t('leaderboard.emptyBody', { time: fmtUtcClock(data.periodStart), n: rankThreshold, usd: fmtUsd(gates.minBaselineUsd) })
              : t('leaderboard.empty'),
          }}
          previousWinner={data.previousWinner}
        />
        <div className={`lb-body ${rest.length ? 'has-list' : 'no-list'}`}>
          {rest.length > 0 && <BoardList rows={rest} board={board} />}
          <MineCard data={data} board={board} rankThreshold={rankThreshold} onShare={onShare} />
          <RulesCard board={board} gates={gates} range={range} />
        </div>
        <RankBar data={data} board={board} onShare={onShare} />
      </div>
    )
  } else if (loadErr != null) {
    body = (
      <div className="card glass p-6 text-center text-sm text-neutral-400" role="alert">
        <p>{t('common.loadFailed')}</p>
        {loadErr && <p className="mt-1 text-xs text-neutral-500">{loadErr}</p>}
        <button type="button" className="btn btn-ghost mt-4 h-9 px-4 text-sm" onClick={() => setReloadKey((k) => k + 1)}>
          {t('common.retry')}
        </button>
      </div>
    )
  } else {
    // 骨架就是一座空舞台（同样高度），卡落上去页面不跳；.lb-skel 延迟 150ms 才显形。
    // The skeleton is the bare stage at its real height; .lb-skel delays it 150ms.
    body = <div className="lb-skel" aria-hidden><section className="lb-stage is-skel" /></div>
  }

  return (
    // pb-[76px]：手机的名次条钉在底栏上方，正文要留出净空。
    // pb-[76px]: clearance for the phone rank bar pinned above the tab bar.
    <div className="lb-page pb-[76px] sm:pb-10">
      <ShareSheet spec={share} onClose={() => setShare(null)} />
      <header className="flex flex-col gap-5 lg:flex-row lg:items-end lg:justify-between">
        {/* 周期行只在 ≥ 640px 显示；手机上周期和封存倒计时在舞台顶上，日期在「上榜条件」卡头。
            The period row shows from 640px; on phones the period and countdown sit atop the
            stage and the dates in the rules card header. */}
        <div className="hidden sm:block">
          {range ? (
            <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2 text-sm text-neutral-400">
              <span className="font-semibold text-neutral-100">{periodLabel}</span>
              <span className="text-neutral-600">·</span>
              <span className="num">{range}</span>
              <span className="text-neutral-600">·</span>
              <span className="chip border border-white/10 text-neutral-300">{sealChip}</span>
            </div>
          ) : (
            <div className="lb-skel"><SkeletonLine width={280} height={14} /></div>
          )}
        </div>
        <div className="lb-controls flex flex-row items-center gap-2 sm:flex-wrap sm:gap-2.5">
          <SegChoice
            options={BOARDS}
            value={board}
            onChange={setBoard}
            renderLabel={(b) => t(`leaderboard.boards.${b}`)}
            className="lb-seg-board w-full sm:w-fit"
          />
          <SegChoice
            options={PERIODS}
            value={period}
            onChange={setPeriod}
            renderLabel={(p) => t(`leaderboard.periods.${p}`)}
            className="lb-seg-period w-full sm:w-fit"
          />
        </div>
      </header>
      {body}
    </div>
  )
}
