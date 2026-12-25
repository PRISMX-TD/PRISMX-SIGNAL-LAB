"""代理层级：上下级、任命、撤回 / the agent tree: levels, appointments, revocation"""
from datetime import datetime

from fastapi import HTTPException
from sqlalchemy import and_, func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models import AgentNode, InviteLink, MT5Account, PageVisitorDay, User
from app.routers.admin import _like_escape
from app.schemas import (
    AdminAgentAppoint, AdminAgentMove, AdminAgentPlanRight, AdminAgentTreeLinkOut,
    AdminAgentTreeNodeOut, AdminAgentTreeOut, AdminLinkOwnerUpdate, AgentPlanUpdate,
    AgentTeamNodeOut, AgentTeamOut, AgentTreeUserOut, AgentTreeUsersOut,
)
from app.services.agent_tree import (
    add_node, descendants, is_customer, links_by_code, lock_tree, move_node, node_of, remove_node,
    set_link_owner, subtree_height,
)
from app.services.audit import log_change as _log_change
from app.services.notification_feed import (
    KIND_AGENT_PROMOTED, KIND_AGENT_TREE_CHANGE, create_notification, notify_ws,
)
from app.services.pagination import PAGE_SIZE_DEFAULT
from app.services.settings_store import get_agent_settings
from .common import _audit_value, new_unique_code
from .agents import (
    _MSG_HAS_CHILDREN, _active_window_start, _has_children, _last_active_days, _mt5_accounts,
)
from .scope import (
    _MSG_DIRECT_ONLY, _MSG_TOP_ONLY, _MSG_USER_NOT_FOUND, _Scope, _caller_level,
    _require_plan_right, _require_top, _tree_target,
)
from .plans import _apply_agent_plan, _notify_admins_agent_write


def _via_of(scope: _Scope, u: User) -> str | None:
    """这个人在树上挂在谁下面：代理看节点的上级，客户看归属。
    Whom this person hangs under: an agent's parent, a customer's owner."""
    if u.id in scope.parent_of:
        return scope.parent_of[u.id]
    return u.agent_user_id


def _tree_user_outs(
    db: Session, rows: list[User], scope: _Scope, show_levels: bool = True
) -> list[AgentTreeUserOut]:
    """一批客户行：活跃日、MT5、挂在哪个代理下、自己是不是代理，各一条批量查询。
    show_levels=False（二级起的代理在看）时只说是不是代理、不给层级。
    A batch of customer rows; one batched query per extra column. With
    show_levels=False (a sub-agent viewing) only isAgent is given, no level."""
    ids = [u.id for u in rows]
    last_active = _last_active_days(db, ids)
    accounts = _mt5_accounts(db, ids)
    levels = (
        dict(db.query(AgentNode.user_id, AgentNode.depth).filter(AgentNode.user_id.in_(ids)).all())
        if ids
        else {}
    )
    via_ids = list({v for v in (_via_of(scope, u) for u in rows) if v})
    vias = {o.id: o for o in db.query(User).filter(User.id.in_(via_ids)).all()} if via_ids else {}
    out = []
    for u in rows:
        via = vias.get(_via_of(scope, u) or "")
        out.append(
            AgentTreeUserOut(
                nickname=u.nickname,
                email=u.email,
                plan=u.plan,
                createdAt=u.created_at,
                planExpiresAt=u.plan_expires_at,
                lastActiveDay=last_active.get(u.id),
                mt5Accounts=accounts.get(u.id, []),
                viaEmail=via.email if via else None,
                viaNickname=via.nickname if via else None,
                isAgent=u.id in levels,
                agentLevel=levels.get(u.id) if show_levels else None,
            )
        )
    return out


