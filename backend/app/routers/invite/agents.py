"""代理看板：链接、客户、MT5 账户 / agent board: links, customers, MT5 accounts"""
from datetime import date, datetime, timedelta

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.models import (
    AgentNode, Competition, CompetitionParticipant, InviteLink, MT5Account, PageVisitorDay, User,
)
from app.schemas import (
    AgentLinkOut, AgentMT5AccountOut, AgentOverviewOut, InviteLinkAgentOut, InviteLinkOut,
    OverviewRangeOut,
)
from app.services.account_type import CONTEST, DEMO, REAL
from app.services.admin_overview import activity_daily, headline
from app.services.agent_tree import is_customer
from app.services.gamification import mask_account
from app.services.gateway_binding import is_revoked, not_removed
from app.services.stats_time import RangeSpec, day_start_utc, today as stats_today
from .common import _link_out


# ---------- 代理指派 / agent assignment ----------


# is_agent 现在住在 services/agents.py，这里从上面 import 进来当本模块的名字用：
# 「代理」这个概念的入口本来就在这个文件，从 app.routers.invite 取它的既有调用方
# （含测试）不该因为一次内部搬家而改动。
# is_agent now lives in services/agents.py and is re-exported here: this file is
# where the agent concept is documented, and existing callers (tests included)
# shouldn't have to move for an internal relocation.

def _registrations_since(db: Session, codes: list[str], since: datetime) -> dict[str, int]:
    """since 之后（含）的注册人数，按 invite_code 一条 GROUP BY。
    Signups at/after `since`, one GROUP BY by invite_code."""
    if not codes:
        return {}
    return dict(
        db.query(User.invite_code, func.count(User.id))
        .filter(User.invite_code.in_(codes), User.created_at >= since)
        .group_by(User.invite_code)
        .all()
    )


def _agents_by_link(db: Session, links: list[InviteLink]) -> dict[str, list[InviteLinkAgentOut]]:
    """这批链接各自的主人（0 或 1 个），一条查询取完。One query for all owners, no N+1."""
    owner_ids = list({l.owner_user_id for l in links if l.owner_user_id})
    if not owner_ids:
        return {}
    people = {u.id: u for u in db.query(User).filter(User.id.in_(owner_ids)).all()}
    levels = dict(db.query(AgentNode.user_id, AgentNode.depth).filter(AgentNode.user_id.in_(owner_ids)).all())
    out: dict[str, list[InviteLinkAgentOut]] = {}
    for l in links:
        u = people.get(l.owner_user_id or "")
        if u is not None:
            out[l.id] = [
                InviteLinkAgentOut(
                    userId=u.id, email=u.email, nickname=u.nickname, assignedAt=l.owner_assigned_at,
                    level=levels.get(u.id),
                )
            ]
    return out


def _owned_customers(db: Session, links: list[InviteLink]) -> dict[str, int]:
    """每条链接：来源是它、此刻仍归它当前主人（无主人则仍是平台客户）的普通客户数，键是 link.id。
    转主人弹窗里「连同 N 位客户迁移」就是这批人（见 _move_link_customers）。
    Per link: customers from it still owned by its current owner (or still
    platform when it has none) -- exactly who a transfer with moveCustomers moves."""
    if not links:
        return {}
    rows = (
        db.query(User.invite_code, User.agent_user_id, func.count(User.id))
        .filter(User.invite_code.in_([l.code for l in links]), is_customer())
        .group_by(User.invite_code, User.agent_user_id)
        .all()
    )
    counts = {(code, owner): n for code, owner, n in rows}
    return {l.id: counts.get((l.code, l.owner_user_id), 0) for l in links}


def _registrations(db: Session, codes: list[str]) -> dict[str, int]:
    """注册人数按 users.invite_code 一条 GROUP BY 全查出来（管理列表与代理列表共用）。
    Signup counts by users.invite_code in one GROUP BY (shared by admin and agent lists)."""
    if not codes:
        return {}
    return dict(
        db.query(User.invite_code, func.count(User.id))
        .filter(User.invite_code.in_(codes))
        .group_by(User.invite_code)
        .all()
    )


def _competition_names(db: Session, comp_ids: list[str]) -> dict[str, str]:
    if not comp_ids:
        return {}
    return dict(db.query(Competition.id, Competition.name).filter(Competition.id.in_(comp_ids)).all())


def _entries(db: Session, links: list[InviteLink]) -> dict[str, int]:
    """比赛链接的报名数，键是 link.id。一条 join + GROUP BY 查完整批：参赛条目按
    (competition_id, 属主 invite_code) 分组，再按链接自己的 (competition_id, code) 取。
    Entry counts for competition links, keyed by link.id: one join + GROUP BY over
    (competition_id, owner's invite_code), then looked up per link."""
    comp_links = [l for l in links if l.competition_id]
    if not comp_links:
        return {}
    rows = (
        db.query(CompetitionParticipant.competition_id, User.invite_code, func.count(CompetitionParticipant.id))
        .join(User, User.id == CompetitionParticipant.user_id)
        .filter(
            CompetitionParticipant.competition_id.in_({l.competition_id for l in comp_links}),
            User.invite_code.in_({l.code for l in comp_links}),
            CompetitionParticipant.disqualified.is_(False),
        )
        .group_by(CompetitionParticipant.competition_id, User.invite_code)
        .all()
    )
    counts = {(comp_id, code): n for comp_id, code, n in rows}
    return {l.id: counts.get((l.competition_id, l.code), 0) for l in comp_links}


