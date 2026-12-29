import json
from datetime import datetime, timedelta, timezone
from app.models import User, MT5Account, ClosedTrade, PeriodBaseline
from app.services.gamification.boards import capital_at, ensure_baselines, reconcile_deposits

NOW = datetime(2026, 9, 2, 12, 0, tzinfo=timezone.utc)
PK = "2026-W36"


def _user(db, email="b1@t.co", opt_out=False):
    u = User(email=email, api_token="tok_" + email, leaderboard_opt_out=opt_out)
    db.add(u); db.commit(); return u


def _acct(db, u, login, balance, tm=2):
    db.add(MT5Account(user_id=u.id, login=login, server="s", balance=balance,
                      trade_mode=tm))
    db.commit()


def test_baseline_photographs_real_accounts_only(db_session):
    u = _user(db_session)
    _acct(db_session, u, "R1", 1000.0, tm=2)
    _acct(db_session, u, "D1", 500.0, tm=0)     # demo 不拍
    _acct(db_session, u, "N1", None, tm=2)      # 无余额暂缓
    n = ensure_baselines(db_session, PK, NOW)
    rows = db_session.query(PeriodBaseline).all()
    assert n == 1 and len(rows) == 1 and rows[0].mt5_login == "R1"
    assert rows[0].baseline == 1000.0
    assert ensure_baselines(db_session, PK, NOW) == 0   # 幂等：期内不重拍


def test_opt_out_user_skipped(db_session):
    u = _user(db_session, email="b2@t.co", opt_out=True)
    _acct(db_session, u, "R1", 1000.0)
    assert ensure_baselines(db_session, PK, NOW) == 0


def test_reconcile_deposit_joins_denominator(db_session):
    u = _user(db_session, email="b3@t.co")
    _acct(db_session, u, "R1", 1000.0)
    ensure_baselines(db_session, PK, NOW)
    acct = db_session.query(MT5Account).first()
    # 期内赚 50（有平仓记录），又入金 200 → balance 1250
    db_session.add(ClosedTrade(user_id=u.id, mt5_login="R1", symbol="X", side="BUY",
                               close_volume=0.1, close_price=1, profit=50.0,
                               position_ticket=1, deal_ticket=10,
                               closed_at=NOW + timedelta(hours=1), verified=True))
    acct.balance = 1250.0
    db_session.commit()
    assert reconcile_deposits(db_session, PK, now=NOW) == 1
    row = db_session.query(PeriodBaseline).first()
    assert abs(row.adjust - 200.0) < 1e-6


def test_reconcile_small_negative_delta_ignored_as_fees(db_session):
    """够不到出金门槛的小额负差（手续费、隔夜利息）不算出金：本金不动、不记流水。"""
    u = _user(db_session, email="b4@t.co")
    _acct(db_session, u, "R1", 1000.0)
    ensure_baselines(db_session, PK, NOW)
    acct = db_session.query(MT5Account).first()
    acct.balance = 960.0                        # 少 40 < max(100, 5% × 1000)
    db_session.commit()
    assert reconcile_deposits(db_session, PK, now=NOW) == 0
    row = db_session.query(PeriodBaseline).first()
    assert row.adjust == 0.0 and not row.flows


def test_reconcile_withdrawal_recorded_with_timestamp(db_session):
    """超过门槛的负差按出金记：adjust 变负、流水带时间；之后的本金按出金后算。"""
    u = _user(db_session, email="b4b@t.co")
    _acct(db_session, u, "R1", 1000.0)
    ensure_baselines(db_session, PK, NOW)
    acct = db_session.query(MT5Account).first()
    acct.balance = 700.0                        # 纯出金 300
    db_session.commit()
    later = NOW + timedelta(hours=1)
    assert reconcile_deposits(db_session, PK, now=later) == 1
    row = db_session.query(PeriodBaseline).first()
    assert abs(row.adjust + 300.0) < 1e-6
    assert capital_at(row, NOW) == 1000.0                       # 出金前
    assert capital_at(row, later) == 700.0                      # 出金后（含当刻）
    assert reconcile_deposits(db_session, PK, now=later + timedelta(hours=1)) == 0   # 幂等


