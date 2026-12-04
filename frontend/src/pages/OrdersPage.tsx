// 订单与回执页 / Orders & receipts page
//
// 2026-09-08 重做视觉（样式见 styles/orders.css）：三个页签共用页头（眉题 + 标题 +
// 账号药丸 + 光谱线）；操作记录从表格改成「一行一张回执单」；绩效分析只剩净盈亏、
// 胜率、品种盈亏三样加已平仓明细；持仓页签的账户信息改成账本条。数据流与筛选 /
// 分页逻辑没有变，下面那些注释仍然有效。
// Visual redesign 2026-09-08 (styles in styles/orders.css): one shared head; the
// activity log became one receipt slip per order; the performance tab is just
// net P&L, win rate, P&L by symbol plus the closed-trade list; the account bar
// became a ledger strip. Data flow, filtering and paging are unchanged.
//
// 2026-09-11 手机版重设计（≤767px 走另一棵 DOM，桌面不变）：手机上页头药丸 + 六格
// 账本条 + 两张就占满一屏的仓位卡，第一屏见不到自己的单子。现在手机版是
//   页头（只有标题）→ 账户抬头（AccountMast：切换 / 净值大数 / 余额·浮动·杠杆 / 账户名）
//   → 页签 → 手机卡（PositionCard mobile：抬头 + 价格轨 + 动作）→ 作用范围小字
//   → 自动仓管。
// 分支靠 utils/useMediaQuery 的 useIsPhone；桌面仍是页头药丸 + 账本条 + 仓位卡。
// Mobile redesign 2026-09-11 (≤767px renders a different tree; desktop unchanged):
// head (title only) → AccountMast (switcher / big equity / balance·floating·leverage /
// account name) → tabs → phone cards (PositionCard mobile: header + price rail +
// actions) → scope note → auto-manage. Branching via useIsPhone;
// desktop keeps the head pills, the ledger strip and the position cards.
import { Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { lazyRetry } from '../utils/lazyRetry'
import { SkeletonCard } from '../components/Skeleton'
import { useOverflowHint } from '../utils/useOverflowHint'
import type { CSSProperties, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router-dom'
import Pager from '../components/Pager'
import { useAuth } from '../store/auth'
import { useLive, usePositions, useAccountFunds, useAccountAdj } from '../store/live'
import { liveEquity } from '../store/accountsStatus'
import { useLivePositions } from '../store/livePositions'
import { orderApi } from '../api/client'
import { useFirstReveal } from '../utils/useFirstReveal'
import { baseSymbol, clientOrderId, displaySymbol, fmtLots, localizeApiError, parseTime } from '../api/utils'
import { LOCALE_TAG, currentLang } from '../i18n'
import type { MT5Account, Order, OrderStatus, Position } from '../api/types'
import Toast from '../components/Toast'
import { useToastState } from '../utils/useToastState'
import ConfirmModal from '../components/ConfirmModal'
import PositionCard from '../components/PositionCard'
import { PositionsStaleBanner, hasStalePositions } from '../components/PositionsLinkNotice'
import PerformanceSummary from '../components/PerformanceSummary'
import ClosedTradesList from '../components/ClosedTradesList'
import type { PositionRow } from '../components/ClosedTradesList'
import ShareSheet, { type ShareSpec } from '../components/share/ShareSheet'
import { loadMonthOfficial, loadTradePath, loadTradeReturn, monthCard, tradeCard } from '../components/share/cardData'
import AutoManageCard from '../components/AutoManageCard'
import OnboardingCard from '../components/OnboardingCard'
import PageHead from '../components/PageHead'
import AccountMast from '../components/AccountMast'
import { useIsPhone } from '../utils/useMediaQuery'
import { useBackToClose } from '../utils/useBackToClose'
import { usePartnerBroker } from '../components/PartnerBrokerCard'
import { symbolMeta } from '../utils/symbolMeta'
import { formatMarginLevel } from '../components/order/orderMath'
import { readStorage, writeStorage } from '../utils/safeStorage'
import { useClosedTrades } from '../utils/useClosedTrades'
import { onRovingKeyDown } from '../utils/rovingTabs'
// 本页专属样式：跟着本页 chunk 按需加载，不进首屏的全站 CSS（见 styles/index.css 文件头）。
import '../styles/orders.css'
import { EMPTY } from '../utils/format'
import { useLastAccount } from '../utils/useLastAccount'

import { orderLogBucket, visibleStatusFilters, type StatusFilter } from '../utils/orderLogBucket'

// 页面分三个 Tab：实时（持仓与账户）、回顾（绩效分析）、查询（操作记录）。
// 三者节奏完全不同，摊在一条滚动线上会让页面过长；分开后每屏只回答一个问题。
// Tab 选择记在 localStorage，刷新后仍停在原来那个 Tab。
// Three tabs: live (positions & account), retrospective (performance), lookup
// (activity log). Their rhythms differ completely, and stacking them made one
// endless scroll; split, each screen answers one question. The choice persists
// in localStorage so a refresh keeps you on the same tab.
// 2026-11-02 起四个：持仓 / 历史 / 日志 / 智能风控——智能风控（原自动仓位管理）
// 从持仓页签底部拆出来单独成页。
// Four since 2026-11-02: positions / history / log / smart risk — smart risk
// (formerly auto position management) moved out of the positions tab.
// 2026-11-22 第五个：交易人格（交易报告 + 人格，开关 personaVisible 关着时不显示）。页面本身按需加载。
// Fifth since 2026-11-22: trading persona (report + persona), hidden while personaVisible is off;
// the page itself is loaded on demand.
type OrdersTab = 'positions' | 'performance' | 'activity' | 'risk' | 'persona'
// 非开仓指令成功时的印章代码（后端都记作 FILLED，见 renderSlip）。
// Stamp code for a successful non-opening command (all stored as FILLED; see renderSlip).
const DONE_STAMP: Partial<Record<string, string>> = {
  CLOSE: 'CLOSED',
  MODIFY: 'MODIFIED',
  MODIFY_PENDING: 'MODIFIED',
  CANCEL_PENDING: 'CANCELLED',
}

const TAB_STORAGE_KEY = 'prismx.orders.tab'
const TABS: OrdersTab[] = ['positions', 'performance', 'activity', 'risk', 'persona']
const PersonaPage = lazyRetry(() => import('./PersonaPage'), 'PersonaPage')

// 时间全部按 UTC+8 显示，与 fmtTime 同一时区；没带时区的 ISO 串按 UTC 解。
// All times render in UTC+8 like fmtTime; a zone-less ISO string is read as UTC.
const TZ = 'Asia/Shanghai'
// 解析统一走 api/utils 的 parseTime，不再在这里维护第五份同样的正则。
//
// 这条正则曾经在四个文件里各抄一份，其中 AccountPage 那份漏了两个反斜杠
// （`[+-]d{2}` 而不是 `[+-]\d{2}`），成了只在特定输入下才发作的哑弹。同一条规则
// 散落多处、然后其中一处跟丢，是这次审计里出现频率最高的一类问题——所以这里不是
// 「把正则修对」，而是让它只剩一份。
//
// Parsing goes through api/utils.parseTime rather than a fifth copy of the same
// regex. That regex lived in four files, and AccountPage's copy was missing two
// backslashes — a latent bug that only fires on particular input. One rule copied
// to several places with one copy drifting was the single most common finding in
// this audit, so the fix is to leave exactly one copy, not to correct the others.
function parseIso(iso: string): Date {
  return parseTime(iso) ?? new Date(NaN)
}
function clockOf(iso: string): string {
  return parseIso(iso).toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit' })
}
function dayKeyOf(d: Date): string {
  return d.toLocaleDateString('en-CA', { timeZone: TZ }) // YYYY-MM-DD
}
// 成交价：整数位与小数位拆开，小数位在回执单上降一号。
// Fill price split into integer and fraction; the fraction renders one size down.
function priceParts(n: number): { int: string; frac: string | null } {
  const s = n.toLocaleString('en-US', { maximumFractionDigits: 5 })
  const i = s.indexOf('.')
  return i < 0 ? { int: s, frac: null } : { int: s.slice(0, i), frac: s.slice(i + 1) }
}
// 仓位卡的 key：优先 ticket；缺 ticket（极少，旧记录）时用内容拼一个，绝不落到
// 数组下标上——PositionCard 内部持有编辑态（平仓手数 / 止损 / 止盈 / 当前模式），
// key 一旦是下标，持仓推送重排就会把 A 仓位的编辑态显示到 B 仓位的卡上。
// Position card key: ticket first, then a content-derived key, never the array
// index — PositionCard holds edit state (close volume, SL, TP, mode), and an
// index key would move A's half-typed form onto B's card when the feed reorders.
const positionKey = (p: Position, i: number): string =>
  p.ticket != null ? `t${p.ticket}` : `${p.login ?? ''}-${p.symbol}-${p.side}-${p.entryPrice ?? ''}-${i}`

const money2 = (n: number | null | undefined): string =>
  n == null ? EMPTY : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

// 订单页里随行情跳动的那一块：手机账户抬头、页签条（原样透传）、「持仓」页签。
// 实时持仓（useLivePositions，0.3 秒一拍）、浮盈与净值的订阅全在这里，跳价只重渲染
// 这个组件；订单页本身（页头、操作记录的筛选条与分页、已平仓明细、绩效区）不再跟着
// 每一拍重画。以前这些 hook 挂在 OrdersPage 顶层，停在「操作记录」页签时整页照样每
// 300ms 重渲染一次。
// 页签条和引导卡由父级建好、作为节点传进来：这里每拍重渲染时它们是同一个 React 元素，
// React 直接跳过。卡片、汇总与净值仍然读同一份实时持仓（useLivePositions 只有这一个
// 实例），三处数字永远对得上。一键平仓的状态也搬到这里，因为它只作用于这份列表。
// The part of the Orders page that moves with the market: the phone masthead, the tab bar
// (passed through untouched) and the positions tab. Live positions (useLivePositions, a 0.3s
// beat), floating P/L and equity are subscribed here, so a tick re-renders only this
// component; the page itself (head, activity filters and pager, closed trades, performance)
// no longer repaints on every beat. Those hooks used to sit at OrdersPage's top level, so even
// the Activity tab re-rendered the whole page every 300ms.
// The tab bar and the onboarding card are built by the parent and passed in as nodes: across
// tick re-renders they are the same React elements, so React skips them. Cards, summary and
// equity still read the one live list (this is the only useLivePositions instance), so the
// three numbers always agree. Close-all state lives here too, since it acts on this list only.
function LiveBook({ tab, isPhone, accounts, activeAccount, selectedLogin, chooseLogin, brokerName, accountLabel, showToast, tabsNav, onboarding }: {
  tab: OrdersTab
  isPhone: boolean
  accounts: MT5Account[]
  activeAccount: MT5Account | undefined
  selectedLogin: string | null
  chooseLogin: (login: string) => void
  brokerName: string
  accountLabel: string
  showToast: (msg: string, kind?: 'success' | 'error' | 'info') => void
  tabsNav: ReactNode
  onboarding: ReactNode
}) {
  const { t } = useTranslation()
  const { upsertOrder, positionsLoaded, positionsUnavailable } = useLive()
  const serverPositions = usePositions()
  // 两帧持仓推送之间按实时报价推算浮盈和现价（见 store/livePositions）。卡片、汇总、净值
  // 全用这一份，三处数字永远对得上。
  // Between positions frames, profit and price follow live quotes (store/livePositions).
  // Cards, summary and equity all read this one list so they always agree.
  const positions = useLivePositions(serverPositions)
  // 净值 = 余额 + 实时浮盈 + adj（gateway 账号），随持仓每拍一起动，见 liveEquity。
  // 以前直接显示库里的净值：15 秒才刷一次、页面 60 秒才拉一次，和旁边每 2 秒一推的
  // 浮盈对不上（用户截图：余额 21,555.92 + 浮盈 756 ≠ 净值 20,283.92）。
  // Equity = balance + live floating + adj (gateway accounts), moving with every positions
  // tick. The stored equity refreshed every 15s and was fetched every 60s, so it disagreed
  // with the 2-second floating P/L beside it.
  const accountFunds = useAccountFunds()
  const accountAdj = useAccountAdj()
  // 推算出来的浮盈与服务器那一帧的差，按账号累加到 accountFunds 上，净值跟着跳价走。
  // The live-vs-frame P/L difference per login, added onto accountFunds so equity ticks too.
  const liveFloatDelta = useMemo(() => {
    const out: Record<string, number> = {}
    if (positions === serverPositions) return out
    positions.forEach((p, i) => {
      const d = p.profit - serverPositions[i].profit
      if (d !== 0 && p.login != null) out[p.login] = (out[p.login] ?? 0) + d
    })
    return out
  }, [positions, serverPositions])
  const equityOf = (a: MT5Account) =>
    liveEquity(a, (accountFunds[a.login] ?? 0) + (liveFloatDelta[a.login] ?? 0), accountAdj[a.login])

  // 持仓也跟着页头的账号走。position.login 可能缺失（旧记录），此时不显示在
  // 单账号视角下，避免把别的账号的仓位算进汇总。
  // Positions follow the header's account too. position.login can be missing
  // on older records; those are left out of the single-account view rather than
  // risk counting another account's exposure in the summary.
  const visiblePositions = useMemo(
    () => (selectedLogin ? positions.filter((p) => String(p.login ?? '') === String(selectedLogin)) : positions),
    [positions, selectedLogin],
  )

  // 持仓汇总 / positions summary
  const posSummary = useMemo(() => {
    let pnl = 0
    let buy = 0
    let sell = 0
    for (const p of visiblePositions) {
      pnl += p.profit
      if (p.side === 'BUY') buy += 1
      else sell += 1
    }
    return { pnl, buy, sell, total: visiblePositions.length }
  }, [visiblePositions])

  // 一键平仓。一个请求就干完，不在这里循环调 /orders/close：循环会在页面被切走
  // 时半途而废，还共用下单那个按 IP 的限流桶，仓位多时可能只平掉一半。
  // 接口回的是“已受理”而不是“已成交”：成交随持仓推送把卡拿掉，与单张平仓同一套体感。
  // One request instead of a loop over /orders/close, which a page switch would
  // abandon and which shares the per-IP order rate-limit bucket. The response
  // acknowledges acceptance; fills arrive over the positions feed as usual.
  const [confirmCloseAll, setConfirmCloseAll] = useState(false)
  const [closingAll, setClosingAll] = useState(false)
  // 一键平仓涉及的那些仓位：卡片进入「平仓中」，直到持仓推送把它们拿掉。兜底计时从
  // 请求**返回**起算（与 PositionCard 自己的平仓同一规则），到点仍在的卡放开。
  // The positions a close-all covers: their cards show "closing" until the feed
  // removes them. The release timer runs from the request's *return* (the same rule
  // as PositionCard's own close); cards still there when it fires are released.
  const [bulkClosing, setBulkClosing] = useState<ReadonlySet<number>>(() => new Set())
  const bulkTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => { if (bulkTimer.current) window.clearTimeout(bulkTimer.current) }, [])
  useBackToClose(confirmCloseAll, () => setConfirmCloseAll(false))
  // 确认框开着时最后一笔仓位没了（止损止盈触发、自动仓管、另一台设备平掉）：
  // 把框收掉，别让用户对着一个“平掉 0 笔持仓”的问题按确认。
  // Dismiss the dialog if the last position goes while it's open (a stop firing,
  // auto-management, another device) rather than asking to close nothing.
  useEffect(() => {
    if (visiblePositions.length === 0) setConfirmCloseAll(false)
  }, [visiblePositions.length])

  const doCloseAll = async () => {
    setConfirmCloseAll(false)
    setClosingAll(true)
    if (bulkTimer.current) window.clearTimeout(bulkTimer.current)
    setBulkClosing(new Set(visiblePositions.map((p) => p.ticket).filter((tk): tk is number => !!tk)))
    try {
      const res = await orderApi.closeAll({
        clientOrderId: clientOrderId(),
        mt5Login: selectedLogin ?? null,
      })
      // 把排队的 PENDING 平仓行立刻显示出来 / show the queued PENDING close rows at once
      res.orders?.forEach(upsertOrder)
      if (res.queued > 0) showToast(t('orders.closeAll.sent', { count: res.queued }), 'info')
      else showToast(t('orders.closeAll.busy'), 'info')
      bulkTimer.current = window.setTimeout(() => setBulkClosing(new Set()), 12000)
    } catch (e) {
      setBulkClosing(new Set())
      showToast(e instanceof Error ? localizeApiError(e.message) : t('orders.closeAll.failed'), 'error')
    } finally {
      setClosingAll(false)
    }
  }

  return (
    <>
      {/* 手机版账户抬头：替代页头药丸 + 账本条，三个页签共用 /
          phone masthead: replaces the head pills and the ledger strip; shared by all tabs */}
      {isPhone && activeAccount && (
        <AccountMast
          accounts={accounts}
          active={activeAccount}
          onChoose={chooseLogin}
          floating={posSummary.pnl}
          equityOf={equityOf}
          brokerName={brokerName}
        />
      )}

      {tabsNav}

      {tab === 'positions' && (
        <>
          {/* 一个账号都没绑时，这个 Tab 原本只剩「暂无持仓」和一张用不了的自动
              仓管卡，账户横条因为 activeAccount 为 undefined 干脆不渲染——页面
              等于什么都没说。引导卡补上「下一步做什么」。
              With no account bound this tab was just "no open positions" plus an
              auto-manage card they can't use, and the account bar didn't render at
              all (activeAccount is undefined) — the page said nothing. The
              onboarding card supplies the next step. */}
          {onboarding}

          {/* 账户账本条（桌面）：详细的账号管理在 /account 页，这里只回答"这个账号现在
              什么状态"。两种连接方式展示同一组信息：登录号、状态、账户名、券商、余额、
              净值、杠杆、保证金比例；bridge 账号原来多带的 "@server" 后缀去掉，券商列
              已经回答了"这是哪家"。手机上这些都在页头下的账户抬头里，不再重复。
              Account ledger strip (desktop): detailed account management lives on
              /account; this only answers "how is this account doing". Both connection
              types show one identical info set; the bridge-only "@server" suffix is
              gone because the broker column already answers "which broker". On phones
              the same facts live in the masthead under the head, so nothing repeats. */}
          {!isPhone && activeAccount && (
            <div className="ord-strip">
              <div className="ord-cell">
                <div className="ord-k">{t('orders.acct.login')}</div>
                <div className="ord-v">
                  {activeAccount.login}
                  <span className={activeAccount.online ? 'ord-pill-on' : 'ord-pill-off'}>
                    {activeAccount.online ? t('common.online') : t('common.offline')}
                  </span>
                </div>
              </div>
              <div className="ord-cell">
                <div className="ord-k">{t('bind.accountName')}</div>
                <div className="ord-v sans">{activeAccount.accountName || EMPTY}</div>
              </div>
              <div className="ord-cell">
                <div className="ord-k">{t('bind.company')}</div>
                <div className="ord-v sans">{activeAccount.company || (activeAccount.source === 'gateway' ? brokerName : EMPTY)}</div>
              </div>
              <div className="ord-cell">
                <div className="ord-k">{t('account.balance')}</div>
                <div className="ord-v">
                  {money2(activeAccount.balance)}
                  {activeAccount.accountCurrency && <small>{activeAccount.accountCurrency}</small>}
                </div>
              </div>
              <div className="ord-cell">
                <div className="ord-k">{t('account.equity')}</div>
                <div className="ord-v">
                  {money2(equityOf(activeAccount))}
                  {activeAccount.accountCurrency && <small>{activeAccount.accountCurrency}</small>}
                </div>
              </div>
              <div className="ord-cell">
                <div className="ord-k">{t('account.leverage')}</div>
                <div className="ord-v">{activeAccount.leverage ? `1:${activeAccount.leverage}` : EMPTY}</div>
              </div>
              {/* 保证金比例 = 净值 / 已用保证金，就是 MT5 终端状态栏里的「预付款比例」。
                  这一格算的是**整个 MT5 账号**（含用户在终端手开的仓），不是上面
                  「当前持仓」那份只统计本平台开仓的口径——保证金是券商按全账号收的，
                  只算一部分等于报一个券商根本不认的数。空仓或还没刷到值时显示「—」。
                  Margin level (equity / margin) as shown in the MT5 status bar. Unlike
                  the positions list above, this covers the whole MT5 account including
                  manually opened trades — margin is charged account-wide, so a partial
                  figure would be one the broker doesn't recognise. Em dash when flat or
                  not yet refreshed. */}
              <div className="ord-cell">
                <div className="ord-k">{t('account.marginLevel')}</div>
                <div className="ord-v">{formatMarginLevel(equityOf(activeAccount), activeAccount.margin)}</div>
              </div>
            </div>
          )}

          {/* 持仓概览 / positions overview。手机上总浮动盈亏已在抬头里，这里只留
              持仓数与买卖各几笔；作用范围小字压到列表之后——先看到单子再读解释。
              On phones the floating total already sits in the masthead, so the
              section head keeps only the count and the buy/sell split, and the
              scope note follows the list — positions before explanation. */}
          <div className="ord-sec">
            <h3>
              {t('orders.positions')}
              {isPhone && visiblePositions.length > 0 && <span className="ord-sec-n">{posSummary.total}</span>}
            </h3>
            {visiblePositions.length > 0 && (
              <div className="ord-sec-sum">
                {!isPhone && <span>{t('orders.summary.positions')} <b>{posSummary.total}</b></span>}
                <span>
                  {t('common.buy')} <b className="text-up">{posSummary.buy}</b>
                  {' '}/{' '}
                  {t('common.sell')} <b className="text-down">{posSummary.sell}</b>
                </span>
                {!isPhone && (
                  <span>
                    {t('orders.summary.totalPnl')}{' '}
                    <b className={posSummary.pnl >= 0 ? 'text-up' : 'text-down'}>
                      {posSummary.pnl >= 0 ? '+' : ''}
                      {posSummary.pnl.toFixed(2)}
                    </b>
                  </span>
                )}
              </div>
            )}
            {/* 全部平仓：与它作用的那些仓位同一个标题行，有仓才出现。不做成主按钮：
                这是个不可撤销且一次动很多张仓的动作，应该好找、但不应该比单张卡上的平仓更显眼。
                Close-all sits on the same heading row as the positions it acts on and
                only exists when there are any. Deliberately not a primary button: it
                is irreversible and touches many positions, so it should be easy to
                find but never louder than the per-card close. */}
            {visiblePositions.length > 0 && (
              <button
                type="button"
                className="ord-closeall"
                disabled={closingAll}
                aria-busy={closingAll || undefined}
                onClick={() => setConfirmCloseAll(true)}
              >
                {closingAll ? `${t('charts.dock.closing')}…` : t('orders.closeAll.btn')}
              </button>
            )}
          </div>
          {/* 首帧持仓还没到时是骨架，不是「暂无持仓」：见 live.tsx 的 positionsLoaded。
              Skeleton, not "no positions", until the first frame; see positionsLoaded. */}
          {/* 数据连接中断、手上是旧数据（或兜底副本）：列表上方说清楚不是最新。
              Link down with old (or fallback) rows on screen: say they aren't current. */}
          {visiblePositions.length > 0 && (positionsUnavailable || hasStalePositions(visiblePositions)) && (
            <PositionsStaleBanner className="mt-3" />
          )}
          {visiblePositions.length === 0 && !positionsLoaded ? (
            <div className={isPhone ? 'pos-mlist' : 'mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3'} aria-busy="true">
              {[0, 1].map((i) => (
                <div key={i} className="skeleton" style={{ height: isPhone ? 168 : 190, borderRadius: 'var(--r-lg)' }} aria-hidden="true" />
              ))}
            </div>
          ) : visiblePositions.length === 0 && positionsUnavailable ? (
            // 读不到 ≠ 没有持仓：不说「暂无持仓」，说清楚是连接中断、单子还在。
            // Can't read is not "no positions": say the link is down and the trades are still there.
            <div className="ord-ghost" role="status">
              <div className="ord-ghost-t">—</div>
              <div className="ord-ghost-b">
                <b>{t('orders.linkDown')}</b>
                <p>{t('orders.linkDownHint')}</p>
              </div>
            </div>
          ) : visiblePositions.length === 0 ? (
            // 与订单页签的空状态同形（.ord-ghost），并给两个入口：空列表要告诉人下一步去哪。
            // Same shape as the orders tab's empty state (.ord-ghost), plus two ways forward.
            <div className="ord-ghost">
              <div className="ord-ghost-t">0.00</div>
              <div className="ord-ghost-b">
                <b>{t('orders.noPositions')}</b>
                <p>{t('orders.noPositionsHint')}</p>
                <p className="ord-ghost-links">
                  <Link to="/app">{t('orders.goSignals')} →</Link>
                  <Link to="/charts">{t('orders.goCharts')} →</Link>
                </p>
              </div>
            </div>
          ) : isPhone ? (
            <div className="pos-mlist">
              {visiblePositions.map((p, i) => (
                <PositionCard key={positionKey(p, i)} position={p} onActionDone={showToast} mobile
                              externalClosing={p.ticket != null && bulkClosing.has(p.ticket)} />
              ))}
            </div>
          ) : (
            <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {visiblePositions.map((p, i) => (
                <PositionCard key={positionKey(p, i)} position={p} onActionDone={showToast}
                              externalClosing={p.ticket != null && bulkClosing.has(p.ticket)} />
              ))}
            </div>
          )}

          {confirmCloseAll && (
            <ConfirmModal
              title={t('orders.closeAll.title')}
              message={t('orders.closeAll.msg', {
                account: accountLabel || (selectedLogin ?? ''),
                count: visiblePositions.length,
                pnl: `${posSummary.pnl >= 0 ? '+' : ''}${posSummary.pnl.toFixed(2)}`,
              })}
              confirmLabel={t('orders.closeAll.confirm')}
              danger
              busy={closingAll}
              onConfirm={doCloseAll}
              onCancel={() => setConfirmCloseAll(false)}
            />
          )}
        </>
      )}
    </>
  )
}

export default function OrdersPage() {
  const { t, i18n } = useTranslation()
  const { user, refreshUser } = useAuth()
  const { orders, accounts, upsertOrder, closedTradeTick, wsConnected } = useLive()
  // gateway 账号不落库券商名，账户横条的券商列回落到合作券商名（与绑定页一致）
  // Gateway rows don't store a company; the account bar's broker falls back to
  // the partner broker name, matching the bind page.
  const { name: brokerName } = usePartnerBroker()
  // 停留时长按种类（成功 3 秒 / 信息 4 秒 / 错误 6 秒），见 utils/useToastState。
  // showToast 是稳定引用（useCallback []）：它作为 onActionDone 传给每张持仓卡，PositionCard
  // 已 memo，每次渲染换一个新函数会让所有卡跟着重渲染。
  // 平仓 / 改单 / 撤单只可能改变订单行：回执由各动作直接 upsertOrder 并入本地列表，
  // 持仓与挂单随 WS 推送，这里不再重拉 /orders。
  // Durations per kind (success 3s / info 4s / error 6s), see utils/useToastState.
  // showToast is stable (useCallback []): it goes to every position card as onActionDone and
  // PositionCard is memoized, so a fresh function per render would re-render every card.
  // Close / modify / cancel can only change order rows: each action merges its receipt with
  // upsertOrder, positions and pending orders ride the WS, so no /orders refetch here.
  const { toast, showToast } = useToastState()
  const tabsHintRef = useOverflowHint<HTMLDivElement>()
  const [cancellingId, setCancellingId] = useState<string | null>(null)

  const [statusF, setStatusF] = useState<StatusFilter>('ALL')
  const [symbolF, setSymbolF] = useState('')
  // 切进日期区间时把状态 / 品种筛选清回默认：那两个在服务端分页下只作用于当前页，
  // 留着值会让页面与分页器互相矛盾（见筛选条上的说明）。
  // Reset the status/symbol filters when switching into a date range: they only
  // apply to the current server page there, which contradicts the pager.
  const clearRowFilters = () => { setStatusF('ALL'); setSymbolF('') }

  // 全页只有一个账号选择器：页头选中的账号同时决定账户横条、持仓、胜率卡、
  // 纪律分、已平仓明细和操作记录。以前账户卡和绩效区各有一套，点了上面那套
  // 发现下面数字没变，很容易误解成数据不对。声明放在最前面，因为下面的订单
  // 请求和各处派生值都要用它。
  // One account selector for the whole page: the header choice drives the
  // account bar, positions, win-rate card, closed trades and
  // the activity log alike. Previously the account card and the performance
  // section each had their own, so clicking one left the other's numbers
  // unchanged — easy to misread as bad data. Declared first because the order
  // fetch and several derived values below depend on it.
  //
  // 记住用户最后点的账号（按用户存后端、跨设备），下次进来默认还是它。只在用户点击时写入；
  // 下面那条"选中的账号不在列表里就回落"是代码纠正状态，不写记忆（与 useLastAccount 同一原则）。
  // Remembers the last clicked account (server-side per user); written only on an explicit click,
  // the fallback below never writes, so a transient dropout can't erase the preference.
  // 2026-12-04 起与下单 / 行情图表共用 trade.lastAccount：在图表用哪个账户交易，
  // 这里就默认显示哪个；这里点了哪个，图表也默认用哪个。
  // Since 2026-12-04 this shares trade.lastAccount with the order ticket / charts page,
  // so the account last traded on the chart opens here, and a pick here becomes the chart's default.
  const { lastLogin: rememberedLogin, rememberAccount } = useLastAccount()
  const [selectedLogin, setSelectedLogin] = useState<string | null>(() => rememberedLogin || null)
  const touchedRef = useRef(false)
  const chooseLogin = (login: string) => { touchedRef.current = true; setSelectedLogin(login); rememberAccount(login) }
  useEffect(() => {
    if (accounts.length === 0) return
    const remembered = rememberedLogin && accounts.some((a) => a.login === rememberedLogin) ? rememberedLogin : null
    if (selectedLogin === null || !accounts.some((a) => a.login === selectedLogin)) {
      setSelectedLogin(remembered ?? accounts[0].login)
    } else if (!touchedRef.current && remembered && remembered !== selectedLogin) {
      // 记忆从云端晚到（新设备没本地缓存）：用户还没点过就补应用
      // Memory arriving late from the cloud (fresh device): apply it if the user hasn't clicked yet
      setSelectedLogin(remembered)
    }
  }, [accounts, selectedLogin, rememberedLogin])
  // 记忆在别处（图表下单）改了：跟过去 / the memory changed elsewhere (chart ticket): follow it
  useEffect(() => {
    if (rememberedLogin && accounts.some((a) => a.login === rememberedLogin)) setSelectedLogin(rememberedLogin)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rememberedLogin])
  const activeAccount = accounts.find((a) => a.login === selectedLogin) ?? accounts[0]

  // 手机 / 桌面渲染不同的账号区与持仓形态（见文件头注释）
  // Phone and desktop render different account blocks and position shapes (see header comment)
  const isPhone = useIsPhone()

  // 读写都走 safeStorage：裸 localStorage 的属性访问在隐私模式 / 站点数据被禁用
  // 时会抛 SecurityError，而这里的读发生在 useState 的初始化器里（渲染路径上），
  // 抛出来就是整页错误卡。读不到退回默认页签，写不进只是刷新后不记得停在哪个
  // 页签——都远好过看不到订单。见 utils/safeStorage.ts 的开头。
  // Both sides go through safeStorage: a bare localStorage property access throws
  // SecurityError in private mode or with site data blocked, and the read here
  // runs inside a useState initialiser (on the render path), so a throw is a
  // full-page error card. A failed read falls back to the default tab and a
  // failed write merely forgets which tab you were on — both far better than
  // not seeing your orders. See utils/safeStorage.ts.
  // 别的页面可以带着 `state.tab` 跳过来指定落在哪个页签（跟信号下完单之后就是这么
  // 跳的）。它只覆盖**这一次进入**：随后 setTab 照常写 localStorage，所以用户的
  // 长期选择不会被一次跳转改掉——「带我去看这一笔」不该等于「以后都从这儿开始」。
  // Another page can navigate here with `state.tab` to land on a specific tab (that is
  // how placing from a signal arrives). It overrides this entry only; later setTab calls
  // still persist normally, so a one-off jump never rewrites the user's standing choice.
  const jumpTab = (useLocation().state as { tab?: OrdersTab } | null)?.tab
  const personaOn = !!user?.personaVisible
  const tabs = useMemo(() => (personaOn ? TABS : TABS.filter((k) => k !== 'persona')), [personaOn])
  const [tab, setTab] = useState<OrdersTab>(() => {
    if (jumpTab && tabs.includes(jumpTab)) return jumpTab
    const saved = readStorage(TAB_STORAGE_KEY)
    return tabs.includes(saved as OrdersTab) ? (saved as OrdersTab) : 'positions'
  })
  // 开关被关掉时，停在交易人格页签上的人退回持仓。/ If the switch goes off, fall back to positions.
  useEffect(() => { if (!tabs.includes(tab)) setTab('positions') }, [tabs, tab])
  useEffect(() => { writeStorage(TAB_STORAGE_KEY, tab) }, [tab])

  // 操作记录：每页 10 条。不设日期筛选时用 useLive().orders（WS 实时更新、秒级
  // 新鲜，覆盖最近约 100 条），在本地按 10 条一页切片——下单/成交能即时看到，
  // 翻页也不发请求。一旦设了日期区间，改成向后端按 offset/limit(=10) 请求那段
  // 历史（可翻到实时那 100 条之外的旧单），不影响实时跟踪用的那份 orders 状态。
  // Activity log: 10 rows per page. With no date filter it uses
  // useLive().orders (WS-live, always fresh, ~latest 100) and client-slices by
  // 10 — new fills show instantly and paging costs no request. Once a date
  // range is set it switches to a backend fetch (offset/limit=10) for that
  // window, reaching history beyond the live 100, without touching the orders
  // state used for real-time tracking.
  const ORDERS_PAGE_SIZE = 10
  const [sinceF, setSinceF] = useState('')
  const [untilF, setUntilF] = useState('')
  const [page, setPage] = useState(0)
  const [serverOrders, setServerOrders] = useState<Order[] | null>(null)
  const [serverTotal, setServerTotal] = useState(0)
  const [pageLoading, setPageLoading] = useState(false)
  const dateFilterActive = !!sinceF || !!untilF

  useEffect(() => {
    if (!dateFilterActive) { setServerOrders(null); return }
    let alive = true
    setPageLoading(true)
    // until 传"选中截止日 + 1 天"的零点，让用户选的截止日本身也算在内
    // (后端用 < 而非 <=)。/ pass "selected end date + 1 day" at midnight so
    // the picked end date itself is included (backend uses < not <=).
    const untilParam = untilF
      ? new Date(new Date(untilF + 'T00:00:00Z').getTime() + 24 * 3600 * 1000).toISOString()
      : undefined
    orderApi.list({
      limit: ORDERS_PAGE_SIZE,
      offset: page * ORDERS_PAGE_SIZE,
      since: sinceF ? `${sinceF}T00:00:00Z` : undefined,
      until: untilParam,
      login: selectedLogin ?? undefined,
    })
      .then((r) => { if (alive) { setServerOrders(r.orders); setServerTotal(r.total) } })
      .catch(() => { if (alive) { setServerOrders([]); setServerTotal(0) } })
      .finally(() => { if (alive) setPageLoading(false) })
    return () => { alive = false }
  }, [dateFilterActive, page, sinceF, untilF, selectedLogin])

  // 账号过滤分两条路：设了日期筛选走后端（login 参数，见上），否则在实时集合上
  // 本地过滤。两条路都限定在选中的那个账号内，页码统计也跟着走。
  // Account filtering takes two paths: with a date filter the backend does it
  // (login param, above); otherwise filter the live set locally. Both stay
  // within the selected account, and the page counts follow suit.
  const baseOrders = useMemo(() => {
    const source = dateFilterActive ? (serverOrders ?? []) : orders
    if (dateFilterActive || !selectedLogin) return source
    return source.filter((o) => String(o.mt5Login ?? '') === String(selectedLogin))
  }, [dateFilterActive, serverOrders, orders, selectedLogin])

  const isPro = user?.plan === 'PRO'

  useEffect(() => {
    refreshUser()                        // 每次进入页面刷新 plan，确保管理员升级后即时生效
  }, [])

  // 已平仓明细一次拉全（接口不分页），按页头选中的账号在前端过滤——与胜率卡、
  // 纪律分用的是同一份数据源，所以数字和明细永远对得上。
  // 2026-11-24：已平仓明细按页头选中的账号向后端取、可以一直往前翻（utils/useClosedTrades）。
  // 以前是一次取「所有账号合计最新 200 条」再在这里按账号筛，一个账号平仓多就把另一个账号
  // 的记录挤掉。
  // 只在「绩效」页签才拉：唯一的消费者是那个页签里的 ClosedTradesList，停在持仓页签却定时
  // 拉已平仓明细纯属浪费。
  // Closed trades are fetched for the header's account and paged with no cap
  // (utils/useClosedTrades). They used to be the newest 200 legs across every account,
  // filtered here, so a busy account crowded the others out. Only fetched while the
  // Performance tab is showing — its ClosedTradesList is the sole consumer.
  const closed = useClosedTrades(selectedLogin, {
    enabled: tab === 'performance',
    tick: closedTradeTick,
    wsConnected,
  })
  const trades = closed.trades

  // 后端已经按账号给了；这层筛选只为新旧版本交错的那一小段时间（新前端 + 还没更新的后端
  // 会忽略 login 参数，返回全部账号）。
  // The backend already scopes by account; this guards the deploy window where an older
  // backend ignores `login` and returns every account.
  const visibleTrades = useMemo(() => {
    if (!trades) return trades
    return selectedLogin ? trades.filter((tr) => tr.mt5Login === selectedLogin) : trades
  }, [trades, selectedLogin])

  // 分享卡：单笔战报（平仓明细里点分享）与月度成绩单（本月 / 上月）。收益率一律向后端取收益榜同口径的值，
  // 不在前端估算；取不到就不显示百分比。月份按 UTC 自然月，与月榜周期一致。
  // Share cards: single trade (Share in the closed list) and monthly report (this / last month). Returns
  // always come from the backend on the return board's definition, never estimated here; UTC months match the board.
  const [share, setShare] = useState<ShareSpec | null>(null)
  const shareTrade = (row: PositionRow) => setShare({
    type: 'A',
    variants: [{ key: row.key, label: '', input: { trade: tradeCard(t, row) } }],
    enhance: async (inp) => {
      if (!inp.trade) return inp
      const [path, pct] = await Promise.all([
        loadTradePath(row).catch(() => null),
        loadTradeReturn(row.legs[0]?.mt5Login, row).catch(() => null),
      ])
      return { trade: { ...inp.trade, ...(path ? { path } : {}), pct } }
    },
  })
  const monthVariants = useMemo(() => {
    if (!visibleTrades?.length) return []
    const now = new Date()
    const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
    return [
      { key: 'this', label: t('share.thisMonth'), m: monthCard(visibleTrades, now.getUTCFullYear(), now.getUTCMonth() + 1) },
      { key: 'last', label: t('share.lastMonth'), m: monthCard(visibleTrades, prev.getUTCFullYear(), prev.getUTCMonth() + 1) },
    ].filter((v) => v.m).map((v) => ({ key: v.key, label: v.label, input: { month: v.m! } }))
  }, [visibleTrades, t])
  const monthEnhance = async (inp: { month?: import('../components/share/cardData').MonthCard }) =>
    inp.month ? { month: await loadMonthOfficial(selectedLogin ?? undefined, inp.month).catch(() => inp.month!) } : inp

  // 品种搜索框按用户看到的名字来，BTCUSD 展示成 BTCUSDT 后，搜索框也得认
  // "BTCUSDT" 才能搜出那些行，不能只匹配后端原始的 BTCUSD 字符串。
  // The symbol search box should match what the user actually sees — now
  // that BTCUSD displays as BTCUSDT, typing "BTCUSDT" must still find
  // those rows, not just the raw backend BTCUSD string.
  const symbolQuery = symbolF.trim().toLowerCase()
  const matchesSymbol = (o: Order) =>
    !symbolQuery || o.symbol.toLowerCase().includes(symbolQuery) || displaySymbol(o.symbol).toLowerCase().includes(symbolQuery)

  const filteredOrders = useMemo(() => {
    return baseOrders.filter((o) => {
      if (statusF !== 'ALL' && orderLogBucket(o) !== statusF) return false
      return matchesSymbol(o)
    })
  }, [baseOrders, statusF, symbolQuery])

  // 状态筛选芯片上的计数：按品种筛完、还没按状态筛的那一份来数。日期筛选时集合
  // 在服务端分页，前端只拿到一页，数不出全量——那时不显示计数。
  // Counts on the status chips come from the set after the symbol filter but
  // before the status filter. Under a date filter the set is server-paged and
  // only one page is here, so no counts are shown.
  const statusCounts = useMemo(() => {
    if (dateFilterActive) return null
    const c: Partial<Record<StatusFilter, number>> = { ALL: 0 }
    for (const o of baseOrders) {
      if (!matchesSymbol(o)) continue
      c.ALL = (c.ALL ?? 0) + 1
      const b = orderLogBucket(o)
      c[b] = (c[b] ?? 0) + 1
    }
    return c
  }, [baseOrders, symbolQuery, dateFilterActive])

  // 状态/品种筛选变化时回到第一页，避免停在一个筛选后已不存在的页码上。
  // 日期筛选的回第一页放在各自的 onChange 里同步做（见下方日期输入框），这样切到
  // 服务端分页时不会先按旧页码多发一次请求。
  // Reset to page 0 when the status/symbol filters change. Date-filter
  // resets happen synchronously in their own onChange handlers (see the date
  // inputs below) so switching into server pagination doesn't fire an extra
  // request at the stale page first.
  useEffect(() => { setPage(0) }, [statusF, symbolF, selectedLogin])

  // 分页派生：日期筛选时服务端每页只取 10 条（serverTotal 为该区间总数）；否则在
  // 实时集合上本地切 10 条一页。safePage 夹紧，防止数据刷新后停在越界页码。
  // Pagination: with a date filter the server returns 10 per page (serverTotal
  // is the range total); otherwise slice the live set locally, 10 per page.
  // safePage clamps so a live refresh can't leave us on an out-of-range page.
  const totalPages = dateFilterActive
    ? Math.max(1, Math.ceil(serverTotal / ORDERS_PAGE_SIZE))
    : Math.max(1, Math.ceil(filteredOrders.length / ORDERS_PAGE_SIZE))
  const safePage = Math.min(page, totalPages - 1)
  const visibleOrders = dateFilterActive
    ? filteredOrders
    : filteredOrders.slice(safePage * ORDERS_PAGE_SIZE, safePage * ORDERS_PAGE_SIZE + ORDERS_PAGE_SIZE)
  const pageTotal = dateFilterActive ? serverTotal : filteredOrders.length
  // 回执单只在这次打开 App 后第一次出现时错峰进场；翻页、切回交易页、实时推来的新单都
  // 直接出现。新单的「新」由印章动画表达（.ord-stamp.land），不靠整张单进场。
  // Slips stagger in only the first time they appear this app session; page flips,
  // returning to the tab and live-pushed orders appear at once. A new order's "new"
  // is carried by the stamp animation (.ord-stamp.land), not a slip entrance.
  const slipReveal = useFirstReveal(visibleOrders.length > 0, 'orders-slips')

  // 回执单按日分组（UTC+8）：今天 / 昨天 / MM-DD 周几。
  // Slips grouped by day (UTC+8): today / yesterday / MM-DD weekday.
  const dayGroups = useMemo(() => {
    const now = new Date()
    const todayKey = dayKeyOf(now)
    const yesterdayKey = dayKeyOf(new Date(now.getTime() - 86_400_000))
    const locale = LOCALE_TAG[currentLang()]
    const groups: { key: string; label: string; sub: string; items: Order[] }[] = []
    for (const o of visibleOrders) {
      const d = parseIso(o.createdAt)
      const key = dayKeyOf(d)
      let g = groups[groups.length - 1]
      if (!g || g.key !== key) {
        const md = key.slice(5)
        const weekday = d.toLocaleDateString(locale, { timeZone: TZ, weekday: 'short' })
        g = key === todayKey
          ? { key, label: t('orders.day.today'), sub: `${md} ${weekday}`, items: [] }
          : key === yesterdayKey
            ? { key, label: t('orders.day.yesterday'), sub: `${md} ${weekday}`, items: [] }
            : { key, label: md, sub: weekday, items: [] }
        groups.push(g)
      }
      g.items.push(o)
    }
    return groups
  }, [visibleOrders, i18n.language, t])

  // 印章落下的动画只在状态真的变了（WS 推来回执）时播一次：记住每条上次渲染的
  // 状态，本次不同就给印章加 land。首屏没有"上次"，所以不播。
  // The stamp-drop animation plays only when a status actually changed (a
  // receipt arrived over WS): remember each order's last rendered status and
  // mark the stamp when it differs. First paint has no "last", so nothing plays.
  const seenStatus = useRef<Map<string, OrderStatus>>(new Map())
  const landed = new Set<string>()
  for (const o of visibleOrders) {
    const prev = seenStatus.current.get(o.id)
    if (prev && prev !== o.status) landed.add(o.id)
  }
  useEffect(() => {
    for (const o of visibleOrders) seenStatus.current.set(o.id, o.status)
  })

  // 撤单同样是不可逆动作，却是全站唯一没有二次确认的那个（全平有 ConfirmModal、
  // 拖动改止损有确认框、图表页的部分平仓与撤单 2026-09-19 也补齐了）。
  // Cancelling is irreversible too and was the last such action with no confirm
  // step (full close, drag-to-modify and the charts dock all ask first).
  const [confirmCancel, setConfirmCancel] = useState<Order | null>(null)

  const doCancel = async (id: string) => {
    setCancellingId(id)
    try {
      const res = await orderApi.cancel(id)
      upsertOrder(res)
      showToast(t('orders.cancelSent'), 'info')
    } catch (e) {
      showToast(e instanceof Error ? localizeApiError(e.message) : t('charts.dock.cancelFailed'), 'error')
    } finally {
      setCancellingId(null)
    }
  }

  const accountLabel = activeAccount
    ? `${activeAccount.login} · ${activeAccount.company || (activeAccount.source === 'gateway' ? brokerName : '')}`.replace(/ · $/, '')
    : ''

  // 一张回执单 / one receipt slip
  const renderSlip = (o: Order, i: number) => {
    const meta = symbolMeta(baseSymbol(o.symbol))
    const shown = displaySymbol(o.symbol)
    const zhName = t(`signals.symbolNames.${baseSymbol(o.symbol)}`, { defaultValue: '' })
    // 后端将来若加了新状态，前端没跟上时显示原始状态码，而不是把 i18n 键名打出来。
    // If the backend adds a status the frontend hasn't caught up with, show the raw
    // code rather than printing the i18n key path.
    const act = o.action ?? 'ORDER'
    // 平仓 / 改单 / 撤挂单成功在后端也记作 FILLED，但对用户来说那不是「成交」——撤掉一张
    // 挂单显示「已成交」会让人以为它触发了（体验报告 M4）。按动作换成各自的完成语。
    // A successful close / modify / cancel is stored as FILLED too, but "filled" misleads
    // there — a cancelled pending order reading "Filled" looks triggered (QA report M4).
    const doneCode = o.status === 'FILLED' ? DONE_STAMP[act] : undefined
    const stamp = doneCode ?? o.status
    const statusLabel = doneCode
      ? t(`orders.statusDone.${act}`, { defaultValue: doneCode })
      : t(`orders.status.${o.status}`, { defaultValue: o.status })
    const bad = o.status === 'REJECTED' || o.status === 'FAILED'
    const msg = o.message ? localizeApiError(o.message) : o.status === 'PENDING' ? t('orders.awaitingReceipt') : null
    const price = o.filledPrice != null ? priceParts(o.filledPrice) : null
    // 改持仓的止损止盈没有自己的成交单号（库里记 0），回执上显示被改的那笔持仓的单号，
    // 与改挂单、撤挂单一致，不再是「–」。
    // A position SL/TP change has no deal ticket of its own (stored as 0): show the ticket of
    // the position it changed, as modify / cancel pending already do, instead of "–".
    const slipTicket = o.mt5Ticket || (act === 'MODIFY' ? o.ticket : null) || null
    return (
      <article key={o.id} className={`ord-slip${slipReveal ? ' is-in' : ''}`} data-status={o.status} style={{ '--i': Math.min(i, 5) } as CSSProperties}>
        <div className="ord-stub">
          <div className="ord-stub-t">{clockOf(o.createdAt)}</div>
          {/* 本地库里有少量旧行 action 是 'OPEN'（不在 OrderAction 枚举里），
              兜底成「开仓」而不是把 i18n 键名原样打出来。
              A few legacy rows carry action 'OPEN' (outside the OrderAction
              enum); fall back to "Open" rather than printing the raw i18n key. */}
          <div className="ord-stub-a">
            {t(`orders.action.${o.action ?? 'ORDER'}`, { defaultValue: t('orders.action.ORDER') })}
          </div>
        </div>
        <div className="ord-body">
          <div className="ord-ident">
            <span className="sym-ava" style={{ background: meta.color + '33', color: meta.ink }}>{meta.letter}</span>
            <span className="ord-name">{shown}</span>
            {zhName && zhName !== shown && <span className="ord-zh">{zhName}</span>}
            <span className={`tag ${o.side === 'BUY' ? 'bg-up/15 text-up' : 'bg-down/15 text-down'}`}>
              {o.side === 'BUY' ? t('common.buy') : t('common.sell')}
            </span>
            {/* 反向信号单：与下单弹窗里「反向信号」同一个琥珀色。
                Reverse-signal order, in the same amber as the order sheet's reverse option. */}
            {o.reverse && (
              <span className="tag ord-rev" title={t('orders.reverseHint')}>{t('orders.reverse')}</span>
            )}
            {/* 全平 / 改单 / 撤挂单的指令行不带手数（存的是 0），不再显示「0 手」。
                Full-close / modify / cancel rows carry no volume (stored as 0): no "0 lots". */}
            {o.volume > 0 ? (
              <span className="ord-vol">{fmtLots(o.volume)}<small>{t('positions.lots')}</small></span>
            ) : act === 'CLOSE' ? (
              <span className="ord-vol">{t('orders.fullClose')}</span>
            ) : null}
          </div>
          {msg && <div className={`ord-msg ${bad ? 'bad' : ''}`}>{msg}</div>}
        </div>
        <div className="ord-price">
          <div className="ord-k">{t('orders.colPrice')}</div>
          <div className={`ord-v ${price ? '' : 'none'}`}>
            {price ? <>{price.int}{price.frac != null && <>.<span className="frac">{price.frac}</span></>}</> : EMPTY}
          </div>
        </div>
        <div className="ord-tk">
          <div className="ord-k">{t('orders.colTicket')}</div>
          <div className={`ord-v ${slipTicket ? '' : 'none'}`}>{slipTicket ? `#${slipTicket}` : EMPTY}</div>
        </div>
        <div className="ord-stampcell">
          {o.status === 'PENDING' && (
            <button
              type="button"
              onClick={() => setConfirmCancel(o)}
              disabled={cancellingId === o.id}
              className="btn rounded-control border border-down/40 bg-down/10 text-down hover:bg-down/20"
            >
              {cancellingId === o.id ? t('orders.cancelling') : t('common.cancel')}
            </button>
          )}
          <span key={o.status} className={`ord-stamp ${landed.has(o.id) ? 'land' : ''}`}>
            {stamp}
            {statusLabel.toUpperCase() !== stamp && (
              <>
                <i />
                <span className="zh">{statusLabel}</span>
              </>
            )}
          </span>
        </div>
      </article>
    )
  }

  // 日期筛选请求中的骨架：贴合回执单的形状 / date-filter loading: slip-shaped skeletons
  const skeletonSlips = (
    <div className="ord-slips mt-5">
      {[0, 1, 2].map((i) => (
        <article key={i} className="ord-slip skel" aria-hidden>
          <div className="ord-stub"><span className="skeleton" style={{ display: 'block', width: 64, height: 14 }} /><span className="skeleton" style={{ display: 'block', width: 28, height: 10, marginTop: 10 }} /></div>
          <div className="ord-body"><span className="skeleton" style={{ display: 'block', width: '46%', height: 16 }} /></div>
          <div className="ord-price"><span className="skeleton" style={{ display: 'block', width: 80, height: 14, marginLeft: 'auto' }} /></div>
          <div className="ord-tk"><span className="skeleton" style={{ display: 'block', width: 70, height: 12, marginLeft: 'auto' }} /></div>
          <div className="ord-stampcell"><span className="skeleton" style={{ display: 'block', width: 104, height: 26, borderRadius: 4 }} /></div>
        </article>
      ))}
    </div>
  )

  // 页签条在这里建好、作为节点交给 LiveBook：LiveBook 随行情重渲染时它是同一个元素，
  // React 直接跳过，不会每 0.3 秒重建四个按钮。
  // The tab bar is built here and handed to LiveBook as a node: when LiveBook re-renders
  // with the market it is the same element, so React skips it instead of rebuilding four
  // buttons every 0.3s.
  // Tab 导航 / tab navigation
  const tabsNav = (
    <div ref={tabsHintRef} className="seg-tabs mb-4 md:mb-6" role="tablist" onKeyDown={onRovingKeyDown}>
      {tabs.map((key) => (
        <button
          key={key}
          role="tab"
          aria-selected={tab === key}
          tabIndex={tab === key ? 0 : -1}
          onClick={() => setTab(key)}
          className={tab === key ? 'on' : ''}
        >
          {t(`orders.tab.${key}`)}
        </button>
      ))}
    </div>
  )

  return (
    <div>
      <h1 className="sr-only">{t('nav.orders')}</h1>
      {/* 页头：全站统一的 PageHead，右侧是全页统一的账号切换器。原来这页自带一套
          「等宽大写眉题 + 42px 标题 + 光谱线」，2026-09-08 统一掉。
          Page head: the site-wide PageHead with the page-wide account switcher on
          the right. This page used to carry its own mono-caps eyebrow, 42px title
          and spectral rule; unified 2026-09-08. */}
      {/* 2026-11-02 起去掉标题与副题（界面精简），页头只剩桌面账号切换器。
          Since 2026-11-02 the title and subtitle are gone (UI trim); only the desktop account switcher remains. */}
      {!isPhone && accounts.length > 1 && <PageHead
        className="ord-head"
        actions={(
          <div className="ord-accts" role="tablist" onKeyDown={onRovingKeyDown}>
            {accounts.map((a) => (
              <button
                key={a.login}
                type="button"
                role="tab"
                aria-selected={a.login === selectedLogin}
                tabIndex={a.login === selectedLogin ? 0 : -1}
                onClick={() => chooseLogin(a.login)}
                className={`ord-acct ${a.login === selectedLogin ? 'on' : ''} ${a.online ? 'online' : ''}`}
              >
                <span className="ord-acct-dot" />
                {a.login}
                {a.balance != null && <span className="ord-acct-bal">{money2(a.balance)}</span>}
              </button>
            ))}
          </div>
        )}
      />}

      <LiveBook
        tab={tab}
        isPhone={isPhone}
        accounts={accounts}
        activeAccount={activeAccount}
        selectedLogin={selectedLogin}
        chooseLogin={chooseLogin}
        brokerName={brokerName}
        accountLabel={accountLabel}
        showToast={showToast}
        tabsNav={tabsNav}
        onboarding={<OnboardingCard />}
      />

      {/* 智能风控（原自动仓位管理）：每用户一条的全局配置（AutoManageSettings 的 user_id
          上有 unique 约束），不跟随账号选择器，所以保留作用范围说明。
          Smart risk (formerly auto position management): one per-user config (unique on
          AutoManageSettings.user_id) that does not follow the account selector, so the
          scope note stays. */}
      {tab === 'risk' && <AutoManageCard isPro={isPro} scopeHint={t('orders.autoManageScopeHint')} />}

      {/* 交易人格：按用户算（全部实盘账号），不跟随页头的账号选择。
          Trading persona: per user (all real accounts), independent of the account selector. */}
      {tab === 'persona' && (
        <Suspense fallback={<SkeletonCard />}>
          <PersonaPage />
        </Suspense>
      )}

      {/* 绩效分析：净盈亏 / 胜率 / 品种盈亏 + 已平仓明细，都跟着页头选中的账号
          （纪律分已于 2026-09-07 整体撤销）/ Performance: net P&L, win rate, P&L by
          symbol and the closed-trade list, all following the account selected in
          the page head (the discipline score was withdrawn on 2026-09-07) */}
      {tab === 'performance' && (
        <>
          <PerformanceSummary login={selectedLogin ?? undefined} accountLabel={accountLabel} />
          {monthVariants.length > 0 && (
            <div className="mt-3 flex justify-end">
              <button type="button" onClick={() => setShare({ type: 'C', variants: monthVariants, enhance: monthEnhance })}
                className="inline-flex items-center gap-1.5 rounded-control bg-prism-600/20 px-3 py-1.5 text-xs font-semibold text-prism-300 transition hover:bg-prism-600/30">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7" /><path d="M16 6l-4-4-4 4" /><path d="M12 2v13" /></svg>
                {t('share.monthButton')}
              </button>
            </div>
          )}
          <ClosedTradesList
            trades={visibleTrades}
            onShare={shareTrade}
            resetKey={selectedLogin}
            total={closed.totalPositions}
            hasMore={closed.hasMore}
            loadingMore={closed.loadingMore}
            onLoadMore={closed.loadMore}
          />
          <ShareSheet spec={share} onClose={() => setShare(null)} />
        </>
      )}

      {/* 操作记录：只列选中账号的指令，一行一张回执单 /
          Activity log: scoped to the selected account, one receipt slip per order */}
      {tab === 'activity' && (
        <>
          {/* 筛选条：状态芯片（带计数）+ 品种 + 日期区间 / filter bar */}
          <div className="ord-tb">
            <div className="ord-chips" role="tablist" aria-label={t('orders.filterStatus')} onKeyDown={onRovingKeyDown}>
              {visibleStatusFilters(statusCounts, statusF).map((s) => (
                <button
                  key={s}
                  type="button"
                  role="tab"
                  aria-selected={statusF === s}
                  tabIndex={statusF === s ? 0 : -1}
                  onClick={() => setStatusF(s)}
                  // 日期筛选下后端只回当前这一页（orderApi.list 不接受 status /
                  // symbol 参数），再在这 10 条上本地过滤就会出现「页面上只剩 2 行、
                  // 分页器却写着共 137 条 / 14 页，翻下一页又是随机几行」，用户会以
                  // 为数据丢了。两个筛选因此在日期区间下禁用（切进去时一并清空），
                  // 而不是留着给出一个自相矛盾的画面。
                  // Under a date filter the backend returns one page only
                  // (orderApi.list takes no status/symbol), so filtering those 10
                  // rows locally left 2 rows under a pager claiming "137 items /
                  // 14 pages". Both filters are therefore disabled (and cleared)
                  // while a date range is set, rather than contradicting the pager.
                  disabled={dateFilterActive}
                  className={`ord-chip ${statusF === s ? 'on' : ''} ${dateFilterActive ? 'opacity-40' : ''}`}
                >
                  {s === 'ALL' ? t('signals.all') : t(`orders.status.${s}`)}
                  {statusCounts && statusCounts[s] != null && <b>{statusCounts[s]}</b>}
                </button>
              ))}
            </div>
            <div className="ord-tb-r">
              {/* 同上：日期区间下这个框也禁用，见状态芯片处的说明。
                  Disabled under a date range as well; see the status chips. */}
              <input
                value={symbolF}
                onChange={(e) => setSymbolF(e.target.value)}
                placeholder={t('orders.symbolPlaceholder')}
                aria-label={t('orders.filterSymbol')}
                disabled={dateFilterActive}
                className={`input ord-in-sym w-36 ${dateFilterActive ? 'opacity-40' : ''}`}
              />
              <div className="ord-tb-dates">
                <input
                  type="date"
                  value={sinceF}
                  max={untilF || undefined}
                  aria-label={t('orders.filterFrom')}
                  onChange={(e) => { setSinceF(e.target.value); clearRowFilters(); setPage(0) }}
                  className="input"
                />
                <span className="ord-tb-sep">–</span>
                <input
                  type="date"
                  value={untilF}
                  min={sinceF || undefined}
                  aria-label={t('orders.filterTo')}
                  onChange={(e) => { setUntilF(e.target.value); clearRowFilters(); setPage(0) }}
                  className="input"
                />
              </div>
              {dateFilterActive && (
                <button
                  type="button"
                  onClick={() => { setSinceF(''); setUntilF(''); setPage(0) }}
                  className="btn btn-ghost h-8 px-3 text-xs"
                >
                  {t('orders.clearDateFilter')}
                </button>
              )}
            </div>
          </div>

          {/* 禁用需要配一句说明。此前状态芯片与品种框在日期区间下只是变灰、不可点，
              没有任何文字告诉人为什么——而灰掉的控件最常见的解读是"坏了"，不是
              "这个组合不支持"。disabled 元素在 Chrome 上不派发鼠标事件，title 提示
              根本弹不出来，所以必须是一行可见的文字。
              role="status" 让读屏在切进日期区间时把这句话读出来，否则视障用户只会
              发现焦点跳过了那几个控件。
              A disabled control needs a sentence next to it. The status chips and
              symbol box merely greyed out under a date range with nothing saying
              why — and a greyed control reads as "broken" far more often than as
              "unsupported combination". A title tooltip cannot work here: Chrome
              dispatches no mouse events on disabled elements, so it has to be
              visible text. role="status" makes a screen reader announce it when
              the date range goes on, otherwise those controls just silently drop
              out of the tab order. */}
          {dateFilterActive && (
            <p role="status" className="mt-2 text-xs text-neutral-500">
              {t('orders.filterDisabledUnderDate')}
            </p>
          )}

          {pageLoading && visibleOrders.length === 0 ? (
            skeletonSlips
          ) : visibleOrders.length === 0 ? (
            <div className="ord-ghost">
              <div className="ord-ghost-t">--:--:--</div>
              <div className="ord-ghost-b">
                <b>{t('orders.empty')}</b>
                <p>{t('orders.emptyHint')}</p>
              </div>
            </div>
          ) : (
            dayGroups.map((g, gi) => {
              // 错峰序号跨日期组连续往下数（renderSlip 里再封顶 5）。以前是 gi × 10 + i：
              // 第二组从第 10 位起算，第三组要等 900ms 才开始出现。
              // The stagger index runs on across day groups (capped at 5 in renderSlip). It
              // used to be gi × 10 + i: the second group started at slot 10 and the third
              // waited 900ms before appearing.
              const start = dayGroups.slice(0, gi).reduce((n, x) => n + x.items.length, 0)
              return (
                <div key={g.key}>
                  <div className="ord-day">
                    <div className="ord-day-d">{g.label}<span>{g.sub}</span></div>
                    <div className="ord-day-n">{t('orders.day.count', { n: g.items.length })}</div>
                  </div>
                  <div className="ord-slips">
                    {g.items.map((o, i) => renderSlip(o, start + i))}
                  </div>
                </div>
              )
            })
          )}

          {/* 分页：每页 10 条。不设日期筛选时在实时集合上本地翻页（新单即时可见）；
              设了日期筛选则向后端按页请求，可翻到实时那 100 条之外的历史订单。
              Pagination: 10 per page. Without a date filter, page the live set
              locally (new orders show instantly); with a date filter, page via the
              backend, reaching history beyond the live 100. */}
          {(visibleOrders.length > 0 || dateFilterActive) && (
            <Pager
              page={safePage}
              totalPages={totalPages}
              total={pageTotal}
              loading={pageLoading}
              onPrev={() => setPage(Math.max(0, safePage - 1))}
              onNext={() => setPage(Math.min(totalPages - 1, safePage + 1))}
              className="mt-5"
            />
          )}
        </>
      )}

      {confirmCancel && (
        <ConfirmModal
          // 标题问一句、确认写动词、放弃写「保留」：以前三处都是「取消 / 关闭」，用户分不清
          // 按哪个才是撤单。被撤的是 PENDING（待执行）的平台指令，不是券商挂单，所以不叫「挂单」。
          // A question for the title, a verb to confirm, "keep" to back out: all three used to
          // read cancel / close and nobody could tell which one cancelled the order. This is a
          // PENDING platform order, not a broker pending order, hence no "pending order" wording.
          title={t('orders.cancelConfirm.title')}
          // 把要撤的那一单原样复述一遍（品种 · 方向 手数 · 单号），不另造文案。
          // Restate what's about to be cancelled; no new copy invented.
          message={`${displaySymbol(confirmCancel.symbol)} · ${confirmCancel.side === 'BUY' ? t('common.buy') : t('common.sell')} ${fmtLots(confirmCancel.volume)}${confirmCancel.mt5Ticket ? ` · #${confirmCancel.mt5Ticket}` : ''}`}
          confirmLabel={t('orders.cancelConfirm.confirm')}
          cancelLabel={t('orders.cancelConfirm.keep')}
          danger
          busy={cancellingId === confirmCancel.id}
          onConfirm={() => {
            const o = confirmCancel
            setConfirmCancel(null)
            void doCancel(o.id)
          }}
          onCancel={() => setConfirmCancel(null)}
        />
      )}

      {toast && <Toast key={toast.id} toast={toast} />}
    </div>
  )
}
