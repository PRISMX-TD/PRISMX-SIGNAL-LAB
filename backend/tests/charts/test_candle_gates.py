"""candle_store 四道闸门的回归测试。

**为什么要测。** 这是全仓库启发式最多、生产事故最多的模块（EA 时钟偏 11 小时、
周末重放伪造 K 线污染回测、时区换算错位 30 万行、休市冻结报价），此前却没有
任何测试 import 它。每道闸门对应过一次真实事故，这里逐一钉住：

  ① 周期网格：时间戳不在 gcd(周期, 半小时) 网格上 → 拒（半小时时区的小时线要放行）；
  ② 收盘判定：绝对时钟 或 同批有晚一整周期的邻居 → 算收盘（抗 EA 时钟快 11 小时）；
  ③ 周末窗口：周五至周日纽约 17:00 拒（夏令时 21:00 UTC、冬令时 22:00 UTC），BTCUSD/ETHUSD 豁免；
  ④ 价格停滞：连续 6 根收盘价不动，从第 6 根起丢尾段，库里的前序收盘价要接上；
  ⑤ 重放副本：OHLCV 五字段与回看窗口内某根全等 → 拒，平坦 bar 豁免，volume 必须参与。

外加：include_forming 只放宽收盘判定、persist 去重、M1 清理不碰其它周期。

Regression tests for the four candle gates. The module has more heuristics and
more production incidents than any other (EA clock 11h ahead, weekend replay
corrupting backtests, 300k misaligned rows, frozen quotes) and had zero tests.
"""
from datetime import datetime, timedelta, timezone

import pytest

from app.models import Candle
from app.services import candle_store as cs

SYM = "XAUUSD"


@pytest.fixture(autouse=True)
def _clear_windows():
    """每个用例一套内存 SQLite，candle_store 的内存窗口也得跟着换。
    One database per test, so the in-memory candle windows must reset too."""
    cs.reset_windows_for_tests()
    yield
    cs.reset_windows_for_tests()


def _ts(y, mo, d, h=0, mi=0):
    return int(datetime(y, mo, d, h, mi, tzinfo=timezone.utc).timestamp())


def _bar(t, o=2000.0, h=2005.0, l=1995.0, c=2002.0, v=100):
    return {"t": t, "o": o, "h": h, "l": l, "c": c, "v": v}


def _seed(db, interval, bars, symbol=SYM):
    """绕过 candle_store 直接往库里写行，模拟"别的写者"。窗口只镜像本进程经
    persist_closed_bars 写的行，所以这里写完顺手把窗口清掉，下次使用时重新从库加载。
    Writes rows behind candle_store's back (another writer). The window only mirrors
    rows persisted through persist_closed_bars, so reset it to reload from the DB."""
    for b in bars:
        db.add(Candle(symbol=symbol, interval=interval, t=b["t"],
                      o=b["o"], h=b["h"], l=b["l"], c=b["c"], v=b.get("v", 0)))
    db.commit()
    cs.reset_windows_for_tests()


# 2026-07-22 是周三，远在过去，收盘判定不受干扰 / a Wednesday well in the past
WED = _ts(2026, 7, 22, 10, 0)


def _walk(start, n, seconds, step=0.5):
    """n 根价格单调上行的 bar，互不重复。"""
    return [_bar(start + i * seconds, o=2000 + i * step, h=2001 + i * step,
                 l=1999 + i * step, c=2000.3 + i * step, v=100 + i) for i in range(n)]


# ---- ① 周期网格 / interval grid -----------------------------------------------------

def test_grid_seconds_is_gcd_with_half_hour():
    assert cs._grid_seconds(60) == 60
    assert cs._grid_seconds(300) == 300
    assert cs._grid_seconds(900) == 900
    assert cs._grid_seconds(3600) == 1800
    assert cs._grid_seconds(4 * 3600) == 1800
    assert cs._grid_seconds(86400) == 1800


def test_grid_rejects_off_grid_bars_but_keeps_half_hour_broker(db_session):
    good = _bar(WED)                       # 整点
    half = _bar(WED + 1800, c=2003, v=101)  # GMT+5:30 券商的小时线换算后落在 :30（OHLCV 不同，免得撞重放闸门）
    bad = _bar(WED + 3600 + 60, c=2004, v=102)  # 换算错位一分钟
    got = cs.filter_tradeable_bars(db_session, SYM, "60", [bad, half, good])
    assert [b["t"] for b in got] == [WED, WED + 1800]


