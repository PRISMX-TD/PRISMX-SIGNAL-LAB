"""K 线收盘后的评估队列（rev 62，services/strategy/eval_queue）：先回复、后评估，评估恰好一次。
The candle-close evaluation queue: reply first, evaluate after, exactly once."""
import asyncio
import json
import threading
import time

import pytest
from fastapi import BackgroundTasks
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.dialects import postgresql
from sqlalchemy.orm import sessionmaker

import app.core.database as db_mod
from app.core.database import Base
from app.models import Candle, CandleEval, StrategySignal, StrategyWatch, User, UserStrategy
from app.routers import chart
from app.services import candle_store
from app.services.strategy import eval_queue, live

SYM = "BTCUSD"          # 7x24，不受周末闸门影响 / trades 24/7, no weekend gate


@pytest.fixture()
def Session(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{(tmp_path / 'q.db').as_posix()}",
                           connect_args={"check_same_thread": False, "timeout": 20})
    Base.metadata.create_all(engine)
    maker = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    monkeypatch.setattr(eval_queue, "SessionLocal", maker)
    monkeypatch.setattr(live, "SessionLocal", maker)
    monkeypatch.setattr(chart, "_valid_ea_token", lambda t: True)
    candle_store.reset_windows_for_tests()
    chart._feed_locks.clear()
    yield maker
    candle_store.reset_windows_for_tests()
    chart._feed_locks.clear()
    engine.dispose()


@pytest.fixture()
def sent(monkeypatch):
    """收下推送与图表警报调用 / capture pushes and chart-alert calls."""
    out = {"push": [], "alert": []}

    async def deliver(pushes):
        out["push"].extend(pushes)

    async def alert(symbol, interval, new_ts):
        out["alert"].append((symbol, interval, new_ts))

    monkeypatch.setattr(live, "deliver_pushes", deliver)
    monkeypatch.setattr(eval_queue.chart_alerts, "on_bars_closed", alert)
    return out


def _bar(t, c, prev):
    return {"t": t, "o": prev, "h": max(c, prev) + 0.5, "l": min(c, prev) - 0.5, "c": c, "v": 1}


def _flat(last_t, step=3600, n=30):
    """n 根横盘，最后一根开盘在 last_t / n flat bars ending at last_t."""
    return [_bar(last_t - (n - 1 - i) * step, 100, 100) for i in range(n)]


def _seed(Session, bars, interval="60", **strat):
    db = Session()
    for b in bars:
        db.add(Candle(symbol=SYM, interval=interval, **b))
    u = User(email="q@t.co", api_token="tok_q", plan="PRO")
    db.add(u)
    db.flush()
    s = UserStrategy(user_id=u.id, name="s", template="custom", symbol=SYM, interval=interval, enabled=True,
                     rules=json.dumps({"logic": "AND", "interval": interval, "symbol": SYM, "conditions": [
                         {"indicator": "ma", "usage": "ma.price_cross_above", "params": {"period": 5}}]}),
                     stop_loss_method="percent", stop_loss_value=1.0,
                     take_profit_method="rr", take_profit_value=1.0, **strat)
    db.add(s)
    db.flush()
    db.add(StrategyWatch(strategy_id=s.id, symbol=SYM, interval=interval))
    db.commit()
    ids = u.id, s.id
    db.close()
    return ids


def _last_closed(step=3600):
    return int(time.time()) // step * step - step


def _store(Session, *bars, interval="60"):
    db = Session()
    try:
        return candle_store.persist_closed_bars(db, SYM, interval, list(bars), prefiltered=list(bars),
                                                queue_eval=True)
    finally:
        db.close()


def _count(Session, model):
    db = Session()
    try:
        return db.query(model).count()
    finally:
        db.close()


def _shift(Session, seconds):
    """把队列里的时间整体往前拨（等价于过了这么久）/ age the queue by this many seconds."""
    db = Session()
    db.query(CandleEval).update({"stored_at": CandleEval.stored_at - seconds,
                                 "not_before": CandleEval.not_before - seconds})
    db.commit()
    db.close()


