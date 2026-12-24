from datetime import datetime, timedelta, timezone

from app.models import (
    User, MT5Account, Order, ClosedTrade, PeriodBaseline,
    Competition, CompetitionParticipant, LeaderboardSnapshot,
)
from app.services.gamification.competitions import (
    comp_gates, comp_period_key, compute_comp_rows, snapshot_competitions,
)
from app.services.gamification.boards import reconcile_deposits
from app.services.settings_store import (
    get_gamification_settings, invalidate_gamification_cache, save_gamification_settings,
)

UTC = timezone.utc
T0 = datetime(2026, 8, 31, 0, 0, tzinfo=UTC)
ENDS = T0 + timedelta(days=7)
IN_WINDOW = T0 + timedelta(days=2)


def _user(db, email):
    u = User(email=email, api_token="tok_" + email); db.add(u); db.commit(); return u


def _acct(db, u, login, balance=2000.0, tm=2):
    db.add(MT5Account(user_id=u.id, login=login, server="s", balance=balance,
                      trade_mode=tm)); db.commit()


def _pos(db, u, login, ticket, profit, closed_at, vol=0.1):
    db.add(Order(user_id=u.id, client_order_id=f"c{login}{ticket}", symbol="X",
                 side="BUY", volume=vol, status="FILLED", mt5_login=login,
                 mt5_ticket=ticket, trade_mode=2,
                 created_at=closed_at - timedelta(hours=2)))
    db.add(ClosedTrade(user_id=u.id, mt5_login=login, symbol="X", side="BUY",
                       close_volume=vol, close_price=1, profit=profit,
                       position_ticket=ticket, deal_ticket=ticket * 10,
                       closed_at=closed_at, verified=True))
    db.commit()


def _mk(db, u, login, n_win, n_loss, win_p=10.0, loss_p=-5.0, start_ticket=1, base_time=IN_WINDOW):
    t = start_ticket
    for _ in range(n_win):
        _pos(db, u, login, t, win_p, base_time); t += 1
    for _ in range(n_loss):
        _pos(db, u, login, t, loss_p, base_time); t += 1
    return t


def _comp(db, metric="return_pct", status="running", starts_at=T0, ends_at=ENDS, name="Comp A"):
    c = Competition(name=name, metric=metric, status=status,
                     starts_at=starts_at, ends_at=ends_at)
    db.add(c); db.commit(); return c


def _baseline(db, comp, u, login, balance=2000.0, taken_at=T0):
    db.add(PeriodBaseline(user_id=u.id, mt5_login=login, period_key=comp_period_key(comp.id),
                          baseline=balance, taken_at=taken_at))
    db.commit()


def _participant(db, comp, u, login, scoring_from=None, disqualified=False):
    db.add(CompetitionParticipant(competition_id=comp.id, user_id=u.id, mt5_login=login,
                                  scoring_from=scoring_from, disqualified=disqualified))
    db.commit()


def test_comp_period_key():
    assert comp_period_key("abc") == "comp:abc"


def test_two_participants_score_and_third_account_excluded(db_session):
    comp = _comp(db_session)
    u1 = _user(db_session, "p1@t.co"); _acct(db_session, u1, "A", balance=2000.0)
    u2 = _user(db_session, "p2@t.co"); _acct(db_session, u2, "B", balance=1000.0)
    _baseline(db_session, comp, u1, "A", balance=2000.0)
    _baseline(db_session, comp, u2, "B", balance=1000.0)
    _participant(db_session, comp, u1, "A")
    _participant(db_session, comp, u2, "B")
    _mk(db_session, u1, "A", 4, 1)                 # 5 笔，净 +35 (4*10 - 5)
    _mk(db_session, u2, "B", 3, 2)                  # 5 笔，净 +20 (3*10-2*5)

    # 第三个账户：既没注册参赛，也不该出现
    u3 = _user(db_session, "p3@t.co"); _acct(db_session, u3, "C", balance=2000.0)
    _mk(db_session, u3, "C", 5, 0)

    rows = compute_comp_rows(db_session, comp)
    by_login = {r["login"]: r for r in rows}
    assert set(by_login) == {"A", "B"}
    assert by_login["A"]["sample"] == 5
    assert abs(by_login["A"]["score"] - 35.0 / 2000.0) < 1e-9
    assert by_login["B"]["sample"] == 5
    assert abs(by_login["B"]["score"] - 20.0 / 1000.0) < 1e-9


def test_participants_other_account_does_not_leak_in(db_session):
    """同一用户名下未登记进这场比赛的其它账户，即使有交易也不该混进来。"""
    comp = _comp(db_session)
    u = _user(db_session, "leak@t.co")
    _acct(db_session, u, "A", balance=2000.0)
    _acct(db_session, u, "B", balance=2000.0)      # 未注册参赛
    _baseline(db_session, comp, u, "A", balance=2000.0)
    _participant(db_session, comp, u, "A")
    _mk(db_session, u, "A", 5, 0, win_p=10.0, start_ticket=1)
    _mk(db_session, u, "B", 5, 0, win_p=10.0, start_ticket=200)   # 应被排除

    rows = compute_comp_rows(db_session, comp)
    assert {r["login"] for r in rows} == {"A"}
    row = rows[0]
    assert row["sample"] == 5
    assert abs(row["score"] - 50.0 / 2000.0) < 1e-9


