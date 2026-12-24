"""管理后台：用户、比赛、看板、平台设置 / admin console: users, competitions, dashboard, settings"""
import re
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, field_validator

from .common import LOGIN_PATTERN, SYMBOL_PATTERN


# ---------- 管理后台 / Admin ----------
class AdminUserOut(BaseModel):
    id: str
    email: str
    # 存量用户为空（上线前注册的一律豁免），不是数据缺失
    # Empty for grandfathered accounts registered before this shipped — not missing data
    phone: str | None = None
    # 用户自己设的昵称（榜单/主页展示名），没设过为空
    # User-chosen display nickname; empty if never set
    nickname: str | None = None
    role: str
    plan: str
    planExpiresAt: datetime | None = None
    planNote: str | None = None
    createdAt: datetime | None = None
    lastActiveAt: datetime | None = None
    mt5AccountCount: int = 0
    # 停用状态。null = 正常；有值 = 已被停用，该账号的所有接口都在返回 403。
    # 与 plan 无关（停用是闸门、plan 是等级，见 models 里 disabled_at 的说明），
    # 所以列表里必须**单独**看得见——只看 plan 的话，一个被封的 PRO 和一个正常的
    # PRO 在管理端长得一模一样。
    # Disabled state; null = normal. Independent of plan (a gate, not a tier —
    # see disabled_at in models), so it has to be visible on its own: judged by
    # plan alone, a banned PRO and an active PRO look identical in the console.
    disabledAt: datetime | None = None
    disabledReason: str | None = None
    # 注册归因：这个用户算在哪条邀请链接名下（invite_links.code），也就是哪个
    # 代理能在 /agent 页看到他。列表里必须看得见——看不见就没法核对批量指派改
    # 对了没有，而这个字段此前只有数据库里有，后台任何页面都读不到它。
    # 这里只回码不回链接备注：备注是 invite_links 那张表的字段，会被改名，
    # 跟着快照到用户行上迟早对不上。前端本来就要拉链接列表做下拉，映射成
    # 名字在那边做。
    # Signup attribution: which invite link (invite_links.code) this user counts
    # towards — i.e. which agent sees them on /agent. It has to be visible in the
    # list, or there is no way to check that a bulk assignment landed on the right
    # people; until now the column existed only in the database. Only the code is
    # returned, never the link's label: labels get renamed, and a snapshot of one
    # on the user row would drift. The frontend already fetches the link list for
    # its dropdown and maps code to name there.
    inviteCode: str | None = None
    # 归属代理（rev 50，users.agent_user_id）与他的邮箱；代理本人这一列不参与范围判断。
    # The owning agent (rev 50) and their email; meaningless for agents themselves.
    agentUserId: str | None = None
    agentEmail: str | None = None
    # 他本人是不是代理（在 agent_nodes 里）。/ Whether this user is an agent.
    isAgent: bool = False
    # 邮箱验证时间；null = 还没验证（只可能是上线后用邮箱密码注册的新账号）。
    # 收不到验证信的用户找客服时，管理员据此判断并可手动标记（见
    # admin.mark_email_verified）。
    # When the email was verified; null = not yet (only post-launch password
    # sign-ups). Lets support spot users whose mail never arrives and mark them.
    emailVerifiedAt: datetime | None = None
    # 客服台（rev 41）：仅 role='support' 有意义 / support desk, meaningful for role='support'
    supportTier: str | None = None
    supportRevealLimit: int | None = None


class AdminUserDisableIn(BaseModel):
    """停用某账号。原因会**原样展示给被停用的用户**（见 deps.get_current_user），
    所以别写内部黑话；留空则用一句通用文案。
    Disabling an account. The reason is echoed verbatim to the user, so keep it
    presentable; empty falls back to a generic sentence."""

    reason: str | None = Field(default=None, max_length=256)


