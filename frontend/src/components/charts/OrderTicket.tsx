// 交易终端：下单票（右栏 / 手机抽屉）/ Trading terminal: order ticket.
//
// 手数、止损止盈、账户、风险预览都在这一张票里，点「买 / 卖」即提交。表单逻辑是
// order/useOrderForm（与两个滑动弹窗同一份，校验规则不会分叉），本组件只管布局与
// 就地回执；下单 / 回执走父级传入的 onPlace。票头（标题 + 品种）由调用方渲染：
// 桌面是右栏的栏目标题，手机是抽屉的把手行。
// 账户列表用纯在线过滤而不是弹窗那套"保留掉线账号"：面板常驻，掉线的账号留在
// 列表里会误导。
// Volume, SL/TP, account and the risk preview live on one ticket; the CTA
// submits. Form logic is order/useOrderForm (shared with both slide modals);
// this component owns layout and the inline receipt only. The head (title +
// symbol) is rendered by the caller: the pane head on desktop, the sheet
// handle row on mobile. Accounts are a plain online filter here.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Select from '../Select'
import type { MT5Account, Order, OrderEntryType } from '../../api/types'
import { useGlobalQuote } from '../../store/live'
import { displaySymbol, localizeApiError, lotDecimals } from '../../api/utils'
import MsPick, { MsChip } from '../ms2/MsPick'
import { msGet, msLastFor, msRemember, msTagOrder, useManualStrategies } from '../../utils/manualStrategies'
import { quickLots, QUICK_RISK_PCTS, formatMoney } from '../order/orderMath'
import { useOrderForm, type Side, type DraftFill } from '../order/useOrderForm'
import { setTicketSizing } from '../order/ticketSizing'
import { useMarketClosedText, useMarketStatus } from '../order/useMarketStatus'
import { announce } from '../../utils/announce'
import { EMPTY } from '../../utils/format'
import { fmtCash, fmtPx, fmtSigned } from './v2/fmt'
import SlideToConfirm from '../order/SlideToConfirm'
import { useDownNotice } from '../order/useDownNotice'
import TicketAccount from './TicketAccount'

interface Props {
  symbol: string
  accounts: MT5Account[]
  // 图表最新收盘价：连报价都没有时的最后兜底 / chart's latest close, last-resort fallback
  refPrice: number
  digits: number
  // orderType/price 是挂单用的：市价单传 'MARKET' + null，行为与这两个参数
  // 出现之前完全一致。/ The last two are for pending orders; 'MARKET' + null
  // reproduces the exact behaviour from before they existed.
  onPlace: (
    side: Side,
    volume: number,
    mt5Login: string | null,
    stopLoss: number | null,
    takeProfit: number | null,
    clientOrderId: string,
    orderType: OrderEntryType,
    price: number | null,
  ) => Promise<Order | void>
  // 受控的选中账户 login（由父级 ChartsPage 持有，用于联动账户摘要/持仓/挂单）。
  // Controlled selected-account login (owned by ChartsPage to sync the summary/positions/orders).
  selectedLogin?: string
  onSelectLogin?: (login: string) => void
  // 手机端从交易条的哪一侧点进来 / which side of the mobile trade bar opened this
  initialSide?: Side
  // WebSocket 断线：由 ChartsPage 从 useLive 读出传入（本组件是 memo，不自己订阅整个 live 上下文）。
  // WebSocket lost: read from useLive by ChartsPage (this memo'd component doesn't subscribe to the whole live context).
  quotesDown?: boolean
  className?: string
  // 2.0 经典图表的排法（专业版不传，照旧）/ the 2.0 classic layout (pro leaves it off)
  v2?: boolean
  // 2.0 下单弹窗里：多一行下单账户 / inside the 2.0 order popup: adds the account row
  popup?: boolean
  // 弹窗里用滑动确认（默认跟 popup 走）。中等宽度（1024–1239）的桌面用鼠标时是一颗按钮，照样稿 @media (pointer: coarse)
  // Swipe to confirm in the popup (defaults to popup). Mid-width desktops with a mouse get one press, as the sample does
  slide?: boolean
  // 图上多空仓位工具点「下单」带过来的方向 / 入场 / 止损 / 止盈；nonce 变了才应用一次，应用完调 onPrefillUsed。
  // Side / entry / SL / TP from a long/short drawing's order button; applied once per nonce, then onPrefillUsed.
  prefill?: (DraftFill & { nonce: number }) | null
  onPrefillUsed?: () => void
}

// 等回执期间按钮上跑的秒数，单独成一个叶子组件：每 100ms 只重渲染这一个 <span>。
// 以前计时器（useElapsedMs）挂在整张下单票上，等回执的那一两秒里表单计算、风险预览、
// 账户下拉每秒重渲染十次。一个在走的数字比静止的"提交中…"更能说明程序没卡住，
// 而且事后回执里的耗时就是它。写法同 SymbolHeader 的 Clock。
// The seconds ticking on the CTA while waiting for the fill, as its own leaf: every
// 100ms only this <span> re-renders. The timer (useElapsedMs) used to live on the whole
// ticket, re-rendering the form maths, risk preview and account picker ten times a
// second while waiting. A moving number reads as "working", not "stuck". Same shape as
// SymbolHeader's Clock.
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 100)
    return () => window.clearInterval(id)
  }, [])
  return <span className="px">{(Math.max(0, now - since) / 1000).toFixed(1)}s</span>
}

type Receipt = { kind: 'ok' | 'error' | 'info'; msg: string; detail?: string }

