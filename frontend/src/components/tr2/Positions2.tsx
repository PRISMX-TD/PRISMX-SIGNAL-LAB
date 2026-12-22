// 2.0 交易页「持仓」（样稿 03 页面样稿/交易.html）：
//   上面一张账户卡——净值、浮动、今日已平仓、风险尺（所有持仓一起走到止损 / 止盈，账户会怎样）、保证金；
//   左边一笔一张卡（持仓、挂单），右边是选中那一笔：改止损止盈、部分平仓，最下面是默认收起的 K 线（开仓 / 止损 / 止盈线）。
//   窄屏（≤1099）没有右栏，详情展开在选中的那张卡里。
// 平仓、改单、撤单发的请求和旧的持仓卡 / 图表持仓栏完全一样（幂等号、平仓中压暗、兜底放开都照旧）。
//
// 2.0 trade page "Positions": an account card (equity, floating, closed today, a risk ruler, margin), one
// card per position / pending order on the left and the selected one on the right (SL / TP editing, partial close,
// and a folded-by-default chart with entry / SL / TP lines last). At ≤1099px the detail opens inside the selected card.
// Close / modify / cancel send exactly the requests the old position card and chart dock send.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { automationApi, orderApi } from '../../api/client'
import type { AutoManageSettings, MT5Account, PendingOrder, Position } from '../../api/types'
import { baseSymbol, displaySymbol, fmtLots, isLotOnStep, localizeApiError, lotStep, minLot, roundLots, snapLot } from '../../api/utils'
import { useGlobalQuote, useGlobalQuotesSelect, useLive } from '../../store/live'
import { createIdempotencyKeys } from '../../utils/idempotencyKeys'
import { useMediaQuery } from '../../utils/useMediaQuery'
import { EMPTY } from '../../utils/format'
import { MsChip, MsTagButton } from '../ms2/MsPick'
import { msTagOf, useManualStrategies } from '../../utils/manualStrategies'
/** 样稿 trade.js armed()：第一下变成「再点一下…」，三秒不点就还原 / sample armed(): the first tap arms, 3 s later it resets */
function useArm(): [boolean, (v: boolean) => void] {
  const [on, setOn] = useState(false)
  useEffect(() => {
    if (!on) return
    const id = window.setTimeout(() => setOn(false), 3000)
    return () => window.clearTimeout(id)
  }, [on])
  return [on, setOn]
}
import SymbolLogo from '../charts/pro/SymbolLogo'
import { fmtMoney, fmtPrice, fmtSignedPct, toneOf, useAcctFigures, useClosedSummary } from '../dash2/data'
import Ic from '../dash2/Ic'
import LqSlider from '../lq/LqSlider'
import SigKChart, { K_TFS, type KLevels, type KTf } from '../sig2/SigKChart'
import { nextOf } from './Risk2'
import { GrowBody, useGrow } from '../dash2/Grow'
import { ShellIc } from '../dash2/Shell'
import { readStorage, writeStorage } from '../../utils/safeStorage'
import { usePartnerBroker } from '../PartnerBrokerCard'

const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')
type Toast = (msg: string, kind?: 'success' | 'error' | 'info') => void
type Item = { k: 'pos'; p: Position } | { k: 'ord'; o: PendingOrder }

const noop = () => {}
const posKey = (p: Position) => `p:${p.login ?? ''}:${p.ticket ?? p.symbol}`
const ordKey = (o: PendingOrder) => `o:${o.login ?? ''}:${o.ticket}`
const dirOf = (side: 'BUY' | 'SELL') => (side === 'BUY' ? 1 : -1)
const num = (v: number | null | undefined) => (v == null || !Number.isFinite(v) || v === 0 ? null : v)
// 品种报价的小数位：报价里有就用报价的，没有就看开仓价写了几位 / quote digits, else guessed from the entry
function guessDigits(v: number | null | undefined): number {
  if (v == null) return 2
  const s = String(v)
  const i = s.indexOf('.')
  return i < 0 ? 0 : Math.min(5, s.length - i - 1)
}
function useDigits(symbol: string, sample: number | null | undefined) {
  // 只订阅小数位，报价每跳一下不必重画这张卡（现价来自持仓本身）/ digits only: the card's price comes from the position, not the quote
  return useGlobalQuotesSelect((qs) => qs[symbol]?.digits) ?? guessDigits(sample)
}

// 这一笔走到某个价位时是多少钱：按现在的浮盈和价差反推每一个价位值多少钱（手数、合约大小、汇率都在里面）。
// 现价贴着开仓价、或者浮盈和价差对不上（隔夜利息之类）时算不出，就不算。
// What this position is worth at a given price, from the money-per-price implied by its current profit and
// distance from entry (lots, contract size and FX already folded in). Unknown while price sits on the entry.
function perUnit(p: Position): number | null {
  const e = p.entryPrice, c = p.currentPrice
  if (e == null || c == null) return null
  const d = (c - e) * dirOf(p.side)
  if (Math.abs(d) < 1e-9) return null
  const k = p.profit / d
  return Number.isFinite(k) && k > 0 ? k : null
}
function atPrice(p: Position, price: number): number | null {
  const k = perUnit(p)
  return k == null || p.entryPrice == null ? null : (price - p.entryPrice) * dirOf(p.side) * k
}
function rOf(p: Position): number | null {
  const sl = num(p.stopLoss), e = p.entryPrice, c = p.currentPrice
  if (sl == null || e == null || c == null || sl === e) return null
  return ((c - e) * dirOf(p.side)) / Math.abs(e - sl)
}
const rTxt = (r: number) => (r > 0.004 ? '+' : r < -0.004 ? '−' : '') + Math.abs(r).toFixed(2) + 'R'

/* ───────── 账户卡：净值 · 风险尺 · 保证金 ───────── */

