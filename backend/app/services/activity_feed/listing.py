"""拼成对外的列表 / assembling the public list"""
from __future__ import annotations

from sqlalchemy.orm import Session

from app.services import activity_log as al
from app.services.gateway_binding import is_removed, is_revoked
from .kinds import (
    ADMIN_BULK_EDIT, ADMIN_COMPETITION_PARTICIPANT, ADMIN_OTHER, AUTO_SL, CATS,
    DEAL_STOPOUT_GROUP, KIND_CATEGORY, LIMIT_DEFAULT, LIMIT_MAX, PLAN_INVITE_TRIAL, SUBS,
    _EMPTY_PAGE_RETRIES, _SRC_RANK, logger,
)
from .values import (
    FeedError, _BAD_TEXT, _bad_text, _blank, _iso, _price, _scrub_for_json, _us, _worst_status,
    decode_cursor, encode_cursor, parse_time,
)
from .sources import _Proto, _Row, _page, _resolve_scope, _set_timeout, _sources
from .protos import (
    _audit_proto, _collapse_shared_deals, _deal_proto, _event_proto, _group_audit,
    _group_stopouts, _merge_auto_trails, _order_proto, _register_proto,
)
from .context import _Ctx, _enrich
from .params import (
    _audit_params, _bulk_params, _close_all_params, _deal_params, _order_params, _register_params,
    _trial_folded,
)


def _finalize(p: _Proto, ctx: _Ctx, *, child: bool = False) -> dict | None:
    """proto → 输出的 Item；返回 None = 这一行被合并规则收掉了。
    proto -> output Item; None when a grouping rule folded it away."""
    if p.src == "o":
        if p.kind == AUTO_SL and p.children:
            kids = [_finalize(c, ctx, child=True) for c in p.children]
            kids = [k for k in kids if k is not None]
            newest, oldest = p.children[0], p.children[-1]
            base = _order_params(newest, ctx)
            base["prev_sl"] = _price(oldest.obj.prev_sl)
            base["moves"] = len(p.children)
            p.params = base
            p.status = _worst_status(c.status for c in p.children)
            p.abnormal = any(c.abnormal for c in p.children)
            return _item(p, ctx, kids)
        p.params = _order_params(p, ctx)
    elif p.src == "c":
        if p.kind == DEAL_STOPOUT_GROUP:
            kids = [_finalize(c, ctx, child=True) for c in p.children]
            kids = [k for k in kids if k is not None]
            pnls = [k["params"]["pnl"] for k in kids if k["params"].get("pnl") is not None]
            p.params = {"count": len(kids), "pnl": round(sum(pnls), 8) if pnls else None}
            for k in kids:
                if "shared_login" in k["tags"] and "shared_login" not in p.tags:
                    p.tags.append("shared_login")
            return _item(p, ctx, kids)
        p.params = _deal_params(p, ctx)
    elif p.src == "e":
        if p.kind == al.TRADE_CLOSE_ALL:
            kids = [_finalize(c, ctx, child=True) for c in (p.children or [])]
            p.params = _close_all_params(p)
            return _item(p, ctx, [k for k in kids if k is not None])
    elif p.src == "u":
        p.params = _register_params(p, ctx)
    elif p.src == "a":
        if p.kind == ADMIN_BULK_EDIT:
            kids = [_finalize(c, ctx, child=True) for c in p.children]
            p.params = _bulk_params(p)
            return _item(p, ctx, [k for k in kids if k is not None])
        if p.kind == PLAN_INVITE_TRIAL and not child and _trial_folded(p, ctx):
            return None
        if p.family and p.family.startswith("ticket:"):
            t = ctx.tickets.get(p.family.split(":", 1)[1])
            if t is not None and t.user_id:
                p.user_id = t.user_id
            elif p.user_id == p.actor_id:
                p.user_id = None
        if p.kind == ADMIN_COMPETITION_PARTICIPANT:
            part = ctx.participants.get(p.family.rsplit(":", 1)[1])
            if part is not None and part.user_id:
                p.user_id = part.user_id
        p.params = _audit_params(p, ctx)
    return _item(p, ctx, None)


