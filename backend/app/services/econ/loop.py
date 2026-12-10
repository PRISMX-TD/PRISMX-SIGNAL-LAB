"""财经日历后台循环（只在领导 worker 上跑，见 services/background.py）。每 30 秒一轮：

1. 总开关关着或没配 NARWHAL_API_KEY：只记状态，不发任何请求。
2. 每小时同步一次日程：关注的国家，3 天前到 7 天后（兜住晚到的公布值）（约 2–3 次调用）。
3. 到点补查公布值：公布时刻后 1、2、3、5、10、15、30、60 分钟各查一次（2026-12-04 加密；
   60 分钟后还没有的，靠每小时整页同步继续补，往回看 3 天）（按日期取，一次调用覆盖当天所有国家）。
   Narwhal 的 webhook 还没接（推送延迟未测），先用补查；每月调用量估算见临时计划第 5 节。
4. 写预案：未来 24 小时内的中高重要度组（DeepSeek 高峰时段只写 6 小时内的），每轮最多 3 组，
   受每日调用上限约束。
5. 公布值到了：给预案记上命中的情景（不调模型）。
7. 兜底（2026-12-04，12-05 加 FXStreet 与学习对应表）：已过公布时间仍缺公布值的项，去 TradingView / FXStreet
   公开日历补（见 econ/tradingview.py、fxstreet.py、matcher.py）。
   公布后 15 分钟内每 15 秒、2 小时内每分钟、3 天内每 15 分钟查一次；免费、不花 Narwhal 额度。
8. 提速：公布前 1 分钟到公布后 15 分钟内还有缺值的中高重要度数据时，循环 10 秒一轮（平时 30 秒）。
6. 红色数据公布前 30 分钟推送提醒（2026-11-23，rev 54；还要求「对用户开放」和「提醒」两个开关）。

Calendar loop (leader worker only), every 30s: hourly schedule sync, post-release re-checks at
+1/+2/+3/+5/+10/+15/+30/+60 min, previews for the next 24h (6h during DeepSeek peak hours, at most 3 per pass,
under the daily cap), and outcome stamping when actuals land. With the switch off or no key it
sends nothing.
"""
import asyncio
import json
import logging
import time
import uuid
from datetime import datetime, timedelta
from urllib.parse import urlencode

from sqlalchemy import update
from starlette.concurrency import run_in_threadpool

from app.core.database import SessionLocal
from app.models import EconPreview, EconRelease
from app.services import push_dispatch, shared_state
from app.services.econ import deepseek, fxstreet, matcher, mt5cal, narwhal, previews, rules, store, tradingview

logger = logging.getLogger("prismx.econ")

LOOP_INTERVAL_SECONDS = 30
FULL_SYNC_SECONDS = 3600
CHECK_OFFSETS = [timedelta(minutes=m) for m in (1, 2, 3, 5, 10, 15, 30, 60)]
PREVIEWS_PER_PASS = 3
RETENTION_DAYS = 120
SYNC_LOOKBACK_DAYS = 3  # 兜住 Narwhal 晚采集的公布值（2026-12-03 ISM 一直 pending_capture）

_last_full_sync = 0.0


def full_sync(db, cfg: dict, now: datetime) -> dict:
    """同步 3 天前到 7 天后的日程并入库提交。/ Sync -3 days … +7 days and commit."""
    start, end = now.date() - timedelta(days=SYNC_LOOKBACK_DAYS), now.date() + timedelta(days=7)
    res = narwhal.fetch_calendar(cfg["countries"], start, end)
    stats = store.upsert_releases(db, res.releases, now)
    db.commit()
    stats["outcomes"] = previews.apply_outcomes(db, stats["actualGroups"], now)
    cutoff = now - timedelta(days=RETENTION_DAYS)
    db.query(EconRelease).filter(EconRelease.at.isnot(None), EconRelease.at < cutoff).delete(synchronize_session=False)
    db.commit()
    store.update_status(lastSyncAt=now.isoformat() + "Z", lastSyncCalls=res.calls, lastSyncSeen=stats["seen"],
                        balance=res.balance, lastError=None, lastErrorAt=None)
    return stats