function AcctRisk({ account, equity, positions, selKey, onSelect }: {
  account: MT5Account
  equity: number | null
  positions: Position[]
  selKey: string | null
  onSelect: (key: string) => void
}) {
  const { t } = useTranslation()
  const fig = useAcctFigures(account)
  const closed = useClosedSummary(account.login)
  const { name: brokerName } = usePartnerBroker()
  const floating = positions.reduce((s, p) => s + p.profit, 0)
  const floatPct = account.balance ? (floating / account.balance) * 100 : null
  const free = equity != null && account.margin != null ? equity - account.margin : fig.free
  const cur = account.accountCurrency || 'USD'
  const eqTxt = fmtMoney(equity)
  const dot = eqTxt.lastIndexOf('.')

  const rule = useMemo(() => {
    let lo = 0, hi = 0, miss = 0
    const loSeg: { key: string; v: number; sym: string }[] = []
    const hiSeg: { key: string; v: number; sym: string }[] = []
    for (const p of positions) {
      const sl = num(p.stopLoss), tp = num(p.takeProfit)
      const vSl = sl == null ? null : atPrice(p, sl)
      const vTp = tp == null ? null : atPrice(p, tp)
      if (vSl == null || vTp == null) miss += 1
      if (vSl != null) { lo += vSl; if (vSl < -0.5) loSeg.push({ key: posKey(p), v: -vSl, sym: p.symbol }) }
      if (vTp != null) { hi += vTp; if (vTp > 0.5) hiSeg.push({ key: posKey(p), v: vTp, sym: p.symbol }) }
    }
    if (!loSeg.length && !hiSeg.length) return null
    const span = hi - lo || 1
    const z = Math.min(1, Math.max(0, (0 - lo) / span))
    const x = Math.min(1, Math.max(0, (floating - lo) / span))
    return { lo, hi, z, x, loSeg, hiSeg, miss }
  }, [positions, floating])

  const pct = (v: number) => (account.balance ? fmtSignedPct((v / account.balance) * 100, 1) : '')
  // 照样稿按图例真实的宽度算：零线离头不到 104px 时藏起那一头的「全部打到…」，别和「保本」叠字（手机上很窄）
  // Like the sample, measure the legend's real width: hide an end label when the zero line is within 104px of it
  // 手机上账户卡可以折叠（12-21）：默认折叠，只留净值和浮动；展开 / 折叠记在本机，下次打开照旧（电脑上不折叠）
  // Phones can fold the card (folded by default); the choice is kept on this device. Desktop never folds.
  const [axOpen, setAxOpen] = useState(() => readStorage('sl-trade-ax') === '1')
  const toggleAx = () => setAxOpen((o) => { writeStorage('sl-trade-ax', o ? '0' : '1'); return !o })
  const legRef = useRef<HTMLDivElement>(null)
  const [lw, setLw] = useState(600)
  useLayoutEffect(() => {
    const el = legRef.current
    if (!el) return
    const fit = () => setLw(el.clientWidth || 600)
    fit()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [rule != null])

  return (
    <article className={cls('dsh-tp-ax', !rule && 'dsh-is-flat', !axOpen && 'dsh-is-fold')} aria-label={t('tr2.acctAria')}>
      <button type="button" className="dsh-tp-fold" onClick={toggleAx} aria-expanded={axOpen} aria-label={t('tr2.acctMore')}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6.5 9.5 5.5 5.5 5.5-5.5" /></svg>
      </button>
      <div className="dsh-tp-eq">
        <p className="dsh-eyebrow">{t('tr2.equity', { cur })}</p>
        <p className="dsh-tp-big num">
          {dot > 0 ? <>{eqTxt.slice(0, dot)}<small>{eqTxt.slice(dot)}</small></> : eqTxt}
        </p>
        <p className="dsh-tp-fl num">
          <span className={toneOf(floating)}>{fmtMoney(floating, true)}</span>
          <span className={toneOf(floating)}>{fmtSignedPct(floatPct)}</span>
          <em>{t('tr2.floating')}</em>
          {closed.today != null && <><span className={toneOf(closed.today)}>{fmtMoney(closed.today, true)}</span><em>{t('tr2.todayClosed')}</em></>}
        </p>
        {/* 12-21：补回 1.0 账户条里的身份信息——在线 / 离线、账户名、交易商（网关账号回落到合作商名）、杠杆
            The v1 strip's identity facts: online state, account name, broker (gateway falls back to the partner), leverage */}
        <p className="dsh-tp-who">
          <i className={account.online ? 'dsh-lamp' : 'dsh-lamp dsh-off'} aria-hidden="true" />
          <span>{[
            t(account.online ? 'charts.account.onlineK' : 'charts.account.offlineK'),
            account.accountName,
            account.company || (account.source === 'gateway' ? brokerName : ''),
            account.leverage ? `1:${account.leverage}` : '',
          ].filter(Boolean).join(' · ')}</span>
        </p>
      </div>
      {rule && (
        <div className="dsh-tp-rule">
          <p className="dsh-tp-rt"><b>{t('tr2.ruler')}</b><span>{t('tr2.rulerHint')}</span></p>
          <div className="dsh-tp-ends num">
            <span className="dsh-is-down"><b>{fmtMoney(rule.lo, true)}</b><small>{pct(rule.lo)}</small></span>
            <span className="dsh-is-up"><small>{pct(rule.hi)}</small><b>{fmtMoney(rule.hi, true)}</b></span>
          </div>
          <div className="dsh-tp-rbar num" role="img"
            style={{ '--x': `${(rule.x * 100).toFixed(2)}%`, '--z': `${(rule.z * 100).toFixed(2)}%` } as CSSProperties}
            aria-label={t('tr2.rulerAria', { lo: fmtMoney(rule.lo, true), now: fmtMoney(floating, true), hi: fmtMoney(rule.hi, true) })}>
            <span className="dsh-tp-segs">
              <span className="dsh-tp-sg" style={{ width: `${(rule.z * 100).toFixed(2)}%` }}>
                {rule.loSeg.map((s) => (
                  <i key={s.key} className={cls('dsh-l', s.key === selKey && 'dsh-on')} style={{ flex: s.v.toFixed(1) }} onClick={() => onSelect(s.key)}
                    title={t('tr2.segTip', { sym: displaySymbol(s.sym), lv: t('dash2.sig.sl'), v: fmtMoney(-s.v, true) })} />
                ))}
              </span>
              <span className="dsh-tp-sg" style={{ width: `${((1 - rule.z) * 100).toFixed(2)}%` }}>
                {rule.hiSeg.map((s) => (
                  <i key={s.key} className={cls('dsh-w', s.key === selKey && 'dsh-on')} style={{ flex: s.v.toFixed(1) }} onClick={() => onSelect(s.key)}
                    title={t('tr2.segTip', { sym: displaySymbol(s.sym), lv: t('dash2.sig.tp'), v: fmtMoney(s.v, true) })} />
                ))}
              </span>
            </span>
            <i className="dsh-tp-zero" />
            <i className="dsh-tp-now" />
            <b className="dsh-tp-pill">{fmtMoney(floating, true)}</b>
          </div>
          <div ref={legRef} className="dsh-tp-legs" style={{ '--z': `${(rule.z * 100).toFixed(2)}%` } as CSSProperties}>
            <span style={{ visibility: rule.z * lw < 104 ? 'hidden' : undefined }}>{t('tr2.allSl')}</span>
            <span className="dsh-tp-z" style={{ transform: rule.z * lw < 16 ? 'none' : (1 - rule.z) * lw < 16 ? 'translateX(-100%)' : undefined }}>{t('tr2.breakEven')}</span>
            <span style={{ visibility: (1 - rule.z) * lw < 104 ? 'hidden' : undefined }}>{t('tr2.allTp')}</span>
          </div>
          {rule.miss > 0 && <p className="dsh-tp-miss">{t('tr2.rulerMissing', { n: rule.miss })}</p>}
        </div>
      )}
      <dl className="dsh-tp-st num">
        {/* 12-21：按 MT5 的顺序列六项，三个一排 / six figures in MT5's order, three per row */}
        <div><dt>{t('tr2.stBal')}</dt><dd>{fmtMoney(account.balance)}</dd></div>
        <div><dt>{t('tr2.stEq')}</dt><dd>{fmtMoney(equity)}</dd></div>
        <div><dt>{t('tr2.stUsed')}</dt><dd>{fmtMoney(account.margin)}</dd></div>
        <div><dt>{t('tr2.stFree')}</dt><dd>{fmtMoney(free)}</dd></div>
        <div><dt>{t('tr2.stLevel')}</dt><dd>{fig.level == null ? EMPTY : `${Math.round(fig.level).toLocaleString('en-US')}%`}</dd></div>
        <div><dt>{t('tr2.stFloat')}</dt><dd className={toneOf(floating)}>{fmtMoney(floating, true)}</dd></div>
      </dl>
    </article>
  )
}

/* ───────── 左：一笔一张卡 ───────── */

// 样稿的卡片进出：新来的一笔从上面落下来（t-in），平掉的那一笔先收起来再消失（gone，0.43 秒）。
// 「减少动效」打开时都不动。/ Sample card motion: a new trade drops in (t-in); a closed one folds away (gone, 0.43s).
const calmNow = () => typeof document !== 'undefined' && document.documentElement.classList.contains('lq-calm')
const OUT_MS = 430

// 第一次渲染时已有的不算新来的；之后第一次出现的记成新来的（记一次，之后不变）
// Rows present on the first render are not new; a key first seen later is new (decided once)
// 页面刚打开时列表常常先是空的、一会儿才到：第一批非空的都不算新来的
// The list is often empty for a moment on load: the first non-empty batch is not new
function useBorn(keys: string[]): (k: string) => boolean {
  const seen = useRef<Map<string, boolean> | null>(null)
  const prev = useRef<string[]>([])
  const t0 = useRef(Date.now())
  // 和上一帧一个都对不上（换账户）也整批不算新来的 / no overlap with the previous frame (account switch): not new either
  const swapped = prev.current.length > 0 && keys.length > 0 && !keys.some((k) => prev.current.includes(k))
  if ((seen.current == null && (keys.length > 0 || Date.now() - t0.current > 1500)) || swapped) seen.current = new Map(keys.map((k) => [k, false]))
  prev.current = keys
  const m = seen.current
  if (m) {
    const calm = calmNow()
    for (const k of keys) if (!m.has(k)) m.set(k, !calm)
  }
  return (k) => m?.get(k) === true
}

// 刚从列表里消失的那几笔留 0.43 秒，在原来的位置上收起来 / rows that just left stay 0.43s, folding in place
function useLeaving<T>(list: T[], keyOf: (x: T) => string): { x: T; out: boolean }[] {
  const prev = useRef<T[]>(list)
  const timers = useRef<number[]>([])
  const [ghosts, setGhosts] = useState<{ x: T; i: number; k: string }[]>([])
  useEffect(() => {
    const now = new Set(list.map(keyOf))
    const left = calmNow() ? [] : prev.current.map((x, i) => ({ x, i, k: keyOf(x) })).filter((g) => !now.has(g.k))
    prev.current = list
    setGhosts((gs) => (gs.some((g) => now.has(g.k)) ? gs.filter((g) => !now.has(g.k)) : gs))
    if (!left.length) return
    setGhosts((gs) => [...gs.filter((g) => !left.some((l) => l.k === g.k)), ...left])
    timers.current.push(window.setTimeout(() => setGhosts((gs) => gs.filter((g) => !left.some((l) => l.k === g.k))), OUT_MS))
  // keyOf 是模块级的纯函数 / keyOf is a module-level pure function
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list])
  useEffect(() => () => timers.current.forEach((id) => window.clearTimeout(id)), [])
  if (!ghosts.length) return list.map((x) => ({ x, out: false }))
  const out = list.map((x) => ({ x, out: false }))
  for (const g of [...ghosts].sort((a, b) => a.i - b.i)) out.splice(Math.min(g.i, out.length), 0, { x: g.x, out: true })
  return out
}

// 收起：先把现在的高度写死，下一帧改成 0，交给 CSS 过渡 / fold: pin the current height, then 0, CSS animates
function useFold(out: boolean) {
  const ref = useRef<HTMLLIElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!out || !el) return
    el.style.height = el.offsetHeight + 'px'
    void el.offsetWidth
    el.style.height = '0px'
  }, [out])
  return ref
}