def test_late_reported_close_nets_out_across_two_rounds(db_session):
    """桥接晚报的亏损平仓：第一轮余额先掉、被当成出金；下一轮平仓单补上后差额回正、
    记一笔等额入金，两条流水相抵，晚报那笔之前平掉的仓位本金不受影响。"""
    u = _user(db_session, email="b4c@t.co")
    _acct(db_session, u, "R1", 1000.0)
    ensure_baselines(db_session, PK, NOW)
    acct = db_session.query(MT5Account).first()
    acct.balance = 800.0                        # 亏了 200，但平仓单还没报上来
    db_session.commit()
    t1 = NOW + timedelta(hours=1)
    assert reconcile_deposits(db_session, PK, now=t1) == 1        # 被看成出金 200
    db_session.add(ClosedTrade(user_id=u.id, mt5_login="R1", symbol="X", side="BUY",
                               close_volume=0.1, close_price=1, profit=-200.0,
                               position_ticket=1, deal_ticket=10,
                               closed_at=NOW + timedelta(minutes=30), verified=True))
    db_session.commit()
    t2 = NOW + timedelta(hours=2)
    assert reconcile_deposits(db_session, PK, now=t2) == 1        # 差额回正，记等额入金
    row = db_session.query(PeriodBaseline).first()
    assert abs(row.adjust) < 1e-6
    assert capital_at(row, NOW + timedelta(minutes=30)) == 1000.0   # 晚报那笔平仓时刻
    assert capital_at(row, t2) == 1000.0


def test_balance_ahead_of_close_row_deposit_is_reversed(db_session):
    """余额先于平仓记录到达：第一轮被记成入金；下一轮平仓行补上后差额变负、够不到出金
    门槛——也要把那笔假入金冲掉（改原流水，期间仓位本金一并恢复），否则限额比赛永久掉榜。"""
    u = _user(db_session, email="b4d@t.co")
    _acct(db_session, u, "R1", 1000.0)
    ensure_baselines(db_session, PK, NOW)
    acct = db_session.query(MT5Account).first()
    acct.balance = 1060.0                       # 赚了 60，但平仓行还没到
    db_session.commit()
    t1 = NOW + timedelta(hours=1)
    assert reconcile_deposits(db_session, PK, now=t1) == 1        # 被看成入金 60
    db_session.add(ClosedTrade(user_id=u.id, mt5_login="R1", symbol="X", side="BUY",
                               close_volume=0.1, close_price=1, profit=60.0,
                               position_ticket=1, deal_ticket=10,
                               closed_at=NOW + timedelta(minutes=30), verified=True))
    acct.balance = 1059.0                       # 另有 1 块手续费
    db_session.commit()
    t2 = NOW + timedelta(hours=2)
    assert reconcile_deposits(db_session, PK, now=t2) == 1        # 冲回 60（封顶 adjust）
    row = db_session.query(PeriodBaseline).first()
    assert abs(row.adjust) < 1e-6
    assert capital_at(row, NOW + timedelta(minutes=90)) == 1000.0  # 两轮之间也恢复
    assert capital_at(row, t2) == 1000.0
    assert reconcile_deposits(db_session, PK, now=t2 + timedelta(hours=1)) == 0   # 手续费照旧忽略


def test_stale_balance_fake_deposit_cancelled_in_place(db_session):
    """离线用户：亏损平仓行先入库、余额几小时后才刷新——第一轮被记成入金；余额刷新后
    差额回负且超过出金门槛，也要原地冲掉那笔入金，而不是另记出金留下一段本金偏高的窗口。"""
    u = _user(db_session, email="b4f@t.co")
    _acct(db_session, u, "R1", 10000.0)
    ensure_baselines(db_session, PK, NOW)
    db_session.add(ClosedTrade(user_id=u.id, mt5_login="R1", symbol="X", side="BUY",
                               close_volume=1, close_price=1, profit=-3000.0,
                               position_ticket=1, deal_ticket=10,
                               closed_at=NOW + timedelta(minutes=30), verified=True))
    db_session.commit()                         # 余额还停在 10000
    t1 = NOW + timedelta(hours=1)
    assert reconcile_deposits(db_session, PK, now=t1) == 1        # 被看成入金 3000
    acct = db_session.query(MT5Account).first()
    acct.balance = 7000.0                       # 用户上线，余额刷新
    db_session.commit()
    t2 = NOW + timedelta(hours=6)
    assert reconcile_deposits(db_session, PK, now=t2) == 1
    row = db_session.query(PeriodBaseline).first()
    assert abs(row.adjust) < 1e-6 and json.loads(row.flows) == []
    for h in (1, 3, 6):                         # 中间任何时刻本金都是基线
        assert capital_at(row, NOW + timedelta(hours=h)) == 10000.0


def test_real_deposit_then_real_withdrawal_above_net_still_recorded(db_session):
    """冲回封顶净 adjust：入金 200 后出金 500 → 冲掉 200、余下 300 照常记出金。"""
    u = _user(db_session, email="b4g@t.co")
    _acct(db_session, u, "R1", 1000.0)
    ensure_baselines(db_session, PK, NOW)
    acct = db_session.query(MT5Account).first()
    acct.balance = 1200.0
    db_session.commit()
    reconcile_deposits(db_session, PK, now=NOW + timedelta(hours=1))
    acct.balance = 700.0
    db_session.commit()
    assert reconcile_deposits(db_session, PK, now=NOW + timedelta(hours=2)) == 1
    row = db_session.query(PeriodBaseline).first()
    assert abs(row.adjust + 300.0) < 1e-6
    assert capital_at(row, NOW + timedelta(hours=2)) == 700.0