def sync_range(start, end) -> dict:
    """管理员在小日历上选了某一周、手动同步那一周（阻塞，放线程池）。约 2–3 次调用。
    Sync an arbitrary week the admin picked on the mini calendar (blocking). About 2–3 calls."""
    db = SessionLocal()
    try:
        cfg = store.get_settings(db)
        now = store.utcnow()
        try:
            res = narwhal.fetch_calendar(cfg["countries"], start, end)
        except narwhal.NarwhalError as exc:
            store.update_status(lastError=str(exc)[:300], lastErrorAt=now.isoformat() + "Z")
            return {"error": str(exc)}
        stats = store.upsert_releases(db, res.releases, now)
        db.commit()
        stats["outcomes"] = previews.apply_outcomes(db, stats["actualGroups"], now)
        db.commit()
        fields = {"lastSyncAt": now.isoformat() + "Z", "lastSyncCalls": res.calls, "lastSyncSeen": stats["seen"],
                  "lastError": None, "lastErrorAt": None}
        if res.balance is not None:
            fields["balance"] = res.balance
        store.update_status(**fields)
        return {"sync": stats}
    finally:
        db.close()


def due_checks(db, cfg: dict, now: datetime) -> list[EconRelease]:
    """到了补查时刻、还没有公布值、带数值的发布。/ Releases due for a re-check that still lack an actual."""
    rows = (db.query(EconRelease)
            .filter(EconRelease.at.isnot(None), EconRelease.at <= now - CHECK_OFFSETS[0],
                    EconRelease.at >= now - CHECK_OFFSETS[-1] - timedelta(minutes=30),
                    EconRelease.has_actual.is_(False), EconRelease.status != "cancelled",
                    EconRelease.check_stage < len(CHECK_OFFSETS), EconRelease.values_json != "[]",
                    EconRelease.country.in_(cfg["countries"]))
            .all())
    return [r for r in rows if r.at <= now - CHECK_OFFSETS[r.check_stage]]


def run_checks(db, cfg: dict, now: datetime) -> dict:
    due = due_checks(db, cfg, now)
    if not due:
        return {"checked": 0}
    days = sorted({r.at.date() for r in due})
    calls = 0
    balance = None
    for d in days:
        res = narwhal.fetch_calendar(cfg["countries"], d, d)
        calls += res.calls
        balance = res.balance if res.balance is not None else balance
        stats = store.upsert_releases(db, res.releases, now)
        db.commit()
        if stats.get("newActuals"):
            store.CALENDAR_VERSION.bump()
        previews.apply_outcomes(db, stats["actualGroups"], now)
    for r in due:
        db.refresh(r)
        if not r.has_actual:
            r.check_stage = (r.check_stage or 0) + 1
    db.commit()
    fields = {"lastCheckAt": now.isoformat() + "Z", "lastCheckCalls": calls}
    if balance is not None:
        fields["balance"] = balance
    store.update_status(**fields)
    return {"checked": len(due), "calls": calls}


# TradingView 兜底（2026-12-04）/ TradingView fallback
# 按「离公布多久」分三档查：15 分钟内每 15 秒（这时循环也提速到 10 秒一轮，见 HOT_*），2 小时内每分钟，
# 3 天内每 15 分钟。只看「还缺公布值的那几项」，一行里有的项有值、有的没有也会补（例：非农那份报告）。
# Three tiers by time since release: within 15 min every 15 s (the loop also speeds up to 10 s, see
# HOT_*), within 2 h every minute, within 3 days every 15 min. Works per missing figure, so a row
# with some figures filled and others not still gets the rest.
TV_HOT = timedelta(minutes=15)
TV_HOT_EVERY = 15
TV_RECENT = timedelta(hours=2)
TV_RECENT_EVERY = 60
TV_OLD_EVERY = 900
TV_LOOKBACK = timedelta(days=3)
_last_tv = {"hot": 0.0, "recent": 0.0, "old": 0.0}

# 公布前后循环提速：公布前 1 分钟到公布后 15 分钟内还有缺公布值的，10 秒一轮
# Speed the loop up around releases: from 1 min before to 15 min after, while figures are missing
HOT_LOOP_SECONDS = 10
HOT_BEFORE = timedelta(minutes=1)


def _missing_measures(row: EconRelease) -> list[dict]:
    return [v for v in store.values_of(row) if v.get("actual") in (None, "")]


