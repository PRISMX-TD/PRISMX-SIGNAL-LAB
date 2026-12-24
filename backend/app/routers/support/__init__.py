"""客服台路由（设计 docs/superpowers/specs/2026-10-17-support-desk-design.md）。

两组：
- `router`（/support，require_staff）：客服与管理员共用的工作台——查找用户、客户卡片、查看完整电话、
  受限操作（重发验证 / 解绑 / 重置试用 / 补偿天数）、我的跟进、跟进记录、站内来信、申请、模板。
- `admin_router`（/admin/support，require_admin）：客服管理——成员 / tier / 查看上限、跟进分配 /
  收回 / 改派 / 延期、跟进进度与完整记录、待审批、转化审核与补录、业绩看板、模板维护、客服台设置。

权限全部在后端：客户信息只经 services/support_view.serialize_customer 输出；可见范围见
_visible_user。所有查看敏感信息与写操作都进操作日志（actor_type=support，admin 记 admin）。
客服接口不提供导出、批量浏览，列表单页最多 50。

Support-desk routes. `router` (/support, require_staff) is the shared workbench;
`admin_router` (/admin/support, require_admin) manages staff, assignments,
follow-up progress and records, approvals, stats, templates and settings.
Every permission is enforced here:
customer data only leaves through support_view.serialize_customer, visibility is
_visible_user, and every sensitive view or write is logged. No exports, no bulk
browsing, pages capped at 50.
"""
from __future__ import annotations

# 拆成几个文件，外面照旧从这里取 / split into files; importers keep using this module
from .common import (
    _conversion_view, _follow_up_view, _loads, _names, _note_view, _now, _PRIORITY_RANK,
    _request_view, _template_view, admin_router, ASSIGN_MAX, AssignIn, ChannelT, CheckIn,
    CompDaysIn, ConversionRequestIn, ConversionReviewIn, ExtendIn, FollowUpNoteIn,
    FollowUpPatchIn, FollowUpRequestIn, GoalT, IdsIn, logger, ManualConversionIn, MemberPatchIn,
    MessageIn, NOTE_EXCERPT, PAGE_MAX, PriorityT, RATE_LIMIT_SUPPORT_SEND,
    RATE_LIMIT_SUPPORT_WRITE, ReasonIn, ReassignIn, ReviewIn, router, StaffStatusT, STALE_DAYS,
    SupportSettingsIn, TemplateIn, TemplatePatchIn, UnbindIn,
)
from .customer import (
    _comp_days_granted_by, _comp_days_used, _ctx, _has_ticket, _my_active_follow_up,
    _reveal_limit, _support_reset_count, _visible_user, apply_comp_days,
    COMP_DAYS_ACTOR_DAILY_MAX, COMP_DAYS_WINDOW_DAYS, SEARCH_RATE_LIMIT, support_comp_days,
    support_conversion_request, support_customer, support_do_not_contact,
    support_follow_up_request, support_lucky_deliver, support_me, support_message,
    support_resend_verification, support_reset_trial, support_reveal_phone, support_search,
    support_unbind_mt5,
)
from .mine import (
    _my_follow_up, _require_template_writer, support_follow_up_detail, support_follow_up_note,
    support_follow_up_patch, support_my_follow_ups, support_my_requests, support_template_create,
    support_template_patch, support_templates,
)
from .admin import (
    _active_staff, _admin_ctx, _assign_blockers, admin_follow_up_assign, admin_follow_up_check,
    admin_support_member_patch, admin_support_members, admin_support_settings,
    admin_support_settings_put,
)
from .admin_follow import (
    _active_follow_ups, _is_stale, _last_note_sq, _like_escape, _note_excerpt, _note_stats,
    admin_clear_do_not_contact, admin_follow_up_detail, admin_follow_up_extend,
    admin_follow_up_list, admin_follow_up_reassign, admin_follow_up_revoke,
)
from .admin_review import (
    _pending_request, admin_support_conversion_create, admin_support_conversion_review,
    admin_support_conversions, admin_support_progress, admin_support_request_approve,
    admin_support_request_reject, admin_support_requests, admin_support_stats,
    admin_support_template_create, admin_support_template_delete, admin_support_template_patch,
    admin_support_templates,
)
