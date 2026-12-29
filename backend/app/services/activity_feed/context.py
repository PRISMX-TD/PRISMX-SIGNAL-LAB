"""一页要用到的关联数据 / related rows one page needs"""
from __future__ import annotations

from collections import defaultdict
from datetime import datetime
from typing import Any, Iterable

from sqlalchemy import and_, or_, tuple_
from sqlalchemy.orm import Session

from app.models import (
    AdminAuditLog, Announcement, ClosedTrade, Competition, CompetitionParticipant, EmailCampaign,
    InviteLink, MT5Account, Order, Ticket, User,
)
from app.services import activity_log as al
from app.services.close_all import batch_of
from app.services.gateway_binding import is_removed
from .kinds import (
    AUTO_PARTIAL_TP, DEAL_CLOSE, FEATURED_COMPETITION_FIELD, PENDING_CANCEL, TRADE_CLOSE, USER_REGISTER, _EPOCH, _GONE_MARK,
    _LEG_SLACK, _VOL_EPS,
)
from .values import _as_dict, _like_escape, _naive_utc, _num, _parse_value, _same
from .sources import _Proto, _is_platform_leg, _walk
from .protos import _order_proto


# ─────────────────────────────────────────────────────────────────────────────
# 批量补充 / batched enrichment
# ─────────────────────────────────────────────────────────────────────────────
class _Ctx:
    """本页的查表结果。每个 load_* 只在本页真的需要时才发一条 IN 查询。
    Lookups for one page; each load_* sends one IN query, only when needed."""

    def __init__(self, db: Session, window: tuple[datetime | None, datetime | None] = (None, None),
                 fold_trials: bool = False):
        self.db = db
        self.window = window
        # 本次请求里注册行可见时，Google 注册那一刻的邀请试用并进注册行、不再单独出现
        # When sign-ups are visible in this request, the invite trial granted at a
        # Google sign-up is folded into it rather than shown on its own
        self.fold_trials = fold_trials
        self.users: dict[str, Any] = {}
        self.accounts: dict[str, list[MT5Account]] = defaultdict(list)
        self._logins_loaded: set[str] = set()
        self.legs: dict[tuple, list[ClosedTrade]] = {}
        self.ca_children: dict[tuple, list[Order]] = defaultdict(list)
        self.pending_orig: dict[tuple, Order] = {}
        self.invite_labels: dict[str, str] = {}
        self.comp_names: dict[str, str] = {}
        self.participants: dict[str, Any] = {}
        self.announcements: dict[str, str] = {}
        self.campaigns: dict[str, Any] = {}
        self.tickets: dict[str, Any] = {}
        self.register_trials: dict[str, list[AdminAuditLog]] = defaultdict(list)

    # 一键平仓子单 / close-all children
    def load_close_all_children(self, protos: list[_Proto]) -> None:
        pairs = {
            (p.user_id, p.obj.ref_id)
            for p in protos
            if p.src == "e" and p.kind == al.TRADE_CLOSE_ALL and p.user_id and p.obj.ref_id
        }
        if not pairs:
            return
        conds = [
            and_(Order.user_id == uid, Order.client_order_id.like(_like_escape(batch) + "#%", escape="\\"))
            for uid, batch in sorted(pairs)
        ]
        for o in self.db.query(Order).filter(or_(*conds)).order_by(Order.created_at.asc(), Order.id.asc()):
            self.ca_children[(o.user_id, batch_of(o.client_order_id))].append(o)
        for p in protos:
            if p.src != "e" or p.kind != al.TRADE_CLOSE_ALL:
                continue
            kids = self.ca_children.get((p.user_id, p.obj.ref_id), [])
            if p.login:
                kids = [o for o in kids if str(o.mt5_login or "") == p.login]
            p.children = [_order_proto(o) for o in kids]

    # 撤挂单对应的原挂单 / the original pending order of a cancel
    def load_pending_originals(self, protos: list[_Proto]) -> None:
        pairs = {
            (p.user_id, int(p.obj.ticket))
            for p in _walk(protos)
            if p.src == "o" and p.kind == PENDING_CANCEL and p.obj.ticket
        }
        if not pairs:
            return
        uids = sorted({u for u, _ in pairs})
        tickets = sorted({t for _, t in pairs})
        rows = (
            self.db.query(Order)
            .filter(Order.user_id.in_(uids), Order.action == "PENDING", Order.mt5_ticket.in_(tickets))
            .order_by(Order.created_at.asc())
            .all()
        )
        for o in rows:
            self.pending_orig[(o.user_id, int(o.mt5_ticket))] = o

    # 审计行里引用到的名称 / names referenced by audit rows
    def load_names(self, protos: list[_Proto]) -> None:
        comp_ids: set[str] = set()
        pids: set[str] = set()
        ann_ids: set[str] = set()
        camp_ids: set[str] = set()
        ticket_ids: set[str] = set()
        for p in _walk(protos):
            for a in p.audit_rows or ():
                parts = (a.field or "").split(":")
                fam = p.family or ""
                if fam.startswith("competition:participant:"):
                    pids.add(parts[2])
                elif fam.startswith("competition:"):
                    comp_ids.add(fam.split(":", 1)[1])
                elif fam == "announcement":
                    aid = _as_dict(a.new_value).get("id")
                    if aid:
                        ann_ids.add(str(aid))
                elif fam == "email":
                    cid = _as_dict(a.new_value).get("id")
                    if cid:
                        camp_ids.add(str(cid))
                elif fam.startswith("ticket:"):
                    ticket_ids.add(parts[1])
                # 主推比赛存的是比赛 id，日志里要写名字 / the featured setting stores an id; the log shows names
                if a.field == FEATURED_COMPETITION_FIELD:
                    for raw in (a.old_value, a.new_value):
                        cid = _parse_value(raw, json_always=True)
                        if isinstance(cid, str) and cid:
                            comp_ids.add(cid)
        if pids:
            for row in self.db.query(
                CompetitionParticipant.id, CompetitionParticipant.competition_id,
                CompetitionParticipant.mt5_login, CompetitionParticipant.user_id,
            ).filter(CompetitionParticipant.id.in_(sorted(pids))):
                self.participants[row.id] = row
                comp_ids.add(row.competition_id)
        if comp_ids:
            self.comp_names = dict(
                self.db.query(Competition.id, Competition.name).filter(Competition.id.in_(sorted(comp_ids))).all()
            )
        if ann_ids:
            for row in self.db.query(Announcement.id, Announcement.title_zh, Announcement.title_en).filter(
                Announcement.id.in_(sorted(ann_ids))
            ):
                self.announcements[row.id] = row.title_zh or row.title_en or None
        if camp_ids:
            for row in self.db.query(
                EmailCampaign.id, EmailCampaign.subject_zh, EmailCampaign.subject_en, EmailCampaign.kind
            ).filter(EmailCampaign.id.in_(sorted(camp_ids))):
                self.campaigns[row.id] = row
        if ticket_ids:
            for row in self.db.query(Ticket.id, Ticket.title, Ticket.user_id).filter(Ticket.id.in_(sorted(ticket_ids))):
                self.tickets[row.id] = row

    # MT5 账户：不过滤已解绑（要显示「已解绑」）/ accounts, removed ones included
    def load_accounts(self, protos: list[_Proto]) -> None:
        logins = {p.login for p in _walk(protos) if p.login}
        for p in _walk(protos):
            if p.family and p.family.startswith("competition:participant:"):
                part = self.participants.get(p.family.rsplit(":", 1)[1])
                if part is not None and part.mt5_login:
                    p.login = str(part.mt5_login)
                    logins.add(p.login)
        logins -= self._logins_loaded
        if not logins:
            return
        self._logins_loaded |= logins
        for acc in self.db.query(MT5Account).filter(MT5Account.login.in_(sorted(logins))).all():
            self.accounts[str(acc.login)].append(acc)

    # 平仓腿：这页涉及的仓位的全部腿（走 idx_closed_trades_position）/ every leg of the page's positions
    def load_legs(self, protos: list[_Proto], extra_positions: Iterable[tuple] = ()) -> None:
        wanted = {
            p.pos for p in _walk(protos)
            if p.pos is not None and (p.kind in (DEAL_CLOSE, TRADE_CLOSE, AUTO_PARTIAL_TP))
        }
        wanted.update(extra_positions)
        wanted = {w for w in wanted if w not in self.legs}
        if not wanted:
            return
        for w in wanted:
            self.legs[w] = []
        rows = (
            self.db.query(ClosedTrade)
            .filter(tuple_(ClosedTrade.user_id, ClosedTrade.mt5_login, ClosedTrade.position_ticket).in_(sorted(wanted)))
            .all()
        )
        for t in rows:
            self.legs.setdefault((t.user_id, str(t.mt5_login), int(t.position_ticket)), []).append(t)
        for legs in self.legs.values():
            legs.sort(key=lambda t: (_naive_utc(t.closed_at) or _EPOCH, t.deal_ticket or 0, t.id))

    # 注册那一刻送的邀请试用 / the invite trial granted at sign-up
    def load_register_trials(self, protos: list[_Proto]) -> None:
        uids = sorted({p.user_id for p in protos if p.kind == USER_REGISTER and p.user_id})
        if not uids:
            return
        for a in self.db.query(AdminAuditLog).filter(
            AdminAuditLog.target_user_id.in_(uids), AdminAuditLog.field == "plan:invite_trial"
        ):
            self.register_trials[a.target_user_id].append(a)

    def load_users(self, protos: list[_Proto]) -> None:
        ids: set[str] = set()
        for p in _walk(protos):
            for uid in (p.user_id, p.actor_id, *p.dup_users):
                if uid:
                    ids.add(uid)
            for a in p.audit_rows or ():
                ids.update(x for x in (a.admin_user_id, a.target_user_id) if x)
            if p.family and p.family.startswith("ticket:"):
                t = self.tickets.get(p.family.split(":", 1)[1])
                if t is not None and t.user_id:
                    ids.add(t.user_id)
            if p.family and p.family.startswith("competition:participant:"):
                part = self.participants.get(p.family.rsplit(":", 1)[1])
                if part is not None and part.user_id:
                    ids.add(part.user_id)
        for accs in self.accounts.values():
            ids.update(a.user_id for a in accs if a.user_id)
        ids -= set(self.users)
        if not ids:
            return
        for row in self.db.query(
            User.id, User.email, User.nickname, User.role, User.invite_code, User.created_at, User.google_linked_at,
        ).filter(User.id.in_(sorted(ids))):
            self.users[row.id] = row

    def load_invite_labels(self, protos: list[_Proto]) -> None:
        codes: set[str] = set()
        for p in _walk(protos):
            if p.kind == USER_REGISTER and p.obj is not None and p.obj.invite_code:
                codes.add(p.obj.invite_code)
            for a in p.audit_rows or ():
                f = a.field or ""
                if f == "invite_code":
                    codes.update(v for v in (a.old_value, a.new_value) if v)
                elif f.startswith("invite:") or f.startswith("agent:") or f.startswith("link_owner:"):
                    codes.add(f.split(":")[1])
                elif f == "plan:invite_trial":
                    u = self.users.get(a.target_user_id)
                    if u is not None and u.invite_code:
                        codes.add(u.invite_code)
        codes.discard("")
        codes -= set(self.invite_labels)
        if not codes:
            return
        # 含已软删的链接：老用户的归因照样要显示名字 / soft-deleted links included
        self.invite_labels.update(
            self.db.query(InviteLink.code, InviteLink.label).filter(InviteLink.code.in_(sorted(codes))).all()
        )

    # ── 查表结果的读法 / readers ──
    def user_ref(self, uid: str | None) -> dict | None:
        if not uid:
            return None
        u = self.users.get(uid)
        return {"id": uid, "nickname": u.nickname if u else None, "email": u.email if u else None}

    def account_row(self, uid: str | None, login: str | None) -> MT5Account | None:
        """同一账号可能有多行（不同用户 / 服务器）：先挑这个用户自己的、没解绑的、直连的。
        A login may have several rows; prefer this user's, not removed, gateway."""
        rows = self.accounts.get(login or "", [])
        if not rows:
            return None

        def rank(a: MT5Account) -> tuple:
            return (a.user_id != uid, is_removed(a), a.source != "gateway")

        return sorted(rows, key=rank)[0]

    def holders(self, login: str | None) -> list[str]:
        """这个账号当前（未解绑）的全部持有人 / current (not removed) holders of a login."""
        return sorted({a.user_id for a in self.accounts.get(login or "", []) if not is_removed(a)})


