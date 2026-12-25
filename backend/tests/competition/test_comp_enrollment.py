from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException

from app.models import (
    User, MT5Account, Competition, CompetitionParticipant, PeriodBaseline,
)
from app.services.gamification.competitions import (
    MAX_ENTRIES_DEMO, MAX_ENTRIES_REAL, comp_period_key, register_participant, auto_enroll,
    max_entries_per_user,
)
from app.services.gamification.boards import _aware


@pytest.fixture(autouse=True)
def _fake_live_funds(monkeypatch):
    """报名会经网关实时核资（2026-10-08 §1.12）；本文件不测网关，桩成库里的余额 / 净值。
    Registration reads live funds from the gateway; stub it with the stored values."""
    import app.services.gamification.competitions as comp_mod
    monkeypatch.setattr(comp_mod.entry, "read_live_funds", lambda acct: (
        float(acct.balance), float(acct.equity if acct.equity is not None else acct.balance)))

UTC = timezone.utc
T0 = datetime(2026, 8, 31, 0, 0, tzinfo=UTC)
ENDS = T0 + timedelta(days=7)
REG_OPENS = T0 - timedelta(days=3)
REG_CLOSES = T0 - timedelta(hours=1)
IN_WINDOW = REG_OPENS + timedelta(days=1)


def _user(db, email, opt_out=False):
    u = User(email=email, api_token="tok_" + email, leaderboard_opt_out=opt_out)
    db.add(u); db.commit(); return u


def _acct(db, u, login, balance=2000.0, tm=2, server="s"):
    # 报名只收直连账户（2026-10-08 §1.11）/ registration accepts gateway accounts only
    a = MT5Account(user_id=u.id, login=login, server=server, balance=balance, trade_mode=tm,
                   source="gateway")
    db.add(a); db.commit(); return a


def _comp(db, enrollment="signup", status="upcoming", starts_at=T0, ends_at=ENDS,
          reg_opens_at=REG_OPENS, reg_closes_at=REG_CLOSES, metric="return_pct",
          name="Comp A", track="real"):
    c = Competition(name=name, metric=metric, enrollment=enrollment, status=status,
                     starts_at=starts_at, ends_at=ends_at, track=track,
                     reg_opens_at=reg_opens_at, reg_closes_at=reg_closes_at)
    db.add(c); db.commit(); return c


# ---- register_participant ----------------------------------------------

def test_register_rejects_auto_enroll_competition(db_session):
    comp = _comp(db_session, enrollment="auto")
    u = _user(db_session, "auto1@t.co"); _acct(db_session, u, "A")
    with pytest.raises(HTTPException) as exc:
        register_participant(db_session, comp, u, "A", IN_WINDOW)
    assert exc.value.status_code == 400
    assert "自动参赛" in exc.value.detail


def test_register_rejects_ended_competition(db_session):
    """status 已推进到 ended（或更后）的比赛不可再报名，哪怕报名窗口本身还没
    关——比赛已经打完了，不该有新参赛者半路插进来。"""
    comp = _comp(db_session, status="ended")
    u = _user(db_session, "ended1@t.co"); _acct(db_session, u, "A")
    with pytest.raises(HTTPException) as exc:
        register_participant(db_session, comp, u, "A", IN_WINDOW)
    assert exc.value.status_code == 400
    assert "已结束" in exc.value.detail


def test_register_rejects_outside_window(db_session):
    comp = _comp(db_session)
    u = _user(db_session, "win1@t.co"); _acct(db_session, u, "A")
    # 报名窗口已过（reg_closes_at 早于开赛）
    with pytest.raises(HTTPException) as exc:
        register_participant(db_session, comp, u, "A", REG_CLOSES + timedelta(minutes=1))
    assert exc.value.status_code == 400
    assert "报名窗口" in exc.value.detail

    with pytest.raises(HTTPException):
        register_participant(db_session, comp, u, "A", REG_OPENS - timedelta(minutes=1))


