"""用户列表、改资料、停用 / user list, edits, disabling"""
import json
from datetime import datetime, timezone

from fastapi import Depends, HTTPException, Query
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.models import AgentNode, InviteLink, MT5Account, User
from app.schemas import AdminBulkUserUpdate, AdminUserDisableIn, AdminUserOut, AdminUserUpdate
from app.services.agent_tree import check_customer_agent, set_customer_agent
from app.services.audit import log_change
from app.services.deps import require_admin
from app.services.pagination import PAGE_SIZE_DEFAULT, PAGE_SIZE_MAX
from app.services.shared_cache import BRIDGE_AUTH_VERSION
from .common import router


# 用户列表里「筛出没有归因的人」的哨兵值。真码是 8 位、字母表
# ("23456789abcdefghjkmnpqrstuvwxyz") 里没有 o，所以 "none" 既不够长也不合法，
# 永远不可能和某条真链接的 code 撞上。
# Sentinel for "show unattributed users" in the list filter. Real codes are 8
# characters from an alphabet without "o", so "none" can never collide with one.
NO_INVITE = "none"


def _like_escape(value: str) -> str:
    """把 LIKE 的元字符转义掉，供 `ilike(..., escape="\\\\")` 使用。
    Escape LIKE metacharacters for use with `ilike(..., escape="\\\\")`."""
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _agent_extra(db: Session, users: list[User]) -> tuple[dict[str, str], set[str]]:
    """这批用户的归属代理邮箱与「谁本人是代理」，各一条查询（rev 50）。
    Owning agents' emails and which users are agents, one query each (rev 50)."""
    owner_ids = list({u.agent_user_id for u in users if u.agent_user_id})
    emails = dict(db.query(User.id, User.email).filter(User.id.in_(owner_ids)).all()) if owner_ids else {}
    ids = [u.id for u in users]
    agents = {uid for (uid,) in db.query(AgentNode.user_id).filter(AgentNode.user_id.in_(ids))} if ids else set()
    return emails, agents


def _user_out(
    u: User, account_count: int, extra: tuple[dict[str, str], set[str]] = ({}, set())
) -> AdminUserOut:
    """把 User 行转成管理端的用户载荷。

    一份定义而不是每个端点各写一遍：列表与单用户 PATCH 此前各自构造，PATCH 那份
    漏了 phone。漏字段不会报错——AdminUserOut 里 phone 有默认值 None，缺了就是安静
    地返回 null。前端保存后拿响应整行替换列表行（AdminPage.tsx），于是管理员每改
    一次用户，那一行的手机号就空掉，要刷新页面才回来。这类漏字段只要构造点不止
    一个就会再次发生，所以收敛成一处。

    Serialize a User row into the admin-facing payload.

    One definition rather than one per endpoint: the list and the single-user
    PATCH each built their own, and the PATCH one omitted phone. A missing field
    raises nothing — phone defaults to None on AdminUserOut, so it just returns
    null quietly. The frontend replaces the whole list row with the response
    (AdminPage.tsx), so every admin edit blanked that user's phone until a page
    reload. This recurs as long as there is more than one construction site.
    """
    return AdminUserOut(
        id=u.id,
        email=u.email,
        phone=u.phone,
        nickname=u.nickname,
        role=u.role,
        plan=u.plan,
        planExpiresAt=u.plan_expires_at,
        planNote=u.plan_note,
        createdAt=u.created_at,
        lastActiveAt=u.last_active_at,
        mt5AccountCount=account_count,
        disabledAt=u.disabled_at,
        disabledReason=u.disabled_reason,
        inviteCode=u.invite_code,
        agentUserId=u.agent_user_id,
        agentEmail=extra[0].get(u.agent_user_id or ""),
        isAgent=u.id in extra[1],
        emailVerifiedAt=u.email_verified_at,
        supportTier=u.support_tier,
        supportRevealLimit=u.support_reveal_limit,
    )


