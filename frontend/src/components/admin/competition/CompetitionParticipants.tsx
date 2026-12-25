// 参赛名单与实时榜两张表。行各自 memo：一行保存中只重渲染那一行，填取消资格的原因只重渲染那个输入框。
// The participant and live-board tables. Rows are memoised: saving re-renders one row, and typing a
// disqualify reason re-renders only that input.
import { memo, useState, type FormEvent, type MutableRefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { fmtDate, fmtMoney, fmtScorePct } from '../../../api/utils'
import type { CompetitionMetric, LeaderboardPayload, ParticipantAdminRow, ParticipantStatus } from '../../../api/types'
import Copyable from '../../ui/Copyable'
import Select from '../../ui/Select'

// 名单每页条数 / participants per page
export const PARTICIPANTS_PAGE = 50
export interface ParticipantFilter { q: string; status: ParticipantStatus | '' }
const STATUSES: ParticipantStatus[] = ['ranked', 'pending', 'min_trades', 'capital_out_of_range', 'no_baseline', 'not_started', 'disqualified']

export interface ParticipantActions {
  disqualify: (p: ParticipantAdminRow) => void
  restore: (p: ParticipantAdminRow) => void
  toggleNameHidden: (p: ParticipantAdminRow) => void
}
// 原因草稿放 ref：名单重拉、换比赛再换回来都还在 / drafts live in a ref, surviving reloads and switching away and back
export type ReasonDrafts = MutableRefObject<Record<string, string>>

// 搜索 + 状态筛选 + 人数。搜索框的字留在自己里面，打字不重画名单；换比赛时由 key 清空。
// Search, status filter and count. The draft text stays here so typing never redraws the table; a key resets it per competition.
export function ParticipantsToolbar({ filter, total, onChange }: {
  filter: ParticipantFilter
  total: number
  onChange: (next: ParticipantFilter) => void
}) {
  const { t } = useTranslation()
  const [text, setText] = useState(filter.q)
  const k = 'competition.admin.participants'
  const submit = (e: FormEvent) => {
    e.preventDefault()
    onChange({ ...filter, q: text.trim() })
  }
  return (
    <form onSubmit={submit} className="adm-toolbar mt-3">
      <label className="adm-search">
        <input
          type="search"
          placeholder={t(`${k}.searchPlaceholder`)}
          aria-label={t(`${k}.searchPlaceholder`)}
          maxLength={200}
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            // 清空就恢复全部 / clearing the box restores the full list
            if (!e.target.value && filter.q) onChange({ ...filter, q: '' })
          }}
        />
        <button type="submit" className="adm-search-go">{t('admin.search')}</button>
      </label>
      <div className="adm-filter">
        <span>{t(`${k}.colLive`)}</span>
        <Select
          value={filter.status}
          onChange={(v) => onChange({ q: text.trim(), status: v as ParticipantFilter['status'] })}
          ariaLabel={t(`${k}.colLive`)}
          options={[
            { value: '', label: t('tickets.admin.all') },
            ...STATUSES.map((s) => ({ value: s, label: s === 'disqualified' ? t('competition.disqualified') : t(`${k}.status.${s}`) })),
          ]}
        />
      </div>
      <div className="adm-toolbar-end">
        <span className="adm-count">{t(`${k}.count`, { n: total })}</span>
      </div>
    </form>
  )
}

export function ParticipantsPager({ page, total, loading, onPage }: {
  page: number
  total: number
  loading: boolean
  onPage: (page: number) => void
}) {
  const { t } = useTranslation()
  if (total <= PARTICIPANTS_PAGE && page === 0) return null
  return (
    <div className="flex items-center justify-center gap-3 pt-3 text-xs">
      <button type="button" className="adm-btn" disabled={page === 0 || loading} onClick={() => onPage(page - 1)}>{t('common.prevPage')}</button>
      <span className="num text-neutral-500">{page + 1} / {Math.max(page + 1, Math.ceil(total / PARTICIPANTS_PAGE))}</span>
      <button type="button" className="adm-btn" disabled={(page + 1) * PARTICIPANTS_PAGE >= total || loading} onClick={() => onPage(page + 1)}>{t('common.nextPage')}</button>
    </div>
  )
}

interface RowProps {
  p: ParticipantAdminRow
  saving: boolean
  reasonDrafts: ReasonDrafts
  actions: ParticipantActions
}