def test_register_window_boundary_open_inclusive_close_exclusive(db_session):
    """`reg_opens_at <= now < reg_closes_at`：左闭右开。"""
    comp = _comp(db_session)
    u = _user(db_session, "win3@t.co"); _acct(db_session, u, "A", balance=1000.0)
    # now == reg_opens_at → 通过（不抛异常）
    p = register_participant(db_session, comp, u, "A", REG_OPENS)
    assert p is not None

    u2 = _user(db_session, "win4@t.co"); _acct(db_session, u2, "B", balance=1000.0)
    # now == reg_closes_at → 拒绝（右开，不含端点）
    with pytest.raises(HTTPException) as exc:
        register_participant(db_session, comp, u2, "B", REG_CLOSES)
    assert exc.value.status_code == 400
    assert "报名窗口" in exc.value.detail


def test_register_rejects_missing_window_bounds(db_session):
    """报名窗口字段任一边缺失（None）：一律视为窗口未开放——不是「一直开放」。"""
    comp = _comp(db_session, reg_opens_at=None, reg_closes_at=None)
    u = _user(db_session, "win2@t.co"); _acct(db_session, u, "A")
    with pytest.raises(HTTPException) as exc:
        register_participant(db_session, comp, u, "A", IN_WINDOW)
    assert exc.value.status_code == 400
    assert "报名窗口" in exc.value.detail

    comp2 = _comp(db_session, reg_opens_at=REG_OPENS, reg_closes_at=None, name="Comp B")
    with pytest.raises(HTTPException):
        register_participant(db_session, comp2, u, "A", IN_WINDOW)


def test_register_rejects_demo_account(db_session):
    comp = _comp(db_session)
    u = _user(db_session, "demo1@t.co"); _acct(db_session, u, "A", tm=0)
    with pytest.raises(HTTPException) as exc:
        register_participant(db_session, comp, u, "A", IN_WINDOW)
    assert exc.value.status_code == 400
    assert "实盘账户" in exc.value.detail


def test_register_rejects_other_users_account(db_session):
    comp = _comp(db_session)
    owner = _user(db_session, "owner1@t.co"); _acct(db_session, owner, "A")
    intruder = _user(db_session, "intruder1@t.co")
    with pytest.raises(HTTPException) as exc:
        register_participant(db_session, comp, intruder, "A", IN_WINDOW)
    assert exc.value.status_code == 400
    assert "实盘账户" in exc.value.detail


def test_register_rejects_unsynced_balance(db_session):
    comp = _comp(db_session)
    u = _user(db_session, "nobal1@t.co"); _acct(db_session, u, "A", balance=None)
    with pytest.raises(HTTPException) as exc:
        register_participant(db_session, comp, u, "A", IN_WINDOW)
    assert exc.value.status_code == 400
    assert "余额未同步" in exc.value.detail


def test_register_rejects_balance_below_competition_minimum(db_session):
    """最低参赛金额在报名时就挡，不再放进来再在计分时静默滤掉。"""
    comp = _comp(db_session)
    comp.min_baseline_usd = 1000.0; db_session.commit()
    u = _user(db_session, "minbal1@t.co"); _acct(db_session, u, "A", balance=999.0)
    with pytest.raises(HTTPException) as exc:
        register_participant(db_session, comp, u, "A", IN_WINDOW)
    assert exc.value.status_code == 400
    assert "最低参赛金额" in exc.value.detail
    assert db_session.query(CompetitionParticipant).count() == 0

    u2 = _user(db_session, "minbal2@t.co"); _acct(db_session, u2, "B", balance=1000.0)
    assert register_participant(db_session, comp, u2, "B", IN_WINDOW).mt5_login == "B"


