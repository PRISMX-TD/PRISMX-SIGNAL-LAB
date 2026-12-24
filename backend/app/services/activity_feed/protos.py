"""把每一行翻成事件雏形并合并同类 / rows to event prototypes, and grouping"""
from __future__ import annotations

from collections import OrderedDict
from dataclasses import replace
from datetime import datetime

from app.models import ActivityEvent, AdminAuditLog, ClosedTrade, Order
from app.services import activity_log as al
from app.services.auto_manage import AUTO_KIND_TRAIL, AUTO_PREFIX, auto_command_kind
from app.services.order_payload import GATEWAY_STALE_ORDER_MESSAGE, STALE_ORDER_MESSAGE
from app.services.stats_time import local_day
from app.services.trade_performance import position_id_of
from .kinds import (
    ADMIN_AGENT_ASSIGN, ADMIN_ANNOUNCEMENT, ADMIN_BULK_EDIT, ADMIN_COMPETITION,
    ADMIN_COMPETITION_PARTICIPANT, ADMIN_EMAIL, ADMIN_EMAIL_AUTO, ADMIN_GAMIFICATION,
    ADMIN_INVITE_LINK, ADMIN_LUCKY, ADMIN_OPS, ADMIN_OTHER, ADMIN_SETTING, ADMIN_TICKET,
    ADMIN_USER_ATTRIBUTION, ADMIN_USER_DISABLE, ADMIN_USER_EDIT, ADMIN_USER_ENABLE,
    ADMIN_USER_PLAN, ADMIN_USER_ROLE, ADMIN_VERIFY_EMAIL, AGENT_PLAN, AUTO_PARTIAL_TP, AUTO_SL,
    DEAL_CLOSE, DEAL_STOPOUT_GROUP, PENDING_CANCEL, PENDING_MODIFY, PENDING_PLACE,
    PLAN_AUTO_EXPIRE, PLAN_INVITE_TRIAL, PLAN_PAYMENT, PLAN_PAYMENT_ISSUE, PLAN_REFUND,
    PLAN_TRIAL_CLAIM, SLTP_MODIFY, TRADE_CLOSE, TRADE_OPEN, TRADE_OTHER, USER_REGISTER,
    _ABNORMAL_ORDER_STATUSES, _AUDIT_CHAIN, _AUTO_EXPIRE_FIELD, _AUTO_EXPIRE_WINDOW, _GONE_MARK,
    _LATE_AFTER, _PLAN_FIELDS, _SELF_CLOSE_REASONS, _SLTP_FAILED_MARK, _SO_WINDOW,
)
from .values import _as_dict, _blank, _naive_utc, _parse_dt
from .sources import (
    _Proto, _Row, _audit_family, _effective_reason, _is_abnormal_audit_field, _placeholder_family,
)


# ── orders ──────────────────────────────────────────────────────────────────
def _order_status(o: Order) -> str:
    """orders.status → 页面状态。FAILED 在本仓库是「不知道成没成」，所以是 unknown；桥接
    超时作废（STALE_ORDER_MESSAGE，「已自动取消」）算 cancelled。
    orders.status -> page status. FAILED means "outcome unknown" here, except the
    bridge's stale void, which told the user the command was cancelled."""
    st = (o.status or "").upper()
    if st in ("FILLED", "PLACED"):
        return "ok"
    if st == "REJECTED":
        return "fail"
    if st == "CANCELLED":
        return "cancelled"
    if st == "PENDING":
        return "pending"
    if st == "FAILED" and (o.message or "") == STALE_ORDER_MESSAGE:
        return "cancelled"
    return "unknown"


def _order_note(o: Order) -> str | None:
    """券商原话之外的一个结构化说明，前端据此出固定文案（原话只在详情里给）。
    A structured note next to the raw broker message."""
    msg = o.message or ""
    if (o.status or "").upper() == "CANCELLED":
        return "user_cancelled"
    if msg == STALE_ORDER_MESSAGE:
        return "timeout"
    if msg == GATEWAY_STALE_ORDER_MESSAGE:
        return "timeout_unknown"
    if _SLTP_FAILED_MARK in msg:
        return "sltp_failed"
    if _GONE_MARK in msg.lower():
        return "gone"
    return None


