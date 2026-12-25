"""全局报价缓存：EA 写入，前端读取。

单 worker（REDIS_URL 留空）时是进程内 dict，进程重启即空，靠 EA 的持续推送自愈；
配了 REDIS_URL 时放在 Redis 里，全体 worker 读的是同一份——EA 的推送只会打到
其中一个 worker，不共享的话别的 worker 上 /api/symbols 就是空的、图表没品种。
不落库：报价是可重新拉取的实时派生数据。这是全站统一的一份报价（不区分用户），
供仪表盘/报价表/图表等展示用途；下单确认页用的是按交易商账户区分的报价，见
connection_manager.py 的 _quotes。

Site-wide quote cache written by the EA, read by the frontend. In-process with
an empty REDIS_URL (cleared on restart, re-populated by the EA's push); in
Redis when configured, so every worker reads the same snapshot — the EA's push
lands on one worker only. Not persisted to the DB: quotes are re-fetchable
derived data. The order-confirmation page uses per-broker-account quotes
instead; see connection_manager.py's _quotes.
"""
import json
import logging
import time

from starlette.concurrency import run_in_threadpool

from app.core.config import settings
from app.services import shared_state

# ---- 进程内 / in-process ----
# symbol -> {"symbol","bid","ask","digits"}
_quotes: dict[str, dict] = {}
# symbol -> 最近一次被 EA 写入的 epoch 秒 / epoch seconds of the last EA write
_updated_at: dict[str, float] = {}
# symbol -> 价格最近一次真的变动的 epoch 秒 / epoch seconds of the last real price move
_moved_at: dict[str, float] = {}

logger = logging.getLogger("prismx.quotes_store")

# 上一份成功读到的结果（进程内）：Redis 抖动时 /quotes、/symbols 退回它而不是 500。
# Last successful read (in-process): on a Redis blip /quotes and /symbols serve it
# instead of a 500. Empty until the first success.
_last_good: dict[str, list] = {"all": [], "active": []}

# ---- Redis 键 / keys ----
# hash：品种 -> 报价 JSON；hash：品种 -> 更新时刻；hash：品种 -> 价格最近变动时刻；list：品种首次出现的顺序（对齐 EA
# 的 InpSymbols 顺序，见 get_active_symbols）。
_KEY_QUOTES = "quotes"
_KEY_TS = "quotes:ts"
_KEY_MOVED = "quotes:moved"
_KEY_ORDER = "quotes:order"


def _changed(old: dict | None, q: dict) -> bool:
    # closed 翻转(休市↔恢复)也算变化,即使兜底价格本身没变——否则前端要等到
    # 下一次真正的价格变动才会看到"休市"标签更新。
    # A closed-state flip counts as a change too, even if the fallback price is
    # unchanged — otherwise the "closed" label would lag until the next real move.
    return (
        old is None
        or old.get("bid") != q.get("bid")
        or old.get("ask") != q.get("ask")
        or old.get("closed") != q.get("closed")
    )


def _price_moved(old: dict | None, q: dict) -> bool:
    return old is None or old.get("bid") != q.get("bid") or old.get("ask") != q.get("ask")


def _too_long(moved_at: float | None, now: float) -> bool:
    limit = settings.QUOTE_STALL_SEC
    return limit > 0 and moved_at is not None and now - moved_at >= limit


def _with_stall(q: dict, moved_at: float, now: float) -> dict:
    """价格停太久就把 closed 置真。EA 只在券商把买卖价清零时才报 closed，本券商休市时价格停住
    但不清零，圣诞那天 22 个品种全显示开市（2026-12-25）。这里按真实时间量，不看券商时钟。
    Force closed once the price has sat still too long. The EA reports closed only when the broker
    zeroes bid/ask; this broker freezes them instead, so everything read as open on Christmas Day.
    Measured on our own clock, not the broker's."""
    if _too_long(moved_at, now) and not q.get("closed"):
        return {**q, "closed": True}
    return q


