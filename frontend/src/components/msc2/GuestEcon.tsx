// 游客预览的「今日财经」：和仪表盘的 dash2/EconTile 一模一样的排法，只把数据换成公开接口
// （guest/previewData 的 loadGuestEcon：参数固定在服务端、预案只有标记）。EconTile 直接调需要登录的 econApi，
// 游客用不了，所以复制一份、只改数据来源；样式完全沿用 .dsh-cal。
// Guest copy of dash2/EconTile: same layout, fed by the public econ feed (loadGuestEcon) instead of
// the signed-in econApi. Links to /calendar are caught by the guest gate like any other action.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import type { EconGroup } from '../../api/econTypes'
import { parseTime } from '../../api/utils'
import { Countdown, dayKey, filled, fmtNum, isPast, rowsOf, useEconAutoRefresh, ymd, type Row } from '../admin/econ/econShared'
import Ic from '../dash2/Ic'
import { loadGuestEcon } from '../../guest/previewData'
import { DEMO_EVENTS } from './GuestDemo'
import { DemoTag } from './GuestBoard'

const LEVELS: ReadonlySet<number> = new Set([2, 3])
const MAX_ROWS = 6

function Imp({ n, label }: { n: number; label: string }) {
  return (
    <span className="dsh-imp" role="img" aria-label={label}>
      {[1, 2, 3].map((i) => <i key={i} className={i <= n ? 'dsh-on' : undefined} />)}
    </span>
  )
}

