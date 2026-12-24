"""登录、注册、账号 / sign-in, sign-up and the user"""
from typing import Annotated

from pydantic import BaseModel, EmailStr, Field, field_validator

from .common import _validate_password_bytes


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
