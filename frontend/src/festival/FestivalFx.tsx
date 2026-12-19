// 节日特效 2.0 的挂载点 / mount point for festival effects 2.0
//
// 放在登录后的外壳（Layout）里。今天在节日窗口里、用户没在账户里关掉节日装饰时，按需加载
// fx/core 和当天节日的文件；换页时重新挂饰，开场只在本次打开网页 / 启动 App 后第一次进外壳时播。
// 工作台类页面（管理后台、客服后台、代理后台）和升级 PRO 页不装饰。
// Lives in the signed-in shell. Inside a festival window (and unless the user switched festival
// decoration off) it lazy-loads fx/core and that festival's file; ornaments are re-hung on every route
// change, and the intro plays only the first time the shell mounts after a fresh load / app launch.
// Workspaces (admin, support desk, agent) and the PRO upgrade page stay undecorated.
import { useEffect, useMemo, useRef } from 'react'
import { useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useFestivalOptional } from './FestivalProvider'
import type { FestivalKey } from './calendar'

const SKIP = /^\/(admin|support-desk|agent|upgrade|simulator)(\/|$)/

type Core = typeof import('./fx/core')
let corePromise: Promise<Core> | null = null
function loadCore(): Promise<Core> {
  if (!corePromise)
    corePromise = import('./fx/core').catch((e) => {
      corePromise = null
      throw e
    })
  return corePromise
}

const STEMS = '甲乙丙丁戊己庚辛壬癸'
const BRANCHES = '子丑寅卯辰巳午未申酉戌亥'
const CN_DIGITS = '〇一二三四五六七八九'

// 春节那天所在的农历年就是公历年份（窗口在一二月）。/ the lunar year of the Spring Festival equals its Gregorian year
function lunarParts(year: number) {
  const s = (((year - 4) % 10) + 10) % 10
  const b = (((year - 4) % 12) + 12) % 12
  return { ganzhi: STEMS[s] + BRANCHES[b], animal: b, yearCn: String(year).split('').map((d) => CN_DIGITS[+d]).join('') }
}

export default function FestivalFx() {
  const fest = useFestivalOptional()
  const { pathname } = useLocation()
  const { t, i18n } = useTranslation()
  const key: FestivalKey | null = fest && !SKIP.test(pathname) ? fest.festival : null
  const lang = i18n.language || 'zh'
  // 新年节日要的是即将到来的年份；其余节日用当年。/ New Year wants the coming year; the rest use the current one
  const year = fest ? (key === 'newyear' ? fest.newYear : fest.today.getFullYear()) : new Date().getFullYear()

  const text = useMemo(() => {
    if (!key) return { title: '', sub: '' }
    const lp = lunarParts(year)
    // 中文写成「丁未羊年 · 二〇二七」，其余语言「Year of the Goat · 2027」。/ zh adds the stem-branch and Chinese numerals
    const zh = lang.startsWith('zh')
    const animal = t(`fx.zodiac.${lp.animal}`)
    const vars = { year, animal: zh ? lp.ganzhi + animal : animal, yearLabel: zh ? lp.yearCn : String(year) }
    return { title: t(`fx.${key}.title`, vars), sub: t(`fx.${key}.sub`, vars) }
  }, [key, year, t, lang])

  // 开 / 换 / 关节日 / start, switch or stop
  useEffect(() => {
    if (!key) {
      if (corePromise) void corePromise.then((c) => c.stopFx()).catch(() => {})
      return
    }
    let alive = true
    loadCore()
      .then((c) => {
        if (alive) void c.startFx(key, { lang, year, text, intro: true })
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [key, lang, year, text])

  // 离开外壳（如退出登录）时收干净 / clean up when the shell unmounts (e.g. sign-out)
  useEffect(
    () => () => {
      if (corePromise) void corePromise.then((c) => c.stopFx()).catch(() => {})
    },
    []
  )

  // 开发预览面板的「重放」：再播一次开场 / the dev preview panel's Replay plays the intro again
  const replay = fest ? fest.replay : 0
  const lastReplay = useRef(replay)
  useEffect(() => {
    if (!key || lastReplay.current === replay) return
    lastReplay.current = replay
    const id = window.setTimeout(() => {
      if (corePromise) void corePromise.then((c) => c.replayIntro()).catch(() => {})
    }, 300)
    return () => window.clearTimeout(id)
  }, [replay, key])

  // 换页后等新页面画出来再挂饰 / re-hang ornaments once the new page has rendered
  const lastPath = useRef(pathname)
  useEffect(() => {
    if (!key || lastPath.current === pathname) return
    lastPath.current = pathname
    const id = window.setTimeout(() => {
      if (corePromise) void corePromise.then((c) => c.refreshDecor()).catch(() => {})
    }, 400)
    return () => window.clearTimeout(id)
  }, [pathname, key])

  return null
}