def update(quotes: list[dict]) -> list[dict]:
    """合并一批报价，仅返回相对上次发生变化的条目。**配了 Redis 时是阻塞调用**，
    协程里用 update_async。
    Merge a batch of quotes; return only entries changed since last time.
    Blocking with Redis on; coroutines use update_async."""
    changed: list[dict] = []
    now = time.time()
    if shared_state.enabled():
        return _update_redis(quotes, now)
    for q in quotes or []:
        sym = q.get("symbol")
        if not sym:
            continue
        old = _quotes.get(sym)
        if _price_moved(old, q) or sym not in _moved_at:
            _moved_at[sym] = now
        q = _with_stall(q, _moved_at[sym], now)
        if _changed(old, q):
            _quotes[sym] = q
            changed.append(q)
        _updated_at[sym] = now
    return changed


def _update_redis(quotes: list[dict], now: float) -> list[dict]:
    """Redis 侧的合并：一次 HGETALL 取全部旧值、本地比对，再用一个 pipeline 批量写。

    以前是每个品种 hget + hset + hset 三次往返（首次出现再加一次 rpush），EA 一批
    报 7 个品种就是 21 次往返，而这段是在 async 接口里直接跑的——Redis 稍慢一点，
    整个事件循环就陪着等。现在固定两次往返，与品种数无关。
    Redis merge: one HGETALL for every old value, compare locally, then write in a
    single pipeline. It used to be hget + hset + hset per symbol (plus an rpush on
    first sight) — 21 round-trips for a 7-symbol batch, run straight on the event
    loop. Now it is two round-trips regardless of the batch size.

    「首次出现顺序」表：两个 worker 恰好同时第一次见到同一个品种时会各 rpush 一次，
    表里就出现重复。这里不为这个罕见窗口加锁或上 Lua，而是读的一侧（_all_redis）
    按首次出现去重——顺序语义不变，重复项无害。
    The first-seen order list: two workers seeing a brand-new symbol at the same
    instant would each rpush it. Rather than a lock or Lua for that rare window, the
    reader (_all_redis) de-duplicates by first occurrence — same ordering semantics,
    and a duplicate entry is harmless.
    """
    r = shared_state._redis()
    kq, kt, ko = shared_state._k(_KEY_QUOTES), shared_state._k(_KEY_TS), shared_state._k(_KEY_ORDER)
    km = shared_state._k(_KEY_MOVED)
    # 两条读合成一次往返 / two reads in one round-trip
    pipe = r.pipeline()
    pipe.hgetall(kq)
    pipe.hgetall(km)
    stored, moved = pipe.execute()
    stored, moved = stored or {}, moved or {}
    moved_map: dict[str, str] = {}
    changed: list[dict] = []
    new_syms: list[str] = []
    changed_map: dict[str, str] = {}
    ts_map: dict[str, str] = {}
    for q in quotes or []:
        sym = q.get("symbol")
        if not sym:
            continue
        raw = stored.get(sym)
        try:
            old = json.loads(raw) if raw else None
        except (ValueError, TypeError):
            old = None
        # 同一批里同一个品种出现两次：第二次要跟第一次比，而不是跟 Redis 里的旧值比。
        # A symbol repeated within one batch compares against its first occurrence.
        if sym in changed_map:
            old = json.loads(changed_map[sym])
        elif raw is None and sym not in new_syms:
            new_syms.append(sym)
        try:
            moved_at = float(moved_map.get(sym) or moved.get(sym) or 0.0)
        except (ValueError, TypeError):
            moved_at = 0.0
        if _price_moved(old, q) or moved_at <= 0:
            moved_at = now
            moved_map[sym] = str(now)
        q = _with_stall(q, moved_at, now)
        if _changed(old, q):
            changed_map[sym] = json.dumps(q, default=str)
            changed.append(q)
        ts_map[sym] = str(now)
    if not ts_map:
        return changed
    pipe = r.pipeline()
    if new_syms:
        pipe.rpush(ko, *new_syms)
    if changed_map:
        pipe.hset(kq, mapping=changed_map)
    if moved_map:
        pipe.hset(km, mapping=moved_map)
    pipe.hset(kt, mapping=ts_map)
    pipe.execute()
    return changed


