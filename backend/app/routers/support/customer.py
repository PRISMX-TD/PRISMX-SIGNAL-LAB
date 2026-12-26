"""查客户和对客户的操作 / finding a customer and acting on them"""
from __future__ import annotations

import json
from datetime import date, datetime, timedelta

from fastapi import BackgroundTasks, Depends, HTTPException, Query, Request
from sqlalchemy import and_, func, or_
from sqlalchemy.orm import Session

from app.core.database import get_db, release_connection
from app.core.rate_limit import hit_limit
from app.core.strategy_limits import user_limiter
from app.models import (
    Conversion, FOLLOW_UP_ACTIVE_STATUSES, FollowUp, FollowUpNote, MT5Account, SupportAction,
    SupportRequest, Ticket, TicketReply, User,
)
from app.services import activity_log, support_desk as desk
from app.services.audit import log_change
from app.services.deps import StaffCtx, is_account_online, require_staff, staff_ctx_for
from app.services.notification_feed import (
    KIND_SUPPORT_ALERT, KIND_TICKET_REPLY, create_notification, notify_ws,
)
from app.services.settings_store import get_support_settings
from app.services.support_view import serialize_customer
from app.services.user_activity import recent_activity
from .common import (
    CompDaysIn, ConversionRequestIn, FollowUpRequestIn, MessageIn, PAGE_MAX,
    RATE_LIMIT_SUPPORT_SEND, RATE_LIMIT_SUPPORT_WRITE, ReasonIn, UnbindIn, _conversion_view,
    _follow_up_view, _loads, _names, _note_view, _now, _request_view, logger, router,
)


def _reveal_limit(db: Session, user: User) -> int:
    if user.support_reveal_limit is not None:
        return user.support_reveal_limit
    return get_support_settings(db)["support_outsourced_reveal_daily"]


# ─────────────────────────────────────────────────────────────────────────────
# 可见范围（设计 §2.4）/ visibility (design §2.4)
# ─────────────────────────────────────────────────────────────────────────────
def _my_active_follow_up(db: Session, ctx: StaffCtx, user_id: str) -> FollowUp | None:
    q = db.query(FollowUp).filter(FollowUp.user_id == user_id, FollowUp.status.in_(FOLLOW_UP_ACTIVE_STATUSES))
    if not ctx.is_admin:
        q = q.filter(FollowUp.assignee_id == ctx.user.id)
    return q.first()


def _has_ticket(db: Session, user_id: str) -> bool:
    """「工单相关」：这个人提交过工单（客服处理工单时可看提交人卡片）。客服发起的「客服来信」
    （category=follow_up）不算——否则给任何人发一封信就能永久看到他。
    Ticket-related: the user has submitted a ticket. Staff-initiated follow_up
    letters don't count, or messaging anyone would grant permanent visibility."""
    return (
        db.query(Ticket.id)
        .filter(Ticket.user_id == user_id, Ticket.category != "follow_up")
        .first()
        is not None
    )


def _visible_user(db: Session, ctx: StaffCtx, user_id: str) -> tuple[User, FollowUp | None]:
    """取一个调用者有权看的用户，否则 404（不区分「不存在」与「看不到」）。
    admin：任何人。客服：① 分配给自己且进行中的跟进用户；② 提交过工单的用户。
    Fetch a user the caller may see, else 404 (not-found and not-visible look the
    same). Admins see anyone; agents see their active follow-ups and ticket submitters."""
    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=404, detail="用户不存在 / User not found")
    # 客服不能查看/操作其他员工（admin / support）账号——哪怕对方提交过工单；自己除外。
    # Agents can't view/act on other staff accounts (admin/support), even if they
    # filed a ticket; their own account is the only exception.
    if not ctx.is_admin and user.role in ("admin", "support") and user.id != ctx.user.id:
        raise HTTPException(status_code=404, detail="用户不存在 / User not found")
    fu = _my_active_follow_up(db, ctx, user.id)
    if ctx.is_admin or fu is not None or _has_ticket(db, user.id):
        return user, fu
    raise HTTPException(status_code=404, detail="用户不存在 / User not found")


def _ctx(ctx) -> StaffCtx:
    return ctx if isinstance(ctx, StaffCtx) else staff_ctx_for(ctx)


