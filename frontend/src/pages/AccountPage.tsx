// 账户详情页 / Account page: profile, password, notifications
// MT5 账户资金概览不在这里展示——连接与账户信息统一放在 /bind 页维护。
// MT5 account balances are deliberately not shown here — connection and
// account info live on the /bind page.
//
// 2.0（样稿 03 页面样稿/账户.html）：左边一张「雕版」身份卡（正面自己看，翻过来是别人在公开主页看到的）
// 和一列目录，右边四段：个人资料、安全、通知、偏好。开关改了就存，昵称和密码要点保存。
// 数据与保存逻辑沿用原来那一套（下面的 load / handle* 只动了「开关当场存」这一处），样式在 styles/v2-account2.css。
// 2.0: an engraved identity card (front = you, back = what others see) plus an index on the left; profile,
// security, notifications and preferences on the right. Switches save on change; nickname and password on
// submit. Data and save logic are the existing ones (only "switches save at once" changed).
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { Link, useLocation, useNavigate } from "react-router-dom"
import { Trans, useTranslation } from "react-i18next"
import { userApi, notificationApi, gamificationApi, setToken } from "../api/client"
import type { ProfilePatch, PublicProfile } from "../api/types"
import { localizeApiError, parseTime } from "../api/utils"
import { getSWReg } from "../utils/push"
import { detectPushEnv, deviceNotifHint } from "../utils/pushEnv"
import { useDeviceSubState } from "../utils/pushDeviceState"
import BadgeIcon from "../components/badges/BadgeIcon"
import Switch from "../components/lq/LqSwitch"
import Logo from "../components/Logo"
import { EmailVerifyInline } from "../components/EmailVerifyNotice"
import { useAuth } from "../store/auth"
import { usePrefs } from "../store/prefs"
import { MOTION_CALM, setMotionCalm } from "../lib/motionPref"
import { APP_LANGS, currentLang, setLanguage, type AppLang } from "../i18n"
import { useFestival } from "../festival/FestivalProvider"
import { detect as detectFestival, nextWindow } from "../festival/calendar"
import {
  ALL_SENTINEL,
  EVENT_ECON_ALERT,
  EVENT_STRATEGY_SIGNAL,
  ENABLE_ERROR_KEYS,
  disableNotifications,
  enableNotifications,
  NotifEnableError,
} from "../utils/notifications"
import { EMPTY } from "../utils/format"
import IdCard, { type CardFace } from "../components/acc2/IdCard"
import Dlg from "../components/acc2/Dlg"
import PushCheck from "../components/acc2/PushCheck"
import WinTrack, { hhmm, toMin } from "../components/acc2/WinTrack"
import Ic from "../components/dash2/Ic"
import SymbolLogo from "../components/charts/pro/SymbolLogo"
import LQ from "../lib/liquid/liquid.js"
import LangPop from "../components/acc2/LangPop"

type AccountInfo = Awaited<ReturnType<typeof userApi.me>>
type Say = { text: string; warn?: boolean } | null
const DAY = 86400000
const SECS = ["profile", "security", "notifications", "festival"] as const
type Sec = (typeof SECS)[number]
const pad = (n: number) => (n < 10 ? "0" : "") + n
// 卡上的日期：2026/09/20 / card dates
const dayOf = (iso: string | null | undefined) => { const d = parseTime(iso ?? null); return d ? `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}` : EMPTY }

