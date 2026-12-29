"""Gateway 绑定的有效性：什么时候一次绑定的授权算作废，以及作废之后怎么表现。

**这个模块存在的原因。** Gateway 通道与 bridge 通道有一个根本差别：bridge 是用户
自己的电脑登录 MT5 后上报，凭证在用户手里；gateway 是本平台用 manager 身份直接
操作券商，用户的密码只在绑定那一刻校验一次（`UserPasswordCheck`），之后读持仓、
读资金、下单全部由 manager 代劳，**再也不经过用户密码**。

也就是说这条链路上没有任何会过期的凭证。用户改了主密码、账号转手给了别人、
密码被券商重置——平台侧一律零感知，那条旧绑定照样能代客下单。这不是「会话没
及时失效」，是链路上压根没有会话这回事。

**补法。** MT5 Manager API 的 `IMTUser::LastPassChange()` 给出券商记录的「上次
改密码时间」。绑定时把它记进 `mt5_accounts.pass_change_at`，之后每轮资金刷新
（15 秒）拿当前值来比：对不上，说明用户当初验证的那个密码已经不是账号现在的
密码，这次绑定的授权随之作废。

**为什么不是 `PasswordHash`，也不是密码变更事件。** 两条更精确的路都走不通，
测过文档：`IMTUser::PasswordHash` 从 Manager API 调用时永远返回空串（只在
Server API 可用）；`IMTUserSink::OnUserChangePassword` 带密码类型参数、能分清
主密码与投资者密码，但同样标注 "only used in the MetaTrader 5 Server API"，
那是要在券商服务器上装插件才有的东西。`LastPassChange` 是 Manager API 这一侧
唯一拿得到的信号，代价是它只有一个时间戳、分不清改的是哪一种密码。

**两条刻意的「不撤销」。** 读不到信号时一律放行，不撤销：
  1. 券商服务器不填 `LastPassChange`（返回 0）——这道闸在该券商上就是不生效；
  2. 本机制上线前就存在的绑定（`pass_change_at IS NULL`）——首次读到值时补记
     一个基线，此后的改动才会被撤销，不追溯。
两条都是同一个取舍：让闸门在拿不到证据时失效，好过因为读不到值把所有人踢下线。
第 1 条会在绑定时打一条 warning，免得这个能力静默缺失。

Whether a gateway binding is still authorised. Unlike the bridge channel, a
gateway bind checks the user's password exactly once and everything afterwards
runs through the manager — the link holds no expirable credential, so a changed
password, a transferred account or a broker-side reset all left the old binding
fully able to trade. `IMTUser::LastPassChange()` is the only revocation signal
reachable from the Manager API (`PasswordHash` returns an empty string there and
the password-change sink is Server-API only), so it is recorded at bind time and
compared on every funds refresh. Missing signals never revoke: see above.
"""
import logging
import threading
from datetime import datetime, timezone

from sqlalchemy import case, or_

from app.models import MT5Account
from app.services import activity_log
from app.services.shared_cache import SharedVersion

logger = logging.getLogger("prismx.gateway.binding")

# gateway 轮询循环里「(user_id, login) 映射」的进程内缓存靠这个版本号跨 worker
# 失效（读侧见 routers/gateway.gateway_positions_loop 的 _gateway_accounts）。
# 绑定、解绑、撤销提交之后调用 invalidate_gateway_accounts()，轮询所在的 worker
# 最迟约 1 秒就不再读已撤销的账号，新绑定的账号也立刻开始轮询。
# Cross-worker invalidation for the gateway loop's cached (user_id, login)
# mapping (read side: _gateway_accounts in routers/gateway). Call
# invalidate_gateway_accounts() after a bind, unbind or revocation commits.
gateway_accounts_version = SharedVersion("gateway_accounts")


def invalidate_gateway_accounts() -> None:
    gateway_accounts_version.bump()

