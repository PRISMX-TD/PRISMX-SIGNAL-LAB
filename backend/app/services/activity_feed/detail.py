"""单条详情 / one item in detail"""
from __future__ import annotations

from dataclasses import replace
from datetime import timedelta

from sqlalchemy import or_
from sqlalchemy.orm import Session

from app.models import ActivityEvent, AdminAuditLog, ClosedTrade, Order, User
from app.services import activity_log as al
from app.services.auto_manage import AUTO_KIND_TRAIL, auto_command_kind
from app.services.close_all import batch_of
from app.services.gateway_binding import is_removed
from app.services.order_payload import order_source_tag
from .kinds import AUTO_SL, CATS, _EPOCH, _SO_WINDOW, _SRC_RANK
from .values import FeedError, _BAD_TEXT, _bad_text, _iso, _naive_utc, _us
from .sources import (
    _Proto, _Row, _audit_family, _effective_reason_sql, _is_abnormal_audit_field,
    _is_account_field, _is_platform_leg, _resolve_scope, _set_timeout,
)
from .protos import (
    _audit_proto, _collapse_shared_deals, _deal_proto, _event_proto, _group_audit,
    _group_stopouts, _merge_auto_trails, _order_kind, _order_position, _order_proto,
    _register_proto,
)
from .context import _Ctx, _enrich, _match_platform_legs
from .listing import _auth_lost, _safe_finalize


# ─────────────────────────────────────────────────────────────────────────────
# 详情：GET /admin/activity/item?key=… / detail
# ─────────────────────────────────────────────────────────────────────────────
def _order_raw(o: Order) -> dict:
    return {
        "client_order_id": o.client_order_id, "action": o.action, "status": o.status,
        "symbol": o.symbol, "side": o.side, "volume": o.volume, "pos_volume": o.pos_volume,
        "ticket": o.ticket, "mt5_login": o.mt5_login, "mt5_ticket": o.mt5_ticket, "mt5_position": o.mt5_position,
        "filled_price": o.filled_price, "price": o.price, "pending_type": o.pending_type,
        "sl": o.sl, "tp": o.tp, "prev_sl": o.prev_sl, "prev_tp": o.prev_tp,
        "message": o.message, "source": o.source, "src": order_source_tag(o), "signal_id": o.signal_id,
        "batch": batch_of(o.client_order_id), "trade_mode": o.trade_mode,
        "created_at": _iso(_naive_utc(o.created_at)), "updated_at": _iso(_naive_utc(o.updated_at)),
    }


def _deal_raw(t: ClosedTrade) -> dict:
    return {
        "deal_ticket": t.deal_ticket, "position_ticket": t.position_ticket, "reason": t.reason,
        "comment": t.comment, "verified": t.verified, "symbol": t.symbol, "side": t.side,
        "close_volume": t.close_volume, "close_price": t.close_price, "profit": t.profit,
        "gross_profit": t.gross_profit, "commission": t.commission, "swap": t.swap,
        "sl": t.sl, "tp": t.tp, "open_time": _iso(_naive_utc(t.open_time)), "open_price": t.open_price,
        "closed_at": _iso(_naive_utc(t.closed_at)), "created_at": _iso(_naive_utc(t.created_at)),
    }


def _audit_raw(rows: list[AdminAuditLog], ctx: _Ctx) -> dict:
    return {
        "rows": [
            {
                "id": a.id, "field": a.field, "old": a.old_value, "new": a.new_value,
                "actor": ctx.user_ref(a.admin_user_id), "target": ctx.user_ref(a.target_user_id),
                "op_id": a.op_id, "created_at": _iso(_naive_utc(a.created_at)),
            }
            for a in rows
        ]
    }


def _event_raw(e: ActivityEvent) -> dict:
    return {
        "kind": e.kind, "actor_type": e.actor_type, "actor_id": e.actor_id, "ref_id": e.ref_id,
        "mt5_login": e.mt5_login, "data": al.decode_data(e.data), "created_at": _iso(_naive_utc(e.created_at)),
    }


def _user_raw(u) -> dict:
    return {
        "created_at": _iso(_naive_utc(u.created_at)),
        "google_linked_at": _iso(_naive_utc(u.google_linked_at)),
        "invite_code": u.invite_code,
    }


