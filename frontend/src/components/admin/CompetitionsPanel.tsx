// 管理后台「比赛」页签（Phase 3）：① 比赛列表卡（含 draft，行内状态推进 + 终审）
// + ② 创建/编辑表单卡（draft 全字段可改，非 draft 仅文案与报名窗口可改，与
// 后端 admin_patch_competition 的 _NON_DRAFT_ALLOWED 逐字对齐）+ ③ 选中比赛的
// 参赛者表（取消/恢复资格）+ 实时榜预览。照 GamificationPanel 的结构与配色。
//
// 关键约束（后端 routers/competitions.py 强制，前端只是照着来）：
// - status 只能按 draft→upcoming→running→ended 相邻推进，settled 只能走
//   POST .../settle；这两条分属两个按钮，不共用「保存」。
// - 非 draft 状态下 PATCH 请求体里出现的字段集合由 model_fields_set 判断
//   （不看值），出现不在白名单里的键一律 400——所以非 draft 编辑时压根不把
//   metric/enrollment/startsAt/endsAt 放进 patch 对象，而不是"传但禁用"。
// - 推进状态的请求只带 { status }，不与文案/时间字段的编辑混在同一次 PATCH。
//
// The admin "competitions" tab (Phase 3): ① a competition list card (drafts
// included, inline status-advance + settle) + ② a create/edit form card (all
// fields editable in draft; only copy + registration window once non-draft,
// matching admin_patch_competition's _NON_DRAFT_ALLOWED verbatim) + ③ the
// selected competition's participant table (disqualify/restore) + a live
// board preview. Follows GamificationPanel's structure and styling.
//
// Key constraints (enforced server-side in routers/competitions.py; the
// frontend just follows them):
// - status only advances one adjacent step (draft→upcoming→running→ended);
//   settled is reachable only via POST .../settle — two separate buttons,
//   never combined with the "save" action.
// - Once non-draft, the backend checks which *keys* are present in the PATCH
//   body (model_fields_set) regardless of value — an unlisted key 400s. So a
//   non-draft edit never puts metric/enrollment/startsAt/endsAt into the
//   patch object at all, rather than sending-but-disabling them.
// - The advance action's request carries only { status }, never bundled with
//   the copy/time-field edit.
//
// 公开推广（2026-10-08 设计 §4）：publicView / openAccountUrl 也在后端非 draft 白名单里，
// 所以锁定状态下照样可改、照样进 patch。推广链接 / 漏斗 / 预览 / 完整性报告在
// competition/CompetitionPromoSection；终审前的完整性确认在 competition/SettleModal；
// 主推比赛（★）写游戏化设置 featuredCompetitionId。
// Public promotion (design §4): publicView / openAccountUrl are on the server's non-draft
// allow-list too, so they stay editable and go into the patch when locked. Links / funnel
// / preview / integrity live in competition/CompetitionPromoSection, the pre-settle check
// in competition/SettleModal; the featured star writes gamification featuredCompetitionId.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { adminApi, isAbortError } from '../../api/client'
import { fmtDate, localizeApiError, parseTime } from '../../api/utils'
import { SkeletonLine } from '../Skeleton'
import ConfirmModal from '../ConfirmModal'
import { useToast } from '../../utils/useToast'
import CompetitionPromoSection from './competition/CompetitionPromoSection'
import SettleModal from './competition/SettleModal'
import CompetitionForm, { type FormSeed } from './competition/CompetitionForm'
import {
  LiveBoardTable, PARTICIPANTS_PAGE, ParticipantsPager, ParticipantsTable, ParticipantsToolbar,
  type ParticipantActions, type ParticipantFilter,
} from './competition/CompetitionParticipants'
import { EMPTY_DRAFT, toFormDraft } from './competition/formDraft'
import type {
  CompetitionAdminRow,
  CompetitionStatus,
  GamificationSettings,
  LeaderboardPayload,
  ParticipantAdminRow,
} from '../../api/types'

const NO_FILTER: ParticipantFilter = { q: '', status: '' }

export { isoToLocalInput, localInputToIso } from './competition/formDraft'