def _owner_counts(db: Session, owner_ids: list[str]) -> tuple[dict, dict, dict]:
    """按归属代理汇总：(客户数, 近 7 日活跃人数, 已连 MT5 人数)，各一条 GROUP BY。只数普通客户。
    Per owning agent: customers, 7-day actives, MT5-connected; one GROUP BY each."""
    if not owner_ids:
        return {}, {}, {}
    base = (User.agent_user_id.in_(owner_ids), is_customer())
    regs = dict(db.query(User.agent_user_id, func.count(User.id)).filter(*base).group_by(User.agent_user_id).all())
    active = dict(
        db.query(User.agent_user_id, func.count(func.distinct(PageVisitorDay.user_id)))
        .join(PageVisitorDay, PageVisitorDay.user_id == User.id)
        .filter(*base, PageVisitorDay.day >= _active_window_start())
        .group_by(User.agent_user_id)
        .all()
    )
    mt5 = dict(
        db.query(User.agent_user_id, func.count(func.distinct(MT5Account.user_id)))
        .join(MT5Account, MT5Account.user_id == User.id)
        .filter(*base, MT5Account.revoked_at.is_(None))
        .group_by(User.agent_user_id)
        .all()
    )
    return regs, active, mt5


def agent_team(db: Session, user: User) -> AgentTeamOut:
    """我的团队：自己 + 全部下级，每人带直属客户数、整棵子树客户数、近 7 日活跃、已连 MT5。
    数字按归属（users.agent_user_id）汇总。自己那一行不带上级——下级看不到上级。
    The caller's team: self plus every descendant, with direct and subtree
    customer counts, 7-day actives and MT5 head count, summed by owning agent.
    The caller's own row carries no parent: looking upwards is not possible."""
    max_depth = get_agent_settings(db)["agent_max_depth"]
    level = _caller_level(db, user)
    if level is None:
        return AgentTeamOut(level=None, canManage=False, canSetPlan=False, maxDepth=max_depth, nodes=[])
    scope = _Scope(db, user)
    nodes = scope.nodes
    direct, act, m5 = _owner_counts(db, scope.owner_ids)
    # 宽度优先倒过来走 = 先子后父，每个节点加到父节点上时自己的子树已经算完。
    # Reversed breadth-first visits children before parents, so each subtree total
    # is final by the time it is added to its parent.
    team = dict(direct)
    for n in reversed(nodes):
        team[n.parent_user_id] = team.get(n.parent_user_id, 0) + team.get(n.user_id, 0)
    ids = scope.owner_ids
    people = {u.id: u for u in db.query(User).filter(User.id.in_(ids)).all()}
    me = node_of(db, user.id)

    def row(uid: str, lvl: int | None, parent: str | None, created) -> AgentTeamNodeOut:
        u = people.get(uid)
        p = people.get(parent) if parent else None
        return AgentTeamNodeOut(
            email=u.email if u else "",
            nickname=u.nickname if u else None,
            level=lvl,
            parentEmail=p.email if p else None,
            isSelf=uid == user.id,
            directCustomers=direct.get(uid, 0),
            teamCustomers=team.get(uid, 0),
            activeUsers7d=act.get(uid, 0),
            mt5Users=m5.get(uid, 0),
            createdAt=created,
        )

    # 层级只给一级代理看：二级起连自己是第几级都不下发（下级的层级减一就是自己的，一起抹掉）。
    # Levels go to top-level agents only — a sub-agent's children would give theirs away too.
    top = level == 1
    out = [row(user.id, level if top else None, None, me.created_at if me else None)]
    out += [row(n.user_id, (n.depth or 1) if top else None, n.parent_user_id, n.created_at) for n in nodes]
    return AgentTeamOut(
        isAgent=True,
        level=level if top else None,
        canManage=top,
        canPromote=level < max_depth,
        canSetPlan=bool(me and me.can_set_plan),
        canViewReports=bool(me and me.can_view_reports),
        maxDepth=max_depth,
        nodes=out,
    )