class AdminUserUpdate(BaseModel):
    # 仅传入要修改的字段；省略的字段保持不变 / only send fields to change; omitted ones are left alone
    # rev 41 起多一个 support（客服），见设计 2026-10-17 §2。
    # rev 41 adds support (the support-desk role), see the 2026-10-17 design §2.
    role: Literal["user", "support", "admin"] | None = None
    # 客服分级 internal / outsourced；显式 null = 清除（按外包处理）。
    # Support tier; explicit null clears it (treated as outsourced).
    supportTier: Literal["internal", "outsourced"] | None = None
    plan: Literal["FREE", "PRO"] | None = None
    # 显式传 null 表示清除到期时间（永久）；不传表示不修改。用 sentinel 区分二者较繁琐，
    # 这里采用「传字段就是要设置这个值，包括 None」的简单约定，交由前端保证语义。
    # Explicit null clears the expiry (never expires); omitting the field
    # entirely leaves it unchanged. We rely on Pydantic's exclude_unset to
    # tell "omitted" from "explicitly set to null" instead of a sentinel.
    planExpiresAt: datetime | None = Field(default=None)
    planNote: str | None = Field(default=None, max_length=256)
    # 注册归因码。语义同 planExpiresAt：不传 = 不动；显式传 null = 清除归因
    # （那个代理从此看不到这个人）；传字符串 = 改挂到这条链接下，码必须在
    # invite_links 里真实存在，否则 400——写进一个不存在的码不会报错，只会让
    # 这个人从此不属于任何代理，且没有任何地方会提示。
    # 刻意**不**连带改 plan_note：备注常是手写的，归因与备注是两件事，要一起
    # 改就在同一次批量里把两个字段都传上。
    # Attribution code. Same convention as planExpiresAt: omitted = unchanged,
    # explicit null = clear it (that agent stops seeing this user), a string =
    # reassign to that link. The code must exist in invite_links or this 400s —
    # writing an unknown code raises nothing and would silently orphan the user.
    # Deliberately does not touch plan_note: notes are often hand-written, and
    # the two are separate facts. Send both fields if you want both changed.
    inviteCode: str | None = Field(default=None, max_length=64)
    # 归属代理（rev 50）：不传 = 不动；null = 变成平台客户；传 user id = 改归这个代理（必须是代理）。
    # 与 inviteCode（来源，只影响广告统计）是两件事，互不连带。目标是代理本人时 409。
    # Owning agent (rev 50): omitted = unchanged, null = platform customer, an id =
    # that agent (must be one). Independent of inviteCode (the ad source). 409 for agents.
    agentUserId: str | None = Field(default=None, max_length=64)


class GamificationSettingsPatchIn(BaseModel):
    """游戏化设置组局部更新（管理端）：全部字段可选，只改传了的那些。

    用 model_fields_set 而非 `is not None` 判断是否传了某字段，照 ProfilePatchIn 的先例。

    Partial update for the gamification settings group (admin): every field
    is optional, only the ones actually sent are changed. Uses model_fields_set rather than `is not
    None` to tell "field sent" from "field absent", matching ProfilePatchIn's
    precedent.
    """

    userVisible: bool | None = None
    leaderboardVisible: bool | None = None
    competitionsVisible: bool | None = None
    minBaselineUsd: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    minTradesReturn: int | None = None
    minTradesWinrate: int | None = None
    winrateRequireProfit: bool | None = None
    personaVisible: bool | None = None
    personaAiComment: bool | None = None
    personaDemoPreview: bool | None = None
    personaGoals: bool | None = None
    personaAgentBoard: bool | None = None
    personaWeekAi: bool | None = None
    # 公开比赛（设计 §1.3/§1.7）：总开关与主推比赛 id（传 null 清空 = 自动挑选）。
    # Public competitions: master switch and featured id (null clears = automatic).
    competitionsPublicEnabled: bool | None = None
    featuredCompetitionId: str | None = Field(default=None, max_length=64)


class CompetitionCreateIn(BaseModel):
    """创建比赛（管理端，Phase 3 §1.7）。语义级校验（metric/enrollment 白名单、
    starts<ends、signup 赛的报名窗口）在路由层做，这里只管字段形状——原因同
    `GamificationSettingsPatchIn` 一带的先例：错误信息要双语，Pydantic 的
    field_validator 报错走的是英文 422，不是这里想要的 400 双语文案。
    """

    name: str
    description: str | None = None
    metric: str
    enrollment: str
    regOpensAt: datetime | None = None
    regClosesAt: datetime | None = None
    startsAt: datetime
    endsAt: datetime
    prizeNote: str | None = None
    # 参赛账户类型（real / demo）与本场专属门槛（留空 = 跟随全局设置）。
    # 语义级校验在路由层（同 metric/enrollment 的先例），这里只管字段形状。
    # Account track (real / demo) and this competition's own gates (omit to follow
    # the global settings). Semantic validation lives in the router, as with
    # metric/enrollment; this only declares the field shapes.
    track: str | None = None
    minBaselineUsd: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    maxBaselineUsd: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    minTrades: int | None = None
    # 公开推广（设计 §1.7）：语义校验（仅模拟赛 + 报名制 + https 开户链接）在路由层。
    # Public promotion (design §1.7); semantic checks live in the router.
    publicView: bool | None = None
    openAccountUrl: str | None = Field(default=None, max_length=500)