export default function AccountPage() {
  const { t } = useTranslation()
  const [info, setInfo] = useState<AccountInfo | null>(null)
  const [loading, setLoading] = useState(true)

  // 密码 / password
  const [oldPw, setOldPw] = useState("")
  const [newPw, setNewPw] = useState("")
  const [pwMsg, setPwMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null)
  const [pwBusy, setPwBusy] = useState(false)

  // 退出所有设备 / log out of all devices
  const { logout } = useAuth()
  const navigate = useNavigate()
  const [logoutAllBusy, setLogoutAllBusy] = useState(false)
  const [logoutAllErr, setLogoutAllErr] = useState<string | null>(null)

  // 弹窗：改密码 / 退出所有设备 / 检查推送，记下是哪颗按钮打开的（弹窗从它里面飞出来）
  // Dialogs: password / log out everywhere / push check, plus the button that opened them (they fly out of it).
  const [dlg, setDlg] = useState<{ k: "pw" | "all" | "diag" | "bye"; from: HTMLElement } | null>(null)
  const closeDlg = () => { setDlg(null); setPwMsg(null); setOldPw(""); setNewPw(""); setLogoutAllErr(null) }

  // 游戏化个人资料：昵称 + 退榜开关（设计 §6/§11）。草稿值只在
  // load() 成功、以及保存成功后从服务端回填，不在本地做长度等预校验——后端
  // 校验（2-20 字/保留词）失败会带回双语错误文案，直接展示即可，不重复一份。
  // Gamification profile: nickname + the leaderboard opt-out toggle. Drafts are
  // only seeded from the server on load() and after a successful save — no
  // client-side length pre-check duplicating the backend's (2-20 chars /
  // reserved word), whose failures already carry a ready-to-show bilingual message.
  const [nicknameDraft, setNicknameDraft] = useState("")
  // 「榜单完整展示昵称」开关已下线（2026-09-19）：昵称现在一律原样展示，藏的
  // 换成了同一行的交易账户号（后端 identity.mask_account 打码），这个开关没有
  // 任何作用了。users.nickname_public 字段与 PATCH 入参都保留不动。
  // The "show full nickname on boards" switch is gone (2026-09-19); the field and
  // the PATCH parameter stay untouched, no backend path reads it any more.
  const [leaderboardOptOutDraft, setLeaderboardOptOutDraft] = useState(false)
  // 公开主页的交易画像开关（2026-09-07）/ the public-profile trading-stats switch (2026-09-07)
  const [statsPublicDraft, setStatsPublicDraft] = useState(false)
  const [profileSaving, setProfileSaving] = useState(false)
  const [profileMsg, setProfileMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null)
  // 卡的背面：公开主页那份数据（佩戴的三枚勋章、交易画像）。拿不到就只画能画的。
  // The card's back: the public-profile payload (three worn medals, stats). Draw what we have if it fails.
  const [pub, setPub] = useState<PublicProfile | null>(null)
  const [flip, setFlip] = useState(false)
  // 每段抬头右边那一句「已保存 / 没存上」/ the "saved / not saved" note beside each section title
  const [say, setSay] = useState<Partial<Record<Sec, Say>>>({})
  const sayTimer = useRef<Partial<Record<Sec, number>>>({})
  const sayIn = (sec: Sec, text: string, warn = false) => {
    window.clearTimeout(sayTimer.current[sec])
    setSay((s) => ({ ...s, [sec]: { text, warn } }))
    if (!warn) sayTimer.current[sec] = window.setTimeout(() => setSay((s) => ({ ...s, [sec]: null })), 1800)
  }

  // 通知 / notifications
  const location = useLocation()
  const [notifEnabled, setNotifEnabled] = useState(false)
  const [notifCats, setNotifCats] = useState<string[]>([])
  const [allCats, setAllCats] = useState<string[]>([])
  // 品种白名单：与 notifCats（策略类别）按"与"关系联合过滤——一条信号必须
  // 两边都命中才推送。列表随 EA/信号引擎实际推送过的品种变化，不写死。
  // Symbol whitelist: ANDed with notifCats (strategy categories) — a signal
  // only pushes if both match. The list tracks whatever symbols the EA/signal
  // engine has actually pushed, not a hardcoded set.
  const [notifSymbols, setNotifSymbols] = useState<string[]>([])
  const [allSymbols, setAllSymbols] = useState<string[]>([])
  // 账户/交易事件白名单（我的策略信号、财经提醒），与上面两份分开落库。
  // Account/trading event whitelist (own-strategy signals, econ alerts), saved apart from the two above.
  const [notifEvents, setNotifEvents] = useState<string[]>([])
  // 推送时段：开关独立于起止时间保存，取消勾选后重新勾选能回到上次填的时段。
  // 起止默认 08:00–22:00，是"白天推、夜里别吵"的直觉预设。
  // Push window: the on/off flag is tracked apart from the two times so
  // unticking and re-ticking restores the last-entered range. Defaults to 08:00–22:00.
  const [notifWinOn, setNotifWinOn] = useState(false)
  const [notifWinStart, setNotifWinStart] = useState("08:00")
  const [notifWinEnd, setNotifWinEnd] = useState("22:00")
  const [notifMsg, setNotifMsg] = useState<{ kind: "ok" | "err" | "warn"; text: string } | null>(null)
  const [notifLoading, setNotifLoading] = useState(false)
  // 账号开着时这台设备还差什么（含「这台设备没授权过」与「订阅失败」，见 deviceNotifHint）。
  // What this device still lacks while the account toggle is on (see deviceNotifHint).
  const deviceHint = deviceNotifHint(detectPushEnv(), useDeviceSubState())
  // 分类/品种/事件/时段偏好防抖落库 / debounce saving category, symbol, event & window prefs
  const catSaveTimer = useRef<number | undefined>(undefined)
  const symbolSaveTimer = useRef<number | undefined>(undefined)
  const eventSaveTimer = useRef<number | undefined>(undefined)
  const winSaveTimer = useRef<number | undefined>(undefined)

  // 防抖计时器都要把"当前完整偏好"整份 PUT 给后端（整份覆盖，不是按维度合并），
  // 所以触发时读这几个随渲染同步的 ref，而不是闭包里捕获的旧值。
  // Every debounced save PUTs the full preference set (full overwrite), so the timers read
  // these render-synced refs at fire time instead of the values their closure captured.
  const catsRef = useRef(notifCats)
  const symbolsRef = useRef(notifSymbols)
  const eventsRef = useRef(notifEvents)
  const enabledRef = useRef(notifEnabled)
  useEffect(() => { catsRef.current = notifCats }, [notifCats])
  useEffect(() => { symbolsRef.current = notifSymbols }, [notifSymbols])
  useEffect(() => { eventsRef.current = notifEvents }, [notifEvents])
  useEffect(() => { enabledRef.current = notifEnabled }, [notifEnabled])

  useEffect(() => {
    load()
    // 已授权则后台预热 Service Worker，点开关时即可省去最耗时的注册等待。
    // If already granted, warm up the SW in the background so toggling is instant.
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      void getSWReg()
    }
    const timers = sayTimer.current
    // 卸载时清理未触发的防抖定时器 / clear pending debounce on unmount
    return () => {
      if (catSaveTimer.current) window.clearTimeout(catSaveTimer.current)
      if (symbolSaveTimer.current) window.clearTimeout(symbolSaveTimer.current)
      if (eventSaveTimer.current) window.clearTimeout(eventSaveTimer.current)
      if (winSaveTimer.current) window.clearTimeout(winSaveTimer.current)
      Object.values(timers).forEach((x) => window.clearTimeout(x))
    }
  }, [])

  // 从铃铛弹层、节日问候等处深链跳转过来（/account#notifications、#festival）时，定位到那一段。
  // Deep-linked here (/account#notifications, #festival): scroll to that section.
  useEffect(() => {
    const id = location.hash.slice(1)
    if (!loading && (SECS as readonly string[]).includes(id)) go(id as Sec, false)
  }, [location.hash, loading])

  // 公开主页数据只为画卡的背面，失败不报错 / public profile only feeds the card's back; failures stay quiet
  useEffect(() => {
    if (!info?.gamificationVisible || !info.publicId) return
    let alive = true
    gamificationApi.profile(info.publicId).then((p) => { if (alive) setPub(p) }).catch(() => {})
    return () => { alive = false }
  }, [info?.gamificationVisible, info?.publicId])

  async function load() {
    setLoading(true)
    // 账户信息是这个页面能否渲染的前提，单独取、失败就整页报错。通知相关的
    // 三个接口分开取——任何一个失败只让通知区块退化为空列表。
    // Account info gates the page; the three notification calls are separate so one
    // failing only degrades the notifications section.
    try {
      const acct = await userApi.me()
      setInfo(acct)
      setNicknameDraft(acct.nickname ?? "")
      setLeaderboardOptOutDraft(acct.leaderboardOptOut)
      setStatsPublicDraft(acct.statsPublic)
    } catch (err: unknown) {
      console.error("account load:", err)
      setLoading(false)
      return
    }
    try {
      const [prefsRes, catsRes, symsRes] = await Promise.all([
        notificationApi.getPrefs(),
        notificationApi.getIndicators(),
        notificationApi.getSymbols(),
      ])
      setNotifEnabled(prefsRes.enabled)
      setNotifCats(prefsRes.selected_categories)
      setNotifSymbols(prefsRes.selected_symbols ?? [])
      setNotifEvents(prefsRes.event_types ?? [])
      // 时段两头都有值才算开启；`?? null` 兜底旧后端响应里没有这些键的情况。
      // The window counts as on only with both bounds present.
      const winStart = prefsRes.push_window_start ?? null
      const winEnd = prefsRes.push_window_end ?? null
      setNotifWinOn(!!(winStart && winEnd))
      if (winStart) setNotifWinStart(winStart)
      if (winEnd) setNotifWinEnd(winEnd)
      setAllCats(catsRes)
      setAllSymbols(symsRes)
    } catch (err: unknown) {
      console.error("account load (notifications):", err)
    } finally {
      setLoading(false)
    }
  }

  async function handlePassword() {
    // 没有密码的 Google 账号：不在这里设密码，后端往账号邮箱发「设置密码」链接
    // （证明能收这个邮箱才算本人，见 account.py 的 change_password）。
    // Google-only account: the backend emails a set-password link instead.
    if (info && !info.hasPassword) {
      setPwBusy(true)
      try {
        await userApi.changePassword(null, null)
        setPwMsg({ kind: "ok", text: t("account.pwEmailSent") })
      } catch (err: unknown) {
        setPwMsg({ kind: "err", text: err instanceof Error ? localizeApiError(err.message) : t("account.pwError") })
      } finally {
        setPwBusy(false)
      }
      return
    }
    if (!oldPw) {
      setPwMsg({ kind: "err", text: t("acc2.pw.needOld") })
      return
    }
    if (!newPw || newPw.length < 8) {
      setPwMsg({ kind: "err", text: t("account.pwTooShort") })
      return
    }
    setPwBusy(true)
    try {
      const res = await userApi.changePassword(oldPw || null, newPw)
      // 改密后端会让旧 token 失效，响应带回新 token——必须立即替换本地存的那份。
      // The backend invalidates the old token and returns a new one — swap it in immediately.
      if (res.token) setToken(res.token)
      setPwMsg({ kind: "ok", text: t("account.pwChanged") })
      setOldPw("")
      setNewPw("")
    } catch (err: unknown) {
      setPwMsg({ kind: "err", text: err instanceof Error ? localizeApiError(err.message) : t("account.pwError") })
    } finally {
      setPwBusy(false)
    }
  }

  // 退出所有设备：后端让所有已签发的 token 失效（含本机），随后本地登出回首页。
  // Log out everywhere: the backend kills every issued token, then we log out locally and go home.
  async function handleLogoutAll() {
    setLogoutAllBusy(true)
    setLogoutAllErr(null)
    try {
      await userApi.logoutAll()
      setDlg(null)
      logout()
      navigate("/", { replace: true })
    } catch (err: unknown) {
      setLogoutAllErr(err instanceof Error ? localizeApiError(err.message) : t("account.logoutAllError"))
    } finally {
      setLogoutAllBusy(false)
    }
  }

  // 昵称：只把改过的昵称塞进 PATCH（后端按传了哪个字段局部更新）。
  // Nickname: only a changed nickname goes into the PATCH (the backend updates per field present).
  async function handleProfileSave() {
    if (!info) return
    setProfileMsg(null)
    const patch: ProfilePatch = {}
    const trimmedNick = nicknameDraft.trim()
    if (trimmedNick !== (info.nickname ?? "")) patch.nickname = trimmedNick
    if (Object.keys(patch).length === 0) return
    setProfileSaving(true)
    try {
      const res = await userApi.updateProfile(patch)
      applyProfile(res)
      setNicknameDraft(res.nickname ?? "")
      if (info.gamificationVisible) setFlip(true)
      sayIn("profile", t("gamification.profile.saved"))
    } catch (err: unknown) {
      setProfileMsg({ kind: "err", text: err instanceof Error ? localizeApiError(err.message) : t("admin.saveError") })
    } finally {
      setProfileSaving(false)
    }
  }
  function applyProfile(res: Awaited<ReturnType<typeof userApi.updateProfile>>) {
    setInfo((prev) => prev ? { ...prev, nickname: res.nickname, nicknamePublic: res.nicknamePublic, leaderboardOptOut: res.leaderboardOptOut, equippedBadge: res.equippedBadge, statsPublic: res.statsPublic } : prev)
    setLeaderboardOptOutDraft(res.leaderboardOptOut)
    setStatsPublicDraft(res.statsPublic)
  }
  // 两个隐私开关改了就存（以前要再点一次「保存」）；卡翻到背面让人看结果，没存上就拨回去并说清楚。
  // The two privacy switches save on change (they used to wait for "Save"); the card flips to show the
  // result, and a failure flips the switch back and says so.
  async function handleProfileToggle(k: "leaderboardOptOut" | "statsPublic", v: boolean) {
    const set = k === "leaderboardOptOut" ? setLeaderboardOptOutDraft : setStatsPublicDraft
    const prev = k === "leaderboardOptOut" ? leaderboardOptOutDraft : statsPublicDraft
    set(v)
    setFlip(true)
    try {
      applyProfile(await userApi.updateProfile({ [k]: v }))
      sayIn("profile", t("gamification.profile.saved"))
    } catch (err: unknown) {
      set(prev)
      sayIn("profile", t("acc2.savedBack", { why: err instanceof Error ? localizeApiError(err.message) : t("admin.saveError") }), true)
    }
  }

  // 「在本机开启 / 重试」：账号开关本来就开着，只补这台设备的权限与订阅；失败不动开关。
  // enableNotifications 必须是点击里的第一个调用：iOS 只认手势里同步发起的权限申请。
  // "Enable on this device / retry": only this device's permission and subscription are fixed;
  // enableNotifications must be the first call in the tap (iOS gesture rule).
  async function handleEnableHere() {
    const pending = enableNotifications(() =>
      Promise.resolve({ selected_categories: notifCats, selected_symbols: notifSymbols, event_types: notifEvents }),
    )
    setNotifMsg(null)
    setNotifLoading(true)
    try {
      const { cats, syms, events, deviceSubscribed } = await pending
      setNotifCats(cats)
      setNotifSymbols(syms)
      setNotifEvents(events)
      if (deviceSubscribed) setNotifMsg({ kind: "ok", text: t("account.notifDeviceEnabled") })
    } catch (err: unknown) {
      setNotifMsg({ kind: "err", text: err instanceof NotifEnableError ? t(ENABLE_ERROR_KEYS[err.reason]) : t("account.notifError") })
    } finally {
      setNotifLoading(false)
    }
  }

  async function handleNotifToggle(on: boolean) {
    setNotifMsg(null)
    // FREE 等级不支持推送：不碰浏览器权限弹窗，直接提示升级。
    // FREE tier doesn't get push: skip the permission prompt and prompt to upgrade.
    if (on && info?.plan === "FREE") {
      setNotifMsg({ kind: "err", text: t("account.notifUpgradeRequired") })
      return
    }
    // 关闭：乐观更新；三份白名单先存一份，失败时连它们一起回滚（否则界面会停在
    // 「开着但一条都不推」，随手点一个 chip 还会把清空的白名单当真写进后端）。
    // Turn off optimistically; snapshot the three whitelists so a failure rolls them back too.
    if (!on) {
      const prevCats = notifCats
      const prevSymbols = notifSymbols
      const prevEvents = notifEvents
      setNotifEnabled(false)
      setNotifCats([])
      setNotifSymbols([])
      setNotifEvents([])
      void disableNotifications().catch(() => {
        setNotifEnabled(true)
        setNotifCats(prevCats)
        setNotifSymbols(prevSymbols)
        setNotifEvents(prevEvents)
        setNotifMsg({ kind: "err", text: t("account.notifError") })
      })
      return
    }
    // 开启：权限校验后立即乐观翻转开关，落库与订阅链路并行后台执行。
    // Turn on: after permission, flip optimistically; prefs save + subscription run in parallel.
    setNotifLoading(true)
    try {
      const { cats, syms, events, deviceSubscribed } = await enableNotifications(() =>
        Promise.resolve({ selected_categories: notifCats, selected_symbols: notifSymbols, event_types: notifEvents }),
      )
      setNotifEnabled(true)
      setNotifCats(cats)
      setNotifSymbols(syms)
      setNotifEvents(events)
      // 账号开了、这台设备没建起订阅：如实说一句，但不回滚开关（服务端已是「开」）。
      // Account on but this device didn't subscribe: say so honestly without rolling back.
      if (!deviceSubscribed) setNotifMsg({ kind: "warn", text: t("account.notifDeviceFailed") })
    } catch (err: unknown) {
      setNotifEnabled(false)
      if (err instanceof NotifEnableError) setNotifMsg({ kind: "err", text: t(ENABLE_ERROR_KEYS[err.reason]) })
      else setNotifMsg({ kind: "err", text: err instanceof Error ? localizeApiError(err.message) : t("account.notifError") })
    } finally {
      setNotifLoading(false)
    }
  }

  // 策略/品种白名单都支持 ALL_SENTINEL（全部）：勾「全部」清空其余具体项，勾任意具体项则自动取消「全部」。
  // Both whitelists support ALL_SENTINEL: ticking it clears specific picks; ticking any item clears "all".
  function toggleWhitelistValue(prev: string[], value: string, on: boolean): string[] {
    if (value === ALL_SENTINEL) return on ? [ALL_SENTINEL] : []
    const withoutAll = prev.filter((v) => v !== ALL_SENTINEL)
    return on ? [...withoutAll, value] : withoutAll.filter((v) => v !== value)
  }

  // chip 处理函数：setState 只收算好的值（updater 必须是纯函数），定时器留在事件处理器这一层。
  // Chip handlers: setState receives a finished value (updaters must be pure); timers stay here.
  function handleNotifCatToggle(cat: string, on: boolean) {
    setNotifMsg(null)
    const prev = catsRef.current
    const next = toggleWhitelistValue(prev, cat, on)
    catsRef.current = next
    setNotifCats(next)
    if (catSaveTimer.current) window.clearTimeout(catSaveTimer.current)
    catSaveTimer.current = window.setTimeout(() => {
      notificationApi.putPrefs(enabledRef.current, next, eventsRef.current, symbolsRef.current)
        .then(() => sayIn("notifications", t("acc2.saved")))
        .catch(() => {
          catsRef.current = prev
          setNotifCats(prev)
          setNotifMsg({ kind: "err", text: t("account.notifError") })
        })
    }, 400)
  }

  function handleNotifSymbolToggle(symbol: string, on: boolean) {
    setNotifMsg(null)
    const prev = symbolsRef.current
    const next = toggleWhitelistValue(prev, symbol, on)
    symbolsRef.current = next
    setNotifSymbols(next)
    if (symbolSaveTimer.current) window.clearTimeout(symbolSaveTimer.current)
    symbolSaveTimer.current = window.setTimeout(() => {
      notificationApi.putPrefs(enabledRef.current, catsRef.current, eventsRef.current, next)
        .then(() => sayIn("notifications", t("acc2.saved")))
        .catch(() => {
          symbolsRef.current = prev
          setNotifSymbols(prev)
          setNotifMsg({ kind: "err", text: t("account.notifError") })
        })
    }, 400)
  }

  function handleNotifEventToggle(eventType: string, on: boolean) {
    setNotifMsg(null)
    const prev = eventsRef.current
    const next = on ? [...prev, eventType] : prev.filter((e) => e !== eventType)
    eventsRef.current = next
    setNotifEvents(next)
    if (eventSaveTimer.current) window.clearTimeout(eventSaveTimer.current)
    eventSaveTimer.current = window.setTimeout(() => {
      notificationApi.putPrefs(enabledRef.current, catsRef.current, next, symbolsRef.current)
        .then(() => sayIn("notifications", t("acc2.saved")))
        .catch(() => {
          eventsRef.current = prev
          setNotifEvents(prev)
          setNotifMsg({ kind: "err", text: t("account.notifError") })
        })
    }, 400)
  }

  // 推送时段落库：其余维度的防抖保存不携带时段（后端对未出现的时段字段保持原值），所以时段只由这里写。
  // Persist the push window; the other debounced saves don't carry it, so only this writes it.
  function scheduleWindowSave(on: boolean, start: string, end: string, rollback: () => void) {
    if (winSaveTimer.current) window.clearTimeout(winSaveTimer.current)
    if (on && (!start || !end)) return
    winSaveTimer.current = window.setTimeout(() => {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || null
      const win = on ? { start, end, tz } : { start: null, end: null, tz: null }
      notificationApi
        .putPrefs(enabledRef.current, catsRef.current, eventsRef.current, symbolsRef.current, win)
        .then(() => sayIn("notifications", t("acc2.saved")))
        .catch(() => {
          rollback()
          setNotifMsg({ kind: "err", text: t("account.notifError") })
        })
    }, 400)
  }

  function handleWinToggle(on: boolean) {
    setNotifMsg(null)
    const prev = notifWinOn
    setNotifWinOn(on)
    scheduleWindowSave(on, notifWinStart, notifWinEnd, () => setNotifWinOn(prev))
  }

  // 起止一起改（拖把手、键盘、输入框都走这里）；prev 是改之前的值，没存上就退回去。
  // Set both bounds (drag, keys and the inputs all land here); prev is what to roll back to.
  function handleWinRange(start: string, end: string, prev = { start: notifWinStart, end: notifWinEnd }) {
    setNotifMsg(null)
    setNotifWinStart(start)
    setNotifWinEnd(end)
    scheduleWindowSave(notifWinOn, start, end, () => {
      setNotifWinStart(prev.start)
      setNotifWinEnd(prev.end)
    })
  }

  // ── 目录：滚到哪一段就点亮哪一段 / index: highlight the section in view ──
  const [cur, setCur] = useState<Sec | null>("profile")
  useEffect(() => {
    if (loading || !info) return
    let raf = 0
    const mark = () => {
      raf = 0
      // 手机上目录在卡下面、不跟着滚，不点亮任何一行（照样稿）/ on phones the index doesn't follow the scroll: nothing lit, as in the sample
      if (window.matchMedia("(max-width: 760px)").matches) { setCur(null); return }
      const y = window.innerHeight * 0.36
      let c: Sec = "profile"
      for (const s of SECS) { const el = document.getElementById(s); if (el && el.getBoundingClientRect().top < y) c = s }
      if (window.innerHeight + window.pageYOffset > document.documentElement.scrollHeight - 80) c = SECS[SECS.length - 1]
      setCur(c)
    }
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(mark) }
    mark()
    window.addEventListener("scroll", onScroll, { passive: true })
    return () => { window.removeEventListener("scroll", onScroll); if (raf) cancelAnimationFrame(raf) }
  }, [loading, info])
  function go(id: Sec, smooth = true) {
    const el = document.getElementById(id)
    if (!el) return
    const top = el.getBoundingClientRect().top + window.pageYOffset - (window.matchMedia("(max-width: 760px)").matches ? 74 : 92)
    const calm = LQ.calm
    window.scrollTo({ top, behavior: smooth && !calm ? "smooth" : "auto" })
  }

  // ── 偏好：语言（和顶栏同一条路：本机 + 云端偏好）、节日装饰 / preferences: language, festival ──
  const { setPref } = usePrefs()
  const lang = currentLang()
  const chooseLang = (next: AppLang) => {
    if (next === lang) return
    const at = Date.now()
    setLanguage(next, at)
    setPref("lang", "lang", next)
    setPref("lang", "at", at)
    sayIn("festival", t("acc2.saved"))
  }
  const fest = useFestival()
  const festWin = useMemo(() => detectFestival(new Date()) ?? nextWindow(new Date()), [])

  if (loading) {
    // 骨架与真实布局同形：左边一张卡和目录，右边三段 / skeleton shaped like the page
    return (
      <div className="dsh dsh-ac">
        <header className="dsh-ac-head"><h1>{t("acc2.title")}</h1></header>
        <div className="dsh-ac-g">
          <aside className="dsh-ac-l"><div className="dsh-ac-pass dsh-is-load" aria-hidden="true" /></aside>
          <div className="dsh-ac-sk" role="status" aria-label={t("common.loading")}>
            {[3, 3, 5].map((n, i) => <div key={i} className="dsh-tile">{Array.from({ length: n }, (_, j) => <i key={j} />)}</div>)}
          </div>
        </div>
      </div>
    )
  }

  if (!info) {
    return (
      <div className="dsh dsh-ac">
        <header className="dsh-ac-head"><h1>{t("acc2.title")}</h1></header>
        <div className="dsh-tile dsh-ac-err" role="alert">
          <b>{t("acc2.errT")}</b>
          <p>{t("account.loadError")}</p>
          <button type="button" className="dsh-tbtn" onClick={() => void load()}>{t("acc2.retry")}</button>
        </div>
      </div>
    )
  }

  const gm = info.gamificationVisible
  const isPro = info.plan === "PRO"
  const isFree = info.plan === "FREE"
  const mt5Count = info.mt5Accounts?.length ?? 0
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  const expMs = parseTime(info.planExpiresAt ?? null)?.getTime() ?? null
  const daysLeft = isPro && expMs != null ? Math.ceil((expMs - Date.now()) / DAY) : null
  const soon = daysLeft != null && daysLeft > 0 && daysLeft <= 7
  const displayName = info.nickname?.trim() || info.email.split("@")[0]
  const catsAll = notifCats.includes(ALL_SENTINEL)
  const symsAll = notifSymbols.includes(ALL_SENTINEL)
  const catsCount = catsAll ? allCats.length : notifCats.filter((c) => c !== ALL_SENTINEL).length
  const symsCount = symsAll ? allSymbols.length : notifSymbols.filter((s) => s !== ALL_SENTINEL).length
  const symName = (s: string) => t(`signals.symbolNames.${s}`, { defaultValue: "" }) || s
  const nickDirty = nicknameDraft.trim() !== (info.nickname ?? "")

  // ── 卡面 / card face ──
  const worn = pub?.equippedBadges ?? []
  const medal = (i: number, size: number) => {
    const b = worn[i] ?? (i === 0 && info.equippedBadge ? { id: info.equippedBadge, tier: 0 } : null)
    return gm && b ? <BadgeIcon id={b.id} tier={b.tier || null} earned size={size} /> : null
  }
  const stats = pub?.stats ?? null
  const face: CardFace = {
    gray: !isPro,
    gm: gm && info.gamificationLevel != null,
    tag: isPro ? (info.planIsTrial ? t("acc2.card.trial") : "PRO") : info.plan,
    nick: displayName,
    lv: info.gamificationLevel,
    title: info.gamificationTitle ? t(`gamification.titles.${info.gamificationTitle}`) : "",
    since: dayOf(info.createdAt),
    sinceM: dayOf(info.createdAt).slice(0, 7),
    untilK: t("acc2.card.validThru"),
    until: isPro ? (info.planExpiresAt ? dayOf(info.planExpiresAt) : t("account.neverExpires")) : t("acc2.card.noLimit"),
    left: soon ? (daysLeft as number) : 0,
    out: leaderboardOptOutDraft,
    pub: statsPublicDraft,
    rate: stats?.winRate == null ? EMPTY : (stats.winRate * 100).toFixed(1) + "%",
    n: stats ? String(stats.trades) : EMPTY,
    seal: medal(0, 64),
    medals: [medal(0, 64), medal(1, 48), medal(2, 48)],
  }
  const canFlip = face.gm

  // ── 目录每一行现在的状态 / each index row's current state ──
  const notifState = isFree ? t("acc2.ix.proOnly") : !notifEnabled ? t("acc2.ix.off") : deviceHint ? t("acc2.ix.devBad") : t("acc2.ix.on")
  const ixVal: Record<Sec, ReactNode> = {
    profile: displayName,
    security: info.hasPassword ? t("acc2.ix.pw") : t("acc2.ix.google"),
    notifications: notifState,
    festival: APP_LANGS.find((l) => l.code === lang)?.label ?? lang,
  }
  const secTitle: Record<Sec, string> = {
    profile: t("gamification.profile.sectionTitle"),
    security: t("account.securityTitle"),
    notifications: t("acc2.n.title"),
    festival: t("acc2.pref.title"),
  }

  const head = (id: Sec) => (
    <header>
      <h2 id={`h-${id}`}>{secTitle[id]}</h2>
      <span className={"dsh-ac-sv" + (say[id] ? " dsh-is-on" : "") + (say[id]?.warn ? " dsh-is-warn" : "")} role="status">
        {say[id] && !say[id]?.warn && <Ic n="check" />}{say[id]?.text}
      </span>
    </header>
  )
  const row = (title: ReactNode, desc: ReactNode, end?: ReactNode, cls = "") => (
    <div className={"dsh-ac-r" + (cls ? " " + cls : "")}>
      <div className="dsh-ac-t"><b>{title}</b>{desc && <small>{desc}</small>}</div>
      {end}
    </div>
  )
  const swRow = (id: string, title: string, desc: ReactNode, checked: boolean, onChange: (v: boolean) => void, opts: { disabled?: boolean; busy?: boolean; off?: boolean } = {}) => (
    <div className={"dsh-ac-r" + (opts.off ? " dsh-is-off" : "")}>
      <label className="dsh-ac-t" htmlFor={id}><b>{title}</b>{desc && <small>{desc}</small>}</label>
      <Switch id={id} checked={checked} onChange={onChange} disabled={opts.disabled} busy={opts.busy} />
    </div>
  )

  // 会员提醒：试用或 PRO 快到期 / plan note: trial or PRO ending soon
  const note = soon ? (
    <div className={"dsh-tile dsh-ac-note" + (info.planIsTrial ? "" : " dsh-is-warn")} role="status">
      <p><b>{info.planIsTrial ? t("acc2.note.trialT", { count: daysLeft as number }) : t("acc2.note.soonT", { count: daysLeft as number })}</b>{t("acc2.note.d")}</p>
      <Link className="dsh-tbtn" to="/upgrade">{info.planIsTrial ? t("nav.upgrade") : t("acc2.note.renew")}</Link>
    </div>
  ) : null

  // 推送时段的说明 / push-window caption
  const a = toMin(notifWinStart), b = toMin(notifWinEnd)
  const winDesc = !notifWinOn ? t("acc2.n.winAllDay") : a === b ? t("acc2.n.winSame") : a > b ? t("acc2.n.winOvernight") : t("acc2.n.winNoBackfill")

  // 一句话说清楚会推哪些信号 / one sentence on which signals will push
  const catNames = notifCats.filter((c) => c !== ALL_SENTINEL)
  const symNames = notifSymbols.filter((s) => s !== ALL_SENTINEL).map(symName)
  // 最后一个用「和」连起来，和样稿一样 / the last item joins with "and", as in the sample
  const list = (xs: string[]) => xs.length > 1 ? xs.slice(0, -1).join(/^(zh|ja)/.test(lang) ? "、" : ", ") + t("acc2.n.and") + xs[xs.length - 1] : xs.join("")
  const rule = !notifCats.length ? t("acc2.n.ruleNoCats") : !notifSymbols.length ? t("acc2.n.ruleNoSyms")
    : catsAll && symsAll ? t("acc2.n.ruleAll")
    : <Trans i18nKey={symsAll ? "acc2.n.ruleCats" : catsAll ? "acc2.n.ruleSyms" : "acc2.n.ruleSome"} values={{ cats: list(catNames), syms: list(symNames) }} components={{ b: <b /> }} />
  const ruleWarn = !notifCats.length || !notifSymbols.length

  return (
    <div className="dsh dsh-ac">
      <header className="dsh-ac-head">
        <h1>{t("acc2.title")}</h1>
        <p>{info.email}</p>
      </header>
      {note}

      <div className="dsh-ac-g">
        {/* 左：身份卡和目录 / left: card and index */}
        <aside className="dsh-ac-l">
          <div>
            <IdCard face={face} flip={canFlip && flip} onFlip={() => setFlip((v) => !v)} />
            {canFlip && (
              <div className="dsh-sgm dsh-ac-seg" role="group" aria-label={t("acc2.card.sideAria")} ref={segLens}>
                <button type="button" aria-pressed={!flip} onClick={() => setFlip(false)}>{t("acc2.card.mine")}</button>
                <button type="button" aria-pressed={flip} onClick={() => setFlip(true)}>{t("acc2.card.others")}</button>
              </div>
            )}
            {isFree && <Link className="dsh-btn dsh-primary dsh-ac-up" to="/upgrade">{t("nav.upgrade")}</Link>}
          </div>
          <nav className="dsh-tile dsh-ac-ix" aria-label={t("acc2.ix.aria")}>
            <Link to="/bind">
              <span>{t("acc2.ix.mt5")}</span>
              <em>{mt5Count > 0 ? t("acc2.ix.mt5N", { count: mt5Count }) : t("acc2.ix.mt5None")}</em>
              {/* 去另一页：样稿用「跳出去」的箭头，不是段内的 > / goes to another page: the sample's out-arrow, not the in-page chevron */}
              <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M9 6H6.5A1.5 1.5 0 0 0 5 7.5v10A1.5 1.5 0 0 0 6.5 19h10a1.5 1.5 0 0 0 1.5-1.5V15M13 5h6v6M19 5l-8.5 8.5" /></svg>
            </Link>
            {SECS.map((s) => (
              <a key={s} href={`#${s}`} aria-current={cur === s ? "true" : undefined} onClick={(e) => { e.preventDefault(); go(s) }}>
                <span>{secTitle[s]}</span>
                <em className={s === "notifications" && notifEnabled && deviceHint ? "dsh-is-warn" : undefined}>{ixVal[s]}</em>
                <Ic n="right" />
              </a>
            ))}
          </nav>
        </aside>

        {/* 右：一段一段的设置 / right: the settings, section by section */}
        <div className="dsh-ac-b">
          {/* 个人资料。昵称不受内测门控（全员必填，填完总得能改）；三个开关只在游戏化开放后出现。
              Profile. The nickname sits outside the beta wall; the switches only appear once gamification is visible. */}
          <section className="dsh-ac-s" id="profile" aria-labelledby="h-profile">
            {head("profile")}
            <div className="dsh-tile dsh-ac-tl">
              <form className="dsh-ac-nk" noValidate onSubmit={(e) => { e.preventDefault(); if (nickDirty && !profileSaving) void handleProfileSave() }}>
                <label htmlFor="profile-nickname">{t("gamification.profile.nickname")}</label>
                <div className={"dsh-ac-i" + (nickDirty ? " dsh-is-ed" : "") + (profileMsg?.kind === "err" ? " dsh-is-bad" : "")}>
                  <input
                    id="profile-nickname"
                    type="text"
                    value={nicknameDraft}
                    onChange={(e) => { setNicknameDraft(e.target.value); setProfileMsg(null) }}
                    onKeyDown={(e) => { if (e.key === "Escape") { setNicknameDraft(info.nickname ?? ""); setProfileMsg(null) } }}
                    placeholder={t("gamification.profile.nickname")}
                    maxLength={20}
                    autoComplete="nickname"
                    spellCheck={false}
                    aria-invalid={profileMsg?.kind === "err" || undefined}
                    aria-describedby="profile-nickname-h"
                  />
                  <span className="dsh-ac-cnt num">{Array.from(nicknameDraft.trim()).length}/20</span>
                  <button type="submit" className="dsh-ac-nkb" tabIndex={nickDirty ? 0 : -1} disabled={profileSaving}>
                    {profileSaving ? <i className="dsh-a2-spin" aria-hidden="true" /> : t("gamification.profile.save")}
                  </button>
                </div>
                <p id="profile-nickname-h" className={profileMsg?.kind === "err" ? "dsh-is-warn" : undefined} aria-live="polite">
                  {profileMsg?.text ?? (gm ? t("acc2.prof.nickD") : t("acc2.prof.nickDBasic"))}
                </p>
              </form>
              {gm && (
                <>
                  {leaderboardOptOutDraft || !info.publicId
                    ? row(t("acc2.prof.pageT"), leaderboardOptOutDraft ? t("acc2.prof.pageOff") : t("acc2.prof.pageD"), undefined, "dsh-is-off")
                    : <Link className="dsh-ac-r" to={`/u/${info.publicId}`}><div className="dsh-ac-t"><b>{t("acc2.prof.pageT")}</b><small>{t("acc2.prof.pageD")}</small></div><Ic n="right" /></Link>}
                  {swRow("profile-leaderboard-opt-out", t("gamification.profile.leaderboardOptOut"), leaderboardOptOutDraft ? t("acc2.prof.outOnD") : t("acc2.prof.outD"), leaderboardOptOutDraft, (v) => void handleProfileToggle("leaderboardOptOut", v))}
                  {swRow("profile-stats-public", t("account.statsPublic"), leaderboardOptOutDraft ? t("acc2.prof.statsOff") : t("acc2.prof.statsD"), statsPublicDraft, (v) => void handleProfileToggle("statsPublic", v), { disabled: leaderboardOptOutDraft })}
                </>
              )}
            </div>
          </section>

          {/* 安全 / security */}
          <section className="dsh-ac-s" id="security" aria-labelledby="h-security">
            {head("security")}
            <div className="dsh-tile dsh-ac-tl">
              {row(t("acc2.sec.mail"), <>{info.email}{info.hasPassword ? "" : t("acc2.sec.viaGoogle")}{info.emailVerified ? t("acc2.sec.verified") : ""}</>)}
              {!info.emailVerified && <div className="dsh-ac-ev"><EmailVerifyInline reason="bind" /></div>}
              {row(t("acc2.sec.pw"), info.hasPassword ? t("acc2.sec.pwD") : t("acc2.sec.pwGoogle"),
                <button type="button" className="dsh-tbtn" onClick={(e) => setDlg({ k: "pw", from: e.currentTarget })}>{info.hasPassword ? t("account.changePassword") : t("acc2.sec.setPw")}</button>)}
              {row(t("account.logoutAll"), t("acc2.sec.allD"),
                <button type="button" className="dsh-tbtn" onClick={(e) => setDlg({ k: "all", from: e.currentTarget })}>{t("acc2.sec.allBtn")}</button>)}
            </div>
          </section>

          {/* 通知 / notifications */}
          <section className="dsh-ac-s" id="notifications" aria-labelledby="h-notifications">
            {head("notifications")}
            <div className="dsh-tile dsh-ac-tl">
              {isFree ? (
                row(t("acc2.n.push"), t("acc2.n.freeD"), <Link className="dsh-tbtn" to="/upgrade">{t("nav.upgrade")}</Link>)
              ) : (
                swRow("account-notif-enable", t("acc2.n.push"), notifLoading ? t("account.notifProcessing") : notifEnabled ? t("acc2.n.onD") : t("acc2.n.offD"), notifEnabled, (v) => void handleNotifToggle(v), { busy: notifLoading })
              )}
              {/* 账号开关关着时也能检查这台设备（旧页面的推送诊断一直都在）/ the push check stays reachable while off, as before */}
              {!notifEnabled && (
                <div className="dsh-ac-r dsh-ac-dv" data-dev="idle">
                  <i className="dsh-lamp dsh-off" aria-hidden="true" />
                  <div className="dsh-ac-t"><b>{t("acc2.n.devIdle")}</b><small>{deviceName()}</small></div>
                  <button type="button" className="dsh-tbtn dsh-ac-line" onClick={(e) => setDlg({ k: "diag", from: e.currentTarget })}>{t("acc2.n.check")}</button>
                </div>
              )}
              {notifEnabled && (
                <div className="dsh-ac-r dsh-ac-dv" data-dev={deviceHint ? "bad" : "ok"}>
                  <i className={"dsh-lamp" + (deviceHint ? " dsh-is-re" : "")} aria-hidden="true" />
                  <div className="dsh-ac-t">
                    <b>{deviceHint ? t("acc2.n.devBad") : t("acc2.n.devOk")}</b>
                    <small>{deviceName()}{deviceHint && <><br />{t(deviceHint.key)}</>}</small>
                  </div>
                  {deviceHint?.action && (
                    <button type="button" className="dsh-tbtn" disabled={notifLoading} onClick={() => void handleEnableHere()}>
                      {t(deviceHint.action === "enable" ? "account.notifEnableHere" : "account.notifRetryHere")}
                    </button>
                  )}
                  <button type="button" className="dsh-tbtn dsh-ac-line" onClick={(e) => setDlg({ k: "diag", from: e.currentTarget })}>{deviceHint ? t("acc2.n.check") : t("acc2.n.test")}</button>
                </div>
              )}
              {notifMsg && <p className={"dsh-ac-msg" + (notifMsg.kind === "ok" ? "" : " dsh-is-warn")} role="status">{notifMsg.text}</p>}
            </div>

            {notifEnabled && (
              <>
                {/* 推送时段：一条 24 小时的轨道，两个把手拖起止，也可以直接填 / push window: a 24h track with two handles */}
                <div className="dsh-tile dsh-ac-day">
                  <header>
                    <h3>{t("acc2.n.whenT")}</h3>
                    <p className="dsh-ac-by num">{notifWinOn && toMin(notifWinStart) !== toMin(notifWinEnd) ? `${notifWinStart} – ${notifWinEnd}` : t("acc2.n.allDay")}</p>
                  </header>
                  <WinTrack on={notifWinOn} start={notifWinStart} end={notifWinEnd}
                    onDrag={(s, e) => { setNotifWinStart(s); setNotifWinEnd(e) }}
                    onCommit={(s, e, prev) => handleWinRange(s, e, prev)} />
                  <div className="dsh-ac-set">
                    {swRow("account-notif-window", t("acc2.n.win"), winDesc, notifWinOn, handleWinToggle)}
                    {notifWinOn && (
                      <div className="dsh-ac-r dsh-ac-tm">
                        <TimeBox id="ac-a" label={t("acc2.n.from")} value={notifWinStart} onSet={(v) => handleWinRange(v, notifWinEnd)} />
                        <TimeBox id="ac-b" label={t("acc2.n.to")} value={notifWinEnd} onSet={(v) => handleWinRange(notifWinStart, v)} />
                        <span className="dsh-ac-tz">{t("acc2.n.tz", { tz: tz.replace(/_/g, " ") })}</span>
                      </div>
                    )}
                  </div>
                </div>

                {/* 哪些信号：策略与品种两边都命中才推 / which signals: strategy AND symbol must both match */}
                <div className="dsh-tile dsh-ac-pk">
                  <h3>{t("acc2.n.which")}</h3>
                  <div className="dsh-ac-ph"><h4>{t("acc2.n.cats")}</h4>{allCats.length > 0 && <span className="num">{catsCount} / {allCats.length}</span>}</div>
                  {allCats.length === 0 ? <p className="dsh-ac-hint">{t("account.notifNoCategories")}</p> : (
                    <div className="dsh-ac-cs" role="group" aria-label={t("account.notifStrategyLabel")}>
                      <button type="button" aria-pressed={catsAll} onClick={() => handleNotifCatToggle(ALL_SENTINEL, !catsAll)}><b>{t("account.notifAll")}</b></button>
                      {allCats.map((cat) => {
                        const on = !catsAll && notifCats.includes(cat)
                        return <button key={cat} type="button" aria-pressed={on} className={catsAll ? "dsh-is-in" : undefined} onClick={() => handleNotifCatToggle(cat, !notifCats.includes(cat))}><b>{cat}</b></button>
                      })}
                    </div>
                  )}
                  <div className="dsh-ac-ph"><h4>{t("acc2.n.syms")}</h4>{allSymbols.length > 0 && <span className="num">{symsCount} / {allSymbols.length}</span>}</div>
                  {allSymbols.length === 0 ? <p className="dsh-ac-hint">{t("account.notifNoSymbols")}</p> : (
                    <div className="dsh-ac-cs dsh-is-sy" role="group" aria-label={t("account.notifSymbolLabel")}>
                      <button type="button" data-v="*" aria-pressed={symsAll} onClick={() => handleNotifSymbolToggle(ALL_SENTINEL, !symsAll)}><b>{t("account.notifAll")}</b></button>
                      {allSymbols.map((sym) => {
                        const on = !symsAll && notifSymbols.includes(sym)
                        return (
                          <button key={sym} type="button" aria-pressed={on} className={symsAll ? "dsh-is-in" : undefined} onClick={() => handleNotifSymbolToggle(sym, !notifSymbols.includes(sym))}>
                            <SymbolLogo symbol={sym} size={30} /><b>{sym}</b>
                          </button>
                        )
                      })}
                    </div>
                  )}
                  <p className={"dsh-ac-ru" + (ruleWarn ? " dsh-is-warn" : "")} aria-live="polite">{rule}</p>
                  <div className="dsh-ac-tl dsh-ac-in-tl">
                    {swRow("notif-own", t("account.notifEvent.strategy_signal"), t("acc2.n.ownD"), notifEvents.includes(EVENT_STRATEGY_SIGNAL), (v) => handleNotifEventToggle(EVENT_STRATEGY_SIGNAL, v))}
                    {swRow("notif-econ", t("account.notifEconLabel"), t("account.notifEvent.econ_alert"), notifEvents.includes(EVENT_ECON_ALERT), (v) => handleNotifEventToggle(EVENT_ECON_ALERT, v))}
                  </div>
                  <p className="dsh-ac-al"><Trans i18nKey="acc2.n.always" components={{ b: <b /> }} /></p>
                </div>
              </>
            )}
          </section>

          {/* 偏好：语言、节日装饰 / preferences */}
          <section className="dsh-ac-s" id="festival" aria-labelledby="h-festival">
            {head("festival")}
            <div className="dsh-tile dsh-ac-tl">
              {row(t("acc2.pref.lang"), t("acc2.pref.langD"), (
                <LangPop lang={lang} label={t("acc2.pref.lang")} onPick={chooseLang} />
              ))}
              {/* 减少动效：本机开关，默认播放；改了重新载入 / reduce motion: per device, plays by default; reloads */}
              {row(<label htmlFor="pref-motion">{t("acc2.pref.motion")}</label>, t("acc2.pref.motionD"), (
                <Switch id="pref-motion" checked={MOTION_CALM} onChange={(v) => setMotionCalm(v)} aria-label={t("acc2.pref.motion")} />
              ))}
              <div className={"dsh-ac-r dsh-ac-ft" + (fest.enabled ? " dsh-is-on" : "")}>
                <span className="dsh-ac-lg"><Logo size={52} /></span>
                <label className="dsh-ac-t" htmlFor="festival-enabled">
                  <b>{t("festival.settings.title")}</b>
                  <small>
                    {festWin
                      ? t(festWin.start <= ymdToday() ? "acc2.pref.festNow" : "acc2.pref.festNext", { name: t(`acc2.fest.${festWin.key}`), a: festWin.start.slice(5).replace("-", "/"), b: festWin.end.slice(5).replace("-", "/") })
                      : t("festival.settings.desc")}
                  </small>
                </label>
                <Switch id="festival-enabled" checked={fest.enabled} onChange={(v) => { fest.setEnabled(v); sayIn("festival", t("acc2.saved")) }} />
              </div>
            </div>
          </section>

          <button type="button" className="dsh-tile dsh-ac-bye" onClick={(e) => setDlg({ k: "bye", from: e.currentTarget })}>{t("acc2.logout")}</button>
        </div>
      </div>

      {/* 改密码 / 设密码 / change or set password */}
      <Dlg open={dlg?.k === "pw"} from={dlg?.from} onClose={closeDlg} busy={pwBusy} label={info.hasPassword ? t("account.changePassword") : t("acc2.sec.setPw")}>
        {pwMsg?.kind === "ok" ? (
          <div className="dsh-ac-dl dsh-is-done">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>
            <h2>{info.hasPassword ? t("acc2.pw.doneT") : t("acc2.pw.gSentT")}</h2>
            <p>{info.hasPassword ? t("acc2.pw.doneD") : <Trans i18nKey="acc2.pw.gSentD" values={{ mail: maskMail(info.email) }} components={{ b: <b /> }} />}</p>
            <button type="button" className="dsh-tbtn" onClick={closeDlg}>{t("acc2.ok")}</button>
          </div>
        ) : info.hasPassword ? (
          <form className="dsh-ac-dl" noValidate onSubmit={(e) => { e.preventDefault(); if (!pwBusy) void handlePassword() }}>
            <h2>{t("account.changePassword")}</h2>
            <PwField id="pw-old" label={t("acc2.pw.old")} value={oldPw} onChange={(v) => { setOldPw(v); setPwMsg(null) }} ac="current-password" />
            <PwField id="pw-new" label={t("acc2.pw.new")} value={newPw} onChange={(v) => { setNewPw(v); setPwMsg(null) }} ac="new-password" bad={pwMsg?.kind === "err"} />
            <PwMeter pw={newPw} />
            {pwMsg?.kind === "err" && <p className="dsh-is-warn" role="alert">{pwMsg.text}</p>}
            <div className="dsh-ac-af"><b>{t("acc2.pw.afterT")}</b><p>{t("acc2.pw.afterD")}</p></div>
            <div className="dsh-ac-bt">
              <button type="button" className="dsh-tbtn" onClick={closeDlg} disabled={pwBusy}>{t("common.cancel")}</button>
              <button type="submit" className="dsh-btn dsh-primary" disabled={pwBusy}>{pwBusy && <i className="dsh-a2-spin" aria-hidden="true" />}{pwBusy ? t("acc2.pw.busy") : t("account.changePassword")}</button>
            </div>
          </form>
        ) : (
          <div className="dsh-ac-dl">
            <h2>{t("acc2.sec.setPw")}</h2>
            <p><Trans i18nKey="acc2.pw.gD" values={{ mail: maskMail(info.email) }} components={{ b: <b /> }} /></p>
            {pwMsg?.kind === "err" && <p className="dsh-is-warn" role="alert">{pwMsg.text}</p>}
            <div className="dsh-ac-bt">
              <button type="button" className="dsh-tbtn" onClick={closeDlg} disabled={pwBusy}>{t("common.cancel")}</button>
              <button type="button" className="dsh-btn dsh-primary" disabled={pwBusy} onClick={() => void handlePassword()}>{pwBusy && <i className="dsh-a2-spin" aria-hidden="true" />}{pwBusy ? t("acc2.pw.gSending") : t("acc2.pw.gSend")}</button>
            </div>
          </div>
        )}
      </Dlg>

      {/* 退出所有设备 / log out everywhere */}
      <Dlg open={dlg?.k === "all"} from={dlg?.from} onClose={closeDlg} busy={logoutAllBusy} label={t("account.logoutAll")}>
        <div className="dsh-ac-dl">
          <h2>{t("acc2.all.t")}</h2>
          <ul>
            <li><b>{t("acc2.all.l1")}</b>{t("acc2.all.l1d")}</li>
            <li><b>{t("acc2.all.l2")}</b>{t("acc2.all.l2d")}</li>
          </ul>
          {info.hasPassword && <p>{t("acc2.all.pwHint")}<button type="button" className="dsh-ac-a" onClick={(e) => { setLogoutAllErr(null); setDlg({ k: "pw", from: e.currentTarget }) }}>{t("acc2.all.pwBtn")}</button></p>}
          {logoutAllErr && <p className="dsh-is-warn" role="alert">{logoutAllErr}</p>}
          <div className="dsh-ac-bt">
            <button type="button" className="dsh-tbtn" onClick={closeDlg} disabled={logoutAllBusy}>{t("common.cancel")}</button>
            <button type="button" className="dsh-tbtn dsh-ac-danger" onClick={() => void handleLogoutAll()} disabled={logoutAllBusy}>{logoutAllBusy && <i className="dsh-a2-spin" aria-hidden="true" />}{t("acc2.sec.allBtn")}</button>
          </div>
        </div>
      </Dlg>

      {/* 退出登录先确认一次（手机上底部这颗容易误点）/ confirm sign-out first (easy to hit by accident on a phone) */}
      <Dlg open={dlg?.k === "bye"} from={dlg?.from} onClose={closeDlg} label={t("acc2.logout")}>
        <div className="dsh-ac-dl">
          <h2>{t("acc2.bye.t")}</h2>
          <p>{t("acc2.bye.d")}</p>
          <div className="dsh-ac-bt">
            <button type="button" className="dsh-tbtn" onClick={closeDlg}>{t("common.cancel")}</button>
            <button type="button" className="dsh-tbtn dsh-ac-danger" onClick={() => { setDlg(null); logout(); navigate("/", { replace: true }) }}>{t("acc2.logout")}</button>
          </div>
        </div>
      </Dlg>

      {/* 检查推送 / push check */}
      <Dlg open={dlg?.k === "diag"} from={dlg?.from} onClose={closeDlg} label={t("account.notifDiagTitle")}>
        <PushCheck onClose={closeDlg} bad={!!deviceHint} dev={deviceName()} />
      </Dlg>
    </div>
  )
}