def _audit_row_filter(db: Session, cat: str | None, abnormal: bool, q: str | None, user_id: str | None):
    """列表当时的筛选在审计行上的同一套判断（与 _sources 里审计源的条件一一对应），给详情还原
    「列表上那一组」用。全在 Python 里判断；只有带 q 时多一条查人的查询。没有筛选返回 None。
    The list's filters as a predicate on audit rows (mirroring the audit source in
    _sources), so the detail rebuilds the group the list showed. Pure Python; a q
    costs one user lookup. None when nothing filters."""
    preds = []
    if cat == "account":
        preds.append(lambda a: _is_account_field(a.field or ""))
    elif cat == "admin":
        preds.append(lambda a: not _is_account_field(a.field or ""))
    if abnormal:
        preds.append(lambda a: _is_abnormal_audit_field(a.field or ""))
    if q or user_id:
        scope = _resolve_scope(db, q, user_id, None)
        # 搜的是账号号时列表根本不查审计源；搜不到人时列表是空的——这两种都不按用户筛
        # A login search skips the audit source and an empty scope lists nothing: no user filter then
        if scope.login is None and not scope.empty and scope.user_ids is not None:
            ids = set(scope.user_ids)
            preds.append(lambda a: a.target_user_id in ids or a.admin_user_id in ids)
    if not preds:
        return None
    return lambda a: all(f(a) for f in preds)


def _resolve_audit_group(db: Session, head: AdminAuditLog, keep=None) -> list[AdminAuditLog]:
    """详情里还原列表上的那一组。有 op_id：同一操作人名下同一 op_id 的全部行（走
    admin_user_id 索引，op_id 本身没有索引）；没有：同一操作人前后 5 分钟的行重新按同一套
    规则分组，取包含这一行的那组。keep = 列表当时的筛选（_audit_row_filter）：先按它滤掉列表
    上看不到的行再分组，抽屉才与被点的那一行一致（按用户筛时批量操作只剩这个人的那几行）。
    Rebuild the list's group for the detail view: rows of the same op_id under the
    same actor (admin_user_id index; op_id has none), or — for legacy rows — the
    actor's rows within ±5 minutes regrouped by the same rules. `keep` is the list's
    filter (_audit_row_filter), applied before grouping so the drawer matches the
    clicked row (a user-filtered bulk edit keeps only that user's rows)."""
    q = db.query(AdminAuditLog).filter(AdminAuditLog.admin_user_id == head.admin_user_id)
    if head.op_id:
        q = q.filter(AdminAuditLog.op_id == head.op_id)
    else:
        ts = _naive_utc(head.created_at)
        q = q.filter(
            AdminAuditLog.op_id.is_(None),
            AdminAuditLog.created_at >= ts - timedelta(minutes=5),
            AdminAuditLog.created_at <= ts + timedelta(minutes=5),
        )
    rows = q.order_by(AdminAuditLog.created_at.desc(), AdminAuditLog.id.desc()).all()
    if keep is not None:
        rows = [a for a in rows if a.id == head.id or keep(a)]
    # 同一套分组规则（含丢掉只差时区写法的行）/ same grouping rules, noise rows dropped too
    wrapped = [_Row("a", _naive_utc(a.created_at), a.id, a) for a in rows]
    for g in _group_audit(wrapped):
        if any(r.id == head.id for r in g):
            return [r.obj for r in g]
    return [head]


def _position_rows(db: Session, pos: tuple) -> tuple[list[Order], list[ClosedTrade]]:
    """一个仓位的全部指令（这个用户名下，走 user_id 索引）与全部平仓腿
    （idx_closed_trades_position）。
    Every command (the user's, via the user_id index) and every closing leg
    (idx_closed_trades_position) of one position."""
    uid, login, ticket = pos
    orders = (
        db.query(Order)
        .filter(
            Order.user_id == uid,
            or_(Order.mt5_login == login, Order.mt5_login.is_(None)),
            or_(Order.ticket == ticket, Order.mt5_position == ticket, Order.mt5_ticket == ticket),
        )
        .order_by(Order.created_at.asc(), Order.id.asc())
        .all()
    )
    legs = (
        db.query(ClosedTrade)
        .filter(ClosedTrade.user_id == uid, ClosedTrade.mt5_login == login, ClosedTrade.position_ticket == ticket)
        .all()
    )
    legs.sort(key=lambda t: (_naive_utc(t.closed_at) or _EPOCH, t.deal_ticket or 0, t.id))
    return orders, legs