# ─────────────────────────────────────────────────────────────────────────────
# 客服工作台 / staff workbench
# ─────────────────────────────────────────────────────────────────────────────
@router.get("/me", response_model=dict)
def support_me(db: Session = Depends(get_db), staff: StaffCtx = Depends(require_staff)):
    """当前工作人员的身份、tier、今日查看完整电话的用量（外包），以及水印文字。
    The caller's identity, tier, today's phone-reveal usage (outsourced) and watermark text."""
    ctx = _ctx(staff)
    u = ctx.user
    limit = _reveal_limit(db, u) if ctx.is_outsourced else None
    used = desk.count_actions(db, u.id, desk.ACT_REVEAL, desk.day_start()) if ctx.is_outsourced else None
    return {
        "id": u.id,
        "nickname": u.nickname,
        "email": u.email,
        "role": u.role,
        "isAdmin": ctx.is_admin,
        "tier": ctx.tier,
        "revealLimit": limit,
        "revealsToday": used,
        # 外包页面的半透明水印：昵称（没有则邮箱前缀）+ 日期 / watermark for outsourced pages
        "watermark": f"{u.nickname or u.email.split('@')[0]} · {date.today().isoformat()}" if ctx.is_outsourced else None,
        "settings": {"compDaysMax": get_support_settings(db)["support_comp_days_max"]},
    }


@router.get("/search", response_model=dict)
def support_search(
    q: str = Query(min_length=1, max_length=200),
    db: Session = Depends(get_db),
    staff: StaffCtx = Depends(require_staff),
):
    """按「精确邮箱 / 用户 ID / 工单号」找人（设计 §2.4），只回调用者有权看的人；不支持模糊、不支持
    翻页浏览。每次搜索都记日志。
    Exact lookup by email / user id / ticket id, returning only users the caller
    may see. No fuzzy matching, no browsing; every search is logged."""
    ctx = _ctx(staff)
    # 精确搜索能当「这个完整邮箱是不是某位客户」的判定器（外包客服看到的邮箱是打码的），
    # 所以按人限流，并和查看卡片一样计数告警（2026-11-10 Strix 扫描）。admin 不限。
    # Exact search doubles as an oracle for masked emails, so it is rate-limited per agent
    # and counted toward the same hourly alert as card views. Admins are exempt.
    if not ctx.is_admin and not hit_limit(SEARCH_RATE_LIMIT, "support_search", ctx.user.id):
        raise HTTPException(status_code=429, detail="搜索太频繁，请稍后再试 / Too many searches, try again later")
    term = q.strip()
    found: list[User] = []
    by_email = db.query(User).filter(func.lower(User.email) == term.lower()).first()
    if by_email:
        found.append(by_email)
    by_id = db.get(User, term)
    if by_id and by_id not in found:
        found.append(by_id)
    t = db.get(Ticket, term)
    if t is not None:
        owner = db.get(User, t.user_id)
        if owner and owner not in found:
            found.append(owner)
    results = []
    for u in found:
        try:
            _visible_user(db, ctx, u.id)
        except HTTPException:
            continue
        results.append(serialize_customer(db, u, ctx))
    desk.record_action(db, ctx.user.id, desk.ACT_SEARCH, None, {"hits": len(results)})
    # 搜索词可能是邮箱（个人信息），日志只留长度与是否命中 / log the term's length, not the term
    desk.log(db, ctx, activity_log.SUPPORT_SEARCH, data={"len": len(term), "hits": len(results)})
    alerted = desk.check_anomaly(db, ctx, desk.ACT_SEARCH)
    db.commit()
    desk.flush_ws(alerted)
    return {"results": results}


