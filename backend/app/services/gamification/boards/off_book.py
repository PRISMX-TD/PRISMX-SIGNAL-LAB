"""后台提示：同账户里有没有不计分的反向单，把榜上的成绩垫高（2026-12-29）

排行榜只认平台单。平台上开一边、在 MT5 软件里手动开反向单，亏的那边不计分，赚的照算。这里只给
管理员看，不改成绩：打开后台榜单时向券商读上榜账户的成交，找「平台单赚、同品种反向且时间重叠的
手动单亏」，两边能互相抵掉的金额就是被垫高的部分。

Admin hint only; scores never change. The boards count platform positions, so an opposite position
opened by hand in MT5 can lose out of sight. When an admin opens the board, the ranked accounts' deals
are read from the broker, and platform winners are matched with overlapping opposite losers.
"""
import asyncio
import logging
from collections import defaultdict
from datetime import datetime, timedelta, timezone

from app.models import ClosedTrade, LeaderboardSnapshot, MT5Account, Order, PeriodBaseline
from app.services import gateway_client, shared_cache
from app.services.gateway_binding import prefer_gateway
from app.services.order_payload import OPENED_POSITION
from app.services.symbol_availability import canonical_symbol
from ..periods import period_bounds
from .baselines import _aware, unlinked

log = logging.getLogger("gamification")

# 往周期前后各多读这么久：跨期拿着的单要看得到开仓，周期末才开的反向单要等得到平仓。
# Read this much on either side, to see where carried positions opened and later ones closed.
MARGIN = timedelta(days=14)
MIN_OVERLAP = timedelta(minutes=1)              # 只重叠几秒的是巧合 / a few seconds is a coincidence
# 标出来的条件：垫高的金额达到本金 5%（与比赛标黄同一比例）；或者对数多——胜率榜用很小的手数就能刷。
# Flagged when the gain reaches this share of the capital (same as the competition flag), or when many
# winners are covered this way: tiny lots are enough for the win-rate board.
GAIN_SHARE = 0.05
MIN_PAIRS, PAIR_SHARE = 5, 0.2
_READS = 4                                      # 同时读几个账号，别挤占实时推送 / concurrent reads
_CACHE_SECONDS = 600
_SAMPLES = 5
_BUY, _SELL, _IN = 0, 1, 0


def _positions(deals, offset: float) -> dict[int, dict]:
    """成交 → 仓位。时刻换成 UTC 秒；窗口里没有开仓那一笔的，开仓时刻为 None、方向由平仓反推。"""
    out: dict[int, dict] = {}
    for d in deals:
        if not d.position_id or d.action not in (_BUY, _SELL):
            continue
        p = out.setdefault(int(d.position_id), {
            "symbol": canonical_symbol(d.symbol), "side": None, "in": 0.0, "out": 0.0,
            "opened": None, "closed": None, "pnl": 0.0})
        at = d.time - offset
        p["pnl"] += d.profit + d.commission + d.storage
        if d.entry == _IN:
            p["side"] = d.action
            p["in"] += d.volume
            p["opened"] = at if p["opened"] is None else min(p["opened"], at)
        else:
            p["out"] += d.volume
            p["closed"] = at if p["closed"] is None else max(p["closed"], at)
            if p["side"] is None:
                p["side"] = _SELL if d.action == _BUY else _BUY
    for p in out.values():
        p["open"] = p["closed"] is None or p["in"] - p["out"] > 1e-6
        p["volume"] = p["in"] or p["out"]
    return out


def find_offsets(deals, platform: set[int], floating: dict[int, float], offset: float,
                 start: datetime, end: datetime, now: datetime) -> dict:
    """一个账户在一期里：平台单赚、反向手动单亏的配对。返回 {pairs, gain, scored, samples}。
    gain = 两边能互相抵掉的金额；一笔手动亏损只抵一次，手数不等按比例。"""
    pos = _positions(deals, offset)
    for ticket, value in floating.items():
        if ticket in pos and pos[ticket]["open"]:
            pos[ticket]["pnl"] += value
    lo, hi, far = start.timestamp(), end.timestamp(), now.timestamp()
    scored = [(t, p) for t, p in pos.items()
              if t in platform and not p["open"] and lo <= p["closed"] < hi]
    losers = [dict(p, left=-p["pnl"]) for t, p in pos.items() if t not in platform and p["pnl"] < 0]
    gain, samples, pairs = 0.0, [], 0
    for _t, w in sorted(scored, key=lambda x: -x[1]["pnl"]):
        if w["pnl"] <= 0:
            continue
        need, hit = w["pnl"], None
        for m in sorted(losers, key=lambda m: -m["left"]):
            if m["symbol"] != w["symbol"] or m["side"] == w["side"] or need <= 0 or m["left"] <= 0:
                continue
            overlap = (min(w["closed"], far if m["open"] else m["closed"])
                       - max(w["opened"] or 0.0, m["opened"] or 0.0))
            if overlap < MIN_OVERLAP.total_seconds():
                continue
            share = min(1.0, w["volume"] / m["volume"]) if m["volume"] else 1.0
            take = min(need, m["left"], -m["pnl"] * share)
            need -= take
            m["left"] -= take
            hit = hit or m
        if hit is None:
            continue
        pairs += 1
        gain += w["pnl"] - need
        samples.append({
            "symbol": w["symbol"], "side": "BUY" if w["side"] == _BUY else "SELL",
            "volume": round(w["volume"], 2), "profit": round(w["pnl"], 2),
            "openedAt": _iso(w["opened"]), "closedAt": _iso(w["closed"]),
            "manualVolume": round(hit["volume"], 2), "manualProfit": round(hit["pnl"], 2),
            "manualOpenedAt": _iso(hit["opened"]), "manualClosedAt": None if hit["open"] else _iso(hit["closed"])})
    return {"pairs": pairs, "gain": round(gain, 2), "scored": len(scored),
            "samples": samples[:_SAMPLES]}


