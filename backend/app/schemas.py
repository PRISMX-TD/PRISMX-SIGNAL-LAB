"""Pydantic 请求/响应模型 / Pydantic request & response schemas."""
import re
from datetime import date, datetime
from typing import Annotated, Literal

from pydantic import BaseModel, EmailStr, Field, field_validator, model_validator

from app.services.rich_text import MAX_RICH_LEN, sanitize_rich_html
from app.services.strategy.presets import TEMPLATE_KEYS as STRATEGY_TEMPLATES

# 共用校验规则 / shared validation rules
# 品种：大写字母/数字/点，长度 1-20（含券商后缀）/ symbol: upper-alnum + dot
SYMBOL_PATTERN = r"^[A-Za-z0-9._-]{1,20}$"
# 券商后缀：可空，仅限有限字符集 / broker suffix: optional, limited charset
SUFFIX_PATTERN = r"^[A-Za-z0-9._-]{0,10}$"
# MT5 登录号：纯数字 / MT5 login: digits only
LOGIN_PATTERN = r"^[0-9]{1,20}$"

# 密码的真实长度上限，单位是**字节**不是字符：bcrypt 只看前 72 字节（见
# core/security._to_72），后面的被静默丢弃，于是两个只在第 73 字节之后不同的密码
# 在登录时完全等价。原来只有 max_length=128（按字符算），而 UTF-8 下一个汉字占
# 3 字节 —— 24 个汉字就到顶，用户以为"密码越长越安全"，其实后面全白打。
#
# 只在**设置密码**的入口卡（注册、重置，以及账户设置里的改密码——见
# routers/account.ChangePasswordRequest），登录的 AuthRequest 保持 128 字符不动：
# 存量里可能已经有超过 72 字节的密码，在登录侧收紧会把这些人直接挡在门外，而
# bcrypt 本来就能用前 72 字节验通他们。
#
# 不改哈希方式（例如先 SHA-256 预哈希再 bcrypt）：那能真正支持任意长度，但要给
# 存量哈希做迁移，是另一件事，不该混在一次口径对齐里。
#
# The real password limit, in *bytes* rather than characters: bcrypt reads only
# the first 72 (see core/security._to_72) and silently drops the rest, so two
# passwords differing only past byte 73 are the same password at login. The old
# max_length=128 counted characters, and a CJK character is 3 bytes in UTF-8 — 24
# of them reach the cap, and everything the user types after that does nothing.
#
# Enforced only where a password is *set* (register, reset). Login's AuthRequest
# keeps its 128 characters: existing accounts may already have passwords longer
# than 72 bytes, and tightening the login side would lock those people out of an
# account bcrypt still authenticates from its first 72 bytes.
#
# The hashing itself is left alone (e.g. SHA-256 pre-hashing before bcrypt would
# genuinely support any length): that needs a migration plan for existing hashes
# and doesn't belong in a consistency fix.
MAX_PASSWORD_BYTES = 72


def _validate_password_bytes(v: str) -> str:
    used = len(v.encode("utf-8"))
    if used > MAX_PASSWORD_BYTES:
        raise ValueError(
            f"密码过长：按 UTF-8 编码为 {used} 字节，上限 {MAX_PASSWORD_BYTES} 字节"
            f"（英文数字每个 1 字节，中文每个 3 字节）。超出部分不会生效，请改短一些。"
            f" / Password too long: {used} bytes in UTF-8, limit {MAX_PASSWORD_BYTES}"
            " (1 byte per ASCII character, 3 per CJK character). The excess would be"
            " ignored, so please shorten it."
        )
    return v


def _normalize_symbol(v: str) -> str:
    """统一大写、去空白，并按 SYMBOL_PATTERN 校验。
    Upper-case, strip, and validate against SYMBOL_PATTERN."""
    s = v.strip().upper()
    if not re.fullmatch(SYMBOL_PATTERN, s):
        raise ValueError(f"非法品种代码 {v} / invalid symbol code")
    return s


# ---------- 认证 / Auth ----------
# 一个 ref 码，与单个 ref 字段同一上限。/ One ref code, same bound as the single `ref` field.
RefCode = Annotated[str, Field(min_length=1, max_length=32)]


class AuthRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=8, max_length=128)


class RegisterRequest(AuthRequest):
    """注册请求：比登录多一个必填手机号。

    单独一个类而不是给 AuthRequest 加可选字段——登录不需要手机号，共用一个类
    就只能把它设成可选，那"必填"就退化成了运行时的 if 判断，接口文档上也看不出来。

    区号与号码分两个字段传，不是让前端自己拼好一个 E.164：拼接要处理国内号码的
    前导 0，而那一步必须知道区号在哪断开（见 services/phone.py 的说明）。让知道
    这件事的一方（这里是"两段分别传"）负责，比让前端拼、后端再猜要可靠。
    """

    phoneCountry: str = Field(min_length=1, max_length=6, description="国际区号，如 60 或 +60")
    phone: str = Field(min_length=3, max_length=24, description="国内号码部分")

    # 邀请链接归因码（落地页 ?ref= 捕获）。可选；乱填或已停用一律静默忽略，
    # 绝不影响注册本身（见 routers/invite.py 的 apply_invite）。
    # Optional invite-link code captured from ?ref=; unknown or disabled codes
    # are silently ignored and never block registration (see apply_invite).
    ref: str | None = Field(default=None, max_length=32)

    # 浏览器保存的最近几个 ref（最新在前，各 30 天，最多 5 个）。服务端用
    # attribution.pick_ref 按「30 天内代理优先」选一个再交给 apply_invite；老 App 包只发
    # 上面的 ref，两个字段并存。
    # Recent refs kept by the browser (newest first, 30 days each, at most 5). The
    # server picks one with attribution.pick_ref (agent links win) before apply_invite;
    # old app builds send only `ref`, so both fields coexist.
    refs: list[RefCode] | None = Field(default=None, max_length=5)

    # 注册是"设置密码"的入口之一，按字节卡上限（见 MAX_PASSWORD_BYTES）。
    # Registration is one of the set-a-password entry points; capped by bytes.
    @field_validator("password")
    @classmethod
    def _password_within_bcrypt_limit(cls, v: str) -> str:
        return _validate_password_bytes(v)


class ForgotPasswordRequest(BaseModel):
    """申请找回密码。只要邮箱——**故意不要任何别的字段**。

    加上手机号/验证码之类的"二次确认"看着更安全，实际是反的：它把这个接口变成
    一个校验器（"这个邮箱配这个手机号对不对"），而响应无论如何都得保持一致才能
    防枚举，于是那个字段既拦不住攻击者，又让忘了当初填什么号码的真用户彻底进不去。
    """

    email: EmailStr


class ResetPasswordRequest(BaseModel):
    """用邮件里的令牌设置新密码。

    密码规则与 `RegisterRequest` 保持一致（8 字符起、≤72 字节）。不在这里加复杂度
    规则——全站设密码的入口只有三个（注册、这里、账户设置里的改密码），三处规则
    必须一样，否则用户会遇到"注册时能用的密码，重置时被拒"。

    登录的 `AuthRequest` 刻意更松（仍是 128 字符）：那边不是在设密码，收紧只会把
    存量里密码超过 72 字节的用户挡在门外。/ Deliberately looser on the login side.
    """

    token: str = Field(min_length=16, max_length=256)
    password: str = Field(min_length=8, max_length=128)

    # 同注册：这里也是在"设置"一个新密码，按字节卡上限（见 MAX_PASSWORD_BYTES）。
    # Same as registration: a new password is being *set* here, so it's capped by bytes.
    @field_validator("password")
    @classmethod
    def _password_within_bcrypt_limit(cls, v: str) -> str:
        return _validate_password_bytes(v)


class VerifyEmailRequest(BaseModel):
    """点验证邮件里的链接。只要令牌——不要求登录，用户常在手机上点开，而登录态
    在电脑上。/ Clicking the verification link: token only, no session required —
    people often open the mail on their phone while signed in on a desktop."""

    token: str = Field(min_length=16, max_length=256)


class VerifyEmailCodeRequest(BaseModel):
    """输入验证信里的 6 位验证码（需登录）。/ The 6-digit code from the mail."""

    code: str = Field(min_length=1, max_length=16)


class MessageOut(BaseModel):
    """只带一句话的响应。用于那些**刻意不透露结果**的端点。"""

    message: str


class PhoneRequest(BaseModel):
    """补录手机号（Google 注册的用户首次登录后走这条）。字段含义同 RegisterRequest。"""

    phoneCountry: str = Field(min_length=1, max_length=6)
    phone: str = Field(min_length=3, max_length=24)


