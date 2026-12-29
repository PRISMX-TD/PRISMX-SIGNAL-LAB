"""管理端：审批、转化、业绩、快捷回复 / admin: approvals, conversions, stats, canned replies"""
from __future__ import annotations

from datetime import date, datetime, timedelta

from fastapi import Depends, HTTPException, Query
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.models import (
    Conversion, FOLLOW_UP_ACTIVE_STATUSES, FollowUp, FollowUpNote, MT5Account,
    SupportReplyTemplate, SupportRequest, User,
)
from app.services import activity_log, conversions, support_desk as desk
from app.services.deps import require_admin, staff_ctx_for
from app.services.notification_feed import KIND_SUPPORT_REMINDER
from .common import (
    ConversionReviewIn, ManualConversionIn, ReviewIn, STALE_DAYS, TemplateIn, TemplatePatchIn,
    _conversion_view, _loads, _names, _now, _request_view, _template_view, admin_router,
)
from .customer import apply_comp_days
from .admin import _active_staff, _admin_ctx
from .admin_follow import _last_note_sq


@admin_router.get("/requests", response_model=dict)
def admin_support_requests(
    status: str | None = Query(default="pending"),
    kind: str | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
):
    """待审批（默认 pending）：comp_days / follow_up / conversion_manual。
    The approval queue (pending by default)."""
    q = db.query(SupportRequest)
    if status and status != "all":
        q = q.filter(SupportRequest.status == status)
    if kind:
        q = q.filter(SupportRequest.kind == kind)
    rows = q.order_by(SupportRequest.created_at.desc()).offset(offset).limit(limit).all()
    names = _names(db, {r.requester_id for r in rows} | {r.target_user_id for r in rows})
    items = []
    for r in rows:
        v = _request_view(r, names)
        v["targetName"] = names.get(r.target_user_id)
        items.append(v)
    return {"items": items}


def _pending_request(db: Session, req_id: str) -> SupportRequest:
    # 锁行再看状态：两个管理员同时点，后到的看到「已处理」/ lock, so the second of two clicks sees it reviewed
    req = (db.query(SupportRequest).filter(SupportRequest.id == req_id)
           .with_for_update().populate_existing().first())
    if req is None:
        raise HTTPException(status_code=404, detail="申请不存在 / Request not found")
    if req.status != "pending":
        raise HTTPException(status_code=409, detail="申请已处理 / Request already reviewed")
    return req


