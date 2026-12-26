// 交易终端：持仓 / 挂单停靠（中栏底部 / 手机抽屉）。
// Trading terminal: positions / pending-orders dock (bottom of the center column / mobile sheet).
//
// 持仓来自 usePositions()（桥接实时上报），挂单来自 useLive().orders 里状态为
// PENDING 的开仓指令。平仓复用 orderApi.close（全平，带确认），撤单复用
// orderApi.cancel——与订单页/持仓卡完全同一套后端流程。2026-09-08 起不再是表格：
// 一仓一行发丝线，操作按钮悬停才出现（触屏常显），「管理」在行下展开部分平仓与
// 改止损止盈。
// Positions come from usePositions() (bridge-reported live); pending orders are
// the PENDING open-commands in useLive().orders. Close reuses orderApi.close
// (full close, with a confirm); cancel reuses orderApi.cancel. Since 2026-09-08
// this is hairline rows rather than a table: actions appear on hover (always on
// touch) and "manage" expands partial-close / modify SL·TP under the row.
import { Fragment, memo, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Order, PendingOrder, Position } from '../../api/types'
import { orderApi } from '../../api/client'
import { useTradeWarm } from '../../api/tradeWarm'
import { useLive } from '../../store/live'
import { clientOrderId, displaySymbol, isLotOnStep, localizeApiError,
         limitLotInput, lotStep, minLot, snapLot } from '../../api/utils'
import { checkSlTp } from '../order/orderMath'
import SymbolLogo from './pro/SymbolLogo'
import DockHistory from './DockHistory'
import { createIdempotencyKeys } from '../../utils/idempotencyKeys'
import ConfirmModal from '../ui/ConfirmModal'
import { PositionsStaleBanner, hasStalePositions } from '../tr2/PositionsLinkNotice'
import { useBackToClose } from '../../utils/hooks/useBackToClose'
import PendingEditor, { type PendingEdit } from './PendingEditor'
import { onRovingKeyDown } from '../../utils/rovingTabs'
import { useFirstReveal } from '../../utils/hooks/useFirstReveal'
import { EMPTY } from '../../utils/format'

interface Props {
  positions: Position[]
  orders: Order[]
  // 券商那边真实挂着的挂单（PENDING_ORDERS 推送）。与上面的 `orders` 是两回事：
  // 那是平台侧的指令行（含还没被桥接取走的），这是 MT5 里真的挂着的单。
  // 「挂单」页签两样都显示，但分组、措辞和操作都不同——撤一条指令行只是让它不再
  // 下发，撤一张挂单要真的发一条指令到券商。
  // Orders actually resting at the broker. Distinct from `orders` above, which are
  // platform command rows: cancelling one of those merely stops it from being
  // dispatched, while cancelling one of these sends a real command to the broker.
  pendingOrders: PendingOrder[]
  digitsFor: (symbol: string) => number
  onToast: (msg: string, kind: 'success' | 'error' | 'info') => void
  className?: string
  // 一键平仓的作用范围，必须与传进来的 positions 同一个口径（见 ChartsPage 的
  // accountPositions）：null = 不限账号，正是单账号 / 数据没带 login 时列表的范围。
  // 两者一旦不一致，按钮就会平掉屏幕上看不见的仓位。
  // Close-all scope; must match exactly how `positions` was filtered (see
  // ChartsPage's accountPositions). null = every account, which is precisely the
  // list's scope for a single-account user or login-less rows. If the two drift,
  // the button closes positions that aren't on screen.
  mt5Login?: string | null
  accountLabel?: string
  // 打开时落在哪个页签（手机抽屉下完挂单直接看挂单）/ the tab to open on
  initialTab?: Tab
  // 点行首的品种（图标 + 名字）把图表切到该品种；不传则品种只是文字。
  // Clicking a row's symbol (logo + name) switches the chart to it; omitted = plain text.
  onSymbol?: (symbol: string) => void
  // 2.0 经典版：分段页签 + 表头一行（样稿 .ch-dock）；专业版不传 / the 2.0 classic look; pro leaves it off
  v2?: boolean
}

type Tab = 'positions' | 'orders' | 'history'

// 待确认的危险动作。全平以前有 ConfirmModal、部分平仓与撤单直接发——同一行里
// 危险度相当的三个动作确认级别却不一致，最容易误触的反而没拦。2026-09-19 统一成
// 一个确认队列：全平 / 部分平仓 / 撤单 / 会清掉已有止损止盈的改单都走这里。
// A pending dangerous action. Full close had a ConfirmModal while partial close
// and cancel fired straight away — three comparably risky actions in one row with
// inconsistent confirmation. Unified 2026-09-19 into one queue that also covers a
// modify which would clear an existing SL/TP, and 2026-09-22's close-all.
// 一键平仓（2026-09-22）也走这个队列，不另开一个确认框。
type Pending =
  | { kind: 'closeAll' }
  | { kind: 'close'; position: Position }
  | { kind: 'partial'; position: Position; volume: number }
  | { kind: 'cancel'; order: Order }
  | { kind: 'cancelPending'; order: PendingOrder }
  | { kind: 'clearSlTp'; position: Position; sl: number; tp: number }

// 一条正在平仓的仓位：发出时刻、发出时的手数、是否部分平仓。行在这段时间里压暗并
// 显示"平仓中"，直到持仓推送里它消失（全平）或手数变小（部分），或超时兜底放开。
// A close in flight: when it went out, the volume then, and whether partial. The
// row stays dimmed with a "closing" tag until the positions feed drops it (full)
// or shrinks it (partial), or the timeout releases it.
type Closing = { at: number; volume: number; partial: boolean }
// 兜底：桥接离线、回执丢失等情况下不能让一行永远"平仓中"。这段时间从**请求返回**
// 起算——请求本身在网络差时最长要等约 160 秒（TRADE_TIMEOUT_MS），在路上的那段
// 时间行一直保持「平仓中」，见 inFlightTickets。
// Safety net so a lost receipt never leaves a row closing forever. Counted from the
// request's *return*: the request itself can take ~160s on a bad network
// (TRADE_TIMEOUT_MS), and the row stays closing for all of that (see inFlightTickets).
const CLOSING_TIMEOUT_MS = 12000
// 新出现的仓位行高亮多久（与 term-flash 动画时长一致）/ how long a new row flashes
const FRESH_MS = 1400
// 挂载后这段时间内出现的仓位视为首屏加载，不算"新成交"，不高亮。
// Rows arriving this soon after mount are the initial load, not a fresh fill.
const FRESH_GRACE_MS = 3000
// busyId 里代表"一键平仓正在发"的哨兵值（其余值是 p-<ticket> / o-<id>）。
// Sentinel busyId for the in-flight close-all (other values are p-<ticket> / o-<id>).
const CLOSE_ALL_ID = 'close-all'