export default function GuestEcon({ focusSym }: { focusSym: string | null }) {
  const { t, i18n } = useTranslation()
  const zh = i18n.language.startsWith('zh')
  const [items, setItems] = useState<EconGroup[] | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const load = useCallback(async (alive: () => boolean = () => true) => {
    try {
      const cal = await loadGuestEcon()
      if (alive()) setItems(cal.public ? cal.items : null)
    } catch { /* 下一轮再试 / retry next round */ }
  }, [])
  useEffect(() => { let a = true; void load(() => a); return () => { a = false } }, [load])
  useEconAutoRefresh(items, () => void load())
  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), 15_000); return () => window.clearInterval(id) }, [])

  const view = useMemo(() => {
    if (!items) return null
    const today = ymd(new Date(now))
    const list: { g: EconGroup; row: Row; past: boolean }[] = []
    for (const g of items) {
      if (g.status === 'cancelled' || dayKey(g) !== today) continue
      const past = isPast(g, now)
      const rows = rowsOf(g, zh, LEVELS)
      // 一组里取最重要的那一行做代表 / one row per release group: its most important value
      const row = rows.sort((a, b) => b.importance - a.importance)[0]
      if (row) list.push({ g, row, past })
    }
    list.sort((a, b) => (a.g.at ?? '').localeCompare(b.g.at ?? ''))
    const next = list.find((e) => !e.past && e.g.at) ?? null
    const rest = list.filter((e) => e !== next)
    // 未公布的排前面（按时间），已公布的排后面 / upcoming first, then released
    rest.sort((a, b) => (a.past ? 1 : 0) - (b.past ? 1 : 0) || (a.past ? (b.g.at ?? '').localeCompare(a.g.at ?? '') : 0))
    return { next, rest: rest.slice(0, MAX_ROWS) }
  }, [items, now, zh])

  if (!view) return null
  // 今天公开日历里一条都没有：换成样稿那几条演示数据，卡上标「演示数据」，不留一张空卡
  // Nothing on today's public calendar: show the sample's demo events, tagged, instead of an empty tile
  if (!view.next && !view.rest.length) return <DemoEcon focusSym={focusSym} now={now} />
  const clock = (g: EconGroup) => (g.allDay || !g.at ? t('econ.allDay') : new Date(g.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }))
  const link = (g?: EconGroup) => `/calendar?${new URLSearchParams({ day: ymd(new Date(now)), ...(g ? { focus: g.key } : {}) })}`
  const nx = view.next
  const ccy = nx ? (nx.g.currency ?? nx.g.country ?? '') : ''
  const affects = !!nx && !!focusSym && !!ccy && focusSym.toUpperCase().includes(ccy.toUpperCase())
  const v = nx?.row.v

  return (
    <section className="dsh-tile dsh-cal" aria-label={t('econ.today.title')}>
      <header className="dsh-tile-h">
        <h2>{t('econ.today.title')}</h2>
        <Link className="dsh-link" to="/calendar">{t('dash2.cal.full')}<Ic n="right" /></Link>
      </header>
      {nx ? (
        <Link className="dsh-cal-next" to={link(nx.g)}>
          <div>
            <p className="dsh-eyebrow">{t('dash2.cal.next', { t: clock(nx.g) })}</p>
            <p className="dsh-cal-title">{nx.row.label}</p>
            <p className="dsh-cal-meta">
              <span className="dsh-ccy">{ccy}</span>
              <Imp n={nx.row.importance} label={t('dash2.cal.imp', { n: nx.row.importance })} />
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
      ) : (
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
                <Link className="dsh-ti" to={link(g)}>{row.label}</Link>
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
    </section>
  )
}

function DemoEcon({ focusSym, now }: { focusSym: string | null; now: number }) {
  const { t } = useTranslation()
  const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
  const next = DEMO_EVENTS.find((e) => e.at > now) ?? null
  const rest = DEMO_EVENTS.filter((e) => e !== next)
  // 未公布的排前面，已公布的按时间倒着排 / upcoming first, then released newest first
  rest.sort((a, b) => ((a.at <= now ? 1 : 0) - (b.at <= now ? 1 : 0)) || (a.at <= now ? b.at - a.at : a.at - b.at))
  const affects = !!next && !!focusSym && focusSym.toUpperCase().includes(next.ccy)
  return (
    <section className="dsh-tile dsh-cal" aria-label={t('econ.today.title')}>
      <header className="dsh-tile-h">
        <h2>{t('econ.today.title')}<DemoTag /></h2>
        <Link className="dsh-link" to="/calendar">{t('dash2.cal.full')}<Ic n="right" /></Link>
      </header>
      {next ? (
        <Link className="dsh-cal-next" to="/calendar">
          <div>
            <p className="dsh-eyebrow">{t('dash2.cal.next', { t: clock(next.at) })}</p>
            <p className="dsh-cal-title">{t(`msc2.guest.ev.${next.key}`)}</p>
            <p className="dsh-cal-meta">
              <span className="dsh-ccy">{next.ccy}</span>
              <Imp n={next.imp} label={t('dash2.cal.imp', { n: next.imp })} />
              {(next.fcst || next.prev) && (
                <span>
                  {next.fcst && t('dash2.cal.fcst', { v: next.fcst })}
                  {next.fcst && next.prev && ' · '}
                  {next.prev && t('dash2.cal.prev', { v: next.prev })}
                </span>
              )}
            </p>
          </div>
          <Countdown to={next.at} className="dsh-cal-count num" />
        </Link>
      ) : (
        <p className="dsh-cal-none">{t('dash2.cal.allDone')}</p>
      )}
      {affects && <p className="dsh-cal-warn"><Ic n="bolt" />{t('dash2.cal.warn', { sym: focusSym })}</p>}
      <ul className="dsh-cal-list">
        {rest.map((e) => {
          const past = e.at <= now
          return (
            <li key={e.id} className={past ? 'dsh-done' : undefined}>
              <span className="dsh-t num">{clock(e.at)}</span>
              <span className="dsh-ccy">{e.ccy}</span>
              <Link className="dsh-ti" to="/calendar">{t(`msc2.guest.ev.${e.key}`)}</Link>
              {past ? (
                e.actual
                  ? <span className="dsh-v num">{e.actual}{e.fcst && <small>{t('dash2.cal.fcst', { v: e.fcst })}</small>}</span>
                  : <span className="dsh-v dsh-is-end">{t('dash2.cal.ended')}</span>
              ) : <Countdown to={e.at} className="dsh-v num" />}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
