// 顶栏通知铃铛：2026-09-08 重做，2026-09-16 加入「消息」段与一键已读。
// 面板三段：上段是站内通知（发生在你身上的事——工单有人回了；管理员还会收到新工单），
// 中段是最近的公告（账本行，未读点 / 置顶 ｜ 标题与摘要 ｜ 日期，点进详情页），
// 下段仍是信号推送的主开关 + 「完整设置」入口，开关逻辑原样保留。
// 角标：有未读（通知 + 公告）显示紫色数字；没有未读时才退回推送状态点（琥珀 = 需要处理）。
// 样式在 styles/announcements.css（.nb-*）。
// 两份列表在面板打开时重拉，另外各自跟着自己的 WS 计数器走：公告是广播、站内通知
// 是点对点，合用一个计数器会让每条公告都白白触发一次 feed 重拉。
// Top-bar bell, redone 2026-09-08; "messages" section and mark-all-read added
// 2026-09-16. Three sections: in-app notifications (things that happened to you —
// a reply on your ticket; admins also get new tickets), recent announcements as
// ledger rows (unread dot / pinned | title and summary | date) linking to the
// detail page, and the push master switch plus full-settings link, logic
// unchanged. Badge: a violet unread count (feed + announcements) wins; with
// nothing unread the push status dot shows (amber = needs attention). Styled by
// styles/announcements.css (.nb-*). Both lists refetch when the panel opens and
// each follows its own WS counter — announcements broadcast, notifications are
// point-to-point, so one shared counter would refetch the feed for every
// announcement.
import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router-dom"
import { announcementApi, notificationApi } from "../api/client"
import { fmtDayShort } from "../api/utils"
import type { Announcement, NotificationFeedItem } from "../api/types"
import { useLive } from "../store/live"
import { detectPushEnv, deviceNotifHint } from "../utils/pushEnv"
import { useDeviceSubState } from "../utils/pushDeviceState"
import { disableNotifications, enableNotifications, ENABLE_ERROR_KEYS, NotifEnableError } from "../utils/notifications"
import { useBackToClose } from "../utils/useBackToClose"
import { usePopoverEscape } from "../utils/usePopoverEscape"
import { getSharedNotifPrefs, invalidateSharedNotifPrefs, updateSharedNotifPrefs } from "../utils/notifPrefsShared"
import Switch from "./Switch"
import { FestivalEmptyMini, FestivalTopper } from "../festival/FestivalDecor"
import { onRovingKeyDown } from "../utils/rovingTabs"
import ConfirmModal from "./ConfirmModal"
import { ShellIc } from "./dash2/Shell"

type Status = "off" | "on" | "attention"
// 面板分「消息 / 公告」两页，每页可见约 3 条，其余在列表里下滑（.nb-list 限高）。
// Two tabs (messages / announcements); ~3 rows visible, the rest scroll inside .nb-list.
const PANEL_ITEMS = 20
const PANEL_MESSAGES = 20
type Tab = "messages" | "announcements"

// 日期格式化改用 api/utils 的 fmtDayShort（本文件原来自带一份）。
// 差别在于时区：原来那份走 toLocaleDateString(undefined, …)，即**浏览器本地时区**，
// 而全站的约定是固定 UTC+8（见 api/utils 头注：不固定时区，国际用户会把它读成
// 自己的本地时间从而读错实际发生时刻）。欧美时区的管理员看这一列时日期会整天偏移。
// Date formatting now comes from api/utils' fmtDayShort; this file used to carry
// its own copy. The difference is the zone: the old copy used
// toLocaleDateString(undefined, …), i.e. the *browser's* zone, whereas the site
// fixes everything to UTC+8 (see api/utils' header: an unpinned zone reads as the
// viewer's own local time and misstates when things happened). For an admin
// outside UTC+8 this column was off by a whole day.

