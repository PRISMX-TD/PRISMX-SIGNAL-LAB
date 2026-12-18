// 2.0 一场比赛（样稿 竞技场.html → 交易比赛「AC 融合版」的详情）：
//   左边字幕条：状态、赛名、简介、倒计时（金属数字）、「你」这张卡（名次 / 参赛准备 / 已截止……）、这一场的事实；
//   右边：领奖台（前三名站在三块玻璃台阶上）→ 从第 4 名起的名次梯 → 规则和「成绩怎么算」。
//   手机上一列：赛名 → 领奖台 → 倒计时 → 你 → 名单 → 这一场 → 规则。
// 读数据、60 秒刷新、报名、公开昵称开关、分享都和旧详情（pages/CompetitionsPage 的 DetailView）一样，只换了样子。
// 样稿里的「刚刚谁升到第几名」「离领奖线还差多少」「每一名拿什么」要后端另给数据，这里不画。
//
// 2.0 competition detail: a caption rail on the left (status, name, description, metallic countdown, the
// "you" card, facts) and the podium, the ladder from 4th down and the rules on the right; one column on
// phones. Loading, the 60 s refresh, registration, the public-name switch and sharing are unchanged from
// the old DetailView. The sample's rank-move feed, gap-to-prize-line and per-rank prizes need data the
// backend doesn't send, so they are left out.
import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router-dom'
import type { TFunction } from 'i18next'
import { competitionApi } from '../../api/client'
import { fmtDate, fmtDay, fmtUsd, localizeApiError, parseTime } from '../../api/utils'
import type { CompetitionDetail, CompetitionEntry, CompetitionTrack, LeaderboardRow, MT5Account } from '../../api/types'
import { useAuth } from '../../store/auth'
import { useLive } from '../../store/live'
import { clearCompIntent, clearCompIntentFor, readCompIntent } from '../../utils/compIntent'
import {
  bindHint, classifyDetailError, fundsRule, gatesOfDetail, prepState, registerErrorKey, shouldClearIntent, type DetailLoadError,
} from '../../utils/compPrep'
import { regState, useNowTicker } from '../../utils/competitionTime'
import { EMPTY } from '../../utils/format'
import { competitionOpenAccountUrl } from '../../utils/openAccountLink'
import CashflowRules from '../CashflowRules'
import CompetitionDesc from '../competition/CompetitionDesc'
import PrepChecklist from '../competition/PrepChecklist'
import { badgeOf } from '../competition/ScoreText'
import { statusTagKey } from '../competition/compClock'
import Ic from '../dash2/Ic'
import ProfileLink from '../ProfileLink'
import ShareSheet, { type ShareSpec } from '../share/ShareSheet'
import { compCard, compPublicLink } from '../share/cardData'
import { SkeletonPage } from '../Skeleton'
import Switch from '../Switch'
import { CdCells, DAY_MS, Podium, StatusRow, cdAria, cls, fmtCompPct, fmtGap, goalOf, mdRange, scoreTone, useSecond, type PodiumSeat } from './parts'