// 价格末两位加粗：交易员盯的是点位，不是大手。/ Bold the last two digits: the pips.
function PipPrice({ v, digits }: { v: number | null; digits: number }) {
  if (v == null) return <span className="px">{EMPTY}</span>
  const s = v.toFixed(digits)
  if (digits < 2) return <span className="px">{s}</span>
  return <span className="px">{s.slice(0, -2)}<b>{s.slice(-2)}</b></span>
}

function OrderTicket({
  symbol, accounts, refPrice, digits, onPlace, selectedLogin, onSelectLogin, initialSide = 'BUY', quotesDown = false, className = '',
  prefill = null, onPrefillUsed, v2 = false, popup = false, slide = popup,
}: Props) {
  const { t } = useTranslation()
  // 按交易商账户区分的报价（下单参考价用选中账户的）由 useOrderForm 按选中账户、按品种
  // 自己订阅——图表页不在顶层读报价，见 ChartsPage「高频数据下放」。
  // Per-account quotes (the entry price uses the selected account's) are subscribed inside
  // useOrderForm, for the selected account and symbol only; the charts page doesn't read
  // quotes at its top level.
  // 全站统一报价（EA 推送）：选中账户没有该品种报价时的兜底 bid/ask。只按 symbol 订阅那一条
  // （useGlobalQuote），其它品种跳价不会牵动这张票。
  // Site-wide quote (EA-pushed): fallback bid/ask when the account has none. Only this
  // symbol's quote is subscribed (useGlobalQuote), so other symbols' ticks don't touch the ticket.
  const globalQuote = useGlobalQuote(symbol)
  const downNotice = useDownNotice(quotesDown)
  const onlineAccounts = useMemo(() => accounts.filter((a) => a.online), [accounts])
  const [side, setSide] = useState<Side>(initialSide)
  const form = useOrderForm({
    symbol, side,
    accounts: onlineAccounts,
    fallbackQuote: globalQuote,
    refPrice,
    login: selectedLogin,
    onLoginChange: onSelectLogin,
  })
  const { isBuy, selected } = form

  // 把这张票的仓位（手数或风险 %）告诉图上的多空仓位工具 / tell the chart's long/short tool this ticket's sizing
  useEffect(() => {
    if (form.sizeMode === 'risk') {
      const pct = parseFloat(form.riskPct)
      setTicketSizing({ mode: 'risk', pct: pct > 0 ? pct : 0, equity: selected?.equity ?? null, lots: form.parsedVolume })
    } else if (form.parsedVolume != null) {
      setTicketSizing({ mode: 'lots', lots: form.parsedVolume })
    }
  }, [form.sizeMode, form.riskPct, form.parsedVolume, selected?.equity])

  // 图上画线点「下单」：换方向、填止损止盈，入场价按离现价远近自动选市价 / 挂单
  // A drawing's order button: switch side, fill SL / TP, pick market vs pending from the entry
  const appliedNonce = useRef<number | null>(null)
  // 画出来之前就填好，不先闪一帧旧方向 / before paint, so the old side never flashes
  useLayoutEffect(() => {
    if (!prefill || appliedNonce.current === prefill.nonce) return
    appliedNonce.current = prefill.nonce
    setSide(prefill.side)
    form.applyDraft(prefill)
    onPrefillUsed?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per nonce
  }, [prefill?.nonce])
  const [submitting, setSubmitting] = useState(false)
  // 本次提交发出的时刻；等回执期间按钮上跑秒 / when this submit went out; the CTA ticks while waiting
  const [sentAt, setSentAt] = useState<number | null>(null)
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  // 就地回执的自动清除定时器，一个 ref 持有。每次换回执先清掉上一次的：以前三个裸
  // setTimeout 从不清，连下两单时第一单的 4 秒定时器会把第二单刚出现的回执提前抹掉；
  // 抽屉切走、票卸载后它们也还在跑。回执同时写进 live region（图表页这条路径不弹 toast）。
  // The inline receipt's auto-clear timer, held in a ref and cleared before every new
  // receipt: three bare setTimeouts used to let order one's 4s timer wipe order two's fresh
  // receipt, and kept running after the sheet unmounted the ticket. The receipt is also
  // announced (this path no longer toasts).
  const receiptTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(receiptTimer.current), [])
  const showReceipt = (r: Receipt | null, ms?: number) => {
    window.clearTimeout(receiptTimer.current)
    receiptTimer.current = undefined
    setReceipt(r)
    if (!r) return
    announce(r.detail ? `${r.msg} ${r.detail}` : r.msg, r.kind === 'error' ? 'assertive' : 'polite')
    if (ms != null) receiptTimer.current = window.setTimeout(() => setReceipt(null), ms)
  }

  // 风险模式算不出合法手数时不能提交（见 OrderSheet 同名判断）
  // Block submit when risk sizing can't produce a legal lot (same rule as OrderSheet)
  // 休市（MT5 交易时段外）：按钮禁用并在票上说明几点开盘；后端同样会拒（409）。
  // Closed market (outside MT5 sessions): CTA disabled with the reopen time on the
  // ticket; the backend refuses too (409).
  const market = useMarketStatus(symbol)
  const marketClosedText = useMarketClosedText(market)
  const canSubmit = form.hasAccounts && !form.slTpInvalid && form.priceError == null && !submitting
    && !form.riskBelowMinLot && !market.closed && !form.symbolBlocked
  const ccy = selected?.accountCurrency ?? ''

  // 手动策略（2026-12-21）：这一笔算哪个手动策略。默认是这个品种上次选的；选了就记住。
  // Manual strategy for this order: defaults to the last one used on this symbol, remembered on pick.
  const msOff = useManualStrategies().off
  const [msPick, setMsPick] = useState<{ sym: string; id: string } | null>(null)
  const msPicked = msPick && msPick.sym === symbol ? msGet(msPick.id) : null
  const msCur = msPick && msPick.sym === symbol ? (msPicked && !msPicked.archived ? msPicked : null) : msGet(msLastFor(symbol))

  const submit = async () => {
    const vol = form.parsedVolume
    if (vol == null) {
      showReceipt({ kind: 'error', msg: String(t('charts.ticket.invalidVolume')) })
      return
    }
    const startedAt = Date.now()
    setSubmitting(true)
    setSentAt(startedAt)
    showReceipt(null)
    try {
      // 幂等号：请求抛错（网络错误、超时，结果不明）时走 catch，不换号，再点一次复用同一个号，
      // "已收单但没收到回执"不会变成两笔。拿到结果后，只有 FAILED（结果未知，可能已执行）不换号；
      // 成功和 REJECTED（确定没执行）都换号。REJECTED 不换的话，后端按幂等号把那条 REJECTED
      // 原样退回，重试永远发不出去。
      // Idempotency key: a thrown request (network error, timeout) lands in catch and keeps the
      // key, so a "received but no receipt" retry can't double-place. With a result in hand,
      // only FAILED (unknown, may have executed) keeps it; successes and REJECTED (certainly not
      // executed) rotate. Keeping it on REJECTED made the backend hand back the same REJECTED row.
      const coid = form.orderId
      const placed = await onPlace(
        side, vol, form.login || null, form.slNum, form.tpNum, coid,
        form.entryType, form.entryType === 'MARKET' ? null : form.priceNum,
      )
      if (!placed || placed.status !== 'FAILED') form.rotateOrderId()
      // 下成了（或已受理）才贴手动策略；按 clientOrderId 记，单号回来后后端补上。贴不上不影响下单，事后在交易页能补。
      // Tag only a placed / accepted order, by clientOrderId; a failed tag never blocks the order and can be fixed later.
      const tagged = msCur && !(placed && (placed.status === 'REJECTED' || placed.status === 'FAILED')) ? msCur : null
      if (tagged) void msTagOrder(coid, tagged.id).catch(() => {})
      const secs = `${((Date.now() - startedAt) / 1000).toFixed(1)}s${tagged ? ` · ${tagged.name}` : ''}`
      // 回执按状态分三种：网关账号当场成交给成交价和耗时；桥接账号后端只是收单，
      // 说"已受理"而不是"已成交"；被拒直接给原因。以前三种情况都是同一句"已提交"。
      // Three receipts by status: a gateway fill shows price and elapsed; a bridge
      // account is merely accepted (not filled); a rejection shows its reason.
      if (placed && placed.status === 'PLACED') {
        // 「已挂出」不是「已成交」：挂单要等触发才有仓位，说成交会让用户以为
        // 仓位已经建立。/ "Placed" is not "filled": there is no position until it
        // triggers, and saying otherwise makes the user manage one that isn't there.
        const px = placed.price != null ? placed.price.toFixed(digits) : EMPTY
        showReceipt({ kind: 'ok', msg: String(t('charts.ticket.pendingPlaced', { price: px })), detail: secs }, 4000)
      } else if (placed && placed.status === 'FILLED') {
        const px = placed.filledPrice != null ? placed.filledPrice.toFixed(digits) : EMPTY
        showReceipt({ kind: 'ok', msg: String(t('charts.ticket.filledAt', { price: px })), detail: secs }, 4000)
      } else if (placed && (placed.status === 'REJECTED' || placed.status === 'FAILED')) {
        showReceipt({ kind: 'error', msg: placed.message ? localizeApiError(placed.message) : String(t('charts.ticket.placeFailed')) })
      } else {
        // 直连账户不经桥接，别让用户去等一个不存在的桥接程序（体验报告 M5）。
        // A direct-linked account has no bridge to wait for (QA report M5).
        showReceipt({ kind: 'info', msg: String(t(form.selected?.source === 'gateway' ? 'charts.ticket.acceptedGateway' : 'charts.ticket.accepted')) }, 6000)
      }
    } catch (e) {
      showReceipt({ kind: 'error', msg: e instanceof Error ? localizeApiError(e.message) : String(t('charts.ticket.placeFailed')) })
    } finally {
      setSubmitting(false)
      setSentAt(null)
    }
  }

  const money = (v: number | null | undefined) => formatMoney(v, EMPTY)
  const rr = form.riskPreview
  // 点差与止损/止盈距离都按最小价位（point）计，与报价条同一单位。
  // Spread and SL/TP distances in points, the same unit as the quote strip.
  const pt = Math.pow(10, digits)
  const spread = form.bid != null && form.ask != null && form.ask >= form.bid ? Math.round((form.ask - form.bid) * pt) : null
  const entry = form.entryRef
  const slPts = entry != null && form.slNum != null && !form.slInvalid ? Math.round(Math.abs(entry - form.slNum) * pt) : null
  const tpPts = entry != null && form.tpNum != null && !form.tpInvalid ? Math.round(Math.abs(form.tpNum - entry) * pt) : null
  const rMult = slPts && tpPts ? tpPts / slPts : null
  const sideLabel = isBuy ? t('charts.ticket.buy') : t('charts.ticket.sell')
  // 触发价离现价多远（点）。挂单最常见的失误是挂得太近被立刻触发，或太远
  // 一整天都不动——这个数字是用户唯一能一眼判断的依据。
  // How far the trigger sits from the market, in points: the one number that tells
  // the user at a glance whether it will fire immediately or sit there all day.
  const marketRef = isBuy ? form.ask : form.bid
  const gapPts = form.entryType !== 'MARKET' && marketRef != null && form.priceNum != null
    && !Number.isNaN(form.priceNum) && form.priceError == null
    ? Math.round(Math.abs(form.priceNum - marketRef) * pt)
    : null
  const pendingLabel = form.pendingType ? String(t(`order.pending.type.${form.pendingType}` as const)) : ''
  // 手数按该品种的步长位数显示：原油步长 0.1，写死两位会显示成 "0.10"。
  // Lot digits follow the symbol's step: WTI steps by 0.1, so a hard-coded 2
  // decimals renders "0.10".
  const lotD = lotDecimals(symbol)

  if (v2) {
    // ── 2.0（样稿 行情图表.html 的 .tkf）：卖出 | 点差 | 买入 · 入场方式 · 按手数 / 按风险 + 步进器 ·
    // 常用手数 · 止损 / 止盈（步进器，下面一行写打到时盈亏和距入场点数）· 盈亏比 / 最多亏 / 保证金 ·
    // 紫色下单键 · 一行说明。逻辑和旧票完全一样（同一个 useOrderForm），只换了排法。
    // 2.0 layout (the sample's .tkf); same useOrderForm logic, only the arrangement changed.
    const tt = (k: string, o?: Record<string, unknown>) => String(t(k, o))
    const eq = selected?.equity ?? null
    const step = Math.pow(10, -digits) * 10
    const bump = (cur: string, dir: 1 | -1, set: (v: string) => void) => {
      const n = parseFloat(cur)
      const base = Number.isFinite(n) && n > 0 ? n : (entry ?? marketRef)
      if (base == null) return
      set(Math.max(0, base + dir * step).toFixed(digits))
    }
    const lots = form.parsedVolume ?? 0
    const goText = form.entryType === 'MARKET'
      ? tt('chv2.tk.go', { side: sideLabel, lots: lots.toFixed(lotD) })
      : tt('chv2.tk.goPending', { type: pendingLabel, lots: lots.toFixed(lotD) })
    const lv = (f: 'sl' | 'tp') => {
      const isSl = f === 'sl'
      const val = isSl ? form.sl : form.tp
      const num = isSl ? form.slNum : form.tpNum
      const bad = isSl ? form.slInvalid : form.tpInvalid
      const pts = isSl ? slPts : tpPts
      const set = isSl ? form.setSl : form.setTp
      const amt = isSl ? (rr?.riskUsd != null ? -rr.riskUsd : null) : (rr?.rewardUsd ?? null)
      const name = tt(isSl ? 'charts.ticket.sl' : 'charts.ticket.tp')
      const id = `tk-${f}-${popup ? 'p' : 'd'}`
      return (
        <div className="dsh-ot-lv">
          <span className="dsh-ot-l dsh-ot-lvh">
            <label htmlFor={id}>{name}</label>
            {num != null && <button type="button" className="dsh-ot-clr" onClick={() => set('')} aria-label={tt('chv2.tk.clearX', { name })}>{tt('chv2.tk.clear')}</button>}
          </span>
          <div className={`dsh-ot-stp dsh-ot-full${bad ? ' bad' : ''}`}>
              <button type="button" aria-label={tt('chv2.tk.dec', { name })} onClick={() => bump(val, -1, set)}>−</button>
              <input id={id} className="num" value={val} inputMode="decimal" placeholder={tt('chv2.tk.none')} autoComplete="off" spellCheck={false} onChange={(e) => set(e.target.value.replace(/[^0-9.]/g, ''))} />
              <button type="button" aria-label={tt('chv2.tk.inc', { name })} onClick={() => bump(val, 1, set)}>+</button>
          </div>
          <p className={`dsh-ot-sub${num == null && isSl ? ' is-warn' : ''}`}>
            {num == null ? tt(isSl ? 'chv2.tk.noSl' : 'chv2.tk.noTp') : bad ? null : (
              <>
                {tt(isSl ? 'chv2.tk.hitSl' : 'chv2.tk.hitTp')}
                {amt != null && <b className={`num ${amt >= 0 ? 'dsh-is-up' : 'dsh-is-down'}`}>{fmtCash(amt, ccy, true)}</b>}
                {pts != null && <span className="num">{tt('chv2.tk.away', { n: pts.toLocaleString('en-US') })}</span>}
              </>
            )}
          </p>
        </div>
      )
    }
    return (
      <div className={`dsh-ot no-sb ${quotesDown ? 'quotes-down' : ''} ${className}`}>
        {/* 三段壳平时不存在（display: contents）；专业版手机横屏时分成左右两栏、确认条常驻（v2-pro.css .pt-land 那段）
            Three wrappers that normally dissolve (display: contents); the pro phone in landscape lays them out as two
            columns with the confirm always in view (the .pt-land block in v2-pro.css) */}
        <div className="dsh-ot-c">
        {downNotice && <p className="dsh-ot-warn" role="status">{t('connStatus.reconnecting')}</p>}
        {/* 下单账户：弹窗里点账户条直接换（TicketAccount）；右栏下面另有账户条，多账户时用下拉
            The order account: in the popup the account row itself switches; the side column keeps the dropdown */}
        {popup && selected && <TicketAccount account={selected} accounts={onlineAccounts} onPick={form.chooseLogin} locked={submitting} />}
        {!popup && onlineAccounts.length > 1 && (
          <Select
            className="term-acct-select dsh-ot-accsel"
            value={form.login}
            onChange={form.chooseLogin}
            options={onlineAccounts.map((a) => ({ value: a.login, label: `${a.login}${a.accountName ? ` · ${a.accountName}` : ''}` }))}
          />
        )}
        <div className="dsh-ot-side" role="group" aria-label={tt('chv2.tk.dir')}>
          <button type="button" className="dsh-ts dsh-ts-sell" aria-pressed={!isBuy} onClick={() => setSide('SELL')}>
            <small>{t('charts.ticket.sell')}</small><b className="num">{fmtPx(form.bid, digits)}</b>
          </button>
          <span className="dsh-ts-spr"><b className="num">{spread ?? EMPTY}</b><small>{t('charts.ticket.spreadUnit')}</small></span>
          <button type="button" className="dsh-ts dsh-ts-buy" aria-pressed={isBuy} onClick={() => setSide('BUY')}>
            <small>{t('charts.ticket.buy')}</small><b className="num">{fmtPx(form.ask, digits)}</b>
          </button>
        </div>

        <div className="dsh-ot-row">
          <span className="dsh-ot-l">{t('charts.ticket.entryMode')}</span>
          <div className="dsh-sgm dsh-sm" role="group" aria-label={tt('charts.ticket.entryMode')}>
            {(['MARKET', 'LIMIT', 'STOP'] as OrderEntryType[]).map((m) => (
              <button key={m} type="button" aria-pressed={form.entryType === m} onClick={() => form.setEntryType(m)}>{t(`charts.ticket.entry.${m}`)}</button>
            ))}
          </div>
        </div>
        {form.entryType !== 'MARKET' && (
          <>
            <div className="dsh-ot-row">
              <label className="dsh-ot-l" htmlFor={`tk-trig-${popup ? 'p' : 'd'}`}>{t('charts.ticket.triggerPrice')}</label>
              <div className={`dsh-ot-stp${form.priceError ? ' bad' : ''}`}>
                <button type="button" aria-label={tt('chv2.tk.dec', { name: tt('charts.ticket.triggerPrice') })} onClick={() => bump(form.price, -1, form.setPrice)}>−</button>
                <input id={`tk-trig-${popup ? 'p' : 'd'}`} className="num" value={form.price} inputMode="decimal" placeholder={EMPTY} autoComplete="off" onChange={(e) => form.setPrice(e.target.value.replace(/[^0-9.]/g, ''))} />
                <button type="button" aria-label={tt('chv2.tk.inc', { name: tt('charts.ticket.triggerPrice') })} onClick={() => bump(form.price, 1, form.setPrice)}>+</button>
              </div>
            </div>
            <p className="dsh-ot-sub">
              {pendingLabel}
              {gapPts != null && form.priceNum != null && marketRef != null && ` · ${tt('chv2.tk.trigAway', { d: fmtSigned(form.priceNum - marketRef, digits), n: gapPts.toLocaleString('en-US') })}`}
            </p>
          </>
        )}
        {form.priceError && <p className="dsh-ot-warn">{t(form.priceError, { price: marketRef != null ? marketRef.toFixed(digits) : EMPTY })}</p>}

        {/* 排序照 v1：「手数」标题和计算方式一行，加减器单独一行，下面是快捷手数 / 风险档。
            Ordered as v1: the volume label and size mode on one row, the stepper on its own row, the presets below. */}
        <div className="dsh-ot-row">
          <span className="dsh-ot-l">{t('charts.ticket.volume')}</span>
          <div className="dsh-sgm dsh-sm" role="group" aria-label={tt('chv2.tk.sizeBy')}>
            <button type="button" aria-pressed={form.sizeMode === 'quick'} onClick={() => form.setSizeMode('quick')}>{t('chv2.tk.byLots')}</button>
            <button type="button" aria-pressed={form.sizeMode === 'risk'} onClick={() => form.setSizeMode('risk')}>{t('chv2.tk.byRisk')}</button>
          </div>
        </div>
        <div className="dsh-ot-vol">
          {form.sizeMode === 'quick' ? (
            <div className="dsh-ot-stp dsh-ot-full dsh-ot-lots">
              <button type="button" aria-label={tt('order.volumeDec')} onClick={() => form.stepLot(-1)}>−</button>
              <input className="num" value={form.volume} inputMode="decimal" aria-label={tt('charts.ticket.volume')} onChange={(e) => form.typeVolume(e.target.value)} onBlur={form.blurVolume} />
              <button type="button" aria-label={tt('order.volumeInc')} onClick={() => form.stepLot(1)}>+</button>
            </div>
          ) : (
            <p className="dsh-ot-rl"><b className="num">{lots.toFixed(lotD)}</b>{t('chv2.tk.lotsUnit')}</p>
          )}
        </div>
        {form.sizeMode === 'quick' ? (
          <div className="dsh-ot-chips" role="group" aria-label={tt('chv2.tk.quickLots')}>
            {quickLots(symbol).map((q) => (
              <button key={q} type="button" className="dsh-ot-chip num" aria-pressed={form.parsedVolume != null && Math.abs(form.parsedVolume - q) < 1e-9} onClick={() => form.setVolume(q.toFixed(lotD))}>{q.toFixed(lotD)}</button>
            ))}
          </div>
        ) : (
          <>
            <div className="dsh-ot-chips" role="group" aria-label={tt('chv2.tk.riskChips')}>
              {QUICK_RISK_PCTS.map((p) => (
                <button key={p} type="button" className="dsh-ot-chip num" aria-pressed={form.riskPct === String(p)} onClick={() => form.setRiskPct(String(p))}>{p}%</button>
              ))}
            </div>
            <p className="dsh-ot-sub">
              {form.riskNeedsSl ? t('chv2.tk.riskNeedsSl')
                : tt('chv2.tk.riskSub', { pct: form.riskPct, amt: eq != null ? fmtCash(eq * (parseFloat(form.riskPct) || 0) / 100, ccy) : EMPTY })}
            </p>
          </>
        )}
        {form.riskUnsupported && <p className="dsh-ot-warn">{t('order.riskUnsupportedPair')}</p>}
        {form.riskBelowMinLot && <p className="dsh-ot-warn">{t('order.riskBelowMinLot')}</p>}
        </div>

        <div className="dsh-ot-c">
        <div className="dsh-ot-two">
          {lv('sl')}
          {lv('tp')}
        </div>
        {form.slTpInvalid && <p className="dsh-ot-warn">{t('charts.ticket.slTpWrong')}</p>}

        {!msOff && <div className="dsh-ot-row dsh-ot-ms">
          <span className="dsh-ot-l">{t('ms2.tkLabel')}</span>
          <MsPick
            value={msCur?.id ?? ''}
            onChange={(v) => { setMsPick({ sym: symbol, id: v }); msRemember(symbol, v) }}
            symbol={displaySymbol(symbol)}
            className="dsh-ms-btn"
            label={msCur ? t('ms2.tkAria', { name: msCur.name }) : t('ms2.pickTitle')}
          >
            <MsChip s={msCur} empty={t('ms2.noTag')} />
            <svg className="dsh-ms-btn-dn" viewBox="0 0 24 24" aria-hidden="true"><path d="m6.5 9.5 5.5 5.5 5.5-5.5" /></svg>
          </MsPick>
        </div>}

        {/* 账本照 v1：风险金额、潜在盈利、所需保证金，盈亏比收尾。风险金额后面带上占净值的比例（2.0 的「最多亏」）。
            The ledger as v1: risk, potential profit, margin, then R:R; the risk carries its share of equity (2.0's max loss). */}
        <dl className="dsh-ot-sum">
          <div><dt>{t('charts.ticket.riskAmount')}</dt><dd className="num">{form.slNum == null ? t('chv2.tk.noLimit') : rr?.riskUsd != null ? <><span className="dsh-is-down">{fmtCash(-rr.riskUsd, ccy, true)}</span>{eq ? <small>{(rr.riskUsd / eq * 100).toFixed(2)}%</small> : null}</> : EMPTY}</dd></div>
          <div><dt>{t('charts.ticket.potentialProfit')}</dt><dd className="num">{rr?.rewardUsd != null ? <span className="dsh-is-up">{fmtCash(rr.rewardUsd, ccy, true)}</span> : EMPTY}</dd></div>
          <div><dt>{t('charts.ticket.requiredMargin')}</dt><dd className="num">{form.estMargin != null ? `≈ ${fmtCash(form.estMargin, ccy)}` : EMPTY}</dd></div>
          <div className="em"><dt>{t('charts.ticket.rr')}</dt><dd className="num">{rr?.rr != null ? `1 : ${rr.rr.toFixed(2)}` : EMPTY}</dd></div>
        </dl>

        {!form.hasAccounts && (
          <p className="dsh-ot-warn">{accounts.length === 0 ? t('charts.ticket.noBridge')
            : accounts.every((a) => a.source === 'gateway') ? t('charts.ticket.offlineGateway') : t('charts.ticket.offline')}</p>
        )}
        {market.closed && <p className="dsh-ot-warn">{marketClosedText}</p>}
        {form.symbolBlocked && <p className="dsh-ot-warn">{t('order.symbolNotOffered', { symbol })}</p>}
        </div>

        <div className="dsh-ot-c">
        {/* 弹窗里（手机 / 平板）照样稿用滑动确认，防手滑误下单；提交中换回跑秒的按钮。桌面侧栏仍是一按即下。
            In the popup (phone / tablet) confirm by swiping, as the sample does; while waiting the ticking button returns. The desktop side ticket stays one press. */}
        {slide && !submitting ? (
          <div className="dsh-ot-slide">
            <SlideToConfirm
              resetKey={`${side}|${form.entryType}|${form.login}|${sentAt ?? ''}`}
              lots={lots}
              text={tt('chv2.tk.swipe', { label: goText })}
              label={tt('chv2.tk.swipeAria', { label: goText, symbol })}
              disabled={!canSubmit}
              onConfirm={() => void submit()}
              knobSpace={58}
            />
          </div>
        ) : (
        <button type="button" className={`dsh-btn dsh-primary dsh-ot-go${submitting ? ' is-wait' : ''}`} disabled={!canSubmit} onClick={submit}>
          {submitting ? (
            <span className="num">{t('chv2.tk.wait')}{sentAt != null && <Elapsed key={sentAt} since={sentAt} />}</span>
          ) : goText}
        </button>
        )}
        {receipt ? (
          <p className={`dsh-ot-foot is-${receipt.kind}`}>
            {receipt.msg}
            {receipt.detail && <span className="num"> · {receipt.detail}</span>}
          </p>
        ) : (
          <p className="dsh-ot-foot">{t(form.entryType === 'MARKET' ? 'charts.ticket.footnote' : 'charts.ticket.footnotePending')}</p>
        )}
        </div>
      </div>
    )
  }


  return (
    <div className={`term-tk no-sb ${quotesDown ? 'quotes-down' : ''} ${className}`}>
      {/* 断线提示：与下单弹窗 OrderSheet 里 wsDisconnected 那一条同一段标记。OrderSheet 不因断线
          拦提交（它的 canSubmit 不看 wsDisconnected），这里照抄，只把状态说清楚。以前这张票完全不看
          断线，下单按钮上照样写「@ 价格」。
          The same strip as OrderSheet's wsDisconnected one. OrderSheet does not block submit on a
          disconnect (its canSubmit ignores wsDisconnected), so neither does this; it only says so.
          The ticket used to ignore the disconnect and kept printing "@ price" on the CTA. */}
      {downNotice && (
        <div className="slide-ws-warn" role="status">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 mt-0.5" aria-hidden="true"><path d="M12 9v4M12 17h.01" /><path d="M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z" /></svg>
          <span>{t('connStatus.reconnecting')}</span>
        </div>
      )}
      {onlineAccounts.length > 1 && (
        <Select
          className="term-acct-select"
          value={form.login}
          onChange={form.chooseLogin}
          options={onlineAccounts.map((a) => ({
            value: a.login,
            label: `${a.login}${a.accountName ? ` · ${a.accountName}` : ''}`,
          }))}
        />
      )}

      {/* 连体卖 / 买 + 点差徽记 / conjoined sell / buy with the spread badge */}
      <div className="term-side">
        <button type="button" className={`sell ${!isBuy ? 'on' : ''}`} aria-pressed={!isBuy} onClick={() => setSide('SELL')}>
          <span className="lab">{t('charts.ticket.sell')}</span>
          <PipPrice v={form.bid} digits={digits} />
        </button>
        <button type="button" className={`buy ${isBuy ? 'on' : ''}`} aria-pressed={isBuy} onClick={() => setSide('BUY')}>
          <span className="lab">{t('charts.ticket.buy')}</span>
          <PipPrice v={form.ask} digits={digits} />
        </button>
        {spread != null && <span className="term-spread">{spread}<small>{t('charts.ticket.points')}</small></span>}
      </div>

      {/* 入场方式：市价立刻成交，限价/止损在触发价上等着 / entry mode */}
      <div className="term-fk">
        <span>{t('charts.ticket.entryMode')}</span>
        {/* 这两组（入场方式、下面的手数 / 风险）是同一张票上的模式开关，不是页签：下方
            没有对应的面板，切的是这张票自己的字段。用 role="group" + aria-pressed，读屏念
            「切换按钮，已按下」，不再宣告「标签 1/3」。
            These two groups (entry mode here, lots / risk below) are mode switches on the
            same ticket, not tabs: there is no panel beneath, they change this ticket's own
            fields. role="group" + aria-pressed, so a screen reader says "toggle button,
            pressed" instead of "tab 1 of 3". */}
        <span className="term-mode" role="group" aria-label={String(t('charts.ticket.entryMode'))}>
          {(['MARKET', 'LIMIT', 'STOP'] as OrderEntryType[]).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={form.entryType === m}
              className={form.entryType === m ? 'on' : ''}
              onClick={() => form.setEntryType(m)}
            >
              {t(`charts.ticket.entry.${m}`)}
            </button>
          ))}
        </span>
      </div>
      {form.entryType !== 'MARKET' && (
        <label className="term-fld">
          <span className="term-fk"><span>{t('charts.ticket.triggerPrice')}</span><span>{pendingLabel}</span></span>
          <input
            className={`term-inp ${form.priceError ? 'bad' : ''}`}
            value={form.price}
            inputMode="decimal"
            placeholder={EMPTY}
            aria-label={String(t('charts.ticket.triggerPrice'))}
            onChange={(e) => form.setPrice(e.target.value.replace(/[^0-9.]/g, ''))}
          />
          <span className="term-fh">
            {gapPts != null && t('charts.ticket.awayFromMarket', { points: gapPts })}
          </span>
        </label>
      )}
      {form.priceError && (
        <p className="term-warn">
          {t(form.priceError, { price: marketRef != null ? marketRef.toFixed(digits) : EMPTY })}
        </p>
      )}

      {/* 手数 + 模式 / volume + size mode */}
      <div className="term-fk">
        <span>{t('charts.ticket.volume')}</span>
        <span className="term-mode" role="group" aria-label={String(t('charts.ticket.volume'))}>
          <button type="button" aria-pressed={form.sizeMode === 'quick'} className={form.sizeMode === 'quick' ? 'on' : ''} onClick={() => form.setSizeMode('quick')}>{t('charts.ticket.sizeLots')}</button>
          <button type="button" aria-pressed={form.sizeMode === 'risk'} className={form.sizeMode === 'risk' ? 'on' : ''} onClick={() => form.setSizeMode('risk')}>{t('charts.ticket.sizeRisk')}</button>
        </span>
      </div>
      <div className="term-step">
        <button type="button" aria-label={String(t('order.volumeDec'))} onClick={() => form.stepLot(-1)}>−</button>
        <input
          className="num"
          value={form.volume}
          inputMode="decimal"
          aria-label={String(t('charts.ticket.volume'))}
          onChange={(e) => form.typeVolume(e.target.value)}
          onBlur={form.blurVolume}
        />
        <button type="button" aria-label={String(t('order.volumeInc'))} onClick={() => form.stepLot(1)}>+</button>
      </div>
      {form.sizeMode === 'quick' ? (
        <div className="term-pre">
          {quickLots(symbol).map((q) => (
            <button key={q} type="button" onClick={() => form.setVolume(q.toFixed(lotD))}>{q.toFixed(lotD)}</button>
          ))}
        </div>
      ) : (
        <div className="term-pre">
          {QUICK_RISK_PCTS.map((p) => (
            <button key={p} type="button" className={form.riskPct === String(p) ? 'on' : ''} onClick={() => form.setRiskPct(String(p))}>{p}%</button>
          ))}
        </div>
      )}
      {form.riskNeedsSl && <p className="term-warn">{t('charts.ticket.riskNeedsSl')}</p>}
      {/* riskUnsupported 必须和 riskNeedsSl 一起渲染（下单弹窗 OrderSheet 早就两条
          都给）：拿不到美元基准的交叉盘上切「按风险%」，手数既不会被重算也不会报
          错，用户以为按 1% 风险下单，实际用的是上一次的手数。三个入口共用同一个
          hook 的好处不该被 UI 层的漏渲染抵消。
          riskUnsupported must render alongside riskNeedsSl (the order modal has
          shown both all along): on a cross with no USD basis, switching to risk-%
          sizing neither resizes nor warns, so the user believes they sized by 1%
          risk while the previous lot size is what actually goes out. */}
      {form.riskUnsupported && <p className="term-warn">{t('order.riskUnsupportedPair')}</p>}
      {/* 按风险% 算出的手数低于最小手数：不建议手数，提示用户（最小手数的风险高于所选 %）。
          Risk-% volume below the minimum lot: no suggestion, warn instead. */}
      {form.riskBelowMinLot && <p className="term-warn">{t('order.riskBelowMinLot')}</p>}

      {/* 止损 / 止盈，下面直接给点数与 R / SL & TP with points and R underneath */}
      <div className="term-two">
        <label className="term-fld">
          <span className="term-fk"><span>{t('charts.ticket.sl')}</span></span>
          <input className={`term-inp ${form.slInvalid ? 'bad' : ''}`} value={form.sl} inputMode="decimal" placeholder={EMPTY} onChange={(e) => form.setSl(e.target.value.replace(/[^0-9.]/g, ''))} />
          <span className="term-fh">{slPts != null && <><span className="down">−{slPts} {t('charts.ticket.points')}</span> · 1.0 R</>}</span>
        </label>
        <label className="term-fld">
          <span className="term-fk"><span>{t('charts.ticket.tp')}</span></span>
          <input className={`term-inp ${form.tpInvalid ? 'bad' : ''}`} value={form.tp} inputMode="decimal" placeholder={EMPTY} onChange={(e) => form.setTp(e.target.value.replace(/[^0-9.]/g, ''))} />
          <span className="term-fh">{tpPts != null && <><span className="up">+{tpPts} {t('charts.ticket.points')}</span>{rMult != null && ` · ${rMult.toFixed(1)} R`}</>}</span>
        </label>
      </div>
      {form.slTpInvalid && <p className="term-warn">{t('charts.ticket.slTpWrong')}</p>}

      {/* 风险账本 / risk ledger */}
      <div className="term-led">
        <div className="term-lr"><span>{t('charts.ticket.riskAmount')}</span><b className={rr?.riskUsd != null ? 'down' : ''}>{rr?.riskUsd != null ? <>−{money(rr.riskUsd)}<small>{ccy}</small></> : EMPTY}</b></div>
        <div className="term-lr"><span>{t('charts.ticket.potentialProfit')}</span><b className={rr?.rewardUsd != null ? 'up' : ''}>{rr?.rewardUsd != null ? <>+{money(rr.rewardUsd)}<small>{ccy}</small></> : EMPTY}</b></div>
        <div className="term-lr"><span>{t('charts.ticket.requiredMargin')}</span><b>{form.estMargin != null ? <>≈ {money(form.estMargin)}<small>{ccy}</small></> : EMPTY}</b></div>
        <div className="term-lr em"><span>{t('charts.ticket.rr')}</span><b>{rr?.rr != null ? `1 : ${rr.rr.toFixed(1)}` : EMPTY}</b></div>
      </div>

      {!form.hasAccounts && (
        <p className="term-warn">{accounts.length === 0 ? t('charts.ticket.noBridge')
          : accounts.every((a) => a.source === 'gateway') ? t('charts.ticket.offlineGateway') : t('charts.ticket.offline')}</p>
      )}
      {market.closed && <p className="term-warn">{marketClosedText}</p>}
      {/* 选中账号所在组没开通这个品种：滑之前就说清楚，别等券商拒（体验报告 H2）。品种名跟抬头
          一样用券商名（BTCUSD），不换成信号侧的 BTCUSDT。
          The selected account's group doesn't offer the symbol: say so before sending. Named
          the broker's way, as the ticket header is. */}
      {form.symbolBlocked && <p className="term-warn">{t('order.symbolNotOffered', { symbol })}</p>}

      <button type="button" className={`term-cta ${isBuy ? 'buy' : 'sell'} ${submitting ? 'busy' : ''}`} disabled={!canSubmit} onClick={submit}>
        {submitting ? (
          <>
            <span className="term-cta-spin" aria-hidden="true" />
            {t('charts.ticket.waitingFill')}
            {sentAt != null && <Elapsed key={sentAt} since={sentAt} />}
          </>
        ) : (
          <>
            {form.entryType === 'MARKET'
              ? t('charts.ticket.place', { side: sideLabel, volume: (form.parsedVolume ?? 0).toFixed(lotD) })
              : t('charts.ticket.placePending', { type: pendingLabel, volume: (form.parsedVolume ?? 0).toFixed(lotD) })}
            {entry != null && <span className="px">@ {entry.toFixed(digits)}</span>}
          </>
        )}
      </button>
      {receipt ? (
        <p className={`term-receipt ${receipt.kind}`}>
          {receipt.msg}
          {receipt.detail && <span className="px">{receipt.detail}</span>}
        </p>
      ) : (
        // 脚注随入场方式换：原来那句写死「市价单」，挂单模式下就是错的，而这行
        // 恰恰是用户确认"我到底下的是哪种单"的最后一眼。
        // The footnote follows the entry mode: the original text hard-coded "market
        // order", which is simply wrong in a pending mode — and this line is the last
        // thing the user reads before confirming what kind of order they are placing.
        <p className="term-ctah">
          {t(form.entryType === 'MARKET' ? 'charts.ticket.footnote' : 'charts.ticket.footnotePending')}
        </p>
      )}
    </div>
  )
}

// memo：图表页每 2 秒随 K 线轮询重渲染，下单票的输入（品种 / 账户 / 精度 / 回调）不变就
// 跳过；报价变化由它自己的订阅驱动。/ memo: the charts page re-renders on every 2s
// candle poll; skip when the ticket's inputs are unchanged — quote changes arrive
// through its own subscriptions.
export default memo(OrderTicket)
