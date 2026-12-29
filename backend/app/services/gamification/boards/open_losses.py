"""周榜 / 月榜到期时还没平的亏损单也算进成绩（2026-12-25）。

以前周期榜只看已平仓的单：亏损单拖着不平，这一期的收益率和胜率就都不受影响。现在到期后几分钟内
给每个上榜账户拍一次持仓，把浮亏记在 PeriodBaseline.open_losses 里：

    {"at": 拍照时刻, "pos": {仓位号: {"c": 计入本期的亏损(≤0), "b": 累计已计入的亏损(≤0),
                                     "o": 开仓时刻, "n": 1=第一次计入}}}

规则：
- 只在到期时算，期内榜单照旧只看已平仓的；只计亏、不计盈（和比赛的「拖着不平躲不过计分」一个意思，
  浮盈则等真正平仓那期再算）。
- 平台单合起来净亏才计：同时开着的盈利单先抵掉亏损单，剩下的净亏从亏得最多的单开始记。以前只记
  亏的一边，一多一空对冲着跨期，这期亏、下期白赚（2026-12-29）。
- 到期时账号没连着（解绑、授权失效）就先等它回来；CAPTURE_WINDOW 快过还没回来，记 {"void": true}：
  这一期不排名，以前各期已计入的 b 照旧往后传。
- 不重复扣：同一笔仓位以前各期已计入 b，之后平仓那期只算「整笔盈亏 − b」；下期到期还开着，也只补
  计又多亏的那部分。
- 胜率：没平的亏损单第一次计入时算输一笔；以后平成亏损不再算第二笔，平成盈利照常算赢一笔。

Losing positions still open when a week / month ends count towards that board. A snapshot is taken
within minutes of the end and stored in PeriodBaseline.open_losses. Losses only, at the end only, and
net of open winners (a hedge held across the end used to lose in one period and win for free in the
next). An account not linked at the end is waited for; if it isn't back in time the row is marked
void and that period isn't ranked. A loss already booked (b) is never charged twice: the period that closes the position scores its total
minus b, and a later end books only the further drop. For the win rate an open loser is one loss the
first time it is booked; closing at a loss later adds nothing, closing in profit adds a win.
"""
import json
import logging
import math
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import NamedTuple

from app.models import MT5Account, PeriodBaseline
from ..end_snapshot import _aware, read_open_pnl, value_open_positions
from ..periods import active_period_keys, period_bounds, previous_period_key
from .baselines import REAL, excluded_user_ids, ranked_accounts, unlinked_accounts

log = logging.getLogger("gamification")

# 到期后先等一会儿再拍：最后几分钟的平仓成交要先同步进库，否则会被当成还开着 / 不存在。
# Wait a moment after the end so last-minute closing deals are stored first.
CAPTURE_DELAY = timedelta(minutes=2)
# 只在到期后这么久以内拍：再晚，持仓早已不是到期时的样子。没拍到就不计（记日志）。
# Capture only this soon after the end; later positions no longer reflect it. Missed → not counted.
CAPTURE_WINDOW = timedelta(hours=6)
# 窗口关上前这么久还没连回来的，记 void / unlinked accounts are voided this long before the window closes
VOID_LEAD = timedelta(minutes=30)
# 往回找多少期「已计入」的记录（中间某一期没拍到也接得上）。
# How many earlier periods to look through for booked losses, bridging a missed capture.
CARRY_LOOKBACK = 12
_EPS = 0.005


class Entry(NamedTuple):
    """计分用的一笔仓位。raw 用来算本金（真实盈亏），score 是计入成绩的盈亏，win 是胜负（None = 不计）。
    One scored position: raw feeds the capital rules, score the result, win the win rate (None = skip)."""
    opened: datetime
    closed: datetime
    raw: float
    score: float
    win: bool | None


