"""邀请链接、代理页、代理层级 / invite links, agent view and hierarchy"""
from datetime import date, datetime
from typing import Literal

from pydantic import BaseModel, EmailStr, Field

from .admin import ActivityDayOut, OverviewHeadlineOut, OverviewRangeOut


# ---------- 邀请链接 / Invite links ----------
class InviteClickRequest(BaseModel):
    code: str = Field(min_length=1, max_length=32)


class PublicCompEventIn(BaseModel):
    """公开比赛页漏斗打点（设计 §3.1）。字段只限长度不限取值：坏 compId / step 在服务层
    静默丢弃，接口永远 204，不给探测口。
    Funnel event from the public competition page. Only lengths are bounded; bad
    values are dropped silently in the service so the endpoint is always 204."""
    compId: str = Field(max_length=64)
    step: str = Field(max_length=16)
    ref: str | None = Field(default=None, max_length=64)


class GuestPreviewEventIn(BaseModel):
    """游客预览漏斗打点。同 PublicCompEventIn：只限长度，坏值在服务层静默丢弃，接口永远 204。
    Guest-preview funnel event. Like PublicCompEventIn: lengths only, bad values are
    dropped in the service and the endpoint is always 204."""
    mode: str = Field(max_length=16)
    step: str = Field(max_length=16)


class GuestPreviewFunnelRow(BaseModel):
    day: str
    mode: str
    step: str
    count: int


class AdminGuestPreviewOut(BaseModel):
    """管理端「游客预览」：开关 + 近 30 天漏斗计数（按天、模式、步骤）。
    Admin guest preview: the switch plus 30 days of funnel counters."""
    enabled: bool
    funnel: list[GuestPreviewFunnelRow]


class AdminGuestPreviewIn(BaseModel):
    enabled: bool


class InviteLinkCreate(BaseModel):
    label: str = Field(min_length=1, max_length=64)
    # 渠道标签（自由文本，管理端给建议值）；空白当未填。/ Free-text channel tag; blank = none.
    channel: str | None = Field(default=None, max_length=32)
    # 关联比赛即为比赛推广链接（设计 §1.1）；创建后不可改，InviteLinkUpdate 里没有它。
    # Set = competition promo link (spec §1.1); immutable, so absent from InviteLinkUpdate.
    competitionId: str | None = Field(default=None, max_length=64)


class InviteLinkUpdate(BaseModel):
    # 仅传要改的字段（exclude_unset 语义，同 AdminUserUpdate）。
    # Only send fields to change (exclude_unset semantics, like AdminUserUpdate).
    label: str | None = Field(default=None, min_length=1, max_length=64)
    isActive: bool | None = None
    grantsTrial: bool | None = None
    # 传 null 或空白即清除渠道。/ null or blank clears the channel.
    channel: str | None = Field(default=None, max_length=32)
    # 代理专属开户链接（只给非比赛链接）；null 或空白清除。上限放宽到 2048 只为挡超大包，
    # 真正的 500 字符上限与域名规则在 services/open_account.py，超了回 400 而不是 422。
    # Agent open-account URL (non-competition links only); null/blank clears. 2048 only
    # bounds the payload — the real 500-char/host rules live in services/open_account.py.
    openAccountUrl: str | None = Field(default=None, max_length=2048)


