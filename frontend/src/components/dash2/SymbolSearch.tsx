// 搜索品种（样稿 v4.js searchPop）：电脑上是顶栏右边一颗玻璃圆钮，手机上是底栏右边单独一颗圆钮（.searchfab）；
// 面板从钮里长出来，输入代码或名称筛选，上下键挪、回车选，按 / 在任何页面打开。
// 选中以后交给当前页面（lib/searchBus）：仪表盘设成焦点品种，信号页选中它的信号；行情图表换品种；
// 其余页面没有焦点品种的概念，就打开仪表盘并把它设成焦点（样稿里焦点也是跟着带到下一页的）。
//
// Symbol search (the sample's searchPop): a glass round button top-right on desktop, a separate round button
// beside the tab bar on phones. The panel grows out of the button; type to filter, arrows + Enter to pick, "/"
// opens it anywhere. The pick goes to the current page via lib/searchBus; the chart page switches symbol; pages
// without a focus symbol open the dashboard focused on it (the sample carries the focus to the next page too).
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router-dom'
import { useGlobalQuote, useLive } from '../../store/live'
import { displaySymbol } from '../../api/utils'
import SymbolLogo from '../charts/pro/SymbolLogo'
import { chartApi } from '../../api/client'
import type { ChartDayRef } from '../../api/types'
import { emitSearchPick, searchCurrent } from '../../lib/searchBus'
import { ShellIc, usePpMenu } from './Shell'
import { GrowBody } from './Grow'
// 价格格式照 dash2/data.ts 的 fmtPrice（不引那个文件：它会把一大串页面依赖拖进外壳的核心包）
// price format as dash2/data.ts fmtPrice (not imported: it would drag page dependencies into the shell's core bundle)
const fmtPx = (v: number | null | undefined, digits: number) =>
  v == null || !Number.isFinite(v) ? '—' : v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })

// 今日涨跌：算法照 charts/useDayChange（现价对前收，没有前收对今开）。那个文件经 chartConfig 连着整个图表页，
// 外壳不引它，打开面板时自己取一次基准（后端缓存 60 秒）。
// Day change, same maths as charts/useDayChange (bid vs previous close, else today's open). That module links the
// whole chart page through chartConfig, so the shell fetches the refs itself once per open (cached 60 s server-side).
type Refs = Record<string, ChartDayRef>
function dayPct(bid: number | null, ref: ChartDayRef | undefined): number | null {
  if (bid == null || !Number.isFinite(bid) || !ref) return null
  const base = ref.prevClose != null && Number.isFinite(ref.prevClose) && ref.prevClose > 0 ? ref.prevClose : ref.open
  if (!Number.isFinite(base) || base <= 0) return null
  return ((bid - base) / base) * 100
}
function fmtPct(pct: number): string {
  const a = Math.abs(pct), s = a >= 100 ? a.toFixed(0) : a.toFixed(2)
  return Number(s) === 0 ? `${s}%` : `${pct > 0 ? '+' : '−'}${s}%`
}

const SearchIc = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" />
  </svg>
)

// 底栏出现的宽度（和 Layout 的 lg:hidden 同一口径）/ the width where the tab bar shows (Layout's lg:hidden)
const phoneChrome = () => typeof window !== 'undefined' && window.innerWidth < 1024

// 两颗钮（顶栏、底栏）各有一个面板；按 / 时打开看得见的那一颗 / one panel per button; "/" opens the visible one
const openers = new Set<{ btn: () => HTMLElement | null; open: () => void; isOpen: () => boolean }>()
if (typeof document !== 'undefined') {
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return
    const a = document.activeElement as HTMLElement | null
    if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || a.isContentEditable)) return
    if (document.querySelector('[aria-modal="true"]')) return
    for (const o of openers) {
      const b = o.btn()
      if (b && b.offsetWidth > 0) { e.preventDefault(); if (!o.isOpen()) o.open(); return }
    }
  })
}

const Row = memo(function Row({ sym, name, active, current, refs, onPick, curLabel }: {
  sym: string
  name: string
  active: boolean
  current: boolean
  refs: Refs
  onPick: (s: string) => void
  curLabel: string
}) {
  const q = useGlobalQuote(sym)
  const px = q?.bid ?? null
  const pct = dayPct(px, refs[sym])
  return (
    <li>
      <button type="button" className={'v2-sp-row' + (active ? ' is-active' : '')} aria-current={current ? 'true' : undefined} onClick={() => onPick(sym)}>
        <SymbolLogo symbol={sym} size={32} />
        <span className="v2-sp-id"><b>{displaySymbol(sym)}{current && <em>{curLabel}</em>}</b>{name && <small>{name}</small>}</span>
        <span className="v2-sp-px num">{fmtPx(px, q?.digits ?? 2)}</span>
        <span className={'v2-sp-chg num' + (pct == null ? '' : pct > 0 ? ' dsh-is-up' : pct < 0 ? ' dsh-is-down' : '')}>{pct == null ? '—' : fmtPct(pct)}</span>
      </button>
    </li>
  )
})