def _enrich(protos: list[_Proto], ctx: _Ctx) -> None:
    """按依赖顺序批量查表（每类最多一条 IN）。
    Batched lookups in dependency order (at most one IN query per kind)."""
    ctx.load_close_all_children(protos)
    ctx.load_pending_originals(protos)
    ctx.load_names(protos)
    ctx.load_accounts(protos)
    ctx.load_legs(protos)
    ctx.load_register_trials(protos)
    ctx.load_users(protos)
    ctx.load_invite_labels(protos)
    _match_platform_legs(list(_walk(protos)), ctx)


def _expected_leg_volume(o: Order) -> float | None:
    """这条平仓指令应该配到多少手的腿：部分平 = 请求手数；全平（volume 为 0 或 ≥ 平之前的仓位
    手数）= 仓位手数；都不知道为 None（rev 38 之前的全平旧行）。
    The lots this close's leg should carry: the requested lots for a partial close,
    the position's lots for a full one (volume 0 or ≥ pos_volume); None when
    neither is known (pre-rev-38 full closes)."""
    vol = _num(o.volume) or 0.0
    pos = _num(o.pos_volume)
    if pos is not None and pos > _VOL_EPS and (vol <= _VOL_EPS or vol >= pos - _VOL_EPS):
        return pos
    return vol if vol > _VOL_EPS else None


