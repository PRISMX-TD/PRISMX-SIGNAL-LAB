"""幸运轮盘 / lucky wheel"""
from sqlalchemy import (
    Boolean, Column, DateTime, ForeignKey, Index, Integer, String, Text, UniqueConstraint,
)

from app.core.database import Base
from .common import _now, _uuid


# ─────────────────────────────────────────────────────────────────────────────
# 幸运轮盘（rev 45 建，rev 46 改成多期；设计 docs/superpowers/specs/2026-10-22-lucky-wheel-design.md）
# Lucky wheel (built in rev 45, multi-round since rev 46; see the 2026-10-22 lucky-wheel design).
# 每一期自带名称、开放时间、奖品模式（按份量 / 按概率）、自己的一套奖品和「在用户端显示」开关；
# 多期可以同时进行。券属于发放时的那一期，有效期 = 那一期的 ends_at（不在券上另存，延长结束时间
# 券就跟着延长）。
# Every round carries its own name, open window, prize mode (by quantity / by probability), its
# own prize set and a "shown to users" switch; rounds may overlap. A ticket belongs to the round it
# was issued in and is valid until that round's ends_at (not stored per ticket, so extending the
# round extends every ticket).
# ─────────────────────────────────────────────────────────────────────────────


class LuckyRound(Base):
    """一期。多期可以并存；visible 关着时普通用户看不到这一期（管理员不受限，用来内部测试）。
    mode：qty = 按份量（抽奖箱，剩余份数就是权重），prob = 按概率（万分比权重）。
    One round. Several may run at once; while visible is off ordinary users can't see it (admins
    always can, for internal testing). mode: qty = by quantity (a raffle box, remaining stock is the
    weight), prob = by probability (basis-point weights)."""
    __tablename__ = "lucky_wheel_rounds"
    __table_args__ = (Index("idx_lucky_rounds_ended_ends", "ended_at", "ends_at"),)

    id = Column(String, primary_key=True, default=_uuid)
    name = Column(String, nullable=False)
    # 英文名（rev 63）：非中文界面显示它，空就显示 name / English name (rev 63): shown outside Chinese UIs, falls back to name
    name_en = Column(String, nullable=True)
    mode = Column(String, nullable=False, default="prob")   # qty / prob
    visible = Column(Boolean, nullable=False, default=False)
    starts_at = Column(DateTime, nullable=False)
    ends_at = Column(DateTime, nullable=False)
    # 实际结束时刻：到点或管理员「立即结束」，作废跑完才写 / set once voiding has run
    ended_at = Column(DateTime, nullable=True)
    reminder_sent_at = Column(DateTime, nullable=True)
    created_by = Column(String, ForeignKey("users.id"), nullable=False)
    created_at = Column(DateTime, default=_now)


class LuckyPrize(Base):
    """某一期轮盘上的一格。抽中过的不硬删，只下架（archived）——抽奖记录要能对上；
    删整期时连同记录一起硬删。
    One slot on a round's wheel. A slot that has been won is archived, never hard-deleted (draw
    rows reference it) — except when the whole round is deleted along with its draws."""
    __tablename__ = "lucky_wheel_prizes"

    id = Column(String, primary_key=True, default=_uuid)
    round_id = Column(String, ForeignKey("lucky_wheel_rounds.id"), nullable=False, index=True)
    sort_order = Column(Integer, nullable=False, default=0)
    name = Column(String, nullable=False)
    description = Column(Text, nullable=True)
    # 英文版（rev 63）：非中文界面显示，空就退回中文那一份 / English copies (rev 63), falling back to the Chinese ones
    name_en = Column(String, nullable=True)
    description_en = Column(Text, nullable=True)
    image_url = Column(String, nullable=True)
    color = Column(String, nullable=True)
    kind = Column(String, nullable=False)              # pro_days / none / retry / custom
    pro_days = Column(Integer, nullable=True)
    prob_bp = Column(Integer, nullable=False, default=0)  # 万分比；qty 模式存 0 / basis points; 0 in qty mode
    stock = Column(Integer, nullable=True)             # NULL = 不限（仅 prob 模式）/ unlimited (prob mode only)
    stock_used = Column(Integer, nullable=False, default=0)
    claim_mode = Column(String, nullable=True)         # custom 才有：form / ticket
    claim_hint = Column(String, nullable=True)
    claim_hint_en = Column(String, nullable=True)
    archived = Column(Boolean, nullable=False, default=False)
    updated_at = Column(DateTime, default=_now)