@router.get("/users", response_model=dict)
def list_users(
    q: str | None = Query(default=None, max_length=128, description="按昵称、邮箱或手机号模糊搜索 / fuzzy search by nickname, email or phone"),
    plan: str | None = Query(default=None),
    role: str | None = Query(default=None),
    invite_code: str | None = Query(
        default=None,
        alias="inviteCode",
        max_length=64,
        description='按注册归因筛选；传 "none" 筛出完全没有归因的人 / filter by attribution, "none" = unattributed',
    ),
    agent: str | None = Query(
        default=None,
        max_length=64,
        description='按归属代理筛选（user id）；"none" = 平台客户 / filter by owning agent, "none" = platform',
    ),
    limit: int = Query(default=PAGE_SIZE_DEFAULT, ge=1, le=PAGE_SIZE_MAX),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """用户列表：支持按邮箱模糊搜索、按 plan/role 过滤，分页返回。
    User list: fuzzy email search, plan/role filters, paginated."""
    query = db.query(User)
    if q:
        # 邮箱与手机号一起搜：客服拿到的往往只有一个手机号，让他还得先换算成
        # 邮箱才能查，等于这个字段存了也用不上。
        # 号码存的是 E.164（+60...），而人工输入常常不带 +、或者带着本地前导 0，
        # 所以对纯数字的查询词额外补一次「按后缀匹配」——用后几位去撞，能同时
        # 命中 "123456789"、"0123456789"、"+60123456789" 这几种写法。
        # Search phone alongside email: support usually has only a number, and
        # forcing them to resolve it to an email first would make the column
        # useless. Numbers are stored E.164 but typed without the +, or with a
        # local trunk zero, so a digits-only query also matches by suffix.
        # LIKE 的通配符要先转义再拼进模式串：搜索词里的 % 会匹配任意串、_ 匹配任意
        # 单字符，管理员搜 "a_b@x.io" 时命中的会是一批毫不相干的人，而这类"结果多
        # 了几个"在人工核对时极难察觉。escape 字符本身也要先转义，否则 `\` 结尾的
        # 查询词会让数据库报语法错。
        # Escape LIKE wildcards before building the pattern: a % or _ typed into
        # the box silently widens the match, and "a few extra rows" is the kind of
        # wrongness nobody notices by eye. The escape character itself goes first,
        # or a trailing backslash becomes a syntax error.
        like = f"%{_like_escape(q)}%"
        conds = [
            User.email.ilike(like, escape="\\"),
            User.phone.ilike(like, escape="\\"),
            # 客服常常只知道用户在榜单/群里的昵称 / support often only knows the nickname
            User.nickname.ilike(like, escape="\\"),
        ]
        digits = "".join(ch for ch in q if ch.isdigit()).lstrip("0")
        # 去掉前导 0 之后可能什么都不剩（q="000"）。那时这个后缀条件会退化成
        # `phone LIKE '%'`，把所有填了手机号的用户都捞出来——搜索框里打三个零，
        # 返回的却是半个用户表。纯数字都被吃光就等于没有号码可搜，跳过即可。
        # Stripping leading zeros can leave nothing (q="000"), and the suffix
        # condition would degrade to `phone LIKE '%'` — typing three zeros would
        # return every user who has a phone number. No digits left, no suffix match.
        if digits:
            conds.append(User.phone.ilike(f"%{_like_escape(digits)}", escape="\\"))
        query = query.filter(or_(*conds))
    if plan:
        query = query.filter(User.plan == plan)
    if role:
        query = query.filter(User.role == role)
    if invite_code:
        # 「未归因」必须能单独筛出来：批量指派的常见起手式就是"把这批还没归因
        # 的人挂到某个代理下"，没有这一档就只能翻页用眼睛找空格。
        # Unattributed needs a filter of its own: "assign these unattributed
        # people to an agent" is the common opening move, and without it the only
        # way to find them is to page through looking for blanks.
        if invite_code == NO_INVITE:
            query = query.filter(User.invite_code.is_(None))
        else:
            query = query.filter(User.invite_code == invite_code.strip().lower())
    # 直接调用路由函数时（测试）这里会是 Query 默认对象，只认字符串。/ Strings only (direct calls pass Query).
    if isinstance(agent, str) and agent:
        query = query.filter(User.agent_user_id.is_(None) if agent == NO_INVITE else User.agent_user_id == agent)

    total = query.count()
    rows = query.order_by(User.created_at.desc()).offset(offset).limit(limit).all()

    # 批量取这批用户各自绑定的 MT5 账号数，避免逐用户单独查询 / batch-fetch account counts
    user_ids = [u.id for u in rows]
    counts: dict[str, int] = {}
    if user_ids:
        for uid, cnt in (
            db.query(MT5Account.user_id, func.count(MT5Account.id))
            .filter(MT5Account.user_id.in_(user_ids))
            .group_by(MT5Account.user_id)
            .all()
        ):
            counts[uid] = cnt

    extra = _agent_extra(db, rows)
    users = [_user_out(u, counts.get(u.id, 0), extra) for u in rows]
    return {"users": [x.model_dump(mode="json") for x in users], "total": total, "limit": limit, "offset": offset}


# 审计写入搬到 services/audit.py（比赛终审等 services 层也要用，不该反向 import
# router）。这里保留同名别名，本文件几十处调用点不动。
# Audit logging lives in services/audit.py now; same-named alias keeps call sites.
_log_change = log_change


def _resolve_invite_code(db: Session, raw: str | None) -> str | None:
    """把管理端传来的归因码归一并校验，返回要写进 users.invite_code 的值。

    None 或空串 = 清除归因。码一律 strip + lower 后再查：invite_links.code 本身
    全小写，而人从后台复制粘贴时常常带上空格或大小写（invite.py 的
    _normalize_code 出于同样理由存在）。

    码在 invite_links 里不存在（或已软删）就 400。这一条是整个功能里最要紧的校验：写进一个
    不存在的码不会报任何错，只会让这批人从此不属于任何代理，而代理页只会表现为
    "人数莫名其妙少了"，没有任何地方会提示。

    Normalize and validate an attribution code from the admin console, returning
    the value to write into users.invite_code. None or empty clears it. Codes are
    stripped and lowercased before lookup — invite_links.code is lowercase, while
    a code pasted out of the console often carries whitespace or case (the same
    reason _normalize_code exists in invite.py).

    An unknown (or soft-deleted) code 400s. This is the check that matters most here: writing one
    raises nothing and simply orphans everyone in the batch, and the agent page
    would just show inexplicably fewer people.
    """
    if raw is None:
        return None
    code = raw.strip().lower()
    if not code:
        return None
    # 已软删的链接与不存在同一个 400：不能再把人挂到一条删掉的链接上（见 InviteLink 模型注释）。
    # A soft-deleted link answers the same 400 as an unknown code: nobody may be newly
    # attributed to a deleted link (see the InviteLink model).
    if (
        db.query(InviteLink.id)
        .filter(InviteLink.code == code, InviteLink.deleted_at.is_(None))
        .first()
        is None
    ):
        raise HTTPException(
            status_code=400,
            detail=f"邀请码不存在：{code} / No invite link with code {code}",
        )
    return code


def _apply_user_fields(db: Session, admin: User, target: User, fields: dict) -> None:
    """把一份已 exclude_unset 的字段字典落到一个用户上，每个真的要改的字段各写
    一条审计。单用户 PATCH 与批量 PATCH 共用本函数。

    收敛成一处而不是两边各写一遍：这两段此前是逐字重复的，加第五个字段（归因码）
    时只改一边不会有任何报错——批量那条路径会安静地忽略这个字段，管理员勾了十个
    人点保存、提示"已更新 10 位"，而归因一个都没写进去。同一个文件里 _user_out
    的注释讲的是同一件事。

    Apply an exclude_unset field dict to one user, writing one audit row per field
    that actually changes. Shared by the single-user and bulk PATCH handlers.

    One definition rather than two: these bodies were duplicated verbatim, and
    adding a fifth field (the attribution code) to only one of them raises
    nothing — the bulk path would quietly drop it, reporting "10 updated" while
    writing no attribution at all. See _user_out's comment in this file for the
    same lesson.
    """
    if "role" in fields and fields["role"] is not None:
        _log_change(db, admin.id, target.id, "role", target.role, fields["role"])
        # 客服被降为普通用户：名下进行中的跟进退回待分配池、工单解除指派（设计 §2.2）。
        # A support agent demoted to user: active follow-ups return to the pool and
        # ticket assignments are cleared (design §2.2).
        if target.role == "support" and fields["role"] == "user":
            from app.services.support_desk import release_staff_assignments

            release_staff_assignments(db, target, admin.id)
        target.role = fields["role"]
    if "supportTier" in fields:
        _log_change(db, admin.id, target.id, "support_tier", target.support_tier, fields["supportTier"])
        target.support_tier = fields["supportTier"]
    if "plan" in fields and fields["plan"] is not None:
        _log_change(db, admin.id, target.id, "plan", target.plan, fields["plan"])
        target.plan = fields["plan"]
        # 管理员手动改等级视为权威操作，覆盖任何试用状态。
        # An admin's manual plan change is authoritative and overrides any trial state.
        target.plan_is_trial = False
    if "planExpiresAt" in fields:
        _log_change(db, admin.id, target.id, "plan_expires_at", target.plan_expires_at, fields["planExpiresAt"])
        target.plan_expires_at = fields["planExpiresAt"]
    if "planNote" in fields:
        _log_change(db, admin.id, target.id, "plan_note", target.plan_note, fields["planNote"])
        target.plan_note = fields["planNote"]
    if "inviteCode" in fields:
        # 传进来的已经是 _resolve_invite_code 校验过的值（调用方负责校验一次，
        # 而不是每个目标各查一遍库）。
        # Already validated by _resolve_invite_code — the caller checks once
        # rather than re-querying per target.
        _log_change(db, admin.id, target.id, "invite_code", target.invite_code, fields["inviteCode"])
        target.invite_code = fields["inviteCode"]
    if "agentUserId" in fields:
        # 调用方已用 check_customer_agent 整批校验过。/ Validated for the whole batch by the caller.
        set_customer_agent(db, admin.id, target, fields["agentUserId"] or None)


def _guard_admin_demotion(db: Session, admin: User, targets: list[User], fields: dict) -> None:
    """降权前的两道闸：① 不能把自己降成普通用户；② 不能把最后一个在用的管理员降掉。

    停用那一侧（_require_disable_target）的"不能停用管理员"只有在降权本身守得住时才
    有意义：否则"先降权、再停用"两步就能把最后一个管理员（包括自己）关在门外，而
    这张表没有后台之外的恢复入口。降其他管理员仍然允许（审计照写 role 一行），只是
    不能降到一个都不剩。批量与单个共用；批量时整批先算再动，不留半截状态。

    "在用"的管理员 = role=admin 且未停用。计数时对这些行 FOR UPDATE：两个管理员同时
    互相降权时，后到的那个会等前一个提交后重读，看到对方已不是管理员而被拒——否则
    两边各自看到"还剩一个"，一起提交后一个管理员都不剩（SQLite 忽略该子句，无碍）。

    Two gates before a demotion: you can't demote yourself, and you can't demote the
    last active admin. The disable-side "admins can't be disabled" rule only holds if
    demotion is guarded too — otherwise demote-then-disable locks out the last admin
    (yourself included), with no recovery outside the database. Demoting other admins
    stays allowed (the role audit row records it). The admin rows are locked FOR UPDATE
    while counting so two admins demoting each other concurrently can't both pass.
    """
    new_role = fields.get("role")
    if new_role is None or new_role == "admin":
        return
    demoted = {t.id for t in targets if t.role == "admin"}
    if not demoted:
        return
    if admin.id in demoted:
        raise HTTPException(
            status_code=400,
            detail="不能取消自己的管理员权限 / You cannot remove your own admin role",
        )
    active_admins = {
        row.id
        for row in db.query(User.id)
        .filter(User.role == "admin", User.disabled_at.is_(None))
        .with_for_update()
        .all()
    }
    if not (active_admins - demoted):
        raise HTTPException(
            status_code=400,
            detail="至少要保留一个管理员 / At least one active admin must remain",
        )


def _log_settings_diff(db: Session, admin_id: str, prefix: str, old: dict, new: dict) -> None:
    """平台设置的审计：逐键比较，只给**真的变了**的键各写一条带旧值的行。

    此前这一批端点全是 `_log_change(..., f"setting:{prefix}", None, json.dumps(new))`
    ——old_value 恒为 None。审计行存在的唯一理由是回答"改之前是多少"，记一个
    永远是 null 的旧值等于没记：定价被调过一次之后，再想知道上一档价格只能翻
    数据库备份。合作券商锁那个端点（put_settings）本来就是逐键 diff 的写法，
    这里把其余八处统一成同一套。

    逐键而不是整份：整份 JSON 的 diff 要人眼比对两个几百字符的字符串才能看出
    改了哪一项，而按键拆开之后「谁把年付价从 199 改成 99」是一行就能读懂的事。
    值统一走 json.dumps，避免 True/"true"、1/1.0 这类 str() 差异被误判成变化。

    Per-key audit for the platform-settings endpoints. These all used to log a
    None old_value, which defeats the only purpose an audit row has — answering
    "what was it before". The partner-broker endpoint (put_settings) already
    diffs per key; this brings the other eight in line. Per key rather than
    whole-document because a JSON blob diff has to be eyeballed, and values go
    through json.dumps so True vs "true" isn't mistaken for a change.
    """
    for key, new_value in new.items():
        _log_change(
            db,
            admin_id,
            admin_id,
            f"setting:{prefix}:{key}",
            json.dumps(old.get(key), ensure_ascii=False),
            json.dumps(new_value, ensure_ascii=False),
        )


@router.patch("/users/bulk", response_model=dict)
def bulk_update_users(
    body: AdminBulkUserUpdate,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """批量调整多个用户的角色/等级/到期时间/备注/注册归因，逻辑与单个用户的 PATCH 完全一致，
    只是对一批目标各跑一遍；每个用户每个实际变化的字段仍各写一条审计日志——
    批量操作不会因为"批量"而降低可追责性。

    注册路由时必须排在 PATCH /users/{{user_id}} 之前：否则 "bulk" 会被当成
    user_id 匹配到那条参数化路由上。

    Bulk-adjust role/plan/expiry/note/attribution for several users at once — same logic
    as the single-user PATCH, just run per target; every field that actually
    changes on every user still gets its own audit row. A bulk operation
    doesn't get less traceable just for being bulk.

    Must be registered before PATCH /users/{{user_id}} — otherwise "bulk"
    would be captured as a user_id by that parameterized route.
    """
    fields = body.model_dump(exclude_unset=True, exclude={"userIds"})
    if not fields:
        raise HTTPException(status_code=400, detail="没有要修改的字段 / No fields to update")

    # 归因码在进循环**之前**校验一次：码是错的就整批都不动，而不是改到第三个
    # 人时抛 400、留下前两个已改、后面没改的半截状态。
    # Validate the code once before the loop: a bad code aborts the whole batch
    # rather than 400-ing on the third target and leaving the first two changed.
    if "inviteCode" in fields:
        fields["inviteCode"] = _resolve_invite_code(db, fields["inviteCode"])

    targets = db.query(User).filter(User.id.in_(body.userIds)).all()
    if "agentUserId" in fields:
        check_customer_agent(db, targets, fields["agentUserId"] or None)
    _guard_admin_demotion(db, admin, targets, fields)
    for target in targets:
        _apply_user_fields(db, admin, target, fields)
    db.commit()
    return {"updated": len(targets)}


@router.patch("/users/{user_id}", response_model=AdminUserOut)
def update_user(
    user_id: str,
    body: AdminUserUpdate,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """调整某用户的角色 / 订阅等级 / 到期时间 / 备注 / 注册归因，每个实际变化的字段各写一条审计日志。
    Adjust a user's role / plan / expiry / note / attribution; each field that
    actually changes gets its own audit log row."""
    target = db.query(User).filter(User.id == user_id).first()
    if not target:
        raise HTTPException(status_code=404, detail="用户不存在 / User not found")

    fields = body.model_dump(exclude_unset=True)
    if "inviteCode" in fields:
        fields["inviteCode"] = _resolve_invite_code(db, fields["inviteCode"])

    if "agentUserId" in fields:
        check_customer_agent(db, [target], fields["agentUserId"] or None)
    _guard_admin_demotion(db, admin, [target], fields)
    _apply_user_fields(db, admin, target, fields)

    db.commit()
    db.refresh(target)

    account_count = db.query(func.count(MT5Account.id)).filter(MT5Account.user_id == target.id).scalar() or 0
    return _user_out(target, account_count, _agent_extra(db, [target]))


# ---------- 账号停用 / account disable ----------
#
# 停用是**闸门**，与 plan（等级）分开——为什么分开见 models 里 disabled_at 的注释。
# 这两个端点只动 disabled_at / disabled_reason / token_version 三样，绝不碰 plan、
# 不碰到期时间、不删任何数据：恢复时把两列清掉，这个人的历史、归因、成绩原样还在。
#
# Disabling is a gate, not a tier (see disabled_at in models). These two endpoints
# touch only disabled_at / disabled_reason / token_version — never plan, never the
# expiry, and they delete nothing, so enabling restores the account intact.


def _audit_disable_state(user: User) -> str:
    """把停用状态序列化成审计行里的一个值 / the disable state as one audit value."""
    return json.dumps(
        {
            "disabledAt": user.disabled_at.isoformat() if user.disabled_at else None,
            "reason": user.disabled_reason,
        },
        ensure_ascii=False,
    )


def _require_disable_target(db: Session, admin: User, user_id: str) -> User:
    """取出可停用的目标用户，否则抛错（只用于停用，恢复那侧刻意不套这两条）。

    两条硬规则：
    ① 不能停用自己——手滑一次就是把自己锁在门外，而解锁的入口正好也在门里面；
    ② 不能停用其他管理员。管理员之间互停是一条能把**所有人**关在外面的路径
       （两人互停，或一人把其余管理员全停掉），而这张表没有任何后台之外的恢复
       入口，真锁死了只能上服务器改库。管理员不该被停用，该被降权：先把 role
       改成 user（PATCH /users/{id}），再停用——多的这一步是有意的，它让"封掉
       一个同事"成为一个需要明确两步的决定，而不是一次误点。

    Two hard rules: an admin can't disable themselves (one slip locks you out of
    the only console that could undo it), and can't disable another admin (mutual
    or sweeping disables can lock *everyone* out, with no recovery path short of
    editing the database by hand). Demote first (PATCH role -> user), then
    disable; the extra step is deliberate — banning a colleague should be a
    decision, not a misclick.
    """
    target = db.query(User).filter(User.id == user_id).first()
    if not target:
        raise HTTPException(status_code=404, detail="用户不存在 / User not found")
    if target.id == admin.id:
        raise HTTPException(status_code=400, detail="不能停用自己 / You cannot disable your own account")
    if target.role == "admin":
        raise HTTPException(
            status_code=400,
            detail=(
                "不能停用管理员账号，请先把角色改为普通用户 / "
                "Admin accounts cannot be disabled — change the role to user first"
            ),
        )
    return target


@router.post("/users/{user_id}/disable", response_model=AdminUserOut)
def disable_user(
    user_id: str,
    body: AdminUserDisableIn,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """停用某账号：立刻失效其全部会话，之后所有需要登录的接口都返回 403 并带上原因。

    token_version 同步自增，与改密码同一处理：停用只写 disabled_at 的话，这个人手里
    那张有效期 30 天的 token 仍然能通过滑动续期一直换新，封号要等到他自己退出登录
    才生效。自增之后旧 token 全部作废，连不经过 get_current_user 的入口（WebSocket
    建连只校验 tv）也一并断掉。

    重复停用一个已停用的账号不报错，按"改原因"处理（审计里看得到旧原因）。

    Disable an account: every existing session dies immediately and every
    authenticated endpoint then returns 403 with the reason. token_version is
    bumped exactly as on a password change — writing disabled_at alone would leave
    the user's 30-day token valid (and self-renewing), so the ban would only land
    when they happened to log out. The bump also covers entry points that never
    call get_current_user, such as a WebSocket connect, which checks tv only.
    Disabling an already-disabled account is not an error; it edits the reason.
    """
    target = _require_disable_target(db, admin, user_id)

    before = _audit_disable_state(target)
    reason = (body.reason or "").strip() or None
    # naive UTC：与库里其它时间列（created_at / last_active_at）同一口径。
    # Naive UTC, like every other datetime column in this schema.
    target.disabled_at = datetime.now(timezone.utc).replace(tzinfo=None)
    target.disabled_reason = reason
    target.token_version = (target.token_version or 0) + 1
    _log_change(db, admin.id, target.id, "account:disable", before, _audit_disable_state(target))
    # 停用的客服：跟进退回待分配池、工单解除指派（设计 §2.2）/ release a disabled agent's work
    if target.role == "support":
        from app.services.support_desk import release_staff_assignments

        release_staff_assignments(db, target, admin.id)
    db.commit()
    # 桥接走 API Token 而不是 JWT，上面的 token_version 自增挡不住它；它的鉴权缓存里
    # 还放着停用前装载的 User。commit 之后换共享版本号，所有 worker 约 1 秒内回库
    # 看到 disabled_at，桥接请求随即 403。
    # The bridge authenticates by API token, which the token_version bump doesn't
    # touch, and its auth cache still holds the pre-disable User. Bumping the
    # shared version after commit makes every worker reload within ~1s.
    BRIDGE_AUTH_VERSION.bump()
    db.refresh(target)

    account_count = db.query(func.count(MT5Account.id)).filter(MT5Account.user_id == target.id).scalar() or 0
    return _user_out(target, account_count, _agent_extra(db, [target]))


@router.post("/users/{user_id}/enable", response_model=AdminUserOut)
def enable_user(
    user_id: str,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """恢复某账号：清掉两列即可，该用户重新登录后一切照旧。

    这里**不动** token_version：停用时作废的那些 token 本来就该留在作废状态（其中
    可能正有一张是被封的原因），恢复不是"把旧会话还给他"，是"允许他重新登录"。

    恢复这一侧**不套停用的那两条规则**（不能停自己、不能停管理员）：那两条是为了
    防止把人关在门外，而恢复是往开的方向走，套上去只会制造一个死结——比如一个被
    停用的账号事后被提成了管理员，再想恢复就没有任何入口了。

    Enabling clears the two columns; the user logs in again and everything is as
    it was. token_version is deliberately left alone: the tokens invalidated at
    disable time should stay invalid (one of them may be why the account was
    banned). Enabling restores access, not old sessions. The disable-side guards
    are *not* applied here: they exist to keep people from being locked out, and
    this direction unlocks — applying them would create a dead end (a disabled
    account later promoted to admin could never be restored).
    """
    target = db.query(User).filter(User.id == user_id).first()
    if not target:
        raise HTTPException(status_code=404, detail="用户不存在 / User not found")

    before = _audit_disable_state(target)
    target.disabled_at = None
    target.disabled_reason = None
    _log_change(db, admin.id, target.id, "account:enable", before, _audit_disable_state(target))
    db.commit()
    # 同理：让缓存着「已停用」实例的 worker 立即回库，恢复后桥接不必等 TTL。
    # Likewise, so cached "disabled" instances don't keep refusing until the TTL.
    BRIDGE_AUTH_VERSION.bump()
    db.refresh(target)

    account_count = db.query(func.count(MT5Account.id)).filter(MT5Account.user_id == target.id).scalar() or 0
    return _user_out(target, account_count, _agent_extra(db, [target]))


@router.post("/users/{user_id}/verify-email", response_model=AdminUserOut)
def mark_email_verified(
    user_id: str,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """管理员手动把某账号标成「邮箱已验证」。

    给收不到验证信的用户兜底：国内邮箱对境外发信源常拦截或延迟，用户联系客服、
    确认身份后由管理员放行。与用户自己点链接走同一个 mark_verified——注册时扣下
    的邀请试用也会照样补发，两条路结果一致。已验证则原样返回，不报错、不写审计。

    只有「标记」没有「撤销」：撤销没有真实用途（验证只是证明邮箱收得到信），反而
    会把一个已经绑了 MT5 的人弄进一个半拦截的怪状态。

    Manually mark an account's email as verified — the fallback for users whose
    verification mail never arrives. Goes through the same mark_verified as the
    link, so a held-back invite trial is granted here too. Idempotent. There is
    deliberately no "unverify": it has no real use and would strand an account
    that has already bound MT5 in a half-gated state.
    """
    from app.services.email_verification import mark_verified

    target = db.query(User).filter(User.id == user_id).first()
    if not target:
        raise HTTPException(status_code=404, detail="用户不存在 / User not found")
    if target.email_verified_at is None:
        mark_verified(db, target)
        _log_change(db, admin.id, target.id, "account:verify_email", "unverified", "verified")
        db.commit()
        db.refresh(target)

    account_count = db.query(func.count(MT5Account.id)).filter(MT5Account.user_id == target.id).scalar() or 0
    return _user_out(target, account_count, _agent_extra(db, [target]))


@router.get("/users/{user_id}/overview", response_model=dict)
def user_overview(
    user_id: str,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """用户档案抽屉（2026-10-28）：管理端任何列表点用户名打开。一次给齐——用户表那一行的
    数据、客户卡片同一份资料（MT5、比赛、付费总额，admin 视角不脱敏）、最近登录 IP 与
    同 IP 的其他账户数、最近动态时间线。只读。
    The user drawer (2026-10-28), opened from any admin list: the user-table row, the
    customer-card profile (MT5, competitions, paid total — unmasked for admins), recent
    login IPs with the count of other accounts on them, and the recent-activity timeline.
    Read-only."""
    from app.models import UserIp
    from app.services.deps import staff_ctx_for
    from app.services.support_view import serialize_customer
    from app.services.user_activity import recent_activity

    target = db.query(User).filter(User.id == user_id).first()
    if not target:
        raise HTTPException(status_code=404, detail="用户不存在 / User not found")
    ctx = staff_ctx_for(admin)
    account_count = db.query(func.count(MT5Account.id)).filter(MT5Account.user_id == target.id).scalar() or 0
    ips = (
        db.query(UserIp)
        .filter(UserIp.user_id == target.id)
        .order_by(UserIp.last_seen_at.desc())
        .limit(5)
        .all()
    )
    shared = 0
    if ips:
        shared = (
            db.query(func.count(func.distinct(UserIp.user_id)))
            .filter(UserIp.ip.in_([r.ip for r in ips]), UserIp.user_id != target.id)
            .scalar()
            or 0
        )
    return {
        "user": _user_out(target, account_count, _agent_extra(db, [target])).model_dump(mode="json"),
        "customer": serialize_customer(db, target, ctx),
        "ips": [
            {
                "ip": r.ip,
                "place": " ".join(x for x in (r.country, r.province, r.city) if x) or None,
                "lastSeenAt": r.last_seen_at,
            }
            for r in ips
        ],
        "sameIpUsers": int(shared),
        "activity": recent_activity(db, target, ctx),
    }
