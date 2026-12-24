"""平台设置、付款、日志、访问统计 / platform settings, payments, logs, visits"""
from sqlalchemy import (
    Column, Date, DateTime, Float, ForeignKey, Index, Integer, String, Text, UniqueConstraint,
)

from app.core.database import Base
from .common import _now, _uuid


class PlatformSetting(Base):
    """平台级设置（键值对，值为 JSON 字符串）。

    存放"管理员想在后台改、不想改代码"的运营配置——当前是合作券商锁
    （broker_lock_enabled / broker_patterns / broker_display_name /
    broker_referral_url），未来的同类配置也放这里。读取走
    services/settings_store.py 的进程内缓存，未写入的键回落到代码里的默认值。

    Platform-wide settings (key-value, JSON-encoded values). Holds operational
    config admins want to change from the panel without a deploy — currently
    the partner-broker lock; future knobs of the same kind belong here too.
    Reads go through the in-process cache in services/settings_store.py, and
    missing keys fall back to code defaults.
    """
    __tablename__ = "platform_settings"

    id = Column(String, primary_key=True, default=_uuid)
    key = Column(String, unique=True, nullable=False, index=True)
    value = Column(Text, nullable=False)  # JSON 编码 / JSON-encoded
    updated_at = Column(DateTime, default=_now, onupdate=_now)


