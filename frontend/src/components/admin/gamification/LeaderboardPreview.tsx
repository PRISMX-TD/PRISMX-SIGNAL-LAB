// 排行榜预览 / leaderboard preview
import { memo, useState, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { adminApi } from '../../../api/client'
import { localizeApiError, fmtScorePct } from '../../../api/utils'
import { SkeletonLine } from '../../ui/Skeleton'
import Select from '../../ui/Select'
import type { LeaderboardBoard, LeaderboardPayload, AdminLeaderboardPeriod, AdminBoardHistory } from '../../../api/types'
import Copyable from '../../ui/Copyable'
import OffBookPanel, { useOffBook } from './OffBookPanel'
import { PREVIEW_BOARDS, PREVIEW_PERIODS, periodLabel, type PreviewPeriod } from './kit'

// 榜单预览、用户检查器各管各的状态并 memo：调设置、搜人打字时互不重画。
// The preview and the inspector own their state and are memoised, so editing settings or typing a
// search never re-renders the other cards.
export const LeaderboardPreview = memo(function LeaderboardPreview() {
  const { t } = useTranslation()
  // ---- 榜单预览 / leaderboard preview ----
  // 内测核数工具：开关关着也能看，因为管理员打这条接口本身不受
  // leaderboardVisible 门控（见 client.ts 的 gamificationLeaderboard 注释）。
  // A beta-window verification tool: usable while the switch is off, because
  // the admin's own call to this endpoint isn't gated on leaderboardVisible
  // (see the comment on gamificationLeaderboard in client.ts).
  const [previewBoard, setPreviewBoard] = useState<LeaderboardBoard>('return_pct')
  const [previewPeriod, setPreviewPeriod] = useState<PreviewPeriod>('week')
  const [previewData, setPreviewData] = useState<LeaderboardPayload | null>(null)
  const [previewLoading, setPreviewLoading] = useState(true)
  const [previewError, setPreviewError] = useState<string | null>(null)
  // 期数：'' = 进行中的那一期；选了往期就是显式 key（快照永不清理，封存后的名次都在）。
  // Issue: '' = the running period; a past one is its explicit key (snapshots are kept).
  const [previewKey, setPreviewKey] = useState('')
  const [periodOptions, setPeriodOptions] = useState<AdminLeaderboardPeriod[]>([])

  useEffect(() => {
    let cancelled = false
    setPreviewKey('')
    setPeriodOptions([])
    adminApi
      .gamificationLeaderboardPeriods(previewPeriod)
      .then((res) => {
        if (!cancelled) setPeriodOptions(res.periods)
      })
      .catch(() => {
        // 下拉拉不到就只剩「本期」，榜单本身照常 / without the list only "current" remains
      })
    return () => {
      cancelled = true
    }
  }, [previewPeriod])

  useEffect(() => {
    let cancelled = false
    setPreviewLoading(true)
    setPreviewError(null)
    adminApi
      .gamificationLeaderboard(previewBoard, previewKey || previewPeriod)
      .then((res) => {
        if (!cancelled) setPreviewData(res)
      })
      .catch((err) => {
        if (!cancelled) {
          setPreviewError(err instanceof Error ? localizeApiError(err.message) : 'Load failed')
          setPreviewData(null)
        }
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [previewBoard, previewPeriod, previewKey])

  const offBook = useOffBook(previewKey || previewPeriod)
  const flagged = (userId?: string, login?: string) =>
    offBook.report?.flags.some((f) => f.userId === userId && f.login === login)

  // ---- 某人的周 / 月榜历史 / one user's board history ----
  const [history, setHistory] = useState<AdminBoardHistory | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)

  // 连点两个人或点开又关掉时，只认最后一次 / only the latest open counts, and closing drops a pending one
  const historySeq = useRef(0)
  const openHistory = (userId: string) => {
    const mine = ++historySeq.current
    const latest = () => mine === historySeq.current
    setHistoryLoading(true)
    setHistoryError(null)
    setHistory(null)
    adminApi
      .gamificationBoardHistory(userId)
      .then((h) => { if (latest()) setHistory(h) })
      .catch((err) => { if (latest()) setHistoryError(err instanceof Error ? localizeApiError(err.message) : 'Load failed') })
      .finally(() => { if (latest()) setHistoryLoading(false) })
  }
  const closeHistory = () => {
    historySeq.current++
    setHistory(null)
    setHistoryError(null)
    setHistoryLoading(false)
  }

  return (
    <div className="glass p-5">
      <h3 className="font-display text-lg font-semibold text-neutral-100">
        {t('leaderboard.admin.preview')}
      </h3>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Select
          ariaLabel={t('leaderboard.admin.pickBoard')}
          value={previewBoard}
          options={PREVIEW_BOARDS.map((b) => ({ value: b, label: t(`leaderboard.boards.${b}`) }))}
          onChange={(v) => setPreviewBoard(v as LeaderboardBoard)}
        />
        <Select
          ariaLabel={t('leaderboard.admin.pickPeriod')}
          value={previewPeriod}
          options={PREVIEW_PERIODS.map((p) => ({ value: p, label: t(`leaderboard.periods.${p}`) }))}
          onChange={(v) => setPreviewPeriod(v as PreviewPeriod)}
        />
        <Select
          ariaLabel={t('leaderboard.admin.pickPeriodKey')}
          value={previewKey}
          options={[
            { value: '', label: t('leaderboard.admin.currentPeriod') },
            ...periodOptions
              .filter((p) => !p.current)
              .map((p) => ({ value: p.periodKey, label: `${periodLabel(p)} (${p.counts[previewBoard]})` })),
          ]}
          onChange={setPreviewKey}
        />
      </div>
      {previewData?.periodKey && (
        <p className="mt-2 text-xs text-neutral-500">{previewData.periodKey}</p>
      )}

      {previewError && <p className="mt-2 text-sm text-down">{previewError}</p>}

      {previewLoading ? (
        <div className="mt-4 space-y-2" aria-busy="true">
          <SkeletonLine width="100%" />
          <SkeletonLine width="100%" />
          <SkeletonLine width="100%" />
        </div>
      ) : previewData && previewData.rows.length > 0 ? (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="text-neutral-500">
                <th className="py-1.5 pr-4 font-medium">{t('leaderboard.colRank')}</th>
                <th className="py-1.5 pr-4 font-medium">{t('leaderboard.colTrader')}</th>
                <th className="py-1.5 pr-4 font-medium">{t('leaderboard.admin.colIdentity')}</th>
                <th className="py-1.5 pr-4 font-medium">{t('leaderboard.colAccount')}</th>
                <th className="py-1.5 pr-4 font-medium">{t(`leaderboard.colScore.${previewBoard}`)}</th>
                <th className="py-1.5 pr-4 font-medium">{t('leaderboard.colSample')}</th>
                <th className="py-1.5 font-medium">{t('leaderboard.admin.colHistory')}</th>
              </tr>
            </thead>
            <tbody>
              {previewData.rows.map((row) => (
                <tr key={row.rank} className="border-t border-white/5">
                  <td className="num py-1.5 pr-4 text-neutral-300">{row.rank}</td>
                  <td className="py-1.5 pr-4 text-neutral-200"><Copyable text={row.displayName} /></td>
                  {/* 管理端看真实身份（后端 reveal=True 下发）：昵称原文优先，没设昵称
                      就显示邮箱，两者都缺才回落展示名。
                      Admins see the real identity (backend sends it with reveal=True):
                      raw nickname first, email when no nickname is set, falling back to
                      the display name only if both are absent. */}
                  <td className="py-1.5 pr-4 font-mono text-xs text-neutral-400">
                    <span className="block truncate">{row.nickname || row.email || row.displayName}</span>
                    {row.nickname && row.email && (
                      <span className="block truncate text-neutral-500"><Copyable text={row.email} label={t('supportDesk.copy.email')} /></span>
                    )}
                  </td>
                  <td className="num py-1.5 pr-4 text-neutral-400">
                    {row.login}
                    {/* 实盘身份只是桥接自报、没经过券商组名或后台规则核实的账户，标出来供抽查。
                        Accounts whose real-account status is only self-reported by the
                        bridge (not verified by broker group / admin rule) get a tag. */}
                    {row.tradeModeSource === 'self' && (
                      <span
                        className="ml-1.5 mt-0.5 inline-block rounded border border-warn/40 px-1 py-px text-xs font-medium text-warn"
                        title={t('leaderboard.admin.selfReportedHint')}
                      >
                        {t('leaderboard.admin.selfReported')}
                      </span>
                    )}
                    {flagged(row.userId, row.login) && (
                      <span
                        className="ml-1.5 mt-0.5 inline-block rounded border border-warn/40 px-1 py-px text-xs font-medium text-warn"
                        title={t('admin.offBook.hint')}
                      >
                        {t('admin.offBook.tag')}
                      </span>
                    )}
                  </td>
                  <td className="num py-1.5 pr-4 text-neutral-100">{fmtScorePct(row.score)}</td>
                  <td className="num py-1.5 pr-4 text-neutral-500">{row.sample}</td>
                  <td className="py-1.5">
                    {row.userId && (
                      <button
                        type="button"
                        className="text-prism-300 hover:text-prism-200"
                        onClick={() => openHistory(row.userId!)}
                      >
                        {t('leaderboard.admin.viewHistory')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        !previewError && <p className="mt-4 text-sm text-neutral-400">{t('leaderboard.empty')}</p>
      )}

      <OffBookPanel report={offBook.report} error={offBook.error} />

      {(history || historyLoading || historyError) && (
        <div className="mt-5 rounded-lg border border-white/5 p-4">
          <div className="flex items-center justify-between gap-3">
            <h4 className="text-sm font-semibold text-neutral-100">
              {history
                ? t('leaderboard.admin.historyTitle', { name: history.displayName })
                : t('leaderboard.admin.colHistory')}
            </h4>
            <button type="button" className="text-xs text-neutral-400 hover:text-neutral-200" onClick={closeHistory}>
              {t('leaderboard.admin.closeHistory')}
            </button>
          </div>
          {history && (
            <p className="mt-1 font-mono text-xs text-neutral-500">
              <Copyable text={history.email} label={t('supportDesk.copy.email')} />
            </p>
          )}
          {historyError && <p className="mt-2 text-sm text-down">{historyError}</p>}
          {historyLoading ? (
            <div className="mt-3 space-y-2" aria-busy="true">
              <SkeletonLine width="100%" />
              <SkeletonLine width="100%" />
            </div>
          ) : history && history.entries.length > 0 ? (
            <div className="mt-3 max-h-96 overflow-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="text-neutral-500">
                    <th className="py-1.5 pr-4 font-medium">{t('leaderboard.admin.colPeriod')}</th>
                    <th className="py-1.5 pr-4 font-medium">{t('leaderboard.admin.colBoard')}</th>
                    <th className="py-1.5 pr-4 font-medium">{t('leaderboard.colAccount')}</th>
                    <th className="py-1.5 pr-4 font-medium">{t('leaderboard.colRank')}</th>
                    <th className="py-1.5 pr-4 font-medium">{t(`leaderboard.colScore.return_pct`)} / {t(`leaderboard.colScore.win_rate`)}</th>
                    <th className="py-1.5 font-medium">{t('leaderboard.colSample')}</th>
                  </tr>
                </thead>
                <tbody>
                  {history.entries.map((e) => (
                    <tr key={`${e.periodKey}:${e.board}:${e.login}`} className="border-t border-white/5">
                      <td className="num py-1.5 pr-4 text-neutral-300">
                        {e.periodKey}
                        <span className="ml-1.5 text-neutral-500">{t(`leaderboard.periods.${e.kind}`)}</span>
                      </td>
                      <td className="py-1.5 pr-4 text-neutral-300">{t(`leaderboard.boards.${e.board}`)}</td>
                      <td className="num py-1.5 pr-4 text-neutral-400">{e.login}</td>
                      <td className="num py-1.5 pr-4 text-neutral-100">
                        {e.rank}
                        <span className="text-neutral-500"> / {e.total}</span>
                      </td>
                      <td className="num py-1.5 pr-4 text-neutral-100">{fmtScorePct(e.score)}</td>
                      <td className="num py-1.5 text-neutral-500">{e.sample ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            history && <p className="mt-3 text-sm text-neutral-400">{t('leaderboard.admin.historyEmpty')}</p>
          )}
          <p className="mt-3 text-xs text-neutral-500">{t('leaderboard.admin.historyHint')}</p>
        </div>
      )}
    </div>
  )
})