# 撤销原因。存进 mt5_accounts.revoked_reason，前端据此选提示文案。
# Revocation reasons, stored in mt5_accounts.revoked_reason; the frontend picks
# its wording from this value.
REASON_PASSWORD_CHANGED = "password_changed"
# 券商那边已经没有这个账号（判据见 services/gateway_missing）。与改密撤销同一套表现：停止
# 轮询与下单、显示需重新验证；区别是系统会隔很久回头看一次，账号原样回来就自动恢复。
# The login no longer exists at the broker (see services/gateway_missing). Behaves like a
# password revocation, except it is re-checked rarely and restored if the login returns as was.
REASON_ACCOUNT_NOT_FOUND = "account_not_found"
# 用户自己在界面上"删除/解绑"了这个账号。**不是真删行**：orders / closed_trades
# 都按 (user, login) 关联，删了行历史战绩就失去归属，个人胜率与已平仓明细会
# 凭空消失，重绑才回来。行留着、打上这个标记：列表不显示、不能下单、不进
# 榜、不算账户数；桥接再次上报或 gateway 重新验证时自动复活。两条通道共用这
# 一个标记，bridge 行也会有 revoked_at，但 is_revoked() 对 bridge 仍恒 False
# ——"需重新验证"那套语义只属于 gateway，删除是另一件事。
# The user removed the account from the UI. Not a hard delete: orders and
# closed_trades are keyed by (user, login), so dropping the row orphans the
# history and the user's win rate silently vanishes until they re-bind. The row
# stays with this marker: hidden from lists, not orderable, not eligible for
# boards, not counted toward the plan limit; revived when the bridge reports it
# again or the gateway re-verifies. Shared by both channels — a bridge row gets
# revoked_at too, but is_revoked() stays False for bridge rows: the
# "re-verify" semantics belong to the gateway, removal is a different thing.
REASON_USER_REMOVED = "user_removed"


def is_removed(row) -> bool:
    """用户是否已在界面上删除/解绑了这个账号（软删）。"""
    return getattr(row, "revoked_reason", None) == REASON_USER_REMOVED


def not_removed():
    """SQLAlchemy 过滤条件：排除软删的行。查"当前有效账号"的地方都应带上它。
    Filter clause excluding soft-removed rows; every "current accounts" query takes it."""
    return or_(MT5Account.revoked_reason.is_(None),
               MT5Account.revoked_reason != REASON_USER_REMOVED)


def gateway_first():
    """排序条件：同一个号有几条记录时直连行排最前。按 login 取一条（.first()）又没限定 source 的查询
    都要带上，否则拿到哪条全看数据库心情（2026-12-29：后台把券商已核实的实盘标成「自报」）。
    ORDER BY clause putting the gateway row first; any single-row lookup by login needs it."""
    return case((MT5Account.source == "gateway", 0), else_=1)


def prefer_gateway(rows) -> dict[tuple[str, str], object]:
    """账号行 -> {(user_id, login): 代表这个账号的那一行}。同一个人的同一个号可能既有直连行又有
    桥接行（服务器名不同就能并存），桥接那行全是用户自报。只要有过直连行（含已撤销 / 已解绑）就认
    直连行，桥接行不参与；没有直连行才用没删除的桥接行。
    Rows -> the one row that speaks for each (user, login). A login can carry both a gateway row and
    a self-reported bridge row; any gateway row (revoked / removed included) wins, else a live
    bridge row."""
    out: dict[tuple[str, str], object] = {}
    for r in rows:
        key = (r.user_id, r.login)
        if r.source == "gateway":
            out[key] = r
        elif not is_removed(r) and key not in out:
            out[key] = r
    return out


def gateway_logins_ever(db, user_id: str, logins) -> set[str]:
    """这些 login 里，本人绑过直连的（含已撤销 / 已解绑）。/ Logins this user ever bound via the gateway."""
    logins = [x for x in logins if x]
    if not logins:
        return set()
    return {r[0] for r in db.query(MT5Account.login).filter(
        MT5Account.user_id == user_id, MT5Account.source == "gateway",
        MT5Account.login.in_(logins))}


