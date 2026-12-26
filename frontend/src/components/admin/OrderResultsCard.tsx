// 各品种下单情况（最近 7 天）：成功、失败、失败率和主要原因。某个品种突然全部下不了单，在这里一眼能看到。
// 自己拉数据、自己报错，不影响上面的灯。口径见 backend services/order_results.py。
// Command outcomes per symbol over the last 7 days, so a symbol that suddenly fails stands out. Fetches
// and fails on its own. Semantics in backend services/order_results.py.
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { adminApi } from '../../api/client'
import type { AdminOrderResults } from '../../api/types'
import { localizeApiError } from '../../api/utils'
import { usePollWhileVisible } from '../../utils/hooks/usePollWhileVisible'
import { SkeletonLine } from '../ui/Skeleton'

const REFRESH_MS = 60_000

export default function OrderResultsCard() {
  const { t } = useTranslation()
  const [data, setData] = useState<AdminOrderResults | null>(null)
  const [error, setError] = useState<string | null>(null)

  usePollWhileVisible((isCurrent) =>
    adminApi.orderResults().then(
      (d) => { if (isCurrent()) { setData(d); setError(null) } },
      (err: unknown) => {
        if (isCurrent()) setError(err instanceof Error ? localizeApiError(err.message) : '')
        throw err
      },
    ), REFRESH_MS, [])

  const reason = (key: string) => {
    const k = `admin.health.orders.reason.${key}`
    const label = t(k)
    return label === k ? key : label
  }

  return (
    <div className="glass mb-5 overflow-x-auto p-5">
      <h3 className="text-sm font-semibold text-white">{t('admin.health.orders.title')}</h3>
      <p className="mb-3 mt-1 text-xs text-neutral-500">{t('admin.health.orders.hint')}</p>
      {error !== null && (
        <p className="mb-3 text-xs text-down">{t('admin.health.orders.failedToLoad')}{error ? `：${error}` : ''}</p>
      )}
      {!data && error === null && <SkeletonLine height={96} />}
      {data && data.symbols.length === 0 && <p className="text-xs text-neutral-500">{t('admin.health.orders.empty')}</p>}
      {data && data.symbols.length > 0 && (
        <table className="w-full min-w-[520px] text-left text-xs">
          <thead className="text-neutral-500">
            <tr>
              <th className="pb-2 pr-3 font-medium">{t('admin.health.orders.symbol')}</th>
              <th className="pb-2 pr-3 text-right font-medium">{t('admin.health.orders.ok')}</th>
              <th className="pb-2 pr-3 text-right font-medium">{t('admin.health.orders.failed')}</th>
              <th className="pb-2 pr-4 text-right font-medium">{t('admin.health.orders.rate')}</th>
              <th className="pb-2 font-medium">{t('admin.health.orders.reasons')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/5">
            {data.symbols.map((r) => {
              const rate = (r.failed / (r.ok + r.failed)) * 100
              // 一半以上都失败 = 这个品种多半出了问题 / half or more failing: likely a problem with the symbol
              const bad = r.failed > 0 && rate >= 50
              return (
                <tr key={r.symbol} className="align-top">
                  <td className="py-2 pr-3 text-neutral-200">{r.symbol}</td>
                  <td className="num py-2 pr-3 text-right text-neutral-300">{r.ok}</td>
                  <td className={`num py-2 pr-3 text-right ${r.failed ? 'text-neutral-100' : 'text-neutral-500'}`}>{r.failed}</td>
                  <td className={`num py-2 pr-4 text-right ${bad ? 'text-down' : 'text-neutral-300'}`}>
                    {r.failed ? `${rate < 10 ? rate.toFixed(1) : Math.round(rate)}%` : '0%'}
                  </td>
                  <td className="py-2 text-neutral-400">
                    {r.reasons.length === 0 ? '—' : r.reasons.map((x) => (
                      <div key={x.key}>{reason(x.key)} <span className="num text-neutral-500">× {x.count}</span></div>
                    ))}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </div>
  )
}
