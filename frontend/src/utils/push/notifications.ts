// 通知偏好共享逻辑：账户页的完整设置面板与顶栏铃铛弹层都要做"开/关总开关"
// 这同一件事（权限申请、Service Worker 订阅、prefs 落库三步网络编排），抽成
// 一处避免两地维护、行为跑偏。
// Shared notification-prefs logic: both the account page's full settings panel
// and the top-bar bell popover need to do the same "flip the master switch"
// dance (permission request, Service Worker subscription, prefs save). Pulled
// out here so the two don't drift.
import { notificationApi, pushApi } from "../../api/client"
import { ensurePushSubscription, forgetReportedSubscription, unsubscribePush, getSWReg, pushSupported } from "./push"
import { setDeviceSubState } from "./pushDeviceState"

// 白名单哨兵值：不限（命中任意取值，含以后才出现的品种）。与后端
// push_dispatch.py 的 ALL_SENTINEL 保持一致。
// Whitelist sentinel: unrestricted (matches anything, including symbols that
// don't exist yet). Kept in sync with the backend's ALL_SENTINEL.
export const ALL_SENTINEL = "__ALL__"

// 账户/交易层面的五个事件，渲染在「交易与账户提醒」分组；strategy_signal
// 虽同属事件白名单（单用户推送路径），但在 UI 上归到「按策略」分组——它对
// 用户而言就是"我自己策略的信号"，跟平台策略类别站在一起更好找。
// The five account/trading-layer events, rendered under the "trading & account
// alerts" group; strategy_signal shares the event-whitelist data model (the
// single-user push path) but lives in the "by strategy" group in the UI — to
// the user it reads as "signals from my own strategies", which belongs next to
// the platform strategy categories.
// 两个分组常量收回成模块私有：全仓只有下面第 40 行的 EVENT_TYPES 在用它们。
// 账户页那两组逐项开关已于 2026-09-07 撤掉（见 AccountPage 的相应注释），
// export 从那时起就没有消费者了。不删掉常量本身——EVENT_TYPES 的分组语义与
// 上面那两段说明还在，把它们摊平进一个数组等于把这段解释一起丢了。
// Both grouping constants are now module-private: the only user left in the repo
// is EVENT_TYPES on line 40. The per-event toggles on the account page were
// removed on 2026-09-07 (see its comment) and the exports have had no consumer
// since. The constants themselves stay — EVENT_TYPES' grouping semantics and the
// two explanations above are the point; flattening them into one array would
// throw that explanation away with them.
const ACCOUNT_EVENT_TYPES = ["order_filled", "order_rejected", "auto_manage", "bridge_offline", "account_revoked"] as const
export const EVENT_STRATEGY_SIGNAL = "strategy_signal"
// 游戏化事件（目前只有 badge_awarded），渲染在独立的「成就提醒」分组——语义
// 上不是交易/账户提醒，且只在 gamificationVisible 时才展示（见 AccountPage）。
// 2026-09-07 起与账户事件同一待遇：总开关开了就推，设置页不再单列开关
// （见 push_dispatch.ALWAYS_ON_EVENTS）。列表保留给类型与默认全选用。
// Since 2026-09-07 treated like the account events: on whenever notifications
// are on, no per-event toggle on the settings page (push_dispatch.ALWAYS_ON_EVENTS).
// Gamification events (currently just badge_awarded), rendered in their own
// "achievement alerts" group — not a trading/account alert semantically, and
// only shown when gamificationVisible (see AccountPage). A NULL backend pref
// excludes it by default (opt-in, see push_dispatch.EVENT_BADGE_AWARDED), so
// it must not join ACCOUNT_EVENT_TYPES and inherit that group's default-on story.
const GAMIFICATION_EVENT_TYPES = ["badge_awarded"] as const
// 财经日历红色数据提醒（2026-11-23，rev 54）：公布前 30 分钟推一条，默认开，可在设置里关。
// Red economic-release alert (rev 54): one push 30 minutes ahead; on by default, can be switched off.
export const EVENT_ECON_ALERT = "econ_alert"
export const EVENT_TYPES = [
  ...ACCOUNT_EVENT_TYPES,
  EVENT_STRATEGY_SIGNAL,
  ...GAMIFICATION_EVENT_TYPES,
  EVENT_ECON_ALERT,
] as const

