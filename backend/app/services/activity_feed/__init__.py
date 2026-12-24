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
from .kinds import (  # noqa: F401
    ACTOR_TYPES, KIND_CATEGORY, KINDS, LIMIT_DEFAULT, LIMIT_MAX, STATUSES, TAGS,
)
from .values import _parse_dt, decode_cursor, encode_cursor, FeedError, parse_time  # noqa: F401
from .sources import (  # noqa: F401
    _audit_family, _effective_reason, _effective_reason_sql, _is_platform_leg, _platform_leg_cond,
    _search_users, _set_timeout,
)
from . import protos  # noqa: F401
from . import context  # noqa: F401
from .params import _audit_params, _order_params  # noqa: F401
from .listing import list_activity  # noqa: F401
from .detail import get_item  # noqa: F401
