"""代理自己的端点和管理端的层级端点 / agent-facing endpoints and the admin tree endpoints"""
import json
from datetime import date

from fastapi import Depends, Query, Request
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.rate_limit import limiter
from app.models import User
from app.schemas import (
    AdminAgentAppoint, AdminAgentMove, AdminAgentPlanRight, AdminAgentSettingsUpdate,
    AdminAgentTreeOut, AgentLinkOut, AgentLinkUserOut, AgentOpenAccountUrlUpdate,
    AgentOverviewOut, AgentPlanUpdate, AgentTeamOut, AgentTreeTarget, AgentTreeUserOut,
    AgentTreeUsersOut,
)
from app.services.audit import log_change as _log_change
from app.services.deps import get_current_user, require_admin
from app.services.pagination import (
    PAGE_SIZE_DEFAULT, PAGE_SIZE_MAX, resolve_range_or_422 as _resolve_range_or_422,
)
from app.services.settings_store import (
    get_agent_settings, invalidate_agent_cache, save_agent_settings,
)
from .common import _audit_value, admin_agents_router, agent_router
from .agents import _agent_link_outs, _owned_link, agent_links, agent_overview
from .plans import agent_set_plan
from .tree import (
    admin_agent_tree, admin_appoint_agent, admin_move_agent, admin_revoke_agent,
    admin_set_plan_right, admin_set_report_right, agent_demote, agent_promote, agent_team,
    agent_tree_set_plan, agent_tree_users,
)
from .links import _set_open_account_url


# ---------- 代理端点 / agent endpoints ----------