export default function NotificationBell() {
  const { t, i18n } = useTranslation()
  // 后台内容只存中英两份：非中文界面一律取英文 / zh + en only: non-zh UIs read en
  const isZh = !!i18n.language?.startsWith("zh")
  const { announcementTick, notificationTick } = useLive()
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<Tab>("messages")
  // 弹层不是全屏遮罩，理论上打开时还能点穿到别的导航链接——useBackToClose
  // 内部已经对"打开期间发生了别的真实导航"这种情况做了防护（不会误把那次
  // 导航撤销掉），所以这里可以放心接入，划返回时先收起弹层而不是离开页面。
  // The panel isn't a full-screen overlay, so in principle a nav link could
  // still be clicked while it's open — useBackToClose already guards against
  // "a real navigation happened while open", so swiping back closes the panel
  // first rather than leaving the page.
  useBackToClose(open, () => setOpen(false))
  const [enabled, setEnabled] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  // 与 err 分开：这一条不是失败，是"开了，但这台设备可能收不到后台通知"。
  const [note, setNote] = useState<string | null>(null)
  const [anns, setAnns] = useState<Announcement[] | null>(null)
  const [unread, setUnread] = useState(0)
  // null = 还没拉到过（画骨架），与公告一致。以前初值是 []，「还在加载」「加载失败」都显示成「暂无消息」。
  // null = never fetched (skeleton), like announcements. It used to start as [], so "still
  // loading" and "failed" both read as "no messages".
  const [feed, setFeed] = useState<NotificationFeedItem[] | null>(null)
  const [feedUnread, setFeedUnread] = useState(0)
  // 拉取失败的标记：列表还是 null 时显示「没有加载出来」+ 重试；已有列表时保留旧列表，不打断。
  // Fetch-failed flags: with no list yet show "couldn't load" + retry; with a list, keep it quietly.
  const [feedFailed, setFeedFailed] = useState(false)
  const [annsFailed, setAnnsFailed] = useState(false)
  // 一键已读 / 清空失败回滚时的一行说明。/ One-line note when mark-all-read / clear rolls back.
  const [actionErr, setActionErr] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [readingAll, setReadingAll] = useState(false)
  const [clearing, setClearing] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const btnRef = useRef<HTMLButtonElement | null>(null)

  // 共享读取：挂载时与 Layout / NotifDeviceBanner 的同一请求合并（utils/notifPrefsShared）。
  // Shared read, deduped with Layout's and NotifDeviceBanner's on mount.
  const refresh = () => {
    getSharedNotifPrefs()
      .then((p) => setEnabled(p.enabled))
      .catch(() => {})
      .finally(() => setLoaded(true))
  }
  // 两个列表各自一个自增序号，只接受最新一次的响应。
  //
  // 三个 effect 都会触发拉取（挂载、WS 计数器变化、面板打开），而"收到
  // ANNOUNCEMENT_NEW 的同一刻打开面板"会让同一份数据有两个在途请求——先发后到的
  // 那个会把后发的结果盖掉，角标可能因此少一条。用序号而不是 AbortSignal：铃铛是
  // 常驻组件，这里要挡的是"旧响应盖新响应"，不是"卸载后 setState"，而且中止一个
  // 已经在路上的请求并不会让答案更早到达。
  //
  // One monotonically increasing sequence per list; only the latest response is
  // accepted. All three effects trigger a fetch (mount, WS counter, panel open),
  // and opening the panel at the moment an ANNOUNCEMENT_NEW arrives leaves two
  // in-flight requests for the same data — the earlier one landing last
  // overwrites the later, which can drop one from the badge. A sequence rather
  // than an AbortSignal: the bell is always mounted, so the hazard is a stale
  // response overwriting a fresh one rather than setState-after-unmount, and
  // aborting a request already on the wire doesn't make the answer arrive sooner.
  const annsSeq = useRef(0)
  const feedSeq = useRef(0)

  const loadAnns = () => {
    const seq = ++annsSeq.current
    announcementApi
      .list()
      .then((res) => {
        if (seq !== annsSeq.current) return
        setAnns(res.items)
        setUnread(res.unreadCount)
        setAnnsFailed(false)
      })
      .catch(() => {
        if (seq !== annsSeq.current) return
        // 不再把失败设成 []（那会显示「暂无公告」）：列表保持原样，只记下失败。
        // No longer turned into [] (which read "no announcements"): keep the list, note the failure.
        setAnnsFailed(true)
      })
  }
  const loadFeed = () => {
    const seq = ++feedSeq.current
    notificationApi
      .feed(PANEL_MESSAGES)
      .then((res) => {
        if (seq !== feedSeq.current) return
        setFeed(res.items)
        setFeedUnread(res.unreadCount)
        setFeedFailed(false)
      })
      .catch(() => {
        if (seq !== feedSeq.current) return
        setFeedFailed(true)
      })
  }

  useEffect(() => {
    refresh()
  }, [])
  // 首次挂载与每次新公告广播都重拉：角标必须在不打开面板的情况下也是对的。
  // Fetch on mount and on every new-announcement broadcast: the badge has to be
  // right without the panel ever being opened.
  useEffect(() => {
    loadAnns()
  }, [announcementTick])
  useEffect(() => {
    loadFeed()
  }, [notificationTick])
  useEffect(() => {
    if (open) {
      // 打开时落到有未读的那一页；都没有就停在消息页。
      // Open on whichever tab has unread; messages otherwise.
      setTab(feedUnread === 0 && unread > 0 ? "announcements" : "messages")
      loadAnns()
      loadFeed()
    } else {
      setActionErr(null)
    }
  }, [open])

  // 面板打开时：点击外部关闭 / close on outside click while the panel is open
  // 清空确认框开着时不挂这个监听：确认框 portal 在 body 上，点它会被当成「点了外部」把面板关掉。
  // Not while the clear-confirm dialog is up: it is portalled to body, so tapping it would
  // count as an outside click and close the panel.
  useEffect(() => {
    if (!open || confirmClear) return
    const onClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener("mousedown", onClick)
    return () => document.removeEventListener("mousedown", onClick)
  }, [open, confirmClear])
  // 手机划返回先关确认框，再关面板（openStack 后开的先关，见 useBackToClose）。
  // A back swipe closes the confirm first, then the panel (see useBackToClose's openStack).
  useBackToClose(confirmClear, () => setConfirmClear(false))
  // Esc 收起并把焦点还给铃铛（见 utils/usePopoverEscape）。确认框开着时让开：这个监听在捕获阶段
  // 并拦下事件，不让开的话 Esc 会关掉面板、确认框却留在屏幕上；让开后 Esc 由确认框自己的
  // useDialogA11y 处理，先关确认框，再按一次才关面板。
  // Escape closes and refocuses the bell (see utils/usePopoverEscape). Stands aside while the
  // confirm is up: this listener runs in the capture phase and stops the event, so it would
  // close the panel and leave the confirm on screen; the confirm's own useDialogA11y handles
  // that Escape, and the next one closes the panel.
  usePopoverEscape(open && !confirmClear, () => setOpen(false), btnRef, rootRef)

  const env = detectPushEnv()
  const deviceState = useDeviceSubState()
  // 账号开着时这台设备还差什么（null = 真正就绪）。以前这里只看 PUSH_ENV_HINT_KEYS，
  // 「这台设备没授权过」那一格（ready）落到兜底文案「当前浏览器不支持推送通知」上，订阅失败
  // 则干脆显示绿色「已开启」——见 deviceNotifHint。
  // What this device still lacks while the account toggle is on (null = genuinely ready).
  // The never-granted state used to fall through to "this browser doesn't support push",
  // and a failed subscribe showed a green "on" — see deviceNotifHint.
  const deviceHint = deviceNotifHint(env, deviceState)
  const status: Status = !enabled ? "off" : deviceHint ? "attention" : "on"

  const currentFilters = () =>
    notificationApi.getPrefs().then((prefs) => ({
      selected_categories: prefs.selected_categories,
      selected_symbols: prefs.selected_symbols,
      event_types: prefs.event_types,
    }))

  // 「在本机开启 / 重试」：账号开关本来就开着，只补这台设备的权限与订阅。与 handleToggle(true)
  // 的区别只在失败时——这里不能把开关弹回「关」：服务端仍是开，这台设备拒绝授权不改变别的
  // 设备照常收。enableNotifications 必须是这个点击处理里的第一个调用（iOS 只认手势里同步
  // 发起的权限申请，见它的注释）。
  // "Enable on this device / retry": the account toggle is already on; only this device's
  // permission and subscription are fixed. Unlike handleToggle(true), a failure must not flip
  // the switch off — the server is still on and other devices still receive. The
  // enableNotifications call must come first in the tap (iOS gesture rule, see its notes).
  async function handleEnableHere() {
    const pending = enableNotifications(currentFilters)
    setErr(null)
    setNote(null)
    setBusy(true)
    try {
      await pending
      updateSharedNotifPrefs({ enabled: true })
    } catch (e: unknown) {
      setErr(e instanceof NotifEnableError ? t(ENABLE_ERROR_KEYS[e.reason]) : t("account.notifError"))
    } finally {
      setBusy(false)
    }
  }

  async function handleToggle(on: boolean) {
    setErr(null)
    setNote(null)
    setBusy(true)
    try {
      if (!on) {
        setEnabled(false)
        await disableNotifications()
        updateSharedNotifPrefs({ enabled: false })
      } else {
        // 主开关的落库是整体覆盖，取当前完整偏好再原样带上，避免把用户已选的
        // 策略/品种/事件筛选清空。这一步网络请求必须放在 enableNotifications
        // 内部、权限申请之后才做——放在权限申请之前会在权限调用前插入一次
        // await，iOS Safari 会因此不弹出系统权限框（见 enableNotifications 注释）。
        // The prefs PUT overwrites the whole object — fetch the current full
        // prefs and carry them through so this quick toggle doesn't blank out
        // whatever filters the user already picked. This fetch must happen
        // inside enableNotifications, after the permission request; an await
        // before it keeps iOS Safari from showing the permission sheet at all.
        const r = await enableNotifications(currentFilters)
        setEnabled(true)
        updateSharedNotifPrefs({ enabled: true })
        // 偏好已经落库=账号层面确实开了，开关就该是「开」。这台设备没能建起推送订阅
        // 是另一件事，如实说一句，但不能把开关弹回「关」——弹回去会和服务端状态对不上，
        // 刷新一次又变回「开」；而在拿不到 Google 推送通道的网络里（中国大陆），
        // 通知其实是通的（App 走后台长连接兜底），一句"开启失败"会白白把人劝退。
        if (!r.deviceSubscribed) setNote(t("account.notifDeviceFailed"))
      }
    } catch (e: unknown) {
      setEnabled(!on)
      // 落库成没成不确定：丢掉共享值，下一个读的人重新问后端。
      // Unknown whether the PUT landed: drop the shared value so the next reader asks.
      invalidateSharedNotifPrefs()
      setErr(e instanceof NotifEnableError ? t(ENABLE_ERROR_KEYS[e.reason]) : t("account.notifError"))
    } finally {
      setBusy(false)
    }
  }

  // 一键已读：先乐观地把面板清干净，再落库。失败就把两份列表重拉回来——
  // 让界面短暂说了假话，好过让用户对着一个点了没反应的按钮再点第二次。
  // Mark-all-read: clear the panel optimistically, then persist. On failure both
  // lists are refetched — a UI that briefly lied beats a button that looks dead
  // and gets pressed again.
  async function handleReadAll() {
    if (readingAll) return
    setReadingAll(true)
    setActionErr(null)
    setUnread(0)
    setFeedUnread(0)
    setAnns((prev) => (prev ? prev.map((a) => ({ ...a, read: true })) : prev))
    setFeed((prev) => (prev ? prev.map((n) => ({ ...n, read: true })) : prev))
    try {
      await notificationApi.readAll()
    } catch {
      // 回滚要说一声：不然未读数字悄悄冒回来，用户以为自己没点上。
      // Say so on rollback: otherwise the unread count quietly returns and the user thinks the tap missed.
      setActionErr(t("notifPanel.actionFailed"))
      loadAnns()
      loadFeed()
    } finally {
      setReadingAll(false)
    }
  }

  // 清空消息：站内确认框确认后乐观清掉列表再落库，失败就重拉并说明。只动「消息」段，公告不受影响。
  // Clear messages: confirm in-app, clear optimistically, persist; on failure refetch and say so.
  // Only the feed — announcements are untouched.
  async function handleClearFeed() {
    if (clearing) return
    setClearing(true)
    setActionErr(null)
    setFeed([])
    setFeedUnread(0)
    try {
      await notificationApi.clearFeed()
    } catch {
      setActionErr(t("notifPanel.actionFailed"))
      loadFeed()
    } finally {
      setClearing(false)
    }
  }

  // 点开一条通知即已读。不等接口返回、也不处理失败：用户已经在跳页了，
  // 下次拉 feed 时以服务端为准。
  // Following a notification marks it read. Not awaited and failures are ignored:
  // the user is already navigating away, and the next feed fetch is authoritative.
  const followFeedItem = (item: NotificationFeedItem) => {
    setOpen(false)
    if (item.read) return
    setFeed((prev) => (prev ? prev.map((n) => (n.id === item.id ? { ...n, read: true } : n)) : prev))
    setFeedUnread((n) => Math.max(0, n - 1))
    void notificationApi.markFeedRead(item.id).catch(() => {})
  }

  const pick = (zh: string, en: string) => (isZh ? zh || en : en || zh)
  const shown = (anns ?? []).slice(0, PANEL_ITEMS)
  const totalUnread = unread + feedUnread

  return (
    <div ref={rootRef} className="nb">
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        // 有未读时名字里带上数量：aria-label 会整个替换按钮内容，下面那个数字读屏念不到。
        // Include the count in the name: aria-label replaces the button's content, so the
        // number below is never read on its own.
        aria-label={totalUnread > 0 ? t("notifPanel.bellLabel", { n: totalUnread }) : t("notifPanel.title")}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={`nb-btn gl ${status}${open ? " open" : ""}`}
      >
        {/* 2.0：样稿的铃铛；有未读时一颗紫色小圆点（数量在 aria-label 和面板标题里）。
            2.0: the sample's bell; unread shows a violet dot (the count is in the label and the panel head). */}
        <ShellIc n="bell" />
        {totalUnread > 0 ? (
          <i className="v2-badge-dot" aria-hidden="true" />
        ) : (
          status !== "off" && <i className="nb-dot" aria-hidden="true" />
        )}
        <FestivalTopper kind="mini" />
      </button>

      {open && (
        <div className="nb-panel gl" role="dialog" aria-label={t("notifPanel.title")}>
          <div className="nb-head">
            <h3>{t("notifPanel.title")}</h3>
            {totalUnread > 0 && (
              <>
                <b className="num">{totalUnread}</b>
                <span>{t("notifPanel.unread")}</span>
              </>
            )}
            {totalUnread > 0 && (
              <button type="button" className="nb-readall" onClick={handleReadAll} disabled={readingAll}>
                {t("notifPanel.markAllRead")}
              </button>
            )}
            <button type="button" className="v2-pp-x nb-x" onClick={() => setOpen(false)} aria-label={t("common.close")}>
              <ShellIc n="x" />
            </button>
          </div>
          {actionErr && <p className="nb-act-err" role="alert">{actionErr}</p>}

          {/* 页签行：左边两个页签（tablist），右边是当前页签的动作（清空消息 / 全部公告）。
              动作放在 tablist 外面：ARIA 规定 tablist 只能装 tab（axe 报 aria-required-children），
              按钮或链接混在里面，读屏会把它当成页签组的一部分念。
              Tab row: the two tabs (the tablist) on the left, the current tab's action
              (clear messages / all announcements) on the right. The action sits outside the
              tablist: ARIA lets a tablist own only tabs (axe: aria-required-children), and a
              button or link inside it is read as part of the tab group. */}
          <div className="nb-tabs-row">
            <div className="nb-tabs" role="tablist" onKeyDown={onRovingKeyDown}>
              {(["messages", "announcements"] as const).map((k) => {
                const n = k === "messages" ? feedUnread : unread
                return (
                  <button
                    key={k}
                    type="button"
                    role="tab"
                    aria-selected={tab === k}
                    tabIndex={tab === k ? 0 : -1}
                    className={tab === k ? "on" : ""}
                    onClick={() => setTab(k)}
                  >
                    {t(`notifPanel.${k}`)}
                    {n > 0 && <span className="num">{n > 99 ? "99+" : n}</span>}
                  </button>
                )
              })}
            </div>
            <span className="nb-tabs-act">
              {tab === "messages" ? (
                feed != null && feed.length > 0 && (
                  <button type="button" className="nb-readall" onClick={() => setConfirmClear(true)} disabled={clearing}>
                    {t("notifPanel.clearMessages")}
                  </button>
                )
              ) : (
                <Link to="/announcements" onClick={() => setOpen(false)}>
                  {t("notifPanel.allAnnouncements")} →
                </Link>
              )}
            </span>
          </div>

          {tab === "messages" ? (
            <section role="tabpanel" aria-label={t("notifPanel.messages")}>
              {feed == null ? (
                feedFailed ? (
                  <p className="nb-empty" role="alert">
                    {t("common.loadFailed")}
                    <button type="button" className="nb-readall" onClick={loadFeed}>{t("common.retry")}</button>
                  </p>
                ) : (
                  <div className="nb-skel" aria-hidden="true">
                    <span className="skeleton" style={{ display: "block", width: "60%", height: 12 }} />
                    <span className="skeleton" style={{ display: "block", width: "85%", height: 10 }} />
                  </div>
                )
              ) : feed.length === 0 ? (
                <p className="nb-empty">
                  <FestivalEmptyMini />
                  {t("notifPanel.noMessages")}
                </p>
              ) : (
                <div className="nb-list">
                  {feed.map((n) => (
                    <Link
                      key={n.id}
                      to={n.link || "/support"}
                      onClick={() => followFeedItem(n)}
                      className={`nb-ann${n.read ? "" : " unread"}`}
                    >
                      <i className="nb-ann-dot" aria-hidden="true" />
                      <span className="nb-ann-main">
                        <span className="nb-ann-title">
                          {!n.read && <span className="sr-only">{t("notifPanel.unread")}</span>}
                          <b>{t(`notifFeed.${n.kind}`)}</b>
                        </span>
                        {n.text && <span className="nb-ann-sum">{n.text}</span>}
                      </span>
                      <time className="num" dateTime={n.createdAt}>{fmtDayShort(n.createdAt)}</time>
                    </Link>
                  ))}
                </div>
              )}
            </section>
          ) : (
            <section role="tabpanel" aria-label={t("notifPanel.announcements")}>
              {anns == null ? (
                annsFailed ? (
                  <p className="nb-empty" role="alert">
                    {t("common.loadFailed")}
                    <button type="button" className="nb-readall" onClick={loadAnns}>{t("common.retry")}</button>
                  </p>
                ) : (
                  <div className="nb-skel" aria-hidden="true">
                    <span className="skeleton" style={{ display: "block", width: "60%", height: 12 }} />
                    <span className="skeleton" style={{ display: "block", width: "85%", height: 10 }} />
                  </div>
                )
              ) : shown.length === 0 ? (
                <p className="nb-empty">
                  <FestivalEmptyMini />
                  {t("notifPanel.noAnnouncements")}
                </p>
              ) : (
                <div className="nb-list">
                  {shown.map((a) => (
                    <Link
                      key={a.id}
                      to={`/announcements/${a.id}`}
                      onClick={() => setOpen(false)}
                      className={`nb-ann${a.read ? "" : " unread"}`}
                    >
                      <i className="nb-ann-dot" aria-hidden="true" />
                      <span className="nb-ann-main">
                        <span className="nb-ann-title">
                          {!a.read && <span className="sr-only">{t("notifPanel.unread")}</span>}
                          {a.pinned && <span className="ann-pin">{t("announcements.pinned")}</span>}
                          <b>{pick(a.titleZh, a.titleEn)}</b>
                        </span>
                        {(a.summaryZh || a.summaryEn) && <span className="nb-ann-sum">{pick(a.summaryZh, a.summaryEn)}</span>}
                      </span>
                      <time className="num" dateTime={a.publishedAt ?? undefined}>{fmtDayShort(a.publishedAt)}</time>
                    </Link>
                  ))}
                </div>
              )}
            </section>
          )}

          <section className="nb-push" aria-label={t("notifPanel.push")}>
            <div className="nb-push-row">
              <Switch
                id="notif-bell-enable"
                checked={enabled}
                disabled={!loaded}
                busy={busy}
                onChange={(next) => handleToggle(next)}
              />
              <label htmlFor="notif-bell-enable">{t("account.notifEnable")}</label>
              <Link to="/account#notifications" onClick={() => setOpen(false)}>
                {t("notifPanel.fullSettings")} →
              </Link>
            </div>
            {status === "attention" && deviceHint && (
              <p className="warn">
                {t(deviceHint.key)}
                {deviceHint.action && (
                  <button type="button" className="notif-fix-btn" disabled={busy} onClick={() => void handleEnableHere()}>
                    {t(deviceHint.action === "enable" ? "account.notifEnableHere" : "account.notifRetryHere")}
                  </button>
                )}
              </p>
            )}
            {err && <p className="err">{err}</p>}
            {note && !deviceHint && <p className="warn">{note}</p>}
          </section>
        </div>
      )}
      {confirmClear && (
        <ConfirmModal
          title={t("notifPanel.clearTitle")}
          message={t("notifPanel.clearConfirm")}
          confirmLabel={t("notifPanel.clearMessages")}
          danger
          onCancel={() => setConfirmClear(false)}
          onConfirm={() => {
            setConfirmClear(false)
            void handleClearFeed()
          }}
        />
      )}
    </div>
  )
}
