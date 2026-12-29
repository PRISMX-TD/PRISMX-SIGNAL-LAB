"""比赛里钻空子的手法（2026-12-29 复现过的）：成绩算法不变，但都要标黄、挡住结算，等人看过。
老实参赛的不能被误标。Known competition tricks: scores stay as they are, but settlement waits for review."""
import asyncio
import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace as NS

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.services.gamification.competitions.flags as flags_mod
from app.models import (
    ActivityEvent, ClosedTrade, Competition, CompetitionParticipant, MT5Account, Order, PeriodBaseline, User)
from app.services import gateway_client
from app.services.gamification import competitions as C
from app.services.gamification.boards.broker_ops import record_balance_ops
from app.services.gateway_binding import log_unbind, mark_removed, restore_removed

REAL_MISSING = flags_mod._end_snapshot_missing
UTC, D = timezone.utc, timedelta
S = datetime(2026, 9, 7, tzinfo=UTC); E = S + D(days=5)


def H(**k):
    return S + D(**k)


class World:
    def __init__(w, db, mp):
        w.db, w.pos, w.n, w.funds, w.ops = db, {}, 0, {}, {}

        async def positions(login, timeout=None):
            return w.pos.get(str(login), []), ""

        async def account(login, timeout=None):
            f = w.funds.get(str(login))
            return NS(balance=f[0], equity=f[1]) if f else None
        mp.setattr(gateway_client, "get_positions", positions)
        mp.setattr(gateway_client, "get_account", account)
        mp.setattr(C.entry, "read_live_funds", lambda a: (float(a.balance), float(a.equity)))
        w.admin = User(email="ad@t.co", api_token="ad", role="admin"); db.add(w.admin)
        w.c = Competition(name="X", metric="return_pct", enrollment="signup", status="upcoming", track="real",
                          starts_at=S, ends_at=E, reg_opens_at=S - D(days=5), reg_closes_at=E,
                          min_baseline_usd=500, max_baseline_usd=1000, min_trades=1)
        db.add(w.c); db.commit()
        # 对照：老实参赛的人，任何情况下都不该被标 / an honest entry that must never be flagged
        w.good = w.user("7002"); w.reg(w.good, "7002", H(hours=-1))
        w.trade(w.good, "7002", 100.0, H(hours=2), H(hours=3)); w.bal("7002", 1100.0)

    def user(w, login, bal=1000.0):
        u = User(email=login + "@t.co", api_token=login); w.db.add(u); w.db.commit()
        w.db.add(MT5Account(user_id=u.id, login=login, server="", source="gateway", balance=bal, equity=bal,
                            trade_mode=2)); w.db.commit()
        w.funds[login] = (bal, bal)
        return u

    def acct(w, login):
        return w.db.query(MT5Account).filter_by(login=login).one()

    def bal(w, login, b, eq=None):
        a = w.acct(login); a.balance, a.equity = b, b if eq is None else eq
        w.funds[login] = (b, a.equity); w.db.commit()

    def reg(w, u, login, at):
        C.register_participant(w.db, w.c, u, login, at)

    def order(w, u, login, at, vol=1.0, side="BUY"):
        w.n += 1; t = 1000 + w.n
        w.db.add(Order(user_id=u.id, client_order_id=f"o{t}", symbol="XAUUSD", side=side, volume=vol, action="ORDER",
                       status="FILLED", mt5_login=login, mt5_ticket=t, mt5_position=t, trade_mode=2, created_at=at))
        w.db.commit()
        return t

    def close(w, u, login, t, profit, at, vol=1.0):
        w.db.add(ClosedTrade(user_id=u.id, mt5_login=login, symbol="XAUUSD", side="BUY", close_volume=vol,
                             close_price=1, profit=profit, position_ticket=t, deal_ticket=t * 10, closed_at=at,
                             verified=True)); w.db.commit()

    def trade(w, u, login, profit, opened, closed):
        t = w.order(u, login, opened); w.close(u, login, t, profit, closed)
        return t

    def cash(w, u, login, at, amount, seen=None):
        ops = w.ops.setdefault(login, []); ops.append((len(ops) + 1, at, amount))
        record_balance_ops(u.id, login, ops, now=seen or at)

    def unbind(w, u, login, at):
        a = w.acct(login); log_unbind(w.db, a, u.id); mark_removed(w.db, a); a.revoked_at = at
        w.db.query(ActivityEvent).filter_by(mt5_login=login).update({"created_at": at}); w.db.commit()

    def rebind(w, login, b):
        a = w.acct(login); restore_removed(a); a.catchup_from = None; w.bal(login, b)

    def tick(w, at):
        C.advance_competition_statuses(w.db, at); C.snapshot_competitions(w.db, at)
        asyncio.run(C.capture_end_positions(now=at)); w.db.expire_all()

    def finish(w):
        """走到结束后，返回 7001 的标记；标了黄的必须结算不了。"""
        w.tick(E + D(minutes=1)); w.tick(E + D(minutes=2)); w.db.expire_all()
        kinds = {f["login"]: f["kinds"] for f in C.competition_integrity(w.db, w.c)["flags"]}
        assert "7002" not in kinds
        parts = w.db.query(CompetitionParticipant).filter_by(competition_id=w.c.id).all()
        details = C.participant_details(w.db, w.c, parts)
        for p in parts:                                              # 名单和结算闸门说法一致
            assert details[p.id]["cashflowFlagged"] == ("cashflowFlagged" in kinds.get(p.mt5_login, []))
        if "7001" in kinds:
            with pytest.raises(HTTPException):
                C.settle_competition(w.db, w.c, w.admin.id, now=E + D(hours=25))
        else:
            C.settle_competition(w.db, w.c, w.admin.id, now=E + D(hours=25))
        return kinds.get("7001", [])


