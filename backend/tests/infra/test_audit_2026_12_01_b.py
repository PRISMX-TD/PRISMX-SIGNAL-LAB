"""2026-12-01 审计修复（b 组）：并发 / 多 worker 下的原子性。
- 红色数据提醒原子认领，领导循环与「立即同步」不会推两次；
- 群发查重在 Postgres 上按管理员串行（advisory 锁）；
- DeepSeek 每日调用计数原子化，并发不超上限；
- 整周任务用带 TTL 的分布式锁，崩溃后自动过期；
- 领导锁续期连续失败超过宽限期就让位。

Audit fixes (batch b): atomic claims and locks under concurrency / multiple workers.
"""
import asyncio
import threading
import time
from datetime import datetime, timedelta
from unittest.mock import MagicMock

import pytest
from fastapi import HTTPException
from sqlalchemy import event, update

from app.models import EconRelease
from app.services import background, push_dispatch, shared_state
from app.services.econ import loop, rules, store

NOW = datetime(2026, 11, 23, 13, 0)


# ---- 1. 提醒原子认领 / atomic alert claim ----

def test_alert_claimed_by_another_worker_between_select_and_update_is_not_pushed(db_session, monkeypatch):
    sent = []
    monkeypatch.setattr(push_dispatch, "dispatch_broadcast_push", lambda *a: sent.append(a) or 1)
    at = NOW + timedelta(minutes=20)
    db_session.add(EconRelease(id="nfp", country="USA", currency="USD", name="Nonfarm payrolls", status="scheduled",
                               at=at, importance=rules.HIGH, values_json="[]", group_key="USA|x|nfp"))
    db_session.commit()
    store.save_settings(db_session, {"enabled": True})
    db_session.commit()
    cfg = store.get_settings(db_session)

    fired = []

    @event.listens_for(db_session, "do_orm_execute")
    def _race(state):
        # 查询跑完之后、认领之前，「另一个 worker」先把这行认领了
        # After the select, before the claim, "another worker" claims the row
        if fired or not state.is_select or "econ_releases" not in str(state.statement):
            return None
        fired.append(1)
        frozen = state.invoke_statement().freeze()
        db_session.connection().execute(update(EconRelease).values(alert_sent_at=NOW))
        return frozen()

    assert loop.run_alerts(db_session, cfg, NOW) == {"sent": 0}
    assert fired and sent == []


# ---- 2. 群发查重串行 / broadcast dedupe serialised ----

def test_broadcast_takes_advisory_lock_on_postgres_before_duplicate_check(monkeypatch):
    from app.core.config import settings
    from app.routers import emails as emails_router
    from app.schemas import EmailAudienceIn, EmailCampaignIn, EmailContentIn

    monkeypatch.setattr(settings, "RESEND_API_KEY", "re_test")
    db = MagicMock()
    db.get_bind.return_value.dialect.name = "postgresql"
    order = []
    db.execute.side_effect = lambda stmt, params=None: order.append(("lock", str(stmt), params))
    db.query.return_value.filter.return_value.first.side_effect = lambda: order.append(("dup",)) or ("x",)
    admin = MagicMock(id="admin-1")
    body = EmailCampaignIn(content=EmailContentIn(subjectZh="标题", bodyZh="正文"), audience=EmailAudienceIn())
    with pytest.raises(HTTPException) as e:
        emails_router.create_campaign(body, db=db, admin=admin)
    assert e.value.status_code == 409
    assert order[0][0] == "lock" and "pg_advisory_xact_lock" in order[0][1] and order[0][2]["k"] == "admin-1"
    assert order[1] == ("dup",)


# ---- 3. 每日调用计数原子 / atomic daily LLM counter ----

def test_llm_reservations_never_exceed_cap_under_concurrency():
    results = []
    barrier = threading.Barrier(20)

    def worker():
        barrier.wait()
        results.append(store.reserve_llm_call(5))

    ts = [threading.Thread(target=worker) for _ in range(20)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    assert results.count(True) == 5 and store.llm_calls_today() == 5


def test_unused_reservation_is_released_and_used_one_counts_once():
    assert store.generate_reserved(lambda: "no call", 3) == "no call"
    assert store.llm_calls_today() == 0          # 没调模型，名额退回 / no call, slot returned

    def gen():
        store.count_llm_call(10, 5)
        return "ok"
    assert store.generate_reserved(gen, 3) == "ok"
    assert store.llm_calls_today() == 1          # 占的名额被兑现，没有重复计 / consumed, not double-counted
    store.count_llm_call(1, 1)                   # 没预占的调用照样计 / unreserved calls still count
    assert store.llm_calls_today() == 2
    assert store.generate_reserved(gen, 2) is None


# ---- 4. 整周任务锁 / week-job lock ----

def test_week_job_lock_is_exclusive_and_expires_after_crash(monkeypatch):
    monkeypatch.setattr(loop, "WEEK_JOB_LOCK_TTL", 1)
    owner = loop.acquire_week_job_lock()
    try:
        assert owner and loop.acquire_week_job_lock() is None and loop.week_job_running()
        # 状态里还写着 running（带 lock 标记）但锁已过期——当作已死，不必等 30 分钟
        # Status still says running (lock-marked) but the lock lapsed: dead, no 30-minute wait
        store.update_status(weekJob={"running": True, "lock": True, "startedAt": store.utcnow().isoformat() + "Z"})
        time.sleep(1.2)
        assert not loop.week_job_running()
        assert loop.acquire_week_job_lock() is not None
    finally:
        shared_state.release_lock(loop.WEEK_JOB_LOCK, owner=owner)
        shared_state.kv_delete("lock:" + loop.WEEK_JOB_LOCK)


def test_week_job_releases_lock_in_finally_even_on_error(monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("db down")
    monkeypatch.setattr(store, "get_settings", boom)
    monkeypatch.setattr(loop, "SessionLocal", MagicMock())
    job = loop.run_week_job(NOW, NOW + timedelta(days=1))
    assert job["error"] == "db down" and job["running"] is False
    assert not loop.week_job_running() and loop.acquire_week_job_lock() is not None
    shared_state.kv_delete("lock:" + loop.WEEK_JOB_LOCK)


# ---- 5. 领导锁续期失败让位 / step down after failed renewals ----

def test_leader_steps_down_when_renewals_fail_past_grace(monkeypatch):
    async def run():
        async def forever():
            await asyncio.sleep(3600)
        bg = background.BackgroundLoops({"x": forever}, owner="w-test")
        monkeypatch.setattr(background.loop_health, "clear_crash", lambda n: None)
        assert bg.poll() is True and bg.is_leader

        def fail(*a, **k):
            raise ConnectionError("redis down")
        monkeypatch.setattr(shared_state, "try_lock", fail)
        assert bg.poll() is True                      # 刚失败：先保持 / brief blip: keep leading
        bg._last_renewal -= background.LEADER_GRACE_SECONDS + 1
        assert bg.poll() is False and not bg.is_leader and bg._tasks == {}
        for t in list(bg._stopping):
            t.cancel()
        await asyncio.gather(*bg._stopping, return_exceptions=True)
        shared_state.release_lock(background.LOCK_NAME, owner="w-test")

    asyncio.run(run())
