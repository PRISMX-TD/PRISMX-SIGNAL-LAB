"""推送偏好、公告、站内通知 / push prefs, announcements, in-app notifications"""
from sqlalchemy import Boolean, Column, DateTime, ForeignKey, Index, String, Text, UniqueConstraint

from app.core.database import Base
from .common import _now, _uuid


class NotificationPref(Base):
    """通知偏好（白名单模式），每个用户一条 / Notification prefs (whitelist), one per user."""
    __tablename__ = "notification_prefs"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, unique=True, index=True)
    # 是否启用通知 / whether notifications are enabled at all
    enabled = Column(Boolean, default=False)
    # 用户选择开启的指标类别（JSON array of strings）；空(非 null)表示全关闭 / selected indicator categories
    selected_categories = Column(Text, default="[]")
    # 用户选择开启的品种白名单（JSON array of strings），与 selected_categories
    # 按"与"关系联合过滤：一条新信号必须策略类别与品种都命中才推送。列表内容
    # 可以是 "__ALL__" 哨兵值（不限品种，且自动覆盖后续新增品种）或具体品种代码。
    # Selected symbol whitelist (JSON array), ANDed with selected_categories: a
    # new signal only pushes if BOTH its category and its symbol match. Entries
    # can be the "__ALL__" sentinel (matches any symbol, including ones added
    # later) or specific symbol codes.
    selected_symbols = Column(Text, default="[]")
    # 事件类通知白名单（JSON array）：order_filled / order_rejected /
    # auto_manage / bridge_offline / strategy_signal。与上面的指标类别是两套
    # 独立的白名单——指标类别只管"新信号推送该不该发"，这个字段管"账户/交易
    # 事件该不该推"。
    # 语义约定：NULL = 用户从未配置过（push_dispatch._parse_event_types 按全部
    # 事件开启处理；2026-09-07 起账户 / 交易 / 成就事件在 ALWAYS_ON_EVENTS 里，
    # 派发时不看这份白名单，实际只约束 strategy_signal），"[]" = 用户明确全部取消。因此新行
    # 默认 NULL 而不是 "[]"——产品要求这些提醒对新用户默认开启，同时保留老
    # 用户明确关掉的选择。下面列出的具体事件名只是举例，可能滞后于
    # push_dispatch.EVENT_TYPES 的实际清单。
    # Event-notification whitelist (JSON array): order_filled / order_rejected
    # / auto_manage / bridge_offline / strategy_signal. A separate whitelist
    # from the indicator categories above — those gate "should a new-signal
    # push fire", this gates "should an account/trading-event push fire".
    # Semantics: NULL = never configured (push_dispatch._parse_event_types treats
    # it as all events on; since 2026-09-07 account / trading / achievement events
    # are in ALWAYS_ON_EVENTS and dispatch ignores this list for them, so it only
    # constrains strategy_signal),
    # "[]" = explicitly opted out of everything. New rows therefore default to
    # NULL rather than "[]" — the product wants these alerts on by default
    # while preserving an explicit opt-out. The enumerated event names above
    # are illustrative only and may lag the actual list in
    # push_dispatch.EVENT_TYPES.
    event_types = Column(Text, default=None)
    # 推送时段限制（用户本地时间的 "HH:MM"）。两者都非空才生效；支持跨零点
    # （start > end 视为隔夜时段，如 22:00–07:00）。时区存 IANA 名称（如
    # "Asia/Shanghai"），由前端设备时区上报；缺失/无效时按 UTC 兜底。
    # NULL = 不限制，全天可推。
    # Push time-window (user-local "HH:MM"). Active only when both are set;
    # start > end wraps overnight (e.g. 22:00–07:00). Timezone is an IANA name
    # reported from the device; missing/invalid falls back to UTC. NULL = no
    # restriction, push all day.
    push_window_start = Column(String, nullable=True)
    push_window_end = Column(String, nullable=True)
    push_window_tz = Column(String, nullable=True)