@pytest.fixture
def w(monkeypatch):
    import app.core.database as dbmod
    from app.core.database import Base
    monkeypatch.setattr(flags_mod, "_end_snapshot_missing", REAL_MISSING)
    eng = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(eng)
    Ses = sessionmaker(bind=eng, autocommit=False, autoflush=False)
    monkeypatch.setattr(dbmod, "SessionLocal", Ses)
    db = Ses()
    yield World(db, monkeypatch)
    db.close(); eng.dispose()


def test_honest_entries_settle_without_flags(w):
    u = w.user("7001"); w.reg(u, "7001", H(hours=-1))
    w.trade(u, "7001", -300.0, H(hours=2), H(hours=9)); w.bal("7001", 700.0); w.tick(H(hours=10))
    assert w.finish() == []


@pytest.mark.parametrize("back", [H(hours=30), E - D(minutes=5)])
def test_deposit_and_withdrawal_while_unbound(w, back):
    u = w.user("7001"); w.reg(u, "7001", H(hours=-1)); w.tick(H(hours=4))
    t = w.order(u, "7001", H(hours=4, minutes=30), vol=10); w.unbind(u, "7001", H(hours=5))
    for h in (6, 20):
        w.tick(H(hours=h))
    w.cash(u, "7001", H(hours=6), 50000.0, seen=back); w.cash(u, "7001", H(hours=20), -50000.0, seen=back)
    w.close(u, "7001", t, 10000.0, H(hours=10), vol=10); w.rebind("7001", 11000.0); w.tick(back + D(minutes=1))
    assert set(w.finish()) >= {"cashflowFlagged", "accountRevoked"}


def test_unbound_over_the_end_to_hide_an_open_loss(w):
    u = w.user("7001"); w.reg(u, "7001", H(hours=-1)); w.trade(u, "7001", 200.0, H(hours=2), H(hours=3))
    w.bal("7001", 1200.0, 1240.0); t = w.order(u, "7001", E - D(hours=5)); w.tick(E - D(hours=4))
    w.unbind(u, "7001", E - D(hours=3)); w.funds["7001"] = (1200.0, 300.0); w.tick(E + D(minutes=1))
    w.rebind("7001", 1200.0); w.close(u, "7001", t, -900.0, E + D(minutes=10))
    assert set(w.finish()) >= {"accountRevoked"}


def test_unbinding_after_the_end_snapshot_is_fine(w):
    """结束持仓已经记下，之后解绑又绑回来：不影响成绩，不标。"""
    u = w.user("7001"); w.reg(u, "7001", H(hours=-1)); w.trade(u, "7001", 50.0, H(hours=2), H(hours=3))
    w.bal("7001", 1050.0); w.tick(H(hours=4)); w.tick(E + D(minutes=1)); w.tick(E + D(minutes=2))
    w.unbind(u, "7001", E + D(hours=1)); w.rebind("7001", 1050.0)
    assert w.finish() == []


