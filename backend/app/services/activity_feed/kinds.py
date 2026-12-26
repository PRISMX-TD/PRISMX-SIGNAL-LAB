"""事件种类和常量 / event kinds and constants"""
from __future__ import annotations

import logging
import re
from datetime import datetime, timedelta

from app.services import activity_log as al
from app.services.auto_manage import AUTO_KIND_BE, AUTO_KIND_RESTORE, AUTO_KIND_TRAIL


logger = logging.getLogger("prismx.activity_feed")


# ─────────────────────────────────────────────────────────────────────────────
# kind 清单。activity_events 里的那些沿用 activity_log 的常量（写入方与读接口同一份），
# 其余是从另外四张表翻译出来的。前端按 kind 拼句子，新增 kind 要同时改契约文档。
# The kind catalogue. activity_events kinds reuse activity_log's constants (one
# source for writer and reader); the rest are translated from the other four tables.
# ─────────────────────────────────────────────────────────────────────────────
USER_REGISTER = "user.register"
TRADE_OPEN = "trade.open"
PENDING_PLACE = "pending.place"
PENDING_MODIFY = "pending.modify"
PENDING_CANCEL = "pending.cancel"
TRADE_CLOSE = "trade.close"
AUTO_PARTIAL_TP = "auto.partial_tp"
SLTP_MODIFY = "sltp.modify"
AUTO_SL = "auto.sl"
# orders.action 出现了本模块不认识的值：照样显示，绝不丢 / an orders.action this module
# doesn't know — still shown, never dropped
TRADE_OTHER = "trade.other"
DEAL_CLOSE = "deal.close"
DEAL_STOPOUT_GROUP = "deal.stopout_group"
PLAN_TRIAL_CLAIM = "plan.trial_claim"
PLAN_INVITE_TRIAL = "plan.invite_trial"
PLAN_PAYMENT = "plan.payment"
PLAN_REFUND = "plan.refund"
PLAN_PAYMENT_ISSUE = "plan.payment_issue"
PLAN_AUTO_EXPIRE = "plan.auto_expire"
ADMIN_USER_PLAN = "admin.user_plan"
ADMIN_USER_ROLE = "admin.user_role"
ADMIN_USER_ATTRIBUTION = "admin.user_attribution"
# 一次保存同时改了角色 / 会员 / 归因里的两类以上（设计没单列这种情况，合成一行而不是拆开）
# One save touching more than one of role / plan / attribution (folded into one line)
ADMIN_USER_EDIT = "admin.user_edit"
ADMIN_USER_DISABLE = "admin.user_disable"
ADMIN_USER_ENABLE = "admin.user_enable"
ADMIN_VERIFY_EMAIL = "admin.verify_email"
ADMIN_BULK_EDIT = "admin.bulk_edit"
ADMIN_SETTING = "admin.setting"
ADMIN_INVITE_LINK = "admin.invite_link"
ADMIN_AGENT_ASSIGN = "admin.agent_assign"
AGENT_PLAN = "agent.plan"
ADMIN_COMPETITION = "admin.competition"
ADMIN_COMPETITION_PARTICIPANT = "admin.competition_participant"
ADMIN_ANNOUNCEMENT = "admin.announcement"
ADMIN_EMAIL = "admin.email"
ADMIN_EMAIL_AUTO = "admin.email_auto"
ADMIN_LUCKY = "admin.lucky"
ADMIN_OPS = "admin.ops"
ADMIN_GAMIFICATION = "admin.gamification"
FEATURED_COMPETITION_FIELD = "gamification:featured_competition_id"   # 审计行的 field / the audit row's field
ADMIN_TICKET = "admin.ticket"
ADMIN_OTHER = "admin.other"

