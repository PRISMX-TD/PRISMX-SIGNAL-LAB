// 交易页的小件：页签、时间和价格的写法、实时账本、手机页头 / trading page parts: tabs, time and price formats, live book, phone header
import { useMemo, useState, useRef, useEffect, type ReactNode } from 'react'
import { lazyRetry } from '../../utils/lazyRetry'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { useLive, usePositions, useAccountFunds, useAccountAdj, usePendingOrders } from '../../store/live'
import { liveEquity } from '../../store/accountsStatus'
import { useLivePositions } from '../../store/livePositions'
import { orderApi, ApiHttpError } from '../../api/client'
import { parseTime, clientOrderId, localizeApiError } from '../../api/utils'
import type { MT5Account } from '../../api/types'
import Positions2 from './Positions2'
import { hasStalePositions, PositionsStaleBanner } from '../PositionsLinkNotice'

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
export type OrdersTab = 'positions' | 'performance' | 'activity' | 'risk' | 'persona'
// 非开仓指令成功时的印章代码（后端都记作 FILLED，见 renderSlip）。
// Stamp code for a successful non-opening command (all stored as FILLED; see renderSlip).
export const DONE_STAMP: Partial<Record<string, string>> = {
  CLOSE: 'CLOSED',
  MODIFY: 'MODIFIED',
  MODIFY_PENDING: 'MODIFIED',
  CANCEL_PENDING: 'CANCELLED',
}

export const TAB_STORAGE_KEY = 'prismx.orders.tab'
export const TABS: OrdersTab[] = ['positions', 'performance', 'activity', 'risk', 'persona']
export const PersonaPage = lazyRetry(() => import('../../pages/PersonaPage'), 'PersonaPage')