def _run_all():
    done = []
    while (o := eval_queue._process_next()) is not None:
        done.append(o)
    return done


async def _drained():
    """等当前这轮做完并把推送发完 / let the current drain and its pushes finish."""
    await eval_queue._drain_task
    await eval_queue.aclose(20)


def _feed(*bars, mode="tick", interval="60"):
    return chart.FeedRequest(mode=mode, series=[{"symbol": SYM, "interval": interval, "bars": list(bars)}])


# ---- 先回复、后评估 / reply first ----

def test_reply_returns_before_evaluation_finishes(Session, sent, monkeypatch):
    t = _last_closed()
    _seed(Session, _flat(t - 3600))
    started, release = threading.Event(), threading.Event()
    real = live.evaluate_new_candle

    def slow(*a, **k):
        started.set()
        assert release.wait(20)
        return real(*a, **k)

    monkeypatch.setattr(live, "evaluate_new_candle", slow)

    async def main():
        bg, db = BackgroundTasks(), Session()
        assert await chart.feed_candles(_feed(_bar(t, 110, 100)), bg, "x", db) == {"ok": True}
        db.close()
        assert not started.is_set()
        assert _count(Session, CandleEval) == 1            # 已落库且有持久标记 / durable marker
        await bg()                                         # 请求在评估仍卡住时就结束了 / request ends regardless
        assert await asyncio.to_thread(started.wait, 20)
        assert _count(Session, StrategySignal) == 0
        release.set()
        await eval_queue.aclose(20)

    asyncio.run(main())
    assert _count(Session, StrategySignal) == 1 and _count(Session, CandleEval) == 0
    assert len(sent["push"]) == 1 and sent["alert"] == [(SYM, "60", [t])]


def test_history_mode_and_repeated_bars_queue_nothing(Session, sent):
    t = _last_closed()
    _seed(Session, _flat(t - 3600))

    async def post(req):
        bg, db = BackgroundTasks(), Session()
        await chart.feed_candles(req, bg, "x", db)
        db.close()
        return len(bg.tasks)

    async def main():
        assert await post(_feed(_bar(t - 100 * 3600, 90, 91), mode="history")) == 0
        assert _count(Session, CandleEval) == 0
        assert await post(_feed(_bar(t, 110, 100))) == 1
        assert await post(_feed(_bar(t, 110, 100))) == 0   # EA 重发同一根 / EA retry
        assert _count(Session, CandleEval) == 1

    asyncio.run(main())


def test_error_after_commit_still_starts_evaluation(Session, sent, monkeypatch):
    t = _last_closed()
    _seed(Session, _flat(t - 3600))

    def boom(*a):
        raise RuntimeError("cache down")

    monkeypatch.setattr(chart.shared_cache, "delete", boom)

    async def main():
        db = Session()
        with pytest.raises(RuntimeError):
            await chart.feed_candles(_feed(_bar(t, 110, 100)), BackgroundTasks(), "x", db)
        db.close()
        await _drained()

    asyncio.run(main())
    assert _count(Session, StrategySignal) == 1


def test_bars_and_marker_commit_together(Session, monkeypatch):
    """标记写不进去时 K 线也不能单独落库 / no bar without its marker."""
    t = _last_closed()
    db = Session()
    db.execute(text("DROP TABLE candle_evals"))
    db.commit()
    with pytest.raises(Exception):
        candle_store.persist_closed_bars(db, SYM, "60", [], prefiltered=[_bar(t, 1, 1)], queue_eval=True)
    db.rollback()
    assert db.query(Candle).count() == 0
    db.close()


# ---- 恰好一次 / exactly once ----

def test_crash_before_evaluation_is_recovered_once(Session, sent):
    t = _last_closed()
    _seed(Session, _flat(t - 3600))
    _store(Session, _bar(t, 110, 100))       # 落库后进程就没了 / process dies right here

    async def restart():
        await eval_queue.kick()
        await _drained()

    asyncio.run(restart())
    asyncio.run(restart())
    assert _count(Session, StrategySignal) == 1 and len(sent["push"]) == 1
    assert _count(Session, CandleEval) == 0


