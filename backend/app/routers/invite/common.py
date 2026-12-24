"""路由、生成邀请码、链接的公共读法 / routers, code generation, shared link readers"""
import json
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, HTTPException
from sqlalchemy.orm import Session

from app.models import Competition, InviteLink, User
from app.schemas import InviteLinkAgentOut, InviteLinkOut
from app.services import invite_trial
from app.services.email_domains import alias_trial_used


router = APIRouter(prefix="/invite", tags=["invite"])
# require_admin 是**两处都挂**，不是二选一：main.py 挂载时的 router 级依赖是兜底
# （漏写逐端点声明也不会裸奔），下面每个端点再各自声明一次，让路由函数自己就能
# 看出它是管理员专属的。tickets.admin_router 也是这么做的。FastAPI 对同一个依赖
# 在单次请求内只求值一次，重复声明不会多打一次库。
# 别把这里改写成「只在挂载点声明」——那会让人以为端点上的 Depends 是冗余的而
# 顺手删掉，于是安全性就全押在 main.py 那一行上了。
# require_admin is declared in *both* places, not either/or: the router-level
# dependency at mount time in main.py is the backstop (a forgotten per-endpoint
# dep can never ship an open endpoint), and each endpoint below declares it
# again so the guard is visible at the handler itself. tickets.admin_router does
# the same. FastAPI caches identical dependencies per request, so the repetition
# costs no extra DB work. Do not rewrite this as "declared at mount only" — that
# reads as if the per-endpoint deps were redundant and invites deleting them.
admin_router = APIRouter(prefix="/admin/invite-links", tags=["admin"])
# 代理页：只要求登录，不要求管理员。「是不是代理」不看 role，看 agent_nodes 里有没有
# 这个人的节点（见 services/agents.is_agent）；每个端点再各自按范围 / 链接归属校验，
# 不属于自己的一律 404——不给「存在但不是你的」这种信号。
# Agent view: login only, no admin. Agent-ness is having a node in agent_nodes;
# every endpoint re-checks scope / link ownership and answers 404 otherwise.
agent_router = APIRouter(prefix="/agent", tags=["agent"])
# 代理层级的管理端（rev 50 从 /admin/invite-links 下面独立出来）。require_admin 两处都挂，理由同上。
# Admin side of the agent tree (split out of /admin/invite-links in rev 50); admin-guarded twice as above.
admin_agents_router = APIRouter(prefix="/admin/agents", tags=["admin"])

# 短码字符集：剔除易混淆的 0/O/1/l/I。8 位 ≈ 31^8 ≈ 8.5 千亿组合，随机碰撞
# 由唯一查询兜底、生成时重试。
# Code alphabet with ambiguous 0/O/1/l/I removed. 8 chars ≈ 8.5e11
# combinations; collisions are handled by the uniqueness lookup + retry.
_CODE_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz"
_CODE_LENGTH = 8


def generate_code() -> str:
    return "".join(secrets.choice(_CODE_ALPHABET) for _ in range(_CODE_LENGTH))


def new_unique_code(db: Session) -> str:
    for _ in range(10):
        code = generate_code()
        if db.query(InviteLink).filter(InviteLink.code == code).first() is None:
            return code
    # 8.5 千亿的空间里 10 连撞不可能是运气，是别的东西坏了（比如字符集被改短）。
    # Ten straight collisions in an 8.5e11 space is not luck — something broke.
    raise HTTPException(
        status_code=500,
        detail="生成邀请码失败，请重试 / Failed to generate an invite code, please retry",
    )


_normalize_code = invite_trial.normalize_code


def record_click(db: Session, code: str) -> None:
    """点击计数：条件原子 UPDATE；未命中（不存在/已停用）静默不计。"""
    db.query(InviteLink).filter(
        InviteLink.code == _normalize_code(code),
        InviteLink.is_active.is_(True),
        InviteLink.deleted_at.is_(None),
    ).update({InviteLink.clicks: InviteLink.clicks + 1}, synchronize_session=False)
    db.commit()


