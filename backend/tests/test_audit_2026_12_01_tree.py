"""2026-12-01 审计：推荐官树写操作的并发保护。

SQLite 测试库上 advisory 锁是空操作，所以这里用「绕过 ORM 的原始 SQL 改库」模拟另一条事务
已经提交的并发写，验证写操作在拿锁之后重新读取并重新校验；另外用替身验证 Postgres 分支确实
发出了 pg_advisory_xact_lock。

Audit 2026-12-01: concurrency guards on ambassador-tree writes. Advisory locks
are a no-op on SQLite, so a concurrent committed write is simulated with raw SQL
behind the ORM's back, and the writes are checked to re-read and re-validate
after the lock. A stub checks the Postgres branch really issues the lock.
"""
import pytest
from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from app.models import AdminAuditLog, AgentNode, InviteLink, User
from app.routers import invite as invite_mod
from app.routers.invite import (
    admin_appoint_agent,
    admin_move_agent,
    admin_set_plan_right,
    agent_promote,
    agent_tree_set_plan,
)
from app.schemas import AdminAgentAppoint, AdminAgentMove, AdminAgentPlanRight, AgentPlanUpdate
from app.services import agent_tree
from app.services.settings_store import invalidate_agent_cache


@pytest.fixture(autouse=True)
def _fresh_agent_settings():
    invalidate_agent_cache()
    yield
    invalidate_agent_cache()


def _mk_user(db, email, **kw):
    user = User(email=email, password_hash="x", api_token=f"tok-{email}", **kw)
    db.add(user)
    db.commit()
    return user


def _link_of(db, user):
    return db.query(InviteLink).filter(InviteLink.owner_user_id == user.id).order_by(InviteLink.created_at).first()


def _tree(db):
    """admin → A（一级）→ B（二级，A 升的）→ c1（B 的客户）。/ admin → A (L1) → B (L2) → c1 (B's customer)."""
    admin = _mk_user(db, "admin@x.io", role="admin")
    a = _mk_user(db, "a@x.io")
    admin_appoint_agent(db, admin, AdminAgentAppoint(userId=a.id, parentUserId=None))
    admin_set_plan_right(db, admin, a.id, AdminAgentPlanRight(enabled=True))
    la = _link_of(db, a)
    b = _mk_user(db, "b@x.io", invite_code=la.code)
    agent_promote(db, a, b.email)
    lb = _link_of(db, b)
    c1 = _mk_user(db, "c1@x.io", invite_code=lb.code)
    return admin, a, b, c1


def _raw_delete_node(db, user_id):
    # 模拟另一条事务已提交的撤销：绕过 ORM，身份映射里的旧对象不知道。
    # Simulate a concurrent committed revoke behind the ORM's back.
    db.execute(text("DELETE FROM agent_nodes WHERE user_id = :u"), {"u": user_id})


# ---------- 1. 上级被撤销后再升人 → 拒绝 / promote after parent revoked ----------

def test_sub_ambassador_promote_after_own_node_revoked_is_rejected(db_session):
    admin, a, b, c1 = _tree(db_session)
    assert agent_tree.node_of(db_session, b.id) is not None  # 旧节点已进身份映射 / stale node cached
    _raw_delete_node(db_session, b.id)
    with pytest.raises(HTTPException) as exc:
        agent_promote(db_session, b, c1.email)
    assert exc.value.status_code in (403, 404)
    assert db_session.query(AgentNode).filter_by(user_id=c1.id).first() is None


def test_top_level_promote_under_a_revoked_parent_leaves_no_orphan(db_session):
    admin, a, b, c1 = _tree(db_session)
    agent_tree.node_of(db_session, b.id)
    _raw_delete_node(db_session, b.id)  # c1 仍指着 B，但 B 已不是推荐官 / c1 still points at B
    with pytest.raises(HTTPException) as exc:
        agent_promote(db_session, a, c1.email)
    assert exc.value.status_code == 404
    assert db_session.query(AgentNode).filter_by(user_id=c1.id).first() is None


# ---------- 2. 改挂：锁后重新做环检测 / move cycle re-checked after the lock ----------

def test_move_that_would_form_a_cycle_after_a_concurrent_move_is_rejected(db_session):
    admin, a, b, c1 = _tree(db_session)
    x = _mk_user(db_session, "x@x.io")
    admin_appoint_agent(db_session, admin, AdminAgentAppoint(userId=x.id, parentUserId=None))
    node_b = agent_tree.node_of(db_session, b.id)
    node_x = agent_tree.node_of(db_session, x.id)
    assert node_x.parent_user_id is None  # 身份映射里 X 还是一级 / cached: X is top level
    # 另一条事务已把 X 挂到 B 下面 / a concurrent move put X under B
    db_session.execute(
        text("UPDATE agent_nodes SET parent_user_id = :p, depth = 3 WHERE user_id = :u"),
        {"p": b.id, "u": x.id},
    )
    with pytest.raises(HTTPException) as exc:
        admin_move_agent(db_session, admin, AdminAgentMove(userId=b.id, parentUserId=x.id))
    assert exc.value.status_code == 409
    assert agent_tree.node_of(db_session, b.id).parent_user_id == a.id
    assert node_b.parent_user_id == a.id


