"""内存窗口和跨进程版本号 / in-memory windows and cross-worker versions"""
import bisect
import threading
import time
import uuid

from app.models import Candle
from app.services import shared_cache, shared_state
from .calendar import INTERVAL_SECONDS, WINDOW_EXTRA_BARS, logger
from .rules import REPLAY_LOOKBACK_SECONDS, REPLAY_LOOKBACK_SECONDS_BY_INTERVAL, _replay_key


# ---- 内存窗口 / in-memory window -----------------------------------------------------

def _window_span_seconds(interval: str) -> int:
    """该周期的内存窗口跨度：最长回看 + WINDOW_EXTRA_BARS 根。
    Window span for an interval: the lookback plus WINDOW_EXTRA_BARS bars."""
    seconds = INTERVAL_SECONDS.get(interval, 60)
    lookback = REPLAY_LOOKBACK_SECONDS_BY_INTERVAL.get(interval, REPLAY_LOOKBACK_SECONDS)
    return lookback + WINDOW_EXTRA_BARS * seconds


class _SeriesWindow:
    """一个 (品种, 周期) 最近一段已落库 bar 的内存镜像。

    三个索引各答一个问题：`ts`（升序时间戳）答"哪些 t 已存在 / 紧邻某时刻之前的
    几根是谁"；`rows`（t → 收盘价与指纹）答前序收盘价；`t_by_key` 答"这个 OHLCV
    指纹在哪些时刻出现过"，重放判定只需看其中有没有落在 [floor - lookback, floor) 的。
    `covered_from` 之后与库一致；之前的问题一律回答 None，让调用方回库。

    A mirror of a series' recently persisted bars. `ts` answers existence and
    "the n bars right before t", `rows` the preceding closes, `t_by_key`
    "when did this fingerprint occur" (replay = any occurrence inside
    [floor - lookback, floor)). Exact from `covered_from` on; anything earlier
    returns None so the caller falls back to the database.
    """

    __slots__ = ("lock", "ts", "rows", "t_by_key", "covered_from", "synced_ver", "synced_at")

    def __init__(self) -> None:
        # 上次从库同步"别的 worker 写的行"时读到的序列版本号与时刻（多 worker 才用）。
        # Series version and monotonic time of the last sync of other workers' rows.
        self.synced_ver: str | None = None
        self.synced_at = float("-inf")
        self.lock = threading.RLock()
        self.ts: list[int] = []
        self.rows: dict[int, tuple[float, tuple]] = {}      # t -> (close, 指纹 / fingerprint)
        self.t_by_key: dict[tuple, set[int]] = {}
        self.covered_from: int | None = None

    def add(self, t: int, o: float, h: float, l: float, c: float, v) -> None:
        if t in self.rows:
            return
        key = _replay_key({"o": o, "h": h, "l": l, "c": c, "v": v})
        bisect.insort(self.ts, t)
        self.rows[t] = (c, key)
        self.t_by_key.setdefault(key, set()).add(t)

    def replace(self, t: int, o: float, h: float, l: float, c: float, v) -> None:
        """改写已有一行的值（persist 纠正已存 bar 时用）。/ Rewrite an existing row's values."""
        old = self.rows.get(t)
        if old is not None:
            hits = self.t_by_key.get(old[1])
            if hits is not None:
                hits.discard(t)
                if not hits:
                    del self.t_by_key[old[1]]
            del self.rows[t]
            self.ts.remove(t)
        self.add(t, o, h, l, c, v)

    def has_t(self, t: int) -> bool:
        with self.lock:
            return t in self.rows

    def evict_below(self, cutoff: int) -> None:
        """丢掉 cutoff 之前的行并把一致性下界抬到 cutoff。
        Drop rows before cutoff and raise the consistency floor to it."""
        if self.covered_from is not None and cutoff <= self.covered_from:
            return
        idx = bisect.bisect_left(self.ts, cutoff)
        for t in self.ts[:idx]:
            _c, key = self.rows.pop(t)
            hits = self.t_by_key.get(key)
            if hits is not None:
                hits.discard(t)
                if not hits:
                    del self.t_by_key[key]
        del self.ts[:idx]
        self.covered_from = cutoff if self.covered_from is None else max(self.covered_from, cutoff)

    def previous_closes(self, before_t: int, n: int) -> list[float] | None:
        """紧邻 before_t 之前的 n 个收盘价（升序）。内存里不足 n 根、或 before_t 早于
        一致性下界时返回 None——库里可能还有更早的行，交给调用方查。
        The n closes right before before_t, ascending; None when memory can't be
        sure it holds all of them."""
        with self.lock:
            if self.covered_from is None or before_t < self.covered_from:
                return None
            idx = bisect.bisect_left(self.ts, before_t)
            if idx < n:
                return None
            return [self.rows[t][0] for t in self.ts[idx - n:idx]]

    def baseline(self, floor: int, lookback: int, max_rows: int):
        """[floor - lookback, floor) 这段的指纹视图；区间起点早于一致性下界时返回 None。
        A fingerprint view over [floor - lookback, floor); None if the window can't cover it."""
        lo = floor - lookback
        with self.lock:
            if self.covered_from is None or lo < self.covered_from:
                return None
            hi_idx = bisect.bisect_left(self.ts, floor)
            lo_idx = bisect.bisect_left(self.ts, lo)
            # 与查库的 LIMIT 同义：只看 floor 之前最近的 max_rows 根。
            # Same as the query's LIMIT: only the max_rows most recent bars before floor.
            if hi_idx - lo_idx > max_rows:
                lo = self.ts[hi_idx - max_rows]
        return _BaselineView(self, lo, floor)


