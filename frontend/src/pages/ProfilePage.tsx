// 公开主页 /u/:publicId（设计与取舍见 .trae 文档：产品文档 §5.6）。
//
// 四块：陈列台（名字 / 等级称号 / 佩戴勋章 / 加入年月）、勋章墙（只有已获得的）、
// 榜单成绩（本周本月 × 收益胜率四格 + 已终审比赛）、交易画像（对方开了 stats_public
// 才有；本人自看不论开关都有，但标注"仅你可见"）。数据一次请求；404（不存在 / 已退榜）
// 与 403（内测未开）都退化成一句提示 + 返回，不区分。
// 2.0（12-21）：照竞技场 2.0 的语言重排——黑底、玻璃面、紫色只给「你」、绿红只给收益正负；
// 前三名用排行榜的奖牌币，勋章墙一格一枚、底下一团勋章自己的金属色光。
//
// Public profile /u/:publicId. Four blocks: stage (name / level & title /
// equipped badges / member since), badge wall (earned only), board standings
// (week & month × return & win-rate tiles + settled competitions) and the
// trading profile (present only when the owner has stats_public on; the owner
// always sees it, labelled "only you"). One request; a 404 (unknown / opted out)
// or 403 (beta closed) both degrade to one line of copy plus a back link.
// 2.0 (12-21): restyled in the arena 2.0 language — black page, glass surfaces,
// violet only for "you", green/red only for return sign; the top three get the
// leaderboard's rank coins, and each badge sits on a glow in its own metal.
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { gamificationApi } from '../api/client'
import type { LeaderboardBoard, PublicProfile } from '../api/types'
import { fmtDay, localizeApiError } from '../api/utils'
import BadgeIcon from '../components/badges/BadgeIcon'
import MedalTilt from '../components/badges/MedalTilt'
import RankCoin from '../components/badges/RankCoin'
import { materialOf } from '../components/badges/medal'
import Ic from '../components/dash2/Ic'
import { SkeletonBlock, SkeletonLine } from '../components/ui/Skeleton'
import { isCalm } from '../utils/calm'
import { EMPTY } from '../utils/format'

const TIERS = [1, 2, 3] as const

function fmtPct(score: number, signed: boolean): string {
  const v = (score * 100).toFixed(1) + '%'
  return signed && score > 0 ? '+' + v : v
}

function fmtMonth(iso: string | null): string {
  if (!iso) return EMPTY
  return iso.replace('-', '/')
}

// 绿红只表示盈亏：只有收益榜按正负上色，胜率不上色 / green/red only for P/L: only the return board is toned
const tone = (board: LeaderboardBoard, v: number) => (board !== 'return_pct' ? '' : v > 0 ? 'dsh-is-up' : v < 0 ? 'dsh-is-down' : '')