def test_grid_rejects_minute_misalignment_on_five_minute(db_session):
    got = cs.filter_tradeable_bars(db_session, SYM, "5", [_bar(WED + 60), _bar(WED + 300)])
    assert [b["t"] for b in got] == [WED + 300]


def test_unknown_interval_or_empty_returns_nothing(db_session):
    assert cs.filter_tradeable_bars(db_session, SYM, "7", [_bar(WED)]) == []
    assert cs.filter_tradeable_bars(db_session, SYM, "60", []) == []


# ---- ② 收盘判定 / closed-or-forming -----------------------------------------------

def test_forming_bar_dropped_unless_include_forming(db_session):
    now = int(datetime.now(timezone.utc).timestamp())
    cur = now - now % 3600                              # 本小时（仍在形成）
    prev = cur - 3600
    # 用周三风格的时间避免撞上周末：若现在恰好是周末，换成 BTCUSD 豁免品种
    sym = "BTCUSD"
    got = cs.filter_tradeable_bars(db_session, sym, "60", [_bar(prev), _bar(cur, h=2010, c=2003)])
    assert [b["t"] for b in got] == [prev]
    got2 = cs.filter_tradeable_bars(db_session, sym, "60", [_bar(prev), _bar(cur, h=2010, c=2003)],
                                    include_forming=True)
    assert [b["t"] for b in got2] == [prev, cur]


def test_fast_feed_clock_still_closes_bars_with_later_neighbour(db_session):
    """EA 时钟快 11 小时：整批都在"未来"，但批内有晚一整周期的邻居的 bar 算收盘。
    只有最新那根（没有邻居）被拒，而不是整批清空——这是 2026-07-21 M1 三天不增长
    事故的根因之一。"""
    now = int(datetime.now(timezone.utc).timestamp())
    base = now + 11 * 3600
    base -= base % 60
    bars = [_bar(base, c=1.0), _bar(base + 60, c=2.0, h=3.0), _bar(base + 120, c=3.0, h=4.0)]
    got = cs.filter_tradeable_bars(db_session, "BTCUSD", "1", bars)
    assert [b["t"] for b in got] == [base, base + 60]


def test_batch_with_only_forming_bar_returns_empty(db_session):
    now = int(datetime.now(timezone.utc).timestamp())
    cur = now - now % 60
    assert cs.filter_tradeable_bars(db_session, "BTCUSD", "1", [_bar(cur)]) == []


# ---- ③ 周末窗口 / weekend window ---------------------------------------------------

@pytest.mark.parametrize("when, closed", [
    ((2026, 7, 24, 20, 59), False),   # 周五 20:59 还在交易
    ((2026, 7, 24, 21, 0), True),     # 周五 21:00 起休市
    ((2026, 7, 25, 12, 0), True),     # 周六
    ((2026, 7, 26, 20, 59), True),    # 周日 20:59 未开
    ((2026, 7, 26, 21, 0), False),    # 周日 21:00 开盘
    ((2026, 7, 27, 3, 0), False),     # 周一
])
def test_market_closed_window(when, closed):
    assert cs._is_market_closed(_ts(*when), SYM) is closed


@pytest.mark.parametrize("when, closed", [
    ((2026, 11, 20, 21, 30), False),  # 冬令时周五 21:30 仍在交易（MC 收盘约 21:57）
    ((2026, 11, 20, 22, 0), True),    # 冬令时周五 22:00 起休市
    ((2026, 11, 22, 21, 30), True),   # 冬令时周日 21:30 未开
    ((2026, 11, 22, 22, 0), False),   # 冬令时周日 22:00 开盘
    ((2026, 3, 6, 21, 30), False),    # 3 月 8 日切夏令时之前的周五：冬令时
    ((2026, 3, 8, 21, 0), False),     # 切换当天（3 月第二个周日）已是夏令时 → 21:00 开
    ((2026, 10, 30, 21, 0), True),    # 11 月 1 日切回之前的周五：夏令时 21:00 收
    ((2026, 11, 1, 21, 30), True),    # 切回当天（11 月第一个周日）是冬令时 → 22:00 才开
])
def test_market_closed_window_follows_us_dst(when, closed):
    assert cs._is_market_closed(_ts(*when), SYM) is closed


def test_low_volume_repeat_is_not_a_replay(db_session):
    """2~3 跳的清淡 M1 自然会重复同一 OHLCV（2026-11-27 MC 对比，EURUSD 被误删 15 根）。"""
    thin = _bar(WED, o=1.09707, h=1.09707, l=1.09706, c=1.09706, v=2)
    other = _bar(WED + 60, o=1.0971, h=1.0972, l=1.0970, c=1.0971, v=3)
    again = dict(thin, t=WED + 120)
    got = cs.filter_tradeable_bars(db_session, "EURUSD", "1", [thin, other, again])
    assert [b["t"] for b in got] == [WED, WED + 60, WED + 120]