// 详情最下面的 K 线开 / 收：默认收起，记在本机（样稿 sl-trade-k）/ the detail chart's fold state, folded by default, remembered locally
const K_KEY = 'sl-trade-k'
function useKOpen(): [boolean, (v: boolean) => void] {
  const [open, setOpen] = useState(() => { try { return localStorage.getItem(K_KEY) === '1' } catch { return false } })
  const set = useCallback((v: boolean) => { setOpen(v); try { localStorage.setItem(K_KEY, v ? '1' : '0') } catch { /* 存不了就算了 */ } }, [])
  return [open, set]
}

// 逐行复用：只重画变了的那张。用的是 memo 自带的逐个 prop 比较，不写自定义比较函数，所以漏不掉字段——
// 卡片画的、按钮用的都必须从 props（或自己订阅的 store）来：行数据整个对象、选中、平仓中、忙、回调、展开的详情。
// Row reuse: only changed cards repaint. memo's own prop-by-prop check is used with no custom comparator, so no
// field can be missed: everything a card shows or acts on must arrive as a prop (or a store it subscribes to).
const PosCard = memo(function PosCard({ p, sel, closing, onPick, more, acts, fresh, out }: {
  p: Position; sel: boolean; closing: boolean; onPick: (k: string) => void; more: ReactNode; acts?: RowActs; fresh?: boolean; out?: boolean
}) {
  const pick = () => onPick(posKey(p))
  const { t } = useTranslation()
  const ref = useFold(!!out)
  const d = useDigits(p.symbol, p.entryPrice)
  const buy = p.side === 'BUY'
  const sl = num(p.stopLoss), tp = num(p.takeProfit), cur = p.currentPrice ?? null
  const has = sl != null && tp != null && p.entryPrice != null
  const e = has ? Math.min(1, Math.max(0, (p.entryPrice! - sl!) / (tp! - sl!))) : 0
  const at = has && cur != null ? Math.min(1, Math.max(0, (cur - sl!) / (tp! - sl!))) : e
  const r = rOf(p)
  const msTag = msTagOf(useManualStrategies(), p.login, p.ticket)
  return (
    <li ref={ref} className={cls('dsh-tp-pos', sel && 'dsh-is-sel', closing && 'dsh-is-closing', fresh && 'dsh-is-new', out && 'dsh-is-out')} aria-hidden={out || undefined}>
      <button className="dsh-tp-main" type="button" aria-pressed={sel} onClick={pick} tabIndex={out ? -1 : undefined}>
        <SymbolLogo symbol={p.symbol} size={38} />
        <span className="dsh-tp-id">
          <b>{displaySymbol(p.symbol)}<span className={cls('dsh-side', buy ? 'dsh-up' : 'dsh-down')}>{buy ? t('common.buy') : t('common.sell')}</span><span className="dsh-tp-lots num">{t('dash2.pos.lots', { n: fmtLots(p.volume) })}</span>{msTag && <MsChip s={msTag} className="dsh-tp-ms" />}</b>
          <small>
            {closing ? `${t('charts.dock.closing')}…` : <>{t('tr2.openAt', { p: fmtPrice(p.entryPrice, d) })}{p.ticket ? <> · #{p.ticket}</> : null}</>}
            {p.platform === false && <> · <span className="dsh-tp-manual">{t('positions.manualTag')}</span></>}
          </small>
        </span>
        <span className="dsh-tp-pl num"><b className={toneOf(p.profit)}>{fmtMoney(p.profit, true)}</b>{r != null && <small>{rTxt(r)}</small>}</span>
        {has ? (
          <span className="dsh-track-box dsh-tp-tr" style={{ '--e': e.toFixed(4), '--p': at.toFixed(4) } as CSSProperties} role="img"
            aria-label={t('dash2.pos.trackLabel', { sl: fmtPrice(sl, d), tp: fmtPrice(tp, d) })}>
            <span className="dsh-track"><span className="dsh-track-risk" /><span className="dsh-track-rew" /><i className="dsh-track-entry" /><i className="dsh-track-dot" /></span>
            <span className="dsh-track-legend num"><span>{t('dash2.sig.sl')} {fmtPrice(sl, d)}</span><span className="dsh-tp-cur">{fmtPrice(cur, d)}</span><span>{t('dash2.sig.tp')} {fmtPrice(tp, d)}</span></span>
          </span>
        ) : (
          <span className="dsh-tp-nolv">{[sl == null && t('dash2.pos.noSl'), tp == null && t('dash2.pos.noTp')].filter(Boolean).join(' · ')}</span>
        )}
      </button>
      {acts && <QuickRow item={{ k: 'pos', p }} actions={acts} open={sel} closing={closing} onToggle={pick} />}
      {more}
    </li>
  )
})

const OrdCard = memo(function OrdCard({ o, sel, onPick, more, acts, fresh, out }: { o: PendingOrder; sel: boolean; onPick: (k: string) => void; more: ReactNode; acts?: RowActs; fresh?: boolean; out?: boolean }) {
  const pick = () => onPick(ordKey(o))
  const { t } = useTranslation()
  const liRef = useFold(!!out)
  const q = useGlobalQuote(o.symbol)
  const d = q?.digits ?? guessDigits(o.price)
  const buy = o.side === 'BUY'
  const ref = buy ? q?.ask : q?.bid
  const gap = ref != null ? Math.round(Math.abs(ref - o.price) * 10 ** d) : null
  return (
    <li ref={liRef} className={cls('dsh-tp-pos dsh-tp-ord', sel && 'dsh-is-sel', fresh && 'dsh-is-new', out && 'dsh-is-out')} aria-hidden={out || undefined}>
      <button className="dsh-tp-main" type="button" aria-pressed={sel} onClick={pick} tabIndex={out ? -1 : undefined}>
        <SymbolLogo symbol={o.symbol} size={38} />
        <span className="dsh-tp-id">
          <b>{displaySymbol(o.symbol)}<span className={cls('dsh-side', buy ? 'dsh-up' : 'dsh-down')}>{t(`order.pending.type.${o.type}`)}</span></b>
          <small className="num">{t('tr2.restsAt', { lots: fmtLots(o.volume), p: fmtPrice(o.price, d) })}</small>
        </span>
        <span className="dsh-tp-pl num"><b>{gap == null ? EMPTY : t('tr2.pts', { n: gap.toLocaleString('en-US') })}</b><small>{t('tr2.gap')}</small></span>
      </button>
      {acts && <QuickRow item={{ k: 'ord', o }} actions={acts} open={sel} closing={false} onToggle={pick} />}
      {more}
    </li>
  )
})

/* ───────── 平仓 / 改单 / 撤单（与 PositionCard、PositionsDock 同一套请求） ───────── */

const CLOSING_RELEASE_MS = 12000

function useTradeActions(onToast: Toast) {
  const { t } = useTranslation()
  const { upsertOrder, dropRow } = useLive()
  const [idem] = useState(createIdempotencyKeys)
  const [busy, setBusy] = useState(false)
  const [closing, setClosing] = useState<string | null>(null)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current) }, [])
  const releaseNow = () => { if (timer.current) window.clearTimeout(timer.current); timer.current = undefined; setClosing(null); setBusy(false) }
  const releaseLater = () => {
    if (timer.current) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => { setClosing(null); setBusy(false) }, CLOSING_RELEASE_MS)
  }

  const close = async (p: Position, vol: number | null) => {
    if (!p.ticket) return
    const full = vol == null
    if (!full && (!Number.isFinite(vol) || vol < minLot(p.symbol) || vol > p.volume || !isLotOnStep(vol, p.symbol))) {
      onToast(t('positions.invalidVolume'), 'error')
      return
    }
    setBusy(true)
    if (timer.current) window.clearTimeout(timer.current)
    setClosing(posKey(p))
    const key = `close:${p.ticket}:${full ? 'full' : vol}`
    let answered = false
    try {
      const res = await orderApi.close({
        clientOrderId: idem.acquire(key), ticket: p.ticket, symbol: p.symbol, side: p.side,
        mt5Login: p.login ?? null, volume: full ? undefined : vol,
      })
      answered = true
      idem.settle(key)
      upsertOrder(res)
      if (res.status === 'FILLED') {
        onToast(t('positions.closed', { price: res.filledPrice != null ? res.filledPrice : EMPTY }), 'success')
        if (!full) releaseNow()
        else { dropRow('position', p); releaseLater() }
      } else if (res.status === 'REJECTED' || res.status === 'FAILED') {
        releaseNow()
        onToast(res.message ? localizeApiError(res.message) : t('positions.closeFailed'), 'error')
      } else {
        onToast(t('positions.closeSent'), 'info')
        if (!full) releaseNow()
        else releaseLater()
      }
    } catch (e) {
      if (!answered) idem.afterThrow(key, e)
      releaseNow()
      onToast(e instanceof Error ? localizeApiError(e.message) : t('positions.closeFailed'), 'error')
    }
  }

  const modify = async (p: Position, sl: number | null, tp: number | null): Promise<boolean> => {
    if (!p.ticket) return false
    setBusy(true)
    const key = `modify:${p.ticket}:${sl ?? ''}:${tp ?? ''}`
    let answered = false
    try {
      const res = await orderApi.modify({
        clientOrderId: idem.acquire(key), ticket: p.ticket, symbol: p.symbol, side: p.side,
        mt5Login: p.login ?? null, stopLoss: sl ?? 0, takeProfit: tp ?? 0,
      })
      answered = true
      idem.settle(key)
      upsertOrder(res)
      if (res.status === 'FILLED') onToast(t('positions.modified'), 'success')
      else if (res.status === 'REJECTED' || res.status === 'FAILED') { onToast(res.message ? localizeApiError(res.message) : t('charts.dock.modifyFailed'), 'error'); return false }
      else onToast(t('positions.modifySent'), 'info')
      return true
    } catch (e) {
      if (!answered) idem.afterThrow(key, e)
      onToast(e instanceof Error ? localizeApiError(e.message) : t('charts.dock.modifyFailed'), 'error')
      return false
    } finally {
      setBusy(false)
    }
  }

  const modifyPending = async (o: PendingOrder, edit: { price?: number; stopLoss?: number; takeProfit?: number }): Promise<boolean> => {
    setBusy(true)
    const key = `modp:${o.ticket}:${edit.price ?? ''}:${edit.stopLoss ?? ''}:${edit.takeProfit ?? ''}`
    let answered = false
    try {
      const res = await orderApi.modifyPending({ clientOrderId: idem.acquire(key), ticket: o.ticket, symbol: o.symbol, mt5Login: o.login ?? null, ...edit })
      answered = true
      idem.settle(key)
      upsertOrder(res)
      if (res.status === 'REJECTED' || res.status === 'FAILED') { onToast(res.message ? localizeApiError(res.message) : t('charts.dock.modifyFailed'), 'error'); return false }
      onToast(t(res.status === 'FILLED' ? 'charts.dock.pendingModified' : 'charts.dock.pendingModifySent'), res.status === 'FILLED' ? 'success' : 'info')
      return true
    } catch (e) {
      if (!answered) idem.afterThrow(key, e)
      onToast(e instanceof Error ? localizeApiError(e.message) : t('charts.dock.modifyFailed'), 'error')
      return false
    } finally {
      setBusy(false)
    }
  }

  const cancelPending = async (o: PendingOrder) => {
    setBusy(true)
    const key = `cancelp:${o.ticket}`
    let answered = false
    try {
      const res = await orderApi.cancelPending({ clientOrderId: idem.acquire(key), ticket: o.ticket, symbol: o.symbol, mt5Login: o.login ?? null })
      answered = true
      idem.settle(key)
      upsertOrder(res)
      if (res.status === 'REJECTED' || res.status === 'FAILED') onToast(res.message ? localizeApiError(res.message) : t('charts.dock.cancelFailed'), 'error')
      else { if (res.status === 'FILLED') dropRow('pending', o); onToast(t('charts.dock.cancelSent'), 'info') }
    } catch (e) {
      if (!answered) idem.afterThrow(key, e)
      onToast(e instanceof Error ? localizeApiError(e.message) : t('charts.dock.cancelFailed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  return { busy, closing, close, modify, modifyPending, cancelPending }
}
type Actions = ReturnType<typeof useTradeActions>
type RowActs = Pick<Actions, 'busy' | 'close' | 'modify' | 'cancelPending'>

// 给每张卡的那份操作：忙 / 不忙变了才换新对象；三个动作每次都转给最近一次提交的那一版，请求和幂等逻辑一行没动
// The cards' copy of the actions: a new object only when busy flips; each call forwards to the last committed
// version, so requests and idempotency are exactly those of useTradeActions
function useRowActs(actions: Actions): RowActs {
  const latest = useRef(actions)
  useLayoutEffect(() => { latest.current = actions })
  const { busy } = actions
  return useMemo<RowActs>(() => ({
    busy,
    close: (p, vol) => latest.current.close(p, vol),
    modify: (p, sl, tp) => latest.current.modify(p, sl, tp),
    cancelPending: (o) => latest.current.cancelPending(o),
  }), [busy])
}

/* ───────── 窄屏：每张卡下面一排快捷按钮 ─────────
   平仓 / 保本 / 平一半 / 管理（挂单：撤单 / 修改）。会动仓位的都要点两下（第一下变「确认…」，三秒不点还原），
   和详情里的平仓钮同一套。展开后的详情里就不再重复这几样。
   Narrow screens: a row of quick actions under each card. Anything that touches the trade takes two taps,
   like the detail's close button; the expanded detail no longer repeats them. */
function QuickRow({ item, actions, open, closing, onToggle }: { item: Item; actions: RowActs; open: boolean; closing: boolean; onToggle: () => void }) {
  const { t } = useTranslation()
  const [arm, setArmRaw] = useState<string | null>(null)
  useEffect(() => {
    if (!arm) return
    const id = window.setTimeout(() => setArmRaw(null), 3000)
    return () => window.clearTimeout(id)
  }, [arm])
  const go = (k: string, run: () => void) => { if (arm !== k) { setArmRaw(k); return } setArmRaw(null); run() }
  const busy = actions.busy || closing
  const fold = (
    <button type="button" className="dsh-qk-more" aria-expanded={open} onClick={onToggle}>
      {open ? t('tr2.qk.fold') : t('tr2.qk.manage')}<Ic n="chevd" />
    </button>
  )
  if (item.k === 'ord') {
    const o = item.o
    return (
      <div className="dsh-tp-qk">
        <button type="button" className={cls(arm === 'x' && 'dsh-is-arm')} disabled={busy || !o.ticket} onClick={() => go('x', () => void actions.cancelPending(o))}>
          {arm === 'x' ? t('tr2.qk.armCancel') : t('tr2.cancel')}
        </button>
        {fold}
      </div>
    )
  }
  const p = item.p
  const entry = p.entryPrice ?? null
  const cur = p.currentPrice ?? null
  const sl = num(p.stopLoss), tp = num(p.takeProfit)
  const inProfit = entry != null && cur != null && (cur - entry) * dirOf(p.side) > 0
  const atBe = entry != null && sl != null && Math.abs(sl - entry) < Math.abs(entry) * 1e-7
  // 能分开平：至少比最小手数多一个步长 / the trade can be split
  const canPart = p.volume - minLot(p.symbol) >= lotStep(p.symbol) - 1e-9
  return (
    <div className="dsh-tp-qk">
      <button type="button" className={cls('dsh-qk-x', arm === 'x' && 'dsh-is-arm')} disabled={busy || !p.ticket} onClick={() => go('x', () => void actions.close(p, null))}>
        {closing ? `${t('charts.dock.closing')}…` : arm === 'x' ? t('tr2.qk.armClose') : t('tr2.close')}
      </button>
      <button type="button" className={cls(arm === 'be' && 'dsh-is-arm')} disabled={busy || !p.ticket || !inProfit || atBe} title={t('tr2.qBe')}
        onClick={() => go('be', () => void actions.modify(p, entry, tp))}>
        {arm === 'be' ? t('tr2.qk.armBe') : t('tr2.qk.be')}
      </button>
      {canPart && <PartPop p={p} actions={actions} disabled={busy || !p.ticket} onOpen={() => setArmRaw(null)} />}
      {fold}
    </div>
  )
}

/* ───────── 卡片上的「部分平仓」（12-21，照样稿 trade.js pq）─────────
   点开是屏幕中间一张小面板：自己填平多少手（− / + 一次一个步长），25 / 50 / 75% 快捷，下面写持仓和平掉后还剩多少，
   按「平掉 x 手 ±$」才执行（这张面板本身就是第二步，所以不再要点两下）。窄屏「管理」里因此不再重复部分平仓。
   The card's partial close: a small centred panel with a lot stepper, 25 / 50 / 75 % chips, what's left after,
   and a "close x lots" button that runs it (the panel is the confirm step). The narrow detail no longer repeats it. */
function PartPop({ p, actions, disabled, onOpen }: { p: Position; actions: RowActs; disabled: boolean; onOpen: () => void }) {
  const { t } = useTranslation()
  const sym = p.symbol
  const step = lotStep(sym), min = minLot(sym), vol = p.volume
  const atPct = (f: number) => Math.max(min, snapLot(vol * f, sym))
  const [raw, setRaw] = useState('')
  const pop = useGrow({
    label: t('tr2.partClose'), cls: 'v2-pp-lq', radius: 28, width: (vw) => Math.min(340, vw - 24), anchor: () => 'center',
    onOpen: () => { onOpen(); setRaw(fmtLots(atPct(0.5))) },
  })
  const v = Number(raw)
  const ok = raw.trim() !== '' && Number.isFinite(v) && v >= min - 1e-9 && v <= vol + 1e-9 && isLotOnStep(v, sym)
  const lots = ok ? roundLots(v) : 0
  const all = ok && lots >= vol - 1e-9
  const pl = ok && vol > 0 ? p.profit * lots / vol : 0
  const bump = (n: number) => {
    const base = Number.isFinite(v) && v > 0 ? v : atPct(0.5)
    setRaw(fmtLots(Math.min(roundLots(vol), Math.max(min, snapLot(base + n * step, sym)))))
  }
  const run = () => {
    if (!ok || actions.busy) return
    pop.close()
    void actions.close(p, all ? null : lots)
  }
  return (
    <>
      <button ref={pop.btn} type="button" disabled={disabled} aria-haspopup="dialog" aria-expanded={pop.open} onClick={pop.toggle}>{t('tr2.partClose')}</button>
      <GrowBody g={pop}>
        <div className="v2-pp dsh-pq-pp">
          <header className="v2-pp-head">
            <h2>{t('tr2.partClose')}<small>{displaySymbol(sym)}</small></h2>
            <button type="button" className="v2-pp-x" data-lq-live="" onClick={pop.close} aria-label={t('common.close')}><ShellIc n="x" /></button>
          </header>
          <div className="dsh-pq">
            <label className="dsh-pq-l" htmlFor={`pq-${p.ticket ?? sym}`}>{t('tr2.pq.howMany')}</label>
            <div className={cls('dsh-pq-s', !ok && 'dsh-is-bad')}>
              <button type="button" onClick={() => bump(-1)} aria-label={t('tr2.pq.less', { n: fmtLots(step) })}>−</button>
              <input id={`pq-${p.ticket ?? sym}`} className="num" inputMode="decimal" autoComplete="off" value={raw}
                onChange={(e) => setRaw(e.target.value.replace(/[^\d.]/g, ''))}
                onBlur={() => { if (Number.isFinite(v) && v > 0) setRaw(fmtLots(Math.min(roundLots(vol), Math.max(min, snapLot(v, sym))))) }}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); run() } }} />
              <button type="button" onClick={() => bump(1)} aria-label={t('tr2.pq.more', { n: fmtLots(step) })}>+</button>
            </div>
            <div className="dsh-pq-q" role="group" aria-label={t('tr2.partAria')}>
              {/* 仓位小时几个比例会落到同一个手数：重复的、等于整笔的不能点，亮的只留一个 / on a small trade, ratios that repeat or equal the whole size are disabled */}
              {(() => {
                const F = [0.25, 0.5, 0.75], L = F.map(atPct), near = (a: number, b: number) => Math.abs(a - b) < step / 2
                const dup = (i: number) => near(L[i], roundLots(vol)) || L.slice(0, i).some((l) => near(l, L[i]))
                const on = ok ? L.findIndex((l, i) => !dup(i) && near(lots, l)) : -1
                return F.map((f, i) => (
                  <button key={f} type="button" aria-pressed={i === on} disabled={dup(i)} onClick={() => setRaw(fmtLots(L[i]))}>{f * 100}%</button>
                ))
              })()}
            </div>
            <p className={cls('dsh-pq-n num', !ok && 'dsh-is-bad')}>
              {ok ? t('tr2.pq.left', { v: fmtLots(vol), r: fmtLots(Math.max(0, roundLots(vol - lots))) }) : t('tr2.pq.bad', { min: fmtLots(min), max: fmtLots(vol) })}
            </p>
            <button type="button" className="dsh-pq-go num" disabled={!ok || actions.busy} onClick={run}>
              {ok ? (all ? t('tr2.pq.all', { n: fmtLots(lots) }) : t('charts.dock.closeLots', { lots: fmtLots(lots) })) : t('tr2.close')}
              {ok && <span>{fmtMoney(pl, true)}</span>}
            </button>
          </div>
        </div>
      </GrowBody>
    </>
  )
}