class InviteLinkOut(BaseModel):
    id: str
    code: str
    label: str
    clicks: int
    # 经此链接注册的用户数：按 users.invite_code 分组统计，与备注文本解耦，
    # 管理员手改备注不影响这个数字。
    # Signups attributed to this link, grouped by users.invite_code — decoupled
    # from the note text, so hand-edited notes never skew it.
    registrations: int = 0
    isActive: bool
    # 经此链接注册是否自动开通 PRO 试用。是否**真的**会发还要看全局试用总闸
    # （见 invite.py 的 _trial_grant_days），管理页据此在总闸关闭时把这一列置灰。
    # Whether signups through this link auto-receive the PRO trial. Whether it
    # actually fires also depends on the global trial gate; the admin panel
    # greys the column out when that gate is closed.
    grantsTrial: bool = False
    createdAt: datetime | None = None
    # 链接主人（rev 50 起 0 或 1 个，见 InviteLink.owner_user_id）。保留列表形状，老前端照读。
    # The link's owner (0 or 1 since rev 50); kept as a list so older clients still read it.
    agents: list["InviteLinkAgentOut"] = []
    # 经这条链接注册、此刻仍归这条链接主人的普通客户数——转主人弹窗里「连同 N 位客户迁移」用。
    # Customers from this link still owned by its owner; the transfer dialog's N.
    ownedCustomers: int = 0
    # 比赛推广链接（设计 §1.1）：competitionId 非空即是，创建后不可改。competitionName
    # 顺带给出，列表不必再拉比赛表（比赛行不在时为 null）。channel 是自由文本渠道标签。
    # Competition promo link (spec §1.1): set iff competitionId is non-null,
    # immutable after creation. competitionName rides along so the list needn't
    # fetch competitions (null if the row is gone). channel is a free-text tag.
    competitionId: str | None = None
    competitionName: str | None = None
    channel: str | None = None
    # 分类由数据推导、不落库：competition（关联了比赛）/ agent（有代理）/ platform（其余）。
    # Derived, never stored: competition / agent (has agents) / platform (neither).
    kind: Literal["competition", "agent", "platform"] = "platform"
    # 比赛链接的报名数：该场比赛里、经本链接注册（users.invite_code）且未取消资格的
    # 参赛条目数（按条目，一人两个账户算两条）；非比赛链接恒为 0。
    # Competition links only: live (not disqualified) entries in that competition
    # by users attributed to this link — counted per entry; 0 for other kinds.
    entries: int = 0
    # 本运营月（stats 时区）1 日 00:00 起经本链接注册的人数，统计条「本月注册」用。
    # Signups through this link since the 1st of the current ops-timezone month.
    registrationsMonth: int = 0
    # 代理专属开户链接（rev 36）；null = 访客用比赛默认的。/ Agent open-account URL; null = comp default.
    openAccountUrl: str | None = None
    # 软删时间（rev 37）；只有 includeDeleted 列表里才会非空。/ Soft-delete time; only
    # ever non-null in an includeDeleted listing.
    deletedAt: datetime | None = None


class InviteLinkAgentOut(BaseModel):
    userId: str
    email: str
    nickname: str | None = None
    assignedAt: datetime | None = None
    # 代理层级（rev 47）：他是第几级。/ The agent's level in the hierarchy (rev 47).
    level: int | None = None


# ---------- 代理页 / Agent view ----------
class AgentLinkOut(BaseModel):
    """代理看到的一条链接。刻意**不含** grantsTrial：送不送试用是管理员与全局总闸
    之间的事，代理只需要知道链接是否还在用。
    One link as seen by its agent. grantsTrial is deliberately absent: whether a
    link grants trials is between the admin and the global gate; the agent only
    needs to know whether the link is still live."""
    id: str
    code: str
    label: str
    clicks: int
    registrations: int = 0
    # 经此链接注册的人里，近 7 天（含今天，按 STATS_TZ 切天）打开过任一页面的人数。
    # 口径与管理看板完全一致（page_visitor_days 有行 = 活跃），刻意不用
    # users.last_active_at：那一列任何带凭证的请求都会打（App 在后台静默刷数据也
    # 算），拿它报给代理会把"手机装着没卸载"说成"还在用"。
    # Distinct people among this link's signups who opened any page in the last 7
    # days (today included, STATS_TZ). Same definition as the admin dashboard (a
    # page_visitor_days row = active); deliberately not users.last_active_at,
    # which any authenticated request bumps — including the app's background
    # refreshes — and would report "app still installed" as "still using it".
    activeUsers7d: int = 0
    # 经此链接注册的人里，至少还有一个有效 MT5 绑定的人数（已撤销的绑定不算，
    # 见 MT5Account.revoked_at）。数的是**人**不是账号：一个人绑两个账号仍是 1。
    # People with at least one live MT5 binding (revoked ones excluded). Counts
    # people, not accounts: two accounts on one person is still 1.
    mt5Users: int = 0
    isActive: bool
    createdAt: datetime | None = None
    # 代理自己设的开户链接（rev 36），代理页可改。/ The agent's own open-account URL, editable.
    openAccountUrl: str | None = None


class AgentOpenAccountUrlUpdate(BaseModel):
    """代理设置自己链接的开户链接；null 或空白清除。规则见 services/open_account.py。
    The agent sets their link's open-account URL; null/blank clears."""
    url: str | None = Field(default=None, max_length=2048)