class PushSubscription(Base):
    """Web Push 订阅：每个用户的每个设备一条 / One push subscription per device per user."""
    __tablename__ = "push_subscriptions"
    __table_args__ = (
        UniqueConstraint("user_id", "endpoint", name="uq_user_endpoint"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    endpoint = Column(String, nullable=False)
    keys_p256dh = Column(String, nullable=False)
    keys_auth = Column(String, nullable=False)
    created_at = Column(DateTime, default=_now)


class Announcement(Base):
    """平台公告：管理员在后台撰写、发布，用户在顶栏铃铛面板与 /announcements 页看到。

    正文沿用策略介绍的四种内容块（heading / paragraph / list / image，JSON 数组，
    字段 camelCase 与 schemas.PlatformStrategyBlock 一致），不做富文本：渲染侧零解析、
    无注入面，图片走同一条管理员上传通道。中英各一份标题 / 摘要，英文可空回落中文。
    单独建表而不塞 platform_settings：公告会越攒越多，且要按条记已读。

    Platform announcements, written and published by admins, shown in the top-bar
    bell panel and on /announcements. The body reuses the strategy guide's four
    content-block kinds (JSON, same camelCase shape as schemas.PlatformStrategyBlock)
    rather than rich text: nothing to parse at render time, no injection surface,
    images go through the same admin upload path. Bilingual title/summary with
    English falling back to Chinese. Its own table rather than platform_settings:
    the list grows without bound and read state is tracked per row.
    """
    __tablename__ = "announcements"

    id = Column(String, primary_key=True, default=_uuid)
    title_zh = Column(String, nullable=False, default="")
    title_en = Column(String, nullable=False, default="")
    summary_zh = Column(String, nullable=False, default="")
    summary_en = Column(String, nullable=False, default="")
    blocks = Column(Text, nullable=False, default="[]")  # JSON 数组 / JSON array of blocks
    cover_image_url = Column(String, nullable=False, default="")
    pinned = Column(Boolean, nullable=False, default=False)
    # 弹窗展示：发布后在用户端弹一张整图卡片（大促海报那种），点图进详情页。
    # 只对填了封面图的公告有意义——弹窗主体就是这张图，没有图就没有弹窗，
    # 所以取弹窗的查询里带着 cover_image_url != "" 的条件，管理页也会按这条禁用开关。
    # Popup: after publishing, show the cover image as a full-card modal
    # (promo-poster style) that links to the detail page. Meaningful only with a
    # cover image — the image *is* the popup — so the query that picks one
    # requires a non-empty cover_image_url, and the admin toggle is disabled
    # without one.
    popup = Column(Boolean, nullable=False, default=False)
    published = Column(Boolean, nullable=False, default=False, index=True)
    # 首次发布时间；取消发布再发布不重置，未读判定与排序都用它。
    # Set on first publish and kept across unpublish/republish; ordering and unread use it.
    published_at = Column(DateTime, nullable=True, index=True)
    created_by = Column(String, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=_now)
    updated_at = Column(DateTime, default=_now, onupdate=_now)


class AnnouncementRead(Base):
    """用户 × 公告 的已读标记：打开详情页，或按了「全部已读」，即写入一行。

    source 记的是这行怎么来的，因为这两种「已读」在别处含义不同：真的点进去看过
    （open）才算看过内容，「全部已读」（read_all）只是把角标清掉，人并没有读。
    公告弹窗据此判定——按一下「全部已读」不该顺手把一个还没看过的活动弹窗永久
    关掉。先按了全部已读、后来又点进详情的，get_announcement 会把 source 升级成
    open（已读状态本来就是一行，不能因为已经有行就把「真读了」这件事丢掉）。

    Per-user read marks, written when the detail page is opened or when
    mark-all-read is pressed. `source` records which, because the two mean
    different things elsewhere: only `open` means the content was actually seen,
    while `read_all` merely clears a badge. The announcement popup keys off this
    — pressing "mark all read" shouldn't silently retire a campaign popup nobody
    has looked at. Someone who pressed mark-all-read and later opens the detail
    gets their row upgraded to `open` by get_announcement (read state is one row,
    and "actually read" must not be lost just because a row already exists).
    """
    __tablename__ = "announcement_reads"
    __table_args__ = (UniqueConstraint("user_id", "announcement_id", name="uq_announcement_read"),)

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    announcement_id = Column(String, ForeignKey("announcements.id"), nullable=False, index=True)
    read_at = Column(DateTime, default=_now)
    # open = 打开过详情页；read_all = 只是按了「全部已读」。
    # open = the detail page was opened; read_all = mark-all-read was pressed.
    source = Column(String, nullable=False, default="open")


class AnnouncementPopupSnooze(Base):
    """公告弹窗的「7 天不再提醒」：点了就写一行，到期后自动重新弹。

    单独一张表而不是复用 announcement_reads：已读与免打扰是两件事——用户可以
    在没打开过详情的情况下按掉弹窗（那时它仍然是未读，铃铛里的紫点要留着），
    也可以读过之后再也不想看见弹窗。行到期不清理，下次取弹窗时按时间判定即可。

    Per-user popup snooze ("don't remind me for 7 days"): one row per dismissal,
    re-armed automatically once it expires. Its own table rather than reusing
    announcement_reads, because read and snoozed are different states — a user
    can dismiss the popup without ever opening the detail (it stays unread, and
    the bell keeps its violet dot). Expired rows aren't swept; the popup query
    compares timestamps.
    """
    __tablename__ = "announcement_popup_snoozes"
    __table_args__ = (UniqueConstraint("user_id", "announcement_id", name="uq_announcement_popup_snooze"),)

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    announcement_id = Column(String, ForeignKey("announcements.id"), nullable=False, index=True)
    snooze_until = Column(DateTime, nullable=False)
    created_at = Column(DateTime, default=_now)


class UserNotification(Base):
    """站内通知：发给某一个具体用户的一条消息，与全站公告并排显示在铃铛面板里。

    与公告的分工：公告是一条内容发给所有人（自带详情页、按人记已读），站内通知
    是一件"发生在你身上的事"（工单有人回了），没有正文页，点进去是那件事本身。

    文案不入库：只存 kind（哪类事）+ text（那件事的名字，例如工单标题）+ link，
    标题由前端按 kind 取 i18n 文案。存中英两份标题会让语言切换只对新通知生效，
    存一份则会把发生时的界面语言永久钉在这一行上。

    In-app notification addressed to one user, shown alongside platform-wide
    announcements in the bell panel. Division of labour: an announcement is one
    piece of content for everyone (own detail page, per-user read marks); a
    notification is something that happened to *you* (someone replied to your
    ticket) with no body page — following it takes you to the thing itself.

    Wording is not stored: only kind (what happened), text (what it happened to,
    e.g. the ticket title) and link. The frontend renders the title from kind via
    i18n. Storing both languages would leave a language switch applying only to
    new rows; storing one pins whatever UI language was active at the time.
    """
    __tablename__ = "user_notifications"
    __table_args__ = (Index("ix_user_notifications_user_created", "user_id", "created_at"),)

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    kind = Column(String, nullable=False)  # ticket_reply
    # 来源对象 id（工单 id 等），用于去重/跳转，渲染不依赖它。
    # Source object id (a ticket id, …) for dedupe and navigation; rendering doesn't use it.
    ref_id = Column(String, nullable=True)
    text = Column(String, nullable=False, default="")
    link = Column(String, nullable=False, default="")
    # NULL = 未读。用时间而不是布尔：将来要按"最近读过"排序或做保留期清理都不用再迁移。
    # NULL = unread. A timestamp rather than a boolean so "recently read" ordering
    # or retention sweeps never need another migration.
    read_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=_now, index=True)
