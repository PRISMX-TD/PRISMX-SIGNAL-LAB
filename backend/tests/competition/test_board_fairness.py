"""周榜 / 月榜的钻空子手法（2026-12-29 复现过的），每条都要站得住；正常交易的人成绩不变。
Known ways to game the standing boards; honest accounts keep their exact scores."""
import asyncio
from datetime import datetime, timedelta, timezone

import pytest

from app.models import ClosedTrade, MT5Account, Order, PeriodBaseline, User
from app.services.gamification.boards import (
    capture_open_losses, compute_board_rows, ensure_baselines, reconcile_deposits)
from app.services.gamification.boards.broker_ops import record_balance_ops
from app.services.gateway_binding import mark_removed, restore_removed
from app.services.settings_store import invalidate_gamification_cache, save_gamification_settings
from test_board_open_losses import db, gateway  # noqa: F401

UTC, D, LG = timezone.utc, timedelta, "900001"
W1, W2 = "2026-W36", "2026-W37"
T1 = datetime(2026, 8, 31, tzinfo=UTC)
T2 = T1 + D(days=7)


class Acct:
    def __init__(s, db, gateway):
        s.db, s.gw = db, gateway
        save_gamification_settings(db, {"min_trades_return": 5, "min_trades_winrate": 5, "min_baseline_usd": 100})
        db.commit(); invalidate_gamification_cache()
        s.u = User(email="a@t.co", api_token="t"); db.add(s.u); db.commit()
        db.add(MT5Account(user_id=s.u.id, login=LG, server="s", balance=500.0, equity=500.0,
                          trade_mode=2, source="gateway")); db.commit()
        s.ops = []

    @property
    def row(s):
        return s.db.query(MT5Account).one()

    def balance(s, v):
        s.row.balance = s.row.equity = v; s.db.commit()

    def cash(s, at, amount, seen=None):
        s.ops.append((len(s.ops) + 1, at, amount))
        record_balance_ops(s.u.id, LG, s.ops, now=seen or at)

    def open(s, first, at, n=5):
        for t in range(first, first + n):
            s.db.add(Order(user_id=s.u.id, client_order_id=f"o{t}", symbol="X", side="BUY", volume=1.0,
                           status="FILLED", action="ORDER", mt5_login=LG, mt5_ticket=t, mt5_position=t,
                           trade_mode=2, created_at=at))
        s.db.commit()

    def close(s, first, profit, at, n=5):
        for t in range(first, first + n):
            s.db.add(ClosedTrade(user_id=s.u.id, mt5_login=LG, symbol="X", side="BUY", close_volume=1.0,
                                 close_price=1, profit=profit, position_ticket=t, deal_ticket=t * 10,
                                 closed_at=at, verified=True))
        s.db.commit()

    def unbind(s, at):
        mark_removed(s.db, s.row); s.row.revoked_at = at; s.db.commit()

    def rebind(s, balance):
        restore_removed(s.row); s.balance(balance)

    def caught_up(s):
        s.row.catchup_from = None; s.db.commit()

    def check(s, key, start, end=None):
        t = start
        while t <= (end or start):
            reconcile_deposits(s.db, key, now=t); t += D(minutes=5)

    def score(s, key, board="return_pct"):
        s.db.expire_all()
        r = compute_board_rows(s.db, key)[board]
        return (round(r[0]["score"], 4), r[0]["sample"]) if r else None


@pytest.fixture
def a(db, gateway):  # noqa: F811
    return Acct(db, gateway)


@pytest.mark.parametrize("window", [None, 40, 400])
def test_deposit_made_while_unbound_still_counts_as_capital(a, window):
    """解绑 → 入金 5 万 → 赚 5000 → 出金 → 再绑回来。window：中途短暂绑回几秒，让券商记录先被看到。"""
    ensure_baselines(a.db, W1, T1); t = T1 + D(days=1); a.check(W1, t)
    a.unbind(t + D(seconds=30))
    dep = t + D(minutes=1)
    a.open(10, dep + D(minutes=1)); a.close(10, 1000.0, dep + D(minutes=30))
    if window:
        a.rebind(50500.0); a.cash(dep, 50000.0, seen=dep + D(seconds=window)); a.unbind(dep + D(seconds=window))
    else:
        a.ops.append((1, dep, 50000.0))
    a.check(W1, t + D(minutes=5), t + D(hours=2))
    assert a.score(W1) is None                                         # 没连着：不排名
    a.rebind(5500.0); a.check(W1, t + D(hours=2, minutes=3))
    assert a.score(W1) is None                                         # 成交还没补完：也不排名
    a.cash(t + D(hours=1), -50000.0, seen=t + D(hours=2, minutes=4)); a.caught_up()
    a.check(W1, t + D(hours=2, minutes=5), t + D(hours=3))
    assert a.score(W1) == (round(5000 / 50500, 4), 5)


