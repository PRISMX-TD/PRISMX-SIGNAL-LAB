"""K 线收盘后的评估队列（rev 62）：喂价接口落库即回复 EA，评估在这里做，恰好一次。

· 标记：candle_store.persist_closed_bars 把 candle_evals 行与 K 线**同一个事务**写入——有 K 线就有标记。
· 认领：只认领每个序列最老的一行（条件 UPDATE，attempts 当版本号）。认领 CLAIM_TTL_SECONDS 过期，
  worker 死了由别人接手；同序列后面的行等它做完，所以按收盘顺序评估。
· 恰好一次：信号、判定与「删掉这一行」同一个事务提交，删除要求认领仍是自己的；认领已被别人拿走就
  整体回滚。崩在提交前 = 什么都没写、过期后重来；崩在提交后 = 行已不在。
· 不同序列并发：本进程一次只跑一行；跨进程由策略行锁守住一次一单、冷却、每日上限（见 live）。
· 过期：落库超过 entry_max_delay 才评估到的，只判定旧信号，不出新信号。
· 失败：最多 MAX_ATTEMPTS 次，之后记 ERROR 并删行，不让一根坏 K 线永远挡住后面的。
推送在提交之后、不占连接；提交后、推送前进程死掉，信号仍在列表里但那条推送会丢（与以前相同）。

Post-close evaluation queue (rev 62): the feed endpoint stores, replies, and evaluation runs here,
exactly once. The marker row is written in the bars' own transaction. Only the oldest row of a series
can be claimed (a conditional UPDATE versioned by attempts), claims expire, and later rows wait, which
keeps close order. Signals, resolutions and the row's deletion commit together, and the deletion
requires the claim to still be ours; otherwise everything rolls back. One row at a time per process;
across processes, strategy row locks protect one-trade / cooldown / daily cap (see live). Rows reached
too late only resolve old signals. Attempts are bounded. Pushes follow the commit and hold no
connection; dying between the two still loses the push, never the signal (as before).
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from dataclasses import dataclass

from sqlalchemy import func
from starlette.concurrency import run_in_threadpool

from app.core.database import SessionLocal
from app.models import CandleEval
from app.services.candle_store import INTERVAL_SECONDS
from app.services.chart_alerts import engine as chart_alerts
from app.services.strategy import live

logger = logging.getLogger("prismx.eval_queue")

# 新信号最多比落库晚这么久，且不超过一根 K 线（1 分钟线 60 秒）。从落库算而不是从收盘算：EA 断线
# 重连补来的最新一根，原来就照常出信号，这里不改。
# A new signal may trail storage by at most this, and never by more than one bar (60s on M1). Counted
# from storage, not from the close: the newest bar of a late EA backfill always could signal.
ENTRY_MAX_DELAY_SECONDS = 300
# 认领多久没做完算 worker 已死。误判无害（见上），但要小于 60 秒，1 分钟线才来得及补上。
# A claim older than this is presumed dead. A wrong guess is harmless; under 60s so M1 can recover.
CLAIM_TTL_SECONDS = 30
MAX_ATTEMPTS = 4
RETRY_BASE_SECONDS = 3          # 3、6、12 秒 / 3, 6, 12 s
SWEEP_SECONDS = 5
# 上一批推送最多等这么久，一次卡住的推送不能挡住后面所有的。
# How long a push batch waits for the previous one, so a stuck push can't hold up the rest.
PUSH_ORDER_WAIT_SECONDS = 30


def entry_max_delay(interval: str) -> int:
    return min(INTERVAL_SECONDS.get(interval, 60), ENTRY_MAX_DELAY_SECONDS)


@dataclass
class _Job:
    id: int
    symbol: str
    interval: str
    new_ts: str
    entry_ok: bool
    stored_at: float
    attempts: int
    token: str


@dataclass
class Outcome:
    symbol: str
    interval: str
    new_ts: list[int]
    pushes: list[tuple]
    finished: bool          # 本次调用把这一行了结了 / this call settled the row


def _claim(db) -> _Job | None:
    """认领一行；没有可做的返回 None。/ Claim one row, or None when nothing is due."""
    while True:
        now = time.time()
        heads = db.query(func.min(CandleEval.id)).group_by(CandleEval.symbol, CandleEval.interval)
        row = (
            db.query(CandleEval.id, CandleEval.symbol, CandleEval.interval, CandleEval.new_ts,
                     CandleEval.entry_ok, CandleEval.stored_at, CandleEval.attempts)
            .filter(CandleEval.id.in_(heads), CandleEval.not_before <= now)
            .order_by(CandleEval.id)
            .first()
        )
        if row is None:
            db.rollback()
            return None
        mine = db.query(CandleEval).filter(
            CandleEval.id == row.id, CandleEval.attempts == row.attempts, CandleEval.not_before <= now)
        if row.attempts >= MAX_ATTEMPTS:        # 每次都做到一半就死 / died mid-way every time
            if mine.delete(synchronize_session=False):
                _log_given_up(row.symbol, row.interval, row.new_ts, row.attempts)
            db.commit()
            continue
        token = uuid.uuid4().hex
        won = mine.update(
            {"attempts": row.attempts + 1, "claim_token": token, "not_before": now + CLAIM_TTL_SECONDS},
            synchronize_session=False,
        )
        db.commit()
        if won:
            return _Job(row.id, row.symbol, row.interval, row.new_ts, bool(row.entry_ok), row.stored_at,
                        row.attempts + 1, token)


def _log_given_up(symbol: str, interval: str, new_ts: str, attempts: int) -> None:
    logger.error("K 线评估 %d 次都没做完，放弃 / evaluation given up after %d attempts: %s/%s bars=%s",
                 attempts, attempts, symbol, interval, new_ts[:200])


def _owned(db, job: _Job):
    return db.query(CandleEval).filter(CandleEval.id == job.id, CandleEval.claim_token == job.token)


def _fail(db, job: _Job) -> bool:
    """评估抛错：安排重试，次数用完就删行。返回是否已了结。
    After a failure: schedule a retry, or drop the row once attempts run out. Returns whether settled."""
    if job.attempts >= MAX_ATTEMPTS:
        gone = _owned(db, job).delete(synchronize_session=False)
        if gone:
            _log_given_up(job.symbol, job.interval, job.new_ts, job.attempts)
    else:
        gone = 0
        _owned(db, job).update(
            {"claim_token": None, "not_before": time.time() + RETRY_BASE_SECONDS * 2 ** (job.attempts - 1)},
            synchronize_session=False,
        )
    db.commit()
    return bool(gone)


def _process_next() -> Outcome | None:
    """认领并评估一行（同步，放线程池）；没有可做的返回 None。
    Claim and evaluate one row (blocking, for the thread pool); None when nothing is due."""
    db = SessionLocal()
    try:
        job = _claim(db)
        if job is None:
            return None
        new_ts: list[int] = []
        try:
            new_ts = json.loads(job.new_ts)
            fresh = time.time() - job.stored_at <= entry_max_delay(job.interval)
            if not fresh:
                logger.warning("K 线评估晚了 %.0f 秒，只判定不出新信号 / late evaluation, resolving only: %s/%s",
                               time.time() - job.stored_at, job.symbol, job.interval)
            pushes = live.evaluate_new_candle(db, job.symbol, job.interval, new_ts, as_of=True,
                                              allow_entry=job.entry_ok and fresh)
            if not _owned(db, job).delete(synchronize_session=False):
                db.rollback()
                logger.warning("认领已过期并被接手，本次评估作废 / claim taken over, evaluation discarded: %s/%s",
                               job.symbol, job.interval)
                return Outcome(job.symbol, job.interval, new_ts, [], False)
            db.commit()
            return Outcome(job.symbol, job.interval, new_ts, pushes, True)
        except Exception:
            db.rollback()
            logger.exception("K 线评估失败（第 %d 次）/ evaluation failed: %s/%s",
                             job.attempts, job.symbol, job.interval)
            return Outcome(job.symbol, job.interval, new_ts, [], _fail(db, job))
    finally:
        db.close()


# ---------- 调度（只在事件循环线程上碰这些变量）/ scheduling (event-loop thread only) ----------
_drain_task: asyncio.Task | None = None
_again = False
_closing = False
_push_tail: asyncio.Task | None = None
_push_tasks: set[asyncio.Task] = set()


async def kick() -> None:
    """有活就开始做，立即返回；已经在做就让它做完再看一遍。
    Start draining and return at once; an ongoing drain takes one more look instead."""
    global _drain_task, _again
    if _closing:
        return
    if _drain_task is not None and not _drain_task.done():
        _again = True
        return
    _drain_task = asyncio.create_task(_drain(), name="candle-eval-drain")


async def _drain() -> None:
    global _again
    try:
        while True:
            _again = False
            while not _closing and (out := await run_in_threadpool(_process_next)) is not None:
                if out.pushes:
                    _send_in_order(out.pushes)
                if out.finished:
                    # 收盘类图表警报（rev 56）：自己兜住异常，过时的自己跳过。
                    # Close-based chart alerts (rev 56): swallows its own errors, skips old bars.
                    await chart_alerts.on_bars_closed(out.symbol, out.interval, out.new_ts)
            if _closing or not _again:
                return
    except Exception:
        # 多半是数据库一时连不上；行还在，下一轮清扫接着做。
        # Most likely the database blinked; rows remain and the next sweep resumes.
        logger.exception("K 线评估队列中断 / evaluation drain failed")


def _send_in_order(pushes: list[tuple]) -> None:
    """后台发送，不挡下一根的评估；批与批之间保持先后。
    Send in the background without holding up the next evaluation; batches keep their order."""
    global _push_tail
    prev = _push_tail if _push_tail is not None and not _push_tail.done() else None

    async def _send() -> None:
        if prev is not None:
            await asyncio.wait({prev}, timeout=PUSH_ORDER_WAIT_SECONDS)
        await live.deliver_pushes(pushes)

    _push_tail = asyncio.create_task(_send(), name="candle-eval-push")
    _push_tasks.add(_push_tail)
    _push_tail.add_done_callback(_push_tasks.discard)


async def aclose(timeout: float = 5.0) -> None:
    """关停：不再认领新行，等手上这一行和已提交信号的推送做完（有上限）。没做完的靠过期接手。
    Shutdown: claim nothing more, wait (bounded) for the row in hand and pushes of committed signals;
    whatever is left is recovered through claim expiry."""
    global _closing
    _closing = True
    deadline = time.monotonic() + timeout
    try:
        while True:
            todo = {t for t in (_drain_task, *_push_tasks) if t is not None and not t.done()}
            left = deadline - time.monotonic()
            if not todo or left <= 0:
                return
            await asyncio.wait(todo, timeout=left)
    finally:
        _closing = False


async def candle_eval_loop() -> None:
    """领导 worker 每 SWEEP_SECONDS 看一眼：重试、接手死掉的认领、补做没人做的。
    Leader-only sweep: retries, expired claims, and rows nobody got to."""
    from app.services import loop_health

    while True:
        loop_health.beat("candle_eval")
        await kick()
        await asyncio.sleep(SWEEP_SECONDS)
