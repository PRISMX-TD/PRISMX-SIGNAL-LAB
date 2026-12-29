// 2.0 排行榜（样稿 03 页面样稿/竞技场.html 的排行榜，第二十一轮定稿「MNO 融合」，assets/arena-lb-v.*）：
//   ① 领奖台：铺满窗口宽，亚军、冠军、季军三块玻璃台阶落在同一条地面上；三枚冠亚季军勋章是立体的，能拖着转、
//      翻过去背面刻着名字和成绩；台阶上写是谁、成绩、和前一名差多少，冠军那块多写本期几笔、账户（打码）、领先亚军多少。
//   ② 左边「你」：大号金属名次、跑赢了榜上百分之几的人、再赢多少超过上一名、入榜→前十→前三→冠军的刻度、
//      本期成绩、距封存、分享；没上榜时是「未上榜」+ 一格一笔的进度。手机上另有一条钉在底栏上方的名次条。
//   ③ 右边名单：前三名用名次币，头像是他戴的勋章（没戴画名字第一个字），手机列到第 8、桌面第 15，其余在「展开全部」。
//   ④ 最下面规则：上榜条件 + 收益率怎么算。
// 样稿里有、产品没有数据的几样没有做：每天收盘名次的回放和日期切换、「比周一」名次变化、名次升降的小标、每个人的等级。
// 数据和状态都在 pages/LeaderboardPage，这里只负责排。
//
// 2.0 leaderboard ("MNO fusion"): the full-width podium with three 3D medals, the "you" card, the roster and
// the rules. Daily replay, rank movement and per-row levels are left out: the backend has no data for them.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import type { LeaderboardBoard, LeaderboardPayload, LeaderboardRow } from '../../api/types'
import { fmtScorePct, fmtStamp, fmtUsd, parseTime } from '../../api/utils'
import { onRovingKeyDown } from '../../utils/rovingTabs'
import { useIsPhone } from '../../utils/hooks/useMediaQuery'
import ProfileLink from '../competition/ProfileLink'
import CashflowRules from '../competition/CashflowRules'
import BadgeIcon from '../badges/BadgeIcon'
import RankCoin from '../badges/RankCoin'
import Ic from '../dash2/Ic'
import Medal3D, { type Medal3DHandle } from './Medal3D'
import { podSvg } from './art'
import ArDlg from './ArDlg'
import { SHARE, TURN } from './parts'
import { countUp, cls, useMotion } from './shared'

export type Period = 'week' | 'month'
export interface Gates { minTradesReturn: number; minTradesWinrate: number; minBaselineUsd: number; winrateRequireProfit: boolean }

// 名单默认列到第几名：手机第 8、桌面第 15 / how far the roster goes by default
const LIST_XS = 8
const LIST_DESK = 15
// 门槛笔数不超过这个数时一格一笔，再多退回一条连续的 / one segment per trade up to this many
const MAX_SEGMENTS = 20
// 手机名次条：底栏上方 10px（同旧页 RankBar）/ the phone bar sits 10px above the tab bar
const BAR_BOTTOM = 'calc(var(--app-tabbar, calc(env(safe-area-inset-bottom, 0px) + 90px)) + 10px)'

// score 是分数（0.124 = 12.4%）；收益榜带正负号，胜率榜不带 / signed on the return board only
// 收益率两位小数、带正负号（负号用真减号），和样稿 sgn 一致 / return: two decimals, signed, true minus sign (sample sgn)
export const fmtScore = (board: LeaderboardBoard, v: number) => board === 'return_pct' ? `${v > 0 ? '+' : v < 0 ? '\u2212' : ''}${Math.abs(v * 100).toFixed(2)}%` : fmtScorePct(v)
// 两人之间的差距：收益榜两位小数（样稿「落后冠军 4.35%」）/ gap between two people, two decimals on the return board
const fmtGap = (board: LeaderboardBoard, v: number) => board === 'return_pct' ? `${Math.abs(v * 100).toFixed(2)}%` : fmtScorePct(v)
const tone = (board: LeaderboardBoard, v: number) => board !== 'return_pct' ? '' : v > 0 ? 'dsh-is-up' : v < 0 ? 'dsh-is-down' : ''
// 后端时间不带时区，走 parseTime / backend times carry no zone
const clockOf = (iso: string | null | undefined) => { const d = parseTime(iso); return d ? fmtStamp(d, { clock: 'hm' }) : '' }