async def update_async(quotes: list[dict]) -> list[dict]:
    """同 update，协程里用：配了 Redis 时挪到线程池（进程内 dict 直接跑，不白跳线程）。
    Same as update, for coroutines: offloaded with Redis on, inline otherwise."""
    if not shared_state.enabled():
        return update(quotes)
    return await run_in_threadpool(update, quotes)


def _all_redis() -> tuple[list[str], dict[str, dict], dict[str, float]]:
    r = shared_state._redis()
    # 三条读合成一次往返 / three reads in one round-trip
    pipe = r.pipeline()
    pipe.lrange(shared_state._k(_KEY_ORDER), 0, -1)
    pipe.hgetall(shared_state._k(_KEY_QUOTES))
    pipe.hgetall(shared_state._k(_KEY_TS))
    order_raw, raw, ts = pipe.execute()
    quotes: dict[str, dict] = {}
    for sym, v in (raw or {}).items():
        try:
            quotes[sym] = json.loads(v)
        except (ValueError, TypeError):
            continue
    updated: dict[str, float] = {}
    for sym, v in (ts or {}).items():
        try:
            updated[sym] = float(v)
        except (ValueError, TypeError):
            continue
    # 按首次出现去重（并发首次写入可能留下重复项，见 _update_redis）。
    # De-duplicate by first occurrence (a concurrent first write may leave one; see _update_redis).
    order = list(dict.fromkeys(order_raw or []))
    # 顺序表里没有的（理论上不会有）补到末尾 / anything missing from the order list goes last
    seen = set(order)
    order += [s for s in quotes if s not in seen]
    return order, quotes, updated


def get_all() -> list[dict]:
    """全站报价快照。**配了 Redis 时是阻塞调用**，协程里用 get_all_async。
    Site-wide snapshot. Blocking with Redis on; coroutines use get_all_async."""
    if shared_state.enabled():
        order, quotes, _ = _all_redis()
        return [quotes[s] for s in order if s in quotes]
    return list(_quotes.values())


async def get_all_async() -> list[dict]:
    """同 get_all，协程里用 / same as get_all, for coroutines."""
    try:
        if not shared_state.enabled():
            out = get_all()
        else:
            out = await run_in_threadpool(get_all)
    except Exception as e:  # noqa: BLE001
        logger.warning("报价读取失败，退回上一份 / quotes read failed, serving last good: %s", e)
        return list(_last_good["all"])
    _last_good["all"] = out
    return out


def get_feed_state() -> list[tuple[str, float, bool]]:
    """每个品种 (symbol, 最近一次收到报价的 epoch 秒, 是否休市)，给管理后台「系统状态」页
    判断行情 EA 还在不在推。**配了 Redis 时是阻塞调用**。
    Per symbol (symbol, last update epoch, closed) for the admin status page.
    Blocking with Redis on."""
    if shared_state.enabled():
        order, quotes, updated = _all_redis()
    else:
        order, quotes, updated = list(_quotes), _quotes, _updated_at
    return [(s, float(updated.get(s, 0.0)), bool((quotes.get(s) or {}).get("closed"))) for s in order]


def get_digits(symbol: str) -> int | None:
    """该品种最近一次上报的价格小数位数（EA `FeedQuote.digits`），从未收到过
    这个品种的报价则返回 None。
    Most recently reported decimal-digit count for this symbol; None if never seen."""
    if shared_state.enabled():
        raw = shared_state._redis().hget(shared_state._k(_KEY_QUOTES), symbol)
        return json.loads(raw).get("digits") if raw else None
    q = _quotes.get(symbol)
    return q.get("digits") if q else None