class AgentMT5AccountOut(BaseModel):
    """代理名单里的一个 MT5 绑定：打码账号号、服务器、实盘/模拟、还连不连得上。

    账号号打码（`identity.mask_account`，*****678）与排行榜同一口径：代理需要能对
    上"这个人到底绑没绑、绑的是不是实盘"，不需要能原样抄走别人的交易账户号。

    **资金一概不下发**——余额、净值、杠杆、保证金都不在这里。用户绑定 MT5 是为了
    跟单，从没被告知过自己的资金规模会给推荐人看；这条线一旦开了就收不回来。

    **只说"连没连上"，不说通道、不说瞬时在线、不说最近连接时刻**（2026-09-19 定）。
    前一版按通道分了「直连 · 已接入 / 桥接 · 在线 / 最近连接 X」等五六种说法，负责
    人的判断是代理用不上这些：他要的只是"这个人接进来了没有"。那些区分本身也是
    麻烦的来源——桥接的在线随客户关电脑闪烁，直连的"在线"其实是平台自己那台网关的
    健康状态、全站共享（写在客户那一行上等于把平台抖动说成客户掉线）。都删掉了，
    别再加回来；要加先想清楚代理拿它去做什么。

    One MT5 binding on an agent's list: masked login, server, real/demo, and
    whether it is usable. No balance, equity, leverage or margin is ever
    included: users bound MT5 to copy trades and were never told their account
    size would be shown to whoever referred them.

    It reports connected-or-not and nothing else — no channel, no live/offline,
    no last-seen timestamp (product decision, 2026-09-19). The previous cut split
    those five ways by channel; an agent only needs "did this person get set up".
    The distinctions were also the problem: a bridge account's online state
    flickers as the client closes their laptop, and a gateway account's "online"
    is really the platform's own gateway health, shared site-wide, which printed
    on a client's row turns a platform blip into a client walking away.
    """
    # 打码后的账户号 / masked account number
    login: str
    # 券商服务器名（如 "Broker-Real 3"）；未上报为 null / broker server name
    server: str | None = None
    # 'real' / 'demo' / 'contest' / null（未判定）。由 MT5Account.trade_mode 映射，
    # 不下发 trade_mode_source：「自报还是券商判的」是风控口径，代理看了只会误读。
    # Mapped from trade_mode; trade_mode_source is withheld — self-reported vs
    # broker-derived is a risk-control distinction an agent would misread.
    accountType: Literal["real", "demo", "contest"] | None = None
    # 这条绑定此刻还能不能跟单。直连 = 授权未作废（作废的原因是券商侧改过密码，
    # 要客户重新验证一次主密码，见 services/gateway_binding）；桥接 = 绑定还在
    # （软删的行根本不下发，见 invite._mt5_accounts）。
    #
    # False 的行仍然列出、由前端压灰标「未连接」，不是隐藏：跟能用的账号长得一样
    # 会让代理以为客户在跟单，其实没有。
    #
    # Whether this binding can currently copy trades: gateway = authorisation not
    # revoked; bridge = the binding still exists (soft-removed rows are never
    # sent at all). False rows are still listed and greyed out rather than
    # hidden — looking identical to a working account would have the agent
    # believe their client is trading when they are not.
    connected: bool = True


class AgentLinkUserOut(BaseModel):
    """代理名单里的一个用户：昵称、邮箱、等级、注册时间、最近活跃日、MT5 绑定。

    邮箱给完整值（2026-09-15 产品决定，此前是打码的 `ab***@域名`）：代理要能联系
    到自己带来的人，打码等于这一列没用。**手机号与用户 id 仍然不给**——手机号是
    另一个量级的个人信息，id 则是能拿去撞其他接口的标识，代理页一个都用不上。

    2026-09-19 加了活跃与 MT5 两块（产品决定）。加的时候守住两条线，后来者别越过：
    活跃只到天、不到时刻（源表本来就只存到天），MT5 只说"绑没绑、是不是实盘、还
    连不连得上"、不说钱。判断新字段该不该加的标准是"代理拿它去做什么"：提醒人
    重连、跟进不活跃的人，都用不到精确到分钟的行踪或对方的账户余额。

    One user on an agent's list: nickname, email, tier, signup time, last active
    day and MT5 bindings. The email is real (product decision, 2026-09-15) so the
    agent can reach the people they brought in; phone and user id stay withheld.
    Activity and MT5 were added on 2026-09-19 with two lines held that later
    changes should not cross: activity is day-granular only, and MT5 says whether
    an account is bound, real, and reachable — never how much money is in it. The
    test for a new field is what the agent would *do* with it; nudging someone to
    reconnect needs neither minute-level whereabouts nor their balance."""
    nickname: str | None = None
    email: str
    plan: str
    createdAt: datetime | None = None
    # 会员到期时间；FREE 或不限期都是 null。代理能改到期日（见 AgentPlanUpdate），
    # 不下发这一列他就看不到自己改成了什么。
    # Membership expiry; null for FREE and for never-expiring grants alike.
    # Shipped because agents can change it and need to see the result.
    planExpiresAt: datetime | None = None
    # 最近活跃日（STATS_TZ 日期，口径同 activeUsers7d）。**只到天**，不给时刻：
    # page_visitor_days 本来就只存到天，正是为了让"某人几点在看哪个页面"这种问题
    # 在结构上问不出来（见该模型注释）。超过 400 天的记录会被清理，故老用户可能为 null。
    # Last active day (STATS_TZ). Day granularity only, by construction: the
    # source table stores no hour and no dwell time so that "what was this person
    # looking at at 3pm" cannot be asked. Rows older than 400 days are pruned.
    lastActiveDay: date | None = None
    # 该用户名下的 MT5 绑定，能用的在前。空数组 = 从未绑过（前端显示「未连接」）。
    # This user's MT5 bindings, usable ones first. Empty = never bound.
    mt5Accounts: list[AgentMT5AccountOut] = []