/* ───────── 「全部平仓」旁边：更多平仓（盈利的 / 亏损的 / 买单 / 卖单 / 某个品种）─────────
   一次请求平掉挑出来的那几笔（/orders/close-batch）；同样点两下才动。
   Next to "Close all": close just the winners / losers / buys / sells / one symbol, in one request. */
// 全部平仓：点一下先弹出确认面板，写明几笔、几个品种、浮动盈亏合计（12-21 补回 v1 的确认框），再点「确认」才平。
// Close all: the first click opens a confirm panel stating the count, symbols and total floating P/L; only its confirm closes.
function CloseAllBtn({ positions, busy, onClose }: { positions: Position[]; busy: boolean; onClose: () => void }) {
  const { t } = useTranslation()
  const pop = useGrow({ label: t('orders.closeAll.btn'), cls: 'v2-pp-lq', radius: 28, width: 340 })
  const pl = positions.reduce((a, p) => a + (p.profit || 0), 0)
  const syms = [...new Set(positions.map((p) => displaySymbol(p.symbol)))]
  const lots = positions.reduce((a, p) => a + (p.volume || 0), 0)
  return (
    <>
      <button ref={pop.btn} className="dsh-tbtn dsh-sm" type="button" disabled={busy} aria-busy={busy || undefined} aria-haspopup="dialog" aria-expanded={pop.open} onClick={pop.toggle}>
        {busy ? `${t('charts.dock.closing')}…` : t('orders.closeAll.btn')}
      </button>
      <GrowBody g={pop}>
        <div className="v2-pp">
          <header className="v2-pp-head">
            <h2>{t('tr2.ca.t', { n: positions.length })}</h2>
            <button type="button" className="v2-pp-x" data-lq-live="" onClick={pop.close} aria-label={t('common.close')}><ShellIc n="x" /></button>
          </header>
          <div className="dsh-bk">
            <dl className="dsh-ca">
              <div><dt>{t('tr2.ca.n')}</dt><dd className="num">{t('tr2.bulk.n', { n: positions.length })} · {fmtLots(lots)} {t('tr2.ca.lots')}</dd></div>
              <div><dt>{t('tr2.ca.syms')}</dt><dd>{syms.join(' · ')}</dd></div>
              <div><dt>{t('tr2.ca.pl')}</dt><dd className={cls('num', toneOf(pl))}>{fmtMoney(pl, true)}</dd></div>
            </dl>
            <p className="dsh-bk-note">{t('tr2.ca.note')}</p>
            <div className="dsh-ca-bt">
              <button type="button" className="dsh-tbtn" onClick={pop.close}>{t('common.cancel')}</button>
              <button type="button" className="dsh-tbtn dsh-is-arm" disabled={busy} onClick={() => { pop.close(); onClose() }}>{t('tr2.ca.go')}</button>
            </div>
          </div>
        </div>
      </GrowBody>
    </>
  )
}