def agent_tree_users(
    db: Session,
    user: User,
    limit: int = PAGE_SIZE_DEFAULT,
    offset: int = 0,
    q: str | None = None,
    under: str | None = None,
    link_id: str | None = None,
) -> AgentTreeUsersOut:
    """范围内的人（rev 50：按归属，不按来源）。under 给了邮箱就只看挂在那个代理下的人（他的
    客户与直属下级代理，他得在范围内，否则 404）；link_id 给了就只看来源是那条链接的人（链接
    得是范围内某人持有的，否则 404）。
    Everyone in scope (by ownership, not source). `under` (an agent's email)
    narrows to the people hanging directly under that agent; `link_id` narrows
    to people whose source is that link. Either out of scope is a 404."""
    if _caller_level(db, user) is None:
        return AgentTreeUsersOut(users=[], total=0, limit=limit, offset=offset)
    scope = _Scope(db, user)
    query = db.query(User).filter(scope.filter())
    if under:
        owner = (
            db.query(User.id)
            .filter(func.lower(User.email) == under.strip().lower(), User.id.in_(scope.owner_ids))
            .first()
        )
        if owner is None:
            raise HTTPException(status_code=404, detail="推荐官不存在 / Ambassador not found")
        kids = [uid for uid, parent in scope.parent_of.items() if parent == owner[0]]
        query = query.filter(
            or_(and_(User.agent_user_id == owner[0], is_customer()), User.id.in_(kids or [""]))
        )
    if link_id:
        link = next((l for _o, l in scope.codes.values() if l.id == link_id), None)
        if link is None:
            raise HTTPException(status_code=404, detail="链接不存在 / Link not found")
        query = query.filter(User.invite_code == link.code)
    q = (q or "").strip()
    if q:
        # 只搜名单上本来就看得到的昵称与邮箱——手机号不在代理视野内，不能拿来撞。通配符转义。
        # Search only what the list already shows (nickname, email); wildcards escaped.
        like = f"%{_like_escape(q)}%"
        query = query.filter(or_(User.email.ilike(like, escape="\\"), User.nickname.ilike(like, escape="\\")))
    total = query.count()
    rows = query.order_by(User.created_at.desc()).offset(offset).limit(limit).all()
    users = _tree_user_outs(db, rows, scope, show_levels=_caller_level(db, user) == 1)
    return AgentTreeUsersOut(users=users, total=total, limit=limit, offset=offset)


def agent_tree_set_plan(db: Session, agent: User, body: AgentPlanUpdate) -> AgentTreeUserOut:
    """有改会员权限的代理（rev 51，管理员给的，任何层级）给自己整支团队里的人改会员。
    边界、配额、审计、通知全部在 _apply_agent_plan。
    An agent holding the plan right (rev 51, admin-granted, any level) changes the
    plan of anyone in their team; guards live in _apply_agent_plan."""
    _require_plan_right(db, agent)
    scope = _Scope(db, agent)
    target = _tree_target(db, scope, body.email, agent)
    _apply_agent_plan(db, agent, target, target.invite_code or "-", body)
    return _tree_user_outs(db, [target], scope)[0]


def _promoted_label(target: User) -> str:
    """自动生成的链接的标记名：昵称，没有就用邮箱 @ 前面那段。管理后台的链接列表靠它认人。
    Label for an auto-created link: the nickname, else the email's local part."""
    name = (target.nickname or "").strip() or target.email.split("@", 1)[0]
    return name[:40]


def _check_depth(db: Session, depth: int) -> None:
    max_depth = get_agent_settings(db)["agent_max_depth"]
    if depth > max_depth:
        raise HTTPException(
            status_code=409,
            detail=(
                f"已达到最大层级（{max_depth} 级），不能再往下设推荐官 / "
                f"The maximum depth ({max_depth} levels) is reached"
            ),
        )