class AgentOverviewOut(BaseModel):
    """代理看板：与管理看板同一套口径，只是把范围收在「这条链接带来的人」上。

    字段类型直接复用管理看板的（OverviewRangeOut / OverviewHeadlineOut /
    ActivityDayOut），数字也由同一批函数算出（services/admin_overview 的
    headline / activity_daily，多传一个 scope 条件）。两边共用的理由见那个模块
    顶部：代理页另写一份查询，"活跃"迟早会漂成两个意思，而页面上看不出来。

    刻意**不含**漏斗、留存、等级分布、策略与交易使用——那些是运营看全站用的，
    代理拿不到也用不上。

    The agent dashboard: the admin dashboard's semantics, scoped to the people
    one link brought in. Same types and the same functions produce the numbers
    (with one extra scope filter), because a second copy would drift. Funnel,
    retention, plan mix, strategy and trading usage are deliberately absent.
    """
    range: OverviewRangeOut
    headline: OverviewHeadlineOut
    activity: list[ActivityDayOut]


class AgentPlanUpdate(BaseModel):
    """代理调整自己名下某个客户的会员：延长 PRO，或降回 FREE。

    用邮箱定位而不是 user id：名单里本来就有完整邮箱（2026-09-15 定），而 user id
    至今没下发过，为了一个写操作把它放出去不值当——服务端按 (链接, 邮箱) 查人，
    查不到就是 404，和"不是你的人"同一个回答。

    Identifies the target by email rather than user id: the list already shows
    the real email, and shipping ids just to enable one write is not worth it.
    The server resolves (link, email) and answers 404 either way.
    """
    email: EmailStr
    # extend = 在现有到期日（已过期或 FREE 则从此刻）基础上往后加 days 天，并置为 PRO；
    # downgrade = 直接降回 FREE 并清空到期日。
    # extend adds days on top of the current expiry (or now, if lapsed/FREE) and
    # sets PRO; downgrade drops to FREE and clears the expiry.
    action: Literal["extend", "downgrade"]
    # 单次延长上限 60 天（产品决定，2026-09-19）。要开一年就点六次——**这正是
    # 想要的摩擦**：防的是一次点出 2099 年，而不是防长期客户。
    # Hard cap of 60 days per call (product decision). A year takes six clicks;
    # the friction is the point — it stops a single click reaching year 2099.
    days: int | None = Field(default=None, ge=1, le=60)


# ---------- 代理层级（rev 47）/ agent hierarchy ----------


class AgentTeamNodeOut(BaseModel):
    """代理页「团队」里的一个代理（含自己那一行）。用邮箱当标识，理由同 AgentPlanUpdate：
    名单本来就给完整邮箱，user id 从不下发给代理。自己那一行的 parentEmail 恒为 null——
    下级看不到上级，这是硬规则，不是前端藏起来。
    数字：direct* 只算归属在他名下的客户（rev 50 起按 users.agent_user_id），teamCustomers
    再加上他整棵子树的。
    One agent in the "Team" view, the caller's own row included. Identified by
    email (user ids never reach agents). The caller's own parentEmail is always
    null: looking upwards is not possible by construction. direct* counts only
    their own links; teamCustomers adds their whole subtree.
    level 只给一级代理看（2026-10-24 产品决定）：二级起连自己是第几级都不知道，恒为 null。
    level is shown to top-level agents only; null for everyone below."""
    email: str
    nickname: str | None = None
    level: int | None = None
    parentEmail: str | None = None
    isSelf: bool = False
    directCustomers: int = 0
    teamCustomers: int = 0
    activeUsers7d: int = 0
    mt5Users: int = 0
    createdAt: datetime | None = None


