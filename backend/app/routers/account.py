"""账户路由：查询个人信息、修改密码、用户偏好 / Account router: profile, password & prefs."""
import json

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.core.config import settings
from app.core.database import get_db
from app.core.rate_limit import (
    clear_failed_logins,
    hit_limit,
    is_login_locked,
    limiter,
    login_source,
    record_failed_login,
)
from app.core.security import (
    create_access_token,
    hash_password,
    invalidate_bridge_token_cache,
    rotate_api_token,
    verify_password,
)
from app.models import MT5Account, User, UserPref, UserTask
# _validate_password_bytes 是 schemas 的模块私有名，这里刻意跨模块引用它：这条
# 规则（bcrypt 的 72 字节上限）在全站只能有一份实现，为了"不引用私有名"而在这里
# 抄一份，就是三个设密码入口各自漂移的开始。
# Deliberately importing schemas' module-private validator: the 72-byte bcrypt
# rule must exist exactly once. Re-implementing it here to avoid touching an
# underscore name is how the three set-password entry points drift apart.
from app.schemas import PendingCompetitionOut, PhoneRequest, ProfilePatchIn, UserOut, _validate_password_bytes
from app.services.gamification.conditions import LEVEL_TITLES, level_of
from app.services.phone import compose_phone
from app.services.connection_manager import manager
from app.services import activity_log
from app.services.agents import is_agent
from app.services import deps
from app.services.deps import get_current_user
from app.services.settings_store import get_gamification_settings
from app.services.pending_competition import pending_competition
from app.services.password_reset import issue_token as issue_reset_token
from app.services.password_reset import send_reset_email, too_many_recent_requests

router = APIRouter(prefix="/auth", tags=["account"])


class AccountInfoOut(BaseModel):
    id: str
    email: str
    # 角色随刷新下发：后台把人改成客服后，前端不必重新登录就能拿到新角色。
    # Role rides the refresh so a promotion (e.g. to support) shows without re-login.
    role: str = "user"
    plan: str
    planExpiresAt: str | None
    # 当前 PRO 是否为免费试用（而非正式付费/管理员赠送）/ whether the current
    # PRO is a free trial, as opposed to a paid or admin-granted plan.
    planIsTrial: bool = False
    hasPassword: bool
    createdAt: str | None
    mt5Accounts: list[dict]
    # 游戏化（设计 §6/§11）：功能是否对该用户可见 + 4 个资料字段，供前端
    # 一次性拿到而不必再单独请求 /gamification/me 才知道要不要显示入口。
    # Gamification: whether the feature is visible to this user, plus 4
    # profile fields — so the frontend knows whether to show the entry point
    # without a separate /gamification/me round trip.
    gamificationVisible: bool = False
    leaderboardVisible: bool = False
    competitionsVisible: bool = False
    # 幸运轮盘入口（rev 46）：有一期打开了显示且未结束才露；管理员总露（内部测试）。
    # luckyTickets = 他能看到的未结束期里的未用券合计，给首页卡片和角标用。
    # Lucky-wheel entry (rev 46): shown when some visible round is unended; always for admins.
    # luckyTickets = unused tickets summed over the unended rounds this person can see.
    luckyWheelVisible: bool = False
    luckyTickets: int = 0
    # 交易报告 + 交易人格（2026-11-22）：总开关打开或管理员。/ Trading report + persona: switch on, or admin.
    personaVisible: bool = False
    # 经济数据面（2026-12-10）：开关 fundamentals.public 打开或管理员。/ Economic-data panel: switch on, or admin.
    fundamentalsVisible: bool = False
    nickname: str | None = None
    # 昵称是否还欠着。登录响应里也有同名字段，这里再下发一次是为了存量会话：
    # 强制上线时已经登录的人，本地缓存的 user 里根本没有这个键（undefined 即
    # 假），不会被守卫拦住，要等 token 过期重新登录才补上。前端每次进应用都
    # 会 refreshUser()，让它搭这趟车，那批人下一次打开就能被拦。
    # Whether a nickname is still owed. Also present on the login response;
    # repeated here for sessions that predate the rollout — their cached user
    # object has no such key (undefined, hence falsy) and would slip past the
    # guard until the token expires. refreshUser() runs on every app load, so
    # riding along here catches them on their next visit.
    needsNickname: bool = False
    nicknamePublic: bool = False
    leaderboardOptOut: bool = False
    equippedBadge: str | None = None
    # 等级/称号：搭 /auth/me 这趟便车下发，用户菜单角标不用再单独请求
    # gamificationApi.me()；只在 gamificationVisible 为真时算，否则为 None
    # （§7）。Level/title: piggyback on this /auth/me round trip so the
    # user-menu badge costs no extra request; computed only when
    # gamificationVisible is true for this user, else None (§7).
    gamificationLevel: int | None = None
    gamificationTitle: str | None = None
    # 公开主页（2026-09-07）：publicId 供「查看我的公开主页」拼链接；statsPublic
    # 是交易画像公开开关。Public profile: publicId builds the "view my public
    # profile" link; statsPublic is the trading-stats switch.
    publicId: str | None = None
    statsPublic: bool = False
    # 代理：是否在代理层级树上（rev 50 起看 agent_nodes，见 AgentNode 模型注释）。
    # 与上面几个可见性开关同一趟车、同一先例：不在登录响应里，refreshUser() 之后
    # 才有值，前端据此露出 /agent 入口。不是角色，不改 role。
    # Agent: whether this user has a node in the agent tree (rev 50, see the
    # AgentNode model). Rides the same /auth/me trip as the visibility
    # switches above; the frontend shows the /agent entry off it. Not a role.
    isAgent: bool = False
    # 邮箱是否已验证（软拦截，见 User.email_verified_at）。登录响应里也有；这里
    # 再下发一次，是为了在别的设备 / 标签页点完验证链接后，refreshUser() 能把
    # 提示条撤掉。Whether the email is verified; repeated here so refreshUser()
    # clears the banner after the link was clicked on another device or tab.
    emailVerified: bool = True
    # 经比赛推广链接注册、仍可报名的比赛（见 services/pending_competition）；登录
    # 响应里也有，这里随 refreshUser() 刷新——报完名就变回 null。
    # Also on the login response; refreshed here so it turns null once entered.
    pendingCompetition: PendingCompetitionOut | None = None
    # pydantic v2 写法（原 `class Config:` 已弃用）/ v2 style; `class Config` is deprecated
    model_config = ConfigDict(from_attributes=True)