def test_crypto_trades_through_weekend():
    assert cs._is_market_closed(_ts(2026, 7, 25, 12, 0), "BTCUSD") is False
    assert cs._is_market_closed(_ts(2026, 7, 25, 12, 0), "ethusd") is False


def test_weekend_bars_rejected_for_fx_but_not_crypto(db_session):
    fri = _ts(2026, 7, 24, 20, 0)
    sat = _ts(2026, 7, 25, 12, 0)
    fx = cs.filter_tradeable_bars(db_session, SYM, "60", [_bar(fri), _bar(sat, c=2003, h=2006)])
    assert [b["t"] for b in fx] == [fri]
    btc = cs.filter_tradeable_bars(db_session, "BTCUSD", "60", [_bar(fri), _bar(sat, c=2003, h=2006)])
    assert [b["t"] for b in btc] == [fri, sat]


# ---- ④ 价格停滞 / stalled price -----------------------------------------------------

def test_stalled_tail_needs_six_equal_closes_and_drops_from_the_sixth():
    same = [_bar(i, c=5.0) for i in range(8)]
    # 第 6 根（索引 5）起判停滞：8 根里丢最后 3 根
    assert cs._stalled_tail_length(same, []) == 3
    # 5 根凑不够阈值，全部放行（休市初期与清淡盘无法区分）
    assert cs._stalled_tail_length(same[:5], []) == 0


def test_stalled_tail_uses_stored_closes_before_the_batch():
    batch = [_bar(i, c=5.0) for i in range(3)]
    # 库里已有 4 根相同收盘价：批内第 2 根成为第 6 根 → 丢 2 根
    assert cs._stalled_tail_length(batch, [5.0] * 4) == 2
    # 库里的最后一根价格不同 → 游程从批内重新数，3 根不够
    assert cs._stalled_tail_length(batch, [5.0, 5.0, 5.0, 4.0]) == 0


def test_stalled_run_resets_on_price_change():
    bars = [_bar(i, c=5.0) for i in range(5)] + [_bar(5, c=6.0)] + [_bar(6 + i, c=6.0) for i in range(3)]
    assert cs._stalled_tail_length(bars, []) == 0


def test_history_stall_drops_only_the_stalled_run(db_session):
    """历史回填（resume_after_stall）：停滞游程之后价格一动就放行，不再丢掉整批尾段。
    History seeding drops only the stalled run and resumes once the price moves."""
    moving = _walk(WED, 5, 60)
    frozen = [_bar(WED + (5 + i) * 60, o=1.0, h=1.1, l=0.9, c=0.95, v=20 + i) for i in range(12)]
    after = [dict(b, o=b["o"] + 50, h=b["h"] + 50, l=b["l"] + 50, c=b["c"] + 50) for b in _walk(WED + 17 * 60, 5, 60)]
    batch = moving + frozen + after
    live = cs.filter_tradeable_bars(db_session, "USDCHF", "1", batch)
    hist = cs.filter_tradeable_bars(db_session, "USDCHF", "1", batch, resume_after_stall=True)
    assert len(live) == 5 + 9                       # 实时：第 10 根起整批尾段丢掉
    assert [b["t"] for b in hist] == [b["t"] for b in moving + frozen[:9] + after]
    assert cs.persist_closed_bars(db_session, "USDCHF", "1", batch, resume_after_stall=True) == [b["t"] for b in hist]


def test_stalled_gate_integration_reads_previous_closes(db_session):
    stored = [_bar(WED - (5 - i) * 300, c=7.0, h=7.5, l=6.5, v=i) for i in range(5)]
    _seed(db_session, "5", stored)
    batch = [_bar(WED, c=7.0, h=7.5, l=6.5, v=50), _bar(WED + 300, c=7.0, h=7.5, l=6.5, v=51)]
    assert cs.filter_tradeable_bars(db_session, SYM, "5", batch) == []


