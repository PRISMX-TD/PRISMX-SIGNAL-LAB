"""报名 / registration"""
from datetime import datetime
from types import SimpleNamespace

from fastapi import HTTPException
from sqlalchemy.exc import IntegrityError

from ..boards import BASELINE_EPS, _aware, baseline_in_range, excluded_user_ids
from app.core.config import settings
from app.models import Competition, CompetitionParticipant, MT5Account, PeriodBaseline, User
from .rules import comp_gates, comp_period_key, max_entries_per_user, track_modes


# 报名时经网关实时读一次资金（设计 2026-10-08 §1.12）。库里的 balance 是轮询写的，
# 最长有一个轮询周期的陈旧——精确金额赛差一分钱就是门槛内外之别，所以报名这一下
# 必须读实时值；读不到宁可 503 让用户重试，也绝不回落到旧值。
# 超时 8 秒：读之前会话已释放连接（见 register_participant），但用户在等、广告高峰时
# 网关一抖，太长的超时只会把线程池也拖住。
# Live funds read at signup (§1.12): the stored balance lags by up to a poll, which
# matters for exact-amount competitions. Unreachable → 503, never the stale value.
# 8 s timeout: the user is waiting, and a long one ties up the threadpool.
LIVE_FUNDS_TIMEOUT = 8.0
MSG_FUNDS_UNAVAILABLE = ("暂时无法核对账户资金，请稍后再试 / "
                         "Unable to verify account funds right now, please try again later")


def read_live_funds(acct) -> tuple[float, float]:
    """经网关实时读 (balance, equity)。register 端点是同步 def（跑在线程池里），所以走
    run_on_main_loop 把协程排进主循环——与 routers/gateway.gateway_verify 同一种调法。
    acct 只用 .login（报名时传的是纯值快照，不是 ORM 行）。
    Reads (balance, equity) live from the gateway via run_on_main_loop, since the
    register endpoint is a sync def running in the threadpool. Only acct.login is
    used (signup passes a plain-value snapshot, not an ORM row)."""
    from app.services import gateway_client as gw
    try:
        rsp = gw.run_on_main_loop(gw.get_account(int(acct.login)), timeout=LIVE_FUNDS_TIMEOUT)
    except Exception:  # noqa: BLE001 — 超时 / 连接错误一律当「读不到」/ any failure = unreadable
        rsp = None
    if rsp is None:
        raise HTTPException(status_code=503, detail=MSG_FUNDS_UNAVAILABLE)
    return float(rsp.balance or 0.0), float(rsp.equity or 0.0)


MSG_GATEWAY_ONLY = ("比赛仅接受直连（账号密码绑定）的账户，请先在绑定页直连该账户 / "
                    "Competitions only accept direct-connect accounts; "
                    "bind this account with its password first")
MSG_BRIDGE_DUPLICATE = ("该账户同时通过桥接程序连接，请先在账户页删除桥接连接再报名 / "
                        "This account is also connected through the bridge app; "
                        "remove that connection before entering")
MSG_ACCOUNT_REVOKED = ("账户授权已失效，请重新验证后再报名 / "
                       "This account's authorization has lapsed; re-verify it before entering")
MSG_ENTRY_TAKEN = ("该账户已被其他用户报名，请联系客服 / "
                   "This account has already been entered by another user, please contact support")


def _check_entry_cap(db, comp: Competition, user_id: str, mt5_login: str,
                     lock: bool = False) -> None:
    """每人每场的条目上限（见 _TRACK_MAX_ENTRIES 的说明）。只数「别的 login」——重复报同一个
    账户是幂等路径。被取消资格的条目照数：取消资格不退还名额，否则「报满 → 故意违规 →
    腾出名额再报」就成了绕过这道闸的后门。

    lock=True：先 SELECT … FOR UPDATE 锁住这个用户的 users 行再数，且调用方在同一个事务里
    插入、提交（提交即解锁）。同一个用户的并发报名因此排队：后到的那个等前一个提交后才数，
    看得到它刚插的行（2026-10-26 审计：原来是「数完 → 结束事务 → 网关读 8 秒 → 插入」，两个
    并发请求各报一个账户都能过）。按人限数没法用唯一约束表达，只能靠锁；SQLite 不支持
    FOR UPDATE（语句照跑、不加锁），它的写入本身是串行的。
    Per-user entry cap. Only other logins count; disqualified entries still count.
    lock=True takes a row lock on the user (SELECT … FOR UPDATE) before counting, and the
    caller inserts and commits in the same transaction, so concurrent registrations by one
    user serialise and the later one sees the earlier insert. A per-user count can't be a
    unique constraint, hence the lock. SQLite ignores FOR UPDATE; its writes are serial."""
    if lock:
        db.query(User.id).filter(User.id == user_id).with_for_update().first()
    cap = max_entries_per_user(comp.track)
    existing_entries = (db.query(CompetitionParticipant)
                          .filter(CompetitionParticipant.competition_id == comp.id,
                                  CompetitionParticipant.user_id == user_id,
                                  CompetitionParticipant.mt5_login != mt5_login).count())
    if existing_entries >= cap:
        if lock:
            db.rollback()                           # 释放行锁 / release the row lock
        raise HTTPException(
            status_code=400,
            detail=(f"每人每场最多报名 {cap} 个账户 / "
                    f"At most {cap} account(s) per person per competition"))