def test_register_rejects_balance_above_competition_maximum(db_session):
    """只设上限：高于上限挡在报名，等于上限放行。"""
    comp = _comp(db_session)
    comp.min_baseline_usd = None
    comp.max_baseline_usd = 5000.0; db_session.commit()
    u = _user(db_session, "maxbal1@t.co"); _acct(db_session, u, "A", balance=5000.01)
    with pytest.raises(HTTPException) as exc:
        register_participant(db_session, comp, u, "A", IN_WINDOW)
    assert exc.value.status_code == 400
    assert "最高参赛金额" in exc.value.detail
    assert db_session.query(CompetitionParticipant).count() == 0

    u2 = _user(db_session, "maxbal2@t.co"); _acct(db_session, u2, "B", balance=5000.0)
    assert register_participant(db_session, comp, u2, "B", IN_WINDOW).mt5_login == "B"


def test_register_exact_amount_when_min_equals_max(db_session):
    """上下限相等 = 只收这一个金额；提示换成「正好 X USD」，不是上下限两句。"""
    comp = _comp(db_session)
    comp.min_baseline_usd = 1000.0
    comp.max_baseline_usd = 1000.0; db_session.commit()
    for i, bal in enumerate((999.0, 1000.5)):
        u = _user(db_session, f"exact{i}@t.co"); _acct(db_session, u, "X", balance=bal)
        with pytest.raises(HTTPException) as exc:
            register_participant(db_session, comp, u, "X", IN_WINDOW)
        assert "正好 1000 USD" in exc.value.detail

    u = _user(db_session, "exact-ok@t.co"); _acct(db_session, u, "OK", balance=1000.0)
    assert register_participant(db_session, comp, u, "OK", IN_WINDOW).mt5_login == "OK"


def test_register_success_writes_participant_and_baseline_scoring_from_start(db_session):
    """开赛前报名：scoring_from = comp.starts_at（max(starts_at, now) = starts_at）。"""
    comp = _comp(db_session)
    u = _user(db_session, "reg1@t.co"); _acct(db_session, u, "A", balance=1500.0)
    p = register_participant(db_session, comp, u, "A", IN_WINDOW)

    assert isinstance(p, CompetitionParticipant)
    assert p.competition_id == comp.id and p.mt5_login == "A" and p.user_id == u.id
    assert _aware(p.scoring_from) == _aware(comp.starts_at)

    baseline = db_session.query(PeriodBaseline).filter_by(
        period_key=comp_period_key(comp.id), user_id=u.id, mt5_login="A").first()
    assert baseline is not None
    assert baseline.baseline == 1500.0
    assert _aware(baseline.taken_at) == IN_WINDOW


def test_register_after_start_scoring_from_is_now(db_session):
    """报名窗口延伸到开赛之后：开赛后报名 → scoring_from = now（晚于 starts_at）。"""
    late_close = ENDS
    comp = _comp(db_session, status="running", reg_opens_at=REG_OPENS, reg_closes_at=late_close)
    u = _user(db_session, "reg2@t.co"); _acct(db_session, u, "A", balance=1500.0)
    after_start = _aware(comp.starts_at) + timedelta(hours=3)

    p = register_participant(db_session, comp, u, "A", after_start)
    assert _aware(p.scoring_from) == after_start


def test_register_duplicate_is_idempotent_returns_existing(db_session):
    comp = _comp(db_session)
    u = _user(db_session, "dup1@t.co"); _acct(db_session, u, "A", balance=1500.0)

    p1 = register_participant(db_session, comp, u, "A", IN_WINDOW)
    p2 = register_participant(db_session, comp, u, "A", IN_WINDOW + timedelta(hours=1))

    assert p1.id == p2.id
    assert db_session.query(CompetitionParticipant).filter_by(
        competition_id=comp.id, mt5_login="A").count() == 1
    baseline = db_session.query(PeriodBaseline).filter_by(
        period_key=comp_period_key(comp.id), user_id=u.id, mt5_login="A").first()
    # 重复报名不重拍基线：taken_at 钉在第一次报名的时间，不是第二次调用的时间
    assert _aware(baseline.taken_at) == IN_WINDOW