class LuckyTicketBatch(Base):
    """一次发券。notified_at 为空 = 发的时候轮盘关着，打开开关时补通知。
    One issuance. notified_at NULL = issued while the wheel was hidden; notified on open."""
    __tablename__ = "lucky_ticket_batches"

    id = Column(String, primary_key=True, default=_uuid)
    round_id = Column(String, ForeignKey("lucky_wheel_rounds.id"), nullable=False, index=True)
    reason = Column(String, nullable=False)
    created_by = Column(String, ForeignKey("users.id"), nullable=False)
    created_at = Column(DateTime, default=_now)
    user_count = Column(Integer, nullable=False, default=0)
    ticket_count = Column(Integer, nullable=False, default=0)
    notified_at = Column(DateTime, nullable=True)
    # 前端每次点「确认发放」生成一次：网络重试不会发两批 / one per confirm click
    request_id = Column(String, nullable=False, unique=True)


class LuckyTicket(Base):
    """一张券一行（逐张可查）。状态 unused → used / voided / revoked。
    One row per ticket. Status unused → used / voided / revoked."""
    __tablename__ = "lucky_tickets"
    __table_args__ = (
        Index("idx_lucky_tickets_user_round_status", "user_id", "round_id", "status"),
        Index("idx_lucky_tickets_round_status", "round_id", "status"),
        Index("idx_lucky_tickets_batch", "batch_id"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False)
    round_id = Column(String, ForeignKey("lucky_wheel_rounds.id"), nullable=False)
    batch_id = Column(String, ForeignKey("lucky_ticket_batches.id"), nullable=True)  # retry 补发为空
    source = Column(String, nullable=False)       # manual / comp_rank / board_rank / retry
    source_ref = Column(String, nullable=True)    # 比赛 id / "board:period" / 产生它的抽奖记录 id
    rank = Column(Integer, nullable=True)
    status = Column(String, nullable=False, default="unused")
    issued_at = Column(DateTime, default=_now)
    used_at = Column(DateTime, nullable=True)
    voided_at = Column(DateTime, nullable=True)


class LuckyDraw(Base):
    """一次抽奖。prize_snapshot 是抽中那一刻奖项的 JSON（改配置不影响历史账）。
    ticket_id 唯一：并发下同一张券最多落一条；(user_id, request_id) 唯一：重放返回同一条。
    One spin. prize_snapshot freezes the slot as it was. ticket_id unique so a ticket lands
    at most once under concurrency; (user_id, request_id) unique so a replay returns the same row."""
    __tablename__ = "lucky_draws"
    __table_args__ = (
        UniqueConstraint("user_id", "request_id", name="uq_lucky_draw_request"),
        Index("idx_lucky_draws_user_round", "user_id", "round_id"),
        Index("idx_lucky_draws_round_created", "round_id", "created_at"),
        Index("idx_lucky_draws_fulfillment", "fulfillment_status", "created_at"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False)
    round_id = Column(String, ForeignKey("lucky_wheel_rounds.id"), nullable=False)
    ticket_id = Column(String, ForeignKey("lucky_tickets.id"), nullable=False, unique=True)
    prize_id = Column(String, ForeignKey("lucky_wheel_prizes.id"), nullable=False)
    prize_snapshot = Column(Text, nullable=False)
    request_id = Column(String, nullable=False)
    created_at = Column(DateTime, default=_now)
    # auto_done / pending / submitted / delivered / cancelled
    fulfillment_status = Column(String, nullable=False)
    claim_info = Column(Text, nullable=True)       # 可能含地址：只给本人与管理员看 / may hold an address
    support_ticket_id = Column(String, ForeignKey("tickets.id", ondelete="SET NULL"), nullable=True)
    handled_by = Column(String, ForeignKey("users.id"), nullable=True)
    handled_at = Column(DateTime, nullable=True)
    admin_note = Column(String, nullable=True)     # 发放备注或取消原因（用户看得到）
    # 按概率模式下抽中的格份数已用完：券照常用掉，但不发奖、不加已发出数（rev 46）。
    # By-probability round landed on a slot whose stock is used up: the ticket is spent, but
    # nothing is granted and the used count stays put (rev 46).
    sold_out_miss = Column(Boolean, nullable=False, default=False)
