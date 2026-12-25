"""代理给客户改会员 / agents changing a customer's plan"""
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.models import AdminAuditLog, User
from app.schemas import AgentLinkUserOut, AgentPlanUpdate
from app.services.agent_tree import lock_extend_quota
from app.services.audit import log_change as _log_change
from app.services.notification_feed import KIND_AGENT_PLAN_CHANGE, create_notification, notify_ws
from app.services.paid_entitlement import paid_entitlement_end
from .agents import _last_active_days, _mt5_accounts, _owned_link
from .scope import _MSG_USER_NOT_FOUND, _Scope, _require_plan_right, _tree_target


# ---------- 代理调整客户会员 / agent-side plan changes ----------

# 单次延长上限（天）。产品决定：代理能降级也能延长，但一次最多 60 天——要开
# 一年就点六次。**摩擦是故意的**：防的是一次点到 2099 年，不是防长期客户。
# Per-call extension cap. Agents may downgrade and extend, but at most 60 days
# at a time; a year takes six clicks. The friction is deliberate.
AGENT_MAX_EXTEND_DAYS = 60

# 每个客户在任意滚动 30 天窗口内、由代理累计延长的上限（天）。
#
# 单次上限单独存在时其实挡不住什么：这个端点限流 30/分钟，60 天 × 30 次 = 每分钟
# 1800 天，"防一次点到 2099 年"的说法在连点面前不成立。真正要封的是总量——一个
# 客户一个月最多从代理这里拿到 90 天（三次满额），再多就该是管理员或者一笔付费
# 订单的事。90 这个数字给的是"季度套餐"的余量：正常的续期节奏够用，批量刷权益
# 的路子走不通。
#
# 窗口按"滚动 30 天"而不是自然月：自然月会在每月 1 号把额度清零，于是 30 号加
# 满、1 号再加满，一次就能拿到两倍。
#
# Cumulative cap per customer within any rolling 30-day window. The per-call cap
# alone stops nothing: at 30 requests/minute it allows 1800 days a minute, so the
# "can't reach year 2099" claim doesn't survive a script. What has to be bounded
# is the total — 90 days a month from an agent (three full-size grants), beyond
# which it belongs to an admin or to a paid order. Rolling rather than calendar
# month, because a calendar reset lets the 30th and the 1st stack into double.
AGENT_EXTEND_WINDOW_DAYS = 30
AGENT_MAX_EXTEND_DAYS_PER_WINDOW = 90

# 累计额度靠审计表本身来算，不新建表、不加列：每次延长都额外写一条
# `agent:{code}:extend_days` 行，new_value 就是这次加的天数。审计行是这个操作
# 已经必须写的东西，让它顺便当账本，比为一个配额引一张新表（迁移、清理、
# schema_rev）划算得多；数得准的前提是**每次延长都写**，别在别处绕开它。
# The quota is computed from the audit table itself — one extra
# `agent:{code}:extend_days` row per extension, new_value being the day count.
# The audit row has to be written anyway, which beats a new table (migration,
# retention, schema_rev) for one quota. It only counts right if every extension
# writes one; do not add a path that skips it.
_AGENT_EXTEND_AUDIT_SUFFIX = ":extend_days"


def _agent_extended_days(db: Session, target_id: str, now: datetime) -> int:
    """这个客户在最近 AGENT_EXTEND_WINDOW_DAYS 天里，已经被代理累计延长了几天。

    数的是审计表里 `agent:*:extend_days` 那批行（见
    _AGENT_EXTEND_AUDIT_SUFFIX）。**不按链接分组**：额度是给"这个客户"的，
    否则把同一个人挂到两条链接下就能拿两份额度，而代理本来就可能持有多条链接。

    new_value 是自己写的整数字符串，仍然用 try 兜一层——这张表的行也可能来自
    人工 SQL 修补，一条脏值不该让正常的延长请求 500。

    How many days agents have already added to this customer inside the rolling
    window, counted off the audit rows. Deliberately not grouped by link: the
    quota belongs to the customer, or holding two links would double it. The
    day count is parsed defensively because rows can also come from hand-written
    SQL, and one bad value must not 500 a legitimate request.
    """
    since = (now - timedelta(days=AGENT_EXTEND_WINDOW_DAYS)).replace(tzinfo=None)
    rows = (
        db.query(AdminAuditLog.new_value)
        .filter(
            AdminAuditLog.target_user_id == target_id,
            AdminAuditLog.field.like(f"agent:%{_AGENT_EXTEND_AUDIT_SUFFIX}"),
            AdminAuditLog.created_at >= since,
        )
        .all()
    )
    total = 0
    for (value,) in rows:
        try:
            total += int(value)
        except (TypeError, ValueError):
            continue
    return total


