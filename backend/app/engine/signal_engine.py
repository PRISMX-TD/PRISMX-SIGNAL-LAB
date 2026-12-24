"""信号过期扫描：到期的信号置为 EXPIRED 并实时广播。
Signal expiry sweep: marks due signals EXPIRED and broadcasts it in real time.
"""
import asyncio
import logging
from datetime import datetime, timezone

from app.core.database import SessionLocal
from app.models import Signal
from app.services.connection_manager import manager
from app.services.signal_broadcast import (
    broadcast_signals_new_free_tier,
    serialize_signal as _serialize,
)

logger = logging.getLogger("prismx.engine")


def _expire_stale_signals() -> list[dict]:
    """标记到期信号为 EXPIRED，返回其完整序列化载荷（同步 DB 操作，放线程池执行）。

    返回完整载荷而非仅 id：FREE 等级第一次看到某条信号，正是它过期的这一刻，
    需要连同最终状态一起推给他们（见 signal_broadcast.broadcast_signals_new_free_tier）。

    Mark expired signals as EXPIRED and return their full serialized payloads
    (blocking DB work, run in a thread pool).

    Returns full payloads, not just ids: the moment a signal expires is
    exactly when FREE-tier users see it for the first time, and they need
    the full payload (see signal_broadcast.broadcast_signals_new_free_tier).
    """
    db = SessionLocal()
    expired_payloads: list[dict] = []
    try:
        now = datetime.now(timezone.utc)
        active = (
            db.query(Signal)
            # 时间条件推进 SQL（库里存 naive UTC，signal_resolution 同款比法）：每 5 秒不再把
            # 全部 ACTIVE 信号整行搬回来再丢掉。下面的 Python 比较照旧当兜底。
            # Time condition pushed into SQL (stored as naive UTC, same as
            # signal_resolution): no more pulling every ACTIVE row back every 5s only to
            # discard it. The Python comparison below stays as the safety net.
            .filter(
                Signal.status == "ACTIVE",
                Signal.expire_at.isnot(None),
                Signal.expire_at <= now.replace(tzinfo=None),
            )
            .all()
        )
        newly_expired: list[Signal] = []
        for s in active:
            exp = s.expire_at
            if exp.tzinfo is None:
                exp = exp.replace(tzinfo=timezone.utc)
            if exp < now:
                s.status = "EXPIRED"
                newly_expired.append(s)
        if newly_expired:
            db.commit()
            expired_payloads = [_serialize(s) for s in newly_expired]
    finally:
        db.close()
    return expired_payloads


async def signal_expiry_loop() -> None:
    """独立的信号过期扫描任务：到期即广播 SIGNAL_EXPIRED，并让 FREE 等级
    第一次看到这条已过期的信号。

    Standalone expiry sweep: broadcasts SIGNAL_EXPIRED, and gives FREE-tier
    users their first look at this now-expired signal.
    """
    from starlette.concurrency import run_in_threadpool

    # 系统状态页的心跳：每轮开头记一次（内部限频）/ status-page heartbeat
    from app.services import loop_health

    while True:
        loop_health.beat("signal_expiry")
        await asyncio.sleep(5)
        try:
            expired_payloads = await run_in_threadpool(_expire_stale_signals)
            if not expired_payloads:
                continue
            for payload in expired_payloads:
                # 实时等级早已看到该信号，只需翻转状态 / real-time tiers already have it, just flip status
                await manager.broadcast_to_clients({"type": "SIGNAL_EXPIRED", "data": {"id": payload["id"]}})
            # FREE 等级的第一次揭晓：连同最终状态一起推送。整轮只查一次在线名单与等级
            # （查库在线程池里），每条信号一次多目标 publish——以前是每条信号各查一遍库、
            # 再逐人 await 推送。
            # FREE tier's first reveal, with final state: one roster/plan lookup per
            # round (off the loop) and one multi-target publish per signal, instead of
            # a DB query per signal followed by one awaited push per user.
            await broadcast_signals_new_free_tier(expired_payloads)
        except Exception:
            logger.exception("signal_expiry_loop error")