class Payment(Base):
    """NOWPayments 支付记录 / NOWPayments payment record.

    每笔用户发起的支付（购买 PRO 套餐），记录对应 NOWPayments 支付 ID、
    应付款项、到账地址、状态等。支付完成时自动将用户升级为 PRO。
    """

    __tablename__ = "payments"
    __table_args__ = (
        UniqueConstraint("nowpayments_payment_id", name="uq_np_payment_id"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    nowpayments_payment_id = Column(String, nullable=False, unique=True, index=True)
    plan = Column(String, nullable=False)  # pro_monthly / pro_yearly
    amount_usd = Column(Float, nullable=False)
    pay_currency = Column(String, nullable=False)  # btc / eth / usdttrc20 ...
    pay_amount = Column(Float, nullable=True)
    pay_address = Column(String, nullable=True)
    status = Column(String, default="NEW")  # NEW / PENDING / PROCESSING / FINISHED / EXPIRED / FAILED
    # NOWPayments 报告的实际到账金额（同 pay_currency 计价）：低于 pay_amount
    # 说明用户少转了（常见于没算准链上手续费）。同步时持续更新，不止终态才写，
    # 让用户在支付窗口还开着的时候就能看到"已收到部分金额"，而不是只有一句
    # "已过期"却不知道钱去哪儿了。
    # Actual amount received, as reported by NOWPayments (same currency as
    # pay_currency): less than pay_amount means the user under-sent (commonly
    # from misjudging the network fee). Updated on every sync, not just at a
    # terminal state, so the user can see "partial amount received" while the
    # payment window is still open, instead of just an "expired" message with
    # no idea where the funds went.
    actually_paid = Column(Float, nullable=True)
    created_at = Column(DateTime, default=_now)
    finished_at = Column(DateTime, nullable=True)
    # rev 49：入账那一刻用户新的 plan_expires_at（UTC）。付款是叠在「现有到期」之后加的，
    # 而现有到期可能来自代理 / 管理员 / 客服给的时长，事后只看 finished_at + 套餐天数
    # 推不出这笔钱真正买到哪天——当场记下来最准。NULL = rev 49 之前的老行，或入账时
    # 什么都没加（不限期 PRO 走 pass 分支）；读的一侧见 services/paid_entitlement。
    # rev 49: the user's new plan_expires_at (UTC) at the moment this payment was
    # credited. Crediting stacks after the current expiry, which may come from
    # agent/admin/support grants, so finished_at + plan days can't reconstruct
    # what the money bought — record it on the spot. NULL means a pre-rev-49 row
    # or a credit that added nothing (permanent PRO); see services/paid_entitlement.
    credited_until = Column(DateTime, nullable=True)


class AdminAuditLog(Base):
    """管理员操作审计日志：谁在什么时候把哪个用户的哪个字段改成了什么。

    只记录用户等级/权限这类变更，不记录一般业务操作。团队不止一人管理时，这是
    唯一能查清"谁改的、改成了什么"的依据。

    2026-09-19 起写入方不止管理后台：邀请链接的**代理**也能调整自己名下客户的
    会员（见 routers/invite.agent_set_plan），那些行的 admin_user_id 记的是代理
    本人、field 带 `agent:{链接码}:` 前缀——查"这个等级是谁改的"时按前缀就能分开
    两种来源。

    Admin action audit log: who changed which field on which user, and when.
    Only covers admin-initiated role/plan changes, not general business
    actions. Once more than one person has admin access, this is the sole
    record of who changed what.
    """
    __tablename__ = "admin_audit_logs"

    id = Column(String, primary_key=True, default=_uuid)
    admin_user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    target_user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    field = Column(String, nullable=False)  # role / plan / plan_expires_at / plan_note
    old_value = Column(String, nullable=True)
    new_value = Column(String, nullable=True)
    created_at = Column(DateTime, default=_now)
    # 同一次操作的编号（rev 38）：services/audit.log_change 在同一个会话里写的多行共用一个，
    # 操作日志据此把「一次改了会员 + 到期 + 备注」或「批量改 30 个人」合成一行。直接
    # `AdminAuditLog(...)` 的系统行（自动降级、试用、付款）留 NULL；rev 38 之前的旧行也是
    # NULL，读取端按「同操作人 + 同字段族 + 2 秒内」兜底合并。不回填、不建索引。
    # One id per operation (rev 38): every row services/audit.log_change writes within
    # one session shares it, so the activity log can fold "plan + expiry + note" or a
    # 30-user bulk edit into one line. System rows written as a direct
    # `AdminAuditLog(...)` (auto-expire, trials, payments) stay NULL, as do pre-rev-38
    # rows, which the reader groups by actor + field family + 2 seconds instead.
    # Not backfilled, not indexed.
    op_id = Column(String, nullable=True)


class ActivityEvent(Base):
    """操作日志里「别处没有记录」的那部分事件：绑定 / 解绑 MT5、授权失效、登录、密码、
    邮箱验证、昵称、手机号、API Token、一键平仓、结果更正、自动仓管设置（kind 清单与每种
    的 data 键见 services/activity_log.py）。交易指令、平仓成交、管理员改动各有自己的表，
    管理后台的「操作日志」页读的时候把这几张表按时间合并，不往这里重复写。

    刻意**不加外键**、String 不限长：这张表只追加、只给人看，任何一列都不该有机会让
    业务提交失败——它的行搭在业务原有的那次提交里（db.add 在 commit 之前），带 dedupe_key
    的写入一律 `INSERT … ON CONFLICT (dedupe_key) DO NOTHING`。user_id 不带外键也让日志在
    用户行将来被删时仍然留得住。保留 ACTIVITY_RETENTION_DAYS 天（K 线每日清扫里顺带分批删）。

    The part of the activity log nothing else records: MT5 bind / unbind, revoked
    bindings, logins, passwords, email verification, nickname, phone, API-token
    resets, close-all, result corrections and auto-manage settings (kinds and each
    one's data keys: services/activity_log.py). Orders, closing deals and admin
    edits have their own tables; the admin "activity log" page merges those by time
    at read time rather than duplicating them here.

    Deliberately no foreign keys and unbounded strings: the table is append-only and
    human-facing, and no column should ever be able to fail a business commit —
    rows ride the business's own commit (db.add before it), and writes carrying a
    dedupe_key are always `INSERT … ON CONFLICT (dedupe_key) DO NOTHING`. No FK on
    user_id also keeps the history if a user row is ever deleted. Kept for
    ACTIVITY_RETENTION_DAYS days (batched delete in the daily candle sweep).
    """
    __tablename__ = "activity_events"
    __table_args__ = (
        # 全站按时间倒序的游标翻页 / global newest-first keyset paging
        Index("idx_activity_events_created", "created_at", "id"),
        # 按用户筛选 / per-user filter
        Index("idx_activity_events_user", "user_id", "created_at"),
        # 有并发抢跑的路径（桥接两条轮询、撤销、一键平仓）靠它只记一次；NULL 不参与唯一性。
        # Racy writers (two bridge loops, revoke, close-all) record once through this;
        # NULLs don't take part in uniqueness.
        Index("uq_activity_events_dedupe", "dedupe_key", unique=True),
    )

    id = Column(String, primary_key=True, default=_uuid)
    # UTC（不带时区）/ naive UTC
    created_at = Column(DateTime, nullable=False, default=_now)
    kind = Column(String, nullable=False)
    # 'user' / 'system' / 'admin'
    actor_type = Column(String, nullable=False)
    actor_id = Column(String, nullable=True)
    user_id = Column(String, nullable=True)
    mt5_login = Column(String, nullable=True)
    # 一键平仓批次号、mt5_accounts.id、订单 id 等 / close-all batch, account id, order id…
    ref_id = Column(String, nullable=True)
    # 紧凑 JSON（ensure_ascii=False），不超过 1000 字 / compact JSON, at most 1000 chars
    data = Column(Text, nullable=True)
    dedupe_key = Column(String, nullable=True)


class PageViewStat(Base):
    """页面访问统计：按「页面 × 小时」预聚合，本表**不记录是哪个用户**。

    刻意不存 user_id：后台只需要回答"哪些页面最常被打开、平均看多久"，
    这不需要个人身份。存了 user_id 就变成可下钻到个人的行为轨迹，性质从
    产品度量变成用户监控，也让表随「用户数 × 页面数」膨胀。按小时分桶后
    表体积只随「页面数 × 小时」增长（12 个静态路由，一天最多 288 行），
    多久都不用清理。

    访问**人数**不在本表，见 PageVisitorDay——那张表只为去重而存在，
    同样不保留任何时刻与时长信息。次数与人数分两张表而不是合并成一张，
    正是为了让本表保持"无身份"这个性质：合并后每行都会带上 user_id，
    连"某人某小时看了某页多久"都能读出来。

    time_bucket 是截断到整小时的 UTC 时间。累加而非插明细：同一小时同一页
    的第 N 次访问只更新这一行，因此写放大恒定，不会因为用户多就把库写爆。

    total_seconds 存的是停留秒数总和，平均值由 total_seconds / views 在查询
    时算出——存总和而不是存平均，才能在跨桶合并时正确加权（先平均再平均是
    错的）。

    Page-view stats, pre-aggregated per (path, hour), with NO user identity.
    Deliberately no user_id: the admin view only needs "which pages get opened
    most, and how long people stay", which requires no personal identity.
    Storing user_id would turn this into per-person behavioural tracking rather
    than a product metric, and would grow the table by users × pages. Bucketed
    hourly, size grows only with pages × hours (12 static routes, at most 288
    rows/day), so it never needs pruning.

    time_bucket is a UTC timestamp truncated to the hour. Rows accumulate
    instead of storing raw events: the Nth visit to the same page in the same
    hour just updates this row, so write amplification stays constant no matter
    how many users there are.

    total_seconds holds the SUM of dwell seconds; the average is derived as
    total_seconds / views at query time — storing the sum rather than the
    average is what makes merging buckets correctly weighted (averaging
    averages is wrong).
    """
    __tablename__ = "page_view_stats"
    __table_args__ = (
        # 累加的前提：(path, time_bucket) 唯一，靠它做 upsert 定位
        # Accumulation relies on (path, time_bucket) being unique for upserts
        UniqueConstraint("path", "time_bucket", name="uq_page_view_path_bucket"),
        # 后台查的是"最近 N 天"，按时间桶范围扫
        # The admin view queries a recent window, scanned by bucket range
        Index("idx_page_view_bucket", "time_bucket"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    path = Column(String, nullable=False)  # 前端路由 pathname，如 /dashboard
    time_bucket = Column(DateTime, nullable=False)  # 截断到整小时的 UTC 时间
    views = Column(Integer, default=0, nullable=False)
    total_seconds = Column(Float, default=0.0, nullable=False)


class PageVisitorDay(Base):
    """页面日活去重标记：「某用户某天访问过某页」，一天一页一人**只有一行**。

    存在的唯一目的是让 COUNT(DISTINCT) 能算出访问人数——这是 PageViewStat
    的纯计数模型无法回答的问题（10 次访问是 1 个人还是 10 个人，聚合完就
    永远分不出来了）。

    **刻意只存到"天"这个粒度，且不存任何时长或时刻**。这是隐私与功能之间
    的取舍点：知道"周二有 8 个人看过图表页"是产品数据，知道"张三周二下午
    3 点看了图表页 12 分钟"是行为监控。省掉小时与时长后，本表能回答前者、
    无法回答后者，而这正是后台需要的全部。

    与 PageViewStat 的分工：本表只管人数，次数与停留时长仍走那张无身份的
    表。所以任何"每人平均停留多久"之类的下钻都做不到，是设计使然。

    体积：随「活跃用户数 × 其访问过的页面数 × 天数」增长，不像纯聚合表那样
    有硬上界，因此配了 RETENTION_DAYS 定期清理（见 services/page_stats.py）。

    Per-day unique-visitor markers: "user U opened page P on day D", exactly one
    row per (page, day, user).

    Its only purpose is to make COUNT(DISTINCT) possible for visitor counts — a
    question PageViewStat's pure counters cannot answer (once aggregated, 10
    views are indistinguishable between 1 person and 10).

    Deliberately stored only at DAY granularity, with no dwell time and no
    timestamp. That is the privacy/utility trade-off: "8 people opened the chart
    page on Tuesday" is a product metric; "Alice spent 12 minutes on the chart
    page at 3pm Tuesday" is behavioural surveillance. Dropping the hour and the
    duration means this table can answer the former and not the latter, which is
    all the admin view needs.

    Division of labour with PageViewStat: this table only supplies visitor
    counts; view counts and dwell time stay in that identity-free table. Any
    per-person dwell drill-down is therefore impossible by construction.

    Size grows with active users × pages they visited × days, so unlike a pure
    aggregate it has no hard ceiling — hence RETENTION_DAYS pruning (see
    services/page_stats.py).
    """
    __tablename__ = "page_visitor_days"
    __table_args__ = (
        # 去重靠这条约束本身实现：重复上报撞唯一约束后忽略即可
        # Dedup is enforced by this constraint: repeat reports hit it and are ignored
        UniqueConstraint("path", "day", "user_id", name="uq_page_visitor_day"),
        # 按天范围扫 + 按天分组，都走这个索引
        # Both the range scan and the group-by run on this index
        Index("idx_page_visitor_day", "day"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    path = Column(String, nullable=False)
    day = Column(Date, nullable=False)  # STATS_TZ 日期（2026-09-16 之前写入的是 UTC 日）/ STATS_TZ calendar date (rows before 2026-09-16 are UTC days)
    # 不加外键：用户注销后这行留着也无妨（它只是个去重标记，不含任何个人信息），
    # 反而避免删用户时被外键挡住。
    # No FK: leaving the row after a user is deleted is harmless (it is a dedup
    # marker holding no personal data) and avoids blocking user deletion.
    user_id = Column(String, nullable=False)


class UserIp(Base):
    """用户登录 IP（rev 48）。写入点 services/ip_log.record（鉴权链里每用户每 5 分钟
    最多一次）；ip_retention_sweep_loop 删除 last_seen_at 超过 90 天的行。
    同 IP 只做提醒，不做封号依据。
    A user's login IPs (rev 48), written by ip_log.record and swept after 90 days."""
    __tablename__ = "user_ips"
    __table_args__ = (
        UniqueConstraint("user_id", "ip", name="uq_user_ip"),
        Index("ix_user_ips_ip", "ip"),
        Index("ix_user_ips_last_seen_at", "last_seen_at"),
    )
    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    ip = Column(String, nullable=False)
    country = Column(String, nullable=True)
    country_code = Column(String, nullable=True)
    province = Column(String, nullable=True)
    city = Column(String, nullable=True)
    first_seen_at = Column(DateTime, nullable=False)
    last_seen_at = Column(DateTime, nullable=False)


class PromoFunnelDaily(Base):
    """比赛推广漏斗的按天计数（rev 35）：公开比赛页的 view / cta / open_account 三步，
    按 (天, 比赛, 邀请码, 步骤) 累加，不记录是谁——同 PageViewStat 的「无身份」取舍。
    没带 ref 的访问 code 记 ''（不是 NULL：NULL 不参与唯一约束，累加会插出重复行）。
    Daily promo-funnel counters for public competition pages, keyed by
    (day, competition, code, step) with no user identity. No-ref visits use
    code='' rather than NULL, since NULLs escape the unique constraint.
    """
    __tablename__ = "promo_funnel_daily"
    __table_args__ = (
        UniqueConstraint("day", "competition_id", "code", "step",
                         name="uq_promo_funnel_day_comp_code_step"),
        # 漏斗表按比赛取数 / the funnel query filters by competition
        Index("idx_promo_funnel_comp", "competition_id"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    day = Column(String, nullable=False)              # 'YYYY-MM-DD'（UTC）
    competition_id = Column(String, nullable=False)   # 软引用，无外键 / soft reference
    code = Column(String, nullable=False, default="")
    step = Column(String, nullable=False)             # view / cta / open_account
    count = Column(Integer, nullable=False, default=0)


class GuestPreviewFunnelDaily(Base):
    """游客预览漏斗的按天计数（rev 39）：首页两种模式（preview = 带锁的仪表盘，landing =
    原落地页）各自的 view / gate / cta / signup，按 (天, 模式, 步骤) 累加，不记录是谁——
    同 PromoFunnelDaily 的「无身份」取舍。模式与步骤都走白名单，任意字符串造不出行。
    Daily guest-preview funnel counters (rev 39): view / gate / cta / signup for each home
    mode (preview = the locked dashboard, landing = the old landing page), keyed by
    (day, mode, step) with no identity — same trade-off as PromoFunnelDaily. Both mode and
    step are allow-listed, so arbitrary strings can't mint rows.
    """
    __tablename__ = "guest_preview_funnel_daily"
    __table_args__ = (
        UniqueConstraint("day", "mode", "step", name="uq_guest_preview_funnel_day_mode_step"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    day = Column(String, nullable=False)    # 'YYYY-MM-DD'（UTC）
    mode = Column(String, nullable=False)   # preview / landing
    step = Column(String, nullable=False)   # view / gate / cta / signup
    count = Column(Integer, nullable=False, default=0)
