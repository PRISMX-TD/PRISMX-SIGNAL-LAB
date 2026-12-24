"""测试里反复要用的三步：任命代理并给他链接、收回链接、看一条链接带来的人。
都走现行入口（admin_set_link_owner / agent_tree_users），不另写规则。
Three steps many tests repeat: appoint an agent and hand over a link, take it back, list a
link's people. All go through the live entry points, with no rules of their own."""
from app.services.audit import log_change as _log_change
from app.routers.invite import _owned_link, admin_set_link_owner, agent_tree_users
from app.schemas import AdminLinkOwnerUpdate
from app.services.agent_tree import add_node, node_of


def assign_agent(db, admin, link, target) -> None:
    if node_of(db, target.id) is None:
        add_node(db, target.id, None, admin.id)
        _log_change(db, admin.id, target.id, "agent_parent", None, "-")
    admin_set_link_owner(db, admin, link, AdminLinkOwnerUpdate(userId=target.id))


def unassign_agent(db, admin, link) -> None:
    admin_set_link_owner(db, admin, link, AdminLinkOwnerUpdate(userId=None))


def agent_link_users(db, user, link_id, limit=50, offset=0, q=None):
    link = _owned_link(db, user, link_id)
    return agent_tree_users(db, user, limit, offset, q, link_id=link.id)
