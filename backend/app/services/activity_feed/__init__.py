"""管理后台「操作日志」页的读接口逻辑（设计 2026-10-09 §5）：只读、合并、翻译。

**数据从哪来。** 五张表各管一段，这里不复制任何一行，只在读的时候按时间合并：

  u  users             注册（created_at；Google 注册看 google_linked_at）
  e  activity_events   别处没有记录的事件（绑定解绑、登录、密码、一键平仓、结果更正…）
  o  orders            平台发出的每条交易指令及其结果
  c  closed_trades     MT5 侧的平仓成交（止损止盈触发、爆仓、手机端平仓…）；平台自己发起的
                       平仓腿不单独出行，它的盈亏补到对应的 CLOSE 指令行上。老行 reason 为空，
                       原因从备注推断（_effective_reason）
  a  admin_audit_logs  管理员 / 代理 / 系统的会员与设置变动

**怎么翻页。** 不 COUNT、不 OFFSET。每个源各跑一条「游标范围查询」
`WHERE (created_at, id) < (:ts, :id) ORDER BY created_at DESC, id DESC LIMIT limit+1`，
都落在 (created_at, id) 索引上（rev 38 建的；users 表只有几百行，例外）；heapq 按
(时间倒序, 源顺序) 归并取前 limit 行，每个源的游标前移到它最后被采用的那一行。游标是
base64url(JSON) `{"u": [ts, id] | "end" | null, "e": …}`，同一时间戳的行靠 id 定序，
不漏不重。合并规则里「审计同一次操作」「同账户 60 秒内的爆仓」「同一用户 120 秒内的重复
自动降级」三种组不能被翻页切开：页尾的组还没结束，就沿那一个源继续往下取到组结束（最多
再取 300 行）。代价是下一页可能出现比本页末尾稍新（最多约两分钟）的别的源的行——前端
追加后按 ts 重新排序即可。

**翻译。** 每一行（或每一组）翻成 `{kind, params, status, tags, …}`；句子由前端按
kind + params 拼，这里不出任何给人看的文案。kind 的完整清单在 KINDS，参数契约见
docs/superpowers/specs/2026-10-09-admin-activity-log-contract.md。

**补充信息一律批量。** 本页需要的用户、账户、平仓腿、一键平仓子单、原挂单、名称（邀请链接、
比赛、公告、群发、工单）每一类最多一条 IN 查询，只在本页确实用到时才查。

**零副作用。** 整个请求只读：不调 orders._void_stale_orders、不调
plan_expiry.downgrade_if_expired，不写任何一张表。Postgres 上先
`SET LOCAL statement_timeout = '5s'`，慢查询不会把连接攥住。

Read side of the admin "activity log" page (design 2026-10-09 §5): read-only,
merged, translated. Five tables each own a slice (above) and nothing is copied —
rows are merged by time at read time. Paging is keyset per source on
(created_at, id) with a heapq merge by (time desc, source order); the cursor is
base64url JSON of each source's last consumed row. Three grouping rules (one
admin operation, stop-outs on one account within 60s, duplicate auto-expiries
within 120s) must not be cut by a page boundary, so a page that ends inside such
a group keeps reading that one source until the group ends (≤300 extra rows); a
later page can therefore hold rows from other sources up to ~2 minutes newer
than this page's tail, and the frontend should re-sort on append. Every row (or
group) becomes `{kind, params, status, tags, …}`; sentences are built by the
frontend. Enrichment is one IN query per kind of lookup, only when the page needs
it. Zero side effects; Postgres gets a 5s statement timeout.
"""
from __future__ import annotations