def _iso(ts: float | None) -> str | None:
    return datetime.fromtimestamp(ts, timezone.utc).isoformat() if ts is not None else None


def is_suspicious(found: dict, capital: float) -> bool:
    if found["pairs"] and capital > 0 and found["gain"] >= GAIN_SHARE * capital:
        return True
    return found["pairs"] >= MIN_PAIRS and found["pairs"] >= PAIR_SHARE * found["scored"]


def _targets(period_key: str) -> tuple[list[dict], int]:
    """这一期上榜的账户 → (读得到的, 读不到的个数)。读不到 = 不是直连，或现在没连着。"""
    from app.core.database import SessionLocal
    db = SessionLocal()
    try:
        ranked: dict[tuple[str, str], dict] = {}
        for r in db.query(LeaderboardSnapshot).filter(LeaderboardSnapshot.period_key == period_key):
            ranked.setdefault((r.user_id, r.mt5_login), {})[r.board] = r.rank
        if not ranked:
            return [], 0
        users, logins = {k[0] for k in ranked}, {k[1] for k in ranked}
        accts = prefer_gateway(db.query(MT5Account).filter(
            MT5Account.user_id.in_(users), MT5Account.login.in_(logins)))
        base = {(b.user_id, b.mt5_login): max(b.baseline or 0.0, (b.baseline or 0.0) + (b.adjust or 0.0))
                for b in db.query(PeriodBaseline).filter(PeriodBaseline.period_key == period_key)}
        platform: dict[tuple[str, str], set[int]] = defaultdict(set)
        for u, lg, pid in db.query(Order.user_id, Order.mt5_login, Order.mt5_position).filter(
                Order.user_id.in_(users), Order.mt5_login.in_(logins), OPENED_POSITION,
                Order.mt5_position.isnot(None)):
            platform[(u, lg)].add(int(pid))
        # 没有指令记录、但按备注认成平台单入了账的，也算平台单 / booked as ours by comment alone
        for u, lg, pid in db.query(ClosedTrade.user_id, ClosedTrade.mt5_login, ClosedTrade.position_ticket).filter(
                ClosedTrade.user_id.in_(users), ClosedTrade.mt5_login.in_(logins),
                ClosedTrade.verified.is_(True), ClosedTrade.position_ticket.isnot(None)).distinct():
            platform[(u, lg)].add(int(pid))
        known = [a.server_utc_offset for a in accts.values() if a.server_utc_offset is not None]
        out = []
        for key, ranks in ranked.items():
            a = accts.get(key)
            if a is None or a.source != "gateway" or unlinked(a):
                continue
            offset = a.server_utc_offset if a.server_utc_offset is not None else (known[0] if known else 0.0)
            out.append({"user": key[0], "login": key[1], "ranks": ranks, "offset": float(offset),
                        "capital": base.get(key, 0.0), "platform": platform[key]})
        return out, len(ranked) - len(out)
    finally:
        db.close()


async def _check(t: dict, gate: asyncio.Semaphore, start: datetime, end: datetime, now: datetime) -> dict | None:
    """一个账户的结果；读不到 → None。/ One account's result, None when unreadable."""
    try:
        async with gate:
            deals, err = await gateway_client.get_deals(
                int(t["login"]), int((start - MARGIN).timestamp() + t["offset"]),
                int((min(now, end + MARGIN)).timestamp() + t["offset"]) + 60)
            if err:
                return None
            floating: dict[int, float] = {}
            if any(p["open"] and pid not in t["platform"] for pid, p in _positions(deals, 0.0).items()):
                rows, err = await gateway_client.get_positions(int(t["login"]))
                if err:
                    return None
                floating = {int(r.ticket): float(r.profit) for r in rows}
        return find_offsets(deals, t["platform"], floating, t["offset"], start, end, now)
    except Exception:  # noqa: BLE001 — 一个账户出错不影响别人 / one account must not fail the rest
        log.warning("off-book check failed for %s", t["login"], exc_info=True)
        return None


async def off_book_report(period_key: str, now: datetime | None = None) -> dict:
    """后台榜单页用：这一期哪些上榜账户有可疑的手动反向单。结果缓存 10 分钟。"""
    from starlette.concurrency import run_in_threadpool
    cache_key = f"gami:off_book:{period_key}"
    cached = await run_in_threadpool(shared_cache.get_json, cache_key)
    if cached is not None:
        return cached
    now = now or datetime.now(timezone.utc)
    start, end = (_aware(x) for x in period_bounds(period_key))
    targets, skipped = await run_in_threadpool(_targets, period_key)
    gate = asyncio.Semaphore(_READS)
    results = await asyncio.gather(*(_check(t, gate, start, end, now) for t in targets))
    flags = [{"userId": t["user"], "login": t["login"], "ranks": t["ranks"],
              "capital": round(t["capital"], 2), **r}
             for t, r in zip(targets, results) if r is not None and is_suspicious(r, t["capital"])]
    flags.sort(key=lambda f: -f["gain"])
    failed = sum(r is None for r in results)
    out = {"periodKey": period_key, "checkedAt": now.isoformat(), "checked": len(targets) - failed,
           "unreadable": skipped + failed, "flags": flags}
    # 网关整个读不到时别把空结果缓存住 / don't keep an empty answer from a dead gateway
    if not targets or failed < len(targets):
        await run_in_threadpool(shared_cache.set_json, cache_key, out, _CACHE_SECONDS)
    return out
