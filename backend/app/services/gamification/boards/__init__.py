"""榜单计算（设计 §1.5/§1.6/§4）：按账户拍基线、对账出入金、逐仓按当时本金计分、快照排名。"""

# 拆成几个文件，外面照旧从这里取 / split into files; importers keep using this module
from .baselines import (  # noqa: F401
    _aware, ensure_baselines, excluded_user_ids, REAL, RECONCILE_TOLERANCE,
)
from .flows import (  # noqa: F401
    _append_flow, _realized_legs_bulk, BASELINE_EPS, baseline_in_range, capital_at,
    late_reversed_total, peak_flow_deviation, position_capitals, return_score, ticketed_deposits,
)
from .deposits import _reconcile_mark_key, reconcile_deposits  # noqa: F401
from .open_losses import (  # noqa: F401
    as_resolved, capture_open_losses, load_carry, period_entries,
)
from .ranking import (  # noqa: F401
    _resolved_in_period, board_gates, compute_board_rows, leaderboard_cache_key,
    replace_snapshot_rows, snapshot_boards, touch_snapshot_if_stale,
)
