"""两次对账之间「入金又出金」的补记（boards.deposits._masked_pairs，2026-12-29）。

· 同一笔入金只补记一次：换到备用后端 / Redis 清空后会回扫 7 天成交，不能再记一遍；
· 出金记在券商记录的时刻，不是「发现」的时刻：隔几天才扫到时，期间的单不能按虚高的本金算；
· 券商有记录的入金不当成余额错拍冲掉。

Deposits withdrawn again between two checks: booked once, at the broker's own times, and
broker-confirmed deposits are never reversed as timing artifacts.
"""
import json
from datetime import datetime, timedelta, timezone

import pytest

from app.models import ClosedTrade, Competition, CompetitionParticipant, MT5Account, Order, PeriodBaseline, User
from app.services import shared_state
from app.services.gamification.boards import (
    capital_at, compute_board_rows, ensure_baselines, reconcile_deposits,
)
from app.services.gamification.boards import broker_ops
from app.services.gamification.boards.broker_ops import record_balance_ops
from app.services.gamification.competitions import comp_period_key, competition_integrity

UTC = timezone.utc
PK = "2026-W36"
W0 = datetime(2026, 8, 31, 0, 0, tzinfo=UTC)
LOGIN = "A"


def _at(**kw):
    return W0 + timedelta(**kw)


@pytest.fixture
def acct(db_session):
    db = db_session
    u = User(email="mask@t.co", api_token="tok_mask")
    db.add(u); db.commit()
    db.add(MT5Account(user_id=u.id, login=LOGIN, server="s", source="gateway", balance=1000.0, trade_mode=2))
    db.commit()
    ensure_baselines(db, PK, W0)
    reconcile_deposits(db, PK, now=_at(minutes=5))
    return db, u


def _balance(db, value):
    db.query(MT5Account).filter_by(login=LOGIN).one().balance = value
    db.commit()


def _leg(db, u, ticket, profit, opened, closed):
    db.add(Order(user_id=u.id, client_order_id=f"m{ticket}", symbol="X", side="BUY", volume=0.1, status="FILLED",
                 mt5_login=LOGIN, mt5_ticket=ticket, trade_mode=2, created_at=opened))
    db.add(ClosedTrade(user_id=u.id, mt5_login=LOGIN, symbol="X", side="BUY", close_volume=0.1, close_price=1,
                       profit=profit, position_ticket=ticket, deal_ticket=ticket * 10, closed_at=closed, verified=True))
    db.commit()


def _flows(db):
    row = db.query(PeriodBaseline).filter_by(period_key=PK).one()
    return [(datetime.fromisoformat(f[0]), round(f[1], 2)) for f in json.loads(row.flows or "[]")]


def _row(db):
    return db.query(PeriodBaseline).filter_by(period_key=PK).one()


def _lose_shared_state():
    """换到备用后端：它的 Redis 是空的。/ A standby backend starts with an empty Redis."""
    mem = shared_state._memory
    keys = mem.keys(shared_state.PREFIX + "gami:")
    if keys:
        mem.delete(*keys)
    broker_ops._seen.clear()


IN_OUT = [(1, _at(minutes=6), 5000.0), (2, _at(minutes=8), -5000.0)]


def test_in_and_out_uses_the_brokers_times(acct):
    db, u = acct
    record_balance_ops(u.id, LOGIN, IN_OUT, now=_at(minutes=9))
    assert reconcile_deposits(db, PK, now=_at(minutes=10)) == 1
    assert _flows(db) == [(_at(minutes=6), 5000.0), (_at(minutes=8), -5000.0)]
    assert _row(db).adjust == 0.0
    b = _row(db)
    assert capital_at(b, _at(minutes=7)) == 6000.0
    assert capital_at(b, _at(minutes=9)) == 1000.0


def test_rescan_on_a_standby_backend_does_not_book_it_twice(acct):
    db, u = acct
    record_balance_ops(u.id, LOGIN, IN_OUT, now=_at(minutes=9))
    reconcile_deposits(db, PK, now=_at(minutes=10))
    before = _flows(db)
    _lose_shared_state()
    record_balance_ops(u.id, LOGIN, IN_OUT, now=_at(hours=8))
    reconcile_deposits(db, PK, now=_at(hours=8, minutes=1))
    assert _flows(db) == before