class CompetitionPatchIn(BaseModel):
    """编辑比赛（管理端）：全字段可选，用 model_fields_set 判断「传了哪些」——
    draft 状态可改的字段集合与非 draft 状态可改的字段集合不同，路由层要能区分
    「没传」和「传了但值不变」。`status` 单独处理（相邻前进校验），不与其余
    字段的 draft/非 draft 白名单校验混在一起。
    """

    name: str | None = None
    description: str | None = None
    metric: str | None = None
    enrollment: str | None = None
    regOpensAt: datetime | None = None
    regClosesAt: datetime | None = None
    startsAt: datetime | None = None
    endsAt: datetime | None = None
    prizeNote: str | None = None
    status: str | None = None
    # 与创建同义；三者都只在 draft 状态可改（见 _NON_DRAFT_ALLOWED）。
    # Same meaning as on create; all three are draft-only (see _NON_DRAFT_ALLOWED).
    track: str | None = None
    minBaselineUsd: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    maxBaselineUsd: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    minTrades: int | None = None
    # 公开推广（设计 §1.7）：语义校验（仅模拟赛 + 报名制 + https 开户链接）在路由层。
    # Public promotion (design §1.7); semantic checks live in the router.
    publicView: bool | None = None
    openAccountUrl: str | None = Field(default=None, max_length=500)


class CompetitionParticipantPatchIn(BaseModel):
    """参赛者管理（管理端）：取消/恢复资格，或隐藏其在公开榜上的名字。两者都可选、
    只改传了的（model_fields_set）。disqualifyReason 仅在 disqualified=True 时落库，
    恢复资格时路由层清空，不靠前端主动传 null。
    Participant admin: disqualify/requalify and/or hide the name on the public
    board; only sent fields change."""

    disqualified: bool | None = None
    disqualifyReason: str | None = None
    nameHidden: bool | None = None


class CompetitionRegisterIn(BaseModel):
    """比赛报名（用户端）：仅账户号，语义校验（本人名下/实盘/报名窗口）在
    `register_participant` 服务函数里做。"""

    mt5Login: str = Field(pattern=LOGIN_PATTERN)


class CompetitionPublicNameIn(BaseModel):
    """本人切换「在公开页显示我的昵称」（设计 §1.8/§3.3）。
    The entrant's own "show my nickname on the public page" switch."""

    show: bool


class CompetitionSettleIn(BaseModel):
    """终审（管理端）。acknowledgeFlags=True：前 10 名有完整性标记也照常终审（写审计）。
    整个请求体可省略，等同 acknowledgeFlags=False。"""

    acknowledgeFlags: bool = False


class AdminBulkUserUpdate(AdminUserUpdate):
    # 目标用户 id 列表；其余字段语义与 AdminUserUpdate 完全一致（仅传要改的字段）。
    # Target user ids; remaining fields behave exactly like AdminUserUpdate
    # (only send the fields you want to change).
    userIds: list[str] = Field(min_length=1, max_length=500)


# ── 管理后台看板 / admin overview dashboard ──────────────────────────────────
# 全部按 STATS_TZ 切天、剔除管理员；"活跃"= 当天打开过任一页面（page_visitor_days）。
# 口径见 docs/superpowers/specs/2026-09-16-admin-overview-dashboard-design.md §3/§5。

class CompareOut(BaseModel):
    current: int
    previous: int  # 紧邻本期之前、等长的对比期 / equal-length window right before


class OverviewRangeOut(BaseModel):
    start: str  # YYYY-MM-DD（STATS_TZ）
    end: str
    days: int
    compareStart: str
    compareEnd: str


class OverviewHeadlineOut(BaseModel):
    totalUsers: int
    activeToday: int   # 今天打开过页面的人 / opened a page today
    activeWeek: int    # 近 7 天 / last 7 days incl. today
    activeMonth: int   # 近 30 天 / last 30 days incl. today
    signups: CompareOut


class ActivityDayOut(BaseModel):
    date: str
    active: int
    signups: int


class FunnelStepsOut(BaseModel):
    """各步独立统计（"至少做过一次"），允许跳步，后一步不保证 ≤ 前一步。
    Independent steps; skipping is allowed so later steps need not be smaller."""
    registered: int
    # 潜在转化客户：还没绑 MT5、但最近一周常来的人。口径见
    # services/admin_overview 的 _potential_window / POTENTIAL_MIN_ACTIVE_DAYS。
    # Warm leads: no MT5 account yet but frequently active in the last week.
    potential: int
    bound: int     # 有 MT5 账号 / has an mt5_accounts row
    boundReal: int  # 其中有真仓（trade_mode == REAL）/ of which linked a real account
    boundDemo: int  # 其中有模拟仓（含比赛仓与未判定）/ of which linked a demo (incl. contest / unclassified)
    traded: int    # 有 FILLED 订单 / has a FILLED order


class FunnelWeekOut(FunnelStepsOut):
    weekStart: str  # 该周周一（STATS_TZ）/ Monday of that week


class FunnelOut(BaseModel):
    overall: FunnelStepsOut
    byWeek: list[FunnelWeekOut]  # 最近 8 周，升序 / last 8 weeks ascending