class ProfilePatchIn(BaseModel):
    """游戏化资料局部更新：全部字段可选，只改传了的那些。

    `equippedBadge` 显式传 null 表示卸下勋章，与「没传」（保持不变）不同——
    用 model_fields_set 区分两者，照 StrategyUpdate 的先例。

    Partial update for the gamification profile: every field is optional and
    only the ones actually sent are changed. `equippedBadge: null` means
    "unequip", distinct from omitting it (leave untouched) — distinguished via
    model_fields_set, matching StrategyUpdate's precedent.
    """

    nickname: str | None = None
    nicknamePublic: bool | None = None
    leaderboardOptOut: bool | None = None
    equippedBadge: str | None = None
    # 有序佩戴列表，首枚为默认；显式传 [] 或 null 都是全部卸下。与 equippedBadge
    # 同时传时以本字段为准（旧前端只会传单枚，语义等价于一枚的列表）。
    # max_length 只是防超大 payload 的粗闸，真正的「最多 3 枚」在处理函数里报 400。
    # Ordered equipped list, first = default; [] or null both mean unequip all.
    # Wins over equippedBadge when both are sent (an old client only ever sends
    # the single field, which is equivalent to a one-item list). max_length is a
    # coarse payload guard; the real "max 3" check raises 400 in the handler.
    equippedBadges: list[str] | None = Field(default=None, max_length=16)
    # 公开主页：允许他人看到综合胜率与考核笔数（2026-09-07）。
    # Public profile: let others see the win rate / trade count (2026-09-07).
    statsPublic: bool | None = None


class GoogleAuthRequest(BaseModel):
    # 前端 Google Identity Services 返回的 ID Token / ID token from Google Identity Services
    credential: str = Field(min_length=1, max_length=4096)

    # 同 RegisterRequest.ref；该端点是查找或创建二合一，此字段仅在本次调用
    # 实际创建了新用户时才被应用（见 auth.google_login 的创建分支）。
    # Same as RegisterRequest.ref; this endpoint is find-or-create, and the
    # field is applied only when this call actually creates the user.
    ref: str | None = Field(default=None, max_length=32)

    # 同 RegisterRequest.refs，也只在创建分支生效。/ Same as RegisterRequest.refs; create branch only.
    refs: list[RefCode] | None = Field(default=None, max_length=5)


class PendingCompetitionOut(BaseModel):
    """经比赛推广链接注册、仍待报名的比赛（见 services/pending_competition）。"""

    id: str
    name: str


class UserOut(BaseModel):
    id: str
    email: str
    role: str = "user"
    plan: str = "FREE"
    phone: str | None = None
    # 前端据此决定要不要把用户拦在"补录手机号"页。由后端算好而不是让前端
    # 用 `!phone` 判断——存量用户的 phone 也是空，但他们豁免，这个区别只有
    # 后端知道（见 User.phone_required）。
    # The frontend gates on this rather than on `!phone`: grandfathered users
    # also have an empty phone but are exempt, a distinction only the backend
    # can make (see User.phone_required).
    needsPhone: bool = False
    # 昵称是全员必填（2026-09-10 起）：没设的人一律拦在补全资料页，存量用户也
    # 不豁免——手机号那次靠 phone_required 放过了老用户，这次没有对应的豁免列，
    # 就是「空即欠」。后端算而不是前端判 `!nickname`，理由同上：口径只有一处。
    # Nickname is required of everyone (from 2026-09-10); unlike the phone
    # rollout there is no grandfathering column — empty simply means owed.
    # Computed here rather than as `!nickname` on the client so the rule lives
    # in exactly one place.
    needsNickname: bool = False
    # 邮箱是否已验证。软拦截：false 时前端挂提示条，绑定 MT5 / 领试用处换成引导
    # （后端守门见 services/deps.require_verified_email）。
    # Whether the email is verified. Soft gate: when false the frontend shows a
    # banner and swaps MT5 binding / trial claiming for a prompt.
    emailVerified: bool = True
    # 经比赛推广链接注册、仍可报名的那场比赛；前端没有本地报名意图时靠它把人带回
    # 比赛页（resumeCompIntent）。没有则 null。
    # The competition this user signed up for via a promo link and can still
    # enter; resumeCompIntent falls back to it when no local intent exists.
    pendingCompetition: PendingCompetitionOut | None = None


class AuthResponse(BaseModel):
    token: str
    user: UserOut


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


class VisibilityPatchIn(BaseModel):
    """游戏化功能对用户端的可见性开关（管理端）。
    Gamification user-facing visibility toggle (admin)."""

    userVisible: bool