def test_scoring_from_later_than_start_excludes_earlier_closes(db_session):
    comp = _comp(db_session)
    u = _user(db_session, "sf@t.co"); _acct(db_session, u, "A", balance=2000.0)
    _baseline(db_session, comp, u, "A", balance=2000.0, taken_at=T0)
    scoring_from = T0 + timedelta(days=1)
    _participant(db_session, comp, u, "A", scoring_from=scoring_from)

    _pos(db_session, u, "A", 1, 100.0, T0 + timedelta(hours=5))     # 计分起点前：不计
    for t in range(2, 8):
        _pos(db_session, u, "A", t, 10.0, scoring_from + timedelta(hours=t))  # 6 笔，之后

    rows = compute_comp_rows(db_session, comp)
    row = {r["login"]: r for r in rows}["A"]
    assert row["sample"] == 6
    assert abs(row["score"] - 60.0 / 2000.0) < 1e-9


def test_disqualified_participant_excluded(db_session):
    comp = _comp(db_session)
    u = _user(db_session, "dq@t.co"); _acct(db_session, u, "A", balance=2000.0)
    _baseline(db_session, comp, u, "A", balance=2000.0)
    _participant(db_session, comp, u, "A", disqualified=True)
    _mk(db_session, u, "A", 5, 0)

    rows = compute_comp_rows(db_session, comp)
    assert rows == []


def test_return_board_min_baseline_floor_gate(db_session):
    """denom（baseline+adjust）低于 min_baseline_usd（默认 500）门槛：不入 return_pct 榜，
    即使笔数达标；同赛高于门槛的参赛者正常上榜。"""
    comp = _comp(db_session)
    u_low = _user(db_session, "floor_low@t.co"); _acct(db_session, u_low, "A", balance=100.0)
    _baseline(db_session, comp, u_low, "A", balance=100.0)     # < 500
    _participant(db_session, comp, u_low, "A")
    _mk(db_session, u_low, "A", 5, 0)                          # 5 笔达标，denom 不达标

    u_ok = _user(db_session, "floor_ok@t.co"); _acct(db_session, u_ok, "B", balance=2000.0)
    _baseline(db_session, comp, u_ok, "B", balance=2000.0)     # >= 500
    _participant(db_session, comp, u_ok, "B")
    _mk(db_session, u_ok, "B", 5, 0)

    rows = compute_comp_rows(db_session, comp)
    logins = {r["login"] for r in rows}
    assert "A" not in logins
    assert "B" in logins


def test_return_board_max_baseline_ceiling_gate(db_session):
    """本场设了本金上限：门槛只看报名本金（基线）。刚好等于上限、浮点尾差内的照常上榜；
    报名后的入金不再让人出榜（2026-10-06 方案 3：分母固定为报名本金，出入金改为后台
    标黄人工复核），报名本金本身就超限的才不算。"""
    comp = _comp(db_session)
    comp.min_baseline_usd, comp.max_baseline_usd = 1000.0, 1000.0; db_session.commit()

    u_ok = _user(db_session, "ceil_ok@t.co"); _acct(db_session, u_ok, "A", balance=1000.0)
    _baseline(db_session, comp, u_ok, "A", balance=1000.0)
    _participant(db_session, comp, u_ok, "A")
    _mk(db_session, u_ok, "A", 5, 0)

    u_noise = _user(db_session, "ceil_noise@t.co"); _acct(db_session, u_noise, "B", balance=1000.0)
    _baseline(db_session, comp, u_noise, "B", balance=1000.0000000001)   # 浮点尾差
    _participant(db_session, comp, u_noise, "B")
    _mk(db_session, u_noise, "B", 5, 0)

    u_dep = _user(db_session, "ceil_dep@t.co"); _acct(db_session, u_dep, "C", balance=1000.0)
    _baseline(db_session, comp, u_dep, "C", balance=1000.0)
    b = db_session.query(PeriodBaseline).filter_by(mt5_login="C").one()
    b.adjust = 4000.0; db_session.commit()                                # 报名后入金 4000
    _participant(db_session, comp, u_dep, "C")
    _mk(db_session, u_dep, "C", 5, 0)

    u_big = _user(db_session, "ceil_big@t.co"); _acct(db_session, u_big, "D", balance=5000.0)
    _baseline(db_session, comp, u_big, "D", balance=5000.0)            # 报名本金就超限
    _participant(db_session, comp, u_big, "D")
    _mk(db_session, u_big, "D", 5, 0)

    rows = {r["login"]: r for r in compute_comp_rows(db_session, comp)}
    assert set(rows) == {"A", "B", "C"}
    assert rows["C"]["score"] == rows["A"]["score"]                     # 入金不改分母


def test_comp_gates_carries_max_baseline(db_session):
    comp = _comp(db_session)
    assert comp_gates(comp, get_gamification_settings(db_session))["max_baseline_usd"] is None
    comp.max_baseline_usd = 3000; db_session.commit()
    assert comp_gates(comp, get_gamification_settings(db_session))["max_baseline_usd"] == 3000.0


def test_win_rate_net_losing_excluded_despite_high_win_rate(db_session):
    """win_rate 榜第二道闸：sum(profit) > 0。20 笔、16 胜 4 负但小赢大亏、净亏损——
    胜率高达 80% 也不该上榜。这道闸 2026-09-04 起是可配开关（默认关，与周期榜
    共用同一个 board_gates），所以要显式打开才生效；默认关时该账户照常上榜。"""
    comp = _comp(db_session, metric="win_rate")
    u = _user(db_session, "wrloss@t.co"); _acct(db_session, u, "A", balance=2000.0)
    _baseline(db_session, comp, u, "A", balance=2000.0)
    _participant(db_session, comp, u, "A")
    _mk(db_session, u, "A", 16, 4, win_p=1.0, loss_p=-10.0)    # 16*1 - 4*10 = -24 < 0

    invalidate_gamification_cache()
    assert {r["login"] for r in compute_comp_rows(db_session, comp)} == {"A"}   # 默认关：照常上榜
    save_gamification_settings(db_session, {"winrate_require_profit": True})
    db_session.commit(); invalidate_gamification_cache()
    try:
        assert {r["login"] for r in compute_comp_rows(db_session, comp)} == set()
    finally:
        save_gamification_settings(db_session, {"winrate_require_profit": False})
        db_session.commit(); invalidate_gamification_cache()