class PotentialCustomerOut(BaseModel):
    """一名潜在转化客户。带邮箱与手机号是因为这份名单的用途就是主动联系——
    只给人数没法行动；这两个字段管理端「用户管理」页本来就看得到，受众与权限相同。
    One warm lead. Email and phone are included because the whole point of this
    list is outreach; both are already visible on the admin user list."""
    id: str
    email: str
    nickname: str | None = None
    phone: str | None = None
    createdAt: datetime | None = None
    activeDays: int  # 窗口内打开过平台的天数 / days active within the window
    lastActiveDay: str | None = None  # 窗口内最后一次来的日期（STATS_TZ）


class TraderLevelRowOut(BaseModel):
    level: int   # 1~6
    key: str     # novice / junior / elite / senior / chief / legend
    # 当前处于该等级的人数。**不跟时间范围走**——回答"现在盘子长什么样"。
    total: int
    # 在所选时间段内升到该等级的人数。**不是 total 的子集**：本期升到 3 级的人
    # 现在可能已经是 4 级。/ Flow in the period, not a subset of the stock.
    reachedInRange: int


class AdminTraderLevelsOut(BaseModel):
    rangeStart: str
    rangeEnd: str
    totalUsers: int              # 非管理员用户总数，六级人数之和
    levels: list[TraderLevelRowOut]   # 1 级到 6 级，定长 6


class TraderLevelUserOut(BaseModel):
    id: str
    email: str
    nickname: str | None = None
    phone: str | None = None
    # 该用户**现在**的等级。scope=range 的名单里可能已经高于所查的那一级。
    currentLevel: int
    # 升到所查等级的时刻（UTC，精确到微秒；前端按秒显示）。
    reachedAt: datetime | None = None
    createdAt: datetime | None = None


class AdminTraderLevelUsersOut(BaseModel):
    level: int
    key: str
    scope: str        # all = 当前在这一级；range = 本期升到这一级
    rangeStart: str
    rangeEnd: str
    total: int        # 该 scope 下的总人数，可能大于 users 长度（受 limit 截断）
    users: list[TraderLevelUserOut]   # 达成时间倒序


class AdminPotentialCustomersOut(BaseModel):
    # 本周已过的天数（含今天）。**不是固定值**：周一是 1、周日是 7。低于
    # minActiveDays 时（周一 / 周二）名单必然为空，前端要照实说明而不是显示"没有"。
    # Days elapsed this week including today — 1 on Monday, 7 on Sunday. Below
    # minActiveDays the list is necessarily empty and the UI must say why.
    windowDays: int
    minActiveDays: int   # 门槛：本周内至少活跃这么多天 / minimum active days this week
    windowFrom: str      # 本周周一（STATS_TZ）/ Monday of this week
    # 符合条件的总人数。**可能大于 users 的长度**（受 limit 截断），前端要照实说明。
    # Total matching users; may exceed len(users) because of the limit.
    total: int
    users: list[PotentialCustomerOut]  # 活跃天数降序，同数按注册时间倒序


class RetentionPointOut(BaseModel):
    rate: float | None  # cohort 为空时 None / None when the cohort is empty
    cohortSize: int
    cohortFrom: str | None  # cohort 内最早/最晚注册日 / earliest & latest signup day in cohort
    cohortTo: str | None


class RetentionOut(BaseModel):
    d2: RetentionPointOut
    d7: RetentionPointOut
    d30: RetentionPointOut


class StrategyUsageOut(BaseModel):
    template: str      # 预设键；无模板归 "custom" / preset key or "custom"
    users: int         # 建过 / created at least one
    enabledUsers: int  # 当前启用中 / currently enabled


class TradingDayOut(BaseModel):
    date: str
    fills: int


class TradingOut(BaseModel):
    traders: CompareOut  # 有成交的人数 / distinct users with a fill
    fills: CompareOut    # 成交笔数 / fill count
    daily: list[TradingDayOut]


class AdminOverviewOut(BaseModel):
    range: OverviewRangeOut
    headline: OverviewHeadlineOut
    activityDaily: list[ActivityDayOut]
    funnel: FunnelOut
    retention: RetentionOut
    plans: dict[str, int]  # FREE / PRO_PAID / PRO_TRIAL（其它等级原样）
    strategies: list[StrategyUsageOut]
    trading: TradingOut
    visitorDataSince: str | None  # 最早一条访问标记（STATS_TZ 日期）；没有数据则 None
    # / earliest page_visitor_days marker (STATS_TZ date); None if the table is empty