function BulkClose({ positions, disabled, onClose }: { positions: Position[]; disabled: boolean; onClose: (tickets: number[]) => void }) {
  const { t } = useTranslation()
  const pop = useGrow({ label: t('tr2.bulk.title'), cls: 'v2-pp-lq', radius: 28, width: 340 })
  const [arm, setArm] = useState<string | null>(null)
  useEffect(() => { if (!pop.open) setArm(null) }, [pop.open])
  useEffect(() => {
    if (!arm) return
    const id = window.setTimeout(() => setArm(null), 3000)
    return () => window.clearTimeout(id)
  }, [arm])
  const syms = [...new Set(positions.map((p) => p.symbol))]
  const groups: { k: string; label: string; ps: Position[] }[] = [
    { k: 'win', label: t('tr2.bulk.win'), ps: positions.filter((p) => p.profit > 0) },
    { k: 'loss', label: t('tr2.bulk.loss'), ps: positions.filter((p) => p.profit < 0) },
    { k: 'buy', label: t('tr2.bulk.buy'), ps: positions.filter((p) => p.side === 'BUY') },
    { k: 'sell', label: t('tr2.bulk.sell'), ps: positions.filter((p) => p.side === 'SELL') },
    ...(syms.length > 1 ? syms.map((s) => ({ k: `s:${s}`, label: t('tr2.bulk.sym', { s: displaySymbol(s) }), ps: positions.filter((p) => p.symbol === s) })) : []),
  ]
  const tickets = (ps: Position[]) => ps.map((p) => p.ticket).filter((x): x is number => !!x)
  const pick = (k: string, ps: Position[]) => {
    if (arm !== k) { setArm(k); return }
    setArm(null)
    pop.close()
    onClose(tickets(ps))
  }
  const row = (g: { k: string; label: string; ps: Position[] }) => {
    const pl = g.ps.reduce((a, p) => a + (p.profit || 0), 0)
    const n = tickets(g.ps).length
    return (
      <li key={g.k}>
        <button type="button" className={cls('dsh-bk-row', arm === g.k && 'dsh-is-arm')} disabled={disabled || n === 0} onClick={() => pick(g.k, g.ps)}>
          <span className="dsh-bk-l">{arm === g.k ? t('tr2.bulk.arm', { n }) : g.label}</span>
          <span className="dsh-bk-r num">{t('tr2.bulk.n', { n })}{n > 0 && <b className={toneOf(pl)}>{fmtMoney(pl, true)}</b>}</span>
        </button>
      </li>
    )
  }
  return (
    <>
      <button ref={pop.btn} type="button" className="dsh-tbtn dsh-sm dsh-bk-b" disabled={disabled} aria-haspopup="dialog" aria-expanded={pop.open} onClick={pop.toggle}>
        {t('tr2.bulk.more')}<Ic n="chevd" />
      </button>
      <GrowBody g={pop}>
        <div className="v2-pp">
          <header className="v2-pp-head">
            <h2>{t('tr2.bulk.title')}</h2>
            <button type="button" className="v2-pp-x" data-lq-live="" onClick={pop.close} aria-label={t('common.close')}><ShellIc n="x" /></button>
          </header>
          <div className="dsh-bk">
            <ul className="dsh-bk-list">{groups.slice(0, 4).map(row)}</ul>
            {groups.length > 4 && (
              <>
                <p className="dsh-bk-h">{t('tr2.bulk.bySym')}</p>
                <ul className="dsh-bk-list">{groups.slice(4).map(row)}</ul>
              </>
            )}
            <p className="dsh-bk-note">{t('tr2.bulk.note')}</p>
          </div>
        </div>
      </GrowBody>
    </>
  )
}