# 每个 kind 进页面上的哪个分类 / the page category of every kind
KIND_CATEGORY: dict[str, str] = {
    **al.KIND_CATEGORY,
    USER_REGISTER: "account",
    TRADE_OPEN: "trade",
    PENDING_PLACE: "trade",
    PENDING_MODIFY: "trade",
    PENDING_CANCEL: "trade",
    TRADE_CLOSE: "trade",
    AUTO_PARTIAL_TP: "trade",
    SLTP_MODIFY: "trade",
    AUTO_SL: "trade",
    TRADE_OTHER: "trade",
    DEAL_CLOSE: "trade",
    DEAL_STOPOUT_GROUP: "trade",
    PLAN_TRIAL_CLAIM: "account",
    PLAN_INVITE_TRIAL: "account",
    PLAN_PAYMENT: "account",
    PLAN_REFUND: "account",
    PLAN_PAYMENT_ISSUE: "account",
    PLAN_AUTO_EXPIRE: "account",
    ADMIN_USER_PLAN: "admin",
    ADMIN_USER_ROLE: "admin",
    ADMIN_USER_ATTRIBUTION: "admin",
    ADMIN_USER_EDIT: "admin",
    ADMIN_USER_DISABLE: "admin",
    ADMIN_USER_ENABLE: "admin",
    ADMIN_VERIFY_EMAIL: "admin",
    ADMIN_BULK_EDIT: "admin",
    ADMIN_SETTING: "admin",
    ADMIN_INVITE_LINK: "admin",
    ADMIN_AGENT_ASSIGN: "admin",
    AGENT_PLAN: "admin",
    ADMIN_COMPETITION: "admin",
    ADMIN_COMPETITION_PARTICIPANT: "admin",
    ADMIN_ANNOUNCEMENT: "admin",
    ADMIN_EMAIL: "admin",
    ADMIN_EMAIL_AUTO: "admin",
    ADMIN_LUCKY: "admin",
    ADMIN_OPS: "admin",
    ADMIN_GAMIFICATION: "admin",
    ADMIN_TICKET: "admin",
    ADMIN_OTHER: "admin",
}

# 这个读接口能吐出的全部 kind（唯一事实来源，前端与契约文档都以它为准）。
# Every kind this feed can emit — the single source of truth.
KINDS: frozenset[str] = frozenset(KIND_CATEGORY)

CATS = ("all", "account", "mt5", "trade", "admin")
SUBS = ("all", "open_close", "sltp")
STATUSES = ("ok", "fail", "unknown", "pending", "cancelled")
TAGS = ("unprotected", "stopout", "revoked", "late", "backfill", "shared_login", "partial", "gone", "auto")
ACTOR_TYPES = ("self", "system", "auto", "broker", "admin", "agent", "support")

# 源的归并顺序（同一时间戳时的先后）/ merge order of the sources on equal timestamps
SOURCES = ("u", "e", "o", "c", "a")
_SRC_RANK = {s: i for i, s in enumerate(SOURCES)}

LIMIT_DEFAULT = 50
LIMIT_MAX = 100
# 页尾的组没结束时，沿该源最多再取多少行 / extra rows a page may read to finish a group
_GROUP_EXTRA_MAX = 300
# 合并 / 丢弃之后整页一行都不剩、但还没到底时，最多再翻几次（只为不给前端一页空列表）。
# Re-reads when grouping left a page empty but sources remain (so the UI never gets a
# blank page with a "load more").
_EMPTY_PAGE_RETRIES = 5

_STATEMENT_TIMEOUT = "5s"

_SO_WINDOW = timedelta(seconds=60)            # 同账户爆仓腿合并窗口 / stop-out grouping window
_AUTO_EXPIRE_WINDOW = timedelta(seconds=120)  # 自动降级去重窗口 / auto-expire de-dup window
_AUDIT_CHAIN = timedelta(seconds=2)           # 无 op_id 的旧审计行合并窗口 / legacy audit chain gap
_GOOGLE_SIGNUP_WINDOW = timedelta(seconds=60) # google_linked_at 与 created_at 相差多少算 Google 注册
# 注册那一刻送的邀请试用并入注册行：Google 注册当场发（同一事务，差几毫秒）；邮箱注册的试用
# 是验证邮箱时才补发的，只有贴着注册时间（旧版本当场发）的才并。
# Folding the invite trial into the sign-up: Google sign-ups grant it in the same
# transaction; e-mail sign-ups get it on verification, so only a grant hugging the
# sign-up time (older builds granted on the spot) is folded.
_TRIAL_FOLD_GOOGLE = timedelta(seconds=60)
_TRIAL_FOLD_EMAIL = timedelta(seconds=5)
_LATE_AFTER = timedelta(minutes=10)           # 平仓腿入库晚于成交多久标「late」
_LEG_SLACK = timedelta(seconds=5)             # 平台平仓腿入库时间可早于指令时间多少（时钟误差）
# 一键平仓子单与 trade.close_all 那一行的时间差上限（只用来收窄「只看异常」的子查询）
# How far a close-all child's created_at may sit from its trade.close_all row
_CLOSE_ALL_CHILD_WINDOW = timedelta(minutes=10)
_VOL_EPS = 1e-9

