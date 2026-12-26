"""每种事件的参数 / per-event parameters"""
from __future__ import annotations

import json
from collections import OrderedDict
from datetime import timedelta

from app.models import AdminAuditLog, ClosedTrade, Order
from app.services import activity_log as al
from app.services.auto_manage import auto_command_kind
from app.services.order_payload import order_source_tag
from .kinds import (
    ADMIN_AGENT_ASSIGN, ADMIN_ANNOUNCEMENT, ADMIN_COMPETITION, ADMIN_COMPETITION_PARTICIPANT,
    ADMIN_EMAIL, ADMIN_EMAIL_AUTO, ADMIN_GAMIFICATION, ADMIN_INVITE_LINK, ADMIN_LUCKY, ADMIN_OPS,
    ADMIN_SETTING, ADMIN_TICKET, ADMIN_USER_ATTRIBUTION, ADMIN_USER_DISABLE, ADMIN_USER_EDIT,
    ADMIN_USER_ENABLE, ADMIN_USER_PLAN, ADMIN_USER_ROLE, ADMIN_VERIFY_EMAIL, AGENT_PLAN,
    AUTO_PARTIAL_TP, AUTO_SL, FEATURED_COMPETITION_FIELD, PENDING_CANCEL, PENDING_MODIFY, PENDING_PLACE, PLAN_AUTO_EXPIRE,
    PLAN_INVITE_TRIAL, PLAN_PAYMENT, PLAN_PAYMENT_ISSUE, PLAN_REFUND, PLAN_TRIAL_CLAIM,
    SLTP_MODIFY, STATUSES, TRADE_CLOSE, TRADE_OPEN, _AUTO_SL_MODES, _DEAL_REASONS, _GONE_MARK,
    _GOOGLE_SIGNUP_WINDOW, _TRIAL_FOLD_EMAIL, _TRIAL_FOLD_GOOGLE, _VOL_EPS,
)
from .values import (
    _as_dict, _blank, _iso, _naive_utc, _num, _parse_dt, _parse_value, _plan_value, _price, _same,
    _trial_days, _worst_status,
)
from .sources import _Proto, _effective_reason
from .protos import _order_note
from .context import _Ctx


# ─────────────────────────────────────────────────────────────────────────────
# 定稿：proto → 输出的 Item / finalise: proto -> output Item
# ─────────────────────────────────────────────────────────────────────────────
def _sltp_op(prev, new) -> str:
    """set（无→有）/ move（有→另一个值）/ remove（有→无）/ same（没变）/ changed（原值未知）。
    set / move / remove / same / changed (previous value unknown)."""
    if prev is None:
        return "changed"
    p = float(prev or 0.0)
    n = float(new or 0.0)
    if _same(p, n):
        return "same"
    if abs(p) <= _VOL_EPS:
        return "set"
    if abs(n) <= _VOL_EPS:
        return "remove"
    return "move"


def _pending_sltp_op(value) -> str:
    """改挂单时止损 / 止盈这一项：keep（没传，保留现值）/ remove（传 0，清除）/ set（设成新值）。
    One SL/TP field of a pending-order edit: keep (not sent) / remove (0) / set."""
    v = _num(value)
    if v is None:
        return "keep"
    return "remove" if abs(v) <= _VOL_EPS else "set"


