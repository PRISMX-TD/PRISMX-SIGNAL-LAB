// 从一条信号下单：弹窗开关、确认、成交提示、下完单带去持仓。仪表盘和信号页共用这一份，
// 以前各写了一遍。图表页和自定义策略页的下单流程不同，不走这里。
// Trading from a signal: opening and closing the sheet, confirming, the result toast, and landing on the
// positions tab afterwards. Shared by the dashboard and the signals page, which used to carry a copy each.
// The charts page and the custom-strategy page have different flows and don't use this.
import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { useLive } from '../../store/live'
import { useBackToClose } from '../../utils/hooks/useBackToClose'
import { usePresence, SHEET_EXIT_MS } from '../../utils/hooks/usePresence'
import SlideOrderModal from '../order/SlideOrderModal'
import Toast from '../ui/Toast'
import { useOrderPlacement } from './hooks'
import type { DisplaySignal } from './SignalView'

export function useSignalTrade() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { accounts } = useLive()
  const { toast, placeOrder, placeStrategyOrder } = useOrderPlacement()
  const [activeSignal, setActiveSignal] = useState<DisplaySignal | null>(null)
  // 跟信号下完单之后，弹窗自己收起来的那一刻把用户带到「订单回执 · 持仓与账户」。
  //
  // 为什么挂在关闭回调上而不是下单成功那一刻：SlideOrderModal 成功后会先展示一张
  // "已提交"的回执卡片，2 秒后才自己调 onCancel。提交成功就立刻 navigate 会在那张
  // 卡片渲染出来之前把整个弹窗卸载掉，用户永远看不到自己那一单被受理了。
  //
  // 用 ref 而不是 state：这个标记只在回调之间传一次，进 state 会白白多一轮渲染。
  //
  // After placing from a signal, land the user on the Orders page's positions tab at the
  // moment the modal closes itself. Hooked on the close rather than on success because
  // the modal shows a "submitted" receipt card for ~2s first, and navigating on success
  // would unmount it before the user ever sees that their order was accepted. A ref, not
  // state: the flag only travels between callbacks and would cost a render as state.
  const placedRef = useRef(false)
  // 下单弹窗是全屏的，手机上划返回应该先关掉弹窗、而不是直接退出这一页（见 useBackToClose）。
  // 划返回关闭也清掉「刚下过单」的标记：用户自己划走，就留在原来这一页。
  // The order modal is full-screen; on mobile, swiping back closes it first rather than leaving the page
  // (see useBackToClose). A back-swipe close clears the "just placed" flag too: the user stays put.
  useBackToClose(activeSignal != null, () => { placedRef.current = false; setActiveSignal(null) })
  // 下单弹窗关闭后多留 240ms 播退场，所有关闭途径都走这里。/ The order sheet stays 240ms after closing for its exit; every close path comes through here.
  const presence = usePresence(activeSignal, SHEET_EXIT_MS)

  // 每次打开都从干净的标记开始 / every open starts with a clean flag
  const openTrade = useCallback((s: DisplaySignal) => { placedRef.current = false; setActiveSignal(s) }, [])
  const closeTrade = () => {
    setActiveSignal(null)
    const placed = placedRef.current
    placedRef.current = false
    if (placed) navigate('/orders', { state: { tab: 'positions' } })
  }

  const handleConfirm = async (volume: number, mt5Login: string | null, stopLoss: number | null, takeProfit: number | null, clientOrderId: string, reverse = false) => {
    // 抛错而不是 return：OrderSheet 的契约是「Promise 正常 resolve = 已提交」，它会
    // 据此渲染「已提交」回执卡。提前 return 也算正常 resolve，于是一单都没发出去、
    // 界面却给了确认——这是假回执。弹窗打开时 activeSignal 不会为空，但契约上的这个
    // 洞值得堵上：同一契约下任何提前 return 都会变成假回执。
    // Throw rather than return: OrderSheet's contract is "the promise resolving
    // means submitted", and it renders a "submitted" receipt on that. An early
    // return also resolves, producing a confirmation for an order that was never
    // sent. activeSignal can't be null while the modal is open, but the hole in
    // the contract is worth closing.
    if (!activeSignal) throw new Error(String(t('common.error')))
    const sig = activeSignal
    // 提交成功后不在这里关弹窗：SlideOrderModal 自己会展示"已提交"回执卡片，
    // 再等 2 秒调用 onCancel 关闭。这里若立刻 setActiveSignal(null)，弹窗会
    // 在回执卡片渲染出来之前就被卸载，用户永远看不到提交确认。
    // Don't close the modal here on success: SlideOrderModal shows its own
    // "submitted" receipt card and calls onCancel itself ~2s later. Closing it
    // immediately here used to unmount the modal before the receipt card ever
    // got to render, so the user never saw a submit confirmation.
    // 个人策略信号没有真实 signalId,走不带 signalId 的手动下单路径,避免
    // 污染平台胜率统计;平台信号照常走 placeOrder。
    // Personal strategy signals have no real signalId — submit through the
    // signalId-less manual path so they never pollute the platform win-rate
    // stats; platform signals still go through placeOrder as before.
    if (sig.strategySignal) {
      await placeStrategyOrder(sig.symbol, reverse ? (sig.side === 'BUY' ? 'SELL' : 'BUY') : sig.side, volume, mt5Login, stopLoss, takeProfit, clientOrderId)
    } else {
      await placeOrder(sig, volume, mt5Login, stopLoss, takeProfit, clientOrderId, reverse)
    }
    // 走到这里说明指令已经被后端受理（失败会抛，OrderSheet 靠这个 promise 判成败）。
    // 打上标记，等弹窗自己收起来时带用户去看这一单。
    // Reaching here means the backend accepted it (a failure throws, which is how
    // OrderSheet tells the two apart). Flag it so the close takes the user to it.
    placedRef.current = true
  }

  const shown = presence.shown
  return {
    openTrade,
    // 弹窗 + 成交提示，放在页面最后面 / the sheet and the result toast; render it last on the page
    orderLayer: (
      <>
        {/* key 带上打开次数：退场那 240ms 里又开同一条信号，也要是一张全新的弹窗。
            The key carries the open count: reopening the same signal during the 240ms exit still gets a fresh sheet. */}
        {shown && <SlideOrderModal key={`${shown.id}:${presence.openSeq}`} signal={shown} accounts={accounts} onCancel={closeTrade} onConfirm={handleConfirm} closing={presence.closing} />}
        {toast && <Toast key={toast.id} toast={toast} />}
      </>
    ),
  }
}