class GamificationSettingsPatchIn(BaseModel):
    """游戏化设置组局部更新（管理端）：全部字段可选，只改传了的那些。

    与 `VisibilityPatchIn`（Phase 1 面板，只管 userVisible）并存——两者都
    落到同一份 settings_store 记录，靠 `save_gamification_settings` 的
    读-合并-写语义组合，互不清空对方的键。用 model_fields_set 而非
    `is not None` 判断是否传了某字段，照 ProfilePatchIn 的先例。

    Partial update for the gamification settings group (admin): every field
    is optional, only the ones actually sent are changed. Coexists with
    `VisibilityPatchIn` (the Phase 1 panel, which only knows userVisible) —
    both write to the same settings_store record, composed via
    `save_gamification_settings`'s read-merge-write semantics, so neither
    clobbers the other's keys. Uses model_fields_set rather than `is not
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


# ---------- 平台策略介绍 / Platform strategy write-ups ----------
# 管理员手工维护的内容型数据，用户端只读。刻意不含胜率、盈亏比等业绩数字：
# 真实战绩的唯一来源是 signals 表的 result 判定（services/signal_resolution.py），
# 这里只描述策略的设计特征（适用行情、持仓时长、风险回报比设计、所用指标）。
# Admin-authored content, read-only for users. Deliberately carries no win-rate
# or profit-factor figures: the only source of real performance is the signals
# table's result adjudication (services/signal_resolution.py). This describes
# design characteristics only (market regime, holding time, R:R design, indicators).


class PlatformStrategyBlock(BaseModel):
    """详细说明的一个内容块。管理员逐块添加、排序，前端按顺序渲染。

    为什么用结构化块而不是一段长文本：一整块纯文本在页面上会挤成一团，而支持
    Markdown/HTML 又要引入解析器和随之而来的注入面。分块把排版表达力限制在四
    种已知类型内，渲染时不需要解析任何标记语言。（公告 2026-09-21 换成了富文本，
    见下面的 AnnouncementBlock：那边的正文每次都要重排，分块成了负担，注入面
    改由两端的白名单收口。策略介绍结构固定，仍然是分块合适。）

    text 字段的含义随 kind 而变：
      heading   小标题，单行
      paragraph 正文段落
      list      要点列表，每行一条（前端按换行切分）
      image     图注，可留空；图片本体在 imageUrl

    One block of the long description. Admins add and order blocks; the client
    renders them in sequence.

    Why structured blocks instead of one long string: a single text blob reads as
    an undifferentiated wall, while supporting Markdown/HTML would mean shipping
    a parser and its injection surface. Blocks keep layout expressiveness inside
    four known types, so rendering parses no markup at all. (Announcements moved
    to rich text on 2026-09-21 — see AnnouncementBlock below: that body is
    retypeset for every post, which made blocks a chore, and the injection surface
    is closed off by a whitelist at both ends instead. A strategy write-up has a
    fixed structure, so blocks still fit here.)

    The meaning of `text` depends on `kind`:
      heading   a single-line subheading
      paragraph a body paragraph
      list      bullet points, one per line (the client splits on newlines)
      image     an optional caption; the image itself is in imageUrl

    2026-10-12 起新内容改成第五种：kind == "rich"，整篇说明是一段受限 HTML，与公告
    同一个富文本框、同一份白名单（services/rich_text）。管理员要的是「整段粘贴，
    再选中改格式」，逐块点「+ 段落」太费事。前四种保留只为读：旧条目照常显示，
    管理员在新编辑框里改一个字、保存，就并成一块 rich。

    From 2026-10-12 new content takes a fifth kind, "rich": the whole write-up is
    restricted HTML from the same rich-text box and whitelist as announcements
    (services/rich_text). Admins wanted to paste a whole passage and restyle it,
    not press "+ paragraph" per block. The four older kinds stay for reading; one
    edit and save in the new box collapses an entry into a single rich block.
    """

    kind: Literal["heading", "paragraph", "list", "image", "rich"] = "paragraph"
    # rich 块装整篇说明，上限随 MAX_RICH_LEN；旧块型实际远达不到。
    # A rich block holds the whole write-up, so the cap follows MAX_RICH_LEN.
    textZh: str = Field(default="", max_length=MAX_RICH_LEN)
    textEn: str = Field(default="", max_length=MAX_RICH_LEN)
    # 仅 kind == "image" 使用 / used only when kind == "image"
    imageUrl: str = Field(default="", max_length=500)

    # 富文本过白名单：入库前（PUT 的请求体）与出库时（读回来构造本模型）都会走到这里，
    # 清洗是幂等的，重复一遍无害，库里任何来路的旧行也一并兜住。
    # Whitelist rich text. Runs on the way in (the PUT body) and on the way out
    # (rebuilding this model from storage); sanitising is idempotent, so the second
    # pass is harmless and also covers rows that reached storage by another path.
    @model_validator(mode="after")
    def _clean_rich(self) -> "PlatformStrategyBlock":
        if self.kind == "rich":
            self.textZh = sanitize_rich_html(self.textZh)
            self.textEn = sanitize_rich_html(self.textEn)
        return self


class PlatformStrategyOut(BaseModel):
    """单条平台策略介绍 / one platform strategy write-up."""

    id: str = Field(min_length=1, max_length=64)
    # 展示顺序，用户端按升序排列 / display order, ascending on the client
    order: int = Field(default=0, ge=0, le=9_999)
    # 是否对用户可见：草稿状态下 admin 可先存后发
    # Visible to users; lets admins save a draft before publishing
    published: bool = Field(default=True)
    nameZh: str = Field(default="", max_length=80)
    nameEn: str = Field(default="", max_length=80)
    # 一句话简介 / one-line summary
    summaryZh: str = Field(default="", max_length=300)
    summaryEn: str = Field(default="", max_length=300)
    # 详细说明：结构化内容块，按顺序渲染。
    # detailZh/detailEn 是本功能第一版的单段纯文本字段，已被 blocks 取代。保留
    # 它们是为了不丢已录入的内容——库里存的是 JSON，旧记录没有 blocks 键，读出来
    # blocks 为空；详情页在 blocks 为空时回落渲染 detail 文本。新内容一律写 blocks。
    # Long description: structured blocks, rendered in order.
    # detailZh/detailEn were the first version's single-blob fields, now
    # superseded by blocks. They stay so already-entered copy isn't lost: rows are
    # stored as JSON, older ones have no blocks key and read back empty, and the
    # detail page falls back to rendering the detail text when blocks is empty.
    # New content always goes into blocks.
    blocks: list[PlatformStrategyBlock] = Field(default_factory=list, max_length=60)
    detailZh: str = Field(default="", max_length=8_000)
    detailEn: str = Field(default="", max_length=8_000)
    # 适用品种，自由文本标签（如 XAUUSD、主要货币对）
    # Applicable symbols as free-text tags (e.g. XAUUSD, majors)
    symbols: list[str] = Field(default_factory=list, max_length=20)
    # 所用技术指标标签（如 EMA(50)、RSI(14)）/ indicator tags
    indicators: list[str] = Field(default_factory=list, max_length=20)
    # 适用周期（如 M15、H1）/ timeframes
    timeframes: list[str] = Field(default_factory=list, max_length=10)
    # ---- 策略特征（方案 B：描述设计，不承诺业绩）----
    # ---- Design characteristics (describe the design, promise no performance) ----
    # 适用行情，自由文本（如"趋势行情"/"区间震荡"）/ market regime
    marketRegimeZh: str = Field(default="", max_length=120)
    marketRegimeEn: str = Field(default="", max_length=120)
    # 典型持仓时长（如"4–12 小时"）/ typical holding time
    holdingTimeZh: str = Field(default="", max_length=120)
    holdingTimeEn: str = Field(default="", max_length=120)
    # 风险回报比设计值，是策略参数而非业绩承诺（如"1:2"）
    # Designed risk:reward — a strategy parameter, not a performance claim
    riskReward: str = Field(default="", max_length=40)
    # 示意图 URL，空则不展示 / illustration URL; empty hides the image
    imageUrl: str = Field(default="", max_length=500)


class PlatformStrategyListOut(BaseModel):
    """平台策略介绍清单 / the platform strategy list."""

    items: list[PlatformStrategyOut] = Field(default_factory=list, max_length=50)




# ---------- 公告 / Announcements ----------


class AnnouncementBlock(BaseModel):
    """公告正文的一块。

    2026-09-21 起新内容只有一种形态：kind == "rich"，textZh / textEn 里是一段
    受限 HTML（后台那个富文本框的产物，白名单见 services/rich_text）。前四种
    kind 是这之前的分块模型，保留只为**读**：库里已经存着的公告不该因为换了编辑器
    就变成空白页，管理员下次打开那条公告、保存一次，就自动并成一块 rich。

    为什么不新开两列存正文：blocks 本来就是一列 JSON，rich 只是它的第五种块型，
    加列意味着一次迁移 + schema_rev，而这次改动并不需要新的查询维度。

    One block of an announcement body.

    From 2026-09-21 new content has exactly one shape: kind == "rich", with
    restricted HTML in textZh / textEn (what the admin's rich-text box produces;
    the whitelist lives in services/rich_text). The other four kinds are the older
    block model, kept for *reading*: rows already in the database must not turn
    into blank pages because the editor changed, and the next time an admin opens
    and saves one it collapses into a single rich block.

    Why not two new columns for the body: blocks is already one JSON column and
    rich is simply its fifth kind. A column would mean a migration plus a
    schema_rev bump for a change that needs no new query dimension.
    """

    kind: Literal["heading", "paragraph", "list", "image", "rich"] = "paragraph"
    # rich 块整篇正文都在这里，所以上限按 rich_text.MAX_RICH_LEN 走；旧块型实际
    # 远达不到。/ A rich block holds the whole body, so the cap follows
    # rich_text.MAX_RICH_LEN; the legacy kinds never come close.
    textZh: str = Field(default="", max_length=MAX_RICH_LEN)
    textEn: str = Field(default="", max_length=MAX_RICH_LEN)
    # 仅 kind == "image" 使用 / used only when kind == "image"
    imageUrl: str = Field(default="", max_length=500)


class AnnouncementIn(BaseModel):
    """管理员新建 / 修改公告的请求体 / admin create-or-update payload."""

    titleZh: str = Field(default="", max_length=120)
    titleEn: str = Field(default="", max_length=120)
    summaryZh: str = Field(default="", max_length=300)
    summaryEn: str = Field(default="", max_length=300)
    blocks: list[AnnouncementBlock] = Field(default_factory=list, max_length=60)
    coverImageUrl: str = Field(default="", max_length=500)
    pinned: bool = False
    published: bool = False
    # 弹窗展示：发布后给用户弹一张整图卡片。没有封面图就没有弹窗——弹窗主体就是
    # 那张图，所以这里直接把"勾了但没图"归一成 False，而不是留给取弹窗的查询去
    # 兜底：让库里的值自己就是真话，管理页重新打开时看到的开关才与实际行为一致。
    # Show as a popup after publishing. No cover image, no popup — the image *is*
    # the popup — so "ticked without an image" is normalised to False right here
    # instead of being filtered out later by the query: the stored value stays
    # truthful, and the toggle the admin sees on reopening matches reality.
    popup: bool = False
    # 发布时是否给开启了推送的用户发一条 Web Push；只在本次请求把 published 由
    # false 翻到 true 时生效，编辑已发布的公告不会再推。
    # Whether to Web Push subscribed users on publish; only acts when this request
    # flips published from false to true, never on edits of an already-published one.
    notify: bool = False

    @field_validator("coverImageUrl")
    @classmethod
    def _cover_http_only(cls, v: str) -> str:
        v = (v or "").strip()
        if v and not re.match(r"^https?://", v, re.IGNORECASE):
            raise ValueError("图片地址必须以 http(s):// 开头 / image URL must start with http(s)://")
        return v

    # 富文本在**入库前**过白名单，而不是渲染时再说。前端渲染侧同样按白名单解析
    # （utils/richText），但那道只保护正常路径上的浏览器；库里存什么由这里定，
    # 直接打 API 的请求也逃不掉。
    # Rich text is whitelisted on the way *in*, not at render time. The client
    # parses against the same whitelist (utils/richText), but that only protects
    # browsers on the normal path; what lands in the database is decided here, so
    # a request straight at the API gets the same treatment.
    @field_validator("blocks")
    @classmethod
    def _clean_rich_blocks(cls, blocks: list[AnnouncementBlock]) -> list[AnnouncementBlock]:
        for b in blocks:
            if b.kind == "rich":
                b.textZh = sanitize_rich_html(b.textZh)
                b.textEn = sanitize_rich_html(b.textEn)
        return blocks

    @model_validator(mode="after")
    def _popup_needs_cover(self) -> "AnnouncementIn":
        if self.popup and not self.coverImageUrl:
            self.popup = False
        return self


class AnnouncementOut(BaseModel):
    """公告（用户端与管理端共用；read 只对用户端有意义）。
    One announcement (shared by both sides; `read` is meaningful to users only)."""

    id: str
    titleZh: str
    titleEn: str
    summaryZh: str
    summaryEn: str
    blocks: list[AnnouncementBlock]
    coverImageUrl: str
    pinned: bool
    published: bool
    popup: bool = False
    publishedAt: datetime | None
    createdAt: datetime
    updatedAt: datetime
    read: bool = True


class AnnouncementListOut(BaseModel):
    """公告清单 + 未读数 / list plus unread count."""

    items: list[AnnouncementOut]
    unreadCount: int = 0
    total: int = 0


class AnnouncementPopupOut(BaseModel):
    """当前该弹的那条公告；没有就整个响应为 null。
    只带渲染弹窗要用的字段——弹窗里除了图就是标题，正文块留给详情页。
    The one announcement to pop right now, or a null response. Carries only what
    the modal renders (image plus title); the body blocks belong to the detail page."""

    id: str
    titleZh: str
    titleEn: str
    coverImageUrl: str


# ---------- 站内通知 / in-app notifications ----------


class NotificationFeedItem(BaseModel):
    """一条站内通知。title 不在这里——前端按 kind 取 i18n 文案，见
    models.UserNotification 的说明。
    One in-app notification. No title field: the frontend renders it from `kind`
    via i18n (see models.UserNotification)."""

    id: str
    kind: str
    text: str
    link: str
    read: bool
    createdAt: datetime


class NotificationFeedOut(BaseModel):
    items: list[NotificationFeedItem]
    unreadCount: int = 0


class ReadAllOut(BaseModel):
    """一键已读的结果：分别报公告与站内通知各清掉了多少条。
    Mark-all-read result, counted separately for announcements and notifications."""

    announcements: int = 0
    notifications: int = 0


class TranslateIn(BaseModel):
    """管理员一键翻译：一批文本按顺序译为目标语言。
    Admin one-click translation: a batch of strings translated in order."""

    texts: list[str] = Field(min_length=1, max_length=80)
    target: Literal["en", "zh"] = "en"

    @field_validator("texts")
    @classmethod
    def _cap_each(cls, v: list[str]) -> list[str]:
        if any(len(t) > 4000 for t in v):
            raise ValueError("单段文本不能超过 4000 字 / each text must be 4000 chars or fewer")
        return v


class TranslateOut(BaseModel):
    texts: list[str]


# ---------- 自定义策略 / User strategies ----------
# 模板清单的唯一来源在引擎侧（services/strategy/presets.py）。此前这里有两份
# 硬写的 Literal，加一个模板要改三处、漏一处就是"能建不能回测"的静默不一致。
# 品种数/周期数的上限同理不在这里硬写：它们的唯一来源是 rules.MAX_SYMBOLS /
# MAX_INTERVALS，由端点校验并返回点名上限值的 400。
# The template list has a single source of truth on the engine side
# (services/strategy/presets.py). There used to be two hardcoded Literals here;
# adding a template meant editing three places, and missing one produced a
# silent "creatable but not backtestable" inconsistency. Symbol/interval count
# caps likewise aren't hardcoded here — rules.MAX_SYMBOLS / MAX_INTERVALS own
# them, and the endpoint returns a 400 naming the actual limit.


def validate_template_key(v: str | None) -> str | None:
    """两个请求模型共用的模板名校验器，取代原先各写一遍的 Literal。
    Shared template-name validator for both request models, replacing the
    per-model Literals."""
    if v is None:
        return None
    if v not in STRATEGY_TEMPLATES:
        raise ValueError(f"未知模板 {v}，可选 {list(STRATEGY_TEMPLATES)} / unknown template")
    return v


class SessionFilterIn(BaseModel):
    """交易时段过滤：UTC+8 小时区间，左闭右开。startHour > endHour 表示跨零点。
    Session filter: UTC+8 hour range, half-open. startHour > endHour spans
    midnight."""

    startHour: int = Field(ge=0, le=23)
    endHour: int = Field(ge=0, le=23)


class StrategyCreate(BaseModel):
    # template 现在只是"从哪个预设起步"的记录，可以完全不传（纯自定义 AST）。
    # 不传 rules 时用该 template 的预设 AST；两者都不传则 400。
    # `template` is now just a record of which preset this started from and may
    # be omitted entirely (pure custom AST). With no `rules`, the template's
    # preset AST is used; omitting both is a 400.
    template: str | None = None
    # 用户自定义名称，留空由前端按模板名兜底 / user-given name; frontend falls back to the template label when empty
    name: str | None = Field(default=None, max_length=60)
    rules: dict | None = None
    symbol: str = Field(min_length=1, max_length=20)
    interval: str = Field(min_length=1, max_length=4)
    stopLossMethod: Literal["percent", "steps", "atr"] = "percent"
    stopLossValue: float = Field(default=1.0, gt=0, le=1_000_000)
    takeProfitMethod: Literal["rr", "percent", "steps", "atr"] = "rr"
    takeProfitValue: float = Field(default=2.0, gt=0, le=1_000_000)
    # 一次一单：开着仓时不再触发新信号，关闭则只要条件满足就触发
    # One trade at a time: no new signal while a position is open; off means
    # any bar meeting the condition fires regardless
    oneTradeAtATime: bool = True
    exitTimeoutBars: int | None = Field(default=None, ge=1, le=1000)
    sessionFilter: SessionFilterIn | None = None
    dailySignalCap: int | None = Field(default=None, ge=1, le=100)
    cooldownMinutes: int | None = Field(default=None, ge=1, le=10_080)

    @field_validator("template")
    @classmethod
    def _check_template(cls, v: str | None) -> str | None:
        return validate_template_key(v)

    @field_validator("symbol")
    @classmethod
    def _check_symbol(cls, v: str) -> str:
        return _normalize_symbol(v)


class StrategyUpdate(BaseModel):
    name: str | None = Field(default=None, max_length=60)
    rules: dict | None = None
    symbol: str | None = Field(default=None, min_length=1, max_length=20)
    interval: str | None = Field(default=None, min_length=1, max_length=4)
    stopLossMethod: Literal["percent", "steps", "atr"] | None = None
    stopLossValue: float | None = Field(default=None, gt=0, le=1_000_000)
    takeProfitMethod: Literal["rr", "percent", "steps", "atr"] | None = None
    takeProfitValue: float | None = Field(default=None, gt=0, le=1_000_000)
    oneTradeAtATime: bool | None = None
    exitTimeoutBars: int | None = Field(default=None, ge=1, le=1000)
    sessionFilter: SessionFilterIn | None = None
    dailySignalCap: int | None = Field(default=None, ge=1, le=100)
    cooldownMinutes: int | None = Field(default=None, ge=1, le=10_080)
    enabled: bool | None = None

    @field_validator("symbol")
    @classmethod
    def _check_symbol(cls, v: str | None) -> str | None:
        return None if v is None else _normalize_symbol(v)


class StrategyOut(BaseModel):
    id: str
    template: str | None = None
    name: str | None = None
    rules: dict
    symbol: str
    interval: str
    stopLossMethod: str
    stopLossValue: float
    takeProfitMethod: str
    takeProfitValue: float
    oneTradeAtATime: bool
    exitTimeoutBars: int | None = None
    sessionFilter: dict | None = None
    dailySignalCap: int | None = None
    cooldownMinutes: int | None = None
    enabled: bool
    createdAt: datetime


class StrategyBacktestRequest(BaseModel):
    # 回测一次只跑一个 (品种, 周期) 组合：多组合的净值无法叠加成一条有意义的
    # 曲线（同时持多品种仓位是另一回事，不在本次范围）。前端要比多个组合就
    # 分别发请求。
    # A backtest covers exactly one (symbol, interval) pair: equity across pairs
    # can't be summed into one meaningful curve (holding positions in several
    # symbols at once is a different feature, out of scope). The frontend issues
    # one request per pair.
    template: str | None = None
    rules: dict | None = None
    symbol: str = Field(pattern=SYMBOL_PATTERN)
    interval: str
    stopLossMethod: Literal["percent", "steps", "atr"] = "percent"
    stopLossValue: float = Field(default=1.0, gt=0, le=1_000_000)
    takeProfitMethod: Literal["rr", "percent", "steps", "atr"] = "rr"
    takeProfitValue: float = Field(default=2.0, gt=0, le=1_000_000)
    oneTradeAtATime: bool = True
    exitTimeoutBars: int | None = Field(default=None, ge=1, le=1000)
    days: int = Field(default=90, ge=7, le=730)
    riskPct: float = Field(default=1.0, ge=0.1, le=3.0)
    capital: float = Field(default=10000, ge=1, le=1e9)
    mode: Literal["compound", "flat"] = "compound"

    @field_validator("template")
    @classmethod
    def _check_template(cls, v: str | None) -> str | None:
        return validate_template_key(v)


class StrategySignalOut(BaseModel):
    id: str
    strategyId: str
    symbol: str
    interval: str | None = None
    side: str
    entry: float
    stopLoss: float
    takeProfit: float
    result: str
    barsHeld: int
    resolvedAt: datetime | None = None
    createdAt: datetime


# ---------- API Token / MT5 连接凭证 ----------
class EATokenOut(BaseModel):
    # 明文 token 仅在重置（生成）响应中出现一次；查询时为 None（库中只存哈希）。
    # The plaintext token appears only once in the reset response; None on
    # reads (the DB stores just the hash).
    apiToken: str | None = None
    boundAccount: str | None = None


# ---------- 多账号 / Multi-account ----------
class MT5AccountOut(BaseModel):
    login: str
    server: str | None = None
    source: str | None = None
    accountName: str | None = None
    accountCurrency: str | None = None
    balance: float | None = None
    equity: float | None = None
    # 已用保证金（账户货币）。网页端拿它和 equity 算保证金比例；None = 还没刷新过
    # 或桥接版本太旧没上报，前端显示「—」，不要当成 0。
    # Margin in use; the web app derives the margin level from it and equity.
    # None = never refreshed / bridge too old to report it — render as "—", not 0.
    margin: float | None = None
    leverage: int | None = None
    company: str | None = None
    symbolSuffix: str | None = None
    online: bool = False
    lastHeartbeat: datetime | None = None
    # gateway 绑定已失效、需要用户重新输一次主密码（见 services/gateway_binding.py）。
    # 与 online 分开，是因为两者的用户动作完全不同：离线是"等一会儿或检查网关"，
    # 失效是"你必须去重新验证，否则永远不会自己好"。前端把它们显示成同一个灰色
    # 徽标，用户只会一直等下去。bridge 账号恒为 False。
    # A revoked gateway binding needing the main password re-entered. Kept
    # separate from `online` because the required user action differs: offline
    # means wait, revoked means act — rendering both as one grey badge would
    # leave the user waiting forever. Always False for bridge accounts.
    needsReverify: bool = False
    revokedReason: str | None = None
    # 账户类型：0=模拟，1=竞赛，2=实盘，None=尚未判定（见 services/account_type.py）。
    # 消费方（如比赛报名选择器）必须把 None 当"非实盘"处理，不能默认放行。
    # Account trade mode: 0=demo, 1=contest, 2=real, None=not yet determined
    # (see services/account_type.py). Consumers (e.g. the competition
    # registration picker) must treat None as "not real", never default-allow.
    tradeMode: int | None = None
    # 这个账号所在的券商组已知做不了的品种（券商基础名，如 BTCUSD），从网关的「组没有
    # 开通」拒单里学来（services/symbol_availability.py）。下单票据此提前说明并禁用下单。
    # Symbols this account's broker group is known not to offer (broker base names),
    # learned from the gateway's rejections; the order ticket warns and disables up front.
    blockedSymbols: list[str] = []


class AccountSuffixRequest(BaseModel):
    login: str = Field(pattern=LOGIN_PATTERN)
    symbolSuffix: str = Field(default="", pattern=SUFFIX_PATTERN)


# ---------- 信号 / Signal ----------
class SignalOut(BaseModel):
    id: str
    symbol: str
    side: str
    entry: float | None = None
    stopLoss: float | None = None
    takeProfit: float | None = None
    indicator: str | None = None
    status: str
    createdAt: datetime
    expireAt: datetime | None = None
    # 胜负判定：PENDING / HIT_TP / HIT_SL / STALE，与 status 独立 / independent of status
    result: str = "PENDING"
    resolvedAt: datetime | None = None


# ---------- 下单 / Order ----------
class OrderRequest(BaseModel):
    signalId: str | None = Field(default=None, max_length=64)
    symbol: str = Field(pattern=SYMBOL_PATTERN)
    side: Literal["BUY", "SELL"]
    volume: float = Field(gt=0, le=10000, allow_inf_nan=False)
    clientOrderId: str = Field(min_length=1, max_length=64)
    # 目标 MT5 账号 login（多账号时指定）/ target MT5 login (multi-account)
    mt5Login: str | None = Field(default=None, pattern=LOGIN_PATTERN)
    # 自定义止损止盈（绝对价，省略则用信号默认值）/ custom SL·TP (absolute; falls back to signal)
    stopLoss: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    takeProfit: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    # 下单方式：MARKET 市价立刻成交（默认，与本字段出现前的行为一致）；
    # LIMIT / STOP 是挂单，在 price 上等触发，真的挂进 MT5。
    #
    # 只有「市价 / 限价 / 止损」三种，而不是 MT5 那四个类型名（BUY_LIMIT…）：
    # 方向已经由 side 说了，再要一个自带方向的类型名就有了两个真源，两者说法不一致
    # 时（side=BUY + type=SELL_LIMIT）无论信哪个都是猜。最终类型由 side × orderType
    # 在执行层拼出来。
    #
    # How to enter: MARKET fills now (the default, identical to the behavior before
    # this field existed); LIMIT / STOP place a real MT5 pending order waiting at
    # `price`. Only three values rather than MT5's four type names (BUY_LIMIT…):
    # `side` already carries the direction, and a type name that carries it too gives
    # two sources of truth that can disagree. The MT5 type is composed from
    # side × orderType at the execution layer.
    orderType: Literal["MARKET", "LIMIT", "STOP"] = "MARKET"
    # 下单来源：STRATEGY = 个人策略信号（券商备注 PRISMX-STRAT）；省略 = 按 signalId 判
    # 跟单（PRISMX-SIG）或图表（PRISMX-CHART）。
    # Order source: STRATEGY for personal strategy signals (comment PRISMX-STRAT);
    # omitted means SIG / CHART decided by signalId.
    source: Literal["STRATEGY"] | None = None
    # 反向跟单（2026-10-11）：按信号的**反方向**下单，止盈止损对调。只能和 signalId 一起用；
    # 方向必须正好是信号的反方向，后端按信号自己算出对调后的止损止盈（见 orders.place_order）。
    # Reverse copy (2026-10-11): trade *against* the signal with SL and TP swapped. Only
    # valid with a signalId; side must be the signal's opposite, and the backend derives
    # the swapped SL/TP from the signal itself (see orders.place_order).
    reverse: bool = False
    # 挂单的触发价（orderType != MARKET 时必填）/ trigger price, required unless MARKET
    price: float | None = Field(default=None, gt=0, allow_inf_nan=False)

    @model_validator(mode="after")
    def _pending_needs_price(self):
        """挂单必须带触发价；市价单不接受触发价。

        两个方向都拦：漏了价的挂单落库后会变成一条永远无法执行的指令（网关直接拒、
        桥接把它当 0 发出去），而给市价单带价则说明调用方以为自己在挂单——放过去
        就会立刻成交，与用户的意图正好相反。
        A pending order without a price becomes a command that can never execute; a
        price on a market order means the caller believed they were placing a pending
        one, and letting it through fills immediately instead — the opposite intent.
        """
        if self.orderType != "MARKET" and self.price is None:
            raise ValueError("挂单必须指定触发价 / a pending order needs a trigger price")
        if self.orderType == "MARKET" and self.price is not None:
            raise ValueError("市价单不接受触发价 / a market order takes no trigger price")
        return self


class ModifyPendingRequest(BaseModel):
    """改一张真实的 MT5 挂单：触发价 / 止损 / 止盈。

    三项都是「不传 = 保留现值」，止损止盈额外支持传 0 = 清除。触发价没有「清除」
    这回事，所以它只有「不传」和「改成某个正数」两种。

    为什么不复用 ModifyPositionRequest：那个的 stopLoss/takeProfit 默认值是 0，
    语义是「没说就清除」——对改持仓是历史包袱（调用方必须两条腿都填），照搬到
    挂单上会让一次「只拖触发价」的改单顺手把用户的止损止盈全抹掉。
    All three default to "keep"; 0 additionally clears SL/TP. Deliberately not
    ModifyPositionRequest, whose SL/TP default to 0 ("clear when unspecified") — a
    drag that only moves the trigger would wipe both stops.
    """
    clientOrderId: str = Field(min_length=1, max_length=64)
    ticket: int = Field(gt=0)
    symbol: str = Field(pattern=SYMBOL_PATTERN)
    mt5Login: str | None = Field(default=None, pattern=LOGIN_PATTERN)
    price: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    stopLoss: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    takeProfit: float | None = Field(default=None, ge=0, allow_inf_nan=False)

    @model_validator(mode="after")
    def _something_to_change(self):
        """三项全空的改单没有意义，拦在这里而不是让它一路走到券商。

        放过去的代价不只是白跑一趟：它会在 orders 表里留下一条看不出意图的
        MODIFY_PENDING 记录，日后排查「这张单到底被谁动过」时纯属噪声。
        An empty modify is refused here rather than at the broker: letting it through
        also leaves an intentless row in the orders table, pure noise when someone
        later asks who touched this order.
        """
        if self.price is None and self.stopLoss is None and self.takeProfit is None:
            raise ValueError("改单必须至少指定一项 / a modify must change at least one of price, stopLoss, takeProfit")
        return self


class CancelPendingRequest(BaseModel):
    """撤销一张真实的 MT5 挂单（按券商票号）。

    与 POST /orders/{id}/cancel 是两回事：那个撤的是平台侧还没被桥接取走的指令行，
    这个撤的是已经挂在券商服务器上的订单。
    Distinct from POST /orders/{id}/cancel, which voids a platform command row that
    was never dispatched; this removes an order that already sits at the broker.
    """
    clientOrderId: str = Field(min_length=1, max_length=64)
    ticket: int = Field(gt=0)
    symbol: str = Field(pattern=SYMBOL_PATTERN)
    mt5Login: str | None = Field(default=None, pattern=LOGIN_PATTERN)


class ClosePositionRequest(BaseModel):
    clientOrderId: str = Field(min_length=1, max_length=64)
    ticket: int = Field(gt=0)
    symbol: str = Field(pattern=SYMBOL_PATTERN)
    side: Literal["BUY", "SELL"]
    mt5Login: str | None = Field(default=None, pattern=LOGIN_PATTERN)
    # 平仓手数；省略或为 0 表示全平 / volume to close; omit or 0 means full close
    volume: float | None = Field(default=None, ge=0, le=10000, allow_inf_nan=False)


class ModifyPositionRequest(BaseModel):
    clientOrderId: str = Field(min_length=1, max_length=64)
    ticket: int = Field(gt=0)
    symbol: str = Field(pattern=SYMBOL_PATTERN)
    side: Literal["BUY", "SELL"]
    mt5Login: str | None = Field(default=None, pattern=LOGIN_PATTERN)
    # 新的止损止盈（绝对价，0 表示清除）/ new SL·TP (absolute; 0 clears)
    stopLoss: float = Field(default=0.0, ge=0, allow_inf_nan=False)
    takeProfit: float = Field(default=0.0, ge=0, allow_inf_nan=False)


class OrderOut(BaseModel):
    id: str
    clientOrderId: str
    signalId: str | None = None
    action: str = "ORDER"
    symbol: str
    side: str
    volume: float
    ticket: int | None = None
    mt5Login: str | None = None
    status: str
    mt5Ticket: int | None = None
    filledPrice: float | None = None
    # 挂单的触发价（action=PENDING 才有）。与 filledPrice 并存且通常不等：
    # 前者是"挂在哪"，后者是"成交在哪"。
    # A pending order's trigger price (action=PENDING only). Coexists with
    # filledPrice and usually differs: where it waits vs. where it filled.
    price: float | None = None
    # 挂单类型 BUY_LIMIT / SELL_LIMIT / BUY_STOP / SELL_STOP（action=PENDING 才有）
    # The MT5 pending type (action=PENDING only)
    pendingType: str | None = None
    # 反向信号单（下单时选了「反向信号」：方向与信号相反、止盈止损对调）。订单列表据此打标。
    # A reverse-signal order (opposite side to the signal, TP/SL swapped); the order list tags it.
    reverse: bool = False
    message: str | None = None
    createdAt: datetime
    updatedAt: datetime


class CloseAllRequest(BaseModel):
    """一键平仓：把范围内的持仓全部排成 CLOSE 指令。

    clientOrderId 是**整批**的编号，服务端会给每条子指令拼成
    `ca_<clientOrderId>#<ticket>`；40 字符的上限是给前缀、分隔符和票号留位置
    （子指令仍要落进 64 字符的 client_order_id 列）。
    clientOrderId identifies the *batch*; children are `ca_<id>#<ticket>`, and
    the 40-char cap leaves room for the prefix, separator and ticket inside the
    64-char client_order_id column.
    """
    clientOrderId: str = Field(min_length=1, max_length=40)
    # 只平这个账号的仓；不传表示当前用户名下全部账号
    # Scope to one account; omitted means every account of this user
    mt5Login: str | None = Field(default=None, pattern=LOGIN_PATTERN)


class CloseBatchRequest(CloseAllRequest):
    """批量平仓：只平 tickets 里的那几笔（只平盈利 / 亏损 / 买单 / 卖单 / 某个品种，由前端挑）。

    单独一个接口而不是给 close-all 加可选字段：旧后端会把不认识的字段丢掉，
    前端发过去就成了「全部平仓」。新接口在旧后端上是 404，平不掉任何东西。
    Close only the listed tickets. A separate route rather than an optional field on
    close-all: an old backend drops unknown fields and would close everything, while
    this route simply 404s there.
    """
    tickets: list[int] = Field(min_length=1, max_length=200)


class CloseAllOut(BaseModel):
    """一键平仓的受理回执。

    注意这是"已受理"，不是"已成交"：网关账号的执行放在后台（单笔最坏 65 秒），
    桥接账号的由桥接轮询取走，结果统一沿 ORDER_UPDATE / POSITIONS 推送回来。
    An acceptance receipt, not a fill report — execution happens off the request
    and results arrive over the existing pushes.
    """
    batchId: str
    # 范围内看到的持仓数 / positions seen in scope
    requested: int
    # 本次新排下去的平仓指令数 / close commands queued by this call
    queued: int
    # 已有平仓指令在途、本次跳过的仓位数 / positions already being closed
    skipped: int
    orders: list[OrderOut] = []


# ---------- 工单系统 / Ticket System ----------

class _TicketMessage(BaseModel):
    """一条工单消息的正文 + 附图：两者至少有一样（只发一张截图也是一条完整的消息）。
    images 是 POST /tickets/upload-image 返回的对象键，属主校验在路由里做（要知道作者是谁）。
    A ticket message's text plus images; at least one of the two (a lone screenshot is a
    complete message). images are keys returned by POST /tickets/upload-image; the
    ownership check lives in the router, which knows the author.
    每条最多 6 张，前端 TicketImages.tsx 的 MAX_TICKET_IMAGES 与此一致。
    Up to 6 per message, mirrored by MAX_TICKET_IMAGES in the frontend's TicketImages.tsx."""
    body: str = Field(default="", max_length=5000)
    images: list[str] = Field(default_factory=list, max_length=6)

    @field_validator("images")
    @classmethod
    def _images_shape(cls, v: list[str]) -> list[str]:
        if any(len(k) > 200 for k in v):
            raise ValueError("图片键过长 / image key too long")
        return list(dict.fromkeys(v))

    @model_validator(mode="after")
    def _needs_content(self):
        if not self.body.strip() and not self.images:
            raise ValueError("请填写内容或添加图片 / write something or attach an image")
        return self


