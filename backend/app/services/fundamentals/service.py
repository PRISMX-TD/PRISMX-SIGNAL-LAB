"""经济数据面：取数、计算、存结果、后台循环（2026-12-10）。

- 外部数据（FRED / CFTC / GDELT）按各自节奏刷新，存进 shared_cache，取不到就沿用上一份。
- 每 15 分钟算一次；财经日历补上公布值（store.CALENDAR_VERSION 变了）也马上重算，最多每分钟一次。
- 最新结果放 shared_cache（多 worker 共读）；每天的分数另存一份到 platform_settings（fundamentals_history，
  保留 400 天），以后用来回看「说偏多的时候后来涨没涨」。
- 开关 fundamentals.public：只存不挡人，2.0 起所有登录用户都能看（见 routers/fundamentals.py）。

Fetch, compute, publish, loop. External sources refresh on their own cadence into shared_cache (last good
copy kept on failure). Recomputed every 15 minutes, and within a minute after a calendar actual lands.
The latest result lives in shared_cache; a daily score summary is kept in platform_settings for 400 days.
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
from datetime import datetime, timedelta, timezone

from starlette.concurrency import run_in_threadpool

from app.core.database import SessionLocal
from app.models import Candle, EconRelease, PlatformSetting
from app.services import sentiment_store, shared_cache
from app.services.econ import store as econ_store
from app.services.fundamentals import scoring, sources
from app.services.settings_store import set_setting

logger = logging.getLogger("prismx.fundamentals")

SETTINGS_KEY = "fundamentals"
SETTINGS_DEFAULTS = {"public": False}
HISTORY_KEY = "fundamentals_history"
RATES_KEY = "fundamentals_rates"
HISTORY_DAYS = 400
LATEST_KEY = "fund:latest"
LATEST_TTL = 3 * 86400
SRC_TTL = 7 * 86400

FRED_EVERY = 3600
CFTC_EVERY = 6 * 3600
GDELT_EVERY = 3600
# GDELT 冲突热度：自己攒一条日序列。每天抽 8 个 15 分钟文件（UTC 0/3/…/21 点），留 38 天（算「近 7 天 vs
# 之前 30 天」够用）；首次上线一次最多补 80 个文件（约 80 × 60 KB），4 个小时内补齐。
# GDELT conflict heat: our own daily series from 8 sampled 15-minute files per day, 38 days kept; the first
# backfill fetches at most 80 files per pass (~80 x 60 KB) and completes within ~4 hourly passes.
GEO_KEY = "fundamentals_geo"
GEO_DAYS = 38
GEO_SAMPLE_HOURS = (0, 3, 6, 9, 12, 15, 18, 21)
GEO_FETCH_BUDGET = 80
GEO_PUBLISH_LAG_MIN = 30
COMPUTE_EVERY = 900
LOOP_SECONDS = 60
CANDLE_BARS = 270
CANDLE_SYMBOLS = ("XAUUSD", "XAGUSD", "EURUSD", "GBPUSD", "USDJPY")

SOURCE_CREDITS = [
    {"key": "fred", "name": "Federal Reserve Bank of St. Louis (FRED) / U.S. Treasury", "url": "https://fred.stlouisfed.org/"},
    {"key": "cftc", "name": "U.S. Commodity Futures Trading Commission (COT)", "url": "https://www.cftc.gov/MarketReports/CommitmentsofTraders/"},
    {"key": "gdelt", "name": "The GDELT Project", "url": "https://www.gdeltproject.org/"},
    {"key": "fxssi", "name": "FXSSI", "url": "https://fxssi.com/"},
    {"key": "calendar", "name": "Signal Lab economic calendar", "url": None},
    {"key": "quotes", "name": "Signal Lab market data", "url": None},
]

_last_compute = 0.0
_last_version: str | None = None
_last_geo = 0.0


def utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


# ---- 设置 / settings ----

def get_settings(db) -> dict:
    row = db.query(PlatformSetting).filter(PlatformSetting.key == SETTINGS_KEY).first()
    out = dict(SETTINGS_DEFAULTS)
    if row:
        try:
            stored = json.loads(row.value)
        except (ValueError, TypeError):
            stored = {}
        if isinstance(stored, dict) and isinstance(stored.get("public"), bool):
            out["public"] = stored["public"]
    return out


def save_settings(db, patch: dict) -> dict:
    """合并写入（不提交）。/ Merge and write (no commit)."""
    out = get_settings(db)
    if isinstance(patch.get("public"), bool):
        out["public"] = patch["public"]
    set_setting(db, SETTINGS_KEY, out)
    return out


# ---- 外部数据（带缓存）/ external sources, cached ----

def _cached(key: str, every: int, fetch, force: bool = False):
    """shared_cache 里的 {at, data}：过了 every 秒才重取；取不到沿用旧的。
    Refetch after `every` seconds; keep the previous copy when a fetch fails."""
    box = shared_cache.get_json(key)
    fresh = isinstance(box, dict) and time.time() - float(box.get("at") or 0) < every
    if fresh and not force:
        return box.get("data")
    data = fetch()
    if data:
        shared_cache.set_json(key, {"at": time.time(), "data": data}, SRC_TTL)
        return data
    if isinstance(box, dict):
        # 失败也记一下时间，别每轮都去撞 / note the attempt so a dead source isn't hit every pass
        shared_cache.set_json(key, {"at": time.time(), "data": box.get("data")}, SRC_TTL)
        return box.get("data")
    return None


def _load_json_setting(db, key: str) -> dict:
    row = db.query(PlatformSetting).filter(PlatformSetting.key == key).first()
    try:
        data = json.loads(row.value) if row else {}
    except (ValueError, TypeError):
        data = {}
    return data if isinstance(data, dict) else {}


def geo_wanted(now: datetime) -> list[str]:
    """近 GEO_DAYS 天每天 8 个抽样时刻（UTC 0、3、…、21 点）里已经发布了的那些，新的在前。
    The 8 daily sample slots over the last GEO_DAYS days that are already published, newest first."""
    out = []
    ready = now - timedelta(minutes=GEO_PUBLISH_LAG_MIN)
    day = ready.replace(hour=0, minute=0, second=0, microsecond=0)
    for d in range(GEO_DAYS):
        base = day - timedelta(days=d)
        for h in reversed(GEO_SAMPLE_HOURS):
            t = base + timedelta(hours=h)
            if t <= ready:
                out.append(t.strftime("%Y%m%d%H%M%S"))
    return out


def update_geo(db, now: datetime, budget: int = GEO_FETCH_BUDGET) -> dict:
    """补取还没取过的抽样文件（每次最多 budget 个，新的优先），结果存 platform_settings。不提交。
    取不到的（GDELT 偶尔缺文件）记成 [0, 0]，不再重试。
    Fetch missing sample files (at most `budget`, newest first) into platform_settings. No commit.
    Files that fail are stored as [0, 0] and not retried."""
    store = _load_json_setting(db, GEO_KEY)
    raw = store.get("slots")
    slots: dict = raw if isinstance(raw, dict) else {}
    wanted = geo_wanted(now)
    keep = set(wanted)
    slots = {k: v for k, v in slots.items() if k in keep}
    todo = [s for s in wanted if s not in slots][:budget]
    for stamp in todo:
        got = sources.gdelt_slot(stamp)
        slots[stamp] = list(got) if got else [0, 0]
    if todo or len(slots) != len(raw or {}):
        set_setting(db, GEO_KEY, {"slots": slots})
    return {"fetched": len(todo), "have": len(slots), "wanted": len(wanted)}


def geo_series(db) -> list[tuple[str, float]] | None:
    """每天的实质冲突占比（%），至少有 2 个有效抽样的日子才算。/ Daily material-conflict share (%)."""
    slots = (_load_json_setting(db, GEO_KEY).get("slots") or {})
    days: dict[str, list[int]] = {}
    for stamp, v in slots.items():
        try:
            c, t = int(v[0]), int(v[1])
        except (TypeError, ValueError, IndexError):
            continue
        if t <= 0:
            continue
        acc = days.setdefault(stamp[:8], [0, 0, 0])
        acc[0] += c
        acc[1] += t
        acc[2] += 1
    out = [(f"{d[:4]}-{d[4:6]}-{d[6:]}", round(a[0] / a[1] * 100, 3)) for d, a in sorted(days.items()) if a[2] >= 2]
    return out or None


def load_sources(db, force: bool = False, now: datetime | None = None) -> dict:
    now = now or utcnow()
    today = now.date()
    fred = _cached("fund:src:fred", FRED_EVERY, lambda: sources.fred_all(today), force) or {}
    fred = {k: [tuple(x) for x in v] for k, v in fred.items()}
    cot = _cached("fund:src:cftc", CFTC_EVERY, lambda: sources.cftc_cot_all(today), force) or {}
    global _last_geo
    if force or time.time() - _last_geo >= GDELT_EVERY:
        try:
            update_geo(db, now)
            db.commit()
        except Exception:
            db.rollback()
            logger.exception("GDELT update failed")
        _last_geo = time.time()
    return {"fred": fred, "cot": cot, "geo": geo_series(db)}


# ---- 库里的数据 / data from our DB ----

def econ_rows(db, now: datetime) -> list[dict]:
    """近 130 天的财经日历发布，同一组同一指标只留一份（有公布值的优先）。
    Calendar releases for the last 130 days, one copy per (group, measure), preferring one with an actual."""
    since = now - timedelta(days=130)
    until = now + timedelta(days=scoring.POLICY_AHEAD_DAYS)   # 未来的决议带着现行利率（前值）/ upcoming decisions carry the current rate
    rows = (db.query(EconRelease)
            .filter(EconRelease.at.isnot(None), EconRelease.at >= since, EconRelease.at <= until,
                    EconRelease.status != "cancelled")
            .all())
    seen: dict[tuple, dict] = {}
    out: dict[str, dict] = {}
    for r in rows:
        key = r.group_key or r.id
        item = out.setdefault(key, {"country": r.country, "at": r.at, "family": r.family, "values": []})
        if r.family == "policy_rate":
            item["family"] = "policy_rate"
        for v in econ_store.values_of(r):
            m = v.get("measure")
            if not m:
                continue
            prev = seen.get((key, m))
            has = v.get("actual") not in (None, "")
            if prev is None:
                seen[(key, m)] = v
                item["values"].append(v)
            elif has and prev.get("actual") in (None, ""):
                item["values"][item["values"].index(prev)] = v
                seen[(key, m)] = v
    return list(out.values())


def daily_closes(db) -> dict[str, list[float]]:
    out = {}
    for sym in CANDLE_SYMBOLS:
        rows = (db.query(Candle.c).filter(Candle.symbol == sym, Candle.interval == "D")
                .order_by(Candle.t.desc()).limit(CANDLE_BARS).all())
        closes = [float(c) for (c,) in reversed(rows)]
        if closes:
            out[sym] = closes
    return out


def retail_longs() -> dict[str, float]:
    snap = sentiment_store.get_sentiment() or {}
    out = {}
    for sym, v in (snap.get("sentiment") or {}).items():
        try:
            out[sym] = float(v["longPct"])
        except (KeyError, TypeError, ValueError):
            continue
    return out


# ---- 计算 / compute ----

def compute(db, now: datetime | None = None, src: dict | None = None) -> dict:
    now = now or utcnow()
    src = src if src is not None else load_sources(db, now=now)
    rows = econ_rows(db, now)
    closes = daily_closes(db)
    retail = retail_longs()
    # 政策利率：日历里取得到就更新记忆，取不到用记忆（BoJ 之类日历里偶尔整段没有）
    # Policy rates: refresh the remembered levels when the calendar has them, else fall back to memory
    remembered = {k: v[0] for k, v in _load_json_setting(db, RATES_KEY).items()
                  if isinstance(v, list) and v and isinstance(v[0], (int, float))}
    rates = scoring.currency_rates(rows, now, remembered)
    if rates != remembered:
        set_setting(db, RATES_KEY, {k: [v, now.date().isoformat()] for k, v in rates.items()})
    symbols = []
    gold_factors = scoring.gold(src["fred"], closes, src["geo"], src["cot"].get("XAUUSD"), retail.get("XAUUSD"))
    gold_total = scoring.combine(gold_factors)
    for sym in scoring.SYMBOLS:
        if sym in scoring.UNSUPPORTED:
            symbols.append({"symbol": sym, "status": "unsupported"})
            continue
        if sym == "XAUUSD":
            factors = gold_factors
        elif sym == "XAGUSD":
            factors = scoring.silver(gold_total["score"], rows, now, closes, src["cot"].get("XAGUSD"),
                                     retail.get("XAGUSD"))
        else:
            factors = scoring.fx_pair(sym, rows, now, retail.get(sym), rates)
        total = scoring.combine(factors)
        symbols.append({"symbol": sym, "status": "ok", **total, "factors": factors,
                        "drivers": scoring.drivers(factors)})
    cot_dates = [rows[-1]["date"] for rows in src["cot"].values() if rows]
    return {
        "updatedAt": now.isoformat() + "Z",
        "symbols": symbols,
        "sourceStatus": {
            "fred": max((s[-1][0] for s in src["fred"].values() if s), default=None),
            "cftc": max(cot_dates, default=None),
            "gdelt": src["geo"][-1][0] if src["geo"] else None,
            "calendar": bool(rows),
            "quotes": sorted(closes),
        },
        "credits": SOURCE_CREDITS,
    }


def save_history(db, result: dict) -> None:
    """把今天每个品种的分数记进历史（同一天覆盖），保留 400 天。不提交。
    Record today's per-symbol scores (same day overwrites), 400 days kept. No commit."""
    row = db.query(PlatformSetting).filter(PlatformSetting.key == HISTORY_KEY).first()
    try:
        hist = json.loads(row.value) if row else {}
    except (ValueError, TypeError):
        hist = {}
    if not isinstance(hist, dict):
        hist = {}
    day = result["updatedAt"][:10]
    hist[day] = {s["symbol"]: [s.get("score"), s.get("bias")] for s in result["symbols"] if s.get("status") == "ok"}
    for d in sorted(hist)[:-HISTORY_DAYS]:
        hist.pop(d, None)
    set_setting(db, HISTORY_KEY, hist)


