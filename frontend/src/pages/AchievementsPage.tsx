// 成就页 = 一座陈列台：聚光灯下的佩戴勋章 + 当前关卡 + 按材质分层的勋章库。
// 入口本身按 gamificationVisible 门控（见 Layout/UserMenu），这里只处理直接
// 打 URL 绕过入口的情况——理论上只有内测期的普通用户会撞上 403，兜底成一句
// 提示而不是把接口错误糊在脸上。
// Achievements page as a showcase: the equipped badges under a spotlight, the
// current stage, and the badge vault shelved by material.
// The entry point itself is gated on gamificationVisible (see Layout/UserMenu);
// this only handles someone hitting the URL directly — in practice only a
// regular user during the beta window, degraded to one line of copy instead of
// a raw API error.
//
// 2026-12 换成 2.0「殿堂」（components/ar2a/Badges2）：大等级数字 + 六级刻度 + 这一关的任务、
// 立体勋章展台、勋章墙、「拿起来看」大窗口。这一页留下的是数据：加载 / 403 / 失败重试、铸造动画
// 只放一次、佩戴（乐观更新 + 失败回滚）。旧的陈列台组件文件都还在，只是这一页不再用。
// 2026-12: switched to the 2.0 "hall" (components/ar2a/Badges2). This page keeps the data side:
// loading / 403 / retry, the once-only mint animation, and equipping (optimistic with rollback).
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiHttpError, gamificationApi, userApi } from '../api/client'
import { localizeApiError } from '../api/utils'
import { SkeletonBlock, SkeletonLine } from '../components/ui/Skeleton'
import Badges2 from '../components/ar2a/Badges2'
import type { GamificationMe } from '../api/types'
import { readJson, writeJson } from '../utils/safeStorage'
import { useDelayedFlag } from '../utils/hooks/useDelayedFlag'

// 铸造瞬间只在用户第一次看到这枚新勋章时播——已看过的记进 localStorage（try/
// catch 包住每次读写：隐私模式/存储已满都不该炸页面，退化成"每次都当作已看
// 过"，最多是少放一次动画，不是报错）。
// The mint moment plays only the first time a user sees a given new badge —
// seen ids live in localStorage (every read/write wrapped in try/catch:
// private browsing or a full quota shouldn't crash the page, it just
// degrades to "treat as already seen", i.e. one skipped animation, not an
// error).
const SEEN_BADGES_KEY = 'prismx_badges_seen'
// 首次铸造动画错峰上限：一次性拿到多枚也只放最近获得的 3 枚，其余静默标记
// 已看过——不然新用户一进成就页要盯着 17 遍"毛坯→压印→闪光→流光"。
// Cap on staggered first-time mint animations: even a first load with all 17
// badges earned only plays the 3 most recently awarded; the rest are marked
// seen silently — otherwise a new user would sit through 17 rounds of
// blank -> strike -> flash -> sweep.
const MINT_STAGGER_CAP = 3
// 可同时佩戴的枚数，与后端 EQUIP_SLOTS 对齐。第一枚是默认——榜单行与比赛条目
// 只画那一枚，其余两枚只在这一页露面。
// How many badges can be worn at once, mirroring the backend's EQUIP_SLOTS.
// The first is the default: leaderboard rows and competition entries draw only
// that one, the other two appear on this page alone.
const EQUIP_SLOTS = 3
const MINT_DURATION_MS = 2200

// 存取走 utils/safeStorage：与全站其余缓存同一层，不再在这里各写一遍 try/catch。
// readJson 比原来手写的那版多做一件事——解析失败会把那份坏缓存**删掉**再返回
// 兜底值；留着它意味着每次进这一页都重走一遍同样的失败，而这份缓存丢了只是重放
// 一次铸造动画，没有任何值得保留的理由。
// 另外 readJson 的兜底值必须是**新建的**数组：共享一个常量数组会让下面的 new Set
// 在多次调用间共用同一份底数据。这里每次调用现造一个 []，天然没这个问题。
//
// Through utils/safeStorage like every other cache on the site, rather than yet
// another hand-rolled try/catch. readJson does one thing the old version didn't:
// a parse failure *removes* the corrupt entry before returning the fallback.
// Keeping it would replay the same failure on every visit, and losing this cache
// costs one extra mint animation — nothing worth preserving.
function readSeenBadges(): Set<string> {
  const ids = readJson<unknown>(SEEN_BADGES_KEY, [])
  // 存的是字符串数组，但缓存是用户可改的：别人写进去的任何东西都可能在这里被
  // 读到。不是数组就当没有；数组里的非字符串项过滤掉，免得 Set 里混进 undefined
  // 之类的东西去和徽章 id 比较。
  // The stored shape is a string array, but this cache is user-writable, so
  // anything can turn up here. A non-array is treated as absent, and non-string
  // entries are dropped so nothing odd ends up being compared against badge ids.
  if (!Array.isArray(ids)) return new Set()
  return new Set(ids.filter((x): x is string => typeof x === 'string'))
}

