"""客服自己的申请、跟进、快捷回复 / an agent's own requests, follow-ups and canned replies"""
from __future__ import annotations

from datetime import datetime

from fastapi import Depends, HTTPException, Query, Request
from sqlalchemy import or_
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.strategy_limits import user_limiter
from app.models import (
    FOLLOW_UP_ACTIVE_STATUSES, FollowUp, FollowUpNote, SupportReplyTemplate, SupportRequest, User,
)
from app.services import activity_log, support_desk as desk
from app.services.deps import StaffCtx, require_staff
from .common import (
    FollowUpNoteIn, FollowUpPatchIn, PAGE_MAX, RATE_LIMIT_SUPPORT_WRITE, TemplateIn,
    TemplatePatchIn, _PRIORITY_RANK, _follow_up_view, _names, _note_view, _now, _request_view,
    _template_view, router,
)
from .customer import _ctx
from .admin_review import admin_support_template_patch


@router.get("/requests", response_model=dict)
def support_my_requests(
    limit: int = Query(default=PAGE_MAX, ge=1, le=PAGE_MAX),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    staff: StaffCtx = Depends(require_staff),
):
    """我提交的申请（最新在前）/ my own requests, newest first."""
    ctx = _ctx(staff)
    rows = (
        db.query(SupportRequest)
        .filter(SupportRequest.requester_id == ctx.user.id)
        .order_by(SupportRequest.created_at.desc())
        .offset(offset).limit(limit).all()
    )
    return {"items": [_request_view(r) for r in rows]}


@router.get("/follow-ups", response_model=dict)
def support_my_follow_ups(
    limit: int = Query(default=PAGE_MAX, ge=1, le=PAGE_MAX),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    staff: StaffCtx = Depends(require_staff),
):
    """我的跟进：只含分配给我、进行中的；按下次跟进时间（逾期在前、没设的在后）+ 优先级排序。
    My follow-ups: only active ones assigned to me, ordered by next contact time
    (overdue first, unset last) then priority."""
    ctx = _ctx(staff)
    rows = (
        db.query(FollowUp)
        .filter(FollowUp.assignee_id == ctx.user.id, FollowUp.status.in_(FOLLOW_UP_ACTIVE_STATUSES))
        .all()
    )
    far = datetime.max
    rows.sort(key=lambda f: (desk.naive(f.next_contact_at) or far, _PRIORITY_RANK.get(f.priority, 1),
                             desk.naive(f.created_at) or far))
    total = len(rows)
    page = rows[offset:offset + limit]
    users = {u.id: u for u in db.query(User).filter(User.id.in_({f.user_id for f in page}))} if page else {}
    return {"total": total, "items": [_follow_up_view(f, users.get(f.user_id)) for f in page]}


def _my_follow_up(db: Session, ctx: StaffCtx, fu_id: str) -> FollowUp:
    fu = db.get(FollowUp, fu_id)
    if fu is None or (not ctx.is_admin and (fu.assignee_id != ctx.user.id or fu.status not in FOLLOW_UP_ACTIVE_STATUSES)):
        raise HTTPException(status_code=404, detail="跟进不存在 / Follow-up not found")
    return fu


@router.get("/follow-ups/{fu_id}", response_model=dict)
def support_follow_up_detail(fu_id: str, db: Session = Depends(get_db), staff: StaffCtx = Depends(require_staff)):
    """一条跟进 + 跟进记录（客户卡片走 GET /support/users/{id}）。收回 / 改派后原客服立即 404。
    One follow-up with its notes (the customer card is GET /support/users/{id}).
    Revoked or reassigned follow-ups are a 404 for the previous agent at once."""
    ctx = _ctx(staff)
    fu = _my_follow_up(db, ctx, fu_id)
    rows = db.query(FollowUpNote).filter(FollowUpNote.follow_up_id == fu.id).order_by(FollowUpNote.created_at.asc()).all()
    names = _names(db, {n.author_id for n in rows})
    return {"followUp": _follow_up_view(fu, db.get(User, fu.user_id)), "notes": [_note_view(n, names) for n in rows]}