# 品种"当前活跃"的判定窗口（秒）：EA 报价推送间隔默认 2 秒，30 秒足够容忍
# 几次推送丢失/延迟，又能在 EA 端 InpSymbols 增删品种后的半分钟内跟上——
# 不需要 EA 显式上报"我现在配置了哪些品种"，谁在推谁就是活跃品种，谁停推
# 谁就在这个窗口后自然掉出列表。/ Freshness window (seconds) for "currently
# active": the EA's default quote-push interval is 2s, so 30s comfortably
# tolerates a few missed/delayed pushes while still catching an InpSymbols
# add/remove on the EA side within half a minute.
ACTIVE_WINDOW_SECONDS = 30


def is_stalled(symbol: str) -> bool:
    """这个品种的价格是不是停了太久（>= QUOTE_STALL_SEC）——节假日休市的判据，券商的假日表没填时
    只有它看得出来。行情 EA 没在推（断了、没配这个品种）时判不了，返回 False，不拦下单。
    **配了 Redis 时是阻塞调用**，协程里用 is_stalled_async。
    Whether this symbol's price has sat still for QUOTE_STALL_SEC or more: the holiday test, the only
    one that works when the broker's holiday table is empty. With no live feed for the symbol it cannot
    tell and answers False (never blocks). Blocking with Redis on; coroutines use is_stalled_async."""
    if settings.QUOTE_STALL_SEC <= 0:
        return False
    now = time.time()
    name = symbol.strip().upper()
    # 报价表用不带券商后缀的名字 / the quote table uses names without the broker suffix
    for sym in dict.fromkeys((name, name.split(".")[0])):
        if shared_state.enabled():
            pipe = shared_state._redis().pipeline()
            pipe.hget(shared_state._k(_KEY_TS), sym)
            pipe.hget(shared_state._k(_KEY_MOVED), sym)
            ts, moved = pipe.execute()
        else:
            ts, moved = _updated_at.get(sym), _moved_at.get(sym)
        if ts is None or moved is None:
            continue
        return now - float(ts) <= ACTIVE_WINDOW_SECONDS and _too_long(float(moved), now)
    return False


async def is_stalled_async(symbol: str) -> bool:
    """同 is_stalled，协程里用；读不到就当没停，不能因为 Redis 抖一下就不让下单。
    Same as is_stalled, for coroutines; a failed read counts as not stalled, never as a block."""
    try:
        if not shared_state.enabled():
            return is_stalled(symbol)
        return await run_in_threadpool(is_stalled, symbol)
    except Exception as e:  # noqa: BLE001
        logger.warning("报价停滞判定失败，按没停处理 / stall check failed, treated as live: %s", e)
        return False


def get_active_symbols() -> list[str]:
    """当前仍在被 EA 推送的品种（近 ACTIVE_WINDOW_SECONDS 秒内有报价更新），
    顺序对齐 EA 的 InpSymbols 输入顺序，而不是按字母排序。
    进程内靠 dict 的插入顺序（某品种第一次被写入的位置 = 它在 InpSymbols 里的
    位置，之后重新赋值不改顺序）；Redis 侧 hash 不保序，所以另记一张"首次出现
    顺序"的 list。
    Symbols the EA is currently pushing, in InpSymbols order rather than
    alphabetical: dict insertion order in-process, an explicit first-seen list
    in Redis (hashes don't preserve order).
    """
    cutoff = time.time() - ACTIVE_WINDOW_SECONDS
    if shared_state.enabled():
        order, _quotes_r, updated = _all_redis()
        return [sym for sym in order if updated.get(sym, 0) >= cutoff]
    return [sym for sym in _quotes if _updated_at.get(sym, 0) >= cutoff]


async def get_active_symbols_async() -> list[str]:
    """同 get_active_symbols，协程里用（配了 Redis 时挪到线程池）。
    Same as get_active_symbols, for coroutines (offloaded with Redis on)."""
    try:
        if not shared_state.enabled():
            out = get_active_symbols()
        else:
            out = await run_in_threadpool(get_active_symbols)
    except Exception as e:  # noqa: BLE001
        logger.warning("品种读取失败，退回上一份 / symbols read failed, serving last good: %s", e)
        return list(_last_good["active"])
    _last_good["active"] = out
    return out