def mark_removed(db, row) -> None:
    """软删：打标记、置离线，提交。"""
    row.revoked_at = datetime.now(timezone.utc)
    row.revoked_reason = REASON_USER_REMOVED
    row.online = False
    db.commit()
    invalidate_gateway_accounts()


def reopen(row) -> None:
    """恢复一条绑定：清掉撤销标记。直连账号同时记下从哪一刻起的成交要补扫（断开期间不读成交和
    余额，出入金、平仓都没进库）。连着断开几次、上一段还没补完时取最早的。不提交。
    Restore a binding. For a gateway account also note where the deal catch-up must start: nothing
    was read while it was unlinked. Keeps the earliest start when a previous gap is still pending."""
    if row.source == "gateway" and row.revoked_at is not None:
        row.catchup_from = min((t for t in (row.catchup_from, row.revoked_at) if t is not None),
                               key=lambda t: t if t.tzinfo else t.replace(tzinfo=timezone.utc))
    row.revoked_at = None
    row.revoked_reason = None


def restore_removed(row) -> bool:
    """账号重新出现（桥接再次上报 / gateway 重新验证）：清掉软删标记。
    返回是否真的复活了一行。不提交，由调用方与其它字段一起提交。"""
    if not is_removed(row):
        return False
    reopen(row)
    return True


# ─────────────────────────────────────────────────────────────────────────────
# 操作日志（services/activity_log）里绑定 / 解绑两条事件的 data。两条通道（routers/gateway、
# routers/bridge）都从这里取，免得两边的键名各写各的、读接口拼不出同一句话。
# The data of the bind / unbind activity events, shared by both channels so the two
# routers can't drift apart on key names.
# ─────────────────────────────────────────────────────────────────────────────
def bind_event_data(row, *, revived: bool) -> dict:
    """mt5.bind 的 data：{ch, revived, name, demo, bal, server}。row 的字段必须已经是这次
    绑定写进去的值（名字、余额、类型）。直连行的 server 存的是空串，写成 None。
    The mt5.bind data, read off a row already carrying this bind's values; a
    gateway row's empty server becomes None."""
    return {
        "ch": row.source or "bridge",
        "revived": bool(revived),
        "name": row.account_name or None,
        "demo": activity_log.demo_of(row.trade_mode),
        "bal": row.balance,
        "server": row.server or None,
    }


def log_unbind(db, row, user_id: str) -> None:
    """用户在界面上解绑：记一条 mt5.unbind。**在 mark_removed 之前调**——它只 db.add，
    随 mark_removed 自己的那次提交一起落库；解绑被拒（不存在、在线 409）的路径根本走不到
    这里，所以什么都不写。组装出错只告警，解绑照常进行。
    The user unbound the account from the UI. Call it right before mark_removed: it
    only adds the row, which mark_removed's own commit persists. Refused unbinds
    never get here. A composition error only warns; the unbind goes ahead."""
    try:
        data = {"ch": row.source or "bridge", "name": row.account_name or None, "bal": row.balance}
        activity_log.log_event(
            db, activity_log.MT5_UNBIND,
            user_id=user_id, mt5_login=row.login, actor_id=user_id, ref_id=row.id, data=data,
        )
    except Exception:
        logger.warning("解绑操作日志组装失败，已跳过 / unbind activity skipped: login=%s",
                       getattr(row, "login", None), exc_info=True)


