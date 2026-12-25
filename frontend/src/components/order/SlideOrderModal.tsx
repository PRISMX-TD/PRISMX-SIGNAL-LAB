// 信号下单弹窗（滑动确认）：在共用外壳 order/OrderSheet 之上加信号特有的两件事——
// 倒计时（弹窗打开期间信号也可能到期，到期即禁止滑动）和止损止盈按信号预填。
// 表单逻辑在 order/useOrderForm，与图表手动弹窗、终端面板同一份。
//
// 2026-10-11 加正向 / 反向切换：反向 = 方向与信号相反、止盈止损对调。
//
// Signal order modal: the shared order/OrderSheet plus the two signal-specific
// bits — a countdown that blocks the slide once the signal expires, and SL/TP
// prefilled from the signal. Form logic is order/useOrderForm, shared with the
// chart modal and the docked ticket.
import { useEffect, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { useGlobalQuote } from '../../store/live'
import type { MT5Account, Signal } from '../../api/types'
import { brokerSymbol, calcCountdown, parseTime } from '../../api/utils'
import { SIGNAL_LIFESPAN_MS } from '../signals/SignalView'
import { useNow } from '../signals/hooks'
import { useStickyOnlineAccounts } from '../../utils/hooks/useStickyOnlineAccounts'
import OrderSheet from './OrderSheet'
import { useOrderForm } from './useOrderForm'
import { useMarketClosedBlock } from './useMarketStatus'
import { EMPTY } from '../../utils/format'
import { useStrategyName } from '../../store/guides'

interface Props {
  signal: Signal
  accounts: MT5Account[]
  onCancel: () => void
  // 比 OrderSheet 的 OrderConfirm 多一个 reverse：这一单是不是反向跟单。
  // OrderSheet's OrderConfirm plus `reverse`: whether this is a reverse copy.
  onConfirm: (
    volume: number,
    mt5Login: string | null,
    stopLoss: number | null,
    takeProfit: number | null,
    clientOrderId: string,
    reverse: boolean,
  ) => Promise<void>
  /** 退场中，原样转给 OrderSheet / exiting, passed straight to OrderSheet */
  closing?: boolean
}

// 止损止盈预填值：反向时信号的止盈当止损、止损当止盈。
// Prefill: in reverse the signal's TP becomes the stop and its SL the target.
const levelText = (v: number | null) => (v != null ? String(v) : '')

// 每秒跳一次的倒计时（样稿 .os-left：一圈时效 + mm:ss，底下一行「信号剩余」；过期了写「已过期」），单独成叶子组件：
// 只有它每秒重渲染，整张下单表单不跟着动。
// The once-a-second countdown (sample .os-left: a lifespan ring + mm:ss over "time left", or "expired"), as its
// own leaf: only it re-renders each second, not the whole order sheet.
function SignalCountdown({ expireAt, expired }: { expireAt: string | null; expired: boolean }) {
  const { t } = useTranslation()
  const now = useNow(1000)
  const cd = calcCountdown(expireAt, SIGNAL_LIFESPAN_MS, now)
  if (!cd) return null
  const warn = cd.remainMs < 3 * 60 * 1000
  return (
    <span className="dsh-os-left">
      {expired ? <span className="dsh-os-ended">{t('os2.ended')}</span> : (
        <span className={`dsh-os-cd${warn ? ' is-warn' : ''}`} style={{ '--p': cd.fraction } as CSSProperties}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><circle className="dsh-os-cd-t" cx="10" cy="10" r="8" /><circle className="dsh-os-cd-p" cx="10" cy="10" r="8" /></svg>
          <span className="num">{cd.text}</span>
        </span>
      )}
      <small>{t('order.signalExpiresIn')}</small>
    </span>
  )
}

// 信号是否已到期：不按秒轮询，挂一个定时器在到期那一刻翻成 true（与 calcCountdown 同一
// 判定：now >= expireAt）。时间解析不出（NaN）时当作未到期，与 calcCountdown 的行为一致。
// setTimeout 单次最长约 24.8 天，更远的到期时间分段等。
// Whether the signal has expired: no per-second polling, one timer flips it at the expiry
// instant (the same test as calcCountdown: now >= expireAt). An unparsable time (NaN)
// counts as not expired, matching calcCountdown. setTimeout caps at ~24.8 days, so a
// farther expiry waits in steps.
function useExpired(expireAt: string | null): boolean {
  const t = parseTime(expireAt)?.getTime()
  const expMs = t != null && Number.isFinite(t) ? t : null
  const [expired, setExpired] = useState(() => expMs != null && Date.now() >= expMs)
  useEffect(() => {
    if (expMs == null) {
      setExpired(false)
      return
    }
    let timer = 0
    const check = () => {
      const left = expMs - Date.now()
      if (left <= 0) {
        setExpired(true)
        return
      }
      setExpired(false)
      timer = window.setTimeout(check, Math.min(left + 5, 0x7fffffff))
    }
    check()
    return () => window.clearTimeout(timer)
  }, [expMs])
  return expired
}

export default function SlideOrderModal({ signal, accounts, onCancel, onConfirm, closing }: Props) {
  const { t } = useTranslation()
  const sn = useStrategyName()
  // 按交易商账户区分的报价：选中哪个账户就用哪个交易商的报价，由 useOrderForm 按选中账户、
  // 按品种自己订阅（顶层页面不必为它订阅报价而每 0.5 秒整页重渲染）。
  // Per-broker-account quotes: whichever account is selected drives which broker's quote is
  // used; useOrderForm subscribes to that account and symbol only, so pages needn't
  // subscribe just for it (and re-render the whole page every 0.5s).
  // 不用 accounts.filter(a => a.online)：在线标志抖一下就会把切换器整个卸载，
  // 表现为"一点切换账号，弹窗就没了"。见 useStickyOnlineAccounts 的说明。
  // Not a plain online filter — a flickering flag would unmount the switcher mid-click.
  const availableAccounts = useStickyOnlineAccounts(accounts)
  // 兜底报价：网关账户没有按账户报价，取 EA 全站报价，按券商品种名（BTCUSDT → BTCUSD）查。
  // Fallback quote for gateway accounts (no per-account feed): the site-wide EA
  // feed, keyed by the broker's symbol name (BTCUSDT → BTCUSD).
  // 只订阅这一个品种：其它品种跳价不会让弹窗重渲染。
  // Subscribe to this one symbol only: other symbols ticking won't re-render the modal.
  const fallbackQuote = useGlobalQuote(brokerSymbol(signal.symbol))
  // 正向 / 反向：每次打开默认正向。反向 = 方向与信号相反、止盈止损对调。
  // Forward / reverse: every open starts forward. Reverse = opposite side, SL/TP swapped.
  const [reverse, setReverse] = useState(false)
  const signalSide = signal.side === 'BUY' ? 'BUY' : 'SELL'
  const side = reverse ? (signalSide === 'BUY' ? 'SELL' : 'BUY') : signalSide
  const slFromSignal = reverse ? signal.takeProfit : signal.stopLoss
  const tpFromSignal = reverse ? signal.stopLoss : signal.takeProfit
  const form = useOrderForm({
    symbol: signal.symbol,
    side,
    accounts: availableAccounts,
    fallbackQuote,
    refPrice: signal.entry,
    initialStopLoss: signal.stopLoss,
    initialTakeProfit: signal.takeProfit,
  })

  // 倒计时：弹窗打开期间信号也可能到期，到期即禁止滑动确认。每秒跳的数字在叶子组件
  // SignalCountdown 里；弹窗本体只在到期那一刻重渲染一次（useExpired）。以前
  // useNow(1000) 挂在这里，整张下单表单（OrderSheet）每秒重渲染一遍。
  // Countdown: the signal can expire while this modal is open; once expired, the slide is
  // disabled. The ticking digits live in the SignalCountdown leaf and the modal itself
  // re-renders once, at expiry (useExpired); useNow(1000) used to sit here and re-render
  // the whole order sheet every second.
  const expired = useExpired(signal.expireAt)
  // 休市（MT5 交易时段外）同样禁止滑动确认 / closed market (outside MT5 sessions) blocks the slide too
  const marketClosed = useMarketClosedBlock(signal.symbol)

  // 切换正向 / 反向时把止损止盈重置成该方向下的信号值（用户之前手改的值作废——
  // 方向都换了，旧值必然在错的那一侧）。
  // Switching direction resets SL/TP to the signal's values for that direction (any
  // manual edit is dropped — with the side flipped it would sit on the wrong side).
  const pickDirection = (rev: boolean) => {
    if (rev === reverse) return
    setReverse(rev)
    form.setSl(levelText(rev ? signal.takeProfit : signal.stopLoss))
    form.setTp(levelText(rev ? signal.stopLoss : signal.takeProfit))
  }

  // 现价：有报价按报价精度显示，没有就用信号入场价。
  // Live price at the quote's precision, else the signal's entry.
  const q = form.quote
  const live = form.isBuy ? q?.ask : q?.bid
  const priceText = live != null ? live.toFixed(q?.digits ?? 5) : String(signal.entry ?? EMPTY)

  return (
    <OrderSheet
      form={form}
      symbol={signal.symbol}
      totalAccounts={accounts.length}
      priceText={priceText}
      slPlaceholder={slFromSignal != null ? String(slFromSignal) : 'SL'}
      tpPlaceholder={tpFromSignal != null ? String(tpFromSignal) : 'TP'}
      sub={String(t('os2.follow', { name: signal.indicator ? sn(signal.indicator) : t('signals.indicatorNone') }))}
      ttl={<SignalCountdown expireAt={signal.expireAt} expired={expired} />}
      refNote={signal.entry != null ? String(t('os2.sigPx', { px: signal.entry.toFixed(q?.digits ?? Math.max(0, (String(signal.entry).split('.')[1] ?? '').length)) })) : undefined}
      dir={{
        reverse,
        pick: pickDirection,
        note: form.slTpInvalid ? String(t('order.reverseLevelsStale')) : String(t('order.reverseNote')),
        warn: form.slTpInvalid,
      }}
      blocked={expired ? {
        banner: <div className="mb-3 rounded-lg border border-down/40 bg-down/10 px-3 py-2 text-sm text-down">{t('order.signalExpiredInModal')}</div>,
        error: t('order.signalExpiredInModal'),
      } : marketClosed}
      closing={closing}
      onCancel={onCancel}
      onConfirm={(volume, mt5Login, stopLoss, takeProfit, clientOrderId) =>
        onConfirm(volume, mt5Login, stopLoss, takeProfit, clientOrderId, reverse)}
    />
  )
}