function writeSeenBadges(ids: Set<string>): void {
  // 写不进（隐私模式/配额满）静默放弃：writeJson 返回 false 而不抛，
  // 下次加载顶多重放一次铸造动画。
  // A failed write (private mode / full quota) is dropped silently: writeJson
  // returns false instead of throwing, and the worst case is the mint animation
  // replaying once on the next load.
  writeJson(SEEN_BADGES_KEY, [...ids])
}

function markBadgeSeen(id: string): void {
  const seen = readSeenBadges()
  seen.add(id)
  writeSeenBadges(seen)
}


// 首屏骨架贴 2.0 版式：左大数字、右边标题和刻度，下面一排任务格、一块展台。
// First-load skeleton in the 2.0 layout: the big numeral, title and track, a row of tasks, the stage.
function PageSkeleton() {
  return (
    <div className="dsh-xd dsh-xd-skel" aria-hidden>
      <div className="dsh-xd-skh">
        <SkeletonBlock width={180} height={200} radius={24} />
        <div className="dsh-xd-skt">
          <SkeletonLine width={90} height={11} />
          <SkeletonLine width={260} height={40} />
          <SkeletonLine width={200} height={14} />
          <SkeletonBlock height={46} radius={14} />
        </div>
      </div>
      <div className="dsh-xd-sks">
        {[0, 1, 2, 3].map((i) => <SkeletonBlock key={i} height={150} radius={18} />)}
      </div>
      <SkeletonBlock height={420} radius={28} />
    </div>
  )
}

