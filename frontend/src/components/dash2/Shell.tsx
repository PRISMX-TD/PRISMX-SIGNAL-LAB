// 2.0 外壳上的小件（样稿 v4.js 的 .pp 菜单）：从按钮里长出来的菜单、连接状态胶囊、电脑顶栏的「其他」。
// 菜单的右上角贴着按钮的右上角、盖住按钮；点外面、按 Esc、划返回都收起，关上时缩回按钮。
//
// Small pieces of the 2.0 shell (the sample's .pp menus): menus that grow out of their button,
// the connection status pill, and the desktop "More" menu. A menu's top-right corner sits on the
// button's top-right; outside click, Escape and back all close it, shrinking back into the button.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { NavLink, useLocation } from 'react-router-dom'
import { useLive } from '../../store/live'
import { FAIR_MS, GOOD_MS, jitter, latestRtt, netLevel, useNetQuality } from '../../store/netQuality'
import { GrowBody, isPhone, useGrow } from './Grow'
import { EMPTY } from '../../utils/format'

/* ───────── 图标：样稿 demo.js / v4.js 里的那一套（24 格、1.7 描边）───────── */
const P: Record<string, ReactNode> = {
  x: <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />,
  right: <path d="m9.5 6 6 6-6 6" />,
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  bell: <path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2.2h-15L6 16ZM10 20.5a2 2 0 0 0 4 0" />,
  user: <><circle cx="12" cy="8.5" r="3.6" /><path d="M4.8 20c.9-3.6 3.7-5.4 7.2-5.4s6.3 1.8 7.2 5.4" /></>,
  link: <path d="M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1" />,
  layers: <path d="m12 4 8.5 4.5L12 13 3.5 8.5 12 4ZM3.5 12.5 12 17l8.5-4.5M3.5 16.5 12 21l8.5-4.5" />,
  bye: <path d="M10 5H6.5A1.5 1.5 0 0 0 5 6.5v11A1.5 1.5 0 0 0 6.5 19H10M14.5 8l4 4-4 4M18.5 12H10" />,
  globe: <><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c2.4 2.4 3.5 5.2 3.5 8.5s-1.1 6.1-3.5 8.5c-2.4-2.4-3.5-5.2-3.5-8.5S9.6 5.9 12 3.5Z" /></>,
  clock: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>,
  // 「其他」里的入口 / entries in "More"
  arena: <path d="M8 4h8v5a4 4 0 0 1-8 0V4ZM8 6H5.5c0 2.2 1 3.6 2.8 4M16 6h2.5c0 2.2-1 3.6-2.8 4M12 13v4M8.5 20h7" />,
  calendar: <><rect x="3.5" y="5" width="17" height="15" rx="3" /><path d="M3.5 10h17M8 3v4M16 3v4" /></>,
  fundamentals: <><path d="M4 20V4M4 12h16" /><path d="M8.5 12V7.5M13 12v5M17.5 12V9" strokeWidth="3" /></>,
  strategies: <><path d="M5 7h8M17 7h2M5 12h2M11 12h8M5 17h6M15 17h4" /><circle cx="15" cy="7" r="2" /><circle cx="9" cy="12" r="2" /><circle cx="13" cy="17" r="2" /></>,
  bind: <path d="M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1" />,
  account: <><circle cx="12" cy="8.5" r="3.8" /><path d="M4.8 20c.8-3.8 3.7-5.8 7.2-5.8s6.4 2 7.2 5.8" /></>,
  announcements: <path d="M4 10v4h3l8 4.5v-13L7 10H4ZM18.5 9.5a4 4 0 0 1 0 5M8 14l1.2 5h2.3l-1-3.7" />,
  support: <><path d="M4.5 6.5h15v10h-8l-4.5 3.5v-3.5h-2.5Z" /><path d="M8.5 11.5h.01M12 11.5h.01M15.5 11.5h.01" /></>,
  download: <path d="M12 4v10.5M7.5 10.5 12 15l4.5-4.5M5 19.5h14" />,
  upgrade: <path d="m4 8 4 3.5L12 5l4 6.5L20 8l-1.6 10H5.6L4 8Z" />,
  agent: <><path d="M10 13a5 5 0 0 0 7.1.5l3-3a5 5 0 0 0-7.1-7.1L11.5 5" /><path d="M14 11a5 5 0 0 0-7.1-.5l-3 3a5 5 0 0 0 7.1 7.1L12.5 19" /></>,
  desk: <><path d="M4 14v-2a8 8 0 0 1 16 0v2" /><rect x="3" y="14" width="4" height="6" rx="1.5" /><rect x="17" y="14" width="4" height="6" rx="1.5" /><path d="M19 20a3 3 0 0 1-3 2h-3" /></>,
  admin: <><path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z" /><path d="M9.5 12l1.8 1.8L14.5 10" /></>,
  // 底栏 / tab bar
  signals: <><circle cx="12" cy="12" r="1.8" /><path d="M8 16a5.7 5.7 0 0 1 0-8M16 8a5.7 5.7 0 0 1 0 8M5.2 18.8a9.6 9.6 0 0 1 0-13.6M18.8 5.2a9.6 9.6 0 0 1 0 13.6" /></>,
  charts: <><path d="M7 3.5v3M7 15.5v5M17 3.5v6M17 17.5v3" /><rect x="4.5" y="6.5" width="5" height="9" rx="1.5" /><rect x="14.5" y="9.5" width="5" height="8" rx="1.5" /></>,
  dashboard: <><rect x="3.5" y="3.5" width="7" height="7" rx="2" /><rect x="13.5" y="3.5" width="7" height="7" rx="2" /><rect x="3.5" y="13.5" width="7" height="7" rx="2" /><rect x="13.5" y="13.5" width="7" height="7" rx="2" /></>,
  orders: <path d="M7 4 3.5 7.5 7 11M3.5 7.5H17M17 13l3.5 3.5L17 20M20.5 16.5H7" />,
  more: <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>,
}