// 报价和日内基准只在开着的时候订阅 / quotes and day refs are subscribed only while open
function Rows({ rows, at, cur, nameOf, onPick, curLabel }: { rows: string[]; at: number; cur: string | null; nameOf: (s: string) => string; onPick: (s: string) => void; curLabel: string }) {
  const [refs, setRefs] = useState<Refs>({})
  useEffect(() => {
    let alive = true
    chartApi.dayRefs().then((r) => { if (alive) setRefs(r?.items ?? {}) }).catch(() => {})
    return () => { alive = false }
  }, [])
  return <>{rows.map((s, i) => <Row key={s} sym={s} name={nameOf(s)} active={i === at} current={s === cur} refs={refs} onPick={onPick} curLabel={curLabel} />)}</>
}

function SearchList({ open, onPick, onClose }: { open: boolean; onPick: (s: string) => void; onClose: () => void }) {
  const { t } = useTranslation()
  const { activeSymbols } = useLive()
  const [q, setQ] = useState('')
  const [idx, setIdx] = useState(0)
  const [cur, setCur] = useState<string | null>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const nameOf = (s: string) => t(`signals.symbolNames.${s}`, { defaultValue: '' })
  // 每次打开从头来：清空输入、光标落在当前焦点那一行 / every open starts fresh, the cursor on the focus row
  useEffect(() => {
    if (!open) return
    const c = searchCurrent()
    setCur(c); setQ('')
    setIdx(Math.max(0, c ? activeSymbols.indexOf(c) : 0))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  const rows = useMemo(() => {
    const k = q.trim().toLowerCase()
    if (!k) return activeSymbols
    return activeSymbols.filter((s) => s.toLowerCase().includes(k) || displaySymbol(s).toLowerCase().includes(k) || nameOf(s).toLowerCase().includes(k))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, activeSymbols, t])
  const at = Math.max(0, Math.min(idx, rows.length - 1))
  useEffect(() => {
    if (!open) return
    listRef.current?.querySelector('.v2-sp-row.is-active')?.scrollIntoView({ block: 'nearest' })
  }, [at, open])
  return (
    <div className="v2-sp">
      <div className="v2-sp-field">
        <SearchIc />
        <input
          className="v2-sp-q"
          type="text"
          inputMode="search"
          enterKeyHint="go"
          placeholder={t('dock.searchPh')}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-label={t('dock.search')}
          value={q}
          onChange={(e) => { setQ(e.target.value); setIdx(0) }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              if (rows.length) setIdx((at + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length)
            } else if (e.key === 'Enter') {
              e.preventDefault()
              if (rows[at]) onPick(rows[at])
            }
          }}
        />
        <button type="button" className="v2-pp-x" data-lq-live="" onClick={onClose} aria-label={t('dock.searchClose')}><ShellIc n="x" /></button>
      </div>
      <ul className="v2-sp-list" ref={listRef}>
        {open && <Rows rows={rows} at={at} cur={cur} nameOf={nameOf} onPick={onPick} curLabel={t('dock.current')} />}
      </ul>
      {open && !rows.length && <p className="v2-sp-empty">{t('dock.searchNone', { q: q.trim() })}</p>}
    </div>
  )
}

/** fab：手机底栏旁边那颗；否则是电脑顶栏右边那颗 / fab: the phone one beside the tab bar; else the desktop header one */
export default function SymbolSearch({ fab }: { fab?: boolean }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const m = usePpMenu(t('dock.search'), {
    width: 400,
    phoneWidth: (vw) => vw - 32,
    anchor: () => (fab ? 'br' : 'tr'),
    margin: () => (phoneChrome() ? 16 : 12),
  })
  // 电脑上一打开就能打字；手机上不自动弹键盘（样稿 focus）/ desktop focuses the field; phones don't pop the keyboard
  useEffect(() => {
    if (!m.open || phoneChrome()) return
    const id = window.setTimeout(() => m.g.host?.querySelector<HTMLInputElement>('.v2-sp-q')?.focus({ preventScroll: true }), 60)
    return () => window.clearTimeout(id)
  }, [m.open, m.g.host])
  const mref = useRef(m)
  mref.current = m
  useEffect(() => {
    const o = { btn: () => mref.current.btnRef.current, open: () => mref.current.setOpen(true), isOpen: () => mref.current.open }
    openers.add(o)
    return () => { openers.delete(o) }
  }, [])

  const pick = (sym: string) => {
    m.close()
    if (emitSearchPick(sym)) return
    if (pathname === '/charts') navigate(`/charts?symbol=${encodeURIComponent(sym)}`, { replace: true })
    else navigate('/dashboard', { state: { focusSym: sym } })
  }

  return (
    <>
      <button
        ref={m.btnRef}
        type="button"
        className={fab ? 'v2-sfab' : 'v2-gbtn v2-sbtn gl'}
        {...(fab ? { 'data-lq': 'bar', 'data-lq-live': '' } : {})}
        onClick={m.toggle}
        aria-label={t('dock.search')}
        aria-haspopup="dialog"
        aria-expanded={m.open}
      >
        <SearchIc />
      </button>
      <GrowBody g={m.g}>
        <SearchList open={m.open} onPick={pick} onClose={m.close} />
      </GrowBody>
    </>
  )
}
