"""按来源查库、合并翻页 / per-source queries and merged paging"""
from __future__ import annotations

import heapq
from collections import OrderedDict
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Iterable

from sqlalchemy import String, and_, case, exists, func, literal_column, or_, text, tuple_
from sqlalchemy.orm import Session, aliased

from app.core.config import settings
from app.models import ActivityEvent, AdminAuditLog, ClosedTrade, MT5Account, Order, User
from app.services import activity_log as al
from app.services.close_all import CLOSE_ALL_PREFIX
from app.services.lucky.common import LUCKY_AUDIT_PREFIX
from .kinds import (
    _ABNORMAL_ORDER_STATUSES, _ACCOUNT_FIELDS_EXACT, _AUDIT_CHAIN, _AUTO_EXPIRE_FIELD,
    _AUTO_EXPIRE_WINDOW, _CLOSE_ALL_CHILD_WINDOW, _COMMENT_REASON_MARKS, _GROUP_EXTRA_MAX,
    _LEGACY_PLATFORM_REASON, _LOGIN_RE, _OTHER_REASON, _PHONE_SEP_RE, _PLATFORM_CLOSE_REASONS,
    _SLTP_FAILED_MARK, _SLTP_REASONS, _SO_WINDOW, _SRC_RANK, _STATEMENT_TIMEOUT, _USER_FIELDS,
)
from .values import _like_escape, _naive_utc, _us


def _set_timeout(db: Session) -> None:
    """Postgres：本事务内每条语句最多 5 秒。SQLite 没有这个设置。
    Postgres: cap every statement of this transaction at 5s. SQLite has no such knob."""
    if db.get_bind().dialect.name == "postgresql":
        db.execute(text(f"SET LOCAL statement_timeout = '{_STATEMENT_TIMEOUT}'"))


# ─────────────────────────────────────────────────────────────────────────────
# 筛选范围 / filter scope
# ─────────────────────────────────────────────────────────────────────────────
@dataclass
class _Scope:
    # None = 不按用户筛；列表 = 只看这些人 / None = no user filter
    user_ids: list[str] | None = None
    login: str | None = None
    # 这个 MT5 账号在 mt5_accounts 里的全部持有人（含已解绑）/ every holder of the login
    holders: list[str] | None = None
    empty: bool = False

    @property
    def user_filtered(self) -> bool:
        return self.user_ids is not None

    def trade_user_ids(self) -> list[str] | None:
        """orders / closed_trades / activity_events 用的用户集合：按用户筛时就是它；只按
        账号筛时用持有人，让查询走 user_id 索引（设计 §5.5）。
        The user set for the per-user sources: the user filter, or — for a login-only
        filter — the login's holders so the query uses the user_id index."""
        if self.user_ids is not None:
            return self.user_ids
        if self.login is not None and self.holders:
            return self.holders
        return None


def _login_holders(db: Session, login: str) -> list[str]:
    """这个 MT5 账号的全部持有人（含已解绑）。mt5_accounts 里一行都没有时再看 closed_trades
    （走 (mt5_login, closed_at) 索引）：2026-09-06 改软删之前，删账号是物理删行，那些老账号
    只剩平仓记录上的 user_id。
    Every holder of a login, removed ones included. With no mt5_accounts row at all,
    fall back to closed_trades (indexed on (mt5_login, closed_at)): before soft
    deletes (2026-09-06) removing an account deleted the row, so old logins survive
    only on their closing deals."""
    holders = {r[0] for r in db.query(MT5Account.user_id).filter(MT5Account.login == login).all()}
    if not holders:
        holders = {
            r[0] for r in db.query(ClosedTrade.user_id).filter(ClosedTrade.mt5_login == login).distinct().all()
        }
    return sorted(u for u in holders if u)


