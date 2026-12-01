// frontend/src/components/leaderboard/BoardStage.tsx
//
// 排行榜的舞台「黑金卡」（2026-12-02）：前三名各一张金属会员卡——冠军是黑金卡，带玑镂花和
// 烫金成绩；第二名银卡、第三名铜卡。手机上三张叠成阶梯，桌面上扇形排开，同一份 DOM，摆法
// 全在 styles/leaderboard-board.css 里按宽度切换（那里的文件头说明了尺寸为什么都写成
// 「设计稿像素 × --u」）。
//
// 没人的名次也有卡，只是没刻名字：上榜不足三个时缺的那张是一张压暗的空位卡，写着「虚位以待」；
// 一个都没有时冠军卡上写「本期还没有人上榜」和说明，舞台底边放上期冠军。领奖台永远是三个
// 位置，榜单从期初的一个人长到三个人，版面不跳。
//
// 名次币、佩戴勋章直接用勋章墙那两套渲染器（RankCoin / BadgeIcon），尺寸由 CSS 按 --u 给，
// 这里传的 size 只是渲染器内部取细节档位用的名义值。
//
// The leaderboard stage, "black-gold cards" (2026-12-02): one metal member card per
// top-three rank. The champion's is black-gold with a guilloche rosette and a foil score;
// second is silver, third bronze. Stacked like steps on phones and fanned out on desktop
// from one DOM, with the arrangement switched by width in styles/leaderboard-board.css
// (whose header explains why every size is "design pixels × --u").
//
// A rank nobody holds still has its card, just unengraved: with fewer than three ranked
// accounts the missing card is a dimmed open seat, and with none the champion card carries
// the "nobody yet" message and the previous winner sits at the bottom of the stage. The
// podium always has three places, so the layout does not jump as a board fills up.
//
// Rank coins and equipped badges come from the badge wall's renderers (RankCoin /
// BadgeIcon). CSS sizes them from --u; the size passed here is only the nominal value the
// renderer uses to pick its level of detail.
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import BadgeIcon from '../badges/BadgeIcon'
import RankCoin from '../badges/RankCoin'
import ProfileLink from '../ProfileLink'
import type { LeaderboardPreviousWinner, LeaderboardRow } from '../../api/types'

interface Props {
  /** 前三名，按名次升序；可以不足三个。/ The top three in rank order; may hold fewer. */
  rows: LeaderboardRow[]
  /** 成绩的写法：收益榜带正负号，胜率榜不带。/ Score formatting: signed on the return board, unsigned on win rate. */
  fmt: (v: number) => string
  /** 第一名领先第二名多少（已格式化）；没有第二名时不传。/ The champion's lead over 2nd, formatted; omitted without a 2nd. */
  lead?: string
  /** 手机端舞台顶上那一行：左边周期、右边封存倒计时。/ The phone caption: period on the left, seal countdown on the right. */
  caption?: { period: string; seal: ReactNode }
  /** 一个都没上榜时冠军卡上的标题与说明。/ Heading and explanation on the champion card when nobody ranks. */
  empty?: { heading: string; body: string }
  /** 上期冠军：只在一个都没上榜时显示。/ The previous winner, shown only when nobody ranks. */
  previousWinner?: LeaderboardPreviousWinner | null
}

// 玑镂花纹：一组绕同一个圆心旋转的椭圆，和勋章底板上的玑镂是同一种画法。冠军卡右上角一朵
// （36 个，每 5° 一个），桌面舞台背后一圈当底纹（48 个）。内容固定，在模块里建一次。
// Guilloche: ellipses rotated about one centre, the same construction as the engraving on
// the medals' fields. One rosette on the champion card's top-right corner (36 ellipses, 5°
// apart) and a ring behind the desktop stage as texture (48). Static, so built once here.
const ROSE = Array.from({ length: 36 }, (_, i) => (
  <ellipse key={i} cx="115" cy="115" rx="108" ry="40" transform={`rotate(${i * 5} 115 115)`} />
))
const RING = Array.from({ length: 48 }, (_, i) => (
  <ellipse key={i} cx="380" cy="380" rx="372" ry="150" transform={`rotate(${i * 3.75} 380 380)`} />
))