@router.get("/users/{user_id}", response_model=dict)
def support_customer(user_id: str, db: Session = Depends(get_db), staff: StaffCtx = Depends(require_staff)):
    """客户卡片：按权限表脱敏的用户信息 + 我的跟进 + 跟进记录 + 转化时间线 + 工单 + 开户链接。
    每次查看记日志、计数（1 小时超过阈值通知 admin）。
    The customer card, permission-filtered, plus my follow-up, its notes, the
    conversion timeline and tickets. Every view is logged and counted."""
    ctx = _ctx(staff)
    user, fu = _visible_user(db, ctx, user_id)
    card = serialize_customer(db, user, ctx)
    notes = []
    if fu is not None:
        rows = (
            db.query(FollowUpNote)
            .filter(FollowUpNote.follow_up_id == fu.id)
            .order_by(FollowUpNote.created_at.asc())
            .all()
        )
        names = _names(db, {n.author_id for n in rows})
        notes = [_note_view(n, names) for n in rows]
    convs = (
        db.query(Conversion)
        .filter(Conversion.user_id == user.id)
        .order_by(Conversion.created_at.asc())
        .all()
    )
    tickets = (
        db.query(Ticket)
        .filter(Ticket.user_id == user.id)
        .order_by(Ticket.updated_at.desc())
        .limit(PAGE_MAX)
        .all()
    )
    desk.record_action(db, ctx.user.id, desk.ACT_VIEW, user.id)
    desk.log(db, ctx, activity_log.SUPPORT_VIEW_CUSTOMER, user_id=user.id)
    alerted = desk.check_anomaly(db, ctx, desk.ACT_VIEW)
    db.commit()
    desk.flush_ws(alerted)
    return {
        "customer": card,
        "followUp": _follow_up_view(fu, user) if fu is not None else None,
        "notes": notes,
        "conversions": [_conversion_view(c, ctx) for c in convs],
        # 最近动态（比赛名次、转盘奖品、会员变更、工单、登录等），按调用者权限裁剪
        # recent activity (contest ranks, wheel prizes, plan changes, tickets, logins), tier-trimmed
        "activity": recent_activity(db, user, ctx),
        "tickets": [
            {"id": t.id, "title": t.title, "category": t.category, "status": t.status,
             "priority": t.priority, "updatedAt": t.updated_at, "assigneeId": t.assignee_id}
            for t in tickets
        ],
    }


@router.post("/users/{user_id}/reveal-phone", response_model=dict)
@user_limiter.limit(RATE_LIMIT_SUPPORT_WRITE)
def support_reveal_phone(
    request: Request,
    user_id: str,
    db: Session = Depends(get_db),
    staff: StaffCtx = Depends(require_staff),
):
    """查看完整电话：返回完整号码并记日志。外包计入每日上限，超限 429（设计 §2.3 / §8）。
    Reveal the full phone number (logged). Outsourced agents count against a daily
    cap and get 429 once it is used up."""
    from app.services.support_view import format_phone

    ctx = _ctx(staff)
    user, _fu = _visible_user(db, ctx, user_id)
    if not user.phone:
        raise HTTPException(status_code=404, detail="该用户没有填写电话 / No phone on file")
    limit = None
    used = None
    if ctx.is_outsourced:
        limit = _reveal_limit(db, ctx.user)
        # 先锁住自己的行再数：并发请求排队，超限检查与写入成为原子的一步。
        # Lock our own row before counting so the cap check and the insert are atomic.
        desk.lock_actor(db, ctx.user.id)
        used = desk.count_actions(db, ctx.user.id, desk.ACT_REVEAL, desk.day_start())
        if used >= limit:
            raise HTTPException(
                status_code=429,
                detail="今日查看完整电话次数已用完 / Daily phone-reveal limit reached",
            )
        used += 1
    desk.record_action(db, ctx.user.id, desk.ACT_REVEAL, user.id)
    desk.log(db, ctx, activity_log.SUPPORT_REVEAL_PHONE, user_id=user.id)
    alerted = desk.check_anomaly(db, ctx, desk.ACT_REVEAL)
    db.commit()
    desk.flush_ws(alerted)
    return {"phone": format_phone(user.phone), "revealsToday": used, "revealLimit": limit}


@router.post("/users/{user_id}/resend-verification", response_model=dict)
@user_limiter.limit(RATE_LIMIT_SUPPORT_SEND)
def support_resend_verification(
    request: Request,
    user_id: str,
    background: BackgroundTasks,
    db: Session = Depends(get_db),
    staff: StaffCtx = Depends(require_staff),
):
    """替用户重发验证邮件：复用 auth 的发信逻辑与每小时频控（超限 429）。
    Resend the verification mail for the user, reusing auth's sender and hourly cap."""
    from app.services import email_verification

    ctx = _ctx(staff)
    user, _fu = _visible_user(db, ctx, user_id)
    if user.email_verified_at is not None:
        return {"ok": True, "alreadyVerified": True}
    if email_verification.too_many_recent_sends(user.id):
        raise HTTPException(
            status_code=429,
            detail="发送太频繁了，请稍后再试 / Too many emails sent — try again later",
        )
    raw = email_verification.issue_token(db, user)
    code = email_verification.issue_code(db, user)
    desk.record_action(db, ctx.user.id, desk.ACT_RESEND, user.id)
    desk.log(db, ctx, activity_log.SUPPORT_ACTION, user_id=user.id, data={"action": "resend_verification"})
    db.commit()
    background.add_task(email_verification.send_verification_email, user.email, raw, code)
    release_connection(db)  # 发信期间不占连接 / no connection held while the mail is sent
    return {"ok": True, "alreadyVerified": False}