def _has_live_paid_plan(db: Session, target_id: str, now: datetime) -> bool:
    """这个人手里有没有一笔**还在有效期内**的已完成付款。

    判据是付款本身而不是 users.plan：plan 是个会被覆盖的当前状态，一旦代理已经
    点下降级，事后再看 plan 只能看到 FREE，付过钱这件事就查不出来了。payments
    表是不可变的事实，这笔钱买到的窗口由 services/paid_entitlement 统一计算（叠加链 +
    入账时记下的 credited_until，老行退回 plan:payment 审计行），与退款收回下限共用。

    只看 FINISHED：PROCESSING 的钱还没到账，EXPIRED/FAILED/REFUNDED 的不给窗口。

    Whether this user holds a completed payment whose window hasn't lapsed. The
    verdict comes from the payments table rather than users.plan, because plan is
    mutable current state — once a downgrade lands, it reads FREE and the fact
    that money changed hands is no longer visible. The paid window is computed by
    services/paid_entitlement (shared with the refund revoke floor).
    """
    ends = paid_entitlement_end(db, target_id)
    return ends is not None and ends > now


def _has_live_staff_grant(db: Session, target_id: str, now: datetime) -> bool:
    """管理员 / 客服最近一次给的到期日还没到。升级现在走客服、没有付款记录，只看付款的话，推荐官能把
    客服刚开的会员清掉。以 plan_expires_at 审计行为准（推荐官自己改的带 agent: 前缀，不算）。
    Whether the latest expiry set by staff is still ahead. Upgrades go through support and leave no
    payment row, so checking payments alone let an ambassador wipe a plan support had just granted.
    Read from the plan_expires_at audit rows; ambassadors' own carry an agent: prefix."""
    row = (
        db.query(AdminAuditLog.new_value)
        .filter(AdminAuditLog.target_user_id == target_id, AdminAuditLog.field == "plan_expires_at")
        .order_by(AdminAuditLog.created_at.desc())
        .first()
    )
    try:
        until = datetime.fromisoformat(row[0]) if row and row[0] else None
    except ValueError:
        return False
    if until is None:
        return False
    return (until if until.tzinfo else until.replace(tzinfo=timezone.utc)) > now


def _notify_admins_agent_write(
    db: Session, agent: User, target: User, summary: str, kind: str = KIND_AGENT_PLAN_CHANGE
) -> list[str]:
    """代理动了别人的会员，给每位管理员留一条站内通知，返回收到的管理员 id。

    为什么必须有：代理页是 /agent/* 下唯一的写端点，改的是**别人的**付费权益，
    而此前它唯一的痕迹是审计表里两行——没有人会定期去翻审计表，于是"某个代理
    把一批客户开成 PRO"这件事在被客户投诉之前完全不可见。铃铛里一条通知是让
    这件事有人看见的最低成本做法（对比：新工单也是这么通知管理员的）。

    不发系统推送，理由与 tickets._notify_admins_new_ticket 一样：管理员就那几个
    人，往每台设备推一条只会把后台日常变成噪音。代理自己是管理员时不通知自己
    （他不会是——_tree_target 已经挡了管理员做目标，但操作者这一侧没挡）。

    One in-app notification per admin whenever an agent changes someone else's
    paid entitlement. This is the only write endpoint under /agent/*, and its
    only previous trace was two audit rows that nobody reads on a schedule — so
    an agent upgrading a batch of customers was invisible until a customer
    complained. No tray push, for the same reason as new tickets: admins are a
    handful of people and per-device fan-out turns routine work into noise.
    """
    admin_ids = [
        r[0] for r in db.query(User.id).filter(User.role == "admin").all()
        if r[0] != agent.id
    ]
    for admin_id in admin_ids:
        create_notification(
            db,
            admin_id,
            kind,
            text=summary,
            # 邮箱进 URL 必须编码：本地部分可以合法地带 "+"、"&"、"#"，原样拼进去会把查询串截断
            # 或改写（"+" 被读成空格）。/ Encode: a local part may legally hold "+", "&"
            # or "#", which would otherwise truncate or rewrite the query string.
            link=f"/admin?tab=users&q={quote(target.email, safe='')}",
            ref_id=target.id,
        )
    return admin_ids


