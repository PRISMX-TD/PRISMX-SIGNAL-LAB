"""代理层级里「谁能动谁」的检查 / who may act on whom in the agent tree"""
from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.models import User
from app.services.agent_tree import descendants, links_by_code, node_of, scope_filter


# ---------- 代理层级 / agent hierarchy ----------
#
# 规则见 AgentNode 模型注释与 services/agent_tree 顶部（rev 50）。几条贯穿下面所有端点的约定：
# - 范围 = 归属在自己与全部下级名下的普通客户 + 全部下级代理本人；不在范围内的人与不存在的人
#   同一个 404，不给「这个人存在但不归你」的信号；
# - 写操作只有一级代理能做（_require_top，403）；
# - 目标一律按邮箱定位，user id 不下发给代理（同 AgentPlanUpdate）。
# Rules are in the AgentNode docstring and services/agent_tree (rev 50). Scope =
# customers owned by the caller or any descendant, plus the descendant agents;
# out-of-scope and unknown are the same 404; writes are top-level only (403);
# targets are addressed by email, never by user id.

_MSG_TOP_ONLY = "只有一级推荐官可以操作 / Only top-level ambassadors can do this"
_MSG_NO_PLAN_RIGHT = (
    "管理员还没有给你开通修改会员的权限 / An admin has not given you the right to change plans"
)
_MSG_USER_NOT_FOUND = "用户不存在 / User not found"
_MSG_DIRECT_ONLY = "只能把自己的直属客户升为推荐官 / You can only promote your own direct clients"


def _caller_level(db: Session, user: User) -> int | None:
    """调用者是第几级代理；不是代理返回 None。/ The caller's level, or None for non-agents."""
    node = node_of(db, user.id)
    return (node.depth or 1) if node is not None else None


def _require_top(db: Session, user: User) -> None:
    if _caller_level(db, user) != 1:
        raise HTTPException(status_code=403, detail=_MSG_TOP_ONLY)


def _require_plan_right(db: Session, user: User) -> None:
    """改会员只看管理员给的 can_set_plan（rev 51），不看层级：一级没开也不行，二级开了就行。
    Changing plans needs the admin-granted can_set_plan (rev 51), whatever the level."""
    node = node_of(db, user.id)
    if node is None or not node.can_set_plan:
        raise HTTPException(status_code=403, detail=_MSG_NO_PLAN_RIGHT)


class _Scope:
    """一个代理此刻的范围：自己与全部下级的 id（客户归属看它们），下级代理本人的 id，
    以及这些人持有的链接 {code: (主人, 链接)}。
    An agent's scope: their own and descendants' ids (customer owners), the
    descendant agents themselves, and the links they hold."""

    def __init__(self, db: Session, user: User):
        self.nodes = descendants(db, user.id)
        self.agent_ids = [n.user_id for n in self.nodes]
        self.owner_ids = [user.id] + self.agent_ids
        self.parent_of = {n.user_id: n.parent_user_id for n in self.nodes}
        self.codes = links_by_code(db, self.owner_ids)

    def filter(self):
        return scope_filter(self.owner_ids, self.agent_ids)


def _tree_target(db: Session, scope: _Scope, email: str, agent: User) -> User:
    """按邮箱在范围内找人：不在范围 / 不存在 / 管理员都是 404，自己 403。
    Resolve an in-scope user by email: out of scope, unknown or admin is 404; self is 403."""
    if email.strip().lower() == (agent.email or "").lower():
        raise HTTPException(
            status_code=403,
            detail="不能修改自己的会员 / You cannot change your own plan",
        )
    target = (
        db.query(User)
        .filter(func.lower(User.email) == email.strip().lower(), scope.filter())
        .first()
    )
    if target is None or target.role == "admin":
        # 管理员即使真归在这棵树下也不给动——代理不该有任何触碰管理员账号的路径。
        # Admins are untouchable even if they sit in the tree.
        raise HTTPException(status_code=404, detail=_MSG_USER_NOT_FOUND)
    return target
