// 手动反向单提示：榜单先出，这份要向券商读成交、几秒到十几秒，单独拉。只提示，不改成绩。
// Opposite positions opened by hand in MT5. Reads broker deals, so it loads after the board. A hint only.
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { adminApi } from '../../../api/client'
import { localizeApiError, fmtDate, fmtLots, fmtMoney, fmtScorePct } from '../../../api/utils'
import type { AdminOffBookFlag, AdminOffBookReport } from '../../../api/types'
import Copyable from '../../ui/Copyable'

export function useOffBook(period: string) {
  const [report, setReport] = useState<AdminOffBookReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    setReport(null)
    setError(null)
    adminApi
      .gamificationOffBook(period)
      .then((r) => { if (!cancelled) setReport(r) })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? localizeApiError(err.message) : 'Load failed')
      })
    return () => { cancelled = true }
  }, [period])
  return { report, error }
}

const signed = (v: number) => `${v > 0 ? '+' : ''}${fmtMoney(v)}`

function Flag({ flag }: { flag: AdminOffBookFlag }) {
  const { t } = useTranslation()
  const side = (s: 'BUY' | 'SELL') => t(`admin.offBook.${s === 'BUY' ? 'buy' : 'sell'}`)
  const other = (s: 'BUY' | 'SELL') => side(s === 'BUY' ? 'SELL' : 'BUY')
  return (
    <details className="rounded-lg border border-warn/30 px-3 py-2">
      <summary className="cursor-pointer text-xs text-neutral-200">
        <span className="num mr-2 font-medium"><Copyable text={flag.login} /></span>
        {(['return_pct', 'win_rate'] as const).map((b) => flag.ranks[b] !== undefined && (
          <span key={b} className="mr-2 text-neutral-400">{t(`leaderboard.boards.${b}`)} #{flag.ranks[b]}</span>
        ))}
        <span className="text-warn">
          {t('admin.offBook.gain', {
            n: flag.pairs,
            usd: fmtMoney(flag.gain),
            pct: flag.capital > 0 ? fmtScorePct(flag.gain / flag.capital) : '—',
          })}
        </span>
      </summary>
      <ul className="mt-2 space-y-2 text-xs text-neutral-400">
        {flag.samples.map((s, i) => (
          <li key={i} className="num">
            <p>{t('admin.offBook.platform')} {s.symbol} {side(s.side)} {fmtLots(s.volume)} · {s.openedAt ? fmtDate(s.openedAt) : '—'} → {s.closedAt ? fmtDate(s.closedAt) : '—'} · <span className="text-up">{signed(s.profit)}</span></p>
            <p>{t('admin.offBook.manual')} {s.symbol} {other(s.side)} {fmtLots(s.manualVolume)} · {s.manualOpenedAt ? fmtDate(s.manualOpenedAt) : '—'} → {s.manualClosedAt ? fmtDate(s.manualClosedAt) : t('admin.offBook.stillOpen')} · <span className="text-down">{signed(s.manualProfit)}</span></p>
          </li>
        ))}
      </ul>
    </details>
  )
}

export default function OffBookPanel({ report, error }: { report: AdminOffBookReport | null; error: string | null }) {
  const { t } = useTranslation()
  return (
    <div className="mt-4 rounded-lg border border-white/5 p-4">
      <h4 className="text-sm font-semibold text-neutral-100">{t('admin.offBook.title')}</h4>
      <p className="mt-1 text-xs text-neutral-500">{t('admin.offBook.hint')}</p>
      {error ? (
        <p className="mt-2 text-xs text-down">{error}</p>
      ) : !report ? (
        <p className="mt-2 text-xs text-neutral-400" aria-busy="true">{t('admin.offBook.loading')}</p>
      ) : (
        <>
          <p className={`mt-2 text-xs ${report.flags.length > 0 ? 'text-warn' : 'text-neutral-300'}`}>
            {report.flags.length > 0
              ? t('admin.offBook.found', { n: report.flags.length })
              : report.checked > 0 ? t('admin.offBook.none') : t('admin.offBook.nothing')}
            {' '}
            <span className="text-neutral-500">
              {t('admin.offBook.scope', { n: report.checked, m: report.unreadable })}
            </span>
          </p>
          {report.flags.length > 0 && (
            <div className="mt-3 space-y-2">
              {report.flags.map((f) => <Flag key={`${f.userId}:${f.login}`} flag={f} />)}
            </div>
          )}
        </>
      )}
    </div>
  )
}