class AgentTeamOut(BaseModel):
    """GET /agent/team：我是第几级、能不能改、最大层级、我这棵树（宽度优先，自己在最前）。
    isAgent = 在不在树上；level 只有一级代理才给（=1），二级起一律 null——下级不该知道自己
    （和下面每个人）是第几级（2026-10-24 产品决定）。
    isAgent: whether the caller is in the tree at all. level is given to top-level
    agents only (always 1); null below, so sub-agents never learn their depth."""
    isAgent: bool = False
    level: int | None = None
    canManage: bool = False
    # 能不能把直属客户升为推荐官（10-28）：除最后一级都能。一级另有 canManage，整棵树都能升。
    # May promote direct customers: every level but the last. Top level promotes tree-wide via canManage.
    canPromote: bool = False
    # rev 51：能不能给整支团队的客户改会员——管理员给的，与 canManage（一级才有）无关。
    # rev 51: may change plans for the whole team; granted by admins, independent of canManage.
    canSetPlan: bool = False
    # 2026-11-22：能不能看直属客户的交易报告——管理员按人给，默认关。
    # May view direct customers' trading reports; granted per ambassador by admins, off by default.
    canViewReports: bool = False
    maxDepth: int
    nodes: list[AgentTeamNodeOut] = []


class AgentTreeUserOut(AgentLinkUserOut):
    """「全部客户」里的一行：AgentLinkUserOut 的全部字段，加上他来自哪个代理（via*），
    以及他自己是不是代理（agentLevel，不是为 null）。
    One row of "All customers": every AgentLinkUserOut field plus the agent they
    came through (via*) and whether they are an agent themselves. agentLevel is
    filled for top-level viewers only (sub-agents see isAgent without a level)."""
    viaEmail: str | None = None
    viaNickname: str | None = None
    isAgent: bool = False
    agentLevel: int | None = None


class AgentTreeUsersOut(BaseModel):
    users: list[AgentTreeUserOut]
    total: int
    limit: int
    offset: int


class AgentTreeTarget(BaseModel):
    """升 / 撤代理的目标，按邮箱定位（同 AgentPlanUpdate）。/ Target by email."""
    email: EmailStr


class AdminAgentTreeLinkOut(BaseModel):
    id: str
    code: str
    label: str
    isActive: bool


class AdminAgentTreeNodeOut(BaseModel):
    """管理后台「代理层级」里的一个代理。管理员看得到 user id，与用户管理一致。
    One agent in the admin tree view; admins see user ids, as elsewhere."""
    userId: str
    email: str
    nickname: str | None = None
    level: int
    parentUserId: str | None = None
    links: list[AdminAgentTreeLinkOut] = []
    directCustomers: int = 0
    teamCustomers: int = 0
    canSetPlan: bool = False
    canViewReports: bool = False
    createdAt: datetime | None = None


class AdminAgentTreeOut(BaseModel):
    maxDepth: int
    nodes: list[AdminAgentTreeNodeOut]


class AdminAgentSettingsUpdate(BaseModel):
    # 上限 20 与 settings_store.AGENT_MAX_DEPTH_LIMIT 一致。/ Matches AGENT_MAX_DEPTH_LIMIT.
    maxDepth: int = Field(ge=1, le=20)


class AdminAgentPlanRight(BaseModel):
    """管理员开 / 关某个代理的改会员权限（rev 51）。/ Admin switches an agent's plan right."""
    enabled: bool


class AdminAgentMove(BaseModel):
    """管理员把一个代理（连同整棵子树）改挂到另一个代理下面；parentUserId 为 null = 改成一级。
    Admin re-parents an agent with their whole subtree; null parent = top level."""
    userId: str = Field(min_length=1, max_length=64)
    parentUserId: str | None = Field(default=None, max_length=64)


class AdminAgentAppoint(BaseModel):
    """管理员任命代理（rev 50）：parentUserId 为 null = 一级；一律同时给他生成一条专属链接
    （10-28 起去掉了 createLink 开关；旧客户端多传的字段直接忽略）。
    Admin appoints an agent; null parent = top level; a link is always minted
    (the createLink switch is gone; a stray field from old clients is ignored)."""
    userId: str = Field(min_length=1, max_length=64)
    parentUserId: str | None = Field(default=None, max_length=64)


class AdminLinkOwnerUpdate(BaseModel):
    """换链接主人（rev 50）：userId 为 null = 变成平台链接。moveCustomers 为真时，经这条链接
    注册的普通客户也一起改归新主人（null 则变成平台客户）；默认只影响以后的新注册。
    Set a link's owner (null = platform). moveCustomers also re-owns the
    customers whose source is this link; by default only future signups follow."""
    userId: str | None = Field(default=None, max_length=64)
    moveCustomers: bool = False
