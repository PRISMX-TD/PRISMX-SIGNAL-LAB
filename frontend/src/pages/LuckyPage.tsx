// 幸运轮盘页（v2 多期，2026-10-22 重做界面）。可以同时有好几期：没有期 → 「暂未开放」+ 我的奖品；
// 一期 → 直接显示；多期 → 顶部切换（期名 + 该期未用券数），记住上次选的期。
// 左边是舞台：期名、开放时间、倒计时，转盘（中间的按钮就是抽奖键），下面是券叠、一句随结果变化的
// 鼓励的话和音效开关。右边是票夹（我的抽奖券）、奖品一览、我的奖品（跨期）。
// 结果由后端决定：点按钮 → POST /lucky-wheel/spin {roundId} → 转到返回的 slotIndex → 停下再弹揭晓卡。
// 按概率模式抽中已抽完的格：转盘照样停在那一格，揭晓卡说「这份奖品刚刚被抽完了」。
// 节日（站内节日日历，用户可在账户设置里关掉）只换皮：灯珠 / 轮缘 / 指针配色、问候语、中奖彩纸的图案。
// Lucky wheel page (v2, rounds side by side; UI redone 2026-10-22). None -> "not open" plus My prizes;
// one -> shown directly; several -> a switcher (name + unused-ticket badge) that remembers the pick.
// Left: the stage (name, window, countdown, the wheel whose hub is the spin button, then the ticket
// stack, an encouraging line that follows the outcome, and the sound toggle). Right: the ticket wallet,
// the prize list and the cross-round My prizes. The backend picks the result; we spin to its slotIndex,
// then show the reveal card. A festival (the site calendar; users can switch it off) only reskins:
// bulb / rim / pointer colours, a greeting and the confetti pieces.
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router-dom'
import { luckyApi } from '../api/client'
import type { LuckyDraw, LuckySpinResult, LuckyState } from '../api/luckyTypes'
import { localizeApiError } from '../api/utils'
import { FestivalEmptyMini } from '../festival/FestivalDecor'
import { useFestivalOptional } from '../festival/FestivalProvider'
import type { LuckyWheelHandle } from '../components/lucky/LuckyWheel'
import HorizonWheel from '../components/ar2b/HorizonWheel'
import { CdCells, cls } from '../components/ar2b/parts'
import Ic from '../components/dash2/Ic'
import Reveal2 from '../components/ar2b/Reveal2'
import TicketWallet from '../components/lucky/TicketWallet'
import { playMiss, playRetry, playWin, primeAudio, setSoundEnabled, soundEnabled } from '../components/lucky/luckySound'
import { slicePath, slotColor } from '../components/lucky/wheelArt'
import { useAuth } from '../store/auth'
import { countdownParts, fmtWindow } from '../utils/luckyCountdown'
import { resolveSlot } from '../utils/luckySlot'
import {
  cheerKey, isWheelClosed, openRounds, pickRound, readLastRound, revealCopy, withTicketsLeft, wonDraws, writeLastRound, type Outcome,
} from '../utils/luckyView'
import type { LuckyPrizePublic } from '../api/luckyTypes'
import { newRequestId } from '../utils/luckyWheel'
import { onRovingKeyDown } from '../utils/rovingTabs'
import '../components/lucky/luckyPage.css'
import { zhUi } from '../api/luckyText'

const pad = (n: number) => (n < 10 ? `0${n}` : String(n))

// 倒计时自己每秒走，转盘和奖池不跟着重画 / the countdown ticks on its own; the wheel and pool don't re-render
function LuckyClock({ to, label }: { to: string | undefined; label: string }) {
  const { t } = useTranslation()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])
  const cd = countdownParts(to, now)
  if (!cd || cd.done) return null
  return (
    <div className="dsh-lz-clk" role="timer" aria-label={`${label} ${cd.d} ${t('lucky.unitD')} ${pad(cd.h)}:${pad(cd.m)}:${pad(cd.s)}`}>
      <p className="dsh-ab-k">{label}</p>
      <CdCells ms={(((cd.d * 24 + cd.h) * 60 + cd.m) * 60 + cd.s) * 1000} t={t} className="dsh-ab-metal" />
    </div>
  )
}