def test_snapshot_two_running_comps_both_scored(db_session):
    comp1 = _comp(db_session, name="Comp 1")
    comp2 = _comp(db_session, name="Comp 2")
    u1 = _user(db_session, "multi1@t.co"); _acct(db_session, u1, "A", balance=2000.0)
    _baseline(db_session, comp1, u1, "A", balance=2000.0)
    _participant(db_session, comp1, u1, "A")
    _mk(db_session, u1, "A", 5, 0)

    u2 = _user(db_session, "multi2@t.co"); _acct(db_session, u2, "B", balance=2000.0)
    _baseline(db_session, comp2, u2, "B", balance=2000.0)
    _participant(db_session, comp2, u2, "B")
    _mk(db_session, u2, "B", 5, 0)

    result = snapshot_competitions(db_session, T0 + timedelta(days=1))
    assert result == {"comps": 2, "rows": 2}

    row1 = (db_session.query(LeaderboardSnapshot)
            .filter_by(board="return_pct", period_key=comp_period_key(comp1.id)).first())
    row2 = (db_session.query(LeaderboardSnapshot)
            .filter_by(board="return_pct", period_key=comp_period_key(comp2.id)).first())
    assert row1 is not None and row1.mt5_login == "A"
    assert row2 is not None and row2.mt5_login == "B"


def test_participant_without_baseline_skipped_others_unaffected(db_session):
    comp = _comp(db_session)
    u1 = _user(db_session, "nobl@t.co"); _acct(db_session, u1, "A", balance=2000.0)
    # 没有拍基线，直接注册参赛
    _participant(db_session, comp, u1, "A")
    _mk(db_session, u1, "A", 5, 0)

    u2 = _user(db_session, "haveb@t.co"); _acct(db_session, u2, "B", balance=2000.0)
    _baseline(db_session, comp, u2, "B", balance=2000.0)
    _participant(db_session, comp, u2, "B")
    _mk(db_session, u2, "B", 5, 0)

    rows = compute_comp_rows(db_session, comp)
    assert {r["login"] for r in rows} == {"B"}


def test_win_rate_metric_20_trade_gate(db_session):
    comp = _comp(db_session, metric="win_rate")
    u = _user(db_session, "wr1@t.co"); _acct(db_session, u, "A", balance=2000.0)
    _baseline(db_session, comp, u, "A", balance=2000.0)
    _participant(db_session, comp, u, "A")
    _mk(db_session, u, "A", 12, 7)                 # 19 笔 < 20 → 不入榜
    assert compute_comp_rows(db_session, comp) == []

    u2 = _user(db_session, "wr2@t.co"); _acct(db_session, u2, "B", balance=2000.0)
    _baseline(db_session, comp, u2, "B", balance=2000.0)
    _participant(db_session, comp, u2, "B")
    _mk(db_session, u2, "B", 13, 7)                # 20 笔，净 +95 → 上榜
    rows = compute_comp_rows(db_session, comp)
    row = {r["login"]: r for r in rows}["B"]
    assert abs(row["score"] - 13 / 20) < 1e-9
    assert row["sample"] == 20


def test_snapshot_running_reconciles_and_writes_rows(db_session):
    comp = _comp(db_session, status="running")
    u = _user(db_session, "snap1@t.co"); _acct(db_session, u, "A", balance=2000.0)
    _baseline(db_session, comp, u, "A", balance=2000.0, taken_at=T0)
    _participant(db_session, comp, u, "A")
    _mk(db_session, u, "A", 4, 1)                  # 5 笔，净 +35

    # 期内入金：balance 从 2000 涨到 2235（35 盈利 + 200 入金）
    acct = db_session.query(MT5Account).filter_by(login="A").first()
    acct.balance = 2235.0
    db_session.commit()

    result = snapshot_competitions(db_session, T0 + timedelta(days=1))
    assert result == {"comps": 1, "rows": 1}

    row = (db_session.query(LeaderboardSnapshot)
           .filter_by(board="return_pct", period_key=comp_period_key(comp.id)).first())
    assert row is not None and row.mt5_login == "A" and row.rank == 1
    # 对账照样记下 200 入金（后台标黄用），但比赛分母固定为报名本金 2000（方案 3）
    assert abs(row.score - 35.0 / 2000.0) < 1e-9
    baseline_row = db_session.query(PeriodBaseline).filter_by(
        period_key=comp_period_key(comp.id)).first()
    assert abs(baseline_row.adjust - 200.0) < 1e-6