def agent_set_plan(db: Session, agent: User, link_id: str, body: AgentPlanUpdate) -> AgentLinkUserOut:
    """代理调整自己名下客户的会员等级与到期日。返回改完之后的那一行。

    五条边界：
    ① 只能动自己这条链接带来、且仍在自己范围里的人（_owned_link + _tree_target，都是 404）；
    ② 一次最多延长 AGENT_MAX_EXTEND_DAYS 天（schema 里已卡 le=60，这里再兜一次——
       schema 是给 HTTP 的，这个函数本身也会被测试与将来的调用方直接用）；
    ③ 每个客户在滚动 30 天内累计最多 AGENT_MAX_EXTEND_DAYS_PER_WINDOW 天。单次
       上限在 30/分钟 的限流下形同虚设（每分钟 1800 天），真正封住"无限开 PRO"
       的是这一条，见 AGENT_MAX_EXTEND_DAYS_PER_WINDOW 的说明；
    ④ **正在付费有效期内的客户不许降级**。代理一点降级就能抹掉用户真金白银买来
       的权益，用户既收不到通知也没有申诉入口，直接 409 让他去找管理员——退款
       与例外是运营决策，不该由一个代理单方面完成；
    ⑤ **不限期 PRO 不许碰**。那是管理员手动给的（内部赠送 / KOL 合作，
       plan_expires_at 为空 = 永久），延长会把永久变成有限期、降级会直接撤销管理员
       的决定——两种都是代理在覆盖管理员，所以一律 409 让他去找管理员。

    每个真正变化的字段各写一条审计行，field 带 `agent:{code}:` 前缀：这样一眼看出
    这次改动来自代理页而不是后台，而 admin_user_id 记的就是那个代理。写操作同时
    给每位管理员留一条站内通知（见 _notify_admins_agent_write）。

    Agent-side plan change for one of their own referrals, returning the updated
    row. Five boundaries: their own referrals only (404 otherwise); the per-call
    day cap; a rolling 30-day cumulative cap per customer (the per-call cap is
    meaningless at 30 requests/minute); no downgrading a customer still inside a
    paid window (409 — refunds and exceptions are an operator's call, not an
    agent's); and never-expiring PRO is off limits (409), since extending or
    downgrading it would have an agent overrule an admin. Every changed field
    gets its own prefixed audit row, and every write notifies the admins.
    """
    _require_plan_right(db, agent)
    link = _owned_link(db, agent, link_id)
    target = _tree_target(db, _Scope(db, agent), body.email, agent)
    if target.invite_code != link.code:
        raise HTTPException(status_code=404, detail=_MSG_USER_NOT_FOUND)
    return _apply_agent_plan(db, agent, target, link.code, body)