// 宽度由 GrowthHub 外壳统一约束；三条路由都是 <GrowthHub><Page/></GrowthHub>（见 App.tsx）。
// Width belongs to the GrowthHub shell; all three routes are <GrowthHub><Page/></GrowthHub> (see App.tsx).
export default function AchievementsPage() {
  const { t } = useTranslation()
  const [me, setMe] = useState<GamificationMe | null>(null)
  const [loading, setLoading] = useState(true)
  const [forbidden, setForbidden] = useState(false)
  // 非 403 的失败（超时、断网、5xx）：显示「没有加载出来」+ 重试，而不是「未开放」。
  // A non-403 failure (timeout, offline, 5xx) shows "couldn't load" + retry, not "not available".
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [equipping, setEquipping] = useState<string | null>(null)
  const [equipMsg, setEquipMsg] = useState<string | null>(null)
  const [mintIds, setMintIds] = useState<Set<string>>(new Set())
  // 只在数据第一次到达时判定一次「哪些勋章要放铸造动画」——之后佩戴/取消
  // 佩戴触发的 setMe 会换新的 badges 数组引用，但不该重新判定一遍（不然乐观
  // 更新一次佩戴态就重放一次铸造动画）。
  // Which badges get the mint animation is decided exactly once, on the
  // data's first arrival — later equip/unequip calls replace the badges
  // array reference via setMe, but must not re-trigger this judging (or an
  // optimistic equip toggle would replay the mint animation).
  const mintCheckedRef = useRef(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadErr(null)
    gamificationApi
      .me()
      .then((res) => {
        if (!cancelled) setMe(res)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        // 只有 403 是「入口已隐藏、用户直接打 URL」，退化成内测提示。超时和断网（大陆网络、手机
        // 信号差时最常见）以前也落到这里，用户看到「未开放」以为功能下线了，还没有重试的办法。
        // Only a 403 means "entry hidden, URL typed directly" and degrades to the beta hint.
        // Timeouts and offline errors (the common case on mainland or weak mobile networks) used
        // to land here too, telling users the feature was gone, with no way to retry.
        if (err instanceof ApiHttpError && err.status === 403) setForbidden(true)
        else setLoadErr(err instanceof Error ? localizeApiError(err.message) : '')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [reloadKey])

  useEffect(() => {
    if (!me || mintCheckedRef.current) return
    mintCheckedRef.current = true

    const seen = readSeenBadges()
    const earned = me.badges.filter((b) => b.earned)
    const unseen = earned.filter((b) => !seen.has(b.id))
    if (unseen.length === 0) return

    // 最近获得优先——awardedAt 是 ISO 字符串，字典序降序等价于时间降序。
    // Most-recently-awarded first — awardedAt is an ISO string, so
    // descending lexical order is descending chronological order.
    const sorted = [...unseen].sort((a, b) => (b.awardedAt ?? '').localeCompare(a.awardedAt ?? ''))
    const toMint = sorted.slice(0, MINT_STAGGER_CAP)
    const toSkip = sorted.slice(MINT_STAGGER_CAP)

    if (toSkip.length > 0) {
      const next = new Set(seen)
      toSkip.forEach((b) => next.add(b.id))
      writeSeenBadges(next)
    }
    if (toMint.length === 0) return

    setMintIds(new Set(toMint.map((b) => b.id)))
    const timers = toMint.map((b) => setTimeout(() => markBadgeSeen(b.id), MINT_DURATION_MS))
    return () => {
      timers.forEach(clearTimeout)
    }
  }, [me])

  // 佩戴写的是一份有序列表：首枚 = 默认（上榜那枚）。三个动作共用一次 PATCH——
  // 戴上（追加到末尾）、取下（从列表移除）、设为默认（移到首位）。
  // Equipping writes one ordered list: first = default (the one that goes on the
  // board). Three actions share a single PATCH — equip (append), unequip
  // (remove), set-default (move to front).
  async function writeEquipped(next: string[], busyId: string) {
    if (!me || equipping) return
    const prev = me
    setEquipping(busyId)
    setEquipMsg(null)
    // 乐观更新：佩戴态立即翻转，失败再回滚——按钮不必等一次往返才有反馈。
    // Optimistic: flip immediately and roll back on failure, so the button
    // doesn't wait a round trip for feedback.
    const nextSet = new Set(next)
    setMe({
      ...me,
      equippedBadge: next[0] ?? null,
      equippedBadges: next,
      badges: me.badges.map((b) => ({ ...b, equipped: nextSet.has(b.id) })),
    })
    try {
      await userApi.updateProfile({ equippedBadges: next })
    } catch (err) {
      setMe(prev)
      setEquipMsg(err instanceof Error ? localizeApiError(err.message) : t('common.error'))
    } finally {
      setEquipping(null)
    }
  }

  function toggleEquip(badgeId: string, equipped: boolean) {
    if (!me) return
    const current = me.equippedBadges
    if (equipped) {
      void writeEquipped(current.filter((id) => id !== badgeId), badgeId)
      return
    }
    if (current.length >= EQUIP_SLOTS) {
      setEquipMsg(t('gamification.equipSlots.full', { max: EQUIP_SLOTS }))
      return
    }
    void writeEquipped([...current, badgeId], badgeId)
  }

  function makeDefault(badgeId: string) {
    if (!me) return
    void writeEquipped([badgeId, ...me.equippedBadges.filter((id) => id !== badgeId)], badgeId)
  }

  // 骨架延迟 200ms 出现、出现后至少停 400ms（见 utils/hooks/useDelayedFlag）。
  // The skeleton appears after 200ms and then stays at least 400ms (see utils/hooks/useDelayedFlag).
  const showSkel = useDelayedFlag(loading)
  if (loading || showSkel) return showSkel ? <PageSkeleton /> : null

  if (loadErr != null && !me) {
    return (
      <div className="dsh-tile dsh-tp-empty dsh-xd-msg" role="alert">
        <p>{t('common.loadFailed')}</p>
        {loadErr && <p className="dsh-meta">{loadErr}</p>}
        <button type="button" className="dsh-tbtn" onClick={() => setReloadKey((k) => k + 1)}>
          {t('common.retry')}
        </button>
      </div>
    )
  }

  if (forbidden || !me) {
    return (
      <div className="dsh-tile dsh-tp-empty dsh-xd-msg">
        <p>{t('gamification.admin.visibleOff')}</p>
      </div>
    )
  }

  return (
    <Badges2
      me={me}
      mintIds={mintIds}
      equipping={equipping}
      equipMsg={equipMsg}
      onToggle={toggleEquip}
      onDefault={makeDefault}
    />
  )
}