def _search_users(db: Session, cond) -> list[str]:
    # 最多 20 个、最新注册的优先。created_at 为空的老用户排最后：Postgres 倒序默认 NULLS FIRST
    # （SQLite 是排最后），不写明的话它们在 Postgres 上永远占住名额、把最新的人挤出去。
    # Newest 20 first; NULL created_at (legacy users) last on both engines — Postgres
    # defaults to NULLS FIRST for DESC (SQLite puts them last), which would let them
    # always take slots and push the newest users out of the cap.
    return [
        r[0]
        for r in db.query(User.id)
        .filter(cond)
        .order_by(User.created_at.desc().nulls_last(), User.id.desc())
        .limit(20)
        .all()
    ]


def _resolve_scope(db: Session, q: str | None, user_id: str | None, login: str | None) -> _Scope:
    """把 q / user_id / login 解析成一组用户 + 一个账号（设计 §5.5）。
    q：5–12 位纯数字（去掉空格 / 横线 / 括号 / 点之后）先按 MT5 账号；这个账号没有任何持有人
    时退回按手机号包含查人（管理员常把手机号不带「+」整串粘进来）。其余按 邮箱前缀 / 昵称包含 /
    手机号包含 查人（最多 20 个；手机号按去掉分隔符的写法比，库里存的是不带分隔符的 E.164）。
    账号查不到任何持有人 → 直接空页：不再拿一个没人用过的账号号去扫 orders（orders 没有
    mt5_login 索引，只有 user_id IN 持有人才走得了索引）。
    Resolve q / user_id / login (design §5.5). A 5-12 digit q (after dropping spaces,
    dashes, brackets and dots) is a login first; a login nobody holds falls back to
    a phone-number search (admins paste phones without the '+'). Anything else
    searches users by e-mail prefix, nickname or phone substring (max 20; phones are
    compared without separators, as stored in E.164). A login with no holder at all
    is an empty page outright — orders has no mt5_login index, so it must never be
    scanned for a login no one holds."""
    scope = _Scope()
    user_id = (user_id or "").strip() or None
    login = (login or "").strip() or None
    q = (q or "").strip() or None
    if user_id:
        scope.user_ids = [user_id]
    if q:
        qd = _PHONE_SEP_RE.sub("", q)
        found: list[str] | None = None
        if _LOGIN_RE.fullmatch(qd):
            holders = _login_holders(db, qd)
            if holders:
                if login and login != qd:
                    scope.empty = True
                    return scope
                login = qd
                scope.holders = holders
            else:
                # 没人持有这个账号号：多半是不带「+」的手机号 / no holder: most likely a phone without '+'
                found = _search_users(db, User.phone.like("%" + _like_escape(qd) + "%", escape="\\"))
        else:
            esc = _like_escape(q)
            phone = _like_escape(qd) if qd else esc
            found = _search_users(db, or_(
                User.email.ilike(esc + "%", escape="\\"),
                User.nickname.ilike("%" + esc + "%", escape="\\"),
                User.phone.like("%" + phone + "%", escape="\\"),
            ))
        if found is not None:
            scope.user_ids = found if scope.user_ids is None else [u for u in scope.user_ids if u in found]
            if not scope.user_ids:
                scope.empty = True
                return scope
    if login:
        scope.login = login
        if scope.holders is None:
            scope.holders = _login_holders(db, login)
        if not scope.holders:
            # 没人持有过这个账号：它不可能有任何可归属的行 / nobody ever held it: nothing to show
            scope.empty = True
            return scope
        if scope.user_ids is not None:
            scope.user_ids = [u for u in scope.user_ids if u in scope.holders]
            if not scope.user_ids:
                scope.empty = True
    return scope


# ─────────────────────────────────────────────────────────────────────────────
# 数据源 / sources
# ─────────────────────────────────────────────────────────────────────────────
@dataclass
class _Row:
    src: str
    ts: datetime
    id: str
    obj: Any


class _Source:
    """一个源 = 一条带筛选条件的「按 (created_at, id) 倒序」查询。
    One source: a filtered query ordered by (created_at, id) descending."""

    def __init__(self, name: str, db: Session, entity, ts_col, id_col, conds: list):
        self.name = name
        self.db = db
        self.entity = entity if isinstance(entity, (list, tuple)) else (entity,)
        self.ts_col = ts_col
        self.id_col = id_col
        self.conds = [ts_col.isnot(None), *conds]

    def fetch(self, after: tuple[datetime, str] | None, n: int) -> list[_Row]:
        q = self.db.query(*self.entity).filter(*self.conds)
        if after is not None:
            q = q.filter(tuple_(self.ts_col, self.id_col) < tuple_(after[0], after[1]))
        rows = q.order_by(self.ts_col.desc(), self.id_col.desc()).limit(n).all()
        return [_Row(self.name, _naive_utc(r.created_at), r.id, r) for r in rows]