def test_m1_stall_threshold_is_ten_so_thin_minutes_survive(db_session):
    """M1 放宽到 10 根（2026-11-27）：节假日晚上 EURUSD 真有 6~7 根 1 跳、收盘不变的 M1。
    M1 is relaxed to 10: thin holiday evenings print 6–7 unchanged one-tick M1 closes."""
    seven = [_bar(WED + i * 60, o=1.0969, h=1.0969, l=1.0969, c=1.0969, v=1) for i in range(7)]
    assert [b["t"] for b in cs.filter_tradeable_bars(db_session, "EURUSD", "1", seven)] == [b["t"] for b in seven]
    twelve = [_bar(WED + 3600 + i * 60, o=1.0969, h=1.0969, l=1.0969, c=1.0969, v=1) for i in range(12)]
    got = cs.filter_tradeable_bars(db_session, "EURUSD", "1", twelve)
    assert len(got) < 12   # 第 10 根起判停滞 / stalled from the 10th on


# ---- ⑤ 重放副本 / replayed copies ---------------------------------------------------

def test_replay_key_quantises_float_noise_and_includes_volume():
    a = _bar(1, o=4053.36, h=4055.70, l=4051.30, c=4055.12, v=1002)
    b = dict(a, o=4053.36 + 1e-9, t=2)
    assert cs._replay_key(a) == cs._replay_key(b)
    assert cs._replay_key(a) != cs._replay_key(dict(a, v=1003))
    assert cs._replay_key(a) != cs._replay_key(dict(a, c=4055.13))


def test_flat_bar_is_never_a_replay():
    flat = _bar(1, o=5, h=5, l=5, c=5, v=0)
    assert cs._is_replayed_duplicate(flat, {cs._replay_key(flat)}) is False


def test_replay_copy_of_stored_bar_rejected_but_different_volume_passes(db_session):
    real = _bar(WED - 900, o=4053.36, h=4055.70, l=4051.30, c=4055.12, v=1002)
    _seed(db_session, "15", [real])
    copy = dict(real, t=WED)                      # 同 OHLCV，新时间戳（周五收盘后的形态）
    near = dict(real, t=WED + 900, v=1003)        # 只差 volume → 真实行情
    got = cs.filter_tradeable_bars(db_session, SYM, "15", [copy, near])
    assert [b["t"] for b in got] == [WED + 900]


def test_replay_within_same_batch_rejected(db_session):
    a = _bar(WED, o=1.0, h=2.0, l=0.5, c=1.5, v=90)
    b = _bar(WED + 300, o=1.2, h=2.1, l=0.6, c=1.7, v=91)
    a_copy = dict(a, t=WED + 600)
    got = cs.filter_tradeable_bars(db_session, SYM, "5", [a, b, a_copy])
    assert [b_["t"] for b_ in got] == [WED, WED + 300]


def test_replay_baseline_respects_lookback_window(db_session):
    """H4 回看 26 小时：更早的原件不在基线里，同 OHLCV 的 bar 放行（不是重放）。"""
    old = _bar(WED - 30 * 3600, o=1.0, h=2.0, l=0.5, c=1.5, v=90)
    _seed(db_session, "240", [old])
    got = cs.filter_tradeable_bars(db_session, SYM, "240", [dict(old, t=WED)])
    assert [b["t"] for b in got] == [WED]
    recent = _bar(WED - 8 * 3600, o=1.0, h=2.0, l=0.5, c=1.5, v=90)
    _seed(db_session, "240", [recent])
    assert cs.filter_tradeable_bars(db_session, SYM, "240", [dict(old, t=WED + 4 * 3600)]) == []


# ---- 组合 / combined -----------------------------------------------------------------

def test_gate_order_grid_before_everything_and_result_sorted(db_session):
    bars = _walk(WED, 4, 300)
    shuffled = [bars[2], bars[0], _bar(WED + 30), bars[3], bars[1]]   # 一根错位混进去
    got = cs.filter_tradeable_bars(db_session, SYM, "5", shuffled)
    assert [b["t"] for b in got] == [b["t"] for b in bars]


def test_filter_both_splits_forming_from_closed(db_session):
    now = int(datetime.now(timezone.utc).timestamp())
    cur = now - now % 300
    bars = [_bar(cur - 600, c=1.0), _bar(cur - 300, c=2.0, h=3.0), _bar(cur, c=3.0, h=4.0)]
    cacheable, tradeable = cs.filter_tradeable_bars_both(db_session, "BTCUSD", "5", bars)
    assert [b["t"] for b in cacheable] == [cur - 600, cur - 300, cur]
    assert [b["t"] for b in tradeable] == [cur - 600, cur - 300]
    assert cs.filter_tradeable_bars_both(db_session, "BTCUSD", "5", []) == ([], [])


