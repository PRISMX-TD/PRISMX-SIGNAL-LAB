"""起始本金 / starting capital"""
import logging
from datetime import datetime, timezone

from sqlalchemy import or_
from sqlalchemy.exc import IntegrityError

from app.core.config import settings
from app.models import MT5Account, PeriodBaseline, User


log = logging.getLogger("gamification")
RECONCILE_TOLERANCE = 0.01
# 出金门槛：余额少掉的钱要同时超过这两条线才算出金（取两者较大）。手续费、隔夜
# 利息、点差返还都是几美金到几十美金的量级，够不到这条线，照旧忽略；真出金一般
# 是几百起。本金按账户币种原值比较，与 min_baseline_usd 同一口径（不换汇）。
# Withdrawal threshold: a balance drop counts as a withdrawal only when it clears
# both lines (the larger wins). Commission / swap / rebates are single- to
# double-digit noise and stay ignored; a real withdrawal is hundreds and up.
# 这两个数字在用户端是明写出来的（前端 i18n 的 cashflowRules.noteSmall，中英各一条，
# 排行榜与比赛详情页的折叠说明里）——改这里要一并改那两条文案。
# Both numbers are stated verbatim to users in the frontend i18n key
# cashflowRules.noteSmall (zh + en); changing them here means changing that copy.
WITHDRAWAL_MIN_ABS = 100.0
WITHDRAWAL_MIN_FRAC = 0.05
REAL = 2


def _aware(dt):
    return dt if dt is None or dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def excluded_user_ids(db) -> set:
    """不进榜的用户：自己退榜的（leaderboard_opt_out）与被管理员封禁的（disabled_at）。
    封禁原本只挡登录与下单，榜单 / 比赛的后台循环照样给他拍基线、自动入场、排名、终审发
    勋章（2026-10-26 审计）。周期榜、比赛榜、自动入场共用这一份名单。
    Users kept off every board: opted out, or disabled by an admin. The ban used to stop
    sign-in and orders only, while the background passes kept baselining, enrolling,
    ranking and badging the user (2026-10-26 audit)."""
    return {r[0] for r in db.query(User.id).filter(
        (User.leaderboard_opt_out.is_(True)) | (User.disabled_at.isnot(None)))}


def ranked_accounts(db, user_ids) -> set[tuple[str, str]] | None:
    """这些用户里可以进周期榜的 (user_id, login)：绑过直连的（余额与平仓由服务端从券商读到）。
    None = 不限（BRIDGE_RANKED 打开）。/ (user, login) pairs allowed on the standing boards: ever
    bound via the gateway. None = no restriction."""
    if settings.BRIDGE_RANKED:
        return None
    user_ids = list(user_ids)
    out: set[tuple[str, str]] = set()
    for i in range(0, len(user_ids), 1000):
        out.update((u, lg) for u, lg in db.query(MT5Account.user_id, MT5Account.login).filter(
            MT5Account.source == "gateway", MT5Account.user_id.in_(user_ids[i:i + 1000])))
    return out


def unlinked(acct) -> bool:
    """直连账号此刻没连着券商：已解绑、授权失效，或重新绑定后断开期间的成交还没补完。这时余额和
    成交都是旧的。/ A gateway account not currently linked: unbound, revoked, or still catching up
    after a re-bind. Its balance and trades are stale."""
    return acct.source == "gateway" and (
        acct.revoked_at is not None or acct.revoked_reason is not None or acct.catchup_from is not None)


def unlinked_accounts(db, user_ids) -> set[tuple[str, str]]:
    """这些用户里此刻没连着券商的 (user_id, login)，见 unlinked。断开期间看不到出入金和浮亏，照旧排名
    等于让人藏起来（2026-12-29）；重新绑定、补完成交后自动回榜。
    Accounts not currently linked. Deposits and open losses can't be seen meanwhile, so they are left
    off the boards and return once re-bound and caught up."""
    user_ids = list(user_ids)
    out: set[tuple[str, str]] = set()
    for i in range(0, len(user_ids), 1000):
        out.update((u, lg) for u, lg in db.query(MT5Account.user_id, MT5Account.login).filter(
            MT5Account.source == "gateway", MT5Account.user_id.in_(user_ids[i:i + 1000]),
            or_(MT5Account.revoked_at.isnot(None), MT5Account.revoked_reason.isnot(None),
                MT5Account.catchup_from.isnot(None))))
    return out


def ensure_baselines(db, period_key: str, now: datetime) -> int:
    """对每个实盘、balance 非 NULL、属主未退榜且未被封禁的账户，若该 (user, login, period) 无
    基线则插入（baseline=balance, taken_at=now）。只对当前进行中的周期调用。
    """
    opted_out = excluded_user_ids(db)
    existing = {(r.user_id, r.mt5_login) for r in
                db.query(PeriodBaseline).filter(PeriodBaseline.period_key == period_key)}
    created = 0
    from app.services.gateway_binding import not_removed
    q = db.query(MT5Account).filter(MT5Account.trade_mode == REAL,
                                    MT5Account.balance.isnot(None), not_removed())
    if not settings.BRIDGE_RANKED:
        q = q.filter(MT5Account.source == "gateway")
    # 直连行排前面：同一个号两行都在时，本金取券商那边读到的。
    # Gateway rows first: with both rows present, capital is the broker's figure.
    accounts = sorted(q.all(), key=lambda a: a.source != "gateway")
    # 循环内**逐账户 commit**：账户上千时这是上千次事务往返，看起来该改成批量。
    # 保持现状是有意的——幂等手段就是下面那个 IntegrityError：并发的另一趟循环
    # 先插了同一行，本行静默跳过，其余账户照拍。改成攒一批再 commit 的话，一整
    # 批里只要有一行撞约束，整批都会回滚，得另外设计「先查后插 + 失败降级逐条
    # 重试」之类的幂等手段——那是一次真正的重构，风险大于这里省下的往返。
    # 真要优化先做的是别的：这一趟 5 分钟一次，但只有新账户才走到 commit（已有基线的
    # 在上面就 continue 了），账户数也远没到瓶颈。
    # Per-account commit inside the loop: at a thousand accounts that's a thousand
    # round trips and looks like an obvious batching target. Keeping it is
    # deliberate — the IntegrityError below *is* the idempotency mechanism (a
    # concurrent pass inserted this row first; skip it and carry on). Batching
    # would roll back every row in a batch whenever any one row collided, so it
    # would need a different idempotency design (probe-then-insert with per-row
    # retry on failure) — a real refactor, worth more risk than the round trips
    # cost. The pass runs every 5 minutes, but only new accounts reach the commit
    # (existing baselines continue above), and the count is nowhere near the limit.
    for a in accounts:
        # 没连着的账号余额是旧的，等它回来再拍 / a stale balance; wait until it is linked again
        if a.user_id in opted_out or (a.user_id, a.login) in existing or unlinked(a):
            continue
        db.add(PeriodBaseline(user_id=a.user_id, mt5_login=a.login,
                              period_key=period_key, baseline=a.balance, taken_at=now))
        try:
            db.commit()
            created += 1
        except IntegrityError:
            # 并发拍照撞了唯一约束（同一 (user_id, mt5_login, period_key) 已被另一
            # 趟循环插入）——静默忽略，不是错误。
            db.rollback()
    return created