def _position_protos(orders: list[Order], legs: list[ClosedTrade], pos: tuple) -> list[_Proto]:
    """仓位的指令 + 非平台平仓腿 → proto（平台腿的盈亏已经补在 CLOSE 指令上）。
    The position's commands plus its non-platform legs."""
    protos = [_order_proto(o) for o in orders]
    protos += [_deal_proto(t) for t in legs if not _is_platform_leg(t)]
    for p in protos:
        if p.src == "o" and p.pos is None:
            p.pos = pos
    return protos


def _position_steps(db: Session, ctx: _Ctx, pos: tuple, rows: tuple | None = None) -> dict:
    """「这笔仓位的完整经过」：两条带索引的查询——这个用户名下指向该仓位的全部指令（user_id
    索引）、该仓位的全部平仓腿（idx_closed_trades_position）。平台平仓腿不单列，盈亏已经
    补在 CLOSE 指令上；total_pnl 是全部腿的盈亏之和。rows = 已经查过的 _position_rows 结果
    （t: 详情先查过一次），不再重复查。
    The position's full story: two indexed queries (the user's commands touching it,
    and its closing legs). Platform legs are folded into the CLOSE commands;
    total_pnl sums every leg. `rows` reuses an earlier _position_rows result."""
    ticket = pos[2]
    orders, legs = rows if rows is not None else _position_rows(db, pos)
    ctx.legs[pos] = legs
    protos = _position_protos(orders, legs, pos)
    ctx.load_pending_originals(protos)
    ctx.load_accounts(protos)
    ctx.load_users(protos)
    _match_platform_legs(protos, ctx)
    protos.sort(key=lambda p: (p.at or p.ts, p.ts))
    steps = [it for it in (_safe_finalize(p, ctx, child=True) for p in protos) if it is not None]
    total = round(sum(float(t.profit or 0.0) for t in legs), 8) if legs else None
    return {"ticket": ticket, "steps": steps, "total_pnl": total}


def _is_trail_order(o: Order) -> bool:
    return _order_kind(o) == AUTO_SL and auto_command_kind(o.client_order_id) == AUTO_KIND_TRAIL


def _trail_run(orders: list[Order], newest: Order, oldest_id: str, abnormal_only: bool) -> list[Order]:
    """t:<最新>:<最早> 那一串：这笔仓位里 (created_at, id) 落在两头之间（含两头）的全部追踪
    止损，新的在前。列表合并的就是这一段——中间只可能有被筛选藏掉的别的指令，而追踪止损本身
    只会被「只看异常」藏掉，所以 abnormal_only 时也只留异常的那几次。
    The run a `t:<newest>:<oldest>` key names: every trailing move of the position
    whose (created_at, id) lies between both ends inclusive, newest first. That is
    exactly what the list merged — anything else in between was hidden by a filter,
    and trailing moves themselves are only hidden by the abnormal filter, hence
    abnormal_only."""
    oldest = next((x for x in orders if x.id == oldest_id), None)
    lo_ts, hi_ts = _naive_utc(oldest.created_at) if oldest else None, _naive_utc(newest.created_at)
    if oldest is None or lo_ts is None or hi_ts is None:
        return []
    lo, hi = (lo_ts, oldest.id), (hi_ts, newest.id)
    run = []
    for x in orders:
        ts = _naive_utc(x.created_at)
        if ts is None or not _is_trail_order(x) or not (lo <= (ts, x.id) <= hi):
            continue
        if abnormal_only and x.id not in (oldest.id, newest.id) and not _order_proto(x).abnormal:
            continue
        run.append(x)
    run.sort(key=lambda x: (_naive_utc(x.created_at), x.id), reverse=True)
    return run


