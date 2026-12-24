"""路由、请求体、视图转换 / routers, request bodies, view builders"""
from __future__ import annotations

import json
import logging
from datetime import datetime
from typing import Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.models import (
    Conversion, FOLLOW_UP_ACTIVE_STATUSES, FollowUp, FollowUpNote, SupportReplyTemplate,
    SupportRequest, User,
)
from app.services import support_desk as desk
from app.services.deps import StaffCtx, require_admin


logger = logging.getLogger("prismx.support")

router = APIRouter(prefix="/support", tags=["support"])

# 客服写操作按用户限流（2026-11-18 审计补上：这个模块原来一个都没有）。正常值班远远碰不到；
# 只防账号被盗或脚本出错时无限刷。发信 / 重发验证邮件会真的发邮件、推送，单独再收紧。
# reveal-phone 另有每日查看上限（support_reveal_limit），这里只是外面再加一道频率闸。
# Per-user limits on support writes (added by the 2026-11-18 audit; the module had none).
# Far above normal shift use; they only stop a stolen account or a runaway script. Sending
# a message / resending verification really sends mail and pushes, so those are tighter.
RATE_LIMIT_SUPPORT_WRITE = "30/minute;600/hour"
RATE_LIMIT_SUPPORT_SEND = "10/minute;100/hour"

admin_router = APIRouter(prefix="/admin/support", tags=["admin-support"], dependencies=[Depends(require_admin)])

# 客服接口列表单页上限（设计 §8）/ page cap for support lists (design §8)
PAGE_MAX = 50
# admin 批量分配一次最多多少人 / max users per bulk assignment
ASSIGN_MAX = 500

_PRIORITY_RANK = {"high": 0, "normal": 1, "low": 2}
# 进行中的跟进多少天没有新记录（没有记录则从分配起算）算「停滞」；已结束的跟进不算。
# An active follow-up is stale after this many days without a note (counted from
# assignment when there is none); closed follow-ups are never stale.
STALE_DAYS = 3
# admin 列表里「最近一条记录」摘要的长度 / length of the latest-note excerpt in admin lists
NOTE_EXCERPT = 160

# 代号沿用上线时的，界面文案 2026-10-18 改为：open_mt5 引导连接实盘、open_signallab 引导开通 PRO、activate_trial
# 激活休眠用户、revisit 联系解答问题、other 其他；renew（续费）不再提供，只留给旧记录。
# Codes kept from launch; labels renamed 2026-10-18 (see above). renew is no longer offered, kept for old rows.
GoalT = Literal["open_mt5", "open_signallab", "activate_trial", "revisit", "other"]
PriorityT = Literal["low", "normal", "high"]
ChannelT = Literal["phone", "email", "in_app", "other"]
StaffStatusT = Literal["pending", "contacted", "interested", "converted", "no_interest", "unreachable"]


# ─────────────────────────────────────────────────────────────────────────────
# 请求体 / request bodies
# ─────────────────────────────────────────────────────────────────────────────
class UnbindIn(BaseModel):
    reason: str = Field(min_length=1, max_length=500)


class ReasonIn(BaseModel):
    reason: str | None = Field(default=None, max_length=500)


class CompDaysIn(BaseModel):
    days: int = Field(ge=1, le=365)
    reason: str = Field(min_length=1, max_length=500)