def test_rescan_does_not_rebook_a_deposit_already_in_the_balance(acct):
    """入金早按余额差记过；换后端时那条流水的元数据还没来得及写回，也不能再补一对。"""
    db, u = acct
    _balance(db, 6000.0)
    record_balance_ops(u.id, LOGIN, [(1, _at(minutes=6), 5000.0)], now=_at(minutes=6))
    reconcile_deposits(db, PK, now=_at(minutes=10))
    assert [a for _t, a in _flows(db)] == [5000.0]
    _lose_shared_state()
    record_balance_ops(u.id, LOGIN, [(1, _at(minutes=6), 5000.0)], now=_at(minutes=12))
    reconcile_deposits(db, PK, now=_at(minutes=15))
    assert [a for _t, a in _flows(db)] == [5000.0]


def test_pair_booked_before_the_fix_is_recognised(acct):
    """修复前记的成对流水没有成交号，时刻等于券商入金时刻：认得出，不再记第二遍。"""
    db, u = acct
    row = _row(db)
    row.flows = json.dumps([[_at(minutes=6).isoformat(), 5000.0], [_at(hours=2).isoformat(), -5000.0]])
    db.commit()
    _lose_shared_state()
    record_balance_ops(u.id, LOGIN, IN_OUT, now=_at(hours=8))
    reconcile_deposits(db, PK, now=_at(hours=8, minutes=1))
    assert len(_flows(db)) == 2


def test_late_discovery_does_not_dilute_later_trades(acct):
    """两天后才扫到的「一进一出」：期间的单按真实本金算（以前按 6000 算，盈亏都被摊薄）。"""
    db, u = acct
    for h in range(1, 40):
        reconcile_deposits(db, PK, now=_at(hours=h))
    for t in range(1, 6):
        _leg(db, u, t, -100.0, _at(hours=20), _at(hours=21))
    _balance(db, 500.0)
    record_balance_ops(u.id, LOGIN, IN_OUT, now=_at(hours=48))
    reconcile_deposits(db, PK, now=_at(hours=48, minutes=1))
    assert (_at(minutes=8), -5000.0) in _flows(db)
    row = {r["login"]: r for r in compute_board_rows(db, PK)["return_pct"]}[LOGIN]
    assert abs(row["score"] + 0.5) < 1e-9


def test_late_discovery_without_a_withdrawal_ends_shortly_after(acct):
    """钱进来又没了、券商那边却没有出金（平台外亏掉）：之后的对账已经看不到它，不能一直算到发现那天。"""
    db, u = acct
    reconcile_deposits(db, PK, now=_at(hours=24))
    record_balance_ops(u.id, LOGIN, [(1, _at(hours=2), 5000.0)], now=_at(hours=48))
    reconcile_deposits(db, PK, now=_at(hours=48, minutes=1))
    b = _row(db)
    assert capital_at(b, _at(hours=2)) == 6000.0
    assert capital_at(b, _at(hours=3)) == 1000.0
    assert b.adjust == 0.0


def test_trades_between_deposit_and_withdrawal_use_the_larger_capital(acct):
    """补记的本意不能丢：入金后下单、再转走，这些单仍按大本金算。"""
    db, u = acct
    for t in range(1, 6):
        _leg(db, u, t, 1000.0, _at(minutes=6, seconds=30), _at(minutes=7))
    _balance(db, 6000.0)
    record_balance_ops(u.id, LOGIN, IN_OUT, now=_at(minutes=9))
    reconcile_deposits(db, PK, now=_at(minutes=10))
    row = {r["login"]: r for r in compute_board_rows(db, PK)["return_pct"]}[LOGIN]
    assert abs(row["score"] - 5000.0 / 6000.0) < 1e-9


def test_only_the_part_missing_from_the_balance_is_paired(acct):
    """一笔留在账户里、一笔进了又出：只给后者补一对。"""
    db, u = acct
    _balance(db, 1300.0)
    ops = [(1, _at(minutes=6), 300.0), (2, _at(minutes=7), 2000.0), (3, _at(minutes=8), -2000.0)]
    record_balance_ops(u.id, LOGIN, ops, now=_at(minutes=9))
    reconcile_deposits(db, PK, now=_at(minutes=10))
    b = _row(db)
    assert b.adjust == 300.0
    assert sorted(a for _t, a in _flows(db)) == [-2000.0, 300.0, 2000.0]
    assert capital_at(b, _at(minutes=9)) == 1300.0
    reconcile_deposits(db, PK, now=_at(minutes=15))
    assert _row(db).adjust == 300.0 and len(_flows(db)) == 3