def test_persist_skips_existing_and_reports_new_timestamps(db_session):
    """返回的是新写入那几根的时间戳（升序），不是行数。

    策略判定要按"这一批到底哪几根是新的"逐根跑；只给个数的话，补空洞的批次里
    调用方只能猜"最新 N 根"，会把早就判过的老 bar 重复计入 bars_held。
    """
    bars = _walk(WED, 3, 60)
    _seed(db_session, "1", bars[:1])
    assert cs.persist_closed_bars(db_session, SYM, "1", bars) == [b["t"] for b in bars[1:]]
    assert cs.persist_closed_bars(db_session, SYM, "1", bars) == []
    assert db_session.query(Candle).filter_by(symbol=SYM, interval="1").count() == 3
    # prefiltered 直接落库，不再过闸门 / prefiltered bypasses the gates
    assert cs.persist_closed_bars(db_session, SYM, "1", [], prefiltered=[_bar(WED + 999)]) == [WED + 999]


def test_persist_rewrites_stored_bar_when_values_change(db_session, monkeypatch):
    """先写者不再赢（2026-11-27）：tick 模式落了一根少了最后一跳的 bar，之后 backfill 带着
    终值再来，要改写成终值；返回值不含它（不是新 bar），值没变时不写库也不换版本号。"""
    store = _fake_shared_state(monkeypatch)
    cur = _now_grid(60)
    bars = _walk(cur - 10 * 60, 3, 60)
    assert cs.persist_closed_bars(db_session, "BTCUSD", "1", bars, prefiltered=bars) == [b["t"] for b in bars]
    v1 = store[cs._version_key("BTCUSD", "1")]
    final = dict(bars[1], c=bars[1]["c"] + 0.01, h=bars[1]["h"] + 0.5, v=bars[1]["v"] + 3)
    assert cs.persist_closed_bars(db_session, "BTCUSD", "1", [bars[0], final, bars[2]],
                                  prefiltered=[bars[0], final, bars[2]]) == []
    row = db_session.query(Candle).filter_by(symbol="BTCUSD", interval="1", t=final["t"]).one()
    assert (row.c, row.h, row.v) == (final["c"], final["h"], final["v"])
    v2 = store[cs._version_key("BTCUSD", "1")]
    assert v2 != v1
    win = cs._window(db_session, "BTCUSD", "1")
    assert win.rows[final["t"]][0] == final["c"]
    assert cs._replay_key(bars[1]) not in win.t_by_key or final["t"] not in win.t_by_key[cs._replay_key(bars[1])]
    # 再推一遍同样的终值：什么都不变 / same final values again: nothing changes
    assert cs.persist_closed_bars(db_session, "BTCUSD", "1", [final], prefiltered=[final]) == []
    assert store[cs._version_key("BTCUSD", "1")] == v2


def test_persist_rewrites_rows_older_than_the_window(db_session):
    """窗口下界之前的行（历史回填）同样按值比较后改写。"""
    old_t = _ts(2026, 7, 1, 10, 0)
    _seed(db_session, "60", [_bar(old_t, c=2002.0)])
    fixed = _bar(old_t, c=2003.5, h=2006.0)
    assert cs.persist_closed_bars(db_session, SYM, "60", [fixed], prefiltered=[fixed]) == []
    row = db_session.query(Candle).filter_by(symbol=SYM, interval="60", t=old_t).one()
    assert (row.c, row.h) == (2003.5, 2006.0)


def test_cleanup_old_m1_touches_only_old_minute_bars(db_session):
    now = datetime.now(timezone.utc)
    old = int((now - timedelta(days=40)).timestamp())
    fresh = int((now - timedelta(days=5)).timestamp())
    _seed(db_session, "1", [_bar(old), _bar(fresh)])
    _seed(db_session, "5", [_bar(old)])
    assert cs.cleanup_old_m1(db_session, 30) == 1
    left = {(c.interval, c.t) for c in db_session.query(Candle)}
    assert left == {("1", fresh), ("5", old)}


def test_replay_baseline_is_sliced_by_each_batch_floor(db_session):
    """先来一批实时 bar，紧接着来一批更早的回填：回填只能和**比它自己更早**的 bar 比，
    不能拿实时批那份基线——那里面的 bar 比回填还晚。旧实现靠"floor 变了就重查"保证
    这一点，代价是缓存被交替作废（09-07 Egress 翻三倍的机制）；现在按 floor 切内存区间。"""
    real = _bar(WED, o=1.0, h=2.0, l=0.5, c=1.5, v=90)
    _seed(db_session, "5", [real])
    live = [_bar(WED + 3600, o=1.1, h=2.1, l=0.6, c=1.6, v=91)]
    assert len(cs.filter_tradeable_bars(db_session, SYM, "5", live)) == 1
    # 回填批：floor 在 real 之前，若拿上面的基线会把 real 当"更早的副本"误杀
    backfill = [dict(real, t=WED - 300)]
    got = cs.filter_tradeable_bars(db_session, SYM, "5", backfill)
    assert [b["t"] for b in got] == [WED - 300]