def _mint_agent_link(db: Session, actor: User, target: User, grants_trial: bool) -> InviteLink:
    """给新代理生成一条专属链接：送不送试用由调用方定，开户网址留空由他自己填。审计照管理员
    建链接的写法（invite:{code}）加一条主人变更（link_owner:{code}）。
    Mint a new agent's own link; audited like an admin-created link plus an owner change."""
    link = InviteLink(
        code=new_unique_code(db),
        label=_promoted_label(target),
        is_active=True,
        grants_trial=grants_trial,
        competition_id=None,
        channel=None,
    )
    db.add(link)
    set_link_owner(db, link, target.id, actor.id)
    db.flush()
    _log_change(db, actor.id, actor.id, f"invite:{link.code}", None, _audit_value(link))
    _log_change(db, actor.id, target.id, f"link_owner:{link.code}", None, target.email)
    return link


def agent_promote(db: Session, actor: User, email: str) -> AgentTreeUserOut:
    """代理把一个普通客户升为代理：一级可以升自己范围里的任何客户；二级起只能升自己的直属
    客户（10-28 产品决定），最后一级升不了（层级上限照常 409）。

    新代理的上级是这个客户此刻的归属代理（一级升别人的客户时不是 actor 本人），层级 = 上级层级 + 1，
    不得超过 agent_max_depth。系统给他生成一条专属链接：送不送试用跟他来源那条链接一致。被升的人
    收到一条站内通知，管理员各收到一条。

    A top-level agent promotes any customer in their scope; lower agents only
    their own direct customers, and the last level hits the depth cap. The new
    parent is the customer's owning agent, level = parent + 1, capped by
    agent_max_depth. A fresh link is minted (trial setting copied from their
    source link); the user and every admin get an in-app notification.
    """
    # 先拿树写锁，下面所有校验（actor 还是推荐官、范围、上级节点仍存在）都读锁后的数据——
    # 否则与「撤销上级」并发时会在已删除的上级下面挂出孤儿节点。
    # Take the tree lock first so every check below (actor still an ambassador,
    # scope, parent node still present) reads post-lock state; otherwise racing a
    # concurrent revoke of the parent leaves an orphan node.
    lock_tree(db)
    level = _caller_level(db, actor)
    if level is None:
        raise HTTPException(status_code=403, detail=_MSG_TOP_ONLY)
    scope = _Scope(db, actor)
    target = _tree_target(db, scope, email, actor)
    if level != 1 and target.agent_user_id != actor.id:
        raise HTTPException(status_code=403, detail=_MSG_DIRECT_ONLY)
    if node_of(db, target.id) is not None:
        raise HTTPException(status_code=409, detail="该用户已经是推荐官 / This user is already an ambassador")
    parent_node = node_of(db, target.agent_user_id) if target.agent_user_id else None
    if parent_node is None:
        # 范围内的客户必有归属代理且在树上；走到这里只可能是脏数据，按不存在处理。
        # An in-scope customer always has an owning agent on the tree; dirty data otherwise.
        raise HTTPException(status_code=404, detail=_MSG_USER_NOT_FOUND)
    depth = (parent_node.depth or 1) + 1
    _check_depth(db, depth)
    source = db.query(InviteLink).filter(InviteLink.code == target.invite_code).first() if target.invite_code else None
    try:
        add_node(db, target.id, parent_node, actor.id)
    except IntegrityError:
        # agent_nodes.user_id 唯一：并发的另一次升级抢先了 → 回滚并 409，与上面同一句话。
        # Unique agent_nodes.user_id: a concurrent promote won the race → rollback, 409, same message.
        db.rollback()
        raise HTTPException(status_code=409, detail="该用户已经是推荐官 / This user is already an ambassador")
    _mint_agent_link(db, actor, target, bool(source.grants_trial) if source is not None else False)
    create_notification(db, target.id, KIND_AGENT_PROMOTED, link="/agent")
    admin_ids = _notify_admins_agent_write(
        db, actor, target, f"{actor.email} → {target.email}: L{depth} ambassador", KIND_AGENT_TREE_CHANGE
    )
    db.commit()
    db.refresh(target)
    notify_ws(target.id)
    for admin_id in admin_ids:
        notify_ws(admin_id)
    return _tree_user_outs(db, [target], _Scope(db, actor), show_levels=level == 1)[0]