export type NotifPrefs = {
  enabled: boolean
  selected_categories: string[]
  selected_symbols: string[]
  event_types: string[]
}

export type EnableFailureReason = "unsupported" | "permission-denied" | "blocked"

export class NotifEnableError extends Error {
  reason: EnableFailureReason
  constructor(reason: EnableFailureReason) {
    super(reason)
    this.reason = reason
  }
}

// 开启失败原因 → i18n key，供任何展示这个错误的地方复用（账户页面板、铃铛弹层）。
// Enable-failure reason → i18n key, reused wherever this error is surfaced
// (the account page panel, the bell popover).
export const ENABLE_ERROR_KEYS: Record<EnableFailureReason, string> = {
  unsupported: "account.notifUnsupported",
  "permission-denied": "account.notifPermissionDenied",
  blocked: "account.notifBlocked",
}

/** 关闭通知：落库 + 清理本设备订阅 / turn off: save prefs + clean up this device's subscription */
export async function disableNotifications(): Promise<void> {
  await Promise.all([
    notificationApi.putPrefs(false, [], [], []),
    (async () => {
      const reg = await getSWReg()
      const currentSub = await reg?.pushManager?.getSubscription()
      forgetReportedSubscription()
      setDeviceSubState("unknown")
      if (currentSub) {
        const json = currentSub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } }
        await pushApi.unsubscribe(json.endpoint!, json.keys!)
        await unsubscribePush()
      }
    })(),
  ])
}

/**
 * 开启通知：申请浏览器权限 → 白名单为空则补全默认值 → 落库 + 订阅本设备。
 * 返回实际落库的三项白名单，供调用方同步本地 UI 状态。
 *
 * `getCurrent` 取当前白名单，且必须在权限申请*之后*才调用——iOS Safari 只在
 * "用户手势触发后同步调用 requestPermission()、中间不能有异步间隙"时才会弹出
 * 系统权限框；哪怕只插一次网络请求（如取当前 prefs），这次调用就会被吞掉，
 * 权限永远停在 default，用户点了开关却什么都不会发生。Android/Chrome 对此
 * 宽容得多，本地测试很容易看不出问题。
 *
 * Turn on: request browser permission → fill empty whitelists with defaults →
 * save prefs + subscribe this device. Returns the three whitelists actually
 * saved, so the caller can sync its local UI state.
 *
 * `getCurrent` fetches the current whitelists and must only be called *after*
 * the permission request — iOS Safari only shows the system permission sheet
 * when requestPermission() is called synchronously off a user gesture, with no
 * async gap in between. Even one network round-trip (e.g. fetching current
 * prefs) first is enough to swallow the call: permission stays stuck at
 * default and the user's tap silently does nothing. Android/Chrome is far
 * more forgiving here, so this is easy to miss testing on desktop/Android.
 */
