"""Gateway 账号管理路由：绑定/验证/解绑 Make Capital 用户的 MT5 账号。

与 bridge 不同：gateway 账号不需要用户运行本地桥接程序，由后端直接通过
gateway HTTP 操作 MT5 Manager API。
"""
import asyncio
import logging
import time
from types import SimpleNamespace
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.database import SessionLocal, get_db
from app.core.rate_limit import (
    clear_failed_mt5_verify,
    is_mt5_verify_locked,
    is_mt5_verify_login_locked,
    is_mt5_verify_user_locked,
    limiter,
    record_failed_mt5_verify,
    record_failed_mt5_verify_login,
    refund_mt5_verify,
    record_failed_mt5_verify_user,
)
from app.models import MT5Account, Order, User
from app.services.account_type import SOURCE_GROUP, classify_group
from app.services.closed_trade_store import logins_needing_backfill, upsert_leg
from app.services.gamification.boards.broker_ops import BALANCE_ACTIONS, record_balance_ops
from app.services.deps import get_current_user, require_verified_email
from app.services import activity_log
from app.services.gateway_binding import (
    REASON_ACCOUNT_NOT_FOUND, REASON_PASSWORD_CHANGED, REASON_USER_REMOVED, bind_event_data,
    enforce, gateway_accounts_version, invalidate_gateway_accounts, is_removed, log_unbind,
    mark_removed, not_removed, note_password_checked, notify_revoked as _notify_revoked,
    reopen, restore_found, revoke,
)
from app.services.gateway_client import (
    batch_available as gw_batch_available,
    get_account as gw_get_account,
    get_accounts_batch as gw_get_accounts_batch,
    get_deals as gw_get_deals,
    get_diag_account as gw_get_diag_account,
    get_deals_batch as gw_get_deals_batch,
    get_positions as gw_get_positions,
    get_positions_batch as gw_get_positions_batch,
    run_on_main_loop,
    verify_account as gw_verify,
)
from app.services.order_payload import OPENED_POSITION
from app.services.pending_orders import push_gateway_pending_orders
from app.services.plans import max_mt5_accounts, plan_slot_rows
from app.services.settings_store import get_account_type_settings
from app.services.user_lock import lock_user
from app.services import gateway_missing, shared_state
from app.services.gateway_snapshot import (
    mark_platform_rows,
    position_rows,
    rows_are_stale,
    claim_periodic_push,
    read_positions_priority,
    record_priority_read,
)
# 余额推送与 bridge 共用同一份去重状态（_last_pushed_balances），所以直接复用
# bridge 里的函数，而不是各自维护一套——两套状态会互相覆盖对方的余额。
# bridge 不导入 gateway，这个方向不会形成循环导入。
# Balance pushes share bridge's de-duplication state (_last_pushed_balances), so
# reuse its helper instead of keeping a second copy that would clobber the other
# side's balances. bridge doesn't import gateway, so this direction is safe.
from app.routers.bridge import push_balances_if_changed

logger = logging.getLogger("prismx.gateway.router")

router = APIRouter(prefix="/gateway", tags=["gateway"])

# ---------- 请求/响应模型 ----------


class GatewayVerifyRequest(BaseModel):
    """绑定请求。**只有主密码**——这里曾经有一个 `investorOnly` 布尔字段。

    为什么删掉：投资者密码在券商侧是只读凭证，但 gateway 绑定成功后所有操作都
    由 manager 代劳、不再校验任何密码，所以用投资者密码绑上来，等于把「只能看」
    当场换成「能下单」。前端从来没传过 true，但这个字段在请求体里，任何登录用户
    直接打接口就能用只读凭证拿到完整交易权限。

    Main password only; this used to carry an `investorOnly` flag. The investor
    password is read-only at the broker, yet nothing re-checks any password after
    a successful bind — so binding with it silently upgraded read-only access to
    order placement. The frontend never sent true, but the field was in the
    request body, so any logged-in caller could.
    """

    login: int = Field(..., gt=0, description="MT5 账号")
    password: str = Field(..., min_length=1, description="MT5 主密码")


class GatewayVerifyResponse(BaseModel):
    ok: bool
    valid: bool
    retcode: str = ""
    login: int = 0
    name: str = ""
    group: str = ""
    leverage: int = 0
    balance: float = 0.0
    equity: float = 0.0


def _verify_failure(rsp) -> HTTPException:
    """把 gateway 的失败响应翻译成对用户有意义的 HTTP 错误。

    以前这里一律是 502「Gateway 不可用」，于是三件完全不同的事看起来一模一样：
    网关真的断了、账号所属组不在 gateway.ini 的 allowed_groups 白名单里、
    账号号码填错了。第二种尤其误导——券商刚开通真仓权限、白名单还停在
    `demo` 时，用户填真仓账号得到的提示是「网关不可用」，会让人去查一台其实
    好端端的服务器。

    但「账号不存在」这一类不再由本函数处理：它已被调用方合并进「账号或密码不
    正确」的 valid=False 分支。理由是这个端点会把账号密码转发到券商去验，若
    「不存在」与「密码错」可区分，任何登录用户都能拿它当探针枚举出券商真实存在
    的账号号段——那是撞库的前置步骤。合并后仍与「网关故障」「组未开放」两类清晰
    分开，上面那个 UX 教训依然成立：真正会让人去查健康服务器的是那两类。

    Translate a gateway failure into something the user can act on. This used to
    be a blanket 502 "gateway unavailable", which made three unrelated things
    look identical: a real outage, an account whose group isn't in the gateway's
    allowed_groups whitelist, and a mistyped login. The middle one is the
    misleading one — right after the broker enables live accounts but before the
    whitelist is updated, a live login reports "gateway unavailable" and sends
    everyone hunting a server that is perfectly healthy.

    "Account not found" is no longer handled here: the caller folds it into the
    same valid=False answer as a wrong password. This endpoint forwards
    credentials to the broker for verification, so a distinguishable "no such
    account" lets any logged-in user enumerate the broker's real login range —
    step one of credential stuffing. Folding it in still leaves outages and
    non-whitelisted groups clearly separate, which is where the UX lesson above
    actually applies.
    """
    # 「组未开放」不再在这里单独回 403：调用方已把它并进「账号或密码不正确」（2026-10-10
    # 审计）——403 只在密码正确时才会出现，等于告诉调用者「这个账号存在、密码也对」，
    # 是一个密码校验的旁路神谕。
    # "Group not enabled" is no longer a distinct 403 here: the caller folds it into the
    # invalid answer, since a 403 only ever followed a correct password and so confirmed it.

    if rsp.error == "timeout":
        return HTTPException(
            status_code=504,
            detail="Gateway 响应超时，请稍后重试 / Gateway timed out, please try again",
        )

    # 剩下的才是真正的「网关不可用」：连不上、401（token 不一致）、500。
    # 具体是哪一种只记日志，不回给客户端：rsp.error / rsp.retcode 是网关与 MT5 的
    # 内部状态（含 MTRetCode 枚举名），对普通用户没有任何可操作性，却能让人推断出
    # 后端拓扑与故障位置。调用方在抛出前已经打过一条含全部字段的 warning 日志，
    # 运维要分辨是哪一种，看那条日志即可。
    # What's left really is an unavailable gateway: unreachable, 401 (token
    # mismatch), 500. Which one goes to the log, not to the client: rsp.error and
    # rsp.retcode are gateway/MT5 internal state (MTRetCode enum names included) —
    # useless to a user, but enough to infer our topology and where it broke. The
    # caller already logs a warning carrying every field, which is where ops
    # should look.
    return HTTPException(
        status_code=502,
        detail="账号服务暂时不可用，请稍后重试 / account service temporarily unavailable",
    )


def _log_verify_event(db: Session, user_id: str, row: MT5Account, *, is_new: bool,
                      prev_reason: str | None) -> None:
    """验证通过后记操作日志（设计 §4.2），随 gateway_verify 的那次提交一起落库或作废。

    这个端点同时是「首次绑定」「把删过的账号绑回来」「改密失效后重新验证」「好好的绑定
    再验一次」四件事，日志只记前三件：
      · 新建行，或这行原来是用户删掉的（user_removed）→ mt5.bind（revived 区分两者）；
      · 原来是改密失效（password_changed）或券商找不到（account_not_found）→ mt5.reverify；
      · 原本就有效 → 不记，什么都没变。
    prev_reason 必须在清撤销标记**之前**取。只 db.add、不带去重键：同一用户并发绑同一账号，
    输家撞唯一约束走 409 回滚，日志随之作废。组装出错只告警，绑定照常提交。

    Record the activity for a successful verify, committed or discarded with the
    endpoint's own commit. The endpoint is a first bind, a re-bind of a removed
    account, a re-verify after a password-change revocation, or a no-op re-verify
    of a healthy binding; only the first three are logged. prev_reason must be read
    before the revocation markers are cleared. A plain add without a dedupe key: a
    concurrent duplicate loses on the unique constraint (409) and its row goes with
    the rollback. Composition errors only warn; the bind still commits.
    """
    try:
        if is_new or prev_reason == REASON_USER_REMOVED:
            kind = activity_log.MT5_BIND
            data = bind_event_data(row, revived=not is_new)
        elif prev_reason in (REASON_PASSWORD_CHANGED, REASON_ACCOUNT_NOT_FOUND):
            kind = activity_log.MT5_REVERIFY
            data = {"ch": "gateway"}
        else:
            return
        activity_log.log_event(
            db, kind, user_id=user_id, mt5_login=row.login, actor_id=user_id,
            ref_id=row.id, data=data,
        )
    except Exception:
        logger.warning("Gateway 绑定操作日志组装失败，已跳过 / verify activity skipped: login=%s",
                       getattr(row, "login", None), exc_info=True)


# ---------- 验证失败锁定 / verify lockout ----------
# 三道计数，各用 core/rate_limit 里自己的策略（都是 15 分钟窗口）：
#   · (用户, 账号)      mt5_verify        5 次——盯着一个账号猜；
#   · 按用户            mt5_verify_user   20 次——一个平台用户轮着试很多账号；
#   · 按 MT5 账号全局   mt5_verify_login  50 次——多个平台账号合伙猜同一个 MT5 账号。
# Three counters, each with its own core/rate_limit policy (15-minute windows): the
# (user, login) pair at 5, per user at 20, and per MT5 login across all users at 50.


def _verify_pair_key(user_id: str, login: int | str) -> str:
    return f"u:{user_id}:{login}"


def _verify_locked(user_id: str, login: int | str) -> bool:
    return (is_mt5_verify_locked(_verify_pair_key(user_id, login))
            or is_mt5_verify_user_locked(user_id)
            or is_mt5_verify_login_locked(login))


def _record_verify_failure(user_id: str, login: int | str) -> None:
    record_failed_mt5_verify(_verify_pair_key(user_id, login))
    record_failed_mt5_verify_user(user_id)
    record_failed_mt5_verify_login(login)


def _refund_verify_failure(user_id: str, login: int | str) -> None:
    """退回预先记的那一次（见 gateway_verify）。/ Give back the up-front charge."""
    refund_mt5_verify(_verify_pair_key(user_id, login), user_id, login)


# ---------- 端点 ----------


@router.post("/verify", response_model=GatewayVerifyResponse)
@limiter.limit(settings.RATE_LIMIT_GATEWAY_VERIFY)
def gateway_verify(
    request: Request,
    req: GatewayVerifyRequest,
    # 绑定 MT5 要求邮箱已验证（软拦截，见 User.email_verified_at）。
    # Binding MT5 requires a verified email (soft gate, see User.email_verified_at).
    user: User = Depends(require_verified_email),
    db: Session = Depends(get_db),
):
    """验证 MT5 账号密码，成功后自动绑定到当前用户。
    与 bridge 绑定不同：这里直接调用 gateway HTTP 验证，不需要用户安装桥接程序。

    Verify MT5 credentials via the gateway. On success the account is
    automatically bound to the current user (unlike bridge, no local app needed).
    """
    # 0) 按 MT5 账号维度的失败锁定。端点自身的 IP 限流挡不住轮换出口 IP 对同一个
    #    账号的持续试探，而这个端点每次调用都是一次真实的券商侧密码校验——两个
    #    维度都堵住，才不至于让平台变成对券商撞库的代理。
    #    Per-login lockout. The endpoint's IP limit does nothing against rotating
    #    egress IPs hammering one account, and every call here is a real
    #    credential check at the broker; both dimensions must be closed so the
    #    platform can't serve as a brute-force proxy against it.
    #
    #    计数键是 (用户, 账号) 外加按用户的总数（2026-10-10 审计）。以前只按 MT5 账号计，
    #    任何登录用户对别人的账号故意输错 5 次，就能把真正的主人锁在门外 15 分钟、循环
    #    着做就是永久的。现在别人的失败只锁他自己；按用户的总数另外挡住「一个用户轮着
    #    试很多账号」。代价：攻击者注册多个平台账号能多拿几轮尝试——每个都要验证邮箱。
    #    Keyed on (user, login) plus a per-user total (2026-10-10 audit). The old
    #    per-login key let anyone lock the real owner out by failing 5 times against
    #    their login. A stranger's failures now lock only the stranger; the per-user
    #    total stops one user sweeping many logins. Trade-off: several platform
    #    accounts buy several rounds, each behind email verification.
    #    这几轮再由按 MT5 账号的全局总数（跨所有用户，50 次 / 15 分钟）封顶，见 _verify_locked。
    #    Those rounds are capped by a global per-login total (all users, 50 / 15 min).
    if _verify_locked(user.id, req.login):
        logger.warning("Gateway 验证已锁定: user=%s login=%s", user.id, req.login)
        raise HTTPException(
            status_code=429,
            detail=(
                "该 MT5 账号验证失败次数过多，请稍后再试 / "
                "Too many failed verification attempts for this MT5 account, try again later"
            ),
        )

    # 1) 调 gateway 验证。先把这次记成一次失败、结果不是「密码错」再退回：以前验完才记，同时发一批
    #    请求全都在计数之前通过，能多猜很多次（审计 2026-12-25）。
    #    Charged as a failure up front and refunded unless it really was one. It used to be charged
    #    after the broker answered, so a burst of parallel guesses all passed the check first.
    _record_verify_failure(user.id, req.login)
    try:
        rsp = run_on_main_loop(gw_verify(req.login, req.password), timeout=65.0)
    except BaseException:
        _refund_verify_failure(user.id, req.login)
        raise

    if not rsp.ok:
        logger.warning(
            "Gateway 验证被拒: user=%s login=%s status=%s error=%s message=%s",
            user.id, req.login, rsp.status, rsp.error, rsp.message[:200],
        )
        # 账号不存在/读不出来，与密码错返回完全相同的结果（见 _verify_failure 的
        # 说明）：对外只有「账号或密码不正确」这一个答案，问不出该账号在券商侧
        # 是否存在。同样计入失败锁定——枚举正是靠反复问这个问题。
        # An unreadable/nonexistent account answers exactly as a wrong password
        # does (see _verify_failure): the only observable outcome is "login or
        # password incorrect", which reveals nothing about whether the account
        # exists at the broker. It counts toward the lockout too — enumeration is
        # precisely the act of asking this repeatedly.
        #
        # 「组未开放」同样并进来（旧网关回 403 group_not_allowed，新网关回 404）：它只在
        # 密码正确时出现，单独回一个 403 就是在告诉调用者「密码对了」。计入失败锁定。
        # "Group not enabled" folds in too (403 group_not_allowed from older gateways,
        # 404 from newer ones): it only followed a correct password, so a distinct 403
        # confirmed the guess. Counts toward the lockout.
        if rsp.status == 404 or rsp.error == "group_not_allowed":
            # 字段要和下面「密码错」那一支逐个相同，少一个空串都能分辨账号存不存在（L4）。
            # Field for field the same as the wrong-password reply below.
            return GatewayVerifyResponse(ok=True, valid=False, retcode="", login=req.login)
        _refund_verify_failure(user.id, req.login)
        raise _verify_failure(rsp)

    login_str = str(req.login)
    existing_q = db.query(MT5Account).filter(
        MT5Account.user_id == user.id,
        MT5Account.login == login_str,
        MT5Account.source == "gateway",
    )
    if rsp.valid:
        # 验证通过、要写这一行时才 FOR UPDATE（网关那一跳已经结束，锁只持有到下面的提交，
        # 中间没有网络调用）：同一账号两个并发的重新验证不会都读到「改密失效 / 已删」、各记
        # 一条 mt5.reverify / mt5.bind——后到的等先到的提交，拿到的已是恢复好的行，什么都
        # 不记。populate_existing 保证读到的是锁住之后的那一版。同一条语句，不加往返。
        # FOR UPDATE only when the verify passed and this row will be written (the
        # gateway hop is over; held until the commit below, no network call in
        # between): two concurrent re-verifies of one account can't both read
        # "revoked / removed" and each log an event — the second waits and sees the
        # restored row, logging nothing. populate_existing makes sure it is the
        # post-lock version. Same statement, no extra round trip.
        existing_q = existing_q.with_for_update().populate_existing()
    existing = existing_q.first()

    # 2) 检查账户数上限。**只在真要新增一行时才查**：这个账号已经绑过的话，
    #    这次调用不会让账号数增加，拿上限挡它没有任何道理。
    #
    #    以前是不分情况一律查的，于是 FREE（上限 1）用户重新验证自己那唯一一个
    #    账号会得到「已达到账户数上限」。原本只是个别扭的边角，现在是硬伤：
    #    重新验证是绑定被撤销后**唯一**的恢复路径，挡住它等于让 FREE 用户一旦
    #    被撤销就再也连不上，除非先解绑——而解绑会把历史战绩的归属一起弄丢。
    #
    #    Only enforced when a new row would actually be created: re-verifying an
    #    already-bound account doesn't increase the count. This used to be checked
    #    unconditionally, so a FREE user (limit 1) re-verifying their only account
    #    was told they'd hit the limit. That was merely odd before; it is now a
    #    real defect, because re-verification is the only recovery path from a
    #    revoked binding — blocking it would strand FREE users unless they unbind
    #    first, which orphans their trading history.
    account_limit = max_mt5_accounts(user.plan)
    # 软删过的行按"新绑定"算：受账户数上限约束，放行则复活。
    # A soft-removed row re-verifying counts as a new binding for the plan limit.
    #
    # FREE 的额外直连模拟名额（plans.plan_slot_rows）：把这次要新增 / 复活的账户当成候选
    # 一起算——它的类型就是下面第 3 步要写进去的那个 classify_group 结果。
    # FREE's extra direct-connect demo slot: the candidate row is counted with the
    # same classify_group verdict step 3 will store.
    if (existing is None or is_removed(existing)) and rsp.valid and account_limit is not None:
        lock_user(db, user.id, "mt5_accounts")   # 同时绑两个号会各自数到旧数量 / serialise the count
        live_rows = (
            db.query(MT5Account)
            .filter(MT5Account.user_id == user.id, not_removed())
            .all()
        )
        candidate = SimpleNamespace(
            source="gateway",
            trade_mode=classify_group(rsp.group, get_account_type_settings(db)),
        )
        if len(plan_slot_rows(user.plan, live_rows + [candidate])) > account_limit:
            raise HTTPException(
                status_code=403,
                detail=f"已达到账户数上限（{account_limit}），请升级或删除旧账号",
            )

    # 3) 验证通过则创建/更新 MT5Account
    if rsp.valid:
        # 只清 (用户, 账号) 这一对；按用户的总数不清——否则绑一个自己的模拟户就能把
        # 「轮着试别人账号」的计数归零。按账号的全局计数也不清：攻击者里有一个猜中了，
        # 不该顺手把同伙们攒下的计数抹掉。/ Only the pair is cleared; the per-user total is
        # not, or binding one's own demo account would reset a sweep of other logins. The
        # global per-login count isn't either: one success shouldn't wipe a group's tally.
        _refund_verify_failure(user.id, req.login)
        clear_failed_mt5_verify(_verify_pair_key(user.id, req.login))
        # 操作日志要分清新建 / 复活 / 重新验证，见 _log_verify_event。
        # The activity log tells new / revived / re-verified apart; see _log_verify_event.
        is_new = existing is None
        if existing is None:
            existing = MT5Account(
                user_id=user.id,
                login=login_str,
                server="",  # gateway 不区分 server
                source="gateway",
            )
            db.add(existing)

        existing.account_name = rsp.name
        existing.leverage = rsp.leverage
        existing.balance = rsp.balance
        existing.equity = rsp.equity
        # 组名与由它判出的账户类型。gateway 是唯一拿得到券商侧组名的通道，
        # 也是唯一"用户碰不到"的实盘依据（见 services/account_type.py）。
        # 每次刷新都重写，规则改了下一轮自动纠正。
        existing.mt5_group = rsp.group or None
        existing.trade_mode = classify_group(rsp.group, get_account_type_settings(db))
        existing.trade_mode_source = SOURCE_GROUP if existing.trade_mode is not None else None

        # 记下券商侧的「上次改密码时间」。这是本次授权的凭据：轮询每 15 秒拿
        # 当前值来比，对不上就说明用户刚才输的那个密码已经不是账号现在的密码，
        # 这次绑定的授权随之作废（判据见 services/gateway_binding.enforce）。
        #
        # 0 表示券商没给这个信号，落 None —— 校验逻辑会跳过该账号，而不是把 0
        # 当成一个真实时间去比对（那会让每个账号一绑上就立刻被撤销）。
        #
        # Record the broker's last-password-change time as this authorisation's
        # credential. 0 means the broker gave no signal and is stored as None so
        # the checker skips the account instead of comparing against zero.
        existing.pass_change_at = rsp.last_pass_change or None
        # 重新验证即重新授权：把撤销标记清掉，账号立刻恢复。这也是被撤销的用户
        # 唯一的恢复路径 —— 走的是和首次绑定完全相同的这段代码。
        # Re-verifying re-authorises: clear the revocation so the account comes
        # back. This is the only recovery path, and it is the same code as a
        # first-time bind.
        was_revoked = existing.revoked_at is not None
        prev_reason = existing.revoked_reason
        reopen(existing)

        try:
            # 新建行的 id 要到 flush 才有，日志的 ref_id 要用它。这次 flush 就是 commit 本来
            # 要发的那条 INSERT，只是提前；撞唯一约束的 IntegrityError 也随之提前到这里，
            # 所以放在同一个 try 里，照旧走 409。
            # A new row only gets its id at flush, and the log's ref_id needs it. The
            # flush is the INSERT the commit would send anyway, just earlier — and so is
            # the unique-constraint IntegrityError, hence the same try and the same 409.
            if is_new:
                db.flush()
                # 桥接时期的挂单回执是用户自报的，票号能填成任何手动单的仓位号；改走直连后不能再
                # 凭它把那些仓位认成平台单（审计 2026-12-25，#85）。
                # Pending-order tickets from the bridge era were self-reported and could name any
                # manual position; once on the gateway they no longer prove a platform trade.
                db.query(Order).filter(
                    Order.user_id == user.id, Order.mt5_login == login_str,
                    Order.mt5_position.isnot(None),
                ).update({"mt5_position": None}, synchronize_session=False)
            _log_verify_event(db, user.id, existing, is_new=is_new, prev_reason=prev_reason)
            # 开户 / 转化识别（客服台 §6）：直连行都是合作券商，实盘即记，幂等。放在同一个 try
            # 里：它开头那次 flush 撞唯一约束同样走 409。
            # Conversion tracking (support desk §6); idempotent. Inside the same try: its
            # leading flush can raise the same unique-constraint error -> 409.
            from app.services import conversions

            conversions.record_mt5_bind(db, user.id, existing)
            db.commit()
        except IntegrityError:
            db.rollback()
            raise HTTPException(status_code=409, detail="该账号已绑定")
        # 轮询循环的账号映射缓存立即失效：新绑定/刚恢复的账号马上开始轮询。
        # Drop the polling loop's cached account mapping so this account is polled now.
        invalidate_gateway_accounts()

        logger.info(
            "Gateway 绑定成功: user=%s login=%s group=%s trade_mode=%s%s",
            user.id, login_str, rsp.group, existing.trade_mode,
            "（已从撤销状态恢复）" if was_revoked else "",
        )
        if not rsp.last_pass_change:
            # 券商没填 LastPassChange，或网关是加这个字段之前的版本。这台服务器
            # 上「改密码即撤销绑定」这道闸不生效，绑定会一直有效到用户手动解绑。
            # 记一条可检索的日志：这是安全能力的静默缺失，不该只在代码注释里存在。
            # The broker doesn't fill LastPassChange (or the gateway predates the
            # field): password-change revocation is inert for this account and the
            # binding stays valid until manually removed. Logged because it is a
            # silently missing security control.
            logger.warning(
                "Gateway 绑定缺少改密时间信号: login=%s —— 该账号改密码后不会自动撤销绑定，"
                "请确认网关版本，并用 selftest 确认券商是否提供 LastPassChange",
                login_str,
            )
        if existing.trade_mode is None and rsp.group:
            # 组名判不出类型：该账号会被排除在所有实盘统计之外。留一条可检索的
            # 日志，运维照它把前缀补进 account_type 设置即可。
            # Unclassifiable group: the account is excluded from every real-account
            # statistic. Logged so ops can add the prefix to the account_type setting.
            logger.warning(
                "账户类型判不出：login=%s group=%s —— 该账号暂不计入实盘统计，"
                "请把该组前缀补进平台设置 account_type",
                login_str, rsp.group,
            )
    else:
        logger.info("Gateway 验证失败: user=%s login=%s retcode=%s", user.id, req.login, rsp.retcode)

    # retcode 只记日志、不回给客户端：MT5 的返回码能区分「密码错」与「账号被禁用 / 只读」
    # 等，回给调用者就是一个账号状态探针。字段保留（恒为空串），旧前端不至于读到 undefined。
    # The MT5 retcode is logged, never returned: it tells "wrong password" apart from
    # disabled / read-only states, i.e. an account-state probe. The field stays, always "".
    return GatewayVerifyResponse(
        ok=True,
        valid=rsp.valid,
        retcode="",
        login=rsp.login,
        name=rsp.name,
        group=rsp.group,
        leverage=rsp.leverage,
        balance=rsp.balance,
        equity=rsp.equity,
    )


