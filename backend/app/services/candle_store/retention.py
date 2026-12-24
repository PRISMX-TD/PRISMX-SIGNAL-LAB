"""历史清理 / history retention"""
import asyncio
from datetime import datetime, timezone

from starlette.concurrency import run_in_threadpool

from app.core.database import SessionLocal
from app.models import Candle
from app.services.activity_log import prune_expired as prune_expired_activity
from app.services.page_stats import prune_visitor_days, purge_admin_visitors
from app.services.settings_store import get_candle_settings
from .calendar import logger
from .windows import _evict_interval_below


# 每天扫一次即可,K 线不是分秒必争的时效数据 / once a day is plenty; candles aren't latency-sensitive
RETENTION_SWEEP_INTERVAL_SECONDS = 24 * 60 * 60

# 首轮清扫延后一点再开始,让 uvicorn 先 bind 端口。清扫单轮要一分多钟,顶在启动
# 路径上会让 nginx 全程 502;延后多久不重要,清掉的都是过期数据,不差这几秒。
# Delay the first sweep so uvicorn binds the port first. A pass takes over a
# minute, and sitting on the startup path makes nginx serve 502s the whole time;
# the exact delay doesn't matter since only stale data is being removed.
RETENTION_SWEEP_STARTUP_DELAY_SECONDS = 30


def cleanup_old_m1(db, retention_days: int) -> int:
    """删掉超过保留天数的 1 分钟线,其余周期不动。返回删除行数。
    Delete 1-minute candles past the retention window; other intervals are
    untouched. Returns the number of rows deleted."""
    cutoff = datetime.now(timezone.utc).timestamp() - retention_days * 86400
    deleted = (
        db.query(Candle)
        .filter(Candle.interval == "1", Candle.t < cutoff)
        .delete(synchronize_session=False)
    )
    if deleted:
        db.commit()
        # 内存窗口是库的镜像,库里删了内存也得丢,否则去重会以为这些 t 还在。
        # The window mirrors the table: rows deleted here must leave memory too, or
        # the dedup would still consider those timestamps present.
        _evict_interval_below("1", int(cutoff))
    return deleted


def _run_retention_sweep() -> None:
    """执行一轮保留期清扫(同步,由 candle_retention_sweep_loop 放到线程池里跑)。
    Run one retention sweep (synchronous; the loop dispatches it to a thread)."""
    db = SessionLocal()
    try:
        cfg = get_candle_settings(db)
        deleted = cleanup_old_m1(db, int(cfg["m1_retention_days"]))
        if deleted:
            logger.info("candle_retention_sweep_loop: deleted %d expired 1m candle(s)", deleted)
        # 顺带清页面统计的去重标记：同样是每天一次的保留期清理，
        # 为一张小表另开一个后台任务不值得（VPS 是 2 核单进程）。
        # Also prune page-stat dedup markers: same daily retention job,
        # not worth a separate background task for one small table.
        pruned = prune_visitor_days(db)
        if pruned:
            logger.info("candle_retention_sweep_loop: pruned %d expired visitor marker(s)", pruned)
        purged = purge_admin_visitors(db)
        if purged:
            logger.info("candle_retention_sweep_loop: purged %d admin visitor marker(s)", purged)
        # 操作日志（activity_events）过了保留期的行，同样搭这趟每日清扫（理由同上）。放在
        # 最后并单独兜住：它出错不该连累上面的 K 线与统计清理，也不该让这一轮整体报错。
        # Expired activity-log rows ride the same daily sweep (same reasoning). Last
        # and separately guarded, so a failure here neither undoes the candle / stats
        # cleanup above nor fails the whole pass.
        try:
            pruned_events = prune_expired_activity(db)
            if pruned_events:
                logger.info("candle_retention_sweep_loop: pruned %d expired activity event(s)", pruned_events)
        except Exception:
            db.rollback()
            logger.warning("candle_retention_sweep_loop: activity_events 清理失败", exc_info=True)
    finally:
        db.close()


async def candle_retention_sweep_loop(
    startup_delay: float = RETENTION_SWEEP_STARTUP_DELAY_SECONDS,
) -> None:
    """每天清理一次过期的 1 分钟线。
    Daily sweep that trims expired 1-minute candles.

    清扫走线程池并延后首轮,不挡启动:这里全是同步 DB 调用,生产库还是远端
    Supabase,每条都带网络往返。曾经同步跑在事件循环上,首轮把 uvicorn 的 bind
    端口一起堵住 83.7 秒(nginx 全程 502),之后每天再冻住所有请求一次。清扫都不
    紧急,让端口先起来。
    The sweep runs in a thread and delays its first pass so it never blocks
    startup: the body is all synchronous DB calls, and production talks to a
    remote Supabase instance, so each one carries a network round trip. Running it
    on the event loop once held up uvicorn's port bind for 83.7s (nginx serving
    502s throughout) and then froze every request once a day. None of this is
    urgent, so the port comes up first.

    startup_delay 可覆盖,便于测试里立即跑首轮。
    startup_delay is overridable so tests can run the first pass immediately.
    """
    if startup_delay:
        await asyncio.sleep(startup_delay)
    # 系统状态页的心跳：每轮开头记一次（内部限频）/ status-page heartbeat
    from app.services import loop_health

    while True:
        loop_health.beat("candle_retention")
        try:
            await run_in_threadpool(_run_retention_sweep)
        except Exception:
            logger.exception("candle_retention_sweep_loop error")
        await asyncio.sleep(RETENTION_SWEEP_INTERVAL_SECONDS)