def test_snapshot_ended_does_not_reconcile(db_session):
    comp = _comp(db_session, status="ended")
    u = _user(db_session, "end1@t.co"); _acct(db_session, u, "A", balance=2000.0)
    _baseline(db_session, comp, u, "A", balance=2000.0, taken_at=T0)
    _participant(db_session, comp, u, "A")
    _mk(db_session, u, "A", 4, 1)                  # 5 笔，净 +35

    acct = db_session.query(MT5Account).filter_by(login="A").first()
    acct.balance = 2235.0                          # 结束后又涨了：不该被当成入金
    db_session.commit()

    result = snapshot_competitions(db_session, ENDS + timedelta(hours=1))
    assert result == {"comps": 1, "rows": 1}

    baseline_row = db_session.query(PeriodBaseline).filter_by(
        period_key=comp_period_key(comp.id)).first()
    assert baseline_row.adjust == 0.0               # 未对账

    row = (db_session.query(LeaderboardSnapshot)
           .filter_by(board="return_pct", period_key=comp_period_key(comp.id)).first())
    assert abs(row.score - 35.0 / 2000.0) < 1e-9     # denom 未被入金污染


def test_snapshot_settled_untouched(db_session):
    comp = _comp(db_session, status="settled")
    key = comp_period_key(comp.id)
    u = _user(db_session, "set1@t.co")
    db_session.add(LeaderboardSnapshot(board="return_pct", period_key=key,
                                       user_id=u.id, mt5_login="A", rank=1,
                                       score=0.5, sample=10))
    db_session.commit()
    before = {x.id for x in db_session.query(LeaderboardSnapshot).filter_by(period_key=key)}
    assert before

    result = snapshot_competitions(db_session, ENDS + timedelta(days=1))
    assert result == {"comps": 0, "rows": 0}

    after = {x.id for x in db_session.query(LeaderboardSnapshot).filter_by(period_key=key)}
    assert before == after


def test_snapshot_draft_and_upcoming_untouched(db_session):
    for status in ("draft", "upcoming"):
        comp = _comp(db_session, status=status, name=f"C-{status}")
        u = _user(db_session, f"{status}@t.co"); _acct(db_session, u, "A", balance=2000.0)
        _baseline(db_session, comp, u, "A", balance=2000.0)
        _participant(db_session, comp, u, "A")
        _mk(db_session, u, "A", 5, 0)
    result = snapshot_competitions(db_session, T0 + timedelta(days=1))
    assert result == {"comps": 0, "rows": 0}
    assert db_session.query(LeaderboardSnapshot).count() == 0


# ── 赛道与本场门槛 / track and per-competition gates ─────────────────

def test_comp_gates_override_global(db_session):
    """本场比赛配了门槛就用自己的，没配回落全局；min_trades 一个值管两种 metric。"""
    from app.services.gamification.competitions import comp_gates
    from app.services.settings_store import get_gamification_settings
    invalidate_gamification_cache()
    gset = get_gamification_settings(db_session)
    comp = _comp(db_session)
    g = comp_gates(comp, gset)
    assert g["min_baseline_usd"] == 500.0 and g["min_trades_return"] == 5   # 跟随全局
    comp.min_baseline_usd, comp.min_trades = 50.0, 2
    db_session.commit()
    g2 = comp_gates(comp, gset)
    assert g2["min_baseline_usd"] == 50.0
    assert g2["min_trades_return"] == 2 and g2["min_trades_winrate"] == 2


def test_comp_own_gate_lets_small_account_in(db_session):
    """全局门槛 500 USD / 5 笔挡下的账户，本场比赛把门槛调低后照常上榜。"""
    invalidate_gamification_cache()
    comp = _comp(db_session)
    u = _user(db_session, "gate@t.co"); _acct(db_session, u, "A", balance=100.0)
    _baseline(db_session, comp, u, "A", balance=100.0)
    _participant(db_session, comp, u, "A")
    _mk(db_session, u, "A", 2, 0)                       # 2 笔，本金 100
    assert compute_comp_rows(db_session, comp) == []    # 全局门槛：本金与笔数都不够
    comp.min_baseline_usd, comp.min_trades = 50.0, 2
    db_session.commit()
    rows = compute_comp_rows(db_session, comp)
    assert {r["login"] for r in rows} == {"A"} and rows[0]["sample"] == 2


def test_track_modes_and_auto_enroll_by_track(db_session):
    """demo 赛道只拉模拟账户，real 赛道只拉实盘——两类账户不混进同一场比赛。"""
    from app.services.gamification.competitions import auto_enroll, track_modes
    assert track_modes("real") == (2,) and set(track_modes("demo")) == {0, 1}
    real_u = _user(db_session, "tr_real@t.co"); _acct(db_session, real_u, "R", tm=2)
    demo_u = _user(db_session, "tr_demo@t.co"); _acct(db_session, demo_u, "D", tm=0)
    unknown = _user(db_session, "tr_null@t.co"); _acct(db_session, unknown, "N", tm=None)

    demo_comp = _comp(db_session, name="Demo Cup")
    demo_comp.enrollment, demo_comp.track = "auto", "demo"
    db_session.commit()
    auto_enroll(db_session, demo_comp, T0)
    got = {p.mt5_login for p in db_session.query(CompetitionParticipant)
           .filter(CompetitionParticipant.competition_id == demo_comp.id)}
    assert got == {"D"}                                  # 未判定类型的 N 两个赛道都不收

    real_comp = _comp(db_session, name="Real Cup")
    real_comp.enrollment, real_comp.track = "auto", "real"
    db_session.commit()
    auto_enroll(db_session, real_comp, T0)
    got2 = {p.mt5_login for p in db_session.query(CompetitionParticipant)
            .filter(CompetitionParticipant.competition_id == real_comp.id)}
    assert got2 == {"R"}


# ── 比赛快循环 / fast competition loop ───────────────────────────────