def _account_field_cond():
    f = AdminAuditLog.field
    return or_(f.in_(_ACCOUNT_FIELDS_EXACT), f.like("plan:refund%"), f.like("payment:%"))


def _is_account_field(f: str) -> bool:
    return f in _ACCOUNT_FIELDS_EXACT or f.startswith("plan:refund") or f.startswith("payment:")


def _is_abnormal_audit_field(f: str) -> bool:
    return f == "account:disable" or f.startswith("plan:refund") or (f.startswith("payment:") and "mismatch" in f)


def _comment_prefix() -> str:
    """平台下单 / 平仓时写进备注的前缀（大写）；空 = 没配。每次现读（测试会改它）。
    The platform's comment prefix, upper-cased; '' = not configured. Read per call."""
    return (settings.GATEWAY_COMMENT_PREFIX or "").strip().upper()


def _effective_reason(t) -> str:
    """平仓腿的「有效 reason」：reason 有值就用它（大写）；为空（2026-09 中旬之前的老行）就看
    备注开头（不分大小写）：
      平台前缀（前缀没配时跳过） → DEALER（平台自己平的，与「DEALER + 前缀」同样是平台腿）
      `[sl` → SL；`[tp` → TP；`[so` → SO；其余（含空备注） → OTHER。
    前缀先判：默认前缀 PRISMX 与三种 `[xx` 不会重叠；万一配得重叠，以前缀为准——与
    _effective_reason_sql 逐条同序，列表、子分类、只看异常、爆仓合并、盈亏配对全用这一个口径。
    A leg's effective reason: its reason (upper-cased) when set; for blank-reason
    legacy rows (before mid-September 2026) the comment's start, case-insensitive:
    the platform prefix (skipped when unset) -> DEALER (a platform leg, like DEALER +
    prefix); `[sl` -> SL, `[tp` -> TP, `[so` -> SO; anything else (empty included) ->
    OTHER. The prefix is checked first (PRISMX never overlaps the `[xx` marks), in
    the same order as _effective_reason_sql — the one rule behind the list, the
    sub-tabs, the abnormal filter, stop-out grouping and P&L matching."""
    reason = (t.reason or "").upper()
    if reason:
        return reason
    comment = (t.comment or "").upper()
    prefix = _comment_prefix()
    if prefix and comment.startswith(prefix):
        return _LEGACY_PLATFORM_REASON
    for mark, inferred in _COMMENT_REASON_MARKS:
        if comment.startswith(mark):
            return inferred
    return _OTHER_REASON


def _comment_starts_sql(mark: str):
    # COALESCE：备注为空时是 FALSE 而不是 NULL / FALSE rather than NULL on a NULL comment
    return func.upper(func.coalesce(ClosedTrade.comment, "")).like(_like_escape(mark) + "%", escape="\\")


def _effective_reason_sql():
    """_effective_reason 的 SQL 版（CASE，分支同序），结果永远不是 NULL——取反、NOT IN 都安全
    （`NULL IN (…)` 是 NULL，取 NOT 还是 NULL，以前 reason 为空的行会被整行滤掉）。只当筛选条件
    用，created_at 上不套函数，(created_at, id) 索引照走。
    _effective_reason in SQL (a CASE with the same branches in the same order).
    Never NULL, so negations are safe (`NOT (NULL IN …)` is NULL and used to drop
    blank-reason rows). A filter only — created_at stays bare for the index."""
    ct = ClosedTrade
    whens = [(and_(ct.reason.isnot(None), ct.reason != ""), func.upper(ct.reason))]
    prefix = _comment_prefix()
    if prefix:
        whens.append((_comment_starts_sql(prefix), _LEGACY_PLATFORM_REASON))
    whens += [(_comment_starts_sql(mark), inferred) for mark, inferred in _COMMENT_REASON_MARKS]
    return case(*whens, else_=_OTHER_REASON)