@router.post("/users/{user_id}/mt5/{account_id}/unbind", response_model=dict)
@user_limiter.limit(RATE_LIMIT_SUPPORT_WRITE)
def support_unbind_mt5(
    request: Request,
    user_id: str,
    account_id: str,
    body: UnbindIn,
    db: Session = Depends(get_db),
    staff: StaffCtx = Depends(require_staff),
):
    """替用户解绑一个 MT5 账号（软删，同用户自己解绑）。必须填原因；桥接账号在线时 409。
    复用 log_unbind，另记一条客服操作日志（带原因）。
    Unbind one of the user's MT5 accounts (soft delete, as the user's own unbind).
    A reason is required; an online bridge account answers 409. Reuses log_unbind
    and adds a support activity row carrying the reason."""
    from app.services.gateway_binding import log_unbind, mark_removed, not_removed
    from app.services.trade_performance import invalidate_trade_caches

    ctx = _ctx(staff)
    user, _fu = _visible_user(db, ctx, user_id)
    row = (
        db.query(MT5Account)
        .filter(MT5Account.id == account_id, MT5Account.user_id == user.id, not_removed())
        .with_for_update()
        .first()
    )
    if row is None:
        raise HTTPException(status_code=404, detail="账号不存在 / Account not found")
    if row.source != "gateway" and is_account_online(row):
        raise HTTPException(
            status_code=409,
            detail="账号仍在线，请用户先断开桥接程序 / Account is online; the bridge must disconnect first",
        )
    reason = body.reason.strip()
    log_unbind(db, row, user.id)
    desk.record_action(db, ctx.user.id, desk.ACT_UNBIND, user.id, {"account": row.id})
    desk.log(db, ctx, activity_log.SUPPORT_ACTION, user_id=user.id, ref_id=row.id,
             data={"action": "unbind", "reason": reason, "ch": row.source or "bridge"})
    login = row.login
    mark_removed(db, row)  # 提交 / commits
    invalidate_trade_caches(user.id, [login])
    try:
        from app.routers.bridge import invalidate_status_cache

        invalidate_status_cache(user.id)
    except Exception:
        logger.debug("invalidate_status_cache failed", exc_info=True)
    return {"ok": True}


@router.post("/users/{user_id}/lucky/{draw_id}/deliver", response_model=dict)
@user_limiter.limit(RATE_LIMIT_SUPPORT_WRITE)
def support_lucky_deliver(
    request: Request,
    user_id: str,
    draw_id: str,
    db: Session = Depends(get_db),
    staff: StaffCtx = Depends(require_staff),
    background_tasks: BackgroundTasks = None,
):
    """客服把用户的转盘奖品标记为已发放（同后台「待发奖」的发放）。只接受待领取 / 已申领的记录，
    已发放或已取消的再点会 400——同一个奖品不会被标两次，防止用户重复申领重复发。
    Staff mark a wheel prize delivered (same as the admin pending-prizes deliver). Only open
    draws qualify; a delivered or cancelled one answers 400, so one prize can't be paid twice."""
    from app.models import LuckyDraw
    from app.services.lucky import claims

    ctx = _ctx(staff)
    user, _fu = _visible_user(db, ctx, user_id)
    owner = db.query(LuckyDraw.user_id).filter(LuckyDraw.id == draw_id).scalar()
    if owner != user.id:
        raise HTTPException(status_code=404, detail="记录不存在 / Not found")
    d = claims.deliver(db, ctx.user, draw_id, "")
    name = claims.prize_name(d)
    log_change(db, ctx.user.id, ctx.user.id, "lucky:deliver", None,
               json.dumps({"drawId": d.id, "userId": user.id, "via": "support"}, ensure_ascii=False))
    desk.log(db, ctx, activity_log.SUPPORT_ACTION, user_id=user.id, ref_id=d.id,
             data={"action": "lucky_deliver", "prize": name})
    db.commit()
    notify_ws(user.id)
    if background_tasks is not None:
        background_tasks.add_task(claims.push_handled, user.id, True, name, None)
        release_connection(db)  # 推送期间不占连接 / no connection held during the push
    return {"ok": True}