def _order_kind(o: Order) -> str:
    action = (o.action or "ORDER").upper()
    auto = (o.client_order_id or "").startswith(AUTO_PREFIX)
    if action == "ORDER":
        return TRADE_OPEN
    if action == "PENDING":
        return PENDING_PLACE
    if action == "MODIFY_PENDING":
        return PENDING_MODIFY
    if action == "CANCEL_PENDING":
        return PENDING_CANCEL
    if action == "CLOSE":
        return AUTO_PARTIAL_TP if auto else TRADE_CLOSE
    if action == "MODIFY":
        return AUTO_SL if auto else SLTP_MODIFY
    return TRADE_OTHER


def _order_position(o: Order) -> tuple | None:
    action = (o.action or "ORDER").upper()
    t = position_id_of(o) if action in ("ORDER", "PENDING") else o.ticket
    if not t or not o.mt5_login:
        return None
    return (o.user_id, str(o.mt5_login), int(t))


def _order_proto(o: Order) -> _Proto:
    kind = _order_kind(o)
    auto = (o.client_order_id or "").startswith(AUTO_PREFIX)
    p = _Proto(
        key=f"o:{o.id}", src="o", ts=_naive_utc(o.created_at), kind=kind,
        user_id=o.user_id, login=_blank(o.mt5_login), obj=o, pos=_order_position(o),
    )
    p.status = _order_status(o)
    p.actor_type = "auto" if auto else "self"
    if auto:
        p.tags.append("auto")
    unprotected = _SLTP_FAILED_MARK in (o.message or "")
    if unprotected and kind == TRADE_OPEN:
        p.tags.append("unprotected")
    if _GONE_MARK in (o.message or "").lower() and kind in (TRADE_CLOSE, AUTO_PARTIAL_TP):
        p.tags.append("gone")
    p.abnormal = (o.status or "").upper() in _ABNORMAL_ORDER_STATUSES or unprotected
    return p


# ── closed_trades ───────────────────────────────────────────────────────────
def _deal_proto(t: ClosedTrade) -> _Proto:
    reason = _effective_reason(t)
    created = _naive_utc(t.created_at)
    closed = _naive_utc(t.closed_at)
    p = _Proto(
        key=f"d:{t.id}", src="c", ts=created, kind=DEAL_CLOSE,
        user_id=t.user_id, login=t.mt5_login, obj=t, at=closed,
        pos=(t.user_id, str(t.mt5_login), int(t.position_ticket)) if t.position_ticket is not None else None,
    )
    p.actor_type = "self" if reason in _SELF_CLOSE_REASONS else "broker"
    if reason == "SO":
        p.tags.append("stopout")
        p.abnormal = True
    if created is not None and closed is not None and created - closed > _LATE_AFTER:
        p.tags.append("late")
    return p


# ── activity_events ─────────────────────────────────────────────────────────
# 每种事件 params 的键（契约固定，缺的补 None）/ the fixed params keys per event kind
_EVENT_PARAM_KEYS: dict[str, tuple[str, ...]] = {
    al.MT5_BIND: ("ch", "revived", "name", "demo", "bal", "server"),
    al.MT5_REVERIFY: ("ch",),
    al.MT5_UNBIND: ("ch", "name", "bal"),
    al.MT5_REVOKED: ("reason",),
    al.USER_API_TOKEN_RESET: (),
    al.TRADE_CORRECTED: ("was", "action", "sym", "side", "vol", "px", "at", "note"),
    al.USER_LOGIN: ("method", "new_source"),
    al.USER_EMAIL_VERIFIED: ("method",),
    al.USER_PASSWORD_RESET_REQUESTED: (),
    al.USER_PASSWORD_RESET: (),
    al.USER_PASSWORD_CHANGED: ("first_set",),
    al.USER_NICKNAME: ("old", "new"),
    al.USER_PHONE_SET: (),
    al.AUTO_SETTINGS: ("changes",),
}