def missing_actuals(db, cfg: dict, now: datetime, since: datetime) -> list[EconRelease]:
    """[since, 现在-1分钟] 里还有缺公布值的项的发布。/ Releases in the window with a figure still missing."""
    rows = (db.query(EconRelease)
            .filter(EconRelease.at.isnot(None), EconRelease.at >= since, EconRelease.at <= now - CHECK_OFFSETS[0],
                    EconRelease.status != "cancelled", EconRelease.values_json != "[]",
                    EconRelease.country.in_(cfg["countries"]))
            .all())
    return [r for r in rows if _missing_measures(r)]


def is_hot(db, cfg: dict, now: datetime) -> bool:
    """马上要公布，或刚公布 15 分钟内还缺公布值？是就让循环提速。
    A release is imminent, or one from the last 15 minutes still lacks figures: speed the loop up."""
    rows = (db.query(EconRelease)
            .filter(EconRelease.at.isnot(None), EconRelease.at >= now - TV_HOT, EconRelease.at <= now + HOT_BEFORE,
                    EconRelease.status != "cancelled", EconRelease.values_json != "[]",
                    EconRelease.importance >= rules.MEDIUM, EconRelease.country.in_(cfg["countries"]))
            .all())
    return any(r.at > now or _missing_measures(r) for r in rows)


# 兜底来源（2026-12-05）：TradingView + FXStreet，各自失败不影响另一个；匹配在 econ/matcher.py
# Fallback sources: TradingView + FXStreet, each failing independently; matching in econ/matcher.py
# 2026-12-10 加第三个：MT5 日历（行情 EA 推上来，读的是共享缓存，不发网络请求；见 econ/mt5cal.py）
# 2026-12-10 adds a third: the MT5 calendar pushed by the feed EA (reads the shared cache, no network)
SOURCES = ((tradingview.SRC, tradingview, tradingview.TradingViewError, store.TRADINGVIEW),
           (fxstreet.SRC, fxstreet, fxstreet.FXStreetError, store.FXSTREET),
           (mt5cal.SRC, mt5cal, mt5cal.MT5CalendarError, store.MT5))
_SOURCE_LABEL = {src: label for src, _, _, label in SOURCES}
# 公布 15 分钟后仍补不上、重要度 ≥ 中的，列进「兜底未补」（运行状态 + 日志）
# Medium+ figures still missing 15 minutes after release are reported as unfilled (status + log)
UNFILLED_AFTER = timedelta(minutes=15)
# 纠正 Narwhal 旧值（2026-12-10，Rex 批准）：只看公布后 24 小时内的、且至少两个兜底来源一致给出另一个数。
# 超过 24 小时不碰——来源事后会把历史改成修正值（如 TradingView 的初请续请），那不是 Narwhal 错。
# Correct stale Narwhal figures: only within 24 h of release and only when 2+ fallback sources agree on another
# number. Older rows are left alone — sources later rewrite history with revisions.
CORRECT_WINDOW = timedelta(hours=24)


def correct_stale(db, rows: list[EconRelease], events: list[dict], learned: dict, now: datetime) -> list[str]:
    """不提交。返回改了的组 / No commit. Returns the touched group keys."""
    groups = []
    for r in rows:
        if r.at is None or r.at < now - CORRECT_WINDOW:
            continue
        for v in store.values_of(r):
            ours = matcher.num(v.get("actual"))
            if ours is None or v.get("source"):
                continue
            probe = {k: x for k, x in v.items() if k not in ("actual", "source")}
            evs = mt5cal.pick_scale(events, probe, learned.get(f"{r.country}|{v.get('measure')}", []))
            got, reason, srcs = matcher.match(r.country, r.at, probe, evs, learned)
            if got is None or len(srcs) < 2 or matcher.same(float(got), ours):
                continue
            source = next(_SOURCE_LABEL[s] for s in (mt5cal.SRC, tradingview.SRC, fxstreet.SRC) if s in srcs)
            if store.correct_actual(db, r, v["measure"], got, source):
                logger.warning("econ: corrected stale Narwhal figure %s %s %s: %s -> %s (%s agree)",
                               r.country, r.at, v.get("measure"), v.get("actual"), got, "+".join(srcs))
                groups.append(r.group_key or "")
    return [g for g in groups if g]
UNFILLED_MAX = 40


