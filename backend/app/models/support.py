"""工单和客服台 / tickets and the support desk"""
from sqlalchemy import (
    Boolean, Column, DateTime, ForeignKey, Index, String, Text, UniqueConstraint, text,
)
from sqlalchemy.orm import relationship

from app.core.database import Base
from .common import _now, _uuid


class Ticket(Base):
    """工单：用户提交的客服请求。按 category 分类、priority 设优先级，
    状态 open → in_progress → closed（closed 后用户可重开）。
    Support ticket: a user-submitted help request, categorized and
    prioritised, flowing open → in_progress → closed (reopenable by user).
    """
    __tablename__ = "tickets"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    title = Column(String, nullable=False)
    category = Column(String, nullable=False)  # account / payment / claim（申领）/ technical / feature
    priority = Column(String, nullable=False, default="normal")  # low / normal / urgent
    status = Column(String, nullable=False, default="open")  # open / in_progress / closed
    created_at = Column(DateTime, default=_now)
    updated_at = Column(DateTime, default=_now, onupdate=_now)
    # 指派给哪位客服 / 管理员（rev 41），NULL = 未分配。
    # Assigned staff member (rev 41); NULL = unassigned.
    assignee_id = Column(String, ForeignKey("users.id"), nullable=True)

    user = relationship("User", backref="tickets", foreign_keys=[user_id])
    replies = relationship("TicketReply", backref="ticket", order_by="TicketReply.created_at")


class TicketReply(Base):
    """工单回复：一条工单下的一组对话，作者可以是提交者或管理员。
    A reply in a ticket thread; author can be the submitter or an admin.
    """
    __tablename__ = "ticket_replies"
    # rev 62：工单列表取每单最新一条、详情按时间排 / newest reply per ticket, thread by time
    __table_args__ = (
        Index("idx_ticket_replies_ticket_created", "ticket_id", text("created_at DESC")),
    )

    id = Column(String, primary_key=True, default=_uuid)
    ticket_id = Column(String, ForeignKey("tickets.id"), nullable=False, index=True)
    author_id = Column(String, ForeignKey("users.id"), nullable=False)
    # 纯图片消息的 body 是空串，不是 NULL / an images-only message has body "", not NULL
    body = Column(Text, nullable=False)
    # 附图：私有桶对象键的 JSON 数组（`<作者 id>/<uuid>.<ext>#w=&h=`），NULL = 没有图。
    # 存键不存 URL——看图用的签名链接会过期，每次返回工单时现签（services/image_upload）。
    # Attached images: JSON array of private-bucket object keys, NULL = none. Keys rather
    # than URLs, because the signed URLs used for viewing expire; they are minted per
    # response (services/image_upload).
    images = Column(Text, nullable=True)
    created_at = Column(DateTime, default=_now)
    # 内部备注（rev 41）：只给客服 / 管理员看，用户侧接口永不返回。
    # Internal note (rev 41): staff-only, never returned by user-facing endpoints.
    internal = Column(Boolean, nullable=False, default=False)
    # 写这条时作者的角色 user / support / admin（rev 41）。存快照而不是每次读 author.role：
    # 客服后来被降回 user，他当时以客服身份回的话仍应显示为客服。
    # The author's role when written (rev 41). A snapshot, so a support agent later
    # demoted to user still shows as staff on the replies they wrote as staff.
    author_role = Column(String, nullable=True)

    author = relationship("User", backref="ticket_replies")


# ─────────────────────────────────────────────────────────────────────────────
# 客服台（rev 41，设计 docs/superpowers/specs/2026-10-17-support-desk-design.md）
# Support desk (rev 41; see the 2026-10-17 support-desk design).
# 客户归平台，不归客服：这些表只记「谁在跟进」「谁促成了某次转化」。
# Customers belong to the platform: these tables only record who is following up
# and who was credited with a conversion.
# ─────────────────────────────────────────────────────────────────────────────

# 进行中的跟进状态。客服能选的状态都只是标签，选了不结束跟进（rev 43）；只有 admin 收回
# （revoked，含「用户要求不再联系」）或到期（expired）才结束。
# Active follow-up statuses. Every agent-settable status is just a label and never closes the
# follow-up (rev 43); only revoked (incl. do-not-contact) or expired end it.
FOLLOW_UP_ACTIVE_STATUSES = ("pending", "contacted", "interested", "converted", "no_interest", "unreachable")