def _event_proto(e: ActivityEvent) -> _Proto:
    data = al.decode_data(e.data)
    p = _Proto(
        key=f"e:{e.id}", src="e", ts=_naive_utc(e.created_at), kind=e.kind,
        user_id=e.user_id, login=_blank(e.mt5_login), obj=e,
    )
    if e.actor_type == al.ACTOR_SYSTEM:
        p.actor_type = "system"
    elif e.actor_type == al.ACTOR_ADMIN:
        p.actor_type, p.actor_id = "admin", e.actor_id
    elif e.actor_type == al.ACTOR_SUPPORT:
        p.actor_type, p.actor_id = "support", e.actor_id
    else:
        p.actor_type = "self"
    if data.get(al.BACKFILL_FLAG):
        p.tags.append("backfill")
    if e.kind == al.MT5_REVOKED:
        p.tags.append("revoked")
    p.abnormal = e.kind in al.ABNORMAL_KINDS
    keys = _EVENT_PARAM_KEYS.get(e.kind)
    if keys is not None:
        p.params = {k: _blank(data.get(k)) for k in keys}
    elif e.kind != al.TRADE_CLOSE_ALL:
        # 将来新加的 kind：data 原样（去掉补录标记）/ a future kind: data as stored
        p.params = {k: _blank(v) for k, v in data.items() if k != al.BACKFILL_FLAG}
    return p


# ── users ───────────────────────────────────────────────────────────────────
def _register_proto(u) -> _Proto:
    return _Proto(
        key=f"u:{u.id}", src="u", ts=_naive_utc(u.created_at), kind=USER_REGISTER,
        user_id=u.id, obj=u,
    )


def _system_kind(f: str) -> str:
    if f == "plan:trial_claim":
        return PLAN_TRIAL_CLAIM
    if f == "plan:invite_trial":
        return PLAN_INVITE_TRIAL
    if f == "plan:payment":
        return PLAN_PAYMENT
    if f == "plan:refund":
        return PLAN_REFUND
    if f == _AUTO_EXPIRE_FIELD:
        return PLAN_AUTO_EXPIRE
    return PLAN_PAYMENT_ISSUE


def _family_kind(family: str, fields: set[str]) -> str:
    if family == "user":
        if fields <= _PLAN_FIELDS:
            return ADMIN_USER_PLAN
        if fields == {"role"}:
            return ADMIN_USER_ROLE
        if fields == {"invite_code"}:
            return ADMIN_USER_ATTRIBUTION
        return ADMIN_USER_EDIT
    if family == "account:disable":
        return ADMIN_USER_DISABLE
    if family == "account:enable":
        return ADMIN_USER_ENABLE
    if family == "account:verify_email":
        return ADMIN_VERIFY_EMAIL
    if family == "setting":
        return ADMIN_SETTING
    if family == "gamification":
        return ADMIN_GAMIFICATION
    if family == "ops":
        return ADMIN_OPS
    if family == "announcement":
        return ADMIN_ANNOUNCEMENT
    if family == "email":
        return ADMIN_EMAIL
    if family == "email_auto":
        return ADMIN_EMAIL_AUTO
    if family == "lucky":
        return ADMIN_LUCKY
    if family.startswith("invite:"):
        return ADMIN_AGENT_ASSIGN if family.endswith(":agent") else ADMIN_INVITE_LINK
    if family.startswith("agent:"):
        return AGENT_PLAN
    if family.startswith("competition:participant:"):
        return ADMIN_COMPETITION_PARTICIPANT
    if family.startswith("competition:"):
        return ADMIN_COMPETITION
    if family.startswith("ticket:"):
        return ADMIN_TICKET
    return ADMIN_OTHER


def _tz_noise(a: AdminAuditLog) -> bool:
    """plan_expires_at 的新旧值只差时区写法（'+00:00'、'T'）→ 不是一次真修改，丢掉。
    plan_expires_at rows whose old / new differ only in timezone formatting."""
    f = a.field or ""
    if f != "plan_expires_at" and not (f.startswith("agent:") and f.endswith(":plan_expires_at")):
        return False
    if not a.old_value or not a.new_value:
        return False
    old, new = _parse_dt(a.old_value), _parse_dt(a.new_value)
    return old is not None and new is not None and old == new