// 名次：前三名是排行榜的奖牌币，其余是数字 / rank: coins for the top three, digits after
function Rank({ n }: { n: number }) {
  return (
    <span className="v2p-rk num">
      {n <= 3 ? <RankCoin rank={n} size={26} /> : <>#{n}</>}
    </span>
  )
}

export default function ProfilePage() {
  const { t } = useTranslation()
  const { publicId = '' } = useParams()
  const navigate = useNavigate()
  const [data, setData] = useState<PublicProfile | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setData(null)
    setError(null)
    gamificationApi
      .profile(publicId)
      .then((res) => {
        if (!cancelled) setData(res)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? localizeApiError(err.message) : t('publicProfile.notFound'))
      })
    return () => {
      cancelled = true
    }
  }, [publicId, t])

  const back = (
    <button type="button" onClick={() => navigate(-1)} className="dsh-cz-back">
      <Ic n="left" />
      {t('publicProfile.back')}
    </button>
  )

  if (error) {
    return (
      <div className="dsh v2p">
        {back}
        <div className="v2p-empty">
          <b>{error}</b>
          <Link to="/leaderboard" className="dsh-tbtn">{t('leaderboard.title')}</Link>
        </div>
      </div>
    )
  }

  if (!data) {
    return (
      <div className="dsh v2p">
        {back}
        <div className="v2p-hero">
          <div className="v2p-id">
            <SkeletonLine width="40%" height={40} />
            <SkeletonLine width="55%" height={14} className="mt-4" />
          </div>
          <SkeletonBlock height={120} radius={28} />
        </div>
        <div className="v2p-boards v2p-skel">
          {[0, 1, 2, 3].map((i) => <SkeletonBlock key={i} height={120} radius={24} />)}
        </div>
      </div>
    )
  }

  const stats = data.stats
  // 主勋章的慢转跟着账户里的动效开关走 / the main medal's slow spin follows the account motion switch
  const spin = !isCalm()
  return (
    <div className="dsh v2p">
      {back}

      {/* ── 陈列台 / stage ── */}
      <header className="v2p-hero">
        <i className="v2p-spot" aria-hidden="true" />
        <div className="v2p-id">
          <p className="dsh-ab-k">{t('publicProfile.title')}</p>
          <h1 className="v2p-name">
            <span>{data.displayName}</span>
            {data.isSelf && <em className="dsh-lf-you">{t('leaderboard.youTag')}</em>}
          </h1>
          <div className="v2p-meta">
            <span className="v2p-lv"><b className="num">L{data.level}</b>{t(`gamification.titles.${data.title}`)}</span>
            <i aria-hidden="true" />
            <span>{t('publicProfile.memberSince')} <b className="num">{fmtMonth(data.memberSince)}</b></span>
          </div>
        </div>
        {data.equippedBadges.length > 0 && (
          <div className="v2p-eq" role="group" aria-label={t('gamification.equipSlots.title')}>
            {data.equippedBadges.map((b, i) => (
              <MedalTilt key={b.id} ariaLabel={t(`gamification.badges.${b.id}.name`)} className={i === 0 ? 'is-main' : ''}>
                <BadgeIcon id={b.id} tier={b.tier} earned size={i === 0 ? 112 : 76} spin={i === 0 && spin} />
              </MedalTilt>
            ))}
          </div>
        )}
      </header>

      {/* ── 勋章墙 / badge wall ── */}
      <section className="v2p-sec" aria-labelledby="pf-badges">
        <header className="v2p-sh">
          <h2 id="pf-badges">{t('gamification.badgeWall')}</h2>
          <span className="num">{data.badges.length}</span>
        </header>
        {data.badges.length === 0 ? (
          <p className="v2p-none">{t('publicProfile.badgesNone')}</p>
        ) : (
          <ul className="v2p-bw">
            {data.badges.map((b) => {
              const tiered = b.tier > 0
              return (
                <li key={b.id} className={`v2p-b v2p-m-${materialOf(b.id, b.tier)}`}>
                  <i className="v2p-glow" aria-hidden="true" />
                  <BadgeIcon id={b.id} tier={b.tier} earned size={84} />
                  <b className="v2p-bn">{t(`gamification.badges.${b.id}.name`)}</b>
                  {tiered && (
                    <span className="v2p-tiers">
                      {TIERS.map((tier) => (
                        <i key={tier} className={`t${tier}${b.tier >= tier ? ' on' : ''}`} aria-hidden="true" />
                      ))}
                      <small>{t(`gamification.tier.${b.tier}`)}</small>
                    </span>
                  )}
                  {b.awardedAt && (
                    <small className="v2p-bd num">{t('gamification.stage.awardedOn', { date: fmtDay(b.awardedAt, '') })}</small>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {/* ── 榜单成绩 / standings ── */}
      <section className="v2p-sec" aria-labelledby="pf-boards">
        <header className="v2p-sh">
          <h2 id="pf-boards">{t('publicProfile.boardsTitle')}</h2>
        </header>
        <div className="v2p-boards">
          {data.boards.map((bd) => (
            <div key={`${bd.period}-${bd.board}`} className="v2p-tile">
              <div className="v2p-tile-h">
                <span>{t(`leaderboard.periods.${bd.period}`)}</span>
                <b>{t(`leaderboard.boards.${bd.board}`)}</b>
              </div>
              {bd.entries.length === 0 ? (
                <p className="v2p-tile-none">{t('publicProfile.notRanked')}</p>
              ) : (
                <ul className="v2p-rows">
                  {bd.entries.map((e) => (
                    <li key={e.login}>
                      <Rank n={e.rank} />
                      <span className="v2p-acct num">{e.login}</span>
                      <b className={`num ${tone(bd.board, e.score)}`}>{fmtPct(e.score, bd.board === 'return_pct')}</b>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>

        <div className="v2p-comps">
          <p className="dsh-ab-k">{t('publicProfile.compsTitle')}</p>
          {data.competitions.length === 0 ? (
            <p className="v2p-none">{t('publicProfile.compsNone')}</p>
          ) : (
            <ul className="v2p-rows v2p-rows-wide">
              {data.competitions.map((c) => (
                <li key={`${c.id}-${c.login}`}>
                  <Rank n={c.finalRank} />
                  <span className="v2p-cn">{c.name}</span>
                  <span className="v2p-acct num">{c.login}</span>
                  <b className="num">{c.finalScore != null ? fmtPct(c.finalScore, true) : EMPTY}</b>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* ── 交易画像 / trading profile ── */}
      {stats && (
        <section className="v2p-sec" aria-labelledby="pf-stats">
          <header className="v2p-sh">
            <h2 id="pf-stats">{t('publicProfile.statsTitle')}</h2>
            {data.isSelf && !data.statsPublic && <span className="v2p-private">{t('publicProfile.statsPrivateSelf')}</span>}
          </header>
          <ul className="v2p-stats">
            <li>
              <span>{t('publicProfile.winRate')}</span>
              <b className="num">{stats.winRate == null ? EMPTY : (stats.winRate * 100).toFixed(1) + '%'}</b>
            </li>
            <li>
              <span>{t('publicProfile.trades')}</span>
              <b className="num">{stats.trades}</b>
            </li>
            <li>
              <span>{t('publicProfile.window')}</span>
              <b className="num">{t('publicProfile.windowDays', { n: stats.windowDays })}</b>
            </li>
          </ul>
        </section>
      )}
    </div>
  )
}
