// 2.0 等级勋章（样稿 03 页面样稿/竞技场.html 的等级勋章，定稿「D 殿堂」，assets/arena-bv.*）：
//   第一屏：巨大的金属等级数字 + 六级刻度（点已到的、正在挑战的那一级看它的关卡）+ 这一关几项任务的大数字；
//   往下：展台。台上是你戴的勋章（立体的，拖着转、翻过来看背面刻的名字），身后它的名字铺满一屏，左边它的三档，
//         右边多少人有它；底下一排是戴着的三枚，点哪枚哪枚上台；右下戴上 / 取下 / 设为默认 / 分享。
//   再往下：全部勋章的展墙，点一枚弹出「拿起来看」。
// 数据、佩戴、铸造动画仍是页面原来那套（pages/AchievementsPage），这里只换排法。
//
// 2.0 levels & badges ("D hall"): a huge metal level numeral with the six-step track and this stage's tasks;
// the showcase with the worn medal in 3D, its tiers and how many own it, the three worn slots and actions;
// then the full badge wall. Data, equipping and the mint animation stay in AchievementsPage.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { useMyProfileId } from '../../pages/GrowthHub'
import type { TFunction } from 'i18next'
import type { GamificationBadge, GamificationMe, GamificationTask } from '../../api/types'
import { fmtDay, fmtOwnerPct, parseTime } from '../../api/utils'
import { EMPTY } from '../../utils/format'
import { fmtPct } from '../winrate/shared'
import BadgeIcon from '../badges/BadgeIcon'
import MedalTilt from '../badges/MedalTilt'
import { FAMILY_OF } from '../badges/medal'
import Ic from '../dash2/Ic'
import Medal3D, { type Medal3DHandle } from './Medal3D'
import BadgeView2 from './BadgeView2'
import ArDlg from './ArDlg'
import { medalSvg } from './art'
import { Acts, DRAG, FLIP, Tiers, engrave } from './parts'
import { bestBadge, cls, countUp, dotDay, matKey, matWord, nearBadge, nextProg, useMotion } from './shared'
import ShareSheet, { type ShareSpec } from '../share/ShareSheet'
import { badgeCard } from '../share/cardData'
import { isCalm } from '../../utils/calm'
import { useIsPhone } from '../../utils/hooks/useMediaQuery'
import { swipeCommits, type SwipeRule } from '../../utils/swipe'
import { startSide } from '../../i18n'

// 与后端 LEVEL_TITLES 同序 / same order as the backend's LEVEL_TITLES
const LEVEL_KEYS = ['novice', 'junior', 'elite', 'senior', 'chief', 'legend'] as const
const EQUIP_SLOTS = 3

/* ───────── 任务 / one task ───────── */