def _platform_leg_cond():
    """平台自己发起的平仓腿：有效 reason 是 DEALER / EXPERT 且备注以 GATEWAY_COMMENT_PREFIX 开头
    （不分大小写，与 routers/gateway 的归属判断同口径）。也就是
    `备注 LIKE 前缀% AND (reason 为空 OR reason IN ('DEALER','EXPERT'))`——reason 为空的老平台腿
    也算，盈亏补到对应的 CLOSE 指令上，不再单独冒出一行「其它」、指令那边一直「盈亏同步中」。
    前缀配成空 = 只看 reason（reason 为空的腿这时没有任何平台证据，不算）。永远不是 NULL。
    A platform-initiated closing leg: effective reason DEALER / EXPERT and a comment
    starting with the prefix, i.e. `comment LIKE prefix% AND (reason blank OR reason
    IN (DEALER, EXPERT))` — legacy blank-reason platform legs included, so their P&L
    lands on the CLOSE command instead of an extra "other" line. An empty prefix
    means reason alone (a blank reason then carries no platform evidence). Never NULL.

    直接写成上面那条式子而不套 CASE：每次列表都要跑它，EXPLAIN 里好读；与 _is_platform_leg
    逐行一致由测试守着。
    Written as the formula above rather than via the CASE (it runs on every list
    query and reads better in EXPLAIN); a test keeps it equal to _is_platform_leg."""
    ct = ClosedTrade
    blank = or_(ct.reason.is_(None), ct.reason == "")
    # FALSE AND NULL 是 FALSE：reason 为空时整个是 FALSE，不是 NULL / never NULL on a NULL reason
    reason_ok = and_(~blank, func.upper(ct.reason).in_(_PLATFORM_CLOSE_REASONS))
    prefix = _comment_prefix()
    if not prefix:
        return reason_ok
    return and_(_comment_starts_sql(prefix), or_(blank, reason_ok))


def _is_platform_leg(leg) -> bool:
    """_platform_leg_cond 的 Python 版 / _platform_leg_cond in Python."""
    if _effective_reason(leg) not in _PLATFORM_CLOSE_REASONS:
        return False
    prefix = _comment_prefix()
    return not prefix or (leg.comment or "").upper().startswith(prefix)


def _shift_minutes(col, minutes: int, dialect: str):
    """SQL 里给时间列加减几分钟（Postgres 用 interval，SQLite 用 datetime()）。
    A timestamp column shifted by N minutes in SQL (interval on Postgres, datetime() on SQLite)."""
    if dialect == "postgresql":
        return col + literal_column(f"interval '{int(minutes)} minutes'")
    return func.datetime(col, f"{int(minutes):+d} minutes")