def register_participant(db, comp: Competition, user: User, mt5_login: str,
                          now: datetime) -> CompetitionParticipant:
    """报名参赛（设计 §1.7/§1.8；2026-10-08 §1.11–§1.13）：仅 `enrollment=="signup"` 的比赛
    可报名，报名窗口内（`reg_opens_at <= now < reg_closes_at`；任一边未配置视为窗口未开放）。

    账户闸（§1.11）：必须是本人名下、`source='gateway'`、`revoked_at IS NULL`、未软删，且本人
    没有同 login 的未删除桥接行——桥接行的成交与资金都是用户自己电脑上报的，比赛只认
    服务端从券商直接读到的那条通道。类型须与赛道相符（real 收实盘 / demo 收模拟）且余额已同步。

    撞号（§1.13）：同一场里这个 login 已被别人报名 → 409；是本人的 → 原样返回（幂等）。

    参赛行 + `period_baselines(comp:<id>)` 基线在同一事务内一并插入、一次 commit——中途崩溃
    不会留下有参赛行却没基线的半截状态。撞唯一约束（并发重复报名）→ 回滚后按上面的撞号规则处理。
    """
    if comp.enrollment != "signup":
        raise HTTPException(status_code=400, detail="本比赛为自动参赛 / This competition auto-enrolls")
    if comp.status not in ("upcoming", "running"):
        raise HTTPException(status_code=400,
                            detail="比赛已结束，无法报名 / Competition already finished")

    now = _aware(now)
    opens, closes = _aware(comp.reg_opens_at), _aware(comp.reg_closes_at)
    if opens is None or closes is None or not (opens <= now < closes):
        raise HTTPException(status_code=400, detail="不在报名窗口内 / Registration window closed")

    from app.services.gateway_binding import not_removed
    track_detail = ("仅实盘账户可参赛 / Only real accounts may enter" if comp.track == "real"
                    else "仅模拟账户可参赛 / Only demo accounts may enter")
    rows = (db.query(MT5Account)
              .filter(MT5Account.user_id == user.id, MT5Account.login == mt5_login,
                      not_removed()).all())
    if not rows:
        raise HTTPException(status_code=400, detail=track_detail)
    acct = next((r for r in rows if r.source == "gateway"), None)
    if acct is None:
        raise HTTPException(status_code=400, detail=MSG_GATEWAY_ONLY)
    if any(r.source != "gateway" for r in rows):
        raise HTTPException(status_code=400, detail=MSG_BRIDGE_DUPLICATE)
    if acct.revoked_at is not None:
        raise HTTPException(status_code=400, detail=MSG_ACCOUNT_REVOKED)
    if acct.trade_mode not in track_modes(comp.track):
        raise HTTPException(status_code=400, detail=track_detail)
    if acct.balance is None:
        raise HTTPException(status_code=400,
                            detail="账户余额未同步，请先连接账户 / Account balance not synced yet")

    # 撞号 / 幂等：先查已有条目，免得为一个早已报上的账户再去网关读一次资金。
    # Taken / idempotent: check before any gateway read.
    existing = (db.query(CompetitionParticipant)
                  .filter(CompetitionParticipant.competition_id == comp.id,
                          CompetitionParticipant.mt5_login == mt5_login).first())
    if existing is not None:
        if existing.user_id != user.id:
            raise HTTPException(status_code=409, detail=MSG_ENTRY_TAKEN)
        return existing

    # 每人每场的条目上限：这里先数一次（满了就不必去网关读），插入前锁住再数一次。
    # Per-user entry cap: an early count here (skip the gateway read when full), and a
    # locked re-count right before the insert.
    _check_entry_cap(db, comp, user.id, mt5_login)

    # 本金门槛在报名时就挡（与计分同一个 comp_gates，两边不分叉），用的是网关实时读到的
    # 资金。上下限相等 = 只收这一个金额，且要求无持仓（净值与余额差在 BASELINE_EPS 内）——
    # 否则带着浮盈 / 浮亏报名，报名本金（余额）就不是这个人真实的起点。
    # Capital gates at signup on the live funds, same comp_gates as scoring. Equal
    # bounds = that exact amount *and* flat (equity within BASELINE_EPS of balance).
    from app.services.settings_store import get_gamification_settings
    gates = comp_gates(comp, get_gamification_settings(db))
    min_baseline, max_baseline = gates["min_baseline_usd"], gates["max_baseline_usd"]
    # 网关读之前把连接还回池子（每 worker 只有 8+4）：到这里只做过查询、没有待写的改动，
    # 结束事务不丢任何东西。rollback 会让 ORM 对象过期，读的过程中再碰 acct 就会重新取
    # 连接——所以交给它的是一份纯值快照。读完后续代码再碰 comp / user 时按需重新加载。
    # Release the connection before the gateway read (pool is 8+4 per worker). Only
    # queries ran so far, so ending the transaction loses nothing. rollback expires
    # ORM objects and touching acct during the read would check a connection out
    # again, so the read gets a plain-value snapshot.
    funds_src = SimpleNamespace(login=acct.login, balance=acct.balance, equity=acct.equity)
    if not (db.new or db.dirty or db.deleted):
        db.rollback()
    balance, equity = read_live_funds(funds_src)
    if max_baseline is not None and min_baseline == max_baseline:
        if not baseline_in_range(balance, min_baseline, max_baseline):
            raise HTTPException(
                status_code=400,
                detail=(f"本场只接受资金正好 {max_baseline:g} USD 的账户 / "
                        f"This competition only accepts accounts with exactly {max_baseline:g} USD"))
        if abs(equity - balance) > BASELINE_EPS:
            raise HTTPException(
                status_code=400,
                detail=(f"本场要求报名时无持仓且资金正好 {max_baseline:g} USD，请先平仓 / "
                        f"This competition requires exactly {max_baseline:g} USD and no open "
                        f"positions at signup; close all positions first"))
    if min_baseline and not baseline_in_range(balance, min_baseline, None):
        raise HTTPException(
            status_code=400,
            detail=(f"账户余额低于本场最低参赛金额 {min_baseline:g} USD / "
                    f"Account balance is below this competition's minimum of {min_baseline:g} USD"))
    if max_baseline is not None and not baseline_in_range(balance, 0.0, max_baseline):
        raise HTTPException(
            status_code=400,
            detail=(f"账户余额高于本场最高参赛金额 {max_baseline:g} USD / "
                    f"Account balance is above this competition's maximum of {max_baseline:g} USD"))

    key = comp_period_key(comp.id)
    scoring_from = max(_aware(comp.starts_at), now)
    # 公开比赛报名即同意公开昵称（报名弹窗写明，设计 §1.8）；其余比赛不表态（NULL = 匿名）。
    # 局部 import：public_board 反过来依赖本模块。
    # Entering a public competition consents to the nickname being shown (the dialog
    # says so, §1.8); otherwise undecided (NULL = anonymous). Local import:
    # public_board depends on this module.
    from ..public_board import initial_public_name
    public_name = initial_public_name(db, comp)
    # 上限在插入的同一个事务里、锁住用户行之后再数一遍（见 _check_entry_cap）：上面那次数完
    # 事务就结束了，网关读的几秒里另一个并发请求完全可以先提交。
    # Re-count under the user-row lock in the inserting transaction (see _check_entry_cap):
    # the first count's transaction ended before the gateway read.
    _check_entry_cap(db, comp, user.id, mt5_login, lock=True)
    db.add(CompetitionParticipant(competition_id=comp.id, user_id=user.id, mt5_login=mt5_login,
                                  scoring_from=scoring_from, public_name=public_name))
    db.add(PeriodBaseline(user_id=user.id, mt5_login=mt5_login, period_key=key,
                          baseline=balance, taken_at=now))
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        existing = (db.query(CompetitionParticipant)
                      .filter(CompetitionParticipant.competition_id == comp.id,
                              CompetitionParticipant.mt5_login == mt5_login).first())
        if existing is not None:
            # 并发撞号：别人抢先报上了同一个 login → 409；是本人的 → 幂等返回。
            # Concurrent collision: someone else's entry → 409; our own → idempotent.
            if existing.user_id != user.id:
                raise HTTPException(status_code=409, detail=MSG_ENTRY_TAKEN)
            return existing
        # 撞的不是参赛行的唯一约束，而是 period_baselines 的——孤儿基线（此前
        # 某次写入只落了基线没落参赛行，成因不追究，防御性兜底）：基线已在，
        # 复用它（不重拍 taken_at），只补插参赛行。
        _check_entry_cap(db, comp, user.id, mt5_login, lock=True)
        db.add(CompetitionParticipant(competition_id=comp.id, user_id=user.id,
                                      mt5_login=mt5_login, scoring_from=scoring_from,
                                      public_name=public_name))
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            raise HTTPException(
                status_code=400,
                detail="报名状态异常，请联系管理员 / Registration state error, contact admin")

    return (db.query(CompetitionParticipant)
              .filter(CompetitionParticipant.competition_id == comp.id,
                      CompetitionParticipant.mt5_login == mt5_login).first())