export const ParticipantsTable = memo(function ParticipantsTable({
  participants,
  savingId,
  reasonDrafts,
  actions,
}: {
  participants: ParticipantAdminRow[]
  savingId: string | null
  reasonDrafts: ReasonDrafts
  actions: ParticipantActions
}) {
  const { t } = useTranslation()
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="w-full text-left text-xs">
        <thead>
          <tr className="text-neutral-500">
            <th className="py-1.5 pr-4 font-medium">{t('competition.admin.participants.colUser')}</th>
            <th className="py-1.5 pr-4 font-medium">{t('competition.admin.participants.colLogin')}</th>
            <th className="py-1.5 pr-4 font-medium">
              {t('competition.admin.participants.colRegisteredAt')}
            </th>
            <th className="py-1.5 pr-4 font-medium">{t('competition.admin.participants.colScoringFrom')}</th>
            <th className="py-1.5 pr-4 font-medium">{t('competition.admin.participants.colBalance')}</th>
            <th className="py-1.5 pr-4 font-medium">{t('competition.admin.participants.colCashflow')}</th>
            <th className="py-1.5 pr-4 font-medium">{t('competition.admin.participants.colLive')}</th>
            <th className="py-1.5 pr-4 font-medium">{t('competition.admin.participants.colFinalScore')}</th>
            <th className="py-1.5 pr-4 font-medium">{t('competition.admin.participants.colFinalRank')}</th>
            <th className="py-1.5 pr-4 font-medium">
              {t('competition.admin.participants.colDisqualified')}
            </th>
            <th className="py-1.5 font-medium" />
          </tr>
        </thead>
        <tbody>
          {participants.map((p) => (
            <ParticipantRow key={p.id} p={p} saving={savingId === p.id} reasonDrafts={reasonDrafts} actions={actions} />
          ))}
        </tbody>
      </table>
    </div>
  )
})

const ParticipantRow = memo(function ParticipantRow({ p, saving, reasonDrafts, actions }: RowProps) {
  const { t } = useTranslation()
  return (
    <tr className="border-t border-white/5">
      <td className="max-w-[180px] py-1.5 pr-4">
        <div className="truncate text-neutral-100">{p.nickname ? <Copyable text={p.nickname} label={t('supportDesk.copy.nickname')} /> : '—'}</div>
        {p.nameHidden && (
          <span className="tag bg-white/5 text-xs text-neutral-400">
            {t('admin.competitionPromo.nameHiddenTag')}
          </span>
        )}
        <div className="truncate font-mono text-xs text-neutral-500">{p.email ? <Copyable text={p.email} label={t('supportDesk.copy.email')} /> : '—'}</div>
      </td>
      <td className="py-1.5 pr-4">
        <div className="num text-neutral-300"><Copyable text={p.login} label={t('supportDesk.copy.account')} /></div>
        <div className="text-xs">
          {p.accountRevoked ? (
            <span className="text-down">{t('competition.admin.participants.unbound')}</span>
          ) : p.accountOnline ? (
            <span className="text-up">{t('competition.admin.participants.online')}</span>
          ) : (
            <span className="text-neutral-500">{t('competition.admin.participants.offline')}</span>
          )}
        </div>
      </td>
      <td className="py-1.5 pr-4">
        <div className="num text-neutral-400">{p.registeredAt ? fmtDate(p.registeredAt) : '—'}</div>
        <div className="num text-neutral-200">{fmtBal(p.balanceAtSignup)}</div>
      </td>
      <td className="py-1.5 pr-4">
        <div className="num text-neutral-400">{p.scoringFrom ? fmtDate(p.scoringFrom) : '—'}</div>
        <div className="num text-neutral-200">{fmtBal(p.balanceAtScoringStart)}</div>
      </td>
      <td className="py-1.5 pr-4">
        <div className="num text-neutral-200">{fmtBal(p.balance)}</div>
        <div className="num text-xs text-neutral-500">
          {t('competition.admin.participants.equity')} {fmtBal(p.equity)}
        </div>
      </td>
      <td
        className={`num py-1.5 pr-4 ${
          p.cashflowFlagged ? 'text-warn' : 'text-neutral-500'
        }`}
      >
        {p.netCashflow == null
          ? '—'
          : Math.abs(p.netCashflow) < 0.01
            ? '0'
            : `${p.netCashflow > 0 ? '+' : ''}${fmtMoney(p.netCashflow)}`}
      </td>
      <td className="py-1.5 pr-4">
        <ParticipantLive p={p} />
      </td>
      <td className="num py-1.5 pr-4 text-neutral-400">
        {p.finalScore != null ? fmtScorePct(p.finalScore) : '—'}
      </td>
      <td className="num py-1.5 pr-4 text-neutral-400">{p.finalRank ?? '—'}</td>
      <td className="py-1.5 pr-4">
        {p.disqualified ? (
          <span
            className="tag bg-down/15 text-xs text-down"
            title={p.disqualifyReason ?? undefined}
          >
            {t('competition.disqualified')}
          </span>
        ) : (
          <span className="tag bg-white/5 text-xs text-neutral-400">—</span>
        )}
      </td>
      <td className="py-1.5">
        <div className="flex flex-col items-start gap-1.5">
          {p.disqualified ? (
            <button
              type="button"
              className="btn-ghost whitespace-nowrap px-2.5 py-1 text-xs disabled:opacity-40"
              disabled={saving}
              onClick={() => actions.restore(p)}
            >
              {saving ? t('common.loading') : t('competition.admin.restore')}
            </button>
          ) : (
            <DisqualifyControl p={p} saving={saving} reasonDrafts={reasonDrafts} actions={actions} />
          )}
          <button
            type="button"
            className="btn-ghost whitespace-nowrap px-2.5 py-1 text-xs disabled:opacity-40"
            disabled={saving}
            onClick={() => actions.toggleNameHidden(p)}
          >
            {p.nameHidden ? t('admin.competitionPromo.unhideName') : t('admin.competitionPromo.hideName')}
          </button>
        </div>
      </td>
    </tr>
  )
})