def _revoke(db: Session, actor: User, node: AgentNode) -> None:
    """撤销一个代理的唯一路径（代理页与管理后台共用）：机制见 services/agent_tree.remove_node。
    一级代理下面还有下级 → 409（产品决定：先改挂或撤下级）。每条去向各写一条审计。不提交。
    The single revoke path shared by the agent page and the admin console. A
    top-level agent with sub-agents is refused (409). Audited; does not commit."""
    if node.parent_user_id is None and _has_children(db, node.user_id):
        raise HTTPException(status_code=409, detail=_MSG_HAS_CHILDREN)
    target = db.get(User, node.user_id)
    parent = db.get(User, node.parent_user_id) if node.parent_user_id else None
    before = {l.id: _audit_value(l) for l in db.query(InviteLink).filter(InviteLink.owner_user_id == node.user_id)}
    links, customers = remove_node(db, node)
    _log_change(db, actor.id, node.user_id, "agent_parent", parent.email if parent else "-", None)
    for link in links:
        # 10-28 起链接一律收回成平台链接（remove_node），新主人为空。/ Links now go back to the platform.
        _log_change(
            db, actor.id, node.user_id, f"link_owner:{link.code}", target.email if target else None, None
        )
        if before.get(link.id) != _audit_value(link):
            _log_change(db, actor.id, actor.id, f"invite:{link.code}", before.get(link.id), _audit_value(link))
    for uid in customers:
        _log_change(db, actor.id, uid, "agent_user", target.email if target else None, parent.email if parent else None)


def agent_demote(db: Session, actor: User, email: str) -> AgentTeamOut:
    """一级代理撤销自己树里的一个代理（见 _revoke）。不在 actor 子树里的代理（包括 actor 自己）
    一律 404。返回刷新后的团队。
    A top-level agent removes an agent below them (see _revoke). Anyone not
    strictly below the actor — the actor included — is a 404."""
    lock_tree(db)  # 树写锁，之后的校验读锁后数据 / tree lock; checks below read post-lock state
    _require_top(db, actor)
    target = db.query(User).filter(func.lower(User.email) == email.strip().lower()).first()
    node = node_of(db, target.id) if target is not None else None
    if node is None or node.user_id not in {n.user_id for n in descendants(db, actor.id)}:
        raise HTTPException(status_code=404, detail="推荐官不存在 / Ambassador not found")
    parent_id = node.parent_user_id
    _revoke(db, actor, node)
    # 被撤的人和他的客户转到了上级名下，上级如果能看直属客户的交易报告，就等于自己动手多看了一批人。
    # 所以把上级的这项权限关掉，由管理员决定要不要再开。
    # The removed agent and their customers now sit directly under the parent, whose report-viewing
    # right would cover them at once. Turn it off; an admin decides whether to grant it again.
    parent_node = node_of(db, parent_id) if parent_id else None
    if parent_node is not None and parent_node.can_view_reports:
        parent_node.can_view_reports = False
        _log_change(db, actor.id, parent_id, "agent_report_right", "on", "off")
    admin_ids = _notify_admins_agent_write(
        db, actor, target, f"{actor.email} → {target.email}: ambassador revoked", KIND_AGENT_TREE_CHANGE
    )
    db.commit()
    for admin_id in admin_ids:
        notify_ws(admin_id)
    return agent_team(db, actor)