function PositionsDock({ positions, orders, pendingOrders, digitsFor, onToast, className = '', mt5Login = null, accountLabel = '', initialTab = 'positions', onSymbol, v2 = false }: Props) {
  const { t } = useTranslation()
  // 首帧持仓还没到时显示骨架而不是「暂无持仓」，见 live.tsx 的 positionsLoaded。
  // Skeleton rather than "no positions" until the first frame; see positionsLoaded.
  const { positionsLoaded, positionsUnavailable, upsertOrder, dropRow } = useLive()
  // 平仓 / 改单 / 撤挂单的幂等号：只在「没拿到任何响应」时复用，见 idempotencyKeys.ts。
  // Idempotency ids for close / modify / cancel-pending: reused only when no response arrived.
  const [idemKeys] = useState(createIdempotencyKeys)
  useTradeWarm(['/orders/close', '/orders/modify'], positions.length > 0)
  const [tab, setTab] = useState<Tab>(initialTab)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [pending, setPending] = useState<Pending | null>(null)
  // 历史页签右上角「今日已平仓」合计（2.0）/ "closed today" total on the history tab (2.0)
  const [histToday, setHistToday] = useState<number | null>(null)
  // 平仓 / 全部平仓 / 撤单确认接返回手势：返回 = 取消，不越过它收起抽屉
  // The close / close-all / cancel confirm claims back: back = keep, not past it to the sheet
  useBackToClose(pending != null, () => setPending(null))
  // 2.0：平仓 / 部分平仓 / 全部平仓 / 撤单照样稿「再点一次确认」——第一下按钮变红写「确认平仓」，3.2 秒内再点才发，
  // 过时自己弹回去（样稿 armBtn）。清掉止损止盈仍弹确认框。旧版照旧弹框。
  // 2.0: close / partial / close-all / cancel confirm in place as in the sample: the first tap turns the button red
  // ("confirm close"), a second tap within 3.2s sends, otherwise it reverts (sample armBtn). Clearing SL / TP still
  // asks in a dialog; the legacy dock keeps the dialog for everything.
  // 「已武装」的按钮同时记在 ref 里：判断第二下读 ref，不读渲染时闭包里可能过期的值
  // The armed key also lives in a ref: the second tap reads the ref, never a possibly stale render closure
  const [armed, setArmedState] = useState<string | null>(null)
  const armedRef = useRef<string | null>(null)
  const setArmed = (k: string | null) => { armedRef.current = k; setArmedState(k) }
  const armTimer = useRef(0)
  useEffect(() => () => window.clearTimeout(armTimer.current), [])
  const ask = (act: Pending, key: string) => {
    if (!v2) { setPending(act); return }
    window.clearTimeout(armTimer.current)
    if (armedRef.current === key) { setArmed(null); runAct(act); return }
    setArmed(key)
    armTimer.current = window.setTimeout(() => setArmed(null), 3200)
  }
  // 确认的东西变了就要重新确认：部分平仓改了手数、全部平仓时仓位数变了
  // Re-confirm when what was armed changed: the partial lots, or the set of positions for close-all
  const posKey = positions.map((p) => p.ticket).join(',')
  useEffect(() => { if (armedRef.current === 'all') setArmed(null) }, [posKey])
  const armCls = (key: string) => (armed === key ? ' dsh-is-arm' : '')
  // 展开做部分平仓 / 改止损止盈的仓位 ticket，及其表单值 / expanded position for
  // partial-close / modify, plus its form values
  const [expanded, setExpanded] = useState<number | null>(null)
  // 展开改价的挂单 ticket（体验报告 M2）/ the pending order whose edit panel is open
  const [expandedQ, setExpandedQ] = useState<number | null>(null)
  const [form, setForm] = useState<{ vol: string; sl: string; tp: string }>({ vol: '', sl: '', tp: '' })
  useEffect(() => { if (armedRef.current?.startsWith('p:')) setArmed(null) }, [form.vol])
  // 展开那一刻填进表单的值。用来区分"用户改过这一格"与"还是打开时那个快照"：
  // 桥接推来新的止损止盈后，没被用户碰过的格子要跟着更新，否则用户只改止盈按下
  // 「修改」，另一条腿会把刚变的止损又覆盖回旧值（与 PositionOverlay 的确认框同一
  // 类问题）。用户已经改过的格子绝不覆盖——正在打字的内容被改掉是最糟的交互。
  // The values the form was opened with, used to tell "the user edited this field"
  // from "still the opening snapshot": when the bridge reports a new SL/TP, an
  // untouched field must follow, or pressing Modify after editing only the TP
  // would write the stale SL back over the newer one. A field the user has typed
  // in is never overwritten.
  const [formInit, setFormInit] = useState<{ vol: string; sl: string; tp: string }>({ vol: '', sl: '', tp: '' })
  const [closing, setClosing] = useState<Record<number, Closing>>({})
  // 平仓请求还没返回的 ticket：这些行不受超时兜底影响（兜底只从请求返回后起算）。
  // Tickets whose close request hasn't returned yet: exempt from the timeout release.
  const inFlightTickets = useRef<Set<number>>(new Set())
  const [fresh, setFresh] = useState<Record<number, true>>({})
  const seenTickets = useRef<Set<number> | null>(null)
  const mountedAt = useRef(Date.now())
  // 行进场只在这次打开 App 后第一次拿到持仓时错峰；之后切「持仓 / 挂单」页签、切回图表页、
  // 推送来新行都直接出现（新成交的行另有底色闪一下，见 .term-pr.fresh）。
  // Rows stagger in only the first time positions arrive this app session; tab switches,
  // returning to the chart and pushed rows appear at once (a fresh fill still flashes its
  // background, see .term-pr.fresh).
  const rowReveal = useFirstReveal(positionsLoaded, 'positions-dock')

  // 高亮 / 平仓中兜底都靠 setTimeout，id 以前没人收着，切页签或关抽屉把组件卸载
  // 之后它们照样会 setFresh / setClosing。React 18 不报错，但持仓多时就是一串悬挂
  // 定时器。统一收进这里，卸载时全清。
  // The flash and closing-timeout callbacks used to fire after unmount (switching
  // tabs / closing the sheet) because their timer ids were never kept. Collected
  // here and cleared on unmount.
  const timers = useRef<Set<number>>(new Set())
  const later = (fn: () => void, ms: number) => {
    const id = window.setTimeout(() => { timers.current.delete(id); fn() }, ms)
    timers.current.add(id)
    return id
  }
  useEffect(() => () => {
    for (const id of timers.current) window.clearTimeout(id)
    timers.current.clear()
  }, [])

  // 持仓推送到达：① 平仓中的行若已消失 / 手数已变小就放开；② 新出现的 ticket 高亮一下。
  // On each positions push: release closing rows that are gone or shrunk; flash new tickets.
  useEffect(() => {
    const now = Date.now()
    setClosing((prev) => {
      const keys = Object.keys(prev)
      if (keys.length === 0) return prev
      let changed = false
      const next: Record<number, Closing> = { ...prev }
      for (const k of keys) {
        const ticket = Number(k)
        const c = next[ticket]
        const p = positions.find((x) => x.ticket === ticket)
        const timedOut = !inFlightTickets.current.has(ticket) && now - c.at > CLOSING_TIMEOUT_MS
        if (!p || (c.partial && p.volume < c.volume - 1e-9) || timedOut) {
          delete next[ticket]
          changed = true
        }
      }
      return changed ? next : prev
    })

    const current = new Set<number>()
    for (const p of positions) if (p.ticket) current.add(p.ticket)
    const seen = seenTickets.current
    if (seen && now - mountedAt.current > FRESH_GRACE_MS) {
      const newcomers: number[] = []
      current.forEach((tk) => { if (!seen.has(tk)) newcomers.push(tk) })
      if (newcomers.length > 0) {
        setFresh((prev) => {
          const next = { ...prev }
          for (const tk of newcomers) next[tk] = true
          return next
        })
        later(() => {
          setFresh((prev) => {
            const next = { ...prev }
            for (const tk of newcomers) delete next[tk]
            return next
          })
        }, FRESH_MS)
      }
    }
    seenTickets.current = current
  }, [positions])

  const markClosing = (ticket: number, volume: number, partial: boolean) => {
    setClosing((prev) => ({ ...prev, [ticket]: { at: Date.now(), volume, partial } }))
    // 超时放开：持仓推送不来（桥接掉线）时也不能永远压着这一行。
    // Timed release for when no positions push ever arrives (bridge offline).
    later(() => {
      setClosing((prev) => {
        const c = prev[ticket]
        if (!c || inFlightTickets.current.has(ticket) || Date.now() - c.at < CLOSING_TIMEOUT_MS) return prev
        const next = { ...prev }
        delete next[ticket]
        return next
      })
    }, CLOSING_TIMEOUT_MS + 50)
  }
  const unmarkClosing = (ticket: number) => {
    setClosing((prev) => {
      if (!prev[ticket]) return prev
      const next = { ...prev }
      delete next[ticket]
      return next
    })
  }

  // 还没被执行的平台指令（等桥接拉取）。这不是「挂单」，是「指令在路上」——
  // 挂单指令（action='PENDING'）在挂出去之前也长这样，所以两种都收。
  // Platform commands not yet executed (waiting for the bridge). These are not
  // pending orders but commands in flight; a pending-order command looks like this
  // too until it reaches the broker, so both actions are collected.
  const inFlight = orders.filter(
    (o) => o.status === 'PENDING' && ['ORDER', 'PENDING'].includes(o.action ?? 'ORDER'),
  )
  const pnlSum = positions.reduce((s, p) => s + p.profit, 0)

  // 部分平仓的比例换成手数：按品种步长向下取整，不低于最小手数、不超过持仓量；100 % 就是整仓。
  // A partial-close percentage as lots: floored to the symbol's step, at least the minimum lot, at most the size.
  const pctLots = (p: Position, pct: number) => (pct >= 100 ? p.volume
    : Math.min(p.volume, Math.max(minLot(p.symbol), snapLot(p.volume * pct / 100, p.symbol))))
  // 带正负号的美元金额（− 用真减号，照样稿写成 +$12.34 / −$12.34）/ signed dollars with a true minus, +$12.34 / −$12.34 as in the sample
  const usd = (n: number) => `${n > 0.005 ? '+' : n < -0.005 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

  // 确认过的动作真正发出去（确认框和「再点一次」共用）/ run a confirmed action (shared by the dialog and tap-again)
  function runAct(act: Pending) {
    if (act.kind === 'closeAll') void closeAllPositions()
    else if (act.kind === 'close') void closePosition(act.position)
    else if (act.kind === 'partial') void closePosition(act.position, act.volume)
    else if (act.kind === 'cancel') void cancelOrder(act.order)
    else if (act.kind === 'cancelPending') void cancelPendingOrder(act.order)
    else void modifyPosition(act.position, act.sl, act.tp)
  }

  const toggleExpand = (p: Position) => {
    if (!p.ticket) return
    if (expanded === p.ticket) {
      setExpanded(null)
      return
    }
    setExpanded(p.ticket)
    const next = { vol: String(p.volume), sl: p.stopLoss ? String(p.stopLoss) : '', tp: p.takeProfit ? String(p.takeProfit) : '' }
    // 2.0 的管理行默认选「50%」（样稿 mgRow）；半仓不到最小手数时就是整仓。formInit 仍记整仓，
    // 推送同步那段逻辑不受影响。/ 2.0 opens at 50 % (the sample's mgRow), or the whole size when half is
    // under the minimum lot. formInit still records the full size, so the push sync is unaffected.
    setForm(v2 ? { ...next, vol: String(pctLots(p, 50)) } : next)
    setFormInit(next)
  }

  // 展开期间持仓被推送更新时，同步那些用户还没碰过的格子（见 formInit 的说明）。
  // Sync the untouched fields while the row is expanded (see formInit).
  useEffect(() => {
    if (expanded == null) return
    const p = positions.find((x) => x.ticket === expanded)
    if (!p) return
    const latest = { vol: String(p.volume), sl: p.stopLoss ? String(p.stopLoss) : '', tp: p.takeProfit ? String(p.takeProfit) : '' }
    if (formInit.vol === latest.vol && formInit.sl === latest.sl && formInit.tp === latest.tp) return
    setForm((f) => ({
      vol: f.vol === formInit.vol ? latest.vol : f.vol,
      sl: f.sl === formInit.sl ? latest.sl : f.sl,
      tp: f.tp === formInit.tp ? latest.tp : f.tp,
    }))
    setFormInit(latest)
  }, [positions, expanded, formInit])

  const closePosition = async (p: Position, volume?: number) => {
    if (!p.ticket) return
    const ticket = p.ticket
    const partial = volume != null
    setBusyId(`p-${ticket}`)
    // 点下去的这一刻行就进入"平仓中"，不等接口回来——用户看到的第一反应要是即时的。
    // The row enters "closing" the instant the click lands, not when the API returns.
    inFlightTickets.current.add(ticket)
    markClosing(ticket, p.volume, partial)
    setExpanded(null)
    const idemKey = `close:${ticket}:${partial ? volume : 'full'}`
    let answered = false
    try {
      const res = await orderApi.close({
        clientOrderId: idemKeys.acquire(idemKey),
        ticket,
        symbol: p.symbol,
        side: p.side,
        mt5Login: p.login ?? null,
        volume,
      })
      answered = true
      idemKeys.settle(idemKey)
      upsertOrder(res)
      // 网关账号当场回成交：提示里给成交价，行随下一拍持仓推送消失；桥接账号只是
      // 收单，提示"已发出"，行保持"平仓中"直到桥接执行完、持仓推送把它拿掉。
      // A gateway account fills synchronously: toast the price, the row goes with
      // the next positions push. A bridge account is only accepted: keep "closing"
      // until the bridge executes and the feed drops the row.
      // 请求回来了：兜底计时从这一刻重新起算（被拒的分支下面会直接放开）。
      // The request is back: restart the release clock from now (rejections release below).
      inFlightTickets.current.delete(ticket)
      markClosing(ticket, p.volume, partial)
      if (res.status === 'FILLED') {
        // 全平当场成交：行立刻拿掉，不等下一帧持仓推送。/ A filled full close drops the row now.
        if (!partial) dropRow('position', p)
        const px = res.filledPrice != null ? res.filledPrice.toFixed(digitsFor(p.symbol)) : EMPTY
        onToast(
          partial
            ? String(t('charts.dock.partialClosed', { lots: volume, price: px }))
            : String(t('charts.dock.closed', { price: px })),
          'success',
        )
      } else if (res.status === 'REJECTED' || res.status === 'FAILED') {
        unmarkClosing(ticket)
        onToast(res.message ? localizeApiError(res.message) : String(t('charts.dock.closeFailed')), 'error')
      } else {
        onToast(partial ? String(t('charts.dock.partialCloseSent')) : String(t('charts.dock.closeSent')), 'info')
      }
    } catch (e) {
      if (!answered) idemKeys.afterThrow(idemKey, e)
      inFlightTickets.current.delete(ticket)
      unmarkClosing(ticket)
      onToast(e instanceof Error ? localizeApiError(e.message) : String(t('charts.dock.closeFailed')), 'error')
    } finally {
      // 平仓只会改变订单行（持仓随 WS 推送）：回执已并入本地列表，不再整份重拉。
      // Only order rows can change (positions ride the WS): the receipt is merged locally, no refetch.
      setBusyId(null)
    }
  }

  // 一键平仓：一个请求排完整批指令（后端 POST /orders/close-all），不在这里循环调
  // closePosition——循环共用下单那个按 IP 的限流桶，仓位多时可能只平掉一半；
  // 且每条回执都会单独推一条通知，而后端那条路径整批只响一次（见 services/close_all.py）。
  // 接口只回"已受理"，所以这里把看得见的仓位全部标成"平仓中"，等持仓推送把行拿掉
  // ——与单行平仓一模一样的体感。只标本次真的排下去的那几笔（queued）意义不大，
  // 因为被跳过的那几笔本来就已经在平了（skipped），整批都该是“平仓中”。
  // One request queues the whole batch (POST /orders/close-all) instead of looping
  // closePosition here: the loop shares the per-IP order rate-limit bucket and one
  // notification per receipt, while the backend path notifies once per batch. The
  // response only acknowledges, so every visible row is marked "closing" and waits
  // for the positions feed — identical to how a single close behaves.
  const closeAllPositions = async () => {
    setBusyId(CLOSE_ALL_ID)
    const tickets = positions.map((p) => p.ticket).filter((tk): tk is number => !!tk)
    try {
      const res = await orderApi.closeAll({ clientOrderId: clientOrderId(), mt5Login })
      // 把排队的 PENDING 平仓行立刻显示出来（原来这里不刷新订单）/ show the queued PENDING close rows at once
      res.orders?.forEach(upsertOrder)
      for (const tk of tickets) {
        const p = positions.find((x) => x.ticket === tk)
        markClosing(tk, p?.volume ?? 0, false)
      }
      onToast(
        res.queued > 0
          ? String(t('orders.closeAll.sent', { count: res.queued }))
          : String(t('orders.closeAll.busy')),
        'info',
      )
    } catch (e) {
      onToast(e instanceof Error ? localizeApiError(e.message) : String(t('orders.closeAll.failed')), 'error')
    } finally {
      setBusyId(null)
    }
  }

  const modifyPosition = async (p: Position, sl: number, tp: number) => {
    if (!p.ticket) return
    setBusyId(`p-${p.ticket}`)
    const idemKey = `modify:${p.ticket}:${sl}:${tp}`
    let answered = false
    try {
      const res = await orderApi.modify({
        clientOrderId: idemKeys.acquire(idemKey),
        ticket: p.ticket,
        symbol: p.symbol,
        side: p.side,
        mt5Login: p.login ?? null,
        stopLoss: sl,
        takeProfit: tp,
      })
      answered = true
      idemKeys.settle(idemKey)
      upsertOrder(res)
      if (res.status === 'FILLED') onToast(String(t('charts.dock.modified')), 'success')
      else if (res.status === 'REJECTED' || res.status === 'FAILED') onToast(res.message ? localizeApiError(res.message) : String(t('charts.dock.modifyFailed')), 'error')
      else onToast(String(t('charts.dock.modifySent')), 'info')
      setExpanded(null)
    } catch (e) {
      if (!answered) idemKeys.afterThrow(idemKey, e)
      onToast(e instanceof Error ? localizeApiError(e.message) : String(t('charts.dock.modifyFailed')), 'error')
    } finally {
      setBusyId(null)
    }
  }

  const cancelOrder = async (o: Order) => {
    setBusyId(`o-${o.id}`)
    try {
      const res = await orderApi.cancel(o.id)
      upsertOrder(res)
      onToast(String(t('charts.dock.cancelSent')), 'info')
    } catch (e) {
      onToast(e instanceof Error ? localizeApiError(e.message) : String(t('charts.dock.cancelFailed')), 'error')
    } finally {
      setBusyId(null)
    }
  }

  // 改一张真实的 MT5 挂单（触发价 / 止损 / 止盈，只发改了的项）。/ Modify a real pending
  // order: trigger / SL / TP, only the changed fields are sent.
  const modifyPendingOrder = async (o: PendingOrder, edit: PendingEdit) => {
    setBusyId(`q-${o.ticket}`)
    const idemKey = `modp:${o.ticket}:${edit.price ?? ''}:${edit.stopLoss ?? ''}:${edit.takeProfit ?? ''}`
    let answered = false
    try {
      const res = await orderApi.modifyPending({
        clientOrderId: idemKeys.acquire(idemKey),
        ticket: o.ticket,
        symbol: o.symbol,
        mt5Login: o.login ?? null,
        ...edit,
      })
      answered = true
      idemKeys.settle(idemKey)
      upsertOrder(res)
      if (res.status === 'REJECTED' || res.status === 'FAILED') {
        onToast(res.message ? localizeApiError(res.message) : String(t('charts.dock.modifyFailed')), 'error')
      } else {
        onToast(String(t(res.status === 'FILLED' ? 'charts.dock.pendingModified' : 'charts.dock.pendingModifySent')), res.status === 'FILLED' ? 'success' : 'info')
        setExpandedQ(null)
      }
    } catch (e) {
      if (!answered) idemKeys.afterThrow(idemKey, e)
      onToast(e instanceof Error ? localizeApiError(e.message) : String(t('charts.dock.modifyFailed')), 'error')
    } finally {
      setBusyId(null)
    }
  }

  // 撤一张真实的 MT5 挂单。走 orderApi.cancelPending（发指令到券商），不是
  // orderApi.cancel（只作废平台指令行）——两者名字像，作用完全不同。
  // Cancel a real MT5 pending order via orderApi.cancelPending, which sends a command
  // to the broker — not orderApi.cancel, which only voids a platform command row.
  const cancelPendingOrder = async (o: PendingOrder) => {
    setBusyId(`q-${o.ticket}`)
    const idemKey = `cancelp:${o.ticket}`
    let answered = false
    try {
      const res = await orderApi.cancelPending({
        clientOrderId: idemKeys.acquire(idemKey),
        ticket: o.ticket,
        symbol: o.symbol,
        mt5Login: o.login ?? null,
      })
      answered = true
      idemKeys.settle(idemKey)
      upsertOrder(res)
      // 网关账号当场回结果；桥接账号只是收单，行要等下一拍挂单快照才消失。
      // A gateway account answers synchronously; a bridge one is merely accepted and
      // the row goes away with the next pending-orders snapshot.
      if (res.status === 'REJECTED' || res.status === 'FAILED') {
        onToast(res.message ? localizeApiError(res.message) : String(t('charts.dock.cancelFailed')), 'error')
      } else {
        // 网关当场撤掉了：行立刻拿掉，不等下一拍挂单快照。/ Cancelled on the spot: drop the row now.
        if (res.status === 'FILLED') dropRow('pending', o)
        onToast(String(t('charts.dock.cancelSent')), 'info')
      }
    } catch (e) {
      if (!answered) idemKeys.afterThrow(idemKey, e)
      onToast(e instanceof Error ? localizeApiError(e.message) : String(t('charts.dock.cancelFailed')), 'error')
    } finally {
      setBusyId(null)
    }
  }

  // 行首品种：传了 onSymbol 就是按钮，点了切图表；否则保持原来的纯文字。
  // The row's symbol: a button that switches the chart when onSymbol is given, plain text otherwise.
  const symId = (symbol: string) => {
    const inner = (
      <>
        <SymbolLogo symbol={symbol} size={20} className="sym-ava" />
        <b>{displaySymbol(symbol)}</b>
      </>
    )
    if (!onSymbol) return inner
    return (
      <button
        type="button"
        className="term-pr-sym"
        title={String(t('charts.dock.openChart', { symbol: displaySymbol(symbol) }))}
        aria-label={String(t('charts.dock.openChart', { symbol: displaySymbol(symbol) }))}
        onClick={() => onSymbol(symbol)}
      >
        {inner}
      </button>
    )
  }

  // 隔夜利息：正负号照盈亏的写法（− 用真减号），0 就写 0.00。/ Signed like P&L; zero reads 0.00.
  const fmtSwap = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? EMPTY
    : `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
  const fmt = (n: number | null | undefined, digits: number) => (n == null ? EMPTY : v2 ? n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }) : n.toFixed(digits))
  const Cell = ({ k, v, tone, area }: { k: string; v: string; tone?: 'up' | 'down'; area: string }) => (
    <div className={area}>
      <div className="k">{k}</div>
      <div className={`v ${tone ?? ''}`}>{v}</div>
    </div>
  )

  return (
    <div className={`term-dock${v2 ? ' dsh-dk' : ''} ${className}`}>
      <div className="term-dk-tabs">
        {/* 两个页签单独包一层 tablist：右边的浮动盈亏合计和「全部平仓」不是页签，ARIA 规定
            tablist 只能装 tab，按钮混在里面会被读屏当成页签组的一部分念。
            The two tabs get their own tablist: the P&L sum and close-all on the right are
            not tabs; ARIA lets a tablist own only tabs, and a button inside it is read as
            part of the tab group. */}
        <div className={`term-dk-tablist${v2 ? ' dsh-sgm dsh-sm' : ''}`} role="tablist" onKeyDown={onRovingKeyDown}>
          <button type="button" role="tab" aria-selected={tab === 'positions'} aria-pressed={v2 ? tab === 'positions' : undefined} tabIndex={tab === 'positions' ? 0 : -1} className={`term-dk-tab ${tab === 'positions' ? 'on' : ''}`} onClick={() => setTab('positions')}>
            {t('charts.dock.positions')} <b>{positions.length}</b>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'orders'} aria-pressed={v2 ? tab === 'orders' : undefined} tabIndex={tab === 'orders' ? 0 : -1} className={`term-dk-tab ${tab === 'orders' ? 'on' : ''}`} onClick={() => setTab('orders')}>
            {t('charts.dock.orders')} <b>{pendingOrders.length + inFlight.length}</b>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'history'} aria-pressed={v2 ? tab === 'history' : undefined} tabIndex={tab === 'history' ? 0 : -1} className={`term-dk-tab ${tab === 'history' ? 'on' : ''}`} onClick={() => setTab('history')}>
            {t('charts.dock.history')}
          </button>
        </div>
        {v2 && tab === 'history' && histToday != null && (
          <span className="term-dk-sum">
            {t('charts.dock.closedToday')}
            <b className={`num ${histToday >= 0 ? 'up' : 'down'}`}>{histToday > 0.005 ? '+' : histToday < -0.005 ? '−' : ''}{Math.abs(histToday).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b>
          </span>
        )}
        {tab !== 'history' && positions.length > 0 && (
          <span className="term-dk-sum">
            {t('charts.dock.colPnl')}
            <b className={`num ${pnlSum >= 0 ? 'up' : 'down'}`}>{pnlSum >= 0 ? '+' : '−'}{v2 ? Math.abs(pnlSum).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : Math.abs(pnlSum).toFixed(2)}</b>
          </span>
        )}
        {/* 全部平仓：只在持仓页签且有仓时出现。文案与订单页共用 orders.closeAll.*，
            不在 charts.dock.* 下再抄一份——同一个动作两个入口，文案要是两份就会各自漂移。
            Close-all appears on the positions tab only. Wording is shared with the
            orders page (orders.closeAll.*) rather than copied under charts.dock.*:
            one action with two entry points must not carry two copies of the text. */}
        {tab === 'positions' && positions.length > 0 && (
          <button
            type="button"
            className={`term-dk-closeall${armCls('all')}`}
            disabled={busyId === CLOSE_ALL_ID}
            onClick={() => ask({ kind: 'closeAll' }, 'all')}
          >
            {armed === 'all' ? t('charts.dock.armCloseAll') : t('orders.closeAll.btn')}
          </button>
        )}
      </div>

      <div className="term-dk-body no-sb">
        {tab === 'history' ? (
          <DockHistory login={mt5Login} digitsFor={digitsFor} v2={v2} onToday={v2 ? setHistToday : undefined} />
        ) : tab === 'positions' ? (
          positions.length === 0 && !positionsLoaded ? (
            // 首帧持仓未到：两行骨架，形状贴近持仓行 / first frame pending: row-shaped skeletons
            <div aria-busy="true" aria-live="polite">
              {[0, 1].map((i) => (
                <div key={i} className="flex items-center justify-between px-4" style={{ minHeight: 48, borderBottom: '1px solid var(--line)' }} aria-hidden="true">
                  <span className="skeleton" style={{ display: 'block', width: 120, height: 14 }} />
                  <span className="skeleton" style={{ display: 'block', width: 64, height: 14, marginLeft: 'auto' }} />
                </div>
              ))}
            </div>
          ) : positions.length === 0 && positionsUnavailable ? (
            // 读不到 ≠ 没有持仓（见 components/tr2/PositionsLinkNotice）。
            // Can't read is not "no positions" (see components/tr2/PositionsLinkNotice).
            <div className="term-dk-empty" role="status">
              <b>{t('orders.linkDown')}</b>
              <span>{t('orders.linkDownHint')}</span>
            </div>
          ) : positions.length === 0 ? (
            <div className="term-dk-empty">
              <b>{t('charts.dock.noPositions')}</b>
              <span>{t('charts.dock.noPositionsHint')}</span>
            </div>
          ) : (
            <>
            {(positionsUnavailable || hasStalePositions(positions)) && (
              <PositionsStaleBanner className="mx-3 my-2" />
            )}
            {v2 && (
              // 表头（样稿的 .dk-t thead）；手机上每行是一张小卡，表头不显示
              // Column heads (the sample's table head); hidden on phones where rows become cards
              <div className="term-pr dsh-dk-th" aria-hidden="true">
                <div className="term-pr-id">{t('chv2.dock.sym')}</div>
                <div className="c-e">{t('charts.dock.colEntry')}</div>
                <div className="c-c">{t('charts.dock.colCurrent')}</div>
                <div className="c-sl">{t('charts.dock.colSl')}</div>
                <div className="c-tp">{t('charts.dock.colTp')}</div>
                <div className="c-sw">{t('charts.dock.colSwap')}</div>
                <div className="term-pnl">{t('charts.dock.colPnl')}</div>
                <div className="term-pa" />
              </div>
            )}
            {positions.map((p, i) => {
              const d = digitsFor(p.symbol)
              const up = p.profit >= 0
              const isBuy = p.side === 'BUY'
              const isClosing = !!p.ticket && !!closing[p.ticket]
              const busy = busyId === `p-${p.ticket}` || isClosing
              const isOpen = expanded === p.ticket && !!p.ticket && !isClosing
              const isFresh = !!p.ticket && !!fresh[p.ticket]
              // 部分平仓手数校验：[最小手数, 持仓量]，且必须落在该品种的步长上。
              // 步长按品种取（原油 0.1，其余 0.01）。非整数倍的手数会被券商收下却
              // 永不成交，并把这张仓位锁死，后续平仓全部被拒（见 isLotOnStep）。
              // Partial-close volume must sit in [minLot, size] and on the symbol's
              // step: an off-step volume is accepted but never fills, locking the position.
              const pStep = lotStep(p.symbol)
              const pMinVol = minLot(p.symbol)
              const volNum = parseFloat(form.vol)
              const volBad = Number.isNaN(volNum) || volNum < pMinVol || volNum > p.volume
                || !isLotOnStep(volNum, p.symbol)
              // 改止损止盈校验统一走下单表单那份 checkSlTp：方向（买单止损须低于
              // 现价）之外还带「两条腿都填时不许互穿」，后者不依赖现价，所以桥接
              // 没报现价的仓位也挡得住。以前这里是独立的一份，只有方向那一半。
              // Route the modify check through the order form's checkSlTp: besides
              // the side rule it enforces that a filled pair doesn't cross, which
              // needs no current price — so positions with no reported price are
              // still guarded. This used to be a separate, weaker copy.
              const slN = form.sl.trim() === '' ? null : parseFloat(form.sl)
              const tpN = form.tp.trim() === '' ? null : parseFloat(form.tp)
              const ref = p.currentPrice
              const { slInvalid: slBad, tpInvalid: tpBad } =
                checkSlTp(isBuy, slN, tpN, ref != null && ref > 0 ? ref : null)
              // 「留空 = 清除」是这张表单刻意的语义（分组标题里写着「0 或留空清除」），
              // 但只改一条腿时另一条被顺手清掉是真事故。要清掉已有的止损/止盈就弹
              // 确认，其余照旧直接发。/ "Blank clears" is this form's deliberate
              // semantic (the group label says so), but clearing the other leg by
              // accident while editing one is a real incident. Clearing an existing
              // SL/TP now asks first; everything else still submits directly.
              const modSl = parseFloat(form.sl) || 0
              const modTp = parseFloat(form.tp) || 0
              const wouldClear = (!!p.stopLoss && p.stopLoss > 0 && modSl === 0)
                || (!!p.takeProfit && p.takeProfit > 0 && modTp === 0)
              return (
                // key 用 ticket；ticket 缺失的仓位（极少，旧记录）拿品种+方向+开仓价
                // 兜底，而不是数组下标——下标会在推送重排时把展开态与输入框内容串到
                // 另一条仓位上。/ Key by ticket, falling back to a content-derived key
                // rather than the array index, which would carry the expanded state
                // and the typed values onto a different position when the feed
                // reorders.
                <Fragment key={p.ticket ?? `${p.symbol}-${p.side}-${p.entryPrice ?? i}`}>
                  <div className={`term-pr${rowReveal ? ' is-in' : ''} ${isOpen ? 'open' : ''} ${isClosing ? 'closing' : ''} ${isFresh ? 'fresh' : ''}`} style={rowReveal ? { animationDelay: `${Math.min(i, 5) * 30}ms` } : undefined}>
                    <div className="term-pr-id">
                      {symId(p.symbol)}
                      {/* 2.0：方向一颗小牌，手数跟在牌子外面（样稿 dk-side）/ 2.0: a side chip with the lots beside it (sample dk-side) */}
                      {v2 ? (
                        <span className="dsh-dk-side"><span className={`term-tag ${isBuy ? 'buy' : 'sell'}`}>{isBuy ? t('charts.dock.buy') : t('charts.dock.sell')}</span> <span className="num">{p.volume.toFixed(2)}</span></span>
                      ) : (
                        <span className={`term-tag ${isBuy ? 'buy' : 'sell'}`}>{isBuy ? t('charts.dock.buy') : t('charts.dock.sell')} {p.volume.toFixed(2)}</span>
                      )}
                    </div>
                    {/* 手机卡片上的小标签照样稿写「开仓」；2.0 的止损止盈数字不上色 / phone card label per the sample; 2.0 leaves SL / TP uncoloured */}
                    <Cell area="c-e" k={String(t(v2 ? 'charts.dock.colEntryShort' : 'charts.dock.colEntry'))} v={fmt(p.entryPrice, d)} />
                    <Cell area="c-c" k={String(t('charts.dock.colCurrent'))} v={fmt(p.currentPrice, d)} />
                    <Cell area="c-sl" k={String(t('charts.dock.colSl'))} v={p.stopLoss ? fmt(p.stopLoss, d) : EMPTY} tone={p.stopLoss && !v2 ? 'down' : undefined} />
                    <Cell area="c-tp" k={String(t('charts.dock.colTp'))} v={p.takeProfit ? fmt(p.takeProfit, d) : EMPTY} tone={p.takeProfit && !v2 ? 'up' : undefined} />
                    {/* 隔夜利息只在 2.0 表格里（旧版网格没有这一列）；网关还没带这个数时显示破折号 /
                        swap is a 2.0 column only; a dash until the gateway sends it */}
                    {v2 && <Cell area="c-sw" k={String(t('charts.dock.colSwap'))} v={fmtSwap(p.swap)} />}
                    <div className={`term-pnl pnl ${up ? 'up' : 'down'}`}>{up ? '+' : '−'}{v2 ? Math.abs(p.profit).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : Math.abs(p.profit).toFixed(2)}</div>
                    <div className="term-pa">
                      {isClosing ? (
                        <span className="term-closing" role="status"><i aria-hidden="true" />{t('charts.dock.closing')}</span>
                      ) : (
                        <>
                          <button type="button" className={`warn${armCls(`c:${p.ticket}`)}`} disabled={!p.ticket || busy} onClick={() => ask({ kind: 'close', position: p }, `c:${p.ticket}`)}>
                            {armed === `c:${p.ticket}` ? t('charts.dock.armClose') : t('charts.dock.close')}
                          </button>
                          <button type="button" className={isOpen ? 'on' : ''} aria-expanded={isOpen} disabled={!p.ticket || busy} onClick={() => toggleExpand(p)}>
                            {t('charts.dock.manage')}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  {isOpen && v2 && (() => {
                    // 2.0 管理行（照样稿 mgRow）：先止损 / 止盈输入，后面是打到那里的盈亏估算，改了才能保存；再部分平仓 = 25 / 50 / 75 / 全部
                    // 四颗 + 自己输入手数 + 平掉按钮（带这几手的浮动盈亏）。
                    // 平仓照旧走确认队列，清掉已有止损止盈照旧先问。
                    // The 2.0 manage row (the sample's mgRow): partial close as 25 / 50 / 75 / all chips plus a typed
                    // lot size and a close button carrying those lots' floating P&L; SL / TP inputs with the P&L at
                    // that level, saved only when changed. Closing still goes through the confirm queue, and
                    // clearing an existing SL/TP still asks first.
                    const entry = p.entryPrice ?? 0
                    const cur = p.currentPrice ?? 0
                    // 每 1 个价格单位的盈亏（整仓）：拿现在的浮盈反推，未计手续费与隔夜利息 /
                    // P&L per price unit for the whole size, derived from the floating P&L (fees and swap aside)
                    const perPx = entry > 0 && cur > 0 && Math.abs(cur - entry) > 1e-9 ? p.profit / (cur - entry) : null
                    const at = (lv: number | null) => (perPx == null || lv == null || !(lv > 0) ? null : perPx * (lv - entry))
                    const slAt = slBad ? null : at(slN)
                    const tpAt = tpBad ? null : at(tpN)
                    const unchanged = modSl === (p.stopLoss || 0) && modTp === (p.takeProfit || 0)
                    // 仓位小的时候几个比例会落到同一个手数（0.02 手的 25 / 50 / 75% 都是最小手数 0.01）：
                    // 和前面某个比例重复、或已经等于整仓的比例不能点，亮的只留一个，免得几个一起亮、点了也没变化
                    // On a small position several ratios snap to the same lots (25 / 50 / 75% of 0.02 are all 0.01):
                    // a ratio repeating an earlier one or equal to the whole size is disabled, and only one chip lights up
                    const PCTS = [25, 50, 75, 100]
                    const pctLot = PCTS.map((pct) => pctLots(p, pct))
                    const sameLot = (a: number, b: number) => Math.abs(a - b) < 1e-9
                    const pctDup = (i: number) => PCTS[i] < 100 && (sameLot(pctLot[i], p.volume) || pctLot.slice(0, i).some((l) => sameLot(l, pctLot[i])))
                    const onIdx = volBad ? -1 : pctLot.findIndex((l, i) => !pctDup(i) && sameLot(volNum, l))
                    return (
                      <div className="dsh-mg">
                        {/* 止损止盈在前、部分平仓在后（12-21）/ SL·TP first, then partial close */}
                        <div className="dsh-mg-p dsh-mg-sltp">
                          <span className="dsh-mg-k dsh-mg-h">{t('charts.dock.mgSlTp')}</span>
                          <label className={`dsh-mg-lv ${slBad ? 'bad' : ''}`}>
                            <span className="dsh-mg-k">{t('charts.ticket.sl')}</span>
                            <span className="dsh-mg-in">
                              <input value={form.sl} inputMode="decimal" autoComplete="off" placeholder={String(t('charts.dock.mgNone'))}
                                aria-label={String(t('charts.ticket.sl'))}
                                onChange={(e) => setForm((f) => ({ ...f, sl: e.target.value.replace(/[^0-9.]/g, '') }))} />
                            </span>
                            <small className={`num ${slAt == null ? '' : slAt >= 0 ? 'dsh-is-up' : 'dsh-is-down'}`}>{slAt == null ? '' : usd(slAt)}</small>
                          </label>
                          <label className={`dsh-mg-lv ${tpBad ? 'bad' : ''}`}>
                            <span className="dsh-mg-k">{t('charts.ticket.tp')}</span>
                            <span className="dsh-mg-in">
                              <input value={form.tp} inputMode="decimal" autoComplete="off" placeholder={String(t('charts.dock.mgNone'))}
                                aria-label={String(t('charts.ticket.tp'))}
                                onChange={(e) => setForm((f) => ({ ...f, tp: e.target.value.replace(/[^0-9.]/g, '') }))} />
                            </span>
                            <small className={`num ${tpAt == null ? '' : tpAt >= 0 ? 'dsh-is-up' : 'dsh-is-down'}`}>{tpAt == null ? '' : usd(tpAt)}</small>
                          </label>
                          <button
                            type="button"
                            className="dsh-mg-ok"
                            disabled={busy || slBad || tpBad || unchanged}
                            onClick={() => (wouldClear
                              ? setPending({ kind: 'clearSlTp', position: p, sl: modSl, tp: modTp })
                              : modifyPosition(p, modSl, modTp))}
                          >
                            {t('charts.dock.mgSave')}
                          </button>
                        </div>
                        <div className="dsh-mg-p dsh-mg-part">
                          <span className="dsh-mg-k">{t('charts.dock.mgPartial')}</span>
                          <div className="dsh-mg-c" role="group" aria-label={String(t('charts.dock.mgPartial'))}>
                            {PCTS.map((pct, i) => (
                              <button key={pct} type="button" aria-pressed={i === onIdx} disabled={busy || pctDup(i)}
                                onClick={() => setForm((f) => ({ ...f, vol: String(pctLot[i]) }))}>
                                {pct === 100 ? t('charts.dock.mgAll') : `${pct}%`}
                              </button>
                            ))}
                          </div>
                          {/* 自己输入手数：失焦吸附到步长，范围 [最小手数, 持仓量] / typed lots: snapped on blur */}
                          <label className={`dsh-mg-in dsh-mg-lots ${volBad ? 'bad' : ''}`} title={String(t('positions.lotStepHint', { step: pStep, min: pMinVol }))}>
                            <input
                              value={form.vol}
                              inputMode="decimal"
                              autoComplete="off"
                              aria-label={String(t('charts.dock.mgLots', { max: p.volume }))}
                              onFocus={(e) => e.currentTarget.select()}
                              onBlur={() => setForm((f) => {
                                const v = parseFloat(f.vol)
                                if (!Number.isFinite(v) || v <= 0) return f
                                return { ...f, vol: String(Math.min(p.volume, snapLot(v, p.symbol))) }
                              })}
                              onChange={(e) => setForm((f) => ({ ...f, vol: limitLotInput(e.target.value, p.symbol) }))}
                            />
                            <b aria-hidden="true">{t('charts.dock.mgUnit')}</b>
                          </label>
                          <button type="button" className={`dsh-mg-go${armCls(`p:${p.ticket}`)}`} disabled={busy || volBad} onClick={() => ask({ kind: 'partial', position: p, volume: volNum }, `p:${p.ticket}`)}>
                            {armed === `p:${p.ticket}` ? t('charts.dock.armPartial', { lots: volNum }) : volBad ? t('charts.dock.closeLots', { lots: '' }) : <>{t('charts.dock.closeLots', { lots: volNum })}<span className="num"> · {usd(p.profit * volNum / p.volume)}</span></>}
                          </button>
                        </div>
                        {(slBad || tpBad) && <span className="dsh-mg-warn">{t('charts.dock.slTpWrong')}</span>}
                      </div>
                    )
                  })()}
                  {isOpen && !v2 && (
                    <div className="term-pr-x">
                      <div className="term-pr-xg">
                        <span className="term-pr-xk">{t('charts.dock.partialClose', { max: p.volume })}</span>
                        <div className="term-pr-xr">
                          <input
                            className={`term-pr-inp ${volBad ? 'bad' : ''}`}
                            value={form.vol}
                            inputMode="decimal"
                            title={String(t('positions.lotStepHint', { step: pStep, min: pMinVol }))}
                            // 失焦吸附到该品种的步长，别让用户自己猜哪个数合法。
                            // Snap to the symbol's step on blur.
                            onBlur={() => setForm((f) => {
                              const v = parseFloat(f.vol)
                              if (!Number.isFinite(v) || v <= 0) return f
                              return { ...f, vol: String(Math.min(p.volume, snapLot(v, p.symbol))) }
                            })}
                            onChange={(e) => setForm((f) => ({ ...f, vol: limitLotInput(e.target.value, p.symbol) }))}
                          />
                          <button type="button" className="term-pr-btn" disabled={busy || volBad} onClick={() => setPending({ kind: 'partial', position: p, volume: volNum })}>
                            {t('charts.dock.closeLots', { lots: volBad ? '' : volNum })}
                          </button>
                        </div>
                      </div>
                      <div className="term-pr-xg">
                        <span className="term-pr-xk">{t('charts.dock.modifySlTp')}</span>
                        <div className="term-pr-xr">
                          {/* placeholder 用「留空即清除」而不是 SL / TP：持仓卡
                              （PositionCard）早就是这么写的，这两处行为完全一样却
                              只有那边说了，最容易误删止损的恰好是没说的这一处。
                              The placeholder spells out "blank clears", matching
                              PositionCard: identical behaviour, and this was the
                              copy that didn't say so. */}
                          <input
                            className={`term-pr-inp ${slBad ? 'bad' : ''}`}
                            placeholder={String(t('positions.clearHint'))}
                            aria-label={String(t('charts.ticket.sl'))}
                            value={form.sl}
                            inputMode="decimal"
                            onChange={(e) => setForm((f) => ({ ...f, sl: e.target.value.replace(/[^0-9.]/g, '') }))}
                          />
                          <input
                            className={`term-pr-inp ${tpBad ? 'bad' : ''}`}
                            placeholder={String(t('positions.clearHint'))}
                            aria-label={String(t('charts.ticket.tp'))}
                            value={form.tp}
                            inputMode="decimal"
                            onChange={(e) => setForm((f) => ({ ...f, tp: e.target.value.replace(/[^0-9.]/g, '') }))}
                          />
                          <button
                            type="button"
                            className="term-pr-btn"
                            disabled={busy || slBad || tpBad}
                            onClick={() => (wouldClear
                              ? setPending({ kind: 'clearSlTp', position: p, sl: modSl, tp: modTp })
                              : modifyPosition(p, modSl, modTp))}
                          >
                            {t('charts.dock.modify')}
                          </button>
                        </div>
                        {(slBad || tpBad) && <span className="term-pr-warn">{t('charts.dock.slTpWrong')}</span>}
                      </div>
                    </div>
                  )}
                </Fragment>
              )
            })}
            </>
          )
        ) : pendingOrders.length === 0 && inFlight.length === 0 ? (
          <div className="term-dk-empty">
            <b>{t('charts.dock.noOrders')}</b>
            <span>{t('charts.dock.noOrdersHint')}</span>
          </div>
        ) : (
          <>
            {/* 券商那边真实挂着的挂单：有触发价、有止损止盈，撤单会真的发指令过去。
                Real orders resting at the broker: they carry a trigger price and
                SL/TP, and cancelling one sends a command to the broker. */}
            {pendingOrders.map((o, i) => {
              const isBuy = o.side === 'BUY'
              const d = digitsFor(o.symbol)
              const qBusy = busyId === `q-${o.ticket}`
              const qOpen = expandedQ === o.ticket
              return (
                <Fragment key={`q-${o.login ?? ''}-${o.ticket}`}>
                <div className={`term-pr pend q${rowReveal ? ' is-in' : ''} ${qOpen ? 'open' : ''}`} style={rowReveal ? { animationDelay: `${Math.min(i, 5) * 30}ms` } : undefined}>
                  <div className="term-pr-id">
                    {symId(o.symbol)}
                    <span className={`term-tag ${isBuy ? 'buy' : 'sell'}`}>
                      {t(`order.pending.type.${o.type}`)} {o.volume.toFixed(2)}
                    </span>
                  </div>
                  <Cell k={String(t('charts.dock.triggerPrice'))} v={fmt(o.price, d)} area="c-en" />
                  <Cell k={String(t('charts.ticket.sl'))} v={o.stopLoss ? fmt(o.stopLoss, d) : EMPTY} area="c-sl" />
                  <Cell k={String(t('charts.ticket.tp'))} v={o.takeProfit ? fmt(o.takeProfit, d) : EMPTY} area="c-tp" />
                  <div className="term-pa">
                    <button type="button" className={`warn${armCls(`q:${o.ticket}`)}`} disabled={qBusy} onClick={() => ask({ kind: 'cancelPending', order: o }, `q:${o.ticket}`)}>
                      {armed === `q:${o.ticket}` ? t('charts.dock.armCancel') : t('charts.dock.cancel')}
                    </button>
                    <button type="button" className={qOpen ? 'on' : ''} aria-expanded={qOpen} disabled={qBusy} onClick={() => setExpandedQ(qOpen ? null : o.ticket)}>
                      {t('charts.dock.manage')}
                    </button>
                  </div>
                </div>
                {qOpen && (
                  // key 带上现值：快照把价位改了（拖线改单、别的设备）就用新值重开表单。
                  // Keyed by the current levels so a changed snapshot reopens the form fresh.
                  <PendingEditor
                    key={`${o.price}:${o.stopLoss ?? ''}:${o.takeProfit ?? ''}`}
                    order={o}
                    digits={d}
                    busy={qBusy}
                    onSubmit={(edit) => void modifyPendingOrder(o, edit)}
                  />
                )}
                </Fragment>
              )
            })}
            {/* 平台指令在路上（还没到券商）。与上面那组分开，因为「撤」的含义不同：
                这里只是让它不再下发，仓位/挂单本来就还不存在。
                Commands still in flight to the broker. Kept apart because "cancel"
                means something else here: it only stops the dispatch, and nothing
                exists at the broker yet either way. */}
            {inFlight.map((o, i) => {
              const isBuy = o.side === 'BUY'
              return (
                <div key={o.id} className={`term-pr pend${rowReveal ? ' is-in' : ''}`} style={rowReveal ? { animationDelay: `${Math.min(pendingOrders.length + i, 5) * 30}ms` } : undefined}>
                  <div className="term-pr-id">
                    {symId(o.symbol)}
                    <span className={`term-tag ${isBuy ? 'buy' : 'sell'}`}>{isBuy ? t('charts.dock.buy') : t('charts.dock.sell')} {o.volume.toFixed(2)}</span>
                  </div>
                  <div className="c-st"><span className="term-tag pending">{t('charts.dock.pending')}</span></div>
                  <div className="term-pa">
                    <button type="button" className={`warn${armCls(`o:${o.id}`)}`} disabled={busyId === `o-${o.id}`} onClick={() => ask({ kind: 'cancel', order: o }, `o:${o.id}`)}>
                      {armed === `o:${o.id}` ? t('charts.dock.armCancel') : t('charts.dock.cancel')}
                    </button>
                  </div>
                </div>
              )
            })}
          </>
        )}
      </div>

      {pending && (() => {
        const sideOf = (side: string) => String(side === 'BUY' ? t('charts.dock.buy') : t('charts.dock.sell'))
        // 五种危险动作共用一个确认框；撤单两种用 orders.cancelConfirm.*（与交易页撤单框同一组键），
        // 其余由既有键拼出。（原来是一条四层嵌套三元，加到五种就读不动了，改成提前返回。）
        // One dialog for all five dangerous actions; the two cancels use orders.cancelConfirm.*
        // (shared with the Trade page's cancel dialog), the rest are worded from existing keys.
        const view = ((): { title: string; message: string; label: string; busyId: string; keep?: string } => {
          if (pending.kind === 'closeAll') {
            return {
              title: String(t('orders.closeAll.title')),
              message: String(t('orders.closeAll.msg', {
                account: accountLabel || mt5Login || '',
                count: positions.length,
                pnl: `${pnlSum >= 0 ? '+' : ''}${pnlSum.toFixed(2)}`,
              })),
              label: String(t('orders.closeAll.confirm')),
              busyId: CLOSE_ALL_ID,
            }
          }
          if (pending.kind === 'close') {
            return {
              title: String(t('charts.dock.confirmCloseTitle')),
              message: String(t('charts.dock.confirmCloseMsg', {
                symbol: displaySymbol(pending.position.symbol),
                side: sideOf(pending.position.side),
                volume: pending.position.volume,
              })),
              label: String(t('charts.dock.close')),
              busyId: `p-${pending.position.ticket}`,
            }
          }
          if (pending.kind === 'partial') {
            return {
              title: String(t('charts.dock.closeLots', { lots: pending.volume })),
              message: String(t('charts.dock.confirmCloseMsg', {
                symbol: displaySymbol(pending.position.symbol),
                side: sideOf(pending.position.side),
                volume: pending.volume,
              })),
              label: String(t('charts.dock.close')),
              busyId: `p-${pending.position.ticket}`,
            }
          }
          if (pending.kind === 'cancelPending') {
            return {
              title: String(t('charts.dock.cancelPendingTitle')),
              message: String(t('charts.dock.cancelPendingMsg', {
                symbol: displaySymbol(pending.order.symbol),
                type: String(t(`order.pending.type.${pending.order.type}`)),
                volume: pending.order.volume,
                price: fmt(pending.order.price, digitsFor(pending.order.symbol)),
              })),
              label: String(t('orders.cancelConfirm.confirm')),
              busyId: `q-${pending.order.ticket}`,
              keep: String(t('orders.cancelConfirm.keep')),
            }
          }
          if (pending.kind === 'cancel') {
            // 与交易页撤单框同一套文案（问题式标题 + 「撤单」+「保留」），理由见 OrdersPage 那处注释。
            // Same wording as the Orders page cancel dialog; see the comment there.
            return {
              title: String(t('orders.cancelConfirm.title')),
              message: `${displaySymbol(pending.order.symbol)} · ${sideOf(pending.order.side)} ${pending.order.volume}`,
              label: String(t('orders.cancelConfirm.confirm')),
              busyId: `o-${pending.order.id}`,
              keep: String(t('orders.cancelConfirm.keep')),
            }
          }
          return {
            title: String(t('charts.posmark.confirmModifyTitle')),
            // 每条被清掉的腿写一行「从 X 改至 —」，用的是拖动改单那条同样的
            // 模板，所以「清除」这件事是看得见的，而不是藏在留空语义里。
            // One line per cleared leg reusing the drag-modify template, so
            // the removal is visible rather than implied by an empty field.
            message: (['sl', 'tp'] as const)
              .filter((leg) => {
                const cur = leg === 'sl' ? pending.position.stopLoss : pending.position.takeProfit
                const next = leg === 'sl' ? pending.sl : pending.tp
                return !!cur && cur > 0 && next === 0
              })
              .map((leg) => String(t('charts.posmark.confirmModifyMsg', {
                symbol: displaySymbol(pending.position.symbol),
                side: sideOf(pending.position.side),
                ticket: String(pending.position.ticket ?? ''),
                kind: String(leg === 'sl' ? t('charts.ticket.sl') : t('charts.ticket.tp')),
                from: String((leg === 'sl' ? pending.position.stopLoss : pending.position.takeProfit) ?? EMPTY),
                to: EMPTY,
              })))
              .join(' · '),
            label: String(t('charts.dock.modify')),
            busyId: `p-${pending.position.ticket}`,
          }
        })()
        return (
          <ConfirmModal
            title={view.title}
            message={view.message}
            confirmLabel={view.label}
            cancelLabel={view.keep}
            danger
            busy={busyId === view.busyId}
            onConfirm={() => {
              const act = pending
              setPending(null)
              runAct(act)
            }}
            onCancel={() => setPending(null)}
          />
        )
      })()}
    </div>
  )
}

// memo：图表页每 2 秒随 K 线轮询重渲染一次，停靠区的输入没变就跳过（持仓每拍变化照常更新）。
// memo: the charts page re-renders with every 2s candle poll; skip when the dock's
// inputs are unchanged (position ticks still update it as usual).
export default memo(PositionsDock)