def _fetch_all(lo: datetime, hi: datetime, countries: list[str], now: datetime) -> tuple[list[dict], dict]:
    events, errors = [], {}
    for src, mod, err, _ in SOURCES:
        try:
            events.extend(mod.fetch_events(lo, hi, countries))
        except err as exc:
            logger.warning("econ fallback %s: %s", src, exc)
            errors[src] = str(exc)[:300]
    store.update_status(fallbackErrors=errors or None, fallbackErrorAt=(now.isoformat() + "Z") if errors else None)
    return events, errors


def _learn(db, rows: list[EconRelease], events: list[dict], learned: dict) -> int:
    """Narwhal 已给出的公布值 → 学到对应的来源标题，存进 platform_settings。返回新学到的条数。
    Learn source titles from figures Narwhal published; stored in platform_settings."""
    live = store.live_learned(db)
    added = 0
    for r in rows:
        for v in store.values_of(r):
            if v.get("actual") in (None, "") or v.get("source"):
                continue
            key = f"{r.country}|{v.get('measure')}"
            new = [k for k in matcher.learn(r.country, r.at, v, events) if k not in learned.get(key, [])]
            if new and matcher.merge_learned(live, key, new):
                matcher.merge_learned(learned, key, new)
                added += len(new)
    if added:
        store.save_learned(db, live)
        db.commit()
        logger.info("econ fallback learned %d new source titles", added)
    return added


def run_fallback(db, cfg: dict, now: datetime, force: bool = False) -> dict:
    """已过公布时间还缺公布值的项，去 TradingView / FXStreet 补；每 15 分钟一轮完整的顺便学对应关系、
    更新「兜底未补」清单。返回补上的项数。
    Fill missing figures from TradingView / FXStreet; the 15-minute full pass also learns mappings
    and refreshes the unfilled list."""
    t = time.time()
    if force or t - _last_tv["old"] >= TV_OLD_EVERY:
        since, tiers = now - TV_LOOKBACK, ("hot", "recent", "old")
    elif t - _last_tv["recent"] >= TV_RECENT_EVERY:
        since, tiers = now - TV_RECENT, ("hot", "recent")
    elif t - _last_tv["hot"] >= TV_HOT_EVERY:
        since, tiers = now - TV_HOT, ("hot",)
    else:
        return {"filled": 0}
    full = "old" in tiers
    rows = missing_actuals(db, cfg, now, since)
    for k in tiers:
        _last_tv[k] = t
    learn_rows = []
    if full:
        learn_rows = (db.query(EconRelease)
                      .filter(EconRelease.at.isnot(None), EconRelease.at >= since, EconRelease.at <= now,
                              EconRelease.has_actual.is_(True), EconRelease.country.in_(cfg["countries"]))
                      .all())
    span = [r.at for r in rows + learn_rows]
    if not span:
        if full:
            store.update_status(fallbackUnfilled=[], fallbackCheckedAt=now.isoformat() + "Z")
        return {"filled": 0}
    countries = sorted({r.country for r in rows + learn_rows})
    events, errors = _fetch_all(min(span) - matcher.TIME_TOLERANCE, max(span) + matcher.TIME_TOLERANCE,
                                countries, now)
    if len(errors) == len(SOURCES):
        store.update_status(tvError="; ".join(errors.values())[:300], tvErrorAt=now.isoformat() + "Z")
        return {"filled": 0, "error": "; ".join(errors.values())}
    learned = store.learned_map(db)
    if learn_rows:
        try:
            _learn(db, learn_rows, events, learned)
        except Exception:  # noqa: BLE001 — 学习失败不能挡住补值 / learning must not block filling
            db.rollback()
            logger.exception("econ fallback learning failed")
    filled, groups, unfilled = 0, set(), []
    if learn_rows:
        try:
            fixed = correct_stale(db, learn_rows, events, learned, now)
            if fixed:
                filled += len(fixed)
                groups.update(fixed)
        except Exception:  # noqa: BLE001 — 纠正失败不能挡住补值 / correction must not block filling
            db.rollback()
            logger.exception("econ stale correction failed")
    for r in rows:
        for v in _missing_measures(r):
            evs = mt5cal.pick_scale(events, v, learned.get(f"{r.country}|{v.get('measure')}", []))
            actual, reason, srcs = matcher.match(r.country, r.at, v, evs, learned)
            if actual is None:
                if full and r.importance >= rules.MEDIUM and r.at <= now - UNFILLED_AFTER:
                    unfilled.append({"id": r.id, "at": r.at.isoformat() + "Z", "country": r.country,
                                     "name": r.name, "measure": v.get("measure"), "reason": reason})
                continue
            # 多个来源一致时记 MT5 > TradingView > FXStreet（MT5 最先有值）/ label preference when sources agree
            source = next((_SOURCE_LABEL[s] for s in (mt5cal.SRC, tradingview.SRC, fxstreet.SRC) if s in srcs),
                          store.FXSTREET)
            store.set_manual_actual(db, r, v["measure"], actual, now, source=source)
            filled += 1
            if r.group_key:
                groups.add(r.group_key)
    if filled:
        db.commit()
        previews.apply_outcomes(db, sorted(groups), now)
        db.commit()
        store.CALENDAR_VERSION.bump()
        logger.info("econ fallback filled %d figures in %d groups", filled, len(groups))
    status = {"tvLastAt": now.isoformat() + "Z", "tvLastMissing": len(rows), "tvLastFilled": filled,
              "tvError": None, "tvErrorAt": None}
    if full:
        unfilled.sort(key=lambda u: u["at"], reverse=True)
        status.update(fallbackUnfilled=unfilled[:UNFILLED_MAX], fallbackCheckedAt=now.isoformat() + "Z")
        if unfilled:
            logger.warning("econ fallback: %d medium+ figures still unfilled: %s", len(unfilled),
                           ", ".join(f"{u['country']} {u['measure']} ({u['reason']})" for u in unfilled[:10]))
    store.update_status(**status)
    return {"filled": filled, "missing": len(rows), "unfilled": len(unfilled)}


