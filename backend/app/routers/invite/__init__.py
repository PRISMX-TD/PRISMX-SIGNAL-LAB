"""邀请链接路由：公开点击打点 + 管理员增改查 + 注册归因助手。

公开端点只有 /invite/click 一个：无论 code 是否存在、是否停用，一律 204——
不给外界任何探测 code 存活状态的信号。计数是一条条件原子 UPDATE（照
payments.py 试用抢占的写法），同时消掉读改写竞态和停用判断的时间差。

链接删除分硬删 / 软删（见 InviteLink 模型注释与 delete_invite_link）；审计日志照平台设置的惯例写——
AdminAuditLog.target_user_id 是指向 users.id 的非空外键，拿链接当目标在
Postgres 会外键违约，所以用操作者自身占位、field 加 "invite:" 前缀区分。

Invite-link router: public click counter + admin CRUD + the registration
attribution helper. The single public endpoint always returns 204 whether or
not the code exists or is active — no liveness oracle. The counter is one
conditional atomic UPDATE (the payments.py trial-claim shape), which removes
both the lost-update race and the is_active TOCTOU. Audit rows follow the
platform-settings convention: target_user_id is a NOT NULL FK to users, so
the acting admin stands in and the "invite:" field prefix disambiguates.
Deletion is hard or soft depending on attribution (see the InviteLink model and
delete_invite_link).
"""

# 拆成几个文件，外面照旧从这里取 / split into files; importers keep using this module
from .common import (
    _active_link, _audit_value, _CODE_ALPHABET, _CODE_LENGTH, _link_kind, _link_out,
    _normalize_code, _plan_note, _trial_grant_days, admin_agents_router, admin_router,
    agent_router, apply_invite, generate_code, new_unique_code, offer_days, record_click, router,
)
from .agents import (
    _active_users, _active_window_start, _agent_link_outs, _agents_by_link, _competition_names,
    _entries, _has_children, _last_active_days, _link_outs, _MSG_HAS_CHILDREN, _mt5_accounts,
    _mt5_users, _owned_customers, _owned_link, _registrations, _registrations_since,
    _TRADE_MODE_NAME, ACTIVE_WINDOW_DAYS, agent_links, agent_overview,
)
from .scope import (
    _caller_level, _MSG_DIRECT_ONLY, _MSG_NO_PLAN_RIGHT, _MSG_TOP_ONLY, _MSG_USER_NOT_FOUND,
    _require_plan_right, _require_top, _Scope, _tree_target,
)
from .plans import (
    _AGENT_EXTEND_AUDIT_SUFFIX, _agent_extended_days, _agent_user_out, _apply_agent_plan,
    _has_live_paid_plan, _notify_admins_agent_write, AGENT_EXTEND_WINDOW_DAYS,
    AGENT_MAX_EXTEND_DAYS, AGENT_MAX_EXTEND_DAYS_PER_WINDOW, agent_set_plan,
)
from .tree import (
    _check_depth, _mint_agent_link, _move_link_customers, _owner_counts, _promoted_label, _revoke,
    _tree_user_outs, _via_of, admin_agent_tree, admin_appoint_agent, admin_move_agent,
    admin_revoke_agent, admin_set_link_owner, admin_set_plan_right, admin_set_report_right,
    agent_demote, agent_promote, agent_team, agent_tree_set_plan, agent_tree_users,
)
from .links import (
    _admin_link, _clean_channel, _link_out_full, _set_open_account_url, click, create_invite_link,
    delete_invite_link, list_invite_links, offer, put_invite_link_owner, update_invite_link,
)
from .my import (
    get_agent_tree, my_agent_customer_plan, my_agent_customers, my_agent_demote,
    my_agent_link_overview, my_agent_links, my_agent_promote, my_agent_set_open_account_url,
    my_agent_set_user_plan, my_agent_team, post_agent_tree_move, post_appoint_agent,
    post_revoke_agent, put_agent_plan_right, put_agent_report_right, put_agent_settings,
)