// 状态只进不退：draft→upcoming→running→ended，与后端 _ADVANCE 逐字对应；
// ended 之后走 settle 端点，这里没有它的下一步。upcoming→running 不给按钮：
// 到了 startsAt 后端循环自动开赛（advance_competition_statuses），手动点只会
// 让状态与真正的计分起点（仍是 startsAt）对不上。
// Status only advances: draft→upcoming→running→ended, mirroring the
// backend's _ADVANCE verbatim; ended's next step is the settle endpoint, not
// represented here. No button for upcoming→running: the backend loop starts the
// competition at startsAt, and a manual click would only desync the status from
// the real scoring start (still startsAt).
const NEXT_STATUS: Partial<Record<CompetitionStatus, CompetitionStatus>> = {
  draft: 'upcoming',
  running: 'ended',
}
const ADVANCE_LABEL_KEY: Partial<Record<CompetitionStatus, string>> = {
  draft: 'toUpcoming',
  running: 'toEnded',
}
// admin 端的 status 字面量是 ended（内部状态名），i18n competition.status 只有
// 用户端措辞 "finished"——同 CompetitionsPage 的 statusTagKey 做同一次映射。
// The admin-side status literal is "ended" (internal state name); the i18n
// competition.status set only has the user-facing wording "finished" — same
// mapping CompetitionsPage's statusTagKey does.
const STATUS_LABEL_KEY: Record<CompetitionStatus, string> = {
  draft: 'draft',
  upcoming: 'upcoming',
  running: 'running',
  ended: 'finished',
  settled: 'settled',
}
const STATUS_TAG_CLASS: Record<CompetitionStatus, string> = {
  draft: 'bg-white/5 text-neutral-500',
  upcoming: 'bg-neutral-500/15 text-neutral-400',
  running: 'bg-up/15 text-up',
  ended: 'bg-neutral-500/15 text-neutral-400',
  settled: 'bg-blue-400/15 text-blue-300',
}