def _support_reset_count(db: Session, user_id: str) -> int:
    return (
        db.query(func.count(SupportAction.id))
        .filter(SupportAction.target_user_id == user_id, SupportAction.kind == desk.ACT_RESET_TRIAL)
        .scalar()
        or 0
    )


@router.post("/users/{user_id}/reset-trial", response_model=dict)
@user_limiter.limit(RATE_LIMIT_SUPPORT_WRITE)
def support_reset_trial(
    request: Request,
    user_id: str,
    body: ReasonIn,
    db: Session = Depends(get_db),
    staff: StaffCtx = Depends(require_staff),
):
    """重置试用资格（清 trial_used_at，用户可再领一次）。客服对每个用户终身 1 次（support_actions
    查重，不论哪位客服做的）；admin 不限，且 admin 的重置不占客服那一次。
    Reset the trial credential (clears trial_used_at). Support agents get one reset
    per user, ever, across all agents; admins are unlimited and don't use it up."""
    ctx = _ctx(staff)
    user, _fu = _visible_user(db, ctx, user_id)
    # 与补偿天数同一口径：客服不能给自己或其他工作人员重置——否则给自己开张工单就能
    # 「看见」自己，再领一次 PRO 试用（2026-11-10 Strix 扫描）。
    # Same policy as comp days: support can't reset themselves or other staff, or
    # filing a ticket would make their own account visible and re-open the trial.
    if not ctx.is_admin and (user.id == ctx.user.id or user.role in ("admin", "support")):
        raise HTTPException(
            status_code=403,
            detail="工作人员账号的试用只有管理员能重置 / Only admins can reset a staff account's trial",
        )
    if user.trial_used_at is None:
        raise HTTPException(status_code=400, detail="该用户还没用过试用 / Trial has not been used yet")
    if not ctx.is_admin and _support_reset_count(db, user.id) >= 1:
        raise HTTPException(
            status_code=409,
            detail="该用户的试用已被客服重置过一次 / This user's trial was already reset once by support",
        )
    log_change(db, ctx.user.id, user.id, "trial_used_at", user.trial_used_at, None)
    user.trial_used_at = None
    desk.record_action(
        db, ctx.user.id, desk.ACT_RESET_TRIAL if not ctx.is_admin else "reset_trial_admin", user.id,
        {"reason": body.reason} if body.reason else None,
    )
    desk.log(db, ctx, activity_log.SUPPORT_ACTION, user_id=user.id,
             data={"action": "reset_trial", "reason": body.reason})
    db.commit()
    return {"ok": True}


# 补偿天数怎么落到用户上，在 services/support_desk.apply_comp_days（幸运轮盘中奖也用）。
# How comp days land on a user lives in services/support_desk.apply_comp_days (lucky-wheel wins use it too).
apply_comp_days = desk.apply_comp_days


# 补偿天数的累计窗口：客服直接生效的额度按「同一用户、最近 N 天」累计，不是按单次请求算——
# 否则连发 N 次 7 天就绕过了审批（审计 comp-days-approval-cap-per-request-only）。
# Rolling window for the comp-days cap: direct grants are capped per target over the last N
# days, not per request, so N back-to-back 7-day grants can't sidestep the approval queue.
COMP_DAYS_WINDOW_DAYS = 30


def _comp_days_used(db: Session, target_id: str, since: datetime) -> int:
    """该用户在窗口内已经占用的补偿天数：直接生效的（support_actions）+ 待审批 / 已批准的申请。
    Comp days already counted against the target in the window: direct grants plus pending
    and approved requests."""
    total = 0
    rows = (
        db.query(SupportAction.data)
        .filter(SupportAction.target_user_id == target_id, SupportAction.kind == desk.ACT_COMP_DAYS,
                SupportAction.created_at >= since)
        .all()
    )
    reqs = (
        db.query(SupportRequest.payload)
        .filter(SupportRequest.target_user_id == target_id, SupportRequest.kind == "comp_days",
                or_(SupportRequest.status == "pending",
                    and_(SupportRequest.status == "approved", SupportRequest.reviewed_at >= since)))
        .all()
    )
    for (raw,) in [*rows, *reqs]:
        try:
            total += max(0, int((_loads(raw) or {}).get("days") or 0))
        except (TypeError, ValueError):
            continue
    return total