_active_link = invite_trial.active_link


# 选码（来源 / 归属 / 开户跳转的旧口径）住在 services/attribution.py；pick_ref 在上面从那里
# 导入、在这里当本模块的名字用，既有调用方与测试不必跟着搬。
# Ref picking lives in services/attribution; pick_ref is re-exported for existing callers.


def offer_days(db: Session, code: str) -> int | None:
    """这个 ref 码此刻能带来几天试用；不带返回 None。

    与 record_click 同层的纯服务函数，路由 offer 只是它的薄壳。拆开是为了可测：
    路由挂着限流装饰器，slowapi 要求 request 是真的 Request 实例，而本仓库的测试
    是 service 级的、没有 TestClient（既有用例同样只测 record_click、不测 click）。

    Service-layer twin of record_click; the offer route is a thin wrapper over
    it. Split out for testability: the route carries the rate limiter, which
    demands a genuine Request, and this repo's tests are service-level with no
    TestClient — the same reason record_click exists alongside click.
    """
    link = _active_link(db, code)
    return _trial_grant_days(db, link) if link is not None else None


_trial_grant_days = invite_trial.link_trial_days


def _plan_note(db: Session, link: InviteLink) -> str:
    """注册时快照进 users.plan_note 的备注。比赛推广链接写成「比赛名·标记」，用户
    列表里一眼看出是哪场比赛拉来的；比赛是软引用（无外键），找不到就退回标记。
    The note snapshotted at signup. Competition links read "competition·label"
    so the admin user list shows which competition brought the user in; the
    competition is a soft reference (no FK), so a missing row falls back to the label."""
    if link.competition_id:
        comp = db.get(Competition, link.competition_id)
        if comp is not None:
            return f"{comp.name}·{link.label}"
    return link.label