def test_competition_pass_idle_without_live_comps(db_session, monkeypatch):
    """没有 running/ended 的比赛时，快循环一行不算就返回——空转不该有开销。"""
    from app.services.gamification import loop as loop_mod
    monkeypatch.setattr(loop_mod, "SessionLocal", lambda: db_session)
    monkeypatch.setattr(db_session, "close", lambda: None)
    _comp(db_session, status="draft", name="Draft only")
    assert loop_mod.run_competition_pass() == {"comps": 0, "rows": 0, "idle": True}


def test_competition_pass_refreshes_running_board(db_session, monkeypatch):
    """进行中的比赛：快循环直接把快照刷出来，不必等整点那趟 pass。"""
    from app.services.gamification import loop as loop_mod
    monkeypatch.setattr(loop_mod, "SessionLocal", lambda: db_session)
    monkeypatch.setattr(db_session, "close", lambda: None)
    invalidate_gamification_cache()
    comp = _comp(db_session, status="running")
    u = _user(db_session, "fast@t.co"); _acct(db_session, u, "A", balance=2000.0)
    _baseline(db_session, comp, u, "A", balance=2000.0)
    _participant(db_session, comp, u, "A")
    _mk(db_session, u, "A", 5, 0)

    out = loop_mod.run_competition_pass()
    assert out["comps"] == 1 and out["rows"] == 1 and "idle" not in out
    snap = (db_session.query(LeaderboardSnapshot)
            .filter(LeaderboardSnapshot.period_key == comp_period_key(comp.id)).all())
    assert [(r.rank, r.mt5_login) for r in snap] == [(1, "A")]


def test_competition_pass_survives_failure(db_session, monkeypatch):
    """算行炸了不能把循环带崩：记日志、回滚、返回 error 标记，下一轮照常再来。"""
    from app.services.gamification import loop as loop_mod
    from app.services.gamification import competitions as comp_mod
    monkeypatch.setattr(loop_mod, "SessionLocal", lambda: db_session)
    monkeypatch.setattr(db_session, "close", lambda: None)
    _comp(db_session, status="running")

    def boom(*a, **kw):
        raise RuntimeError("boom")
    monkeypatch.setattr(comp_mod, "snapshot_competitions", boom)
    out = loop_mod.run_competition_pass()
    assert out == {"comps": 0, "rows": 0, "error": True}


# ── 状态自动推进 / automatic status advance ──────────────────────────

def test_advance_moves_upcoming_to_running_and_running_to_ended(db_session):
    """按时钟推进：过了 starts_at 的 upcoming → running，过了 ends_at 的
    running → ended。以前全靠管理员手点，忘一次整场比赛一行快照都不产生。"""
    from app.services.gamification.competitions import advance_competition_statuses
    soon = _comp(db_session, status="upcoming", starts_at=T0, ends_at=ENDS, name="Soon")
    live = _comp(db_session, status="running", starts_at=T0, ends_at=ENDS, name="Live")

    out = advance_competition_statuses(db_session, T0 + timedelta(hours=1))
    db_session.refresh(soon); db_session.refresh(live)
    assert soon.status == "running" and live.status == "running"
    assert out["started"] == 1 and out["ended"] == 0

    out2 = advance_competition_statuses(db_session, ENDS + timedelta(minutes=1))
    db_session.refresh(soon); db_session.refresh(live)
    assert soon.status == "ended" and live.status == "ended"
    assert out2["ended"] == 2


def test_advance_can_cross_two_states_in_one_pass(db_session):
    """循环停过、或比赛本身很短：一趟要能从 upcoming 一路推到 ended，
    不是每趟只走一格（那样短比赛会永远卡在 running）。"""
    from app.services.gamification.competitions import advance_competition_statuses
    comp = _comp(db_session, status="upcoming", starts_at=T0, ends_at=ENDS, name="Short")
    out = advance_competition_statuses(db_session, ENDS + timedelta(days=1))
    db_session.refresh(comp)
    assert comp.status == "ended"
    assert out["started"] == 1 and out["ended"] == 1


def test_advance_never_touches_draft_or_settled(db_session):
    """draft 什么时候发布是运营决定、settled 只能由终审写入——自动推进一律不碰。"""
    from app.services.gamification.competitions import advance_competition_statuses
    draft = _comp(db_session, status="draft", name="Draft")
    settled = _comp(db_session, status="settled", name="Settled")
    advance_competition_statuses(db_session, ENDS + timedelta(days=30))
    db_session.refresh(draft); db_session.refresh(settled)
    assert draft.status == "draft" and settled.status == "settled"


def test_advance_is_a_noop_before_the_clock(db_session):
    from app.services.gamification.competitions import advance_competition_statuses
    comp = _comp(db_session, status="upcoming", starts_at=T0, ends_at=ENDS, name="NotYet")
    out = advance_competition_statuses(db_session, T0 - timedelta(hours=1))
    db_session.refresh(comp)
    assert comp.status == "upcoming" and out == {"started": 0, "ended": 0, "autoEnrolled": 0}