def auto_enroll(db, comp: Competition, now: datetime) -> int:
    """自动入场（设计 §1.7/§1.8）：类型与赛道相符（real 收实盘 / demo 收模拟）、余额非 NULL、属主
    未退榜的账户逐个写参赛行 + 拍基线，`scoring_from = comp.starts_at`（自动参赛的
    比赛没有报名，起点即开赛）。已入场（撞唯一约束）静默跳过——幂等，可反复调用
    （由状态推进到 running 的 admin 端点触发，Task 5）。返回新入场数。

    每人每场的条目上限与报名同一个（_check_entry_cap，被取消资格的照数）：账户比名额多时，
    先进本金在门槛内的（门槛外的进来也不计分，等于白占名额），再按直连优先、余额从大到小。
    Same per-user entry cap as registration (disqualified entries count). With more accounts
    than slots: inside the capital range first (others would never score), then direct-connect,
    then the larger balance.
    """
    if comp.enrollment != "auto":
        return 0    # 防误用：signup 比赛不该被批量拉入参赛（无声吞掉，不抛错）

    now = _aware(now)
    key = comp_period_key(comp.id)
    scoring_from = _aware(comp.starts_at)
    opted_out = excluded_user_ids(db)                # 退榜 + 封禁 / opted out or disabled
    already: set[str] = set()
    entries: dict[str, int] = {}                     # user_id → 本场已有条目数 / entries so far
    for uid, login in (db.query(CompetitionParticipant.user_id, CompetitionParticipant.mt5_login)
                         .filter(CompetitionParticipant.competition_id == comp.id)):
        already.add(login)
        entries[uid] = entries.get(uid, 0) + 1
    from app.services.gateway_binding import not_removed
    from app.services.settings_store import get_gamification_settings
    gates = comp_gates(comp, get_gamification_settings(db))
    q = (db.query(MT5Account.user_id, MT5Account.login, MT5Account.balance, MT5Account.source)
           .filter(MT5Account.trade_mode.in_(track_modes(comp.track)),
                   MT5Account.balance.isnot(None), not_removed()))
    if not settings.BRIDGE_RANKED:                   # 桥接账号不自动参赛 / no bridge accounts
        q = q.filter(MT5Account.source == "gateway")
    accounts = q.all()
    accounts.sort(key=lambda a: (
        not baseline_in_range(a.balance, gates["min_baseline_usd"] or 0.0, gates["max_baseline_usd"]),
        a.source != "gateway", -a.balance, a.login))
    cap = max_entries_per_user(comp.track)
    # 逐账户 commit 与 `boards.ensure_baselines` 同一个取舍：下面的 IntegrityError
    # 就是幂等手段（已入场的静默跳过），批量提交会让一行撞约束毁掉整批，需要
    # 另设幂等设计——理由详见 ensure_baselines 里的那段说明。
    # Per-account commit, same trade-off as boards.ensure_baselines: the
    # IntegrityError below is the idempotency mechanism, and batching would let
    # one colliding row take out the whole batch. See the note there.
    enrolled = 0
    for acct in accounts:
        if (acct.user_id in opted_out or acct.login in already
                or entries.get(acct.user_id, 0) >= cap):
            continue
        try:
            # 锁住用户行再数一次：管理端点「开赛」和后台循环可能同时在跑这个函数。
            # Locked re-count: the admin "start" and the background loop may both be here.
            _check_entry_cap(db, comp, acct.user_id, acct.login, lock=True)
        except HTTPException:
            continue
        db.add(CompetitionParticipant(competition_id=comp.id, user_id=acct.user_id,
                                      mt5_login=acct.login, scoring_from=scoring_from))
        db.add(PeriodBaseline(user_id=acct.user_id, mt5_login=acct.login, period_key=key,
                              baseline=acct.balance, taken_at=now))
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            continue
        already.add(acct.login)
        entries[acct.user_id] = entries.get(acct.user_id, 0) + 1
        enrolled += 1
    return enrolled
