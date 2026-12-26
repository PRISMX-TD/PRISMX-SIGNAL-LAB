// 平仓、改单、撤单的请求和按钮 / close, modify and cancel: requests and buttons
import { useState, useRef, useEffect, useLayoutEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { orderApi } from '../../../api/client'
import { useTradeWarm } from '../../../api/tradeWarm'
import type { Position, PendingOrder } from '../../../api/types'
import { minLot, isLotOnStep, localizeApiError, lotStep, snapLot, fmtLots, roundLots, displaySymbol } from '../../../api/utils'
import { useLive } from '../../../store/live'
import { createIdempotencyKeys } from '../../../utils/idempotencyKeys'
import { EMPTY } from '../../../utils/format'
import { fmtMoney, toneOf } from '../../dash2/data'
import Ic from '../../dash2/Ic'
import { useGrow, GrowBody } from '../../dash2/Grow'
import { ShellIc } from '../../dash2/Shell'
import { posKey, cls, num, dirOf, type Toast, type Item } from './kit'

/* ───────── 平仓 / 改单 / 撤单（与 PositionCard、PositionsDock 同一套请求） ───────── */

const CLOSING_RELEASE_MS = 12000

export function useTradeActions(onToast: Toast, hasPositions: boolean) {
  const { t } = useTranslation()
  const { upsertOrder, dropRow } = useLive()
  useTradeWarm(['/orders/close', '/orders/modify'], hasPositions)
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
export type Actions = ReturnType<typeof useTradeActions>
export type RowActs = Pick<Actions, 'busy' | 'close' | 'modify' | 'cancelPending'>

// 给每张卡的那份操作：忙 / 不忙变了才换新对象；三个动作每次都转给最近一次提交的那一版，请求和幂等逻辑一行没动
// The cards' copy of the actions: a new object only when busy flips; each call forwards to the last committed
// version, so requests and idempotency are exactly those of useTradeActions
export function useRowActs(actions: Actions): RowActs {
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
export function QuickRow({ item, actions, open, closing, onToggle }: { item: Item; actions: RowActs; open: boolean; closing: boolean; onToggle: () => void }) {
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
export function CloseAllBtn({ positions, busy, onClose }: { positions: Position[]; busy: boolean; onClose: () => void }) {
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

export function BulkClose({ positions, disabled, onClose }: { positions: Position[]; disabled: boolean; onClose: (tickets: number[]) => void }) {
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