@router.patch("/follow-ups/{fu_id}", response_model=dict)
@user_limiter.limit(RATE_LIMIT_SUPPORT_WRITE)
def support_follow_up_patch(
    request: Request,
    fu_id: str,
    body: FollowUpPatchIn,
    db: Session = Depends(get_db),
    staff: StaffCtx = Depends(require_staff),
):
    """切换跟进状态（纯标签，不结束跟进）/ 设置下次跟进时间。
    Change the status (a label; never closes the follow-up) or the next contact time."""
    ctx = _ctx(staff)
    fu = _my_follow_up(db, ctx, fu_id)
    fields = body.model_dump(exclude_unset=True)
    changes = {}
    if "nextContactAt" in fields:
        new = desk.naive(fields["nextContactAt"])
        changes["next"] = new.isoformat() if new else None
        fu.next_contact_at = new
    if fields.get("status") and fields["status"] != fu.status:
        if fu.status not in FOLLOW_UP_ACTIVE_STATUSES:
            raise HTTPException(status_code=409, detail="跟进已结束 / Follow-up is closed")
        changes["status"] = fields["status"]
        changes["from"] = fu.status
        fu.status = fields["status"]
        if fu.status not in FOLLOW_UP_ACTIVE_STATUSES:
            fu.closed_at = _now()
        if fu.first_contact_at is None and fu.status != "pending":
            fu.first_contact_at = _now()
    if changes:
        desk.log(db, ctx, activity_log.SUPPORT_FOLLOW_UP, user_id=fu.user_id, ref_id=fu.id,
                 data={"action": "update", **changes})
    db.commit()
    return {"followUp": _follow_up_view(fu, db.get(User, fu.user_id))}


@router.post("/follow-ups/{fu_id}/notes", response_model=dict)
@user_limiter.limit(RATE_LIMIT_SUPPORT_WRITE)
def support_follow_up_note(
    request: Request,
    fu_id: str,
    body: FollowUpNoteIn,
    db: Session = Depends(get_db),
    staff: StaffCtx = Depends(require_staff),
):
    """追加一条跟进记录（只追加、不可删改）。第一条记录的时间计入「首次联系时长」。
    Append a follow-up note (append-only); the first one sets first_contact_at."""
    ctx = _ctx(staff)
    fu = _my_follow_up(db, ctx, fu_id)
    note = FollowUpNote(follow_up_id=fu.id, author_id=ctx.user.id, channel=body.channel,
                        content=body.content.strip(), outcome=body.outcome)
    db.add(note)
    if fu.first_contact_at is None:
        fu.first_contact_at = _now()
    if fu.status == "pending":
        fu.status = "contacted"
    db.flush()
    desk.log(db, ctx, activity_log.SUPPORT_FOLLOW_UP, user_id=fu.user_id, ref_id=fu.id,
             data={"action": "note", "channel": body.channel})
    db.commit()
    return {"note": _note_view(note, _names(db, {ctx.user.id})), "followUp": _follow_up_view(fu)}


@router.get("/templates", response_model=dict)
def support_templates(
    lang: str | None = Query(default=None, max_length=8),
    db: Session = Depends(get_db),
    _staff: StaffCtx = Depends(require_staff),
):
    """快捷回复模板（只读）/ canned replies, read-only for staff."""
    q = db.query(SupportReplyTemplate)
    if lang:
        q = q.filter(or_(SupportReplyTemplate.lang == lang, SupportReplyTemplate.lang.is_(None)))
    return {"items": [_template_view(t) for t in q.order_by(SupportReplyTemplate.title).all()]}


def _require_template_writer(ctx: StaffCtx) -> None:
    """模板写权限（2026-10-28）：admin 与内部客服可新建 / 修改；外包只读。删除仍只在管理端。
    Template writes: admins and internal agents may create / edit; outsourced stay read-only.
    Deleting stays admin-only."""
    if ctx.is_outsourced:
        raise HTTPException(status_code=403, detail="外包客服不能修改快捷回复 / Outsourced agents cannot edit templates")


@router.post("/templates", response_model=dict)
@user_limiter.limit(RATE_LIMIT_SUPPORT_WRITE)
def support_template_create(
    request: Request,
    body: TemplateIn, db: Session = Depends(get_db), staff: StaffCtx = Depends(require_staff)):
    """内部客服新建快捷回复 / internal agents add a canned reply."""
    ctx = _ctx(staff)
    _require_template_writer(ctx)
    t = SupportReplyTemplate(title=body.title.strip(), body=body.body, lang=body.lang, created_by=ctx.user.id)
    db.add(t)
    db.commit()
    return {"template": _template_view(t)}


@router.patch("/templates/{tpl_id}", response_model=dict)
@user_limiter.limit(RATE_LIMIT_SUPPORT_WRITE)
def support_template_patch(
    request: Request,
    tpl_id: str, body: TemplatePatchIn, db: Session = Depends(get_db), staff: StaffCtx = Depends(require_staff)
):
    """内部客服修改快捷回复 / internal agents edit a canned reply."""
    _require_template_writer(_ctx(staff))
    return admin_support_template_patch(tpl_id, body, db)