def test_register_recovers_from_orphaned_baseline(db_session):
    """孤儿基线（period_baselines 有行、competition_participants 无对应行——成因不
    追究，防御性场景）：报名应成功补写参赛行，复用既有基线，不重拍 taken_at。"""
    comp = _comp(db_session)
    u = _user(db_session, "orphan1@t.co"); _acct(db_session, u, "A", balance=1500.0)
    orphan_taken_at = IN_WINDOW - timedelta(hours=5)
    db_session.add(PeriodBaseline(user_id=u.id, mt5_login="A",
                                  period_key=comp_period_key(comp.id),
                                  baseline=999.0, taken_at=orphan_taken_at))
    db_session.commit()
    assert db_session.query(CompetitionParticipant).filter_by(
        competition_id=comp.id, mt5_login="A").count() == 0

    p = register_participant(db_session, comp, u, "A", IN_WINDOW)

    assert p is not None and p.mt5_login == "A" and p.user_id == u.id
    assert db_session.query(CompetitionParticipant).filter_by(
        competition_id=comp.id, mt5_login="A").count() == 1
    baselines = db_session.query(PeriodBaseline).filter_by(
        period_key=comp_period_key(comp.id), user_id=u.id, mt5_login="A").all()
    assert len(baselines) == 1
    assert baselines[0].baseline == 999.0                       # 原基线值未被覆盖
    assert _aware(baselines[0].taken_at) == orphan_taken_at     # 未重拍


# ---- 每人每场条目上限 / per-user entry cap --------------------------------

def test_track_entry_caps(db_session):
    """demo 赛道 1 个、real 赛道 3 个；未知赛道按 real 兜底。"""
    assert max_entries_per_user("demo") == MAX_ENTRIES_DEMO == 1
    assert max_entries_per_user("real") == MAX_ENTRIES_REAL == 3
    assert max_entries_per_user(None) == MAX_ENTRIES_REAL


def test_demo_track_allows_only_one_entry_per_user(db_session):
    """demo 赛道每人只能报一个账户——模拟账户零成本可批量开，多条目 =
    反向对冲必有一个夺冠。"""
    comp = _comp(db_session, track="demo")
    u = _user(db_session, "dcap@t.co")
    _acct(db_session, u, "D1", balance=1000.0, tm=0)
    _acct(db_session, u, "D2", balance=1000.0, tm=0)

    p = register_participant(db_session, comp, u, "D1", IN_WINDOW)
    assert p.mt5_login == "D1"

    with pytest.raises(HTTPException) as exc:
        register_participant(db_session, comp, u, "D2", IN_WINDOW)
    assert exc.value.status_code == 400
    assert "最多报名 1 个账户" in exc.value.detail
    assert db_session.query(CompetitionParticipant).filter_by(
        competition_id=comp.id, user_id=u.id).count() == 1


def test_real_track_caps_at_three_entries(db_session):
    comp = _comp(db_session, track="real")
    u = _user(db_session, "rcap@t.co")
    for lg in ("R1", "R2", "R3", "R4"):
        _acct(db_session, u, lg, balance=1000.0)

    for lg in ("R1", "R2", "R3"):
        assert register_participant(db_session, comp, u, lg, IN_WINDOW).mt5_login == lg

    with pytest.raises(HTTPException) as exc:
        register_participant(db_session, comp, u, "R4", IN_WINDOW)
    assert exc.value.status_code == 400
    assert "最多报名 3 个账户" in exc.value.detail


def test_entry_cap_does_not_break_idempotent_reregistration(db_session):
    """上限只数「别的 login」：报满之后重复报同一个账户仍走幂等路径，不被误伤。"""
    comp = _comp(db_session, track="demo")
    u = _user(db_session, "dcap2@t.co"); _acct(db_session, u, "D1", balance=1000.0, tm=0)

    p1 = register_participant(db_session, comp, u, "D1", IN_WINDOW)
    p2 = register_participant(db_session, comp, u, "D1", IN_WINDOW + timedelta(hours=1))
    assert p1.id == p2.id


