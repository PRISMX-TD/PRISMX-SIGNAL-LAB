"""策略端点的按用户限流、并发闸门、成本上限与结果缓存。

与 core/rate_limit.py 的分工：那个限流器按 IP，服务于登录/下单等端点；这里按
用户 ID，服务于回测这类"一次请求就能占满 CPU"的端点。并发闸门沿用
rate_limit.is_login_locked 所示的进程内状态模式——单实例部署适用，多实例需换
Redis。

Per-user rate limiting, a concurrency gate, cost caps and result caching for the
strategy endpoints. Division of labour with core/rate_limit.py: that limiter is
IP-keyed and serves login/order endpoints; this one is user-keyed and serves
endpoints where a single request can saturate a core. The gate uses the same
in-process state pattern as rate_limit.is_login_locked — fine for a single
instance, needs Redis for several.
"""
import hashlib
import json
import threading
import time
import uuid
from contextlib import contextmanager

from slowapi import Limiter

from app.core.config import settings
from app.core.rate_limit import client_ip_key, limiter_options
from app.core.security import decode_access_token
from app.services import shared_state


def user_rate_key(request) -> str:
    """限流 key：优先 JWT 里的用户 ID，取不到回落到 IP。

    回落而不是拒绝：key_func 在依赖注入之前运行，此时"未登录"与"token 无效"
    分不开，而真正的鉴权在端点依赖里会照常返回 401。前缀区分两个命名空间，
    避免用户 ID 与 IP 字符串意外相等。

    The limiter key: the JWT's user id when available, otherwise the IP. Falling
    back rather than rejecting, because key_func runs before dependency
    injection — "not logged in" and "invalid token" are indistinguishable here,
    and real auth still returns 401 from the endpoint's dependency. The prefixes
    keep the two namespaces from colliding.

    回落的 IP 与 rate_limit.limiter 同一口径（client_ip_key：IPv6 按 /64 分桶），否则一台
    IPv6 主机换个地址后缀就是一个全新的计数器。
    The IP fallback uses rate_limit's client_ip_key (IPv6 bucketed by /64); otherwise one
    IPv6 host gets a fresh counter per address suffix.
    """
    auth = request.headers.get("Authorization") or ""
    parts = auth.split(None, 1)
    if len(parts) == 2 and parts[0].lower() == "bearer":
        user_id = decode_access_token(parts[1].strip())
        if user_id:
            return f"user:{user_id}"
    return f"ip:{client_ip_key(request)}"


# 独立的 Limiter 实例：与 rate_limit.limiter 的 key_func 不同，不能共用。
# 两个实例各自记账，互不影响。
#
# 存储后端与 rate_limit.limiter 同源（shared_state.redis_url()）。原来这里连
# storage_uri 参数都没写，意味着按用户的限流**永远**是进程内的：多 worker 下回测
# 6/min+60/h 这类"一次请求就能占满一个核"的闸门按 worker 数等比稀释，而 config.py
# 的多 worker 闸门只看 REDIS_URL 配没配，不会发现。
#
# A separate Limiter instance: its key_func differs from rate_limit.limiter's, so
# they can't be shared. Each keeps its own counters. The storage comes from the
# same place as rate_limit.limiter (shared_state.redis_url()); this call used to
# pass no storage_uri at all, which made the per-user limits permanently
# per-process — the backtest caps (6/min + 60/h on requests that can saturate a
# core) divided by the worker count, with config.py's multi-worker gate none the
# wiser because it only checks whether REDIS_URL is set.
# Redis 故障的处理参数与 rate_limit.limiter 共用（内存兜底 + 连接超时，见 limiter_options）。
# Redis-failure options are shared with rate_limit.limiter (see limiter_options).
user_limiter = Limiter(
    key_func=user_rate_key,
    storage_uri=shared_state.redis_url() or None,
    **limiter_options(),
)


class BacktestBusy(Exception):
    """该用户已有一个回测在执行 / this user already has a backtest running."""


# 闸门状态在 services/shared_state：配了 REDIS_URL 是全体 worker 共享的锁，没配是
# 进程内。锁带 10 分钟过期，进程被杀时不会把这个用户永远卡在"回测中"。
# The gate lives in services/shared_state: a shared lock across workers with
# REDIS_URL, in-process otherwise. 10-minute expiry so a killed process can't
# leave a user stuck "busy" forever.
BACKTEST_GATE_TTL_SECONDS = 600


