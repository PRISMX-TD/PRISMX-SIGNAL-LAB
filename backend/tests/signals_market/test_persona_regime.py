"""开仓时的行情：顺势 / 逆势 / 盘整（数据不够时单列）（services/persona/regime.py）。"""
import math
from datetime import datetime, timedelta, timezone

from app.models import Candle
from app.services.persona import engine, regime
from app.services.persona.positions import Position

H1, H4 = 3600, 14400
CHOP = 300


def _chop(i):
    return 100 + 3 * math.sin(i * 1.3)


def _closes(tail_fn, tail_n=40, chop=CHOP):
    """前段大幅震荡（斜率、带宽的基准），后段交给 tail_fn。/ Wide chop as the baseline, then tail_fn."""
    return [_chop(i) for i in range(chop)] + [tail_fn(i) for i in range(tail_n)]


def _climb(i):
    return 100 + 0.8 * (i + 1)


def _fall(i):
    return 100 - 0.8 * (i + 1)


def _flat(i):
    return 100 + 0.05 * math.sin(i)


def _series(closes, t0=0, sec=H1):
    return regime.Series([(t0 + i * sec, c + 0.2, c - 0.2, c) for i, c in enumerate(closes)], sec)


def _after(n, t0=0, sec=H1):
    return t0 + n * sec + 1


def test_steady_climb_is_up_trend():
    c = _closes(_climb)
    assert _series(c).classify(_after(len(c))) == ("trend", 1)


def test_steady_fall_is_down_trend():
    c = _closes(_fall)
    assert _series(c).classify(_after(len(c))) == ("trend", -1)


def test_flat_squeeze_is_range():
    c = _closes(_flat)
    assert _series(c).classify(_after(len(c)))[0] == "range"


def test_single_spike_is_not_trend():
    """一根大 K 线把均线推上去，但收盘没有持续站在均线一侧 → 不算趋势。
    One big bar lifts the average but closes don't hold one side."""
    c = _closes(lambda i: 100 + (8 if i == 30 else 0) + 3 * math.sin((CHOP + i) * 1.3), tail_n=36)
    assert _series(c).classify(_after(len(c)))[0] == "range"


def test_too_few_bars_is_nodata():
    s = _series([100 + i for i in range(100)])
    assert s.classify(_after(100)) == ("nodata", 0)


def test_no_lookahead_uses_only_closed_bars():
    c = _closes(_flat) + [100 + 5 * i for i in range(10)]
    assert _series(c).classify(_after(CHOP + 40))[0] == "range"


def test_stale_data_is_nodata():
    c = _closes(_climb)
    assert _series(c).classify(_after(len(c)) + 10 * 86400) == ("nodata", 0)


def test_timeframe_by_hold():
    assert regime.timeframe_for(600)[0] == "5"
    assert regime.timeframe_for(3 * 3600)[0] == "60"
    assert regime.timeframe_for(3 * 86400)[0] == "240"


# ---------------------------------------------------------------- 落库 + 大周期确认 / with the DB
T_OPEN = 1_790_000_000 - 1_790_000_000 % H4


def _seed(db, symbol, interval, sec, closes):
    t0 = T_OPEN - len(closes) * sec
    for i, c in enumerate(closes):
        db.add(Candle(symbol=symbol, interval=interval, t=t0 + i * sec, o=c, h=c + 0.2, l=c - 0.2, c=c))


def _pos(i, side, hold=3 * 3600, symbol="XAUUSD.s", profit=10.0):
    o = datetime.fromtimestamp(T_OPEN + 1, tz=timezone.utc).replace(tzinfo=None)
    return Position(login="1", ticket=i, symbol=symbol, side=side, volume=0.1, weighted_volume=0.1,
                    open_at=o, close_at=o + timedelta(seconds=hold), profit=profit, source="chart")


def test_with_and_against_trend(db_session):
    _seed(db_session, "XAUUSD", "60", H1, _closes(_climb))
    _seed(db_session, "XAUUSD", "240", H4, _closes(_climb))
    db_session.commit()
    ps = [_pos(1, "BUY"), _pos(2, "SELL", profit=-5), _pos(3, "BUY", symbol="EURGBP.s"),
          _pos(4, "BUY", hold=600)]   # M5 没数据 / no M5 bars
    r = regime.position_regimes(db_session, ps)
    assert r == {("1", 1): "with", ("1", 2): "against", ("1", 3): "nodata", ("1", 4): "nodata"}
    br = engine.breakdowns(ps, r)["regime"]
    assert [b["key"] for b in br] == ["with", "against", "nodata"]


def test_higher_timeframe_opposite_makes_range(db_session):
    _seed(db_session, "XAUUSD", "60", H1, _closes(_climb))
    _seed(db_session, "XAUUSD", "240", H4, _closes(_fall))
    db_session.commit()
    assert regime.position_regimes(db_session, [_pos(1, "BUY")]) == {("1", 1): "range"}


def test_breakdowns_without_regimes_has_no_regime_key():
    assert "regime" not in engine.breakdowns([])


def test_higher_timeframe_missing_does_not_veto(db_session):
    _seed(db_session, "XAUUSD", "60", H1, _closes(_climb))
    db_session.commit()
    assert regime.position_regimes(db_session, [_pos(1, "SELL")]) == {("1", 1): "against"}