// ── 页内小部件 / page-local helpers ──

// 「你看到的 / 别人看到的」的透镜：照样稿用 growX 5 / growY 5 / barGrow 3（比全站 .dsh-sgm 的默认小一档）。
// 回调 ref 在提交时就跑，抢在引擎的 autoLens 扫描之前认领。
// The card-side lens with the sample's options (one notch smaller than the site default for .dsh-sgm);
// a callback ref runs at commit, before the engine's coalesced autoLens scan claims it.
function segLens(el: HTMLDivElement | null) {
  const host = el as (HTMLDivElement & { _lqLens?: unknown }) | null
  if (host && !host._lqLens) host._lqLens = LQ.lens(host, { items: "button", growX: 5, growY: 5, barGrow: 3 })
}

// 弹窗里的邮箱打码：li***@example.com / masked email in dialogs, as in the sample
function maskMail(m: string) { const i = m.indexOf("@"); return i > 0 ? m.slice(0, Math.min(2, i)) + "***" + m.slice(i) : m }

function ymdToday() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` }

// 这台设备叫什么：系统 · 浏览器 / this device: OS · browser
function deviceName() {
  const u = navigator.userAgent
  const os = /iPhone/.test(u) ? "iPhone" : /iPad/.test(u) ? "iPad" : /Android/.test(u) ? "Android" : /Mac/.test(u) ? "Mac" : /Windows/.test(u) ? "Windows" : /Linux/.test(u) ? "Linux" : ""
  const br = /Edg\//.test(u) ? "Edge" : /Firefox/.test(u) ? "Firefox" : /Chrome/.test(u) ? "Chrome" : /Safari/.test(u) ? "Safari" : ""
  return [os, br].filter(Boolean).join(" · ")
}

// 时间输入：08:00、8、0800、8.30 都认；读不懂就退回原值 / lenient HH:MM input, reverts when unreadable
function readT(v: string): number | null {
  const m = /^\s*(\d{1,2})\s*[:：.]?\s*(\d{2})?\s*$/.exec(v)
  if (!m) return null
  const h = +m[1], n = +(m[2] || 0)
  return h > 24 || n > 59 || (h === 24 && n) ? null : (h % 24) * 60 + n
}
function TimeBox({ id, label, value, onSet }: { id: string; label: string; value: string; onSet: (v: string) => void }) {
  const [txt, setTxt] = useState(value)
  const [focus, setFocus] = useState(false)
  useEffect(() => { if (!focus) setTxt(value) }, [value, focus])
  const done = () => {
    const m = readT(txt)
    if (m == null) { setTxt(value); return }
    const v = hhmm(m)
    setTxt(v)
    if (v !== value) onSet(v)
  }
  return (
    <>
      <label htmlFor={id}>{label}</label>
      <input id={id} className="num" type="text" inputMode="numeric" maxLength={5} autoComplete="off" value={txt}
        onChange={(e) => setTxt(e.target.value)}
        onFocus={(e) => { setFocus(true); e.currentTarget.select() }}
        onBlur={() => { setFocus(false); done() }}
        onKeyDown={(e) => {
          if (e.key === "Enter") { e.preventDefault(); done() }
          else if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); const v = hhmm((toMin(value) + (e.key === "ArrowUp" ? 15 : -15) + 1440) % 1440); setTxt(v); onSet(v) }
        }} />
    </>
  )
}

// 密码框：右边一颗眼睛切换显示 / password field with a show/hide eye
function PwField({ id, label, value, onChange, ac, bad }: { id: string; label: string; value: string; onChange: (v: string) => void; ac: string; bad?: boolean }) {
  const { t } = useTranslation()
  const [show, setShow] = useState(false)
  return (
    <>
      <label htmlFor={id}>{label}</label>
      <div className={"dsh-ac-i" + (bad ? " dsh-is-bad" : "")}>
        <input id={id} type={show ? "text" : "password"} value={value} onChange={(e) => onChange(e.target.value)} autoComplete={ac} spellCheck={false} />
        <button type="button" className="dsh-ac-eye" aria-label={show ? t("auth.hidePassword") : t("auth.showPassword")} aria-pressed={show} onClick={() => setShow((v) => !v)}>
          <Ic n={show ? "eyeoff" : "eye"} />
        </button>
      </div>
    </>
  )
}

// 密码强度：纯视觉反馈，不是校验——校验仍是 handlePassword 的「至少 8 位」和后端。
// 不足 8 位一律记「弱」，之后按长度 ≥12、字母+数字、含符号各加一档。
// Password strength: visual feedback only, not validation. Under 8 is "weak"; then ≥12 chars,
// letters+digits and a symbol each add a step.
function pwStrength(pw: string): 0 | 1 | 2 | 3 | 4 {
  if (!pw) return 0
  if (pw.length < 8) return 1
  let s = 1
  if (pw.length >= 12) s++
  if (/[A-Za-z]/.test(pw) && /\d/.test(pw)) s++
  if (/[^A-Za-z0-9]/.test(pw)) s++
  return Math.min(4, s) as 1 | 2 | 3 | 4
}
function PwMeter({ pw }: { pw: string }) {
  const { t } = useTranslation()
  const k = pwStrength(pw)
  // 不到 8 位一格不亮，只说还差几位；够了以后说强度，再给一句怎么更强（和样稿一样）
  // Under 8 nothing lights and we say how many are missing; then the strength plus one tip, as in the sample.
  const tip = k >= 4 ? "" : !(/[A-Za-z]/.test(pw) && /\d/.test(pw)) ? t("acc2.pw.tipMix") : !/[^A-Za-z0-9]/.test(pw) ? t("acc2.pw.tipSym") : t("acc2.pw.tipLen")
  const txt = !pw ? t("acc2.pw.min") : pw.length < 8 ? t("acc2.pw.short", { n: 8 - pw.length }) : t(`account.pwStrength.${k}`) + (tip ? (/^(zh|ja)/.test(currentLang()) ? "，" : ", ") + tip : "")
  return (
    <div className="dsh-ac-pw" data-p={pw.length < 8 ? 0 : k} style={{} as CSSProperties}>
      <i /><i /><i /><i /><span>{txt}</span>
    </div>
  )
}