run_tradingview = run_fallback   # 旧名字 / old name


# EA 推来新公布值时当场补（2026-12-10）。范围：这批事件时刻 ±10 分钟内、已到公布时间（留 2 分钟时钟差）、
# 还缺公布值的项。只用这批 MT5 事件 + 学到的对应表；对不上就不填，留给后台循环的完整兜底。
# Fill on the spot when the EA pushes new actuals: rows within ±10 min of the pushed events, already due
# (2-minute clock grace), still missing a figure. Only these MT5 events plus the learned map are used.
FILL_NOW_GRACE = timedelta(minutes=2)


def fill_now(db, raw_items: list[dict], now: datetime) -> dict:
    cfg = store.get_settings(db)
    if not cfg["enabled"]:
        return {"filled": 0, "skipped": "disabled"}
    events = [e for e in mt5cal.events_from(raw_items, cfg["countries"]) if e["actual"] is not None]
    times = [e["at"] for e in events if e["at"] is not None]
    if not times:
        return {"filled": 0}
    lo = min(times) - matcher.TIME_TOLERANCE
    hi = min(max(times) + matcher.TIME_TOLERANCE, now + FILL_NOW_GRACE)
    rows = (db.query(EconRelease)
            .filter(EconRelease.at.isnot(None), EconRelease.at >= lo, EconRelease.at <= hi,
                    EconRelease.status != "cancelled", EconRelease.values_json != "[]",
                    EconRelease.country.in_(cfg["countries"]))
            .all())
    learned = store.learned_map(db)
    filled, groups, missed = 0, set(), []
    for r in rows:
        for v in _missing_measures(r):
            evs = mt5cal.pick_scale(events, v, learned.get(f"{r.country}|{v.get('measure')}", []))
            actual, reason, _ = matcher.match(r.country, r.at, v, evs, learned)
            if actual is None:
                if reason not in ("no_event", "no_candidate"):
                    missed.append(f"{r.country} {v.get('measure')} ({reason})")
                continue
            store.set_manual_actual(db, r, v["measure"], actual, now, source=store.MT5)
            filled += 1
            if r.group_key:
                groups.add(r.group_key)
    if filled:
        db.commit()
        previews.apply_outcomes(db, sorted(groups), now)
        db.commit()
        store.CALENDAR_VERSION.bump()
        logger.info("econ mt5 push filled %d figures in %d groups", filled, len(groups))
    if missed:
        logger.info("econ mt5 push left unfilled: %s", ", ".join(missed[:10]))
    store.update_status(mt5LastFillAt=now.isoformat() + "Z", mt5LastFilled=filled)
    return {"filled": filled, "groups": len(groups)}