# 每位客服滚动 24 小时内「直接生效」的补偿天数总额。单用户上限只管一个人，一位客服给
# 很多个提交过工单的账号各补 7 天就等于无限发 PRO（2026-11-10 Strix 扫描）；超过这个数
# 改走管理员审批。30 天 ≈ 一天给 4 个人补满一周，正常客服日常够用。
# Per-agent total of directly-applied comp days in a rolling 24 hours. The per-user cap
# alone let one agent hand 7 days to any number of ticket submitters; beyond this the
# grant goes to admin approval.
COMP_DAYS_ACTOR_DAILY_MAX = 30

# 客服精确搜索每人每小时上限（admin 不限）。/ Per-agent hourly cap on exact search (admins exempt).
SEARCH_RATE_LIMIT = "60/hour"


def _comp_days_granted_by(db: Session, actor_id: str, since: datetime) -> int:
    """这位客服窗口内直接生效的补偿天数合计。/ Days this agent applied directly since `since`."""
    total = 0
    rows = (
        db.query(SupportAction.data)
        .filter(SupportAction.actor_id == actor_id, SupportAction.kind == desk.ACT_COMP_DAYS,
                SupportAction.created_at >= since)
        .all()
    )
    for (raw,) in rows:
        try:
            total += max(0, int((_loads(raw) or {}).get("days") or 0))
        except (TypeError, ValueError):
            continue
    return total


@router.post("/users/{user_id}/comp-days", response_model=dict)
@user_limiter.limit(RATE_LIMIT_SUPPORT_WRITE)
def support_comp_days(
    request: Request,
    user_id: str,
    body: CompDaysIn,
    db: Session = Depends(get_db),
    staff: StaffCtx = Depends(require_staff),
):
    """补偿天数。同一用户最近 COMP_DAYS_WINDOW_DAYS 天累计（含待审批 / 已批准）≤ support_comp_days_max
    （默认 7）直接生效；超过 → 生成审批单等 admin 处理。给自己 / 其他工作人员一律走审批。
    admin 不受上限约束。
    Compensation days: up to support_comp_days_max (default 7) applies at once;
    above it a request goes to the admin approval queue. Admins are uncapped."""
    ctx = _ctx(staff)
    user, _fu = _visible_user(db, ctx, user_id)
    cap = get_support_settings(db)["support_comp_days_max"]
    needs_approval = False
    if not ctx.is_admin:
        # 先锁客服自己：每日总额是按客服数的，只锁目标用户的话，同时给不同的人补天数会一起通过。
        # The agent first: the daily total is per agent, and locking only the target let concurrent
        # grants to different users all pass.
        desk.lock_actor(db, ctx.user.id)
        # 锁住目标用户行，同一用户的并发补偿排队，累计额度不会被并发请求一起读穿。
        # Lock the target row so concurrent grants for one user queue up behind the cumulative check.
        db.query(User.id).filter(User.id == user.id).with_for_update().first()
        since = _now() - timedelta(days=COMP_DAYS_WINDOW_DAYS)
        needs_approval = (
            # 给自己或其他工作人员补天数一律走审批 / grants to oneself or other staff always need approval
            user.id == ctx.user.id
            or user.role in ("admin", "support")
            or _comp_days_used(db, user.id, since) + body.days > cap
            or _comp_days_granted_by(db, ctx.user.id, _now() - timedelta(days=1)) + body.days
            > COMP_DAYS_ACTOR_DAILY_MAX
        )
    if needs_approval:
        req = SupportRequest(
            kind="comp_days", requester_id=ctx.user.id, target_user_id=user.id,
            payload=json.dumps({"days": body.days, "reason": body.reason}, ensure_ascii=False),
        )
        db.add(req)
        db.flush()
        desk.log(db, ctx, activity_log.SUPPORT_ACTION, user_id=user.id, ref_id=req.id,
                 data={"action": "comp_days_requested", "days": body.days, "reason": body.reason})
        alerted = desk.notify(db, desk.admin_ids(db), KIND_SUPPORT_ALERT,
                              f"待审批：补偿 {body.days} 天 / approval needed", "/admin?tab=approvals", req.id)
        db.commit()
        desk.flush_ws(alerted)
        return {"applied": False, "request": _request_view(req), "planExpiresAt": user.plan_expires_at}
    new_exp = apply_comp_days(db, ctx.user.id, user, body.days)
    desk.record_action(db, ctx.user.id, desk.ACT_COMP_DAYS, user.id, {"days": body.days})
    desk.log(db, ctx, activity_log.SUPPORT_ACTION, user_id=user.id,
             data={"action": "comp_days", "days": body.days, "reason": body.reason})
    db.commit()
    return {"applied": True, "request": None, "planExpiresAt": new_exp}


