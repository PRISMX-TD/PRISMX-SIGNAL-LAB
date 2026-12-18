// 2.0 交易页「持仓」（样稿 03 页面样稿/交易.html）：
//   上面一张账户卡——净值、浮动、今日已平仓、风险尺（所有持仓一起走到止损 / 止盈，账户会怎样）、保证金；
//   左边一笔一张卡（持仓、挂单），右边是选中那一笔：K 线 + 开仓 / 止损 / 止盈线、改止损止盈、部分平仓。
//   窄屏（≤1099）没有右栏，详情展开在选中的那张卡里。
// 平仓、改单、撤单发的请求和旧的持仓卡 / 图表持仓栏完全一样（幂等号、平仓中压暗、兜底放开都照旧）。
//
// 2.0 trade page "Positions": an account card (equity, floating, closed today, a risk ruler, margin), one
// card per position / pending order on the left and the selected one on the right (chart with entry / SL /
// TP lines, SL / TP editing, partial close). At ≤1099px the detail opens inside the selected card.
// Close / modify / cancel send exactly the requests the old position card and chart dock send.
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { automationApi, orderApi } from '../../api/client'
import type { AutoManageSettings, MT5Account, PendingOrder, Position } from '../../api/types'
import { baseSymbol, displaySymbol, fmtLots, isLotOnStep, localizeApiError, lotStep, minLot, roundLots, snapLot } from '../../api/utils'
import { useGlobalQuote, useLive } from '../../store/live'
import { createIdempotencyKeys } from '../../utils/idempotencyKeys'
import { useBackToClose } from '../../utils/useBackToClose'
import { useMediaQuery } from '../../utils/useMediaQuery'
import { EMPTY } from '../../utils/format'
import ConfirmModal from '../ConfirmModal'
import SymbolLogo from '../charts/pro/SymbolLogo'
import { fmtMoney, fmtPrice, fmtSignedPct, toneOf, useAcctFigures, useClosedSummary } from '../dash2/data'
import Ic from '../dash2/Ic'
import SigKChart, { K_TFS, type KLevels, type KTf } from '../sig2/SigKChart'
import { nextOf } from './Risk2'

const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')
type Toast = (msg: string, kind?: 'success' | 'error' | 'info') => void
type Item = { k: 'pos'; p: Position } | { k: 'ord'; o: PendingOrder }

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
  const q = useGlobalQuote(symbol)
  return q?.digits ?? guessDigits(sample)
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
  const legW = 104 / 600 // 大约多宽的时候「全部打到…」会和「保本」叠在一起 / when the end labels would collide with "break-even"

  return (
    <article className={cls('dsh-tp-ax', !rule && 'dsh-is-flat')} aria-label={t('tr2.acctAria')}>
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
          <div className="dsh-tp-legs" style={{ '--z': `${(rule.z * 100).toFixed(2)}%` } as CSSProperties}>
            <span style={{ visibility: rule.z < legW ? 'hidden' : undefined }}>{t('tr2.allSl')}</span>
            <span className="dsh-tp-z">{t('tr2.breakEven')}</span>
            <span style={{ visibility: 1 - rule.z < legW ? 'hidden' : undefined }}>{t('tr2.allTp')}</span>
          </div>
          {rule.miss > 0 && <p className="dsh-tp-miss">{t('tr2.rulerMissing', { n: rule.miss })}</p>}
        </div>
      )}
      <dl className="dsh-tp-st num">
        <div><dt>{t('tr2.free')}</dt><dd>{fmtMoney(free)}</dd></div>
        <div><dt>{t('tr2.used')}</dt><dd>{fmtMoney(account.margin)}</dd></div>
        <div><dt>{t('account.marginLevel')}</dt><dd>{fig.level == null ? EMPTY : `${Math.round(fig.level).toLocaleString('en-US')}%`}</dd></div>
        <div><dt>{t('account.leverage')}</dt><dd>{account.leverage ? `1:${account.leverage}` : EMPTY}</dd></div>
      </dl>
    </article>
  )
}

/* ───────── 左：一笔一张卡 ───────── */

const PosCard = memo(function PosCard({ p, sel, closing, onSelect, more }: {
  p: Position; sel: boolean; closing: boolean; onSelect: () => void; more: ReactNode
}) {
  const { t } = useTranslation()
  const d = useDigits(p.symbol, p.entryPrice)
  const buy = p.side === 'BUY'
  const sl = num(p.stopLoss), tp = num(p.takeProfit), cur = p.currentPrice ?? null
  const has = sl != null && tp != null && p.entryPrice != null
  const e = has ? Math.min(1, Math.max(0, (p.entryPrice! - sl!) / (tp! - sl!))) : 0
  const at = has && cur != null ? Math.min(1, Math.max(0, (cur - sl!) / (tp! - sl!))) : e
  const r = rOf(p)
  return (
    <li className={cls('dsh-tp-pos', sel && 'dsh-is-sel', closing && 'dsh-is-closing')}>
      <button className="dsh-tp-main" type="button" aria-pressed={sel} onClick={onSelect}>
        <SymbolLogo symbol={p.symbol} size={38} />
        <span className="dsh-tp-id">
          <b>{displaySymbol(p.symbol)}<span className={cls('dsh-side', buy ? 'dsh-up' : 'dsh-down')}>{buy ? t('common.buy') : t('common.sell')}</span><span className="dsh-tp-lots num">{t('dash2.pos.lots', { n: fmtLots(p.volume) })}</span></b>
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
      {more}
    </li>
  )
})