def _order_params(p: _Proto, ctx: _Ctx) -> dict:
    o: Order = p.obj
    common = {"msg": _blank(o.message), "note": _order_note(o)}
    sym, side = o.symbol, o.side
    if p.kind == TRADE_OPEN:
        return {
            "sym": sym, "side": side, "vol": _num(o.volume), "px": _num(o.filled_price),
            "sl": _price(o.sl), "tp": _price(o.tp), "src": order_source_tag(o), **common,
        }
    if p.kind == PENDING_PLACE:
        return {
            "sym": sym, "side": side, "vol": _num(o.volume), "price": _price(o.price),
            "ptype": o.pending_type, "sl": _price(o.sl), "tp": _price(o.tp), "src": order_source_tag(o), **common,
        }
    if p.kind == PENDING_MODIFY:
        # 改挂单的三项都是「没传 = 保留券商上的现值」（落库 NULL），止损止盈传 0 = 清除：
        # 必须把「没动」和「清掉了」分开，否则只拖了触发价也会被说成「不设止损、不设止盈」。
        # Each field is "not sent = keep the broker's value" (stored NULL) and SL/TP 0
        # clears: "untouched" and "cleared" must stay apart, or a trigger-only drag
        # reads as "no stop loss, no take profit".
        return {
            "ticket": o.ticket, "sym": sym, "price": _price(o.price),
            "sl": _price(o.sl), "tp": _price(o.tp),
            "sl_op": _pending_sltp_op(o.sl), "tp_op": _pending_sltp_op(o.tp), **common,
        }
    if p.kind == PENDING_CANCEL:
        # 撤单指令里的 side / volume 是占位值，信息从原挂单补（orders.cancel_pending_order）
        # A cancel carries placeholder side / volume; take them from the original order
        orig = ctx.pending_orig.get((o.user_id, int(o.ticket))) if o.ticket else None
        return {
            "ticket": o.ticket, "sym": sym,
            "side": orig.side if orig else None, "vol": _num(orig.volume) if orig else None,
            "price": _price(orig.price) if orig else None, "ptype": orig.pending_type if orig else None,
            **common,
        }
    if p.kind in (TRADE_CLOSE, AUTO_PARTIAL_TP):
        return _close_params(p, ctx, common)
    if p.kind == SLTP_MODIFY:
        return {
            "sym": sym, "side": side, "pos_vol": _num(o.pos_volume),
            "sl": _price(o.sl), "tp": _price(o.tp),
            "prev_sl": _price(o.prev_sl), "prev_tp": _price(o.prev_tp),
            "sl_op": _sltp_op(o.prev_sl, o.sl), "tp_op": _sltp_op(o.prev_tp, o.tp), **common,
        }
    if p.kind == AUTO_SL:
        mode = auto_command_kind(o.client_order_id)
        return {
            "mode": mode if mode in _AUTO_SL_MODES else None, "sym": sym, "side": side,
            "sl": _price(o.sl), "prev_sl": _price(o.prev_sl), "moves": 1, **common,
        }
    return {"action": o.action, "sym": sym, "side": side, "vol": _num(o.volume), **common}


# 桥接平仓回执的原话（bridge/mt5_worker.py 的平仓分支）/ the bridge's close receipt messages
_BRIDGE_CLOSE_MESSAGES = frozenset({"position closed", _GONE_MARK})


def _went_through_bridge(o: Order) -> bool:
    """这条平仓指令的回执是不是桥接写的：桥接成交回执的 message 是固定的两句英文，mt5_ticket
    放的是仓位号（= ticket）；网关成交会清空 message、mt5_ticket 放平仓单号或成交号。
    Was this close answered by the bridge? A bridge receipt carries one of two fixed
    messages and puts the position id (= ticket) in mt5_ticket; a gateway fill
    clears the message and stores the closing order or deal ticket."""
    if (o.message or "").strip().lower() in _BRIDGE_CLOSE_MESSAGES:
        return True
    return bool(o.mt5_ticket) and bool(o.ticket) and int(o.mt5_ticket) == int(o.ticket)


def _went_through_gateway(o: Order) -> bool:
    return (
        (o.status or "").upper() == "FILLED" and not (o.message or "").strip()
        and bool(o.mt5_ticket) and bool(o.ticket) and int(o.mt5_ticket) != int(o.ticket)
    )


def _partial_without_pos_volume(o: Order, login: str | None, ctx: _Ctx) -> bool | None:
    """pos_volume 不知道、volume > 0 时是不是部分平。网关保留请求手数（0 = 全平），所以网关单
    volume > 0 一定是部分平；桥接回执会把 volume 改写成实际成交手数，全平也会变成 > 0，说不准。
    订单行上没有通道字段：先看回执的指纹，看不出来再看这个用户在这个账号上的**全部**账户行
    （含已解绑）——只要有过桥接行，这条就可能是桥接发的，给 None。不能只看账户现在的通道：
    先走桥接、后改直连的账号，旧的桥接全平会被说成「部分平仓」。
    Partial or not with pos_volume unknown and volume > 0. The gateway keeps the
    requested lots (0 = full), so a gateway volume > 0 is surely partial; a bridge
    receipt rewrites volume to the filled lots, so even a full close reads > 0 —
    unknown. Orders carry no channel: use the receipt's fingerprint first, then
    every account row of this user on this login, removed ones included — any
    bridge row means the order may have gone through the bridge (None). The
    account's *current* channel is not enough: a login moved from bridge to gateway
    would show its old bridge full closes as partial."""
    if _went_through_bridge(o):
        return None
    if _went_through_gateway(o):
        return True
    sources = {a.source for a in ctx.accounts.get(login or "", []) if a.user_id == o.user_id}
    return True if "gateway" in sources and "bridge" not in sources else None


