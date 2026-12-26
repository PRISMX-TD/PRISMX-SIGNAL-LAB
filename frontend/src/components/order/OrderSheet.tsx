// 滑动确认下单弹窗的共用外壳（2.0，样稿 02 仪表盘样稿/assets/v4.js 的下单弹窗 .os）：
//   头部（品种图标 / 方向 + 品种 / 跟随哪个策略 / 信号剩余 / 关闭）、正向 / 反向（透镜分段）、下单账户（下拉菜单）、
//   现价 · 止损 · 止盈三格（止损止盈就是输入框，下面写离现价几点、几 R，方向不对整格描红）、
//   手数（按手数 / 按风险两种算法 + 步进 + 快捷档）、打到止损 / 打到止盈 / 盈亏比 / 预估保证金、
//   拦截与报错条、最底下滑动确认（不能下就写清楚差什么；提交中转圈带秒数；券商慢的提示），成交后画一个对勾。
// 弹窗本体是 GlassPop（样稿 LQ.pop anchor 'center'）：从按下的那颗钮里长出来、停在屏幕正中，关掉缩回那颗钮。
// 遮罩、Esc、点外面、焦点困在里面、还焦点、锁滚动都由引擎做；提交在路上（15 秒内）不许关。
//
// SlideOrderModal（信号）与 ChartOrderModal（图表手动）共用这一份；两者的差别（倒计时、正向 / 反向、
// 信号过期拦截、止损止盈的占位符）由 props 传进来。表单状态来自 useOrderForm，提交 / 回执状态在这里。
//
// Shared shell for the slide-to-confirm order popups, in the 2.0 sample's .os layout. The popup itself is
// GlassPop (the sample's centred LQ.pop): it grows out of the pressed button and shrinks back into it; scrim,
// Escape, outside click, focus trap / return and scroll lock come from the engine. Closing is blocked while a
// submit is in flight (for up to 15s). Signal / manual differences come in as props; form state is
// useOrderForm's, submit and receipt state live here.
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { displaySymbol, localizeApiError } from '../../api/utils'
import { useTradeWarm } from '../../api/tradeWarm'
import { useLive } from '../../store/live'
import { useBackToClose } from '../../utils/hooks/useBackToClose'
import LQ from '../../lib/liquid/liquid.js'
import GlassPop from '../pops/GlassPop'
import SymbolLogo from '../charts/pro/SymbolLogo'
import OrderConnectNotice from './OrderConnectNotice'
import SlideToConfirm from './SlideToConfirm'
import { quickLots, QUICK_RISK_PCTS, formatMoney, sanitizeDecimal } from './orderMath'
import type { OrderForm } from './useOrderForm'
import { OrderRejectedError } from './orderRejected'
import { useDownNotice } from './useDownNotice'
import { useVisualViewportVars } from './useVisualViewportVars'
import { EMPTY } from '../../utils/format'
import '../../styles/v2-order.css'

// 提交后多久还没回执就提示「券商响应较慢，请勿重复下单」。券商没回话时后端 8 秒答复
// 「等回执」，网络不好还会更久，而人盯着转圈超过几秒就会开始怀疑「是不是没点上」——
// 那正是重复下单的时刻。
// How long a submit may wait before "the broker is slow, don't place again" shows. With a silent
// broker the backend answers "awaiting receipt" after 8s, longer on a bad network, and a few
// seconds of spinner is when people start doubting the tap — the double-order moment.
const SLOW_SUBMIT_MS = 5000

// 提交等了这么久还没回执，就放开关闭（遮罩 / ✕ / Esc / 返回）。整个在途期间一律不许关的话，
// 连接级失败重发时能拖到 160 秒——全屏弹窗挡住整个 App，用户能做的只有干等，看上去就是
// 「点了之后卡死」。15 秒后「请勿重复下单」的提示已经看了 10 秒，此时让人
// 关掉去看订单页，比把人困住更安全；请求本身不取消，照常在后台完成。
// After this long without a receipt, closing (scrim / ✕ / Esc / back) is allowed again.
// Blocking it for the whole flight — up to 160s on a connection-level resend — with a
// full-screen sheet over the whole app reads as "tapped and it froze". By 15s the don't-place-again note has been up for 10s; letting
// people close and check the orders page beats trapping them. The request isn't
// cancelled and still completes in the background.
const LEAVE_ALLOWED_MS = 15_000