def _leg_created(t: ClosedTrade) -> datetime:
    return _naive_utc(t.created_at) or _EPOCH


def _match_platform_legs(protos: list[_Proto], ctx: _Ctx) -> None:
    """把平台自己发起的平仓腿配给 CLOSE 指令（盈亏补到指令行上）。同一仓位里按指令时间先后：
      1. 仓位已经不在的指令（桥接回「Position already closed」）什么都没平，不配；
      2. 先在「入库时间 ≥ 指令时间」、还没被用过的腿里挑：手数等于这条指令该平的手数（部分平 =
         请求手数，全平 = 平之前的仓位手数）的那条；没有就取最早一条，但跳过手数正好等于本页
         另一条还没配上的指令该平手数的腿；
      3. 一条都没有，才退到「指令时间前 5 秒内」（只为时钟误差）：知道该平几手时手数必须相等，
         不知道时同样跳过别的指令该得的腿，取离指令最近的一条。
    配不到就是「盈亏同步中」。列表只看得到本页的指令，所以第 2 步只往指令之后找、第 3 步收得
    很窄——不然一条较新的平仓会把上一页（更旧）那条平仓的腿抢过来，同一笔盈亏显示两次。
    Pair platform closing legs with CLOSE commands, per position in command order:
      1. a command on an already-gone position closed nothing and gets no leg;
      2. among unused legs recorded at or after the command, the one whose lots equal
         what this command should close (requested lots for a partial close, the
         position's lots for a full one); else the earliest, skipping legs whose
         lots exactly fit another still-unmatched command on the page;
      3. only when none exists, legs up to 5s before the command (clock skew only):
         lots must match when known; when unknown, other commands' legs are skipped
         as well and the closest one wins.
    No leg -> P&L still syncing. The list only sees this page's commands, hence the
    forward-only search and the narrow fallback: otherwise a newer close would take
    an older close's leg from the next page and one P&L would show twice."""
    by_pos: dict[tuple, list[_Proto]] = defaultdict(list)
    for p in protos:
        if p.kind in (TRADE_CLOSE, AUTO_PARTIAL_TP) and p.pos is not None \
                and (p.obj.status or "").upper() == "FILLED" \
                and _GONE_MARK not in (p.obj.message or "").lower():
            by_pos[p.pos].append(p)
    for pos, cmds in by_pos.items():
        legs = [t for t in ctx.legs.get(pos, []) if _is_platform_leg(t)]
        legs.sort(key=lambda t: (_leg_created(t), t.deal_ticket or 0))
        cmds = sorted(cmds, key=lambda p: (p.ts, p.obj.id))
        wants = [_expected_leg_volume(p.obj) for p in cmds]
        used: set[str] = set()

        def fits(t: ClosedTrade, want: float | None) -> bool:
            return want is not None and _same(float(t.close_volume or 0.0), want)

        def owed_elsewhere(t: ClosedTrade, me: int) -> bool:
            # 手数正好是本页另一条还没配上的指令该平的 / exactly what another unmatched command should close
            return any(j != me and cmds[j].leg is None and fits(t, wants[j]) for j in range(len(cmds)))

        for i, p in enumerate(cmds):
            want = wants[i]
            free = [t for t in legs if t.id not in used]
            after = [t for t in free if _leg_created(t) >= p.ts]
            pick = next((t for t in after if fits(t, want)), None)
            if pick is None:
                pick = next((t for t in after if not owed_elsewhere(t, i)), None)
            if pick is None:
                early = [t for t in free if p.ts - _LEG_SLACK <= _leg_created(t) < p.ts]
                if want is not None:
                    early = [t for t in early if fits(t, want)]
                else:
                    early = [t for t in early if not owed_elsewhere(t, i)]
                pick = early[-1] if early else None
            if pick is not None:
                used.add(pick.id)
                p.leg = pick