def lucky_flags(db: Session, user: User) -> tuple[bool, int]:
    """(轮盘入口是否可见, 能看到的未结束期里的未用券合计)。

    普通用户要「有一期打开了显示、且未结束（未开始或进行中）」才可见；管理员总可见，方便内部测试。
    另外：只要这个人还有待领取的自定义奖（pending / submitted），入口就一直可见——期结束或显示关掉后，
    他还得回 /lucky 填领奖信息、看进度，不能因此找不到入口。
    券数只算他看得到的未结束期（rev 46 修掉 v1 的小问题：关着显示的期里的券不算进角标——
    点进去也看不到那一期，角标却说有券）。

    (entry visible, unused tickets over the unended rounds this person can see). Users need some
    visible round that is unended (upcoming or active); admins always see the entry for internal
    testing. A user who still has an open custom-prize claim (pending / submitted) also keeps the
    entry, even after the round ended or was hidden — they must be able to get back to /lucky to
    submit details and follow the claim. Tickets only count in rounds the person can see (rev 46
    fixes a v1 wrinkle: a badge counting tickets in a hidden round the user can't open).
    """
    from sqlalchemy import exists, func

    from app.models import LuckyDraw, LuckyRound, LuckyTicket
    from app.services.lucky import common, rounds
    now = common.utcnow()
    open_ids = rounds.open_rounds_query(db, user, now).with_entities(LuckyRound.id)
    visible = user.role == "admin" or db.query(open_ids.exists()).scalar()
    if not visible:
        visible = db.query(
            exists().where(LuckyDraw.user_id == user.id, LuckyDraw.fulfillment_status.in_(common.F_OPEN))
        ).scalar()
    if not visible:
        return False, 0
    n = (db.query(func.count(LuckyTicket.id))
         .filter(LuckyTicket.user_id == user.id, LuckyTicket.status == common.T_UNUSED,
                 LuckyTicket.round_id.in_(open_ids))
         .scalar() or 0)
    return True, int(n)