def test_crash_during_evaluation_waits_for_expiry_then_runs_once(Session, monkeypatch):
    t = _last_closed()
    _seed(Session, _flat(t - 3600))
    _store(Session, _bar(t, 110, 100))

    class Killed(BaseException):
        pass

    real = live.evaluate_new_candle

    def dies(*a, **k):
        real(*a, **k)
        raise Killed                          # 提交之前被杀 / killed before the commit

    monkeypatch.setattr(live, "evaluate_new_candle", dies)
    with pytest.raises(Killed):
        eval_queue._process_next()
    monkeypatch.setattr(live, "evaluate_new_candle", real)
    assert _count(Session, StrategySignal) == 0 and _count(Session, CandleEval) == 1
    assert eval_queue._process_next() is None          # 认领未过期 / claim still live
    _shift(Session, eval_queue.CLAIM_TTL_SECONDS + 1)
    assert [len(o.pushes) for o in _run_all()] == [1]
    assert _count(Session, StrategySignal) == 1


def test_two_workers_claim_once(Session):
    t = _last_closed()
    _seed(Session, _flat(t - 3600))
    _store(Session, _bar(t, 110, 100))
    gate, got = threading.Barrier(2), []

    def worker():
        db = Session()
        gate.wait()
        got.append(eval_queue._claim(db))
        db.close()

    ts = [threading.Thread(target=worker) for _ in range(2)]
    [x.start() for x in ts]
    [x.join() for x in ts]
    assert sum(g is not None for g in got) == 1


def test_two_workers_draining_a_backlog_evaluate_each_bar_once(Session, monkeypatch):
    t0, n = _last_closed() - 4 * 3600, 5
    for i in range(n):
        _store(Session, _bar(t0 + i * 3600, 100 + i, 100))
    # SQLite 两个写者会互相撞锁，正好当成随机故障 / SQLite writer collisions double as random faults
    monkeypatch.setattr(eval_queue, "RETRY_BASE_SECONDS", 0)
    monkeypatch.setattr(eval_queue, "MAX_ATTEMPTS", 10_000)
    done, stop = [], time.monotonic() + 120

    def worker():
        while time.monotonic() < stop and _count(Session, CandleEval):
            out = eval_queue._process_next()
            if out is not None and out.finished:
                done.append(out.new_ts[0])

    ts = [threading.Thread(target=worker) for _ in range(2)]
    [x.start() for x in ts]
    [x.join() for x in ts]
    assert sorted(done) == [t0 + i * 3600 for i in range(n)]


def test_slow_worker_whose_claim_was_taken_over_writes_nothing(Session, monkeypatch):
    """慢 worker 的认领过期、被别人做完：它自己那份整个回滚。
    A slow worker overtaken after expiry rolls its whole evaluation back."""
    t = _last_closed()
    _seed(Session, _flat(t - 3600))
    _store(Session, _bar(t, 110, 100))
    real, outcomes, first = live.evaluate_new_candle, [], [True]

    def overtaken(*a, **k):
        if first.pop() if first else False:
            _shift(Session, eval_queue.CLAIM_TTL_SECONDS + 1)
            outcomes.append(eval_queue._process_next())      # 另一个 worker 接手并做完
        return real(*a, **k)

    monkeypatch.setattr(live, "evaluate_new_candle", overtaken)
    outcomes.append(eval_queue._process_next())
    assert [len(o.pushes) for o in outcomes] == [1, 0]
    assert [o.finished for o in outcomes] == [True, False]
    assert _count(Session, StrategySignal) == 1


# ---- 顺序与过期 / order and staleness ----

