"""执行前占位 + 缺 clientOrderId 的指令（审计 2026-12-01 网关/桥接第 2、3 条）。

  1. 缺 clientOrderId 的指令不执行、不进缓存（以前记成键 "None"，之后缺编号的指令都回放它）；
  2. order_send 发出后、结果记下前进程死掉：重启后重发同一条只回报 FAILED，绝不再下一次；
  3. 因停止而没开始的指令撤掉占位，留给后端重发时正常执行；
  4. 占位标记不会发给后端。

Pre-execution placeholder and id-less commands (audit 2026-12-01, items 2 and 3).
"""
import bridge_app

from test_redelivery_reconfirm import (  # noqa: F401  (fixtures)
    LOGIN, TERMINAL, FakeHttp, _command, engine,
)


class _Crash(Exception):
    pass


def test_command_without_coid_is_skipped(monkeypatch, engine):
    calls = []
    monkeypatch.setattr(bridge_app, "poll_terminal", lambda *a, **k: calls.append(k) or {"results": []})
    http = FakeHttp()
    for missing in (None, "", "   "):
        cmd = _command()
        cmd["clientOrderId"] = missing
        engine._execute_commands([cmd], http)
    cmd = _command()
    del cmd["clientOrderId"]
    engine._execute_commands([cmd], http)

    assert calls == []
    assert http.posts == []
    assert "None" not in engine._executed and "" not in engine._executed


def test_crash_after_send_is_not_re_executed_on_redelivery(monkeypatch, engine):
    sent = []

    def crashing_poll(path, orders=None, **kw):
        if orders:
            sent.extend(o["clientOrderId"] for o in orders)
            # order_send 已经发出，结果还没回来进程就没了
            # order_send went out, then the process died before the result came back
            raise _Crash()
        return {"results": []}

    monkeypatch.setattr(bridge_app, "poll_terminal", crashing_poll)
    try:
        engine._execute_commands([_command("coid-x")], FakeHttp())
    except _Crash:
        pass
    assert sent == ["coid-x"]

    # 「重启」：从磁盘重新加载缓存 / "restart": reload the cache from disk
    reloaded, _ = bridge_app._load_executed_cache() if hasattr(bridge_app, "_load_executed_cache") \
        else (engine._executed, None)
    assert reloaded["coid-x"]["status"] == "FAILED"

    http = FakeHttp()
    engine._execute_commands([_command("coid-x")], http)
    assert sent == ["coid-x"], "重发绝不允许再执行 / must not execute again"
    assert len(http.posts) == 1
    payload = http.posts[0][1]
    assert payload["status"] == "FAILED" and payload["success"] is False
    assert bridge_app.INFLIGHT_KEY not in payload


def test_unstarted_commands_release_their_placeholder(monkeypatch, engine):
    # 第一条执行了，第二条因停止没开始 / first ran, second never started
    def poll(path, orders=None, **kw):
        return {"results": [{"clientOrderId": orders[0]["clientOrderId"], "success": True,
                             "status": "FILLED", "login": LOGIN}], "error": None}

    monkeypatch.setattr(bridge_app, "poll_terminal", poll)
    engine._execute_commands([_command("a"), _command("b")], FakeHttp())

    assert engine._executed["a"]["status"] == "FILLED"
    assert "b" not in engine._executed
    # 盘上也没有，不会被下次合并写回来 / gone from disk too
    assert "b" not in bridge_app._load_executed_cache()[0]


def test_command_that_raised_keeps_placeholder(monkeypatch, engine):
    # 第一条成功，第二条执行中抛异常（可能已发出），第三条没开始
    def poll(path, orders=None, **kw):
        return {"results": [{"clientOrderId": "a", "success": True, "status": "FILLED"}],
                "error": "boom"}

    monkeypatch.setattr(bridge_app, "poll_terminal", poll)
    engine._execute_commands([_command("a"), _command("b"), _command("c")], FakeHttp())

    assert engine._executed["a"]["status"] == "FILLED"
    assert engine._executed["b"]["status"] == "FAILED"
    assert engine._executed["b"].get(bridge_app.INFLIGHT_KEY)
    assert "c" not in engine._executed