class TicketCreate(_TicketMessage):
    """用户提交新工单 / submit a new ticket."""
    title: str = Field(min_length=1, max_length=200)
    category: Literal["account", "payment", "claim", "technical", "feature"]
    priority: Literal["low", "normal", "urgent"] = "normal"


class TicketReplyCreate(_TicketMessage):
    """追加回复 / add a reply."""
    reopen: bool = False  # closed 工单重开 / reopen a closed ticket


class TicketReplyOut(BaseModel):
    """单条回复 / one reply."""
    id: str
    authorId: str
    authorEmail: str
    authorRole: str  # "user" | "support" | "admin"
    # 工作人员回复的昵称（用户侧显示「Signal Lab 客服 · 昵称」）；用户本人的回复为 None。
    # Staff nickname (users see "Signal Lab Support · nickname"); None on user replies.
    authorName: str | None = None
    # 内部备注（只有工作人员看得到；用户侧接口根本不返回这种行）。
    # Internal note (staff only; user-facing endpoints never return such rows).
    internal: bool = False
    body: str
    # 附图的签名 URL（会过期，别存）。列表预览不签，只给 imageCount。
    # Signed image URLs (they expire; don't persist). List previews skip signing and
    # carry only imageCount.
    images: list[str] = []
    imageCount: int = 0
    createdAt: datetime