# 拆成几个文件，外面照旧从这里取 / split into files; importers keep using this module
from .kinds import (
    _ABNORMAL_ORDER_STATUSES, _ACCOUNT_FIELDS_EXACT, _AUDIT_CHAIN, _AUTO_EXPIRE_FIELD,
    _AUTO_EXPIRE_WINDOW, _AUTO_SL_MODES, _CLOSE_ALL_CHILD_WINDOW, _COMMENT_REASON_MARKS,
    _DATETIME_RE, _DEAL_REASONS, _EMPTY_PAGE_RETRIES, _EPOCH, _GONE_MARK, _GOOGLE_SIGNUP_WINDOW,
    _GROUP_EXTRA_MAX, _LATE_AFTER, _LEG_SLACK, _LEGACY_PLATFORM_REASON, _LOGIN_RE, _ONE_US,
    _OTHER_REASON, _PHONE_SEP_RE, _PLAN_FIELDS, _PLAN_VALUE_RE, _PLATFORM_CLOSE_REASONS,
    _SELF_CLOSE_REASONS, _SLTP_FAILED_MARK, _SLTP_REASONS, _SO_WINDOW, _SRC_RANK,
    _STATEMENT_TIMEOUT, _TRIAL_DAYS_RE, _TRIAL_FOLD_EMAIL, _TRIAL_FOLD_GOOGLE, _USER_FIELDS,
    _VOL_EPS, ACTOR_TYPES, ADMIN_AGENT_ASSIGN, ADMIN_ANNOUNCEMENT, ADMIN_BULK_EDIT,
    ADMIN_COMPETITION, ADMIN_COMPETITION_PARTICIPANT, ADMIN_EMAIL, ADMIN_EMAIL_AUTO,
    ADMIN_GAMIFICATION, ADMIN_INVITE_LINK, ADMIN_LUCKY, ADMIN_OPS, ADMIN_OTHER, ADMIN_SETTING,
    ADMIN_TICKET, ADMIN_USER_ATTRIBUTION, ADMIN_USER_DISABLE, ADMIN_USER_EDIT, ADMIN_USER_ENABLE,
    ADMIN_USER_PLAN, ADMIN_USER_ROLE, ADMIN_VERIFY_EMAIL, AGENT_PLAN, AUTO_PARTIAL_TP, AUTO_SL,
    CATS, DEAL_CLOSE, DEAL_STOPOUT_GROUP, KIND_CATEGORY, KINDS, LIMIT_DEFAULT, LIMIT_MAX, logger,
    PENDING_CANCEL, PENDING_MODIFY, PENDING_PLACE, PLAN_AUTO_EXPIRE, PLAN_INVITE_TRIAL,
    PLAN_PAYMENT, PLAN_PAYMENT_ISSUE, PLAN_REFUND, PLAN_TRIAL_CLAIM, SLTP_MODIFY, SOURCES,
    STATUSES, SUBS, TAGS, TRADE_CLOSE, TRADE_OPEN, TRADE_OTHER, USER_REGISTER,
)
from .values import (
    _as_dict, _BAD_TEXT, _bad_text, _blank, _iso, _like_escape, _naive_utc, _num, _parse_dt,
    _parse_value, _plan_value, _price, _same, _scrub_for_json, _trial_days, _us, _worst_status,
    decode_cursor, encode_cursor, FeedError, parse_time,
)
from .sources import (
    _account_field_cond, _audit_family, _close_all_failed_exists, _comment_prefix,
    _comment_starts_sql, _effective_reason, _effective_reason_sql, _event_kinds, _extend,
    _floor_audit, _floor_deals, _FLOORS, _is_abnormal_audit_field, _is_account_field,
    _is_platform_leg, _login_holders, _page, _placeholder_family, _platform_leg_cond, _Proto,
    _resolve_scope, _Row, _Scope, _search_users, _set_timeout, _shift_minutes, _Source, _sources,
    _walk,
)
from .protos import (
    _audit_proto, _audit_single, _collapse_shared_deals, _deal_proto, _EVENT_PARAM_KEYS,
    _event_proto, _family_kind, _group_audit, _group_stopouts, _merge_auto_trails, _order_kind,
    _order_note, _order_position, _order_proto, _order_status, _register_proto, _system_kind,
    _tz_noise,
)
from .context import _Ctx, _enrich, _expected_leg_volume, _leg_created, _match_platform_legs
from .params import (
    _audit_params, _BRIDGE_CLOSE_MESSAGES, _bulk_params, _changes, _close_all_params,
    _close_params, _COMP_NUMERIC, _COMP_TIME, _comp_value, _deal_params, _is_google_signup,
    _order_params, _pair, _partial_without_pos_volume, _pending_sltp_op, _register_params,
    _register_trial_row, _sltp_op, _trial_folded, _went_through_bridge, _went_through_gateway,
)
from .listing import (
    _auth_lost, _build, _finalize, _item, _protos_from_rows, _safe_finalize, list_activity,
)
from .detail import (
    _audit_raw, _audit_row_filter, _deal_raw, _event_raw, _is_trail_order, _order_raw,
    _position_protos, _position_rows, _position_steps, _resolve_audit_group, _trail_group,
    _trail_run, _user_raw, get_item,
)
