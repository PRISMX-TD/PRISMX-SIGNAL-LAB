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
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { automationApi } from '../../api/client'
import type { AutoManageSettings, MT5Account, PendingOrder, Position } from '../../api/types'
import { useMediaQuery } from '../../utils/hooks/useMediaQuery'
import { posKey, ordKey, useBorn, useLeaving, noop, type Toast, type Item } from './positions2/kit'
import { useTradeActions, useRowActs, BulkClose, CloseAllBtn } from './positions2/actions'
import { Detail } from './positions2/Detail'
import { AcctRisk } from './positions2/AcctRisk'
import { PosCard, OrdCard } from './positions2/cards'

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
  const actions = useTradeActions(onToast, positions.length > 0)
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