@router.post("/users/{user_id}/do-not-contact", response_model=dict)
@user_limiter.limit(RATE_LIMIT_SUPPORT_WRITE)
def support_do_not_contact(
    request: Request,
    user_id: str,
    db: Session = Depends(get_db),
    staff: StaffCtx = Depends(require_staff),
):
    """用户要求不再联系：置 users.do_not_contact_at，把这个用户所有进行中的跟进关掉（status=revoked），
    以后拦截分配。客服只能标自己正在跟进的用户（admin 不限），管理员可在后台撤销。
    The user asked not to be contacted: set do_not_contact_at, close every active
    follow-up for them (status revoked) and block future assignments. Agents may only
    mark their own active follow-ups (admins: anyone); admins can clear the flag."""
    ctx = _ctx(staff)
    user, fu = _visible_user(db, ctx, user_id)
    # 与「站内联系」同一口径：客服只能标自己正在跟进的用户（admin 不限）。原来只要用户提交
    # 过工单，任何客服都能标，顺手把别的客服的跟进全收回，且没有撤销入口（2026-11-10 Strix
    # 扫描）。工单里提出「别再联系」的，转给管理员标；管理员可在后台撤销。
    # Same rule as messaging: support may only mark their own active follow-ups (admins:
    # anyone). Previously any agent could mark any ticket submitter, revoking other
    # agents' follow-ups with no way back. Admins can clear the flag.
    if not ctx.is_admin and fu is None:
        raise HTTPException(
            status_code=403,
            detail="只能标记自己正在跟进的用户，其他情况请联系管理员 / Only your active follow-ups; ask an admin otherwise",
        )
    now = _now()
    if user.do_not_contact_at is None:
        user.do_not_contact_at = now
    active = (
        db.query(FollowUp)
        .filter(FollowUp.user_id == user.id, FollowUp.status.in_(FOLLOW_UP_ACTIVE_STATUSES))
        .all()
    )
    # 状态都是标签了，结束跟进统一用 revoked / statuses are labels now, so closing uses revoked
    for fu in active:
        fu.status = "revoked"
        fu.closed_at = now
    # 记下关掉了哪几条跟进，后台的跟进记录按它归属，不靠时间猜
    # record which follow-ups this closed, so the admin record attributes it exactly instead of by time
    desk.log(db, ctx, activity_log.SUPPORT_ACTION, user_id=user.id,
             data={"action": "do_not_contact", "fu": [fu.id for fu in active]})
    db.commit()
    return {"ok": True, "doNotContactAt": user.do_not_contact_at}