// 提交进行中挡住返回手势：压一条历史记录占位，用户划返回只消费这一条、弹窗不关；
// 消费掉之后换一个 key 重新挂载，再压一条，于是连划几次都挡得住。提交一结束它就卸载，
// useBackToClose 的清理会把占位记录撤掉。页面自己的 useBackToClose 在栈里更靠下，
// 这期间收不到「关闭我」（见 useBackToClose 的 openStack 说明）。
// Blocks the back gesture while a submit is in flight: it pushes a placeholder
// history entry, so a back swipe consumes only that and the sheet stays; after each
// consumption it remounts under a new key and pushes again, so repeated swipes are
// all absorbed. It unmounts as soon as the submit settles and useBackToClose's
// cleanup pops the placeholder. The page's own useBackToClose sits lower in the
// stack and never sees a "close me" meanwhile (see openStack in useBackToClose).
function BackBlocker({ onBack }: { onBack: () => void }) {
  useBackToClose(true, onBack)
  return null
}

// 弹窗要从按下的那颗钮里长出来：记下最近一次按下的按钮（鼠标、手指或回车 / 空格）。
// 调用方不用改：打开弹窗的那一下点击，就是这里记下的那一次。
// The popup grows out of the pressed control: remember the last pressed button (pointer, Enter or Space), so
// callers need no change — the press that opened the popup is the one recorded here.
let lastPress: { el: HTMLElement; at: number } | null = null
if (typeof document !== 'undefined') {
  const note = (e: Event) => {
    const t = e.target as Element | null
    const b = t && t.closest ? t.closest<HTMLElement>('button, a, [role="button"]') : null
    // 钮嵌在标了 data-pop-from 的一整块里（仪表盘底部的信号条）：从整块里长出来（样稿 order.trig = dock）
    // a button inside a [data-pop-from] block (the dashboard dock): grow out of the whole block (sample order.trig = dock)
    if (b) lastPress = { el: b.closest<HTMLElement>('[data-pop-from]') ?? b, at: Date.now() }
  }
  document.addEventListener('pointerdown', note, true)
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') note(e) }, true)
}
function pressedButton(): HTMLElement | null {
  const p = lastPress
  return p && Date.now() - p.at < 1500 && p.el.isConnected ? p.el : null
}

export type OrderConfirm = (
  volume: number,
  mt5Login: string | null,
  stopLoss: number | null,
  takeProfit: number | null,
  clientOrderId: string,
) => Promise<void>

/** 正向 / 反向（只有信号弹窗有）/ forward / reverse (signal popup only) */
export interface OrderDir {
  reverse: boolean
  pick: (rev: boolean) => void
  /** 反向时下面那一行提示；warn = 止损止盈已失效 / the note under it in reverse; warn = levels stale */
  note: string | null
  warn: boolean
}

interface Props {
  form: OrderForm
  symbol: string
  /** 原始账户数（含离线），用于"从没连过桥接"与"全部离线"的区分 / raw count for the connect notice */
  totalAccounts: number
  /** 现价文本，由调用方按自己的精度格式化 / formatted current price */
  priceText: string
  /** 头部标题下那一行（跟随信号 · 策略）/ the line under the title (following · strategy) */
  sub?: string
  /** 头部右边：信号剩余 / head right: the signal's time left */
  ttl?: ReactNode
  /** 现价格子底下的小字（信号入场价）/ the small line under the price cell (signal entry) */
  refNote?: string
  dir?: OrderDir
  /** 拦截提交：有值时显示红条、滑动处写原因 / blocks submit: strip + reason */
  blocked?: { banner: ReactNode; error: string } | null
  slPlaceholder?: string
  tpPlaceholder?: string
  onCancel: () => void
  onConfirm: OrderConfirm
  /** 退场中（调用方的 usePresence）：弹窗缩回按钮 / exiting: the popup shrinks back */
  closing?: boolean
}

const usd = (v: number) => Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const decimalsOf = (s: string) => { const i = s.indexOf('.'); return i < 0 ? 0 : s.length - i - 1 }

// 提交中那颗胶囊里的秒数：单独成叶子，每 0.1 秒只重画它 / the seconds in the waiting pill, as a leaf
function Secs({ t0 }: { t0: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), 100); return () => window.clearInterval(id) }, [])
  return <span className="num">{((now - t0) / 1000).toFixed(1)}s</span>
}

