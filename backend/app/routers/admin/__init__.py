"""管理后台路由：用户列表/搜索、调整角色与订阅等级、基础指标看板。

所有端点都挂在 require_admin 之后——role 不是 admin 一律 403。每次修改角色
或订阅等级都写一条 AdminAuditLog，记录谁在什么时候把哪个字段从什么改成了
什么，供团队不止一人管理时追责/核对。

Admin router: user list/search, role & plan adjustment, basic metrics.

Every endpoint sits behind require_admin — anything but role == "admin" gets
a 403. Every role/plan change writes an AdminAuditLog row (who changed what
field, from what, to what, when), so once more than one person has admin
access there's a record to check against.
"""

# 拆成几个文件，外面照旧从这里取 / split into files; importers keep using this module
from .common import _resolve_range_or_422, router
from .users import (
    _agent_extra, _apply_user_fields, _audit_disable_state, _guard_admin_demotion, _like_escape,
    _log_change, _log_settings_diff, _require_disable_target, _resolve_invite_code, _user_out,
    bulk_update_users, disable_user, enable_user, list_users, mark_email_verified, NO_INVITE,
    update_user, user_overview,
)
from .dashboard import (
    _broker_settings_out, _ops_audit, _ops_cooldown_or_429, get_settings, net_quality_stats,
    OPS_COOLDOWN_SECONDS, ops_reconnect_gateway, ops_refresh_competitions, ops_restart_loop,
    overview, page_stats, potential_customers, put_settings, system_status, trader_level_users,
    trader_levels,
)
from .settings import (
    get_admin_api_entries, get_candle_history, get_email_gate, get_guest_preview, get_pricing,
    get_social, get_strategy_cost_settings, get_strategy_platform_settings, get_trial,
    get_winrate_publication_settings, put_admin_api_entries, put_candle_history, put_email_gate,
    put_guest_preview, put_pricing, put_social, put_strategy_cost_settings,
    put_strategy_platform_settings, put_trial, put_winrate_publication_settings,
    WINRATE_PUBLIC_DAYS,
)
from .content import (
    get_admin_platform_strategies, put_admin_platform_strategies, upload_admin_image,
)