def _group_audit(rows: list[_Row]) -> list[list[_Row]]:
    """审计行 → 组（每组新的在前），按页面顺序。
      · 同一个 op_id 一组；
      · 没有 op_id 的旧行：同操作人 + 同字段族 + 相邻两行相隔 ≤ 2 秒；
      · 系统 / 本人的会员行各自一组；自动降级同一用户 120 秒内只留最新那条；
      · 只差时区写法的 plan_expires_at 行丢掉。
    Audit rows -> groups (newest first) in page order: one per op_id; legacy rows by
    actor + family chained within 2s; account-category rows alone, with duplicate
    auto-expiries within 120s dropped; timezone-noise expiry rows dropped."""
    groups: list[list[_Row]] = []
    by_op: dict[str, list[_Row]] = {}
    legacy: dict[tuple, tuple[list[_Row], datetime]] = {}
    expire_kept: dict[str, datetime] = {}
    for r in rows:
        a = r.obj
        f = a.field or ""
        if _tz_noise(a):
            continue
        if f == _AUTO_EXPIRE_FIELD:
            k = expire_kept.get(a.target_user_id)
            if k is not None and k - r.ts <= _AUTO_EXPIRE_WINDOW:
                continue
            expire_kept[a.target_user_id] = r.ts
            groups.append([r])
            continue
        if a.op_id:
            g = by_op.get(a.op_id)
            if g is None:
                g = []
                by_op[a.op_id] = g
                groups.append(g)
            g.append(r)
            continue
        family = _audit_family(f)
        if family is None:
            groups.append([r])
            continue
        key = (a.admin_user_id, family)
        open_ = legacy.get(key)
        if open_ is not None and open_[1] - r.ts <= _AUDIT_CHAIN:
            open_[0].append(r)
            legacy[key] = (open_[0], r.ts)
        else:
            g = [r]
            groups.append(g)
            legacy[key] = (g, r.ts)
    return groups


def _audit_single(rows: list[_Row], key: str) -> _Proto:
    """同一目标、同一字段族的一组审计行 → 一个 proto（params 留到定稿时填）。
    One (target, family) slice of audit rows -> one proto."""
    head = rows[0].obj
    f = head.field or ""
    family = _audit_family(f)
    if family is None:
        kind = _system_kind(f)
    else:
        kind = _family_kind(family, {r.obj.field for r in rows})
    p = _Proto(key=key, src="a", ts=rows[0].ts, kind=kind, audit_rows=[r.obj for r in rows], family=family)
    if family is None:
        p.actor_type = "self" if f == "plan:trial_claim" else "system"
        p.user_id = head.target_user_id
    else:
        if family.startswith("agent:"):
            p.actor_type = "agent"
        elif family.startswith("invite:") and not family.endswith(":agent"):
            p.actor_type = "role"
        else:
            p.actor_type = "admin"
        p.actor_id = head.admin_user_id
        if family == "lucky" and _as_dict(head.new_value).get("auto") is True:
            # 后台循环到点自动结束一期：审计行借期的创建者 id 占位（表里 admin_user_id 非空），
            # 显示上是系统动作，不能记在那位管理员头上。
            # The sweeper's automatic round end borrows the round creator's id as the stand-in
            # (admin_user_id is NOT NULL); it reads as a system action, not that admin's.
            p.actor_type, p.actor_id = "system", None
        if _placeholder_family(family):
            p.user_id = None
        elif family.startswith("other:") and head.target_user_id == head.admin_user_id:
            p.user_id = None
        else:
            p.user_id = head.target_user_id
    p.abnormal = any(_is_abnormal_audit_field(r.obj.field or "") for r in rows)
    return p


def _audit_proto(group: list[_Row]) -> _Proto:
    """一组审计行 → proto。组里不止一个 (目标, 字段族) → admin.bulk_edit，children 每个
    目标一行。
    An audit group -> proto; more than one (target, family) slice -> admin.bulk_edit
    with one child per slice."""
    head = group[0]
    key = f"a:{head.id}" if len(group) == 1 else f"g:{head.id}"
    slices: OrderedDict[tuple, list[_Row]] = OrderedDict()
    for r in group:
        a = r.obj
        family = _audit_family(a.field or "") or f"sys:{a.id}"
        slices.setdefault((a.target_user_id, family), []).append(r)
    if len(slices) == 1:
        return _audit_single(group, key)
    children = [_audit_single(rows, f"a:{rows[0].id}") for rows in slices.values()]
    targets = {t for (t, fam) in slices if not _placeholder_family(fam)}
    p = _Proto(
        key=key, src="a", ts=head.ts, kind=ADMIN_BULK_EDIT,
        actor_type="admin", actor_id=head.obj.admin_user_id,
        users_count=len(targets) or None, children=children,
        audit_rows=[r.obj for r in group],
    )
    p.abnormal = any(c.abnormal for c in children)
    return p