# 红色数据提醒：公布前 30 分钟以内、还没推过的就推（2026-11-23，rev 54）。同一时刻的几条合成一条。
# Red-release alerts: within 30 minutes of release and not yet sent; one push per moment.
ALERT_LEAD = timedelta(minutes=30)
ALERT_MIN_LEFT = timedelta(minutes=2)
ALERT_MAX_NAMES = 3


def _alert_name(row: EconRelease, previews_by_group: dict[str, EconPreview]) -> str:
    """推送里一项的名字：有预案就用预案的中文标题（后端没有指标中文名表），否则 Narwhal 的英文名。
    One item's name: the preview's Chinese title when there is one (the backend has no Chinese name
    table), else Narwhal's English name."""
    p = previews_by_group.get(row.group_key or "")
    if p is not None and p.status == "ok" and p.content_json:
        try:
            title = json.loads(p.content_json).get("title_zh")
        except (ValueError, TypeError, AttributeError):
            title = None
        if isinstance(title, str) and title.strip():
            return title.strip()
    return row.name


def run_alerts(db, cfg: dict, now: datetime) -> dict:
    """红色数据公布前的推送：先在库里记上 alert_sent_at 并提交，再发——发送失败也不会重推。
    Pre-release push for red releases: alert_sent_at is committed before sending, so a failed send
    never repeats."""
    if not (cfg["alerts"] and cfg["public"]):
        return {"sent": 0}
    rows = (db.query(EconRelease)
            .filter(EconRelease.at.isnot(None), EconRelease.at > now + ALERT_MIN_LEFT,
                    EconRelease.at <= now + ALERT_LEAD, EconRelease.importance >= rules.HIGH,
                    EconRelease.status == "scheduled", EconRelease.alert_sent_at.is_(None),
                    EconRelease.country.in_(cfg["countries"]))
            .order_by(EconRelease.at, EconRelease.country).all())
    if not rows:
        return {"sent": 0}
    keys = {r.group_key for r in rows if r.group_key}
    previews_by_group = {p.group_key: p for p in db.query(EconPreview).filter(EconPreview.group_key.in_(keys)).all()}         if keys else {}
    # 原子认领：条件 UPDATE 只在 alert_sent_at 仍为空时生效，看 rowcount 判断是不是本次认领的。
    # 领导循环和管理员「立即同步」(run_once(True)) 可能同时跑到这里，先查后赋值会两边都推一次。
    # 逐行条件更新而不是 RETURNING，SQLite 测试库也能用。
    # Atomic claim: a conditional UPDATE only fires while alert_sent_at is still NULL; rowcount tells
    # whether this pass claimed the row. The leader loop and the admin "sync now" (run_once(True)) can
    # both reach here, and select-then-assign pushed twice. Per-row updates (not RETURNING) keep SQLite working.
    claimed: list[EconRelease] = []
    for r in rows:
        res = db.execute(update(EconRelease)
                         .where(EconRelease.id == r.id, EconRelease.alert_sent_at.is_(None))
                         .values(alert_sent_at=now)
                         .execution_options(synchronize_session=False))
        if res.rowcount == 1:
            claimed.append(r)
    db.commit()
    for r in rows:
        db.refresh(r)
    if not claimed:
        return {"sent": 0}
    moments: dict[datetime, list[EconRelease]] = {}
    for r in claimed:
        moments.setdefault(r.at, []).append(r)
    messages = []
    for at, members in moments.items():
        items: list[str] = []
        for r in members:
            label = f"{r.currency or r.country} {_alert_name(r, previews_by_group)}"
            if label not in items:
                items.append(label)
        minutes = max(1, round((at - now).total_seconds() / 60))
        body = "、".join(items[:ALERT_MAX_NAMES])
        if len(items) > ALERT_MAX_NAMES:
            body += f" 等 {len(items)} 项"
        first = members[0]
        url = "/calendar?" + urlencode({"day": at.date().isoformat(), "focus": first.group_key or ""})
        messages.append((f"高影响数据 {minutes} 分钟后公布", body, url, f"prismx-econ-{at:%Y%m%d%H%M}"))
    sent = 0
    for title, body, url, tag in messages:
        sent += push_dispatch.dispatch_broadcast_push(push_dispatch.EVENT_ECON_ALERT, title, body, url, tag)
    store.update_status(lastAlertAt=now.isoformat() + "Z", lastAlertMoments=len(messages), lastAlertSubs=sent)
    return {"moments": len(messages), "sent": sent}