@contextmanager
def backtest_gate(user_id: str):
    """同一用户同时只允许一个回测执行，第二个直接拒绝而不是排队。

    这一层是关键：纯速率限制无法阻止单次请求长时间占满 CPU，而排队只会把
    等待转移到连接上（生产为 2 核单进程，排队等于让整个进程更久地被拖住）。

    One backtest per user at a time; a second is rejected outright rather than
    queued. This layer is the important one — rate limits can't stop a single
    request from saturating a core for a long time, and queueing would just move
    the wait onto held connections (production is 2 cores, single process, so a
    queue means the whole process stays bogged down longer).
    """
    from app.services import shared_state

    # 持有者标识每次调用都不同：同一 worker 内同一用户的第二个并发回测也必须被拒，
    # 不能因为"同一进程"就被当成续期。
    # A fresh owner token per call: a second concurrent backtest for the same user
    # on the same worker must be refused too, not treated as a lock renewal.
    owner = f"{shared_state.WORKER_ID}:{uuid.uuid4().hex}"   # time_ns 在 Windows 上粒度 15ms，会撞 / time_ns is too coarse on Windows
    if not shared_state.try_lock(f"backtest:{user_id}", BACKTEST_GATE_TTL_SECONDS, owner=owner):
        raise BacktestBusy(user_id)
    try:
        yield
    finally:
        shared_state.release_lock(f"backtest:{user_id}", owner=owner)


def cost_units(bars: int, conditions: int) -> int:
    """单次回测的工作量度量：bars 数 × 规则条件数。
    A backtest's workload measure: bars x rule conditions."""
    return int(bars) * max(1, int(conditions))


def assert_within_cost_cap(bars: int, conditions: int) -> None:
    """超出成本上限抛 ValueError（调用方转 400）。
    Raise ValueError past the cost cap; the caller turns it into a 400."""
    units = cost_units(bars, conditions)
    cap = settings.MAX_BACKTEST_COST_UNITS
    if units > cap:
        raise ValueError(
            f"回测规模过大：{bars} 根 × {conditions} 个条件 = {units}，上限 {cap}。"
            f"请减少天数或条件数 / backtest too large: {units} units exceeds the cap of {cap}"
        )


def cache_key(
    rules: dict, symbol: str, interval: str, days: int, costs_version: str,
    extra: dict | None = None,
) -> str:
    """结果缓存 key。规则用 sort_keys 的 JSON 哈希，使等价 AST（键序不同）命中
    同一条缓存；成本版本进 key，管理员改成本后旧缓存自然失效。
    Cache key. Rules are hashed as sort_keys JSON so equivalent ASTs with
    different key order share an entry; the cost version is part of the key so
    an admin's cost edit invalidates stale entries on its own."""
    blob = json.dumps(
        {
            "rules": rules,
            "symbol": symbol.upper(),
            "interval": interval,
            "days": days,
            "costs": costs_version,
            "extra": extra or {},
        },
        ensure_ascii=False,
        sort_keys=True,
    )
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


_cache_lock = threading.Lock()
_cache: dict[str, tuple[float, dict, int]] = {}
# 缓存总字节上限（按 JSON 长度估，内存里大约是它的几倍）：只限 64 条的话，几十份带全部成交明细的
# 结果就能占掉几百 MB。单份超过四分之一上限的不缓存。
# Byte cap for the cache (by JSON length; in memory it's a few times that). With only an entry cap,
# a few dozen results with full trade lists took hundreds of MB. Entries over a quarter aren't cached.
BACKTEST_CACHE_MAX_BYTES = 16 * 1024 * 1024


def cache_get(key: str) -> dict | None:
    with _cache_lock:
        entry = _cache.get(key)
        if entry is None:
            return None
        stored_at, value, _size = entry
        if time.time() - stored_at >= settings.BACKTEST_CACHE_TTL_SECONDS:
            _cache.pop(key, None)
            return None
        return value


def cache_put(key: str, value: dict) -> None:
    size = len(json.dumps(value, default=str))
    if size > BACKTEST_CACHE_MAX_BYTES // 4:
        return
    now = time.time()
    with _cache_lock:
        _cache.pop(key, None)
        for k in [k for k, e in _cache.items() if now - e[0] >= settings.BACKTEST_CACHE_TTL_SECONDS]:
            del _cache[k]
        while _cache and sum(e[2] for e in _cache.values()) + size > BACKTEST_CACHE_MAX_BYTES:
            _cache.pop(next(iter(_cache)), None)
        # 满了先淘汰最早写入的一条。dict 保留插入顺序，因此 next(iter(...)) 就是
        # 最旧的 key，不需要额外的 LRU 结构。
        # Evict the oldest entry when full. dict preserves insertion order, so
        # next(iter(...)) is the oldest key — no separate LRU structure needed.
        while len(_cache) >= settings.BACKTEST_CACHE_MAX_ENTRIES:
            _cache.pop(next(iter(_cache)), None)
        _cache[key] = (now, value, size)