def test_entry_cap_is_per_user_not_per_competition(db_session):
    """上限是「每人」不是「每场」：别的用户照常能报满自己的名额。"""
    comp = _comp(db_session, track="demo")
    a = _user(db_session, "dcapa@t.co"); _acct(db_session, a, "DA", balance=1000.0, tm=0)
    b = _user(db_session, "dcapb@t.co"); _acct(db_session, b, "DB", balance=1000.0, tm=0)

    register_participant(db_session, comp, a, "DA", IN_WINDOW)
    register_participant(db_session, comp, b, "DB", IN_WINDOW)
    assert db_session.query(CompetitionParticipant).filter_by(
        competition_id=comp.id).count() == 2


def test_disqualified_entry_still_occupies_a_slot(db_session):
    """取消资格不退还名额，否则「报满→故意违规→腾位再报」能绕过上限。"""
    comp = _comp(db_session, track="demo")
    u = _user(db_session, "dcap3@t.co")
    _acct(db_session, u, "D1", balance=1000.0, tm=0)
    _acct(db_session, u, "D2", balance=1000.0, tm=0)

    p = register_participant(db_session, comp, u, "D1", IN_WINDOW)
    p.disqualified = True
    db_session.commit()

    with pytest.raises(HTTPException) as exc:
        register_participant(db_session, comp, u, "D2", IN_WINDOW)
    assert exc.value.status_code == 400


# ---- auto_enroll ----------------------------------------------------------

def test_auto_enroll_rejects_signup_competition(db_session):
    """防误用：signup 比赛不该被批量拉入参赛——静默返回 0，不写任何行。"""
    comp = _comp(db_session, enrollment="signup", status="running")
    u = _user(db_session, "guard1@t.co"); _acct(db_session, u, "A", balance=1000.0)

    count = auto_enroll(db_session, comp, T0)

    assert count == 0
    assert db_session.query(CompetitionParticipant).filter_by(
        competition_id=comp.id).count() == 0


def test_auto_enroll_enrolls_all_eligible_real_accounts(db_session):
    comp = _comp(db_session, enrollment="auto", status="running")
    u1 = _user(db_session, "ae1@t.co"); _acct(db_session, u1, "A", balance=2000.0)
    u2 = _user(db_session, "ae2@t.co"); _acct(db_session, u2, "B", balance=3000.0)

    count = auto_enroll(db_session, comp, T0)
    assert count == 2

    parts = {p.mt5_login: p for p in db_session.query(CompetitionParticipant).filter_by(
        competition_id=comp.id)}
    assert set(parts) == {"A", "B"}
    for login, p in parts.items():
        assert _aware(p.scoring_from) == _aware(comp.starts_at)

    baselines = {b.mt5_login: b for b in db_session.query(PeriodBaseline).filter_by(
        period_key=comp_period_key(comp.id))}
    assert baselines["A"].baseline == 2000.0
    assert baselines["B"].baseline == 3000.0
    assert _aware(baselines["A"].taken_at) == T0


def test_auto_enroll_excludes_demo_and_unsynced_and_optout(db_session):
    comp = _comp(db_session, enrollment="auto", status="running")
    u_demo = _user(db_session, "demo2@t.co"); _acct(db_session, u_demo, "D", tm=0)
    u_nobal = _user(db_session, "nobal2@t.co"); _acct(db_session, u_nobal, "N", balance=None)
    u_optout = _user(db_session, "optout1@t.co", opt_out=True)
    _acct(db_session, u_optout, "O", balance=1000.0)
    u_ok = _user(db_session, "aeok@t.co"); _acct(db_session, u_ok, "K", balance=1000.0)

    count = auto_enroll(db_session, comp, T0)
    assert count == 1
    logins = {p.mt5_login for p in db_session.query(CompetitionParticipant).filter_by(
        competition_id=comp.id)}
    assert logins == {"K"}


