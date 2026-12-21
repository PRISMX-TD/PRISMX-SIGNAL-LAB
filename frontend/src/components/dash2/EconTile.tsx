// 2.0 仪表盘的今日财经：下一条数据单独放大（倒计时、货币、重要性、预期 / 前值），
// 它的货币在焦点品种里时多一行提醒；下面列今天其余的数据，已公布的带公布值。
// 数据和原来的 EconTodayCard 同一个来源、同一套筛选（重要性 2、3 级），只换了排法。
// 今天已经没有还没公布的数据了（都公布完，或者周末根本没有）：自动换成接下来最近有数据的那一天，
// 上面写一句「接下来是 X 月 X 日 周X」，下一条的倒计时照样走（超过一天写成「N 天 N 小时」）。
//
// Today's economy: the next release enlarged with a countdown (plus a warning when its currency is
// in the focus symbol), the rest of today listed below. Same source and filter as EconTodayCard.
// When nothing is left to come today (all released, or a weekend with none), it moves on to the next day
// that has releases, says which day, and counts down to its first one.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { econApi } from '../../api/client'
import type { EconGroup } from '../../api/econTypes'
import { parseTime } from '../../api/utils'
import { Countdown, addDays, dayKey, filled, fmtNum, isPast, rowsOf, useEconAutoRefresh, ymd, type Row } from '../admin/econ/econShared'
import Ic from './Ic'

const LEVELS: ReadonlySet<number> = new Set([2, 3])
const MAX_ROWS = 6

function Imp({ n, label }: { n: number; label: string }) {
  return (
    <span className="dsh-imp" role="img" aria-label={label}>
      {[1, 2, 3].map((i) => <i key={i} className={i <= n ? 'dsh-on' : undefined} />)}
    </span>
  )
}