def _auth_lost(acc) -> bool:
    """账户列「授权失效」标签：券商侧改了密码、平台暂停用它下单（gateway 撤销且不是用户自己解绑）。

    gateway_binding.is_revoked 对「用户解绑」的直连行同样返回 True（mark_removed 也写
    revoked_at），它回答的是「这条绑定还能不能下单」。日志里两件事要分开说：解绑的显示
    「已解绑」，只有真的授权失效才显示「授权失效」——否则每个解绑过的直连账户都会被误标。
    The account cell's 授权失效 tag: a gateway binding revoked because the broker-side
    password changed. is_revoked is also True for user-removed gateway rows (mark_removed
    sets revoked_at too) — it answers "can this binding trade" — so on its own it would
    tag every unlinked gateway account as revoked.
    """
    return is_revoked(acc) and not is_removed(acc)


def _item(p: _Proto, ctx: _Ctx, children: list | None) -> dict:
    actor_type = p.actor_type
    if actor_type == "role":
        u = ctx.users.get(p.actor_id)
        actor_type = "admin" if u is not None and u.role == "admin" else "agent"
    if actor_type == "admin" and p.actor_id:
        # 客服写的审计行（admin_user_id = 客服 id，设计 §4）按角色显示成「客服」。
        # Audit rows written by support staff show as support (design §4).
        u = ctx.users.get(p.actor_id)
        if u is not None and u.role == "support":
            actor_type = "support"
    if actor_type in ("admin", "agent", "support") and p.actor_id:
        u = ctx.users.get(p.actor_id)
        actor = {"type": actor_type, "id": p.actor_id,
                 "name": u.nickname if u else None, "email": u.email if u else None}
    else:
        actor = {"type": actor_type, "id": None, "name": None, "email": None}
    account = None
    if p.login:
        acc = ctx.account_row(p.user_id, p.login)
        if acc is not None:
            account = {
                "channel": acc.source if acc.source in ("gateway", "bridge") else None,
                "demo": al.demo_of(acc.trade_mode),
                "removed": is_removed(acc),
                "revoked": _auth_lost(acc),
            }
    params = {k: v for k, v in p.params.items() if not k.startswith("_")}
    return {
        "key": p.key,
        "ts": _iso(p.ts),
        "at": _iso(p.at),
        "cat": KIND_CATEGORY.get(p.kind, "account"),
        "kind": p.kind,
        "params": _scrub_for_json(params),
        "status": p.status,
        "tags": list(dict.fromkeys(p.tags)),
        "abnormal": bool(p.abnormal),
        "actor": actor,
        "user": ctx.user_ref(p.user_id) if p.users_count is None else None,
        "users_count": p.users_count,
        "login": p.login,
        "account": account,
        "children": children,
    }


# ─────────────────────────────────────────────────────────────────────────────
# 组装一页 / assemble a page
# ─────────────────────────────────────────────────────────────────────────────
def _protos_from_rows(rows_by_src: dict[str, list[_Row]], *, user_filtered: bool) -> list[_Proto]:
    protos: list[_Proto] = []
    for name, rows in rows_by_src.items():
        if name == "a":
            groups = _group_audit(rows)
            index = {r.id: i for i, r in enumerate(rows)}
            for g in groups:
                p = _audit_proto(g)
                p.seq = index[g[0].id]
                protos.append(p)
            continue
        for i, r in enumerate(rows):
            if name == "o":
                p = _order_proto(r.obj)
            elif name == "c":
                p = _deal_proto(r.obj)
            elif name == "e":
                p = _event_proto(r.obj)
            else:
                p = _register_proto(r.obj)
            p.seq = i
            protos.append(p)
    protos.sort(key=lambda p: (-_us(p.ts), _SRC_RANK[p.src], p.seq))
    if not user_filtered:
        _collapse_shared_deals(protos)
    protos = _group_stopouts(protos)
    protos = _merge_auto_trails(protos)
    return [p for p in protos if not p.drop]