@admin_router.post("/requests/{req_id}/approve", response_model=dict)
def admin_support_request_approve(
    req_id: str,
    body: ReviewIn,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """批准申请并执行：comp_days → 按天数补偿；follow_up → 生成跟进给申请人；conversion_manual →
    记一条手动 mt5_real（confirmed，归属申请人）。
    Approve and execute: comp_days applies the days; follow_up creates the
    follow-up for the requester; conversion_manual records a confirmed manual
    mt5_real credited to the requester."""
    ctx = _admin_ctx(admin)
    req = _pending_request(db, req_id)
    payload = _loads(req.payload)
    target = db.get(User, req.target_user_id)
    if target is None:
        raise HTTPException(status_code=404, detail="用户不存在 / User not found")
    result: dict = {}
    if req.kind == "comp_days":
        days = int(payload.get("days") or 0)
        if days <= 0:
            raise HTTPException(status_code=400, detail="天数无效 / Invalid days")
        # 审计记在申请人名下还是审批人名下？记审批人：是他拍板生效的。
        # Audited under the approver: their decision is what made it take effect.
        result["planExpiresAt"] = apply_comp_days(db, admin.id, target, days)
    elif req.kind == "follow_up":
        if target.do_not_contact_at is not None:
            raise HTTPException(status_code=409, detail="用户已要求不再联系 / The user asked not to be contacted")
        if conversions.active_follow_up(db, target.id) is not None:
            raise HTTPException(status_code=409, detail="该用户已有进行中的跟进 / User already has an active follow-up")
        assignee = _active_staff(db, req.requester_id)
        fu = FollowUp(
            user_id=target.id, assignee_id=assignee.id, assigned_by=admin.id,
            goal=payload.get("goal") if payload.get("goal") in desk.FOLLOW_UP_GOALS else "revisit",
            priority="normal", note=payload.get("note"), status="pending",
            expires_at=None,
        )
        db.add(fu)
        db.flush()
        result["followUpId"] = fu.id
        desk.log(db, ctx, activity_log.SUPPORT_FOLLOW_UP, user_id=target.id, ref_id=fu.id,
                 data={"action": "assign", "to": assignee.id, "goal": fu.goal, "request": req.id})
    elif req.kind == "conversion_manual":
        fu = db.query(FollowUp).filter(
            FollowUp.user_id == target.id, FollowUp.assignee_id == req.requester_id,
            FollowUp.status.in_(FOLLOW_UP_ACTIVE_STATUSES),
        ).first()
        conv = conversions.record(
            db, target.id, conversions.KIND_MT5_REAL,
            dedupe_key=conversions.mt5_key(payload.get("login"), payload.get("server")),
            detail={"login": payload.get("login"), "server": payload.get("server"), "request": req.id},
            source=conversions.SOURCE_MANUAL, status=conversions.STATUS_CONFIRMED,
            credited_to=req.requester_id, follow_up_id=fu.id if fu else None,
        )
        if conv is not None:
            conversions.apply_follow_up_conversion(fu, conversions.KIND_MT5_REAL, conversions.STATUS_CONFIRMED)
        result["conversionId"] = conv.id if conv else None
    else:
        raise HTTPException(status_code=400, detail="未知申请类型 / Unknown request kind")
    req.status = "approved"
    req.reviewer_id = admin.id
    req.reviewed_at = _now()
    req.note = body.note
    desk.log(db, ctx, activity_log.SUPPORT_ACTION, user_id=target.id, ref_id=req.id,
             data={"action": "approve", "kind": req.kind})
    ids = desk.notify(db, [req.requester_id], KIND_SUPPORT_REMINDER,
                      f"申请已批准 / approved · {req.kind}", "/support-desk", req.id)
    db.commit()
    desk.flush_ws(ids)
    return {"request": _request_view(req), "result": result}


@admin_router.post("/requests/{req_id}/reject", response_model=dict)
def admin_support_request_reject(
    req_id: str,
    body: ReviewIn,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """驳回申请 / reject a request."""
    ctx = _admin_ctx(admin)
    req = _pending_request(db, req_id)
    req.status = "rejected"
    req.reviewer_id = admin.id
    req.reviewed_at = _now()
    req.note = body.note
    desk.log(db, ctx, activity_log.SUPPORT_ACTION, user_id=req.target_user_id, ref_id=req.id,
             data={"action": "reject", "kind": req.kind})
    ids = desk.notify(db, [req.requester_id], KIND_SUPPORT_REMINDER,
                      f"申请被驳回 / rejected · {req.kind}", "/support-desk", req.id)
    db.commit()
    desk.flush_ws(ids)
    return {"request": _request_view(req)}


@admin_router.get("/conversions", response_model=dict)
def admin_support_conversions(
    status: str | None = Query(default=None),
    kind: str | None = Query(default=None),
    creditedTo: str | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
):
    """转化列表（如 status=pending_review 是待审核的自报实盘）/ conversions, e.g. pending_review."""
    q = db.query(Conversion)
    if status:
        q = q.filter(Conversion.status == status)
    if kind:
        q = q.filter(Conversion.kind == kind)
    if creditedTo:
        q = q.filter(Conversion.credited_to == creditedTo)
    rows = q.order_by(Conversion.created_at.desc()).offset(offset).limit(limit).all()
    # 审核要看清「这是谁、哪个号、凭什么待审、批了记给谁」（2026-11-27）：补邮箱、
    # 关联跟进（目标 + 客服）、同一 login 的账号现状（各通道、余额、最后在线、券商组名是否已确认实盘）。
    # Reviewers need who / which account / why pending / who gets credit: add the email,
    # the linked follow-up, and the live state of every row with that login.
    fu_ids = {c.follow_up_id for c in rows if c.follow_up_id}
    fus = {f.id: f for f in db.query(FollowUp).filter(FollowUp.id.in_(fu_ids)).all()} if fu_ids else {}
    names = _names(db, {c.user_id for c in rows} | {c.credited_to for c in rows}
                   | {f.assignee_id for f in fus.values()})
    user_ids = {c.user_id for c in rows}
    emails = {u.id: u.email for u in db.query(User.id, User.email).filter(User.id.in_(user_ids)).all()} if user_ids else {}
    accts: dict[tuple[str, str], list[MT5Account]] = {}
    if user_ids and any(c.kind == conversions.KIND_MT5_REAL for c in rows):
        for a in db.query(MT5Account).filter(MT5Account.user_id.in_(user_ids)).all():
            accts.setdefault((a.user_id, str(a.login)), []).append(a)
    items = []
    for c in rows:
        v = _conversion_view(c, None)
        v["userName"] = names.get(c.user_id)
        v["userEmail"] = emails.get(c.user_id)
        v["creditedName"] = names.get(c.credited_to)
        fu = fus.get(c.follow_up_id) if c.follow_up_id else None
        v["followUp"] = ({"goal": fu.goal, "status": fu.status, "assigneeName": names.get(fu.assignee_id)}
                         if fu is not None else None)
        login = str((v.get("detail") or {}).get("login") or "")
        same = accts.get((c.user_id, login), []) if c.kind == conversions.KIND_MT5_REAL and login else []
        if same:
            beats = [a.last_heartbeat for a in same if a.last_heartbeat]
            # 直连行的余额是券商那边读到的，优先 / the gateway row's balance comes from the broker
            main = max(same, key=lambda a: (a.source == "gateway", a.balance is not None, a.last_heartbeat or datetime.min))
            v["account"] = {
                "channels": sorted({a.source or "bridge" for a in same}),
                "balance": main.balance,
                "equity": main.equity,
                "currency": main.account_currency,
                "lastHeartbeat": max(beats) if beats else None,
                # 网关按券商组名判的实盘 = 已被券商侧证实 / a gateway row typed by broker group
                "brokerConfirmed": any(a.source == "gateway" and a.trade_mode_source == "group" for a in same),
            }
        else:
            v["account"] = None
        items.append(v)
    return {"items": items}


@admin_router.post("/conversions/{conv_id}/review", response_model=dict)
def admin_support_conversion_review(
    conv_id: str,
    body: ConversionReviewIn,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """审核一条 pending_review 的转化：通过 → confirmed（关联跟进目标匹配则转 converted）；驳回 → rejected。
    Review a pending conversion: approve -> confirmed (a matching follow-up converts); reject -> rejected."""
    ctx = _admin_ctx(admin)
    c = db.get(Conversion, conv_id)
    if c is None:
        raise HTTPException(status_code=404, detail="转化不存在 / Conversion not found")
    if c.status != conversions.STATUS_PENDING:
        raise HTTPException(status_code=409, detail="该转化不在待审核状态 / Not pending review")
    c.status = conversions.STATUS_CONFIRMED if body.approve else conversions.STATUS_REJECTED
    c.reviewed_by = admin.id
    if body.approve and c.follow_up_id:
        conversions.apply_follow_up_conversion(db.get(FollowUp, c.follow_up_id), c.kind, c.status)
    desk.log(db, ctx, activity_log.SUPPORT_ACTION, user_id=c.user_id, ref_id=c.id,
             data={"action": "conversion_review", "approve": body.approve, "note": body.note})
    db.commit()
    return {"conversion": _conversion_view(c, None)}


@admin_router.post("/conversions", response_model=dict)
def admin_support_conversion_create(
    body: ManualConversionIn,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """admin 补录转化（mt5_real 需服务器 + 账号；signallab_paid 每人一次）。已存在同键 → 409。
    Admin back-fills a conversion (mt5_real needs server + login; paid is once per user)."""
    ctx = _admin_ctx(admin)
    target = db.get(User, body.userId)
    if target is None:
        raise HTTPException(status_code=404, detail="用户不存在 / User not found")
    if body.creditedTo:
        _active_staff(db, body.creditedTo)
    key = ""
    if body.kind == conversions.KIND_MT5_REAL:
        if not body.server or not body.login:
            raise HTTPException(status_code=422, detail="请填写服务器和账号 / server and login are required")
        key = conversions.mt5_key(body.login.strip(), body.server.strip())
    fu = None
    if body.creditedTo:
        fu = db.query(FollowUp).filter(
            FollowUp.user_id == target.id, FollowUp.assignee_id == body.creditedTo,
            FollowUp.status.in_(FOLLOW_UP_ACTIVE_STATUSES),
        ).first()
    # 不指定归属时 record 自己按「当前进行中的跟进」归属 / no creditedTo -> record's own attribution
    conv = conversions.record(
        db, target.id, body.kind, dedupe_key=key,
        detail={"server": body.server, "login": body.login, "note": body.note, "by": admin.id},
        source=conversions.SOURCE_MANUAL, status=conversions.STATUS_CONFIRMED,
        credited_to=body.creditedTo, follow_up_id=fu.id if fu else None,
    )
    if conv is None:
        raise HTTPException(status_code=409, detail="该转化已存在 / Conversion already recorded")
    if fu is not None:
        conversions.apply_follow_up_conversion(fu, body.kind, conversions.STATUS_CONFIRMED)
    desk.log(db, ctx, activity_log.SUPPORT_ACTION, user_id=target.id, ref_id=conv.id,
             data={"action": "conversion_manual", "kind": body.kind})
    db.commit()
    return {"conversion": _conversion_view(conv, None)}


@admin_router.get("/stats", response_model=dict)
def admin_support_stats(
    start: date | None = Query(default=None),
    end: date | None = Query(default=None),
    db: Session = Depends(get_db),
):
    """业绩看板：按客服 × 时间段（按分配时间 / 转化时间落在 [start, end] 的 STATS_TZ 自然日）。
    只给数量：分配数、已联系、有意向、已转化跟进、转化数（分 kind，只算 confirmed）、转化率、
    平均首次联系时长（小时）。不含任何金额。
    Performance per agent over [start, end] (STATS_TZ days, by assignment time /
    conversion time). Counts only — never amounts."""
    from app.services.stats_time import day_start_utc, today

    end = end or today()
    start = start or (end - timedelta(days=29))
    if start > end:
        raise HTTPException(status_code=422, detail="开始日期晚于结束日期 / start is after end")
    lo = desk.naive(day_start_utc(start))
    hi = desk.naive(day_start_utc(end + timedelta(days=1)))
    staff = db.query(User).filter(User.role.in_(("support", "admin"))).all()
    fus = db.query(FollowUp).filter(FollowUp.created_at >= lo, FollowUp.created_at < hi).all()
    convs = (
        db.query(Conversion)
        .filter(Conversion.credited_to.isnot(None), Conversion.status == conversions.STATUS_CONFIRMED,
                Conversion.created_at >= lo, Conversion.created_at < hi)
        .all()
    )
    contacted_states = {"contacted", "interested", "converted", "no_interest", "unreachable"}
    rows = {}
    for u in staff:
        rows[u.id] = {
            "staffId": u.id, "nickname": u.nickname, "email": u.email, "role": u.role,
            "tier": staff_ctx_for(u).tier,
            "assigned": 0, "contacted": 0, "interested": 0, "convertedFollowUps": 0,
            "conversions": {k: 0 for k in conversions.KINDS},
            "conversionRate": None, "avgFirstContactHours": None, "_fc": [],
        }
    for f in fus:
        r = rows.get(f.assignee_id)
        if r is None:
            continue
        r["assigned"] += 1
        if f.first_contact_at is not None or f.status in contacted_states:
            r["contacted"] += 1
        if f.status in ("interested", "converted"):
            r["interested"] += 1
        if f.status == "converted":
            r["convertedFollowUps"] += 1
        if f.first_contact_at is not None and f.created_at is not None:
            r["_fc"].append((desk.naive(f.first_contact_at) - desk.naive(f.created_at)).total_seconds() / 3600)
    for c in convs:
        r = rows.get(c.credited_to)
        if r is not None and c.kind in r["conversions"]:
            r["conversions"][c.kind] += 1
    out = []
    for r in rows.values():
        fc = r.pop("_fc")
        if r["assigned"]:
            r["conversionRate"] = round(r["convertedFollowUps"] / r["assigned"], 4)
        if fc:
            r["avgFirstContactHours"] = round(sum(fc) / len(fc), 2)
        if r["role"] == "admin" and not r["assigned"] and not any(r["conversions"].values()):
            continue  # 没参与跟进的管理员不占行 / admins with no desk work are omitted
        out.append(r)
    out.sort(key=lambda r: (-sum(r["conversions"].values()), -r["assigned"]))
    return {"start": start.isoformat(), "end": end.isoformat(), "items": out}


@admin_router.get("/progress", response_model=dict)
def admin_support_progress(db: Session = Depends(get_db)):
    """跟进进度（按人）：每位客服（以及名下有进行中跟进的其他人，如管理员）当前进行中的跟进数与
    状态分布、停滞数（STALE_DAYS 天没有新记录）、近 7 天自己写的记录数、最近一次写记录的时间；
    外加全站合计。停用的客服只在仍有进行中跟进或近 7 天有记录时列出。全部是分组查询，不逐人查。
    Follow-up progress per person: every support agent (plus anyone else, e.g. an
    admin, holding active follow-ups) with active count and status distribution,
    stale count (no note for STALE_DAYS days), notes they wrote in the last 7 days
    and their latest note time, plus site-wide totals. Disabled agents appear only
    while they still hold active follow-ups or wrote notes in 7 days. Grouped
    queries only — no per-agent query loops."""
    now = _now()
    cutoff = now - timedelta(days=STALE_DAYS)
    week_ago = now - timedelta(days=7)
    is_active = FollowUp.status.in_(FOLLOW_UP_ACTIVE_STATUSES)
    dist: dict[str, dict[str, int]] = {}
    for assignee, st, n in (
        db.query(FollowUp.assignee_id, FollowUp.status, func.count(FollowUp.id))
        .filter(is_active)
        .group_by(FollowUp.assignee_id, FollowUp.status)
        .all()
    ):
        if n:
            dist.setdefault(assignee, {})[st] = n
    last = _last_note_sq()
    stale = dict(
        db.query(FollowUp.assignee_id, func.count(FollowUp.id))
        .outerjoin(last, last.c.fu_id == FollowUp.id)
        .filter(is_active, func.coalesce(last.c.last_at, FollowUp.created_at) < cutoff)
        .group_by(FollowUp.assignee_id)
        .all()
    )
    notes7 = dict(
        db.query(FollowUpNote.author_id, func.count(FollowUpNote.id))
        .filter(FollowUpNote.created_at >= week_ago)
        .group_by(FollowUpNote.author_id)
        .all()
    )
    # 行：全部客服 + 名下有进行中跟进的其他人 / rows: every agent plus other active assignees
    people = {u.id: u for u in db.query(User).filter(User.role == "support").all()}
    extra = set(dist) - set(people)
    if extra:
        people.update({u.id: u for u in db.query(User).filter(User.id.in_(extra)).all()})
    last_note = dict(
        db.query(FollowUpNote.author_id, func.max(FollowUpNote.created_at))
        .filter(FollowUpNote.author_id.in_(list(people)))
        .group_by(FollowUpNote.author_id)
        .all()
    ) if people else {}
    items = []
    for u in people.values():
        d = dist.get(u.id, {})
        active = sum(d.values())
        disabled = u.disabled_at is not None
        if u.role == "support" and disabled and not active and not notes7.get(u.id):
            continue  # 停用且已无工作的客服不占行 / disabled agents with no work left are omitted
        items.append({
            "staffId": u.id, "nickname": u.nickname, "email": u.email, "role": u.role,
            "tier": staff_ctx_for(u).tier, "disabled": disabled,
            "active": active, "distribution": d, "stale": stale.get(u.id, 0),
            "notes7d": notes7.get(u.id, 0), "lastNoteAt": last_note.get(u.id),
        })
    items.sort(key=lambda r: (r["disabled"], -r["active"], -r["notes7d"],
                              (r["nickname"] or r["email"] or "").lower()))
    return {
        "staleDays": STALE_DAYS,
        "totals": {
            "active": sum(sum(d.values()) for d in dist.values()),
            "stale": sum(stale.values()),
            "notes7d": sum(notes7.values()),
            "pending": sum(d.get("pending", 0) for d in dist.values()),
        },
        "items": items,
    }


@admin_router.get("/templates", response_model=dict)
def admin_support_templates(db: Session = Depends(get_db)):
    return {"items": [_template_view(t) for t in db.query(SupportReplyTemplate).order_by(SupportReplyTemplate.title).all()]}


@admin_router.post("/templates", response_model=dict)
def admin_support_template_create(body: TemplateIn, db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    t = SupportReplyTemplate(title=body.title.strip(), body=body.body, lang=body.lang, created_by=admin.id)
    db.add(t)
    db.commit()
    return {"template": _template_view(t)}


@admin_router.patch("/templates/{tpl_id}", response_model=dict)
def admin_support_template_patch(tpl_id: str, body: TemplatePatchIn, db: Session = Depends(get_db)):
    t = db.get(SupportReplyTemplate, tpl_id)
    if t is None:
        raise HTTPException(status_code=404, detail="模板不存在 / Template not found")
    fields = body.model_dump(exclude_unset=True)
    if fields.get("title"):
        t.title = fields["title"].strip()
    if fields.get("body"):
        t.body = fields["body"]
    if "lang" in fields:
        t.lang = fields["lang"]
    t.updated_at = _now()
    db.commit()
    return {"template": _template_view(t)}


@admin_router.delete("/templates/{tpl_id}", response_model=dict)
def admin_support_template_delete(tpl_id: str, db: Session = Depends(get_db)):
    t = db.get(SupportReplyTemplate, tpl_id)
    if t is None:
        raise HTTPException(status_code=404, detail="模板不存在 / Template not found")
    db.delete(t)
    db.commit()
    return {"ok": True}