def _log_revoked(db, row, reason: str) -> None:
    """授权失效：记一条系统事件 mt5.revoked，带去重键。

    两个 worker 可能在同一拍各自读到改密时间变了、各自撤销同一行（revoke 的
    「已撤销就不写」挡不住两边同时读到未撤销）。去重键用撤销**之前**的 pass_change_at：
    撤销不改它、重新验证才换新值，所以同一次失效两边算出同一个键，只留一行；下一次失效
    是另一个键。rev 38 的补录也用同一个键，上线时已经补过的不会再记一遍。

    键拼不出来就跳过（只告警）；log_event 里那次 flush 抛的是业务自己的异常，照常上抛。

    A system mt5.revoked with a dedupe key. Two workers can both see the changed
    password time on the same tick and both revoke the row; keying on the
    pre-revocation pass_change_at (untouched by revocation, replaced by
    re-verification) gives both the same key, so one row survives, and the next
    episode gets a new key. The rev 38 backfill uses the same key. A key that
    can't be built is skipped with a warning; the flush inside log_event raises
    the business's own errors as usual.
    """
    try:
        key = activity_log.revoke_key(row.id, row.pass_change_at)
        if reason == REASON_ACCOUNT_NOT_FOUND:
            # 自动恢复不换 pass_change_at，不加区分的话之后真改了密码会撞上同一个键、记不下来。
            # Auto-restore keeps pass_change_at, so without this a later password
            # revocation would collide with this key and go unlogged.
            key += f":missing:{row.revoked_at:%Y%m%d}"
    except Exception:
        logger.warning("撤销操作日志组装失败，已跳过 / revoke activity skipped: login=%s",
                       getattr(row, "login", None), exc_info=True)
        return
    activity_log.log_event(
        db, activity_log.MT5_REVOKED,
        user_id=row.user_id, mt5_login=row.login,
        actor_type=activity_log.ACTOR_SYSTEM, ref_id=row.id,
        data={"reason": reason}, dedupe_key=key,
    )


def is_revoked(row) -> bool:
    """这条绑定是否已被撤销。

    对 bridge 账号恒为 False：那条通道的凭证在用户自己手里，桥接程序登不上
    MT5 就没有心跳，账号自然掉线，不需要也不应该套用这套标记。
    Always False for bridge accounts: their credential lives on the user's own
    machine, so a changed password simply stops the heartbeat.
    """
    if getattr(row, "source", None) != "gateway":
        return False
    return getattr(row, "revoked_at", None) is not None


def password_changed(recorded: int | None, observed: int | None) -> bool:
    """券商侧的改密时间是否已经偏离绑定时记下的值。

    两侧任一为空（0 / None）都返回 False —— 那是「没有信号」，不是「时间为 0」。
    把 0 当成真实时间去比，结果是每个账号一绑上就被立刻撤销。

    用 `!=` 而不是 `>`：变小同样说明这不再是当初验证过的那条账号记录（券商回滚
    了备份、或这个 login 被重新分配给了别人），没有理由只认变大的方向。

    Whether the broker's password-change time has diverged from what was recorded
    at bind time. Either side being empty means "no signal", never "time zero".
    Compared with `!=` rather than `>`: a decrease equally means this is no longer
    the account record that was verified.
    """
    if not recorded or not observed:
        return False
    return int(observed) != int(recorded)


def revoke(db, row, reason: str) -> bool:
    """把一条绑定标记为已撤销并落库。已经是撤销状态时不重复写，返回 False。

    刻意**不删行**：订单与平仓明细都按 (user_id, login) 关联，删掉这行会让用户
    的历史战绩失去归属；而且重新验证是唯一的恢复路径，保留行才能让它就地复活。
    Deliberately keeps the row: orders and closed trades are keyed by
    (user_id, login), so deleting it would orphan the user's history, and
    re-verification revives this same row.
    """
    if row.revoked_at is not None:
        return False
    row.revoked_at = datetime.now(timezone.utc)
    row.revoked_reason = reason
    # 操作日志：搭这次提交，带去重键，必须是提交前最后一步（见 _log_revoked）。
    # Activity log: rides this commit with a dedupe key, as the last step before it.
    _log_revoked(db, row, reason)
    db.commit()
    invalidate_gateway_accounts()
    logger.warning(
        "Gateway 绑定已撤销: user=%s login=%s reason=%s —— 该账号已停止下单与轮询，"
        "需用户重新验证主密码",
        row.user_id, row.login, reason,
    )
    return True