export default function CompetitionsPanel() {
  const { t } = useTranslation()
  const { toast, showToast } = useToast()
  // 待确认的破坏性动作（删除 / 终审 / 结束比赛），用站内 ConfirmModal 而不是 window.confirm。
  // 结束比赛也要确认：状态只进不退，误按后台无法撤回（2026-10-05 出过一次）。
  // Pending destructive action (delete / settle / end), confirmed via ConfirmModal.
  // Ending needs a confirm too: status never goes back, so a misclick can't be undone.
  const [pendingAction, setPendingAction] = useState<{ kind: 'delete' | 'settle' | 'end'; comp: CompetitionAdminRow } | null>(null)

  // 游戏化设置：主推比赛（★）与公开比赛页总开关提示都从这里读。拉不到就不显示 ★ 与提示，
  // 不影响比赛本身的增删改。
  // Gamification settings feed the featured star and the global-switch hint. On failure
  // both are hidden; competition CRUD is unaffected.
  const [gSettings, setGSettings] = useState<GamificationSettings | null>(null)
  const [savingFeatured, setSavingFeatured] = useState(false)
  useEffect(() => {
    adminApi
      .gamificationSettings()
      .then(setGSettings)
      .catch(() => setGSettings(null))
  }, [])

  // ★ 只在已开公开页的比赛上可设（§1.3：主推只有指向可公开的比赛才生效）；再点一次取消。
  // Featuring requires the public page on (§1.3); clicking the active star unsets it.
  async function toggleFeatured(c: CompetitionAdminRow) {
    if (!gSettings || savingFeatured) return
    const next = gSettings.featuredCompetitionId === c.id ? null : c.id
    setSavingFeatured(true)
    try {
      setGSettings(await adminApi.updateGamificationSettings({ featuredCompetitionId: next }))
      showToast('ok', t('admin.saved'))
    } catch (err) {
      showToast('err', err instanceof Error ? localizeApiError(err.message) : t('admin.saveError'))
    } finally {
      setSavingFeatured(false)
    }
  }

  // ---- ① 比赛列表 / competition list ----
  const [comps, setComps] = useState<CompetitionAdminRow[]>([])
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState<string | null>(null)
  const [advancingId, setAdvancingId] = useState<string | null>(null)
  const [settlingId, setSettlingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [refreshingId, setRefreshingId] = useState<string | null>(null)
  // M-6：settle 按钮的 24h 宽限期是拿 Date.now() 跟 settleOpensAt 比出来的，
  // 只在渲染时算一次——管理员开着这个页签跨过 24h 那一刻，按钮不会自己解禁，
  // 得等下一次因为别的原因重渲染（如轮询列表）才会更新，容易让人以为卡住了。
  // 每分钟摆一次这个 tick 触发重渲染即可，真正的闸在后端 settle_competition，
  // 这里只是让前端的禁用状态别滞后太久。
  // M-6: the settle button's 24h grace period is Date.now() vs. settleOpensAt,
  // computed once per render — an admin who leaves this tab open across the
  // 24h mark won't see the button re-enable until something else triggers a
  // re-render (e.g. the list poll), which reads as stuck. Ticking this once a
  // minute just forces a re-render; the real gate stays on the backend
  // (settle_competition), this only keeps the frontend's disabled state from
  // lagging too far behind it.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])

  const loadList = async () => {
    setListLoading(true)
    setListError(null)
    try {
      setComps(await adminApi.competitions())
    } catch (err) {
      setListError(err instanceof Error ? localizeApiError(err.message) : 'Load failed')
    } finally {
      setListLoading(false)
    }
  }

  useEffect(() => {
    loadList()
  }, [])

  // ---- ② 创建/编辑表单 / create-edit form ----
  const [mode, setMode] = useState<'create' | 'edit'>('create')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [formSeed, setFormSeed] = useState<FormSeed>(() => ({ draft: EMPTY_DRAFT }))
  // 请求回来时核对「现在编辑的还是不是那场」/ checked when a request returns: still editing that one?
  const editingIdRef = useRef<string | null>(null)
  editingIdRef.current = editingId

  const editingComp = editingId ? (comps.find((c) => c.id === editingId) ?? null) : null
  const startCreate = useCallback(() => {
    setMode('create')
    setEditingId(null)
    setFormSeed({ draft: EMPTY_DRAFT })
  }, [])

  const onCreated = useCallback((created: CompetitionAdminRow) => {
    setComps((prev) => [created, ...prev])
    showToast('ok', t('admin.saved'))
    startCreate()
  }, [showToast, startCreate, t])

  const onUpdated = useCallback((updated: CompetitionAdminRow) => {
    setComps((prev) => prev.map((c) => (c.id === updated.id ? updated : c)))
    // 保存途中已换到另一场：不能把这场的内容填进那场的表单
    // Switched competition mid-save: never fill the other one's form with this one's values
    if (editingIdRef.current === updated.id) setFormSeed({ draft: toFormDraft(updated) })
    showToast('ok', t('admin.saved'))
  }, [showToast, t])

  function selectRow(comp: CompetitionAdminRow) {
    if (comp.id !== selectedId) {
      setPartFilter(NO_FILTER)
      setPartPage(0)
    }
    setSelectedId(comp.id)
    setEditingId(comp.id)
    setMode('edit')
    setFormSeed({ draft: toFormDraft(comp) })
  }

  // 删除：不可撤销，参赛行/基线/快照一并清掉，所以先 confirm 一次（文案里写明
  // 会连带删掉多少人的参赛记录）。删掉的正好是当前编辑对象时，表单退回新建态。
  // Deleting is irreversible and also clears participants/baselines/snapshots, so it
  // confirms first (the copy names how many entries go with it). If the deleted row
  // is the one being edited, the form falls back to create mode.
  async function remove(c: CompetitionAdminRow) {
    setDeletingId(c.id)
    try {
      await adminApi.deleteCompetition(c.id)
      setComps((prev) => prev.filter((x) => x.id !== c.id))
      if (selectedId === c.id) setSelectedId(null)
      if (editingId === c.id) startCreate()
      showToast('ok', t('competition.admin.deleted'))
    } catch (err) {
      showToast('err', err instanceof Error ? localizeApiError(err.message) : t('common.error'))
    } finally {
      setDeletingId(null)
    }
  }

  async function advance(comp: CompetitionAdminRow) {
    const next = NEXT_STATUS[comp.status]
    if (!next) return
    setAdvancingId(comp.id)
    try {
      const updated = await adminApi.updateCompetition(comp.id, { status: next })
      setComps((prev) => prev.map((c) => (c.id === updated.id ? updated : c)))
      if (editingIdRef.current === comp.id) setFormSeed({ draft: toFormDraft(updated), keepError: true })
      showToast(
        'ok',
        updated.autoEnrolled != null
          ? t('competition.admin.autoEnrolled', { n: updated.autoEnrolled })
          : t('admin.saved')
      )
    } catch (err) {
      showToast('err', err instanceof Error ? localizeApiError(err.message) : t('admin.saveError'))
    } finally {
      setAdvancingId(null)
    }
  }

  // 立即重算这场比赛的榜单：进行中的比赛本来最多 20 秒陈旧（读接口会按需刷新），
  // 这个按钮是给"改完参赛资格想马上看结果"的场合，跳过节流立刻算一遍。
  // Recompute this competition's board now: a running competition is already at most
  // ~20s stale (the read path refreshes on demand); this button is for "I just changed
  // an entry and want to see it immediately" and skips the throttle.
  async function refreshBoard(comp: CompetitionAdminRow) {
    setRefreshingId(comp.id)
    try {
      const res = await adminApi.refreshCompetitionBoard(comp.id)
      showToast('ok', res.refreshed ? t('competition.admin.refreshed') : t('competition.admin.refreshSkipped'))
      if (selectedId === comp.id) loadBoard(comp.id)
    } catch (err) {
      showToast('err', err instanceof Error ? localizeApiError(err.message) : t('common.error'))
    } finally {
      setRefreshingId(null)
    }
  }

  async function settle(comp: CompetitionAdminRow, acknowledgeFlags: boolean) {
    // 只有一种终审：ended 且过了 24 小时宽限期。内测期的"强制终审"（跳过状态与
    // 宽限期）已随后端一起移除——早于实际结束终审会漏掉尚未平仓和迟到的单，而名次
    // 一旦定格就是永久的。
    // One kind of settlement only: ended and past the 24h grace period. The beta-era
    // "force settle" went away with the backend bypass — settling early drops
    // still-open and late closes, and ranks are permanent once locked.
    setSettlingId(comp.id)
    try {
      // acknowledgeFlags 只在管理员于 SettleModal 勾了「已核查」时为 true（§1.14）。
      // true only when the admin ticked the acknowledgement in SettleModal (§1.14).
      const result = await adminApi.settleCompetition(comp.id, { acknowledgeFlags })
      setComps((prev) => prev.map((c) => (c.id === comp.id ? { ...c, status: 'settled' } : c)))
      showToast('ok', t('competition.admin.settleResult', { n: result.ranked }))
      if (selectedId === comp.id) {
        // 终审途中可能翻过页或换过筛选，按最新的那份重拉 / page or filter may have changed meanwhile; reload the current view
        void latest.current.loadParticipants(comp.id)
        loadBoard(comp.id)
      }
    } catch (err) {
      showToast('err', err instanceof Error ? localizeApiError(err.message) : t('admin.saveError'))
    } finally {
      setSettlingId(null)
    }
  }

  // ---- ③ 选中比赛：参赛者表 + 实时榜预览 / selected: participants + board ----
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // 换比赛后，上一场迟到的名单 / 榜单不能盖上来 / a late reply for the previous competition must not land on this one
  const selectedIdRef = useRef<string | null>(null)
  selectedIdRef.current = selectedId
  const selectedComp = selectedId ? (comps.find((c) => c.id === selectedId) ?? null) : null

  const [participants, setParticipants] = useState<ParticipantAdminRow[]>([])
  const [partFilter, setPartFilter] = useState<ParticipantFilter>(NO_FILTER)
  const [partPage, setPartPage] = useState(0)
  const [partTotal, setPartTotal] = useState(0)
  const [participantsLoading, setParticipantsLoading] = useState(false)
  const [participantsError, setParticipantsError] = useState<string | null>(null)
  const reasonDrafts = useRef<Record<string, string>>({})
  const [savingParticipantId, setSavingParticipantId] = useState<string | null>(null)

  const [board, setBoard] = useState<LeaderboardPayload | null>(null)
  const [boardLoading, setBoardLoading] = useState(false)
  const [boardError, setBoardError] = useState<string | null>(null)

  // 每次加载中止上一次：换比赛、翻页、换筛选时，迟到的旧结果不能盖上来
  // Each load aborts the previous one, so a late reply never overwrites a newer competition, page or filter
  const partCtrl = useRef<AbortController | null>(null)
  useEffect(() => () => partCtrl.current?.abort(), [])
  const loadParticipants = async (id: string) => {
    partCtrl.current?.abort()
    const ctrl = new AbortController()
    partCtrl.current = ctrl
    setParticipantsLoading(true)
    setParticipantsError(null)
    try {
      const res = await adminApi.competitionParticipantsPage(id, {
        limit: PARTICIPANTS_PAGE,
        offset: partPage * PARTICIPANTS_PAGE,
        q: partFilter.q || undefined,
        status: partFilter.status || undefined,
      }, ctrl.signal)
      if (partCtrl.current !== ctrl) return
      setPartTotal(res.total)
      // 这一页空了（人数变少）：退回有数据的最后一页 / the page emptied out: step back to the last one with rows
      if (res.items.length === 0 && partPage > 0) {
        setPartPage(Math.min(partPage - 1, Math.max(0, Math.ceil(res.total / PARTICIPANTS_PAGE) - 1)))
        return
      }
      setParticipants(res.items)
    } catch (err) {
      if (partCtrl.current === ctrl && !(ctrl.signal.aborted && isAbortError(err))) {
        setParticipantsError(err instanceof Error ? localizeApiError(err.message) : 'Load failed')
      }
    } finally {
      if (partCtrl.current === ctrl) setParticipantsLoading(false)
    }
  }

  const loadBoard = async (id: string) => {
    setBoardLoading(true)
    setBoardError(null)
    try {
      const next = await adminApi.competitionBoard(id)
      if (selectedIdRef.current === id) setBoard(next)
    } catch (err) {
      if (selectedIdRef.current !== id) return
      setBoardError(err instanceof Error ? localizeApiError(err.message) : 'Load failed')
      setBoard(null)
    } finally {
      if (selectedIdRef.current === id) setBoardLoading(false)
    }
  }

  useEffect(() => {
    if (!selectedId) {
      partCtrl.current?.abort()
      setParticipants([])
      return
    }
    void loadParticipants(selectedId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, partFilter, partPage])
  useEffect(() => {
    if (!selectedId) {
      setBoard(null)
      return
    }
    loadBoard(selectedId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId])

  async function disqualify(p: ParticipantAdminRow) {
    if (!selectedId) return
    setSavingParticipantId(p.id)
    try {
      const reason = (reasonDrafts.current[p.id] ?? '').trim() || null
      const updated = await adminApi.updateParticipant(selectedId, p.id, {
        disqualified: true,
        disqualifyReason: reason,
      })
      reasonDrafts.current[p.id] = ''
      setParticipants((prev) => prev.map((x) => (x.id === p.id ? { ...x, ...updated } : x)))
    } catch (err) {
      showToast('err', err instanceof Error ? localizeApiError(err.message) : t('admin.saveError'))
    } finally {
      setSavingParticipantId(null)
    }
  }

  async function restore(p: ParticipantAdminRow) {
    if (!selectedId) return
    setSavingParticipantId(p.id)
    try {
      const updated = await adminApi.updateParticipant(selectedId, p.id, { disqualified: false })
      setParticipants((prev) => prev.map((x) => (x.id === p.id ? { ...x, ...updated } : x)))
    } catch (err) {
      showToast('err', err instanceof Error ? localizeApiError(err.message) : t('admin.saveError'))
    } finally {
      setSavingParticipantId(null)
    }
  }

  // 管理员隐藏名字（§1.8）：公开榜单把这个人显示成「匿名选手」，站内不受影响。
  // PATCH 回包可能不带 nameHidden，合并时以请求值兜底。
  // Admin name hide (§1.8): the public board shows them as anonymous; in-app is untouched.
  // The PATCH reply may omit nameHidden, so the requested value backs the merge.
  async function toggleNameHidden(p: ParticipantAdminRow) {
    if (!selectedId) return
    const next = !p.nameHidden
    setSavingParticipantId(p.id)
    try {
      const updated = await adminApi.updateParticipant(selectedId, p.id, { nameHidden: next })
      setParticipants((prev) =>
        prev.map((x) => (x.id === p.id ? { ...x, ...updated, nameHidden: updated.nameHidden ?? next } : x)),
      )
    } catch (err) {
      showToast('err', err instanceof Error ? localizeApiError(err.message) : t('admin.saveError'))
    } finally {
      setSavingParticipantId(null)
    }
  }

  // 给 memo 的行一组不变的回调，内部总是调用最新的那几个函数 / stable callbacks for the memoised rows, always calling the latest closures
  const latest = useRef({ disqualify, restore, toggleNameHidden, loadParticipants })
  latest.current = { disqualify, restore, toggleNameHidden, loadParticipants }
  const participantActions = useMemo<ParticipantActions>(() => ({
    disqualify: (p) => void latest.current.disqualify(p),
    restore: (p) => void latest.current.restore(p),
    toggleNameHidden: (p) => void latest.current.toggleNameHidden(p),
  }), [])

  return (
    <div className="space-y-5">
      {toast && (
        <div
          className={`rounded-lg border px-4 py-2.5 text-sm ${
            toast.kind === 'err' ? 'border-down/40 bg-down/15 text-down' : 'border-up/40 bg-up/15 text-up'
          }`}
        >
          {toast.text}
        </div>
      )}

      {/* ① 比赛列表 / competition list */}
      <div className="glass p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="font-display text-lg font-semibold text-neutral-100">{t('competition.admin.list')}</h3>
          <button type="button" className="btn-primary px-4 py-1.5 text-xs" onClick={startCreate}>
            {t('competition.admin.create')}
          </button>
        </div>
        {listError && <p className="mt-2 text-sm text-down">{listError}</p>}
        {gSettings && <p className="mt-1 text-xs text-neutral-500">{t('admin.competitionPromo.featuredHint')}</p>}
        {listLoading ? (
          <div className="mt-3 space-y-2">
            <SkeletonLine width="100%" />
            <SkeletonLine width="100%" />
            <SkeletonLine width="100%" />
          </div>
        ) : comps.length === 0 ? (
          <p className="mt-4 text-sm text-neutral-400">{t('competition.empty')}</p>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="text-neutral-500">
                  <th className="py-1.5 pr-4 font-medium">{t('competition.admin.colName')}</th>
                  <th className="py-1.5 pr-4 font-medium">{t('competition.admin.colStatus')}</th>
                  <th className="py-1.5 pr-4 font-medium">{t('competition.admin.colMetric')}</th>
                  <th className="py-1.5 pr-4 font-medium">{t('competition.admin.colTrack')}</th>
                  <th className="py-1.5 pr-4 font-medium">{t('competition.admin.colWindow')}</th>
                  <th className="py-1.5 pr-4 font-medium">{t('competition.admin.colParticipants')}</th>
                  <th className="py-1.5 font-medium" />
                </tr>
              </thead>
              <tbody>
                {comps.map((c) => {
                  const next = NEXT_STATUS[c.status]
                  return (
                    <tr
                      key={c.id}
                      onClick={() => selectRow(c)}
                      className={`cursor-pointer border-t border-white/5 transition hover:bg-white/[0.03] ${
                        selectedId === c.id ? 'bg-prism-600/[0.06]' : ''
                      }`}
                    >
                      <td className="py-1.5 pr-4 text-neutral-200">
                        <span className="inline-flex flex-wrap items-center gap-1.5">
                          {gSettings &&
                            (() => {
                              const featured = gSettings.featuredCompetitionId === c.id
                              const blocked = !featured && !c.publicView
                              return (
                                <button
                                  type="button"
                                  className={`text-sm leading-none transition disabled:opacity-30 ${
                                    featured ? 'text-gold' : 'text-neutral-500 hover:text-gold'
                                  }`}
                                  disabled={savingFeatured || blocked}
                                  title={
                                    blocked
                                      ? t('admin.competitionPromo.featuredNeedsPublic')
                                      : featured
                                        ? t('admin.competitionPromo.unsetFeatured')
                                        : t('admin.competitionPromo.setFeatured')
                                  }
                                  aria-label={featured ? t('admin.competitionPromo.unsetFeatured') : t('admin.competitionPromo.setFeatured')}
                                  aria-pressed={featured}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    void toggleFeatured(c)
                                  }}
                                >
                                  {featured ? '★' : '☆'}
                                </button>
                              )
                            })()}
                          {/* 整行可点是给鼠标的；比赛名是键盘 / 读屏的入口（操作列里没有「编辑」按钮）。
                              aria-current 标出正在编辑的那场，代替只靠背景色的选中态。
                              The row click is for the mouse; the name is the keyboard / screen-reader way in
                              (the action column has no Edit button). aria-current marks the competition being
                              edited instead of the background tint alone. */}
                          <button
                            type="button"
                            className="text-left hover:underline"
                            aria-current={selectedId === c.id ? 'true' : undefined}
                            onClick={(e) => {
                              e.stopPropagation()
                              selectRow(c)
                            }}
                          >
                            {c.name}
                          </button>
                          {c.publicView && (
                            <span className="tag bg-prism-500/15 text-xs text-prism-200">
                              {t('admin.competitionPromo.publicTag')}
                            </span>
                          )}
                        </span>
                      </td>
                      <td className="py-1.5 pr-4">
                        <span className={`tag text-xs ${STATUS_TAG_CLASS[c.status]}`}>
                          {t(`competition.status.${STATUS_LABEL_KEY[c.status]}`)}
                        </span>
                      </td>
                      <td className="py-1.5 pr-4 text-neutral-400">{t(`leaderboard.boards.${c.metric}`)}</td>
                      <td className="py-1.5 pr-4 text-neutral-400">{t(`competition.track.${c.track}`)}</td>
                      <td className="num py-1.5 pr-4 text-neutral-500">
                        {c.startsAt ? fmtDate(c.startsAt) : '—'} → {c.endsAt ? fmtDate(c.endsAt) : '—'}
                      </td>
                      <td className="num py-1.5 pr-4 text-neutral-300">{c.participantCount}</td>
                      <td className="py-1.5" onClick={(e) => e.stopPropagation()}>
                        <div className="flex justify-end gap-2">
                          {next && (
                            <button
                              type="button"
                              className="btn-ghost whitespace-nowrap px-2.5 py-1 text-xs disabled:opacity-40"
                              disabled={advancingId === c.id}
                              onClick={() => (c.status === 'running' ? setPendingAction({ kind: 'end', comp: c }) : advance(c))}
                            >
                              {advancingId === c.id
                                ? t('common.loading')
                                : t(`competition.admin.advance.${ADVANCE_LABEL_KEY[c.status]}`)}
                            </button>
                          )}
                          {c.status === 'running' && (
                            <button
                              type="button"
                              className="btn-ghost whitespace-nowrap px-2.5 py-1 text-xs disabled:opacity-40"
                              disabled={refreshingId === c.id}
                              onClick={() => refreshBoard(c)}
                            >
                              {refreshingId === c.id ? t('common.loading') : t('competition.admin.refresh')}
                            </button>
                          )}
                          {c.status === 'ended' && (() => {
                            // §5.3 宽限期：结束（endsAt）后 24 小时内按钮禁用——真正的闸在
                            // 后端 settle_competition，这里只是不让管理员点了白等一个必然
                            // 400。settleOpensAt 算不出来（endsAt 缺失，理论上不会发生）时
                            // 不拦，交给后端兜底。
                            // §5.3 grace period: the button is disabled for 24h after endsAt —
                            // the real gate is settle_competition on the backend, this just
                            // avoids a click that's guaranteed to 400. If settleOpensAt can't
                            // be computed, don't block; the backend still enforces it.
                            const settleOpensAt = c.endsAt
                              ? (parseTime(c.endsAt)?.getTime() ?? NaN) + 24 * 60 * 60 * 1000
                              : null
                            const waiting = settleOpensAt != null && now < settleOpensAt
                            return (
                              <span className="inline-flex items-center gap-1.5">
                                {waiting && (
                                  <span className="text-xs text-neutral-500">
                                    {t('competition.admin.settleWait')}
                                  </span>
                                )}
                                <button
                                  type="button"
                                  className="btn-primary whitespace-nowrap px-2.5 py-1 text-xs disabled:opacity-40"
                                  disabled={settlingId === c.id || waiting}
                                  title={waiting ? t('competition.admin.settleWait') : undefined}
                                  onClick={() => setPendingAction({ kind: 'settle', comp: c })}
                                >
                                  {settlingId === c.id ? t('common.loading') : t('competition.admin.settle')}
                                </button>
                              </span>
                            )
                          })()}
                          {/* 删除：任何状态都可删（运营决定，2026-10-02）。已结算的比赛删掉后
                              已发的勋章不会收回，确认弹窗里写明了参赛人数。
                              Delete: any status (ops decision, 2026-10-02). Badges already
                              awarded by a settled competition are not revoked. */}
                          <button
                            type="button"
                            className="btn-ghost whitespace-nowrap px-2.5 py-1 text-xs text-down disabled:opacity-40"
                            disabled={deletingId === c.id}
                            onClick={() => setPendingAction({ kind: 'delete', comp: c })}
                          >
                            {deletingId === c.id ? t('common.loading') : t('competition.admin.delete')}
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ② 创建/编辑表单：草稿状态在组件自己里，打字不牵动本面板 / create-edit form; it owns its draft, so typing never re-renders this panel */}
      <CompetitionForm
        seed={formSeed}
        mode={mode}
        editingComp={editingComp}
        gSettings={gSettings}
        onCreated={onCreated}
        onUpdated={onUpdated}
        onCancel={startCreate}
      />

      {/* ②b 公开推广下半区：只在编辑一场已存在的比赛时出现；key 保证换比赛时整块重建。
          Promotion section, edit mode only; keyed so switching competitions rebuilds it. */}
      {mode === 'edit' && editingComp && (
        <CompetitionPromoSection key={editingComp.id} comp={editingComp} onToast={showToast} />
      )}

      {/* ③ 选中比赛：参赛者表 + 实时榜预览 / selected: participants + board preview */}
      {selectedId && selectedComp && (
        <div className="glass p-5">
          <h3 className="font-display text-lg font-semibold text-neutral-100">
            {t('competition.admin.participants.title')}
          </h3>
          <ParticipantsToolbar
            key={selectedId}
            filter={partFilter}
            total={partTotal}
            onChange={(next) => { setPartFilter(next); setPartPage(0) }}
          />
          {participantsError && <p className="mt-2 text-sm text-down">{participantsError}</p>}
          {participantsLoading ? (
            <div className="mt-3 space-y-2">
              <SkeletonLine width="100%" />
              <SkeletonLine width="100%" />
            </div>
          ) : participants.length === 0 ? (
            <p className="mt-3 text-sm text-neutral-400">{t(partFilter.q || partFilter.status ? 'competition.admin.participants.noMatch' : 'competition.admin.participants.empty')}</p>
          ) : (
            <ParticipantsTable
              participants={participants}
              savingId={savingParticipantId}
              reasonDrafts={reasonDrafts}
              actions={participantActions}
            />
          )}
          <ParticipantsPager page={partPage} total={partTotal} loading={participantsLoading} onPage={setPartPage} />

          <h3 className="mt-6 font-display text-lg font-semibold text-neutral-100">{t('competition.liveBoard')}</h3>
          {boardError && <p className="mt-2 text-sm text-down">{boardError}</p>}
          {boardLoading ? (
            <div className="mt-3 space-y-2">
              <SkeletonLine width="100%" />
              <SkeletonLine width="100%" />
            </div>
          ) : board && board.rows.length > 0 ? (
            <LiveBoardTable board={board} metric={selectedComp.metric} />
          ) : (
            !boardError && <p className="mt-3 text-sm text-neutral-400">{t('leaderboard.empty')}</p>
          )}
        </div>
      )}

      {pendingAction && pendingAction.kind !== 'settle' && (
        <ConfirmModal
          center
          title={pendingAction.kind === 'delete' ? t('competition.admin.delete') : t('competition.admin.advance.toEnded')}
          message={
            pendingAction.kind === 'delete'
              ? t('competition.admin.deleteConfirm', { name: pendingAction.comp.name, n: pendingAction.comp.participantCount })
              : t('competition.admin.endConfirm', { name: pendingAction.comp.name })
          }
          danger
          onCancel={() => setPendingAction(null)}
          onConfirm={() => {
            const action = pendingAction
            setPendingAction(null)
            if (action.kind === 'delete') void remove(action.comp)
            else void advance(action.comp)
          }}
        />
      )}

      {/* 终审：先过完整性检查（§1.14），见 SettleModal。/ Settle goes through the integrity check. */}
      {pendingAction && pendingAction.kind === 'settle' && (
        <SettleModal
          comp={pendingAction.comp}
          onCancel={() => setPendingAction(null)}
          onConfirm={(ack) => {
            const comp = pendingAction.comp
            setPendingAction(null)
            void settle(comp, ack)
          }}
        />
      )}
    </div>
  )
}