def capture_state(b) -> str | None:
    """这一行的期末持仓：None = 还没记；"void" = 到期时账号没连着、记不到；"done" = 记过了。
    The end capture of a row: not done yet, void (account not linked), or done."""
    raw = getattr(b, "open_losses", None)
    if not raw:
        return None
    try:
        return "void" if json.loads(raw).get("void") else "done"
    except (ValueError, AttributeError):
        return "done"


def captured_at(b) -> datetime | None:
    try:
        return _aware(datetime.fromisoformat(json.loads(b.open_losses)["at"])) if b.open_losses else None
    except (ValueError, TypeError, KeyError):
        return None


def load_open_losses(b) -> dict[str, dict] | None:
    """这一期记下的没平亏损：{仓位号: {...}}；还没拍 / 坏数据 → None。"""
    raw = getattr(b, "open_losses", None)
    if not raw:
        return None
    try:
        out = {}
        data = json.loads(raw)
        if data.get("void"):
            return None
        for pid, v in (data.get("pos") or {}).items():
            c, booked = float(v["c"]), float(v["b"])
            if math.isfinite(c) and math.isfinite(booked):
                out[str(pid)] = {"c": min(c, 0.0), "b": min(booked, 0.0), "n": bool(v.get("n")),
                                 "o": _aware(datetime.fromisoformat(v["o"]))}
        return out
    except (ValueError, TypeError, KeyError, AttributeError):
        return None


def load_carry(db, period_key: str, user_ids) -> dict[tuple[str, str], dict[str, float]]:
    """(用户, 账号) → {仓位号: 以前各期已计入的亏损}，取离这一期最近、拍到过的那一期（b 是累计值）。
    Losses already booked before this period, from the nearest earlier captured period."""
    keys, k = [], period_key
    for _ in range(CARRY_LOOKBACK):
        k = previous_period_key(k)
        if k is None:
            break
        keys.append(k)
    out: dict[tuple[str, str], dict[str, float]] = {}
    user_ids = list(user_ids)
    if not keys or not user_ids:
        return out
    rank = {k: i for i, k in enumerate(keys)}
    rows = []
    for i in range(0, len(user_ids), 1000):
        rows.extend(db.query(PeriodBaseline.user_id, PeriodBaseline.mt5_login, PeriodBaseline.period_key,
                             PeriodBaseline.open_losses).filter(
            PeriodBaseline.period_key.in_(keys), PeriodBaseline.open_losses.isnot(None),
            PeriodBaseline.user_id.in_(user_ids[i:i + 1000])))
    for r in sorted(rows, key=lambda r: rank[r.period_key]):
        if (r.user_id, r.mt5_login) in out:
            continue
        booked = load_open_losses(r)
        if booked is not None:
            out[(r.user_id, r.mt5_login)] = {pid: v["b"] for pid, v in booked.items()}
    return out


def period_entries(b, closed, period_end: datetime, carry: dict[str, float] | None) -> list[Entry]:
    """这一期全部计分仓位：已平的（扣掉以前已计入的亏损）+ 到期还没平的亏损单。
    closed = [(开仓, 平仓, 盈亏, 仓位号), ...]（_resolved_in_period(with_pid=True)）。"""
    carry = carry or {}
    out = []
    for opened, at, profit, pid in closed:
        booked = carry.get(str(pid), 0.0)
        out.append(Entry(opened, at, profit, profit - booked,
                         None if booked < 0 and profit <= 0 else profit > 0))
    for v in (load_open_losses(b) or {}).values():
        if v["c"] < 0:
            out.append(Entry(v["o"], period_end, v["c"], v["c"], False if v["n"] else None))
    return out


def as_resolved(entries: list[Entry]) -> list[tuple]:
    """return_score / position_capitals 要的三元组。/ The triples return_score takes."""
    return [(e.opened, e.closed, e.raw) for e in entries]


# ---- 拍照 / capture ----

def _orders_and_legs(db, user_id, login, end: datetime):
    from app.services.trade_performance import position_id_of
    from ..stats import _filled_orders, _legs_by_position
    orders = _filled_orders(db, user_id, logins={login}, modes=(REAL,), before=end)
    legs = _legs_by_position(db, user_id, {(login, pid) for o in orders if (pid := position_id_of(o))})
    return orders, legs