// 「{{gap}}」两边拆开，好把差距加粗 / split a translation around {{gap}} so the gap can be bold
function withBold(s: string, mark: string, bold: ReactNode): ReactNode {
  const i = s.indexOf(mark)
  if (i < 0) return s
  return <>{s.slice(0, i)}<b className="num">{bold}</b>{s.slice(i + mark.length)}</>
}
const MARK = '\u2063'

/* ───────── 小件 / small pieces ───────── */

function Who({ row, cl }: { row: { displayName: string; profileId?: string | null; isSelf?: boolean }; cl?: string }) {
  const { t } = useTranslation()
  return (
    <span className={cls('dsh-lf-who', cl)}>
      <ProfileLink profileId={row.profileId}>{row.displayName}</ProfileLink>
      {row.isSelf && <em className="dsh-lf-you">{t('leaderboard.youTag')}</em>}
    </span>
  )
}

function Avatar({ row, size }: { row: LeaderboardRow; size: number }) {
  if (row.equippedBadge) return <BadgeIcon id={row.equippedBadge} tier={row.equippedBadgeTier ?? 0} earned size={size} />
  return <span className="dsh-lbx-ini" style={{ '--s': `${size}px` } as CSSProperties} aria-hidden="true">{Array.from(row.displayName)[0] ?? '?'}</span>
}

// 一格一笔的进度；门槛太多时是一条连续的 / one segment per required trade, or one bar
function Segs({ done, total }: { done: number; total: number }) {
  const n = Math.max(1, total)
  if (n > MAX_SEGMENTS) {
    return <span className="dsh-lbx-seg dsh-is-solid" aria-hidden="true"><i style={{ width: `${Math.max(0, Math.min(100, (done / n) * 100))}%` }} /></span>
  }
  return (
    <span className="dsh-lbx-seg" style={{ '--n': n } as CSSProperties} aria-hidden="true">
      {Array.from({ length: n }, (_, i) => <i key={i} className={i < done ? 'dsh-on' : undefined} />)}
    </span>
  )
}

/* 分段单选（两榜 / 周-月）：radiogroup + 方向键 / a segmented radiogroup with arrow keys */
function Seg<T extends string>({ label, options, value, onChange, text }: {
  label: string; options: readonly T[]; value: T; onChange: (v: T) => void; text: (v: T) => string
}) {
  return (
    <div className="dsh-sgm dsh-lb-sg" role="radiogroup" aria-label={label} onKeyDown={onRovingKeyDown}>
      {options.map((o) => (
        <button key={o} type="button" role="radio" aria-checked={value === o} tabIndex={value === o ? 0 : -1} onClick={() => onChange(o)}>
          {text(o)}
        </button>
      ))}
    </div>
  )
}

/* ───────── 共用的这一期的数 / per-period numbers ───────── */

export interface BoardCtx {
  data: LeaderboardPayload
  board: LeaderboardBoard
  gates: Gates
  periodLabel: string
  periodShort?: string
  periodEye?: string
  range: string | null
  sealText: string
  sealed: boolean
  baselineAt: string
  /** (榜, 周期)：换组合时名单的展开状态复位 / resets the roster's expanded state */
  ckey: string
  onShare?: () => void
}

function useNums(c: BoardCtx) {
  const { data } = c
  const rows = data.rows
  const me = data.me
  const n = Math.max(rows.length, me?.rank ?? 0)
  const beat = me && n > 1 ? Math.round(((n - me.rank) / (n - 1)) * 100) : null
  const up = me ? rows.find((r) => r.rank === me.rank - 1) ?? null : null
  return { rows, me, n, beat, up }
}