class PageViewIn(BaseModel):
    """页面访问上报体。seconds 是本次在该页的停留秒数。

    上限交给路由层的 MAX_DWELL_SECONDS 截断而不在这里用 le= 卡死：超限是
    "挂着页面没看"这种正常现象，按上限计入即可，不该让整个请求 422 失败而
    丢掉这一次访问计数。负数则直接归零。

    Page-view report body; seconds is the dwell time on that page this visit.
    The cap is applied by the router's MAX_DWELL_SECONDS rather than a le=
    constraint here: exceeding it means "tab left open", a normal occurrence
    that should be clamped and counted, not 422'd into losing the view entirely.
    负数与 NaN/Inf 则在这里就拒掉。两者的区别在于"是不是可能真的发生"：挂着页面
    不看是常态，负的或非数值的停留时间没有任何合法产生路径，只能来自坏客户端或
    刻意构造。而 NaN 尤其必须拦在入口——夹取对它无效（`max(nan, 0.0)` 仍是 nan），
    累加进小时桶后 `total_seconds` 永久变成 NaN，均值与全站均值跟着 NaN，看板吐出
    的 JSON 连合法都不是，且随桶累加无法自愈，只能手工改库。

    Negatives and NaN/Inf are rejected here instead. The difference from the cap is
    whether the value can legitimately occur: a tab left open is normal, a negative
    or non-numeric dwell time has no legitimate origin. NaN in particular has to be
    stopped at the door — clamping doesn't touch it (`max(nan, 0.0)` is still nan),
    and once added to an hourly bucket that bucket's total_seconds is permanently
    NaN, taking the per-page and site-wide averages with it, emitting invalid JSON,
    and never recovering on its own.
    """
    path: str = Field(max_length=200)
    seconds: float = Field(ge=0, allow_inf_nan=False)


class PageDayPointOut(BaseModel):
    """某页面某一天的三个指标。没有数据的日期也会返回（三项全为 0），
    因为折线图需要连续的日期轴，缺日期会被画成直线跨过去。

    One day's three metrics for a page. Days with no data are still returned
    (all zeros): the line chart needs a contiguous date axis, and a missing day
    would be drawn as a straight line across the gap.
    """

    date: str  # ISO 日期 YYYY-MM-DD（STATS_TZ）
    visitors: int  # 当天访问过该页的去重用户数
    views: int
    avgSeconds: float


class PageStatOut(BaseModel):
    path: str
    views: int
    # 窗口内访问过该页的去重人数。**不等于 daily 里各天 visitors 之和**：
    # 同一个人多天来访，按天各算一次、去重后只算一个。
    # Distinct visitors for the window; NOT the sum of daily visitors, since one
    # person visiting on several days counts once here.
    visitors: int
    avgSeconds: float  # total_seconds / views，跨小时桶加权后的均值
    daily: list[PageDayPointOut]  # 按日期升序 / ascending by date


class AdminPageStatsOut(BaseModel):
    start: str  # 范围起止（STATS_TZ 日期）/ range bounds
    end: str
    days: int  # 统计窗口天数 / window size in days
    totalViews: int
    totalVisitors: int  # 全站去重人数，同样不是各页人数之和（一个人可看多页）
    avgSecondsOverall: float
    dates: list[str]  # 公共日期轴，与每个 page.daily 的顺序一致
    pages: list[PageStatOut]  # 按访问次数降序 / sorted by views desc


class SessionWindowOut(BaseModel):
    """交易时段定义。前端拿它拼「东京 09:00–18:00 (Asia/Tokyo)」这样的表头，
    时段区间因此只在后端定义一处，改了不用同步改前端。
    A trading session's definition; the UI builds its column header from this, so
    the windows live in exactly one place."""

    key: str  # asia / europe / newyork
    tz: str  # IANA 时区名，夏令时由它承担 / IANA zone; DST comes from it
    startHour: int
    endHour: int  # 左闭右开 / half-open


class HourOutcomeOut(BaseModel):
    """一天中某个钟点（UTC，0–23）在整个窗口内累计的止盈/止损笔数。

    **只含已判定的信号**：未判定的不出现在这张图上，等它真走出结果那天再计进来。
    后端不算百分比——一个钟点在薄窗口里只有三五笔时，百分比会在 100/0/50 之间
    跳，是否显示由前端按自己的样本门槛决定。

    钟点存 UTC，前端再旋转成浏览者本地钟点：后端不可能知道看的人在哪个时区，而
    24 个格子是一个完整的循环，旋转是无损的。

    这个模型取代了原来的 WeekdayOutcomeOut：产品要回答的是"一天里什么时候该盯"，
    星期几回答不了；方向也不再交叉拆分（24 × 2 个格子读不过来，而"做多还是做空
    更准"在详情区本来就有自己一块）。

    Take-profit / stop-loss counts for one hour of day (UTC, 0-23), accumulated
    across the whole window. **Resolved signals only**: unresolved ones are
    absent and join on the day they actually reach an outcome. No percentage is
    computed here — with a handful of trades in an hour a rate swings between
    100/0/50, so whether to show one is the UI's call against its own sample
    floor. Hours are stored in UTC and rotated into the viewer's local clock by
    the frontend: the backend cannot know the reader's zone, and 24 slots are a
    full cycle, so the rotation is lossless.

    This replaces WeekdayOutcomeOut: the product question is "when in the day
    should I watch", which a weekday cannot answer. There is no direction split
    either — 24 x 2 cells is more than anyone reads, and "long or short" already
    has its own block in the detail area.
    """

    tp: int
    sl: int