def history(db, days: int = 60) -> dict:
    row = db.query(PlatformSetting).filter(PlatformSetting.key == HISTORY_KEY).first()
    try:
        hist = json.loads(row.value) if row else {}
    except (ValueError, TypeError):
        hist = {}
    if not isinstance(hist, dict):
        return {}
    return {d: hist[d] for d in sorted(hist)[-days:]}


def run_once(force_sources: bool = False) -> dict:
    """阻塞，放线程池。/ Blocking; run in a thread pool."""
    global _last_compute
    db = SessionLocal()
    try:
        src = load_sources(db, force=force_sources)
        result = compute(db, src=src)
        shared_cache.set_json(LATEST_KEY, result, LATEST_TTL)
        save_history(db, result)
        db.commit()
        _last_compute = time.time()
        return result
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


def latest() -> dict | None:
    data = shared_cache.get_json(LATEST_KEY)
    return data if isinstance(data, dict) else None


def _due() -> bool:
    global _last_version
    ver = econ_store.CALENDAR_VERSION.current()
    changed = _last_version is not None and ver != _last_version
    _last_version = ver
    return changed or time.time() - _last_compute >= COMPUTE_EVERY


async def fundamentals_loop(startup_delay: float = 55.0) -> None:
    from app.services import loop_health

    await asyncio.sleep(startup_delay)
    while True:
        loop_health.beat("fundamentals")
        try:
            if _due():
                await run_in_threadpool(run_once)
        except Exception:
            logger.exception("fundamentals pass failed")
        await asyncio.sleep(LOOP_SECONDS)