export function ShellIc({ n, className }: { n: string; className?: string }) {
  const p = P[n]
  if (!p) return null
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {p}
    </svg>
  )
}

/* ───────── 菜单：从按钮里长出来的玻璃面板（样稿 LQ.pop，见 Grow.tsx）─────────
   面板长出来的那一下盖住按钮（按钮暂时藏起来），关上时缩回按钮；点外面、Esc、划返回都收起，换页也收起。
   内容一直渲染在面板的容器里（关着时容器不在页面上），打开那一刻就量得到真实高度。
   Menus grown out of their button (the sample's LQ.pop; see Grow.tsx). Content is always rendered into the
   panel host (detached while closed) so the first measurement on open already has the real height. */
export interface PpOpts {
  width?: number
  phoneWidth?: (vw: number) => number
  anchor?: (vw: number) => 'tr' | 'tl' | 'br'
  margin?: (vw: number) => number
  guard?: () => boolean
  dismiss?: () => boolean
  ghostCls?: string
  /** 见 GrowOpts.trap / see GrowOpts.trap */
  trap?: boolean
  onOpen?: () => void
}
export function usePpMenu(label: string, opts: PpOpts = {}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const g = useGrow({
    label,
    cls: 'v2-pp-lq',
    radius: 28,
    width: (vw) => (isPhone() ? (opts.phoneWidth ? opts.phoneWidth(vw) : vw - 24) : opts.width ?? 348),
    anchor: opts.anchor ?? (() => 'tr'),
    margin: opts.margin,
    guard: opts.guard,
    dismiss: opts.dismiss,
    ghostCls: opts.ghostCls,
    trap: opts.trap,
    onOpen: opts.onOpen,
  })
  // 换页就收起 / close on navigation
  const { pathname } = useLocation()
  const close = g.close
  useEffect(() => { close() }, [pathname, close])
  return { open: g.open, setOpen: g.setOpen, toggle: g.toggle, close: g.close, rootRef, btnRef: g.btn, g }
}
export type PpMenu = ReturnType<typeof usePpMenu>

/** 面板里的内容 / the panel content */
export function PpPop({ m, className, children }: { m: PpMenu; className?: string; children: ReactNode }) {
  return <GrowBody g={m.g}><div className={'v2-pp' + (className ? ' ' + className : '')}>{children}</div></GrowBody>
}

export function PpHead({ title, onClose, closeLabel }: { title: string; onClose: () => void; closeLabel: string }) {
  return (
    <header className="v2-pp-head">
      <h2>{title}</h2>
      <button type="button" className="v2-pp-x" data-lq-live="" onClick={onClose} aria-label={closeLabel}>
        <ShellIc n="x" />
      </button>
    </header>
  )
}

/* ───────── 连接状态：一颗胶囊「● 已连接 · 42 ms」，点开看详情 ─────────
   原来是两颗：本设备到服务器的信号格 + MT5 终端在不在线。样稿合成一颗：灯和字说 MT5，
   后面的毫秒数是本设备的延迟；两边的细节都在点开的面板里。
   Connection status: one pill. It used to be two (this device's link + whether the MT5 terminal is
   online); the sample merges them: lamp and word for MT5, the trailing ms for this device. Both
   sets of details are in the panel. */