def test_end_snapshot_from_last_known_data_is_flagged(w):
    u = w.user("7001"); w.reg(u, "7001", H(hours=-1)); w.trade(u, "7001", 50.0, H(hours=2), H(hours=3))
    w.bal("7001", 1050.0); w.tick(H(hours=4)); w.tick(E + D(minutes=1))
    p = w.db.query(CompetitionParticipant).filter_by(mt5_login="7001").one()
    p.end_positions = json.dumps({**json.loads(p.end_positions), "lastKnown": True}); w.db.commit()
    assert w.finish() == ["noEndSnapshot"]


def test_floating_profit_carried_into_signup(w):
    u = w.user("7001", 10000.0); a = w.order(u, "7001", H(hours=-9), vol=10)
    b = w.order(u, "7001", H(hours=-9), vol=10, side="SELL"); w.close(u, "7001", b, -9000.0, H(hours=-2), vol=10)
    w.bal("7001", 1000.0, 10000.0); w.reg(u, "7001", H(hours=-1))
    w.close(u, "7001", a, 9000.0, H(minutes=-30), vol=10); w.bal("7001", 10000.0); w.tick(H(minutes=1))
    w.trade(u, "7001", 1500.0, H(hours=2), H(hours=3)); w.bal("7001", 11500.0); w.tick(H(hours=4))
    assert "cashflowFlagged" in w.finish()


@pytest.mark.parametrize("grown,flagged", [(4000.0, True), (-300.0, True), (30.0, False)])
def test_capital_changed_between_signup_and_start(w, grown, flagged):
    u = w.user("7001"); w.reg(u, "7001", S - D(days=4)); w.trade(u, "7001", grown, S - D(days=3), S - D(days=2))
    w.bal("7001", 1000.0 + grown); w.tick(H(minutes=1)); w.trade(u, "7001", 90.0, H(hours=2), H(hours=3))
    w.bal("7001", 1090.0 + grown); w.tick(H(hours=4))
    assert ("cashflowFlagged" in w.finish()) is flagged


def test_hedge_leg_opened_before_the_start_held_past_the_end(w):
    u = w.user("7001"); w.reg(u, "7001", H(hours=-2)); old = w.order(u, "7001", H(hours=-1), side="SELL")
    w.tick(H(minutes=1)); w.trade(u, "7001", 800.0, H(minutes=2), E - D(hours=1)); w.bal("7001", 1800.0, 1000.0)
    w.pos["7001"] = [NS(ticket=old, profit=-800.0)]; w.tick(E - D(minutes=30))
    assert "cashflowFlagged" in w.finish()


def test_manual_hedge_leg_closed_in_the_last_seconds(w):
    u = w.user("7001"); w.reg(u, "7001", H(hours=-1)); t = w.order(u, "7001", E - D(hours=2)); w.tick(E - D(seconds=30))
    w.close(u, "7001", t, 800.0, E - D(seconds=20))                    # 手动开的反向单亏 800 也一起平了
    assert "cashflowFlagged" in w.finish()


def test_many_small_top_ups(w):
    """手动对冲亏 95、补存 95，来回十次：每次都不到比例，合计算。"""
    u = w.user("7001"); w.reg(u, "7001", H(hours=-1)); b = 1000.0
    for i in range(10):
        at = H(hours=2 + i * 2); w.trade(u, "7001", 95.0, at, at + D(minutes=10)); w.tick(at + D(minutes=11))
        b += 95.0; w.bal("7001", b); w.cash(u, "7001", at + D(minutes=40), 95.0); w.tick(at + D(minutes=41))
    assert "cashflowFlagged" in w.finish()


def test_no_cash_moves_books_nothing(w):
    u = w.user("7001"); w.reg(u, "7001", H(hours=-1)); w.trade(u, "7001", 300.0, H(hours=2), H(hours=3))
    w.bal("7001", 1300.0)
    for h in range(4, 120, 12):
        w.tick(H(hours=h))
    assert w.finish() == []
    assert all(not b.adjust and not json.loads(b.flows or "[]") for b in w.db.query(PeriodBaseline))