@agent_router.get("/links", response_model=dict)
def my_agent_links(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """我持有的链接：点击、注册人数、近 7 日活跃人数、已连 MT5 人数、状态。
    非代理拿到空数组，不是 403——前端入口本就按 isAgent 隐藏，这里不必再多一种
    错误形态。
    Links I hold, with clicks, signups, 7-day actives, MT5-connected head count
    and status. Non-agents get an empty list rather than 403: the entry point is
    already hidden by isAgent, no need for one more error shape."""
    return {"links": [l.model_dump(mode="json") for l in agent_links(db, user)]}


@agent_router.get("/links/{link_id}/overview", response_model=AgentOverviewOut)
def my_agent_link_overview(
    link_id: str,
    range_: str | None = Query(None, alias="range"),
    from_: date | None = Query(None, alias="from"),
    to: date | None = Query(None),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """这条链接的看板：头部指标 + 活跃/新注册趋势。范围参数与管理看板完全一致
    （预设 `range=` 或自定义 `from=&to=`，都不给默认本月），解析也是同一个函数。
    One link's dashboard: headline tiles plus the activity/signup trend. Same
    range parameters and the same parser as the admin dashboard."""
    return agent_overview(db, user, link_id, _resolve_range_or_422(range_, from_, to))


@agent_router.patch("/links/{link_id}/users/plan", response_model=AgentLinkUserOut)
@limiter.limit("30/minute")
def my_agent_set_user_plan(
    request: Request,
    link_id: str,
    body: AgentPlanUpdate,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """按链接改会员：代理页单条链接的名单在用（整个名下客户的名单用 PATCH /agent/customers/plan），不要删。
    边界与审计见 agent_set_plan；限流理由：能改别人的权益，被脚本连点会把一整批人开成 PRO。
    Per-link plan change, used by the agent page's single-link list (the all-customers list uses
    /agent/customers/plan). Still in use: do not remove.
    Rate-limited because a script could mint PRO in bulk."""
    return agent_set_plan(db, user, link_id, body)


@agent_router.patch("/links/{link_id}/open-account-url", response_model=AgentLinkOut)
@limiter.limit("30/minute")
def my_agent_set_open_account_url(
    request: Request,
    link_id: str,
    body: AgentOpenAccountUrlUpdate,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """代理设置 / 清除自己链接的开户链接：经这条链接进比赛页的访客点「开户」时跳这里。
    不是自己的链接 404（_owned_link）；校验与管理端同一个口（_set_open_account_url）；
    审计行照 invite:{code} 惯例，操作者就是代理本人。与管理端谁后写谁算。
    Agent sets/clears their own link's open-account URL. Not-yours is 404; same
    validation as the admin path; audited under invite:{code} with the agent as
    the actor. Last write wins against the admin."""
    link = _owned_link(db, user, link_id)
    old = _audit_value(link)
    _set_open_account_url(link, body.url)
    _log_change(db, user.id, user.id, f"invite:{link.code}", old, _audit_value(link))
    db.commit()
    db.refresh(link)
    return _agent_link_outs(db, [link])[0]


# ---------- 代理层级端点（rev 47）/ agent hierarchy endpoints ----------


@agent_router.get("/team", response_model=AgentTeamOut)
def my_agent_team(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """我是第几级、能不能改、我这棵树。非代理拿到 level=null 的空树，不是 403（同 /agent/links）。
    My level, write access and tree. Non-agents get an empty tree, not a 403."""
    return agent_team(db, user)


@agent_router.get("/customers", response_model=AgentTreeUsersOut)
def my_agent_customers(
    limit: int = Query(default=PAGE_SIZE_DEFAULT, ge=1, le=PAGE_SIZE_MAX),
    offset: int = Query(default=0, ge=0),
    q: str | None = Query(default=None, max_length=128),
    agent: str | None = Query(default=None, max_length=320, description="只看挂在这个代理下的人（邮箱）/ narrow to one agent (email)"),
    link: str | None = Query(default=None, max_length=64, description="只看来源是这条链接的人 / narrow to one source link"),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    return agent_tree_users(db, user, limit, offset, q, agent, link)


@agent_router.patch("/customers/plan", response_model=AgentTreeUserOut)
@limiter.limit("30/minute")
def my_agent_customer_plan(
    request: Request,
    body: AgentPlanUpdate,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """有改会员权限的代理（rev 51，管理员给的）改整支团队里某个客户的会员。限流理由同按链接改的那条（它能批量开 PRO）。
    Needs the admin-granted plan right; rate-limited like the per-link endpoint."""
    return agent_tree_set_plan(db, user, body)


@agent_router.post("/promote", response_model=AgentTreeUserOut)
@limiter.limit("30/minute")
def my_agent_promote(
    request: Request,
    body: AgentTreeTarget,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    return agent_promote(db, user, body.email)


@agent_router.post("/demote", response_model=AgentTeamOut)
@limiter.limit("30/minute")
def my_agent_demote(
    request: Request,
    body: AgentTreeTarget,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    return agent_demote(db, user, body.email)


@admin_agents_router.get("/tree", response_model=AdminAgentTreeOut)
def get_agent_tree(db: Session = Depends(get_db), _admin: User = Depends(require_admin)):
    """全部代理。/ Every agent."""
    return admin_agent_tree(db)


@admin_agents_router.post("", response_model=AdminAgentTreeOut)
def post_appoint_agent(
    body: AdminAgentAppoint,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    return admin_appoint_agent(db, admin, body)


@admin_agents_router.post("/move", response_model=AdminAgentTreeOut)
def post_agent_tree_move(
    body: AdminAgentMove,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    return admin_move_agent(db, admin, body)


@admin_agents_router.put("/{user_id}/plan-right", response_model=AdminAgentTreeOut)
def put_agent_plan_right(
    user_id: str,
    body: AdminAgentPlanRight,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    return admin_set_plan_right(db, admin, user_id, body)


@admin_agents_router.put("/{user_id}/report-right", response_model=AdminAgentTreeOut)
def put_agent_report_right(
    user_id: str,
    body: AdminAgentPlanRight,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    return admin_set_report_right(db, admin, user_id, body)


@admin_agents_router.post("/{user_id}/revoke", response_model=AdminAgentTreeOut)
def post_revoke_agent(
    user_id: str,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    return admin_revoke_agent(db, admin, user_id)


@admin_agents_router.put("/settings", response_model=AdminAgentTreeOut)
def put_agent_settings(
    body: AdminAgentSettingsUpdate,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """改最大层级。调低不动已有的代理（见 settings_store.AGENT_DEFAULTS）。审计照平台设置的
    逐键写法（setting:agent:<key>）。
    Change the max depth; lowering it demotes nobody. Audited per key like the
    other platform settings."""
    old = get_agent_settings(db)["agent_max_depth"]
    save_agent_settings(db, {"agent_max_depth": body.maxDepth})
    _log_change(db, admin.id, admin.id, "setting:agent:agent_max_depth", json.dumps(old), json.dumps(body.maxDepth))
    db.commit()
    invalidate_agent_cache()
    return admin_agent_tree(db)