def apply_invite(
    db: Session,
    user: User,
    ref: str | None,
    *,
    grant_trial: bool = True,
    agent_owner: str | None = None,
) -> int | None:
    """注册归因与自动试用发放：ref 命中开了送试用的活跃链接时，注册即开通
    PRO 试用；否则仅写入备注快照与归因码。

    grant_trial=False 只归因、不发试用：邮箱密码注册走这条——试用要等邮箱验证
    通过后由 grant_deferred_invite_trial 补发（见那个函数）。Google 注册的邮箱
    创建即验证，仍走默认的当场发放。
    grant_trial=False attributes without granting: password sign-ups take this
    path and get the trial from grant_deferred_invite_trial once the address is
    verified. Google sign-ups are verified at creation and keep the default.

    返回实际发放的试用天数，未发放为 None。Task 3 的 auth.py 靠这个返回值
    决定是否写审计行。

    rev 50：ref 是**来源**（写 invite_code，试用也看它）；agent_owner 是 attribution.pick_signup
    另外挑出的**归属代理**，写 agent_user_id。没传 agent_owner 时退回来源链接自己的主人。
    rev 50: `ref` is the source (invite_code; the trial follows it); agent_owner
    is the owning agent picked separately by attribution.pick_signup, written to
    agent_user_id, falling back to the source link's own owner.

    只应在**新建用户**的路径上调用（auth.register / google 的创建分支）。
    Google 端点是查找或创建二合一，对已存在的用户应用 ref 会覆盖管理员手写
    的备注、伪造注册来源；invite_code 已有值时也不覆盖，同一用户只归因一次。

    Registration attribution and auto-trial grant: if ref matches an active link
    with the per-link switch on, the registration grants PRO trial immediately;
    otherwise, just write the note and code. Returns the number of trial days
    actually granted, or None. Task 3's auth.py branches on this return value
    to decide whether to write an audit row.

    Call only on user-creation paths (register / google's create branch): the
    Google endpoint is find-or-create, and applying ref to an existing user
    would clobber the admin's hand-written note and fabricate attribution.
    An already-set invite_code is never overwritten either.
    """
    if not ref:
        return None
    if user.invite_code is not None:
        return None
    link = _active_link(db, ref)
    if link is None:
        return None  # 乱填/停用的 code 静默忽略，注册照常 / bad codes never block signup
    user.plan_note = _plan_note(db, link)
    user.invite_code = link.code
    if user.agent_user_id is None:
        user.agent_user_id = agent_owner or link.owner_user_id

    if not grant_trial:
        return None
    days = _trial_grant_days(db, link)
    if days is None:
        return None
    # 同一收件箱（规范邮箱）下别的账号用过试用 / 付过费：只归因、不发试用。这条路是 Google
    # 新建账号，user 还没 INSERT，排除自己不需要 id。
    # Another account on the same mailbox used a trial or paid: attribute only.
    # The user isn't inserted yet, so there is nothing of its own to exclude.
    if alias_trial_used(db, user.email, exclude_user_id=user.id):
        return None

    # 注册即开通：直接写在**尚未 INSERT** 的 user 对象上。
    #
    # 这里刻意**不用** payments.claim_trial 那套条件原子 UPDATE。那套防的是同
    # 一个已存在用户并发点两次领取；而此刻这一行在库里还不存在，没有并发对手，
    # 原子性由注册那一次 commit 提供。别"补"一个 UPDATE 上来——它不会更安全，
    # 只会对着一行不存在的记录空转。
    #
    # 字段与 claim_trial 完全一致（同一份权益）：到期后由
    # services/plan_expiry.py 的既有机制自动降回 FREE，本功能不新增到期逻辑。
    #
    # Granted by writing straight onto the not-yet-INSERTed user object. The
    # conditional atomic UPDATE used by payments.claim_trial is deliberately
    # absent: it guards against one existing user double-clicking, but this row
    # does not exist yet, so there is no competitor and atomicity comes from the
    # registration commit. Adding one would not be safer — it would update zero
    # rows. Fields match claim_trial exactly (same entitlement); expiry is
    # handled by the existing plan_expiry mechanism, unchanged.
    now = datetime.now(timezone.utc)
    user.plan = "PRO"
    user.plan_expires_at = now + timedelta(days=days)
    user.trial_used_at = now
    user.plan_is_trial = True
    return days


def _link_kind(link: InviteLink) -> str:
    """链接分类（设计 2026-10-27 §4.2），全部由数据推导。比赛链接不能有主人，所以先看 competition_id。
    Derived kind; competition links can't have an owner."""
    if link.competition_id:
        return "competition"
    return "agent" if link.owner_user_id else "platform"


def _link_out(
    link: InviteLink,
    registrations: int,
    agents: list[InviteLinkAgentOut] | None = None,
    *,
    competition_name: str | None = None,
    entries: int = 0,
    registrations_month: int = 0,
    owned_customers: int = 0,
) -> InviteLinkOut:
    return InviteLinkOut(
        id=link.id,
        code=link.code,
        label=link.label,
        clicks=link.clicks,
        registrations=registrations,
        isActive=link.is_active,
        grantsTrial=bool(link.grants_trial),
        createdAt=link.created_at,
        agents=agents or [],
        competitionId=link.competition_id,
        competitionName=competition_name,
        channel=link.channel,
        openAccountUrl=link.open_account_url,
        deletedAt=link.deleted_at,
        kind=_link_kind(link),
        entries=entries,
        registrationsMonth=registrations_month,
        ownedCustomers=owned_customers,
    )


def _audit_value(link: InviteLink) -> str:
    return json.dumps(
        {
            "label": link.label,
            "isActive": link.is_active,
            "grantsTrial": bool(link.grants_trial),
            "competitionId": link.competition_id,
            "channel": link.channel,
            "openAccountUrl": link.open_account_url,
        },
        ensure_ascii=False,
    )