class WinRateBucketOut(BaseModel):
    """一个（策略, 时段）格子的胜负分布。
    Win/loss distribution for one (strategy, session) cell."""

    hitTp: int
    hitSl: int
    pending: int  # 尚未走出结果，不进分母 / no outcome yet; excluded from the denominator
    stale: int  # 行情追踪中断，不进分母 / tracking broke; excluded
    resolved: int  # hitTp + hitSl，即胜率的分母 / the win-rate denominator
    samples: int  # 窗口内该格子的全部信号数 / every signal in the cell
    # 分母为 0 时为 null，与「0% 胜率」区分开 / null on an empty denominator, distinct from a real 0%
    winRate: float | None
    # Wilson 95% 置信下限，推荐榜排序键；分母为 0 时 null / ranking key; null when unresolved
    wilsonLow: float | None
    # Wilson 区间上限。前端把 [low, high] 画成点图上的横杠——区间宽窄就是样本
    # 厚薄的可视化，5 笔的 50% 与 1296 笔的 50% 因此一眼可分。
    # The Wilson interval's upper bound; the UI draws [low, high] as a whisker,
    # making sample thickness visible rather than something to read in fine print.
    wilsonHigh: float | None
    # 窗口内已判定信号的平均判定秒数；无已判定时 null / mean seconds to resolution
    avgResolveSeconds: float | None
    # samples ÷ days × 7，一位小数 / normalized weekly signal count
    weeklySignals: float
    # 自窗口起点每 24h 一格的信号总数（含未判定），旧→新，长度=days。
    # 推荐卡的活跃度柱图用，回答"最近这几天忙不忙"。
    # 品种层与方向桶为 null（样本太薄不下发）。
    # Signal totals per 24h from the window start (unresolved included),
    # oldest→newest, length = days. Feeds the recommendation card's activity
    # sparkline. Null at the symbol layer and on side buckets.
    daily: list[int] | None = None
    # 按钟点（UTC，0–23）累计的止盈/止损，长度恒为 24，**只含已判定**。
    # 详情区的「哪个小时更准」图用，回答"一天里什么时候该盯"。
    # By hour of day (UTC, 0-23), always length 24, **resolved signals only**.
    # Feeds the detail area's "which hour is better" chart.
    hourly: list[HourOutcomeOut] | None = None


class SymbolWinRateOut(BaseModel):
    """一个（策略, 品种）组合的分时段胜率。桶结构与上层完全同构，
    前端用同一个渲染函数画所有层级。
    Per-(strategy, symbol) session breakdown; same bucket shape as the
    parent so the UI renders every level through one function."""

    symbol: str
    total: WinRateBucketOut
    sessions: dict[str, WinRateBucketOut]
    # 键为 BUY / SELL。方向认不出的历史行不进任何一侧，因此两者之和可能小于
    # total.samples——刻意如此，见 services/strategy_winrate.py 的 SIDE_KEYS。
    # Keyed BUY / SELL. Legacy rows with an unrecognized side join neither, so
    # the two may sum to less than total.samples — deliberate, see SIDE_KEYS.
    sides: dict[str, WinRateBucketOut] = Field(default_factory=dict)


class StrategyWinRateOut(BaseModel):
    # 空串表示 TradingView 警报没带 strategy 字段，前端显示成「未命名策略」
    # An empty string means the alert carried no strategy field; shown as "Unnamed"
    strategy: str
    total: WinRateBucketOut
    # 键为 asia / europe / newyork / outside。三个时段**允许重叠**（伦欧与纽约
    # 每天重叠约四小时），所以各时段 samples 之和 ≥ total.samples，不是笔误。
    # Keyed by asia / europe / newyork / outside. The sessions overlap by design
    # (London and New York share ~4h daily), so the per-session samples sum to
    # at least total.samples — not a bug.
    sessions: dict[str, WinRateBucketOut]
    # 品种子分层，按已判定笔数降序；overall 行恒为空列表
    # per-symbol sub-layer, resolved desc; always [] on the overall row
    # 键为 BUY / SELL。方向认不出的历史行不进任何一侧，因此两者之和可能小于
    # total.samples——刻意如此，见 services/strategy_winrate.py 的 SIDE_KEYS。
    # Keyed BUY / SELL. Legacy rows with an unrecognized side join neither, so
    # the two may sum to less than total.samples — deliberate, see SIDE_KEYS.
    sides: dict[str, WinRateBucketOut] = Field(default_factory=dict)
    symbols: list[SymbolWinRateOut] = Field(default_factory=list)