def _close_all_failed_exists(dialect: str = "postgresql"):
    """「一键平仓行有失败子单」：同一用户、子单号以 <批次号># 开头、状态 REJECTED/FAILED、
    （行带账号时）同一账号。批次号里有 `_`，拼 LIKE 前在 SQL 里转义。
    子单的 created_at 限在这一行前后 _CLOSE_ALL_CHILD_WINDOW 内：子单只在 close_all.queue 那一个
    请求里建（与这一行同一个事务，相差几毫秒；并发重放补排也只晚几秒），补录行的时间就是最早
    那张子单的时间。有了这个范围，相关子查询在 idx_orders_user_status_created
    (user_id, status, created_at) 上只扫一小段，而不是这个用户全部的失败单。
    A close-all row with a failed child; the batch id contains `_`, escaped in SQL.
    Children are bounded to ±_CLOSE_ALL_CHILD_WINDOW around the row: they are created
    only in close_all.queue's request (same transaction as the row; a concurrent
    replay's top-up is seconds later) and the backfill times its row at the earliest
    child. The bound turns the correlated subquery into a short range on
    idx_orders_user_status_created instead of all of the user's failed orders."""
    o2 = aliased(Order)
    ev = ActivityEvent
    pattern = func.replace(
        func.replace(func.replace(ev.ref_id, "\\", "\\\\", type_=String), "%", "\\%", type_=String),
        "_", "\\_", type_=String,
    ) + "#%"
    window = int(_CLOSE_ALL_CHILD_WINDOW.total_seconds() // 60)
    return exists().where(
        o2.user_id == ev.user_id,
        o2.status.in_(_ABNORMAL_ORDER_STATUSES),
        o2.created_at >= _shift_minutes(ev.created_at, -window, dialect),
        o2.created_at <= _shift_minutes(ev.created_at, window, dialect),
        o2.client_order_id.like(pattern, escape="\\"),
        or_(ev.mt5_login.is_(None), o2.mt5_login == ev.mt5_login),
    )


def _event_kinds(cat: str, sub: str) -> list[str] | None:
    """activity_events 在这个分类下要哪些 kind；None = 全要。交易的两个子分类里：
    「止盈止损」没有事件；「开平仓」只要一键平仓与结果更正——自动仓管设置既不是开平仓也不是
    改止损，只出现在「交易 · 全部」里。
    The activity_events kinds wanted for a category; None = all. Under trade, the
    SL/TP tab has no events and open/close takes close-all and corrections only;
    auto-manage settings belong to neither sub-tab, only to trade · all."""
    if cat == "all":
        return None
    kinds = sorted(k for k, c in al.KIND_CATEGORY.items() if c == cat)
    if cat == "trade":
        if sub == "sltp":
            return []
        if sub == "open_close":
            return [al.TRADE_CLOSE_ALL, al.TRADE_CORRECTED]
    return kinds


def _sources(
    db: Session, cat: str, sub: str, abnormal: bool, scope: _Scope,
    since: datetime | None, until: datetime | None,
) -> "OrderedDict[str, _Source]":
    """按分类 / 子分类 / 筛选决定查哪几个源、各带什么条件（只查需要的源）。
    Which sources a request needs and their filters — unneeded sources aren't queried."""
    if cat != "trade":
        sub = "all"
    out: OrderedDict[str, _Source] = OrderedDict()
    trade_ids = scope.trade_user_ids()

    def bounds(col) -> list:
        conds = []
        if since is not None:
            conds.append(col >= since)
        if until is not None:
            conds.append(col < until)
        return conds

    # u：注册。只按账号筛 / 只看异常时没有它 / sign-ups; none for login or abnormal filters
    if cat in ("all", "account") and not abnormal and scope.login is None:
        conds = bounds(User.created_at)
        if scope.user_ids is not None:
            conds.append(User.id.in_(scope.user_ids))
        out["u"] = _Source(
            "u", db, (User.id, User.created_at, User.google_linked_at, User.invite_code),
            User.created_at, User.id, conds,
        )

    # e：activity_events
    kinds = _event_kinds(cat, sub)
    if cat != "admin" and kinds != []:
        ev = ActivityEvent
        conds = bounds(ev.created_at)
        if kinds is not None:
            conds.append(ev.kind.in_(kinds))
        if trade_ids is not None:
            conds.append(ev.user_id.in_(trade_ids))
        if scope.login is not None:
            conds.append(ev.mt5_login == scope.login)
        if abnormal:
            conds.append(or_(
                ev.kind.in_(sorted(al.ABNORMAL_KINDS)),
                and_(ev.kind == al.TRADE_CLOSE_ALL, _close_all_failed_exists(db.get_bind().dialect.name)),
            ))
        out["e"] = _Source("e", db, ev, ev.created_at, ev.id, conds)

    # o：交易指令 / trade commands
    if cat in ("all", "trade"):
        conds = bounds(Order.created_at)
        if not abnormal:
            # 一键平仓子单由 trade.close_all 那一行代表；只看异常时失败 / 未知的子单也单独出现。
            # Close-all children are represented by the trade.close_all row; with the
            # abnormal filter on, failed / unknown children show up on their own too.
            conds.append(~Order.client_order_id.like(_like_escape(CLOSE_ALL_PREFIX) + "%", escape="\\"))
        if sub == "sltp":
            conds.append(Order.action == "MODIFY")
        elif sub == "open_close":
            conds.append(or_(Order.action.is_(None), Order.action != "MODIFY"))
        if trade_ids is not None:
            conds.append(Order.user_id.in_(trade_ids))
        if scope.login is not None:
            conds.append(Order.mt5_login == scope.login)
        if abnormal:
            conds.append(or_(
                Order.status.in_(_ABNORMAL_ORDER_STATUSES),
                Order.message.like("%" + _like_escape(_SLTP_FAILED_MARK) + "%", escape="\\"),
            ))
        out["o"] = _Source("o", db, Order, Order.created_at, Order.id, conds)

    # c：MT5 侧平仓成交（不含平台自己发起的平仓腿）。子分类、只看异常都按「有效 reason」
    # （老行 reason 为空时从备注推断，见 _effective_reason），与翻译、爆仓合并同口径。
    # MT5-side closing deals (platform legs excluded); sub-tabs and the abnormal
    # filter use the effective reason, like the translation and stop-out grouping.
    if cat in ("all", "trade"):
        ct = ClosedTrade
        conds = bounds(ct.created_at)
        conds.append(~_platform_leg_cond())
        if sub == "sltp":
            conds.append(_effective_reason_sql().in_(_SLTP_REASONS))
        elif sub == "open_close":
            conds.append(_effective_reason_sql().notin_(_SLTP_REASONS))
        if trade_ids is not None:
            conds.append(ct.user_id.in_(trade_ids))
        if scope.login is not None:
            conds.append(ct.mt5_login == scope.login)
        if abnormal:
            conds.append(_effective_reason_sql() == "SO")
        out["c"] = _Source("c", db, ct, ct.created_at, ct.id, conds)

    # a：审计 / admin audit
    if cat in ("all", "account", "admin") and scope.login is None:
        a = AdminAuditLog
        conds = bounds(a.created_at)
        # 幸运轮盘中奖送的 PRO 天数是用户本人触发的，产品决定不进操作日志（也不能显示成管理员动作）。
        # PRO days won on the lucky wheel are the user's own doing; by product decision they stay out of
        # the log (and must never read as an admin action).
        conds.append(~a.field.like(LUCKY_AUDIT_PREFIX + "%"))
        if cat == "account":
            conds.append(_account_field_cond())
        elif cat == "admin":
            conds.append(~_account_field_cond())
        if scope.user_ids is not None:
            conds.append(or_(a.target_user_id.in_(scope.user_ids), a.admin_user_id.in_(scope.user_ids)))
        if abnormal:
            conds.append(or_(
                a.field == "account:disable",
                a.field.like("plan:refund%"),
                a.field.like("payment:%mismatch%"),
            ))
        out["a"] = _Source("a", db, a, a.created_at, a.id, conds)
    return out


# ─────────────────────────────────────────────────────────────────────────────
# 翻页与归并 / paging and merging
# ─────────────────────────────────────────────────────────────────────────────
def _floor_audit(rows: list[_Row]) -> datetime | None:
    """审计源：页里的组最远还可能接上多旧的行（同一次操作 / 旧行链 2 秒；自动降级 120 秒，
    以留下的那一条为准）。与 _group_audit 同一套窗口。
    How far back the audit groups on this page may still reach (same windows as
    _group_audit)."""
    floors: list[datetime] = []
    kept: dict[str, datetime] = {}
    for r in rows:
        a = r.obj
        f = a.field or ""
        if f == _AUTO_EXPIRE_FIELD:
            k = kept.get(a.target_user_id)
            if k is None or k - r.ts > _AUTO_EXPIRE_WINDOW:
                kept[a.target_user_id] = r.ts
        elif a.op_id or _audit_family(f) is not None:
            floors.append(r.ts - _AUDIT_CHAIN)
    floors.extend(ts - _AUTO_EXPIRE_WINDOW for ts in kept.values())
    return min(floors) if floors else None


def _floor_deals(rows: list[_Row]) -> datetime | None:
    """平仓源：每个账号当前那组爆仓（以组里最新一条为准）往前 60 秒。
    Deals: 60s before the head of each account's latest stop-out group."""
    heads: dict[str, datetime] = {}
    for r in rows:
        t = r.obj
        if _effective_reason(t) != "SO":
            continue
        h = heads.get(t.mt5_login)
        if h is None or h - r.ts > _SO_WINDOW:
            heads[t.mt5_login] = r.ts
    return min(h - _SO_WINDOW for h in heads.values()) if heads else None


_FLOORS = {"a": _floor_audit, "c": _floor_deals}


def _page(
    sources: "OrderedDict[str, _Source]", state: dict[str, Any], limit: int,
) -> tuple[dict[str, list[_Row]], dict[str, Any], bool]:
    """取一页：各源 LIMIT limit+1 → 归并取前 limit 行 → 审计 / 平仓源把页尾没结束的组补齐
    → 算新游标。返回 (各源本页的行, 新游标状态, 是否全部到底)。
    One page: limit+1 rows per source, merge the first `limit`, finish groups the
    page ends inside, compute the new cursor. Returns (rows per source, new state,
    everything exhausted)."""
    buffers: dict[str, list[_Row]] = {}
    may_have_more: dict[str, bool] = {}
    for name, src in sources.items():
        pos = state.get(name)
        if pos == "end":
            buffers[name] = []
            may_have_more[name] = False
            continue
        rows = src.fetch(pos, limit + 1)
        buffers[name] = rows
        may_have_more[name] = len(rows) == limit + 1

    # 归并：同一时间戳按源顺序；同一源内保持数据库给的 (ts DESC, id DESC) 次序（heapq.merge
    # 对相等的键保持各输入内部的先后）。
    # Merge: ties broken by source order; within a source the database's
    # (ts DESC, id DESC) order is kept (heapq.merge is stable per input).
    taken = {name: 0 for name in buffers}
    picked = 0
    for r in heapq.merge(*buffers.values(), key=lambda r: (-_us(r.ts), _SRC_RANK[r.src])):
        if picked >= limit:
            break
        taken[r.src] += 1
        picked += 1

    out: dict[str, list[_Row]] = {}
    new_state: dict[str, Any] = {}
    for name, rows in buffers.items():
        used = rows[: taken[name]]
        pool = rows[taken[name]:]
        more = may_have_more[name]
        floor_fn = _FLOORS.get(name)
        if floor_fn is not None and used:
            used, pool, more = _extend(sources[name], used, pool, more, floor_fn)
        out[name] = used
        if not pool and not more:
            new_state[name] = "end"
        elif used:
            new_state[name] = (used[-1].ts, used[-1].id)
        else:
            new_state[name] = state.get(name)
    done = all(v == "end" for v in new_state.values())
    return out, new_state, done


def _extend(src: _Source, used: list[_Row], pool: list[_Row], more: bool, floor_fn):
    """页尾的组没结束：沿这个源继续取，直到下一行比所有未结束组的窗口都旧（最多再取
    _GROUP_EXTRA_MAX 行）。先用已经取到内存里的剩余行，不够再分批查库。
    Keep reading this source while the next row is still inside some open group's
    window (≤ _GROUP_EXTRA_MAX extra rows), using rows already in memory first."""
    used = list(used)
    pool = list(pool)
    extra = 0
    while extra < _GROUP_EXTRA_MAX:
        floor = floor_fn(used)
        if floor is None:
            break
        if not pool:
            if not more:
                break
            n = min(100, _GROUP_EXTRA_MAX - extra) + 1
            last = used[-1]
            pool = src.fetch((last.ts, last.id), n)
            more = len(pool) == n
            if not pool:
                break
        nxt = pool[0]
        if nxt.ts < floor:
            break
        used.append(pool.pop(0))
        extra += 1
    return used, pool, more


# ─────────────────────────────────────────────────────────────────────────────
# 中间形态：一行或一组 → _Proto，补充信息之后再定稿成输出的 Item。
# Intermediate form: a row or a group -> _Proto, finalised into an Item after
# enrichment.
# ─────────────────────────────────────────────────────────────────────────────
@dataclass
class _Proto:
    key: str
    src: str
    ts: datetime
    kind: str
    seq: int = 0
    params: dict = field(default_factory=dict)
    status: str = "ok"
    tags: list = field(default_factory=list)
    abnormal: bool = False
    # self / system / auto / broker / admin / agent；"role" = 按操作人当前角色在定稿时判
    actor_type: str = "self"
    actor_id: str | None = None
    user_id: str | None = None
    login: str | None = None
    at: datetime | None = None
    users_count: int | None = None
    children: list | None = None
    obj: Any = None
    # (user_id, login, ticket)：这一行涉及的仓位 / the position this row concerns
    pos: tuple | None = None
    leg: Any = None
    drop: bool = False
    # 平仓腿：同一成交在页内的其它持有人（共享账号）/ other holders of a shared deal on the page
    dup_users: list = field(default_factory=list)
    # 审计组：按 (目标, 字段族) 分好的子组 / audit groups split by (target, family)
    audit_rows: list | None = None
    family: str | None = None


def _walk(protos: Iterable[_Proto]):
    for p in protos:
        yield p
        if p.children:
            yield from p.children


# ── admin_audit_logs ────────────────────────────────────────────────────────
def _audit_family(f: str) -> str | None:
    """字段 → 字段族（同族的行才会合成一行）；系统 / 本人的会员行返回 None（各自一行）。
    认不出来的字段落进 "other:<field>"，最终是 admin.other——绝不丢。
    field -> family (rows group only within a family); account-category system rows
    return None (one line each). Unknown fields become "other:<field>" (admin.other)."""
    if f in _USER_FIELDS:
        return "user"
    if _is_account_field(f):
        return None
    parts = f.split(":")
    head = parts[0]
    if head == "account" and len(parts) == 2 and parts[1] in ("disable", "enable", "verify_email"):
        return f
    if head == "setting" and len(parts) >= 2:
        return "setting"
    if head == "gamification" and len(parts) >= 2:
        return "gamification"
    if head == "ops" and len(parts) >= 2:
        return "ops"
    if head == "announcement" and len(parts) == 2 and parts[1] in ("create", "update", "delete"):
        return "announcement"
    if head == "email" and len(parts) == 2 and parts[1] in ("send", "cancel", "resume"):
        return "email"
    if head == "email_auto" and len(parts) == 2:
        return "email_auto"
    if head == "lucky" and len(parts) == 2:
        return "lucky"
    if head == "invite" and len(parts) == 2:
        return f"invite:{parts[1]}"
    if head == "invite" and len(parts) == 3 and parts[2] == "agent":
        return f"invite:{parts[1]}:agent"
    # rev 50 起链接主人变更记成 link_owner:{code}，与旧的 invite:{code}:agent 同一族、同一种事件。
    # Since rev 50 owner changes are link_owner:{code}, same family and kind as invite:{code}:agent.
    if head == "link_owner" and len(parts) == 2:
        return f"invite:{parts[1]}:agent"
    if head == "agent" and len(parts) == 3 and parts[2] in ("plan", "plan_expires_at", "extend_days"):
        return f"agent:{parts[1]}"
    if head == "competition" and len(parts) == 4 and parts[1] == "participant" and parts[3] in ("disqualified", "nameHidden"):
        return f"competition:participant:{parts[2]}"
    if head == "competition" and len(parts) == 3 and parts[1] == "settle":
        return f"competition:{parts[2]}"
    if head == "competition" and len(parts) == 3 and parts[1] not in ("participant", "settle"):
        return f"competition:{parts[1]}"
    if head == "ticket" and len(parts) == 3:
        return f"ticket:{parts[1]}"
    return f"other:{f}"


# 没有目标用户的平台级操作（target_user_id 是操作者自己占位）→ user 留空
# Platform-wide families whose target_user_id is just the actor standing in
def _placeholder_family(family: str) -> bool:
    return (
        family in ("setting", "gamification", "ops", "announcement", "email", "email_auto", "lucky")
        or (family.startswith("invite:") and not family.endswith(":agent"))
        or (family.startswith("competition:") and not family.startswith("competition:participant:"))
    )