export async function enableNotifications(
  getCurrent: () => Promise<Pick<NotifPrefs, "selected_categories" | "selected_symbols" | "event_types">>,
): Promise<{ cats: string[]; syms: string[]; events: string[]; deviceSubscribed: boolean }> {
  if (!pushSupported()) throw new NotifEnableError("unsupported")
  if (Notification.permission === "default") {
    const granted = await Notification.requestPermission()
    if (granted !== "granted") throw new NotifEnableError("permission-denied")
  } else if (Notification.permission === "denied") {
    throw new NotifEnableError("blocked")
  }

  const current = await getCurrent()

  // 白名单为空时默认全选：策略/品种/事件都是白名单语义（空 = 什么都不推），
  // 用户只翻总开关、没逐个勾选时会"已开启却一条都收不到"。品种维度用哨兵值
  // 而非展开当前品种列表，这样以后 EA 新增品种也自动覆盖，不会过时。
  // `?? []` 兜底：selected_symbols 是本次新增字段，若调用方的数据源来自尚未
  // 部署新版本的后端，响应里根本没有这个键，undefined.length 会直接抛错，
  // 把"开启通知"整个搞崩——新老版本混跑（滚动发布、CDN 缓存）时必然会遇到。
  // Default to select-all when whitelists are empty: category/symbol/event are
  // all whitelist-semantics (empty = push nothing), so a user who only flips
  // the master toggle would see "enabled yet receives nothing". The symbol
  // dimension uses the sentinel rather than expanding the current symbol
  // list, so a symbol the EA adds later stays covered automatically.
  // `?? []` guards against selected_symbols being absent entirely: it's a
  // newly added field, so a caller backed by a not-yet-redeployed backend
  // gets a response without that key at all, and undefined.length would
  // crash the whole enable flow — bound to happen during a rolling deploy or
  // CDN cache lag where old and new code run side by side.
  const cats = current.selected_categories?.length > 0 ? current.selected_categories : [ALL_SENTINEL]
  const syms = current.selected_symbols?.length > 0 ? current.selected_symbols : [ALL_SENTINEL]
  // 事件白名单默认全选（含 badge_awarded）：2026-09-07 起账户 / 交易 / 成就事件在
  // 后端不看白名单、总开关开了就推（push_dispatch.ALWAYS_ON_EVENTS），这份列表
  // 实际只管 strategy_signal；写全集是为了跟后端 NULL 默认口径一致。
  // Select-all default (badge_awarded included): since 2026-09-07 the backend
  // pushes account/trading/badge events whenever notifications are on
  // (push_dispatch.ALWAYS_ON_EVENTS); this list effectively only governs
  // strategy_signal, and the full set mirrors the backend's NULL default.
  const events = current.event_types?.length > 0 ? current.event_types : [...EVENT_TYPES]

  // 落库与"给这台设备建订阅"是两件事，成败必须分开报。
  //
  // 此前两者一起 await：订阅失败（拿不到推送通道）会让整个开启流程抛错，调用方把开关
  // 弹回「关」并显示一句红色的失败 —— 而偏好其实**已经落库成功**，服务端记的是「开」。
  // 于是开关显示「关」、刷新一次又变回「开」，用户看到的是一个自相矛盾的界面；
  // 更糟的是在拿不到 Google 推送通道的网络里（中国大陆），这条路上通知**其实是通的**
  // （App 会走后台长连接兜底），却被一句"开启失败"劝退。
  //
  // 现在：落库失败照旧抛（那才是真的没开成），订阅失败只报一个标志位，由调用方决定
  // 怎么说。**不吞掉、不假装成功**——调用方拿到 deviceSubscribed=false 必须如实告诉用户
  // 这台设备可能收不到后台通知。
  //
  // 建订阅 / 上报统一走 ensurePushSubscription（与 Layout 的自愈同一处），死订阅识别因此
  // 在这条路上也生效。VAPID 公钥仍与落库并行预取；已有订阅时用不上，先挂一个空 catch，
  // 免得它的失败成为未处理的拒绝。
  // Subscribing / reporting goes through ensurePushSubscription (the same code as Layout's
  // self-heal), so the stale check applies here too. The VAPID key is still prefetched in
  // parallel with the save; with an existing subscription it goes unused, hence the noop catch.
  const vapidPromise = pushApi.getVapidKey()
  vapidPromise.catch(() => {})
  let deviceSubscribed = true
  const subscribeThisDevice = async () => {
    try {
      deviceSubscribed = await ensurePushSubscription(
        async () => (await vapidPromise).publicKey,
        (endpoint, keys, previouslyReported) => pushApi.subscribe(endpoint, keys, previouslyReported),
      )
      if (!deviceSubscribed) setDeviceSubState("failed")
    } catch {
      // 失败原因 ensurePushSubscription 已逐环记进诊断 / each step already recorded its failure
      deviceSubscribed = false
    }
  }
  await Promise.all([
    notificationApi.putPrefs(true, cats, events, syms),
    subscribeThisDevice(),
  ])

  return { cats, syms, events, deviceSubscribed }
}