def _safe_finalize(p: _Proto, ctx: _Ctx, *, child: bool = False) -> dict | None:
    """定稿出错（某一行的数据格式出乎意料）不能让整页 500：审计行退回 admin.other 原样显示，
    其它行保留 kind、params 有多少给多少，并告警。
    A row with unexpected data must not 500 the whole page: audit rows fall back to
    admin.other with raw values, other rows keep their kind with whatever params
    were built; either way a warning is logged."""
    try:
        return _finalize(p, ctx, child=child)
    except Exception:
        logger.warning("操作日志翻译失败，已降级显示 / activity item fell back: key=%s kind=%s",
                       p.key, p.kind, exc_info=True)
    if p.audit_rows:
        p.kind = ADMIN_OTHER
        changes = [{"field": a.field, "old": _blank(a.old_value), "new": _blank(a.new_value)} for a in p.audit_rows]
        p.params = {"field": None, "old": None, "new": None, "changes": changes}
        p.users_count = None
    return _item(p, ctx, None)


def _build(db: Session, rows_by_src: dict[str, list[_Row]], *, user_filtered: bool,
           window: tuple, fold_trials: bool) -> list[dict]:
    protos = _protos_from_rows(rows_by_src, user_filtered=user_filtered)
    ctx = _Ctx(db, window, fold_trials)
    _enrich(protos, ctx)
    items = []
    for p in protos:
        it = _safe_finalize(p, ctx)
        if it is not None:
            items.append(it)
    return items


def list_activity(
    db: Session,
    *,
    cat: str = "all",
    sub: str = "all",
    abnormal: bool = False,
    q: str | None = None,
    user_id: str | None = None,
    login: str | None = None,
    since: str | None = None,
    until: str | None = None,
    cursor: str | None = None,
    limit: int = LIMIT_DEFAULT,
) -> dict:
    """GET /admin/activity 的全部逻辑：返回 {"items": Item[], "next": 游标 | None}，不返回总数。
    The whole of GET /admin/activity: {"items": Item[], "next": cursor | None}."""
    if any(_bad_text(v) for v in (cat, sub, q, user_id, login, since, until, cursor)):
        raise FeedError(_BAD_TEXT)
    cat = (cat or "all").strip()
    sub = (sub or "all").strip()
    if cat not in CATS:
        raise FeedError(f"未知分类 / unknown cat: {cat}")
    if sub not in SUBS:
        raise FeedError(f"未知子分类 / unknown sub: {sub}")
    try:
        limit = max(1, min(int(limit or LIMIT_DEFAULT), LIMIT_MAX))
    except (TypeError, ValueError) as e:
        raise FeedError("limit 不是数字 / limit is not a number") from e
    since_dt = parse_time(since, "since")
    until_dt = parse_time(until, "until")

    _set_timeout(db)
    scope = _resolve_scope(db, q, user_id, login)
    if scope.empty:
        return {"items": [], "next": None}
    sources = _sources(db, cat, sub, bool(abnormal), scope, since_dt, until_dt)
    if not sources:
        return {"items": [], "next": None}
    state = decode_cursor(cursor, sources.keys())
    if all(v == "end" for v in state.values()):
        return {"items": [], "next": None}

    items: list[dict] = []
    done = False
    for _ in range(_EMPTY_PAGE_RETRIES):
        rows_by_src, state, done = _page(sources, state, limit)
        items = _build(
            db, rows_by_src, user_filtered=scope.user_filtered,
            window=(since_dt, until_dt), fold_trials="u" in sources,
        )
        if items or done:
            break
    return {"items": items, "next": None if done else encode_cursor(state)}