export function StatusPill() {
  const { t } = useTranslation()
  const { anyOnline, onlineAccounts } = useLive()
  const q = useNetQuality()
  const m = usePpMenu(t('netSignal.title'), { ghostCls: 'v2-g-status' })
  const [, tick] = useState(0)
  useEffect(() => {
    if (!m.open) return
    const id = window.setInterval(() => tick((n) => n + 1), 1000)
    return () => window.clearInterval(id)
  }, [m.open])

  const rtt = latestRtt(q)
  const level = netLevel(q)
  const connecting = q.state === 'connecting'
  const netWord = q.state !== 'online' ? t(connecting ? 'netSignal.connecting' : 'netSignal.offline')
    : level === 4 ? t('netSignal.good') : level === 3 ? t('netSignal.fair') : t('netSignal.poor')
  // 灯：MT5 不在线是空心圈；在线但本设备连得不好是琥珀；都好是绿
  // Lamp: hollow when MT5 is offline; amber when online but this device's link is poor; else green
  const lamp = !anyOnline ? ' is-out' : q.state !== 'online' || level < 3 ? ' is-re' : ''
  const word = anyOnline ? t('connStatus.online') : t('connStatus.offline')
  const ago = q.lastFrameAt == null ? null : Math.max(0, Math.round((Date.now() - q.lastFrameAt) / 1000))
  const jit = jitter(q)
  const kv = (k: string, v: string) => (
    <div className="v2-pp-kv"><span>{k}</span><b className="num">{v}</b></div>
  )

  return (
    <div ref={m.rootRef} className="v2-status">
      <button
        ref={m.btnRef}
        type="button"
        className="gl"
        onClick={m.toggle}
        aria-haspopup="dialog"
        aria-expanded={m.open}
        aria-label={`${word} · ${t('netSignal.title')}: ${netWord}`}
      >
        <i className={`v2-lamp${lamp}`} aria-hidden="true" />
        <span>{word}</span>
        {q.state === 'online' && rtt != null && <span className="v2-ms">· <span className="num">{rtt} ms</span></span>}
      </button>
      <PpPop m={m}>
          <PpHead title={t('netSignal.title')} onClose={m.close} closeLabel={t('common.close')} />
          <div className="v2-pp-row" role="presentation">
            <span className="v2-pp-ic"><i className={`v2-lamp${anyOnline ? '' : ' is-out'}`} /></span>
            <span className="v2-pp-t">
              <b>MT5 · {word}</b>
              <small className="num">{onlineAccounts.length ? onlineAccounts.map((a) => a.login).join(' · ') : EMPTY}</small>
            </span>
          </div>
          <div className="v2-pp-sec">
            <div className="v2-pp-kv v2-pp-kv-h"><span>{t('netSignal.title')}</span><b>{netWord}</b></div>
            {kv(t('netSignal.latency'), q.state === 'online' && rtt != null ? `${rtt} ms` : EMPTY)}
            {kv(t('netSignal.jitter'), q.state === 'online' && jit != null ? `±${jit} ms` : EMPTY)}
            {kv(t('netSignal.lastData'), ago == null ? EMPTY : t('netSignal.secondsAgo', { n: ago }))}
            {kv(t('netSignal.reconnects'), String(q.reconnects))}
            <p className="v2-pp-foot">{t('netSignal.hint', { good: GOOD_MS, fair: FAIR_MS })}</p>
          </div>
      </PpPop>
    </div>
  )
}

/* ───────── 「其他」：一格一个入口 / "More": one cell per entry ───────── */
export interface MoreItem { to: string; icon: string; label: string; match?: string[] }

export function MoreGrid({ items, isOn, onPick }: { items: MoreItem[]; isOn: (m: MoreItem) => boolean; onPick: (e: React.MouseEvent, m: MoreItem) => void }) {
  return (
    <div className="v2-mo-g">
      {items.map((it) => (
        <NavLink key={it.to} to={it.to} aria-current={isOn(it) ? 'page' : undefined} onClick={(e) => onPick(e, it)}>
          <span className="v2-pp-ic"><ShellIc n={it.icon} /></span>
          <b>{it.label}</b>
        </NavLink>
      ))}
    </div>
  )
}

// 电脑顶栏导航胶囊里的「其他」/ the "More" entry in the desktop nav capsule
export function MoreMenu({ items, isOn, onOpen }: { items: MoreItem[]; isOn: (m: MoreItem) => boolean; onOpen?: () => void }) {
  const { t } = useTranslation()
  const m = usePpMenu(t('nav.more'), { width: 372, trap: true })
  const active = items.some(isOn)
  return (
    <div ref={m.rootRef} className="v2-more-anchor">
      <button
        ref={m.btnRef}
        type="button"
        className={active ? 'on' : undefined}
        onClick={() => { if (!m.open) onOpen?.(); m.toggle() }}
        aria-haspopup="dialog"
        aria-expanded={m.open}
      >
        {t('nav.more')}
      </button>
      <PpPop m={m}>
        <PpHead title={t('nav.more')} onClose={m.close} closeLabel={t('common.close')} />
        <MoreGrid items={items} isOn={isOn} onPick={(e, it) => { if (isOn(it)) e.preventDefault(); m.close() }} />
      </PpPop>
    </div>
  )
}