function DisqualifyControl({ p, saving, reasonDrafts, actions }: RowProps) {
  const { t } = useTranslation()
  const [reason, setReason] = useState(() => reasonDrafts.current[p.id] ?? '')
  return (
    <div className="flex items-center gap-1.5">
      <input
        className="input w-32 py-1 text-xs"
        placeholder={t('competition.admin.disqualifyReason')}
        value={reason}
        onChange={(e) => {
          setReason(e.target.value)
          reasonDrafts.current[p.id] = e.target.value
        }}
      />
      <button
        type="button"
        className="btn-ghost whitespace-nowrap px-2.5 py-1 text-xs disabled:opacity-40"
        disabled={saving}
        onClick={() => actions.disqualify(p)}
      >
        {saving
          ? t('common.loading')
          : t('competition.admin.disqualify')}
      </button>
    </div>
  )
}

export const LiveBoardTable = memo(function LiveBoardTable({ board, metric }: { board: LeaderboardPayload; metric: CompetitionMetric }) {
  const { t } = useTranslation()
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="w-full text-left text-xs">
        <thead>
          <tr className="text-neutral-500">
            <th className="py-1.5 pr-4 font-medium">{t('leaderboard.colRank')}</th>
            <th className="py-1.5 pr-4 font-medium">{t('leaderboard.colTrader')}</th>
            <th className="py-1.5 pr-4 font-medium">{t('leaderboard.colAccount')}</th>
            <th className="py-1.5 pr-4 font-medium">{t(`leaderboard.colScore.${metric}`)}</th>
            <th className="py-1.5 font-medium">{t('leaderboard.colSample')}</th>
          </tr>
        </thead>
        <tbody>
          {board.rows.map((row) => (
            <tr key={row.rank} className="border-t border-white/5">
              <td className="num py-1.5 pr-4 text-neutral-300">{row.rank}</td>
              <td className="py-1.5 pr-4 text-neutral-200"><Copyable text={row.displayName} /></td>
              {/* 实时榜预览走 reveal=True（见 admin_competition_board）：这一列要的
                  是能跟参赛名单对上的完整账户号，不是用户端那份打码值。
                  The live-board preview is fetched with reveal=True (see
                  admin_competition_board): this column needs the full account
                  number to reconcile against the entry list, not the masked
                  value the user side gets. */}
              <td className="num py-1.5 pr-4 text-neutral-400"><Copyable text={row.login} label={t('supportDesk.copy.account')} /></td>
              <td className="num py-1.5 pr-4 text-neutral-100">{fmtScorePct(row.score)}</td>
              <td className="num py-1.5 text-neutral-500">{row.sample}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
})

function fmtBal(v: number | null | undefined): string {
  return v == null ? '—' : fmtMoney(v)
}

// 参赛名单「计分情况」一格：上榜显示实时名次与收益，没上榜显示卡在哪一条。
// The participant row's live-scoring cell: rank + score when on the board, else the
// gate that keeps it off.
function ParticipantLive({ p }: { p: ParticipantAdminRow }) {
  const { t } = useTranslation()
  const k = 'competition.admin.participants.status'
  const sample =
    p.sample != null ? (
      <div className="num text-xs text-neutral-500">
        {t(`${k}.sample`, { n: p.sample, min: p.minTrades ?? '—' })}
      </div>
    ) : null
  // 资金进出超标：不影响计分（分母固定为报名本金），只提示管理员人工复核。
  // Cash flow over the flag line: doesn't affect scoring, just asks for a review.
  const review = p.cashflowFlagged ? (
    <div className="text-xs text-warn">{t(`${k}.review`)}</div>
  ) : null
  switch (p.status) {
    case 'ranked':
      return (
        <>
          <div className="num text-neutral-100">
            #{p.liveRank} · {p.liveScore != null ? fmtScorePct(p.liveScore) : '—'}
          </div>
          {sample}
          {review}
        </>
      )
    case 'capital_out_of_range':
    case 'min_trades':
    case 'no_baseline':
      return (
        <>
          <div className="text-warn">{t(`${k}.${p.status}`)}</div>
          {sample}
          {review}
        </>
      )
    case 'not_started':
    case 'pending':
      return <div className="text-neutral-400">{t(`${k}.${p.status}`)}</div>
    default:
      return <span className="text-neutral-500">—</span>
  }
}