@router.post("/users/{user_id}/message", response_model=dict)
@user_limiter.limit(RATE_LIMIT_SUPPORT_SEND)
def support_message(
    request: Request,
    user_id: str,
    body: MessageIn,
    db: Session = Depends(get_db),
    staff: StaffCtx = Depends(require_staff),
):
    """站内联系：以客服身份给用户新开一张工单（category=follow_up，用户侧显示为「Signal Lab 客服」
    来信），指派给发信人，用户收到站内通知与推送。只能发给自己正在跟进的用户（admin 不限）。
    In-app contact: open a new ticket for the user as staff (category follow_up,
    shown as a letter from Signal Lab Support), assigned to the sender; the user
    gets an in-app notification and a push. Only for the caller's active
    follow-ups (admins: anyone)."""
    from app.routers.tickets import _ticket_out, mask_ticket_for

    ctx = _ctx(staff)
    user, fu = _visible_user(db, ctx, user_id)
    if not ctx.is_admin and fu is None:
        raise HTTPException(status_code=403, detail="只能联系自己正在跟进的用户 / Only your active follow-ups")
    if user.do_not_contact_at is not None:
        raise HTTPException(status_code=409, detail="用户已要求不再联系 / The user asked not to be contacted")
    ticket = Ticket(
        user_id=user.id, title=body.title.strip(), category="follow_up", priority="normal",
        status="open", assignee_id=ctx.user.id,
    )
    db.add(ticket)
    db.flush()
    reply = TicketReply(
        ticket_id=ticket.id, author_id=ctx.user.id, body=body.body.strip(),
        author_role=ctx.user.role,
    )
    db.add(reply)
    create_notification(db, user.id, KIND_TICKET_REPLY, text=ticket.title,
                        link=f"/support?ticket={ticket.id}", ref_id=ticket.id)
    desk.record_action(db, ctx.user.id, desk.ACT_MESSAGE, user.id, {"ticket": ticket.id})
    desk.log(db, ctx, activity_log.SUPPORT_FOLLOW_UP if fu else activity_log.SUPPORT_ACTION,
             user_id=user.id, ref_id=ticket.id, data={"action": "message", "fu": fu.id if fu else None})
    db.commit()
    db.refresh(ticket)
    notify_ws(user.id)
    try:
        from app.services.push_dispatch import dispatch_ticket_reply

        dispatch_ticket_reply(ticket.id, user.id)
    except Exception:
        logger.warning("客服来信推送失败: ticket=%s user=%s", ticket.id, user.id, exc_info=True)
    return {"ticket": mask_ticket_for(_ticket_out(ticket, [reply], True, db), ticket, ctx).model_dump()}


@router.post("/users/{user_id}/follow-up-request", response_model=dict)
@user_limiter.limit(RATE_LIMIT_SUPPORT_WRITE)
def support_follow_up_request(
    request: Request,
    user_id: str,
    body: FollowUpRequestIn,
    db: Session = Depends(get_db),
    staff: StaffCtx = Depends(require_staff),
):
    """申请跟进（工单里遇到潜在客户）：生成审批单，admin 批准即生成跟进并分配给申请人。
    Request a follow-up (a lead met in a ticket); approval creates it for the requester."""
    ctx = _ctx(staff)
    user, _fu = _visible_user(db, ctx, user_id)
    req = SupportRequest(
        kind="follow_up", requester_id=ctx.user.id, target_user_id=user.id,
        payload=json.dumps({"goal": body.goal, "note": body.note}, ensure_ascii=False),
    )
    db.add(req)
    db.flush()
    desk.log(db, ctx, activity_log.SUPPORT_FOLLOW_UP, user_id=user.id, ref_id=req.id,
             data={"action": "request", "goal": body.goal})
    alerted = desk.notify(db, desk.admin_ids(db), KIND_SUPPORT_ALERT,
                          "待审批：申请跟进用户 / follow-up request", "/admin?tab=approvals", req.id)
    db.commit()
    desk.flush_ws(alerted)
    return {"request": _request_view(req)}


@router.post("/users/{user_id}/conversion-request", response_model=dict)
@user_limiter.limit(RATE_LIMIT_SUPPORT_WRITE)
def support_conversion_request(
    request: Request,
    user_id: str,
    body: ConversionRequestIn,
    db: Session = Depends(get_db),
    staff: StaffCtx = Depends(require_staff),
):
    """手动开户标记：客服填服务器 + 账号 → 审批单（pending），admin 审核通过才记 mt5_real 转化。
    Manual open-account claim: server + login -> a pending request; only admin
    approval records the mt5_real conversion."""
    ctx = _ctx(staff)
    user, _fu = _visible_user(db, ctx, user_id)
    req = SupportRequest(
        kind="conversion_manual", requester_id=ctx.user.id, target_user_id=user.id,
        payload=json.dumps({"server": body.server.strip(), "login": body.login.strip(), "note": body.note},
                           ensure_ascii=False),
    )
    db.add(req)
    db.flush()
    desk.log(db, ctx, activity_log.SUPPORT_ACTION, user_id=user.id, ref_id=req.id,
             data={"action": "conversion_manual_requested"})
    alerted = desk.notify(db, desk.admin_ids(db), KIND_SUPPORT_ALERT,
                          "待审批：开户标记 / open-account claim", "/admin?tab=approvals", req.id)
    db.commit()
    desk.flush_ws(alerted)
    return {"request": _request_view(req)}