@router.get("/me", response_model=AccountInfoOut)
def get_account(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """返回当前用户的基本信息和绑定的 MT5 账号概览。"""
    from app.services.gateway_binding import not_removed
    bindings = (
        db.query(MT5Account)
        .filter(MT5Account.user_id == current_user.id, not_removed())
        .all()
    )
    return account_info(db, current_user, bindings)


def account_info(db: Session, current_user: User, bindings: list[MT5Account]) -> AccountInfoOut:
    """/auth/me 的响应体；bindings 为该用户未删除的账号，/bootstrap 传入同一次请求里已查到的行。
    Response body from the user's non-removed rows; /bootstrap passes the ones it already loaded."""
    gamification_visible = (
        True if current_user.role == "admin"
        else bool(get_gamification_settings(db).get("user_visible"))
    )
    gamification_level: int | None = None
    gamification_title: str | None = None
    if gamification_visible:
        # 一次带索引的查询（user_id 上有索引），不算完整 stats——够便宜，可以
        # 搭这趟 /auth/me 的车。One indexed query (user_id is indexed), no
        # full stats computation — cheap enough to piggyback on this /auth/me
        # round trip.
        done_ids = {
            row[0] for row in
            db.query(UserTask.task_id).filter(UserTask.user_id == current_user.id)
        }
        gamification_level = level_of(done_ids)
        gamification_title = LEVEL_TITLES[gamification_level - 1]
    lucky_visible, lucky_tickets = lucky_flags(db, current_user)
    return AccountInfoOut(
        id=current_user.id,
        email=current_user.email,
        role=current_user.role or "user",
        plan=current_user.plan,
        planExpiresAt=current_user.plan_expires_at.isoformat() if current_user.plan_expires_at else None,
        planIsTrial=bool(current_user.plan_is_trial),
        hasPassword=current_user.password_hash is not None,
        createdAt=current_user.created_at.isoformat() if current_user.created_at else None,
        mt5Accounts=[
            {
                "login": b.login,
                "server": b.server,
                "accountName": b.account_name,
                "accountCurrency": b.account_currency,
                "balance": b.balance,
                "equity": b.equity,
                "leverage": b.leverage,
                "company": b.company,
                "online": bool(deps.is_account_online(b)),  # 直连行的 online 列永远是 False
            }
            for b in bindings
        ],
        gamificationVisible=gamification_visible,
        gamificationLevel=gamification_level,
        gamificationTitle=gamification_title,
        leaderboardVisible=(
            True if current_user.role == "admin"
            else bool(get_gamification_settings(db).get("leaderboard_visible"))
        ),
        competitionsVisible=(
            True if current_user.role == "admin"
            else bool(get_gamification_settings(db).get("competitions_visible"))
        ),
        luckyWheelVisible=lucky_visible,
        luckyTickets=lucky_tickets,
        personaVisible=(
            True if current_user.role == "admin"
            else bool(get_gamification_settings(db).get("persona_visible"))
        ),
        # 基本面分析 2.0 起对所有登录用户开放 / fundamentals open to every signed-in user from 2.0
        fundamentalsVisible=True,
        nickname=current_user.nickname,
        needsNickname=not (current_user.nickname or "").strip(),
        nicknamePublic=bool(current_user.nickname_public),
        leaderboardOptOut=bool(current_user.leaderboard_opt_out),
        equippedBadge=current_user.equipped_badge,
        publicId=current_user.public_id,
        statsPublic=bool(current_user.stats_public),
        isAgent=is_agent(db, current_user.id),
        emailVerified=current_user.email_verified_at is not None,
        pendingCompetition=pending_competition(db, current_user),
    )


def _apply_profile_patch(db: Session, user: User, body: ProfilePatchIn) -> User:
    """局部更新游戏化资料四个字段；只处理 body 里实际传了的字段。

    用 model_fields_set 而不是 `is not None` 判断「是否传了这个字段」——
    equippedBadge 显式传 null（卸下）与没传（不变）语义不同，只有前者才能
    这样区分。校验（昵称长度/保留词、勋章持有）在赋值前做，一旦某个字段
    校验失败就直接抛 400，此前（如果有）已赋的字段仍停留在 session 里但
    还没 commit——请求整体失败，调用方看到的是纯粹的错误响应，不会有「改了
    一半」的落库结果。

    Partially updates the 4 gamification profile fields — only fields actually
    present in body are touched. Uses model_fields_set rather than `is not
    None` to tell "field sent" from "field absent": equippedBadge sent as null
    (unequip) is semantically different from omitted (untouched), and only
    fields_set can distinguish the two. Validation (nickname length/reserved
    word, badge ownership) happens before assignment; if a field's validation
    fails partway through, any earlier assignment this call made is still
    sitting in the session but never committed — the whole request fails and
    the caller only sees the error response, never a half-applied write.
    """
    from app.models import UserBadge
    from app.services.gamification import (
        EQUIP_SLOTS, nickname_forbidden, nickname_key, nickname_reserved,
        set_equipped_list, strip_invisible,
    )

    sent = body.model_fields_set
    if "nickname" in sent:
        # 先剥掉看不见的控制/格式字符再量长度：零宽字符不该替人凑够 2 个字（§1.17）。
        # Strip invisible control/format characters before measuring, so zero-width
        # characters can't pad a nickname to the minimum length (§1.17).
        nick = strip_invisible(body.nickname or "").strip()
        if not (2 <= len(nick) <= 20):
            raise HTTPException(400, "昵称需 2-20 个字符 / Nickname must be 2-20 characters")
        if nickname_reserved(nick):
            raise HTTPException(400, "昵称包含保留词 / Nickname contains a reserved word")
        if nickname_forbidden(nick):
            raise HTTPException(
                400, "昵称不能包含网址、@账号或连续 6 位以上数字 / "
                     "Nickname cannot contain URLs, @handles or 6+ consecutive digits")
        # 重名检查按归一后的 key（大小写、空格、全半角都算同一个名字），排除
        # 自己那一行——否则原样重新提交一次自己的昵称会被判成撞名。数据库上还有
        # uq_users_nickname_key 兜底：这里查完到 commit 之间存在竞态窗口，两个
        # 人同时抢同一个名字时先落地的赢，后一个撞唯一索引 → IntegrityError，
        # 由下面的 except 翻译成同一句 400，两条路径的错误对用户是一样的。
        # Uniqueness is checked on the normalized key (case, spacing and
        # full/half-width all collapse), excluding this user's own row so
        # re-submitting one's current nickname isn't a collision. The DB unique
        # index is the backstop for the race between this SELECT and the commit;
        # the loser hits IntegrityError, translated below into the same 400.
        key = nickname_key(nick)
        taken = db.query(User.id).filter(
            User.nickname_key == key, User.id != user.id).first()
        if taken:
            raise HTTPException(400, "该昵称已被使用 / Nickname already taken")
        if nick != user.nickname:
            # 操作日志：只记真改了的（原样重交自己的昵称不算），旧值第一次设时为 None。
            # 只是 db.add，随下面那次 commit 提交；撞唯一索引走 rollback 时一起作废，
            # 后面勋章校验 400 时请求不提交，同样不留。
            # Activity row only for a real change (re-submitting one's own nickname
            # isn't one); old is None on first set. A plain db.add riding the commit
            # below: the unique-collision rollback discards it, and so does a later
            # 400 from the badge checks, since nothing is committed then.
            activity_log.log_event(
                db, activity_log.USER_NICKNAME, user_id=user.id, actor_id=user.id,
                data={"old": user.nickname or None, "new": nick},
            )
        user.nickname = nick
        user.nickname_key = key
    if "nicknamePublic" in sent and body.nicknamePublic is not None:
        user.nickname_public = body.nicknamePublic
    if "leaderboardOptOut" in sent and body.leaderboardOptOut is not None:
        user.leaderboard_opt_out = body.leaderboardOptOut
    if "statsPublic" in sent and body.statsPublic is not None:
        user.stats_public = body.statsPublic
    # 单枚字段保留给旧前端（缓存的旧 bundle 仍会发它）：语义等价于「列表里只有
    # 这一枚」，与它上线前的行为一致。两个字段都传时下面的列表分支后跑，覆盖它。
    # The single-badge field stays for old clients (a cached bundle still sends
    # it): it means "a list holding just this one", matching its pre-launch
    # behaviour. When both are sent the list branch below runs later and wins.
    if "equippedBadge" in sent:
        if body.equippedBadge is None:
            set_equipped_list(user, [])
        else:
            owned = (
                db.query(UserBadge.id)
                .filter(UserBadge.user_id == user.id, UserBadge.badge_id == body.equippedBadge)
                .first()
            )
            if owned is None:
                raise HTTPException(400, "尚未获得该勋章 / Badge not earned yet")
            set_equipped_list(user, [body.equippedBadge])
    if "equippedBadges" in sent:
        ids = body.equippedBadges or []
        if len(ids) > EQUIP_SLOTS:
            raise HTTPException(400, f"最多佩戴 {EQUIP_SLOTS} 枚勋章 / At most {EQUIP_SLOTS} badges")
        if ids:
            owned = {
                b for (b,) in db.query(UserBadge.badge_id)
                .filter(UserBadge.user_id == user.id, UserBadge.badge_id.in_(ids))
            }
            if any(b not in owned for b in ids):
                raise HTTPException(400, "尚未获得该勋章 / Badge not earned yet")
        set_equipped_list(user, ids)
    try:
        db.commit()
    except IntegrityError:
        # 唯一索引兜底（见上面昵称那段）。回滚后按「已被使用」回，与预检同一句话。
        # Unique-index backstop (see the nickname block above): roll back and
        # answer with the same message the pre-check would have given.
        db.rollback()
        raise HTTPException(400, "该昵称已被使用 / Nickname already taken")
    db.refresh(user)
    return user


@router.patch("/profile")
@limiter.limit(settings.RATE_LIMIT_PASSWORD)
def patch_profile(
    request: Request,
    body: ProfilePatchIn,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """局部更新昵称/隐私开关/佩戴勋章，只改传了的字段。"""
    from app.services.gamification import equipped_list
    u = _apply_profile_patch(db, current_user, body)
    return {
        "nickname": u.nickname,
        # 补全资料页据此把本地 user 上的 needsNickname 落下来，不用再多请求一次 /account/me。
        # The completion page clears its local needsNickname off this, no extra round trip.
        "needsNickname": not (u.nickname or "").strip(),
        "nicknamePublic": u.nickname_public,
        "leaderboardOptOut": u.leaderboard_opt_out,
        "equippedBadge": u.equipped_badge,
        "equippedBadges": equipped_list(u),
        "statsPublic": bool(u.stats_public),
    }


@router.post("/phone", response_model=UserOut)
@limiter.limit(settings.RATE_LIMIT_PASSWORD)
def set_phone(
    request: Request,
    req: PhoneRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """补录手机号。Google 注册的用户首次登录后被拦在这一步。

    只允许「从无到有」，不允许改号：改号是另一件事（要防账号被接管后悄悄换掉
    联系方式），需要验证旧号码或密码，不该混在这个为了走完注册流程而存在的
    接口里。已经有号码的用户调这里直接拒。

    Fill in a missing phone. Google-created users are gated here on first login.
    Only ever fills a blank — changing an existing number is a different operation
    (an attacker who took over an account must not be able to quietly swap the
    contact details) and needs its own verified flow.
    """
    if current_user.phone:
        raise HTTPException(
            status_code=409,
            detail="手机号已存在，如需修改请联系客服 / Phone already set; contact support to change it",
        )

    phone = compose_phone(req.phoneCountry, req.phone)
    if not phone:
        raise HTTPException(
            status_code=422,
            detail="手机号格式不正确，请检查区号与号码 / Invalid phone number — check the dial code and number",
        )

    current_user.phone = phone
    # 操作日志只记「补录了手机号」这件事，号码本身不进日志（详情页按 users.phone 现查）。
    # The log records that a phone was set, never the number (the detail view reads
    # users.phone live).
    activity_log.log_event(db, activity_log.USER_PHONE_SET, user_id=current_user.id, actor_id=current_user.id)
    db.commit()
    db.refresh(current_user)

    return UserOut(
        id=current_user.id,
        email=current_user.email,
        role=current_user.role,
        plan=current_user.plan,
        phone=current_user.phone,
        needsPhone=False,
        needsNickname=not (current_user.nickname or "").strip(),
        emailVerified=current_user.email_verified_at is not None,
        pendingCompetition=pending_competition(db, current_user),
    )


class ChangePasswordRequest(BaseModel):
    old_password: str | None = Field(None, description="旧密码（首次设置密码时可为空）")
    # 与注册/重置的密码规则保持一致：≥8 字符，且按 **UTF-8 字节** ≤72。
    # 这是全站第三个"设密码"的入口，另外两个（RegisterRequest / ResetPasswordRequest）
    # 早就按字节卡了。三处口径必须一样，否则用户会撞上"注册时能用的密码，改密码时
    # 被拒"这种自相矛盾。max_length=128 保留着当第一道粗筛（字符数），真正的上限是
    # 下面的字节校验——bcrypt 只取前 72 字节，超出部分**静默丢弃**：用户以为自己设了
    # 一个 30 个汉字的强密码，实际生效的只有前 24 个，剩下的敲了等于没敲。
    # Same rule as registration and reset: >= 8 characters and <= 72 *UTF-8 bytes*.
    # This is the third place a password gets set and the last one still counting
    # characters only; all three must agree or a password accepted at signup gets
    # rejected here. max_length stays as a cheap first pass — the real cap is the
    # byte check below, because bcrypt reads only the first 72 bytes and silently
    # drops the rest (a 30-character CJK password is really its first 24).
    #
    # 可空：没有密码的 Google 账号不再在这里直接设密码（见 change_password），前端那一支
    # 不用填。有密码的账号改密码时仍然必填，路由里查。
    # Optional: a Google-only account no longer sets a password here directly (see
    # change_password), so that branch sends none. Still required for a real
    # change; enforced in the route.
    new_password: str | None = Field(None, min_length=8, max_length=128)

    @field_validator("new_password")
    @classmethod
    def _password_within_bcrypt_limit(cls, v: str | None) -> str | None:
        return _validate_password_bytes(v) if v is not None else v


@router.post("/password")
@limiter.limit(settings.RATE_LIMIT_PASSWORD)
def change_password(
    request: Request,
    body: ChangePasswordRequest,
    # 默认 None 只为直接调用路由函数的测试 / 脚本；FastAPI 照样按类型注入。
    # The None default only serves direct calls; FastAPI injects it by type.
    background: BackgroundTasks = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """修改密码；没有密码的 Google 账号改为发一封「设置密码」邮件。

    会话版本号（token_version）自增一次，使改密前签发的所有旧 token（包括
    已经泄露、仍在别处被使用的）立即失效——仅清客户端本地 token 做不到这点。
    本次请求自己带的 token 也会随之失效，因此响应里附带一个已盖新版本号的
    新 token，前端据此原地替换，不会把用户反手登出。桥接 API Token 同时换掉。

    **Google 账号第一次设密码不再当场生效。** 原来这一支什么凭据都不要：谁拿到一个
    JWT（XSS、借来的手机、泄露的日志）就能给这个账号加上一条攻击者知道的密码登录，
    之后 JWT 失效也赶不走他。现在改成往账号邮箱发标准的找回密码邮件（同一套令牌、
    同一个每小时上限），能收到这封信才证明是本人；响应里 emailSent=true，不发新 token、
    不动 token_version。

    Change the password; a Google-only account gets a "set your password" email
    instead. A real change bumps token_version (killing every older token,
    including leaked ones), returns a freshly stamped token for this session, and
    rotates the bridge API token. A first password on a Google-only account is no
    longer set directly: that branch needed no proof at all, so a stolen JWT could
    add an attacker-known password login that outlives the JWT. It now sends the
    standard reset email (same tokens, same hourly cap) and answers emailSent=true.
    """
    if not current_user.password_hash:
        # 与找回密码共用按邮箱的每小时上限。这里是登录态、收件人就是本人，不存在枚举问题，
        # 超限可以明说 429。/ Shares forgot-password's per-address hourly cap. This is
        # authenticated and self-addressed, so over the cap can honestly be a 429.
        if too_many_recent_requests(current_user.email):
            raise HTTPException(
                status_code=429,
                detail="发送太频繁了，请稍后再试（也看看垃圾邮件箱） / Too many emails sent — try again later (and check your spam folder)",
            )
        client = getattr(request, "client", None)
        raw = issue_reset_token(db, current_user, requested_ip=client.host if client else None)
        activity_log.log_event(
            db, activity_log.USER_PASSWORD_RESET_REQUESTED, user_id=current_user.id, actor_id=current_user.id,
        )
        to_email = current_user.email
        db.commit()
        # 明文令牌只交给发信函数；发信放后台，不让按钮转着等发信商。
        # The plaintext only goes to the mailer, sent in the background.
        if background is not None:
            background.add_task(send_reset_email, to_email, raw)
        else:
            send_reset_email(to_email, raw)
        return {"ok": True, "emailSent": True}

    # 已有密码 → 须校验旧密码 / existing password → verify old
    if not body.old_password:
        raise HTTPException(status_code=400, detail="需提供旧密码 / old password is required")
    if not body.new_password:
        raise HTTPException(status_code=400, detail="需提供新密码 / new password is required")
    # 旧密码错误与登录共用同一把「账号 + 来源」锁：拿到 JWT 的人不能在这里无限猜旧密码。
    # Wrong old passwords share the login lockout (account + source), so a stolen
    # JWT can't be used to brute-force the old password here.
    _email = (current_user.email or "").lower()
    _source = login_source(request)
    if is_login_locked(_email, _source):
        raise HTTPException(status_code=429, detail="尝试过于频繁，请稍后再试 / Too many attempts, please try again later")
    if not verify_password(body.old_password, current_user.password_hash):
        record_failed_login(_email, _source)
        raise HTTPException(status_code=403, detail="旧密码错误 / old password is wrong")
    clear_failed_logins(_email, _source)
    # 操作日志：走到这里一定是已有密码的账号，first_set 恒为 False（Google 账号第一次设密码
    # 走上面的邮件那一支，完成于 reset_password）。随下面的 commit 提交。
    # Activity row: only accounts that already had a password reach here, so
    # first_set is always False (a Google account's first password goes through
    # the email branch above and lands in reset_password). Committed below.
    activity_log.log_event(
        db, activity_log.USER_PASSWORD_CHANGED, user_id=current_user.id, actor_id=current_user.id,
        data={"first_set": False},
    )
    current_user.password_hash = hash_password(body.new_password)
    current_user.token_version = (current_user.token_version or 0) + 1
    # 桥接 API Token 一起换（同 /ea/token/reset、reset_password）；旧哈希 commit 后清缓存。
    # Rotate the bridge API token too; the old hash leaves the cache after commit.
    old_api_hash = rotate_api_token(current_user)
    db.commit()
    invalidate_bridge_token_cache(old_api_hash)
    new_token = create_access_token(current_user.id, current_user.token_version)
    return {"ok": True, "token": new_token}


@router.post("/logout-all")
@limiter.limit(settings.RATE_LIMIT_PASSWORD)
def logout_all(
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """退出所有设备：token_version 自增一次，此前签发的所有 JWT（包括本次请求这个）立即作废。

    轻量鉴权缓存（auth:tv:<id>）不用手动清：deps.py 挂在 User 上的 ORM 事件在 commit 之后
    自动失效它，与改密码同一条路。不回新 token——前端随后在本地登出。桥接 API Token 一起换掉：
    点这个按钮多半是怀疑账号落到了别人手里，而它是另一把能下单的钥匙。用桥接程序的人要去绑定页
    点「重置 Token」重新填一次；直连账户不受影响。
    Log out everywhere: bump token_version so every JWT issued so far (this one
    included) dies at once. The auth-state cache is invalidated after the commit
    by the ORM events in deps.py, the same path a password change takes. No new
    token is returned — the frontend then logs out locally. The bridge API token
    is rotated too: whoever taps this suspects a stranger, and that token is a
    second key that can trade. Bridge users get a new one from the Bind page;
    gateway accounts are unaffected."""
    current_user.token_version = (current_user.token_version or 0) + 1
    old_api_hash = rotate_api_token(current_user)
    db.commit()
    invalidate_bridge_token_cache(old_api_hash)
    return {"ok": True}


# ---- 用户偏好（跨设备同步）/ User prefs (cross-device sync) ----


class UserPrefsOut(BaseModel):
    data: dict


class UserPrefsIn(BaseModel):
    # 只传发生变化的那一个命名空间（如 "signals"），服务端与已存的其它命名空间
    # 合并——不再整份覆盖。此前整份覆盖时，两台设备几乎同时改了不同命名空间
    # （如手机改了筛选、电脑同时在画线）后保存的那次会用它本地那份（可能还
    # 没收到对方 WS 推来的最新值）整个覆盖掉，先保存的改动就丢了。
    # Only the namespace that changed (e.g. "signals"); the server merges it
    # into the existing document instead of overwriting the whole thing. This
    # used to be a full overwrite: if two devices changed different namespaces
    # at nearly the same time (e.g. the phone changed a filter while the
    # desktop was mid-drawing), whichever PUT landed second would overwrite
    # everything with its own (possibly stale, if it hadn't yet received the
    # other device's WS push) local copy — silently dropping the first change.
    namespace: str = Field(min_length=1, max_length=64)
    data: dict = Field(default_factory=dict)

    @field_validator("data")
    @classmethod
    def _cap_size(cls, v: dict) -> dict:
        # 偏好是界面设置/画线这类小数据，序列化后设个上限，防止把超大 JSON
        # 塞进这个每次登录都要整份读回来的字段。/ Prefs are small UI/drawing
        # settings; cap the serialized size so an oversized JSON can't be
        # stuffed into this field, which is read back in full on every login.
        if len(json.dumps(v, ensure_ascii=False)) > PREFS_NAMESPACE_MAX_BYTES:
            raise ValueError("偏好数据过大 / prefs payload too large")
        return v


# 单个命名空间的上限（上面的 validator 用），以及整份文档的两道总量上限。
#
# 只卡单个命名空间是不够的：合并保存永远不删旧的键，所以命名空间数量无上限时，
# 一个客户端换着名字连发几千次，每次都在上限之内，最后 pref.data 仍然能被撑到
# 几百 MB——而这个字段**每次登录都要整份读回来并整份推给所有在线设备**，撑大它
# 等于给自己的每一次登录都加一次超大读。16 个命名空间是给真实用途留的余量
# （目前实际在用的是个位数），1MB 是"所有命名空间加起来"的硬顶。
#
# The per-namespace cap above is not enough on its own: the merge never drops
# keys, so without a count limit a client cycling namespace names can inflate
# pref.data without ever exceeding the per-write cap — and this field is read
# back in full on every login and pushed in full to every online device. 16
# namespaces is headroom over the handful actually in use; 1MB is the ceiling
# for the merged document.
PREFS_NAMESPACE_MAX_BYTES = 256 * 1024
PREFS_MAX_NAMESPACES = 16
PREFS_DOCUMENT_MAX_BYTES = 1024 * 1024


def _get_or_create_prefs(db: Session, user_id: str, lock: bool = False) -> UserPref:
    """取（必要时新建）偏好行。lock=True 时用 SELECT ... FOR UPDATE 取。

    合并保存必须加锁：那是一次读-改-写，两台设备同时改**不同**命名空间时，
    两个事务都会读到同一份旧文档，后提交的那个把先提交的那次改动整段覆盖掉
    （经典 lost update；SQLAlchemy 默认 READ COMMITTED，行锁不会自己出现）。
    而"两台设备互相覆盖"正是当初引入按命名空间合并要解决的问题——不加锁的话
    合并只是把冲突窗口从"整份"缩小到"整份，但需要两次写挨得更近"，没有消除它。

    SQLite 不支持 FOR UPDATE，会静默忽略；测试跑在 SQLite 上因此走的是无锁路径，
    生产（Postgres）才真正拿到行锁。这与 payments.py 锁用户行的处理一致。

    Fetch (creating if absent) the prefs row; lock=True takes it FOR UPDATE.
    The merge-save is a read-modify-write, so without a row lock two devices
    editing different namespaces both read the same old document and the later
    commit silently drops the earlier change — the very lost update that
    per-namespace merging was introduced to prevent. SQLite ignores FOR UPDATE
    (so tests take the unlocked path); Postgres is where it bites, same as the
    user-row lock in payments.py.
    """
    q = db.query(UserPref).filter(UserPref.user_id == user_id)
    if lock:
        q = q.with_for_update()
    pref = q.first()
    if not pref:
        pref = UserPref(user_id=user_id)
        db.add(pref)
        db.flush()
    return pref


@router.get("/prefs", response_model=UserPrefsOut)
def get_prefs(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """返回当前用户的界面偏好 JSON（信号面板等）。"""
    pref = _get_or_create_prefs(db, current_user.id)
    try:
        data = json.loads(pref.data or "{}")
    except (json.JSONDecodeError, TypeError):
        data = {}
    return UserPrefsOut(data=data)


def save_prefs(db: Session, user_id: str, namespace: str, data: dict) -> dict:
    """按命名空间合并保存，返回合并后的完整文档。阻塞的同步函数（调用方放线程池）。

    拆成模块级函数而不是 put_prefs 里的闭包，是为了能被测试直接驱动：路由是
    async 且要过线程池，而 conftest 的内存 SQLite 是 SingletonThreadPool——换个线程
    就是换一个空库。invite.py 的 record_click / telemetry 的 record_pageview 同理。

    Merge-save one namespace, returning the merged document. Blocking; callers
    run it in a thread pool. A module-level function rather than a closure so
    tests can drive it directly: the route is async and hops threads, while the
    tests' in-memory SQLite is per-thread. Same precedent as record_click.
    """
    # 整段读-改-写都在行锁之下（见 _get_or_create_prefs），锁随 commit 释放。
    # The whole read-modify-write runs under the row lock; commit releases it.
    pref = _get_or_create_prefs(db, user_id, lock=True)
    try:
        existing = json.loads(pref.data or "{}")
    except (json.JSONDecodeError, TypeError):
        existing = {}
    if not isinstance(existing, dict):
        existing = {}
    # 两道总量校验放在合并之后、落库之前：判据必须是"合并后的那一份"。
    # 覆盖一个已存在的命名空间不增加数量，所以只在新增时数；大小则无论
    # 新增还是覆盖都要重算——把一个小命名空间改大同样能撑爆文档。
    # Both totals are checked on the merged document, not the request body.
    # Overwriting an existing namespace doesn't add one, so the count is
    # only checked for new keys; the size is rechecked either way, since
    # growing an existing namespace inflates the document just as well.
    if namespace not in existing and len(existing) >= PREFS_MAX_NAMESPACES:
        raise HTTPException(
            status_code=400,
            detail=(
                f"偏好命名空间最多 {PREFS_MAX_NAMESPACES} 个 / "
                f"at most {PREFS_MAX_NAMESPACES} preference namespaces"
            ),
        )
    existing[namespace] = data
    encoded = json.dumps(existing, ensure_ascii=False)
    if len(encoded) > PREFS_DOCUMENT_MAX_BYTES:
        raise HTTPException(status_code=400, detail="偏好数据过大 / prefs payload too large")
    pref.data = encoded
    db.commit()
    return existing


@router.put("/prefs", response_model=UserPrefsOut)
async def put_prefs(
    body: UserPrefsIn,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """按命名空间合并保存偏好 JSON，并把合并后的完整文档实时推送给该用户其它
    在线设备。

    只覆盖 body.namespace 对应的那一段，其它命名空间原样保留——避免两台设备
    并发改动不同命名空间时互相覆盖（见 UserPrefsIn 的说明）。落库是阻塞的
    同步操作，放线程池执行，避免卡住事件循环（WS 推送/桥接轮询共用该循环，
    与 orders/bridge 的写法一致）。推送的是合并后的完整文档而不是只有这个
    命名空间——其它设备的前端状态是整份替换的，只推局部会让它们丢失自己
    本地持有、但这次请求里没提到的其它命名空间。

    Merge-save the prefs JSON by namespace and push the merged, complete
    document live to the user's other devices.

    Only the body.namespace segment is overwritten; every other namespace is
    left untouched — this is what prevents two devices concurrently editing
    different namespaces from clobbering each other (see UserPrefsIn's
    docstring). The blocking DB write runs in a thread pool so it doesn't
    stall the event loop (shared by WS pushes and bridge polling, matching
    orders/bridge). The push carries the full merged document, not just this
    namespace — other devices replace their entire local state on receipt, so
    pushing only the changed namespace would make them drop whatever other
    namespaces they hold locally that this request never mentioned.
    """
    # 每次保存都整份写库、整份推给其它设备（最大 1MB），所以按人限次。前端本来就合并着存。
    # Each save rewrites and broadcasts the whole document (up to 1MB), hence the per-user limit.
    if not await run_in_threadpool(hit_limit, "60/minute", "prefs", current_user.id):
        raise HTTPException(status_code=429, detail="保存过于频繁，请稍后再试 / Saving too often, try again shortly")
    merged = await run_in_threadpool(save_prefs, db, current_user.id, body.namespace, body.data)
    await manager.push_to_client(
        current_user.id, {"type": "PREFS_UPDATE", "data": merged}
    )
    return UserPrefsOut(data=merged)