def _close_params(p: _Proto, ctx: _Ctx, common: dict) -> dict:
    """全平还是部分平：volume = 0 或 ≥ pos_volume 是全平。判断用 pos_volume——桥接回执会把
    volume 改写成实际成交手数。pos_volume 不知道时见 _partial_without_pos_volume（网关单
    volume > 0 一定是部分平，可能走过桥接的说不准）。仓位已经不在了就什么都没平：没有盈亏。
    Full vs partial: volume 0 or ≥ pos_volume is full. Judged by pos_volume — a bridge
    receipt rewrites volume. With pos_volume unknown see _partial_without_pos_volume
    (gateway volume > 0 is surely partial; anything that may be bridge is unknown).
    A gone position closed nothing, so it has no P&L."""
    o: Order = p.obj
    vol_req = _num(o.volume) or 0.0
    pos_vol = _num(o.pos_volume)
    gone = _GONE_MARK in (o.message or "").lower()
    leg = None if gone else p.leg
    if vol_req <= _VOL_EPS:
        partial = False
    elif pos_vol is not None and pos_vol > _VOL_EPS:
        partial = vol_req < pos_vol - _VOL_EPS
    else:
        partial = _partial_without_pos_volume(o, p.login, ctx)
    if vol_req > _VOL_EPS:
        vol = vol_req
    elif pos_vol:
        vol = pos_vol
    else:
        vol = _num(leg.close_volume) if leg is not None else None
    remain = round(pos_vol - vol_req, 8) if partial and pos_vol else None
    # 仓位已经不在了就什么都没平：不再标「部分平仓」，免得句子说成「平掉了一部分」
    # Nothing was closed on a gone position, so it isn't tagged as a partial close
    if partial and not gone:
        p.tags.append("partial")
    return {
        "sym": o.symbol, "side": o.side, "vol": vol, "pos_vol": pos_vol, "remain": remain,
        "partial": partial,
        "px": _num(o.filled_price) or (_num(leg.close_price) if leg is not None else None),
        "pnl": _num(leg.profit) if leg is not None else None,
        "pnl_pending": p.status == "ok" and leg is None and not gone,
        "gone": gone, **common,
    }


def _deal_params(p: _Proto, ctx: _Ctx) -> dict:
    t: ClosedTrade = p.obj
    # 老行 reason 为空时是从备注推断的 / inferred from the comment on blank-reason legacy rows
    reason = _effective_reason(t)
    legs = ctx.legs.get(p.pos, []) if p.pos is not None else []
    ids = [x.id for x in legs]
    leg_n = len(legs) or 1
    leg_k = ids.index(t.id) + 1 if t.id in ids else 1
    holders = set(ctx.holders(t.mt5_login)) | {t.user_id, *p.dup_users}
    holders.discard(None)
    if len(holders) > 1:
        p.tags.append("shared_login")
    return {
        "reason": reason if reason in _DEAL_REASONS else "OTHER",
        "sym": t.symbol, "side": t.side, "vol": _num(t.close_volume), "px": _num(t.close_price),
        "pnl": _num(t.profit), "leg_k": leg_k, "leg_n": leg_n,
        "holders": [ctx.user_ref(u) for u in sorted(holders)] if len(holders) > 1 else None,
    }


