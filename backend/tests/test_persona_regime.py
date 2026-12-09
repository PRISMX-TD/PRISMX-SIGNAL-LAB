"""开仓时趋势 / 盘整的判断（services/persona/regime.py）。/ Trend vs range at entry."""
import math
from datetime import datetime, timedelta, timezone

from app.models import Candle
from app.services.persona import engine, regime
from app.services.persona.positions import Position

H1 = 3600
T_START = 1_760_000_000 - 1_760_000_000 % H1


def _bars(n, price_fn, t0=T_START, sec=H1):
    out = []
    for i in range(n):
        c = price_fn(i)
        out.append((t0 + i * sec, c + 0.5, c - 0.5, c))
    return out


def _noisy_then(n_noise, tail_fn, tail_n):
    """前段大幅震荡（把带宽基准撑高），后段交给 tail_fn。/ Wide chop first, then tail_fn."""
    noise = lambda i: 100 + 3 * math.sin(i * 1.3)
    return [noise(i) for i in range(n_noise)] + [tail_fn(i) for i in range(tail_n)]


def _series(closes, sec=H1):
    return regime.Series([(T_START + i * sec, c + 0.2, c - 0.2, c) for i, c in enumerate(closes)], sec)


def _open_after(n, sec=H1):
    return T_START + n * sec + 1


def test_steady_climb_is_trend():
    closes = _noisy_then(150, lambda i: 100 + 0.8 * i, 40)
    s = _series(closes)
    assert s.classify(_open_after(len(closes))) == "trend"


def test_flat_squeeze_is_range():
    closes = _noisy_then(150, lambda i: 100 + 0.05 * math.sin(i), 40)
    s = _series(closes)
    assert s.classify(_open_after(len(closes))) == "range"


def test_too_few_bars_is_unclear():
    s = _series([100 + i for i in range(50)])
    assert s.classify(_open_after(50)) == "unclear"


def test_no_lookahead_uses_only_closed_bars():
    """开仓那根还没收完，不算进去：平稳段之后才突然拉升，开仓时仍是盘整。
    The bar still forming at entry is ignored."""
    closes = _noisy_then(150, lambda i: 100 + 0.05 * math.sin(i), 40) + [100 + 5 * i for i in range(10)]
    s = _series(closes)
    assert s.classify(_open_after(190)) == "range"   # 只看到平稳段 / only the flat part is visible


def test_stale_data_is_unclear():
    closes = _noisy_then(150, lambda i: 100 + 0.8 * i, 40)
    s = _series(closes)
    assert s.classify(_open_after(len(closes)) + 10 * 86400) == "unclear"


def test_timeframe_by_hold():
    assert regime.timeframe_for(600)[0] == "5"
    assert regime.timeframe_for(3 * 3600)[0] == "60"
    assert regime.timeframe_for(3 * 86400)[0] == "240"


def _pos(i, open_ts, hold, symbol="XAUUSD.s", profit=10.0):
    o = datetime.fromtimestamp(open_ts, tz=timezone.utc).replace(tzinfo=None)
    return Position(login="1", ticket=i, symbol=symbol, side="BUY", volume=0.1, weighted_volume=0.1,
                    open_at=o, close_at=o + timedelta(seconds=hold), profit=profit, source="chart")


def test_position_regimes_reads_candles_and_strips_suffix(db_session):
    closes = _noisy_then(150, lambda i: 100 + 0.8 * i, 40)
    for i, c in enumerate(closes):
        db_session.add(Candle(symbol="XAUUSD", interval="60", t=T_START + i * H1, o=c, h=c + 0.2, l=c - 0.2, c=c))
    db_session.commit()
    ts = _open_after(len(closes))
    ps = [_pos(1, ts, 3 * 3600), _pos(2, ts, 3 * 3600, symbol="EURGBP.s", profit=-5),
          _pos(3, ts, 600)]   # M5 没数据 / no M5 bars
    r = regime.position_regimes(db_session, ps)
    assert r == {("1", 1): "trend", ("1", 2): "unclear", ("1", 3): "unclear"}
    br = engine.breakdowns(ps, r)["regime"]
    assert [b["key"] for b in br] == ["trend", "unclear"]
    assert br[0]["trades"] == 1 and br[0]["wins"] == 1


def test_breakdowns_without_regimes_has_no_regime_key():
    assert "regime" not in engine.breakdowns([])