class FollowUp(Base):
    """跟进名单：admin 把一个用户分配给一位客服跟进（BD）。同一用户同时最多一条进行中。
    A follow-up assignment of one user to one support agent; at most one active per user."""
    __tablename__ = "follow_ups"
    __table_args__ = (
        Index("idx_follow_ups_assignee_status", "assignee_id", "status"),
        # 部分唯一索引：同一用户同时只能有 1 条进行中的跟进。
        # Partial unique index: one active follow-up per user.
        Index(
            "uq_follow_ups_active_user", "user_id", unique=True,
            sqlite_where=text("status IN ('pending','contacted','interested','converted','no_interest','unreachable')"),
            postgresql_where=text("status IN ('pending','contacted','interested','converted','no_interest','unreachable')"),
        ),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    assignee_id = Column(String, ForeignKey("users.id"), nullable=False)
    assigned_by = Column(String, ForeignKey("users.id"), nullable=True)
    # open_mt5 / open_signallab / activate_trial / revisit / other（renew 只在旧记录里）
    goal = Column(String, nullable=False)
    priority = Column(String, nullable=False, default="normal")  # low / normal / high
    note = Column(Text, nullable=True)
    # pending / contacted / interested / converted / no_interest / unreachable / revoked / expired
    status = Column(String, nullable=False, default="pending")
    next_contact_at = Column(DateTime, nullable=True)
    expires_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=_now)
    closed_at = Column(DateTime, nullable=True)
    # 首次写跟进记录的时间（业绩看板「平均首次联系时长」）/ first note time, for the dashboard
    first_contact_at = Column(DateTime, nullable=True)
    # 提醒去重：最近一次「到点」提醒对应的 next_contact_at、是否已发「即将过期」、是否已发「新分配」。
    # Reminder dedupe: the next_contact_at last reminded, and whether expiring / new-assignment pushes went out.
    reminded_next_at = Column(DateTime, nullable=True)
    expiring_notified = Column(Boolean, nullable=False, default=False)
    assigned_notified = Column(Boolean, nullable=False, default=False)


class FollowUpNote(Base):
    """跟进记录：只追加、不可删改。/ Follow-up log entries; append-only."""
    __tablename__ = "follow_up_notes"

    id = Column(String, primary_key=True, default=_uuid)
    follow_up_id = Column(String, ForeignKey("follow_ups.id"), nullable=False, index=True)
    author_id = Column(String, ForeignKey("users.id"), nullable=False)
    channel = Column(String, nullable=False, default="other")  # phone / email / in_app / other
    content = Column(Text, nullable=False)
    outcome = Column(String, nullable=True)
    created_at = Column(DateTime, default=_now)


class Conversion(Base):
    """开户 / 转化记录（设计 §6）。按 (user_id, kind, dedupe_key) 唯一，record() 幂等。
    A conversion event; unique on (user_id, kind, dedupe_key) so record() is idempotent."""
    __tablename__ = "conversions"
    __table_args__ = (
        UniqueConstraint("user_id", "kind", "dedupe_key", name="uq_conversions_user_kind_key"),
        Index("idx_conversions_credited_created", "credited_to", "created_at"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    # mt5_real / signallab_register / signallab_verified / signallab_paid
    kind = Column(String, nullable=False)
    source = Column(String, nullable=False, default="auto")  # auto / manual
    # 去重键：mt5_real = "<login>@<server>"，其余 kind 恒为 ""（每人一次）。
    # Dedupe key: "<login>@<server>" for mt5_real, "" for the once-per-user kinds.
    dedupe_key = Column(String, nullable=False, default="")
    detail = Column(Text, nullable=True)  # JSON
    follow_up_id = Column(String, ForeignKey("follow_ups.id"), nullable=True)
    credited_to = Column(String, ForeignKey("users.id"), nullable=True)
    status = Column(String, nullable=False, default="confirmed")  # confirmed / pending_review / rejected
    reviewed_by = Column(String, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=_now)


class SupportRequest(Base):
    """客服发起、admin 审批的申请：comp_days / follow_up / conversion_manual。
    Staff-initiated requests awaiting admin review."""
    __tablename__ = "support_requests"

    id = Column(String, primary_key=True, default=_uuid)
    kind = Column(String, nullable=False)
    requester_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    target_user_id = Column(String, ForeignKey("users.id"), nullable=False)
    payload = Column(Text, nullable=True)  # JSON
    status = Column(String, nullable=False, default="pending")  # pending / approved / rejected
    reviewer_id = Column(String, ForeignKey("users.id"), nullable=True)
    reviewed_at = Column(DateTime, nullable=True)
    note = Column(Text, nullable=True)
    created_at = Column(DateTime, default=_now)


class SupportReplyTemplate(Base):
    """快捷回复模板：admin 维护，客服只读使用。/ Canned replies; admin-maintained."""
    __tablename__ = "support_reply_templates"

    id = Column(String, primary_key=True, default=_uuid)
    title = Column(String, nullable=False)
    body = Column(Text, nullable=False)
    lang = Column(String, nullable=True)
    created_by = Column(String, ForeignKey("users.id"), nullable=True)
    updated_at = Column(DateTime, default=_now, onupdate=_now)


class SupportAction(Base):
    """客服动作流水：查重（重置试用终身一次）与计数（每日查看电话上限、每小时异常阈值）。
    ActivityEvent 负责给人看，这张表负责给程序数——它有外键与按 (actor, kind, 时间) 的索引。
    Support action ledger used for checks (reset-trial once per user) and counting
    (daily reveal cap, hourly anomaly thresholds). ActivityEvent is for humans;
    this one is for the code to count."""
    __tablename__ = "support_actions"
    __table_args__ = (
        Index("idx_support_actions_actor_kind_created", "actor_id", "kind", "created_at"),
        Index("idx_support_actions_target_kind", "target_user_id", "kind"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    actor_id = Column(String, ForeignKey("users.id"), nullable=False)
    target_user_id = Column(String, ForeignKey("users.id"), nullable=True)
    # view_customer / reveal_phone / search / reset_trial / comp_days / unbind / resend_verification ...
    kind = Column(String, nullable=False)
    data = Column(Text, nullable=True)
    created_at = Column(DateTime, default=_now)