const OrdCard = memo(function OrdCard({ o, sel, onSelect, more }: { o: PendingOrder; sel: boolean; onSelect: () => void; more: ReactNode }) {
  const { t } = useTranslation()
  const q = useGlobalQuote(o.symbol)
  const d = q?.digits ?? guessDigits(o.price)
  const buy = o.side === 'BUY'
  const ref = buy ? q?.ask : q?.bid
  const gap = ref != null ? Math.round(Math.abs(ref - o.price) * 10 ** d) : null
  return (
    <li className={cls('dsh-tp-pos dsh-tp-ord', sel && 'dsh-is-sel')}>
      <button className="dsh-tp-main" type="button" aria-pressed={sel} onClick={onSelect}>
        <SymbolLogo symbol={o.symbol} size={38} />
        <span className="dsh-tp-id">
          <b>{displaySymbol(o.symbol)}<span className={cls('dsh-side', buy ? 'dsh-up' : 'dsh-down')}>{t(`order.pending.type.${o.type}`)}</span></b>
          <small className="num">{t('tr2.restsAt', { lots: fmtLots(o.volume), p: fmtPrice(o.price, d) })}</small>
        </span>
        <span className="dsh-tp-pl num"><b>{gap == null ? EMPTY : t('tr2.pts', { n: gap.toLocaleString('en-US') })}</b><small>{t('tr2.gap')}</small></span>
      </button>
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

/* ───────── 右：选中的这一笔 ───────── */

type Field = 'price' | 'sl' | 'tp'

function Detail({ item, actions, externalClosing, auto, onRisk }: { item: Item; actions: Actions; externalClosing: boolean; auto: AutoManageSettings | null; onRisk?: () => void }) {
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
  const [draft, setDraft] = useState<Partial<Record<Field, string>>>({})
  const [part, setPart] = useState<string>('')
  const [armed, setArmed] = useState(false)
  const [ask, setAsk] = useState(false)
  useBackToClose(ask, () => setAsk(false))
  // 换了一笔：草稿、部分平仓手数、确认态都清掉 / a different trade: reset the draft, partial lots and armed state
  useEffect(() => { setDraft({}); setPart(''); setArmed(false) }, [key])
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
    <article className={cls('dsh-pd', closing && 'dsh-is-closing')} aria-label={t('tr2.detailAria')}>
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
          </div>
        </div>
        {pos ? (
          <div className="dsh-pd-pl num"><small>{t('tr2.floatPl')}</small><b className={toneOf(p!.profit)}>{fmtMoney(p!.profit, true)}</b>{rOf(p!) != null && <i>{rTxt(rOf(p!)!)}</i>}</div>
        ) : (
          <div className="dsh-pd-pl num"><small>{t('tr2.gap')}</small><b>{cur == null ? EMPTY : t('tr2.pts', { n: Math.round(Math.abs(cur - o!.price) / tick).toLocaleString('en-US') })}</b><i>{t('tr2.nowPx', { p: fmtPrice(cur, d) })}</i></div>
        )}
        <button className="dsh-tbtn dsh-pd-x" type="button" disabled={actions.busy || closing || !(pos ? p!.ticket : o!.ticket)} onClick={() => setAsk(true)}>
          {closing ? `${t('charts.dock.closing')}…` : pos ? t('tr2.close') : t('tr2.cancel')}
        </button>
      </header>

      <div className="dsh-pd-kbar">
        <div className="dsh-sgm dsh-sm" role="group" aria-label={t('sig2.ktf')}>
          {K_TFS.map((k) => <button key={k} type="button" aria-pressed={tf === k} onClick={() => setTf(k)}>{k}</button>)}
        </div>
        <Link className="dsh-link" to={`/charts?symbol=${encodeURIComponent(sym)}`}>{t('tr2.openChart')}<Ic n="right" /></Link>
      </div>
      <div className="dsh-pd-chart">
        <SigKChart symbol={baseSymbol(sym)} tf={tf} levels={levels} digits={d} onLegend={() => {}} />
      </div>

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
          {pos && <button type="button" disabled={!quick.be} onClick={() => setF('sl', entry)}>{t('tr2.qBe')}</button>}
          {pos && <button type="button" disabled={!quick.half} onClick={() => setF('sl', entry! + (cur! - entry!) / 2)}>{t('tr2.qHalf')}</button>}
          <button type="button" disabled={!quick.rr} onClick={() => setF('tp', entry! + dirOf(side) * risk! * 2)}>{t('tr2.qRr2')}</button>
          <button type="button" disabled={!quick.rr} onClick={() => setF('tp', entry! + dirOf(side) * risk! * 3)}>{t('tr2.qRr3')}</button>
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

      {pos && (
        <div className="dsh-pd-close">
          <div className="dsh-cl-h">
            <b>{t('tr2.partClose')}</b>
            <div className="dsh-cl-q" role="group" aria-label={t('tr2.partAria')}>
              {[0.25, 0.5, 0.75, 1].map((f) => {
                const lots = f >= 1 ? roundLots(vol) : Math.max(minLot(sym), snapLot(vol * f, sym))
                return <button key={f} type="button" aria-pressed={Math.abs(partV - lots) < step / 2} onClick={() => pickPart(f)}>{f >= 1 ? t('tr2.all') : `${f * 100}%`}</button>
              })}
            </div>
          </div>
          <div className="dsh-cl-b">
            {/* 样稿：一条滑杆拖手数（最少一手的最小单位，最多整笔）；小到分不了时不出 / sample: a slider for the lots; hidden when the trade can't be split */}
            {vol - minLot(sym) >= step - 1e-9 && (
              <div className="dsh-cl-sl">
                <input type="range" className="dsh-rk-range" aria-label={t('tr2.volAria')} aria-valuetext={t('dash2.pos.lots', { n: fmtLots(partV) })}
                  min={minLot(sym)} max={roundLots(vol)} step={step} value={Number.isFinite(partV) ? partV : vol}
                  style={{ '--p': `${(((partV - minLot(sym)) / Math.max(step, vol - minLot(sym))) * 100).toFixed(1)}%` } as CSSProperties}
                  onChange={(e) => { setArmed(false); setPart(String(roundLots(Number(e.target.value)))) }} />
                <span className="num">{t('dash2.pos.lots', { n: fmtLots(partV) })}</span>
              </div>
            )}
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

      {ask && (
        <ConfirmModal
          title={pos ? t('positions.closeAllConfirmTitle') : t('charts.dock.cancelPendingTitle')}
          message={pos
            ? t('positions.closeAllConfirm', { symbol: displaySymbol(sym), volume: fmtLots(p!.volume) })
            : t('charts.dock.cancelPendingMsg', { symbol: displaySymbol(sym), type: t(`order.pending.type.${o!.type}`), volume: o!.volume, price: fmtPrice(o!.price, d) })}
          confirmLabel={pos ? t('positions.closeAll') : t('orders.cancelConfirm.confirm')}
          danger
          busy={actions.busy}
          onConfirm={() => { setAsk(false); if (pos) void actions.close(p!, null); else void actions.cancelPending(o!) }}
          onCancel={() => setAsk(false)}
        />
      )}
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
  onCloseAll: () => void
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
  const pick = (k: string) => setSel((s) => (stack && s === k ? null : k))
  const extClosing = (it: Item) => it.k === 'pos' && it.p.ticket != null && bulkClosing.has(it.p.ticket)

  const detail = shown ? <Detail key={shownKey!} item={shown} actions={actions} externalClosing={extClosing(shown)} auto={auto} onRisk={onRisk} /> : null
  const more = (k: string) => (stack && k === shownKey ? <div className="dsh-tp-more">{detail}</div> : null)

  return (
    <section className="dsh-tp-posv" aria-label={t('tr2.positions')}>
      {account && <AcctRisk account={account} equity={equity} positions={positions} selKey={shownKey} onSelect={(k) => setSel(k)} />}
      {items.length === 0 ? empty : (
        <div className="dsh-tp-2">
          <div className="dsh-tp-l">
            <header className="dsh-tp-qh">
              <h2>{t('tr2.positions')}</h2>
              {positions.length > 1 && (
                <button className="dsh-tbtn dsh-sm" type="button" disabled={closingAll} aria-busy={closingAll || undefined} onClick={onCloseAll}>
                  {closingAll ? `${t('charts.dock.closing')}…` : t('orders.closeAll.btn')}
                </button>
              )}
            </header>
            <ul className="dsh-tp-list">
              {positions.length ? positions.map((p) => {
                const k = posKey(p)
                return <PosCard key={k} p={p} sel={k === shownKey} closing={actions.closing === k || (p.ticket != null && bulkClosing.has(p.ticket))} onSelect={() => pick(k)} more={more(k)} />
              }) : <li className="dsh-tp-none">{t('tr2.onlyPending')}</li>}
            </ul>
            {pending.length > 0 && (
              <>
                <header className="dsh-tp-qh"><h2>{t('tr2.pending')}</h2><span className="dsh-meta">{t('tr2.pendingHint')}</span></header>
                <ul className="dsh-tp-list">
                  {pending.map((o) => { const k = ordKey(o); return <OrdCard key={k} o={o} sel={k === shownKey} onSelect={() => pick(k)} more={more(k)} /> })}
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