// 时间全部按 UTC+8 显示，与 fmtTime 同一时区；没带时区的 ISO 串按 UTC 解。
// All times render in UTC+8 like fmtTime; a zone-less ISO string is read as UTC.
export const TZ = 'Asia/Shanghai'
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
export function parseIso(iso: string): Date {
  return parseTime(iso) ?? new Date(NaN)
}
export function clockOf(iso: string, sec = true): string {
  return parseIso(iso).toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', ...(sec ? { second: '2-digit' } : {}) })
}
export function dayKeyOf(d: Date): string {
  return d.toLocaleDateString('en-CA', { timeZone: TZ }) // YYYY-MM-DD
}
// 成交价：整数位与小数位拆开，小数位在回执单上降一号。
// Fill price split into integer and fraction; the fraction renders one size down.
export function priceParts(n: number): { int: string; frac: string | null } {
  const s = n.toLocaleString('en-US', { maximumFractionDigits: 5 })
  const i = s.indexOf('.')
  return i < 0 ? { int: s, frac: null } : { int: s.slice(0, i), frac: s.slice(i + 1) }
}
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
export function LiveBook({ tab, activeAccount, selectedLogin, showToast, tabsNav, onboarding, onRisk }: {
  tab: OrdersTab
  onRisk: () => void
  activeAccount: MT5Account | undefined
  selectedLogin: string | null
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
  // 挂单同样跟着页头的账号走 / pending orders follow the selected account too
  const pendingAll = usePendingOrders()
  const visiblePending = useMemo(
    () => (selectedLogin ? pendingAll.filter((o) => String(o.login ?? '') === String(selectedLogin)) : pendingAll),
    [pendingAll, selectedLogin],
  )

  // 一键平仓。一个请求就干完，不在这里循环调 /orders/close：循环会在页面被切走
  // 时半途而废，还共用下单那个按 IP 的限流桶，仓位多时可能只平掉一半。
  // 接口回的是“已受理”而不是“已成交”：成交随持仓推送把卡拿掉，与单张平仓同一套体感。
  // One request instead of a loop over /orders/close, which a page switch would
  // abandon and which shares the per-IP order rate-limit bucket. The response
  // acknowledges acceptance; fills arrive over the positions feed as usual.
  const [closingAll, setClosingAll] = useState(false)
  // 一键平仓涉及的那些仓位：卡片进入「平仓中」，直到持仓推送把它们拿掉。兜底计时从
  // 请求**返回**起算（与 PositionCard 自己的平仓同一规则），到点仍在的卡放开。
  // The positions a close-all covers: their cards show "closing" until the feed
  // removes them. The release timer runs from the request's *return* (the same rule
  // as PositionCard's own close); cards still there when it fires are released.
  const [bulkClosing, setBulkClosing] = useState<ReadonlySet<number>>(() => new Set())
  const bulkTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => { if (bulkTimer.current) window.clearTimeout(bulkTimer.current) }, [])

  // tickets 不传 = 全部平仓；传了 = 批量平仓（只平这几笔，「更多平仓」菜单）
  // No tickets = close all; with tickets = close just those (the "more close options" menu)
  const doCloseAll = async (tickets?: number[]) => {
    setClosingAll(true)
    if (bulkTimer.current) window.clearTimeout(bulkTimer.current)
    setBulkClosing(new Set(tickets ?? visiblePositions.map((p) => p.ticket).filter((tk): tk is number => !!tk)))
    try {
      const res = tickets
        ? await orderApi.closeBatch({ clientOrderId: clientOrderId(), mt5Login: selectedLogin ?? null, tickets })
        : await orderApi.closeAll({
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
      // 后端还没更新到有批量平仓接口时是 404：说清楚，别把「Not Found」丢给用户
      // An old backend without close-batch answers 404: say so instead of "Not Found"
      if (tickets && e instanceof ApiHttpError && (e.status === 404 || e.status === 405)) showToast(t('tr2.bulk.notReady'), 'error')
      else showToast(e instanceof Error ? localizeApiError(e.message) : t('orders.closeAll.failed'), 'error')
    } finally {
      setClosingAll(false)
    }
  }

  return (
    <>
      {/* 2.0：账号切换在页签条右边（两个以上才出现），手机也一样；旧的手机账户抬头不再用 /
          2.0: the account switcher sits in the tab bar on every width; the old phone masthead is gone */}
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

          {/* 2.0：账户卡（净值 · 风险尺 · 保证金）+ 左边一笔一张卡、右边选中那一笔（components/tr2/Positions2）。
              加载中 / 连接中断 / 真的没有持仓的三种空状态照旧。
              2.0: account card plus a card per trade and the selected one beside it; the three empty states are unchanged. */}
          {visiblePositions.length > 0 && (positionsUnavailable || hasStalePositions(visiblePositions)) && (
            <PositionsStaleBanner className="mb-3" />
          )}
          <Positions2
            account={activeAccount}
            equity={activeAccount ? equityOf(activeAccount) : null}
            positions={visiblePositions}
            pending={visiblePending}
            bulkClosing={bulkClosing}
            closingAll={closingAll}
            onCloseAll={(tickets) => void doCloseAll(tickets)}
            onToast={showToast}
            onRisk={onRisk}
            empty={visiblePositions.length === 0 && !positionsLoaded ? (
              <div className="dsh-tile dsh-tp-empty" aria-busy="true"><span className="skeleton" style={{ display: 'block', width: '40%', height: 18 }} aria-hidden="true" /></div>
            ) : visiblePositions.length === 0 && positionsUnavailable ? (
              <div className="dsh-tile dsh-tp-empty" role="status">
                <span className="dsh-tp-eic" aria-hidden="true">—</span>
                <p>{t('orders.linkDown')}</p>
                <small>{t('orders.linkDownHint')}</small>
              </div>
            ) : (
              <div className="dsh-tile dsh-tp-empty">
                <span className="dsh-tp-eic" aria-hidden="true"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M7 7h11l-3-3M17 17H6l3 3" /></svg></span>
                <p>{t('orders.noPositions')}</p>
                <small>{t('orders.noPositionsHint')}</small>
                <div className="dsh-tp-eb">
                  <Link className="dsh-tbtn" to="/app">{t('orders.goSignals')}</Link>
                  <Link className="dsh-tbtn" to="/charts">{t('orders.goCharts')}</Link>
                </div>
              </div>
            )}
          />

        </>
      )}
    </>
  )
}

/** 手机顶上的日期和页名（样稿 .m-head）；电脑上只留给读屏。样式借信号页同一套 .dsh-sg-mhead。
 *  Phone-only date + page title (sample .m-head); screen-reader only on desktop. Reuses the signals page's .dsh-sg-mhead. */
export function OrdersMHead() {
  const { t, i18n } = useTranslation()
  const lang = i18n.language || 'zh'
  const d = new Date()
  let date = d.toDateString()
  try {
    const wk = new Intl.DateTimeFormat(lang, { weekday: 'long' }).format(d)
    date = lang.startsWith('zh') ? `${d.getMonth() + 1} 月 ${d.getDate()} 日 · ${wk}` : new Intl.DateTimeFormat(lang, { weekday: 'long', month: 'short', day: 'numeric' }).format(d)
  } catch { /* 语言不认识 / unknown locale */ }
  return (
    <div className="dsh-sg-mhead dsh-tp-mh">
      <p className="dsh-sg-mdate">{date}</p>
      <h1>{t('nav.orders')}</h1>
    </div>
  )
}

/** 持仓页签上的笔数；单独一个小组件订阅持仓，页签条本身不跟着行情重渲染。
 *  The open-position count on the tab; its own tiny subscriber so the tab bar doesn't re-render with the market. */
export function PosCount() {
  const n = usePositions().length
  return n > 0 ? <span className="dsh-tp-n num">{n}</span> : null
}
