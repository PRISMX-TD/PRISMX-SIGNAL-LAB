// 查看一个用户的任务与勋章 / inspect one user: tasks and badges
import { memo, useState, useRef, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { adminApi } from '../../../api/client'
import { localizeApiError } from '../../../api/utils'
import { fmtPct } from '../../winrate/shared'
import { SkeletonLine } from '../../ui/Skeleton'
import BadgeIcon from '../../badges/BadgeIcon'
import type { AdminUser } from '../../../api/types'
import Copyable from '../../ui/Copyable'
import { CompactTask, type SelectedUser } from './kit'

export const UserInspector = memo(function UserInspector() {
  const { t } = useTranslation()
  // ---- 用户检查器 / user inspector ----
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<AdminUser[]>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selected, setSelected] = useState<SelectedUser | null>(null)
  const [selectedLoading, setSelectedLoading] = useState(false)
  const [selectedError, setSelectedError] = useState<string | null>(null)

  const handleSearch = async (e: FormEvent) => {
    e.preventDefault()
    if (!query.trim()) return
    setSearching(true)
    setSearchError(null)
    try {
      const res = await adminApi.listUsers({ q: query.trim(), limit: 20 })
      setResults(res.users)
    } catch (err) {
      setSearchError(err instanceof Error ? localizeApiError(err.message) : 'Load failed')
    } finally {
      setSearching(false)
    }
  }

  // 连点两个人时，先点的那个晚到也不能盖掉后点的 / a slow earlier pick must not overwrite the latest one
  const selectSeq = useRef(0)
  const selectUser = async (id: string) => {
    const mine = ++selectSeq.current
    setSelectedId(id)
    setSelected(null)
    setSelectedError(null)
    setSelectedLoading(true)
    try {
      const next = await adminApi.gamificationUser(id)
      if (mine === selectSeq.current) setSelected(next)
    } catch (err) {
      if (mine === selectSeq.current) setSelectedError(err instanceof Error ? localizeApiError(err.message) : 'Load failed')
    } finally {
      if (mine === selectSeq.current) setSelectedLoading(false)
    }
  }

  return (
    <div className="glass p-5">
      <h3 className="font-display text-lg font-semibold text-neutral-100">{t('gamification.admin.inspect')}</h3>
      <form onSubmit={handleSearch} className="mt-3 flex flex-wrap items-center gap-3">
        <input
          className="input flex-1 sm:max-w-xs"
          placeholder={t('gamification.admin.searchUser')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="submit" className="btn-primary px-5 py-2 text-sm disabled:opacity-40" disabled={searching}>
          {searching ? t('common.loading') : t('admin.search')}
        </button>
      </form>
      {searchError && <p className="mt-2 text-sm text-down">{searchError}</p>}

      {results.length > 0 && (
        <ul className="mt-3 max-h-64 divide-y divide-white/5 overflow-y-auto rounded-lg border border-white/5">
          {results.map((u) => (
            <li key={u.id}>
              <button
                type="button"
                onClick={() => selectUser(u.id)}
                className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm transition hover:bg-white/[0.03] ${
                  selectedId === u.id ? 'bg-prism-600/[0.08] text-prism-200' : 'text-neutral-300'
                }`}
              >
                <span className="truncate font-mono text-xs">{u.email}</span>
                <span className="flex shrink-0 items-center gap-2">
                  <span className="tag bg-white/5 text-xs text-neutral-400">{u.role}</span>
                  <span className="tag bg-white/5 text-xs text-neutral-400">{u.plan}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {selectedLoading && (
        <div className="mt-4 space-y-3" aria-busy="true">
          <SkeletonLine width="60%" /><SkeletonLine width="90%" /><SkeletonLine width="80%" />
        </div>
      )}
      {selectedError && <p className="mt-3 text-sm text-down">{selectedError}</p>}

      {selected && !selectedLoading && (
        <div className="mt-4 space-y-4 border-t border-white/5 pt-4">
          <div className="flex flex-wrap items-center gap-3">
            <span className="truncate font-mono text-xs text-neutral-400">{selected.email}</span>
            <span className="tag bg-prism-600/20 text-xs text-prism-300">
              {t('gamification.levelLabel')} L{selected.level}
            </span>
            <span className="text-sm font-semibold text-neutral-100">
              {t(`gamification.titles.${selected.title}`)}
            </span>
          </div>

          {/* 五组条件完成态 / the five condition groups */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {selected.groups.map((group) => (
              <div key={group.group} className="rounded-lg bg-white/[0.02] p-3">
                <p className="text-xs font-semibold text-neutral-500">
                  {t(`gamification.groups.${group.group}`)}
                </p>
                <ul className="mt-2 space-y-1.5">
                  {group.tasks.map((task) => (
                    <CompactTask key={task.id} task={task} t={t} />
                  ))}
                </ul>
              </div>
            ))}
          </div>

          {/* 勋章墙缩略 / badge wall thumbnails */}
          <div>
            <p className="text-xs font-semibold text-neutral-500">
              {t('gamification.badgeWall')}
            </p>
            <div className="mt-2 grid grid-cols-6 gap-2 sm:grid-cols-8 md:grid-cols-10">
              {selected.badges.map((b) => (
                <div key={b.id} className="flex flex-col items-center gap-1" title={t(`gamification.badges.${b.id}.name`)}>
                  <BadgeIcon id={b.id} tier={b.tier} earned={b.earned} size={40} />
                </div>
              ))}
            </div>
          </div>

          {/* 综合胜率 + perLogin 构成表 / combined win rate + per-login table */}
          <div>
            <div className="flex items-center justify-between">
              <span className="text-xs text-neutral-500">{t('gamification.winRateCard.combined')}</span>
              <span className="num text-lg font-bold text-up">
                {selected.winRate.value != null ? fmtPct(selected.winRate.value) : '—'}
              </span>
            </div>
            {selected.winRate.perLogin.length > 0 && (
              <div className="mt-2 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="text-neutral-500">
                      <th className="py-1.5 pr-4 font-medium">{t('gamification.winRateCard.colLogin')}</th>
                      <th className="py-1.5 pr-4 font-medium">{t('gamification.winRateCard.colTrades')}</th>
                      <th className="py-1.5 pr-4 font-medium">{t('gamification.winRateCard.colWins')}</th>
                      <th className="py-1.5 pr-4 font-medium">{t('gamification.winRateCard.colWinRate')}</th>
                      <th className="py-1.5 font-medium">{t('gamification.winRateCard.colExcluded')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selected.winRate.perLogin.map((row) => (
                      <tr key={row.login} className="border-t border-white/5">
                        <td className="num py-1.5 pr-4 text-neutral-200"><Copyable text={row.login} label={t('supportDesk.copy.account')} /></td>
                        <td className="num py-1.5 pr-4 text-neutral-300">{row.trades}</td>
                        <td className="num py-1.5 pr-4 text-neutral-300">{row.wins}</td>
                        <td className="num py-1.5 pr-4 text-neutral-300">
                          {row.winRate != null ? fmtPct(row.winRate) : '—'}
                        </td>
                        <td className="num py-1.5 text-neutral-500">{row.excluded}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
})