def _maybe_open(orders, legs, login, end: datetime) -> bool:
    """库里看有没有到期时可能还没平的平台单：没有就不必去问网关。
    Whether the DB shows a platform position that may still have been open; if not, skip the read."""
    from app.services.trade_performance import position_id_of
    from ..stats import _VOL_EPS
    for o in orders:
        pid = position_id_of(o)
        if not pid:
            continue
        done = [l for l in legs.get((login, pid), []) if _aware(l.closed_at) < end]
        if not done or sum(l.close_volume or 0 for l in done) + _VOL_EPS < (o.volume or 0):
            return True
    return False


def _due_keys(now: datetime) -> list[str]:
    out = []
    for key in active_period_keys(now):
        end = period_bounds(key)[1]
        if end + CAPTURE_DELAY <= now < end + CAPTURE_WINDOW:
            out.append(key)
    return out


def _todo(now: datetime) -> tuple[dict[tuple, list[str]], dict[tuple, tuple]]:
    """要拍的：{(用户, 账号): [周期, ...]} 和要问网关的账户信息。周、月同一天到期时一个账户只读一次。
    What to capture, and account details for those needing a live read (one read per account even
    when a week and a month end together)."""
    from app.core.database import SessionLocal
    from app.services.gateway_binding import prefer_gateway
    keys = _due_keys(now)
    if not keys:
        return {}, {}
    db = SessionLocal()
    try:
        rows = db.query(PeriodBaseline.user_id, PeriodBaseline.mt5_login, PeriodBaseline.period_key).filter(
            PeriodBaseline.period_key.in_(keys), PeriodBaseline.open_losses.is_(None)).all()
        if not rows:
            return {}, {}
        users = {r.user_id for r in rows}
        out_users, ranked = excluded_user_ids(db), ranked_accounts(db, users)
        away = unlinked_accounts(db, users)
        todo: dict[tuple, list[str]] = defaultdict(list)
        for r in rows:
            acct = (r.user_id, r.mt5_login)
            if r.user_id not in out_users and (ranked is None or acct in ranked) and acct not in away:
                todo[acct].append(r.period_key)
        accts = prefer_gateway(db.query(MT5Account).filter(
            MT5Account.user_id.in_(users), MT5Account.login.in_({r.mt5_login for r in rows})))
        read = {}
        for (uid, lg), pks in todo.items():
            if any(_maybe_open(*_orders_and_legs(db, uid, lg, end), lg, end)
                   for end in {period_bounds(k)[1] for k in pks}):
                a = accts.get((uid, lg))
                read[(uid, lg)] = (a.source if a else None, a is not None and a.revoked_at is None,
                                   a.balance if a else None, a.equity if a else None)
        return dict(todo), read
    finally:
        db.close()


def _void_missing(now: datetime) -> int:
    """到期后一直没连回来的账号：记 void，返回写了几行。/ Void rows of accounts that never came back."""
    from app.core.database import SessionLocal
    keys = [k for k in active_period_keys(now) if now >= period_bounds(k)[1] + CAPTURE_WINDOW - VOID_LEAD]
    if not keys:
        return 0
    db = SessionLocal()
    try:
        rows = db.query(PeriodBaseline).filter(
            PeriodBaseline.period_key.in_(keys), PeriodBaseline.open_losses.is_(None)).all()
        away = unlinked_accounts(db, {r.user_id for r in rows})
        gone = [r for r in rows if (r.user_id, r.mt5_login) in away]
        for r in gone:
            r.open_losses = json.dumps({"at": now.isoformat(), "void": True})
        db.commit()
        return len(gone)
    finally:
        db.close()