def test_move_under_a_concurrently_revoked_parent_is_rejected(db_session):
    admin, a, b, c1 = _tree(db_session)
    x = _mk_user(db_session, "x@x.io")
    admin_appoint_agent(db_session, admin, AdminAgentAppoint(userId=x.id, parentUserId=None))
    agent_tree.node_of(db_session, x.id)
    _raw_delete_node(db_session, x.id)
    with pytest.raises(HTTPException) as exc:
        admin_move_agent(db_session, admin, AdminAgentMove(userId=b.id, parentUserId=x.id))
    assert exc.value.status_code == 404


# ---------- 3. 延长配额在锁路径里执行 / quota enforced on the lock path ----------

def test_extend_quota_takes_the_lock_before_counting_and_is_enforced(db_session, monkeypatch):
    admin, a, b, c1 = _tree(db_session)
    calls = []
    real_count = invite_mod._agent_extended_days

    def spy_lock(db, target_id):
        calls.append(("lock", target_id))

    def spy_count(db, target_id, now):
        calls.append(("count", target_id))
        return real_count(db, target_id, now)

    monkeypatch.setattr(invite_mod.plans, "lock_extend_quota", spy_lock)
    monkeypatch.setattr(invite_mod.plans, "_agent_extended_days", spy_count)

    limit = invite_mod.AGENT_MAX_EXTEND_DAYS_PER_WINDOW
    step = invite_mod.AGENT_MAX_EXTEND_DAYS
    used = 0
    while used + step <= limit:
        agent_tree_set_plan(db_session, a, AgentPlanUpdate(email=c1.email, action="extend", days=step))
        used += step
    with pytest.raises(HTTPException) as exc:
        agent_tree_set_plan(db_session, a, AgentPlanUpdate(email=c1.email, action="extend", days=step))
    assert exc.value.status_code == 429
    # 每次都是先锁后数 / every call locks before counting
    assert calls[0] == ("lock", c1.id) and calls[1] == ("count", c1.id)
    for i in range(0, len(calls), 2):
        assert calls[i][0] == "lock" and calls[i + 1][0] == "count"
    ledger = (
        db_session.query(AdminAuditLog)
        .filter(AdminAuditLog.target_user_id == c1.id, AdminAuditLog.field.like("agent:%:extend_days"))
        .all()
    )
    assert sum(int(r.new_value) for r in ledger) == used <= limit


def test_extend_rereads_the_target_after_the_lock(db_session):
    """锁后重读目标：另一条事务刚把他设成不限期 PRO，这次延长应被 409 挡住。
    The target is re-read after the lock: a concurrent change to never-expiring PRO wins (409)."""
    admin, a, b, c1 = _tree(db_session)
    db_session.refresh(c1)
    db_session.execute(
        text("UPDATE users SET plan = 'PRO', plan_expires_at = NULL WHERE id = :u"), {"u": c1.id}
    )
    with pytest.raises(HTTPException) as exc:
        agent_tree_set_plan(db_session, a, AgentPlanUpdate(email=c1.email, action="extend", days=10))
    assert exc.value.status_code == 409


class _FakeDialect:
    name = "postgresql"


class _FakeBind:
    dialect = _FakeDialect()


def test_postgres_branch_issues_advisory_locks(db_session, monkeypatch):
    sqls = []
    monkeypatch.setattr(db_session, "get_bind", lambda *a, **k: _FakeBind())
    monkeypatch.setattr(db_session, "execute", lambda stmt, params=None, **k: sqls.append((str(stmt), params)))
    agent_tree.lock_tree(db_session)
    agent_tree.lock_extend_quota(db_session, "u-1")
    assert sqls[0] == ("SELECT pg_advisory_xact_lock(:k)", {"k": agent_tree.TREE_LOCK_KEY})
    assert sqls[1][0] == "SELECT pg_advisory_xact_lock(:ns, hashtext(:k))"
    assert sqls[1][1] == {"ns": agent_tree.EXTEND_LOCK_NS, "k": "u-1"}


# ---------- 4. 唯一约束冲突 → 409 / IntegrityError → 409 ----------

def test_promote_unique_violation_maps_to_409(db_session, monkeypatch):
    admin, a, b, c1 = _tree(db_session)

    def boom(*args, **kwargs):
        raise IntegrityError("INSERT INTO agent_nodes", {}, Exception("UNIQUE constraint failed: agent_nodes.user_id"))

    monkeypatch.setattr(invite_mod.tree, "add_node", boom)
    with pytest.raises(HTTPException) as exc:
        agent_promote(db_session, a, c1.email)
    assert exc.value.status_code == 409
    assert "已经是推荐官" in exc.value.detail
    # 回滚后会话仍可用 / the session is usable after the rollback
    assert db_session.query(User).filter_by(email=c1.email).one().id == c1.id