def test_backlog_runs_in_order_and_each_bar_is_judged_as_of_its_close(Session):
    """两根都已落库、都还没评估：第一根照自己的收盘价开仓，第二根再判它的结果。
    Two stored, unevaluated bars: the first enters at its own close, the second then resolves it."""
    t = _last_closed()
    _seed(Session, _flat(t - 2 * 3600))
    _store(Session, _bar(t - 3600, 110, 100))
    _store(Session, _bar(t, 120, 110))
    assert [o.new_ts for o in _run_all()] == [[t - 3600], [t]]
    db = Session()
    sig = db.query(StrategySignal).order_by(StrategySignal.bar_t).first()
    assert sig.bar_t == t - 3600 and sig.entry < 115
    assert (sig.result, sig.bars_held) == ("HIT_TP", 1)
    db.close()


def test_later_bar_waits_for_the_claimed_earlier_one(Session):
    t = _last_closed()
    _seed(Session, _flat(t - 2 * 3600))
    _store(Session, _bar(t - 3600, 110, 100))
    _store(Session, _bar(t, 120, 110))
    a, b = Session(), Session()
    assert json.loads(eval_queue._claim(a).new_ts) == [t - 3600]
    assert eval_queue._claim(b) is None
    a.close()
    b.close()


def test_stale_bar_resolves_but_emits_no_signal(Session):
    t = _last_closed()
    uid, sid = _seed(Session, _flat(t - 3600))
    db = Session()
    db.add(StrategySignal(strategy_id=sid, user_id=uid, symbol=SYM, interval="60", side="BUY", entry=100,
                          stop_loss=90, take_profit=105, bar_t=t - 3600))
    db.commit()
    db.close()
    _store(Session, _bar(t, 110, 100))
    _shift(Session, eval_queue.entry_max_delay("60") + 1)
    assert [o.pushes for o in _run_all()] == [[]]
    db = Session()
    assert [s.result for s in db.query(StrategySignal)] == ["HIT_TP"]
    db.close()


def test_entry_delay_limit_is_one_bar_capped_at_five_minutes():
    assert {i: eval_queue.entry_max_delay(i) for i in ("1", "5", "60", "D")} == {
        "1": 60, "5": 300, "60": 300, "D": 300}


def test_gap_fill_behind_newer_bar_emits_no_signal(Session):
    t = _last_closed()
    bars = _flat(t - 2 * 3600)
    _seed(Session, bars + [_bar(t, 100, 100)])
    _store(Session, _bar(t - 3600, 110, 100))
    assert [o.pushes for o in _run_all()] == [[]]
    assert _count(Session, StrategySignal) == 0


def test_account_disabled_after_the_bar_gets_nothing(Session):
    from datetime import datetime
    t = _last_closed()
    uid, _ = _seed(Session, _flat(t - 3600))
    _store(Session, _bar(t, 110, 100))
    db = Session()
    db.get(User, uid).disabled_at = datetime(2026, 1, 1)
    db.commit()
    db.close()
    assert [o.pushes for o in _run_all()] == [[]]
    assert _count(Session, StrategySignal) == 0


# ---- 重试 / retries ----

def test_failures_are_retried_a_bounded_number_of_times(Session, monkeypatch):
    t = _last_closed()
    _seed(Session, _flat(t - 2 * 3600))
    _store(Session, _bar(t - 3600, 110, 100))
    _store(Session, _bar(t, 100, 110))
    calls = []

    def fail(db, symbol, interval, new_ts, **k):
        calls.append(new_ts)
        raise RuntimeError("boom")

    monkeypatch.setattr(live, "evaluate_new_candle", fail)
    for n in range(1, eval_queue.MAX_ATTEMPTS):
        out = _run_all()
        assert len(out) == 1 and not out[0].finished      # 重试期间后一根等着 / the later bar waits
        assert calls == [[t - 3600]] * n
        _shift(Session, 120)
    out = _run_all()
    assert out[0].finished and calls[eval_queue.MAX_ATTEMPTS - 1:] == [[t - 3600], [t]]
    assert _count(Session, CandleEval) == 1               # 坏的已清掉，后一根轮到 / poison gone, next in turn