def admin_agent_tree(db: Session) -> AdminAgentTreeOut:
    """管理后台「代理」：全部代理、各自的链接与客户数。按 (层级, 任命时间) 排好，前端拼树。
    The admin tree: every agent with links and customer counts, sorted by
    (level, created_at); the frontend assembles the tree."""
    nodes = db.query(AgentNode).all()
    nodes.sort(key=lambda n: (n.depth or 1, n.created_at is None, n.created_at or datetime.min))
    ids = [n.user_id for n in nodes]
    codes = links_by_code(db, ids)
    direct, _active, _mt5 = _owner_counts(db, ids)
    links: dict[str, list[AdminAgentTreeLinkOut]] = {}
    for code, (owner, link) in sorted(codes.items(), key=lambda kv: kv[1][1].created_at or datetime.min):
        links.setdefault(owner, []).append(
            AdminAgentTreeLinkOut(id=link.id, code=link.code, label=link.label, isActive=link.is_active)
        )
    # 深的先加到父节点上，与 agent_team 同一个思路。/ Deepest first, as in agent_team.
    team = dict(direct)
    known = set(ids)
    for n in sorted(nodes, key=lambda n: -(n.depth or 1)):
        if n.parent_user_id in known:
            team[n.parent_user_id] = team.get(n.parent_user_id, 0) + team.get(n.user_id, 0)
    people = {u.id: u for u in db.query(User).filter(User.id.in_(ids)).all()} if ids else {}
    return AdminAgentTreeOut(
        maxDepth=get_agent_settings(db)["agent_max_depth"],
        nodes=[
            AdminAgentTreeNodeOut(
                userId=n.user_id,
                email=people[n.user_id].email if n.user_id in people else "",
                nickname=people[n.user_id].nickname if n.user_id in people else None,
                level=n.depth or 1,
                parentUserId=n.parent_user_id,
                links=links.get(n.user_id, []),
                directCustomers=direct.get(n.user_id, 0),
                teamCustomers=team.get(n.user_id, 0),
                canSetPlan=bool(n.can_set_plan),
                canViewReports=bool(n.can_view_reports),
                createdAt=n.created_at,
            )
            for n in nodes
        ],
    )


def admin_set_plan_right(db: Session, admin: User, user_id: str, body: AdminAgentPlanRight) -> AdminAgentTreeOut:
    """管理员开 / 关一个代理的改会员权限（rev 51）。只有管理员能动——代理页没有任何入口，
    一级代理也不能替自己或下级开。没变化不写审计；审计字段 agent_plan_right（on / off）。
    Admin switches an agent's plan right (rev 51). Agents have no way to set it,
    top level included. Audited as agent_plan_right (on / off) when it changes."""
    lock_tree(db)  # 树写锁 / tree write lock
    node = node_of(db, user_id)
    if node is None:
        raise HTTPException(status_code=404, detail="推荐官不存在 / Ambassador not found")
    if bool(node.can_set_plan) != body.enabled:
        _log_change(
            db, admin.id, user_id, "agent_plan_right",
            "on" if node.can_set_plan else "off", "on" if body.enabled else "off",
        )
        node.can_set_plan = body.enabled
        db.commit()
        notify_ws(user_id)
    return admin_agent_tree(db)


def admin_set_report_right(db: Session, admin: User, user_id: str, body: AdminAgentPlanRight) -> AdminAgentTreeOut:
    """管理员开 / 关一个推荐官「看直属客户交易报告」的权限（2026-11-22），默认关。只看直属客户，
    下级推荐官的客户不在内；推荐官自己没有入口去开。审计字段 agent_report_right（on / off）。
    Admin switches an ambassador's right to view direct customers' trading reports (off by default).
    Direct customers only. Audited as agent_report_right (on / off) when it changes."""
    lock_tree(db)  # 树写锁 / tree write lock
    node = node_of(db, user_id)
    if node is None:
        raise HTTPException(status_code=404, detail="推荐官不存在 / Ambassador not found")
    if bool(node.can_view_reports) != body.enabled:
        _log_change(
            db, admin.id, user_id, "agent_report_right",
            "on" if node.can_view_reports else "off", "on" if body.enabled else "off",
        )
        node.can_view_reports = body.enabled
        db.commit()
        notify_ws(user_id)
    return admin_agent_tree(db)


