// 2.0 财经日历（样稿 03 页面样稿/财经日历.html，版本四「浮层」）：
//   上面一条「一周时间带」：左边月历，右边七天，每条竖线是一次公布，高矮是影响大小，白线是现在；
//   下面左边按天列出全部发布（本周已经过去的日子收成一行），右边是选中那一组的详情。
//   手机和平板没有右栏：最上面一张「下一项」，点任何一行，详情在屏幕正中间弹出来；手机一次只看一天，左右划换天。
// 数据、刷新和筛选还是原来 EconCalendarPanel（用户端）那一套：同一个接口、同样的自动刷新、影响筛选记在本机、
// 周末本周没有待公布的橙 / 红数据就翻到下一周、仪表盘点进来的 ?day= / ?focus=。
//
// The 2.0 economic calendar: a week band (mini month on the left, seven days with one bar per release,
// bar height = impact, a white line for now), the per-day list (past days of this week folded into one
// line) and the selected group's detail on the right. Phones and tablets have no right column: a "next"
// card on top and the detail in a centred dialog; phones show one day at a time and swipe between days.
// Data, refresh and filters are the user-mode EconCalendarPanel's: same endpoint, same auto refresh,
// impact levels remembered locally, the weekend jump to next week, and ?day= / ?focus= from the dashboard.
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type MouseEvent as RMouseEvent, type PointerEvent as RPointerEvent, type ReactNode, type TouchEvent } from 'react'
import { createPortal } from 'react-dom'
import { useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { econApi } from '../../api/client'
import type { EconGroup } from '../../api/econTypes'
import type { Position } from '../../api/types'
import { displaySymbol, localizeApiError } from '../../api/utils'
import { LOCALE_TAG, currentLang, startSide } from '../../i18n'
import { usePositions } from '../../store/live'
import { useLivePositions } from '../../store/livePositions'
import { useMediaQuery } from '../../utils/useMediaQuery'
import { releaseZh } from '../admin/econ/econNamesZh'
import { addDays, filled, rowsOf, useEconAutoRefresh, weekStartOf, ymd, type Row } from '../admin/econ/econShared'
import { CurrencyFlag } from '../charts/pro/SymbolLogo'
import Ic from '../dash2/Ic'
import CalDetail from './CalDetail'
import Dlg, { XBtn } from './Dlg'
import { Cd, DAY, Imp, Tri, atMs, fmtN, compare, dayOf, hm, parseDay, stateOf, type CalState } from './calKit'

const LEVELS_KEY = 'econ.impactLevels'
const LEVELS = [3, 2, 1]

type Ent = { g: EconGroup; d: string; at: number; rows: Row[]; shown: Row[]; mine: boolean }

const TZ = (() => {
  const m = -new Date().getTimezoneOffset(), h = Math.floor(Math.abs(m) / 60), r = Math.abs(m) % 60
  return `UTC${m < 0 ? '−' : '+'}${h}${r ? ':' + String(r).padStart(2, '0') : ''}`
})()

/* ───────── 小月历 / mini month ───────── */

// 月历上「有高影响数据的日子」：按月取一次（只要高影响，接口一次最多 14 天，分几段取），记在内存里。
// High-impact days for the mini month: fetched once per month (high impact only, in 14-day slices — the
// endpoint's limit) and kept in memory.
const hiCache = new Map<string, Promise<Set<string>>>()
function hiDays(first: Date, n: number): Promise<Set<string>> {
  const key = `${ymd(first)}:${n}`
  let p = hiCache.get(key)
  if (!p) {
    const from = addDays(first, -1), total = n + 2, parts: Promise<EconGroup[]>[] = []
    for (let i = 0; i < total; i += 14) parts.push(econApi.calendar(ymd(addDays(from, i)), Math.min(14, total - i), 3).then((r) => r.items, () => []))
    p = Promise.all(parts).then((all) => new Set(all.flat().filter((g) => g.importance >= 3 && g.status !== 'cancelled').map(dayOf)))
    hiCache.set(key, p)
  }
  return p
}

function Month({ week, onPick, loc, pop, close }: { week: Date; onPick: (w: Date) => void; loc: string; pop?: boolean; close?: ReactNode }) {
  const { t } = useTranslation()
  const [month, setMonth] = useState(() => { const m = addDays(week, 3); return new Date(m.getFullYear(), m.getMonth(), 1) })
  useEffect(() => {
    // 选中的周跑到别的月份时，月历跟过去 / follow the picked week into another month
    const inView = (d: Date) => d.getFullYear() === month.getFullYear() && d.getMonth() === month.getMonth()
    if (!inView(week) && !inView(addDays(week, 6))) setMonth(new Date(week.getFullYear(), week.getMonth(), 1))
  }, [week, month])
  const first = weekStartOf(month)
  const weeks = Array.from({ length: 6 }, (_, i) => addDays(first, i * 7)).filter((w, i) => i < 4 || w.getMonth() === month.getMonth())
  const today = ymd(new Date())
  const picked = ymd(week)
  const names = Array.from({ length: 7 }, (_, i) => addDays(first, i).toLocaleDateString(loc, { weekday: 'narrow' }))
  const [hi, setHi] = useState<Set<string>>(() => new Set())
  const firstKey = ymd(first), nDays = weeks.length * 7
  useEffect(() => {
    let alive = true
    void hiDays(parseDay(firstKey), nDays).then((s) => { if (alive) setHi(s) })
    return () => { alive = false }
  }, [firstKey, nDays])
  return (
    <div className={`dsh-fc-mo${pop ? ' dsh-pop-in' : ''}`}>
      <header>
        <b className="num">{/^zh/.test(loc) ? `${month.getFullYear()} 年 ${month.getMonth() + 1} 月` : month.toLocaleDateString(loc, { year: 'numeric', month: 'long' })}</b>
        <span>
          <button type="button" className="dsh-fc-ar" aria-label={t('inf2.cal.prevMonth')} onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}><Ic n="left" /></button>
          <button type="button" className="dsh-fc-ar" aria-label={t('inf2.cal.nextMonth')} onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}><Ic n="right" /></button>
        </span>
        {close}
      </header>
      <div className="dsh-fc-mod" aria-hidden="true">{names.map((n, i) => <span key={i}>{n}</span>)}</div>
      {weeks.map((w) => (
        <button key={ymd(w)} type="button" className="dsh-fc-mow" aria-current={ymd(w) === picked ? 'true' : undefined}
          aria-label={t('inf2.cal.weekOf', { d: w.toLocaleDateString(loc, { month: 'short', day: 'numeric' }) })} onClick={() => onPick(w)}>
          {Array.from({ length: 7 }, (_, i) => {
            const d = addDays(w, i)
            return <span key={i} className={`num${d.getMonth() !== month.getMonth() ? ' dsh-out' : ''}${ymd(d) === today ? ' dsh-today' : ''}${hi.has(ymd(d)) ? ' dsh-hi' : ''}`}>{d.getDate()}</span>
          })}
        </button>
      ))}
      <p className="dsh-fc-mon"><i />{t('inf2.cal.hiDays')}</p>
    </div>
  )
}