WEEK_JOB_STALE = timedelta(minutes=30)
# 整周任务的分布式锁（shared_state.try_lock，SET NX EX）：多 worker 下原子互斥；进程崩了 TTL 一到自动释放，
# 不会像只看状态里的 running 那样卡 30 分钟。任务每写完一组续一次期，finally 里释放。
# Week-job distributed lock (shared_state.try_lock, SET NX EX): atomic across workers, and a crashed
# job frees it once the TTL lapses instead of the 30-minute stale status flag. Renewed after every
# group, released in finally.
WEEK_JOB_LOCK = "econ:week_job"
WEEK_JOB_LOCK_TTL = 180


def acquire_week_job_lock() -> str | None:
    """抢整周任务锁，成功返回持有者令牌。/ Take the week-job lock; returns the owner token."""
    owner = uuid.uuid4().hex
    return owner if shared_state.try_lock(WEEK_JOB_LOCK, WEEK_JOB_LOCK_TTL, owner=owner) else None


def _week_lock_held() -> bool:
    return shared_state.kv_get("lock:" + WEEK_JOB_LOCK) is not None


def week_job_running(now: datetime | None = None) -> bool:
    """管理员手动生成的整周任务还在跑吗。新任务以锁为准（带 lock 标记）；没有标记的旧状态沿用 30 分钟判死。
    Is an admin week job running? Jobs started with the lock are judged by the lock (TTL frees a crash);
    status entries without the marker fall back to the old 30-minute staleness rule."""
    try:
        if _week_lock_held():
            return True
    except Exception:  # noqa: BLE001 —— 锁读不到就看状态 / lock unreadable, fall back to status
        logger.warning("econ week-job lock read failed", exc_info=True)
    job = store.get_status().get("weekJob") or {}
    if not job.get("running") or job.get("lock"):
        return False
    started = store._parse_at(job.get("startedAt"))
    return started is not None and (now or store.utcnow()) - started < WEEK_JOB_STALE


def run_week_job(lo: datetime, hi: datetime, owner: str | None = None) -> dict:
    """管理员点「生成这一周预案」：把 [lo, hi) 里该写的组逐个写完（阻塞，放线程池）。
    进度写进状态 weekJob，前端轮询。仍受每日调用上限约束。owner 为接口里已抢到的锁令牌；不给就自己抢。
    Admin "generate this week": write every due group in [lo, hi) one by one (blocking). Progress goes
    to status.weekJob for the page to poll. Still bound by the daily cap. owner is the lock token the
    endpoint already took; without it the job takes the lock itself."""
    now = store.utcnow()
    job = {"running": True, "lock": True, "startedAt": now.isoformat() + "Z", "from": lo.isoformat() + "Z",
           "to": hi.isoformat() + "Z", "total": 0, "done": 0, "failed": 0, "capHit": False}
    if owner is None:
        owner = acquire_week_job_lock()
        if owner is None:
            return {**job, "running": False, "error": "already running"}
    db = SessionLocal()
    store.update_status(weekJob=job)
    try:
        cfg = store.get_settings(db)
        groups = previews.due_groups(db, cfg, now, lo=lo, hi=hi, retry_failed=True)
        job["total"] = len(groups)
        store.update_status(weekJob=dict(job))
        for key, rows in groups:
            shared_state.try_lock(WEEK_JOB_LOCK, WEEK_JOB_LOCK_TTL, owner=owner)   # 续期 / renew
            p = store.generate_reserved(previews.generate, cfg["dailyLlmCap"], db, key, rows, store.utcnow())
            if p is None:
                job["capHit"] = True
                break
            db.commit()
            job["done" if p.status == "ok" else "failed"] += 1
            store.update_status(weekJob=dict(job))
        return job
    except Exception as exc:   # 任务失败也要把 running 关掉 / always clear running
        logger.exception("econ week job failed")
        job["error"] = str(exc)[:300]
        return job
    finally:
        job["running"] = False
        job["finishedAt"] = store.utcnow().isoformat() + "Z"
        try:
            store.update_status(weekJob=dict(job))
        finally:
            db.close()
            try:
                shared_state.release_lock(WEEK_JOB_LOCK, owner=owner)
            except Exception:  # noqa: BLE001 —— 释放失败等 TTL 到期 / TTL frees it
                logger.warning("econ week-job lock release failed", exc_info=True)


