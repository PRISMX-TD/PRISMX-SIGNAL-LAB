"""交易报告 + 交易人格：读、算、存（方案第 2、3、6、10 节）。

- 人格看最近 90 天，第一次解锁时算一次存进 persona_states，之后每月 1 号（UTC）存档时重算；
  落在缓冲带里的主轴沿用上次的字母。
- 月报按 UTC 自然月：当月实时算（不写点评），月初把上个月存档进 persona_reports（可选 AI 点评）。
- 只算实盘；没下过实盘单的人只拿到「开通实盘」的钩子，下过但不够数的拿到解锁进度。

Trading report + persona: read, compute, store. The persona covers the last 90 days, is computed at
first unlock and recomputed at each month-end archive (axes in their buffer keep the old letter).
Reports are UTC calendar months: the current one is live (no comment), past ones are archived.
"""
from __future__ import annotations

import json
import logging
from datetime import datetime, timedelta, timezone

from app.models import PersonaReport, PersonaState
from app.services.persona import engine, regime
from app.services.persona.positions import (
    has_real_orders, load_positions, open_losing_positions, utcnow,
)

logger = logging.getLogger("prismx.persona")

TAGGED_TRADES_LIMIT = 60     # 报告里列出的带标签的单最多几笔 / tagged trades listed per report
ALL_TRADES_LIMIT = 300       # 「全部交易」列表最多几笔 / trades in the "all trades" list
REPORT_VERSION = 1          # report_json 的格式版本 / report_json format version