class TicketOut(BaseModel):
    """工单详情（含全部回复）/ ticket detail with all replies."""
    id: str
    userId: str
    userEmail: str
    title: str
    category: str
    priority: str
    status: str
    createdAt: datetime
    updatedAt: datetime
    replies: list[TicketReplyOut]
    # 指派（rev 41）：只在工作人员视角下填，用户侧恒为 None。
    # Assignment (rev 41): filled for staff viewers only; always None for users.
    assigneeId: str | None = None
    assigneeName: str | None = None
    # 提交人昵称（2026-10-28，工作人员视角，快捷回复的 {nickname} 变量用）；用户侧恒为 None。
    # Submitter's nickname (2026-10-28, staff view, for the {nickname} template variable); None for users.
    userNickname: str | None = None


class TicketListItem(BaseModel):
    """工单列表项（含最新一条回复预览）/ ticket list row with latest-reply preview."""
    id: str
    userEmail: str = ""
    title: str
    category: str
    priority: str
    status: str
    updatedAt: datetime
    latestReply: TicketReplyOut | None = None
    userId: str | None = None
    assigneeId: str | None = None
    assigneeName: str | None = None


class AdminTicketUpdate(BaseModel):
    """工作人员修改工单属性（客服与管理员都可以）。2026-10-28 起还能改分类与标题——用户常把
    申领开成「账号」、标题写成「你好」，改对了列表筛选和统计才准。
    Staff update ticket properties (support and admins). Since 2026-10-28 also the category
    and title — users often file a claim as "account" or title it "hi"; fixing them keeps the
    filters and counts right."""
    status: Literal["open", "in_progress", "closed"] | None = None
    priority: Literal["low", "normal", "urgent"] | None = None
    category: Literal["account", "payment", "claim", "technical", "feature", "follow_up"] | None = None
    title: str | None = Field(default=None, min_length=1, max_length=200)


