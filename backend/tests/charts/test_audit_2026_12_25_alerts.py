"""审计 2026-12-25：一条坏警报不影响别人；清空记录不重置每日邮件上限。
Audit 2026-12-25: one bad alert doesn't silence others; clearing the log doesn't reset the daily mail cap."""
import json
from datetime import datetime, timezone

from app.models import ChartAlertLog
from app.services.chart_alerts import engine as E
from tests.charts.test_chart_alerts import _add, _body, _ticks, client, env  # noqa: F401

NOW = datetime(2026, 11, 24, 10, 0, 5, tzinfo=timezone.utc).timestamp()   # 周二 / a Tuesday


def test_out_of_range_drawing_time_is_refused(client, env):  # noqa: F811
    r = client.post("/api/chart/alerts", json=_body(
        kind="drawing", cond="gt", trigger="once", message="x", drawingId="d1",
        spec={"lines": [{"t1": 0, "t2": 1e20, "p1": 1, "p2": 1}]}))
    assert r.status_code in (400, 422)


def test_a_bad_stored_alert_does_not_silence_the_rest(client, env, monkeypatch):  # noqa: F811
    monkeypatch.setattr(E.time, "time", lambda: NOW)
    # 直接写库，模拟校验之前就存在的坏数据 / written directly: a row that predates the validation
    _add(env, kind="drawing", cond="gt", trigger="once", drawing_id="d-evil",
         spec=json.dumps({"lines": [{"t1": 0, "t2": 1e20, "p1": 1, "p2": 1}]}))
    _add(env, spec=json.dumps({"level": 2710, "ref": 2700}))
    E.reset_for_tests()
    _ticks(2715, 2716)
    assert env["Session"]().query(ChartAlertLog).count() == 1


def test_clearing_the_log_keeps_the_daily_mail_cap(client, env, monkeypatch):  # noqa: F811
    clock = {"t": NOW}
    monkeypatch.setattr(E.time, "time", lambda: clock["t"])
    _add(env, cond="gt", trigger="bar", interval="1", notify_email=True, spec=json.dumps({"level": 1}))

    def run(minutes):
        for _ in range(minutes):
            clock["t"] += 60
            _ticks(2700)

    run(30)
    assert len(env["mail"]) == E.EMAIL_DAILY_CAP
    client.who["id"] = env["a"].id
    assert client.delete("/api/chart/alerts/log").status_code == 200
    run(30)
    assert len(env["mail"]) == E.EMAIL_DAILY_CAP