// 「短名——条件」拆成两行（同旧页 splitTaskName）/ "name — condition" split as on the old page
function splitTaskName(label: string): { title: string; cond: string } {
  const m = label.match(/^(.*?)\s*(?:——|—|–|\s-\s)\s*(.+)$/)
  return m ? { title: m[1], cond: m[2] } : { title: label, cond: '' }
}
// 样稿的数：大数字最多一位小数、千分位；目标取整 / the sample's numbers: one decimal at most, grouped; targets whole
const nf = (v: number) => (v % 1 ? v.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : Math.round(v).toLocaleString('en-US'))
const n0 = (v: number) => Math.round(v).toLocaleString('en-US')
// 「再完成 4 项」里的 4 加粗：把数字从译文里切出来 / bold the number inside a translated sentence
function boldN(text: string, n: number) {
  const k = text.indexOf(String(n))
  return k < 0 ? text : <>{text.slice(0, k)}<b className="num">{n}</b>{text.slice(k + String(n).length)}</>
}
const fmtSignedUsd = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(2)} USD`

function taskView(t: TFunction, task: GamificationTask) {
  const { title, cond } = splitTaskName(t(`gamification.tasks.${task.id}`))
  const done = task.done
  const lock = !done && task.state === 'locked'
  const now = task.progressNow ?? 0
  const target = task.progressTarget ?? 0
  let big: string | null = null, unit = '', word: string | null = null, bar = 0, tick: number | null = null, sub = '', ring = 0
  if (task.kind === 'winrate') {
    const cur = task.currentWinRate
    big = cur != null ? (cur * 100).toFixed(1) : EMPTY
    unit = cur != null ? '%' : ''
    bar = done ? 1 : Math.min(1, Math.max(0, cur ?? now))
    tick = target * 100
    ring = done ? 1 : cur != null && target > 0 ? Math.min(1, cur / target) : 0
  } else if (task.kind === 'profit') {
    word = done ? t('gamification.taskState.done') : t('gamification.taskState.pending')
    bar = done || now > 0 ? 1 : 0
    ring = done ? 1 : 0
    sub = `${fmtSignedUsd(now)} · ${t('gamification.taskProgress.profitTarget')}`
  } else if (task.kind === 'boolean' || task.progressTarget == null) {
    word = done ? t('gamification.taskState.done') : t('gamification.taskProgress.pending')
    bar = done ? 1 : 0
    ring = bar
  } else {
    const u = task.kind ? t(`gamification.taskUnits.${task.kind}`, { defaultValue: '' }) : ''
    big = nf(now)
    unit = done ? u : `/ ${n0(target)}${u ? ' ' + u : ''}`
    bar = done ? 1 : target > 0 ? Math.min(1, now / target) : 0
    ring = bar
  }
  // 锁着的胜率：现在够不够都说一句（样稿）/ a locked win-rate task says whether today's rate would pass
  if (lock) sub = task.kind === 'winrate' && task.currentWinRate != null && task.currentWinRate >= target ? t('ar2a.lv.lockOk') : t('ar2a.lv.lockWait')
  return { title, cond, done, lock, big, unit, word, bar, tick, sub, ring }
}

/* ───────── 第一屏：等级 + 这一关 / level and the stage ───────── */

function Level({ me, viewLevel, setViewLevel }: {
  me: GamificationMe
  viewLevel: number | null
  setViewLevel: (n: number | null) => void
}) {
  const { t } = useTranslation()
  const motion = useMotion()
  const [anim, setAnim] = useState<'in' | 'sw' | ''>(motion ? 'in' : '')
  useEffect(() => { if (!anim) return; const id = setTimeout(() => setAnim(''), 2200); return () => clearTimeout(id) }, [anim])
  const lv = me.level
  const max = LEVEL_KEYS.length
  // 关卡 i 通往 i+2 级（groups[L-2] 通往 L 级）；没点过链条时看下一关，满级没有下一关。
  // groups[L-2] leads to level L; by default the next stage, none at max level.
  const defaultLevel = lv < max ? lv + 1 : null
  const shown = viewLevel ?? defaultLevel
  const group = shown != null && shown >= 2 ? me.groups[shown - 2] : undefined
  const canReturn = defaultLevel != null && viewLevel != null && viewLevel !== defaultLevel
  const nextGroup = defaultLevel != null ? me.groups[defaultLevel - 2] : undefined
  const remaining = nextGroup ? nextGroup.tasks.filter((x) => !x.done).length : 0
  // 正在挑战那一级的刻度：每项任务各自走了多少，取平均（样稿）/ the next level's fill: the average of each task's progress
  const nextFrac = nextGroup && nextGroup.tasks.length ? nextGroup.tasks.reduce((a, x) => a + taskView(t, x).ring, 0) / nextGroup.tasks.length : 0
  const earned = me.badges.filter((b) => b.earned).length
  const tasks = group ? group.tasks.map((x) => taskView(t, x)) : []
  const doneN = tasks.filter((x) => x.done).length
  const pick = (n: number) => { if (n !== shown) { setViewLevel(n === defaultLevel ? null : n); if (motion) setAnim('sw') } }
  const hasWin = me.winRate.perLogin.length > 0
  const [winFrom, setWinFrom] = useState<HTMLElement | null>(null)
  // 进来时、换关卡时大数字从 0 数上去 / big numbers count up on entry and on a stage switch
  const root = useRef<HTMLElement>(null)
  // 外壳已经取过，经 context 共用，不再多发一次 / shared from the shell through context, no second request
  const profileId = useMyProfileId(true)
  useEffect(() => {
    if (!anim || !root.current) return
    const els = Array.from(root.current.querySelectorAll('.dsh-xd-sv b:not(.dsh-is-w)'))
    if (anim === 'in') els.push(...Array.from(root.current.querySelectorAll('.dsh-xd-ls b')))
    els.forEach((el) => countUp(el, anim === 'in' ? 1300 : 900))
  }, [anim, shown])

  return (
    <section ref={root} className={cls('dsh-xd-lv', anim && `dsh-is-${anim}`)} aria-labelledby="ar2a-lv-h">
      <div className="dsh-xd-lh">
        <p className="dsh-xd-num num" aria-hidden="true">{lv}</p>
        <div className="dsh-xd-lt">
          {/* 手机上「查看我的公开主页」收进这一行的右边，不再单独占一行 / on phones the public-profile link sits at the end of this row */}
          <div className="dsh-xd-kr">
            <p className="dsh-xd-k num">{t('ar2a.lv.k', { n: lv, max })}</p>
            {profileId && <Link className="dsh-xd-me" to={`/u/${encodeURIComponent(profileId)}`} aria-label={t('ar2a.viewMine')}>{t('ar2a.viewMineShort')}<Ic n="right" /></Link>}
          </div>
          <h2 id="ar2a-lv-h">{t(`gamification.titles.${me.title}`)}</h2>
          <p className="dsh-xd-gap">
            {nextGroup ? boldN(t('ar2a.lv.gap', { n: remaining, title: t(`gamification.titles.${LEVEL_KEYS[lv]}`) }), remaining) : t('gamification.maxLevel')}
          </p>
          {/* 可点的只有已到的几级和正在挑战的那一级；再往后的不是控件。aria-current 标你在哪，aria-pressed 标你在看哪。
              Only reached levels and the one being challenged are buttons; aria-current = where you are, aria-pressed = what you view. */}
          <div className="dsh-xd-track" role="group" aria-label={t('ar2a.lv.trackAria')}>
            {LEVEL_KEYS.map((key, i) => {
              const n = i + 1
              const on = n <= lv
              const nx = n === defaultLevel
              const f = on ? 100 : nx ? Math.round(nextFrac * 100) : 0
              const inner = (
                <>
                  <i style={{ '--f': `${f}%` } as CSSProperties} />
                  <span>{t(`gamification.levelShort.${key}`)}{n === lv && <em className="dsh-xd-you">{t('ar2a.you')}</em>}</span>
                </>
              )
              const c = cls(on && 'dsh-is-on', n === lv && 'dsh-is-me', nx && 'dsh-is-next')
              return on || nx ? (
                <button key={key} type="button" className={c} aria-pressed={n === shown} aria-current={n === lv ? 'step' : undefined}
                  aria-label={t(`gamification.titles.${key}`)} onClick={() => pick(n)}>{inner}</button>
              ) : (
                <span key={key} className={c}>{inner}</span>
              )
            })}
          </div>
        </div>
        <div className="dsh-xd-ls num">
          {hasWin ? (
            <button className="dsh-xd-win" type="button" aria-haspopup="dialog" aria-expanded={!!winFrom} onClick={(e) => setWinFrom(e.currentTarget)}>
              <span>{t('gamification.winRateCard.combinedShort')}<Ic n="right" /></span>
              <b>{me.winRate.value != null ? <>{(me.winRate.value * 100).toFixed(1)}<small>%</small></> : EMPTY}</b>
            </button>
          ) : (
            <div className="dsh-xd-win">
              <span>{t('gamification.winRateCard.combinedShort')}</span>
              <b>{me.winRate.value != null ? <>{(me.winRate.value * 100).toFixed(1)}<small>%</small></> : EMPTY}</b>
            </div>
          )}
          <div><span>{t('gamification.stage.collected')}</span><b>{earned}<small> / {me.badges.length}</small></b></div>
        </div>
      </div>

      {winFrom && hasWin && <WinDlg me={me} from={winFrom} onClose={() => setWinFrom(null)} />}

      <header className="dsh-xd-sh">
        <h3>
          {shown === 1 || shown == null
            ? t('ar2a.lv.start')
            : `${t('gamification.stage.nth', { n: shown - 1 })} · ${group ? t(`gamification.groups.${group.group}`) : ''} · ${t('gamification.stage.toward', { title: t(`gamification.titles.${LEVEL_KEYS[shown - 1]}`) })}`}
        </h3>
        <div>
          {canReturn && <button className="dsh-link" type="button" onClick={() => setViewLevel(null)}>{t('gamification.stage.backToCurrent')}<Ic n="right" /></button>}
          {tasks.length > 0 && <span className="num">{boldN(t('ar2a.lv.done', { done: doneN, total: tasks.length }), doneN)}</span>}
        </div>
      </header>
      {tasks.length > 0 ? (
        <ol className="dsh-xd-stats" style={{ '--n': tasks.length } as CSSProperties}>
          {tasks.map((o, i) => (
            <li key={group!.tasks[i].id} className={cls(o.done && 'dsh-is-done', o.lock && 'dsh-is-lock')}>
              <h4>{o.title}{o.done ? <Ic n="check" /> : o.lock ? <Ic n="lock" /> : null}</h4>
              <p className="dsh-xd-sv num">{o.word ? <b className="dsh-is-w">{o.word}</b> : <><b>{o.big}</b>{o.unit && <small>{o.unit}</small>}</>}</p>
              <i className="dsh-xd-sb" role="progressbar" aria-label={o.title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(o.bar * 100)}
                style={{ '--f': `${(o.bar * 100).toFixed(1)}%` } as CSSProperties}>
                {o.tick != null && <i style={{ [startSide()]: `${o.tick}%` }} />}
              </i>
              <p className="dsh-xd-sd">{o.cond}{o.sub && <span>{o.sub}</span>}</p>
            </li>
          ))}
        </ol>
      ) : (
        <p className="dsh-xd-none">{t('ar2a.lv.none', { title: t(`gamification.titles.${LEVEL_KEYS[0]}`) })}</p>
      )}
    </section>
  )
}

// 综合胜率：点「综合胜率」从它那里飞出一个小窗（样稿 winView）：大数字、够不够下一级、各账户构成、口径。
// The combined win rate: a small dialog flying out of the stat (sample winView): the number, whether it meets
// the next level, the per-account breakdown and the rule.
function WinDlg({ me, from, onClose }: { me: GamificationMe; from: HTMLElement; onClose: () => void }) {
  const { t } = useTranslation()
  const v = me.winRate.value
  // 下一级要的胜率：取正在挑战那一关的胜率任务 / the next level's win-rate bar, from the stage being challenged
  const need = me.groups[me.level - 1]?.tasks.find((x) => x.kind === 'winrate')?.progressTarget ?? null
  const title = t('gamification.winRateCard.combinedShort')
  return (
    <ArDlg from={from} label={title} onClose={onClose}>
      <div className="dsh-ara-pp">
        <header className="dsh-ara-pph"><h2>{title}</h2><button className="dsh-ara-xb" type="button" aria-label={t('gamification.detail.close')} onClick={onClose}><Ic n="x" /></button></header>
        <p className="dsh-wv-big num">{v != null ? <>{(v * 100).toFixed(1)}<small>%</small></> : EMPTY}</p>
        {v != null && need != null && (
          <p className="dsh-wv-s">{v >= need ? t('ar2a.win.met', { pct: fmtPct(need) }) : t('gamification.winRateCard.toNext', { pct: ((need - v) * 100).toFixed(1) })}</p>
        )}
        <table className="dsh-wv-t num">
          <caption>{t('gamification.winRateCard.breakdown')}</caption>
          <thead>
            <tr>
              <th>{t('gamification.winRateCard.colLogin')}</th>
              <th>{t('gamification.winRateCard.colTrades')}</th>
              <th>{t('gamification.winRateCard.colWins')}</th>
              <th>{t('gamification.winRateCard.colWinRate')}</th>
              <th>{t('gamification.winRateCard.colExcluded')}</th>
            </tr>
          </thead>
          <tbody>
            {me.winRate.perLogin.map((r) => (
              <tr key={r.login}>
                <td>{r.login}</td><td>{r.trades}</td><td>{r.wins}</td>
                <td>{r.winRate != null ? fmtPct(r.winRate) : EMPTY}</td><td>{r.excluded}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="dsh-ara-ppn">{t('ar2a.win.note', { rule: t('gamification.winRateCard.realOnly') })}{t('winrate.windowHint', { days: me.winRate.windowDays })}</p>
      </div>
    </ArDlg>
  )
}

/* ───────── 陀螺仪：手机拿着倾斜，台上的勋章跟着偏（原陈列台的陀螺仪反光）/ gyroscope tilt ───────── */

type DOEWithPermission = typeof DeviceOrientationEvent & { requestPermission?: () => Promise<'granted' | 'denied'> }
type Gyro = 'idle' | 'ask' | 'on' | 'off'
function useGyro(target: React.RefObject<HTMLElement>, medal: React.RefObject<Medal3DHandle>) {
  const [g, setG] = useState<Gyro>('idle')
  useEffect(() => {
    if (typeof window === 'undefined' || !('DeviceOrientationEvent' in window)) { setG('off'); return }
    const coarse = window.matchMedia('(pointer: coarse)').matches
    const reduced = isCalm()
    if (!coarse || reduced) { setG('off'); return }
    setG(typeof (DeviceOrientationEvent as DOEWithPermission).requestPermission === 'function' ? 'ask' : 'on')
  }, [])
  useEffect(() => {
    if (g !== 'on') return
    const el = target.current
    if (!el) return
    // 只在展台看得见、页面在前台时订阅传感器 / subscribe only while visible
    let wired = false, seen = true
    const onO = (e: DeviceOrientationEvent) => medal.current?.aim((e.gamma ?? 0) / 28, ((e.beta ?? 0) - 40) / 28)
    const sync = () => {
      const want = seen && !document.hidden
      if (want && !wired) { wired = true; window.addEventListener('deviceorientation', onO) }
      else if (!want && wired) { wired = false; window.removeEventListener('deviceorientation', onO); medal.current?.aim(0, 0) }
    }
    const io = new IntersectionObserver(([e]) => { seen = e.isIntersecting; sync() })
    io.observe(el)
    document.addEventListener('visibilitychange', sync)
    sync()
    return () => { seen = false; sync(); io.disconnect(); document.removeEventListener('visibilitychange', sync) }
  }, [g, target, medal])
  const enable = async () => {
    try { const r = await (DeviceOrientationEvent as DOEWithPermission).requestPermission?.(); setG(r === 'granted' ? 'on' : 'off') } catch { setG('off') }
  }
  return { ask: g === 'ask', enable }
}

/* ───────── 展台 / the showcase ───────── */

// 手机上左右滑换台上那枚（同 1.0 陈列台的阈值）/ phones: swipe to switch the showcased badge (v1 pedestal thresholds)
const HERO_SWIPE: SwipeRule = { distance: 36, flickMin: 10, flickVelocity: 0.3 }

function Hero({ me, sel, setSel, mintIds, busy, msg, onWear, onDefault, onShare }: {
  me: GamificationMe
  sel: GamificationBadge
  setSel: (id: string) => void
  mintIds: Set<string>
  busy: boolean
  msg: string | null
  onWear: (b: GamificationBadge) => void
  onDefault: (b: GamificationBadge) => void
  onShare: (b: GamificationBadge) => void
}) {
  const { t } = useTranslation()
  const motion = useMotion()
  const box = useRef<HTMLElement>(null)
  const medal = useRef<Medal3DHandle>(null)
  const [stage, setStage] = useState<'pre' | 'in' | ''>(motion ? 'pre' : '')
  const [swap, setSwap] = useState(0)
  const [back, setBack] = useState(false)
  const [gl, setGl] = useState(false)
  const prev = useRef(sel.id)
  const dir = useRef(1)
  const gyro = useGyro(box, medal)
  const worn = me.equippedBadges
  const wornBadges = worn.map((id) => me.badges.find((b) => b.id === id)).filter((b): b is GamificationBadge => !!b)

  // 手机上左右滑动换一枚（在佩戴的几枚之间轮）。勋章本身（3D 画布）拖动是转它，所以从画布上起手的不算滑动，
  // 只认画布以外的地方——名字、数字、佩戴条、空白处都行；没有 3D（退回平面图）时整块都能滑。
  // 滑过的那一次抬起会带一个 click，在捕获阶段拦掉，免得顺手点中佩戴格或按钮。动画沿用换枚的那套，lq-calm 下不播。
  // Phones: swipe sideways to cycle through the worn badges. Dragging the 3D medal (its canvas) rotates it, so a
  // gesture that starts on the canvas is never a swipe; anywhere else on the stage is (all of it when the medal
  // falls back to a flat image). The click that follows a swipe is swallowed in the capture phase. The switch
  // reuses the existing swap animation, which lq-calm turns off.
  const phone = useIsPhone()
  const canSwipe = phone && wornBadges.length > 0 && !(wornBadges.length === 1 && wornBadges[0].id === sel.id)
  const sw = useRef<{ x: number; y: number; t: number; id: number } | null>(null)
  const swiped = useRef(false)
  const onSwDown = (e: ReactPointerEvent<HTMLElement>) => {
    sw.current = null
    if (!canSwipe || !e.isPrimary || e.pointerType === 'mouse') return
    if ((e.target as Element).closest('canvas')) return
    sw.current = { x: e.clientX, y: e.clientY, t: e.timeStamp, id: e.pointerId }
  }
  const onSwUp = (e: ReactPointerEvent<HTMLElement>) => {
    const st = sw.current
    sw.current = null
    if (!st || e.pointerId !== st.id) return
    const dx = e.clientX - st.x
    if (!swipeCommits(dx, e.clientY - st.y, e.timeStamp - st.t, HERO_SWIPE)) return
    swiped.current = true
    const ids = wornBadges.map((b) => b.id)
    const i = ids.indexOf(sel.id)
    // 向左滑 = 下一枚 / swipe left = the next badge
    const next = i < 0 ? (dx < 0 ? ids[0] : ids[ids.length - 1]) : ids[(i + (dx < 0 ? 1 : -1) + ids.length) % ids.length]
    if (next && next !== sel.id) setSel(next)
  }
  const onSwClick = (e: ReactMouseEvent<HTMLElement>) => {
    if (!swiped.current) return
    swiped.current = false
    e.stopPropagation()
    e.preventDefault()
  }

  // 滚到眼前才进场；新得的那枚顶光亮一下 / enter when scrolled into view
  useEffect(() => {
    if (!motion) return
    const el = box.current
    if (!el) return
    let tm = 0
    const io = new IntersectionObserver(([e]) => {
      if (!e.isIntersecting) return
      io.disconnect(); setStage('in'); tm = window.setTimeout(() => setStage(''), 2400)
      countUp(el.querySelector('.dsh-xd-big'), 1100)
    }, { threshold: 0.3 })
    io.observe(el)
    return () => { io.disconnect(); clearTimeout(tm) }
  }, [motion])
  useEffect(() => {
    if (prev.current === sel.id) return
    const a = worn.indexOf(prev.current), b = worn.indexOf(sel.id)
    dir.current = b > a ? 1 : -1
    prev.current = sel.id
    setBack(false)
    if (motion) { setSwap((n) => n + 1) }
  }, [sel.id, worn, motion])
  useEffect(() => { if (!swap) return; const id = setTimeout(() => setSwap(0), 1000); return () => clearTimeout(id) }, [swap])

  const name = t(`gamification.badges.${sel.id}.name`)
  const fam = FAMILY_OF(sel.id)
  const w = worn.indexOf(sel.id)
  const n = worn.length
  const kick = mintIds.has(sel.id) ? t('ar2a.hero.kNew')
    : w === 0 ? t('ar2a.hero.kDefault', { n })
    : w > 0 ? t('ar2a.hero.kWorn', { i: w + 1, n })
    : sel.earned ? (n ? t('ar2a.hero.kNotWorn') : t('ar2a.hero.kBest'))
    : t('ar2a.hero.kNear')
  const pct = fmtOwnerPct(sel.owners, me.population).replace('%', '')
  const p = nextProg(sel)
  const unit = p ? t(`gamification.progressUnit.${p.unit}`, { defaultValue: '' }) : ''
  const svg = useMemo(() => medalSvg(sel.id, sel.tier, 420, sel.earned), [sel.id, sel.tier, sel.earned])
  const len = Array.from(name).length

  return (
    <section ref={box} className={cls('dsh-xd-hero', stage === 'pre' && 'dsh-is-pre', stage === 'in' && 'dsh-is-in', swap > 0 && 'dsh-is-swap', mintIds.has(sel.id) && 'dsh-is-mint', canSwipe && 'dsh-xd-swipe')}
      aria-label={t('ar2a.hero.aria')}
      onPointerDown={canSwipe ? onSwDown : undefined}
      onPointerUp={canSwipe ? onSwUp : undefined}
      onPointerCancel={canSwipe ? () => { sw.current = null } : undefined}
      onClickCapture={canSwipe ? onSwClick : undefined}>
      <p className="dsh-xd-word" aria-hidden="true" style={{ '--len': Math.max(3, len) } as CSSProperties}><span>{name}</span></p>
      <i className="dsh-xd-spot" aria-hidden="true" />
      <i className="dsh-xd-floor" aria-hidden="true" />
      <Medal3D
        ref={medal}
        className="dsh-xd-st"
        flatClass="dsh-xg-flat"
        svg={svg}
        glKey={`${sel.id}|${sel.tier}|${sel.earned ? 1 : 0}`}
        earned={sel.earned}
        back={engrave(t, sel, me.nickname, me.population)}
        floor
        intro
        dir={dir.current}
        label={t('ar2a.hero.stageAria', { name })}
        onTurn={setBack}
        onGl={setGl}
      />
      <div className="dsh-xd-l">
        <p className="dsh-xd-k">{kick}</p>
        <h2 className="dsh-xd-n">{name}</h2>
        <p className="dsh-xd-t">
          <span className={cls('dsh-m-tag', `dsh-m-${matKey(sel)}`)}>{matWord(t, sel)}</span>
          <span>{t(`ar2a.gal.kind.${sel.shelf}`)} · {t(`gamification.family.${fam}`)} · {t(`gamification.shape.${fam}`)}</span>
        </p>
        <Tiers b={sel} />
      </div>
      <div className="dsh-xd-r">
        <p className="dsh-xd-big num">{pct}<small>%</small></p>
        <p className="dsh-xd-bs">{t('ar2a.hero.ownPct')}<span className="num">{t('gamification.detail.tierOwners', { n: sel.owners })}</span></p>
        <p className="dsh-xd-dt num">
          {sel.earned && sel.awardedAt
            ? <><span>{t('ar2a.hero.got')}</span>{dotDay(sel.awardedAt)}</>
            : p ? <><span>{t('ar2a.hero.prog')}</span>{p.value} / {p.target} {unit}</>
            : <><span>{t('ar2a.hero.state')}</span>{sel.earned ? matWord(t, sel) : t('ar2a.hero.notYet')}</>}
        </p>
      </div>
      <div className="dsh-xd-bot">
        <div className="dsh-xd-w" role="group" aria-label={t('ar2a.hero.wornAria')}>
          <span className="dsh-xd-wl">{t('ar2a.hero.worn')}<b className="num">{n} / {EQUIP_SLOTS}</b></span>
          {[0, 1, 2].map((i) => {
            const m = wornBadges[i]
            if (!m) return <span key={`e${i}`} className="dsh-xd-wc dsh-is-empty"><i />{t('ar2a.hero.empty')}</span>
            return (
              <button key={m.id} className="dsh-xd-wc" type="button" aria-pressed={m.id === sel.id} onClick={() => setSel(m.id)}>
                <BadgeIcon id={m.id} tier={m.tier} earned size={34} />
                <span>{t(`gamification.badges.${m.id}.name`)}</span>
                {i === 0 && <em>{t('gamification.equipSlots.isDefault')}</em>}
              </button>
            )
          })}
        </div>
        <div className="dsh-xd-hint">
          {gl && <button className="dsh-xd-flip" type="button" onClick={() => setBack(medal.current?.flip() ?? false)}>{FLIP}<span>{back ? t('ar2a.hero.unflip') : t('ar2a.hero.flip')}</span></button>}
          {gl && <p>{DRAG}<span>{back ? t('ar2a.hero.backHint') : t('ar2a.hero.drag')}</span></p>}
          {gyro.ask && <button className="dsh-xd-flip" type="button" onClick={gyro.enable}>{t('gamification.stage.gyroEnable')}</button>}
          {canSwipe && wornBadges.length > 1 && <p className="dsh-xd-swh">{DRAG}<span>{t('ar2a.hero.swipe')}</span></p>}
        </div>
        <div className="dsh-xd-ac">
          <Acts b={sel} worn={worn} busy={busy} onWear={() => onWear(sel)} onDefault={() => onDefault(sel)} onShare={() => onShare(sel)} />
          {msg && <p className="dsh-xq-err" role="alert">{msg}</p>}
        </div>
      </div>
    </section>
  )
}

/* ───────── 展墙 / the badge wall ───────── */

function Cell({ b, mark, mint, onOpen }: { b: GamificationBadge; mark: string; mint: boolean; onOpen: (el: HTMLElement) => void }) {
  const { t } = useTranslation()
  const p = nextProg(b)
  const name = t(`gamification.badges.${b.id}.name`)
  const tiered = b.maxTier > 0
  const unit = p ? t(`gamification.progressUnit.${p.unit}`, { defaultValue: '' }) : ''
  // 样稿 nextLine：绝版写停发日（没拿到写还剩几天），特殊写获得日，进阶写进度 / 下一档
  const left = b.closesAt ? Math.ceil(((parseTime(b.closesAt)?.getTime() ?? 0) - Date.now()) / 86_400_000) : null
  const line = b.shelf === 'limited'
    ? (b.closesAt ? (b.earned || left == null || left < 0 ? t('ar2a.gal.closes', { date: dotDay(b.closesAt).slice(5).replace('.', '/') }) : t('ar2a.gal.left', { n: left })) : b.earned ? dotDay(b.awardedAt) : '')
    : !tiered ? (b.earned ? t('ar2a.gal.got', { date: fmtDay(b.awardedAt, '') }) : t('ar2a.gal.oneShot'))
    : b.tier >= b.maxTier ? t('ar2a.gal.allTiers')
    : p ? `${n0(p.value)} / ${n0(p.target)} ${unit}`
    : b.tier ? t('ar2a.gal.nextTier', { t: t('ar2a.tierBadge', { t: t(`gamification.tier.${b.tier + 1}`) }) })
    : t('ar2a.gal.notStarted')
  const word = matWord(t, b)
  const kind = b.shelf === 'tiered' ? '' : t(`ar2a.gal.kind.${b.shelf}`)
  return (
    <li>
      <button className={cls('dsh-xd-c', b.earned && 'dsh-is-e', mark && 'dsh-is-w')} type="button" aria-haspopup="dialog"
        aria-label={[name, word, line, mark].filter(Boolean).join('，')} onClick={(e) => onOpen(e.currentTarget)}>
        <span className="dsh-xd-cm">
          {b.earned
            ? <MedalTilt><BadgeIcon id={b.id} tier={b.tier} earned size={150} mint={mint} /></MedalTilt>
            : <BadgeIcon id={b.id} tier={b.tier} earned={false} size={150} />}
          {!b.earned && p && (
            <svg className="dsh-xp" viewBox="0 0 100 100" aria-hidden="true">
              <circle cx="50" cy="50" r="48" />
              <circle cx="50" cy="50" r="48" pathLength={100} strokeDasharray={`${(Math.min(1, p.value / p.target) * 100).toFixed(1)} 100`} transform="rotate(-90 50 50)" />
            </svg>
          )}
        </span>
        <b>{name}</b>
        <span className="dsh-xd-cs num">{kind && <>{kind}<i /></>}{word}{line && <><i />{line}</>}</span>
        {mark && <em>{mark}</em>}
      </button>
    </li>
  )
}

function Gallery({ me, mintIds, onOpen }: { me: GamificationMe; mintIds: Set<string>; onOpen: (b: GamificationBadge, el: HTMLElement) => void }) {
  const { t } = useTranslation()
  const tiered = me.badges.filter((b) => b.shelf === 'tiered')
  const rest = me.badges.filter((b) => b.shelf !== 'tiered')
  const list = [...tiered, ...me.badges.filter((b) => b.shelf === 'special'), ...me.badges.filter((b) => b.shelf === 'limited')]
  const got = me.badges.filter((b) => b.earned).length
  const mark = (id: string) => { const i = me.equippedBadges.indexOf(id); return i === 0 ? t('ar2a.gal.markDefault') : i > 0 ? t('ar2a.gal.markWorn') : '' }
  return (
    <section className="dsh-xd-gal" aria-labelledby="ar2a-gal-h">
      <header className="dsh-xd-gh">
        <div>
          <p className="dsh-xd-k">{t('ar2a.gal.k')}</p>
          <h2 id="ar2a-gal-h"><span className="num">{got}</span><small className="num">/ {me.badges.length}</small>{t('ar2a.gal.unit')}</h2>
        </div>
        <p>{t('ar2a.gal.hint')}<span>{t('ar2a.gal.counts', { a: tiered.length, b: rest.length })}</span></p>
      </header>
      <ul className="dsh-xd-grid">
        {list.map((b) => <Cell key={b.id} b={b} mark={mark(b.id)} mint={mintIds.has(b.id)} onOpen={(el) => onOpen(b, el)} />)}
      </ul>
    </section>
  )
}

/* ───────── 整个页签 / the whole tab ───────── */

export default function Badges2({ me, mintIds, equipping, equipMsg, onToggle, onDefault }: {
  me: GamificationMe
  mintIds: Set<string>
  equipping: string | null
  equipMsg: string | null
  onToggle: (id: string, equipped: boolean) => void
  onDefault: (id: string) => void
}) {
  const { t } = useTranslation()
  const [viewLevel, setViewLevel] = useState<number | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const openFrom = useRef<HTMLElement | null>(null)
  const [share, setShare] = useState<ShareSpec | null>(null)
  const worn = me.equippedBadges
  // 台上那枚：刚铸出来的新勋章优先；点过的那枚只要还戴着就留着；否则默认那枚，没戴就放最好的。
  // On stage: a freshly minted badge first; the picked one while still worn; else the default, else the best.
  const [pick, setPick] = useState<string | null>(null)
  const minted = me.badges.find((b) => mintIds.has(b.id))
  const selId = minted && !pick ? minted.id
    : pick && (worn.includes(pick) || (!worn.length && pick === bestBadge(me.badges)?.id)) ? pick
    : worn[0] ?? bestBadge(me.badges)?.id ?? nearBadge(me.badges)?.id ?? null
  const sel = selId ? me.badges.find((b) => b.id === selId) ?? null : null
  const busy = equipping != null
  const wear = (b: GamificationBadge) => onToggle(b.id, worn.includes(b.id))
  const def = (b: GamificationBadge) => onDefault(b.id)
  const shareOf = (b: GamificationBadge) => setShare({ type: 'B', variants: [{ key: b.id, label: '', input: { badge: badgeCard(t, b, me.population) } }] })
  const openBadge = open ? me.badges.find((b) => b.id === open) ?? null : null

  // 展台铺满窗口宽：量一下滚动条有多宽 / the hero spans the window, so measure the scrollbar
  useEffect(() => {
    const set = () => document.documentElement.style.setProperty('--ar2-sbw', `${Math.max(0, window.innerWidth - document.documentElement.clientWidth)}px`)
    set()
    window.addEventListener('resize', set)
    return () => window.removeEventListener('resize', set)
  }, [])

  return (
    <div className="dsh-xd">
      <Level me={me} viewLevel={viewLevel} setViewLevel={setViewLevel} />
      {sel && (
        <Hero me={me} sel={sel} setSel={setPick} mintIds={mintIds} busy={busy} msg={open ? null : equipMsg}
          onWear={wear} onDefault={def} onShare={shareOf} />
      )}
      <Gallery me={me} mintIds={mintIds} onOpen={(b, el) => { openFrom.current = el; setOpen(b.id) }} />
      {openBadge && (
        <BadgeView2 badge={openBadge} from={openFrom.current} all={me.badges} population={me.population} worn={worn} nickname={me.nickname}
          busy={equipping === openBadge.id} msg={equipMsg} onWear={wear} onDefault={def} onClose={() => setOpen(null)} />
      )}
      <ShareSheet spec={share} onClose={() => setShare(null)} />
    </div>
  )
}