def run_previews(db, cfg: dict, now: datetime) -> int:
    if not cfg["previews"] or not deepseek.configured():
        return 0
    if week_job_running(now):   # 手动整周任务在写，别抢同一批组 / the admin week job is writing these
        return 0
    written = 0
    for key, rows in previews.due_groups(db, cfg, now)[:PREVIEWS_PER_PASS]:
        # 原子占名额，超上限就停 / reserve a slot atomically, stop at the cap
        p = store.generate_reserved(previews.generate, cfg["dailyLlmCap"], db, key, rows, now)
        if p is None:
            store.update_status(llmCapHit=now.isoformat() + "Z")
            break
        db.commit()
        if p.status == "ok":
            written += 1
        else:
            logger.warning("econ preview failed for %s: %s", key, p.error)
    return written


def stamp_pending_outcomes(db, now: datetime) -> int:
    keys = [k for (k,) in db.query(EconPreview.group_key)
            .filter(EconPreview.outcome.is_(None), EconPreview.at <= now, EconPreview.at >= now - timedelta(days=3))
            .all()]
    n = previews.apply_outcomes(db, keys, now)
    if n:
        db.commit()
    return n


def run_once(force_sync: bool = False) -> dict:
    """一轮（阻塞，放线程池）。/ One pass (blocking; run in a thread pool)."""
    global _last_full_sync
    db = SessionLocal()
    out: dict = {}
    try:
        cfg = store.get_settings(db)
        store.update_status(enabled=cfg["enabled"], narwhalConfigured=narwhal.configured(),
                            deepseekConfigured=deepseek.configured())
        if not (cfg["enabled"] or force_sync) or not narwhal.configured():
            return {"skipped": True}
        now = store.utcnow()
        try:
            if force_sync or time.time() - _last_full_sync >= FULL_SYNC_SECONDS:
                out["sync"] = full_sync(db, cfg, now)
                _last_full_sync = time.time()
            if cfg["enabled"]:
                out["checks"] = run_checks(db, cfg, now)
        except narwhal.NarwhalError as exc:
            db.rollback()
            # 出错 5 分钟后再试整页同步，不每 30 秒撞一次 / retry the full sync in 5 min, not every pass
            _last_full_sync = time.time() - FULL_SYNC_SECONDS + 300
            store.update_status(lastError=str(exc)[:300], lastErrorAt=now.isoformat() + "Z")
            logger.warning("econ narwhal error: %s", exc)
            out["error"] = str(exc)
        if cfg["enabled"] or force_sync:
            try:
                out["fallback"] = run_fallback(db, cfg, now, force=force_sync)
            except Exception:   # 兜底出错不能挡住其它步骤 / the fallback must not block the rest
                db.rollback()
                logger.exception("econ fallback failed")
        if cfg["enabled"]:
            try:
                out["alerts"] = run_alerts(db, cfg, now)
            except Exception:   # 提醒出错不能挡住预案和命中记录 / alerts must not block the rest
                db.rollback()
                logger.exception("econ alerts failed")
            out["outcomes"] = stamp_pending_outcomes(db, now)
            out["previews"] = run_previews(db, cfg, now)
            try:
                out["hot"] = is_hot(db, cfg, now)
            except Exception:  # noqa: BLE001 —— 判断失败就按平常节奏 / fall back to the normal pace
                logger.warning("econ hot check failed", exc_info=True)
        return out
    finally:
        db.close()


async def econ_calendar_loop() -> None:
    from app.services import loop_health

    # 与其它循环错开启动 / stagger startup against the other loops
    await asyncio.sleep(20)
    while True:
        loop_health.beat("econ_calendar")
        out: dict = {}
        try:
            out = await run_in_threadpool(run_once) or {}
        except Exception:
            logger.exception("econ_calendar_loop error")
        # 公布前后提速到 10 秒一轮（2026-12-04）/ 10 s passes around releases
        await asyncio.sleep(HOT_LOOP_SECONDS if out.get("hot") else LOOP_INTERVAL_SECONDS)