_PLATFORM_CLOSE_REASONS = ("DEALER", "EXPERT")
_SLTP_REASONS = ("SL", "TP")
_DEAL_REASONS = frozenset({"SL", "TP", "SO", "MOBILE", "CLIENT", "WEB"})
# 2026-09 中旬之前入库的平仓腿 reason 是空的，原因写在备注里：服务器触发的是
# `[sl 4123.45]` / `[tp 1.0850]` / `[so 49.12%/…]`，平台自己平的以 GATEWAY_COMMENT_PREFIX
# 开头（`PRISMX close`）。按备注开头推断（不分大小写），见 _effective_reason。
# Closing legs recorded before mid-September 2026 have no reason; the comment
# tells it (case-insensitive prefix), see _effective_reason.
_COMMENT_REASON_MARKS = (("[SL", "SL"), ("[TP", "TP"), ("[SO", "SO"))
# reason 为空、备注带平台前缀的老腿按 DEALER 算——与「DEALER + 前缀」一样是平台腿
# A blank-reason leg with the platform prefix counts as DEALER, i.e. a platform leg
_LEGACY_PLATFORM_REASON = "DEALER"
_OTHER_REASON = "OTHER"
# 用户自己在 MT5 客户端里平的 / closed by the user in an MT5 app
_SELF_CLOSE_REASONS = frozenset({"MOBILE", "CLIENT", "WEB"})
_ABNORMAL_ORDER_STATUSES = ("REJECTED", "FAILED")
# 成交了但补设 SL/TP 失败时网关写进 message 的标记（gateway_execute.apply_trade_result 按
# 同一个字面量保留这条 message）/ the marker gateway_execute.apply_trade_result keeps
_SLTP_FAILED_MARK = "SL/TP 设置失败"
# 桥接平一张已经不存在的仓位时回 FILLED + 这句话（bridge/mt5_worker.py 的平仓分支）
# A bridge CLOSE on an already-gone position answers FILLED with this message
_GONE_MARK = "position already closed"
# 自动仓管改止损单的指令号带动作（auto_manage.auto_command_kind 读出来）：保本 / 追踪 /
# 补回；旧的 auto_sl_ 分不出是哪种（mode=None）。分批止盈是 auto_tp_。
# Auto-manage stop moves carry their mode in the id (read by auto_manage.
# auto_command_kind); legacy auto_sl_ has none.
_AUTO_SL_MODES = (AUTO_KIND_BE, AUTO_KIND_TRAIL, AUTO_KIND_RESTORE)

# 审计里「被管理员改的用户字段」/ user fields an admin edits
_USER_FIELDS = (
    "role", "plan", "plan_expires_at", "plan_note", "invite_code",
    # rev 41 客服台：设客服 tier / 查看上限、客服重置试用 / rev 41 support desk fields
    "support_tier", "support_reveal_limit", "trial_used_at",
    # 管理员清除「勿扰」标记（2026-11-10）/ admin clears the do-not-contact flag (2026-11-10)
    "do_not_contact_at",
    # 代理层级（rev 50）：任命 / 改挂 / 撤销代理。值是上级邮箱，"-" = 一级，空 = 不是代理
    # agent hierarchy (rev 50): appoint / re-parent / revoke; upline email, "-" = top, blank = not an agent
    "agent_parent",
    # 客户的归属代理（rev 50）：旧 / 新代理邮箱，空 = 平台客户
    # a customer's owning agent (rev 50): old / new agent email, blank = platform customer
    "agent_user",
    # 代理的改会员权限（rev 51）：on / off，只有管理员能改
    # an agent's plan right (rev 51): on / off, admin-only
    "agent_plan_right",
    # 推荐官看直属客户交易报告的权限（2026-11-22）：on / off，只有管理员能改
    # an ambassador's right to view direct customers' trading reports: on / off, admin-only
    "agent_report_right",
)
_PLAN_FIELDS = frozenset({"plan", "plan_expires_at", "plan_note"})
# 账户分类里的系统 / 本人行（与 _account_field_cond 的 SQL 一一对应）
# System / self rows that belong to the account category (mirrors _account_field_cond)
_ACCOUNT_FIELDS_EXACT = ("plan:trial_claim", "plan:invite_trial", "plan:auto_expire", "plan:payment")
_AUTO_EXPIRE_FIELD = "plan:auto_expire"

_LOGIN_RE = re.compile(r"\d{5,12}")
# 搜索框里手机号常带的分隔符（库里的 E.164 不带）/ separators people type in phone numbers
_PHONE_SEP_RE = re.compile(r"[\s\-().]")
_PLAN_VALUE_RE = re.compile(r"^([A-Za-z_]+)\((.*)\)$")
_TRIAL_DAYS_RE = re.compile(r"^(\d+)d$")
_DATETIME_RE = re.compile(r"^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}")

_EPOCH = datetime(1970, 1, 1)
_ONE_US = timedelta(microseconds=1)
