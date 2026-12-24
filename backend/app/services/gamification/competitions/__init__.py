"""比赛计分（设计 §1.7/§1.8）：按参赛条目过滤 + scoring_from 下限 + metric 门槛，
快照写入 leaderboard_snapshots（board=comp.metric, period_key=comp:<id>）。

复用 boards.py 的 `_resolved_in_period`/`reconcile_deposits`——两者都新增了可选
`bounds` 参数（默认 None 时行为与 Phase 2 完全一致），比赛这边显式传
(comp.starts_at, comp.ends_at)，因为比赛 key（`comp:<id>`）不是 `period_bounds`
能解析的自然周/月格式。
"""

# 拆成几个文件，外面照旧从这里取 / split into files; importers keep using this module
from .rules import (  # noqa: F401
    CASHFLOW_FLAG_FRAC, comp_gates, comp_period_key, comp_return_score, log, MAX_ENTRIES_DEMO,
    max_entries_per_user, MAX_ENTRIES_REAL, track_modes, TRACKS,
)
from .ends import _end_valuation, _IN_CHUNK  # noqa: F401
from .flags import (  # noqa: F401
    _cashflow_flagged, _offplatform_end_exposure, _offplatform_flagged, competition_integrity,
    HEDGE_WINDOW_SECONDS, top_entry_flags,
)
from .rows import _opened_since, compute_comp_rows, participant_details  # noqa: F401
from .refresh import (  # noqa: F401
    _refresh_throttle_key, _snapshot_one_comp, advance_competition_statuses, refresh_comp_board,
    snapshot_competitions,
)
from .entry import (  # noqa: F401
    auto_enroll, LIVE_FUNDS_TIMEOUT, MSG_FUNDS_UNAVAILABLE, read_live_funds, register_participant,
)
from .settle import capture_end_positions, settle_competition  # noqa: F401