def test_repeatedly_killed_evaluation_is_given_up(Session):
    t = _last_closed()
    _store(Session, _bar(t, 1, 1))
    db = Session()
    for _ in range(eval_queue.MAX_ATTEMPTS):
        assert eval_queue._claim(db) is not None
        _shift(Session, eval_queue.CLAIM_TTL_SECONDS + 1)
    assert eval_queue._claim(db) is None
    db.close()
    assert _count(Session, CandleEval) == 0


def test_transient_failure_then_success(Session, monkeypatch):
    t = _last_closed()
    _seed(Session, _flat(t - 3600))
    _store(Session, _bar(t, 110, 100))
    real, fails = live.evaluate_new_candle, [1]

    def flaky(*a, **k):
        out = real(*a, **k)
        if fails:
            fails.pop()
            raise RuntimeError("db blip")     # 信号已 flush、未提交 / flushed, not committed
        return out

    monkeypatch.setattr(live, "evaluate_new_candle", flaky)
    assert _run_all()[0].pushes == [] and _count(Session, StrategySignal) == 0
    _shift(Session, 10)
    assert len(_run_all()[0].pushes) == 1 and _count(Session, StrategySignal) == 1


# ---- 推送 / pushes ----

def test_slow_push_holds_no_connection_and_does_not_block_evaluation(Session, sent, monkeypatch):
    t = _last_closed()
    _seed(Session, _flat(t - 2 * 3600), one_trade_at_a_time=False)
    log = []

    async def main():
        gate = asyncio.Event()

        async def deliver(pushes):
            log.append(("push", Session.kw["bind"].pool.checkedout()))
            await gate.wait()

        monkeypatch.setattr(live, "deliver_pushes", deliver)
        _store(Session, _bar(t - 3600, 110, 100))
        await eval_queue.kick()
        while not log:
            await asyncio.sleep(0.01)
        _store(Session, _bar(t, 100, 110))
        await eval_queue.kick()
        while _count(Session, CandleEval):
            await asyncio.sleep(0.01)
        assert log == [("push", 0)]           # 第二批等第一批 / batches stay in order
        gate.set()
        await _drained()

    asyncio.run(asyncio.wait_for(main(), 60))
    assert len(log) == 2


# ---- 结构 / schema ----

def test_strategy_rows_are_locked_on_postgres(Session, monkeypatch):
    """跨进程并发靠策略行锁守住一次一单、冷却、每日上限；SQLite 不发 FOR UPDATE，只能查编译结果。
    Cross-process guard on Postgres; SQLite drops FOR UPDATE, so check the compiled SQL."""
    db = Session()
    sql = str(live._lock_strategies_query(db, ["a"]).statement.compile(dialect=postgresql.dialect()))
    assert sql.rstrip().endswith("FOR UPDATE")
    db.close()


def test_rev62_adds_table_and_ticket_reply_index(tmp_path, monkeypatch):
    eng = create_engine(f"sqlite:///{(tmp_path / 'old.db').as_posix()}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(eng)
    with eng.begin() as c:
        c.execute(text("DROP TABLE candle_evals"))
        c.execute(text("DROP INDEX idx_ticket_replies_ticket_created"))
    monkeypatch.setattr(db_mod, "engine", eng)
    monkeypatch.setattr(db_mod, "SessionLocal", sessionmaker(bind=eng, autocommit=False, autoflush=False))
    db_mod._write_schema_rev(61)
    for _ in range(2):
        db_mod.init_db()
        assert db_mod._read_schema_rev() == db_mod.CURRENT_SCHEMA_REV >= 62
        assert "candle_evals" in inspect(eng).get_table_names()
        with eng.connect() as c:
            ddl = c.execute(text("SELECT sql FROM sqlite_master WHERE name='idx_ticket_replies_ticket_created'")).scalar()
            plan = " ".join(r[3] for r in c.execute(text(
                "EXPLAIN QUERY PLAN SELECT id FROM ticket_replies WHERE ticket_id='a' ORDER BY created_at DESC")))
        assert "created_at DESC" in ddl
        assert "idx_ticket_replies_ticket_created" in plan and "TEMP B-TREE" not in plan
    eng.dispose()