def _trail_group(run: list[Order], pos: tuple) -> _Proto:
    """一串追踪止损 → 与 _merge_auto_trails 同形状的合并行（组头的副本是第一个子项）。
    A run of trailing moves -> the same merged shape _merge_auto_trails builds."""
    ps = [_order_proto(x) for x in run]
    for c in ps:
        c.pos = c.pos or pos
    head = ps[0]
    if len(ps) > 1:
        head.children = [replace(head, children=None, params={}, tags=list(head.tags)), *ps[1:]]
    return head


def get_item(
    db: Session, key: str, *, cat: str | None = None, abnormal: bool = False,
    q: str | None = None, user_id: str | None = None,
) -> dict | None:
    """GET /admin/activity/item 的全部逻辑。key 格式见 Item.key；找不到返回 None（404），
    格式不对抛 FeedError（400）。cat / abnormal / q / user_id = 列表当时的筛选（可选）：合并行
    （g: 审计组、t: 追踪止损）按它还原成列表上的那一组，抽屉不会与被点的那一行对不上。返回的
    item.key 恒等于请求的 key。
    The whole of GET /admin/activity/item. None when not found (404); a malformed
    key raises FeedError (400). cat / abnormal / q / user_id are the list's filters
    (optional): merged rows (g: audit groups, t: trailing runs) are rebuilt as the
    list showed them, so the drawer never contradicts the clicked row. item.key
    always equals the requested key."""
    if any(_bad_text(v) for v in (key, cat, q, user_id)):
        raise FeedError(_BAD_TEXT)
    prefix, sep, ident = (key or "").partition(":")
    if not sep or not ident or prefix not in ("o", "t", "d", "s", "e", "u", "a", "g"):
        raise FeedError("key 格式不对 / malformed key")
    cat = (cat or "").strip() or None
    if cat is not None and cat not in CATS:
        raise FeedError(f"未知分类 / unknown cat: {cat}")
    _set_timeout(db)
    ctx = _Ctx(db)
    protos: list[_Proto] = []
    raw: dict = {}
    pos: tuple | None = None
    pos_rows: tuple | None = None

    if prefix in ("o", "t"):
        oid, _, oldest_id = ident.partition(":") if prefix == "t" else (ident, "", "")
        o = db.get(Order, oid)
        if o is None:
            return None
        protos = [_order_proto(o)]
        raw = _order_raw(o)
        pos = protos[0].pos
        if prefix == "t" and pos is not None:
            pos_rows = _position_rows(db, pos)
            orders, legs = pos_rows
            ctx.legs[pos] = legs
            if oldest_id:
                # 合并过的追踪止损：按 key 里的两头原样取回列表上那一串（不在整段历史上重新合并）
                # A merged trailing run: take back exactly the run the key names (no re-merge)
                run = _trail_run(orders, o, oldest_id, bool(abnormal))
                if run:
                    protos = [_trail_group(run, pos)]
            else:
                # 旧格式 t:<id>：在这笔仓位的全部经过上重跑同一条合并规则，取以它为组头的那组
                # Old-style t:<id>: rerun the rule over the position's history
                # 先反转再稳定排序：同一时间戳按 id 倒序，与列表一致 / ties in id-desc order, as listed
                hist = sorted(reversed(_position_protos(orders, legs, pos)), key=lambda p: (-_us(p.ts), _SRC_RANK[p.src]))
                merged = [p for p in _merge_auto_trails(hist) if p.key.startswith(f"t:{oid}:")]
                if merged:
                    protos = merged
    elif prefix == "d":
        t = db.get(ClosedTrade, ident)
        if t is None:
            return None
        protos = [_deal_proto(t)]
        raw = _deal_raw(t)
        pos = protos[0].pos
    elif prefix == "s":
        head = db.get(ClosedTrade, ident)
        if head is None:
            return None
        ts = _naive_utc(head.created_at)
        legs = (
            db.query(ClosedTrade)
            .filter(
                ClosedTrade.mt5_login == head.mt5_login, _effective_reason_sql() == "SO",
                ClosedTrade.created_at >= ts - _SO_WINDOW, ClosedTrade.created_at <= ts,
            )
            .order_by(ClosedTrade.created_at.desc(), ClosedTrade.id.desc())
            .all()
        )
        # 组头排第一（同一时间戳的别的腿不能抢走组头）/ the requested head first
        legs.sort(key=lambda t: t.id != head.id)
        protos = [_deal_proto(t) for t in legs] or [_deal_proto(head)]
        _collapse_shared_deals(protos)
        protos = [p for p in _group_stopouts(protos) if not p.drop][:1]
        raw = {"legs": [_deal_raw(t) for t in legs]}
    elif prefix == "e":
        e = db.get(ActivityEvent, ident)
        if e is None:
            return None
        protos = [_event_proto(e)]
        raw = _event_raw(e)
        if e.kind == al.TRADE_CORRECTED and e.ref_id:
            ref = db.get(Order, e.ref_id)
            if ref is not None:
                pos = _order_position(ref)
    elif prefix == "u":
        u = db.query(
            User.id, User.created_at, User.google_linked_at, User.invite_code,
        ).filter(User.id == ident).first()
        if u is None:
            return None
        protos = [_register_proto(u)]
        raw = _user_raw(u)
    else:
        head = db.get(AdminAuditLog, ident)
        if head is None:
            return None
        if prefix == "a":
            fam = _audit_family(head.field or "")
            if fam is None:
                # 系统 / 本人的会员行在列表上永远各自一行 / account-category rows are always alone
                rows = [head]
            else:
                # 批量操作的 child（a:<这个人那几行里最新的一行>）：还原这个人、这个字段族的全部行，
                # 与列表上那一行一样；单独成行的 a: 还原出来也就是它自己。这一片与列表筛选无关：
                # 按人筛保留的正是这个人的全部行，分类 / 异常筛选不会拆开同一个字段族。
                # A bulk child (a:<newest row of this user's slice>): rebuild this user's
                # rows of this family, as the list showed; a standalone a: rebuilds to
                # itself. The slice doesn't depend on the list's filters.
                rows = [
                    a for a in _resolve_audit_group(db, head)
                    if a.target_user_id == head.target_user_id and _audit_family(a.field or "") == fam
                ] or [head]
        else:
            rows = _resolve_audit_group(db, head, _audit_row_filter(db, cat, bool(abnormal), q, user_id))
        wrapped = [_Row("a", _naive_utc(a.created_at), a.id, a) for a in rows]
        protos = [_audit_proto(wrapped)]

    if not protos:
        return None
    _enrich(protos, ctx)
    if prefix in ("a", "g"):
        raw = _audit_raw(protos[0].audit_rows, ctx)
    item = _safe_finalize(protos[0], ctx, child=True)
    if item is None:
        return None
    # 永远回请求的那个 key（合并行重建出来的组头 key 可能不同）/ always the requested key
    item["key"] = key

    p = protos[0]
    user = None
    if p.user_id:
        u = db.query(
            User.id, User.nickname, User.email, User.phone, User.plan, User.plan_expires_at, User.role, User.created_at,
        ).filter(User.id == p.user_id).first()
        if u is not None:
            user = {
                "id": u.id, "nickname": u.nickname, "email": u.email, "phone": u.phone, "plan": u.plan,
                "plan_expires_at": _iso(_naive_utc(u.plan_expires_at)), "role": u.role,
                "created_at": _iso(_naive_utc(u.created_at)),
            }
    account = None
    if p.login:
        acc = ctx.account_row(p.user_id, p.login)
        if acc is not None:
            from app.services.deps import is_account_online

            account = {
                "login": p.login,
                "channel": acc.source if acc.source in ("gateway", "bridge") else None,
                "demo": al.demo_of(acc.trade_mode),
                "removed": is_removed(acc),
                "revoked": _auth_lost(acc),
                "online": bool(is_account_online(acc)),
                "server": acc.server or None,
                "name": acc.account_name or None,
                "holders": [ctx.user_ref(u) for u in ctx.holders(p.login)],
            }
    position = _position_steps(db, ctx, pos, pos_rows) if pos is not None else None
    return {"item": item, "user": user, "account": account, "raw": raw, "position": position}
