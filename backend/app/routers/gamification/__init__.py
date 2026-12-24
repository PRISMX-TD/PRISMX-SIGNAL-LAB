"""等级/勋章用户端 + 管理端（设计 §6、§11 发布策略）。"""

# 拆成几个文件，外面照旧从这里取 / split into files; importers keep using this module
from .common import (
    _BOARD_CACHE_SECONDS, _check_leaderboard_visible, _check_visible, _JUDGE_THROTTLE_SECONDS,
    _PERIOD_KEY_RE, LEADERBOARD_BOARDS, logger, require_gamification_visible,
    require_leaderboard_visible, resolve_period_key, router,
)
from .boards import _board_base, build_board_rows_payload, build_leaderboard_payload
from .me import (
    _judge_due, _sitewide_badge_counts, _SITEWIDE_COUNTS_KEY, _SITEWIDE_COUNTS_SECONDS,
    _SUMMARY_CACHE_SECONDS, build_me_payload, build_winrate_summary_payload,
    gamification_leaderboard, gamification_me, gamification_winrate_summary,
)
from .share import (
    _MONTH_RE, _profile_stats, _PROFILE_STATS_CACHE_SECONDS, _share_baseline,
    build_profile_payload, gamification_profile, gamification_share_month,
    gamification_share_trade, MSG_PROFILE_NOT_FOUND,
)
from .admin import (
    _audit_settings_patch, _HISTORY_LIMIT, _iso_utc, _period_kind, _SETTINGS_KEY_MAP,
    _settings_to_camel, admin_get_settings, admin_inspect_user, admin_leaderboard,
    admin_leaderboard_periods, admin_leaderboard_user_history, admin_patch_settings, admin_router,
)