/* ───────── ① 领奖台 / the podium ───────── */

const POD = { 1: 'champ', 2: 'second', 3: 'third' } as const

function Podium({ c }: { c: BoardCtx }) {
  const { t } = useTranslation()
  const motion = useMotion()
  const { data, board } = c
  const by = useMemo(() => new Map(data.rows.slice(0, 3).map((r) => [r.rank, r])), [data.rows])
  const refs = [useRef<Medal3DHandle>(null), useRef<Medal3DHandle>(null), useRef<Medal3DHandle>(null)]
  const [back, setBack] = useState(false)
  const [gl, setGl] = useState(false)
  const svgs = useMemo(() => ([1, 2, 3] as const).map((k) => podSvg(k, 300, t(`ar2a.lb.${POD[k]}`))), [t])
  const [anim, setAnim] = useState(motion)
  useEffect(() => { if (!anim) return; const id = setTimeout(() => setAnim(false), 1800); return () => clearTimeout(id) }, [anim])
  // 领奖台成绩从 0 数上来，冠军最慢（样稿 1500 / 1300 / 1100 毫秒）/ podium scores count up, champion slowest
  const hero = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!motion) return
    ;([1, 2, 3] as const).forEach((k, i) => {
      const r = by.get(k)
      const el = hero.current?.querySelector(`.dsh-k${k} .dsh-lf-cs`)
      const to = parseFloat((el?.textContent ?? '').replace(/[^\d.]/g, ''))
      if (r && el && to > 0) countUp(el, 1500 - i * 200, (x) => fmtScore(board, (r.score * x) / to))
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, board, motion])
  const first = by.get(1)
  const word = first ? first.displayName : c.periodLabel
  const boardName = t(`leaderboard.boards.${board}`)
  const sync = () => setTimeout(() => setBack(refs.some((r) => r.current?.back())), 0)
  // 有一枚在背面就全翻回正面，否则三枚一起翻过去；冠军最后翻
  // Any medal showing its back → all turn to the front; else all turn over, the champion last.
  const flipAll = () => {
    const bk = refs.some((r) => r.current?.back())
    ;[3, 2, 1].forEach((k, i) => {
      const m = refs[k - 1].current
      if (!m || m.back() !== bk) return
      if (motion) setTimeout(() => { m.flip(); sync() }, i * 110)
      else m.flip()
    })
    sync()
  }

  return (
    <section ref={hero} className={cls('dsh-lf-hero', anim && 'dsh-is-in')} aria-label={t('ar2a.lb.podAria')}>
      <p className="dsh-lf-word" aria-hidden="true" style={{ '--len': Math.max(3, Array.from(word).length) } as CSSProperties}><span>{word}</span></p>
      <i className="dsh-lf-spot" aria-hidden="true" />
      <div className="dsh-lf-pod">
        {([1, 2, 3] as const).map((k) => {
          const r = by.get(k)
          const prev = k > 1 ? by.get(k - 1) : undefined
          const nx = by.get(2)
          const label = t(`ar2a.lb.${POD[k]}`)
          const engr = r
            ? { name: `${c.periodLabel} ${label}`, line: boardName, who: r.displayName, foot: `${fmtScore(board, r.score)} · ${r.login}` }
            : { name: `${c.periodLabel} ${label}`, line: boardName, who: t('leaderboard.openSeat'), foot: '' }
          return (
            <div key={k} className={cls('dsh-lf-pc', `dsh-k${k}`, !r && 'dsh-is-open', r?.isSelf && 'dsh-is-me')}>
              <Medal3D
                ref={refs[k - 1]}
                className="dsh-lf-pm"
                flatClass="dsh-lf-flat"
                svg={svgs[k - 1]}
                glKey={`pod${k}`}
                back={engr}
                zoom={1.08}
                intro={motion}
                label={label}
                onTurn={sync}
                onGl={k === 1 ? setGl : undefined}
              />
              <div className="dsh-lf-pd">
                <p className="dsh-lf-pk num">{k === 1 ? t('ar2a.lb.champK', { period: c.periodShort ?? c.periodLabel }) : t('ar2a.lb.placeK', { name: label, n: k })}</p>
                {!r ? (
                  <>
                    <p className="dsh-lf-cn">{t('leaderboard.openSeat')}</p>
                    {k === 1 && (
                      <>
                        <p className="dsh-lf-cd">{c.data.periodStart
                          ? t('leaderboard.emptyBody', { time: c.baselineAt, n: board === 'return_pct' ? c.gates.minTradesReturn : c.gates.minTradesWinrate, usd: fmtUsd(c.gates.minBaselineUsd) })
                          : t('leaderboard.empty')}</p>
                        {data.previousWinner && (
                          <ProfileLink profileId={data.previousWinner.profileId} className="dsh-lbx-prev">
                            <RankCoin rank={1} size={30} />
                            <span>{withBold(t('leaderboard.prevWinner', { name: MARK }), MARK, data.previousWinner.displayName)}</span>
                            <b className="num">{fmtScore(board, data.previousWinner.score)}</b>
                          </ProfileLink>
                        )}
                      </>
                    )}
                  </>
                ) : (
                  <>
                    {/* 名字旁边一枚小勋章：他佩戴的那枚（同 1.0 领奖台）/ the worn badge beside the name, as v1 had */}
                    <div className="dsh-lf-cn">
                      <Who row={r} />
                      {r.equippedBadge && (
                        <span className="dsh-lf-cbg"><BadgeIcon id={r.equippedBadge} tier={r.equippedBadgeTier ?? 0} earned size={k === 1 ? 26 : 22} /></span>
                      )}
                    </div>
                    <p className={cls('dsh-lf-cs', 'num')}>{fmtScore(board, r.score)}</p>
                    {k > 1 && prev && (
                      <p className="dsh-lf-cg num">{withBold(t('ar2a.lb.behind', { name: t(`ar2a.lb.${POD[(k - 1) as 1 | 2]}`), gap: MARK }), MARK, fmtGap(board, prev.score - r.score))}</p>
                    )}
                    {k === 1 && (
                      <>
                        <ul className="dsh-lf-cf num">
                          <li><span>{t('ar2a.lb.thisPeriod')}</span><b>{t('leaderboard.sampleCount', { n: r.sample })}</b></li>
                          <li><span>{t('leaderboard.colAccount')}</span><b>{r.login}</b></li>
                          {nx && <li><span>{t('ar2a.lb.leadSecond')}</span><b>{fmtGap(board, r.score - nx.score)}</b></li>}
                        </ul>
                        {r.profileId && (
                          <Link className="dsh-tbtn dsh-sm dsh-lf-go" to={`/u/${encodeURIComponent(r.profileId)}`}>{t('ar2a.lb.profile')}</Link>
                        )}
                      </>
                    )}
                  </>
                )}
              </div>
            </div>
          )
        })}
      </div>
      {gl && (
        <div className="dsh-lf-bot">
          <button className="dsh-lf-flip" type="button" aria-pressed={back} onClick={flipAll}>{TURN}<span>{back ? t('ar2a.hero.unflip') : t('ar2a.hero.flip')}</span></button>
          <p>{data.rows.length ? t('ar2a.lb.flipHint') : t('ar2a.lb.flipHintEmpty')}</p>
        </div>
      )}
    </section>
  )
}