class AdminStrategyWinRateOut(BaseModel):
    days: int
    windowStart: datetime
    windowEnd: datetime
    # 最近一次成功判定胜负的时间，不受统计窗口限制。null = 从来没判定成功过。
    # 判定只在 POST /webhook/trend 带 high/low 时发生，这个时间戳是那条链路是否
    # 还活着的唯一直接读数。
    # When a signal was last resolved, independent of the stats window; null means
    # it never has. Resolution only runs when POST /webhook/trend carries
    # high/low, and this is the only direct readout of whether that path is alive.
    lastResolvedAt: datetime | None
    sessions: list[SessionWindowOut]
    overall: StrategyWinRateOut  # strategy 为空串，代表全部策略汇总 / all strategies combined
    strategies: list[StrategyWinRateOut]  # 已判定样本数降序 / by resolved samples desc


class AdminWinrateStrategyOut(BaseModel):
    """胜率公开设置页里的一行：一个策略、它的胜率、以及是否已公开。

    `resolved == 0` 表示这个策略近 N 天没有已判定的信号——可能是刚上线，也可能
    早已停用。这种行**照样返回**（`winRate` 为 null），设置页如实显示"近 N 天没有
    信号"：静默丢弃会让管理员以为自己没勾过它。

    One row on the win-rate publication settings page: a strategy, its win rate,
    and whether it is published. `resolved == 0` means no resolved signals in the
    window — newly added, or long retired. Such rows are still returned (with a
    null winRate) and the page says so explicitly; dropping them silently would
    read to an admin as "I never ticked that".
    """

    strategy: str
    resolved: int
    winRate: float | None
    public: bool


class AdminWinrateSettings(BaseModel):
    """胜率对外公开设置。读接口带上每个策略的胜率供管理员判断，写接口只收名单。
    Win-rate publication settings. The read side carries each strategy's win rate
    so the admin can decide; the write side takes only the list."""

    days: int
    strategies: list[AdminWinrateStrategyOut]


class AdminWinrateSettingsIn(BaseModel):
    # 公开名单，元素是 signals.indicator 里的原始策略名。空列表 = 一个都不公开。
    # The whitelist, holding raw signals.indicator names. Empty = publish nothing.
    publicStrategies: list[str] = Field(default_factory=list, max_length=200)


class AdminBrokerSettings(BaseModel):
    """合作券商锁设置（管理后台读写用同一形状）。
    Partner-broker lock settings (same shape for admin read & write)."""

    brokerLockEnabled: bool
    # 服务器名匹配关键字，大小写不敏感的包含匹配 / server-name keywords, case-insensitive substring
    brokerPatterns: list[str] = Field(default_factory=list, max_length=20)
    brokerDisplayName: str = Field(default="", max_length=64)
    brokerReferralUrl: str = Field(default="", max_length=512)


class AdminPricingSettings(BaseModel):
    """订阅定价设置 / Subscription pricing settings."""

    proMonthlyPrice: float = Field(ge=0, le=99999)
    proYearlyPrice: float = Field(ge=0, le=999999)
    saleEnabled: bool = False
    salePercent: int = Field(default=0, ge=0, le=100)
    saleBadge: str = Field(default="", max_length=32)
    saleEndAt: str = Field(default="", max_length=25)  # ISO date string or empty


class AdminTrialSettings(BaseModel):
    """免费试用设置 / Free-trial settings."""

    trialEnabled: bool = False
    trialDays: int = Field(default=7, ge=1, le=90)


class AdminSocialSettings(BaseModel):
    """官方社交主页地址（管理后台读写用同一形状）。

    五个字段各自独立，留空 = 不展示该平台的入口。校验只认 http(s)：这些值
    会直接变成页面上的 href，`javascript:` 之类的协议必须挡在写入之前（读取
    侧还有一道，见 settings_store._load_social_from_db）。

    Official social links (same shape for admin read & write). Each field is
    independent; empty means that platform gets no entry point. Only http(s)
    passes validation — these become hrefs, so schemes like `javascript:` are
    rejected at write time (and again on read, see settings_store).
    """

    facebookUrl: str = Field(default="", max_length=512)
    instagramUrl: str = Field(default="", max_length=512)
    xUrl: str = Field(default="", max_length=512)
    discordUrl: str = Field(default="", max_length=512)
    telegramUrl: str = Field(default="", max_length=512)

    @field_validator("facebookUrl", "instagramUrl", "xUrl", "discordUrl", "telegramUrl")
    @classmethod
    def _http_only(cls, v: str) -> str:
        v = (v or "").strip()
        if v and not re.match(r"^https?://", v, re.IGNORECASE):
            raise ValueError("链接必须以 http(s):// 开头 / link must start with http(s)://")
        return v