# ---- 内存窗口 / in-memory window ---------------------------------------------------

def _now_grid(seconds):
    now = int(datetime.now(timezone.utc).timestamp())
    return now - now % seconds


def _count_selects(db_session):
    """挂在会话引擎上的 SELECT 计数器（只数 candles 表）。
    Counts SELECTs against the candles table on this session's engine."""
    from sqlalchemy import event
    counter = {"n": 0}

    def _hook(conn, cursor, statement, parameters, context, executemany):
        if statement.lstrip().upper().startswith("SELECT") and "candles" in statement:
            counter["n"] += 1

    event.listen(db_session.get_bind(), "before_cursor_execute", _hook)
    return counter


def test_window_serves_gates_without_querying_after_warmup(db_session):
    """预热之后，实时批的三条读（前序收盘价、重放基线、去重）全部由内存回答，
    candles 表零 SELECT；真实数据只在落库时写。这是本次 Egress 修复的核心断言。
    After warm-up a live batch costs zero SELECTs on candles: preceding closes, replay
    baseline and dedup are all answered from memory. The core assertion of the fix."""
    cur = _now_grid(60)
    # 库里先有 20 根，且窗口已加载（首次调用会读一次库）
    history = _walk(cur - 30 * 60, 20, 60)
    _seed(db_session, "1", history, symbol="BTCUSD")
    cs.filter_tradeable_bars(db_session, "BTCUSD", "1", history[-2:])  # 预热 / warm up
    counter = _count_selects(db_session)

    # 实时批：2 根新 bar（tick 模式的形态）
    # 价位与 history 错开，免得第一根恰好与 history[0] 同指纹被当成重放
    # Different price level from history so bar 0 isn't a genuine fingerprint match
    batch = [_bar(cur - 600, o=2100, h=2101, l=2099, c=2100.3, v=300),
             _bar(cur - 540, o=2100.7, h=2101.7, l=2099.7, c=2101.0, v=301)]
    cacheable, tradeable = cs.filter_tradeable_bars_both(db_session, "BTCUSD", "1", batch)
    assert [b["t"] for b in tradeable] == [b["t"] for b in batch]
    assert cs.persist_closed_bars(db_session, "BTCUSD", "1", batch, prefiltered=tradeable) == [b["t"] for b in batch]
    # 同一批再推一次（tick 模式每秒重复）：全部已存在，也不查库
    assert cs.persist_closed_bars(db_session, "BTCUSD", "1", batch, prefiltered=tradeable) == []
    assert counter["n"] == 0

    # 内存里的基线照样拦重放：复制一根刚落库的 bar 换个时间戳
    copy = dict(batch[0], t=cur - 5 * 60)
    assert cs.filter_tradeable_bars(db_session, "BTCUSD", "1", [copy]) == []
    assert counter["n"] == 0


def test_window_stalled_gate_uses_in_memory_previous_closes(db_session):
    """前序收盘价来自内存时,停滞判定与查库结果一致：库里 5 根同价 + 本批 1 根同价 = 6 根，丢。"""
    cur = _now_grid(300)
    # 库里 12 根：前 7 根收盘各不同，后 5 根收盘都是 1.0（M5：停滞阈值 6）
    stored = [_bar(cur - (17 - i) * 300, c=2.0 + i, h=3.0 + i, l=0.5) for i in range(7)]
    stored += [_bar(cur - (10 - i) * 300, c=1.0, h=2.0, l=0.5) for i in range(5)]
    _seed(db_session, "5", stored, symbol="BTCUSD")
    cs.filter_tradeable_bars(db_session, "BTCUSD", "5", stored[-1:])   # 预热
    counter = _count_selects(db_session)
    batch = [_bar(cur - 5 * 300, c=1.0, h=2.5, l=0.4)]
    assert cs.filter_tradeable_bars(db_session, "BTCUSD", "5", batch) == []
    assert counter["n"] == 0


def test_window_falls_back_to_db_for_batches_older_than_its_floor(db_session):
    """一次性历史回填送来几周前的数据：起点早于窗口一致性下界,走原来的查库路径,
    重放判定照常成立。"""
    old = _bar(WED, o=1.0, h=2.0, l=0.5, c=1.5, v=90)
    _seed(db_session, "15", [old])
    cs.filter_tradeable_bars(db_session, SYM, "15", [_bar(_now_grid(900) - 900)])   # 加载窗口
    counter = _count_selects(db_session)
    assert cs.filter_tradeable_bars(db_session, SYM, "15", [dict(old, t=WED + 900)]) == []
    assert counter["n"] >= 1