type Reveal = { draw: LuckySpinResult; color: string }

// 奖品说明：最多两行；放不下时点一下展开全文（手机没有悬停，title 看不到），再点收起。桌面悬停仍有 title。
// A prize's description: up to two lines; when it doesn't fit, a tap expands the full text (phones have no
// hover for the title) and another tap folds it. Desktop hover keeps the title.
function PrizeDesc({ text }: { text: string }) {
  const ref = useRef<HTMLElement>(null)
  const [open, setOpen] = useState(false)
  const [cut, setCut] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || open) return
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1)
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [text, open])
  const can = cut || open
  return (
    <small
      ref={ref}
      className={cls('dsh-lz-pd rtl-auto', open && 'is-open', can && 'is-cut')}
      title={open ? undefined : text}
      role={can ? 'button' : undefined}
      tabIndex={can ? 0 : undefined}
      aria-expanded={can ? open : undefined}
      onClick={can ? () => setOpen((v) => !v) : undefined}
      onKeyDown={can ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen((v) => !v) } } : undefined}
    >
      {text}
    </small>
  )
}

// 2.0（2026-12-18，样稿「D 地平线」）：奖池——每格一行，前面是后台给的颜色，没有框。
// 2.0 prize pool: one row per slot, led by its admin-set colour, no card.
function PrizePool({ prizes }: { prizes: LuckyPrizePublic[] }) {
  const { t } = useTranslation()
  return (
    <>
      <header className="dsh-lz-ph">
        <span className="dsh-ab-k">{t('ar2b.l.pool')}</span>
        <span className="dsh-lz-ph-n num">{t('lucky.slots', { n: prizes.length })}</span>
      </header>
      <ul className="dsh-lz-pl">
        {prizes.map((p, i) => (
          <li key={p.id} style={{ ['--c' as string]: slotColor(p.color, i) } as React.CSSProperties}>
            <i className="dsh-lz-dot" aria-hidden="true" />
            <span className="dsh-lz-pl-t">
              <b className="rtl-auto">{p.name}</b>
              {p.description && <PrizeDesc text={p.description} />}
            </span>
            {(p.kind === 'pro_days' || p.kind === 'custom') && <span className="dsh-lz-tag">{t(`lucky.kindTag.${p.kind}`)}</span>}
          </li>
        ))}
      </ul>
    </>
  )
}

// 我的奖品入口（跨期）：共几个、几个待领取 / the cross-round My prizes entry
function MineEntry({ draws }: { draws: LuckyDraw[] }) {
  const { t } = useTranslation()
  const won = wonDraws(draws)
  const pending = won.filter((d) => d.fulfillmentStatus === 'pending').length
  return (
    <Link to="/lucky/prizes" className="dsh-lz-mine">
      <span className="dsh-lz-mine-t">
        <b>{t('lucky.myPrizes')}</b>
        <small className="num">{won.length ? t('ar2b.l.mineSub', { n: won.length }) : t('lucky.noPrizes')}</small>
      </span>
      {pending > 0 && <span className="dsh-lz-due num">{t('ar2b.l.due', { n: pending })}</span>}
      <Ic n="right" />
    </Link>
  )
}