/* ───────── 右：选中的这一笔 ───────── */

type Field = 'price' | 'sl' | 'tp'

function Detail({ item, actions, externalClosing, auto, onRisk, compact, onToast }: { item: Item; actions: Actions; externalClosing: boolean; auto: AutoManageSettings | null; onRisk?: () => void; compact?: boolean; onToast: Toast }) {
  const { t } = useTranslation()
  const pos = item.k === 'pos'
  const p = pos ? item.p : null
  const o = pos ? null : item.o
  const sym = pos ? item.p.symbol : item.o.symbol
  const side = pos ? item.p.side : item.o.side
  const buy = side === 'BUY'
  const q = useGlobalQuote(sym)
  const d = q?.digits ?? guessDigits(pos ? item.p.entryPrice : item.o.price)
  const tick = 10 ** -d
  const cur = pos ? (p!.currentPrice ?? (buy ? q?.bid : q?.ask) ?? null) : ((buy ? q?.ask : q?.bid) ?? null)
  const key = pos ? posKey(p!) : ordKey(o!)
  const orig: Record<Field, number | null> = {
    price: pos ? null : o!.price,
    sl: num(pos ? p!.stopLoss : o!.stopLoss),
    tp: num(pos ? p!.takeProfit : o!.takeProfit),
  }
  const [tf, setTf] = useState<KTf>('M15')
  const [kOpen, setKOpen] = useKOpen()
  const [draft, setDraft] = useState<Partial<Record<Field, string>>>({})
  const [part, setPart] = useState<string>('')
  const [armed, setArmed] = useState(false)
  const [ask, setAsk] = useArm()
  // 换了一笔：草稿、部分平仓手数、确认态都清掉 / a different trade: reset the draft, partial lots and armed state
  useEffect(() => { setDraft({}); setPart(''); setArmed(false); setAsk(false) }, [key]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!armed) return
    const id = window.setTimeout(() => setArmed(false), 3500)
    return () => window.clearTimeout(id)
  }, [armed])

  const text = (f: Field) => draft[f] ?? (orig[f] == null ? '' : orig[f]!.toFixed(d))
  const val = (f: Field): number | null => {
    const s = text(f).trim()
    if (s === '') return null
    const n = Number(s)
    return Number.isFinite(n) && n > 0 ? n : NaN
  }
  const base = pos ? cur : val('price')
  // 方向校验：和开仓弹窗、旧持仓卡同一条规则（买单止损在下、止盈在上，卖单相反）；挂单按挂单价比
  // Direction check, same rule as the order modal and the old card; pending orders compare with their own price
  const bad = (f: Field): boolean => {
    const v = val(f)
    if (v == null) return false
    if (Number.isNaN(v)) return true
    if (f === 'price' || base == null || !Number.isFinite(base)) return false
    return f === 'sl' ? (buy ? v >= base : v <= base) : (buy ? v <= base : v >= base)
  }
  const fields: Field[] = pos ? ['sl', 'tp'] : ['price', 'sl', 'tp']
  const same = (a: number | null, b: number | null) => (a == null && b == null) || (a != null && b != null && Math.abs(a - b) < tick / 2)
  const dirty = fields.filter((f) => !same(val(f), orig[f]))
  const invalid = fields.some(bad)

  const setF = (f: Field, v: number | null) => setDraft((x) => ({ ...x, [f]: v == null ? '' : v.toFixed(d) }))
  const nudge = (f: Field, s: 1 | -1) => {
    const v = val(f)
    const from = v != null && Number.isFinite(v) ? v : (f === 'price' ? (cur ?? 0) : (base ?? cur ?? 0))
    setF(f, Math.max(tick, from + s * tick * 10))
  }
  const entry = pos ? p!.entryPrice ?? null : val('price')
  const slV = val('sl')
  // 1 : 2 / 1 : 3 按原来的止损算风险（和 R 一样），止损挪到开仓价之后照样能用 / measured from the existing stop, like R
  const slRef = orig.sl ?? (slV != null && Number.isFinite(slV) ? slV : null)
  const risk = entry != null && slRef != null ? Math.abs(entry - slRef) : null
  const quick = {
    be: pos && entry != null && cur != null && (cur - entry) * dirOf(side) > 0,
    half: pos && entry != null && cur != null && (cur - entry) * dirOf(side) > 0,
    rr: entry != null && risk != null && risk > 0,
  }

  const levels = useMemo<KLevels | null>(() => {
    const e = pos ? p!.entryPrice : val('price')
    if (e == null || !Number.isFinite(e)) return null
    const s = val('sl'), tpv = val('tp')
    return { entry: e, sl: s != null && Number.isFinite(s) ? s : null, tp: tpv != null && Number.isFinite(tpv) ? tpv : null, bornMs: null, endMs: null, side }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在价位本身变化时重画线 / redraw only when the levels change
  }, [pos, p?.entryPrice, text('price'), text('sl'), text('tp'), side])

  const note = (f: Field): string => {
    const v = val(f)
    if (v == null) return f === 'price' ? '' : t('tr2.unset')
    if (Number.isNaN(v)) return t('positions.invalidVolume')
    if (bad(f)) return t(f === 'sl' ? 'order.slWrongSide' : 'order.tpWrongSide')
    const pts = cur == null ? EMPTY : Math.round(Math.abs(v - cur) / tick).toLocaleString('en-US')
    if (!pos || f === 'price') return t('tr2.atPrice', { pts })
    const m = atPrice(p!, v)
    return t(f === 'sl' ? 'tr2.atSl' : 'tr2.atTp', { v: m == null ? EMPTY : fmtMoney(m, true), pts })
  }
  const head = (f: Field) => {
    if (!pos || f === 'price') return null
    const v = val(f)
    const m = v != null && Number.isFinite(v) ? atPrice(p!, v) : null
    return m == null ? null : <b className={cls('num', m > 0 ? 'dsh-is-up' : m < 0 ? 'dsh-is-down' : '')}>{fmtMoney(m, true)}</b>
  }
  const label = (f: Field) => (f === 'price' ? t('tr2.price') : f === 'sl' ? t('dash2.sig.sl') : t('dash2.sig.tp'))

  const apply = async () => {
    if (invalid || !dirty.length || actions.busy) return
    let ok: boolean
    if (pos) ok = await actions.modify(p!, val('sl'), val('tp'))
    else {
      const edit: { price?: number; stopLoss?: number; takeProfit?: number } = {}
      for (const f of dirty) {
        const v = val(f)
        if (f === 'price') { if (v != null) edit.price = v }
        else edit[f === 'sl' ? 'stopLoss' : 'takeProfit'] = v ?? 0
      }
      ok = await actions.modifyPending(o!, edit)
    }
    if (ok) setDraft({})
  }

  // 部分平仓 / partial close
  const vol = pos ? p!.volume : 0
  const step = lotStep(sym)
  const partV = part.trim() === '' ? vol : Number(part)
  const partOk = pos && Number.isFinite(partV) && partV >= minLot(sym) && partV <= vol + 1e-9 && isLotOnStep(partV, sym)
  const pickPart = (f: number) => { setArmed(false); setPart(String(f >= 1 ? roundLots(vol) : Math.max(minLot(sym), snapLot(vol * f, sym)))) }
  const closing = externalClosing || actions.closing === key
  const goPart = () => {
    if (!partOk || actions.busy || closing) return
    if (!armed) { setArmed(true); return }
    setArmed(false)
    void actions.close(p!, partV >= vol - 1e-9 ? null : roundLots(partV))
  }

  return (
    <article className={cls('dsh-pd', closing && 'dsh-is-closing', compact && 'dsh-is-compact')} aria-label={t('tr2.detailAria')}>
      <header className="dsh-pd-head">
        <div className="dsh-pd-id">
          <SymbolLogo symbol={sym} size={46} />
          <div>
            <h2>{displaySymbol(sym)}
              <span className={cls('dsh-side', buy ? 'dsh-up' : 'dsh-down')}>{pos ? (buy ? t('common.buy') : t('common.sell')) : t(`order.pending.type.${o!.type}`)}</span>
              <span className="num">{t('dash2.pos.lots', { n: fmtLots(pos ? p!.volume : o!.volume) })}</span>
            </h2>
            <p className="num">{pos ? t('tr2.openAt', { p: fmtPrice(p!.entryPrice, d) }) : t('tr2.restsAt', { lots: fmtLots(o!.volume), p: fmtPrice(o!.price, d) })}
              {(pos ? p!.ticket : o!.ticket) ? <> · {t('tr2.ticket', { tk: pos ? p!.ticket : o!.ticket })}</> : null}</p>
            {(() => { const lg = pos ? p!.login : o!.login, tk = pos ? p!.ticket : o!.ticket; return lg && tk ? <MsTagButton login={lg} ticket={tk} symbol={sym} onToast={onToast} className="dsh-pd-ms" /> : null })()}
          </div>
        </div>
        {pos ? (
          <div className="dsh-pd-pl num"><small>{t('tr2.floatPl')}</small><b className={toneOf(p!.profit)}>{fmtMoney(p!.profit, true)}</b>{rOf(p!) != null && <i>{rTxt(rOf(p!)!)}</i>}</div>
        ) : (
          <div className="dsh-pd-pl num"><small>{t('tr2.gap')}</small><b>{cur == null ? EMPTY : t('tr2.pts', { n: Math.round(Math.abs(cur - o!.price) / tick).toLocaleString('en-US') })}</b><i>{t('tr2.nowPx', { p: fmtPrice(cur, d) })}</i></div>
        )}
        <button className={cls('dsh-tbtn dsh-pd-x', ask && 'dsh-is-arm')} type="button" disabled={actions.busy || closing || !(pos ? p!.ticket : o!.ticket)}
          onClick={() => { if (!ask) { setArmed(false); setAsk(true); return } setAsk(false); if (pos) void actions.close(p!, null); else void actions.cancelPending(o!) }}>
          {closing ? `${t('charts.dock.closing')}…` : ask ? (pos ? t('tr2.armClose') : t('tr2.armCancel')) : pos ? t('tr2.close') : t('tr2.cancel')}
        </button>
      </header>

      <div className={cls('dsh-pd-edit', !pos && 'dsh-is-3')}>
        {fields.map((f) => (
          <div key={f} className={cls('dsh-ed', dirty.includes(f) && 'dsh-is-dirty', bad(f) && 'dsh-is-bad')}>
            <p className="dsh-ed-h"><label htmlFor={`tr2-${key}-${f}`}>{label(f)}</label>{head(f)}</p>
            <div className="dsh-ed-s">
              <button type="button" onClick={() => nudge(f, -1)} aria-label={t('tr2.lower', { f: label(f) })}>−</button>
              <input id={`tr2-${key}-${f}`} className="num" inputMode="decimal" autoComplete="off" value={text(f)}
                onChange={(e) => setDraft((x) => ({ ...x, [f]: e.target.value.replace(/[^\d.]/g, '') }))} />
              <button type="button" onClick={() => nudge(f, 1)} aria-label={t('tr2.higher', { f: label(f) })}>+</button>
            </div>
            <p className="dsh-ed-n num">{note(f)}</p>
          </div>
        ))}
        <div className="dsh-ed-q">
          {/* 窄屏：保本已经在卡片下面那排快捷按钮里，这里不重复；文字用短的 / narrow: break-even lives in the quick row; short labels */}
          {pos && !compact && <button type="button" disabled={!quick.be} onClick={() => setF('sl', entry)}>{t('tr2.qBe')}</button>}
          {pos && <button type="button" disabled={!quick.half} onClick={() => setF('sl', entry! + (cur! - entry!) / 2)}>{compact ? t('tr2.qs.half') : t('tr2.qHalf')}</button>}
          <button type="button" disabled={!quick.rr} onClick={() => setF('tp', entry! + dirOf(side) * risk! * 2)}>{compact ? t('tr2.qs.rr2') : t('tr2.qRr2')}</button>
          <button type="button" disabled={!quick.rr} onClick={() => setF('tp', entry! + dirOf(side) * risk! * 3)}>{compact ? t('tr2.qs.rr3') : t('tr2.qRr3')}</button>
        </div>
      </div>

      {dirty.length > 0 && (
        <div className="dsh-pd-apply">
          <span className="dsh-ap-l num">
            {dirty.map((f) => (
              <span key={f}><em>{label(f)}</em>{orig[f] == null ? EMPTY : fmtPrice(orig[f], d)}<Ic n="right" /><b>{val(f) == null ? t('tr2.cleared') : text(f)}</b></span>
            ))}
          </span>
          <button className="dsh-tbtn" type="button" onClick={() => setDraft({})}>{t('tr2.revert')}</button>
          <button className="dsh-btn dsh-primary dsh-pd-go" type="button" disabled={invalid || actions.busy} onClick={() => void apply()}>{t('tr2.apply')}</button>
        </div>
      )}

      {/* 窄屏卡片上已经有「部分平仓」（PartPop），这里不重复 / narrow cards already carry partial close */}
      {pos && !compact && (
        <div className="dsh-pd-close">
          <div className="dsh-cl-h">
            <b>{t('tr2.partClose')}</b>
            <div className="dsh-cl-q" role="group" aria-label={t('tr2.partAria')}>
              {/* 仓位小时几个比例会落到同一个手数：重复的、等于整笔的不能点，亮的只留一个 / on a small trade, ratios that repeat or equal the whole size are disabled */}
              {(() => {
                const F = [0.25, 0.5, 0.75, 1], near = (a: number, b: number) => Math.abs(a - b) < step / 2
                const L = F.map((f) => (f >= 1 ? roundLots(vol) : Math.min(roundLots(vol), Math.max(minLot(sym), snapLot(vol * f, sym)))))
                const dup = (i: number) => F[i] < 1 && (near(L[i], roundLots(vol)) || L.slice(0, i).some((l) => near(l, L[i])))
                const on = L.findIndex((l, i) => !dup(i) && near(partV, l))
                return F.map((f, i) => (
                  <button key={f} type="button" aria-pressed={i === on} disabled={dup(i)} onClick={() => pickPart(f)}>{f >= 1 ? t('tr2.all') : `${f * 100}%`}</button>
                ))
              })()}
            </div>
          </div>
          <div className="dsh-cl-b">
            {/* 样稿：一条滑杆拖手数（最少一手的最小单位，最多整笔）；小到分不了时不出 / sample: a slider for the lots; hidden when the trade can't be split */}
            {vol - minLot(sym) >= step - 1e-9 && (
              <div className="dsh-cl-sl">
                <LqSlider className="dsh-rk-range" aria-label={t('tr2.volAria')} valueText={(v) => t('dash2.pos.lots', { n: fmtLots(v) })}
                  min={minLot(sym)} max={roundLots(vol)} step={step} value={Number.isFinite(partV) ? partV : vol}
                  onChange={(v) => { setArmed(false); setPart(String(roundLots(v))) }} />
              </div>
            )}
            {/* 自己填手数（电脑版，样稿 .cl-in）：和滑杆、比例、「平掉 x 手」同一个值；超范围或不在步长上标红，回车 / 离开时吸附到步长、夹在 [最小手数, 整笔]
                Typed lots (desktop, the sample's .cl-in): same value as the slider / ratios / button; red when out of range or off-step,
                snapped and clamped on Enter or blur */}
            {vol - minLot(sym) >= step - 1e-9 && <label className={cls('dsh-cl-in', !partOk && part.trim() !== '' && 'dsh-is-bad')}>
              <input className="num" inputMode="decimal" autoComplete="off" aria-label={t('tr2.volAria')}
                value={part === '' ? fmtLots(vol) : part}
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => { setArmed(false); setPart(e.target.value.replace(/[^\d.]/g, '')) }}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() } }}
                onBlur={() => setPart((s) => {
                  const v = Number(s)
                  if (s.trim() === '' || !Number.isFinite(v) || v <= 0) return ''
                  return String(Math.min(roundLots(vol), Math.max(minLot(sym), snapLot(v, sym))))
                })} />
              <b aria-hidden="true">{t('charts.dock.mgUnit')}</b>
            </label>}
            <button className={cls('dsh-tbtn dsh-cl-go num', armed && 'dsh-is-arm')} type="button" disabled={!partOk || actions.busy || closing} onClick={goPart}>
              {armed ? t('tr2.confirmLots', { n: fmtLots(partV) }) : t('charts.dock.closeLots', { lots: fmtLots(partV) })}
              {!armed && pos && vol > 0 && Number.isFinite(partV) && <span className={toneOf(p!.profit * partV / vol)}>{fmtMoney(p!.profit * partV / vol, true)}</span>}
            </button>
          </div>
        </div>
      )}

      {pos && auto && (
        <p className="dsh-pd-auto">
          <span className="dsh-au-ic" aria-hidden="true"><Ic n="target" /></span>
          <span><b>{t('tr2.pd.auto')}</b> {auto.enabled ? nextOf(p!, auto, t).text : t('tr2.pd.off')}</span>
          {onRisk && <button className="dsh-link" type="button" onClick={onRisk}>{auto.enabled ? t('tr2.pd.adjust') : t('tr2.pd.turnOn')}<Ic n="right" /></button>}
        </p>
      )}
      {/* 样稿方案 A（12-20）：操作在前，K 线退到最下面、默认收起，点开才画；开 / 收记在本机，各笔共用
          Sample plan A: actions first, the chart sits last and starts folded, drawn only when opened; the choice is remembered */}
      <div className="dsh-pd-k">
        <div className="dsh-pd-kh">
          <button type="button" className="dsh-pd-kt" aria-expanded={kOpen} aria-controls={`tr2-${key}-k`} onClick={() => setKOpen(!kOpen)}>
            <Ic n="chevd" /><span>{t('tr2.seeOnChart')}</span>
          </button>
          <Link className="dsh-link" to={`/charts?symbol=${encodeURIComponent(sym)}`}>{t('tr2.openChart')}<Ic n="right" /></Link>
        </div>
        {kOpen && (
          <div className="dsh-pd-kin" id={`tr2-${key}-k`}>
            <div className="dsh-pd-kbar">
              {/* 样稿 #ktf 用的是大透镜参数（6/6/4），所以不挂 dsh-sm（那个登记成小透镜），尺寸在 v2-trade.css 里照 .sgm.sm 给
                  sample #ktf uses the big lens options, so no dsh-sm (registered as the small lens); sizes copied from .sgm.sm */}
              <div className="dsh-sgm dsh-pd-tf" role="group" aria-label={t('sig2.ktf')}>
                {K_TFS.map((k) => <button key={k} type="button" aria-pressed={tf === k} onClick={() => setTf(k)}>{k}</button>)}
              </div>
            </div>
            <div className="dsh-pd-chart">
              <SigKChart symbol={baseSymbol(sym)} tf={tf} levels={levels} digits={d} onLegend={() => {}} ema={false} />
            </div>
          </div>
        )}
      </div>
    </article>
  )
}