@router.delete("/account/{login}")
def unbind_gateway_account(
    login: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """解绑一个 Gateway 账号。**软删**（见 gateway_binding.REASON_USER_REMOVED）：
    行留着，订单与平仓明细的归属不丢；轮询、下单、榜单、列表全部不再看到它；
    重新验证即复活。Soft delete: the row stays so history keeps its owner; the
    account leaves polling, orders, boards and lists; re-verifying revives it."""
    # FOR UPDATE：双击「解绑」会同时到两个请求。不锁的话两边都读到「还没删」、各记一条
    # mt5.unbind；锁住之后后到的那个等先到的提交，Postgres 按提交后的行重判 not_removed()，
    # 拿到 None 走下面的 404。同一条语句，不加往返；锁只持有到 mark_removed 的提交。
    # FOR UPDATE: a double-click sends two requests at once; unlocked, both read "not
    # removed yet" and each logs an mt5.unbind. Locked, the second waits for the
    # first's commit, Postgres re-checks not_removed() against the committed row and
    # returns None → the 404 below. Same statement, no extra round trip; held only
    # until mark_removed commits.
    row = (
        db.query(MT5Account)
        .filter(
            MT5Account.user_id == user.id,
            MT5Account.login == login,
            MT5Account.source == "gateway",
            not_removed(),
        )
        .with_for_update()
        .first()
    )
    if row is None:
        raise HTTPException(status_code=404, detail="Gateway 账号不存在")

    # 操作日志 mt5.unbind，随 mark_removed 的提交一起落库 / rides mark_removed's commit
    log_unbind(db, row, user.id)
    mark_removed(db, row)
    from app.services.trade_performance import invalidate_trade_caches
    invalidate_trade_caches(user.id, [login])  # 绑定集合变了 / the bound set changed

    logger.info("Gateway 解绑: user=%s login=%s", user.id, login)
    return {"ok": True}


# ---------- 持仓轮询 ----------
# Bridge 账号的持仓由桥接每 1.5 秒 POST /bridge/positions 上报，前端的持仓列表、
# 图表标记、自动仓管都挂在那条链路上。Gateway 账号没有桥接，所以这里由后端主动
# 轮询 gateway 补上同一条链路，推送的消息格式与 /bridge/positions 完全一致。
#
# 同一个循环还顺带补了另外两条 Bridge 独有的链路（都是"Bridge 主动上报、
# Gateway 没有对应实现"造成的功能缺口）：
#   1. 账号资金刷新——Bridge 走 POST /bridge/poll 每轮 upsert balance/equity，
#      Gateway 此前只在绑定时和手动 refresh 时写一次，账号卡片上的余额/净值
#      永远是绑定那一刻的旧值。
#   2. 平仓明细落库——Bridge 自己扫 MT5 历史后 POST /bridge/trade-history，
#      Gateway 此前完全没有写入口，导致「已平仓交易明细」和交易表现永远为空。
#
# Bridge accounts report positions via POST /bridge/positions every 1.5s, which
# is what feeds the UI position list, chart markers and auto-manage. Gateway
# accounts have no bridge, so the backend polls the gateway itself and emits the
# exact same payload to keep those features working. The same loop also fills in
# two other bridge-only pipelines: account balance/equity refresh and
# closed-trade recording.
GATEWAY_POSITIONS_INTERVAL = 2.0

# 开/平仓事件的拉取间隔。
#
# 这一拍只做一件事：GET /position-events，把 gateway 订阅积压的开平仓事件取走。
# 它不碰 MT5 —— gateway 那端只是从内存队列里取，所以这个调用的成本与用户数、
# 账号数都无关，是个常数。正因为便宜，才敢用远小于持仓轮询的间隔。
#
# 取 0.25 秒：开平仓的端到端延迟 = 这个间隔 + 一次持仓读取，体感上是「按下就
# 出现」。再压到 0.1 秒收益已经看不出来，只是白白多三倍请求。
#
# 券商不推 UPDATE（探针实测），所以浮盈变化拿不到事件，仍由上面那个 2 秒轮询
# 负责。这里快的是「仓位出现/消失」，不是「浮盈跳动」。
GATEWAY_EVENT_POLL_INTERVAL = 0.25

# 事件流长轮询（2026-11-11 架构优化阶段 3）：网关支持 GET /events 时改用它——有事件
# 立刻返回、没有就挂着等，开平仓从「最多晚 0.25 秒」变成「到达即处理」，空闲时也
# 不再每秒 4 个请求。等待上限必须小于消费权续期周期（10 秒）。网关不支持或某一拍
# 读失败，这一拍自动退回旧的两个 drain 接口。
# Long-poll the gateway's /events when available: events are handled on arrival and
# idle traffic drops from 4 requests/s. The wait stays below the 10s lease renewal.
# Unsupported or failed polls fall back to the old drain endpoints for that beat.
GATEWAY_EVENT_STREAM_ENABLED = True
GATEWAY_EVENT_STREAM_WAIT_MS = 5000

# gateway 轮询循环里 (user_id, login) 映射的缓存时长（见 gateway_positions_loop 的
# accounts_cache）。绑定/解绑/撤销会主动失效，这个 TTL 只兜其它不经那几处的改动
# （例如管理端直接改库）。/ TTL of the loop's cached (user_id, login) mapping;
# bind/unbind/revoke invalidate it actively, the TTL only bounds other writers.
# 5 → 60 秒（2026-10-18，Egress）：5 秒时每天回源约 2 万次、每次读全部网关账号；
# 那几处写入照旧主动失效（约 1 秒生效），TTL 只影响绕过它们的改动。
# 5 → 60s (2026-10-18, egress): ~20k full reloads a day at 5s. The writers above still
# invalidate actively (~1s); the TTL only bounds edits that bypass them.
GATEWAY_ACCOUNTS_CACHE_SECONDS = 60.0

# ---- 事件队列的单一消费者 / single consumer for the event queues ----
#
# GET /position-events 与 GET /deal-events 是**破坏性读取**：gateway 那端一次调用
# 就把内存队列清空，同一个事件绝不会返回第二次。所以整个后端集群同一时刻只能有
# 一个消费者——两个 worker 同时拉，事件就被随机瓜分：A 拿到某账号的开仓事件、B 拿
# 到它的平仓事件，于是 A 的在线用户收不到平仓推送、B 的收不到开仓推送，而且这种
# 丢失是静默的（队列里本来就没有了，谁也不会报错）。
#
# 现状下这条循环已经由 `services/background.py` 的 `lock:background-loops` 选主，
# 正常情况下只有 leader worker 在跑。但那把锁是**全部后台循环共用**的一把粗粒度锁，
# 而且换主时有一段重叠窗口：leader 卡住 → 锁过期 → B 抢到并启动循环，A 要到自己
# 下一轮 `poll()`（最多 15 秒后）才知道自己已经不是 leader 并停掉循环。这 15 秒里
# 两个进程都在拉队列。破坏性读取经不起"最多 15 秒的双消费者"，所以这里再加一把
# **只管这两个队列**的细锁，把单一消费者写成这段代码自己的不变式，而不是依赖另一
# 个模块的调度时序。
#
# 拿不到锁时：什么都不做，睡一个续期周期再试（不是崩、也不是忙等 0.25 秒空转）。
# 事件会积在 gateway 队列里由持有者取走；真持有者死了，锁最多 TTL 秒后过期，
# 本 worker 接手——这与 background.py 的接管语义一致。
#
# The two event endpoints are *destructive* reads: one call drains the gateway's
# in-memory queue and no event is ever returned twice, so the whole backend must
# have exactly one consumer. Two workers draining concurrently split the stream
# at random — one gets an account's open event, the other its close — and the
# loss is silent. `background.py`'s `lock:background-loops` already elects a
# leader for this loop, but it is one coarse lock shared by every background
# loop and leaves an overlap window on handover: the old leader keeps running
# until its next `poll()`, up to POLL_SECONDS later. A destructive read cannot
# tolerate "two consumers for up to 15 seconds", so this second, narrow lock
# makes single-consumer an invariant of this code rather than a consequence of
# another module's timing. Without the lock the pump idles for one renew period
# (no crash, no busy-wait) and the holder drains the queue.
GATEWAY_EVENTS_LOCK = "gateway-events"
# TTL 要明显大于续期周期，才经得起一次 GC 停顿或一次慢的 Manager API 往返；
# 又要小到持有者进程猝死时接管不至于太久（事件泵停摆期间慢拍仍在工作，只是
# 开平仓退回 2 秒轮询的延迟）。/ TTL comfortably above the renew period but
# small enough that a dead holder is replaced quickly; the slow tick covers the gap.
GATEWAY_EVENTS_LOCK_TTL = 30
# 续期/重试周期。事件泵本身 0.25 秒一拍，不能每拍都去 Redis 抢一次锁（那是
# 每秒 4 次同步 Redis 往返，还得各走一次线程池）；每 10 秒确认一次领导权，
# 期间用缓存的结论。/ The pump ticks every 250ms; re-electing every tick would
# be four Redis round-trips a second, so leadership is re-checked every 10s.
GATEWAY_EVENTS_LOCK_RENEW = 10.0


class EventQueueLease:
    """两个事件队列的消费权。持有期间本 worker 才可以去 drain_*，其余 worker 空转。

    用法：事件泵每一拍先 `await lease.acquire()`，False 就睡一个续期周期跳过本拍；
    循环退出时 `await lease.release()`，让接手的 worker 不必等满 TTL。

    没配 REDIS_URL 时直接放行：那种部署本来就必须是单 worker（main.py 启动时会说
    这件事），不存在第二个消费者，多一次锁往返纯属开销，行为与加锁前完全一致。

    A lease over the two destructive event queues: only its holder may drain
    them, the others idle. The pump calls `acquire()` each tick and skips the
    tick for one renew period when it returns False; `release()` on shutdown
    lets the next worker take over without waiting out the TTL. Without
    REDIS_URL the deployment is single-worker by definition, so the lease is a
    no-op and behaviour is exactly as before.
    """

    def __init__(
        self,
        ttl: int = GATEWAY_EVENTS_LOCK_TTL,
        renew: float = GATEWAY_EVENTS_LOCK_RENEW,
        owner: str | None = None,
    ) -> None:
        self._ttl = ttl
        self._renew = renew
        self._owner = owner or shared_state.WORKER_ID
        self.held = False
        self._checked_at: float | None = None

    async def acquire(self, now: float | None = None) -> bool:
        if not shared_state.enabled():
            self.held = True
            return True
        now = time.monotonic() if now is None else now
        # 距上次确认不到一个续期周期就沿用结论：事件泵 0.25 秒一拍，每拍都抢锁
        # 等于每秒 4 次 Redis 往返。锁的 TTL 是续期周期的三倍，缓存期内不会过期。
        # Reuse the last verdict within a renew period; the TTL is three times
        # that, so the lock cannot expire while the verdict is cached.
        if self._checked_at is not None and (now - self._checked_at) < self._renew:
            return self.held
        self._checked_at = now
        try:
            # try_lock 是同步 Redis 调用（socket_timeout=2s），不能在事件循环上直接跑。
            # 走 anyio 的 256 线程池（run_blocking），不走 asyncio.to_thread 那个只有
            # min(32, CPU+4) 条线程的默认 executor。
            # try_lock is a blocking Redis call and must not run on the loop; it goes
            # to anyio's 256-thread pool rather than the small default executor.
            from app.services.connection_manager import run_blocking
            held = await run_blocking(
                shared_state.try_lock, GATEWAY_EVENTS_LOCK, self._ttl, self._owner
            )
        except Exception as e:  # noqa: BLE001
            # Redis 抖动时沿用上一轮的结论，等下一轮再定——与 background.py 的
            # 领导锁同一策略：正在跑的先别停，没在跑的也别贸然开始。绝不因此抛异常，
            # 否则一次网络抖动就把事件泵整条打掉。
            # Keep the previous verdict through a Redis wobble and decide next
            # round, exactly as background.py does. Never raise: one hiccup must
            # not take the pump down.
            logger.warning(
                "gateway 事件队列租约不可用，本轮沿用上次结论(held=%s) / "
                "event-queue lease unavailable, keeping last verdict: %s",
                self.held, e,
            )
            return self.held
        if held != self.held:
            if held:
                logger.info("本 worker 接管 gateway 事件队列 / this worker now drains the gateway event queues (%s)", self._owner)
            else:
                logger.warning("gateway 事件队列消费权丢失，本 worker 停止拉取 / event-queue lease lost (%s)", self._owner)
        self.held = held
        return held

    async def release(self) -> None:
        """交还消费权（关服/循环退出时）。失败只记日志：锁最迟 TTL 秒后自己过期。

        **就地同步释放，不走线程池（run_blocking / asyncio.to_thread）。** 2026-09-25 生产切到 Redis 后第一次
        重启，接手的 worker 整整等满了 TTL（30 秒）才拿到消费权——释放根本没发生。
        原因不在这里的比对逻辑，而在进程怎么死：uvicorn 在 lifespan 关闭一返回就把
        捕获的 SIGTERM 以默认处理器重新 raise，进程立即终止，asyncio.run 收尾时「取消
        剩余任务、跑完它们的 finally」那一步根本轮不到。这时还卡在线程池那一跳里的
        释放就随进程一起没了（线程池还可能被卡住的网关调用占满，排队本身就要等）。
        所以释放必须在拿到取消的那一拍里同步做完：一次 EVAL，socket_timeout 2 秒封顶，
        每条循环的生命周期里只发生一次。调用方（_positions_loop 的 finally、
        BackgroundLoops.aclose、main.py 的 lifespan）负责等到这一拍真的跑到。

        只要这一轮生命周期里**试过**抢锁就去释放，而不是只看 `held`：首次 acquire 的
        try_lock 在线程里已经 SET 成功、await 却被取消打断时，`held` 还是 False，锁却
        已经在 Redis 里了。Lua 比对删除只删自己的，没持有时调用是无害的空操作。

        Release inline, not via the thread pool (run_blocking / asyncio.to_thread). On the first production restart
        on Redis (2026-09-25) the successor waited out the full TTL: uvicorn
        re-raises the captured SIGTERM with the default handler as soon as lifespan
        shutdown returns, killing the process before asyncio.run would cancel and
        finish the remaining tasks, so a release still waiting on the (possibly
        saturated) thread pool simply never ran. One bounded EVAL, once per loop
        lifetime. Release whenever an acquire was attempted, not only when `held`:
        a first try_lock can succeed in its thread while its await is cancelled.
        The compare-and-delete makes a release without the lock a harmless no-op.
        """
        attempted = self.held or self._checked_at is not None
        self.held = False
        self._checked_at = None
        if not attempted or not shared_state.enabled():
            return
        try:
            shared_state.release_lock(GATEWAY_EVENTS_LOCK, self._owner)
        except Exception as e:  # noqa: BLE001
            # 必须留痕：DEBUG 级别在生产上等于没有，换主慢了 30 秒都查不到原因。
            # Must leave a trace: at DEBUG a 30-second handover left nothing to go on.
            logger.warning("释放 gateway 事件队列租约失败 / releasing event-queue lease failed: %s", e)


# 账号资金刷新间隔。资金变化不像持仓那样需要秒级跟随，而每次刷新都是一次
# Manager API 往返，按每个账号独立计时，避免 2 秒一轮把 gateway 打满。
# Account funds don't need sub-second freshness and each refresh is a Manager
# API round-trip, so throttle per account instead of hitting it every 2s.
GATEWAY_ACCOUNT_REFRESH_INTERVAL = 15.0

# 离线账号的资金兜底刷新间隔。慢拍只刷在线 / 自动仓管用户的资金，离线用户的余额会一直
# 停在旧值，而他的平仓行照样由成交事件入库——榜单对账拿新平仓对旧余额，就把盈亏记成
# 入金 / 出金（2026-10-06 限额比赛掉榜）。平仓入库时虽然也会顺手刷新，但那之前已经错拍
# 的账号、以及刷新失败的，要靠这条兜底追平。5 分钟一次：对账本身就是 5 分钟一趟。
# Fallback funds refresh for offline accounts. The slow tick only refreshes watched users,
# so an offline user's balance went stale while their close rows kept landing, and the
# board reconcile booked the P/L as cash flow. Closes now refresh funds too; this sweep
# catches anything already out of step or whose refresh failed. Matches the 5-min reconcile.
GATEWAY_OFFLINE_FUNDS_INTERVAL = 300.0

# 批量预取总开关。为 True 且网关 /health 声明 batchSupported 时，慢拍开头把本拍要读的
# 持仓 / 资金 / 常规窗口成交各用一次批量调用取回，放进临时缓存；随后每个用户的处理逻辑
# 一字不改，只是「读」先看缓存、缓存没有（批量不可用、失败、该账号没命中）就照旧逐人读。
# 旧网关不声明 batchSupported，这条路径就从不启动。设为 False 即整体关闭、行为回到批量出现之前。
# Master switch for batch prefetch. With it on and the gateway advertising batchSupported,
# the slow tick starts by fetching this tick's positions / funds / regular-window deals with
# one batch call each into a scratch cache; each user's handling is unchanged, its reads just
# look at the cache first and fall back to the per-login call on any miss. Old gateways never
# advertise batchSupported, so the path never starts. False restores the pre-batch behaviour.
GATEWAY_BATCH_ENABLED = True
# 预取结果的有效期（秒）。慢拍 2 秒一拍，预取结果只该在同一拍里被用掉。
# How long a prefetched value may be used; it belongs to the tick that fetched it.
GATEWAY_PREFETCH_MAX_AGE = 4.0

# 挂单快照的刷新间隔（按用户计时）。
#
# 比持仓那 2 秒慢得多，因为挂单本来就不会自己动：它只在用户下单 / 撤单 / 触发成交
# 时才变，而前两种情况本平台自己就是发起方——下完立刻主动推一帧（见
# routers/orders 里的 refresh），根本不用等这条轮询。剩下"被触发"这一种，下一拍
# 5 秒内也就跟上了，而那一刻持仓表会先一步出现新仓位。
# 每一次读都是一次跨公网到网关的往返，egress 在这个项目上是长期约束。
#
# Pending-orders refresh interval, throttled per user. Much slower than the 2s
# positions tick because pending orders only change when the user places or cancels
# one — both of which this platform initiates and pushes immediately — or when one
# triggers, which the positions table surfaces first anyway. Each read is a round
# trip across the public internet to the gateway, and egress is a standing concern.
GATEWAY_PENDING_INTERVAL = 5.0

# 持仓连续读不到多久，就告诉页面「暂时读不到」（POSITIONS_STATUS unavailable）。
# 读不到时后端不推 POSITIONS（推残缺快照会让前端丢行），页面原先只能等 3 秒后当作「没有持仓」
# ——2026-12-04 网关查询通道断线 44 分钟，600005 打开 App 看到「暂无持仓」以为单子没了。
# 偶发的 read_busy 一两拍就恢复，所以留几秒余量，不让横幅一闪一闪。
# How long position reads must keep failing before the page is told "unavailable".
# Without it the page assumed "no positions" 3s after connecting (2026-12-04: 44 minutes of
# query-channel outage, a user saw an empty table and thought his trades were gone). A few
# seconds of slack so an occasional read_busy doesn't flash the banner.
GATEWAY_POSITIONS_UNAVAILABLE_AFTER = 6.0
# 持续读不到期间多久重推一次状态（新打开的页面最多等这么久就知道）。
# While reads keep failing, re-send the status this often so freshly opened pages learn it.
GATEWAY_POSITIONS_STATUS_REPEAT = 5.0

# 一轮里同时处理的用户数上限。
#
# 每轮要为每个在线用户各做几次 Manager API 往返。串行时一轮耗时随用户数线性
# 增长，用户一多就会超过轮询间隔，持仓延迟跟着一起涨。
#
# 但也不能无上限并发：gateway 那端是单条 Manager API 连接，几十个请求一起压过去
# 只会让它排队甚至超时，比串行更糟。取 8 是个折中 —— 足以让一轮的耗时不随用户数
# 明显增长，又不会把 gateway 打满。
#
# Max users processed concurrently per tick. Serial processing made a tick scale
# linearly with user count, eventually exceeding the poll interval. Unbounded
# concurrency is worse though: the gateway side is a single Manager API
# connection, so flooding it just causes queueing and timeouts. 8 is the
# compromise.
#
# （2026-09-24）网关现在有独立的查询连接（gateway.ini 的 read_channels），查询不再
# 与下单抢同一条连接；但查询连接也就两三条，这里放得再宽也只是在网关那边排队，
# 所以上限不变。真正让一轮变慢的是下面两件事，已分别处理：单个用户卡住会拖住整轮
# （见 GATEWAY_TICK_WAIT），自动仓管的下单占着名额等 dealer（改为在名额之外执行）。
# (2026-09-24) The gateway now carries queries on separate connections, but only
# two or three of them, so a wider cap would just queue there. What actually slowed
# ticks — one stuck user holding the round, and auto-management trades waiting on
# the dealer inside a slot — is handled separately (GATEWAY_TICK_WAIT, and running
# auto-management outside the slot).
GATEWAY_MAX_CONCURRENT_USERS = 8

# 慢拍每一轮最多等多久就进入下一轮。
#
# 以前一轮要等**所有**用户都处理完才睡下一个 2 秒：只要有一个用户的某次读取卡住
# （网关慢、查询连接半开，旧版一卡 60 秒），全体网关用户的持仓、浮盈、余额一起冻住，
# 用户看到的就是「连接不稳定」。现在每个用户各自一个任务：正常情况下仍等这一轮全部
# 做完（节奏与以前一样），但最多等这么久；还没做完的用户在后台继续，下一轮跳过它，
# 其他人照常刷新。
# How long a slow tick waits before moving on. A tick used to wait for every user,
# so one stuck read froze positions, P/L and balances for all gateway users. Each
# user is now its own task: normally the tick still waits for all of them (same
# cadence as before), but at most this long; a user still in flight carries on in
# the background and is skipped next tick while everyone else refreshes.
GATEWAY_TICK_WAIT = 5.0
# 关服/换主时等事件泵交还消费权的上限。释放是一次同步 EVAL（socket_timeout 2 秒），
# 这里留足余量但不让一次卡死拖住关停。/ Upper bound on waiting for the pump to
# hand its lease back on shutdown; the release is one EVAL capped at 2s.
GATEWAY_PUMP_STOP_WAIT = 3.0

# 已确认空仓的账号多久复查一次持仓。
#
# 空仓账号平时靠 ADD 事件唤醒、慢拍跳过它们。但事件会丢：网关的事件队列是**整个券商
# 服务器**共用的（满 10000 条丢最老的），没人在线时事件泵也不拉；丢了一条 ADD，这个
# 账号的新仓位就永远不会出现在界面上。定期复查一次把这种情况的上限压到这个间隔。
# How often a known-flat account is re-read anyway. Flat accounts are skipped and
# woken by ADD events, but events can be lost (the gateway queue is shared by the
# whole broker server and drops the oldest past 10,000; the pump doesn't drain while
# nobody is online). One lost ADD used to hide a new position forever; this bounds it.
GATEWAY_FLAT_RECHECK_INTERVAL = 30.0

# 平仓明细扫描间隔与回看窗口。
#
# 回看窗口的取值理由与 bridge/mt5_worker.py 的 _closed_trades_payload 一致：
# 宁可反复查到同一笔成交（后端按 (user, deal_ticket) 唯一约束去重，重复上报
# 无副作用），也不要因为窗口太窄漏掉一笔。
#
# ⚠️ 窗口两端与 DealRsp.time 一样，都在券商服务器墙钟的参照系里（本券商 +3h），
# 所以 _scan_deals 取窗口时要按 cached_server_offset(login) 让出这段差值。这里
# 原先写的是「不需要 Bridge 那套换算，Manager API 直接按 UTC 秒解读」——错的，
# 见踩坑 #63。
#
# 扫描间隔决定「平仓后多久能在明细里看到」：入库后会立刻推 CLOSED_TRADE_NEW，
# 前端不必等自己的 45 秒轮询，所以端到端延迟基本就是这个间隔。取 3 秒而非更
# 短，是因为每轮都是一次 Manager API 往返，且与持仓轮询共用同一条连接。
GATEWAY_DEALS_SCAN_INTERVAL = 3.0
GATEWAY_DEALS_LOOKBACK_SECONDS = 15 * 60

# 成交订阅可用时的兜底扫描间隔。
#
# 订阅建立后，平仓由 /deal-events 在 0.25 秒的快拍里即时触发扫描，这条定时扫描
# 就从「发现平仓的主路径」降级成「兜底」——它存在的意义只剩下：事件因队列溢出
# 被丢、或某次事件读取失败时，仍能在可接受的时间内补上。
#
# 所以这里必须放宽，否则这次改造就是「只加不减」：延迟降下来了，查询次数一次没少。
# 15 秒是每 login 每分钟从 20 次 Manager API 往返降到 4 次。
#
# 订阅不可用时自动回落到 3 秒（见 _process_user 里的取值逻辑），行为与改造前一致。
#
# Fallback scan interval while the deal subscription is alive. With it, closes are
# picked up by the 0.25s event pump, so this timer stops being the discovery path
# and becomes a safety net for dropped or failed event reads. Relaxing it is the
# whole point — otherwise this change would only add latency wins without removing
# any queries. Falls back to 3s automatically when unsubscribed.
GATEWAY_DEALS_SCAN_INTERVAL_SUBSCRIBED = 15.0

# 每个账号第一次扫描时用的宽窗口。这个循环只扫「当前有 WS 连接」的用户，所以
# 后端重启、或用户关掉页面期间发生的平仓，都不在任何一次常规窗口里。首扫补一个
# 长回看把这段空档捞回来，之后回到窄窗口。重复查到的成交由唯一约束去重。
# Wider window for a login's first scan. This loop only covers users with a live
# WS connection, so closes that happen during a backend restart — or while the
# user has the page closed — fall outside every regular window. The first scan
# after (re)connecting backfills that gap; later scans use the narrow window.
# Re-reading the same deals is harmless: the unique constraint dedupes.
GATEWAY_DEALS_CATCHUP_SECONDS = 7 * 24 * 60 * 60

# 一次性回扫：该账号近一年内还有缺 MT5 完整字段的平仓记录（明细列上线前写入的）时，
# 首扫回看一年而不是七天，让 upsert_leg 把空列补上。只在进程首扫做一次。
# One-off deep rescan: when the account still has legs missing the detail
# columns, the first scan of the process looks back a year instead of a week.
GATEWAY_DEALS_DEEP_BACKFILL_SECONDS = 365 * 24 * 60 * 60

# 常规扫描的回看窗口按「距上次成功扫描多久」放宽时额外留的余量（秒）。
# 15 分钟的固定窗口只在扫描连续不断时才够：用户离线、没人在线时事件泵不拉、事件因队列
# 溢出被丢、或读取连续失败，下一次扫描离上一次成功可能已过去几小时，固定窗口会把这段
# 时间里的平仓整段漏掉——而离线资金兜底照样把余额刷成新值，榜单对账就把这笔盈亏记成
# 入金 / 出金。所以非首扫的窗口取 max(15 分钟, 距上次成功 + 余量)，上限为 7 天补扫窗口。
# Extra margin when the regular window widens to cover the gap since the last
# successful scan. A fixed 15-min window only holds while scans are continuous; after
# an offline stretch, dropped events or failed reads, the closes in between were lost
# while the offline funds sweep still moved the balance — booked as a cash flow. The
# non-first window is max(15 min, gap + margin), capped at the 7-day catch-up window.
GATEWAY_DEALS_GAP_MARGIN = 120

# 宽窗口（超过 15 分钟常规窗口）重扫的最小间隔。读取失败时 last_deals_ok 不前进，窗口会
# 一直按「距上次成功」放宽；若不限频，持续出错的账号会每 3 秒打一次最长 7 天的读取，
# 网关回 read_busy 卸载负载时反而收到更多更重的请求。没扫到的那段不会丢：成功前
# last_deals_ok 不动，下一次宽扫照样从那里接上。
# Minimum spacing between wide (> the 15-min regular window) rescans. On failed reads
# last_deals_ok doesn't advance, so the window keeps widening; unthrottled, a failing
# account would fire up-to-7-day reads every 3 s, and a gateway shedding load with
# read_busy would get more, heavier reads. Nothing is lost by waiting: last_deals_ok
# stays put until a success, so the next wide scan still starts from there.
GATEWAY_WIDE_SCAN_MIN_INTERVAL = 60.0


def _needs_deep_backfill(user_id: str, login: str) -> bool:
    """该账号是否还有缺明细列的平仓腿，需要一次回看一年的深扫。

    SessionLocal 必须来自模块级 import。这里曾经只有 gateway_positions_loop()
    函数体内的那一份局部 import——那是个函数局部名字，本函数根本看不到，于是
    每次调用都抛 NameError。而调用点在 _scan_deals 的 try/except Exception 里，
    异常被吞掉只记一行日志；更糟的是那时 scanned_once 已经先一步加过该 login，
    所以下一拍 first_scan 已是 False——**七天补扫与一年深扫两条都从未真正跑过**，
    gateway 通道实际只有 15 分钟常规窗口在工作。

    SessionLocal must come from the module-level import. It used to exist only as
    a function-local import inside gateway_positions_loop(), invisible here, so
    every call raised NameError. The call site swallows it in a broad except, and
    scanned_once had already been updated by then — meaning neither the 7-day
    catch-up nor the 1-year deep rescan ever actually ran.
    """
    db = SessionLocal()
    try:
        return bool(logins_needing_backfill(db, user_id, [login]))
    finally:
        db.close()


# Manager API 的成交原因枚举（CIMTDeal.EnDealReason）→ 名字。与桥接侧
# mt5_worker._deal_reason_name 用同一套名字，但**数值不同**（终端 SL=4 / 网关 SL=3），
# 所以两边各自在源头转字符串，落库只存名字。
# Manager API deal reason enum → name. Same names as the bridge side, different
# numeric values, hence each channel maps at the source.
_GATEWAY_DEAL_REASONS = {
    0: "CLIENT", 1: "EXPERT", 2: "DEALER", 3: "SL", 4: "TP", 5: "SO", 6: "ROLLOVER",
    7: "CLIENT", 9: "GATEWAY", 10: "SIGNAL", 16: "MOBILE", 17: "WEB", 18: "SPLIT",
}


def gateway_deal_reason(code) -> str | None:
    if code is None:
        return None
    try:
        code = int(code)
    except (TypeError, ValueError):
        return None
    if code < 0:
        return None
    return _GATEWAY_DEAL_REASONS.get(code, "OTHER")

# ---------- 成交时间戳的参照系 / the time frame of deal timestamps ----------
# Manager API 给的 deal.time 和 MetaTrader5 Python 包一样，是**按券商服务器墙钟
# 算出来的 epoch**，不是 UTC——直接 fromtimestamp(tz=utc) 会整体偏出服务器时区
# （常见 +2/+3 小时）。后果是真实的：一笔平在旧比赛窗口内的成交，落库后时间被推
# 后几小时，就"漂"进了之后才开赛的新比赛窗口，新比赛还没交易就有了上一场的成绩
# （2026-09-05 用户实测）。桥接那侧早就修了（bridge/mt5_worker._server_epoch_to_utc），
# 这里是同一个坑的 gateway 版本。
#
# 观测办法不靠 gateway 增加接口：本平台开的仓位，它的开仓成交（entry=IN）在
# Manager API 里的 time 与我们下单时记的 orders.created_at（真 UTC）只差执行延迟，
# 两者之差就是"服务器时间 − UTC"。每次扫描都用窗口里的开仓腿重新观测，按账号
# 记住最近一次有效值；窗口里没有开仓腿时沿用记住的值；从未观测到就按 0 处理
# （维持旧行为，拿不准时不猜，和桥接侧同一条原则）。
#
# Manager API deal.time, like the MetaTrader5 Python package, is an epoch computed
# from the broker server's wall clock, not UTC; fromtimestamp(tz=utc) shifts every
# close by the server's zone (typically +2/+3h). The consequence is real: a close
# inside an older competition's window drifted a few hours later and landed inside
# a newer competition's window, giving it a score before any trade (user-reported
# 2026-09-05). The bridge side fixed the same trap long ago
# (bridge/mt5_worker._server_epoch_to_utc); this is the gateway edition.
#
# Observation needs no new gateway endpoint: for a position we opened, the IN deal's
# time and our own orders.created_at (true UTC) differ only by execution latency,
# so their difference is server-minus-UTC. Re-observed on every scan from the IN
# legs in the window, remembered per login; reused when the window has no IN leg;
# 0 when never observed (old behaviour: don't guess).
_OFFSET_MAX_SECONDS = 14.5 * 3600       # 超出这个就不是时区 / beyond a timezone
_OFFSET_ROUND_SECONDS = 30 * 60         # 时区偏移都是半小时的整数倍 / zones are half-hour multiples
# 样本离最近的半小时超过这个就不是"时区 + 执行延迟"，丢弃。市价单的延迟是秒级，
# 5 分钟足够宽；挂单那种"挂出去几十分钟后才成交"的样本会落在两档中间被挡掉。
# A sample further than this from the nearest half hour isn't "zone + latency":
# market fills lag by seconds, while a pending order filled tens of minutes after
# placement lands between two half hours and is dropped.
_OFFSET_TOLERANCE_SECONDS = 5 * 60
# 进程内缓存，真身在 mt5_accounts.server_utc_offset。以前只有这个 dict：重启就忘，
# 要等该账号再有一笔本平台开仓才学得回来，学不回来就按 0 入库——而 closed_trades
# 按 deal_ticket 去重，错的时间永远不会自愈（scripts/shift_closed_at.py 就是为此
# 而生）。现在：观测到就写库，读不到缓存就读库，_gateway_accounts 每轮顺带预热。
# In-process cache; the source of truth is mt5_accounts.server_utc_offset. This
# dict used to be all there was: lost on restart, re-learned only when the login
# next opened a platform position, 0 until then — and closed_trades dedupes on
# deal_ticket, so a wrong timestamp never self-corrects. Now persisted on
# observation, loaded on cache miss, and pre-warmed by _gateway_accounts.
_gateway_utc_offset: dict[str, float] = {}   # login -> 最近观测到的偏移（秒）


def load_server_offset(db: Session, login: str) -> float | None:
    """读该账号持久化的服务器时区偏移；本账号没有就借同一网关下任一账号的。

    网关只连一台 MT5 服务器（gateway.ini 的 server），偏移是**服务器级**的，
    不是账号级的：一个从未在本平台开过仓的新绑定账号，用别的账号观测到的值是
    对的，比按 0 处理强得多。两边都没有返回 None，由调用方决定退回 0。
    只看 gateway 通道的行：bridge 账号的时间已在客户端换算过，与此无关。

    Persisted offset for this login, falling back to any other gateway login's
    value: the gateway talks to exactly one MT5 server, so the offset is
    per-server, not per-login. None when nothing has ever been observed.
    """
    own = (
        db.query(MT5Account.server_utc_offset)
        .filter(
            MT5Account.source == "gateway",
            MT5Account.login == login,
            MT5Account.server_utc_offset.isnot(None),
        )
        .first()
    )
    if own is not None:
        return float(own[0])
    sibling = (
        db.query(MT5Account.server_utc_offset)
        .filter(
            MT5Account.source == "gateway",
            MT5Account.server_utc_offset.isnot(None),
        )
        .first()
    )
    return float(sibling[0]) if sibling is not None else None


def store_server_offset(db: Session, login: str, offset: float) -> None:
    """把观测到的偏移写到该 login 的所有 gateway 行（多用户绑同一账号时一起更新）。"""
    db.query(MT5Account).filter(
        MT5Account.source == "gateway",
        MT5Account.login == login,
    ).update({MT5Account.server_utc_offset: int(offset)}, synchronize_session=False)
    db.commit()


def cached_server_offset(login: str) -> float:
    """缓存里该 login 的偏移；没有就借任一已缓存的（同一服务器），再没有才 0。"""
    if login in _gateway_utc_offset:
        return _gateway_utc_offset[login]
    for value in _gateway_utc_offset.values():
        return value
    return 0.0


def observe_server_offset(deals: list, opened_at_by_position: dict[int, datetime]) -> float | None:
    """从窗口里本平台仓位的开仓腿观测「服务器时间 − UTC」（秒），取半小时整。

    取中位数：每个样本 = 真实偏移 + 执行延迟（几秒），没有系统性偏向；中位数
    再抗一两条异常。没有可用样本返回 None（由调用方决定沿用旧值还是 0）。
    Median of (IN deal time − our order's created_at) over platform-opened positions
    in the window, rounded to the half hour; None when there is no usable sample.
    """
    samples = []
    for d in deals:
        if d.entry != _DEAL_ENTRY_IN or not d.position_id:
            continue
        opened = opened_at_by_position.get(int(d.position_id))
        if opened is None or not d.time:
            continue
        if opened.tzinfo is None:
            opened = opened.replace(tzinfo=timezone.utc)
        delta = float(d.time) - opened.timestamp()
        nearest = round(delta / _OFFSET_ROUND_SECONDS) * _OFFSET_ROUND_SECONDS
        if abs(delta) <= _OFFSET_MAX_SECONDS and abs(delta - nearest) <= _OFFSET_TOLERANCE_SECONDS:
            samples.append(delta)
    if not samples:
        return None
    samples.sort()
    median = samples[len(samples) // 2]
    return round(median / _OFFSET_ROUND_SECONDS) * _OFFSET_ROUND_SECONDS


def platform_positions(db: Session, user_id: str, login: str,
                       only_positions: set[int] | None = None) -> tuple[set[int], dict[int, datetime]]:
    """本平台在该账号开过的仓位号，以及可用来观测时区偏移的「仓位号 → 下单时刻」。

    仓位号集合含挂单成交的仓位（归属判定要认出它们）；偏移样本只要市价单：挂单的
    created_at 是挂出去的时刻，成交可能在几十分钟后，相减得到的是「时区 + 等待
    时长」。2026-10-06 100486 全用挂单，偏移被学成 +4h / +3.5h，平仓时间整体提前
    一小时 / 半小时，三笔止损落到了报名时刻之前，被对账记成 −2172 的出金。

    Platform position ids for this login, plus position -> order time for offset
    observation. Ids include pending-order fills (attribution needs them); offset
    samples use market orders only, because a pending order's created_at is when it
    was placed and the fill can come much later, so the difference is zone + wait.
    """
    q = db.query(Order.mt5_position, Order.created_at, Order.action).filter(
        Order.user_id == user_id,
        Order.mt5_login == login,
        OPENED_POSITION,
        Order.mt5_position.isnot(None),
    )
    # 给了 only_positions（这批成交涉及的仓位号）就只查这些：调用方只拿结果做
    # 「这批成交的仓位号在不在里面」与「这批开仓腿的下单时刻」，别的仓位号用不上——
    # 以前每次扫描都把该账号历史上全部仓位读回来（每天几十万次）。
    # With only_positions (the ids this batch of deals touches) only those are read:
    # the caller only asks "is this deal's position ours" and "when was it ordered",
    # so the account's whole position history (read on every scan) is unnecessary.
    if only_positions is not None:
        q = q.filter(Order.mt5_position.in_(list(only_positions)))
    rows = q.all()
    known = {int(t) for (t, _, _) in rows}
    opened_at = {int(t): c for (t, c, action) in rows if action == "ORDER"}
    return known, opened_at

# platform_positions 按仓位号收窄时 IN 列表的上限，超过就整账号查。
# Cap on the IN list when narrowing platform_positions; larger batches read the account.
_PLATFORM_POSITIONS_IN_MAX = 500

# MT5 成交类型/进出方向常量（对应 SDK 的 EnDealAction / EnDealEntry）
_DEAL_ACTION_BUY = 0
_DEAL_ACTION_SELL = 1
_DEAL_ENTRY_IN = 0
_DEAL_ENTRY_OUT = 1
_DEAL_ENTRY_INOUT = 2
_DEAL_ENTRY_OUT_BY = 3


_comment_prefix_warned = False


def _warn_if_comment_prefix_empty() -> None:
    """`GATEWAY_COMMENT_PREFIX` 被配成空串时告警一次。

    空前缀 + 没有已知仓位号 = `build_closed_trade_legs` 完全不做归属过滤，于是用户
    在 MT5 客户端手动开的每一笔都会被当成平台交易收录。这是一条**改一行配置就静默
    改变成绩口径**的设置：不会报错，只会让榜单和胜率悄悄变样，而且落库之后很难分辨
    哪些是这样进来的。所以它值得一条明确的日志。

    只告警一次（模块级标志）：这个函数在每次成交扫描里都会被调到，每 15 分钟一轮，
    刷屏的日志等于没有日志。

    Warn once if GATEWAY_COMMENT_PREFIX is blank. An empty prefix with no known
    position ids disables attribution filtering entirely, so every trade the user
    placed by hand in the MT5 terminal is recorded as a platform trade. It is a
    one-line config change that silently redefines what counts as a result, raises
    no error, and is hard to untangle afterwards. Warned once (module flag) because
    this runs on every deal scan, and a log line every 15 minutes is noise.
    """
    global _comment_prefix_warned
    if _comment_prefix_warned:
        return
    if not (settings.GATEWAY_COMMENT_PREFIX or "").strip():
        _comment_prefix_warned = True
        logger.warning(
            "GATEWAY_COMMENT_PREFIX 为空：网关平仓明细将不按注释前缀过滤归属，"
            "用户在 MT5 客户端手动开的仓位也会被收录为平台交易。"
            "/ GATEWAY_COMMENT_PREFIX is blank: gateway close legs will not be "
            "filtered by comment prefix, so manually opened positions are recorded "
            "as platform trades."
        )


def _utc_ts(dt: datetime) -> float:
    return (dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).timestamp()


def positions_without_opening(deals: list) -> set[int]:
    """这批成交里有平仓、却没有开仓那一笔的仓位号。/ Positions closed here whose opening deal is absent."""
    trades = [d for d in deals if d.position_id and d.action in (_DEAL_ACTION_BUY, _DEAL_ACTION_SELL)]
    opened = {int(d.position_id) for d in trades if d.entry in (_DEAL_ENTRY_IN, _DEAL_ENTRY_INOUT)}
    return {int(d.position_id) for d in trades
            if d.entry in (_DEAL_ENTRY_OUT, _DEAL_ENTRY_OUT_BY)} - opened


def build_closed_trade_legs(
    deals: list,
    comment_prefix: str,
    known_position_tickets: set[int] | None = None,
    server_offset_seconds: float = 0.0,
) -> list[dict]:
    """从成交历史里挑出「本平台开的仓位的平仓腿」，算好净盈亏后返回待入库记录。

    与 POST /bridge/trade-history 收到的载荷同构，只是判断归属的依据不同。
    Bridge 侧靠魔术号码，且能对每个仓位单独调 history_deals_get(position=...)
    拿到**完整**历史；Manager API 既没有 magic 字段、也没有「按仓位查成交」的
    方法，只能拿回看窗口内的成交来判断。这就带来一个坑：

        只要开仓时刻早于回看窗口起点（开仓和平仓间隔略长就会发生），窗口里就
        只有平仓腿、没有开仓腿。若只看「开仓腿 comment 是否带前缀」，归属判定
        必然失败，仓位被静默丢弃、明细永远是空的。

    所以归属改成三个信号取并集，任一命中即认定为本平台的仓位：

      1. `known_position_tickets` 命中——orders 表里有 mt5_position 等于该仓位号
         的 FILLED 开仓记录。这是主依据：不受回看窗口影响，也不依赖 comment。
      2. 窗口内有带前缀的开仓腿——只在仓位刚开不久时才可能命中，作为 1 的兜底
         （例如 gateway 当时没返回仓位号）。
      3. 平仓腿自己的 comment 带前缀——只有「本平台主动发起的平仓」才带，
         **TP/SL 触发时不带**：那种平仓由服务器写 comment，实测会变成
         `[tp 4177.62]` 或空串。所以这条只能作为补充信号，不能当主依据。

    手续费与隔夜利息按这笔平仓手数占该仓位总平仓手数的比例分摊，与
    bridge/mt5_worker.py 的 fee_share 算法保持一致——否则同一笔交易在两条通道
    下会算出不同的净盈亏。注意窗口里可能缺开仓腿，那笔手续费就分摊不到；宁可
    少算费用，也不能因此丢掉整条平仓记录。

    `server_offset_seconds`：deal.time 所在的服务器墙钟相对 UTC 的偏移（见
    observe_server_offset），落库前减掉，closedAt 才是真 UTC。默认 0 = 旧行为。

    纯函数，不碰数据库，便于单独验证。

    Picks the closing legs of platform-opened positions out of a deal history
    and computes each leg's net P&L. Mirrors POST /bridge/trade-history's
    payload. Ownership can't use the bridge's magic number (Manager API has no
    magic field) nor a per-position history lookup (no such call), so it unions
    three signals: a prefixed opening leg, a prefixed closing leg, and a match
    against known platform-opened position tickets from the orders table. The
    third is what makes this work when the opening deal predates the lookback
    window. Pure function, no DB.
    """
    prefix = (comment_prefix or "").strip().upper()
    known = known_position_tickets or set()

    # 先按仓位归组，才能判断归属并分摊费用
    by_position: dict[int, list] = {}
    for d in deals:
        if d.position_id:
            by_position.setdefault(int(d.position_id), []).append(d)

    legs_out: list[dict] = []
    for pos_id, legs in by_position.items():
        # 归属判定。前缀为空且没有已知仓位号时不过滤（等同于 gateway.ini 没配
        # comment_prefix），会把用户自己在 MT5 客户端开的仓位也记进来。
        #
        # 两种归属的可信度差得很远，所以要分开记（2026-09-19 审计）：
        #   仓位号命中（pos_id in known）——这个仓位号是本平台下单时自己记下来的，
        #     铁证，verified=True。
        #   仅注释前缀命中——`comment` 是 MT5 客户端下单时**用户可以自己填**的字段。
        #     谁在终端里手填一句 "PRISMX" 就能让自己的手动单变成"平台成绩"，而这些
        #     记录会进榜单、竞赛与等级。另外 (user_id, login) 允许多对多，同一个
        #     login 上另一个用户开的 PRISMX 单也会被扫进来记到本人名下。
        #     → 仍然收录（它大概率真是本平台的单，只是窗口太老导致仓位号不在 known
        #       里），但 verified=False，由下游决定要不要拿它算成绩。
        #
        # The two attribution paths differ sharply in trustworthiness (2026-09-19
        # audit). A position-id hit is proof: that id was recorded by this platform
        # when it placed the order. A comment-prefix hit is not — `comment` is a
        # free-text field the user fills in themselves when trading from the MT5
        # terminal, so typing "PRISMX" there would promote a manual trade into
        # "platform results" that feed leaderboards, competitions and levels. And
        # since (user_id, login) is many-to-many, a PRISMX trade another user opened
        # on the same login would be filed under this one. Such legs are still
        # recorded (they usually are genuine, just older than the lookback window)
        # but marked unverified, leaving it to downstream code whether to score them.
        attributed_by_ticket = pos_id in known
        if prefix or known:
            is_ours = attributed_by_ticket or any(
                (d.comment or "").upper().startswith(prefix)
                for d in legs
                if prefix
            )
            if not is_ours:
                continue

        out_legs = [
            d for d in legs
            if d.entry in (_DEAL_ENTRY_OUT, _DEAL_ENTRY_INOUT, _DEAL_ENTRY_OUT_BY)
            and d.action in (_DEAL_ACTION_BUY, _DEAL_ACTION_SELL)
            and d.volume > 0
        ]
        if not out_legs:
            continue

        # 开仓腿（窗口里可能没有，见上）：开仓价按手数加权、开仓时间取最早。缺了就
        # 留空，落库时由平台订单表兜底（closed_trade_store.platform_position_facts）。
        # Opening legs (may predate the window): volume-weighted open price,
        # earliest time; absent → None, back-filled from the platform's orders.
        in_legs = [
            d for d in legs
            if d.entry in (_DEAL_ENTRY_IN, _DEAL_ENTRY_INOUT)
            and d.action in (_DEAL_ACTION_BUY, _DEAL_ACTION_SELL)
            and d.volume > 0
        ]
        in_volume = sum(d.volume for d in in_legs)
        open_price = (sum(d.price * d.volume for d in in_legs) / in_volume) if in_volume > 0 else None
        open_time = (
            datetime.fromtimestamp(min(d.time for d in in_legs) - server_offset_seconds, tz=timezone.utc)
            if in_legs else None
        )
        in_sl = next((getattr(d, "sl", 0.0) for d in in_legs if getattr(d, "sl", 0.0)), 0.0)
        in_tp = next((getattr(d, "tp", 0.0) for d in in_legs if getattr(d, "tp", 0.0)), 0.0)
        # 费用分摊：这条腿 = 自己那笔平仓成交的手续费 / 隔夜利息 + 开仓腿费用 × 本腿手数
        # ÷ 开仓手数，与 bridge/mt5_worker.py 同一算法（两条通道对同一笔交易必须算出同一个
        # 净盈亏）。以前按"已平仓手数占比"摊总费用，分批平仓会把开仓手续费算重。窗口里
        # 没有开仓腿时开仓费用未知，只算自己那笔——宁可少算，也不能丢记录；deep rescan
        # 带上开仓腿后会以 feeAlloc=2 覆盖补正。
        # Fee allocation: own closing deal's fees + opening fees × volume share,
        # same as the bridge. Without the opening leg in the window the opening
        # fees are unknown and only the leg's own fees count; a deep rescan that
        # includes it overwrites via feeAlloc=2.
        in_commission = sum((d.commission or 0.0) for d in in_legs)
        in_swap = sum((d.storage or 0.0) for d in in_legs)

        for d in out_legs:
            share_in = d.volume / in_volume if in_volume > 0 else 0.0
            leg_commission = (d.commission or 0.0) + in_commission * share_in
            leg_swap = (d.storage or 0.0) + in_swap * share_in
            legs_out.append({
                "symbol": d.symbol,
                # 平仓成交方向与原仓位相反：SELL 平的是多单，BUY 平的是空单
                "side": "BUY" if d.action == _DEAL_ACTION_SELL else "SELL",
                "closeVolume": d.volume,
                "closePrice": d.price,
                "profit": (d.profit or 0.0) + leg_commission + leg_swap,
                "positionTicket": pos_id,
                "dealTicket": int(d.ticket),
                "closedAt": datetime.fromtimestamp(d.time - server_offset_seconds, tz=timezone.utc),
                # ---- MT5 历史「仓位」视图的其余字段 / the rest of MT5's positions view ----
                "openTime": open_time,
                "openPrice": open_price,
                "grossProfit": d.profit or 0.0,
                "commission": leg_commission,
                "swap": leg_swap,
                "feeAlloc": 2,
                # 平仓成交上带的是平仓时刻的止损止盈；没有就退到开仓腿的初值
                # The closing deal carries the SL/TP at close; else the opening leg's
                "sl": (getattr(d, "sl", 0.0) or in_sl) or None,
                "tp": (getattr(d, "tp", 0.0) or in_tp) or None,
                "reason": gateway_deal_reason(getattr(d, "reason", None)),
                "comment": (d.comment or None),
                # 归属是靠仓位号认出来的（铁证）还是只靠注释前缀（用户可伪造）。
                # 落库时映射成 verified 列，见调用处。
                # Whether attribution came from the position id (proof) or only from
                # the comment prefix (user-forgeable); maps to the verified column.
                "attributedByTicket": attributed_by_ticket,
            })

    return legs_out


async def _read_positions(login: str) -> tuple[list[dict], bool]:
    """读一个账号的持仓，转成前端/自动仓管使用的格式。返回 (列表, 是否成功)。

    这里产出的字典是 gateway 通道唯一的持仓数据来源，同时喂给三个消费方：
    前端的 POSITIONS 推送、胜率对账（mark_positions_seen）、自动仓位管理
    （auto_manage.evaluate_positions）。键名必须与 bridge 上报的载荷一致，
    否则消费方会静默读到 None —— 比如 side 若不是大写的 "BUY"/"SELL"，
    auto_manage 会把每个仓位都跳过，且不报任何错。

    模块级函数而非循环内的闭包，就是为了让这层映射能被单独测到（见
    tests/test_auto_manage_gateway.py 里的 gateway 数据链路用例）。

    The only source of position data on the gateway channel, consumed by the
    frontend push, win-rate reconciliation and auto-management alike. Key names
    must match the bridge's payload or consumers silently read None — e.g. a
    lowercase side would make auto_manage skip every position without an error.
    Kept at module level rather than nested in the loop so it can be tested.
    """
    positions, err = await gw_get_positions(int(login))
    return _position_rows(login, positions, err)


# 映射在 services/gateway_snapshot.position_rows（即时读、回执带回的持仓也用）。
# The mapping lives in services/gateway_snapshot.position_rows (priority reads and reply rows use it too).
_position_rows = position_rows


async def gateway_positions_loop() -> None:
    """周期性拉取 gateway 账号持仓并推送给前端，同时刷新资金与平仓明细。

    分为两个拍子：
      1. 快拍（0.25秒）：GET /position-events 取订阅事件，收到就立刻推。
         开仓 ADD → 读该账号持仓 → 立刻推前端（< 500ms）
         平仓 DELETE → 立刻推空列表 + 余额（< 300ms）
      2. 慢拍（2秒）：轮询全部有持仓的账号，刷新浮盈。券商不推 UPDATE，
         浮盈仍靠轮询，但已经不用为了「检测开平仓」去轮每个账号了。

    订阅不可用时快拍返回空事件，这时慢拍负责全部逻辑，行为与改动前一致。
    """
    import asyncio

    from starlette.concurrency import run_in_threadpool

    from app.services.auto_manage import GatewayPositions, auto_manage_user_ids, evaluate_positions
    from app.services.connection_manager import manager
    from app.services.trade_performance import mark_positions_seen
    from app.services.gateway_client import (
        drain_deal_events,
        drain_position_events,
        events_stream_available,
        poll_events,
    )

    # ----- 共享状态与辅助函数 -----

    # (user_id, login) 映射的进程内缓存。慢拍每 2 秒、事件泵每一批事件都要这份映射，
    # 以前每次都查一遍 mt5_accounts（远端 Supabase 的一次网络往返），而它只在绑定 /
    # 解绑 / 撤销时才变。缓存 GATEWAY_ACCOUNTS_CACHE_SECONDS 秒，那几处写入提交后
    # 调 gateway_binding.invalidate_gateway_accounts() 换掉共享版本号，这里比对到版本
    # 变化即回源——撤销在约 1 秒内生效，不必等 TTL。Redis 不可用时退回单纯的 TTL。
    # In-process cache of the (user_id, login) mapping. The slow tick (every 2s)
    # and every event batch need it, and each used to re-query mt5_accounts (a
    # round trip to remote Supabase) although it only changes on bind, unbind or
    # revoke. Those writers bump a shared version after committing; a changed
    # version forces a reload here, so a revocation lands within ~1s rather than
    # after the TTL. Without Redis this degrades to the plain TTL.
    accounts_cache: dict = {"at": float("-inf"), "ver": None, "rows": None}
    # 重新绑定后还没补完的账号：(user_id, login) -> 从哪一刻起补（mt5_accounts.catchup_from），随上面
    # 的映射一起刷新。/ Re-bound accounts still catching up, refreshed with the mapping above.
    catchup: dict[tuple[str, str], datetime] = {}

    def _gateway_accounts() -> list[tuple[str, str]]:
        """(user_id, login) 列表（带短缓存，见 accounts_cache）。只取有 WS 连接的用户，避免空转。

        已撤销的绑定整条排除：不读持仓、不刷资金、不扫平仓。撤销的含义是
        「这次授权已经作废」，那就不该继续代表用户去券商那边读任何东西——
        只挡下单、却仍然把持仓和余额拉回来推给前端，是自相矛盾的半吊子撤销。
        Revoked bindings are excluded entirely: no positions, no funds, no close
        scan. Revocation means the authorisation is void, so continuing to read
        the account on the user's behalf — and only blocking orders — would be a
        half-measure that contradicts itself.
        """
        now = time.monotonic()
        # 版本号在回源之前读（见 shared_cache.SharedVersion）/ read before reloading
        ver = gateway_accounts_version.current()
        cached = accounts_cache["rows"]
        if (
            cached is not None
            and now - accounts_cache["at"] < GATEWAY_ACCOUNTS_CACHE_SECONDS
            and not (ver is not None and accounts_cache["ver"] is not None
                     and ver != accounts_cache["ver"])
        ):
            return list(cached)
        rows = _load_gateway_accounts()
        accounts_cache.update(at=now, ver=ver, rows=rows)
        return list(rows)

    def _load_gateway_accounts() -> list[tuple[str, str]]:
        db = SessionLocal()
        try:
            rows = (
                db.query(MT5Account.user_id, MT5Account.login, MT5Account.server_utc_offset,
                         MT5Account.catchup_from)
                .filter(
                    MT5Account.source == "gateway",
                    MT5Account.revoked_at.is_(None),
                )
                .all()
            )
            # 顺带预热时区偏移缓存：重启后第一轮扫描的 from 窗口就能用上库里的值，
            # 不必等 _save_closed_trades 先跑一次。只补缺，不覆盖本轮已观测到的。
            # Pre-warm the offset cache so the first post-restart scan window uses
            # the persisted value; fills gaps only, never overrides a fresh observation.
            pending = {(uid, login): since for uid, login, _o, since in rows if since is not None}
            catchup.update(pending)
            for key in [k for k in catchup if k not in pending]:
                del catchup[key]
            for _uid, login, offset, _since in rows:
                if offset is not None and login not in _gateway_utc_offset:
                    _gateway_utc_offset[login] = float(offset)
            return [(r[0], r[1]) for r in rows]
        finally:
            db.close()

    def _save_account_funds(user_id: str, login: str, rsp) -> float | None:
        """把 gateway 读回的资金写进 MT5Account，等价于 Bridge 的 /bridge/poll upsert。

        返回写入后的余额，供调用方决定是否推送；账号不存在时返回 None。
        Returns the persisted balance so the caller can decide whether to push;
        None when the account row doesn't exist.
        """
        # 本轮是否发生了撤销。用可变容器而不是直接在回调里发通知：发通知是一次
        # 阻塞的 Web Push 网络往返，在下面的 try 里发就意味着整段网络 IO 期间
        # 都攥着一条数据库连接不放。挪到 finally 里、db.close() 之后再发。
        # Whether this tick revoked. The notification is a blocking Web Push
        # round-trip, so it is deferred to after db.close() rather than fired
        # from inside the callback, which would hold a DB connection for the
        # duration of that network IO.
        revoked: list[int] = []
        db = SessionLocal()
        try:
            row = (
                db.query(MT5Account)
                .filter(
                    MT5Account.user_id == user_id,
                    MT5Account.login == login,
                    MT5Account.source == "gateway",
                )
                .first()
            )
            if row is None:
                return None

            # 改密比对。放在这里而不是单开一个循环：这一拍本来就已经拿着券商
            # 刚返回的账号记录，`lastPassChange` 随资金一起回来，比对是纯内存
            # 运算，一次 Manager API 往返都不用多花。
            #
            # 撤销后直接 return：这一轮不再写余额，也不推送持仓。下一轮
            # _gateway_accounts 就不会再选中这个账号了。
            #
            # Password-change check. It lives here because this tick already holds
            # the broker's fresh account record — lastPassChange rides along with
            # the funds, so the comparison costs no extra Manager API round-trip.
            if not enforce(
                db, row,
                getattr(rsp, "last_pass_change", 0),
                on_revoke=lambda: revoked.append(1),
            ):
                return None

            row.balance = rsp.balance
            row.equity = rsp.equity
            row.margin = rsp.margin
            row.leverage = rsp.leverage
            if rsp.name:
                row.account_name = rsp.name
            # 组名与账户类型每轮重写：券商把账号挪组、或运维改了前缀规则，
            # 都在下一次资金刷新时自动跟上，不需要用户重新绑定。
            # Rewritten every round so a regrouped account or a changed prefix
            # rule self-corrects without the user re-binding.
            if rsp.group:
                row.mt5_group = rsp.group
                row.trade_mode = classify_group(rsp.group, get_account_type_settings(db))
                row.trade_mode_source = SOURCE_GROUP if row.trade_mode is not None else None
            row_id = row.id
            # 提交前取值：提交后会话会让 row 过期，再读 row.balance 就是又一次整行 SELECT
            # （每个账号每拍一次）。值就是上面刚写进去的那个。
            # Read before committing: after commit the row is expired and touching
            # row.balance re-SELECTs the whole row (once per account per tick).
            balance = float(row.balance or 0.0)
            db.commit()
            # 这一拍已对过改密时间：短时间内下单不必再问一次网关（见 recheck_before_trade）。
            # Password time just compared; orders in the next seconds needn't ask again.
            note_password_checked(row_id)
            return balance
        finally:
            db.close()
            if revoked:
                # 撤销之后界面上这个账号会变成"需重新验证"，但用户不一定正开着
                # 页面，而在他重新验证之前，所有自动下单都是静默失效的。推一条
                # 通知是唯一能主动够到他的手段。本函数由 run_in_threadpool 调进
                # 来，已经不在事件循环上，所以可以直接用同步版本。
                # The UI will show "needs re-verification", but the user may not
                # have the page open, and until they act every automated order
                # silently fails. This runs in a thread pool, so the synchronous
                # dispatcher is fine here.
                _notify_revoked(user_id, login)

    def _stored_balance(user_id: str, login: str) -> float | None:
        """库里该账号的当前余额（离线兜底判断余额是否变化用）。/ Persisted balance."""
        db = SessionLocal()
        try:
            row = (
                db.query(MT5Account.balance)
                .filter(
                    MT5Account.user_id == user_id,
                    MT5Account.login == login,
                    MT5Account.source == "gateway",
                )
                .first()
            )
            if row is None or row[0] is None:
                return None
            return float(row[0])
        finally:
            db.close()

    def _save_closed_trades(user_id: str, login: str, deals: list) -> int:
        """把平仓成交写进 ClosedTrade，与 POST /bridge/trade-history 同一套语义。

        归属判定与费用分摊在 build_closed_trade_legs 里；这里只负责查出本平台
        开过的仓位号、落库、去重。回看窗口会反复查到同一笔成交，靠
        (user_id, deal_ticket) 唯一约束挡掉。
        """
        db = SessionLocal()
        try:
            # 本平台在该账号开过的仓位号。这是归属判定里唯一不受回看窗口影响的
            # 依据——开仓腿早已滑出窗口时，只能靠它认出这笔平仓是我们的。
            # 用 mt5_position（真实仓位号），不是 mt5_ticket——后者存的是订单号
            # 或成交号，和平仓成交的 position_id 不是同一套编号，拿来比对永远不中。
            # Match on mt5_position (the real position id). mt5_ticket holds an
            # order or deal ticket — a different numbering space from a closing
            # deal's position_id, so comparing against it never matches.
            # 市价单的 created_at 一并取出：开仓腿的服务器时间与它相减就是服务器
            # 时区偏移（见 observe_server_offset / platform_positions）。
            # Market orders' created_at comes along: the IN leg's server time minus
            # it is the server's zone offset (see platform_positions).
            # 只查这批成交涉及的仓位号（见 platform_positions）。前缀为空时不收窄：那时
            # build_closed_trade_legs 用「known 是否为空」决定过不过滤，收窄会改变它。
            # 仓位号太多（首扫回补一年）也不收窄，免得 IN 列表过长。
            # Only the positions this batch touches (see platform_positions). Not when the
            # prefix is blank — build_closed_trade_legs then filters on "is known empty",
            # which narrowing would change — nor for huge batches (a year's backfill).
            deal_positions = {int(p) for d in deals if (p := getattr(d, "position_id", None))}
            narrow = (bool((settings.GATEWAY_COMMENT_PREFIX or "").strip())
                      and len(deal_positions) <= _PLATFORM_POSITIONS_IN_MAX)
            known, opened_at = platform_positions(
                db, user_id, login, deal_positions if narrow else None)

            offset = observe_server_offset(deals, opened_at)
            if offset is not None:
                # 新观测优先：变了就同时更新缓存与库，重启后从库读回。
                # Fresh observation wins; persist on change so a restart reads it back.
                if _gateway_utc_offset.get(login) != offset:
                    logger.info("Gateway 服务器时区偏移 login=%s = %+.1f 小时", login, offset / 3600)
                    store_server_offset(db, login, offset)
                _gateway_utc_offset[login] = offset
            elif login in _gateway_utc_offset:
                offset = _gateway_utc_offset[login]
            else:
                # 窗口里没有本平台开仓腿且缓存也没有（典型：刚重启）：读库，
                # 本账号没有就借同一服务器上别的账号的；都没有才退回 0。
                # No IN leg and nothing cached (typically right after a restart):
                # read the persisted value, or a sibling login's; 0 only as last resort.
                loaded = load_server_offset(db, login)
                if loaded is not None:
                    _gateway_utc_offset[login] = loaded
                    offset = loaded
                else:
                    offset = 0.0
        finally:
            db.close()

        # 券商记的出入金顺手留一份，榜单 / 比赛对账用（boards/broker_ops）。
        # Keep the broker's balance operations for the board / competition reconcile.
        try:
            ops = [(d.ticket, datetime.fromtimestamp(d.time - offset, tz=timezone.utc), d.profit)
                   for d in deals if d.action in BALANCE_ACTIONS and d.profit]
            if ops:
                record_balance_ops(user_id, login, ops)
        except Exception:  # noqa: BLE001 —— 附带的记录，不能拖累平仓入库 / must not block the legs
            logger.warning("balance ops skipped (login=%s)", login, exc_info=True)

        _warn_if_comment_prefix_empty()
        legs = build_closed_trade_legs(deals, settings.GATEWAY_COMMENT_PREFIX, known, offset)
        if not legs:
            return 0

        inserted = 0
        db = SessionLocal()
        try:
            for leg in legs:
                # 撞去重键只补空列（回扫补齐旧记录），见 closed_trade_store。
                #
                # verified 不再一律 True（2026-09-19 审计）：成交历史确实是本服务端
                # 直接向券商 Manager API 取的、不经用户机器，这部分可信；但**归属**
                # 未必——仅靠注释前缀认出来的仓位，那个前缀是用户在 MT5 客户端自己
                # 填得进去的。所以只有仓位号命中的才算已核验，前缀命中的落
                # verified=False，与桥接通道「只认已知仓位号」的口径对齐。
                #
                # verified is no longer unconditionally True (2026-09-19 audit). The
                # history itself is trustworthy — pulled straight from the broker's
                # Manager API, never through the user's machine — but the
                # *attribution* may not be: a comment-prefix match relies on a field
                # the user can type themselves in the MT5 terminal. Only position-id
                # matches count as verified, aligning with the bridge channel, which
                # has always accepted known position ids only.
                verified = bool(leg.get("attributedByTicket"))
                if upsert_leg(db, user_id, login, leg, verified, trusted=True) in ("inserted", "enriched"):
                    inserted += 1
            if inserted:
                # 新平仓落库：胜率 / 已平仓明细的 60 秒缓存作废 / drop the 60s caches
                from app.services.trade_performance import invalidate_trade_caches
                invalidate_trade_caches(user_id, [login])

        finally:
            db.close()
        return inserted

    # (user_id, login) -> 上次刷新/扫描的 monotonic 时间戳。
    # 必须按 (用户, 账号) 计，不能只按 login：同一个 MT5 账号可以绑在多个用户名下，
    # 资金写进各自的 mt5_accounts 行、平仓按 user_id 落库。只按 login 计时，A 刚扫过，
    # B 这一拍就被节流 / 在飞判断挡掉，B 的平仓明细与余额永远不更新。
    # (user_id, login) -> monotonic stamp. Keyed per user, not per login: one MT5
    # account can be bound to several users, each with its own mt5_accounts row and
    # ClosedTrade rows. Login-only keys let A's scan throttle B's forever.
    last_account_refresh: dict[tuple[str, str], float] = {}
    last_deals_scan: dict[tuple[str, str], float] = {}
    # (user_id, login) -> 上次**成功**扫描的窗口终点（墙钟秒）。决定下一次常规扫描要回看
    # 多久，见 GATEWAY_DEALS_GAP_MARGIN。没有记录 = 从未成功过，按 7 天补扫。
    # (user_id, login) -> wall-clock time the last *successful* scan covered up to;
    # sizes the next regular window (see GATEWAY_DEALS_GAP_MARGIN). Missing = never
    # succeeded, so the 7-day catch-up applies.
    last_deals_ok: dict[tuple[str, str], float] = {}
    # (user_id, login) -> 上次发起宽窗口重扫的 monotonic 时刻，见 GATEWAY_WIDE_SCAN_MIN_INTERVAL。
    # (user_id, login) -> monotonic time of the last wide rescan attempt.
    last_wide_scan: dict[tuple[str, str], float] = {}
    # 挂单扫描按 **user_id** 计时，不是按 login：PENDING_ORDERS 是整表替换，
    # 一帧必须包含该用户全部 gateway 账号的挂单。按 login 各自计时的话，某一拍
    # 只轮到其中一个账号，推出去的就是残缺快照，其它账号的挂单会闪掉。
    # Throttled per user, not per login: the frame replaces the whole table, so it
    # must carry every gateway account at once. Per-login timers would make some
    # ticks push a partial snapshot and flicker the other accounts' orders away.
    last_pending_scan: dict[str, float] = {}
    # login -> 最近一次读到的余额。资金 15 秒才刷一次，而推送判断每拍都要做，
    # 所以必须跨拍留着；只用本拍刷到的会让没轮到刷新的账号余额忽然消失。
    # login -> last known balance. Funds refresh every 15s but the push check runs
    # every tick, so balances must persist across ticks; using only this tick's
    # refreshed values would make un-refreshed accounts drop out.
    known_balances: dict[str, float] = {}
    # login -> 最近一次资金刷新时的 {balance, equity, margin, adj}。adj = 净值 − 余额 − 同一拍
    # 持仓浮盈之和，即隔夜利息、信用额度这类不在持仓 profit 里的部分，变化很慢。前端用
    # 「余额 + 实时浮盈 + adj」算净值：持仓每 2 秒一推，净值跟着走，三个数永远对得上；
    # 而库里的 equity 15 秒才刷一次、前端还要 60 秒才拉一次，以前能落后一分多钟。
    # login -> {balance, equity, margin, adj} from the last funds refresh. adj = equity −
    # balance − this tick's summed position profit: swap, credit and the like, which the
    # position rows don't carry and which move slowly. The frontend renders equity as
    # balance + live floating + adj, so it moves with the 2-second positions push and the
    # three figures always add up; the stored equity used to lag by over a minute.
    known_funds: dict[str, dict[str, float]] = {}
    # 本进程内已做过首次补扫的 (user_id, login) / pairs whose catch-up scan already ran
    scanned_once: set[tuple[str, str]] = set()

    # 已确认空仓的账号。只有真的轮询到空列表才会加进来，收到 ADD 事件就移除。
    # 慢拍靠它跳过没有持仓的账号——大多数账号大多数时候都是空仓的，这能省掉
    # 绝大部分无效的 MT5 往返。判断里还要求订阅活着，见 _process_user 里的注释。
    # Logins confirmed flat. Only an actual empty poll adds one; an ADD event
    # removes it. Lets the slow tick skip accounts with nothing to refresh.
    known_flat: set[str] = set()
    # 本拍慢拍开始读的墙钟时刻（批量预取之前记）。与即时快照的读开始时刻比，决定推不推。
    # Wall-clock start of the current slow tick's reads (taken before the batch prefetch);
    # compared with the latest instant snapshot to decide whether to push.
    tick_wall: dict[str, float] = {"at": 0.0}
    # 每个用户上一次由周期读推出去的那帧里有哪些仓位（login, ticket）。仓位增减了才记一笔
    # 「有一帧推出去了」（见 gateway_snapshot.claim_periodic_push）。
    # The (login, ticket) set of each user's last periodic frame; only a change in the set
    # is recorded as "a frame went out" (see gateway_snapshot.claim_periodic_push).
    last_tick_tickets: dict[str, frozenset] = {}
    # 持仓读取失败的状态（见 GATEWAY_POSITIONS_UNAVAILABLE_AFTER）：
    #   positions_fail_since：该用户从哪一刻起连续读不到、最近一次失败在哪一刻（单调时钟）；
    #   positions_unavailable：已经告诉过页面「读不到」的用户 -> 上次推送时刻，恢复时推一次 ok。
    # Position-read failure state: (first, latest) failure time of each user's current failing
    # streak, and which users were told "unavailable" (-> last push time) so recovery sends one "ok".
    positions_fail_since: dict[str, tuple[float, float]] = {}
    positions_unavailable: dict[str, float] = {}

    # 订阅是否活着。快拍每次调用都会更新它：
    #   - True：可以信任事件，慢拍能安全跳过空仓账号
    #   - False：gateway 重启/断线/券商收回权限，清空 known_flat 退回全量轮询
    # 用列表包一层是因为闭包里要改它（Python 的 nonlocal 在嵌套函数里更啰嗦）。
    subscription_state = {"alive": False}

    # 成交订阅是否可用。与持仓订阅分开跟踪：券商可能只给其中一个的权限，
    # 而且它决定的是另一件事——平仓兜底扫描用 15 秒还是 3 秒。
    # Tracked separately from the position subscription: the broker may grant one
    # and not the other, and this one decides the fallback scan interval.
    deal_subscription_state = {"alive": False}
    # 事件流游标：None = 还没对齐（首次、或网关重启后），下一拍先取当前 head、不回放积压。
    # Event-stream cursor; None means "align to head first" without replaying backlog.
    event_stream: dict = {"cursor": None, "instance": ""}

    # 正在扫描平仓明细的 login。快拍 0.25 秒一拍、慢拍 2 秒一拍，收到成交事件时
    # 两边可能同时想扫同一个账号；重复扫不会写坏数据（唯一约束去重），但会白白
    # 多打一次 Manager API 往返。
    # Logins with a closed-trade scan in flight, so the 0.25s pump and the 2s tick
    # don't scan the same account twice.
    # 按 (user_id, login) 记：同一 login 绑给多个用户时，各自的扫描互不挡。
    # Keyed by (user_id, login) so users sharing a login never block each other.
    deals_in_flight: set[tuple[str, str]] = set()
    # 已往回读过开仓成交的仓位 (user_id, login, 仓位号)，见 _fetch_openings。
    # Positions whose opening deal was already looked up.
    opening_read: set[tuple[str, str, int]] = set()
    # (user_id, login) -> 上次发起补扫的 monotonic 时刻 / last catch-up attempt
    last_catchup: dict[tuple[str, str], float] = {}

    # 慢拍开头批量预取的结果：kind -> {login: (取回时刻, 值)}。见 GATEWAY_BATCH_ENABLED。
    # 取用即删；超过 GATEWAY_PREFETCH_MAX_AGE 的当作没有。
    # Batch-prefetch scratch cache: kind -> {login: (fetched_at, value)}; consumed on use,
    # stale entries ignored.
    prefetch: dict[str, dict[str, tuple[float, object]]] = {"pos": {}, "acc": {}, "deals": {}}

    def _take_prefetch(kind: str, login: str):
        hit = prefetch[kind].pop(login, None)
        if hit is None:
            return None
        if time.monotonic() - hit[0] > GATEWAY_PREFETCH_MAX_AGE:
            return None
        return hit[1]

    def _drop_prefetch(keep: set[str]) -> None:
        for kind in prefetch:
            for login in [x for x in prefetch[kind] if x not in keep]:
                del prefetch[kind][login]

    # 一轮内限制同时在飞的用户数，避免把 gateway 的单连接打满。
    # Cap in-flight users per tick so we don't saturate the gateway's single link.
    sem = asyncio.Semaphore(GATEWAY_MAX_CONCURRENT_USERS)

    # login -> 上次真正读过持仓的时刻。空仓账号靠它定期复查（GATEWAY_FLAT_RECHECK_INTERVAL）。
    # login -> last actual positions read; drives the flat-account recheck.
    last_positions_read: dict[str, float] = {}

    # 慢拍里仍在处理中的用户：上一轮还没做完的，这一轮跳过，不叠第二个任务。
    # Users whose slow-tick task is still running; skipped rather than doubled up.
    users_in_flight: set[str] = set()

    # 自动仓管仍在执行中的用户。评估一旦触发下单，会在工作线程里同步等 dealer 回执
    # （最长两分多钟）；以前它就在慢拍的名额里等，这期间整轮都停着。现在挪到名额之外
    # 单独跑，同一用户同一时刻只跑一份——两份并发评估会在各自提交之前都看到"还没
    # 分批止盈"，于是各下一笔平仓。
    # Users with an auto-management pass still running. A pass that fires an order
    # waits for the dealer synchronously (minutes, worst case) and used to do so
    # inside a tick slot, stalling the round. It now runs outside the slot, one per
    # user at a time: two concurrent passes would each see "not yet partially closed"
    # before either commits and both send a close.
    auto_manage_in_flight: set[str] = set()

    # 慢拍与事件泵派出去的后台任务。留着引用（否则可能被 GC 回收），循环退出时一并取消。
    # Tasks spawned by the tick and the pump; referenced so they aren't GC'd, and
    # cancelled when the loop exits.
    side_tasks: set[asyncio.Task] = set()

    def _spawn(coro) -> asyncio.Task:
        task = asyncio.create_task(coro)
        side_tasks.add(task)
        task.add_done_callback(side_tasks.discard)
        return task

    offline_sweep = {"at": float("-inf"), "task": None}

    # 券商找不到的账号：攒证据、确认、标记失效，以及隔很久回头看一次（gateway_missing）。
    # Logins gone at the broker: evidence, confirmation, marking, and the rare re-check.
    missing = gateway_missing.MissingTracker()
    missing_recheck = {"at": float("-inf"), "task": None}

    def _note_funds_read(login: str, ok: bool) -> None:
        """每次读资金的结果都记一笔；证据够了就派一个后台确认，不占慢拍。
        Record every funds read; with enough evidence, confirm in the background."""
        now = time.monotonic()
        if ok:
            missing.found(login, now)
            return
        missing.missing(login, now)
        if missing.should_log(login, now):
            logger.warning("Gateway 账号资金读取失败 login=%s（同一账号半小时内不再重复记）", login)
        if missing.due(login, now):
            _spawn(_confirm_missing(login))

    def _revoke_missing(login: str) -> list[str]:
        """把绑了这个账号的每一行标成失效，返回受影响的用户。/ Revoke every row on this login."""
        db = SessionLocal()
        try:
            rows = (
                db.query(MT5Account)
                .filter(MT5Account.login == login, MT5Account.source == "gateway",
                        MT5Account.revoked_at.is_(None))
                .all()
            )
            users = [r.user_id for r in rows]
            return [uid for uid, r in zip(users, rows) if revoke(db, r, REASON_ACCOUNT_NOT_FOUND)]
        finally:
            db.close()

    async def _confirm_missing(login: str) -> None:
        try:
            diag = await gw_get_diag_account(int(login))
            if not gateway_missing.confirmed_missing(diag):
                logger.warning("Gateway 账号一直读不到，但券商没有明确说不存在，继续轮询 login=%s exists=%s retcode=%s",
                               login, diag.get("exists"), diag.get("retcode") or diag.get("error"))
                return
            users = await run_in_threadpool(_revoke_missing, login)
            missing.forget(login)
            for uid in users:
                await run_in_threadpool(_notify_revoked, uid, login, REASON_ACCOUNT_NOT_FOUND)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("gateway 失效账号确认失败 login=%s", login)

    def _missing_logins() -> list[str]:
        db = SessionLocal()
        try:
            return [r[0] for r in db.query(MT5Account.login).filter(
                MT5Account.source == "gateway",
                MT5Account.revoked_reason == REASON_ACCOUNT_NOT_FOUND).distinct().all()]
        finally:
            db.close()

    def _restore_missing(login: str, observed: int) -> None:
        db = SessionLocal()
        try:
            for r in db.query(MT5Account).filter(
                    MT5Account.login == login, MT5Account.source == "gateway",
                    MT5Account.revoked_reason == REASON_ACCOUNT_NOT_FOUND).all():
                restore_found(db, r, observed)
        finally:
            db.close()

    async def _recheck_missing() -> None:
        """失效账号的低频复查。/ The rare second look at logins marked missing."""
        try:
            for login in await run_in_threadpool(_missing_logins):
                acc = await gw_get_account(int(login))
                if acc is not None:
                    await run_in_threadpool(_restore_missing, login, acc.last_pass_change)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("gateway 失效账号复查失败")

    def _maybe_recheck_missing() -> None:
        now = time.monotonic()
        task = missing_recheck["task"]
        if now - missing_recheck["at"] < gateway_missing.RECHECK_INTERVAL or (task and not task.done()):
            return
        missing_recheck["at"] = now
        missing_recheck["task"] = _spawn(_recheck_missing())

    async def _sweep_offline_funds(pairs: list[tuple[str, str]], watched: set[str]) -> None:
        """离线账号资金兜底刷新（见 GATEWAY_OFFLINE_FUNDS_INTERVAL）。网关支持批量就一次
        取回，否则逐个读；单个失败只记日志。/ Offline funds sweep: one batch call when
        the gateway supports it, else per login; a failure only logs."""
        todo = [(uid, lg) for uid, lg in pairs if uid not in watched]
        if not todo:
            return
        got: dict[str, object] = {}
        if GATEWAY_BATCH_ENABLED and gw_batch_available():
            try:
                res = await gw_get_accounts_batch(sorted({int(lg) for _u, lg in todo}))
                for lg_int, acc in (res or {}).items():
                    if acc is not None:
                        got[str(lg_int)] = acc
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("gateway 离线资金批量刷新失败，退回逐个读取")
        for uid, lg in todo:
            try:
                acc = got.get(lg)
                if acc is None:
                    acc = await gw_get_account(int(lg))
                _note_funds_read(lg, acc is not None)
                if acc is None:
                    continue
                # 余额变了就先把这段时间的平仓扫进库，再写余额：余额变化几乎总是平仓
                # 造成的，而离线时事件泵可能没拉到 / 事件被丢 / 成交订阅不可用。只刷余额
                # 不补平仓，榜单对账就把这笔盈亏记成入金 / 出金。先扫后写，对账永远不会
                # 看到「新余额 + 缺平仓」的中间态。扫描窗口按距上次成功扫描放宽（见
                # GATEWAY_DEALS_GAP_MARGIN）。
                # Balance moved: scan the closes first, then write the balance. A move
                # is almost always a close, and offline the pump may not have drained it,
                # the event may be dropped, or the deal subscription may be down. Writing
                # the balance alone made the reconcile book the P/L as a cash flow;
                # scanning first means it never sees new balance without the close.
                # 比较基准取**该用户自己那一行**的余额，不用按 login 记的 known_balances：
                # 同一账号绑给多个用户时，同一轮里先处理的用户已把 known_balances 刷成新值，
                # 后面的用户就会被判成「余额没变」而跳过补扫平仓。
                # Compare against this user's own row, not the login-keyed known_balances:
                # with one login bound to several users, the first user handled this round
                # already refreshed known_balances, and the next would be judged "unchanged"
                # and skip the close scan.
                prev = await run_in_threadpool(_stored_balance, uid, lg)
                new_bal = getattr(acc, "balance", None)
                if prev is None or new_bal is None or abs(float(new_bal) - float(prev)) > 1e-6:
                    await _scan_deals(uid, lg)
                bal = await run_in_threadpool(_save_account_funds, uid, lg, acc)
                if bal is not None:
                    known_balances[lg] = bal
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("gateway 离线资金刷新失败 login=%s", lg)

    def _maybe_sweep_offline(pairs: list[tuple[str, str]], watched: set[str]) -> None:
        """到点且上一趟已结束才派一趟，在后台跑、不占慢拍。"""
        now = time.monotonic()
        task = offline_sweep["task"]
        if task is not None and not task.done():
            return
        if now - offline_sweep["at"] < GATEWAY_OFFLINE_FUNDS_INTERVAL:
            return
        offline_sweep["at"] = now
        offline_sweep["task"] = _spawn(_sweep_offline_funds(pairs, set(watched)))

    def _reconcile_sync(user_id: str, data: list[dict]) -> None:
        """胜率对账。会话在工作线程里自己开关：外层任务被取消时线程仍会跑完，
        会话不能由外层先关掉。/ Owns its session inside the worker thread, so a
        cancelled caller can never close it while the thread is still using it."""
        db = SessionLocal()
        try:
            mark_positions_seen(db, user_id, data)
        finally:
            db.close()

    def _auto_manage_users() -> frozenset[str]:
        """开着自动仓管的 PRO 用户（带缓存，见 auto_manage_user_ids）。"""
        db = SessionLocal()
        try:
            return auto_manage_user_ids(db)
        finally:
            db.close()

    def _auto_manage_sync(user_id: str, data: list[dict]) -> None:
        """自动仓位管理：评估规则，触发了就在这里直接执行 gateway 指令。
        在飞标记也在线程里清：只有评估真正结束，同一用户才允许下一份评估开始。
        Auto-management pass. The in-flight mark is cleared here in the thread, so
        the next pass for this user can only start once this one has truly ended."""
        db = SessionLocal()
        try:
            # 包一层 GatewayPositions：告诉自动仓管这批行是后端自己从网关读的（审计 A2）。
            # Wrapped so auto-management knows these rows were read from the gateway (audit A2).
            evaluate_positions(db, user_id, GatewayPositions(data))
        except Exception:
            logger.exception("gateway auto_manage failed (user=%s)", user_id)
        finally:
            db.close()
            auto_manage_in_flight.discard(user_id)

    async def _run_auto_manage(user_id: str, data: list[dict]) -> None:
        try:
            await run_in_threadpool(_auto_manage_sync, user_id, data)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("gateway auto_manage task failed (user=%s)", user_id)

    def _deals_lookback(key: tuple[str, str], first_scan: bool, now_wall: float) -> int:
        """本次扫描回看多少秒（深回扫另判）。首扫或从未成功过 → 7 天补扫；否则取
        max(15 分钟, 距上次成功 + 余量)，上限 7 天。见 GATEWAY_DEALS_GAP_MARGIN。
        Seconds to look back (deep backfill decided separately): 7-day catch-up on the
        first scan or with no prior success, else max(15 min, gap + margin) capped at 7 days."""
        last_ok = last_deals_ok.get(key)
        if first_scan or last_ok is None:
            return GATEWAY_DEALS_CATCHUP_SECONDS
        gap = int(now_wall - last_ok) + GATEWAY_DEALS_GAP_MARGIN
        return min(GATEWAY_DEALS_CATCHUP_SECONDS, max(GATEWAY_DEALS_LOOKBACK_SECONDS, gap))

    def _oldest_opening(user_id: str, login: str, positions: set[int]) -> datetime | None:
        """这些仓位里最早的平台下单时刻；都不是平台单 → None。/ Earliest platform order among them."""
        db = SessionLocal()
        try:
            return db.query(func.min(Order.created_at)).filter(
                Order.user_id == user_id, Order.mt5_login == login, OPENED_POSITION,
                Order.mt5_position.in_(sorted(positions)[:_PLATFORM_POSITIONS_IN_MAX])).scalar()
        finally:
            db.close()

    async def _fetch_openings(user_id: str, login: str, deals: list, to_unix: int) -> None:
        """平仓在窗口里、开仓早于窗口的平台单：往回读到开仓那一笔，把开仓手续费补进平仓记录。
        不补的话记下的盈亏比余额的变化多出一笔手续费，日积月累会被对账当成出金、把老实交易的人
        标黄。每个仓位只补一次，在平仓记录入库、推送之后做，不耽误显示。
        Platform closes whose opening deal predates the window: read back to it once, so the opening
        commission reaches the stored leg. Without it the recorded P/L exceeds the balance change and
        the difference eventually looks like a withdrawal. Runs after the close is stored and pushed."""
        missing = {p for p in positions_without_opening(deals) if (user_id, login, p) not in opening_read}
        if not missing:
            return
        oldest = await run_in_threadpool(_oldest_opening, user_id, login, missing)
        if oldest is not None:
            start = max(_utc_ts(oldest) - GATEWAY_DEALS_GAP_MARGIN - max(0.0, -cached_server_offset(login)),
                        time.time() - GATEWAY_DEALS_DEEP_BACKFILL_SECONDS)
            wider, err = await gw_get_deals(int(login), int(start), to_unix)
            if err:
                return                                  # 下一次扫描再试 / retried by the next scan
            if wider and await run_in_threadpool(_save_closed_trades, user_id, login, wider):
                await manager.push_to_client(user_id, {"type": "CLOSED_TRADE_NEW"})
        if len(opening_read) > 50_000:
            opening_read.clear()
        opening_read.update((user_id, login, p) for p in missing)

    def _clear_catchup(user_id: str, login: str, since: datetime) -> None:
        db = SessionLocal()
        try:
            db.query(MT5Account).filter(
                MT5Account.user_id == user_id, MT5Account.login == login, MT5Account.source == "gateway",
                MT5Account.revoked_at.is_(None), MT5Account.catchup_from == since,
            ).update({MT5Account.catchup_from: None}, synchronize_session=False)
            db.commit()
        finally:
            db.close()

    async def _finish_catchup(user_id: str, login: str, since: datetime) -> None:
        """断开期间的成交已补完：把余额刷成最新，再撤掉「待补」标记。先后不能反，否则对账会拿旧余额
        去对新成交。读不到余额就留着标记，下一轮再来。
        The gap has been scanned: refresh the balance, then clear the marker. In that order, or the
        reconcile would weigh a stale balance against the new deals."""
        acc = await gw_get_account(int(login))
        if acc is None:
            return
        bal = await run_in_threadpool(_save_account_funds, user_id, login, acc)
        if bal is None:
            return
        known_balances[login] = bal
        await run_in_threadpool(_clear_catchup, user_id, login, since)
        catchup.pop((user_id, login), None)
        logger.info("Gateway 断开期间的成交已补完 login=%s 起点=%s", login, since)

    def _maybe_catch_up() -> None:
        """刚重新绑定的账号：不等用户在线或有成交，后台马上补扫；失败的每分钟再试。
        Start the catch-up for re-bound accounts right away; failures retry every minute."""
        now = time.monotonic()
        for key in list(catchup):
            if (key not in deals_in_flight
                    and now - last_catchup.get(key, float("-inf")) >= GATEWAY_WIDE_SCAN_MIN_INTERVAL):
                last_catchup[key] = now
                last_wide_scan.pop(key, None)
                _spawn(_scan_deals(*key))

    async def _scan_deals(user_id: str, login: str, use_prefetch: bool = False) -> None:
        """拉取并入库一个账号的平仓明细。

        快拍（收到成交事件，即时）与慢拍（定时兜底）共用这一份实现——两处各写一遍
        必然长歪，而这段代码里藏着好几个来之不易的细节：`to` 要往后留一天余量、
        首扫用 7 天宽窗补空档、归属不匹配时降到 debug 免得刷屏。

        `deals_in_flight` 防止同一账号被并发扫两次：快拍 0.25 秒一拍，慢拍 2 秒
        一拍，收到事件时两边可能撞在一起。重复扫描不会写坏数据（唯一约束会去重），
        但会白白多打一次 Manager API 往返，而"减少往返"正是本次改造的目的之一。

        Shared by the fast path (deal event just arrived) and the slow fallback
        timer. One implementation, because this block carries several hard-won
        details: the one-day pad on `to`, the 7-day first-scan window, the debug-level
        log when attribution doesn't match. `deals_in_flight` stops the 0.25s pump and
        the 2s tick from scanning the same login at once — harmless for data (the
        unique constraint dedupes) but a wasted round trip, and cutting round trips
        is half the point of this change.
        """
        key = (user_id, login)
        if key in deals_in_flight:
            return
        deals_in_flight.add(key)
        since = catchup.get(key)
        try:
            last_deals_scan[key] = time.monotonic()
            first_scan = key not in scanned_once
            scanned_once.add(key)
            # 本次窗口的终点（墙钟）。成功才记进 last_deals_ok，下一次从这里接着回看。
            # Wall-clock end of this window; recorded in last_deals_ok only on success.
            started = time.time()
            lookback = _deals_lookback(key, first_scan, started)
            if since is not None:
                # 断开期间的成交整段补，可能超过 7 天 / the whole unlinked gap, possibly over 7 days
                gap = int(started - _utc_ts(since)) + GATEWAY_DEALS_GAP_MARGIN
                lookback = max(lookback, min(gap, GATEWAY_DEALS_DEEP_BACKFILL_SECONDS))
            if not first_scan and lookback > GATEWAY_DEALS_LOOKBACK_SECONDS:
                now_mono = time.monotonic()
                prev_wide = last_wide_scan.get(key)
                if prev_wide is not None and now_mono - prev_wide < GATEWAY_WIDE_SCAN_MIN_INTERVAL:
                    return
                last_wide_scan[key] = now_mono
            # to 往后留一天余量：MT5 服务器时区常领先 UTC，按
            # 「现在」截断会把刚成交的记录切掉。
            # Pad `to` by a day: MT5 server time often runs ahead
            # of UTC, and cutting at "now" would drop fresh deals.
            to_unix = int(time.time()) + 86400
            # from 同理：服务器时钟落后 UTC（负偏移）时，刚平的单在服务器参照系
            # 里"更早"，窗口起点要再往前让出这段。
            # Likewise `from`: with a server clock behind UTC (negative offset) a
            # fresh close sits "earlier" in the server frame, so the start moves back.
            # 只有定时兜底扫描（use_prefetch）且不是首扫时才用慢拍开头批量取回的成交：
            # 事件触发的扫描要的是刚发生的那一笔，不能吃几秒前的预取结果。
            # Only the timed fallback scan of a non-first scan uses the tick's batch result;
            # event-triggered scans want the deal that just happened, not a seconds-old fetch.
            # 预取用的是 15 分钟常规窗口；需要更宽的窗口（离上次成功扫描太久）就不能吃它。
            # The prefetch used the 15-min window; a wider gap must not consume it.
            pre_deals = (
                _take_prefetch("deals", login)
                if (use_prefetch and not first_scan and lookback <= GATEWAY_DEALS_LOOKBACK_SECONDS)
                else None
            )
            if pre_deals is not None:
                deals, derr = pre_deals
                # 预取是这一拍开头取的，窗口终点往前让出它的最大年龄。
                # The prefetch ran at the start of the tick; back the end off by its max age.
                started -= GATEWAY_PREFETCH_MAX_AGE
            else:
                if first_scan and await run_in_threadpool(_needs_deep_backfill, user_id, login):
                    lookback = GATEWAY_DEALS_DEEP_BACKFILL_SECONDS
                    logger.info("Gateway 平仓明细一次性回扫近一年补齐 MT5 字段 login=%s", login)
                from_unix = int(time.time()) - lookback - int(max(0.0, -cached_server_offset(login)))
                deals, derr = await gw_get_deals(int(login), from_unix, to_unix)
            if derr:
                if derr == "read_busy":
                    logger.debug("Gateway 成交历史读取跳过(read_busy) login=%s", login)
                else:
                    logger.warning("Gateway 成交历史读取失败 login=%s: %s", login, derr)
            elif deals:
                n = await run_in_threadpool(
                    _save_closed_trades, user_id, login, deals
                )
                if n:
                    logger.info(
                        "Gateway 平仓明细入库 login=%s 新增=%d", login, n
                    )
                    # 平仓行入库的同时把余额也刷一次。成交事件不管用户在不在线都扫，
                    # 资金刷新却只跑在线 / 自动仓管用户：离线用户的平仓行进了库、余额
                    # 还停在旧值，榜单对账就把这笔盈亏的差额记成入金 / 出金，用户回来
                    # 余额一刷又记一笔反向的——限额比赛（本金必须正好 N）因此整行掉榜。
                    # Refresh funds together with the new close rows. Deal events are
                    # scanned for offline users too, but the funds refresh only runs for
                    # watched users, so the board reconcile used to see fresh closes
                    # against a stale balance and book the P/L as a deposit/withdrawal.
                    try:
                        acc_rsp = await gw_get_account(int(login))
                        if acc_rsp is not None:
                            last_account_refresh[key] = time.monotonic()
                            bal = await run_in_threadpool(
                                _save_account_funds, user_id, login, acc_rsp
                            )
                            if bal is not None:
                                known_balances[login] = bal
                    except Exception:
                        logger.exception("gateway 平仓后余额刷新失败 login=%s", login)
                    # 立刻通知前端重拉，别等它自己的 45 秒轮询
                    await manager.push_to_client(
                        user_id, {"type": "CLOSED_TRADE_NEW"}
                    )
                else:
                    # 窗口里有成交却一条都没入库，通常是归属判定
                    # 没认出来（comment 前缀与 gateway.ini 不一致，
                    # 或该仓位不是本平台开的）。debug 级别以免刷屏，
                    # 但排查时能一眼看出是"读到了但被过滤掉"。
                    logger.debug(
                        "Gateway 成交 %d 条但无新增平仓明细 login=%s"
                        "（已去重或归属不匹配）", len(deals), login,
                    )
            # 读取成功且入库没抛：这段窗口已覆盖，下一次从这里接着回看。
            # Read succeeded and the save didn't raise: the window is covered.
            if not derr:
                last_deals_ok[key] = max(last_deals_ok.get(key, 0.0), started)
                if deals:
                    await _fetch_openings(user_id, login, deals, to_unix)
                if since is not None:
                    await _finish_catchup(user_id, login, since)
        except Exception:
            logger.exception("gateway closed-trade scan failed (login=%s)", login)
        finally:
            deals_in_flight.discard(key)

    def _note_funds(login: str, rsp, rows: list[dict]) -> None:
        """记下本拍的资金与 adj（见 known_funds）。/ Record this tick's funds and adj."""
        floating = 0.0
        for r in rows:
            v = r.get("profit")
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                floating += float(v)
        balance = float(rsp.balance or 0.0)
        equity = float(rsp.equity or 0.0)
        known_funds[login] = {
            "balance": round(balance, 2),
            "equity": round(equity, 2),
            "margin": round(float(rsp.margin or 0.0), 2),
            "adj": round(equity - balance - floating, 2),
        }

    async def _push_user_snapshot(user_id: str, logins: list[str]) -> None:
        """读该用户全部 gateway 账号的持仓并推一次完整快照。

        必须推「全部账号」而不是只推出事件的那个：POSITIONS 消息的语义是该用户
        的完整持仓快照，只推一个账号会让前端把其他账号的持仓行清掉。
        Must push all accounts, not just the one that fired: the POSITIONS message
        is a whole-user snapshot, so a partial push would wipe the other accounts.
        """
        # 即时读（priority + 短重试，2026-11-11）：以前用周期读的接口，网关查询通道被
        # 周期读占满时回 read_busy，这次即时推送就整次放弃、等慢拍——"成交了但仓位几秒
        # 后才出现"就是这么来的。多账号并发读，不再逐个串行。
        # Priority reads with a short retry (2026-11-11): the plain read got read_busy
        # whenever the query channels were saturated and the instant push was dropped.
        # Logins are read concurrently instead of one by one.
        started = time.time()
        for lg in logins:
            last_positions_read[lg] = time.monotonic()
        results = await asyncio.gather(
            *(read_positions_priority(lg) for lg in logins), return_exceptions=True
        )
        data: list[dict] = []
        for lg, res in zip(logins, results):
            if isinstance(res, BaseException) or not res[1]:
                # 某个账号读失败：放弃这次即时推送，交给慢拍。
                # 硬推一个不完整的快照会让前端短暂丢行，比晚一点更糟。
                return
            rows = res[0]
            if rows:
                known_flat.discard(lg)
            else:
                known_flat.add(lg)
            data.extend(rows)

        await mark_platform_rows(user_id, data)
        # 先记时间戳再推（见 gateway_snapshot.push_positions_now）。/ Stamp before pushing.
        await asyncio.to_thread(record_priority_read, user_id, started)
        await manager.push_positions(user_id, data, source="gateway")

        # 平仓那一刻余额已经变了。这里顺手把已知余额再推一次，让账户卡片的
        # 余额和持仓表的浮盈在同一条消息序列里更新，不会出现「新浮盈 + 旧余额」。
        # 余额的真实刷新仍由慢拍的 15 秒节流负责，这里只是不让它落后于持仓。
        mine = {lg: known_balances[lg] for lg in logins if lg in known_balances}
        if mine:
            await push_balances_if_changed(user_id, mine)

    def _skips_flat(login: str, now: float) -> bool:
        """已确认空仓且订阅活着、又没到定期复查时间：这一拍不读持仓。
        _process_user 与批量预取共用，免得两边对「读不读」的判断出现分歧。
        Known flat, subscription alive, recheck not due: skip the read. Shared by
        _process_user and the batch prefetch so they never disagree on what gets read."""
        return bool(
            subscription_state["alive"]
            and login in known_flat
            and now - last_positions_read.get(login, 0.0) < GATEWAY_FLAT_RECHECK_INTERVAL
        )

    async def _note_positions_unavailable(user_id: str, now: float) -> None:
        """这一拍该用户的持仓没读到：连续读不到够久就推 POSITIONS_STATUS unavailable，
        之后每 GATEWAY_POSITIONS_STATUS_REPEAT 秒重推一次（新打开的页面也能收到）。
        This tick's position read failed: once it has kept failing long enough, push
        POSITIONS_STATUS unavailable, repeated every GATEWAY_POSITIONS_STATUS_REPEAT seconds."""
        since, last_fail = positions_fail_since.get(user_id, (now, now))
        # 上一次失败已经是很久以前（用户中途离线、过会儿又连上）：重新计时，免得一次偶发
        # read_busy 就直接亮横幅。/ Restart the clock after a long gap (e.g. the user went away).
        if now - last_fail > 30.0:
            since = now
        positions_fail_since[user_id] = (since, now)
        if now - since < GATEWAY_POSITIONS_UNAVAILABLE_AFTER:
            return
        last = positions_unavailable.get(user_id)
        if last is not None and now - last < GATEWAY_POSITIONS_STATUS_REPEAT:
            return
        positions_unavailable[user_id] = now
        if last is None:
            logger.warning("Gateway 持仓连续 %.0f 秒读不到，已通知页面 user=%s", now - since, user_id)
        try:
            await manager.push_to_client(
                user_id, {"type": "POSITIONS_STATUS", "source": "gateway", "state": "unavailable"}
            )
        except Exception:
            logger.debug("POSITIONS_STATUS 推送失败 user=%s", user_id, exc_info=True)

    async def _note_positions_ok(user_id: str) -> None:
        """这一拍读成功：清掉失败计时；之前告诉过页面读不到的，推一次 ok 收回。
        A successful tick: reset the failure clock and, if the page was told
        "unavailable", send one "ok"."""
        positions_fail_since.pop(user_id, None)
        if positions_unavailable.pop(user_id, None) is None:
            return
        logger.info("Gateway 持仓读取已恢复 user=%s", user_id)
        try:
            await manager.push_to_client(
                user_id, {"type": "POSITIONS_STATUS", "source": "gateway", "state": "ok"}
            )
        except Exception:
            logger.debug("POSITIONS_STATUS 推送失败 user=%s", user_id, exc_info=True)

    async def _prefetch_batches(pairs: list[tuple[str, list[str]]]) -> None:
        """慢拍开头：把本拍要读的持仓 / 资金 / 常规窗口成交各用一次批量调用取回。

        只决定「预取哪些」，不改变任何处理逻辑：判断条件与 _process_user 逐项同源
        （_skips_flat、last_account_refresh、last_deals_scan、scanned_once）。任何一块
        批量失败或某个账号没命中，就是缓存里没有它，_process_user 照旧逐人读。
        另有一道保险：批量说「空仓」而该账号之前不是已确认空仓时不采信，交给逐人读复核——
        批量接口的语义没有在线上实测过，「凭空少了持仓」是这类改动最坏的后果。
        首扫 / 深回扫的账号（不在 scanned_once）不进批量：它们各自有不同的回看窗口。
        Decides only *what* to prefetch — the conditions mirror _process_user's — and changes
        no handling. A failed chunk or a login without a hit just isn't cached, so the
        per-login read runs as before. One more guard: an empty result for a login not
        already known flat is not trusted and is re-read individually — batch semantics
        have not been observed live, and positions vanishing is the worst outcome.
        Logins still on their first / deep scan stay out (each has its own window).
        """
        now = time.monotonic()

        logins: list[str] = []
        keys: list[tuple[str, str]] = []
        for uid, lgs in pairs:
            for lg in lgs:
                keys.append((uid, lg))
                if lg not in logins:
                    logins.append(lg)

        scan_interval = (
            GATEWAY_DEALS_SCAN_INTERVAL_SUBSCRIBED
            if deal_subscription_state["alive"]
            else GATEWAY_DEALS_SCAN_INTERVAL
        )
        wall = time.time()
        pos_logins = [lg for lg in logins if not _skips_flat(lg, now)]
        # 节流按 (用户, 账号) 计；同一 login 只要有一个绑定用户到点就预取一次。
        # Throttles are per (user, login); a login is prefetched if any bound user is due.
        acc_set: set[str] = set()
        deal_set: set[str] = set()
        for key in keys:
            lg = key[1]
            if now - last_account_refresh.get(key, 0.0) >= GATEWAY_ACCOUNT_REFRESH_INTERVAL:
                acc_set.add(lg)
            if (
                key in scanned_once
                and key not in deals_in_flight
                and now - last_deals_scan.get(key, 0.0) >= scan_interval
                and _deals_lookback(key, False, wall) <= GATEWAY_DEALS_LOOKBACK_SECONDS
            ):
                deal_set.add(lg)
        acc_logins = [lg for lg in logins if lg in acc_set]
        deal_logins = [lg for lg in logins if lg in deal_set]

        async def _safe(coro):
            try:
                return await coro
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("gateway 批量预取异常，本拍退回逐人读取")
                return None

        async def _positions():
            if not pos_logins:
                return None
            return await _safe(gw_get_positions_batch([int(x) for x in pos_logins]))

        async def _accounts():
            if not acc_logins:
                return None
            return await _safe(gw_get_accounts_batch([int(x) for x in acc_logins]))

        async def _deals():
            # 窗口起点按各账号自己的服务器时区偏移不同，按偏移分组，同组一次批量。
            # Window start depends on each login's server offset; one batch per offset group.
            if not deal_logins:
                return None
            groups: dict[int, list[str]] = {}
            for lg in deal_logins:
                extra = int(max(0.0, -cached_server_offset(lg)))
                groups.setdefault(extra, []).append(lg)
            merged: dict[str, tuple[list, str]] = {}
            to_unix = int(time.time()) + 86400
            for extra, lgs in groups.items():
                from_unix = int(time.time()) - GATEWAY_DEALS_LOOKBACK_SECONDS - extra
                got = await _safe(gw_get_deals_batch([int(x) for x in lgs], from_unix, to_unix))
                if got is None:
                    continue
                for lg, val in got.items():
                    merged[str(lg)] = val
            return merged

        pos_res, acc_res, deal_res = await asyncio.gather(_positions(), _accounts(), _deals())
        stamp = time.monotonic()

        if pos_res:
            for lg_int, (plist, err) in pos_res.items():
                lg = str(lg_int)
                if err:
                    continue  # 逐人读会重读并记日志 / the per-login read retries and logs
                rows, _ok = _position_rows(lg, plist, "")
                if not rows and lg not in known_flat:
                    continue
                prefetch["pos"][lg] = (stamp, rows)
        if acc_res:
            for lg_int, acc in acc_res.items():
                if acc is not None:
                    prefetch["acc"][str(lg_int)] = (stamp, acc)
        if deal_res:
            for lg, (dlist, err) in deal_res.items():
                if not err:
                    prefetch["deals"][lg] = (stamp, (dlist, ""))

    async def _push_tick_positions(user_id: str, data: list[dict], read_wall: float) -> None:
        """推这一拍的完整持仓快照 / push this tick's full positions snapshot."""
        await _note_positions_ok(user_id)
        await mark_platform_rows(user_id, data)

        # 与 /bridge/positions 走同一个方法：缓存快照 + 附带按 login 汇总的
        # 浮动盈亏 + 跳过重复推送。gateway 的资金刷新是 15 秒一次，光靠它
        # 账户卡片会明显滞后于持仓表。
        # Same path as /bridge/positions: cache the snapshot, attach per-login
        # floating P/L, skip unchanged ticks. The gateway funds refresh runs
        # every 15s, which would leave the account card behind.
        #
        # 这一拍的读若早于最近一次即时快照（成交 / 开平仓事件后推的那帧），手里的数据
        # 可能是成交前的：不推，免得刚出现的仓位被盖掉又冒出来。下一拍照常推。
        # If this tick's read began before the latest instant snapshot (pushed right
        # after a fill or position event), the data may predate the fill: skip the
        # push so the new position doesn't flicker out. The next tick pushes as usual.
        tickets = frozenset((str(r.get("login")), r.get("ticket")) for r in data)
        changed = last_tick_tickets.get(user_id) != tickets
        if await asyncio.to_thread(claim_periodic_push, user_id, read_wall, changed):
            last_tick_tickets[user_id] = tickets
            await manager.push_positions(user_id, data, source="gateway")

    async def _refresh_funds(user_id: str, logins: list[str], now: float) -> dict[str, object]:
        """刷新到点账号的资金并写库，返回 账号 -> 读回的资金。
        Refresh and persist funds for logins that are due; returns login -> funds read."""
        fresh_acc: dict[str, object] = {}
        for login in logins:
            # --- 账号资金刷新（低频）---
            if now - last_account_refresh.get((user_id, login), 0.0) >= GATEWAY_ACCOUNT_REFRESH_INTERVAL:
                last_account_refresh[(user_id, login)] = now
                try:
                    acc_rsp = _take_prefetch("acc", login)
                    if acc_rsp is None:
                        acc_rsp = await gw_get_account(int(login))
                    _note_funds_read(login, acc_rsp is not None)
                    if acc_rsp is not None:
                        bal = await run_in_threadpool(
                            _save_account_funds, user_id, login, acc_rsp
                        )
                        if bal is not None:
                            known_balances[login] = bal
                            fresh_acc[login] = acc_rsp
                except Exception:
                    logger.exception("gateway account refresh failed (login=%s)", login)
        return fresh_acc

    async def _scan_deals_if_due(user_id: str, login: str, now: float) -> None:
        # --- 平仓明细扫描（兜底节奏）---
        # 成交订阅可用时放宽到 15 秒：此时发现平仓的主路径是快拍里的
        # /deal-events 即时触发，这条定时扫描只负责兜底（事件丢了/读失败）。
        # 订阅不可用则回落到 3 秒，与改造前完全一致。
        # Relaxed to 15s while the deal subscription is alive: discovery then
        # happens in the event pump and this timer is only a safety net.
        # Falls back to 3s when unsubscribed, exactly as before.
        scan_interval = (
            GATEWAY_DEALS_SCAN_INTERVAL_SUBSCRIBED
            if deal_subscription_state["alive"]
            else GATEWAY_DEALS_SCAN_INTERVAL
        )
        if now - last_deals_scan.get((user_id, login), 0.0) >= scan_interval:
            await _scan_deals(user_id, login, use_prefetch=True)

    async def _after_positions(
        user_id: str, logins: list[str], data: list[dict], fresh_acc: dict[str, object]
    ) -> None:
        """持仓推完、资金刷完之后的步骤：推资金、对账、自动仓管。
        Steps after the positions push and funds refresh: push funds, reconcile, auto-manage."""
        # 余额变化时推 ACCOUNTS_STATUS，让账户卡片不必等前端 5 秒轮询。
        # 用只管余额的那个函数：gateway 账号没有心跳，不能参与在线状态判定。
        # Push ACCOUNTS_STATUS on balance changes so the account card doesn't
        # wait for the frontend's 5s poll. Uses the balance-only helper since
        # gateway accounts have no heartbeat and must not affect liveness.
        mine = {lg: known_balances[lg] for lg in logins if lg in known_balances}
        if mine:
            await push_balances_if_changed(user_id, mine)

        # 资金一刷新就推 ACCOUNT_FUNDS（约 15 秒一次，开平仓后下一拍提前刷）。不去重：
        # 新连上的页面最多等一个刷新周期就能拿到 adj。
        # Push ACCOUNT_FUNDS whenever funds were refreshed (~15s, sooner after an open or
        # close). Not de-duplicated, so a freshly connected page gets adj within one cycle.
        if fresh_acc:
            funds = {lg: known_funds[lg] for lg in logins if lg in known_funds}
            if funds:
                await manager.push_to_client(user_id, {"type": "ACCOUNT_FUNDS", "data": funds})

        # 与 /bridge/positions 保持一致：驱动胜率对账与自动仓管。
        # 任一步失败都不影响持仓推送本身。
        try:
            await run_in_threadpool(_reconcile_sync, user_id, data)
        except Exception:
            logger.exception("gateway position reconciliation failed (user=%s)", user_id)

        # 自动仓管挪到名额之外跑（见 auto_manage_in_flight）。上一份还没结束就跳过
        # 这一拍：下一拍拿到的是更新的持仓，由它来评估。
        # Auto-management runs outside the slot (see auto_manage_in_flight). If the
        # previous pass is still running, skip this tick; the next one evaluates
        # fresher positions anyway.
        #
        # 网关断线兜底读来的持仓（rows_are_stale）不拿来跑自动仓管：仓位是真的，但现价 /
        # 浮盈可能停在旧值，按它移止损、保本会做出错误动作。等实时数据回来再评估。
        # Rows from the gateway's outage fallback are kept out: the positions are real but
        # price / profit may be frozen, and acting on them could move stops wrongly.
        if user_id not in auto_manage_in_flight and not rows_are_stale(data):
            auto_manage_in_flight.add(user_id)
            _spawn(_run_auto_manage(user_id, data))

    async def _process_user(user_id: str, logins: list[str]) -> None:
        """处理单个用户：拉持仓、推送，再刷资金、对账、自动仓管，最后扫平仓和挂单。

        持仓排最前：资金要写库、平仓扫描可能回看几天，以前都挡在持仓推送前面。
        Handle one user: fetch and push positions, then refresh funds, reconcile and
        auto-manage, and scan closes and pending orders last. Positions go first because the funds write and
        the close scan (which may look back days) used to hold them up.

        用户之间互不相关，所以这一层可以并发跑；但单个用户内部仍保持串行 ——
        资金刷新和平仓扫描共用节流时间戳，并发会让节流失效。
        Users are independent so this runs concurrently, but a single user's steps
        stay serial: the funds refresh and close scan share throttle timestamps.
        """
        # 进来时就记下本拍的读开始时刻：卡住的用户跑进下一拍也还按自己那拍比。
        # Captured on entry so a user that runs late still compares against its own tick.
        read_wall = tick_wall["at"]
        async with sem:
            now = time.monotonic()
            data: list[dict] = []
            failed = False
            # 本拍读到的各账号持仓行，刷完资金后拿来算 adj。
            # This tick's rows per login, used for adj once funds are refreshed.
            rows_by_login: dict[str, list[dict]] = {}
            for login in logins:
                # 已确认空仓的账号跳过：没有持仓就没有浮盈要刷，这一次 MT5 往返
                # 纯属浪费。安全性靠两点保证：
                #   1. 只有真的轮询到空列表才会进这个集合（不是猜的）
                #   2. 只在订阅活着时才敢跳过 —— 仓位再出现时会有 ADD 事件把它
                #      移出集合。订阅挂了就把集合清空，退回全量轮询。
                # 所以最坏情况是多轮询几次，不会漏掉持仓。
                #
                # Skip accounts known to be flat: no positions means no P/L to
                # refresh. Safe because entries come only from an actual empty
                # poll, and only while the subscription is alive to re-add them
                # via ADD events. Worst case is redundant polling, never a miss.
                #
                # 例外是定期复查（GATEWAY_FLAT_RECHECK_INTERVAL）：ADD 事件是会丢的，
                # 丢了一条就不能让这个账号永远被跳过。
                # Except for the periodic recheck: ADD events can be lost, and one lost
                # event must not hide the account forever.
                if _skips_flat(login, now):
                    rows_by_login[login] = []
                    continue

                last_positions_read[login] = now
                pre_rows = _take_prefetch("pos", login)
                if pre_rows is not None:
                    rows, ok = pre_rows, True
                else:
                    try:
                        rows, ok = await _read_positions(login)
                    except Exception:
                        # 当读失败处理：资金刷新与平仓扫描排在后面，不能跟着丢。
                        # Treat as a failed read; the funds refresh and close scan below must still run.
                        logger.exception("gateway positions read failed (login=%s)", login)
                        rows, ok = [], False
                if not ok:
                    # 读失败就放弃整轮推送，与快拍保持一致（见 _push_user_snapshot）。
                    # 只 continue 会把该账号的持仓从 data 里漏掉，然后照样推出去，
                    # 前端是整表替换 —— 单账号用户会直接看到持仓表清空，下一拍
                    # 又恢复。晚 2 秒更新远好过让仓位凭空消失一下。
                    #
                    # Abandon the whole push when a read fails, matching the fast
                    # tick. Skipping just this login would still push the rest as a
                    # complete snapshot, and the frontend replaces wholesale — a
                    # single-account user would watch their positions vanish and
                    # come back. Being 2s stale beats flickering.
                    failed = True
                    break

                # 标记空仓：下轮慢拍可以跳过（前提是订阅活着）
                if rows:
                    known_flat.discard(login)
                else:
                    known_flat.add(login)

                rows_by_login[login] = rows
                data.extend(rows)

            # 本轮有账号读失败：data 不是完整快照，推它会让前端丢行。下游的
            # mark_positions_seen 也吃这个 data 做胜率对账与自动仓管，喂残缺
            # 数据可能被当成"仓位已消失"，所以整轮一起跳过，等下一拍。
            #
            # A failed read means `data` is not a full snapshot. Besides the
            # flicker, mark_positions_seen consumes it for reconciliation and auto
            # position management, where a missing row could read as "closed".
            # Skip the whole round and let the next tick handle it.
            pushed = False
            if failed:
                await _note_positions_unavailable(user_id, now)
            else:
                try:
                    await _push_tick_positions(user_id, data, read_wall)
                    pushed = True
                except Exception:
                    # 推送失败不能连累下面的资金刷新与平仓扫描。
                    # A failed push must not cost the funds refresh and close scan below.
                    logger.exception("gateway positions push failed (user=%s)", user_id)

            # 资金刷新要在自动仓管之前：改密撤销就在这一步判定（见 _save_account_funds）。
            # Funds before auto-management: password-change revocation is decided in this step.
            fresh_acc = await _refresh_funds(user_id, logins, now)
            for login, acc in fresh_acc.items():
                if login in rows_by_login:
                    _note_funds(login, acc, rows_by_login[login])

            if pushed:
                try:
                    await _after_positions(user_id, logins, data, fresh_acc)
                except Exception:
                    logger.exception("gateway post-positions step failed (user=%s)", user_id)

            for login in logins:
                await _scan_deals_if_due(user_id, login, now)

            # --- 挂单快照 ---
            # 单独一趟、单独节奏，不搭持仓那趟车：上面的循环会跳过"已确认空仓"的
            # 账号，而空仓账号照样可以挂着单——搭车会让这些账号的挂单永远读不到。
            # A separate pass on its own cadence: the loop above skips accounts known
            # to be flat, yet a flat account can still hold pending orders.
            if pushed and now - last_pending_scan.get(user_id, 0.0) >= GATEWAY_PENDING_INTERVAL:
                last_pending_scan[user_id] = now
                await push_gateway_pending_orders(user_id, logins, skip_known_empty=True)

    async def _run_user(user_id: str, logins: list[str]) -> None:
        """慢拍里一个用户的任务：跑完（或失败）才清掉在飞标记。
        One user's slow-tick task; the in-flight mark clears only when it ends."""
        try:
            await _process_user(user_id, logins)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("gateway user tick failed (user=%s)", user_id)
        finally:
            users_in_flight.discard(user_id)

    def _accounts_by_user(pairs: list[tuple[str, str]]) -> dict[str, list[str]]:
        """(user_id, login) 列表聚合成 user_id -> [login]。

        前端的 POSITIONS 消息是「该用户全部持仓」的快照，所以必须按用户聚合后
        一次推完，不能每账号推一次。
        """
        out: dict[str, list[str]] = {}
        for user_id, login in pairs:
            out.setdefault(user_id, []).append(login)
        return out

    async def _event_pump() -> None:
        """快拍：把 gateway 订阅积压的开平仓事件取走并立即推送。

        这个循环与慢拍并行跑。它每 0.25 秒只发一个 HTTP 请求（GET
        /position-events），成本与用户数无关 —— gateway 那端只是读内存队列。
        只有真的收到事件时才会去读持仓，所以空闲时的开销就是一个空响应。

        The fast tick, running alongside the slow one. One HTTP call every 250ms
        regardless of user count: the gateway just drains an in-memory queue.
        Positions are only read when an event actually arrives.
        """
        lease = EventQueueLease()
        try:
            await _event_pump_body(lease)
        finally:
            # 关服或换主时把消费权交回去，接手的 worker 不必等满 TTL。
            # Hand the lease back so a successor need not wait out the TTL.
            await lease.release()

    async def _event_pump_body(lease: "EventQueueLease") -> None:
        while True:
            try:
                # 消费权：这两个队列是破坏性读取，全后端只能有一个消费者（见
                # EventQueueLease）。拿不到就睡一个续期周期——不是 0.25 秒空转，
                # 那会在非 leader 的每个 worker 上白烧 CPU 与日志。
                # The queues are destructive reads with exactly one allowed
                # consumer. Without the lease, idle for a full renew period
                # rather than spinning at 250ms on every non-leader worker.
                if not await lease.acquire():
                    await asyncio.sleep(GATEWAY_EVENTS_LOCK_RENEW)
                    continue

                # 没有人在看就不必拉。事件会积在 gateway 的队列里（满了丢最老的），
                # 但那不影响正确性：事件只是「去读一次持仓」的触发器，重新有人
                # 连上时拉到积压事件，照样会推一次完整快照。
                # Nobody watching means nothing to push. Events pile up in the
                # gateway queue (oldest dropped when full), which is harmless:
                # they're just triggers to re-read positions, and the snapshot
                # pushed on reconnect is complete regardless.
                #
                # 但成交队列照拉：平仓明细不管用户在不在线都要落库（见下面的成交事件
                # 处理），而离线资金兜底照样每 5 分钟刷余额。以前没人在线时两个队列都不拉，
                # 积压的成交事件要等有人连上才处理，那时常规窗口只回看 15 分钟、队列满了
                # 还丢最老的——离线期间的平仓漏掉，余额却已刷新，对账就记成入金 / 出金。
                # The deal queue is still drained: closed trades are persisted whether
                # or not anyone is online, while the offline funds sweep keeps moving
                # balances. Skipping it left offline closes to a 15-min window (or a
                # dropped event) once someone reconnected — booked as cash flows.
                polled = None
                if GATEWAY_EVENT_STREAM_ENABLED and events_stream_available():
                    polled = await _poll_event_stream()

                if polled is not None:
                    events, subscribed = polled.position_events, polled.subscribed
                    deal_logins, deal_subscribed = polled.deal_logins, polled.deal_subscribed
                    if polled.resync:
                        # 中间可能漏了事件：空仓集合不再可信，慢拍全量重读一遍。
                        # Events may have been missed: distrust known_flat, re-read all.
                        known_flat.clear()
                    for r in polled.resolved:
                        logger.info(
                            "Gateway 事后核对出结论 login=%s %s clientOrderId=%s -> %s",
                            r.get("login"), r.get("kind"), r.get("clientOrderId"), r.get("resolved"),
                        )
                elif not await manager.connected_user_ids_async():
                    events, subscribed = [], subscription_state["alive"]
                    deal_logins, deal_subscribed = await drain_deal_events()
                else:
                    # 两个队列并发取：两次 GET 互不依赖（各自吞掉自己的异常、返回空），
                    # 结果都拿到之后才开始处理，处理顺序（先持仓事件、后成交）与串行时
                    # 完全相同——并发的只是两次网络往返，每拍省下一个 RTT。
                    # Drain both queues concurrently: the two GETs are independent (each
                    # swallows its own errors) and nothing is processed until both are
                    # back, so handling order is exactly as before — only the two round
                    # trips overlap, saving one RTT per tick.
                    (events, subscribed), (deal_logins, deal_subscribed) = await asyncio.gather(
                        drain_position_events(), drain_deal_events())

                if deal_subscribed != deal_subscription_state["alive"]:
                    deal_subscription_state["alive"] = deal_subscribed
                    if deal_subscribed:
                        logger.info(
                            "Gateway 成交订阅可用：平仓即时入库，兜底扫描放宽至 %.0f 秒",
                            GATEWAY_DEALS_SCAN_INTERVAL_SUBSCRIBED,
                        )
                    else:
                        logger.warning(
                            "Gateway 成交订阅不可用：兜底扫描回落至 %.0f 秒",
                            GATEWAY_DEALS_SCAN_INTERVAL,
                        )

                # 订阅状态翻转要处理：订阅刚掉线时，known_flat 里的信息不再可信
                # （仓位可能在断线期间开出来而没有事件），必须清空退回全量轮询。
                if subscribed != subscription_state["alive"]:
                    subscription_state["alive"] = subscribed
                    if subscribed:
                        logger.info("Gateway 持仓订阅可用：开平仓将即时推送")
                    else:
                        logger.warning("Gateway 持仓订阅不可用：退回轮询模式")
                        known_flat.clear()

                if events or deal_logins:
                    # 事件里带的是 login，要反查它属于哪个用户才知道推给谁。
                    pairs = await run_in_threadpool(_gateway_accounts)
                    # 一个 login 可能绑在多个用户名下（`_gateway_accounts` 返回的就是
                    # 多对多的 (user_id, login) 对），所以这里必须是 login → 用户**列表**。
                    #
                    # 原来是 `{lg: uid for uid, lg in pairs}`：同一个 login 的多条记录
                    # 互相覆盖，只有最后一个用户留得下来。后果是另外那些用户拿不到即时
                    # 持仓快照（要等慢拍），平仓明细也不会被即时扫描落库——而这两件事
                    # 恰恰是这段事件泵存在的理由。
                    #
                    # A login can be bound to several users (`_gateway_accounts`
                    # returns many-to-many pairs), so this maps login → list of users.
                    # The old dict comprehension let later rows overwrite earlier ones,
                    # keeping only one user per login: everyone else missed the instant
                    # position snapshot and the immediate closed-trade scan, which are
                    # the entire point of this event pump.
                    owner: dict[str, list[str]] = {}
                    for uid, lg in pairs:
                        owner.setdefault(str(lg), []).append(uid)
                    by_user = _accounts_by_user(pairs)
                    connected = set(await manager.connected_user_ids_async())

                    # 一个用户可能在同一批事件里出现多次（同时开两笔、或开+平），
                    # 但快照推一次就够了，按用户去重避免重复读持仓。
                    # A user can appear several times in one batch, but one
                    # snapshot suffices — dedupe to avoid re-reading positions.
                    affected: set[str] = set()
                    for e in events:
                        login = str(e.login)
                        uids = owner.get(login)
                        if not uids:
                            # 不是本平台管理的账号（同一 MT5 服务器上的其他账号
                            # 也会触发回调），忽略。
                            continue
                        # ADD 说明这个账号现在有仓，先把它从空仓集合里拿出来，
                        # 免得慢拍在下一次读取前一直跳过它。
                        if e.action == "add":
                            known_flat.discard(login)
                        # 开仓 / 平仓改变了余额与已用保证金：让下一拍慢拍（≤2 秒）就刷资金，
                        # 别等满 15 秒——不然保证金比例和净值的修正项会落后一截。
                        # An open or close moves balance and margin: refresh funds on the
                        # next slow tick (≤2s) rather than waiting out the 15s throttle.
                        if e.action in ("add", "delete"):
                            for uid in uids:
                                last_account_refresh.pop((uid, login), None)
                            # 事件之前预取的资金已过时，不能再拿来写库。
                            # Funds prefetched before the event are stale; don't persist them.
                            prefetch["acc"].pop(login, None)
                        # 绑了这个 login 的每个在线用户都要收到快照，不能只推一个。
                        # Every online user bound to this login gets the snapshot.
                        affected.update(uid for uid in uids if uid in connected)

                    # 成交事件：立刻去拉这个账号的平仓明细，不等兜底扫描。
                    # 这是本条改造的核心——平仓从「最多等 3 秒被扫到」变成
                    # 「事件到达即拉」，端到端降到 1 秒以内。
                    #
                    # 与持仓事件一样要过滤非本平台账号：成交订阅是**服务器级**的，
                    # 同一台 MT5 上其他券商客户的成交也会回调进来。
                    #
                    # 不管用户当前在不在线都扫：平仓明细是要落库的历史数据，
                    # 用户回来时应该已经在列表里，而不是等他连上才补。这与持仓
                    # 快照不同（那个只对在线用户有意义，推给没连接的人是浪费）。
                    #
                    # Deal events: fetch this account's closed trades right away
                    # instead of waiting for the fallback timer — the core of this
                    # change, taking close-to-visible from up to 3s down to under 1s.
                    # Same filtering as positions (the subscription is server-wide).
                    # Scanned regardless of whether the user is online: closed trades
                    # are persisted history that should already be there when they
                    # return, unlike a position snapshot which only matters live.
                    deal_scans = []
                    for lg in deal_logins:
                        login = str(lg)
                        # 同一个 login 绑了几个用户就各扫一次：平仓明细是按 user_id
                        # 落库的，漏掉谁谁的历史就少一笔。
                        # One scan per bound user: closed trades are stored per
                        # user_id, so skipping one loses that user's record.
                        for uid in owner.get(login, ()):
                            deal_scans.append(_scan_deals(uid, login))

                    # 扫描派到后台跑，不在这一拍里等：首扫要回看 7 天甚至一年，一批跟单
                    # 平仓又会同时触发几十个账号，以前全部等完才轮到下面的持仓快照与
                    # 下一拍事件，0.25 秒的快拍就这样被拖成十几秒。_scan_deals 自带
                    # 防重（deals_in_flight）与异常兜底。
                    # Scans run in the background instead of holding this beat: first
                    # scans look back a week or a year and a copy-trade burst fires
                    # dozens at once, which used to stretch the 250ms pump to many
                    # seconds. _scan_deals dedupes and catches its own errors.
                    for scan in deal_scans:
                        _spawn(scan)

                    if affected:
                        results = await asyncio.gather(
                            *(
                                _push_user_snapshot(uid, by_user.get(uid, []))
                                for uid in affected
                            ),
                            return_exceptions=True,
                        )
                        for uid, r in zip(affected, results):
                            if isinstance(r, asyncio.CancelledError):
                                raise r
                            if isinstance(r, Exception):
                                logger.error(
                                    "gateway 事件推送失败 (user=%s)", uid, exc_info=r
                                )

            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("gateway 事件快拍异常")
                polled = None

            # 长轮询本身已经等过了，拿到事件就立刻进下一拍；退回旧接口时照旧 0.25 秒一拍。
            # The long poll already waited; only the drain fallback sleeps between beats.
            await asyncio.sleep(0 if polled is not None else GATEWAY_EVENT_POLL_INTERVAL)

    async def _poll_event_stream():
        """读一次事件流；None 表示这一拍要退回旧接口。/ One stream read; None = fall back."""
        if event_stream["cursor"] is None:
            # 对齐：游标给一个比任何编号都大的数，网关回 resync 和当前 head，不回放积压
            # （积压期间的变化由 resync → 慢拍全量重读兜住）。
            # Align: an over-large cursor makes the gateway answer resync + head without
            # replaying the backlog; the resync's full re-read covers that gap.
            polled = await poll_events(1 << 62, 0)
            if polled is None:
                return None
            event_stream["cursor"] = polled.head
            event_stream["instance"] = polled.instance
            polled.resync = True
            polled.position_events, polled.deal_logins, polled.resolved = [], [], []
            return polled

        polled = await poll_events(event_stream["cursor"], GATEWAY_EVENT_STREAM_WAIT_MS)
        if polled is None:
            return None

        if polled.instance != event_stream["instance"]:
            # 网关重启过：旧游标没有意义，下一拍重新对齐；这一拍按 resync 处理。
            # The gateway restarted: realign next beat, treat this one as a resync.
            logger.info("Gateway 事件流实例变化（网关重启），重新对齐游标")
            event_stream["cursor"] = None
            polled.resync = True
            polled.position_events, polled.deal_logins, polled.resolved = [], [], []
            return polled

        event_stream["cursor"] = polled.head
        return polled

    # 快拍与慢拍并行。快拍负责「仓位出现/消失」的即时性，慢拍负责浮盈刷新、
    # 资金刷新、平仓明细落库这些周期性工作。
    async def _positions_loop() -> None:
        """慢拍：周期性刷新浮盈、资金、平仓明细。"""
        # 系统状态页的心跳：每轮开头记一次（内部限频）/ status-page heartbeat
        from app.services import loop_health

        while True:
            loop_health.beat("gateway_positions")
            try:
                # 没有任何前端连着时，先跳过这一拍——连查一次 mt5_accounts 都省掉。
                # 慢拍的产出（浮盈/资金/平仓明细）全部要推给正在看的前端；没人看
                # 时这次查库（远端 Supabase 的一次网络往返）纯属浪费。有人连上会在
                # 下一拍立即恢复，行为与之前完全一致。
                # Skip the whole tick when no client is connected — even the
                # mt5_accounts read is spared. Everything this tick produces is
                # pushed to a watching frontend; with nobody watching, the query
                # (a round trip to remote Supabase) is pure waste. A connecting
                # client is picked up on the next tick, behavior unchanged.
                #
                # 例外是开着自动仓管的用户：gateway 账号没有桥接上报，自动仓管只靠这条
                # 慢拍驱动。以前这里只看在线名单，用户一关网页 / App 退后台，保本与追踪
                # 止损就整个停摆，开着页面时又恢复——「时灵时不灵」就是这么来的。
                # Except users with auto-management on: gateway accounts have no bridge
                # reports, so this tick is the only thing driving their rules. Polling
                # only connected users made auto-management stop whenever the page was
                # closed or the app backgrounded, and resume when reopened.
                connected = set(await manager.connected_user_ids_async())
                try:
                    managed = await run_in_threadpool(_auto_manage_users)
                except Exception:
                    logger.exception("gateway: auto-manage user list failed")
                    managed = frozenset()
                watched = connected | managed
                # 离线资金兜底：没人在线时也要跑，放在下面的跳过之前。
                # Offline funds sweep runs even when nobody is watching.
                if time.monotonic() - offline_sweep["at"] >= GATEWAY_OFFLINE_FUNDS_INTERVAL:
                    try:
                        _maybe_sweep_offline(await run_in_threadpool(_gateway_accounts), watched)
                    except Exception:
                        logger.exception("gateway: offline funds sweep failed to start")
                _maybe_recheck_missing()
                _maybe_catch_up()
                if not watched:
                    await asyncio.sleep(GATEWAY_POSITIONS_INTERVAL)
                    continue

                pairs = await run_in_threadpool(_gateway_accounts)
                by_user = _accounts_by_user(pairs)
                targets = [(uid, lg) for uid, lg in by_user.items() if uid in watched]

                if targets:
                    # 每个用户一个任务，并发度由 sem 限制。上一轮还没做完的用户这一轮
                    # 跳过；这一轮最多等 GATEWAY_TICK_WAIT 秒，卡住的用户留在后台继续，
                    # 不再拖住其他人（见 GATEWAY_TICK_WAIT）。单个用户炸了只记日志，
                    # 不影响别人（_run_user 里兜住）。
                    # One task per user, concurrency capped by sem. Users still in flight
                    # from the last tick are skipped; this tick waits at most
                    # GATEWAY_TICK_WAIT and a stuck user carries on in the background
                    # instead of holding everyone else. Failures are contained in _run_user.
                    eligible = [(uid, lg) for uid, lg in targets if uid not in users_in_flight]
                    tick_wall["at"] = time.time()
                    # 上一拍没用完的预取结果作废：它只属于取回它的那一拍。还没走完的用户除外，
                    # 资金与平仓排在推送之后，清了它就得逐人重读；太旧的由有效期挡住。
                    # Leftovers from the previous tick are dropped, except for users still in flight:
                    # they use funds and deals after the push and would re-read one by one. Age is
                    # still capped by GATEWAY_PREFETCH_MAX_AGE.
                    busy_logins = {x for uid, lg in targets if uid in users_in_flight for x in lg}
                    _drop_prefetch(busy_logins)

                    # 批量预取：网关声明支持才做，任何异常只是没有缓存、逐人读照旧。
                    # Batch prefetch only when the gateway advertises it; any failure just
                    # leaves the cache empty and the per-login reads run as before.
                    if eligible and GATEWAY_BATCH_ENABLED and gw_batch_available():
                        try:
                            await _prefetch_batches(eligible)
                        except asyncio.CancelledError:
                            raise
                        except Exception:
                            logger.exception("gateway 批量预取失败，本拍逐人读取")
                            _drop_prefetch(busy_logins)

                    spawned = []
                    for uid, lg in targets:
                        if uid in users_in_flight:
                            continue
                        users_in_flight.add(uid)
                        spawned.append(_spawn(_run_user(uid, lg)))
                    if spawned:
                        await asyncio.wait(spawned, timeout=GATEWAY_TICK_WAIT)

            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("gateway_positions_loop 异常")

            await asyncio.sleep(GATEWAY_POSITIONS_INTERVAL)

    pump_task = asyncio.create_task(_event_pump())

    try:
        await _positions_loop()
    finally:
        pump_task.cancel()
        # 关服或换主：派出去的用户任务、扫描、自动仓管一并取消。工作线程里的那一段
        # 会自己跑完（线程取消不了，也各自管着自己的数据库会话）。
        # Shutdown or handover: cancel spawned user tasks, scans and auto-management.
        # Work already in a thread finishes on its own and owns its own DB session.
        for task in list(side_tasks):
            task.cancel()
        # 等事件泵把 finally（交还消费权）真正跑完再返回。只 cancel 不等的话，关服时
        # 本任务一结束 lifespan 就可能返回，uvicorn 随即重新 raise SIGTERM 杀掉进程，
        # 泵的 finally 根本轮不到，锁挂满 TTL（见 EventQueueLease.release）。
        # asyncio.wait 不会把本任务收到的取消传给泵，超时也不抛，只是放弃等待。
        # Wait for the pump's finally (the lease release) before returning:
        # otherwise lifespan can return and uvicorn kills the process first.
        await asyncio.wait({pump_task}, timeout=GATEWAY_PUMP_STOP_WAIT)
