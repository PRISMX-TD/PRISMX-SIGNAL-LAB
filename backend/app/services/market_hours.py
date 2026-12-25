"""下单前的交易时段闸门 / The market-hours gate in front of order placement.

为什么要有这一层（2026-10-25）：周末用户在平台下单，指令照样发到 MT5，dealer 把它挂成
一条「request adding」的待处理请求——既不成交也不拒绝，用户在 MT5 里看到一条自己删
不掉的东西。平台应当和 MT5 的交易时段对齐：MT5 不能交易的时候，平台就不让下单；周末
只有 7x24 的加密货币能下。

数据来源分两级：
1. 网关 `/symbol-sessions`：直接读 MT5 品种配置里的交易时段、假日表与 TradeMode，按
   服务器时间判「现在能不能开仓」、「下一次几点开盘」。这是和 MT5 **完全对齐**的真源。
2. 网关不可达 / 品种读不到时退回 candle_store 的固定周末日历（周五 → 周日纽约 17:00，即夏令时 21:00 / 冬令时 22:00
   UTC，BTCUSD / ETHUSD 豁免）。粗一点，但周末这个最主要的场景不会漏。

结果按品种缓存最多 30 秒、且不跨分钟：下单与前端的状态查询都走这里，不会每次都打一次网关。

Why this exists (2026-10-25): an order placed on a weekend still reaches MT5, where
the dealer parks it as a "request adding" request — neither filled nor rejected, and
the user cannot remove it. The platform must follow MT5's own trading hours: when MT5
cannot trade, the platform refuses the order; on weekends only 7x24 crypto trades.

Two sources: the gateway's /symbol-sessions (MT5's own trade sessions, holiday table
and TradeMode, judged in server time — the exact truth), falling back to the fixed
weekend calendar in candle_store when the gateway or the symbol is unavailable.
Results are cached per symbol for 30 seconds.
"""
import asyncio
import logging
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException

from app.core.config import settings
from app.services import gateway_client, loop_health, quotes_store
from app.services.candle_store import is_weekend_closed, weekend_boundary_hour_utc
from app.services.symbol_aliases import broker_symbol

logger = logging.getLogger("prismx.market_hours")

# 结果缓存时长。时段边界误差最多 30 秒，换来下单与状态查询不每次打网关。
# Cache TTL: at most 30s of boundary error, in exchange for not hitting the gateway
# on every order and status poll.
CACHE_TTL_SECONDS = 30.0

# 网关读交易时段的超时。下单端点在线程池里同步等它，不能太长；超时就退回日历。
# Timeout for the gateway read. The order endpoint waits synchronously in a worker
# thread, so keep it short and fall back to the calendar on expiry.
GATEWAY_TIMEOUT_SECONDS = 3.0

# 全站展示时区（与 api/utils fmtTime 一致）/ the site-wide display zone (UTC+8)
_DISPLAY_TZ = timezone(timedelta(hours=8))