def restore_found(db, row, observed: int | None) -> bool:
    """「券商找不到」的账号又读到了：改密时间与绑定时**完全一致**才自动恢复，返回是否恢复。

    券商会把删掉的账号号码重新发给别人。号码又出现不等于还是同一个人的账号，恢复错了就是
    拿平台的权限去操作别人的账户。改密时间对不上、或任一侧没有值，都留给用户重填主密码。

    A login marked missing is readable again. Restore only when the broker's password-change
    time equals the one recorded at bind: brokers reuse deleted numbers, and a wrong restore
    would let this user trade someone else's account. Anything else needs a re-verify.
    """
    if row.source != "gateway" or row.revoked_reason != REASON_ACCOUNT_NOT_FOUND:
        return False
    if not row.pass_change_at or not observed or int(observed) != int(row.pass_change_at):
        return False
    reopen(row)
    db.commit()
    invalidate_gateway_accounts()
    logger.info("Gateway 账号在券商重新出现，绑定已恢复: user=%s login=%s", row.user_id, row.login)
    return True


def enforce(db, row, observed: int | None, on_revoke=None) -> bool:
    """拿券商刚返回的改密时间校验一条绑定。返回「这条绑定还有效吗」。

    这是整套机制唯一的判定入口，轮询与手动刷新都走它。抽出来不是为了少写几行：
    两个调用点各写一遍的话，将来只改其中一处，就会出现「刷新能用、轮询会撤销」
    这种自相矛盾的状态，而且哪一边说了算取决于用户点没点刷新按钮。

    `on_revoke` 只在**这一次**真的完成撤销时才回调（重复撤销不回调），用来发
    通知——放在回调里而不是写死在这儿，是因为这个模块不该知道推送这回事。

    The single decision point for the whole mechanism; both the poller and the
    manual refresh call it. Extracted not to save lines but because two copies
    would eventually diverge into "refresh works, polling revokes", with the
    winner depending on whether the user clicked a button. `on_revoke` fires only
    on the transition, so a notification isn't repeated every tick.
    """
    if password_changed(row.pass_change_at, observed):
        if revoke(db, row, REASON_PASSWORD_CHANGED) and on_revoke is not None:
            on_revoke()
        return False
    record_baseline(db, row, observed or 0)
    return True


def record_baseline(db, row, observed: int) -> bool:
    """为还没有基线的绑定补记一次改密时间，之后的改动才会被撤销。返回是否写入。

    只在 `pass_change_at IS NULL` 时写。这些是本机制上线前绑好的行：它们的密码
    在没有任何校验的年代有没有被改过，我们无从得知，所以补记的这个值只是**从
    现在起**的基线，不代表「这条绑定的密码从没变过」。不做追溯，是因为追溯的
    唯一实现方式是把存量用户一次性全部踢下线，代价大于收益。

    Seed a baseline for bindings created before this mechanism existed, so that
    changes from now on are caught. Not retroactive: whether those passwords were
    already changed is unknowable, and the only way to be safe about it would be
    to revoke every existing binding at once.
    """
    if row.pass_change_at is not None or not observed:
        return False
    row.pass_change_at = int(observed)
    db.commit()
    logger.info(
        "Gateway 绑定补记改密时间基线: user=%s login=%s at=%s（此前的改动不追溯）",
        row.user_id, row.login, observed,
    )
    return True


def notify_revoked(user_id: str, login: str, reason: str = REASON_PASSWORD_CHANGED) -> None:
    """绑定被撤销时给用户推一条通知。同步、阻塞网络 IO，只能在线程里调。

    失败只记日志、不往上抛：撤销本身已经落库生效了，通知发不出去不该反过来
    影响它。推送这条路本来就可能因为用户没订阅、等级不够、浏览器拒绝而到不了
    ——界面上的「需重新验证」才是主要告知渠道，这里是尽力而为的补充。

    Notify the user that a binding was revoked. Synchronous blocking IO, so
    callers must already be off the event loop. Failures are logged and
    swallowed: the revocation is already committed and must not be undone by a
    push failure, and push is best-effort anyway (no subscription, plan gate,
    denied permission) — the in-app "needs re-verification" state is the primary
    channel.
    """
    from app.services.push_dispatch import EVENT_ACCOUNT_REVOKED, dispatch_event_push

    try:
        dispatch_event_push(
            user_id,
            EVENT_ACCOUNT_REVOKED,
            "MT5 连接已断开",
            f"账号 {login} 已失效，券商那边找不到它了，自动交易已停止。请到「连接 MT5」重新绑定。"
            if reason == REASON_ACCOUNT_NOT_FOUND else
            f"账号 {login} 的密码已变更，自动交易已停止。请到「连接 MT5」重新验证。",
        )
    except Exception:
        logger.exception("撤销通知推送失败: user=%s login=%s", user_id, login)