def test_masked_withdrawal_is_not_eaten_by_a_later_deposit(acct):
    """同一轮又记了一笔等额出金时，补记的那条不能拿到它的元数据、之后被入金冲掉。"""
    db, u = acct
    _balance(db, 800.0)
    ops = [(1, _at(minutes=6), 200.0), (2, _at(minutes=7), -400.0)]
    record_balance_ops(u.id, LOGIN, ops, now=_at(minutes=9))
    reconcile_deposits(db, PK, now=_at(minutes=10))
    assert abs(sum(a for _t, a in _flows(db)) - _row(db).adjust) < 1e-6
    _balance(db, 1500.0)
    record_balance_ops(u.id, LOGIN, [(3, _at(minutes=12), 700.0)], now=_at(minutes=12))
    reconcile_deposits(db, PK, now=_at(minutes=15))
    assert abs(sum(a for _t, a in _flows(db)) - _row(db).adjust) < 1e-6
    assert abs(_row(db).adjust - 500.0) < 1e-6
    assert (_at(minutes=6), 200.0) in _flows(db)
    assert capital_at(_row(db), _at(minutes=9)) == 1000.0


def test_confirmed_deposit_survives_a_later_drop(acct):
    """亏完马上补钱：同一轮里亏损平仓恰好「解释得了」这笔入金。券商有记录，以后余额下降也不能把它冲掉。"""
    db, u = acct
    _leg(db, u, 1, -400.0, _at(minutes=6), _at(minutes=7))
    _balance(db, 900.0)                                       # 1000 − 400 + 300
    record_balance_ops(u.id, LOGIN, [(1, _at(minutes=8), 300.0)], now=_at(minutes=8))
    reconcile_deposits(db, PK, now=_at(minutes=10))
    assert [a for _t, a in _flows(db)] == [300.0]
    _balance(db, 500.0)                                       # 两天后出金 400
    record_balance_ops(u.id, LOGIN, [(2, _at(days=2), -400.0)], now=_at(days=2))
    reconcile_deposits(db, PK, now=_at(days=2, minutes=5))
    assert [a for _t, a in _flows(db)] == [300.0, -400.0]
    assert capital_at(_row(db), _at(days=1)) == 1300.0


def test_unconfirmed_artifact_is_still_reversed(acct):
    """没有券商记录的那种假入金（平仓行先到、余额没跟上）照旧原地冲回。"""
    db, u = acct
    _leg(db, u, 1, -300.0, _at(minutes=6), _at(minutes=7))
    reconcile_deposits(db, PK, now=_at(minutes=10))           # 余额还停在 1000
    assert [a for _t, a in _flows(db)] == [300.0]
    _balance(db, 700.0)
    reconcile_deposits(db, PK, now=_at(minutes=15))
    assert _flows(db) == [] and abs(_row(db).adjust) < 1e-6


def test_competition_still_flags_money_in_and_out(db_session):
    db = db_session
    comp = Competition(name="MK", metric="return_pct", enrollment="signup", status="running", track="real",
                       starts_at=W0, ends_at=_at(days=7), min_baseline_usd=1000.0, max_baseline_usd=1000.0, min_trades=1)
    u = User(email="maskc@t.co", api_token="tok_maskc")
    db.add_all([comp, u]); db.commit()
    db.add(MT5Account(user_id=u.id, login=LOGIN, server="s", source="gateway", trade_mode=2, balance=1000.0, equity=1000.0))
    db.add(CompetitionParticipant(competition_id=comp.id, user_id=u.id, mt5_login=LOGIN, scoring_from=W0))
    db.add(PeriodBaseline(user_id=u.id, mt5_login=LOGIN, period_key=comp_period_key(comp.id),
                          baseline=1000.0, adjust=0.0, taken_at=W0))
    db.commit()
    record_balance_ops(u.id, LOGIN, IN_OUT, now=_at(minutes=9))
    reconcile_deposits(db, comp_period_key(comp.id), now=_at(minutes=10), bounds=(W0, _at(days=7)))
    kinds = {f["login"]: f["kinds"] for f in competition_integrity(db, comp)["flags"]}
    assert "cashflowFlagged" in kinds.get(LOGIN, [])


