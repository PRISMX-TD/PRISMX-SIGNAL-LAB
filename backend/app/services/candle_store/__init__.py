"""K 线历史落库：只保存已经走完（收盘）的 K 线，供策略回测/长期回看使用。

与 `chart_store.py`（内存，图表画图用，重启即空）完全独立、互不依赖——
这里落库的是"走完的"K 线，`chart_store` 里既有走完的也有正在形成中的那根。

Persists only closed (finished) candles for backtesting/longer lookback.
Fully independent of `chart_store.py` (in-memory, powers the live chart,
cleared on restart) — this module stores finished bars only; `chart_store`
also holds the still-forming bar.
"""

# 拆成几个文件，外面照旧从这里取 / split into files; importers keep using this module
from .calendar import (
    _FRIDAY, _is_market_closed, _nth_sunday, _SATURDAY, _SUNDAY, _us_dst_on, INTERVAL_SECONDS,
    is_weekend_closed, logger, weekend_boundary_hour_utc, WEEKEND_CLOSE_HOUR_UTC,
    WEEKEND_TRADING_SYMBOLS, WINDOW_EXTRA_BARS,
)
from .rules import (
    _grid_seconds, _is_replayed_duplicate, _PRICE_DECIMALS, _replay_key, _stalled_run_indices,
    _stalled_tail_length, _TIMEZONE_QUANTUM_SECONDS, REPLAY_BASELINE_MAX_ROWS,
    REPLAY_LOOKBACK_SECONDS, REPLAY_LOOKBACK_SECONDS_BY_INTERVAL, REPLAY_MIN_TICK_VOLUME,
    STALLED_CLOSE_BARS, STALLED_CLOSE_BARS_BY_INTERVAL,
)
from .windows import (
    _BaselineView, _bump_series_version, _evict_interval_below, _RESYNC_MAX_AGE_SECONDS,
    _series_version, _SeriesWindow, _version_cache, _version_key, _VERSION_LOCAL_TTL_SECONDS,
    _window, _window_span_seconds, _windows, _windows_lock, reset_windows_for_tests,
)
from .store import (
    _queue_evaluation, filter_tradeable_bars, filter_tradeable_bars_both, persist_closed_bars,
)
from .retention import (
    _run_retention_sweep, candle_retention_sweep_loop, cleanup_old_m1,
    RETENTION_SWEEP_INTERVAL_SECONDS, RETENTION_SWEEP_STARTUP_DELAY_SECONDS,
)