export default function LuckyPage() {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const { refreshUser } = useAuth()
  const festival = useFestivalOptional()?.festival ?? null
  const [state, setState] = useState<LuckyState | null>(null)
  const [draws, setDraws] = useState<LuckyDraw[]>([])
  const [err, setErr] = useState('')
  const [spinning, setSpinning] = useState(false)
  const [reveal, setReveal] = useState<Reveal | null>(null)
  const [sound, setSound] = useState(soundEnabled)
  const [last, setLast] = useState<Outcome>(null)
  const [missStreak, setMissStreak] = useState(0)
  // 结果回来、剩余张数真正变了才让「可用券」的数字跳一下（2.0 起不再画券叠，撕券动画随之拿掉）
  // Pops the "available" count once the new total arrives (2.0 drops the ticket stack and its tear animation)
  const [bump, setBump] = useState(0)
  // 上次选的期（localStorage，读不到就是 null）/ the last picked round (null when storage is unavailable)
  const [selId, setSelId] = useState<string | null>(() => readLastRound())
  const wheel = useRef<LuckyWheelHandle>(null)
  // 同步锁：state 更新是异步的，连点两下时 spinning 还没变 true，靠它挡住第二个请求。
  // Synchronous lock: `spinning` only flips after a render, so a fast double-click would slip a second
  // request through; this ref closes that gap.
  const spinLock = useRef(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  const errText = (e: unknown) => (e instanceof Error ? localizeApiError(e.message) : t('common.error'))

  const load = () => Promise.all([luckyApi.state(), luckyApi.draws()])
    .then(([s, d]) => { setState(s); setDraws(d.draws) })
    .catch((e) => setErr(errText(e)))
  // 换语言时重拉：期名、奖品名的英文版是拿数据时换上的（luckyApi）/ refetch on a language switch: the English copies are swapped in on fetch
  const zh = zhUi(i18n.resolvedLanguage || i18n.language)
  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zh])

  const rounds = state ? openRounds(state) : []
  const cur = pickRound(rounds, selId)
  const round = cur?.round
  const target = round?.phase === 'upcoming' ? round.startsAt : round?.endsAt

  // 倒计时走到 0（开始 / 结束）时重新拉一次状态，阶段才会自己翻过去；每个目标时间只拉一次，
  // 万一服务器时钟略慢、阶段还没翻，也不会每秒重拉。切到另一期时按那一期的时间算。
  // When the countdown reaches zero (start / end) reload once so the phase flips by itself; once per
  // target time, so a server clock a hair behind can't turn this into a once-a-second refetch.
  const reloadedFor = useRef<string | null>(null)
  useEffect(() => {
    if (!target || reloadedFor.current === target) return
    const id = window.setInterval(() => check(), 1000)
    const check = () => {
      if (!countdownParts(target, Date.now())?.done) return
      window.clearInterval(id)
      reloadedFor.current = target
      void load()
    }
    check()
    return () => window.clearInterval(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target])

  const select = (id: string) => {
    // 转动中不许换期：转盘画的是这一期的格子 / no switching mid-spin: the wheel shows this round's slots
    if (spinning || spinLock.current) return
    setSelId(id)
    writeLastRound(id)
    setErr('')
    setLast(null)
    setMissStreak(0)
  }

  const toggleSound = () => {
    setSound((on) => {
      setSoundEnabled(!on)
      if (!on) primeAudio()
      return !on
    })
  }

  const onSpin = async () => {
    if (!state || !cur || spinning || spinLock.current) return
    const roundId = cur.round.id
    spinLock.current = true
    // 必须在点击这一下里唤醒声音（iOS / Chrome 的自动播放规则）/ wake audio inside the tap (autoplay rules)
    primeAudio()
    setErr('')
    setReveal(null)
    setSpinning(true)
    const finish = (r: LuckySpinResult, color: string) => {
      const tone = revealCopy(r).tone
      setSpinning(false)
      setReveal({ draw: r, color })
      setLast(tone)
      setMissStreak((n) => (tone === 'miss' ? n + 1 : 0))
      // 转到一半离开了这页就不出声，免得结果音在别的页面响 / left mid-spin: no result sound on another page
      if (alive.current) {
        if (tone === 'win') { wheel.current?.celebrate(); playWin() } else if (tone === 'retry') playRetry(); else playMiss()
      }
      setState((s) => s && withTicketsLeft(s, r.round?.id ?? roundId, r.ticketsLeft))
      setBump((n) => n + 1)
      void luckyApi.draws().then((d) => setDraws(d.draws)).catch(() => {})
      void refreshUser?.()
      spinLock.current = false
    }
    try {
      const r = await luckyApi.spin(roundId, newRequestId())
      // 后端的 slotIndex 按它此刻这一期的上架顺序算；本地奖品列表可能已被管理员改过。对不上就先拉新状态
      // （转盘按新格子重画），再按新列表算要停的格；这一期不见了或仍找不到就不转，直接出结果。
      // The backend's slotIndex follows this round's current listing; our cached prizes may be stale.
      // On a mismatch refetch state first (the wheel redraws with the new slots), then resolve against
      // it; if the round is gone or there is still nowhere to land, skip the animation and show the result.
      let prizes = cur.prizes
      let slot = resolveSlot(prizes, r.prize.id, r.slotIndex)
      if (!slot.consistent) {
        try {
          const fresh = await luckyApi.state()
          setState(fresh)
          prizes = fresh.rounds.find((x) => x.round.id === roundId)?.prizes ?? []
          slot = resolveSlot(prizes, r.prize.id, r.slotIndex)
        } catch { /* 拉不到就按现有列表尽力而为 / best effort with what we have */ }
      }
      const color = slotColor(r.prize.color, Math.max(slot.index, 0))
      // 页面中途被卸掉时 spinTo 会立刻 resolve，finish 照常补拉账户（首页券数不会停在旧值）。
      // If the page unmounts mid-spin, spinTo resolves at once and finish still refreshes the account.
      // 格数按这份（可能刚拉的）列表传进去：setState(fresh) 还没重画，转盘自己记的仍是旧格数。
      // Aim with this (possibly just fetched) list's count: setState(fresh) hasn't re-rendered the wheel yet.
      if (slot.index >= 0 && wheel.current) await wheel.current.spinTo(slot.index, prizes.length)
      finish(r, color)
    } catch (e) {
      setSpinning(false)
      spinLock.current = false
      setErr(errText(e))
      void load()
    }
  }

  if (!state) {
    return (
      <div className="dsh dsh-ab lk dsh-lz">
        {err ? <div className="dsh-ab-err"><b>{err}</b><button type="button" className="dsh-tbtn" onClick={() => { setErr(''); void load() }}>{t('common.retry')}</button></div> : (
          <div className="dsh-lz-skel" aria-busy="true"><i /></div>
        )}
      </div>
    )
  }

  // 揭晓卡在两个分支里都要画：倒计时归零、重载后这一期不见了（关闭）时，不能把还没看的结果卸掉。
  // The reveal is rendered in both branches: if the reload at zero drops the round, an unseen result stays.
  const unusedNow = cur?.tickets.unused ?? 0
  const modal = reveal && (
    <Reveal2 key={reveal.draw.id} draw={reveal.draw} color={reveal.color}
      again={round?.phase === 'active' && reveal.draw.round?.id === round.id ? unusedNow : 0}
      onAgain={() => { setReveal(null); window.setTimeout(() => void onSpin(), 260) }}
      onClose={() => setReveal(null)}
      onChange={(d) => {
        setDraws((xs) => xs.map((x) => (x.id === d.id ? d : x)))
        setReveal((cur0) => (cur0 ? { ...cur0, draw: { ...cur0.draw, ...d } } : cur0))
      }} navigate={navigate} />
  )

  if (isWheelClosed(state) || !cur || !round) {
    // 关闭时仍显示「我的奖品」：奖品没有系统领取期限，期结束后用户还要能领奖。
    // Still show "My prizes" while closed: no system claim deadline, winners claim after the round.
    return (
      <div className="dsh dsh-ab lk dsh-lz">
        <div className="dsh-lz-closed">
          <svg className="dsh-lz-closed-w" viewBox="-104 -104 208 208" aria-hidden="true">
            <circle r="103" />
            {Array.from({ length: 8 }, (_, i) => <path key={i} d={slicePath(i, 8, 100)} />)}
            <circle r="34" className="c" />
          </svg>
          <h2>{t('lucky.closed')}</h2>
          <p>{t('lucky.closedSub')}</p>
          {draws.length > 0 && <MineEntry draws={draws} />}
        </div>
        {modal}
      </div>
    )
  }

  const active = round.phase === 'active'
  const unused = cur.tickets.unused
  const hadTickets = cur.tickets.batches.length > 0
  const cheer = cheerKey({ phase: round.phase, spinning, unused, hadTickets, last, missStreak })
  const hubSub = !active ? t('lucky.hub.soon') : unused > 0 ? t('lucky.hub.left', { n: unused }) : t('lucky.hub.none')

  const cdLabel = t(active ? 'lucky.endsLabel' : 'lucky.startsLabel')
  const soundBtn = (
    <button type="button" className={cls('dsh-lz-snd', sound && 'is-on')} aria-pressed={sound}
      aria-label={t(sound ? 'lucky.sound.mute' : 'lucky.sound.unmute')} title={t(sound ? 'lucky.sound.mute' : 'lucky.sound.unmute')}
      onClick={toggleSound}>
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" />
        {sound
          ? <><path d="M15.5 9a4.2 4.2 0 0 1 0 6" /><path d="M18 6.5a7.8 7.8 0 0 1 0 11" /></>
          : <path d="M16 9.5l5 5M21 9.5l-5 5" />}
      </svg>
    </button>
  )

  // 2.0（2026-12-18，样稿「D 地平线」）：转盘半露在地平线上，期名和倒计时压在弧的两边，鼓励的话压在倒影上；
  // 下面左边是券（票面一点没改），右边是奖池和我的奖品。转动、发券、领奖的流程没变。
  // 2.0 "horizon" layout: the wheel half-risen over the horizon with the name and countdown either side and the
  // cheer line on the reflection; tickets (unchanged design) on the left below, the pool and My prizes on the right.
  return (
    <div className="dsh dsh-ab lk dsh-lz" data-fest={festival ?? undefined}>
      <div className="dsh-lz-top">
        {rounds.length > 1 && (
          <div role="tablist" aria-label={t('lucky.rounds')} className="dsh-sgm dsh-lz-rd" onKeyDown={onRovingKeyDown}>
            {rounds.map((r) => {
              const on = r.round.id === round.id
              return (
                <button key={r.round.id} type="button" role="tab" aria-selected={on} tabIndex={on ? 0 : -1} disabled={spinning && !on}
                  onClick={() => select(r.round.id)}>
                  <span className="rtl-auto">{r.round.name}</span>
                  {r.round.phase === 'upcoming'
                    ? <span className="dsh-lz-rn">{t('ar2b.l.notStarted')}</span>
                    : r.tickets.unused > 0 && <span className="dsh-lz-rn num">{t('lucky.ticketsBadge', { n: r.tickets.unused })}</span>}
                </button>
              )
            })}
          </div>
        )}
        {soundBtn}
      </div>

      <HorizonWheel ref={wheel} prizes={cur.prizes} sound={sound}
        header={(
          <>
            <div className="dsh-lz-head">
              {festival && (
                <p className="dsh-lz-gr">
                  <FestivalEmptyMini />
                  <span>{t(`festival.greeting.${festival}`)}</span>
                </p>
              )}
              <h1 className="dsh-lz-nm rtl-auto">{round.name}</h1>
              <p className="dsh-lz-win num">{fmtWindow(round.startsAt, round.endsAt).replace(' ～ ', ' – ')}</p>
            </div>
            <LuckyClock to={target} label={cdLabel} />
          </>
        )}
        dock={(
          <>
            <p className="dsh-lz-ch" key={cheer} aria-live="polite">{t(cheer === 'lucky.cheer.ready' ? 'ar2b.l.ready' : cheer)}</p>
            {err && <p className="dsh-lz-err" role="alert">{err}</p>}
          </>
        )}
        hub={{
          label: t('lucky.hub.go'),
          sub: spinning ? undefined : hubSub,
          ariaLabel: t('lucky.hub.aria', { n: unused }),
          disabled: !active || unused <= 0,
          busy: spinning,
          invite: active && unused > 0,
          onPress: () => void onSpin(),
        }} />

      <div className="dsh-lz-g">
        <div className="dsh-lz-stack">
          <header className="dsh-lz-sh">
            <span className="dsh-ab-k">{t('lucky.available')}</span>
            <b key={bump} className={cls('num dsh-lz-sn', bump > 0 && 'is-pop')}>{unused}</b>
          </header>
          {/* 票面就是产品原来的那一张（TicketWallet），这里只把外面的卡片框去掉 / the ticket itself is the product's own */}
          <TicketWallet unused={unused} batches={cur.tickets.batches} />
          <p className="dsh-lz-void">{t('lucky.voidNotice')}</p>
        </div>
        <div className="dsh-lz-pz">
          <PrizePool prizes={cur.prizes} />
          <MineEntry draws={draws} />
        </div>
      </div>

      {modal}
    </div>
  )
}