def _apply_agent_plan(
    db: Session, agent: User, target: User, code: str, body: AgentPlanUpdate
) -> AgentLinkUserOut:
    """agent_set_plan 的执行部分：目标已经校验过（是这个代理树上的人、不是管理员、不是自己）。
    code 是目标归属的链接码，进审计字段前缀。按链接改（旧端点）与按整棵树改（rev 47）共用。
    The shared execution half once the target is vetted; `code` is the target's
    link code for the audit prefix. Used by the per-link and the tree endpoint."""
    # 先锁这个客户，再重读他的会员状态：「数已用天数 → 写账本行」必须串行，否则两次并发延长
    # 都看到旧的已用天数，合起来超过滚动配额。
    # Lock this customer, then re-read their plan: "count used days → write the
    # ledger row" must be serialised, or two concurrent extends both see the old
    # total and together exceed the rolling quota.
    lock_extend_quota(db, target.id)
    db.refresh(target)
    if target.plan == "PRO" and target.plan_expires_at is None:
        raise HTTPException(
            status_code=409,
            detail="该用户是不限期会员，请联系管理员 / This user's membership has no expiry; contact an admin",
        )

    old_plan, old_expiry = target.plan, target.plan_expires_at
    now = datetime.now(timezone.utc)
    granted_days = 0

    if body.action == "extend":
        days = body.days
        if not days or days > AGENT_MAX_EXTEND_DAYS:
            raise HTTPException(
                status_code=422,
                detail=f"一次最多延长 {AGENT_MAX_EXTEND_DAYS} 天 / At most {AGENT_MAX_EXTEND_DAYS} days per change",
            )
        used = _agent_extended_days(db, target.id, now)
        if used + days > AGENT_MAX_EXTEND_DAYS_PER_WINDOW:
            raise HTTPException(
                status_code=429,
                detail=(
                    f"该客户 {AGENT_EXTEND_WINDOW_DAYS} 天内最多累计延长 "
                    f"{AGENT_MAX_EXTEND_DAYS_PER_WINDOW} 天（已用 {used} 天），请联系管理员 / "
                    f"At most {AGENT_MAX_EXTEND_DAYS_PER_WINDOW} days per customer per "
                    f"{AGENT_EXTEND_WINDOW_DAYS} days ({used} already used); contact an admin"
                ),
            )
        # 从"还没过期的到期日"往后接，过期或 FREE 则从此刻起算——否则给一个
        # 上个月就到期的人加 30 天，会算出一个仍然在过去的到期日。
        # Extend from a still-future expiry, otherwise from now: adding 30 days
        # to an expiry that lapsed last month would land in the past.
        base = now
        if old_expiry is not None:
            current = old_expiry if old_expiry.tzinfo else old_expiry.replace(tzinfo=timezone.utc)
            if current > now:
                base = current
        target.plan = "PRO"
        target.plan_expires_at = (base + timedelta(days=days)).replace(tzinfo=None)
        granted_days = days
    else:
        if _has_live_paid_plan(db, target.id, now):
            raise HTTPException(
                status_code=409,
                detail=(
                    "该用户有仍在有效期内的付费订单，请联系管理员 / "
                    "This user has a paid order still within its term; contact an admin"
                ),
            )
        if _has_live_staff_grant(db, target.id, now):
            raise HTTPException(
                status_code=409,
                detail=(
                    "该用户的会员是管理员或客服开的，请联系管理员 / "
                    "This membership was granted by staff; contact an admin"
                ),
            )
        target.plan = "FREE"
        target.plan_expires_at = None

    # 代理的手动调整与管理员的一样是权威操作，盖掉试用状态：否则一个正在试用的
    # 人被延长之后，plan_is_trial 还挂着 True，到期降级那套会把他当试用处理。
    # Like an admin's, a manual change is authoritative and clears the trial flag.
    target.plan_is_trial = False

    _log_change(db, agent.id, target.id, f"agent:{code}:plan", old_plan, target.plan)
    _log_change(
        db, agent.id, target.id, f"agent:{code}:plan_expires_at", old_expiry, target.plan_expires_at
    )
    if granted_days:
        # 配额账本那一行（见 _AGENT_EXTEND_AUDIT_SUFFIX）。old_value 用 0 而不是
        # None：log_change 在 old == new 时会跳过写入，天数恒为正所以不会撞上，
        # 但显式写出来免得将来有人把"加 0 天"当成合法输入。
        # The quota ledger row. old_value is an explicit 0 because log_change
        # skips no-op writes; the day count is always positive so it never
        # collides, but spelling it out keeps a future "extend by 0" honest.
        _log_change(
            db,
            agent.id,
            target.id,
            f"agent:{code}{_AGENT_EXTEND_AUDIT_SUFFIX}",
            0,
            granted_days,
        )
    summary = (
        f"{agent.email} → {target.email}: "
        + (f"+{granted_days}d PRO" if granted_days else "PRO → FREE")
    )
    admin_ids = _notify_admins_agent_write(db, agent, target, summary)
    db.commit()
    db.refresh(target)
    for admin_id in admin_ids:
        notify_ws(admin_id)
    return _agent_user_out(db, target)


def _agent_user_out(db: Session, u: User) -> AgentLinkUserOut:
    """一个用户在代理名单里的那一行。列表与改完之后的单行响应共用这一处构造，
    免得哪天加了字段只补了其中一边（admin._user_out 也是这个理由）。
    One construction site for the row, shared by the list and the post-change
    response — the same reason admin._user_out exists."""
    return AgentLinkUserOut(
        nickname=u.nickname,
        email=u.email,
        plan=u.plan,
        createdAt=u.created_at,
        planExpiresAt=u.plan_expires_at,
        lastActiveDay=_last_active_days(db, [u.id]).get(u.id),
        mt5Accounts=_mt5_accounts(db, [u.id]).get(u.id, []),
    )