def test_split_withdrawals_after_an_unbound_deposit(a):
    ensure_baselines(a.db, W1, T1); t = T1 + D(days=1); a.check(W1, t); a.unbind(t + D(seconds=30))
    a.open(10, t + D(minutes=2)); a.close(10, 1000.0, t + D(minutes=30))
    a.check(W1, t + D(minutes=5), t + D(hours=3))
    a.rebind(5500.0)
    a.ops = [(1, t + D(minutes=1), 50000.0)] + [(2 + i, t + D(hours=1, minutes=i), -5000.0) for i in range(9)]
    a.cash(t + D(hours=2), -5000.0, seen=t + D(hours=3)); a.caught_up()
    a.check(W1, t + D(hours=3, minutes=5), t + D(hours=4))
    assert a.score(W1) == (round(5000 / 50500, 4), 5)


def test_deposit_kept_after_rebinding_is_dated_by_the_broker(a):
    """断开期间入金、绑回来时钱还在：从券商的时刻起算本金，不从绑回来那一刻。"""
    ensure_baselines(a.db, W1, T1); t = T1 + D(days=1); a.check(W1, t); a.unbind(t + D(seconds=30))
    a.open(10, t + D(minutes=3)); a.close(10, 1000.0, t + D(hours=5))
    a.check(W1, t + D(minutes=5), t + D(hours=9))
    a.rebind(55500.0); a.cash(t + D(minutes=1), 50000.0, seen=t + D(hours=9)); a.caught_up()
    a.check(W1, t + D(hours=9, minutes=5))
    assert a.score(W1) == (round(5000 / 50500, 4), 5)


def test_loss_closed_while_unbound_for_days_counts_once_back(a):
    """解绑藏亏损：绑回来、补完成交后照实计入，也不会当成出金。"""
    ensure_baselines(a.db, W1, T1); t = T1 + D(hours=2); a.check(W1, t)
    a.open(10, t); a.close(10, 50.0, t + D(hours=1)); a.balance(750.0); a.check(W1, t + D(hours=1, minutes=5))
    a.open(99, t + D(hours=2), n=1); a.unbind(t + D(hours=3)); a.check(W1, t + D(hours=4))
    a.rebind(150.0); a.check(W1, t + D(days=3)); assert a.score(W1) is None
    a.close(99, -600.0, t + D(days=1), n=1); a.caught_up(); a.check(W1, t + D(days=3, minutes=5))
    assert a.score(W1) == (-0.7, 6)
    assert a.db.query(PeriodBaseline).one().adjust == 0


def test_hedge_across_the_period_end_wins_nothing(a):
    ensure_baselines(a.db, W1, T1); t = T2 - D(hours=30)
    a.open(10, t); a.open(20, t)
    a.gw[LG] = {**{10 + i: 1000.0 for i in range(5)}, **{20 + i: -1000.0 for i in range(5)}}
    ensure_baselines(a.db, W2, T2 + D(minutes=1)); asyncio.run(capture_open_losses(now=T2 + D(minutes=5)))
    a.close(10, 1000.0, T2 + D(hours=5)); a.close(20, -1000.0, T2 + D(hours=5))
    a.check(W2, T2 + D(hours=5, minutes=5))
    assert a.score(W1) is None and a.score(W2) == (0.0, 10)


@pytest.mark.parametrize("withdrawn_at", [T2 - D(hours=3), T2 + D(seconds=30)])
def test_withdrawing_around_the_start_with_positions_open(a, withdrawn_at):
    """5 万本金开仓，期末前（或新一期刚开始、还没拍起始余额时）提走，新一期平仓：仍按 5 万算。"""
    a.balance(50000.0); ensure_baselines(a.db, W1, T1); a.open(10, T2 - D(hours=30))
    a.balance(500.0); a.cash(withdrawn_at, -49500.0)
    if withdrawn_at < T2:
        a.check(W1, withdrawn_at + D(minutes=5))
    ensure_baselines(a.db, W2, T2 + D(minutes=1))
    a.close(10, 1000.0, T2 + D(minutes=30)); a.balance(5500.0); a.check(W2, T2 + D(minutes=35))
    assert a.score(W2) == (0.1, 5)