class AdminTicketReplyCreate(TicketReplyCreate):
    """管理员回复（可附带改 status/priority）/ admin reply, optionally
    with status/priority changes."""
    status: Literal["open", "in_progress", "closed"] | None = None
    priority: Literal["low", "normal", "urgent"] | None = None
    # 内部备注（rev 41）：不通知用户、用户侧永不返回 / internal note: never shown to the user
    internal: bool = False


class AdminTicketAssign(BaseModel):
    """工单指派（rev 41）：admin 可指派给任一在岗工作人员或清空；客服只能认领给自己 / 放弃自己的。
    Ticket assignment: admins assign to any on-duty staff member (or clear);
    support agents may only claim for themselves or release their own."""
    assigneeId: str | None = None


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


class InviteLinkAssignAgent(BaseModel):
    userId: str = Field(min_length=1, max_length=64)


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


class AgentLinkUsersOut(BaseModel):
    users: list[AgentLinkUserOut]
    total: int
    limit: int
    offset: int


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


# ---------- 管理后台群发邮件 / admin email broadcast ----------

EMAIL_SUBJECT_MAX = 150
EMAIL_BODY_MAX = 20000
# 「指定用户」一次最多多少人。再多就该用条件筛选，而不是把几千个 id 塞进请求体。
# Cap on an explicit recipient list; beyond this, use a filter instead.
EMAIL_LIST_MAX = 2000