def test_deposit_booked_after_a_long_outage_is_not_paired_again(acct):
    """停机三小时后第一轮：余额差已经把入金记上，不能因为隔得久又补一对。"""
    db, u = acct
    _balance(db, 6000.0)
    record_balance_ops(u.id, LOGIN, [(1, _at(hours=2), 5000.0)], now=_at(hours=3))
    reconcile_deposits(db, PK, now=_at(hours=3, minutes=5))
    assert [a for _t, a in _flows(db)] == [5000.0]


def test_small_leftovers_do_not_add_up_on_a_rescan(acct):
    """每次都够不到门槛的零头，换后端整体回扫时也不能凑成一笔。"""
    db, u = acct
    ops = [(i, _at(hours=i), 60.0) for i in range(1, 5)]
    for op in ops:
        record_balance_ops(u.id, LOGIN, [op], now=op[1])
        reconcile_deposits(db, PK, now=op[1] + timedelta(minutes=5))
    assert _flows(db) == []
    _lose_shared_state()
    record_balance_ops(u.id, LOGIN, ops, now=_at(hours=8))
    reconcile_deposits(db, PK, now=_at(hours=8, minutes=1))
    assert _flows(db) == []


def test_split_deposits_still_add_up(acct):
    """几分钟里拆成很多笔小额入金，合起来过了门槛照样补记。"""
    db, u = acct
    ops = [(i, _at(minutes=6, seconds=i), 90.0) for i in range(1, 21)] + [(99, _at(minutes=8), -1800.0)]
    record_balance_ops(u.id, LOGIN, ops, now=_at(minutes=9))
    reconcile_deposits(db, PK, now=_at(minutes=10))
    b = _row(db)
    assert abs(capital_at(b, _at(minutes=7)) - 2800.0) < 1e-6
    assert abs(capital_at(b, _at(minutes=9)) - 1000.0) < 1e-6


def test_late_deposit_is_not_matched_to_an_unrelated_withdrawal(acct):
    """入金早就没了（平台外亏掉），几天后另有一笔小得多的出金：不能算成钱一直放到那天。"""
    db, u = acct
    reconcile_deposits(db, PK, now=_at(hours=24))
    record_balance_ops(u.id, LOGIN, [(1, _at(hours=2), 5000.0), (2, _at(hours=30), -50.0)], now=_at(hours=48))
    reconcile_deposits(db, PK, now=_at(hours=48, minutes=1))
    assert capital_at(_row(db), _at(hours=3)) == 1000.0


def test_offline_deposit_and_full_withdrawal_keep_their_real_span(acct):
    """用户没上线时余额不刷新：入金放了一天才原额转走，按真实的一天算。"""
    db, u = acct
    reconcile_deposits(db, PK, now=_at(hours=40))
    record_balance_ops(u.id, LOGIN, [(1, _at(hours=2), 5000.0), (2, _at(hours=26), -5000.0)], now=_at(hours=48))
    reconcile_deposits(db, PK, now=_at(hours=48, minutes=1))
    assert capital_at(_row(db), _at(hours=20)) == 6000.0
    assert capital_at(_row(db), _at(hours=27)) == 1000.0


def test_unmatched_withdrawal_does_not_use_up_the_real_exit(acct):
    """另一条对不上券商记录的出金流水，不能占掉这笔入金真正的转出时刻。"""
    db, u = acct
    reconcile_deposits(db, PK, now=_at(hours=1))
    _balance(db, 700.0)                                       # 平台外亏了 300，记成出金
    reconcile_deposits(db, PK, now=_at(hours=2))
    record_balance_ops(u.id, LOGIN, IN_OUT, now=_at(hours=3))
    reconcile_deposits(db, PK, now=_at(hours=3, minutes=1))
    assert sorted(_flows(db)) == [(_at(minutes=6), 5000.0), (_at(minutes=8), -5000.0), (_at(hours=2), -300.0)]
    assert capital_at(_row(db), _at(minutes=9)) == 1000.0