/* ───────── ② 你 / the "you" card ───────── */

function Track({ n, rank }: { n: number; rank: number | null }) {
  const { t } = useTranslation()
  if (!n) return null
  const me = rank ?? 1e9
  const segs: { k: string; a: number; b: number }[] = []
  if (n > 10) segs.push({ k: 'in', a: n, b: 11 })
  if (n > 3) segs.push({ k: 'top10', a: Math.min(10, n), b: 4 })
  if (n > 1) segs.push({ k: 'top3', a: Math.min(3, n), b: 2 })
  segs.push({ k: 'champ', a: 1, b: 1 })
  return (
    <div className="dsh-lf-track" role="img" aria-label={rank ? t('leaderboard.rankLabel', { n: rank }) : t('leaderboard.notRankedShort')}>
      {segs.map((s) => {
        const f = me <= s.b ? 1 : me > s.a ? 0 : (s.a - me + 1) / (s.a - s.b + 1)
        const on = me <= s.a && me >= s.b
        return (
          <span key={s.k} className={cls(f >= 1 && 'dsh-is-on', on && 'dsh-is-me')}>
            <i style={{ '--f': `${Math.round(f * 100)}%` } as CSSProperties} />
            <b>{t(`ar2a.lb.seg.${s.k}`)}{on && <em className="dsh-lf-you">{t('ar2a.you')}</em>}</b>
            <small className="num">{s.a === s.b ? t('leaderboard.rankLabel', { n: s.a }) : t('ar2a.lb.rankRange', { a: s.a, b: s.b })}</small>
          </span>
        )
      })}
    </div>
  )
}