def _close_all_params(p: _Proto) -> dict:
    data = al.decode_data(p.obj.data)
    kids = p.children or []
    counts = {s: sum(1 for c in kids if c.status == s) for s in STATUSES}
    pnls = [c.params.get("pnl") for c in kids if c.params.get("pnl") is not None]
    p.status = _worst_status(c.status for c in kids) if kids else "ok"
    # 与子指令同一条规则（也与「只看异常」的 SQL 一致）：桥接超时作废的子单页面状态是
    # cancelled，但它照样是 FAILED、照样异常——只数 fail / unknown 会漏掉它。
    # Same rule as the children (and the abnormal filter's SQL): a child voided as
    # stale on the bridge shows as cancelled yet is FAILED and abnormal.
    p.abnormal = any(c.abnormal for c in kids)
    return {
        "count": data.get("count") if data.get("count") is not None else len(kids),
        "skipped": data.get("skipped"),
        "filled": counts["ok"], "failed": counts["fail"], "unknown": counts["unknown"],
        "pending": counts["pending"], "cancelled": counts["cancelled"],
        "pnl": round(sum(pnls), 8) if pnls else None,
        "pnl_pending": any(c.params.get("pnl_pending") for c in kids),
    }


def _register_trial_row(u, rows: list[AdminAuditLog], google: bool) -> AdminAuditLog | None:
    created = _naive_utc(u.created_at)
    if created is None:
        return None
    window = _TRIAL_FOLD_GOOGLE if google else _TRIAL_FOLD_EMAIL
    for a in rows:
        ts = _naive_utc(a.created_at)
        if ts is not None and abs(ts - created) <= window:
            return a
    return None


def _is_google_signup(u) -> bool:
    created = _naive_utc(u.created_at)
    linked = _naive_utc(getattr(u, "google_linked_at", None))
    return created is not None and linked is not None and abs(linked - created) <= _GOOGLE_SIGNUP_WINDOW


def _register_params(p: _Proto, ctx: _Ctx) -> dict:
    u = p.obj
    google = _is_google_signup(u)
    trial = _register_trial_row(u, ctx.register_trials.get(u.id, []), google)
    plan, inner = _plan_value(trial.new_value) if trial is not None else (None, None)
    code = u.invite_code or None
    return {
        "method": "google" if google else "email",
        "invite_code": code,
        "invite_label": ctx.invite_labels.get(code) if code else None,
        "trial_plan": plan,
        "trial_days": _trial_days(inner),
    }


def _trial_folded(p: _Proto, ctx: _Ctx) -> bool:
    """规则 6：这条 plan:invite_trial 是不是注册那一刻送的（已经并进注册行）。只有本次请求
    里那条注册行看得见（u 源在查、时间窗包含注册时间）时才收掉，不然它就无处可见了。
    Rule 6: was this invite trial granted at sign-up (already folded into the
    sign-up line)? Only folded when that sign-up line is visible in this request."""
    if not ctx.fold_trials:
        return False
    a = p.audit_rows[0]
    u = ctx.users.get(a.target_user_id)
    if u is None:
        return False
    created = _naive_utc(u.created_at)
    since, until = ctx.window
    if created is None or (since is not None and created < since) or (until is not None and created >= until):
        return False
    return _register_trial_row(u, [a], _is_google_signup(u)) is not None


def _changes(rows: list[AdminAuditLog]) -> "OrderedDict[str, tuple[str | None, str | None]]":
    """同一组里每个字段的 (最早的旧值, 最新的新值)；rows 新的在前。
    Per field: (oldest old value, newest new value); rows are newest first."""
    out: OrderedDict[str, list] = OrderedDict()
    for a in rows:
        f = a.field or ""
        if f not in out:
            out[f] = [a.old_value, a.new_value]
        else:
            out[f][0] = a.old_value
    return OrderedDict((k, (v[0], v[1])) for k, v in out.items())


def _pair(ch: dict, f: str, *, dt: bool = False) -> list | None:
    if f not in ch:
        return None
    old, new = ch[f]
    if dt:
        return [_iso(_parse_dt(old)) if old else None, _iso(_parse_dt(new)) if new else None]
    return [_blank(old), _blank(new)]


# 比赛字段里哪些是数字 / 时间（log_change 一律 str()，读回来按字段还原类型）
# Competition fields' value types (log_change str()s everything)
_COMP_NUMERIC = {"minBaselineUsd", "maxBaselineUsd", "minTrades"}
_COMP_TIME = {"regOpensAt", "regClosesAt", "startsAt", "endsAt"}


def _comp_value(f: str, value):
    v = _blank(value)
    if v is None:
        return None
    if f in _COMP_NUMERIC:
        n = _num(v)
        return int(n) if n is not None and f == "minTrades" and n == int(n) else n
    if f in _COMP_TIME:
        dt = _parse_dt(v)
        return _iso(dt) if dt is not None else v
    if f == "publicView":
        return v in ("True", "true", "1")
    return v