def admin_appoint_agent(db: Session, admin: User, body: AdminAgentAppoint) -> AdminAgentTreeOut:
    """管理员任命代理：挂在 parentUserId 下（null = 一级），同时生成一条专属链接——代理没链接就拉不了人，
    所以不再给「不生成」的选项（要把现成的链接给他，到推广链接里换主人，多出的这条停用即可）。
    不改他的来源，也不改任何客户（设计 §6）；他自己原来的归属代理由 add_node 清掉。已是代理 409，
    上级不是代理 404。
    Admin appoints an agent under parentUserId (null = top) and always mints
    them a link. Touches no customer; add_node clears the appointee's own owner.
    409 if already an agent; 404 for a bad parent."""
    lock_tree(db)  # 树写锁，上级是否仍是推荐官在锁后校验 / tree lock; parent re-validated post-lock
    target = db.get(User, body.userId)
    if target is None:
        raise HTTPException(status_code=404, detail=_MSG_USER_NOT_FOUND)
    if node_of(db, target.id) is not None:
        raise HTTPException(status_code=409, detail="该用户已经是推荐官 / This user is already an ambassador")
    parent = None
    if body.parentUserId:
        parent = node_of(db, body.parentUserId)
        if parent is None:
            raise HTTPException(status_code=404, detail="上级不是推荐官 / The upline is not an ambassador")
    depth = (parent.depth or 1) + 1 if parent is not None else 1
    _check_depth(db, depth)
    try:
        add_node(db, target.id, parent, admin.id)
    except IntegrityError:
        # 唯一约束兜底 → 409 / unique-constraint backstop → 409
        db.rollback()
        raise HTTPException(status_code=409, detail="该用户已经是推荐官 / This user is already an ambassador")
    parent_user = db.get(User, parent.user_id) if parent is not None else None
    _log_change(db, admin.id, target.id, "agent_parent", None, parent_user.email if parent_user else "-")
    _mint_agent_link(db, admin, target, False)
    create_notification(db, target.id, KIND_AGENT_PROMOTED, link="/agent")
    db.commit()
    notify_ws(target.id)
    return admin_agent_tree(db)


def admin_revoke_agent(db: Session, admin: User, user_id: str) -> AdminAgentTreeOut:
    """管理员撤销代理：与代理页撤销同一条路径（_revoke）。/ Same path as the agent page."""
    lock_tree(db)  # 树写锁 / tree write lock
    node = node_of(db, user_id)
    if node is None:
        raise HTTPException(status_code=404, detail="推荐官不存在 / Ambassador not found")
    _revoke(db, admin, node)
    db.commit()
    return admin_agent_tree(db)


def admin_move_agent(db: Session, admin: User, body: AdminAgentMove) -> AdminAgentTreeOut:
    """管理员把一个代理连同整棵子树改挂到另一个代理下面（parentUserId 为空 = 改成一级）。

    只改树（services/agent_tree.move_node）：他的客户与下级跟着他走；他自己的来源与归属不动——
    rev 50 起代理本人在树上的位置只看节点，不需要再改 invite_code 去迁就范围判断。
    挡掉：挂到自己或自己的下级下面（环）、新位置会让子树超过最大层级、上级没变。

    Admin re-parents an agent with their whole subtree (null = top level). Only
    the tree changes; customers and sub-agents come along. Cycles, exceeding the
    depth cap, and no-op moves are rejected.
    """
    # 树写锁在最前：环检测、子树高度、上级是否仍是推荐官全部在锁后（重新）计算，
    # 两次并发改挂不能各自通过检查后拼出一个环或超深子树。
    # Tree lock first: the cycle check, subtree height and "parent still an
    # ambassador" are all (re)computed under it, so two concurrent moves cannot
    # each pass and together form a cycle or an over-deep subtree.
    lock_tree(db)
    node = node_of(db, body.userId)
    if node is None:
        raise HTTPException(status_code=404, detail="推荐官不存在 / Ambassador not found")
    parent = None
    if body.parentUserId:
        if body.parentUserId == node.user_id or body.parentUserId in {
            d.user_id for d in descendants(db, node.user_id)
        }:
            raise HTTPException(
                status_code=409,
                detail="不能挂到他自己或他的下级下面 / Cannot move an ambassador under themselves or their own downline ambassador",
            )
        parent = node_of(db, body.parentUserId)
        if parent is None:
            raise HTTPException(status_code=404, detail="新上级不是推荐官 / The new upline is not an ambassador")
    if (parent.user_id if parent else None) == node.parent_user_id:
        raise HTTPException(status_code=409, detail="上级没有变化 / The upline is unchanged")
    new_depth = (parent.depth or 1) + 1 if parent is not None else 1
    max_depth = get_agent_settings(db)["agent_max_depth"]
    if new_depth + subtree_height(db, node) > max_depth:
        raise HTTPException(
            status_code=409,
            detail=(
                f"挂过去后他的下线会超过最大层级（{max_depth} 级） / "
                f"The move would push their downline ambassadors past the maximum depth ({max_depth} levels)"
            ),
        )

    old_parent = db.get(User, node.parent_user_id) if node.parent_user_id else None
    new_parent = db.get(User, parent.user_id) if parent is not None else None
    move_node(db, node, parent)
    _log_change(
        db,
        admin.id,
        node.user_id,
        "agent_parent",
        old_parent.email if old_parent else "-",
        new_parent.email if new_parent else "-",
    )
    db.commit()
    return admin_agent_tree(db)