def _link_outs(db: Session, links: list[InviteLink]) -> list[InviteLinkOut]:
    """一批链接的完整输出：注册数、代理、比赛名、报名数各一条批量查询，没有 N+1。
    Full output for a batch: one query each for signups, agents, names, entries."""
    counts = _registrations(db, [l.code for l in links])
    month = _registrations_since(db, [l.code for l in links], day_start_utc(stats_today().replace(day=1)))
    agents = _agents_by_link(db, links)
    owned = _owned_customers(db, links)
    names = _competition_names(db, list({l.competition_id for l in links if l.competition_id}))
    entries = _entries(db, links)
    return [
        _link_out(
            l,
            counts.get(l.code, 0),
            agents.get(l.id),
            competition_name=names.get(l.competition_id) if l.competition_id else None,
            entries=entries.get(l.id, 0),
            registrations_month=month.get(l.code, 0),
            owned_customers=owned.get(l.id, 0),
        )
        for l in links
    ]


# 代理页「活跃」的窗口：近 7 天（含今天）。管理看板用的是可选时间范围，代理页
# 不给选——多一个控件换不来一个决策，代理只要知道"这批人还在不在用"。
# The agent view's activity window: last 7 days, today included. The admin
# dashboard takes a range picker; this page deliberately doesn't — one more
# control buys no extra decision for an agent.
ACTIVE_WINDOW_DAYS = 7

# MT5 trade_mode → 对外说法。NULL / 认不出的值一律 None（"未判定"），不猜。
# trade_mode → wire value; unknown or NULL maps to None rather than a guess.
_TRADE_MODE_NAME = {DEMO: "demo", CONTEST: "contest", REAL: "real"}


def _active_window_start() -> date:
    return stats_today() - timedelta(days=ACTIVE_WINDOW_DAYS - 1)


def _active_users(db: Session, codes: list[str]) -> dict[str, int]:
    """每条链接名下近 7 天活跃的人数（一条 GROUP BY 全查，不是每条链接一查）。

    活跃口径与管理看板同源：page_visitor_days 里有行 = 当天打开过页面。这里
    join users 而不是直接按 user_id 数，是因为归因只记在 users.invite_code 上。

    Per-link 7-day active head count in one GROUP BY. "Active" means a
    page_visitor_days row, same as the admin dashboard; the join to users is
    needed because attribution lives only on users.invite_code.
    """
    if not codes:
        return {}
    rows = (
        db.query(User.invite_code, func.count(func.distinct(PageVisitorDay.user_id)))
        .join(PageVisitorDay, PageVisitorDay.user_id == User.id)
        .filter(User.invite_code.in_(codes), PageVisitorDay.day >= _active_window_start())
        .group_by(User.invite_code)
        .all()
    )
    return {code: int(n) for code, n in rows}


def _mt5_users(db: Session, codes: list[str]) -> dict[str, int]:
    """每条链接名下「至少有一个有效 MT5 绑定」的人数。

    已撤销的绑定（revoked_at 非空）不算：那条连接此刻是断的，算进来会让代理以为
    人还挂着。这一条同时也把用户自己解绑的软删行挡在外面——两者共用 revoked_at，
    而这里要的正是"两种都不算"。COUNT(DISTINCT user_id) 而不是数账号——一人绑两
    个仍是一个人。

    Per-link count of people holding at least one live MT5 binding. Revoked rows
    are excluded (that connection is down right now) and the count is DISTINCT on
    the user, so two accounts on one person still count once.
    """
    if not codes:
        return {}
    rows = (
        db.query(User.invite_code, func.count(func.distinct(MT5Account.user_id)))
        .join(MT5Account, MT5Account.user_id == User.id)
        .filter(User.invite_code.in_(codes), MT5Account.revoked_at.is_(None))
        .group_by(User.invite_code)
        .all()
    )
    return {code: int(n) for code, n in rows}


def _last_active_days(db: Session, user_ids: list[str]) -> dict[str, date]:
    """这批用户各自的最近活跃日。名单一页最多 200 人，一条 GROUP BY 拿完。
    Last active day per user, one GROUP BY for the whole page."""
    if not user_ids:
        return {}
    rows = (
        db.query(PageVisitorDay.user_id, func.max(PageVisitorDay.day))
        .filter(PageVisitorDay.user_id.in_(user_ids))
        .group_by(PageVisitorDay.user_id)
        .all()
    )
    return {uid: day for uid, day in rows if day is not None}