# 下单前复查改密时间（2026-12-25 安全审计）：MT5 密码一改，旧绑定就不该再能下单。以前只在刷新资金时
# 比对——在线 15 秒一次、离线 5 分钟一次，这段空档里旧绑定照样下得了单。现在离上次比对超过
# PASSWORD_CHECK_TTL 秒的，发单前先向网关问一次账号记录再比。网站开着时资金刷新一直在比对，
# 所以平常下单不多花时间。
# Re-check the broker's password-change time before an order. It used to be compared only by the funds
# refresh (every 15s online, 5 min offline), leaving a window in which a stale binding could trade. Now
# an order first asks the gateway when the last comparison is older than PASSWORD_CHECK_TTL; with the
# site open the refresh keeps it fresh, so normal orders pay nothing.
PASSWORD_CHECK_TTL = 20
# 这次复查最多等多久。读不到（网关忙、断线）就照常下单，不挡交易；改密仍由资金刷新兜底。
# Budget of that read. Unreadable → the order goes ahead; the funds refresh remains the backstop.
PASSWORD_CHECK_TIMEOUT = 2.0


def _password_check_key(row_id) -> str:
    return f"gw:pwcheck:{row_id}"


def note_password_checked(row_id) -> None:
    """记下「这条绑定刚比对过改密时间」，所有 worker 共用。绝不抛异常。"""
    from app.services import shared_state
    try:
        shared_state.kv_set(_password_check_key(row_id), "1", ttl=PASSWORD_CHECK_TTL)
    except Exception:  # noqa: BLE001 — 记不下只是下次多问一次 / costs one extra read later
        logger.debug("password check mark failed", exc_info=True)


def recheck_before_trade(db, row) -> bool:
    """发单前确认这条绑定还有效；密码已经变了就当场撤销并返回 False。同步，在线程池里调。
    True when the binding may trade; a changed password revokes it on the spot and returns False."""
    from app.core.database import release_connection
    from app.services import gateway_client, shared_state
    if getattr(row, "source", None) != "gateway" or not row.pass_change_at:
        return True                                 # 没有基线，比不出来 / no baseline to compare with
    user_id, login, row_id = row.user_id, row.login, row.id
    try:
        if shared_state.kv_get(_password_check_key(row_id)) is not None:
            return True
    except Exception:  # noqa: BLE001
        logger.debug("password check mark unreadable", exc_info=True)
    release_connection(db)                          # 等网关时不占数据库连接 / no DB connection while waiting
    try:
        rsp = gateway_client.run_on_main_loop(
            gateway_client.get_account(int(login), timeout=PASSWORD_CHECK_TIMEOUT),
            timeout=PASSWORD_CHECK_TIMEOUT + 1.0)
    except Exception:  # noqa: BLE001
        rsp = None
    # 读失败也记一次：网关慢的时候不能让每一笔单都多等这几秒。
    # Mark failures too, so a slow gateway doesn't delay every single order.
    if rsp is None:
        note_password_checked(row_id)
        return True
    revoked: list[int] = []
    if enforce(db, row, getattr(rsp, "last_pass_change", 0), on_revoke=lambda: revoked.append(1)):
        note_password_checked(row_id)
        return True
    if revoked:
        # 推送要走外网，别让用户等着看下单结果。/ Web push is slow; don't hold the order reply for it.
        threading.Thread(target=notify_revoked, args=(user_id, login),
                         name="notify-revoked", daemon=True).start()
    return False