class EmailContentIn(BaseModel):
    """一封信的内容：中英各一份，至少要有一种语言的标题和正文都填了。

    正文是纯文本加三种轻量标记（空行分段、**加粗**、[文字](https://链接)，裸链接
    自动可点），由后端统一渲染成 HTML——不接受管理员直接写 HTML：邮件客户端对
    HTML 的容忍度参差不齐，写错一个标签整封信就可能在某个客户端里排版崩掉。

    Subject + body in zh and en; at least one language must be complete. The body
    is plain text with light markup rendered server-side, never raw HTML.
    """

    kind: Literal["marketing", "notice"] = "marketing"
    subjectZh: str = Field(default="", max_length=EMAIL_SUBJECT_MAX)
    bodyZh: str = Field(default="", max_length=EMAIL_BODY_MAX)
    subjectEn: str = Field(default="", max_length=EMAIL_SUBJECT_MAX)
    bodyEn: str = Field(default="", max_length=EMAIL_BODY_MAX)

    @field_validator("subjectZh", "subjectEn")
    @classmethod
    def _one_line_subject(cls, v: str) -> str:
        # 标题里的换行会被部分发信链路当成邮件头注入 / newlines in a subject are header injection
        return " ".join((v or "").split())

    @field_validator("bodyZh", "bodyEn")
    @classmethod
    def _strip_body(cls, v: str) -> str:
        return (v or "").strip()

    @model_validator(mode="after")
    def _one_language_complete(self):
        zh = bool(self.subjectZh and self.bodyZh)
        en = bool(self.subjectEn and self.bodyEn)
        if not (zh or en):
            raise ValueError("至少填完一种语言的标题和正文 / fill in the subject and body for at least one language")
        # 填了一半的那种语言是笔误，不是「不要这种语言」——静默丢掉会让管理员以为发出去了。
        # A half-filled language is a slip, not an opt-out; dropping it silently would mislead.
        if bool(self.subjectZh) != bool(self.bodyZh) or bool(self.subjectEn) != bool(self.bodyEn):
            raise ValueError("标题和正文要成对填写 / subject and body must be filled in together")
        return self


class EmailAudienceIn(BaseModel):
    """收件人筛选。

    mode=filter：按会员等级 + 活跃度筛；mode=list：指定的用户（后台勾选的 id，
    或粘贴的邮箱——只匹配已注册用户，不认识的地址直接忽略，这里不是给任意地址
    发信的通道）。两种模式都会自动排除已停用的账号；推广邮件还会排除已退订的人。

    mode=filter narrows by plan and activity; mode=list targets given user ids or
    pasted addresses (registered users only — this is not a send-to-anyone tool).
    Disabled accounts are always excluded; marketing also excludes opt-outs.
    """

    mode: Literal["filter", "list"] = "filter"
    # all / FREE / PRO / TRIAL（PRO 试用中）/ PAID（PRO 且非试用）
    plan: Literal["all", "FREE", "PRO", "TRIAL", "PAID"] = "all"
    activeWithinDays: int | None = Field(default=None, ge=1, le=3650)
    inactiveForDays: int | None = Field(default=None, ge=1, le=3650)
    userIds: list[str] = Field(default_factory=list, max_length=EMAIL_LIST_MAX)
    emails: list[str] = Field(default_factory=list, max_length=EMAIL_LIST_MAX)

    @field_validator("emails")
    @classmethod
    def _norm_emails(cls, v: list[str]) -> list[str]:
        return sorted({e.strip().lower() for e in v if e and "@" in e})

    @model_validator(mode="after")
    def _list_needs_someone(self):
        if self.mode == "list" and not (self.userIds or self.emails):
            raise ValueError("指定用户模式下至少要有一位收件人 / pick at least one recipient")
        return self


class EmailAudienceQueryIn(BaseModel):
    kind: Literal["marketing", "notice"] = "marketing"
    audience: EmailAudienceIn


class EmailAudienceOut(BaseModel):
    count: int
    # 被自动排除的人数，给管理员一个交代 / how many were excluded automatically
    excludedDisabled: int = 0
    excludedOptedOut: int = 0
    # 只在 list 模式下有意义：粘贴的邮箱里有几个不是注册用户 / pasted addresses that matched no user
    unmatchedEmails: int = 0
    sample: list[str] = Field(default_factory=list)


class EmailPreviewOut(BaseModel):
    subject: str
    html: str
    text: str


class EmailCampaignIn(BaseModel):
    content: EmailContentIn
    audience: EmailAudienceIn


class EmailCampaignOut(BaseModel):
    id: str
    kind: str
    subject: str
    status: str
    lastError: str | None = None
    createdAt: datetime | None = None
    finishedAt: datetime | None = None
    createdByEmail: str | None = None
    # 发起时的筛选条件快照（EmailAudienceIn 的形状，list 模式只留人数）/ filter snapshot
    audience: dict | None = None
    total: int = 0
    pending: int = 0
    sent: int = 0
    failed: int = 0
    skipped: int = 0


class EmailCampaignListOut(BaseModel):
    campaigns: list[EmailCampaignOut]