class AdminApiEntries(BaseModel):
    """管理员追加的后端入口列表（2026-11-11）：https 基址，按顺序，最多 20 个。
    写入时逐个校验，有一个不合格就整份拒绝（不悄悄丢掉，管理员要知道哪行写错了）。
    Admin-added API bases (2026-11-11): https bases in order, at most 20. Each is validated on
    write and one bad line rejects the whole list (nothing silently dropped)."""

    entries: list[str] = Field(default_factory=list, max_length=20)

    @field_validator("entries")
    @classmethod
    def _valid_entries(cls, v: list[str]) -> list[str]:
        from app.services.settings_store import normalize_api_entry

        out: list[str] = []
        for item in v:
            if not (item or "").strip():
                continue
            n = normalize_api_entry(item)
            if n is None:
                raise ValueError(f"入口地址不合格（只能是 https://主机[:端口][/路径]）/ invalid entry: {item[:80]}")
            if n not in out:
                out.append(n)
        return out


class AdminEmailGateSettings(BaseModel):
    """一次性邮箱闸门设置（管理后台读写用同一形状）。

    两个增补名单是「在内置规则之外」的手工干预，不是内置规则的副本：内置放行表
    （services/email_domains.ALLOW_DOMAINS）和打包的黑名单快照都在代码里，后台
    看不到也改不了。这么分是故意的——国内主流邮箱的放行不该依赖某次后台操作
    没被人误删。

    条目在写入前统一规范化（小写、去掉粘贴时常带的 @ 前缀与结尾的点），并去重。
    非法条目直接丢弃而不是报错：管理员在一个多行输入框里贴一串域名，为其中一行
    的空白或笔误让整次保存失败，只会让人改半天不知道错在哪。

    Disposable-email gate settings (same shape for admin read & write). The two
    supplementary lists sit *on top of* the built-in rules rather than replacing
    them: the allowlist and the vendored blocklist live in code, invisible and
    unremovable from the panel — deliberately, so that letting Chinese mailboxes
    through never depends on an admin action not being undone. Entries are
    normalised and de-duplicated on write; malformed ones are dropped rather than
    failing the whole save, since these are pasted in bulk into a textarea.
    """

    disposableBlockEnabled: bool = True
    extraBlockedDomains: list[str] = Field(default_factory=list, max_length=500)
    extraAllowedDomains: list[str] = Field(default_factory=list, max_length=500)

    @field_validator("extraBlockedDomains", "extraAllowedDomains")
    @classmethod
    def _clean_domains(cls, v: list[str]) -> list[str]:
        from app.services.email_domains import normalize_domain

        out: list[str] = []
        for raw in v or []:
            d = normalize_domain(str(raw)[:253])
            if d and d not in out:
                out.append(d)
        return out


class AdminCandleSettings(BaseModel):
    """K 线历史保留策略设置 / Candle-history retention settings."""

    m1RetentionDays: int = Field(default=30, ge=1, le=365)


class AdminStrategySettings(BaseModel):
    """自定义策略平台设置 / Custom-strategy platform settings."""

    maxStrategiesPerUser: int = Field(default=3, ge=1, le=50)
    proOnly: bool = Field(default=True)


class AdminStrategyCostEntry(BaseModel):
    """单个品种的成本覆盖项 / one symbol's cost override."""

    symbol: str = Field(pattern=SYMBOL_PATTERN)
    spread: float = Field(ge=0, le=10_000)
    commissionPerLot: float = Field(ge=0, le=10_000)
    slippage: float = Field(ge=0, le=10_000)


class AdminStrategyCosts(BaseModel):
    """策略回测/实盘的交易成本配置。点差与滑点为价格单位；手续费为一手往返
    合计、折算到价格单位（见 services/strategy/costs.py）。defaultSpread /
    defaultSlippage 只用来补 perSymbol 条目里缺的字段；没配置的品种按价格比例
    的默认值（settings_store 的 default_*_frac）计成本。
    Trading-cost config for strategy backtests and live evaluation. Spread and
    slippage are price units; commission is per lot, round trip, in price units
    (see services/strategy/costs.py). defaultSpread / defaultSlippage only fill
    fields missing from a perSymbol entry; unconfigured symbols use the
    price-proportional defaults (default_*_frac in settings_store)."""

    defaultSpread: float = Field(default=0.2, ge=0, le=10_000)
    defaultCommissionPerLot: float = Field(default=0.0, ge=0, le=10_000)
    defaultSlippage: float = Field(default=0.05, ge=0, le=10_000)
    perSymbol: list[AdminStrategyCostEntry] = Field(default_factory=list)