def test_advance_auto_enrolls_when_starting_an_auto_competition(db_session):
    """推成 running 时对 enrollment=auto 的比赛自动入场，与管理端 PATCH 推进
    状态时同一个时机；已经 running 的不重扫全账户表。"""
    from app.services.gamification.competitions import advance_competition_statuses
    comp = _comp(db_session, status="upcoming", starts_at=T0, ends_at=ENDS, name="Auto")
    comp.enrollment = "auto"
    db_session.commit()
    u = _user(db_session, "auto_adv@t.co"); _acct(db_session, u, "A", balance=2000.0)

    out = advance_competition_statuses(db_session, T0 + timedelta(hours=1))
    assert out["autoEnrolled"] == 1
    assert db_session.query(CompetitionParticipant).filter_by(
        competition_id=comp.id).count() == 1

    # 已经 running 了：下一趟不再扫账户表（新开的账户不会被半路拉进来）
    _acct(db_session, u, "B", balance=2000.0)
    out2 = advance_competition_statuses(db_session, T0 + timedelta(hours=2))
    assert out2["autoEnrolled"] == 0
    assert db_session.query(CompetitionParticipant).filter_by(
        competition_id=comp.id).count() == 1


def test_competition_pass_advances_upcoming_before_the_live_check(db_session, monkeypatch):
    """状态推进必须发生在「有没有活比赛」那一判之前：一场刚过 starts_at 还挂在
    upcoming 的比赛在推进前不算活比赛，先判就会被空转的 early return 挡住，
    永远等不到推进。"""
    from app.services.gamification import loop as loop_mod
    monkeypatch.setattr(loop_mod, "SessionLocal", lambda: db_session)
    monkeypatch.setattr(db_session, "close", lambda: None)
    comp = _comp(db_session, status="upcoming", starts_at=T0, ends_at=ENDS)

    out = loop_mod.run_competition_pass()

    db_session.refresh(comp)
    assert comp.status == "ended"          # T0/ENDS 都在过去（真实时钟）
    assert "idle" not in out and out["started"] == 1 and out["ended"] == 1


def test_competition_pass_still_snapshots_when_advance_fails(db_session, monkeypatch):
    """推进炸了不该连带把快照跳过：记日志、回滚、按现有状态照常刷。"""
    from app.services.gamification import loop as loop_mod
    from app.services.gamification import competitions as comp_mod
    monkeypatch.setattr(loop_mod, "SessionLocal", lambda: db_session)
    monkeypatch.setattr(db_session, "close", lambda: None)
    _comp(db_session, status="running")

    def boom(db, now):
        raise RuntimeError("advance boom")
    monkeypatch.setattr(comp_mod, "advance_competition_statuses", boom)

    out = loop_mod.run_competition_pass()
    assert out["comps"] == 1 and "error" not in out


# ── 按需刷新与强制终审 / on-demand refresh and forced settle ─────────

def test_refresh_comp_board_recomputes_and_throttles(db_session):
    """进行中的比赛按需刷新：第一次真算并落盘，节流窗口内第二次直接跳过；
    未开始/已结束的比赛不刷（行不该再动）。"""
    from app.services import shared_state
    from app.services.gamification import competitions as C
    comp = _comp(db_session)                       # status="running"
    u = _user(db_session, "rf@t.co"); _acct(db_session, u, "A")
    _baseline(db_session, comp, u, "A")
    _participant(db_session, comp, u, "A")
    _mk(db_session, u, "A", 5, 0)
    shared_state.reset_for_tests()

    assert C.refresh_comp_board(db_session, comp) is True
    rows = (db_session.query(LeaderboardSnapshot)
            .filter(LeaderboardSnapshot.period_key == comp_period_key(comp.id)).all())
    assert len(rows) == 1 and rows[0].mt5_login == "A"
    assert C.refresh_comp_board(db_session, comp) is False     # 节流窗口内
    assert C.refresh_comp_board(db_session, comp, force=True) is True   # force 跳过节流

    for st in ("upcoming", "ended", "settled"):
        comp.status = st
        db_session.commit()
        shared_state.reset_for_tests()
        assert C.refresh_comp_board(db_session, comp, force=True) is False


def test_refresh_throttle_lives_in_shared_state(db_session):
    """节流状态在 shared_state 里，不是模块内的进程字典——多 worker 下才谈得上
    「同一场比赛一个窗口只算一次」。"""
    from app.services import shared_state
    from app.services.gamification import competitions as C
    comp = _comp(db_session)
    shared_state.reset_for_tests()

    assert not hasattr(C, "_last_refresh")
    assert C.refresh_comp_board(db_session, comp) is True
    assert shared_state.kv_get(C._refresh_throttle_key(comp.id)) is not None
    # 清掉共享状态 = 窗口过期，下一次又能真算
    shared_state.reset_for_tests()
    assert C.refresh_comp_board(db_session, comp) is True


def test_refresh_comp_board_swallows_integrity_error(db_session, monkeypatch):
    """并发下 delete-then-insert 撞唯一约束时回滚并返回 False——这条路径挂在
    用户端 GET /competitions/{id} 上，绝不能把读榜打成 500。且 session 之后仍可用。
    生产是 Postgres：语句失败后整段事务 abort，不 rollback 就连查询都做不了。"""
    from sqlalchemy.exc import IntegrityError
    from app.services import shared_state
    from app.services.gamification import competitions as C
    comp = _comp(db_session)
    shared_state.reset_for_tests()
    rollbacks = []
    real_rollback = db_session.rollback
    monkeypatch.setattr(db_session, "rollback",
                        lambda: (rollbacks.append(1), real_rollback())[1])

    def boom(db, c):
        raise IntegrityError("insert", {}, Exception("duplicate key"))
    monkeypatch.setattr(C.refresh, "_snapshot_one_comp", boom)
    monkeypatch.setattr(C.settle, "_snapshot_one_comp", boom)

    assert C.refresh_comp_board(db_session, comp, force=True) is False
    assert rollbacks, "必须 rollback，否则 Postgres 下 session 已废"
    # session 仍可用
    assert db_session.query(Competition).count() >= 1


