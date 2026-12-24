"""管理端：成员、设置、分配 / admin: members, settings, assignment"""
from __future__ import annotations

import json

from fastapi import Depends, HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.models import EmailOptOut, FOLLOW_UP_ACTIVE_STATUSES, FollowUp, SupportAction, Ticket, User
from app.services import activity_log, support_desk as desk
from app.services.audit import log_change
from app.services.deps import StaffCtx, require_admin, staff_ctx_for
from app.services.settings_store import (
    SUPPORT_DEFAULTS, get_support_settings, invalidate_support_cache, save_support_settings,
)
from .common import (
    AssignIn, CheckIn, MemberPatchIn, SupportSettingsIn, _follow_up_view, admin_router,
)


# ─────────────────────────────────────────────────────────────────────────────
# admin：客服管理 / admin: support management
# ─────────────────────────────────────────────────────────────────────────────
def _admin_ctx(admin: User) -> StaffCtx:
    return staff_ctx_for(admin)


def _active_staff(db: Session, user_id: str) -> User:
    u = db.get(User, user_id)
    if u is None or u.role not in ("support", "admin") or u.disabled_at is not None:
        raise HTTPException(status_code=400, detail="只能分配给在岗的客服或管理员 / Assignee must be active staff")
    return u


@admin_router.get("/members", response_model=dict)
def admin_support_members(db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    """客服成员：tier、每日查看上限（含生效值）、在岗 / 停用、名下进行中工单与跟进数、今日查看电话次数。
    Support members with tier, reveal limit (and effective value), status, open
    tickets, active follow-ups and today's reveals."""
    members = db.query(User).filter(User.role == "support").order_by(User.created_at).all()
    ids = [m.id for m in members]
    tickets = dict(
        db.query(Ticket.assignee_id, func.count(Ticket.id))
        .filter(Ticket.assignee_id.in_(ids), Ticket.status != "closed")
        .group_by(Ticket.assignee_id).all()
    ) if ids else {}
    fus = dict(
        db.query(FollowUp.assignee_id, func.count(FollowUp.id))
        .filter(FollowUp.assignee_id.in_(ids), FollowUp.status.in_(FOLLOW_UP_ACTIVE_STATUSES))
        .group_by(FollowUp.assignee_id).all()
    ) if ids else {}
    start = desk.day_start()
    reveals = dict(
        db.query(SupportAction.actor_id, func.count(SupportAction.id))
        .filter(SupportAction.actor_id.in_(ids), SupportAction.kind == desk.ACT_REVEAL,
                SupportAction.created_at >= start)
        .group_by(SupportAction.actor_id).all()
    ) if ids else {}
    default_limit = get_support_settings(db)["support_outsourced_reveal_daily"]
    return {"items": [
        {
            "id": m.id, "email": m.email, "nickname": m.nickname,
            "tier": m.support_tier, "effectiveTier": staff_ctx_for(m).tier,
            "revealLimit": m.support_reveal_limit,
            "effectiveRevealLimit": m.support_reveal_limit if m.support_reveal_limit is not None else default_limit,
            "disabled": m.disabled_at is not None,
            "openTickets": tickets.get(m.id, 0),
            "activeFollowUps": fus.get(m.id, 0),
            "revealsToday": reveals.get(m.id, 0),
            "lastActiveAt": m.last_active_at,
        }
        for m in members
    ]}


@admin_router.patch("/members/{user_id}", response_model=dict)
def admin_support_member_patch(
    user_id: str,
    body: MemberPatchIn,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """改客服 tier / 每日查看上限（null = 用全局默认），各写一条审计。设为客服本身走
    PATCH /admin/users/{id}（role=support）。
    Change a member's tier / daily reveal limit (null = global default), audited.
    Making someone support goes through PATCH /admin/users/{id}."""
    m = db.get(User, user_id)
    if m is None or m.role != "support":
        raise HTTPException(status_code=404, detail="客服不存在 / Support member not found")
    fields = body.model_dump(exclude_unset=True)
    if "tier" in fields:
        log_change(db, admin.id, m.id, "support_tier", m.support_tier, fields["tier"])
        m.support_tier = fields["tier"]
    if "revealLimit" in fields:
        log_change(db, admin.id, m.id, "support_reveal_limit", m.support_reveal_limit, fields["revealLimit"])
        m.support_reveal_limit = fields["revealLimit"]
    db.commit()
    return {"id": m.id, "tier": m.support_tier, "revealLimit": m.support_reveal_limit}


@admin_router.get("/settings", response_model=dict)
def admin_support_settings(db: Session = Depends(get_db)):
    """客服台设置 / support-desk settings."""
    return get_support_settings(db)


@admin_router.put("/settings", response_model=dict)
def admin_support_settings_put(
    body: SupportSettingsIn,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """改客服台设置，逐键审计（setting:support:<key>）/ update settings, audited per key."""
    old = get_support_settings(db)
    new = {k: v for k, v in body.model_dump(exclude_unset=True).items() if v is not None and k in SUPPORT_DEFAULTS}
    for k, v in new.items():
        if old.get(k) != v:
            log_change(db, admin.id, admin.id, f"setting:support:{k}", json.dumps(old.get(k)), json.dumps(v))
    save_support_settings(db, new)
    db.commit()
    invalidate_support_cache()
    return get_support_settings(db)


def _assign_blockers(db: Session, user_ids: list[str]) -> dict[str, dict]:
    """每个用户的分配阻碍：doNotContact / activeFollowUp（硬拦截）、optedOut（警告）、missing。
    Per-user assignment blockers: doNotContact / activeFollowUp (hard), optedOut (warning)."""
    users = {u.id: u for u in db.query(User).filter(User.id.in_(user_ids)).all()}
    opted = {r[0] for r in db.query(EmailOptOut.user_id).filter(EmailOptOut.user_id.in_(user_ids)).all()}
    active = {
        r[0]: r[1] for r in db.query(FollowUp.user_id, FollowUp.assignee_id)
        .filter(FollowUp.user_id.in_(user_ids), FollowUp.status.in_(FOLLOW_UP_ACTIVE_STATUSES)).all()
    }
    out = {}
    for uid in user_ids:
        u = users.get(uid)
        out[uid] = {
            "userId": uid,
            "missing": u is None,
            "doNotContact": bool(u is not None and u.do_not_contact_at is not None),
            "optedOut": uid in opted,
            "activeFollowUp": uid in active,
            "activeAssigneeId": active.get(uid),
            "staff": bool(u is not None and u.role in ("support", "admin")),
        }
    return out


@admin_router.post("/follow-ups/check", response_model=dict)
def admin_follow_up_check(body: CheckIn, db: Session = Depends(get_db)):
    """分配前预检：哪些人会被排除 / 需要警告（设计 §5.2）。
    Pre-flight for assignment: who is excluded or warned (design §5.2)."""
    ids = list(dict.fromkeys(body.userIds))
    return {"items": list(_assign_blockers(db, ids).values())}


@admin_router.post("/follow-ups", response_model=dict)
def admin_follow_up_assign(body: AssignIn, db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    """批量分配跟进。排除：用户不存在、工作人员本人、已要求勿扰、已有进行中跟进；退订推广邮件的
    默认排除，includeOptedOut=true 才分配。默认不设截止，传了 expiresAt 才有。
    Bulk-assign follow-ups. Excluded: missing users, staff, do-not-contact, an
    existing active follow-up; email opt-outs unless includeOptedOut. No deadline
    by default; one is set only when expiresAt is given."""
    ctx = _admin_ctx(admin)
    assignee = _active_staff(db, body.assigneeId)
    ids = list(dict.fromkeys(body.userIds))
    blockers = _assign_blockers(db, ids)
    # 默认不设期限（用户 2026-10-17：不需要标记时间）；传了 expiresAt 才有。
    # No deadline by default (owner, 2026-10-17); only set when expiresAt is given.
    expires = desk.naive(body.expiresAt)
    created, skipped = [], []
    for uid in ids:
        b = blockers[uid]
        reason = (
            "missing" if b["missing"] else
            "staff" if b["staff"] else
            "do_not_contact" if b["doNotContact"] else
            "active_follow_up" if b["activeFollowUp"] else
            "opted_out" if (b["optedOut"] and not body.includeOptedOut) else None
        )
        if reason:
            skipped.append({"userId": uid, "reason": reason})
            continue
        fu = FollowUp(
            user_id=uid, assignee_id=assignee.id, assigned_by=admin.id, goal=body.goal,
            priority=body.priority, note=body.note, status="pending",
            next_contact_at=desk.naive(body.nextContactAt), expires_at=expires,
        )
        db.add(fu)
        db.flush()
        desk.log(db, ctx, activity_log.SUPPORT_FOLLOW_UP, user_id=uid, ref_id=fu.id,
                 data={"action": "assign", "to": assignee.id, "goal": body.goal})
        created.append(fu)
    db.commit()
    return {"created": [_follow_up_view(f) for f in created], "skipped": skipped}