class _BaselineView:
    """把窗口的一段时间区间伪装成指纹集合：`key in view` 问"这个指纹在区间内出现过吗"，
    `add` 记本批已接受的 bar（批内连锁判定），不写回窗口。
    A time slice of the window posing as a fingerprint set for _is_replayed_duplicate:
    membership asks whether the fingerprint occurred inside the slice; `add` records
    bars accepted earlier in this batch without touching the window."""

    __slots__ = ("_win", "_lo", "_hi", "_extra")

    def __init__(self, win: _SeriesWindow, lo: int, hi: int) -> None:
        self._win, self._lo, self._hi = win, lo, hi
        self._extra: set[tuple] = set()

    def __contains__(self, key) -> bool:
        if key in self._extra:
            return True
        with self._win.lock:
            hits = self._win.t_by_key.get(key)
            return bool(hits) and any(self._lo <= t < self._hi for t in hits)

    def add(self, key) -> None:
        self._extra.add(key)


_windows: dict[tuple[str, str], _SeriesWindow] = {}
_windows_lock = threading.Lock()


def reset_windows_for_tests() -> None:
    """清空全部内存窗口（测试用：每个用例一套库，窗口也得跟着换）。
    Drop every window; tests use a fresh database per case and must reset this too."""
    with _windows_lock:
        _windows.clear()
    _version_cache.clear()

# ---- 跨 worker 的序列版本号 / cross-worker series versions ----------------------------
# 多 worker 时窗口只镜像本进程写过的行，别的 worker 落的行要回库补。以前每次 _window()
# 都回库查一次（42 个序列 × 每 3 秒 × 2 次），绝大多数 tick 其实没有新收盘 bar。
# 现在每个 (品种, 周期) 在 Redis 里有一个版本号：谁真正落了新行谁 bump，读窗口的一方
# 只有看到版本号变了才回库。规则宁多查不算错：读不到版本号（Redis 出错）、窗口从没同步
# 过、或距上次回库超过 _RESYNC_MAX_AGE_SECONDS，一律回库。bump 失败也只记日志，
# 兜底靠那个最长间隔。
# With several workers a window only mirrors rows this process wrote; rows other
# workers stored must be pulled from the DB. That used to happen on every _window()
# call although most ticks carry no new closed bar. Each (symbol, interval) now has
# a Redis version: writers bump it after really inserting, readers hit the DB only
# when it moved. Errs on the side of querying: an unreadable version, a never-synced
# window, or one older than _RESYNC_MAX_AGE_SECONDS always re-queries; a failed bump
# only logs and the max age covers it.
_RESYNC_MAX_AGE_SECONDS = 60.0
# 版本号在本进程再缓存这么久（秒）：同一请求里 filter 与 persist 各调一次 _window，
# EA 两次推送相隔 3 秒，1 秒的滞后不影响正确性。测试里改成 0。
# Local cache of a version (seconds); the two _window calls in one request share it.
_VERSION_LOCAL_TTL_SECONDS = 1.0
_version_cache: dict[tuple[str, str], tuple[str, float]] = {}