def test_settle_has_no_force_bypass(db_session):
    """三道闸不可绕过：非 ended 拒绝、宽限期内拒绝、已终审不可重跑。内测期的
    force=True 后门已移除——函数签名里连这个参数都不再有。"""
    import inspect
    import pytest
    from fastapi import HTTPException
    from app.services.gamification.competitions import settle_competition
    assert "force" not in inspect.signature(settle_competition).parameters
    admin = _user(db_session, "fadmin@t.co")
    comp = _comp(db_session, status="running")
    just_ended = ENDS + timedelta(minutes=5)                   # 远早于 ends+24h

    with pytest.raises(HTTPException):                          # 非 ended 拒绝
        settle_competition(db_session, comp, admin.id, now=just_ended)
    comp.status = "ended"
    db_session.commit()
    with pytest.raises(HTTPException):                          # 宽限期未到拒绝
        settle_competition(db_session, comp, admin.id, now=just_ended)
    out = settle_competition(db_session, comp, admin.id, now=ENDS + timedelta(hours=25))
    assert out["ranked"] == 0 and comp.status == "settled"
    with pytest.raises(HTTPException):                          # 已终审不可重跑
        settle_competition(db_session, comp, admin.id, now=ENDS + timedelta(hours=26))


def test_demo_track_scores_demo_account_fills(db_session):
    """模拟赛必须算模拟账户的成交单：加赛道那版只改了报名资格，计分函数仍写死
    只认实盘（_resolved_in_period 的 modes 默认 (REAL,)），模拟赛永远算不出行。
    这条钉住修复——同一批数据，demo 赛出行、real 赛不出行。"""
    comp = _comp(db_session, name="Demo Cup")
    comp.track = "demo"
    db_session.commit()
    u = _user(db_session, "demo_tr@t.co")
    _acct(db_session, u, "D", balance=2000.0, tm=0)          # 模拟账户
    _baseline(db_session, comp, u, "D")
    _participant(db_session, comp, u, "D")
    # 成交单的 trade_mode 快照跟着账户走 = 0（模拟）
    for i in range(5):
        t = 500 + i
        db_session.add(Order(user_id=u.id, client_order_id=f"cD{t}", symbol="X", side="BUY",
                             volume=0.1, status="FILLED", mt5_login="D", mt5_ticket=t,
                             trade_mode=0, created_at=IN_WINDOW - timedelta(hours=2)))
        db_session.add(ClosedTrade(user_id=u.id, mt5_login="D", symbol="X", side="BUY",
                                   close_volume=0.1, close_price=1, profit=10.0,
                                   position_ticket=t, deal_ticket=t * 10,
                                   closed_at=IN_WINDOW, verified=True))
    db_session.commit()

    rows = compute_comp_rows(db_session, comp)
    assert {r["login"] for r in rows} == {"D"} and rows[0]["sample"] == 5

    comp.track = "real"                                       # 同一批数据换成实盘赛
    db_session.commit()
    assert compute_comp_rows(db_session, comp) == []          # 模拟单不该进实盘赛


# ---- 结束时还开着的平台单（方案 3 补丁 1）/ positions still open at the end ----

def _open_order(db, u, login, ticket, created_at, vol=0.1, action="ORDER", status="FILLED"):
    db.add(Order(user_id=u.id, client_order_id=f"o{login}{ticket}", symbol="X", side="BUY",
                 volume=vol, status=status, action=action, mt5_login=login, mt5_ticket=ticket,
                 trade_mode=2, created_at=created_at))
    db.commit()


def _leg(db, u, login, ticket, profit, closed_at, vol=0.1, deal=None):
    db.add(ClosedTrade(user_id=u.id, mt5_login=login, symbol="X", side="BUY",
                       close_volume=vol, close_price=1, profit=profit, position_ticket=ticket,
                       deal_ticket=deal or ticket * 10, closed_at=closed_at, verified=True))
    db.commit()


def test_open_positions_at_end_scored_from_end_snapshot(db_session):
    """结束快照里还开着的平台单按当时浮动盈亏计入；部分平仓的 = 已平部分 + 浮盈；
    结束后、拍照前才平掉的按平仓盈亏算；没触发的挂单不算。没有快照时照旧只算已平仓。"""
    import json
    comp = _comp(db_session, status="ended")
    comp.min_trades = 1; db_session.commit()
    u = _user(db_session, "end1@t.co"); _acct(db_session, u, "A", balance=2000.0)
    _baseline(db_session, comp, u, "A", balance=2000.0)
    _participant(db_session, comp, u, "A")
    _mk(db_session, u, "A", 4, 0)                                   # 已平 4 笔 × +10
    opened = ENDS - timedelta(hours=3)
    _open_order(db_session, u, "A", 100, opened)                    # 结束时浮盈 +30
    _open_order(db_session, u, "A", 101, opened, vol=0.2)           # 结束前平一半 +5，余下浮亏 -20
    _leg(db_session, u, "A", 101, 5.0, ENDS - timedelta(hours=1))
    _open_order(db_session, u, "A", 102, opened, action="PENDING", status="PLACED")  # 没触发
    _open_order(db_session, u, "A", 103, opened)                    # 结束后 30 秒平掉 -7
    _leg(db_session, u, "A", 103, -7.0, ENDS + timedelta(seconds=30))

    before = {r["login"]: r for r in compute_comp_rows(db_session, comp)}
    assert before["A"]["sample"] == 4 and abs(before["A"]["score"] - 40 / 2000) < 1e-12

    p = db_session.query(CompetitionParticipant).filter_by(mt5_login="A").one()
    p.end_positions = json.dumps({"at": (ENDS + timedelta(seconds=60)).isoformat(),
                                  "pnl": {"100": 30.0, "101": -20.0}})
    db_session.commit()
    after = {r["login"]: r for r in compute_comp_rows(db_session, comp)}
    assert after["A"]["sample"] == 7
    assert abs(after["A"]["score"] - (40 + 30 + 5 - 20 - 7) / 2000) < 1e-12