def _minute() -> int:
    return int(time.time() // 60)


@dataclass(frozen=True)
class MarketStatus:
    symbol: str
    open: bool
    # "gateway" = MT5 品种配置判定；"calendar" = 固定周末日历兜底
    # "gateway" = judged from MT5's symbol config; "calendar" = fixed weekend fallback
    source: str
    next_open_at: datetime | None
    checked_at: float
    # MT5 品种的 TradeMode（0 禁止 / 1 只多 / 2 只空 / 3 只平 / 4 全部）；日历兜底时为 None。
    # 只平（3）时网关的 openNow 一律是 False（不再看时段），平仓 / 改单 / 撤单的闸门要据此放行。
    # The symbol's MT5 TradeMode (0 disabled / 1 long only / 2 short only / 3 close only /
    # 4 full); None from the calendar. Under close-only the gateway reports openNow=False
    # without looking at sessions, so the manage gate must not refuse on that alone.
    trade_mode: int | None = None
    # 只看时段与假日、不看 TradeMode 的开市与否；旧网关、日历兜底时为 None。
    # In session by hours and holidays alone, ignoring TradeMode; None from the calendar or an old gateway.
    session_open: bool | None = None
    # 查到时是第几分钟：时段按分钟划分，跨了分钟就重查，休市 / 开盘不会晚半分钟才认。
    # The wall-clock minute it was read in. Sessions change on minute boundaries, so a cached status
    # never outlives its minute and a close or reopen is noticed at once.
    minute: int = field(default_factory=lambda: _minute())


# 键：品种 -> 最近一次结果（任何账号问到的）；(品种, login) -> 这个账号自己问到的。
# Keys: symbol -> the latest result, whoever asked; (symbol, login) -> that account's own.
_cache: dict[str | tuple[str, int], MarketStatus] = {}
_CACHE_MAX = 2000
_lock = threading.Lock()


def clear_cache() -> None:
    """单测用 / for tests."""
    with _lock:
        _cache.clear()


def _calendar_status(symbol: str, now: datetime | None = None) -> MarketStatus:
    """固定周末日历：周五 → 周日纽约 17:00（夏令时 21:00 UTC、冬令时 22:00 UTC）休市，加密货币豁免（见 candle_store）。
    Fixed weekend calendar: closed Friday → Sunday 17:00 New York (21:00 UTC summer, 22:00 winter), crypto exempt."""
    now = now or datetime.now(timezone.utc)
    base = broker_symbol(symbol.strip().upper())
    closed = is_weekend_closed(now.timestamp(), base)
    next_open = None
    if closed:
        # 下一个周日纽约 17:00（夏令时 21:00 UTC、冬令时 22:00 UTC）
        # The coming Sunday 17:00 New York (21:00 UTC in summer, 22:00 in winter)
        days_ahead = (6 - now.weekday()) % 7
        sunday = (now + timedelta(days=days_ahead)).date()
        candidate = datetime(sunday.year, sunday.month, sunday.day,
                             weekend_boundary_hour_utc(sunday), tzinfo=timezone.utc)
        if candidate <= now:
            sunday += timedelta(days=7)
            candidate = datetime(sunday.year, sunday.month, sunday.day,
                                 weekend_boundary_hour_utc(sunday), tzinfo=timezone.utc)
        next_open = candidate
    return MarketStatus(base, not closed, "calendar", next_open, time.monotonic())


async def _gateway_status(symbol: str, login: int | None) -> MarketStatus | None:
    """问网关这个品种现在能不能开仓。网关不可达、品种读不到、回包不完整都返回 None。
    Ask the gateway; None when unreachable, symbol unknown or the reply is incomplete."""
    base = broker_symbol(symbol.strip().upper())
    data = await gateway_client.get_symbol_sessions(base, login, timeout=GATEWAY_TIMEOUT_SECONDS)
    if not data or not data.get("ok") or "openNow" not in data:
        return None
    next_open = None
    try:
        ts = float(data.get("nextOpenUtc") or 0)
        if ts > 0:
            next_open = datetime.fromtimestamp(ts, timezone.utc)
    except (TypeError, ValueError):
        next_open = None
    trade_mode = None
    try:
        if data.get("tradeMode") is not None:
            trade_mode = int(data["tradeMode"])
    except (TypeError, ValueError):
        trade_mode = None
    session_open = data.get("sessionOpen")
    return MarketStatus(
        base, bool(data["openNow"]), "gateway", next_open, time.monotonic(), trade_mode,
        bool(session_open) if session_open is not None else None,
    )


def _fresh(status: MarketStatus) -> bool:
    return time.monotonic() - status.checked_at < CACHE_TTL_SECONDS and status.minute == _minute()


def _cached(key: str, login: int | None) -> MarketStatus | None:
    """能直接用的缓存。「开市」谁问到的都能用；网关判的「不能交易」取决于那个账号所在的组，只给问的
    那个账号用——以前一个特殊组的账号问一次，全站 30 秒都下不了这个品种（审计 2026-12-25，M6）。
    A usable cached status. "Open" is shared; a gateway "not tradable" depends on the asking account's
    group and only serves that account. One odd group's reply used to block the symbol site-wide."""
    with _lock:
        own = _cache.get((key, login)) if login is not None else None
        shared = _cache.get(key)
    if own is not None and _fresh(own):
        return own
    if shared is None or not _fresh(shared):
        return None
    if shared.open or shared.source != "gateway" or login is None:
        return shared
    return None


def _remember(key: str, login: int | None, status: MarketStatus) -> None:
    with _lock:
        if len(_cache) >= _CACHE_MAX:
            now = time.monotonic()
            for k in [k for k, v in _cache.items() if now - v.checked_at >= CACHE_TTL_SECONDS]:
                del _cache[k]
            while len(_cache) >= _CACHE_MAX:
                del _cache[next(iter(_cache))]
        if login is not None:
            _cache[(key, login)] = status
        # 带账号问到的「不能交易」不写进公用的那份 / an account-specific "closed" stays private
        if login is None or status.open or status.source != "gateway":
            _cache[key] = status


async def market_status_async(symbol: str, login: int | None = None) -> MarketStatus:
    """某品种现在能不能下单（带 30 秒缓存）。网关优先，退回固定周末日历。
    Whether the symbol can be traded now (30s cache): gateway first, calendar fallback."""
    key = broker_symbol(symbol.strip().upper())
    hit = _cached(key, login)
    if hit is not None:
        return hit

    status: MarketStatus | None = None
    try:
        status = await _gateway_status(symbol, login)
    except Exception as e:  # noqa: BLE001 —— 判定出错不能挡下单，退回日历
        logger.warning("读取 %s 交易时段失败，退回周末日历: %s", key, e)
    if status is None:
        status = _calendar_status(symbol)
    _remember(key, login, status)
    return status


def needs_gateway(symbol: str, login: int | None = None) -> bool:
    """接下来判时段会不会去等网关（闸门开着、且 30 秒缓存没有这个品种）。
    Whether the next check will wait on the gateway (gate on, symbol not in the 30s cache)."""
    if not settings.MARKET_HOURS_GATE:
        return False
    return _cached(broker_symbol(symbol.strip().upper()), login) is None


def market_status(symbol: str, login: int | None = None) -> MarketStatus:
    """同步版，供线程池里的下单端点用。主循环排不上（超时）也退回日历，绝不让下单
    端点因为这一步挂住。
    Sync wrapper for the thread-pool order endpoints. A main-loop timeout also falls
    back to the calendar so the order endpoint never hangs on this step."""
    try:
        return gateway_client.run_on_main_loop(
            market_status_async(symbol, login), timeout=GATEWAY_TIMEOUT_SECONDS + 2.0,
        )
    except Exception as e:  # noqa: BLE001
        logger.warning("交易时段判定超时/出错，退回周末日历 %s: %s", symbol, e)
        return _calendar_status(symbol)


def closed_message(status: MarketStatus) -> str:
    """给用户看的休市提示（中 / 英，前端按语言取一半）。
    The user-facing closed message (zh / en; the frontend keeps one half)."""
    if status.next_open_at is not None:
        when = status.next_open_at.astimezone(_DISPLAY_TZ).strftime("%m-%d %H:%M")
        return (
            f"该品种休市中，预计 {when} (UTC+8) 开盘，暂不能下单"
            f" / Market closed for this symbol, reopens around {when} (UTC+8)"
        )
    return "该品种休市中，暂不能下单 / Market closed for this symbol"


def assert_market_open(symbol: str, login: int | None = None) -> None:
    """下单前调用：休市就以 409 拒单。MARKET_HOURS_GATE 关掉时直接放行（单测 / 应急）。
    Call before placing: 409 when closed. Bypassed when MARKET_HOURS_GATE is off."""
    if not settings.MARKET_HOURS_GATE:
        return
    status = market_status(symbol, login)
    if status.open:
        return
    logger.info("休市拒单 %s（%s）", status.symbol, status.source)
    raise HTTPException(status_code=409, detail=closed_message(status))


# MT5 CIMTConSymbol.EnTradeMode 里「只平」的取值 / MT5's TRADE_CLOSEONLY value
TRADE_MODE_CLOSEONLY = 3


def manage_allowed(status: MarketStatus) -> bool:
    """平仓 / 改单 / 改挂单 / 撤挂单（「管理」已有仓位与挂单）此刻能不能发。

    以券商为准，和 MT5 一样：休市（含节假日）时平仓、部分平仓、改单、撤单都不能做。和开仓只差一处：
    「只平」品种在开市时间里不能开新仓，但平仓必须放行。
    Whether a close / modify / pending modify / pending cancel may be sent now. The broker decides, as in
    MT5: nothing passes while closed, holidays included. The one difference from an open is a close-only
    symbol in session, which refuses new positions but must let closes through.
    """
    return in_session(status)


def in_session(status: MarketStatus) -> bool:
    """此刻是不是开市（不管能不能开新仓）。「休市」标记和平仓闸门都看它，以券商为准。
    Whether the market is open now, regardless of whether new positions are allowed. Drives both the
    "closed" label and the manage gate; the broker's own schedule decides."""
    if status.session_open is not None:
        return status.session_open
    return status.open or status.trade_mode == TRADE_MODE_CLOSEONLY


# 刷新「休市」标记的节奏：每分钟整点后 1 秒，时段正是按分钟划分的。
# Label refresh: one second past every minute, since sessions change on minute boundaries.
_LABEL_CONCURRENCY = 4


async def refresh_closed_labels() -> dict[str, bool]:
    """按券商的时段与假日表给全站报价标「休市」（2026-12-26）。行情 EA 只在买卖价为 0 时才报休市，
    本券商休市时价格停住但不清零，圣诞那天全站都显示开市。网关这次没答上来的品种保持原样。
    Label site-wide quotes closed from the broker's sessions and holidays. The feed EA reports closed only
    when prices are zeroed, and this broker freezes them. Symbols the gateway did not answer for are left as is."""
    sem = asyncio.Semaphore(_LABEL_CONCURRENCY)

    async def one(sym: str) -> tuple[str, bool] | None:
        async with sem:
            status = await market_status_async(sym)
        if status.source != "gateway" and status.open:
            return None
        return sym, not in_session(status)

    got = await asyncio.gather(*(one(s) for s in await quotes_store.get_active_symbols_async()))
    labels = dict(x for x in got if x is not None)
    if labels:
        await quotes_store.set_session_closed_async(labels)
    return labels


async def closed_labels_loop() -> None:
    while True:
        loop_health.beat("market_labels")
        try:
            if settings.MARKET_HOURS_GATE:
                await refresh_closed_labels()
        except Exception:  # noqa: BLE001 —— 标记刷新失败下一分钟再来 / retried next minute
            logger.warning("刷新休市标记失败", exc_info=True)
        await asyncio.sleep(61 - time.time() % 60)


def closed_for_manage(symbol: str | None, login: int | None = None) -> MarketStatus | None:
    """休市时返回该品种的状态（调用方据此拒单），能发或判不了返回 None。
    MARKET_HOURS_GATE 关掉、品种为空时一律 None。
    The closed status when a manage action must not be sent now, else None (also
    when MARKET_HOURS_GATE is off or the symbol is empty)."""
    if not settings.MARKET_HOURS_GATE or not symbol:
        return None
    status = market_status(symbol, login)
    if manage_allowed(status):
        return None
    return status


def assert_market_open_for_manage(symbol: str | None, login: int | None = None) -> None:
    """平仓 / 改单 / 撤单前调用：休市以 409 拒，文案与开仓同一句（closed_message）。
    休市时发出的 dealer 请求同样会被 MT5 挂成删不掉的「request adding」。
    Call before a close / modify / cancel: 409 when closed, with the same message as
    an open. A dealer request sent into a closed session is parked the same way."""
    status = closed_for_manage(symbol, login)
    if status is None:
        return
    logger.info("休市拒绝平仓 / 改单 %s（%s）", status.symbol, status.source)
    raise HTTPException(status_code=409, detail=closed_message(status))


def serialize(status: MarketStatus) -> dict:
    return {
        "symbol": status.symbol,
        "open": status.open,
        "source": status.source,
        "nextOpenAt": status.next_open_at.isoformat() if status.next_open_at else None,
    }
