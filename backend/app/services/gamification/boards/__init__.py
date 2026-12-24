"""榜单计算（设计 §1.5/§1.6/§4）：按账户拍基线、对账出入金、逐仓按当时本金计分、快照排名。"""

# 拆成几个文件，外面照旧从这里取 / split into files; importers keep using this module
from .baselines import (
    _aware, ensure_baselines, excluded_user_ids, log, REAL, RECONCILE_TOLERANCE,
    WITHDRAWAL_MIN_ABS, WITHDRAWAL_MIN_FRAC,
)
from .flows import (
    _append_flow, _dump_flow_items, _flow_items, _flows, _profit_first_capital,
    _realized_legs_bulk, BASELINE_EPS, baseline_in_range, capital_at, late_reversed_total,
    peak_flow_deviation, position_capitals, return_score,
)
from .deposits import (
    _deposit_at, _flow_meta, _flow_tag, _fold_pending_meta, _last_reconciled_at,
    _load_pending_meta, _mark_reconciled, _pending_meta_key, _realized_between, _realized_upto,
    _reconcile_mark_key, _reverse_flows, _reversible, _row_tag, _save_pending_meta,
    DEPOSIT_FALLBACK_LOOKBACK, FLOW_ARTIFACT_WINDOW, reconcile_deposits,
    RECONCILE_MARK_TTL_SECONDS,
)
from .ranking import (
    _resolved_in_period, board_gates, compute_board_rows, leaderboard_cache_key,
    replace_snapshot_rows, snapshot_boards, SNAPSHOT_TOUCH_SECONDS, touch_snapshot_if_stale,
)