def test_capture_end_positions_reads_gateway_and_skips_unbound(db_session, monkeypatch):
    """比赛进入 ended：gateway 账户向网关读持仓拍快照；读失败的不落库（下一轮重试）；
    账户已解绑的记空快照；进行中比赛的条目不碰。"""
    import asyncio
    import json
    from types import SimpleNamespace
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool
    import app.core.database as dbmod
    from app.core.database import Base
    from app.services import gateway_client
    from app.services.gamification.competitions import capture_end_positions

    engine = create_engine("sqlite://", connect_args={"check_same_thread": False},
                           poolclass=StaticPool)
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    monkeypatch.setattr(dbmod, "SessionLocal", Session)
    db = Session()
    ended = _comp(db, status="ended", name="ended")
    running = _comp(db, status="running", name="running")
    users = {}
    for login, comp in (("9001", ended), ("9002", ended), ("9003", ended), ("9004", running)):
        u = _user(db, f"cap{login}@t.co"); users[login] = u
        db.add(MT5Account(user_id=u.id, login=login, server="s", balance=1000.0, trade_mode=2,
                          source="gateway"))
        db.commit()
        _participant(db, comp, u, login)
    db.query(MT5Account).filter_by(login="9003").one().revoked_at = ENDS
    db.commit()

    async def positions(login, timeout=None):
        if str(login) == "9002":
            return [], "read_busy"
        return [SimpleNamespace(ticket=555, profit=12.5)], ""

    monkeypatch.setattr(gateway_client, "get_positions", positions)
    n = asyncio.run(capture_end_positions(now=ENDS + timedelta(minutes=1)))
    db.expire_all()
    snaps = {p.mt5_login: p.end_positions for p in db.query(CompetitionParticipant)}
    assert n == 2
    assert json.loads(snaps["9001"])["pnl"] == {"555": 12.5}
    assert snaps["9002"] is None                                       # 读失败，下一轮再来
    assert json.loads(snaps["9003"])["pnl"] == {}                      # 已解绑：空快照
    assert snaps["9004"] is None                                       # 比赛还在进行
    db.close()
    engine.dispose()


def _pos_opened(db, u, login, ticket, profit, opened_at, closed_at, vol=0.1):
    """同 _pos，但显式给下单时刻 / like _pos with an explicit order time."""
    db.add(Order(user_id=u.id, client_order_id=f"c{login}{ticket}", symbol="X",
                 side="BUY", volume=vol, status="FILLED", mt5_login=login,
                 mt5_ticket=ticket, trade_mode=2, created_at=opened_at))
    db.add(ClosedTrade(user_id=u.id, mt5_login=login, symbol="X", side="BUY",
                       close_volume=vol, close_price=1, profit=profit,
                       position_ticket=ticket, deal_ticket=ticket * 10,
                       closed_at=closed_at, verified=True))
    db.commit()


def test_position_opened_before_start_is_not_scored_even_if_closed_inside(db_session):
    """赛前开好、赛中平掉的单不计入（不论盈亏）：堵「赛前攒浮盈、报名后再平」。
    A position opened before the start and closed inside the window is not scored."""
    comp = _comp(db_session)
    u = _user(db_session, "pre@t.co"); _acct(db_session, u, "A", balance=2000.0)
    _baseline(db_session, comp, u, "A", balance=2000.0, taken_at=T0)
    _participant(db_session, comp, u, "A")

    _pos_opened(db_session, u, "A", 1, 500.0, T0 - timedelta(hours=3), IN_WINDOW)  # 赛前开 / opened before
    _pos_opened(db_session, u, "A", 2, -80.0, T0 - timedelta(hours=1), IN_WINDOW)  # 赛前开的亏损单也不算
    for t in range(3, 9):
        _pos(db_session, u, "A", t, 10.0, IN_WINDOW)                               # 6 笔赛中开 / 6 inside

    row = {r["login"]: r for r in compute_comp_rows(db_session, comp)}["A"]
    assert row["sample"] == 6
    assert abs(row["score"] - 60.0 / 2000.0) < 1e-9


def test_late_signup_excludes_positions_opened_before_signing_up(db_session):
    """开赛后才报名：报名前（虽已开赛）下的单不计入，计分起点是报名时刻。
    Signing up mid-competition: orders placed before signing up don't count."""
    comp = _comp(db_session)
    u = _user(db_session, "late@t.co"); _acct(db_session, u, "A", balance=2000.0)
    signup = T0 + timedelta(days=1)
    _baseline(db_session, comp, u, "A", balance=2000.0, taken_at=signup)
    _participant(db_session, comp, u, "A", scoring_from=signup)

    _pos_opened(db_session, u, "A", 1, 300.0, signup - timedelta(hours=2), IN_WINDOW)
    for t in range(2, 8):
        _pos(db_session, u, "A", t, 10.0, IN_WINDOW)

    row = {r["login"]: r for r in compute_comp_rows(db_session, comp)}["A"]
    assert row["sample"] == 6
    assert abs(row["score"] - 60.0 / 2000.0) < 1e-9