def _audit_params(p: _Proto, ctx: _Ctx) -> dict:
    rows = p.audit_rows
    head = rows[0]
    ch = _changes(rows)
    kind = p.kind
    fam = p.family or ""

    if kind == ADMIN_USER_PLAN:
        return {"plan": _pair(ch, "plan"), "expires": _pair(ch, "plan_expires_at", dt=True), "note": _pair(ch, "plan_note")}
    if kind == ADMIN_USER_ROLE:
        old, new = ch["role"]
        return {"old": _blank(old), "new": _blank(new)}
    if kind == ADMIN_USER_ATTRIBUTION:
        old, new = (_blank(v) for v in ch["invite_code"])
        return {
            "old": old, "new": new,
            "old_label": ctx.invite_labels.get(old) if old else None,
            "new_label": ctx.invite_labels.get(new) if new else None,
        }
    if kind == ADMIN_USER_EDIT:
        inv = _pair(ch, "invite_code")
        return {
            "role": _pair(ch, "role"), "plan": _pair(ch, "plan"),
            "expires": _pair(ch, "plan_expires_at", dt=True), "note": _pair(ch, "plan_note"),
            "invite": inv,
            "invite_label": [ctx.invite_labels.get(c) if c else None for c in inv] if inv else None,
            "agent_parent": _pair(ch, "agent_parent"),
            "agent_user": _pair(ch, "agent_user"),
            "agent_plan_right": _pair(ch, "agent_plan_right"),
            "agent_report_right": _pair(ch, "agent_report_right"),
        }
    if kind == ADMIN_USER_DISABLE:
        old, new = _as_dict(ch["account:disable"][0]), _as_dict(ch["account:disable"][1])
        return {"reason": _blank(new.get("reason")), "was_disabled": bool(old.get("disabledAt"))}
    if kind == ADMIN_USER_ENABLE:
        return {"prev_reason": _blank(_as_dict(ch["account:enable"][0]).get("reason"))}
    if kind == ADMIN_VERIFY_EMAIL:
        return {}
    if kind in (ADMIN_SETTING, ADMIN_GAMIFICATION):
        changes = []
        for f, (old, new) in ch.items():
            parts = f.split(":")
            group = parts[1] if kind == ADMIN_SETTING and len(parts) >= 3 else None
            key = ":".join(parts[2:]) if group is not None else ":".join(parts[1:])
            entry = {"key": key, "old": _parse_value(old, json_always=True), "new": _parse_value(new, json_always=True)}
            if kind == ADMIN_SETTING:
                entry = {"group": group, **entry}
            if f == FEATURED_COMPETITION_FIELD:
                # 比赛已删就没有名字，页面退回只说「设置了 / 更换了」。/ A deleted one has no name.
                for side in ("old", "new"):
                    name = ctx.comp_names.get(entry[side]) if isinstance(entry[side], str) else None
                    if name:
                        entry[f"{side}_name"] = name
            changes.append(entry)
        single = changes[0] if len(changes) == 1 else None
        out = {
            "key": single["key"] if single else None,
            "old": single["old"] if single else None,
            "new": single["new"] if single else None,
            "changes": changes,
        }
        if kind == ADMIN_SETTING:
            groups = {c["group"] for c in changes}
            out = {"group": groups.pop() if len(groups) == 1 else None, **out}
        return out
    if kind == ADMIN_INVITE_LINK:
        code = fam.split(":", 1)[1]
        old_raw, new_raw = ch[f"invite:{code}"]
        old_j, new_j = _as_dict(old_raw), _as_dict(new_raw)
        mode = None
        if "deleted" in new_j:
            action, mode, label = "delete", new_j.get("deleted"), old_j.get("label")
            changes = []
        elif not old_raw:
            action, label = "create", new_j.get("label")
            changes = [
                {"field": k, "old": None, "new": v}
                for k, v in new_j.items() if k != "label" and v not in (None, False, "")
            ]
        else:
            action, label = "update", new_j.get("label") or old_j.get("label")
            changes = [
                {"field": k, "old": old_j.get(k), "new": new_j.get(k)}
                for k in list(OrderedDict.fromkeys([*old_j, *new_j]))
                if old_j.get(k) != new_j.get(k)
            ]
        return {
            "action": action, "code": code, "label": label or ctx.invite_labels.get(code),
            "mode": mode, "changes": changes,
        }
    if kind == ADMIN_AGENT_ASSIGN:
        code = fam.split(":")[1]
        if f"link_owner:{code}" in ch:
            # rev 50：新旧主人都是邮箱。/ rev 50: both sides are emails.
            old, new = (_blank(v) for v in ch[f"link_owner:{code}"])
            return {
                "code": code, "label": ctx.invite_labels.get(code),
                "agent": {"email": new} if new else None, "old_agent": {"email": old} if old else None,
            }
        old, new = ch[f"invite:{code}:agent"]
        target = ctx.user_ref(head.target_user_id)
        return {
            "code": code, "label": ctx.invite_labels.get(code),
            "agent": target if new else None, "old_agent": target if old and not new else None,
        }
    if kind == AGENT_PLAN:
        code = fam.split(":", 1)[1]
        plan = ch.get(f"agent:{code}:plan")
        exp = ch.get(f"agent:{code}:plan_expires_at")
        days = ch.get(f"agent:{code}:extend_days")
        n_days = _num(days[1]) if days else None
        return {
            "code": code, "label": ctx.invite_labels.get(code),
            "plan": _blank(plan[1]) if plan else None, "old_plan": _blank(plan[0]) if plan else None,
            "days": int(n_days) if n_days is not None else None,
            "old_expires": _iso(_parse_dt(exp[0])) if exp and exp[0] else None,
            "new_expires": _iso(_parse_dt(exp[1])) if exp and exp[1] else None,
        }
    if kind == ADMIN_COMPETITION:
        comp_id = fam.split(":", 1)[1]
        name = ctx.comp_names.get(comp_id)
        action = "update"
        changes = []
        for f, (old, new) in ch.items():
            parts = f.split(":")
            if parts[1] == "settle":
                action = "settle" if action == "update" else action
                continue
            sub = parts[2]
            if sub == "create":
                action, name = "create", _blank(new) or name
            elif sub == "delete":
                action, name = "delete", _blank(old) or name
            else:
                changes.append({"field": sub, "old": _comp_value(sub, old), "new": _comp_value(sub, new)})
                if sub == "name" and _blank(new):
                    name = name or new
        return {"comp_id": comp_id, "name": name, "action": action, "changes": changes}
    if kind == ADMIN_COMPETITION_PARTICIPANT:
        pid = fam.rsplit(":", 1)[1]
        part = ctx.participants.get(pid)
        comp_id = part.competition_id if part is not None else None
        action, reason, hidden = "update", None, None
        dq = ch.get(f"competition:participant:{pid}:nameHidden")
        if dq is not None:
            hidden = (dq[1] or "") == "True"
            action = "hide_name" if hidden else "show_name"
        dis = ch.get(f"competition:participant:{pid}:disqualified")
        if dis is not None:
            flag, _, why = (dis[1] or "").partition(":")
            action = "disqualify" if flag == "True" else "requalify"
            reason = None if why in ("", "None") else why
        return {
            "comp_id": comp_id, "name": ctx.comp_names.get(comp_id) if comp_id else None,
            "participant_id": pid, "action": action, "reason": reason, "name_hidden": hidden,
        }
    if kind == ADMIN_ANNOUNCEMENT:
        f = head.field or ""
        action = f.split(":", 1)[1]
        new_j, old_j = _as_dict(head.new_value), _as_dict(head.old_value)
        if action == "delete":
            title = _blank(head.old_value)
        else:
            title = ctx.announcements.get(str(new_j.get("id"))) if new_j.get("id") else None
        return {
            "action": action, "title": title,
            "published": new_j.get("published") if "published" in new_j else None,
            "was_published": old_j.get("published") if "published" in old_j else None,
        }
    if kind == ADMIN_EMAIL:
        action = (head.field or "").split(":", 1)[1]
        new_j = _as_dict(head.new_value)
        cid = str(new_j["id"]) if new_j.get("id") else None
        camp = ctx.campaigns.get(cid) if cid else None
        return {
            "action": action, "campaign_id": cid,
            "count": new_j.get("recipients"),
            "subject": (camp.subject_zh or camp.subject_en) if camp is not None else None,
            "mail_kind": new_j.get("kind") or (camp.kind if camp is not None else None),
        }
    if kind == ADMIN_EMAIL_AUTO:
        # 规则名与情景直接写在 new_value 里（routers/email_automations._audit），不用再查表
        # the rule name and trigger are in new_value itself, no lookup needed
        new_j = _as_dict(head.new_value)
        return {
            "action": (head.field or "").split(":", 1)[1],
            "rule_id": str(new_j["id"]) if new_j.get("id") else None,
            "name": new_j.get("name"), "trigger": new_j.get("trigger"),
        }
    if kind == ADMIN_LUCKY:
        # 动作要素直接写在 new_value 里（routers/lucky_wheel._audit），不用再查表
        # the payload is in new_value itself (routers/lucky_wheel._audit), no lookup needed
        new_j = _as_dict(head.new_value)
        return {"action": (head.field or "").split(":", 1)[1], **new_j}
    if kind == ADMIN_OPS:
        rest = (head.field or "").split(":", 1)[1]
        action, _, target = rest.partition(":")
        return {"action": action, "target": target or None, "result": _blank(head.new_value)}
    if kind == ADMIN_TICKET:
        tid = fam.split(":", 1)[1]
        t = ctx.tickets.get(tid)
        changes = [
            {"field": f.split(":")[2], "old": _blank(old), "new": _blank(new)} for f, (old, new) in ch.items()
        ]
        single = changes[0] if len(changes) == 1 else None
        return {
            "ticket_id": tid, "subject": t.title if t is not None else None,
            "field": single["field"] if single else None,
            "old": single["old"] if single else None, "new": single["new"] if single else None,
            "changes": changes,
        }
    if kind == PLAN_TRIAL_CLAIM:
        plan, inner = _plan_value(head.new_value)
        days = _trial_days(inner)
        ts = _naive_utc(head.created_at)
        return {"plan": plan, "days": days, "expires_at": _iso(ts + timedelta(days=days)) if days and ts else None}
    if kind == PLAN_INVITE_TRIAL:
        plan, inner = _plan_value(head.new_value)
        u = ctx.users.get(head.target_user_id)
        code = u.invite_code if u is not None and u.invite_code else None
        return {"plan": plan, "days": _trial_days(inner), "invite_code": code,
                "invite_label": ctx.invite_labels.get(code) if code else None}
    if kind in (PLAN_PAYMENT, PLAN_REFUND):
        old_plan, old_exp = _plan_value(head.old_value)
        new_plan, new_exp = _plan_value(head.new_value)
        old_iso = _iso(_parse_dt(old_exp)) if old_exp else None
        new_iso = _iso(_parse_dt(new_exp)) if new_exp else None
        if kind == PLAN_PAYMENT:
            return {"old_plan": old_plan, "new_plan": new_plan, "old_expires": old_iso, "expires_at": new_iso}
        return {"old_plan": old_plan, "new_plan": new_plan, "old_expires": old_iso, "new_expires": new_iso}
    if kind == PLAN_PAYMENT_ISSUE:
        f = head.field or ""
        return {"field": f.split(":", 1)[1], "old": _parse_value(head.old_value), "new": _parse_value(head.new_value)}
    if kind == PLAN_AUTO_EXPIRE:
        return {"old_plan": _blank(head.old_value), "new_plan": _blank(head.new_value)}
    # admin.other：认不出来的字段原样给出 / unknown fields, as stored
    changes = [{"field": f, "old": _parse_value(old), "new": _parse_value(new)} for f, (old, new) in ch.items()]
    single = changes[0] if len(changes) == 1 else None
    return {
        "field": single["field"] if single else None,
        "old": single["old"] if single else None,
        "new": single["new"] if single else None,
        "changes": changes,
    }


def _bulk_params(p: _Proto) -> dict:
    seen: OrderedDict[tuple, dict] = OrderedDict()
    for a in p.audit_rows:
        f = a.field or ""
        new = _iso(_parse_dt(a.new_value)) if f.endswith("plan_expires_at") and a.new_value else _parse_value(a.new_value)
        k = (f, json.dumps(new, sort_keys=True, default=str))
        seen.setdefault(k, {"field": f, "new": new})
    return {"users_count": p.users_count, "changes": list(seen.values())}