/* ───────── 整个持仓页签 ───────── */

export default function Positions2({ account, equity, positions, pending, bulkClosing, closingAll, onCloseAll, onToast, onRisk, empty }: {
  account: MT5Account | undefined
  equity: number | null
  positions: Position[]
  pending: PendingOrder[]
  bulkClosing: ReadonlySet<number>
  closingAll: boolean
  /** 不带参数 = 全部平仓；带票号 = 只平这几笔（更多平仓）/ no args = close all; tickets = just those */
  onCloseAll: (tickets?: number[]) => void
  onToast: Toast
  /** 详情底下「智能风控 · 调整」跳到智能风控页签 / jump to the Smart risk tab */
  onRisk?: () => void
  // 没有持仓、也没有挂单时下面那块写什么（加载中、连接中断、真的没有）/ what to show when there is nothing
  empty: ReactNode
}) {
  const { t } = useTranslation()
  const stack = useMediaQuery('(max-width: 1099px)')
  const actions = useTradeActions(onToast)
  // 智能风控的规则：只读一次，详情底下写这一笔下一步会被哪条规则动到（样稿 pd-auto）
  // Smart-risk rules, read once, so the detail can say which rule moves this trade next (sample pd-auto)
  const [auto, setAuto] = useState<AutoManageSettings | null>(null)
  const hasPos = positions.length > 0
  useEffect(() => { if (hasPos && !auto) automationApi.getSettings().then(setAuto).catch(() => {}) }, [hasPos, auto])
  const items: Item[] = useMemo(() => [
    ...positions.map((p): Item => ({ k: 'pos', p })),
    ...pending.map((o): Item => ({ k: 'ord', o })),
  ], [positions, pending])
  const keyOf = (it: Item) => (it.k === 'pos' ? posKey(it.p) : ordKey(it.o))
  const [sel, setSel] = useState<string | null>(null)
  const cur = items.find((it) => keyOf(it) === sel) ?? null
  // 宽屏总要选中一笔（默认第一笔）；窄屏点开才展开，再点收起
  // Wide screens always have one selected (the first by default); narrow screens expand on tap and collapse on a second tap
  const shown = cur ?? (stack ? null : items[0] ?? null)
  const shownKey = shown ? keyOf(shown) : null
  const pick = useCallback((k: string) => setSel((s) => (stack && s === k ? null : k)), [stack])
  const rowActs = useRowActs(actions)
  const born = useBorn(items.map(keyOf))
  const posRows = useLeaving(positions, posKey)
  const ordRows = useLeaving(pending, ordKey)
  const extClosing = (it: Item) => it.k === 'pos' && it.p.ticket != null && bulkClosing.has(it.p.ticket)

  const detail = shown ? <Detail key={shownKey!} item={shown} actions={actions} externalClosing={extClosing(shown)} auto={auto} onRisk={onRisk} compact={stack} onToast={onToast} /> : null
  const more = (k: string) => (stack && k === shownKey ? <div className="dsh-tp-more">{detail}</div> : null)
  // 卡片下面那排快捷按钮（QuickRow，由 acts 带出）：窄屏是「平仓 / 保本 / 部分平仓 / 管理」，电脑上同一排但没有「管理」（样稿 trade.css ≥1100 的 .t-qk）
  // The quick row under each card (QuickRow, enabled by acts): on narrow screens with Manage, on desktop without it (the sample's .t-qk at ≥1100)

  return (
    <section className="dsh-tp-posv" aria-label={t('tr2.positions')}>
      {account && <AcctRisk account={account} equity={equity} positions={positions} selKey={shownKey} onSelect={(k) => setSel(k)} />}
      {items.length === 0 && !posRows.length && !ordRows.length ? empty : (
        <div className="dsh-tp-2">
          <div className="dsh-tp-l">
            <header className="dsh-tp-qh">
              <h2>{t('tr2.positions')}</h2>
              {positions.length > 1 && (
                <span className="dsh-tp-bulk">
                <BulkClose positions={positions} disabled={closingAll} onClose={(tk) => onCloseAll(tk)} />
                <CloseAllBtn positions={positions} busy={closingAll} onClose={() => onCloseAll()} />
                </span>
              )}
            </header>
            <ul className="dsh-tp-list">
              {posRows.length ? posRows.map(({ x: p, out }) => {
                const k = posKey(p)
                return out
                  ? <PosCard key={k} p={p} sel={false} closing={false} onPick={noop} more={null} out />
                  : <PosCard key={k} p={p} sel={k === shownKey} closing={actions.closing === k || (p.ticket != null && bulkClosing.has(p.ticket))} onPick={pick} more={more(k)} acts={rowActs} fresh={born(k)} />
              }) : <li className="dsh-tp-none">{t('tr2.onlyPending')}</li>}
            </ul>
            {ordRows.length > 0 && (
              <>
                <header className="dsh-tp-qh"><h2>{t('tr2.pending')}</h2><span className="dsh-meta">{t('tr2.pendingHint')}</span></header>
                <ul className="dsh-tp-list">
                  {ordRows.map(({ x: o, out }) => {
                    const k = ordKey(o)
                    return out
                      ? <OrdCard key={k} o={o} sel={false} onPick={noop} more={null} out />
                      : <OrdCard key={k} o={o} sel={k === shownKey} onPick={pick} more={more(k)} acts={rowActs} fresh={born(k)} />
                  })}
                </ul>
              </>
            )}
          </div>
          {!stack && <div className="dsh-tp-side">{detail}</div>}
        </div>
      )}
    </section>
  )
}