def _version_key(symbol: str, interval: str) -> str:
    return f"{shared_cache.CACHE_PREFIX}ver:candle:{symbol}:{interval}"


def _series_version(symbol: str, interval: str) -> str | None:
    """读序列版本号；Redis 出错返回 None（调用方据此回库）。
    Read the series version; None on any Redis error (caller then re-queries)."""
    key = (symbol, interval)
    now = time.monotonic()
    hit = _version_cache.get(key)
    if hit is not None and now - hit[1] < _VERSION_LOCAL_TTL_SECONDS:
        return hit[0]
    try:
        value = shared_state.kv_get(_version_key(symbol, interval)) or "0"
    except Exception:  # noqa: BLE001 —— 读不到就当版本未知 / unknown version
        logger.debug("candle series version read failed: %s/%s", symbol, interval, exc_info=True)
        _version_cache.pop(key, None)
        return None
    _version_cache[key] = (value, now)
    return value


def _bump_series_version(symbol: str, interval: str) -> None:
    """落了新行之后（commit 之后）换一个随机版本号。失败只记日志。
    Write a fresh random version after new rows are committed; failures only log."""
    if not shared_state.enabled():
        return
    token = uuid.uuid4().hex
    try:
        shared_state.kv_set(_version_key(symbol, interval), token, ttl=400 * 24 * 3600)
    except Exception:  # noqa: BLE001
        logger.warning("candle series version bump failed: %s/%s（其它 worker 将在 %ds 内按时间兜底回库）",
                       symbol, interval, int(_RESYNC_MAX_AGE_SECONDS), exc_info=True)
        _version_cache.pop((symbol, interval), None)
        return
    _version_cache[(symbol, interval)] = (token, time.monotonic())


def _window(db, symbol: str, interval: str) -> _SeriesWindow:
    """取该序列的内存窗口，首次使用时从库加载最近一段；配了 REDIS_URL 时顺带拉取
    别的 worker 落下的更新的行。每次调用都把一致性下界推进到 now - span 并丢弃更早的行。
    Fetch the window, loading the recent span from the database on first use; with
    REDIS_URL also pull rows newer than the in-memory tail written by other workers.
    Each call advances the consistency floor to now - span and evicts older rows."""
    key = (symbol, interval)
    with _windows_lock:
        win = _windows.get(key)
        if win is None:
            win = _SeriesWindow()
            _windows[key] = win
    span = _window_span_seconds(interval)
    now = int(time.time())
    with win.lock:
        # 版本号必须在回库之前读（写方先 commit 再 bump，先读的版本号只会更旧、不会漏行）。
        # Read the version before querying: writers commit first and bump second, so an
        # earlier read can only be older, never miss rows.
        ver = _series_version(symbol, interval) if shared_state.enabled() else None
        if win.covered_from is None:
            start = now - span
            rows = (
                db.query(Candle.t, Candle.o, Candle.h, Candle.l, Candle.c, Candle.v)
                .filter(Candle.symbol == symbol, Candle.interval == interval, Candle.t >= start)
                .order_by(Candle.t.asc())
                .all()
            )
            win.covered_from = start
            for r in rows:
                win.add(*r)
            logger.info("candle window loaded: %s/%s %d bar(s) since %d", symbol, interval, len(rows), start)
            win.synced_ver, win.synced_at = ver, time.monotonic()
        elif shared_state.enabled() and (
            ver is None
            or ver != win.synced_ver
            or time.monotonic() - win.synced_at > _RESYNC_MAX_AGE_SECONDS
        ):
            top = win.ts[-1] if win.ts else win.covered_from - 1
            rows = (
                db.query(Candle.t, Candle.o, Candle.h, Candle.l, Candle.c, Candle.v)
                .filter(Candle.symbol == symbol, Candle.interval == interval, Candle.t > top)
                .order_by(Candle.t.asc())
                .all()
            )
            for r in rows:
                win.add(*r)
            win.synced_ver, win.synced_at = ver, time.monotonic()
        win.evict_below(now - span)
    return win


def _evict_interval_below(interval: str, cutoff: int) -> None:
    """保留期清扫删了库里的行之后，让所有该周期的窗口同步丢掉它们。
    After the retention sweep deletes rows, drop them from every window of that interval."""
    with _windows_lock:
        wins = [w for (_s, i), w in _windows.items() if i == interval]
    for w in wins:
        with w.lock:
            if w.covered_from is not None:
                w.evict_below(cutoff)