// 参赛账户选择弹窗（居中）。焦点进弹窗、Tab 在里面转、Esc 关、背景不滚——和旧弹窗一样。
// Entry-account picker, centred. Focus moves in and is trapped, Esc closes, background scroll locks — as before.
function AccountPicker2({ accounts, track, busy, onCancel, onConfirm, publicNotice, t }: {
  accounts: MT5Account[]
  track: CompetitionTrack
  busy: boolean
  onCancel: () => void
  onConfirm: (login: string) => void
  publicNotice: boolean
  t: TFunction
}) {
  const [login, setLogin] = useState<string | null>(accounts[0]?.login ?? null)
  const panel = useRef<HTMLDivElement>(null)
  const titleId = useId()
  // 父组件每次重画都会给一个新的 onCancel；放进 ref，免得效果重跑、焦点被拉回面板。
  // The parent hands a new onCancel on every render; keep it in a ref so the effect doesn't re-run.
  const cancelRef = useRef(onCancel)
  cancelRef.current = onCancel
  useEffect(() => {
    const prevFocus = document.activeElement as HTMLElement | null
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    panel.current?.focus()
    const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') { cancelRef.current(); return }
      if (e.key !== 'Tab' || !panel.current) return
      const items = Array.from(panel.current.querySelectorAll<HTMLElement>(FOCUSABLE))
      if (items.length === 0) return
      const first = items[0]
      const last = items[items.length - 1]
      if (e.shiftKey && (document.activeElement === first || !panel.current.contains(document.activeElement))) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = prevOverflow
      prevFocus?.focus?.()
    }
  }, [])

  return createPortal(
    <div className="dsh dsh-ab-scrim fixed inset-0 z-overlay flex items-center justify-center p-6" onClick={onCancel}>
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="dsh-ab-dlg" onClick={(e) => e.stopPropagation()}>
        <h3 id={titleId}>{t('competition.pickAccount')}</h3>
        <p className="dsh-ab-dlg-sub">{t(track === 'demo' ? 'competition.pickAccountHintDemo' : 'competition.pickAccountHint')}</p>
        {publicNotice && <p className="dsh-ab-dlg-warn">{t('competition.publicNotice')}</p>}
        <div className="dsh-ab-acc" role="radiogroup" aria-labelledby={titleId}>
          {accounts.map((a) => (
            <button key={a.login} type="button" role="radio" aria-checked={login === a.login} onClick={() => setLogin(a.login)}
              className={cls('dsh-ab-acc-i', login === a.login && 'is-on')}>
              <span className="num">{a.login}</span>
              {a.accountName && <small>{a.accountName}</small>}
              <i aria-hidden="true">{login === a.login && <Ic n="check" />}</i>
            </button>
          ))}
        </div>
        <div className="dsh-ab-dlg-acts">
          <button type="button" onClick={onCancel} disabled={busy} className="dsh-tbtn">{t('common.cancel')}</button>
          <button type="button" onClick={() => login && onConfirm(login)} disabled={busy || !login} className="dsh-btn dsh-primary">{t('competition.register')}</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

// 已平仓几笔：门槛不大时一格一笔，太多就画成一条 / closed trades: one cell per trade for small gates, else one bar
function Seg({ x, n, t }: { x: number; n: number; t: TFunction }) {
  const full = n > 0 && x >= n
  const cells = n > 0 && n <= 20
  return (
    <span className={cls('dsh-cz-seg', full && 'is-full')} role="img" aria-label={t('competition.closedCount', { x, n })}>
      {cells ? (
        <span style={{ gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` }}>
          {Array.from({ length: n }, (_, i) => <i key={i} className={i < x ? 'on' : ''} />)}
        </span>
      ) : (
        <span className="is-bar"><i className="on" style={{ width: `${n > 0 ? Math.min(100, (x / n) * 100) : 0}%` }} /></span>
      )}
      <small className="num">{t('competition.closedCount', { x, n })}{full ? ` · ${t('ar2b.c.gateMet')}` : ''}</small>
    </span>
  )
}

// 字幕条里的倒计时：自己每秒走，不让整页每秒重画 / ticks on its own so the page doesn't re-render every second
function DetailClock({ detail, t }: { detail: CompetitionDetail; t: TFunction }) {
  const sec = useSecond(detail.status !== 'settled')
  const goal = goalOf(detail, sec, t)
  if (!goal) {
    const starts = parseTime(detail.startsAt)?.getTime() ?? null
    const ends = parseTime(detail.endsAt)?.getTime() ?? null
    const days = starts != null && ends != null ? Math.max(1, Math.round((ends - starts) / DAY_MS)) : null
    return (
      <>
        <p className="dsh-ab-k">{days != null ? t('ar2b.c.settledDays', { n: days }) : t('competition.status.settled')}</p>
        <p className="dsh-cz-range num">{mdRange(detail)}</p>
      </>
    )
  }
  return (
    <>
      <p className="dsh-ab-k">{goal.label}</p>
      {goal.at != null ? (
        <span role="timer" aria-label={cdAria(goal.label, goal.at - sec, t)}><CdCells ms={goal.at - sec} t={t} className="dsh-ab-metal" /></span>
      ) : (
        <span className="dsh-ab-cd dsh-ab-hold"><b>{t('ar2b.c.reviewing')}</b></span>
      )}
      <small>{goal.sub}</small>
    </>
  )
}

export default function CompDetail2({ id, onBack, t }: { id: string; onBack: () => void; t: TFunction }) {
  // 账户取全站共享的 useLive().accounts（和下单弹窗同一个来源），按本场赛道在本地过滤；后端仍会复核。
  // Accounts from the app-wide useLive().accounts (same source as the order modal), filtered by track
  // locally; the backend re-checks.
  const { accounts } = useLive()
  const nowMs = useNowTicker()
  const [detail, setDetail] = useState<CompetitionDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const { user, refreshUser } = useAuth()
  const [loadError, setLoadError] = useState<DetailLoadError | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [nameBusy, setNameBusy] = useState<string | null>(null)
  const [nameError, setNameError] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [registering, setRegistering] = useState(false)
  const [registerError, setRegisterError] = useState<string | null>(null)
  const [registerMsg, setRegisterMsg] = useState<string | null>(null)
  const [share, setShare] = useState<ShareSpec | null>(null)
  const [inn, setInn] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    competitionApi.detail(id)
      .then((res) => { if (!cancelled) setDetail(res) })
      .catch((err) => {
        if (cancelled) return
        const kind = classifyDetailError(err)
        setLoadError(kind)
        // 不存在 / 已下线：作废指向它的报名意图 / gone: drop a sign-up intent pointing at it
        if (kind === 'notFound') clearCompIntentFor(id)
      })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [id, attempt])

  // 已报名 / 截止 / 结束时作废本场的报名意图 / drop this competition's intent once entered, closed or over
  useEffect(() => {
    if (!detail || readCompIntent() !== detail.id.toLowerCase()) return
    if (shouldClearIntent(detail, Date.now())) clearCompIntent()
  }, [detail])

  // 进行中每 60 秒重拉一次，切回前台立刻拉一次；其余状态榜单不会再变，不拉。
  // Running: refetch every 60 s and on returning to the foreground; other states don't change, no polling.
  useEffect(() => {
    if (detail?.status !== 'running') return
    let cancelled = false
    const pull = () => {
      competitionApi.detail(id)
        .then((res) => { if (!cancelled) setDetail(res) })
        .catch(() => { /* 静默：屏幕上已有数据 / silent: data is already on screen */ })
    }
    const timer = setInterval(pull, 60_000)
    const onVisibility = () => { if (!document.hidden) pull() }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelled = true
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [id, detail?.status])

  useEffect(() => {
    if (!detail) return
    const r = requestAnimationFrame(() => setInn(true))
    return () => cancelAnimationFrame(r)
  }, [!!detail])

  async function refreshDetail() {
    try { setDetail(await competitionApi.detail(id)) } catch { /* 详情已在屏幕上 / already on screen */ }
  }

  async function handleRegister(login: string) {
    setRegistering(true)
    setRegisterError(null)
    try {
      await competitionApi.register(id, login)
      setPickerOpen(false)
      // 只清本场的意图，再刷新 user，让 pendingCompetition 跟上 / clear only this intent, then refresh the user
      clearCompIntentFor(id)
      void refreshUser()
      setRegisterMsg(t('competition.registerSuccess'))
      await refreshDetail()
    } catch (err) {
      const key = registerErrorKey(err)
      setRegisterError(key ? t(key) : err instanceof Error ? localizeApiError(err.message) : t('common.error'))
    } finally {
      setRegistering(false)
    }
  }

  // 乐观切换，失败回滚 / optimistic toggle, rolled back on failure
  async function togglePublicName(login: string, show: boolean) {
    const prev = detail?.myEntries.find((e) => e.login === login)?.publicName ?? null
    const patch = (value: boolean | null) =>
      setDetail((d) => d && { ...d, myEntries: d.myEntries.map((e) => (e.login === login ? { ...e, publicName: value } : e)) })
    setNameBusy(login)
    setNameError(null)
    patch(show)
    try {
      await competitionApi.setPublicName(id, login, show)
    } catch {
      patch(prev)
      setNameError(t('competition.publicNameFailed'))
    } finally {
      setNameBusy(null)
    }
  }

  const back = (
    <button type="button" onClick={onBack} className="dsh-cz-back"><Ic n="left" />{t('competition.backToList')}</button>
  )

  if (loading) return <SkeletonPage cards={2} />

  if (loadError || !detail) {
    const kind = loadError ?? 'retry'
    return (
      <div className="dsh-ab-err">
        <b>{kind === 'forbidden' ? t('gamification.admin.visibleOff') : kind === 'notFound' ? t('competition.err.notFound') : t('competition.err.retry')}</b>
        {kind === 'notFound' && back}
        {kind === 'retry' && <button type="button" onClick={() => setAttempt((n) => n + 1)} className="dsh-tbtn">{t('competition.err.retryBtn')}</button>}
      </div>
    )
  }

  const tagKey = statusTagKey(detail, nowMs)
  const rState = regState(detail, nowMs)
  const enteredLogins = new Set(detail.myEntries.map((e) => e.login))
  const gates = gatesOfDetail(detail)
  // 代理的开户链接只放行白名单；比赛自己的只挡非 http(s) / agent links pass the allowlist; the competition's own only safeHttpUrl
  const openAccountUrl = competitionOpenAccountUrl(detail.openAccountUrl, detail.openAccountFromAgent === true)
  const prep = prepState({
    emailVerified: user?.emailVerified !== false,
    accounts,
    track: detail.track,
    gates,
    enteredLogins,
    hasOpenAccountUrl: openAccountUrl !== '',
  })
  const availableAccounts = prep.eligible
  const isOver = detail.status === 'ended' || detail.status === 'settled'
  const isSignup = detail.enrollment === 'signup'
  const showPrep = isSignup && enteredLogins.size === 0 && rState !== 'closed' && !isOver
  const openPicker = () => { setPickerOpen(true); setRegisterError(null) }
  const rows = detail.board.rows
  const myRows = new Map(rows.filter((r) => r.isSelf).map((r) => [r.login, r]))
  const boardHeading = detail.status === 'settled' ? t('competition.finalBoard') : t('competition.liveBoard')
  const isPre = detail.status === 'upcoming'

  // ── 领奖台 / podium ──
  const seat = (k: number): PodiumSeat | null => {
    if (isPre) return null
    const r = rows.find((x) => x.rank === k)
    return r ? {
      name: <ProfileLink profileId={r.profileId} className="truncate">{r.displayName}</ProfileLink>,
      score: r.score, badgeId: r.equippedBadge, badgeTier: r.equippedBadgeTier, isSelf: r.isSelf,
    } : null
  }
  const podKicker = detail.status === 'running'
    ? <><i className="dsh-lamp" aria-hidden="true" />{t('ar2b.c.podLive')}</>
    : detail.status === 'ended' ? t('ar2b.c.podWait') : detail.status === 'settled' ? t('ar2b.c.podFinal') : t('ar2b.c.podPre')

  // ── 你 / you ──
  const live = detail.myEntries.filter((e) => !e.disqualified)
  const main: CompetitionEntry | null = live[0] ?? detail.myEntries[0] ?? null
  const others = main ? detail.myEntries.filter((e) => e.login !== main.login) : []
  const rankOf = (e: CompetitionEntry) => e.finalRank ?? myRows.get(e.login)?.rank ?? null
  const scoreOf = (e: CompetitionEntry) => myRows.get(e.login)?.score ?? e.finalScore ?? null
  const shareBtn = (e: CompetitionEntry) => (e.finalRank != null && !e.disqualified && detail.metric === 'return_pct' ? (
    <button type="button" className="dsh-tbtn"
      onClick={() => setShare({ type: 'D', variants: [{ key: e.login, label: '', input: { comp: compCard(
        detail.name, e.finalRank!, (e.finalScore ?? myRows.get(e.login)?.score ?? 0) * 100,
        detail.participants ?? rows.length,
        detail.publicView ? compPublicLink(detail.id) : undefined) } }] })}>
      {t('share.button')}
    </button>
  ) : null)
  const enrollMsgs = (
    <>
      {registerMsg && <p className="dsh-cz-msg dsh-is-up">{registerMsg}</p>}
      {registerError && <p className="dsh-cz-msg dsh-is-down" role="alert">{registerError}</p>}
    </>
  )
  const pubSwitches = detail.publicView === true && detail.myEntries.length > 0 && (
    <div className="dsh-cz-pub">
      {detail.myEntries.map((e) => (
        <label key={e.login} className="dsh-cz-sw">
          <span className="min-w-0">
            <b>{t('competition.publicName')}{detail.myEntries.length > 1 && <span className="num"> · {e.login}</span>}</b>
            <small>{t('competition.publicNameHint')}</small>
          </span>
          <Switch checked={e.publicName === true} busy={nameBusy === e.login} onChange={(v) => void togglePublicName(e.login, v)} aria-label={t('competition.publicName')} />
        </label>
      ))}
      {nameError && <span className="dsh-cz-msg dsh-is-down">{nameError}</span>}
    </div>
  )
  const moreBtn = rState === 'open' && enteredLogins.size > 0 && availableAccounts.length > 0 && (
    <button type="button" onClick={openPicker} className="dsh-tbtn">{t('competition.registerMore')}</button>
  )

  let you: JSX.Element
  let mine = false
  if (main && main.disqualified && live.length === 0) {
    mine = true
    you = (
      <>
        <p className="dsh-ab-k is-you num">{t('ar2b.c.you')} · {main.login}</p>
        <h3 className="dsh-cz-yh is-dq">{t('competition.disqualified')}</h3>
        <p className="dsh-cz-yd">{t('ar2b.c.dqDesc')}</p>
        <div className="dsh-cz-acts"><Link to="/support" className="dsh-tbtn">{t('ar2b.c.support')}</Link>{moreBtn}</div>
        {enrollMsgs}
      </>
    )
  } else if (main) {
    mine = true
    const rk = rankOf(main)
    const sc = scoreOf(main)
    const fin = main.finalRank != null
    const above = rk != null && rk > 1 && !fin ? rows.find((r) => r.rank === rk - 1) ?? null : null
    you = (
      <>
        <p className="dsh-ab-k is-you num">{t('ar2b.c.you')} · {main.login}{detail.myEntries.length > 1 ? ` · ${t('ar2b.c.nAccounts', { n: detail.myEntries.length })}` : ''}</p>
        <div className="dsh-cz-yl">
          <b className={cls('dsh-cz-yn num', rk != null ? 'dsh-ab-metal' : 'is-0')}>{rk != null ? rk : EMPTY}</b>
          <div className="dsh-cz-yt">
            <p className="dsh-cz-ys">{fin ? t('ar2b.c.finalRankN', { n: rk }) : rk != null ? t('leaderboard.rankLabel', { n: rk }) : t('competition.myPending')}</p>
            {sc != null && rk != null && <p className={cls('dsh-cz-yv num', scoreTone(detail.metric, sc))}>{fmtCompPct(detail.metric, sc, true)}</p>}
          </div>
        </div>
        {above && sc != null && <p className="dsh-cz-yu num">{t('ar2b.c.toAbove', { n: rk! - 1, v: fmtGap(above.score - sc) })}</p>}
        {!isOver && (
          <>
            <div className="dsh-cz-sg"><Seg x={main.sample ?? 0} n={gates.minTrades} t={t} /></div>
            {main.scoringFrom && <p className="dsh-cz-yf num">{t('competition.scoringFrom')} {fmtDate(main.scoringFrom)}</p>}
            {detail.status !== 'running' && <p className="dsh-cz-yd">{t('competition.firstOrderWait')}</p>}
          </>
        )}
        {others.length > 0 && (
          <ul className="dsh-cz-oth">
            {others.map((e) => {
              const r = rankOf(e)
              const s = scoreOf(e)
              return (
                <li key={e.login} className={e.disqualified ? 'is-dq' : ''}>
                  <span className="num">{e.login}</span>
                  <span className="num">{e.disqualified ? t('competition.disqualified') : r != null ? `#${r}` : t('ar2b.c.pendingShort')}</span>
                  <span className={cls('num', s != null && scoreTone(detail.metric, s))}>{s != null && !e.disqualified ? fmtCompPct(detail.metric, s, true) : ''}</span>
                  {!isOver && !e.disqualified && <small className="num">{t('competition.closedCount', { x: e.sample ?? 0, n: gates.minTrades })}</small>}
                  {shareBtn(e)}
                </li>
              )
            })}
          </ul>
        )}
        {pubSwitches}
        <div className="dsh-cz-acts">
          {detail.status === 'running' && (
            <Link to="/app" className="dsh-btn dsh-primary">{detail.myEntries.every((e) => !e.sample) ? t('competition.firstOrder') : t('ar2b.c.goTrade')}</Link>
          )}
          {shareBtn(main)}
          {moreBtn}
        </div>
        {enrollMsgs}
      </>
    )
  } else if (showPrep) {
    const done = prep.steps.filter((s) => s.done).length
    you = (
      <>
        <p className="dsh-ab-k num">{t('ar2b.c.prepK', { x: done, n: prep.steps.length })}</p>
        <h3 className="dsh-cz-yh">{rState === 'notOpen' ? t('competition.regNotOpen') : t('ar2b.c.prepH')}</h3>
        {rState === 'notOpen' && detail.regOpensAt && <p className="dsh-cz-yd num">{t('competition.pub.notOpen', { time: fmtDate(detail.regOpensAt) })}</p>}
        <PrepChecklist
          prep={prep}
          gates={gates}
          openAccountUrl={openAccountUrl}
          hint={availableAccounts.length > 0 ? null : bindHint(accounts, detail.track)}
          canRegister={rState === 'open' && availableAccounts.length > 0}
          onRegister={openPicker}
          t={t}
        />
        {enrollMsgs}
      </>
    )
  } else if (!isSignup && !isOver) {
    you = (
      <>
        <p className="dsh-ab-k">{t('ar2b.c.autoK')}</p>
        <h3 className="dsh-cz-yh">{t('ar2b.c.autoH')}</h3>
        <p className="dsh-cz-yd">{t('ar2b.c.autoD', { track: t(`competition.track.${detail.track}`) })}</p>
      </>
    )
  } else {
    you = (
      <>
        <p className="dsh-ab-k">{t('ar2b.c.you')}</p>
        <h3 className="dsh-cz-yh">{isOver ? t('ar2b.c.outOver') : t('competition.regClosed')}</h3>
        <p className="dsh-cz-yd">{t('ar2b.c.outHint')}</p>
      </>
    )
  }

  // ── 这一场 / facts ──
  const rule = fundsRule(gates)
  const fundsText = rule.kind === 'exact'
    ? t('competition.prep.fundsExact', { usd: fmtUsd(rule.usd) })
    : rule.kind === 'range'
      ? t('competition.prep.fundsRange', { min: fmtUsd(rule.min), max: fmtUsd(rule.max) })
      : t('competition.prep.fundsMin', { min: fmtUsd(rule.min) })
  const facts: [string, string][] = [
    ...(detail.prizeNote ? [[t('competition.prizeLabel'), detail.prizeNote] as [string, string]] : []),
    [t('competition.starts'), detail.startsAt ? fmtDate(detail.startsAt) : EMPTY],
    [t('competition.ends'), detail.endsAt ? fmtDate(detail.endsAt) : EMPTY],
    ...(isSignup ? [[t('competition.regWindow'), `${detail.regOpensAt ? fmtDay(detail.regOpensAt) : EMPTY} – ${detail.regClosesAt ? fmtDay(detail.regClosesAt) : EMPTY}`] as [string, string]] : []),
    ...(detail.participants != null ? [[t('ar2b.c.joined'), t('ar2b.c.accounts', { n: detail.participants })] as [string, string]] : []),
    [t('ar2b.c.funds'), fundsText],
    [t('ar2b.c.gate'), t('competition.pub.ruleMinTrades', { n: gates.minTrades })],
  ]

  // ── 名单（第 4 名起）/ ladder from 4th down ──
  const ladder = rows.filter((r) => r.rank > 3)
  const maxAbs = Math.max(...rows.map((r) => Math.abs(r.score)), 1e-9)
  const row = (r: LeaderboardRow) => (
    <li key={`${r.rank}-${r.login}`} className={cls('dsh-cz-cl', r.isSelf && 'is-me')}>
      <span className="dsh-cz-cln num">{r.rank}</span>
      <span className="dsh-cz-clw">
        {badgeOf(r.equippedBadge, r.equippedBadgeTier)}
        <ProfileLink profileId={r.profileId} className="truncate">{r.displayName}</ProfileLink>
        {r.isSelf && <span className="dsh-ab-you">{t('leaderboard.youTag')}</span>}
      </span>
      <span className="dsh-cz-cla num">{r.login}</span>
      <span className="dsh-cz-clb" aria-hidden="true"><i style={{ width: `${Math.max(2, (Math.max(0, r.score) / maxAbs) * 100)}%` }} /></span>
      <span className={cls('dsh-cz-cls num', scoreTone(detail.metric, r.score))}>{fmtCompPct(detail.metric, r.score, true)}</span>
    </li>
  )
  const emptyHint = isPre ? t('ar2b.c.emptyPre') : detail.status === 'settled' ? t('ar2b.c.noneHint') : t('competition.ticker.empty')

  return (
    <div className={cls('dsh-cz dsh-cz-one', inn && 'is-in')}>
      <ShareSheet spec={share} onClose={() => setShare(null)} />
      {back}
      <div className="dsh-cz-split">
        <aside className="dsh-cz-side" aria-label={detail.name}>
          <div className="dsh-cz-hd">
            <StatusRow c={detail} tagKey={tagKey} t={t} />
            <h2 className="dsh-cz-dn">{detail.name}</h2>
            {detail.description && <CompetitionDesc title={detail.name} text={detail.description} t={t} />}
          </div>
          <div className="dsh-cz-clk"><DetailClock detail={detail} t={t} /></div>
          <div className={cls('dsh-cz-you', mine && 'is-mine')}>{you}</div>
          <div className="dsh-cz-fx">
            <p className="dsh-ab-k">{t('ar2b.c.factsK')}</p>
            <dl className="dsh-cz-facts num">
              {facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
            </dl>
          </div>
        </aside>

        <section className="dsh-cz-desk" aria-label={boardHeading}>
          <Podium seats={[seat(1), seat(2), seat(3)]} mode={isPre ? 'pre' : detail.status === 'settled' ? 'final' : 'live'} t={t} kicker={podKicker} metric={detail.metric} />
          {isPre && detail.prizeNote && <p className="dsh-cz-podz"><small>{t('competition.prizeLabel')}</small>{detail.prizeNote}</p>}

          <div className="dsh-cz-lad">
            <header className="dsh-cz-lh">
              {ladder.length > 0 && <p className="dsh-ab-k">{t('ar2b.c.from4')}</p>}
              <div className="dsh-cz-lr">
                <h3>{boardHeading}</h3>
                {detail.status === 'running' && <span className="dsh-cz-live"><i className="dsh-lamp" aria-hidden="true" />{t('competition.ticker.live')}</span>}
                {detail.pendingSettle && <span className="dsh-cz-warn">{t('competition.pendingSettle')}</span>}
                {rows.length > 0 && <span className="dsh-cz-cnt num">{t('ar2b.c.onBoard', { n: rows.length })}</span>}
              </div>
            </header>
            {rows.length === 0 ? (
              <div className="dsh-cz-empty"><b>{t('leaderboard.empty')}</b><span>{emptyHint}</span></div>
            ) : ladder.length === 0 ? (
              <p className="dsh-cz-few">{t('ar2b.c.few', { n: rows.length })}</p>
            ) : (
              <ol className="dsh-cz-ol">{ladder.map(row)}</ol>
            )}
          </div>

          <div className="dsh-cz-rules">
            <div>
              <p className="dsh-ab-k">{t('ar2b.c.rulesK')}</p>
              <ol className="dsh-cz-rl">
                <li>{t('competition.rules.scoringFrom')}</li>
                <li>{t('competition.rules.minSamples')}</li>
                <li>{t('competition.rules.final')}</li>
              </ol>
            </div>
            {/* 出入金计分说明，本金门槛取本场的 gates（单场可以覆盖全局）/ cash-flow explainer; this competition's own gates */}
            <div><CashflowRules minBaselineUsd={detail.board.gates.minBaselineUsd} maxBaselineUsd={detail.board.gates.maxBaselineUsd} variant="competition" /></div>
          </div>
        </section>
      </div>

      {pickerOpen && (
        <AccountPicker2
          accounts={availableAccounts}
          track={detail.track}
          busy={registering}
          onCancel={() => setPickerOpen(false)}
          onConfirm={handleRegister}
          publicNotice={detail.publicView === true}
          t={t}
        />
      )}
    </div>
  )
}