export default function EconTile({ focusSym }: { focusSym: string | null }) {
  const { t, i18n } = useTranslation()
  const zh = i18n.language.startsWith('zh')
  const [items, setItems] = useState<EconGroup[] | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const load = useCallback(async (alive: () => boolean = () => true) => {
    try {
      // 从昨天起取 9 天：今天没有了还能往后找到下一个有数据的日子（长周末也够）
      // 9 days from yesterday, so the next day with releases is in reach even over a long weekend
      const cal = await econApi.calendar(ymd(addDays(new Date(), -1)), 9, 2)
      if (alive()) setItems(cal.public ? cal.items : null)
    } catch { /* 下一轮再试 / retry next round */ }
  }, [])
  useEffect(() => { let a = true; void load(() => a); return () => { a = false } }, [load])
  useEconAutoRefresh(items, () => void load())
  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), 15_000); return () => window.clearInterval(id) }, [])

  const view = useMemo(() => {
    if (!items) return null
    const today = ymd(new Date(now))
    const byDay = new Map<string, { g: EconGroup; row: Row; past: boolean }[]>()
    for (const g of items) {
      const dk = dayKey(g)
      if (g.status === 'cancelled' || !dk || dk < today) continue
      const rows = rowsOf(g, zh, LEVELS)
      // 一组里取最重要的那一行做代表 / one row per release group: its most important value
      const row = rows.sort((a, b) => b.importance - a.importance)[0]
      if (!row) continue
      const arr = byDay.get(dk) ?? []
      arr.push({ g, row, past: isPast(g, now) })
      byDay.set(dk, arr)
    }
    for (const arr of byDay.values()) arr.sort((a, b) => (a.g.at ?? '').localeCompare(b.g.at ?? ''))
    const list = byDay.get(today) ?? []
    let next = list.find((e) => !e.past && e.g.at) ?? null
    // 今天没有还没公布的了：换成接下来最近有数据的一天 / nothing left today: the next day with releases
    let ahead: string | null = null
    let dayList = list
    if (!next) {
      const day = [...byDay.keys()].filter((d) => d > today).sort()[0]
      if (day) {
        ahead = day
        dayList = byDay.get(day) ?? []
        next = dayList.find((e) => !e.past && e.g.at) ?? null
      }
    }
    const rest = dayList.filter((e) => e !== next)
    // 未公布的排前面（按时间），已公布的排后面 / upcoming first, then released
    rest.sort((a, b) => (a.past ? 1 : 0) - (b.past ? 1 : 0) || (a.past ? (b.g.at ?? '').localeCompare(a.g.at ?? '') : 0))
    return { next, rest: rest.slice(0, MAX_ROWS), more: Math.max(0, rest.length - MAX_ROWS), ahead }
  }, [items, now, zh])

  if (!view) return null
  const clock = (g: EconGroup) => (g.allDay || !g.at ? t('econ.allDay') : new Date(g.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }))
  const link = (g?: EconGroup) => `/calendar?${new URLSearchParams({ day: view.ahead ?? ymd(new Date(now)), ...(g ? { focus: g.key } : {}) })}`
  // 「12月21日 周一」：本地化的月日 + 星期 / localised month-day plus weekday
  const dayLabel = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(i18n.language, { month: 'short', day: 'numeric', weekday: 'short' })
  const nx = view.next
  const ccy = nx ? (nx.g.currency ?? nx.g.country ?? '') : ''
  const affects = !!nx && !!focusSym && !!ccy && focusSym.toUpperCase().includes(ccy.toUpperCase())
  const v = nx?.row.v
  // 有 AI 预案（还没公布的才标，和日历页的「预案」小标同一个判据）
  // Has an AI scenario plan: tagged only while unreleased, same test as the calendar page's tag
  const pvTag = (g: EconGroup) => (g.preview?.status === 'ok' && g.preview.content
    ? <em className="v2r-pv" title={t('dash2.cal.pvTip')}>{t('econ.previewCol')}</em>
    : null)

  return (
    <section className="dsh-tile dsh-cal" aria-label={t('econ.today.title')}>
      <header className="dsh-tile-h">
        <h2>{t('econ.today.title')}</h2>
        <Link className="dsh-link" to="/calendar">{t('dash2.cal.full')}<Ic n="right" /></Link>
      </header>
      {view.ahead && <p className="dsh-cal-ahead">{t('dash2.cal.ahead', { d: dayLabel(view.ahead) })}</p>}
      {nx ? (
        <Link className="dsh-cal-next" to={link(nx.g)}>
          <div>
            <p className="dsh-eyebrow">{view.ahead ? t('dash2.cal.nextOn', { d: dayLabel(view.ahead), t: clock(nx.g) }) : t('dash2.cal.next', { t: clock(nx.g) })}</p>
            <p className="dsh-cal-title">{nx.row.label}</p>
            <p className="dsh-cal-meta">
              <span className="dsh-ccy">{ccy}</span>
              <Imp n={nx.row.importance} label={t('dash2.cal.imp', { n: nx.row.importance })} />
              {pvTag(nx.g)}
              {v && (filled(v.consensus) || filled(v.previous)) && (
                <span>
                  {filled(v.consensus) && t('dash2.cal.fcst', { v: fmtNum(v.consensus, v.unit) })}
                  {filled(v.consensus) && filled(v.previous) && ' · '}
                  {filled(v.previous) && t('dash2.cal.prev', { v: fmtNum(v.previous, v.unit) })}
                </span>
              )}
            </p>
          </div>
          <Countdown to={(parseTime(nx.g.at)?.getTime() ?? NaN)} className="dsh-cal-count num" />
        </Link>
      ) : view.ahead ? null : (
        <p className="dsh-cal-none">{t('dash2.cal.allDone')}</p>
      )}
      {affects && <p className="dsh-cal-warn"><Ic n="bolt" />{t('dash2.cal.warn', { sym: focusSym })}</p>}
      {view.rest.length > 0 && (
        <ul className="dsh-cal-list">
          {view.rest.map(({ g, row, past }) => {
            const rv = row.v
            return (
              <li key={g.key} className={past ? 'dsh-done' : undefined}>
                <span className="dsh-t num">{clock(g)}</span>
                <span className="dsh-ccy">{g.currency ?? g.country}</span>
                {!past && pvTag(g)
                  ? <Link className="dsh-ti v2r-ti-pv" to={link(g)}><span>{row.label}</span>{pvTag(g)}</Link>
                  : <Link className="dsh-ti" to={link(g)}>{row.label}</Link>}
                {past ? (
                  rv && filled(rv.actual)
                    ? <span className="dsh-v num">{fmtNum(rv.actual, rv.unit)}{filled(rv.consensus) && <small>{t('dash2.cal.fcst', { v: fmtNum(rv.consensus, rv.unit) })}</small>}</span>
                    : <span className="dsh-v dsh-is-end">{t('dash2.cal.ended')}</span>
                ) : g.at ? (
                  <Countdown to={(parseTime(g.at)?.getTime() ?? NaN)} className="dsh-v num" />
                ) : <span className="dsh-v" />}
              </li>
            )
          })}
        </ul>
      )}
      {/* 多出来的不在这里列，给一个去日历的入口 / the overflow isn't listed here; link to the calendar instead */}
      {view.more > 0 && (
        <Link className="dsh-link v2r-cal-more" to={link()}>{t('dash2.cal.more', { n: view.more })}<Ic n="right" /></Link>
      )}
    </section>
  )
}