class EmailPickerUserOut(BaseModel):
    """「指定用户」选人列表的一行。disabled / optedOut 决定这一行能不能勾选。"""

    id: str
    email: str
    nickname: str | None = None
    phone: str | None = None
    plan: str
    planIsTrial: bool = False
    planExpiresAt: datetime | None = None
    createdAt: datetime | None = None
    lastActiveAt: datetime | None = None
    mt5AccountCount: int = 0
    inviteCode: str | None = None
    disabled: bool = False
    optedOut: bool = False


class EmailPickerListOut(BaseModel):
    users: list[EmailPickerUserOut]
    total: int
    limit: int
    offset: int


class EmailPickerIdsOut(BaseModel):
    """「选中全部搜索结果」：符合条件、且按这次邮件类型能收到的人。"""

    users: list[dict]      # [{id, email}]
    # 结果超过 EMAIL_LIST_MAX 被截断了 / capped at EMAIL_LIST_MAX
    truncated: bool = False


class EmailStatusOut(BaseModel):
    configured: bool
    fromAddress: str
    dailyCap: int
    sentToday: int


# ---------- 自动邮件（rev 44）/ automated email ----------

EmailAutomationTrigger = Literal[
    "signup", "unverified", "no_mt5", "mt5_first_bind", "trial_started", "trial_expiring",
    "trial_expired", "plan_expiring", "plan_expired", "first_payment", "inactive",
]
# 延迟上限一年 / delays are capped at a year
EMAIL_AUTOMATION_DELAY_MAX = 365 * 24 * 60


class EmailAutomationConditionIn(BaseModel):
    """触发条件：情景 + 延迟（分钟）+ 等级筛选 +（沉睡召回）最多几次。估算人数也只用这几项。"""

    trigger: EmailAutomationTrigger
    delayMinutes: int = Field(default=0, ge=0, le=EMAIL_AUTOMATION_DELAY_MAX)
    planFilter: Literal["all", "FREE", "PRO", "TRIAL", "PAID"] = "all"
    maxTimes: int | None = Field(default=None, ge=1, le=20)
    kind: Literal["marketing", "notice"] = "marketing"

    @model_validator(mode="after")
    def _min_delay(self):
        from app.services.email_automation import TRIGGERS

        floor = TRIGGERS[self.trigger].min_delay
        if self.delayMinutes < floor:
            raise ValueError(
                f"这个情景的时间至少要 {floor} 分钟 / this trigger needs at least {floor} minutes"
            )
        if self.trigger != "inactive":
            self.maxTimes = None
        return self


class EmailAutomationIn(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    condition: EmailAutomationConditionIn
    content: EmailContentIn
    priority: int = Field(default=100, ge=1, le=999)

    @field_validator("name")
    @classmethod
    def _one_line_name(cls, v: str) -> str:
        v = " ".join((v or "").split())
        if not v:
            raise ValueError("规则名称不能为空 / name is required")
        return v


class EmailAutomationPreviewIn(BaseModel):
    trigger: EmailAutomationTrigger = "signup"
    content: EmailContentIn


class EmailAutomationOut(BaseModel):
    id: str
    name: str
    trigger: str
    delayMinutes: int
    planFilter: str
    maxTimes: int | None = None
    priority: int
    kind: str
    subjectZh: str = ""
    bodyZh: str = ""
    subjectEn: str = ""
    bodyEn: str = ""
    enabled: bool
    activatedAt: datetime | None = None
    createdAt: datetime | None = None
    updatedAt: datetime | None = None
    createdByEmail: str | None = None
    sent7d: int = 0
    failed7d: int = 0
    skipped7d: int = 0
    pending: int = 0
    sentTotal: int = 0


class EmailAutomationPauseOut(BaseModel):
    reason: str
    until: datetime


class EmailAutomationListOut(BaseModel):
    rules: list[EmailAutomationOut]
    # 自动邮件整体暂停（额度用完 / 发信商拒绝配置），到时间自动恢复 / whole-automation pause
    pause: EmailAutomationPauseOut | None = None


class EmailAutomationEstimateOut(BaseModel):
    count: int
    days: int
    sample: list[str] = Field(default_factory=list)
    # 一轮最多展开 2000 人，到顶了说明实际更多 / hit the per-pass cap, the real number is higher
    capped: bool = False


class EmailAutomationSendOut(BaseModel):
    id: str
    userId: str
    email: str | None = None
    nickname: str | None = None
    status: str
    error: str | None = None
    createdAt: datetime | None = None
    dueAt: datetime | None = None
    sentAt: datetime | None = None


class EmailAutomationSendListOut(BaseModel):
    sends: list[EmailAutomationSendOut]
    total: int
    limit: int
    offset: int


# ---------- 幸运轮盘（rev 45，rev 46 改多期）/ lucky wheel (multi-round since rev 46) ----------

class LuckyRoundIn(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    # 英文名，可空（空 = 非中文界面也显示 name）/ English name, optional (empty = name everywhere)
    nameEn: str | None = Field(default=None, max_length=60)
    startsAt: datetime
    endsAt: datetime
    mode: Literal["qty", "prob"]


class LuckyRoundPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=40)
    # None = 不改；"" = 清空 / None = unchanged; "" = clear
    nameEn: str | None = Field(default=None, max_length=60)
    startsAt: datetime | None = None
    endsAt: datetime | None = None


class LuckyVisibleIn(BaseModel):
    visible: bool


class LuckySpinIn(BaseModel):
    requestId: str = Field(min_length=8, max_length=64)
    roundId: str = Field(min_length=1, max_length=64)


class LuckyPrizeIn(BaseModel):
    id: str | None = None
    name: str = Field(min_length=1, max_length=40)
    description: str | None = Field(default=None, max_length=300)
    # 英文版，可空（空 = 非中文界面也显示中文那一份）/ English copies, optional (empty = the Chinese one)
    nameEn: str | None = Field(default=None, max_length=60)
    descriptionEn: str | None = Field(default=None, max_length=400)
    imageUrl: str | None = Field(default=None, max_length=500)
    color: str | None = Field(default=None, pattern=r"^#[0-9a-fA-F]{6}$")
    kind: Literal["pro_days", "none", "retry", "custom"]
    proDays: int | None = Field(default=None, ge=1, le=3650)
    # 百分比，两位小数；落库换成万分比。prob 模式必填，qty 模式忽略（存 0）。
    # percent with two decimals, stored as basis points; required in prob mode, ignored in qty mode.
    probPct: float | None = Field(default=None, ge=0, le=100)
    # 份数：qty 模式必填；prob 模式可空（= 不限）/ quantity: required in qty mode, optional (= unlimited) in prob
    stock: int | None = Field(default=None, ge=0, le=1_000_000)
    claimMode: Literal["form", "ticket"] | None = None
    claimHint: str | None = Field(default=None, max_length=200)
    claimHintEn: str | None = Field(default=None, max_length=300)


class LuckyPrizesIn(BaseModel):
    mode: Literal["qty", "prob"]
    # 格数 2–12 由 odds.validate 报中文错；这里只挡离谱的请求体 / 2–12 is checked by odds.validate
    prizes: list[LuckyPrizeIn] = Field(max_length=50)


class LuckyTierIn(BaseModel):
    fromRank: int = Field(ge=1, le=1000)
    toRank: int = Field(ge=1, le=1000)
    count: int = Field(ge=1, le=100)


class LuckyRankSourceIn(BaseModel):
    type: Literal["comp", "board"]
    compId: str | None = None
    board: Literal["return_pct", "win_rate"] | None = None
    period: str | None = Field(default=None, max_length=16)
    tiers: list[LuckyTierIn] = Field(min_length=1, max_length=20)


class LuckyIssueItemIn(BaseModel):
    userId: str
    count: int = Field(ge=1, le=100)
    source: Literal["manual", "comp_rank", "board_rank"]
    sourceRef: str | None = Field(default=None, max_length=80)
    rank: int | None = None


class LuckyIssueIn(BaseModel):
    roundId: str = Field(min_length=1, max_length=64)
    reason: str = Field(min_length=1, max_length=80)
    requestId: str = Field(min_length=8, max_length=64)
    items: list[LuckyIssueItemIn] = Field(min_length=1, max_length=2000)


class LuckyRevokeIn(BaseModel):
    roundId: str = Field(min_length=1, max_length=64)
    batchId: str | None = None
    userId: str | None = None


class LuckyClaimInfoIn(BaseModel):
    text: str = Field(min_length=1, max_length=1000)


class LuckyHandleIn(BaseModel):
    note: str = Field(default="", max_length=200)
