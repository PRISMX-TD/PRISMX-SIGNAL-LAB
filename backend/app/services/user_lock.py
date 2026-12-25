"""按用户的事务级锁：把「先数再写」对同一个用户串行化（审计 2026-12-25，L1）。

各种「每人最多 N 个」都是先查数量再插入，两个同时到的请求会读到同一个数、一起通过。Postgres 上
用咨询锁，commit / rollback 自动释放，不碰 users 行；SQLite 本来就是单写者，什么也不做。
Per-user transaction lock that makes "count, then insert" serial for one user. Without it two
simultaneous requests read the same count and both pass a per-user cap. Advisory lock on Postgres,
released at commit / rollback; no-op on SQLite (single writer).
"""
from sqlalchemy import text
from sqlalchemy.orm import Session


def lock_user(db: Session, user_id: str, scope: str) -> None:
    if db.get_bind().dialect.name == "postgresql":
        db.execute(text("SELECT pg_advisory_xact_lock(hashtext(:k))"), {"k": f"{scope}:{user_id}"})