def test_closes_before_the_opening_snapshot_are_counted_once(a):
    """期初到拍起始余额之间平掉的单：算新的一期（以前两期都不算），本金就是新的起始余额。"""
    ensure_baselines(a.db, W1, T1); a.open(10, T2 - D(hours=4)); a.close(10, 30.0, T2 + D(minutes=2))
    a.balance(650.0); ensure_baselines(a.db, W2, T2 + D(minutes=4))
    asyncio.run(capture_open_losses(now=T2 + D(minutes=5))); a.check(W1, T2 + D(minutes=5)); a.check(W2, T2 + D(minutes=5))
    assert a.score(W1) is None and a.score(W2) == (round(150 / 650, 4), 5)


def test_new_account_is_scored_from_its_own_snapshot(a):
    """这一期才加入的账号：拍起始余额之前平掉的不算。"""
    joined = T2 + D(days=1)
    a.open(10, joined - D(hours=2)); a.close(10, 30.0, joined - D(hours=1))
    ensure_baselines(a.db, W2, joined)
    assert a.score(W2) is None


def test_honest_carried_positions_keep_their_score(a):
    """没有出入金：跨期持仓、上一期有盈有亏，新一期仍按新的起始余额算，和以前一样。"""
    a.balance(1000.0); ensure_baselines(a.db, W1, T1)
    a.open(30, T1 + D(days=1)); a.close(30, -40.0, T1 + D(days=2)); a.balance(800.0); a.check(W1, T1 + D(days=3))
    a.open(10, T2 - D(hours=30))
    ensure_baselines(a.db, W2, T2 + D(minutes=1)); asyncio.run(capture_open_losses(now=T2 + D(minutes=5)))
    a.close(10, 16.0, T2 + D(hours=5)); a.balance(880.0); a.check(W2, T2 + D(hours=5, minutes=5))
    assert a.score(W1) == (-0.2, 5) and a.score(W2) == (0.1, 5)


def test_unbinding_after_the_period_is_settled_changes_nothing(a):
    ensure_baselines(a.db, W1, T1); a.open(10, T1 + D(days=1)); a.close(10, 10.0, T1 + D(days=2)); a.balance(550.0)
    a.check(W1, T1 + D(days=2, minutes=5)); asyncio.run(capture_open_losses(now=T2 + D(minutes=5)))
    before = a.score(W1); a.unbind(T2 + D(hours=1))
    assert before == (0.1, 5) and a.score(W1) == before


def test_late_return_books_only_what_the_broker_confirms(a):
    """到期时没连着、两小时后回来：期内入金照补，期后的出入金不混进来，重复跑也不重复记。"""
    ensure_baselines(a.db, W1, T1); t = T2 - D(hours=5); a.check(W1, t); a.unbind(t + D(seconds=30))
    a.open(10, t + D(minutes=5)); a.close(10, 1000.0, t + D(hours=1))
    a.check(W1, T2 + D(minutes=5), T2 + D(minutes=25))
    a.rebind(56500.0); a.cash(t + D(minutes=2), 50000.0, seen=T2 + D(hours=2))
    a.cash(T2 + D(hours=1), 1000.0, seen=T2 + D(hours=2)); a.caught_up()
    for m in (5, 10, 15):
        at = T2 + D(hours=2, minutes=m)
        asyncio.run(capture_open_losses(now=at)); a.check(W1, at)
    assert a.score(W1) == (round(5000 / 50500, 4), 5)
    assert a.db.query(PeriodBaseline).one().adjust == 50000.0


def test_withdrawal_after_the_end_is_not_booked_into_it(a):
    ensure_baselines(a.db, W1, T1); a.open(10, T1 + D(days=1)); a.close(10, 10.0, T1 + D(days=2)); a.balance(550.0)
    a.check(W1, T2 - D(minutes=3)); a.balance(2550.0); a.cash(T2 + D(minutes=1), 2000.0); a.check(W1, T2 + D(minutes=5))
    assert a.score(W1) == (0.1, 5) and a.db.query(PeriodBaseline).one().adjust == 0