def _move_link_customers(db: Session, actor: User, link: InviteLink, old_owner: str | None, new_owner: str | None) -> int:
    """把来源是这条链接、此刻仍归旧主人的普通客户改归新主人。每人一条审计。返回人数。不提交。
    Re-own the customers from this link still owned by the old owner; audited per person."""
    owner_match = User.agent_user_id == old_owner if old_owner else User.agent_user_id.is_(None)
    ids = [uid for (uid,) in db.query(User.id).filter(User.invite_code == link.code, owner_match, is_customer())]
    if not ids:
        return 0
    emails = dict(db.query(User.id, User.email).filter(User.id.in_([i for i in (old_owner, new_owner) if i])).all())
    db.query(User).filter(User.id.in_(ids)).update({User.agent_user_id: new_owner}, synchronize_session=False)
    for uid in ids:
        _log_change(db, actor.id, uid, "agent_user", emails.get(old_owner or ""), emails.get(new_owner or ""))
    return len(ids)


def admin_set_link_owner(db: Session, admin: User, link: InviteLink, body: AdminLinkOwnerUpdate) -> None:
    """换链接主人（null = 平台链接）。新主人必须是代理；比赛推广链接不能有主人。默认只影响以后
    的新注册；moveCustomers 为真才把经这条链接注册、仍归旧主人的客户一起迁过去。不改任何人的
    代理身份（设计 §6）。
    Set a link's owner (null = platform). The owner must be an agent;
    competition links can't have one. Only future signups follow unless
    moveCustomers. Nobody's agent status changes."""
    new_owner = body.userId or None
    if new_owner is not None:
        # 比赛推广链接是平台自有的投放链接（设计 2026-10-08 §1.1），算给代理就把平台投放算走了。
        # Competition links are platform ad links; an owner would claim platform spend.
        if link.competition_id:
            raise HTTPException(
                status_code=400, detail="比赛推广链接不能指派推荐官 / Competition promo links cannot have ambassadors"
            )
        if node_of(db, new_owner) is None:
            raise HTTPException(status_code=404, detail="该用户不是推荐官 / This user is not an ambassador")
    old_owner = link.owner_user_id
    if old_owner == new_owner:
        raise HTTPException(status_code=409, detail="主人没有变化 / The owner is unchanged")
    emails = dict(db.query(User.id, User.email).filter(User.id.in_([i for i in (old_owner, new_owner) if i])).all())
    set_link_owner(db, link, new_owner, admin.id)
    _log_change(
        db, admin.id, new_owner or old_owner, f"link_owner:{link.code}",
        emails.get(old_owner or ""), emails.get(new_owner or ""),
    )
    if body.moveCustomers:
        _move_link_customers(db, admin, link, old_owner, new_owner)
    db.commit()