/* ───────── 页面 / the page ───────── */

// 持仓约 0.3 秒跳一次，只让详情里那几行盈亏跟着走；日历主体只认「持有哪些品种」这个字符串，它变了才重画。
// Positions tick about every 0.3 s and only the detail's P/L rows follow them; the calendar body takes just the
// string of held symbols and re-renders when that changes.
const HeldPositions = createContext<Position[]>([])

export default function Calendar2() {
  const positions = useLivePositions(usePositions())
  const posKey = positions.map((p) => displaySymbol(p.symbol).toUpperCase()).join(',')
  return <HeldPositions.Provider value={positions}><CalendarBody posKey={posKey} /></HeldPositions.Provider>
}

function HeldDetail(props: Omit<ComponentProps<typeof CalDetail>, 'mine'>) {
  const positions = useContext(HeldPositions)
  const ccy = props.g.currency?.toUpperCase()
  const mine = ccy ? positions.filter((p) => displaySymbol(p.symbol).toUpperCase().includes(ccy)) : []
  return <CalDetail {...props} mine={mine} />
}

const CalendarBody = memo(function CalendarBody({ posKey }: { posKey: string }) {
  const { t, i18n } = useTranslation()
  const zh = i18n.language.startsWith('zh')
  const loc = LOCALE_TAG[currentLang()]
  const phone = useMediaQuery('(max-width: 760px)')
  const wide = useMediaQuery('(min-width: 1100px)')

  // 从仪表盘「今日财经」点进来：?day= 决定打开哪一周、哪一天，?focus= 是要选中的那一组
  // From the dashboard tile: ?day= picks the week and day, ?focus= the group to select
  const [params] = useSearchParams()
  const focusKey = params.get('focus')
  const initialDay = params.get('day')
  const [week, setWeekRaw] = useState(() => {
    const d = new Date(`${initialDay ?? ''}T00:00:00`)
    return weekStartOf(Number.isNaN(d.getTime()) ? new Date() : d)
  })

  // 影响筛选：三级各自开关，记在本机（和原来同一个键）/ impact filter, remembered locally (same key as before)
  const [levels, setLevels] = useState<ReadonlySet<number>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(LEVELS_KEY) ?? 'null')
      if (Array.isArray(saved) && saved.length) return new Set(saved.filter((n) => [1, 2, 3].includes(n)))
    } catch { /* 读不到就用默认 / fall back to the default */ }
    return new Set([1, 2, 3])
  })
  const saveLevels = (next: Set<number>) => {
    setLevels(next)
    try { localStorage.setItem(LEVELS_KEY, JSON.stringify([...next])) } catch { /* 存不了也没关系 / not critical */ }
  }
  const toggleLevel = (n: number) => {
    const next = new Set(levels)
    if (next.has(n)) next.delete(n)
    else next.add(n)
    if (!next.size) return // 至少留一级 / keep at least one
    saveLevels(next)
  }
  const [mineOnly, setMineOnly] = useState(false)

  const [data, setData] = useState<{ start: string; items: EconGroup[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), 15_000); return () => window.clearInterval(id) }, [])

  // 后端按 UTC 日期取数，本地一周可能跨进前后一天的 UTC 日期，所以前后各多取一天再按本地日期筛。
  // The backend slices by UTC date; fetch a day either side and filter by local date here.
  const fetchStart = ymd(addDays(week, -1))
  const seq = useRef(0)
  const load = useCallback(async (quiet = false) => {
    const my = ++seq.current
    try {
      const res = await econApi.calendar(fetchStart, 9, 1)
      if (my !== seq.current) return
      setData({ start: fetchStart, items: res.items })
      setError(null)
    } catch (e) {
      if (my !== seq.current || quiet) return
      setError(localizeApiError(e instanceof Error ? e.message : String(e)))
    } finally {
      if (my === seq.current) setReady(true)
    }
  }, [fetchStart])
  useEffect(() => { setError(null); void load() }, [load])
  const loaded = data?.start === fetchStart
  const items = useMemo(() => (loaded ? data!.items : []), [loaded, data])
  // 公布前后每 10 秒、平时每 2 分钟自动刷新 / 10 s around releases, else every 2 min
  useEconAutoRefresh(items, () => void load(true))

  // 开着页面时刚拿到公布值的那几组：竖线、那一行、大数字各闪一下（2.6 秒）；第一次读到的不算
  // Groups whose figure arrived while the page was open get the landing animation for 2.6 s; the first load doesn't count
  const hadActual = useRef<Map<string, boolean>>(new Map())
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => {
    if (!loaded) return
    const seen = hadActual.current, landed: string[] = []
    for (const g of items) {
      const has = g.values.some((v) => filled(v.actual))
      if (seen.get(g.key) === false && has) landed.push(g.key)
      seen.set(g.key, has)
    }
    if (!landed.length) return
    setFresh((f) => new Set([...f, ...landed]))
    window.setTimeout(() => setFresh((f) => { const n = new Set(f); landed.forEach((k) => n.delete(k)); return n }), 2600)
  }, [items, loaded])

  // 手机上看哪一天、电脑上高亮哪一天；没选过（或翻了周）时按下面 activeDay 的规则
  // The day shown on phones / highlighted on desktop; unpicked (or after a week change) per activeDay below
  const [picked, setPicked] = useState<string | null>(initialDay)
  const [unfold, setUnfold] = useState<ReadonlySet<string>>(new Set())
  const [sel, setSel] = useState<string | null>(null)
  const setWeek = useCallback((w: Date) => { setPicked(null); setUnfold(new Set()); setSel(null); setWeekRaw(w) }, [])

  // 周末打开时，这一周已经没有还没公布的橙 / 红数据了：自动翻到下一周。只在刚进来、地址里没指定日期时做一次。
  // Opened at the weekend with no orange / red release left this week: jump to next week, once, on
  // arrival without a ?day=; the user's own week changes are left alone afterwards.
  const autoWeek = useRef(!initialDay)
  useEffect(() => {
    if (!ready || !loaded || !autoWeek.current) return
    autoWeek.current = false
    if (ymd(week) !== ymd(weekStartOf(new Date()))) return
    const from = Date.now(), to = addDays(week, 7).getTime()
    const ahead = items.some((g) => { const at = atMs(g); return g.status !== 'cancelled' && g.importance >= 2 && at > from && at < to })
    if (!ahead) setWeek(addDays(week, 7))
  }, [ready, loaded, items, week, setWeek])

  // 和持仓有关：货币出现在持仓品种名里（XAUUSD 跟 USD 有关）/ related to a position: the currency appears in its symbol
  const hasPos = useCallback((ccy: string | null) => !!ccy && posKey.split(',').some((s) => s && s.includes(ccy.toUpperCase())), [posKey])

  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => ymd(addDays(week, i))), [week])
  const today = ymd(new Date(now))
  const isThisWeek = ymd(week) === ymd(weekStartOf(new Date(now)))

  const wk = useMemo(() => {
    const inWeek = new Set(days)
    const list: Ent[] = []
    // 这一周各影响级别有几项（不受筛选影响）/ figures per impact level this week, ignoring the filter
    const counts: Record<number, number> = { 1: 0, 2: 0, 3: 0 }
    for (const g of items) {
      const d = dayOf(g)
      if (!inWeek.has(d)) continue
      const rows = rowsOf(g, zh)
      for (const r of rows) counts[Math.max(1, Math.min(3, r.importance))] += 1
      list.push({ g, d, at: atMs(g), rows, shown: rowsOf(g, zh, levels), mine: hasPos(g.currency) })
    }
    return { list, counts, mineN: list.filter((e) => e.mine).length }
  }, [items, days, zh, levels, hasPos])
  const vis = useCallback((e: Ent) => e.shown.length > 0 && (!mineOnly || e.mine), [mineOnly])
  const byKey = useMemo(() => new Map(wk.list.map((e) => [e.g.key, e])), [wk])

  // 下一个公布时刻（同一时刻可能有好几组）/ the next release moment (several groups may share it)
  const nextAt = useMemo(() => {
    let best = Infinity
    for (const e of wk.list) if (vis(e) && e.g.status !== 'cancelled' && !e.g.allDay && e.at > now && e.at < best) best = e.at
    return Number.isFinite(best) ? best : null
  }, [wk, vis, now])

  // 「下一项」卡片（手机、平板）：先找中高影响的；读到的这几天里不含「现在」就不显示
  // The "next" card (phones, tablets): medium / high first; hidden when the loaded days don't include now
  const nextCard = useMemo(() => {
    if (!loaded) return null
    const s = parseDay(data!.start).getTime()
    if (now < s || now > s + 9 * DAY) return null
    const up = items.filter((g) => g.status !== 'cancelled' && !g.allDay && atMs(g) > now).sort((a, b) => atMs(a) - atMs(b))
    return up.find((g) => g.importance >= 2) ?? up[0] ?? null
  }, [loaded, data, items, now])

  const activeDay = useMemo(() => {
    if (picked && days.includes(picked)) return picked
    const withRows = days.filter((d) => wk.list.some((e) => e.d === d && vis(e)))
    return withRows.find((d) => d >= today) ?? withRows[0] ?? (days.includes(today) ? today : days[0])
  }, [picked, days, wk, vis, today])

  // 选中哪一组：点过的；没点过时本周停在下一项，否则挑一组有预案的高影响 / the clicked group, else a sensible default
  const selKey = useMemo(() => {
    const cur = sel ? byKey.get(sel) : null
    if (cur && vis(cur)) return sel
    const l = wk.list.filter(vis)
    if (isThisWeek) {
      const n = l.find((e) => e.g.status !== 'cancelled' && !e.g.allDay && e.at > now && e.g.importance >= 2) ?? l.find((e) => e.at > now)
      if (n) return n.g.key
    }
    const pv = l.filter((e) => e.g.preview?.status === 'ok' && e.g.status !== 'cancelled')
    const hi = pv.filter((e) => e.g.importance >= 3)
    return ((week.getTime() > now ? hi[0] : hi[hi.length - 1]) ?? pv[0] ?? l[0])?.g.key ?? null
  }, [sel, byKey, vis, wk, isThisWeek, now, week])

  /* ───────── 文案 / labels ───────── */
  const fmtMd = useMemo(() => new Intl.DateTimeFormat(loc, { month: 'short', day: 'numeric' }), [loc])
  const fmtW = useMemo(() => new Intl.DateTimeFormat(loc, { weekday: 'short' }), [loc])
  const fmtLongDay = useMemo(() => new Intl.DateTimeFormat(loc, { month: 'long', day: 'numeric' }), [loc])
  const clock = (g: EconGroup) => (g.allDay || !g.at ? t('econ.allDay') : hm(atMs(g)))
  const when = (g: EconGroup) => {
    const d = dayOf(g)
    const n = Math.round((parseDay(d).getTime() - parseDay(today).getTime()) / DAY)
    const name = n === 0 ? t('econ.todayTag') : n === 1 ? t('inf2.cal.tomorrow') : n === -1 ? t('inf2.cal.yesterday') : `${fmtMd.format(parseDay(d))} ${fmtW.format(parseDay(d))}`
    return `${name} ${clock(g)}`
  }
  const titleOf = (g: EconGroup, rows: Row[]) => {
    const c = g.preview?.status === 'ok' ? g.preview.content : null
    return (c && (zh ? c.title_zh : c.title_en)) || [...new Set(g.releases.map((r) => (zh && releaseZh(r.name)) || r.name))].join(' · ') || rows[0]?.label || ''
  }

  /* ───────── 详情：电脑右栏，窄屏弹窗 / detail: right column on desktop, a dialog when narrow ───────── */
  const [dlg, setDlg] = useState<{ key: string; from: HTMLElement | null } | null>(null)
  const [dlgOpen, setDlgOpen] = useState(false)
  const [monthDlg, setMonthDlg] = useState<HTMLElement | null>(null)
  const [detNew, setDetNew] = useState(0)
  const show = (key: string, from: HTMLElement | null) => {
    setSel(key)
    if (wide) { setDetNew((n) => n + 1); return }
    setDlg({ key, from }); setDlgOpen(true)
  }
  useEffect(() => { if (wide) setDlgOpen(false) }, [wide])

  /* ───────── 换天 / day changes ───────── */
  const spyOff = useRef(0)
  const listRef = useRef<HTMLDivElement>(null)
  const [listNew, setListNew] = useState(0)
  const goDay = (d: string) => {
    setPicked(d)
    if (phone) { setListNew((n) => n + 1); return }
    if (d < today && isThisWeek && !unfold.has(d)) setUnfold(new Set(unfold).add(d))
    window.setTimeout(() => {
      const s = document.querySelector<HTMLElement>(`.dsh-fc-d[data-day="${d}"]`)
      if (!s) return
      spyOff.current = Date.now() + 900
      window.scrollTo({ top: Math.max(0, s.getBoundingClientRect().top + window.pageYOffset - 96), behavior: 'smooth' })
    }, 0)
  }
  // 电脑上滚列表时，七天那一排跟着亮到当前这一天 / on desktop the day row follows the scrolled list
  useEffect(() => {
    if (phone) return
    const spy = () => {
      if (Date.now() < spyOff.current) return
      const secs = Array.from(document.querySelectorAll<HTMLElement>('.dsh-fc-d[data-day]'))
      if (!secs.length || secs[0].getBoundingClientRect().top > 200) return
      let best: HTMLElement | null = null
      for (const s of secs) if (s.getBoundingClientRect().top <= 200) best = s
      if (window.innerHeight + window.pageYOffset >= document.documentElement.scrollHeight - 4) {
        const last = secs[secs.length - 1]
        if (last.getBoundingClientRect().top < window.innerHeight * 0.5) best = last
      }
      const d = best?.dataset.day
      if (d) setPicked((p) => (p === d ? p : d))
    }
    window.addEventListener('scroll', spy, { passive: true })
    return () => window.removeEventListener('scroll', spy)
  }, [phone])

  // 手机：列表上左右划换一天 / phones: swipe the list to change day
  const swipe = useRef<{ x: number; y: number; t: number } | null>(null)
  const onTouchStart = (e: TouchEvent) => {
    const p = e.touches[0]
    swipe.current = phone && e.touches.length === 1 ? { x: p.clientX, y: p.clientY, t: Date.now() } : null
  }
  const onTouchEnd = (e: TouchEvent) => {
    const s = swipe.current
    swipe.current = null
    if (!s) return
    const p = e.changedTouches[0], dx = p.clientX - s.x, dy = p.clientY - s.y
    if (Math.abs(dx) > 56 && Math.abs(dx) > 2 * Math.abs(dy) && Date.now() - s.t < 700) {
      const i = days.indexOf(activeDay) + (dx < 0 ? 1 : -1)
      if (i >= 0 && i < 7) goDay(days[i])
    }
  }

  // 从仪表盘点进来带着 ?focus=：选中它、滚过去，窄屏直接弹出详情 / arriving with ?focus=: select, scroll, open on narrow
  const focused = useRef(false)
  useLayoutEffect(() => {
    if (focused.current || !focusKey || !loaded) return
    focused.current = true
    const e = byKey.get(focusKey)
    if (!e) return
    setSel(focusKey)
    setPicked(e.d)
    if (e.d < today && isThisWeek) setUnfold((u) => new Set(u).add(e.d))
    window.setTimeout(() => {
      const b = document.querySelector<HTMLElement>(`.dsh-fc-g[data-key="${CSS.escape(focusKey)}"]`)
      if (!b) return
      b.scrollIntoView({ block: 'center' })
      if (!window.matchMedia('(min-width: 1100px)').matches) { setDlg({ key: focusKey, from: b }); setDlgOpen(true) }
    }, 60)
  }, [focusKey, loaded, byKey, today, isThisWeek])

  /* ───────── 时间带：指针靠近哪条就提示哪条 / the band: hover tip on the nearest bar ───────── */
  const plotRef = useRef<HTMLDivElement>(null)
  const [tip, setTip] = useState<{ key: string; x: number; y: number } | null>(null)
  const tipRef = useRef<HTMLDivElement>(null)
  // 提示跟样稿一样贴在竖线顶上、不出屏幕；页面一滚就收起 / the tip sits on the bar top, kept on screen; scrolling hides it
  useLayoutEffect(() => {
    const el = tipRef.current
    if (!el || !tip) return
    const w = el.offsetWidth
    el.style.left = `${Math.max(w / 2 + 10, Math.min(window.innerWidth - w / 2 - 10, tip.x))}px`
  })
  useEffect(() => {
    if (!tip) return
    const off = () => setTip(null)
    window.addEventListener('scroll', off, { passive: true })
    return () => window.removeEventListener('scroll', off)
  }, [tip])
  const nearBar = (clientX: number) => {
    let best: HTMLElement | null = null, bd = 13
    plotRef.current?.querySelectorAll<HTMLElement>('.dsh-fc-b:not(.dsh-off)').forEach((n) => {
      const r = n.getBoundingClientRect(), q = Math.abs(r.left + r.width / 2 - clientX)
      if (q < bd) { bd = q; best = n }
    })
    return best as HTMLElement | null
  }
  const onPlotMove = (e: RPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') return
    const n = nearBar(e.clientX)
    if (!n) { if (tip) setTip(null); return }
    const key = n.dataset.key!
    if (tip?.key === key) return
    const r = n.getBoundingClientRect()
    setTip({ key, x: r.left + r.width / 2, y: r.top })
  }
  const onPlotClick = (e: RMouseEvent<HTMLDivElement>) => {
    const n = phone ? null : nearBar(e.clientX)
    const col = (e.target as HTMLElement).closest<HTMLElement>('.dsh-fc-pc')
    if (!n) { if (col?.dataset.day) goDay(col.dataset.day); return }
    const key = n.dataset.key!, ent = byKey.get(key)
    if (ent) goDay(ent.d)
    if (wide) show(key, null)
    else window.setTimeout(() => show(key, document.querySelector<HTMLElement>(`.dsh-fc-g[data-key="${CSS.escape(key)}"]`)), 420)
  }

  /* ───────── 画 / render ───────── */
  const blank = !loaded
  const weekLabel = `${fmtMd.format(week)} – ${fmtMd.format(addDays(week, 6))}`

  const bars = (d: string) => {
    let last = -9
    const gap = phone ? 6.4 : 3.7
    const d0 = parseDay(d).getTime()
    return wk.list.filter((e) => e.d === d && !e.g.allDay && Number.isFinite(e.at)).map((e) => {
      // 同一刻的两条错开一点，不叠成一条 / nudge bars at the same moment apart
      let x = ((e.at - d0) / DAY) * 100
      if (x - last < gap) x = last + gap
      last = x
      const s = stateOf(e.g, now)
      const cls = `dsh-fc-b dsh-fc-l${Math.max(1, Math.min(3, e.g.importance))}${s === 'done' || s === 'off' ? ' dsh-done' : ''}${vis(e) ? '' : ' dsh-off'}${e.g.key === selKey ? ' dsh-sel' : ''}${tip?.key === e.g.key ? ' dsh-hov' : ''}${fresh.has(e.g.key) ? ' dsh-fresh' : ''}`
      return <i key={e.g.key} className={cls} data-key={e.g.key} style={{ [startSide()]: `${Math.min(98.4, x).toFixed(2)}%` }} />
    })
  }

  const tipEnt = tip ? byKey.get(tip.key) : null
  const tipText = (() => {
    if (!tipEnt) return null
    const g = tipEnt.g, v = tipEnt.rows[0]?.v, s = stateOf(g, now)
    const o = s === 'done' && v ? compare(v.actual, v.consensus) : null
    const extra = s === 'off' ? t('inf2.cal.cancelled')
      : s === 'done' && v && filled(v.actual) ? `${t('econ.actual')} ${fmtN(v.actual, v.unit, v)}${o ? ' · ' + t(`econ.scenario.consensus.${o}`) : ''}`
        : v && filled(v.consensus) ? `${t('econ.consensus')} ${fmtN(v.consensus, v.unit, v)}` : ''
    return { title: `${g.currency ?? g.country} ${titleOf(g, tipEnt.rows)}`, sub: [clock(g), t(`econ.level.${Math.max(1, Math.min(3, g.importance))}`), extra].filter(Boolean).join(' · ') }
  })()

  const line = (e: Ent, r: Row, i: number, s: CalState, first: number, isNext: boolean) => {
    const g = e.g, v = r.v, sub = i > 0
    const o = s === 'done' && v ? compare(v.actual, v.consensus) : null
    let a: ReactNode
    if (s === 'done') a = v && filled(v.actual) ? <>{fmtN(v.actual, v.unit, v)}{o && <Tri o={o} label={t(`econ.scenario.consensus.${o}`)} />}</> : <span className="dsh-fc-dash">{!v ? (sub || g.allDay ? '' : t('dash2.cal.ended')) : '—'}</span>
    else if (s === 'off') a = sub ? '' : <span className="dsh-fc-dash">{t('inf2.cal.cancelled')}</span>
    else if (s === 'wait') a = sub ? '' : <span className="dsh-fc-dash dsh-fc-wait">{t('econ.ticker.awaiting')}</span>
    else a = !sub && isNext ? <Cd to={e.at} className={e.at - now < 3_600_000 ? 'dsh-fc-warn' : undefined} /> : <span className="dsh-fc-dash">—</span>
    const c = g.preview?.status === 'ok' ? g.preview.content : null
    const tag = sub || !c || s === 'off' ? null : g.outcome
      ? <span className="dsh-fc-tag dsh-hit">{t(`econ.scenario.${g.outcome.basis ?? 'consensus'}.${g.outcome.outcome}`)}</span>
      : <span className="dsh-fc-tag">{t('econ.previewCol')}</span>
    const lv = Math.max(1, Math.min(3, r.importance))
    return (
      <span key={v?.measure ?? 'name'} className={`dsh-fc-ln${sub ? ' dsh-sub' : ''}`}>
        <span className="dsh-fc-ct num">{sub ? '' : clock(g)}</span>
        <span className="dsh-fc-ci">{(!sub || lv !== first) && <Imp n={lv} label={t(`econ.level.${lv}`)} />}</span>
        <span className="dsh-fc-cc">{!sub && <>{g.currency && <CurrencyFlag currency={g.currency} size={18} />}<span>{g.currency ?? g.country}</span></>}</span>
        <span className="dsh-fc-cn"><span>{r.label}</span>{!sub && s !== 'off' && e.mine && g.importance > 1 && <em className="dsh-fc-you">{t('inf2.cal.pos')}</em>}</span>
        <span className="dsh-fc-ca num">{a}</span>
        <span className="dsh-fc-ce num">{v && filled(v.consensus) ? <><i>{t('econ.consensus')}</i>{fmtN(v.consensus, v.unit, v)}</> : ''}</span>
        <span className="dsh-fc-cp num">{v && filled(v.previous) ? <><i>{t('econ.previous')}</i>{fmtN(v.previous, v.unit, v)}</> : ''}</span>
        <span className="dsh-fc-cg">{tag}</span>
      </span>
    )
  }

  const rowBtn = (e: Ent) => {
    const s = stateOf(e.g, now)
    const isNext = nextAt != null && e.at === nextAt
    const first = Math.max(1, Math.min(3, e.shown[0]?.importance ?? 1))
    return (
      <button
        key={e.g.key}
        type="button"
        data-key={e.g.key}
        className={`dsh-fc-g dsh-is-${s}${e.g.importance >= 3 ? ' dsh-hi' : ''}${isNext ? ' dsh-next' : ''}${fresh.has(e.g.key) ? ' dsh-fresh' : ''}`}
        {...(wide ? { 'aria-pressed': e.g.key === selKey } : { 'aria-haspopup': 'dialog' as const })}
        onClick={(ev) => show(e.g.key, ev.currentTarget)}
      >
        {e.shown.map((r, i) => line(e, r, i, s, first, isNext))}
      </button>
    )
  }

  const foldLine = (d: string, day: Ent[]) => {
    const hi = day.filter((e) => e.g.importance >= 3 && e.g.outcome)
    return (
      <button type="button" className="dsh-fc-fold" aria-expanded="false" onClick={() => setUnfold(new Set(unfold).add(d))}>
        <b>{fmtLongDay.format(parseDay(d))}</b>
        <span className="dsh-w">{fmtW.format(parseDay(d))}</span>
        <span className="dsh-n">{t('inf2.cal.foldN', { n: day.length })}</span>
        <span className="dsh-h">
          {hi.map((e) => (
            <span key={e.g.key} className="dsh-fc-fo">
              {t(`inf2.cal.geo.${e.g.country}`, { defaultValue: e.g.currency ?? e.g.country })} {e.rows.find((r) => r.v?.measure === e.g.outcome!.measure)?.label ?? e.rows[0]?.label}
              <Tri o={e.g.outcome!.outcome} />
              <i>{t(`econ.scenario.${e.g.outcome!.basis ?? 'consensus'}.${e.g.outcome!.outcome}`)}</i>
            </span>
          ))}
        </span>
        <Ic n="chevd" />
      </button>
    )
  }

  const allOn = levels.size === 3 && !mineOnly
  const listBody = (() => {
    if (error && !loaded) {
      return (
        <div className="dsh-tile dsh-fc-empty" role="alert">
          <b>{t('inf2.cal.errTitle')}</b><span>{error}</span>
          <button type="button" className="dsh-tbtn" onClick={() => { setError(null); void load() }}>{t('common.retry')}</button>
        </div>
      )
    }
    if (blank) {
      return (
        <div className="dsh-tile dsh-fc-sk" aria-busy="true" aria-label={t('common.loading')}>
          {Array.from({ length: 8 }, (_, q) => <div key={q} className="dsh-fc-skr"><i style={{ width: 40 }} /><i style={{ width: `${26 + ((q * 37) % 30)}%` }} /><i style={{ width: 52 }} /></div>)}
        </div>
      )
    }
    if (!wk.list.length) {
      return (
        <div className="dsh-tile dsh-fc-empty">
          <Ic n="cal" />
          <b>{t('inf2.cal.emptyWeek')}</b>
          <span>{week.getTime() > weekStartOf(new Date(now)).getTime() + 7 * DAY ? t('inf2.cal.emptyLater') : t('inf2.cal.emptyOther')}</span>
          {!isThisWeek && <button type="button" className="dsh-tbtn" onClick={() => setWeek(weekStartOf(new Date()))}>{t('inf2.cal.backThis')}</button>}
        </div>
      )
    }
    return days.map((d, i) => {
      if (phone && d !== activeDay) return null
      const day = wk.list.filter((e) => e.d === d), seen = day.filter(vis)
      const past = !phone && d < today && isThisWeek
      if (!phone && !seen.length && (past || (!day.length && (i === 0 || i === 6)))) return null
      if (past && !unfold.has(d)) return <section key={d} className="dsh-fc-d dsh-fold" data-day={d}>{foldLine(d, day)}</section>
      let cut = false
      return (
        <section key={d} className="dsh-fc-d" data-day={d}>
          <header className="dsh-fc-dh">
            <h2>{fmtLongDay.format(parseDay(d))}<span>{fmtW.format(parseDay(d))}</span>{d === today && <em>{t('econ.todayTag')}</em>}</h2>
            {past && <button type="button" className="dsh-link" aria-expanded="true" onClick={() => { const u = new Set(unfold); u.delete(d); setUnfold(u) }}>{t('inf2.cal.fold')}</button>}
            {seen.length > 0 && <span className="dsh-fc-hd" aria-hidden="true"><span>{t('econ.actual')}</span><span>{t('econ.consensus')}</span><span>{t('econ.previous')}</span><span /></span>}
          </header>
          {!seen.length ? (
            <div className="dsh-tile dsh-fc-none">
              {day.length ? t('inf2.cal.emptyDay') : t('inf2.cal.noneDay')}
              {day.length > 0 && !allOn && <button type="button" className="dsh-link" onClick={() => { saveLevels(new Set([1, 2, 3])); setMineOnly(false) }}>{t('inf2.cal.showAll')}</button>}
            </div>
          ) : (
            <div className="dsh-tile dsh-fc-rows">
              {seen.map((e, j) => {
                const nowLine = d === today && !cut && e.at > now && !e.g.allDay && j > 0
                if (nowLine) cut = true
                return [
                  nowLine ? <p key="now" className="dsh-fc-now"><span className="num">{t('inf2.cal.now', { t: hm(now) })}</span></p> : null,
                  rowBtn(e),
                ]
              })}
            </div>
          )}
        </section>
      )
    })
  })()

  const selEnt = selKey ? byKey.get(selKey) : null
  const detailOf = (g: EconGroup, inDlg: boolean, close?: ReactNode) => {
    const rows = byKey.get(g.key)?.rows ?? rowsOf(g, zh)
    return <HeldDetail g={g} rows={rows} state={stateOf(g, now)} now={now} zh={zh} when={when(g)} title={titleOf(g, rows)} inDlg={inDlg} close={close} fresh={fresh.has(g.key)} />
  }
  const dlgG = dlg ? (byKey.get(dlg.key)?.g ?? items.find((g) => g.key === dlg.key) ?? null) : null

  // 右栏：标题一直在屏幕里，长的内容在面板里滚；下面还有就把底边淡掉
  // Right column: long content scrolls inside the panel; fade the bottom edge while there is more
  const detRef = useRef<HTMLElement>(null)
  const [detMore, setDetMore] = useState(false)
  const stick = () => { const el = detRef.current; if (el) setDetMore(el.scrollHeight - el.clientHeight - el.scrollTop > 12) }
  useEffect(() => { const el = detRef.current; if (el) el.scrollTop = 0; stick() }, [selKey, detNew])
  // 右栏出现、或换了一组（内层是新节点）才重新挂 / re-attach only when the column appears or its inner node is replaced
  const hasDet = wide && loaded && wk.list.length > 0 && !!selEnt
  useEffect(() => {
    const el = detRef.current
    if (!hasDet || !el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(stick)
    ro.observe(el)
    if (el.firstElementChild) ro.observe(el.firstElementChild)
    return () => ro.disconnect()
  }, [hasDet, selKey, detNew])

  const nc = nextCard
  const ncRows = nc ? rowsOf(nc, zh) : []
  const ncV = ncRows[0]?.v

  return (
    <div className="dsh-fc">
      {nc && !wide && (
        <button type="button" className="dsh-tile dsh-fc-next" aria-haspopup="dialog" onClick={(e) => show(nc.key, e.currentTarget)}>
          <span className="dsh-fc-nk">
            {nc.currency && <CurrencyFlag currency={nc.currency} size={18} />}
            <span>{t('inf2.cal.next')}</span>
            <Imp n={nc.importance} label={t(`econ.level.${Math.max(1, Math.min(3, nc.importance))}`)} />
            <span className="num">{when(nc)}</span>
          </span>
          <span className="dsh-fc-nr">
            <span className="dsh-fc-nt">
              <b>{titleOf(nc, ncRows)}</b>
              <small className="num">
                {ncV && (filled(ncV.consensus) || filled(ncV.previous))
                  ? [filled(ncV.consensus) && `${t('econ.consensus')} ${fmtN(ncV.consensus, ncV.unit, ncV)}`, filled(ncV.previous) && `${t('econ.previous')} ${fmtN(ncV.previous, ncV.unit, ncV)}`].filter(Boolean).join(' · ')
                  : t('inf2.cal.noFigureShort')}
              </small>
            </span>
            <Cd to={atMs(nc)} className={`dsh-fc-nc num${atMs(nc) - now < 3_600_000 ? ' dsh-soon' : ''}`} />
          </span>
        </button>
      )}

      <section className="dsh-tile dsh-fc-band" aria-label={t('inf2.cal.weekAria')}>
        <Month week={week} onPick={setWeek} loc={loc} />
        <div className="dsh-fc-week">
          <header className="dsh-fc-bar">
            <div className="dsh-fc-nav">
              <button type="button" className="dsh-fc-ar" aria-label={t('inf2.cal.prevWeek')} onClick={() => setWeek(addDays(week, -7))}><Ic n="left" /></button>
              <button type="button" className="dsh-fc-ar" aria-label={t('inf2.cal.nextWeek')} onClick={() => setWeek(addDays(week, 7))}><Ic n="right" /></button>
              <button type="button" className="dsh-fc-lab" aria-haspopup="dialog" onClick={(e) => setMonthDlg(e.currentTarget)}>
                <span className="num">{weekLabel}</span><Ic n="chevd" />
              </button>
              <span className="dsh-fc-tz num" title={t('inf2.cal.tzHint')}>{TZ}</span>
              {!isThisWeek && <button type="button" className="dsh-tbtn dsh-sm" onClick={() => setWeek(weekStartOf(new Date()))}>{t('econ.thisWeek')}</button>}
            </div>
            <div className="dsh-fc-lv" role="group" aria-label={t('econ.impactFilter')}>
              {LEVELS.map((n) => (
                <button key={n} type="button" className="dsh-fc-t" aria-pressed={levels.has(n)} onClick={() => toggleLevel(n)}>
                  <Imp n={n} />
                  <span className="dsh-fc-tl">{t(`econ.level.${n}`)}</span>
                  <span className="dsh-fc-ts">{t(`inf2.cal.lv.${n}`)}</span>
                  {!blank && <b className="num">{wk.counts[n]}</b>}
                </button>
              ))}
              <button type="button" className="dsh-fc-t dsh-mine" aria-pressed={mineOnly} onClick={() => setMineOnly((m) => !m)}>
                <span>{t('inf2.cal.mine')}</span>
                {!blank && <b className="num">{wk.mineN}</b>}
              </button>
            </div>
          </header>
          <div className="dsh-fc-days" role="group" aria-label={t('inf2.cal.pickDay')}>
            {days.map((d) => {
              const seen = wk.list.filter((e) => e.d === d && vis(e)).length
              const isT = d === today
              return (
                <button key={d} type="button" className={`${isT ? 'dsh-today' : ''}${d < today ? ' dsh-past' : ''}${seen ? '' : ' dsh-empty'}`}
                  aria-pressed={d === activeDay} onClick={() => goDay(d)}
                  aria-label={`${fmtMd.format(parseDay(d))} ${fmtW.format(parseDay(d))}${isT ? ' · ' + t('econ.todayTag') : ''} · ${seen ? t('inf2.cal.nGroups', { n: seen }) : t('inf2.cal.noneDay')}`}>
                  <span className="dsh-w">{isT ? t('econ.todayTag') : fmtW.format(parseDay(d))}</span>
                  <b className="num">{parseDay(d).getDate()}</b>
                </button>
              )
            })}
          </div>
          <div className="dsh-fc-plotw">
            <div ref={plotRef} className="dsh-fc-plot" aria-hidden="true" onPointerMove={onPlotMove} onPointerLeave={() => setTip(null)} onClick={onPlotClick}>
              {days.map((d) => (
                <div key={d} data-day={d} className={`dsh-fc-pc${d === today ? ' dsh-today' : ''}${d === activeDay ? ' dsh-on' : ''}`}>
                  {!blank && bars(d)}
                  {d === today && <u className="dsh-fc-nowl" style={{ [startSide()]: `${(((now - parseDay(d).getTime()) / DAY) * 100).toFixed(2)}%` }}><span className="num">{hm(now)}</span></u>}
                </div>
              ))}
            </div>
            {/* 一片小玻璃（样稿 .tip.fc-tip + LQ.auto('.tip','tip')）：一直挂着，显隐用 data-on；字放在里层，引擎在玻璃里塞了两层 <i>
                a small glass tip (sample .tip.fc-tip): mounted once and toggled with data-on; the text sits in an inner
                wrapper because the engine owns the first children */}
            {createPortal(
              <div ref={tipRef} className="dsh dsh-tip dsh-fc-tip" data-lq="tip" aria-hidden="true" data-on={tip && tipText ? '' : undefined} style={tip ? { left: tip.x, top: tip.y } : undefined}>
                <div className="dsh-fc-tipt">{tipText && <><b>{tipText.title}</b><span>{tipText.sub}</span></>}</div>
              </div>,
              document.body,
            )}
          </div>
        </div>
      </section>

      <div className={`dsh-fc-2${blank || !wk.list.length || (error && !loaded) ? ' dsh-one' : ''}`}>
        <div key={listNew} ref={listRef} className={`dsh-fc-list${listNew ? ' dsh-new' : ''}`} onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
          {listBody}
        </div>
        {hasDet && selEnt && (
          <aside ref={detRef} className={`dsh-tile dsh-fc-det${detMore ? ' dsh-more' : ''}`} aria-label={t('inf2.cal.detAria')} onScroll={stick}>
            <div key={`${selKey}:${detNew}`} className="dsh-fc-detin">{detailOf(selEnt.g, false)}</div>
          </aside>
        )}
      </div>

      <p className="dsh-fc-foot">{t('inf2.cal.foot')}</p>

      <Dlg open={dlgOpen && !!dlgG} onClose={() => setDlgOpen(false)} from={dlg?.from ?? null} label={dlgG ? titleOf(dlgG, rowsOf(dlgG, zh)) : ''} className="dsh-fc-dlg">
        {dlgG && detailOf(dlgG, true, <XBtn label={t('common.close')} onClick={() => setDlgOpen(false)} />)}
      </Dlg>
      <Dlg open={!!monthDlg} onClose={() => setMonthDlg(null)} from={monthDlg} label={t('inf2.cal.pickWeek')} width={360} className="dsh-fc-dlg">
        <Month week={week} loc={loc} pop onPick={(w) => { setMonthDlg(null); setWeek(w) }} close={<XBtn label={t('common.close')} onClick={() => setMonthDlg(null)} />} />
      </Dlg>
    </div>
  )
})