def _fake_shared_state(monkeypatch, store=None):
    """把 candle_store 看到的 shared_state 换成"已启用 + 内存字典"的替身（多 worker 场景）。
    Swap in an enabled, dict-backed shared_state so the multi-worker branch runs."""
    store = {} if store is None else store

    class _SS:
        enabled = staticmethod(lambda: True)
        kv_get = staticmethod(lambda k: store.get(k))

        @staticmethod
        def kv_set(k, v, ttl=None):
            store[k] = v

    monkeypatch.setattr(cs.windows, "shared_state", _SS)
    monkeypatch.setattr(cs.windows, "_VERSION_LOCAL_TTL_SECONDS", 0.0)
    return store


def _count_sync_selects(db_session):
    """只数"同步别的 worker 的行"那条查询（candles.t > ?）；前序收盘价那条是 t < ?。
    Counts only the sync query (candles.t > ?), not the preceding-closes one (t < ?)."""
    from sqlalchemy import event
    counter = {"n": 0}

    def _hook(conn, cursor, statement, parameters, context, executemany):
        if statement.lstrip().upper().startswith("SELECT") and "candles.t >" in statement:
            counter["n"] += 1

    event.listen(db_session.get_bind(), "before_cursor_execute", _hook)
    return counter


def _insert_behind_back(db, symbol, interval, bar):
    db.add(Candle(symbol=symbol, interval=interval, t=bar["t"], o=bar["o"], h=bar["h"],
                  l=bar["l"], c=bar["c"], v=bar["v"]))
    db.commit()


def test_window_pulls_other_workers_rows_only_when_version_changed(db_session, monkeypatch):
    """多 worker（配了 Redis）：只有序列版本号变了才回库补别的 worker 的行；版本没变不查库；
    单 worker（没配 Redis）从不补。"""
    cur = _now_grid(300)
    first = _bar(cur - 3000, o=1.0, h=2.0, l=0.5, c=1.5, v=90)
    _seed(db_session, "5", [first], symbol="BTCUSD")
    store = _fake_shared_state(monkeypatch)
    cs.filter_tradeable_bars(db_session, "BTCUSD", "5", [first])          # 加载窗口（记下版本）
    other = _bar(cur - 1500, o=3.0, h=4.0, l=2.5, c=3.5, v=11)
    _insert_behind_back(db_session, "BTCUSD", "5", other)                 # 别的 worker 落库，还没 bump
    copy = [dict(other, t=cur - 300)]
    counter = _count_sync_selects(db_session)
    # 版本没变：不回库，看不见 other，复制的 bar 不被判重放
    assert len(cs.filter_tradeable_bars(db_session, "BTCUSD", "5", copy)) == 1
    assert counter["n"] == 0
    # 别的 worker bump 之后：回库补齐，副本被拦下
    store[cs._version_key("BTCUSD", "5")] = "changed"
    assert cs.filter_tradeable_bars(db_session, "BTCUSD", "5", copy) == []
    assert counter["n"] >= 1
    # 补齐后版本号已记下，再读不再回库
    n = counter["n"]
    cs.filter_tradeable_bars(db_session, "BTCUSD", "5", copy)
    assert counter["n"] == n


def test_window_requeries_when_version_unreadable_or_too_old(db_session, monkeypatch):
    """宁多查不算错：读不到版本号（Redis 出错）或距上次同步超过兜底间隔，都要回库。"""
    cur = _now_grid(300)
    first = _bar(cur - 3000, o=1.0, h=2.0, l=0.5, c=1.5, v=90)
    _seed(db_session, "5", [first], symbol="BTCUSD")
    store = _fake_shared_state(monkeypatch)
    cs.filter_tradeable_bars(db_session, "BTCUSD", "5", [first])
    other = _bar(cur - 1500, o=3.0, h=4.0, l=2.5, c=3.5, v=11)
    _insert_behind_back(db_session, "BTCUSD", "5", other)
    copy = [dict(other, t=cur - 300)]
    # 时间兜底
    win = cs._windows[("BTCUSD", "5")]
    win.synced_at -= cs._RESYNC_MAX_AGE_SECONDS + 1
    assert cs.filter_tradeable_bars(db_session, "BTCUSD", "5", copy) == []
    # Redis 出错：每次都回库
    _insert_behind_back(db_session, "BTCUSD", "5", _bar(cur - 1200, o=5.0, h=6.0, l=4.5, c=5.5, v=13))
    monkeypatch.setattr(cs.windows.shared_state, "kv_get", staticmethod(lambda k: (_ for _ in ()).throw(RuntimeError("redis down"))))
    counter = _count_sync_selects(db_session)
    cs.filter_tradeable_bars(db_session, "BTCUSD", "5", copy)
    assert counter["n"] >= 1


