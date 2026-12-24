"""比赛计分（设计 §1.7/§1.8）：按参赛条目过滤 + scoring_from 下限 + metric 门槛，
快照写入 leaderboard_snapshots（board=comp.metric, period_key=comp:<id>）。

复用 boards.py 的 `_resolved_in_period`/`reconcile_deposits`——两者都新增了可选
`bounds` 参数（默认 None 时行为与 Phase 2 完全一致），比赛这边显式传
(comp.starts_at, comp.ends_at)，因为比赛 key（`comp:<id>`）不是 `period_bounds`
能解析的自然周/月格式。
"""

# 拆成几个文件，外面照旧从这里取 / split into files; importers keep using this module
from .rules import (
    _TRACK_MAX_ENTRIES, _TRACK_MODES, CASHFLOW_FLAG_FRAC, comp_gates, comp_period_key,
    comp_return_score, log, MAX_ENTRIES_DEMO, max_entries_per_user, MAX_ENTRIES_REAL, track_modes,
    TRACKS,
)
from .ends import (
    _chunks, _end_valuation, _IN_CHUNK, _load_end_account_floating, _load_end_positions,
    _opened_before,
)
from .flags import (
    _cashflow_flagged, _direction, _offplatform_end_exposure, _offplatform_flagged,
    competition_integrity, entry_flags, hedge_pairs, HEDGE_WINDOW_SECONDS, SETTLE_FLAG_TOP_N,
    top_entry_flags,
)
from .rows import (
    _load_entry_trades, _opened_since, _resolved_from, compute_comp_rows, participant_details,
)
from .refresh import (
    _comp_check, _comp_inputs, _REFRESH_KEY_PREFIX, _refresh_throttle_key, _snapshot_one_comp,
    advance_competition_statuses, refresh_comp_board, REFRESH_MIN_INTERVAL, snapshot_competitions,
)
from .entry import (
    _check_entry_cap, auto_enroll, LIVE_FUNDS_TIMEOUT, MSG_ACCOUNT_REVOKED, MSG_BRIDGE_DUPLICATE,
    MSG_ENTRY_TAKEN, MSG_FUNDS_UNAVAILABLE, MSG_GATEWAY_ONLY, read_live_funds,
    register_participant,
)
from .settle import (
    _cached_pnl, _end_capture_todo, _gateway_pnl, _row_pnl, _save_end_captures,
    capture_end_positions, settle_competition,
)