def test_small_drop_never_reverses_below_baseline(db_session):
    """冲减封顶净 adjust：入金 + 等额出金相抵（adjust≈0）后的小额负差不碰本金。"""
    u = _user(db_session, email="b4e@t.co")
    _acct(db_session, u, "R1", 1000.0)
    ensure_baselines(db_session, PK, NOW)
    row = db_session.query(PeriodBaseline).first()
    row.adjust = 0.0
    row.flows = '[["2026-09-02T12:10:00+00:00", -569.0], ["2026-09-02T12:10:00+00:00", 569.0]]'
    acct = db_session.query(MT5Account).first()
    acct.balance = 990.0
    db_session.commit()
    assert reconcile_deposits(db_session, PK, now=NOW + timedelta(hours=1)) == 0
    assert db_session.query(PeriodBaseline).first().adjust == 0.0


def test_capital_at_legacy_adjust_without_flows_applies_whole_period(db_session):
    """rev 15 之前的行：只有 adjust 没流水，按全程生效（任何时刻都是基线 + adjust）。"""
    u = _user(db_session, email="b4d@t.co")
    db_session.add(PeriodBaseline(user_id=u.id, mt5_login="R1", period_key=PK,
                                  baseline=1000.0, adjust=250.0, taken_at=NOW, flows=None))
    db_session.commit()
    row = db_session.query(PeriodBaseline).first()
    assert capital_at(row, NOW - timedelta(days=1)) == 1250.0
    assert capital_at(row, NOW + timedelta(days=1)) == 1250.0
    row.flows = "not json"
    assert capital_at(row, NOW) == 1250.0        # 坏 JSON 当作没有流水，不抛


def test_reconcile_skips_unbound_account(db_session):
    u = _user(db_session, email="b5@t.co")
    _acct(db_session, u, "R1", 1000.0)
    ensure_baselines(db_session, PK, NOW)
    db_session.query(MT5Account).delete(); db_session.commit()   # 期中解绑
    assert reconcile_deposits(db_session, PK, now=NOW) == 0      # 冻结，不报错


def test_reconcile_noop_for_ended_period(db_session):
    u = _user(db_session, email="b6@t.co")
    _acct(db_session, u, "R1", 1000.0)
    past_pk = "2020-W01"
    db_session.add(PeriodBaseline(user_id=u.id, mt5_login="R1", period_key=past_pk,
                                  baseline=1000.0, taken_at=NOW))
    db_session.commit()
    acct = db_session.query(MT5Account).first()
    acct.balance = 1250.0                        # 期后账户仍在正常涨——不该被当成入金
    db_session.commit()
    assert reconcile_deposits(db_session, past_pk, now=NOW) == 0
    assert db_session.query(PeriodBaseline).first().adjust == 0.0


def test_reconcile_idempotent_when_no_state_change(db_session):
    u = _user(db_session, email="b7@t.co")
    _acct(db_session, u, "R1", 1000.0)
    ensure_baselines(db_session, PK, NOW)
    acct = db_session.query(MT5Account).first()
    acct.balance = 1200.0
    db_session.commit()
    assert reconcile_deposits(db_session, PK, now=NOW) == 1
    row = db_session.query(PeriodBaseline).first()
    assert abs(row.adjust - 200.0) < 1e-6
    assert reconcile_deposits(db_session, PK, now=NOW) == 0   # 无状态变化：再跑一次不重复调整
    assert abs(db_session.query(PeriodBaseline).first().adjust - 200.0) < 1e-6


def test_deposit_without_previous_mark_falls_back_one_interval(db_session):
    """取不到上一次对账时刻（首轮 / 重启后）：入金记在 now − 1 小时，且不早于基线拍照。"""
    import json as _json
    u = _user(db_session, email="b8@t.co")
    _acct(db_session, u, "R1", 1000.0)
    ensure_baselines(db_session, PK, NOW)
    acct = db_session.query(MT5Account).first()
    acct.balance = 1200.0
    db_session.commit()
    at = NOW + timedelta(hours=3)
    assert reconcile_deposits(db_session, PK, now=at) == 1
    row = db_session.query(PeriodBaseline).first()
    (stamp, amount, _meta), = _json.loads(row.flows)
    assert datetime.fromisoformat(stamp) == at - timedelta(hours=1) and abs(amount - 200.0) < 1e-6
    # 基线刚拍（taken_at 晚于 now − 1h）时不早于拍照时刻
    row.adjust, row.flows = 0.0, None
    db_session.commit()
    from app.services.gamification import boards as _boards
    _boards.deposits.shared_state.kv_delete(_boards._reconcile_mark_key(PK))
    assert reconcile_deposits(db_session, PK, now=NOW + timedelta(minutes=5)) == 1
    (stamp, _, _meta), = _json.loads(db_session.query(PeriodBaseline).first().flows)
    assert datetime.fromisoformat(stamp) == NOW
