"""CI 用：在一个空的真实 Postgres 上跑两遍 init_db()，确认迁移能从零建库且幂等。

单元测试全跑在 SQLite 上，而线上是 Postgres：Postgres 独有的路径（咨询锁、CASCADE、
ALTER COLUMN TYPE、部分索引等）从来没在 CI 里跑过。这个脚本由 tests.yml / deploy-backend.yml
的 migrate-postgres job 调用，DATABASE_URL 指向 job 里的 postgres service 容器。
只读写那个一次性的 CI 库，绝不要指向生产库运行。

CI only: run init_db() twice against an empty real Postgres to prove the migrations build
a database from scratch and are idempotent. The unit suite runs on SQLite, so Postgres-only
paths (advisory lock, CASCADE, ALTER COLUMN TYPE, partial indexes …) never ran in CI.
Called by the migrate-postgres job; DATABASE_URL points at the job's throwaway postgres
service. Never point it at production.

用法 / usage:  cd backend && DATABASE_URL=postgresql://... python scripts/ci_migrate_check.py
"""
from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def _schema_rev(engine) -> int | None:
    from sqlalchemy import text
    with engine.connect() as conn:
        raw = conn.execute(text("SELECT value FROM platform_settings WHERE key = 'schema_rev'")).scalar()
    return None if raw is None else int(json.loads(raw) if isinstance(raw, str) else raw)


def _snapshot(engine) -> dict[str, set[str]]:
    from sqlalchemy import inspect
    insp = inspect(engine)
    return {t: {c["name"] for c in insp.get_columns(t)} for t in insp.get_table_names()}


def _check_eval_queue(db) -> None:
    """rev 62：K 线评估队列在真 Postgres 上的认领竞争、策略行锁与了结（单元测试是 SQLite，没有行锁）。
    rev 62: claim race, strategy row lock and completion on a real Postgres (unit tests run on SQLite)."""
    from concurrent.futures import ThreadPoolExecutor
    from app.models import CandleEval
    from app.services.strategy import eval_queue, live

    def claim(_):
        with db.SessionLocal() as s:
            return eval_queue._claim(s)

    with db.SessionLocal() as s:
        s.add(CandleEval(symbol="CI", interval="60", new_ts="[0]", entry_ok=True, stored_at=0))
        s.commit()
        assert live._lock_strategies_query(s, ["none"]).all() == []
    with ThreadPoolExecutor(4) as pool:
        won = [j for j in pool.map(claim, range(4)) if j]
    assert len(won) == 1, f"同一行被认领 {len(won)} 次 / claimed {len(won)} times"
    with db.SessionLocal() as s:
        s.query(CandleEval).update({"not_before": 0})
        s.commit()
    out = eval_queue._process_next()
    assert out is not None and out.finished and eval_queue._process_next() is None
    with db.SessionLocal() as s:
        assert s.query(CandleEval).count() == 0


def main() -> int:
    url = os.environ.get("DATABASE_URL", "")
    if not url.startswith("postgres"):
        print("DATABASE_URL 必须是 Postgres / DATABASE_URL must be Postgres", file=sys.stderr)
        return 2
    # 安全阀：只允许本机（CI service 容器）/ safety valve: local CI container only
    if not any(h in url for h in ("@localhost", "@127.0.0.1")) and os.environ.get("PRISMX_CI_ALLOW_REMOTE") != "1":
        print("拒绝对非本机数据库运行 / refusing to run against a non-local database", file=sys.stderr)
        return 2

    from app.core import database as db

    db.init_db()                                   # 第一遍：空库 → 最新 / pass 1: empty → latest
    rev1 = _schema_rev(db.engine)
    snap1 = _snapshot(db.engine)
    assert rev1 == db.CURRENT_SCHEMA_REV, f"schema_rev={rev1}, 期望 {db.CURRENT_SCHEMA_REV}"
    assert "round_id" in snap1.get("lucky_wheel_prizes", set()), "lucky_wheel_prizes 缺 round_id"

    db.init_db()                                   # 第二遍：必须是空操作 / pass 2: must be a no-op
    rev2 = _schema_rev(db.engine)
    snap2 = _snapshot(db.engine)
    assert rev2 == rev1, f"第二遍后 schema_rev 变了：{rev1} → {rev2}"
    assert snap2 == snap1, "第二遍 init_db 改动了表结构（不幂等）/ second init_db changed the schema"

    # 强制走一遍完整迁移路径（不走版本号快速通道）也必须幂等。
    # Force the full migration path (bypassing the fast path) — must also be idempotent.
    from sqlalchemy import text
    with db.engine.begin() as conn:
        conn.execute(text("DELETE FROM platform_settings WHERE key = 'schema_rev'"))
    db.init_db()
    assert _schema_rev(db.engine) == db.CURRENT_SCHEMA_REV
    assert _snapshot(db.engine) == snap1, "完整迁移路径重跑改动了表结构 / full migration rerun changed the schema"

    with db.engine.connect() as conn:
        ddl = conn.execute(text(
            "SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_ticket_replies_ticket_created'")).scalar()
    assert ddl and "created_at DESC" in ddl, f"ticket_replies 索引不对：{ddl}"
    _check_eval_queue(db)

    print(f"OK: init_db x3 on Postgres, schema_rev={rev1}, {len(snap1)} tables")
    return 0


if __name__ == "__main__":
    sys.exit(main())