def _charges(valued: list[tuple], carry: dict[str, float]) -> dict[str, dict]:
    """还开着的平台单 [(仓位号, 开仓时刻, 整笔盈亏)] → 要记的亏损。只记这一期新增的净亏，从新亏得
    最多的单开始记，没轮到的单不记（以后平仓时照常算）。以前记过的单都留着，b 往后传。
    The losses to book for the open platform positions: this period's net new loss, charged to the
    biggest losers first. Previously booked positions stay so b carries forward."""
    moves = {str(pid): value - carry.get(str(pid), 0.0) for pid, _o, value in valued if math.isfinite(value)}
    left = min(0.0, sum(moves.values()))
    pos = {}
    opened = {str(pid): o for pid, o, _v in valued}
    for pid in sorted(moves, key=lambda p: (moves[p], p)):
        booked = carry.get(pid, 0.0)
        c = max(left, min(0.0, moves[pid]))
        if c > -_EPS:
            c = 0.0
        if not c and not booked:
            continue
        left -= c
        pos[pid] = {"c": round(c, 2), "b": round(booked + c, 2), "o": opened[pid].isoformat(),
                    "n": 0 if booked < 0 else 1}
    return pos


def _store(captured: dict[tuple, tuple], todo: dict[tuple, list[str]]) -> int:
    """captured：(用户, 账号) → (拍照时刻, 持仓浮动盈亏, 账户级浮亏)。估值后写进各期基线，返回写了几行。"""
    from app.core.database import SessionLocal
    db = SessionLocal()
    n = 0
    try:
        carries: dict[str, dict] = {}
        for (uid, lg), (at, floating, acct_floating) in captured.items():
            for key in todo[(uid, lg)]:
                end = period_bounds(key)[1]
                if key not in carries:
                    carries[key] = load_carry(db, key, {u for u, _l in captured})
                carry = carries[key].get((uid, lg), {})
                pos = {}
                if floating or acct_floating is not None:
                    orders, legs = _orders_and_legs(db, uid, lg, end)
                    pos = _charges([(pid, _aware(o.created_at or end), value) for pid, o, value in
                                    value_open_positions(orders, legs, lg, floating, acct_floating, end, at)],
                                   carry)
                n += db.query(PeriodBaseline).filter(
                    PeriodBaseline.user_id == uid, PeriodBaseline.mt5_login == lg,
                    PeriodBaseline.period_key == key, PeriodBaseline.open_losses.is_(None),
                ).update({PeriodBaseline.open_losses: json.dumps(
                    {"at": at.isoformat(), "pos": pos}, allow_nan=False)}, synchronize_session=False)
        db.commit()
        return n
    finally:
        db.close()


async def capture_open_losses(now: datetime | None = None) -> int:
    """周 / 月刚到期：给还没拍的上榜账户记下没平的亏损单，返回写了几行。榜单循环每轮在重算之前调用；
    读不到的下一轮（5 分钟后）再试，窗口过了还没读到就不计。一个账户出错不影响别人。
    Just after a week / month ends, store each ranked account's open losers. Called by the board loop
    before each recompute; unread accounts retry next tick until the window closes."""
    from starlette.concurrency import run_in_threadpool
    fixed = now
    now = now or datetime.now(timezone.utc)
    voided = await run_in_threadpool(_void_missing, now)
    if voided:
        log.info("board end capture: %d unlinked account(s) not ranked", voided)
    todo, read = await run_in_threadpool(_todo, now)
    if not todo:
        return 0
    captured: dict[tuple, tuple] = {}
    missed = 0
    for acct in todo:
        if acct not in read:
            captured[acct] = (now, {}, None)
            continue
        try:
            pnl, extra = await read_open_pnl(*acct, *read[acct])
        except Exception:  # noqa: BLE001 — 只跳过这一个 / skip this account only
            log.warning("board end capture failed for login %s", acct[1], exc_info=True)
            pnl = None
        if pnl is None:
            missed += 1
            continue
        captured[acct] = (fixed or datetime.now(timezone.utc), pnl, extra.get("acctFloating"))
    if missed:
        log.warning("board end capture: %d account(s) unreadable, will retry", missed)
    return await run_in_threadpool(_store, captured, todo) if captured else 0