def test_auto_enroll_is_idempotent(db_session):
    comp = _comp(db_session, enrollment="auto", status="running")
    u = _user(db_session, "ae3@t.co"); _acct(db_session, u, "A", balance=2000.0)

    first = auto_enroll(db_session, comp, T0)
    second = auto_enroll(db_session, comp, T0 + timedelta(hours=1))

    assert first == 1
    assert second == 0
    assert db_session.query(CompetitionParticipant).filter_by(
        competition_id=comp.id).count() == 1
    assert db_session.query(PeriodBaseline).filter_by(
        period_key=comp_period_key(comp.id)).count() == 1


def _auto_logins(db, comp, user):
    return {p.mt5_login for p in db.query(CompetitionParticipant).filter_by(
        competition_id=comp.id, user_id=user.id)}


@pytest.mark.parametrize("track, tm, cap", [("real", 2, MAX_ENTRIES_REAL),
                                            ("demo", 0, MAX_ENTRIES_DEMO)])
def test_auto_enroll_respects_entry_cap(db_session, track, tm, cap):
    """自动入场和手动报名同一个上限：账户再多，每人也只进 cap 个；别人不受影响。"""
    comp = _comp(db_session, enrollment="auto", status="running", track=track)
    many = _user(db_session, "many@t.co")
    for i in range(cap + 3):
        _acct(db_session, many, f"M{i}", balance=1000.0 + i, tm=tm)
    one = _user(db_session, "one@t.co"); _acct(db_session, one, "ONE", balance=500.0, tm=tm)

    assert auto_enroll(db_session, comp, T0) == cap + 1
    # 进的是资金最多的那几个 / the best-funded ones get the slots
    assert _auto_logins(db_session, comp, many) == {f"M{i}" for i in range(3, cap + 3)}
    assert _auto_logins(db_session, comp, one) == {"ONE"}
    # 没进场的账户不该留下基线 / skipped accounts leave no baseline behind
    assert db_session.query(PeriodBaseline).filter_by(
        period_key=comp_period_key(comp.id)).count() == cap + 1
    # 再跑一次也不会把剩下的补进来 / a second run doesn't top the user up
    assert auto_enroll(db_session, comp, T0 + timedelta(hours=1)) == 0


def test_auto_enroll_cap_counts_disqualified_entries(db_session):
    """被取消资格的条目照样占名额，不能靠违规腾位置（与报名同一条规则）。"""
    comp = _comp(db_session, enrollment="auto", status="running", track="demo")
    u = _user(db_session, "dqcap@t.co"); _acct(db_session, u, "A", tm=0)
    assert auto_enroll(db_session, comp, T0) == 1
    db_session.query(CompetitionParticipant).update({"disqualified": True})
    db_session.commit()
    _acct(db_session, u, "B", tm=0, balance=9000.0)

    assert auto_enroll(db_session, comp, T0) == 0
    assert _auto_logins(db_session, comp, u) == {"A"}


def test_auto_enroll_gives_slots_to_accounts_inside_the_capital_range(db_session):
    """名额先给本金在门槛内的账户：否则进来的那个根本不计分，等于白占名额。"""
    comp = _comp(db_session, enrollment="auto", status="running", track="demo")
    comp.min_baseline_usd, comp.max_baseline_usd = 500.0, 2000.0
    db_session.commit()
    u = _user(db_session, "range@t.co")
    _acct(db_session, u, "BIG", balance=90000.0, tm=0)
    _acct(db_session, u, "OK", balance=1000.0, tm=0)
    _acct(db_session, u, "SMALL", balance=10.0, tm=0)

    assert auto_enroll(db_session, comp, T0) == 1
    assert _auto_logins(db_session, comp, u) == {"OK"}