def test_persist_bumps_series_version_only_when_rows_inserted(db_session, monkeypatch):
    store = _fake_shared_state(monkeypatch)
    cur = _now_grid(60)
    bars = _walk(cur - 10 * 60, 3, 60)
    key = cs._version_key("BTCUSD", "1")
    assert key not in store
    assert cs.persist_closed_bars(db_session, "BTCUSD", "1", bars, prefiltered=bars) == [b["t"] for b in bars]
    v1 = store[key]
    assert cs.persist_closed_bars(db_session, "BTCUSD", "1", bars, prefiltered=bars) == []   # 全已存在
    assert store[key] == v1


def test_window_never_syncs_without_shared_state(db_session, monkeypatch):
    """单 worker（没配 Redis）：窗口从不回库补行（与从前一致）。"""
    cur = _now_grid(300)
    first = _bar(cur - 3000, o=1.0, h=2.0, l=0.5, c=1.5, v=90)
    _seed(db_session, "5", [first], symbol="BTCUSD")
    monkeypatch.setattr(cs.windows.shared_state, "enabled", lambda: False)
    cs.filter_tradeable_bars(db_session, "BTCUSD", "5", [first])
    other = _bar(cur - 1500, o=3.0, h=4.0, l=2.5, c=3.5, v=11)
    _insert_behind_back(db_session, "BTCUSD", "5", other)
    assert len(cs.filter_tradeable_bars(db_session, "BTCUSD", "5", [dict(other, t=cur - 300)])) == 1


def test_window_dedup_survives_unique_constraint_from_another_writer(db_session):
    """内存说没有、库里其实有（别的 worker 落的）：撞唯一约束后回库重查,结果与从前一致。"""
    cur = _now_grid(60)
    bars = _walk(cur - 10 * 60, 3, 60)
    cs.persist_closed_bars(db_session, "BTCUSD", "1", [], prefiltered=[_bar(cur - 20 * 60)])   # 加载窗口
    # 别的写者直接落了 bars[1]，窗口不知道 / another writer stored bars[1]; the window doesn't know
    db_session.add(Candle(symbol="BTCUSD", interval="1", t=bars[1]["t"], o=1, h=2, l=0.5, c=1.5, v=1))
    db_session.commit()
    assert cs.persist_closed_bars(db_session, "BTCUSD", "1", bars, prefiltered=bars) == [bars[0]["t"], bars[2]["t"]]
    assert db_session.query(Candle).filter_by(symbol="BTCUSD", interval="1").count() == 4


def test_cleanup_old_m1_evicts_window_rows_too(db_session):
    """保留期清扫删掉的 M1 行也从窗口消失,去重不会再以为它们还在。"""
    now = datetime.now(timezone.utc)
    fresh = int((now - timedelta(days=1)).timestamp()) // 60 * 60
    cs.persist_closed_bars(db_session, "BTCUSD", "1", [], prefiltered=[_bar(fresh)])
    win = cs._windows[("BTCUSD", "1")]
    assert win.has_t(fresh)
    cs.cleanup_old_m1(db_session, 0)      # 保留 0 天：全部删掉
    assert not win.has_t(fresh)
    assert win.covered_from >= fresh


def test_series_window_evicts_and_keeps_indexes_consistent():
    win = cs._SeriesWindow()
    win.covered_from = 0
    for i in range(5):
        win.add(i * 60, 1.0 + i, 2.0 + i, 0.5, 1.5 + i, 10 + i)
    win.add(600, 1.0, 2.0, 0.5, 1.5, 10)          # 与 t=0 同指纹 / same fingerprint as t=0
    key0 = cs._replay_key({"o": 1.0, "h": 2.0, "l": 0.5, "c": 1.5, "v": 10})
    assert win.t_by_key[key0] == {0, 600}
    win.evict_below(120)
    assert win.ts == [120, 180, 240, 600]
    assert win.t_by_key[key0] == {600}
    assert win.previous_closes(600, 3) == [3.5, 4.5, 5.5]
    assert win.previous_closes(600, 5) is None    # 不够 5 根：回库 / not enough, fall back
    assert win.covered_from == 120