// 分段选择接上样稿的透镜（LQ.lens）：选中块平时是一块浅色底，按住浮起来能拖着走
// Segments get the sample's lens (LQ.lens): a light block at rest, a draggable lens while held
function useLens(ref: React.RefObject<HTMLElement>, o: { growX: number; growY: number; barGrow: number }, dep: unknown) {
  const lens = useRef<ReturnType<typeof LQ.lens>>(null)
  useLayoutEffect(() => {
    if (!ref.current || lens.current) return
    try { lens.current = LQ.lens(ref.current, { items: 'button', ...o }) } catch { /* 没有引擎（测试）/ no engine */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => { lens.current?.sync(true) }, [dep])
}

export default function OrderSheet({ form, symbol, totalAccounts, priceText, sub, ttl, refNote, dir, blocked: callerBlocked, slPlaceholder = 'SL', tpPlaceholder = 'TP', onCancel, onConfirm, closing = false }: Props) {
  const { t } = useTranslation()
  const [submitting, setSubmitting] = useState(false)
  const [receipt, setReceipt] = useState<'waiting' | 'ok' | 'error' | null>(null)
  const [t0, setT0] = useState(0)
  const [error, setError] = useState('')
  const [acctMenuOpen, setAcctMenuOpen] = useState(false)
  const [menuTop, setMenuTop] = useState(0)
  const [from] = useState(pressedButton)
  const onCancelRef = useRef(onCancel)
  onCancelRef.current = onCancel
  // 真正「请求在路上」的那段时间。submitting 在成功后不复位（滑动条不再出现），所以
  // 拦关闭要看这个，而不是 submitting：回执出来之后用户当然可以关。
  // The span where the request is actually in flight. submitting stays true after a
  // success (so the slider doesn't come back), hence close-blocking keys off this —
  // once the receipt is out the user may of course close.
  const inFlight = receipt === 'waiting'
  // 在途超过 LEAVE_ALLOWED_MS 后可以关 / closable again once in flight past LEAVE_ALLOWED_MS
  const [canLeave, setCanLeave] = useState(false)
  useEffect(() => {
    if (!inFlight) { setCanLeave(false); return }
    const timer = window.setTimeout(() => setCanLeave(true), LEAVE_ALLOWED_MS)
    return () => window.clearTimeout(timer)
  }, [inFlight])
  const closeLocked = inFlight && !canLeave
  const inFlightRef = useRef(closeLocked)
  inFlightRef.current = closeLocked
  // 提交中点遮罩 / ✕ / 按 Esc / 划返回都不关：请求还在路上时关掉弹窗，用户看不到结果，
  // 最常见的下一步就是再下一单。遮罩 / Esc 由 GlassPop 的 busy 拦着。
  // While in flight, scrim / ✕ / Esc / back don't close: closing mid-request hides the
  // outcome and the usual next move is to place again. Scrim / Escape are held by GlassPop's busy.
  const guardedCancel = () => {
    if (inFlightRef.current) return
    onCancelRef.current()
  }
  const [backGen, setBackGen] = useState(0)
  // 提交超过 SLOW_SUBMIT_MS 仍未返回 / the submit has been waiting past SLOW_SUBMIT_MS
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    if (!inFlight) { setSlow(false); return }
    const timer = window.setTimeout(() => setSlow(true), SLOW_SUBMIT_MS)
    return () => window.clearTimeout(timer)
  }, [inFlight])
  // 回执之后的自动关闭 / 复位计时器。以前没人收着：用户划返回关掉弹窗后它照样在 2 秒后
  // 调 onCancel，而那时页面上可能已经开着**下一张**下单弹窗——被这个过期的计时器关掉。
  // The post-receipt auto-close / reset timers. Nobody used to keep them: after a
  // back-swipe close they still fired onCancel 2s later, possibly closing the *next*
  // order sheet the user had just opened.
  const timersRef = useRef<number[]>([])
  useEffect(() => () => { for (const id of timersRef.current) window.clearTimeout(id) }, [])
  const later = (fn: () => void, ms: number) => { timersRef.current.push(window.setTimeout(fn, ms)) }
  // 断线时报价与持仓都可能已过时，弹窗里要直说——用户正要按这个价下单。
  // Quotes may be stale while disconnected; say so right here, where the price is used.
  const { wsDisconnected } = useLive()
  const downNotice = useDownNotice(wsDisconnected)
  const rootRef = useRef<HTMLDivElement>(null)
  useVisualViewportVars(rootRef)
  useTradeWarm(['/orders'])

  // 账户切换菜单套在这个弹窗内部：划返回应该先收起菜单，再收起外层弹窗。
  // 弹窗本身的返回手势由渲染它的页面用 useBackToClose 处理——这里绝不能再挂一个裸的
  // popstate 监听（历史上那个监听收到任何 popstate 都关整个弹窗，把账户切换器弄得不可用）。
  // The nested account menu closes on the first back swipe, the modal on the
  // second. The modal's own back gesture is the rendering page's useBackToClose;
  // never add a raw popstate listener here (the old one closed the whole modal on
  // any popstate and broke the account switcher).
  useBackToClose(acctMenuOpen, () => setAcctMenuOpen(false))

  const titleId = useId()
  const slTpErrId = useId()
  const acctListId = useId()
  const acctTriggerRef = useRef<HTMLButtonElement>(null)
  const acctMenuRef = useRef<HTMLDivElement>(null)
  const dirRef = useRef<HTMLDivElement>(null)
  const modeRef = useRef<HTMLDivElement>(null)

  // 账户菜单开着：Esc、点菜单外面只收菜单（样稿 guard）。引擎的 Esc 监听挂在 document 的捕获阶段，
  // 这里挂在 window 的捕获阶段，先一步拦下。
  // With the account menu open, Escape and outside presses close only the menu (the sample's guard). The engine
  // listens on document in the capture phase; this listens on window, one step earlier.
  useEffect(() => {
    if (!acctMenuOpen) return
    const inside = (n: EventTarget | null) => !!n && (acctMenuRef.current?.contains(n as Node) || acctTriggerRef.current?.contains(n as Node))
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault(); e.stopPropagation()
      setAcctMenuOpen(false); acctTriggerRef.current?.focus({ preventScroll: true })
    }
    const onDown = (e: PointerEvent) => { if (!inside(e.target)) { e.stopPropagation(); setAcctMenuOpen(false) } }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointerdown', onDown, true)
    return () => { window.removeEventListener('keydown', onKey, true); window.removeEventListener('pointerdown', onDown, true) }
  }, [acctMenuOpen])

  // 账户菜单打开后把焦点放到当前选中的那一项（listbox 弹层的约定），方向键从这里开始走。
  // When the account menu opens, focus the selected option (listbox popup convention) so the
  // arrow keys start from there.
  useEffect(() => {
    if (!acctMenuOpen) return
    const menu = acctMenuRef.current
    const sel = menu?.querySelector<HTMLButtonElement>('[aria-selected="true"]') ?? menu?.querySelector<HTMLButtonElement>('[role="option"]')
    sel?.focus({ preventScroll: true })
  }, [acctMenuOpen])

  const { isBuy, selected, accounts } = form
  useLens(dirRef, { growX: 4, growY: 4, barGrow: 3 }, dir?.reverse)
  useLens(modeRef, { growX: 4, growY: 4, barGrow: 2 }, form.sizeMode)

  // 选中账号做不了这个品种（所在组没开通）：与「信号到期 / 休市」同一套拦法，红条说明、
  // 滑块换成原因。调用方传进来的 blocked 优先（到期 / 休市对任何账号都成立）。
  // The selected account can't trade this symbol: blocked like expiry / closed market. The caller's
  // own block wins (it holds for every account).
  const symbolBlock = form.symbolBlocked ? {
    banner: null,
    error: String(t('order.symbolNotOffered', { symbol: displaySymbol(symbol) })),
  } : null
  const blocked = callerBlocked ?? symbolBlock
  // 风险模式算不出合法手数时不能提交：手数框里留着的是上一次的值，提交就是按一个
  // 用户没选的风险下单。/ When risk sizing can't produce a legal lot, block submit — the
  // volume box still holds a previous value, i.e. a risk the user never chose.
  const canSubmit = form.hasAccounts && !blocked && !form.slTpInvalid && !form.riskBelowMinLot

  const handleSubmit = async () => {
    if (blocked) { setError(blocked.error); return }
    if (form.slTpInvalid) { setError(t('order.slTpInvalid')); return }
    if (form.riskBelowMinLot) { setError(t('order.riskBelowMinLot')); return }
    const vol = form.parsedVolume
    if (vol == null) { setError(t('order.volumeInvalid')); return }
    setReceipt('waiting')
    setT0(Date.now())
    setSubmitting(true)
    setError('')
    try {
      await onConfirm(vol, form.login || null, form.slNum, form.tpNum, form.orderId)
      form.rotateOrderId()
      setReceipt('ok')
      later(() => onCancelRef.current(), 2000)
    } catch (err) {
      setReceipt('error')
      if (err instanceof OrderRejectedError) {
        // 券商给了结果但不是成功：REJECTED（确定没执行）或 FAILED（结果未知）。
        // 幂等号：REJECTED 必须换号。后端按 clientOrderId 去重（orders.py 的幂等检查），同号
        // 重试只会把这条 REJECTED 原样退回，永远不会再向券商发单。FAILED 不换：那一单可能已经
        // 成交，重试必须让后端认出是同一笔。
        // The broker answered, but not with a success: REJECTED (certainly not executed) or
        // FAILED (unknown). Idempotency key: REJECTED must rotate, because the backend dedupes by
        // clientOrderId and a same-key retry just returns this REJECTED row without sending anything.
        // FAILED keeps the key: it may have executed, and a retry must be recognised as the same order.
        setError(t('order.rejected', { msg: err.message ? localizeApiError(err.message) : EMPTY }))
        if (err.order.status === 'REJECTED') form.rotateOrderId()
      } else {
        setError(err instanceof Error ? localizeApiError(err.message) : t('common.error'))
      }
      // 报错后立刻把滑动条放回来。网络错误 / 结果未知时幂等号不轮换，立即重试是安全的。
      // Bring the slider back at once after an error; the id isn't rotated on a network error or unknown
      // outcome, so an immediate retry is safe.
      setSubmitting(false)
    }
  }

  const sideWord = isBuy ? t('common.buy') : t('common.sell')
  const sigBuy = dir?.reverse ? !isBuy : isBuy   // 信号本来的方向 / the signal's own side
  // 现价标签：拿到实时报价（且连接在线）才叫「现价」；否则 priceText 其实是信号入场价 /
  // 图表最后收盘价，叫「参考价」才诚实。
  // "Current price" only with a live quote over a live socket; otherwise it is honestly a "reference".
  const hasLiveQuote = form.quote != null && !wsDisconnected
  const digits = form.quote?.digits ?? decimalsOf(priceText)
  const e = form.entryRef
  const pts = (v: number | null) => (v == null || e == null ? null : Math.round(Math.abs(v - e) * Math.pow(10, digits)))
  const rp = form.riskPreview
  const eq = selected?.equity ?? null
  const risk = form.sizeMode === 'risk'
  const lotsNum = form.parsedVolume
  const lotsText = lotsNum != null ? form.volume : '0.00'

  // 最下面那一条：能下就是滑动确认；不能下就写清楚差什么 / the bottom row: swipe, or what is missing
  const why = !form.hasAccounts ? t('os2.why.noAcct')
    : blocked ? t('os2.why.blocked')
    : form.slTpInvalid ? (form.slInvalid ? t('os2.why.fixSl') : t('os2.why.fixTp'))
    : form.riskNeedsSl ? t('os2.why.needSl')
    : form.riskBelowMinLot ? t('os2.why.belowMin')
    : lotsNum == null ? t('os2.why.needLots') : ''
  const kind: 'wait' | 'done' | 'go' | 'why' = inFlight ? 'wait' : receipt === 'ok' ? 'done' : canSubmit && !why ? 'go' : 'why'

  const riskInfo = risk && !form.riskNeedsSl && !form.riskUnsupported && !form.riskBelowMinLot && eq != null
    ? t('os2.riskInfo', { pct: form.riskPct, amt: '$' + usd(eq * (parseFloat(form.riskPct) || 0) / 100) }) : ''
  const riskWarn = form.riskNeedsSl ? t('order.riskNeedsSl') : form.riskUnsupported ? t('order.riskUnsupportedPair') : form.riskBelowMinLot ? t('order.riskBelowMinLot') : ''

  const openMenu = (on: boolean) => {
    if (on) {
      const b = acctTriggerRef.current
      if (b) setMenuTop(b.offsetTop + b.offsetHeight + 6)
    }
    setAcctMenuOpen(on)
  }

  const fld = (k: 'sl' | 'tp') => {
    const v = k === 'sl' ? form.slNum : form.tpNum
    const bad = k === 'sl' ? form.slInvalid : form.tpInvalid
    const d = pts(v)
    const note = v == null ? t(k === 'sl' ? 'os2.noSl' : 'os2.noTp') : bad ? t('os2.wrongSide')
      : d == null ? EMPTY : t('os2.points', { n: d.toLocaleString('en-US') }) + (k === 'tp' && rp?.rr != null ? ` · ${rp.rr.toFixed(1)}R` : '')
    return (
      <label className={`dsh-os-fld dsh-os-${k}${bad ? ' is-bad' : ''}`}>
        <span>{t(k === 'sl' ? 'signals.colSl' : 'signals.colTp')}</span>
        {/* 经 sanitizeDecimal 再落进 state：全角数字、逗号小数点、多余的小数点都在这里被读懂并规整。
            Values go through sanitizeDecimal so full-width digits, comma decimals and stray dots are understood. */}
        <input
          className="num"
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={k === 'sl' ? form.sl : form.tp}
          placeholder={k === 'sl' ? slPlaceholder : tpPlaceholder}
          onChange={(ev) => (k === 'sl' ? form.setSl : form.setTp)(sanitizeDecimal(ev.target.value))}
          aria-invalid={bad || undefined}
          aria-describedby={bad ? slTpErrId : undefined}
        />
        <small className="num">{note}</small>
      </label>
    )
  }

  const body = (
    <div ref={rootRef} className={`dsh-os${kind === 'wait' ? ' is-busy' : ''}${kind === 'done' ? ' is-done' : ''}`} aria-busy={inFlight || undefined}>
      {closeLocked && <BackBlocker key={backGen} onBack={() => setBackGen((g) => g + 1)} />}
      <div className="dsh-os-form">
        <header className="dsh-os-head">
          <span className="dsh-os-glyph"><SymbolLogo symbol={symbol} size={42} /></span>
          <div className="dsh-os-ttl">
            <h2 id={titleId}><span className={isBuy ? 'dsh-is-up' : 'dsh-is-down'}>{sideWord}</span> {displaySymbol(symbol)}</h2>
            {sub && <p>{sub}</p>}
          </div>
          <div className="dsh-os-head-r">
            {ttl}
            <button type="button" className="dsh-os-x" data-lq-live="" onClick={guardedCancel} disabled={closeLocked} aria-label={t('common.close')}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11" /></svg>
            </button>
          </div>
        </header>

        {downNotice && <p className="dsh-os-strip" role="status">{t('connStatus.reconnecting')}</p>}

        {dir && (
          <>
            {/* 正向 / 反向信号：左边正向（默认），右边反向。反向选中时整块是琥珀色，提醒方向和信号相反。
                Forward / reverse: forward on the left (default). Reverse selected turns amber: against the signal. */}
            <div ref={dirRef} className={`dsh-os-seg${dir.reverse ? ' is-rev' : ''}`} role="radiogroup" aria-label={t('order.direction')}>
              <button type="button" role="radio" aria-checked={!dir.reverse} onClick={() => dir.pick(false)}>
                {t('order.forwardSignal')}<small>{sigBuy ? t('common.buy') : t('common.sell')}</small>
              </button>
              <button type="button" role="radio" aria-checked={dir.reverse} onClick={() => dir.pick(true)}>
                {t('order.reverseSignal')}<small>{sigBuy ? t('common.sell') : t('common.buy')}</small>
              </button>
            </div>
            {dir.reverse && dir.note && <p className={`dsh-os-hint is-amber${dir.warn ? ' is-warn' : ''}`} role="note">{dir.note}</p>}
          </>
        )}

        {/* 下单账户：一颗钮，点开是账户菜单（只有一个账户时只显示不能点）。
            键盘：菜单打开时 ↑↓ / Home / End 在选项间移动；Esc 与 Tab 只收起菜单、焦点回触发按钮。
            The order account: a button opening the account menu (display only with a single account).
            Keyboard: arrows / Home / End move between options; Escape and Tab close only the menu. */}
        {selected && (
          <div
            className="dsh-os-acct-w"
            onKeyDown={(ev) => {
              if (!acctMenuOpen) return
              if (ev.key === 'Tab') {
                ev.preventDefault()
                setAcctMenuOpen(false)
                acctTriggerRef.current?.focus()
                return
              }
              if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp' && ev.key !== 'Home' && ev.key !== 'End') return
              const opts = Array.from(acctMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [])
              if (opts.length === 0) return
              ev.preventDefault()
              const cur = opts.indexOf(document.activeElement as HTMLButtonElement)
              const next = ev.key === 'Home' ? 0 : ev.key === 'End' ? opts.length - 1 : ev.key === 'ArrowDown' ? Math.min(opts.length - 1, cur + 1) : Math.max(0, cur - 1)
              opts[next].focus()
            }}
          >
            <button
              ref={acctTriggerRef}
              type="button"
              className="dsh-os-acct"
              disabled={accounts.length < 2}
              onClick={() => openMenu(!acctMenuOpen)}
              aria-haspopup="listbox"
              aria-expanded={acctMenuOpen}
              aria-controls={acctMenuOpen ? acctListId : undefined}
              aria-label={`${t('order.account')}: ${selected.login}${selected.accountName ? ` · ${selected.accountName}` : ''}`}
            >
              <i className={`dsh-os-lamp${selected.online ? '' : ' is-off'}`} aria-hidden="true" />
              <span className="dsh-os-at">
                <b className="num">{selected.login}</b>
                <small>{[selected.accountName, selected.company || selected.server].filter(Boolean).join(' · ') || EMPTY}</small>
              </span>
              {/* 右边只放净值一行，和图表快速下单同一个结构，左边的服务器名才放得下（12-21）/ equity only, as in the chart ticket */}
              <span className="dsh-os-ae num">{t('chv2.tk.eq', { v: formatMoney(selected.equity) })}</span>
              {accounts.length > 1 && <svg className="dsh-os-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m6.5 9.5 5.5 5.5 5.5-5.5" /></svg>}
            </button>
          </div>
        )}
        {acctMenuOpen && (
          <div ref={acctMenuRef} id={acctListId} className="dsh-os-menu" style={{ top: menuTop }} role="listbox" aria-label={t('order.account')}>
            {accounts.map((a) => (
              <button
                type="button"
                key={a.login}
                role="option"
                aria-selected={a.login === form.login}
                tabIndex={-1}
                className={a.online ? undefined : 'is-off'}
                onClick={() => { form.chooseLogin(a.login); setAcctMenuOpen(false); acctTriggerRef.current?.focus() }}
              >
                {/* 列表会保留本次弹窗里掉线的账号（见 useStickyOnlineAccounts），状态必须标出来：
                    空心圈 + 变暗 + 「离线」二字，不只靠颜色。
                    Accounts that went offline mid-popup stay listed: hollow ring + dimming + the word. */}
                <i className={`dsh-os-lamp${a.online ? '' : ' is-off'}`} aria-hidden="true" />
                <span className="dsh-os-mt">
                  <b className="num">{a.login}</b>
                  <small>{[a.accountName, a.company || a.server, a.online ? '' : t('common.offline')].filter(Boolean).join(' · ') || EMPTY}</small>
                </span>
                <span className="num dsh-os-mq">{formatMoney(a.equity)}<small>{a.accountCurrency ?? ''}</small></span>
                <svg className="dsh-os-ck" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
              </button>
            ))}
          </div>
        )}
        {!form.hasAccounts && <div className="dsh-os-none"><OrderConnectNotice neverConnected={totalAccounts === 0} /></div>}

        <div className="dsh-os-lv">
          <div className="dsh-os-px">
            <span>{hasLiveQuote ? t('order.currentPrice') : t('order.refPrice')}</span>
            <b className={`num ${isBuy ? 'dsh-is-up' : 'dsh-is-down'}`}>{priceText}</b>
            <small className="num">{refNote ?? '\u00a0'}</small>
          </div>
          {fld('sl')}
          {fld('tp')}
        </div>
        {form.slTpInvalid && <p id={slTpErrId} className="dsh-os-hint is-bad" role="alert">{form.slInvalid ? t('order.slWrongSide') : t('order.tpWrongSide')}</p>}

        <div className="dsh-os-row">
          <div ref={modeRef} className="dsh-os-seg is-sm" role="group" aria-label={t('order.sizeMode')}>
            <button type="button" aria-pressed={!risk} onClick={() => form.setSizeMode('quick')}>{t('os2.byLots')}</button>
            <button type="button" aria-pressed={risk} onClick={() => form.setSizeMode('risk')}>{t('os2.byRisk')}</button>
          </div>
          <div className={`dsh-os-step${risk ? ' is-auto' : ''}`}>
            <button type="button" onClick={() => form.stepLot(-1)} aria-label={t('order.volumeDec')}>−</button>
            <input
              className="num"
              type="text"
              aria-label={t('order.volume')}
              value={form.volume}
              inputMode="decimal"
              autoComplete="off"
              onChange={(ev) => form.typeVolume(ev.target.value)}
              onBlur={form.blurVolume}
            />
            <button type="button" onClick={() => form.stepLot(1)} aria-label={t('order.volumeInc')}>+</button>
          </div>
        </div>
        {!risk ? (
          <div className="dsh-os-chips" role="group" aria-label={t('os2.quickLots')}>
            {quickLots(symbol).map((q) => (
              <button type="button" key={q} className="num" aria-pressed={lotsNum != null && Math.abs(lotsNum - q) < 1e-9} onClick={() => form.setVolume(q.toFixed(2))}>{q.toFixed(2)}</button>
            ))}
          </div>
        ) : (
          <div className="dsh-os-chips" role="group" aria-label={t('order.riskPct')}>
            {QUICK_RISK_PCTS.map((p) => (
              <button type="button" key={p} className="num" aria-pressed={form.riskPct === String(p)} onClick={() => form.setRiskPct(String(p))}>{p}%</button>
            ))}
          </div>
        )}
        {(riskWarn || riskInfo) && <p className={`dsh-os-hint${riskWarn ? ' is-warn' : ''}`}>{riskWarn || riskInfo}</p>}

        {/* 打到止损 / 止盈的金额和盈亏比、预估保证金：让用户能核对手数 / 风险% 算得对不对
            Loss at the SL, gain at the TP, R:R and margin, so the user can sanity-check the sizing */}
        <dl className="dsh-os-sum">
          <div>
            <dt>{t('os2.hitSl')} {rp?.riskUsd != null && eq ? <span className="num">{(rp.riskUsd / eq * 100).toFixed(rp.riskUsd / eq < 0.001 ? 2 : 1)}%</span> : null}</dt>
            <dd className={`num ${form.slNum == null ? 'dsh-is-warn' : rp?.riskUsd != null ? 'dsh-is-down' : ''}`}>{form.slNum == null ? t('os2.noCap') : rp?.riskUsd != null ? '−$' + usd(rp.riskUsd) : EMPTY}</dd>
          </div>
          <div><dt>{t('os2.hitTp')}</dt><dd className={`num ${rp?.rewardUsd != null ? 'dsh-is-up' : ''}`}>{rp?.rewardUsd != null ? '+$' + usd(rp.rewardUsd) : EMPTY}</dd></div>
          <div><dt>{t('os2.rr')}</dt><dd className="num">{rp?.rr != null ? `1 : ${rp.rr.toFixed(2)}` : EMPTY}</dd></div>
          <div>
            <dt>{t('os2.margin')}</dt>
            <dd className="num">{form.estMargin == null ? EMPTY : `≈ ${!selected?.accountCurrency || selected.accountCurrency === 'USD' ? '$' : ''}${form.estMargin.toLocaleString('en-US', { maximumFractionDigits: 0 })}${selected?.accountCurrency && selected.accountCurrency !== 'USD' ? ' ' + selected.accountCurrency : ''}`}</dd>
          </div>
        </dl>

        {form.hasAccounts && blocked && <p className="dsh-os-strip is-bad" role="note">{blocked.error}</p>}
        {/* 红条：还没提交就被拦下的校验错误，或者券商拒绝 / 网络失败的原因。同一句只说一遍。
            The red strip: a validation stop before submit, or the rejection / network reason. Said once. */}
        {error && !(blocked && error === blocked.error) && <p className="dsh-os-strip is-bad" role="alert">{error}</p>}

        <div className="dsh-os-act">
          {kind === 'go' && !submitting && (
            <div className="dsh-ot-slide dsh-os-confirm">
              {/* label 给读屏 / 开关控制用：说清楚这一下会下什么单，而不是只念「滑动确认」。
                  label names the order this press places, not just "slide to confirm". */}
              <SlideToConfirm
                resetKey={`${isBuy}|${form.login}`}
                lots={form.volume}
                disabled={submitting}
                onConfirm={handleSubmit}
                text={String(t('os2.swipe', { side: sideWord, lots: lotsText }))}
                label={String(t('order.confirmAria', { side: sideWord, symbol: displaySymbol(symbol), volume: form.volume }))}
                knobSpace={58}
              />
            </div>
          )}
          {kind === 'why' && <p className="dsh-os-why">{why}</p>}
          {kind === 'wait' && (
            <p className="dsh-os-why is-wait" role="status"><i className="dsh-os-spin" aria-hidden="true" />{t('order.submitting')}<Secs t0={t0} /></p>
          )}
        </div>
        {kind === 'wait' && slow && <p className="dsh-os-hint is-warn dsh-os-slow" role="status">{t(canLeave ? 'order.slowBrokerLeave' : 'order.slowBroker')}</p>}
        <p className="dsh-os-note">{String(t('order.riskNote')).replace(/([。．.!?！？])\s*/g, '$1\n').split('\n').filter(Boolean).map((x, i) => <span key={i}>{x}</span>)}</p>
      </div>
      {/* 提交成功：表单淡掉，干净的玻璃上画出一个对勾。那一刻订单几乎总是还是 PENDING，所以如实写「已提交」，
          成交 / 拒绝由页面级的提示稍后报告。
          Submitted: the form fades and a check draws on clear glass. The order is still PENDING at this instant,
          so it honestly says "submitted"; the fill / reject arrives later via the page-level toast. */}
      <div className="dsh-os-done" role="status">
        {kind === 'done' && (
          <>
            <svg className="dsh-os-ok" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="27" pathLength={1} /><path d="M21 33.5l8 8 15-17" pathLength={1} /></svg>
            <span>{t('os2.doneT')}</span>
            <small>{t('os2.doneS', { side: sideWord, symbol: displaySymbol(symbol), lots: lotsText })}</small>
          </>
        )}
      </div>
    </div>
  )

  const phone = typeof window !== 'undefined' && window.innerWidth <= 760
  return (
    <GlassPop
      open={!closing}
      onClose={guardedCancel}
      from={from}
      labelledBy={titleId}
      width={448}
      radius={phone ? 34 : 32}
      busy={closeLocked || acctMenuOpen}
      className="dsh-os-host"
      noBack
    >
      {body}
    </GlassPop>
  )
}
