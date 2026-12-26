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


def _spin_race(db, round_id: str, jobs: list[tuple[str, str]]) -> list[tuple[str, str]]:
    """同一时刻放行所有 (user_id, request_id)，每个用自己的连接开奖，返回 (结果, 抽奖记录 id 或原因)。
    Release every (user_id, request_id) at once, each on its own connection."""
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from app.models import User
    from app.services.lucky.spin import SpinError, spin

    gate = Barrier(len(jobs))

    def one(job):
        uid, rid = job
        with db.SessionLocal() as s:
            user = s.get(User, uid)      # 与接口一样：用户在抢锁之前就读好了 / read before the locks, as the API does
            gate.wait(timeout=30)
            try:
                d = spin(s, user, round_id, rid)
                out = ("ok", d.id)
                s.commit()
                return out
            except SpinError as e:
                s.rollback()
                return ("no", f"{e.status} {e.detail}")

    with ThreadPoolExecutor(len(jobs)) as pool:
        return list(pool.map(one, jobs))


def _check_lucky_spins(db) -> None:
    """轮盘同时抽奖：两台设备一起抽、同一个请求发多次、多人抢最后几份，都不能多发也不能少扣券。
    单元测试跑在 SQLite 上（没有行锁），这里才是和线上一样的锁。
    Concurrent spins on real row locks: two devices, replayed requests, and many users racing for the
    last items must never over-issue or skip a ticket. SQLite unit tests can't show this."""
    from datetime import timedelta
    from app.models import AdminAuditLog, LuckyDraw, LuckyPrize, LuckyRound, LuckyTicket, User
    from app.services.lucky.common import utcnow

    now = utcnow()

    def setup(name, mode, tickets, prizes):
        with db.SessionLocal() as s:
            users = [User(email=f"{name}{i}@ci.invalid", password_hash="x", api_token=f"ci-{name}-{i}")
                     for i in range(len(tickets))]
            s.add_all(users)
            s.flush()
            r = LuckyRound(name=name, mode=mode, visible=True, starts_at=now - timedelta(hours=1),
                           ends_at=now + timedelta(hours=1), created_by=users[0].id)
            s.add(r)
            s.flush()
            s.add_all([LuckyPrize(round_id=r.id, sort_order=i, **p) for i, p in enumerate(prizes)])
            s.add_all([LuckyTicket(user_id=u.id, round_id=r.id, source="manual")
                       for u, n in zip(users, tickets) for _ in range(n)])
            s.commit()
            return r.id, [u.id for u in users]

    def state(round_id):
        with db.SessionLocal() as s:
            draws = s.query(LuckyDraw).filter(LuckyDraw.round_id == round_id).all()
            prizes = {p.id: p for p in s.query(LuckyPrize).filter(LuckyPrize.round_id == round_id)}
            tickets = s.query(LuckyTicket).filter(LuckyTicket.round_id == round_id).all()
            used = [t.id for t in tickets if t.status == "used"]
            # 每条记录用掉一张不同的券，用掉的券都有记录 / one distinct ticket per draw, and vice versa
            assert sorted(d.ticket_id for d in draws) == sorted(used), "抽奖记录和用掉的券对不上"
            for p in prizes.values():
                n = sum(1 for d in draws if d.prize_id == p.id and not d.sold_out_miss)
                assert p.stock_used == n, f"{p.name}: 已发 {p.stock_used}，实际记录 {n}"
                assert p.stock is None or n <= p.stock, f"{p.name}: 发了 {n} 份，只有 {p.stock} 份"
            return draws, prizes, tickets

    # 1) 一个人 2 张券，8 个请求同时抽：只成 2 次，PRO 天数两次都要加上（不能互相覆盖）
    #    One user, 2 tickets, 8 spins at once: exactly 2 land and both PRO grants stack
    pro = [dict(name="PRO", kind="pro_days", pro_days=7, stock=100), dict(name="PRO2", kind="pro_days", pro_days=7, stock=100)]
    rid, (uid,) = setup("devices", "qty", [2], pro)
    out = _spin_race(db, rid, [(uid, f"dev-{i}") for i in range(8)])
    assert [k for k, _ in out].count("ok") == 2, out
    assert all(v.startswith("409") for k, v in out if k == "no"), out
    draws, _, _ = state(rid)
    assert len(draws) == 2
    with db.SessionLocal() as s:
        days = (s.get(User, uid).plan_expires_at - now).total_seconds() / 86400
    assert 13.9 < days < 14.1, f"两次各 7 天，实际只加了 {days:.2f} 天"

    # 2) 同一个请求同时发 6 次（网络重试）：只抽一次，六个回应是同一条
    #    The same request sent 6 times at once: one draw, six identical answers
    rid, (uid,) = setup("replay", "qty", [5], pro)
    out = _spin_race(db, rid, [(uid, "same")] * 6)
    assert {k for k, _ in out} == {"ok"} and len({v for _, v in out}) == 1, out
    assert len(state(rid)[0]) == 1

    # 3) 按份量：12 个人同时抢 5 份，正好发出 5 份，没抢到的券还在
    #    By quantity: 12 users race for 5 items; exactly 5 go out and the losers keep their tickets
    rid, uids = setup("stock", "qty", [1] * 12, [
        dict(name="A", kind="custom", stock=2, claim_mode="form"), dict(name="B", kind="none", stock=3)])
    out = _spin_race(db, rid, [(u, "s") for u in uids])
    assert [k for k, _ in out].count("ok") == 5, out
    draws, prizes, tickets = state(rid)
    assert sum(p.stock_used for p in prizes.values()) == 5
    assert sum(1 for t in tickets if t.status == "unused") == 7

    # 4) 按概率：12 个人同时抽到只剩 1 份的奖，只发 1 份，其余记「已抽完未中奖」
    #    By probability: 12 users land on a slot with one left; one wins, the rest are sold-out misses
    rid, uids = setup("prob", "prob", [1] * 12, [
        dict(name="C", kind="custom", stock=1, prob_bp=10000, claim_mode="form"), dict(name="D", kind="none", prob_bp=0)])
    out = _spin_race(db, rid, [(u, "p") for u in uids])
    assert [k for k, _ in out].count("ok") == 12, out
    draws, _, _ = state(rid)
    assert sum(1 for d in draws if not d.sold_out_miss) == 1

    # 5) 「再来一次」：4 个请求、2 张券，每次中都补一张新券，不多补
    #    Retry slot: every win issues exactly one replacement ticket
    rid, (uid,) = setup("retry", "prob", [2], [
        dict(name="E", kind="retry", prob_bp=10000), dict(name="F", kind="none", prob_bp=0)])
    out = _spin_race(db, rid, [(uid, f"r-{i}") for i in range(4)])
    assert [k for k, _ in out].count("ok") == 4, out
    draws, _, tickets = state(rid)
    assert len(tickets) == 2 + len(draws) and sum(1 for t in tickets if t.status == "unused") == 2

    with db.SessionLocal() as s:       # 收拾干净，不影响后面的检查 / clean up
        ci = [u for (u,) in s.query(User.id).filter(User.email.like("%@ci.invalid"))]
        rounds = [r for (r,) in s.query(LuckyRound.id).filter(LuckyRound.created_by.in_(ci))]
        for m in (LuckyDraw, LuckyTicket, LuckyPrize):
            s.query(m).filter(m.round_id.in_(rounds)).delete(synchronize_session=False)
        s.query(LuckyRound).filter(LuckyRound.id.in_(rounds)).delete(synchronize_session=False)
        s.query(AdminAuditLog).filter(AdminAuditLog.target_user_id.in_(ci)).delete(synchronize_session=False)
        s.query(User).filter(User.id.in_(ci)).delete(synchronize_session=False)
        s.commit()
    print("OK: lucky wheel concurrent spins (5 scenarios)")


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
    _check_lucky_spins(db)

    print(f"OK: init_db x3 on Postgres, schema_rev={rev1}, {len(snap1)} tables")
    return 0


if __name__ == "__main__":
    sys.exit(main())