function Mine({ c }: { c: BoardCtx }) {
  const { t } = useTranslation()
  const { rows, me, n, beat, up } = useNums(c)
  const { data, board, gates } = c
  const ret = board === 'return_pct'
  const eye = `${t(`leaderboard.boards.${board}`)} · ${c.periodEye ?? c.periodLabel}${me ? ` · ${me.rank} / ${n}` : ''}`
  // 进场：子项依次上浮，名次从总人数数到自己（样稿 intro）/ entrance: children rise, the rank counts down from the field size
  const motion = useMotion()
  const box = useRef<HTMLElement>(null)
  const [anim, setAnim] = useState(motion)
  const key = `${board}|${c.periodLabel}`
  useEffect(() => {
    if (!motion) return
    setAnim(true)
    const el = box.current?.querySelector('.dsh-lf-num')
    if (el && me) countUp(el, 1200, (x) => String(Math.round(x)), n)
    const id = setTimeout(() => setAnim(false), 1400)
    return () => clearTimeout(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, motion, !!me])
  const side = (
    <div className="dsh-lf-side">
      <ul className="dsh-lf-stats num">
        <li><h4>{t(`ar2a.lb.mine.${board}`)}</h4><b className={cls('dsh-lbx-gn', me && tone(board, me.score))}>{me ? fmtScore(board, me.score) : '—'}</b></li>
        <li><h4>{c.sealed ? t('ar2a.lb.state') : t('ar2a.lb.sealIn')}</h4><b className="dsh-lbx-gn">{c.sealText}</b></li>
      </ul>
      {c.onShare && <button className="dsh-tbtn dsh-sm" type="button" aria-haspopup="dialog" onClick={c.onShare}>{SHARE}{t('ar2a.lb.shareRank')}</button>}
    </div>
  )
  if (!me) {
    const p = data.progress
    const need = p ? Math.max(0, p.minTrades - p.sample) : 0
    return (
      <section ref={box} className={cls('dsh-lf-top dsh-is-ur', anim && 'dsh-is-in')} aria-label={t('leaderboard.myRank')}>
        <p className="dsh-lbx-k num">{eye}</p>
        <p className="dsh-lbx-ut">{t('leaderboard.notRankedShort')}</p>
        {p ? (
          <>
            <p className="dsh-lbx-ud">{need > 0 ? withBold(t('ar2a.lb.need', { n: MARK }), MARK, need) : t('ar2a.lb.needBase')}</p>
            <Segs done={p.sample} total={p.minTrades} />
            <p className="dsh-lbx-uc num">{t('leaderboard.progressCount', { s: p.sample, n: p.minTrades })}</p>
            {ret && (p.baselineUsd < p.minBaselineUsd
              ? <p className="dsh-lbx-uk dsh-is-low num">{t('leaderboard.progressBaselineLow', { usd: fmtUsd(p.baselineUsd), gap: fmtUsd(p.minBaselineUsd - p.baselineUsd) })}</p>
              : <p className="dsh-lbx-uk num"><Ic n="check" />{t('leaderboard.progressBaselineOk', { usd: fmtUsd(p.baselineUsd) })}</p>)}
            {data.periodStart && <p className="dsh-lbx-un num">{t('leaderboard.progressNote', { time: c.baselineAt })}</p>}
          </>
        ) : (
          <p className="dsh-lbx-ud">{t('leaderboard.notRanked', { n: ret ? gates.minTradesReturn : gates.minTradesWinrate })}</p>
        )}
        <Track n={n} rank={null} />
        {side}
      </section>
    )
  }
  const second = rows.find((r) => r.rank === 2)
  return (
    <section ref={box} className={cls('dsh-lf-top', anim && 'dsh-is-in')} aria-label={t('leaderboard.myRank')}>
      <p className="dsh-lbx-k num">{eye}</p>
      <div className="dsh-lf-lv">
        <b className="dsh-lf-num dsh-lbx-metal num" aria-label={t('leaderboard.rankLabel', { n: me.rank })}>{me.rank}</b>
        <div className="dsh-lf-tt">
          <h2 className="dsh-lf-h">{me.rank === 1 ? t('ar2a.lb.isChamp') : beat != null ? t('ar2a.lb.beat', { n: beat }) : t('ar2a.lb.onBoard')}</h2>
          <span className="dsh-lf-acct num">{me.login}</span>
        </div>
      </div>
      <p className="dsh-lf-g">
        {up
          ? <>{withBold(t(ret ? 'ar2a.lb.gapRet' : 'ar2a.lb.gapWin', { gap: MARK, rank: up.rank }), MARK, fmtGap(board, up.score - me.score))}<Who row={up} /></>
          : <>{t('leaderboard.atTop')}{second && !second.isSelf && <>{t('ar2a.lb.behindYou')}<Who row={second} /></>}</>}
      </p>
      <Track n={n} rank={me.rank} />
      {side}
    </section>
  )
}

/* ───────── ③ 名单 / the roster ───────── */

function Row({ r, board, pin }: { r: LeaderboardRow; board: LeaderboardBoard; pin?: boolean }) {
  const { t } = useTranslation()
  return (
    <li className={cls('dsh-lf-r', r.isSelf && 'dsh-is-me', pin && 'dsh-is-pin')}>
      <span className="dsh-lf-rk num">{r.rank <= 3 ? <RankCoin rank={r.rank} size={26} /> : r.rank}</span>
      <span className="dsh-lf-av"><Avatar row={r} size={32} /></span>
      <span className="dsh-lf-nm">
        <Who row={r} cl="dsh-lf-n1" />
        <small className="num">{r.login} · {t('leaderboard.sampleCount', { n: r.sample })}</small>
      </span>
      <b className={cls('num', tone(board, r.score))}>{fmtScore(board, r.score)}</b>
    </li>
  )
}

function Roster({ c }: { c: BoardCtx }) {
  const { t } = useTranslation()
  const phone = useIsPhone()
  const [all, setAll] = useState(false)
  const { rows, me } = useNums(c)
  const { board, data } = c
  if (!rows.length) {
    return (
      <section className="dsh-lf-race dsh-is-empty" aria-label={t('ar2a.lb.roster')}>
        <header className="dsh-lf-rh"><div><p className="dsh-lbx-k">{t('ar2a.lb.nobody')}</p><h3 className="dsh-lf-rt">{t('ar2a.lb.roster')}</h3></div></header>
        <ol className="dsh-lf-ghost">
          {[1, 2, 3].map((k) => <li key={k}><span className="dsh-lf-rk"><RankCoin rank={k} size={26} /></span><span>{t('leaderboard.openSeat')}</span></li>)}
        </ol>
        <p className="dsh-lf-gp">{t('ar2a.lb.firstIn')}</p>
      </section>
    )
  }
  const cut = phone ? LIST_XS : LIST_DESK
  const K = all ? rows.length : Math.min(rows.length, cut)
  const shown = rows.slice(0, K)
  const meRow = rows.find((r) => r.isSelf)
  const lane = rows.length > K
  const pin = lane && meRow && meRow.rank > K ? meRow : null
  const refreshed = clockOf(data.snapshotAt)
  return (
    <section className="dsh-lf-race" aria-label={t('ar2a.lb.roster')}>
      <header className="dsh-lf-rh">
        <div>
          <p className="dsh-lbx-k num">{t('ar2a.lb.count', { n: Math.max(rows.length, me?.rank ?? 0) })}</p>
          <h3 className="dsh-lf-rt">{t('ar2a.lb.roster')}</h3>
        </div>
      </header>
      <div className="dsh-lf-tb">
        <div className="dsh-lf-th" aria-hidden="true">
          <span>{t('leaderboard.colRank')}</span>
          <span>{t('leaderboard.colTrader')}</span>
          <span>{t(`leaderboard.colScore.${board}`)}</span>
        </div>
        <ol className="dsh-lf-rows">
          {shown.map((r) => <Row key={r.rank} r={r} board={board} />)}
          {pin && <Row r={pin} board={board} pin />}
          {lane && !pin && (
            <li className="dsh-lf-lane"><span className="num">{t('ar2a.lb.lane', { a: K + 1, b: rows.length, n: rows.length - K })}</span></li>
          )}
        </ol>
      </div>
      <footer>
        {rows.length > cut && (
          <button className="dsh-link" type="button" aria-expanded={all} onClick={() => setAll((v) => !v)}>
            {all ? t('ar2a.lb.collapse') : t('leaderboard.showAll', { n: rows.length })}
          </button>
        )}
        {refreshed && <span className="num">{t('leaderboard.lastRefresh', { time: refreshed })}</span>}
      </footer>
    </section>
  )
}

/* ───────── ④ 规则 / the rules ───────── */

function Rules({ c }: { c: BoardCtx }) {
  const { t } = useTranslation()
  const { board, gates } = c
  const ret = board === 'return_pct'
  const items = ret
    ? [t('leaderboard.gates.minTradesReturn', { n: gates.minTradesReturn }), t('leaderboard.gates.minBaseline', { usd: fmtUsd(gates.minBaselineUsd) }), t('leaderboard.gates.deposits'), t('leaderboard.gates.openAtEndReturn'), t('leaderboard.gates.identity')]
    // 盈亏正闸可配（默认关），关着时这条不成立 / the profit gate is configurable; when off the rule isn't true
    : [t('leaderboard.gates.minTradesWinrate', { n: gates.minTradesWinrate }), ...(gates.winrateRequireProfit ? [t('leaderboard.gates.positive')] : []), t('leaderboard.gates.openAtEndWinrate'), t('leaderboard.gates.identity')]
  return (
    <section className="dsh-lbx-r" aria-label={t('leaderboard.rulesTitle')}>
      <div className="dsh-lbx-g">
        <p className="dsh-lbx-k">{t('leaderboard.rulesTitle')} · {t(`leaderboard.boards.${board}`)}</p>
        {c.range && <p className="dsh-lbx-rg num">{c.periodLabel} · {c.range}</p>}
        {ret && <p className="dsh-lbx-lead">{t('leaderboard.gates.returnMetric')}</p>}
        <ul className="num">{items.map((s) => <li key={s}><Ic n="check" /><span>{s}</span></li>)}</ul>
      </div>
      <div className="dsh-lbx-f">
        <CashflowRules minBaselineUsd={gates.minBaselineUsd} variant="board" plain />
      </div>
    </section>
  )
}

/* ───────── 手机名次条 / the phone rank bar ───────── */

function MeBar({ c }: { c: BoardCtx }) {
  const { t } = useTranslation()
  const { me, up } = useNums(c)
  const { board, data } = c
  // 样稿 .me-bar：一条液态玻璃长条（data-lq="bar"，按下有弹性），一直钉在底栏上面；点它从条里长出「我的名次」小窗。
  // 挂到 body：页面外层有 transform 动画，会成为 fixed 的包含块。
  // The sample .me-bar: a liquid-glass bar (data-lq="bar", springy) pinned above the tab bar; tapping grows the
  // my-rank dialog out of it. Portaled to body (a transformed ancestor would contain fixed).
  const btn = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  if (!me && !data.progress) return null
  const p = data.progress
  return createPortal(
    <div className="dsh dsh-lf-bar" style={{ bottom: BAR_BOTTOM }}>
      <button ref={btn} type="button" className="dsh-lf-bar-in" data-lq="bar" data-lq-live="" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {me ? (
          <>
            <RankCoin rank={me.rank} size={38} />
            <span className="dsh-lf-bar-t">
              <b className="num">{t('leaderboard.rankLabel', { n: me.rank })}</b>
              <small className="num">{up ? t('ar2a.lb.gapShort', { rank: up.rank, gap: fmtGap(board, up.score - me.score) }) : t('leaderboard.atTop')}</small>
            </span>
            <b className={cls('dsh-lf-bar-v num', tone(board, me.score))}>{fmtScore(board, me.score)}</b>
          </>
        ) : p ? (
          <>
            <span className="dsh-lf-bar-t dsh-is-lead">
              <b>{t('leaderboard.notRankedShort')}</b>
              <small className="num">{t('leaderboard.progressCount', { s: p.sample, n: p.minTrades })}</small>
            </span>
            <Segs done={p.sample} total={p.minTrades} />
          </>
        ) : null}
      </button>
      {open && (
        <ArDlg from={btn.current} label={t('leaderboard.myRank')} onClose={() => setOpen(false)} className="dsh-lf-mv">
          <div className="dsh-lf-mv-x"><button className="dsh-ara-xb" type="button" aria-label={t('gamification.detail.close')} onClick={() => setOpen(false)}><Ic n="x" /></button></div>
          <Mine c={c} />
        </ArDlg>
      )}
    </div>,
    document.body,
  )
}

/* ───────── 整个页签 / the whole tab ───────── */

export function BoardControls({ board, period, boards, periods, onBoard, onPeriod }: {
  board: LeaderboardBoard; period: Period; boards: readonly LeaderboardBoard[]; periods: readonly Period[]
  onBoard: (b: LeaderboardBoard) => void; onPeriod: (p: Period) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="dsh-lf-ctl">
      <Seg label={t('ar2a.lb.pickBoard')} options={boards} value={board} onChange={onBoard} text={(b) => t(`leaderboard.boards.${b}`)} />
      <Seg label={t('ar2a.lb.pickPeriod')} options={periods} value={period} onChange={onPeriod} text={(p) => t(`leaderboard.periods.${p}`)} />
    </div>
  )
}

export default function Board2({ c }: { c: BoardCtx }) {
  const phone = useIsPhone()
  // 领奖台铺满窗口宽：量一下滚动条有多宽 / the podium spans the window, so measure the scrollbar
  useEffect(() => {
    const set = () => document.documentElement.style.setProperty('--ar2-sbw', `${Math.max(0, window.innerWidth - document.documentElement.clientWidth)}px`)
    set()
    window.addEventListener('resize', set)
    return () => window.removeEventListener('resize', set)
  }, [])
  return (
    <div className="dsh-lf">
      <Podium c={c} />
      <div className="dsh-lf-main">
        <Mine c={c} />
        <Roster key={c.ckey} c={c} />
      </div>
      <Rules c={c} />
      {phone && <MeBar c={c} />}
    </div>
  )
}