// 成绩字符多时缩字号的档位（+1234.5% 这种），免得压到同一张卡上的别的字。
// Size step for long scores (+1234.5% and the like) so they don't run into other text.
function longClass(s: string): string {
  if (s.length >= 9) return ' is-xl'
  return s.length === 8 ? ' is-l' : ''
}

function Who({ row, badgeSize }: { row: LeaderboardRow; badgeSize: number }) {
  const { t } = useTranslation()
  return (
    <div className="lb-name">
      <ProfileLink profileId={row.profileId}>{row.displayName}</ProfileLink>
      {row.equippedBadge && (
        <BadgeIcon id={row.equippedBadge} tier={row.equippedBadgeTier ?? 0} earned size={badgeSize} />
      )}
      {row.isSelf && <span className="tag bg-prism-600/25 text-xs text-prism-300">{t('leaderboard.youTag')}</span>}
    </div>
  )
}

function SideCard({ rank, row, fmt }: { rank: 2 | 3; row?: LeaderboardRow; fmt: (v: number) => string }) {
  const { t } = useTranslation()
  if (!row) {
    return (
      <article
        className={`lb-card lb-side lb-c${rank} is-blank`}
        aria-label={`${t('leaderboard.rankLabel', { n: rank })} · ${t('leaderboard.openSeat')}`}
      >
        <span className="lb-no lb-foil" aria-hidden>No. {rank}</span>
        <i className="lb-well" aria-hidden>{rank}</i>
        <span className="lb-open">{t('leaderboard.openSeat')}</span>
      </article>
    )
  }
  return (
    <article className={`lb-card lb-side lb-c${rank}`}>
      <span className="lb-no lb-foil" aria-hidden>No. {rank}</span>
      <RankCoin rank={rank} size={68} className="lb-coin" />
      <Who row={row} badgeSize={18} />
      <span className="lb-acct num">{row.login}</span>
      <b className="lb-score">{fmt(row.score)}</b>
    </article>
  )
}

export default function BoardStage({ rows, fmt, lead, caption, empty, previousWinner }: Props) {
  const { t } = useTranslation()
  const byRank = new Map(rows.map((r) => [r.rank, r]))
  const first = byRank.get(1)
  const nobody = rows.length === 0
  const score = first ? fmt(first.score) : ''

  return (
    <section className={`lb-stage${nobody ? ' is-empty' : ''}`}>
      <svg className="lb-ring" viewBox="0 0 760 760" aria-hidden>{RING}</svg>
      <div className="lb-under" aria-hidden />
      {caption && (
        <div className="lb-cap">
          <span>{caption.period}</span>
          <span>{caption.seal}</span>
        </div>
      )}

      <div className="lb-deck">
        <article className={`lb-card lb-c1${first ? '' : ' is-msg'}`}>
          <svg className="lb-rose" viewBox="0 0 230 230" aria-hidden>{ROSE}</svg>
          <span className="lb-no lb-foil" aria-hidden>No. 1</span>
          {first ? (
            <>
              <RankCoin rank={1} size={104} className="lb-coin" />
              <Who row={first} badgeSize={24} />
              <span className="lb-acct num">{first.login}</span>
              {lead && (
                <span className="lb-lead">
                  {t('leaderboard.leadOver', { rank: 2 })}
                  <b>{lead}</b>
                </span>
              )}
              <b className={`lb-score lb-foil${longClass(score)}`}>{score}</b>
            </>
          ) : (
            empty && (
              <>
                <h3 className="lb-msg-h">{empty.heading}</h3>
                <p className="lb-msg-p">{empty.body}</p>
              </>
            )
          )}
        </article>
        <SideCard rank={2} row={byRank.get(2)} fmt={fmt} />
        <SideCard rank={3} row={byRank.get(3)} fmt={fmt} />
      </div>

      {nobody && previousWinner && (
        <ProfileLink profileId={previousWinner.profileId} className="lb-prev">
          <RankCoin rank={1} size={32} />
          <span>{t('leaderboard.prevWinner', { name: previousWinner.displayName })}</span>
          <b className="lb-foil">{fmt(previousWinner.score)}</b>
        </ProfileLink>
      )}
    </section>
  )
}
