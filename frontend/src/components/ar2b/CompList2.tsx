// 2.0 交易比赛列表（样稿 竞技场.html → 交易比赛「AC 融合版」）：
//   ① 头版（进行中，一场一块）：状态行、右上角转播角标倒计时、赛名、赛程线、奖品 / 赛期 / 参赛、进入赛场；
//      右边一个小领奖台（前三名），最下面一条跑马灯；
//   ② 即将开赛：像节目单，日期一列在左，中间一条竖线；
//   ③ 荣誉墙：一场一块，挂着那一场的冠军铸币。
// 数据还是 GET /competitions 那一份；样稿里「你在第几名」「奖品分档」产品列表接口没有，不画。
//
// 2.0 competitions list (sample: arena → competitions, "AC fusion"): a front page per running competition
// (status, broadcast-bug countdown, name, phase line, prize / dates / entrants, enter button, a mini podium
// and a ticker), the upcoming programme, and the hall of champions. Same GET /competitions data; the
// sample's "your rank" and prize tiers aren't in the list payload, so they are left out.
import type { TFunction } from 'i18next'
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { Link } from 'react-router-dom'
import { fmtDay, fmtStamp, parseTime, SITE_TZ } from '../../api/utils'
import type { CompetitionListGrouped, CompetitionSummary } from '../../api/types'
import { LOCALE_TAG, currentLang } from '../../i18n'
import { useNowTicker } from '../../utils/competition/competitionTime'
import { EMPTY } from '../../utils/format'
import { countdownOf, statusTagKey } from '../competition/compClock'
import { podSvg } from '../ar2a/art'
import { badgeOf } from '../competition/compBadge'
import Ic from '../dash2/Ic'
import ProfileLink from '../competition/ProfileLink'
import { cdAria, cls, pad2, splitMs, useSecond } from './countdown'
import { PhaseLine, Podium, StatusRow, fmtCompPct, goalOf, mdRange, scoreTone } from './parts'

export const TrophyIc = () => (
  <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8 4h8v5a4 4 0 0 1-8 0V4ZM8 6H4.5v1.5A3.5 3.5 0 0 0 8 11M16 6h3.5v1.5A3.5 3.5 0 0 1 16 11M12 13v4M8.5 20h7M9.5 17h5" />
  </svg>
)

// 转播角标：「距结束 3天 05:12:44」，每秒走 / the broadcast bug, ticking every second
function Bug({ c, t }: { c: CompetitionSummary; t: TFunction }) {
  const now = useSecond()
  const g = goalOf(c, now, t)
  if (!g) return null
  if (g.at == null) return <span className="dsh-cz-bug"><i className="dsh-lamp" aria-hidden="true" /><span>{g.label}</span></span>
  const p = splitMs(g.at - now)
  return (
    <span className="dsh-cz-bug" role="timer" aria-label={cdAria(g.label, g.at - now, t)}>
      <i className="dsh-lamp" aria-hidden="true" />
      <span aria-hidden="true">{g.label}</span>
      <b className="num" aria-hidden="true">{p.d}{t('lucky.unitD')} {pad2(p.h)}:{pad2(p.m)}:{pad2(p.s)}</b>
    </span>
  )
}

function Ticker({ c, t }: { c: CompetitionSummary; t: TFunction }) {
  const top = (c.top ?? []).slice(0, 3)
  // 内容复制两份首尾相接，走满一份就无缝回到起点 / two copies end to end loop seamlessly
  const one = (k: string) => (
    <>
      {top.length > 0
        ? top.map((r, i) => (
            <span key={`${k}${i}`}>{pad2(i + 1)} <b>{r.profileId
              // 跑马灯整条 aria-hidden（内容有两份），链接不进 Tab 顺序；键盘和读屏走小领奖台里同一个人的链接
              // The ticker is aria-hidden (two copies), so its links stay out of the tab order; the mini podium has the same link
              ? <Link className="dsh-cz-tka" to={`/u/${encodeURIComponent(r.profileId)}`} tabIndex={-1}>{r.displayName}</Link>
              : r.displayName}</b> <span className={scoreTone(c.metric, r.score)}>{fmtCompPct(c.metric, r.score, true)}</span></span>
          ))
        : <span key={`${k}e`}>{t('competition.ticker.empty')}</span>}
      {c.participants != null && <span key={`${k}p`}>{t('competition.ticker.participants', { n: c.participants })}</span>}
      <span key={`${k}l`}>{t('competition.ticker.live')}</span>
    </>
  )
  return <div className="dsh-cz-tick" aria-hidden="true"><div>{one('a')}{one('b')}</div></div>
}