# ─────────────────────────────────────────────────────────────────────────────
# 页内合并规则（设计 §5.6 的 2 / 4 / 5；1 / 3 在 _group_audit，6 在定稿时）
# In-page grouping rules (§5.6 2 / 4 / 5; 1 and 3 live in _group_audit, 6 at finalise)
# ─────────────────────────────────────────────────────────────────────────────
def _collapse_shared_deals(protos: list[_Proto]) -> None:
    """规则 5：不按用户筛时，同一 (账号, 成交号) 只留一行（同一账号绑给了几个人，每人名下
    都有一份）。被收掉的那几行的用户记进 dup_users，定稿时列进 holders。
    Rule 5: without a user filter, one line per (login, deal) — a login bound to
    several users has a copy under each."""
    seen: dict[tuple, _Proto] = {}
    for p in protos:
        if p.kind != DEAL_CLOSE or p.drop:
            continue
        k = (p.login, p.obj.deal_ticket)
        first = seen.get(k)
        if first is None:
            seen[k] = p
        else:
            first.dup_users.append(p.user_id)
            p.drop = True


def _group_stopouts(protos: list[_Proto]) -> list[_Proto]:
    """规则 2：同一账号 60 秒内（以组里最新一条为准）的多条爆仓腿 → deal.stopout_group。
    Rule 2: stop-out legs of one account within 60s of the group's newest leg."""
    members: dict[str, list[_Proto]] = {}
    heads: dict[str, _Proto] = {}
    for p in protos:
        if p.drop or p.kind != DEAL_CLOSE or _effective_reason(p.obj) != "SO":
            continue
        head = heads.get(p.login)
        if head is not None and head.ts - p.ts <= _SO_WINDOW:
            members[head.key].append(p)
        else:
            heads[p.login] = p
            members[p.key] = [p]
    out: list[_Proto] = []
    for p in protos:
        group = members.get(p.key)
        if group is None or len(group) < 2 or group[0] is not p:
            out.append(p)
            continue
        g = _Proto(
            key=f"s:{p.obj.id}", src="c", ts=p.ts, kind=DEAL_STOPOUT_GROUP, seq=p.seq,
            actor_type="broker", user_id=p.user_id, login=p.login, at=p.at,
            children=group, tags=["stopout"], abnormal=True,
        )
        if any("late" in m.tags for m in group):
            g.tags.append("late")
        # 组员（除了组头）在后面遍历到时已经是 drop，最后统一滤掉
        # Members after the head are dropped here and filtered out at the end
        for m in group[1:]:
            m.drop = True
        out.append(g)
    return out


def _merge_auto_trails(protos: list[_Proto]) -> list[_Proto]:
    """规则 4（页内）：同一仓位、同一北京日、中间没有这个仓位的别的事的连续追踪止损 →
    一行，moves = 次数，children = 每一次。key = `t:<最新那次的 id>:<最早那次的 id>`：详情
    按这两头把这一段原样取回来，不在整段历史上重新合并——列表看到的是筛选后的、一页之内的
    行，重新合并会得出另一组（「改止损」子分类藏掉了中间的分批止盈，或这一串被翻页切开）。
    Rule 4 (in-page): consecutive trailing-stop moves of one position on one Beijing
    day, with nothing else about that position in between, fold into one line. The
    key names both ends (`t:<newest id>:<oldest id>`) so the detail view takes back
    exactly this run instead of re-merging the full history, which can come out
    different (a filter hid an order in between, or a page boundary cut the run)."""
    last_for_pos: dict[tuple, _Proto] = {}
    out: list[_Proto] = []
    for p in protos:
        if p.drop:
            out.append(p)
            continue
        pos = p.pos
        is_trail = p.src == "o" and p.kind == AUTO_SL and auto_command_kind(p.obj.client_order_id) == AUTO_KIND_TRAIL
        if pos is not None and is_trail:
            prev = last_for_pos.get(pos)
            if prev is not None and prev.params.get("_trail") and local_day(prev.ts) == local_day(p.ts):
                if prev.children is None:
                    # 第一次合并：原来那一行变成组头，它自己的副本成为第一个子项
                    # First merge: the line becomes the group head, a copy of it the first child
                    prev.children = [replace(prev, children=None, params={}, tags=list(prev.tags))]
                prev.children.append(p)
                # 行是新的在前，刚并进来的这次就是目前最早的 / newest first, so p is the oldest so far
                prev.key = f"t:{prev.obj.id}:{p.obj.id}"
                continue
            p.params["_trail"] = True
        if pos is not None:
            last_for_pos[pos] = p
        out.append(p)
    return out