# ---------------------------------------------------------------- 月份 / months
def period_of(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m")


def month_bounds(period: str) -> tuple[datetime, datetime]:
    """'2026-11' → [2026-11-01 00:00Z, 2026-12-01 00:00Z)。"""
    y, m = (int(x) for x in period.split("-"))
    start = datetime(y, m, 1, tzinfo=timezone.utc)
    end = datetime(y + (m == 12), m % 12 + 1, 1, tzinfo=timezone.utc)
    return start, end


def previous_period(period: str) -> str:
    start, _ = month_bounds(period)
    return period_of(start - timedelta(days=1))


def valid_period(period: str) -> bool:
    try:
        y, m = period.split("-")
        return len(y) == 4 and len(m) == 2 and 2020 <= int(y) <= 2100 and 1 <= int(m) <= 12
    except (ValueError, AttributeError):
        return False


# ---------------------------------------------------------------- 人格状态 / persona state
def _window(now: datetime) -> tuple[datetime, datetime]:
    return now - timedelta(days=engine.WINDOW_DAYS), now


def _state_dict(row: PersonaState) -> dict:
    try:
        axes = json.loads(row.axes_json or "{}")
    except ValueError:
        axes = {}
    return {
        "code": row.code,
        "family": engine.FAMILIES.get((row.code or "")[:2]),
        "positions": row.positions or 0,
        "provisional": bool(row.provisional),
        "axes": axes,
        "computedAt": row.computed_at.replace(tzinfo=timezone.utc).isoformat() if row.computed_at else None,
    }


def _save_state(db, user_id: str, persona: dict, now: datetime) -> PersonaState:
    row = db.query(PersonaState).filter(PersonaState.user_id == user_id).first()
    if row is None:
        row = PersonaState(user_id=user_id)
        db.add(row)
    row.code = persona["code"]
    row.axes_json = json.dumps(persona["axes"], ensure_ascii=False)
    row.positions = persona["positions"]
    row.provisional = persona["provisional"]
    row.computed_at = now.replace(tzinfo=None)
    return row


def status(db, user_id: str, now: datetime | None = None, preview: bool = False) -> dict:
    """人格页的头部状态：demo（没下过实盘）/ locked（进度）/ unlocked（人格）。第一次够条件时就地算一次存下。
    preview：「模拟盘预览人格」开着时，没解锁的人额外带一个用模拟盘的单算出来的人格（或模拟盘上的进度）。
    Header state: demo / locked (with progress) / unlocked (with persona). Computed and stored on first unlock.
    With preview, users who aren't unlocked also get a persona computed from their demo trades."""
    now = now or utcnow()
    row = db.query(PersonaState).filter(PersonaState.user_id == user_id).first()
    if row is not None:
        return {"status": "unlocked", "persona": _state_dict(row)}

    def with_preview(st: dict) -> dict:
        if preview:
            from app.services.persona import extras
            st["preview"] = extras.demo_preview(db, user_id, now)
        return st
    if not has_real_orders(db, user_id):
        return with_preview({"status": "demo"})
    since, until = _window(now)
    positions = load_positions(db, user_id, since, until)
    progress = engine.unlock_status(positions)
    if not progress["unlocked"]:
        return with_preview({"status": "locked", "progress": progress})
    persona = engine.compute_persona(positions)
    row = _save_state(db, user_id, persona, now)
    db.commit()
    return {"status": "unlocked", "persona": _state_dict(row)}


# ---------------------------------------------------------------- 月报 / monthly report
def _trade_ref(p) -> dict:
    """一笔单的定位信息：报告里点它能跳到图表上那一段（品种、开平时间和价格）。
    Enough of a trade to open the chart on it: symbol, open / close time and price."""
    return {
        "symbol": p.symbol, "side": p.side, "volume": p.volume,
        "openAt": p.open_at.isoformat(), "closeAt": p.close_at.isoformat(),
        "openPrice": p.open_price, "closePrice": p.close_price,
        "profit": round(p.profit, 2), "unrealized": p.unrealized,
    }


def _tagged_trades(positions, tags, only_tagged: bool = True, limit: int = TAGGED_TRADES_LIMIT) -> list[dict]:
    """按平仓时间倒序列单。only_tagged=False 时列全部（每笔都能在图表上回放）。
    Trades newest first; with only_tagged=False every trade is listed (so any of them can be replayed)."""
    rows = []
    for p in sorted(positions, key=lambda q: q.close_at, reverse=True):
        t = tags.get((p.login, p.ticket)) or []
        if only_tagged and not t:
            continue
        rows.append({**_trade_ref(p), "tags": t})
        if len(rows) >= limit:
            break
    return rows


def _regimes(db, positions) -> dict | None:
    """每笔单开仓时是趋势还是盘整；算失败就不出这一栏，报告其余部分照常。
    Trend / range per position; on failure the breakdown is left out and the rest still builds."""
    try:
        with db.begin_nested():  # 查询失败只回滚这一段，不拖垮整个事务 / a failed query rolls back only this
            return regime.position_regimes(db, positions)
    except Exception:  # noqa: BLE001
        logger.exception("persona regime failed")
        return None


def build_report(db, user_id: str, period: str, now: datetime, persona: dict | None,
                 extra_positions=None, window_positions=None) -> dict:
    """一个月的报告（不含点评）。extra_positions：存档时补进来的浮亏持仓。
    One month's report (no comment). extra_positions: floating losers added at archive time."""
    start, end = month_bounds(period)
    until = min(end, now)
    month = load_positions(db, user_id, start, until) if until > start else []
    month = month + list(extra_positions or [])
    if window_positions is None:
        since, wuntil = _window(until)
        window_positions = load_positions(db, user_id, since, wuntil)
    tags = engine.trade_tags(month, reference=window_positions or month)
    prev = (db.query(PersonaReport)
              .filter(PersonaReport.user_id == user_id, PersonaReport.period == previous_period(period))
              .first())
    change = None
    if prev is not None and persona and prev.code != persona.get("code"):
        change = {"from": prev.code, "to": persona.get("code")}
    closed = [p for p in month if not p.unrealized]
    best = max(closed, key=lambda p: p.profit) if closed else None
    worst = min(closed, key=lambda p: p.profit) if closed else None
    return {
        "version": REPORT_VERSION,
        "period": period,
        "live": now < end,
        "asOf": until.isoformat(),
        "persona": persona,
        "summary": engine.summary(month),
        "calendar": engine.calendar(month),
        "breakdowns": engine.breakdowns(month, _regimes(db, month)),
        "tags": engine.tag_summary(month, tags),
        "taggedTrades": _tagged_trades(month, tags),
        # 本月全部单（含没标签的），报告里每笔都能点开回放。2026-12-09 之前存档的报告没有这一项。
        # Every trade this month so each can be replayed; reports archived before 2026-12-09 lack it.
        "allTrades": _tagged_trades(month, tags, only_tagged=False, limit=ALL_TRADES_LIMIT),
        "badges": engine.badges(month, window_positions),
        "openLosers": sum(1 for p in month if p.unrealized),
        # 最大单笔盈利 / 亏损是哪一笔（summary 里只有金额）。2026-11-27 之前存档的报告没有这两项。
        # Which trades the best / worst figures are; reports archived before 2026-11-27 lack them.
        "bestTrade": _trade_ref(best) if best is not None and best.profit > 0 else None,
        "worstTrade": _trade_ref(worst) if worst is not None and worst.profit < 0 else None,
        "change": change,
        "previousCode": prev.code if prev is not None else None,
    }


def report_out(row: PersonaReport) -> dict:
    try:
        rep = json.loads(row.report_json or "{}")
    except ValueError:
        rep = {}
    comment = None
    if row.ai_comment_json:
        try:
            comment = json.loads(row.ai_comment_json)
        except ValueError:
            comment = None
    rep["comment"] = comment
    rep["archivedAt"] = row.archived_at.replace(tzinfo=timezone.utc).isoformat() if row.archived_at else None
    return rep


def months(db, user_id: str, now: datetime | None = None) -> list[str]:
    """能看的月份：当月 + 已存档的月份，新的在前。/ Current month plus archived ones, newest first."""
    now = now or utcnow()
    archived = [p for (p,) in db.query(PersonaReport.period)
                                  .filter(PersonaReport.user_id == user_id).all()]
    out = {period_of(now), *archived}
    return sorted(out, reverse=True)


# 跨月对比：上个月的几项指标 + 最近几个月的综合评分。读的时候现拼，不写进存档，所以旧存档也有。
# Month-over-month: last month's figures plus the score of recent months. Attached on read rather
# than stored, so reports archived earlier get it too.
TREND_MONTHS = 6
_COMPARE_KEYS = ("trades", "profit", "winRate", "payoff", "score", "maxDrawdown", "medianHoldMin")


def _attach_history(db, user_id: str, period: str, rep: dict) -> None:
    rows = (db.query(PersonaReport.period, PersonaReport.report_json)
              .filter(PersonaReport.user_id == user_id, PersonaReport.period < period)
              .order_by(PersonaReport.period.desc()).limit(TREND_MONTHS - 1).all())
    past: dict = {}
    for per, raw in rows:
        try:
            past[per] = (json.loads(raw or "{}") or {}).get("summary") or {}
        except ValueError:
            past[per] = {}
    prev = past.get(previous_period(period))
    rep["previous"] = ({"period": previous_period(period), **{k: prev.get(k) for k in _COMPARE_KEYS}}
                       if prev and prev.get("trades") else None)
    trend = [{"period": per, "score": sm.get("score")} for per, sm in sorted(past.items())
             if sm.get("score") is not None]
    own = (rep.get("summary") or {}).get("score")
    if own is not None:
        trend.append({"period": period, "score": own})
    rep["trend"] = trend


def _outlook(state: PersonaState | None, positions) -> dict | None:
    """「如果今天结算」的人格：和月底存档同一个口径（最近 90 天 + 此刻的浮亏单，缓冲带沿用现在的字母）。
    还没有人格、或眼下不够解锁条件（存档时会沿用旧人格）就不给。
    The persona "if the month closed today", computed exactly like the month-end archive (last 90 days
    plus current floating losers, buffered axes keep their letter). None without a persona, or while the
    window is below the unlock bar (the archive would keep the old persona then)."""
    if state is None or not engine.unlock_status(positions)["unlocked"]:
        return None
    nxt = engine.compute_persona(positions, previous_code=state.code)
    return {
        "code": nxt["code"],
        "family": nxt["family"],
        "from": state.code,
        "changed": nxt["code"] != state.code,
        "axes": {k: {"letter": v["letter"], "value": v["value"]} for k, v in nxt["axes"].items()},
    }


def report_for(db, user_id: str, period: str, now: datetime | None = None, open_rows=None,
               goals: bool = False) -> dict | None:
    """某个月的报告：存档过的读存档；当月实时算；更早又没存档的返回 None。
    open_rows：此刻的持仓快照（connection_manager 的行）。给了的话，当月报告会带上「还没计入的浮亏」
    和「如果今天结算」的人格走向；已存档的月份用不到。
    Archived months come from the archive, the current month is computed live, other months are None.
    open_rows is the live positions snapshot: with it the live month also carries the floating loss not
    yet counted and the persona outlook; archived months ignore it.
    当月报告另带本周 / 上周小结和纪律连续记录；goals（「本月目标」开关）开着时再带目标的达标情况。
    The live month also carries this / last week's digest and the discipline streaks, plus the goals'
    standing when goals (the monthly-goals switch) is on."""
    now = now or utcnow()
    row = (db.query(PersonaReport)
             .filter(PersonaReport.user_id == user_id, PersonaReport.period == period).first())
    if row is not None:
        rep = report_out(row)
        _attach_history(db, user_id, period, rep)
        return rep
    if period != period_of(now):
        return None
    st = db.query(PersonaState).filter(PersonaState.user_id == user_id).first()
    persona = _state_dict(st) if st else None
    since, until = _window(now)
    window = load_positions(db, user_id, since, until)
    rep = build_report(db, user_id, period, now, persona, window_positions=window)
    rep["comment"] = None
    rep["archivedAt"] = None
    losers = open_losing_positions(db, user_id, open_rows, now) if open_rows else []
    rep["floating"] = ({"count": len(losers), "loss": round(sum(p.profit for p in losers), 2)}
                       if losers else None)
    rep["outlook"] = _outlook(st, window + losers)
    from app.services.persona import extras
    rep["weeks"] = extras.weeks(window, now)
    # 已经结束的那一周如果写过 AI 点评，挂上去 / attach a stored AI comment to the finished week
    from app.services.persona import week_ai
    try:
        notes = week_ai.comments_for(db, user_id, [w["start"] for w in rep["weeks"] if not w.get("current")])
    except Exception:  # noqa: BLE001
        logger.exception("week comments read failed")
        notes = {}
    for w in rep["weeks"]:
        w["comment"] = notes.get(w["start"])
    rep["streaks"] = extras.streaks(window, now)
    if goals:
        axes = (rep["outlook"] or {}).get("axes") or (persona or {}).get("axes")
        rep["goal"] = extras.goal_block(db, user_id, rep, axes)
    _attach_history(db, user_id, period, rep)
    return rep


# ---------------------------------------------------------------- 月底存档 / month-end archive
def archive_user(db, user_id: str, period: str, now: datetime, open_rows=None,
                 ai_enabled: bool = False, goals: bool = False) -> PersonaReport | None:
    """把 period 那个月存档，并用最近 90 天重算人格。没解锁的人也存月报，人格那栏为空（2026-12-15 起）；
    那个月一笔都没有、又没有人格的不存。已存过的直接返回。
    Archive `period` and recompute the persona over the last 90 days. Users below the unlock bar get the
    report archived without a persona; a month with no trades and no persona is skipped."""
    existing = (db.query(PersonaReport)
                  .filter(PersonaReport.user_id == user_id, PersonaReport.period == period).first())
    if existing is not None:
        return existing
    _, end = month_bounds(period)
    cut = min(end, now)
    losers = open_losing_positions(db, user_id, open_rows or [], cut) if open_rows else []
    since, until = _window(cut)
    window = load_positions(db, user_id, since, until) + losers
    state = db.query(PersonaState).filter(PersonaState.user_id == user_id).first()
    progress = engine.unlock_status(window)
    if progress["unlocked"]:
        persona = engine.compute_persona(window, previous_code=state.code if state else None)
        state = _save_state(db, user_id, persona, now)
        db.flush()
    persona_d = _state_dict(state) if state is not None else None
    rep = build_report(db, user_id, period, cut, persona_d, extra_positions=losers, window_positions=window)
    if persona_d is None and not rep["summary"]["trades"]:
        return None
    rep["live"] = False
    if goals and persona_d is not None:
        # 「本月目标」开着：把这个月的达标情况一起存进去（用户设的目标一直沿用，所以存的是结果）
        # Monthly goals on: freeze this month's standing into the archive.
        from app.services.persona import extras
        rep["goal"] = extras.goal_block(db, user_id, rep, persona_d.get("axes"))
    row = PersonaReport(user_id=user_id, period=period, code=persona_d["code"] if persona_d else None,
                        report_json=json.dumps(rep, ensure_ascii=False), ai_status="off",
                        archived_at=now.replace(tzinfo=None))
    if ai_enabled and rep["summary"]["trades"]:
        from app.services.persona import ai_comment
        comment, model = ai_comment.generate(rep)
        row.ai_model = model
        row.ai_status = "ok" if comment else "failed"
        row.ai_comment_json = json.dumps(comment, ensure_ascii=False) if comment else None
    db.add(row)
    db.commit()
    return row


def candidate_users(db, period: str) -> list[str]:
    """要存档的人：那个月或之前 90 天里有实盘成交的，加上已经有人格的。
    Users to archive: real-account activity in the window, plus everyone with a persona."""
    from app.models import Order
    from app.services.gamification.stats import REAL
    start, end = month_bounds(period)
    since = (end - timedelta(days=engine.WINDOW_DAYS + 60)).replace(tzinfo=None)
    ids = {u for (u,) in db.query(Order.user_id).filter(
        Order.trade_mode == REAL, Order.created_at >= since, Order.created_at < end.replace(tzinfo=None),
    ).distinct().all()}
    ids |= {u for (u,) in db.query(PersonaState.user_id).all()}
    return sorted(i for i in ids if i)