def _mt5_accounts(db: Session, user_ids: list[str]) -> dict[str, list[AgentMT5AccountOut]]:
    """这批用户各自的 MT5 绑定，能用的在前；下发前打码，见 AgentMT5AccountOut。

    两处判定都不是本文件自己定的，复用站内唯一定义，别在这里另写一套：
    - 软删的行（用户自己在界面上解绑）用 not_removed() 排除，与所有"当前有效
      账号"的查询一致——对代理来说那个账号等于不存在；
    - 「还连得上吗」= 直连看授权有没有作废（gateway_binding.is_revoked，它对桥接
      行恒为 False：那条通道的凭证在用户自己手里，不套这套语义），桥接则只要绑定
      还在就算连着。**刻意不看瞬时在线，也不看 last_heartbeat**：桥接的在线随客户
      关电脑闪烁，而直连的"在线"其实是平台自己那台网关的健康状态、全站共享
      （写在客户那一行上会把平台抖动显示成客户掉线），两者代理都用不上。

    排序：能用的在前，其余按最近心跳倒序（只有桥接有心跳）。放在 Python 侧做，
    因为 NULL 心跳在 ORDER BY ... DESC 下 SQLite 与 Postgres 正好排反。

    MT5 bindings per user, usable ones first, masked on the way out. Both
    verdicts reuse the single site-wide definition: soft-removed rows are
    excluded via not_removed(), and "still connected" means not revoked for a
    gateway binding (is_revoked is always False for bridge rows) or simply
    existing for a bridge one. Live online state and last_heartbeat are
    deliberately ignored — see AgentMT5AccountOut. Sorted in Python because NULL
    heartbeats sort opposite ways under SQLite and Postgres.
    """
    if not user_ids:
        return {}
    rows = (
        db.query(MT5Account)
        .filter(MT5Account.user_id.in_(user_ids), not_removed())
        .all()
    )
    rows.sort(key=lambda a: (not is_revoked(a), a.last_heartbeat or datetime.min), reverse=True)
    out: dict[str, list[AgentMT5AccountOut]] = {}
    for a in rows:
        out.setdefault(a.user_id, []).append(
            AgentMT5AccountOut(
                login=mask_account(a.login),
                server=a.server,
                accountType=_TRADE_MODE_NAME.get(a.trade_mode),
                connected=not is_revoked(a),
            )
        )
    return out


_MSG_HAS_CHILDREN = (
    "该推荐官下面还有下级推荐官，请先改挂或撤销下级推荐官 / "
    "This ambassador still has downline ambassadors; move or remove them first"
)


def _has_children(db: Session, user_id: str) -> bool:
    return db.query(AgentNode.id).filter(AgentNode.parent_user_id == user_id).first() is not None


def agent_links(db: Session, user: User) -> list[AgentLinkOut]:
    """当前用户持有的全部链接（含已停用——停用后名单仍是他的，数据不该消失）。
    Every link the user holds, disabled ones included: the list stays theirs."""
    links = (
        db.query(InviteLink)
        .filter(InviteLink.owner_user_id == user.id, InviteLink.deleted_at.is_(None))
        .order_by(InviteLink.created_at.desc())
        .all()
    )
    return _agent_link_outs(db, links)


def _agent_link_outs(db: Session, links: list[InviteLink]) -> list[AgentLinkOut]:
    codes = [l.code for l in links]
    counts = _registrations(db, codes)
    active = _active_users(db, codes)
    connected = _mt5_users(db, codes)
    return [
        AgentLinkOut(
            id=l.id,
            code=l.code,
            label=l.label,
            clicks=l.clicks,
            registrations=counts.get(l.code, 0),
            activeUsers7d=active.get(l.code, 0),
            mt5Users=connected.get(l.code, 0),
            isActive=l.is_active,
            createdAt=l.created_at,
            openAccountUrl=l.open_account_url,
        )
        for l in links
    ]


def _owned_link(db: Session, user: User, link_id: str) -> InviteLink:
    link = (
        db.query(InviteLink)
        .filter(
            InviteLink.id == link_id,
            InviteLink.owner_user_id == user.id,
            InviteLink.deleted_at.is_(None),
        )
        .first()
    )
    if link is None:
        # 不存在与不是你的同一个 404 / not-found and not-yours are the same 404
        raise HTTPException(status_code=404, detail="链接不存在 / Link not found")
    return link


def agent_overview(db: Session, user: User, link_id: str, spec: RangeSpec) -> AgentOverviewOut:
    """代理看板：这条链接带来的人的头部指标 + 活跃/新注册趋势。

    数字由管理看板那两个函数算（headline / activity_daily），只多传一个 scope
    条件把范围收在 users.invite_code 上——共用的理由见 admin_overview 顶部。

    The agent dashboard for one link, computed by the admin dashboard's own
    functions with a single extra scope filter on users.invite_code.
    """
    link = _owned_link(db, user, link_id)
    scope = (User.invite_code == link.code,)
    return AgentOverviewOut(
        range=OverviewRangeOut(
            start=spec.start.isoformat(),
            end=spec.end.isoformat(),
            days=spec.days,
            compareStart=spec.compare_start.isoformat(),
            compareEnd=spec.compare_end.isoformat(),
        ),
        headline=headline(db, spec, stats_today(), *scope),
        activity=activity_daily(db, spec, *scope),
    )