// 头版 / front page
function Front({ c, nowMs, onOpen, t }: { c: CompetitionSummary; nowMs: number; onOpen: () => void; t: TFunction }) {
  const top = c.top ?? []
  const [inn, setInn] = useState(false)
  useEffect(() => { const id = requestAnimationFrame(() => setInn(true)); return () => cancelAnimationFrame(id) }, [])
  const seats = [0, 1, 2].map((i) => {
    const r = top[i]
    return r ? { name: <ProfileLink profileId={r.profileId}>{r.displayName}</ProfileLink>, score: r.score, badgeId: r.equippedBadge, badgeTier: r.equippedBadgeTier } : null
  })
  const rest = top.slice(3, 5)
  return (
    <article className={cls('dsh-cz-front', inn && 'is-in')} aria-label={c.name}>
      <div className="dsh-cz-glow" aria-hidden="true" />
      <div className="dsh-cz-top">
        <StatusRow c={c} tagKey={statusTagKey(c, nowMs)} t={t} />
        <Bug c={c} t={t} />
      </div>
      {/* 整块可点：标题里放真按钮，按钮的 ::after 铺满整块；Tab 只停一次、念出赛名。
          The whole block is clickable through the title's real button (its ::after covers the block). */}
      <h2 className="dsh-cz-name"><button type="button" className="dsh-cz-link" onClick={onOpen}>{c.name}</button></h2>
      <div className="dsh-cz-tl"><PhaseLine c={c} nowMs={nowMs} t={t} /></div>
      <div className="dsh-cz-sub">
        {c.prizeNote && <span className="dsh-cz-prize"><small>{t('competition.prizeLabel')}</small>{c.prizeNote}</span>}
        <span className="num"><small>{t('ar2b.c.period')}</small>{mdRange(c)}</span>
        {c.participants != null && <span className="num"><small>{t('ar2b.c.joined')}</small>{t('ar2b.c.accounts', { n: c.participants })}</span>}
      </div>
      <div className="dsh-cz-go">
        <button type="button" className="dsh-btn dsh-primary" onClick={onOpen}>{t('competition.enterArena')}<Ic n="right" /></button>
      </div>
      <div className="dsh-cz-fr">
        <p className="dsh-ab-k"><i className="dsh-lamp" aria-hidden="true" />{t('ar2b.c.livePodium')}</p>
        <Podium seats={seats} mode="live" t={t} compact metric={c.metric} />
        {rest.length > 0 && (
          <ol className="dsh-cz-rest">
            {rest.map((r, i) => (
              <li key={i} className="dsh-cz-rr">
                <span className="dsh-cz-rn num">{pad2(i + 4)}</span>
                <span className="dsh-cz-rw">{badgeOf(r.equippedBadge, r.equippedBadgeTier)}<ProfileLink profileId={r.profileId} className="truncate">{r.displayName}</ProfileLink></span>
                <span className={cls('dsh-cz-rs num', scoreTone(c.metric, r.score))}>{fmtCompPct(c.metric, r.score, true)}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
      <Ticker c={c} t={t} />
    </article>
  )
}

// 节目单一行 / a programme row
function GuideRow({ c, nowMs, onOpen, t }: { c: CompetitionSummary; nowMs: number; onOpen: () => void; t: TFunction }) {
  const at = parseTime(c.startsAt)
  const wk = at ? new Intl.DateTimeFormat(LOCALE_TAG[currentLang()], { weekday: 'short', timeZone: SITE_TZ }).format(at) : ''
  const hm = at ? fmtStamp(at, { clock: 'hm' }).split(' ')[1] : ''
  const cd = countdownOf(c, nowMs, t)
  const tagKey = statusTagKey(c, nowMs)
  return (
    <li>
      <button type="button" className="dsh-cz-gr" onClick={onOpen}>
        <span className="dsh-cz-gt num"><b>{at ? fmtStamp(at) : EMPTY}</b><small>{wk}{hm ? ` · ${hm}` : ''}</small></span>
        <i className="dsh-cz-gd" aria-hidden="true" />
        <span className="dsh-cz-gm">
          <b>{c.name}</b>
          <small>{t(`leaderboard.boards.${c.metric}`)} · {t(`competition.track.${c.track}`)} · {t(`competition.enrollment.${c.enrollment}`)}</small>
        </span>
        <span className="dsh-cz-gz">{c.prizeNote && <><small>{t('competition.prizeLabel')}</small><span>{c.prizeNote}</span></>}</span>
        <span className="dsh-cz-gi num">{cd ? `${cd.label} ${cd.value}` : c.startsAt ? fmtDay(c.startsAt) : EMPTY}</span>
        <span className={cls('dsh-ab-s', tagKey === 'regOpen' && 'is-live')}>
          {tagKey === 'regOpen' && <i aria-hidden="true" />}
          {t(`competition.status.${tagKey}`)}
        </span>
        <Ic n="right" />
      </button>
    </li>
  )
}

// 荣誉墙一块 / a plaque on the hall of champions
function Plaque({ c, onOpen, t }: { c: CompetitionSummary; onOpen: () => void; t: TFunction }) {
  const settled = c.status === 'settled'
  const champ = settled ? c.champion ?? null : null
  const end = parseTime(c.endsAt)
  const ym = end ? fmtStamp(end, { year: 'always' }).slice(0, 7) : EMPTY
  // 冠军名进公开主页：整块是按钮，按钮里不能套链接，所以链接放在按钮外面，量出名字的位置盖上去
  // The champion's name opens their profile: the plaque is a button (no links inside), so the link sits
  // outside it, laid exactly over the name.
  const pid = champ?.profileId ?? null
  const btn = useRef<HTMLButtonElement>(null)
  const nm = useRef<HTMLSpanElement>(null)
  const [over, setOver] = useState<CSSProperties | null>(null)
  useLayoutEffect(() => {
    const b = btn.current
    const n = nm.current
    if (!pid || !b || !n) { setOver(null); return }
    // 量的是相对按钮的位置，按钮悬停时上浮 2px 不影响 / measured against the button, so its hover lift doesn't matter
    const place = () => {
      const a = b.getBoundingClientRect()
      const r = n.getBoundingClientRect()
      setOver({ left: b.offsetLeft + r.left - a.left, top: b.offsetTop + r.top - a.top, width: r.width, height: r.height })
    }
    place()
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(place)
      ro.observe(b)
      ro.observe(n)
      return () => ro.disconnect()
    }
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [pid, champ?.displayName])
  return (
    <li className={cls('dsh-cz-pq', champ ? 'is-won' : !settled ? 'is-wait' : 'is-none')}>
      <button ref={btn} type="button" onClick={onOpen} aria-label={c.name}>
        <span className="dsh-cz-pqm" aria-hidden="true" dangerouslySetInnerHTML={{ __html: podSvg(1, 52, t('ar2b.c.place1')) }} />
        <span className="dsh-cz-pt">
          <small className="num">{c.participants != null ? t('ar2b.c.ym', { ym, n: c.participants }) : ym}</small>
          <b>{c.name}</b>
        </span>
        {champ ? (
          <>
            <span className="dsh-cz-pqc">
              <small>{t('competition.champion')}</small>
              <span>{badgeOf(champ.equippedBadge, champ.equippedBadgeTier)}<span ref={nm} className={cls('truncate', pid && 'dsh-cz-pqn')}>{champ.displayName}</span></span>
            </span>
            <em className="num">{fmtCompPct(c.metric, champ.score, true)}</em>
          </>
        ) : (
          <span className="dsh-cz-pw">
            {settled ? t('competition.noChampion') : t('competition.settling')}
            <small>{settled ? t('ar2b.c.noneHint') : t('ar2b.c.mayChange')}</small>
          </span>
        )}
      </button>
      {pid && champ && (
        <Link
          className="dsh-cz-pql"
          to={`/u/${encodeURIComponent(pid)}`}
          style={over ?? { display: 'none' }}
          aria-label={`${t('competition.champion')} · ${champ.displayName}`}
        />
      )}
    </li>
  )
}

export default function CompList2({ data, onOpen, t }: { data: CompetitionListGrouped; onOpen: (id: string) => void; t: TFunction }) {
  const nowMs = useNowTicker()
  const empty = data.running.length === 0 && data.upcoming.length === 0 && data.finished.length === 0
  if (empty) {
    return (
      <div className="dsh-ab-none">
        <span className="dsh-ab-ni"><TrophyIc /></span>
        <b>{t('competition.empty')}</b>
      </div>
    )
  }
  return (
    <div className="dsh-cz">
      {data.running.map((c) => <Front key={c.id} c={c} nowMs={nowMs} t={t} onOpen={() => onOpen(c.id)} />)}
      {/* 只剩往届比赛时先说清楚「现在没有」，不让荣誉墙孤零零地顶在页首 / with only past competitions, say so first instead of opening on a lone hall of fame */}
      {data.running.length === 0 && data.upcoming.length === 0 && (
        <div className="dsh-tile dsh-ab-none dsh-cz-idle">
          <span className="dsh-ab-ni"><TrophyIc /></span>
          <b>{t('ar2b.c.idleT')}</b>
          <span>{t('ar2b.c.idleS')}</span>
        </div>
      )}
      {data.upcoming.length > 0 && (
        <section className="dsh-cz-sec" aria-label={t('ar2b.c.upTitle')}>
          <header className="dsh-cz-sh">
            <p className="dsh-ab-k">{t('competition.upcomingHint')} · {t('ar2b.c.upCount', { n: data.upcoming.length })}</p>
            <h3>{t('ar2b.c.upTitle')}</h3>
          </header>
          <ol className="dsh-cz-guide">
            {data.upcoming.map((c) => <GuideRow key={c.id} c={c} nowMs={nowMs} t={t} onOpen={() => onOpen(c.id)} />)}
          </ol>
        </section>
      )}
      {data.finished.length > 0 && (
        <section className="dsh-cz-sec" aria-label={t('competition.hall')}>
          <header className="dsh-cz-sh">
            <p className="dsh-ab-k">{t('competition.hallHint')}</p>
            <h3>{t('competition.hall')}</h3>
          </header>
          <ul className="dsh-cz-wall">
            {data.finished.map((c) => <Plaque key={c.id} c={c} t={t} onOpen={() => onOpen(c.id)} />)}
          </ul>
        </section>
      )}
    </div>
  )
}