class MessageIn(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    body: str = Field(min_length=1, max_length=5000)


class FollowUpRequestIn(BaseModel):
    goal: GoalT
    note: str | None = Field(default=None, max_length=1000)


class ConversionRequestIn(BaseModel):
    server: str = Field(min_length=1, max_length=100)
    login: str = Field(min_length=1, max_length=32)
    note: str | None = Field(default=None, max_length=1000)


class FollowUpPatchIn(BaseModel):
    status: StaffStatusT | None = None
    # 显式 null = 清除下次跟进时间 / explicit null clears it
    nextContactAt: datetime | None = None


class FollowUpNoteIn(BaseModel):
    channel: ChannelT = "other"
    content: str = Field(min_length=1, max_length=5000)
    outcome: str | None = Field(default=None, max_length=200)


class MemberPatchIn(BaseModel):
    tier: Literal["internal", "outsourced"] | None = None
    # 显式 null = 用全局默认 / explicit null = use the global default
    revealLimit: int | None = Field(default=None, ge=0, le=10000)


class AssignIn(BaseModel):
    userIds: list[str] = Field(min_length=1, max_length=ASSIGN_MAX)
    assigneeId: str
    goal: GoalT
    priority: PriorityT = "normal"
    expiresAt: datetime | None = None
    nextContactAt: datetime | None = None
    note: str | None = Field(default=None, max_length=2000)
    # 退订了推广邮件的用户默认跳过；明确勾选才分配（设计 §5.2「排除/警告」）
    # Users who unsubscribed from marketing mail are skipped unless explicitly included.
    includeOptedOut: bool = False


class CheckIn(BaseModel):
    userIds: list[str] = Field(min_length=1, max_length=ASSIGN_MAX)


class IdsIn(BaseModel):
    ids: list[str] = Field(min_length=1, max_length=ASSIGN_MAX)


class ReassignIn(IdsIn):
    assigneeId: str


class ExtendIn(IdsIn):
    expiresAt: datetime | None = None
    days: int | None = Field(default=None, ge=1, le=365)


class ReviewIn(BaseModel):
    note: str | None = Field(default=None, max_length=1000)


class ConversionReviewIn(BaseModel):
    approve: bool
    note: str | None = Field(default=None, max_length=1000)


class ManualConversionIn(BaseModel):
    userId: str
    kind: Literal["mt5_real", "signallab_paid"]
    creditedTo: str | None = None
    server: str | None = Field(default=None, max_length=100)
    login: str | None = Field(default=None, max_length=32)
    note: str | None = Field(default=None, max_length=1000)


class TemplateIn(BaseModel):
    title: str = Field(min_length=1, max_length=100)
    body: str = Field(min_length=1, max_length=5000)
    lang: str | None = Field(default=None, max_length=8)


class TemplatePatchIn(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=100)
    body: str | None = Field(default=None, min_length=1, max_length=5000)
    lang: str | None = Field(default=None, max_length=8)


class SupportSettingsIn(BaseModel):
    support_comp_days_max: int | None = Field(default=None, ge=0, le=365)
    support_follow_up_days: int | None = Field(default=None, ge=1, le=365)
    support_outsourced_reveal_daily: int | None = Field(default=None, ge=0, le=10000)
    support_alert_reveal_per_hour: int | None = Field(default=None, ge=0, le=10000)
    support_alert_views_per_hour: int | None = Field(default=None, ge=0, le=100000)


# ─────────────────────────────────────────────────────────────────────────────
# 视图 / views
# ─────────────────────────────────────────────────────────────────────────────
def _now() -> datetime:
    return desk.utcnow()


def _loads(text: str | None) -> dict:
    if not text:
        return {}
    try:
        v = json.loads(text)
    except ValueError:
        return {}
    return v if isinstance(v, dict) else {}


def _follow_up_view(fu: FollowUp, user: User | None = None, names: dict | None = None) -> dict:
    now = _now()
    nxt = desk.naive(fu.next_contact_at)
    out = {
        "id": fu.id,
        "userId": fu.user_id,
        "nickname": user.nickname if user is not None else None,
        "assigneeId": fu.assignee_id,
        "assignedBy": fu.assigned_by,
        "goal": fu.goal,
        "priority": fu.priority,
        "note": fu.note,
        "status": fu.status,
        "nextContactAt": fu.next_contact_at,
        "expiresAt": fu.expires_at,
        "createdAt": fu.created_at,
        "closedAt": fu.closed_at,
        "firstContactAt": fu.first_contact_at,
        "active": fu.status in FOLLOW_UP_ACTIVE_STATUSES,
        "overdue": bool(nxt is not None and nxt <= now and fu.status in FOLLOW_UP_ACTIVE_STATUSES),
    }
    if names is not None:
        out["assigneeName"] = names.get(fu.assignee_id)
    return out


def _note_view(n: FollowUpNote, names: dict) -> dict:
    return {
        "id": n.id,
        "followUpId": n.follow_up_id,
        "authorId": n.author_id,
        "authorName": names.get(n.author_id),
        "channel": n.channel,
        "content": n.content,
        "outcome": n.outcome,
        "createdAt": n.created_at,
    }


def _conversion_view(c: Conversion, ctx: StaffCtx | None) -> dict:
    out = {
        "id": c.id,
        "userId": c.user_id,
        "kind": c.kind,
        "source": c.source,
        "status": c.status,
        "followUpId": c.follow_up_id,
        "createdAt": c.created_at,
        "creditedToMe": bool(ctx is not None and c.credited_to == ctx.user.id),
    }
    if ctx is None or ctx.is_admin:
        out["creditedTo"] = c.credited_to
        out["detail"] = _loads(c.detail)
    return out


def _request_view(r: SupportRequest, names: dict | None = None) -> dict:
    return {
        "id": r.id,
        "kind": r.kind,
        "requesterId": r.requester_id,
        "requesterName": (names or {}).get(r.requester_id),
        "targetUserId": r.target_user_id,
        "payload": _loads(r.payload),
        "status": r.status,
        "reviewerId": r.reviewer_id,
        "reviewedAt": r.reviewed_at,
        "note": r.note,
        "createdAt": r.created_at,
    }


def _template_view(t: SupportReplyTemplate) -> dict:
    return {"id": t.id, "title": t.title, "body": t.body, "lang": t.lang, "updatedAt": t.updated_at}


def _names(db: Session, ids) -> dict:
    ids = {i for i in ids if i}
    if not ids:
        return {}
    return {u.id: (u.nickname or u.email) for u in db.query(User).filter(User.id.in_(ids)).all()}
