// 平台到交易商的数据连接断了时，持仓区要说清楚「暂时读不到 / 不是最新」，不能让人以为单子没了。
//
// 两种情况（判定都在后端 / 网关，这里只负责说人话）：
//   ① 读不到（useLive().positionsUnavailable，来自 POSITIONS_STATUS）：列表为空时替换掉「暂无持仓」，
//      列表不空时（页面之前读到过）在上方挂一条提示，说明这是旧数据；
//   ② 读到的是兜底副本（行上带 stale）：仓位是真的，浮盈可能停在旧值，挂同一条提示。
// 2026-12-04：网关查询通道断线 44 分钟，一位用户打开 App 看到「暂无持仓」，以为单子被平了。
//
// When the platform's data link to the broker is down, the positions area must say "can't read
// right now / not current" instead of letting the user believe the trades are gone. Two cases,
// both decided upstream: reads failing (positionsUnavailable, from POSITIONS_STATUS) and rows
// served from the gateway's fallback copy (row.stale).
import { useTranslation } from 'react-i18next'
import type { Position } from '../../api/types'

/** 这批持仓里有没有断线兜底读来的行。/ Whether any row came from the outage fallback. */
export function hasStalePositions(positions: readonly Position[]): boolean {
  return positions.some((p) => p.stale)
}

/** 持仓列表上方的提示条：数据连接中断，以下不是最新。/ Banner above the list: link down, not current. */
export function PositionsStaleBanner({ className = '' }: { className?: string }) {
  const { t } = useTranslation()
  return (
    <div
      role="status"
      className={className}
      style={{
        padding: '8px 12px',
        border: '1px solid rgba(var(--warn-rgb), 0.35)',
        background: 'var(--warn-bg)',
        color: 'var(--warn)',
        borderRadius: 'var(--r-md)',
        fontSize: 13,
        lineHeight: 1.5,
      }}
    >
      {t('orders.linkStale')}
    </div>
  )
}
