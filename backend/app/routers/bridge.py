"""桥接程序路由：Python 桌面程序通过 REST + API Token 上报多账号并执行指令。
Bridge router: the Python desktop app reports multiple MT5 accounts and
executes order commands via REST + API token.
"""
import hashlib
import logging
import math
import time
from datetime import datetime, timedelta, timezone
from threading import Lock
from typing import Annotated, Any, Literal

from fastapi import APIRouter, BackgroundTasks, Depends, Header, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, PlainValidator, ValidationError, field_validator, model_validator
from sqlalchemy import inspect as sa_inspect
from sqlalchemy import case, func, or_
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.core.config import settings
from app.core.database import SessionLocal, get_db, release_connection
from app.core.rate_limit import client_ip_key, hit_limit, limit_exhausted
from app.core.security import authenticate_api_token, hash_api_token
from app.models import ClosedTrade, MT5Account, Order, Signal, User
from app.services.order_payload import (
    OPENED_POSITION,
    conditional_order_update,
    is_reverse_order,
    is_stale_pending,
    order_source_tag,
    order_update_payload,
    void_stale_order_if_pending,
)
from app.schemas import LOGIN_PATTERN, SUFFIX_PATTERN, AccountSuffixRequest, MT5AccountOut
from app.services.auto_manage import AUTO_PREFIX, evaluate_positions
from app.services.connection_manager import manager
from app.services.closed_trade_store import (
    leg_profit_plausible, logins_needing_backfill, platform_position_facts, upsert_leg,
)
from app.services.deps import ONLINE_WINDOW, disabled_account_error, get_current_user, is_account_online
from app.services.gateway_binding import (
    bind_event_data, gateway_first, gateway_logins_ever, is_removed, is_revoked, log_unbind, mark_removed, not_removed,
    restore_removed,
)
from app.services.open_account import agent_open_account_url
from app.services.plans import max_mt5_accounts, plan_slot_rows, shown_account_limit
from app.services.push_dispatch import (
    EVENT_BRIDGE_OFFLINE,
    EVENT_ORDER_FILLED,
    EVENT_ORDER_REJECTED,
    dispatch_event_push_async,
)
from app.services import activity_log, bridge_version_check, bridge_wake, close_all, shared_state
from app.services.account_type import SOURCE_SELF, apply_self_reported, classify_account_with_source
from app.services.gateway_execute import (
    CORRECTABLE_STATUSES,
    correction_note,
    correction_snapshot,
    record_correction,
)
from app.services.settings_store import (
    get_account_type_settings,
    get_broker_settings,
    server_matches_broker,
)
from app.services.symbol_aliases import broker_symbol, display_symbol
from app.services.symbol_availability import blocked_symbols
from app.services.shared_cache import BRIDGE_AUTH_VERSION
from app.services.trade_performance import invalidate_trade_caches, known_position_ids, mark_positions_seen

logger = logging.getLogger("prismx.bridge")

router = APIRouter(prefix="/bridge", tags=["bridge"])

# user_id -> 上次推送给前端的在线账号集合。桥接每 1.5 秒轮询一次，
# 状态没变化就不再重复推 ACCOUNTS_STATUS，避免无意义的 WS 流量。
# 该状态同时被 bridge_poll 与 offline_monitor_loop 使用（单事件循环内串行访问）。
# user_id -> last ACCOUNTS_STATUS pushed to clients. The bridge polls every
# 1.5s; skip the push when nothing changed to avoid useless WS traffic. Shared
# by bridge_poll and offline_monitor_loop (accessed serially on one event loop).
_last_pushed_online: dict[str, set[str]] = {}

# user_id -> 上次推送的账号余额 {login: balance}。
#
# 余额只在出入金和平仓结算时变，属于低频事件，但变化必须尽快让前端知道：
# 账户卡片的净值 = 余额 + 浮动盈亏，浮盈已经随持仓每 1.5 秒推送，余额若还要等
# 前端 5 秒轮询，平仓瞬间净值就会用"新浮盈 + 旧余额"算，短时间显示一个错数。
#
# 这里只存余额不存净值：净值由前端自己用余额加浮盈算，本就不需要推。
# user_id -> last pushed balances {login: balance}. Balance only moves on
# deposits/withdrawals and close settlements, but the change must reach the
# frontend promptly: the card's equity is balance + floating P/L, and since
# floating P/L already streams every 1.5s, a stale balance would briefly render
# "new floating P/L + old balance". Only balance is tracked; equity is derived
# frontend-side.
_last_pushed_balances: dict[str, dict[str, float]] = {}

# 上面两份去重状态的「最近一次被用到」时刻（monotonic），按用户记。
# _forget_idle_users 只在领导 worker 的 offline_monitor_loop 里跑；其余 worker 只经
# bridge_poll 写入、从不清理——条目只增不减，换主后还会拿着很久以前的旧状态。所以每个
# worker 在写入时顺带按空闲时长清一次（PUSH_STATE_IDLE_TTL，最多每 PUSH_STATE_PRUNE_EVERY
# 秒一趟）。被清掉的用户再出现就当首次观测，照常推一次完整状态，与 _forget_idle_users 同理。
# Last-use time per user for the two de-dup maps. _forget_idle_users runs only on
# the leader, so on every other worker (written via bridge_poll) the maps only grew
# and kept stale state across leader changes. Each worker now prunes idle users as
# it writes; a pruned user that reappears gets a full first-observation push.
_push_state_touched: dict[str, float] = {}
_push_state_pruned_at = {"at": 0.0}
PUSH_STATE_IDLE_TTL = 30 * 60
PUSH_STATE_PRUNE_EVERY = 60.0

# user_id -> {login: 最近一次由 gateway 慢拍报来该余额的时刻}。gateway 余额只由领导
# worker 写进 _last_pushed_balances；本 worker 失去领导权（或那个账号不再被轮询）后，
# 这份余额就不再更新，可 bridge_poll 每次合并时还会把它带上推给前端——换主后推出去的
# 就是几分钟、几小时前的旧余额。超过 GATEWAY_BALANCE_STALE_SECONDS 没被刷新的 gateway
# 余额不再参与合并。gateway 慢拍 2 秒一拍、每拍都会报一次在看用户的全部余额。
# user_id -> {login: when the gateway tick last reported it}. Gateway balances are
# written only by the leader; after losing leadership they freeze, yet bridge_poll
# kept merging them into pushes. Gateway balances not refreshed within
# GATEWAY_BALANCE_STALE_SECONDS are left out of the merge.
_gateway_balance_seen: dict[str, dict[str, float]] = {}
GATEWAY_BALANCE_STALE_SECONDS = 120.0


def _touch_push_state(user_id: str) -> None:
    """记一次使用，并按需清理空闲用户的去重状态（每个 worker 都跑）。
    Record a use and, at most once a minute, prune idle users (on every worker)."""
    now = time.monotonic()
    _push_state_touched[user_id] = now
    if now - _push_state_pruned_at["at"] < PUSH_STATE_PRUNE_EVERY:
        return
    _push_state_pruned_at["at"] = now
    for uid in set(_push_state_touched) | set(_last_pushed_online) | set(_last_pushed_balances):
        touched = _push_state_touched.get(uid)
        if touched is None:
            # 没有使用记录的旧条目（升级前写入）：从现在起计时。/ start the clock now
            _push_state_touched[uid] = now
            continue
        if now - touched >= PUSH_STATE_IDLE_TTL:
            _push_state_touched.pop(uid, None)
            _last_pushed_online.pop(uid, None)
            _last_pushed_balances.pop(uid, None)
            _gateway_balance_seen.pop(uid, None)


def _drop_stale_gateway_balances(user_id: str, balances: dict[str, float] | None) -> dict[str, float]:
    """去掉本 worker 上已过期的 gateway 余额（见 _gateway_balance_seen）。
    Remove gateway balances this worker hasn't seen refreshed recently."""
    if not balances:
        return {}
    seen = _gateway_balance_seen.get(user_id)
    if not seen:
        return dict(balances)
    now = time.monotonic()
    stale = {lg for lg, at in seen.items() if now - at > GATEWAY_BALANCE_STALE_SECONDS}
    if not stale:
        return dict(balances)
    for lg in stale:
        seen.pop(lg, None)
    if not seen:
        _gateway_balance_seen.pop(user_id, None)
    return {lg: v for lg, v in balances.items() if lg not in stale}


def _forget_idle_users(online_users: set[str], connected_users: set[str]) -> None:
    """丢弃既无在线账号、又无 WS 连接的用户的推送去重状态。

    Drop push de-duplication state for users with neither online accounts nor a
    live WS connection.

    这两个字典是模块级的，只增不减：用户来过一次就留下条目，长期运行会一直涨。
    单条很小，但没有任何机制会把它删掉。

    两个条件必须同时满足才丢：
      · 无在线账号 —— 桥接已停，不会再有余额上报；
      · 无 WS 连接 —— 没人在看，丢了也不会漏推。
    只看其一都不安全：账号离线但页面还开着时，状态得留着，否则桥接一恢复就会
    因为"没有上次记录"而重推一遍；反之页面关了但桥接还在跑，也同理。

    重新出现的用户会被当作首次观测，照常收到一次完整推送，所以丢弃是安全的。

    Both conditions must hold: no online accounts (the bridge stopped, so no
    further balance reports) and no WS connection (nobody is watching, so
    dropping can't miss a push). Either alone is unsafe — with the page still
    open the state must persist, or the bridge coming back would re-push
    everything as if never seen. Users that reappear are treated as a first
    observation and get a full push, so dropping is safe.

    connected_users 由调用方在协程里用 `manager.connected_user_ids_async()` 取好再传进来：
    配了 Redis 时在线名单是一次网络往返，这里若自己调同步的 `connected_user_ids()`，
    offline_monitor_loop 每 2 秒就会在事件循环上同步等一次（最坏 socket_timeout 2 秒）。
    connected_users is fetched by the caller via `connected_user_ids_async()`:
    with Redis the roster is a network round-trip, and calling the sync
    `connected_user_ids()` here would block the event loop every 2s.
    """
    for uid in set(_last_pushed_online) | set(_last_pushed_balances):
        if uid not in online_users and uid not in connected_users:
            _last_pushed_online.pop(uid, None)
            _last_pushed_balances.pop(uid, None)
            _push_state_touched.pop(uid, None)
            _gateway_balance_seen.pop(uid, None)


async def push_balances_if_changed(user_id: str, balances: dict[str, float]) -> None:
    """只在余额变化时推送 ACCOUNTS_STATUS，不参与在线状态判定。

    Push ACCOUNTS_STATUS on balance changes only, without touching liveness.

    给 gateway 轮询用。gateway 账号没有心跳（在线与否取决于 gateway 服务本身），
    绝不能让它写 _last_pushed_online：那份状态由 bridge_poll 和 offline_monitor_loop
    按心跳维护，被 gateway 掺一脚会让 bridge 账号的在线状态每两秒抖动一次。
    所以这里把在线集合原样带回，只比对余额。

    Used by the gateway poller. Gateway accounts have no heartbeat, so this must
    never write _last_pushed_online — that state is maintained from heartbeats by
    bridge_poll and offline_monitor_loop, and letting the gateway interfere would
    make bridge accounts flap every two seconds. The online set is echoed back
    unchanged; only balances are compared.
    """
    _touch_push_state(user_id)
    now = time.monotonic()
    seen = _gateway_balance_seen.setdefault(user_id, {})
    for lg in balances:
        seen[lg] = now
    previous = _last_pushed_balances.get(user_id)
    # 合并而非替换：一个用户可能同时有 bridge 和 gateway 账号，各自只知道自己
    # 那部分余额，直接覆盖会把对方的抹掉。
    # Merge rather than replace: a user may have both bridge and gateway accounts,
    # and each side only knows its own balances.
    merged = {**_drop_stale_gateway_balances(user_id, previous), **balances}
    if previous == merged:
        return
    _last_pushed_balances[user_id] = merged
    await manager.push_to_client(
        user_id,
        {
            "type": "ACCOUNTS_STATUS",
            "data": {
                "onlineLogins": sorted(_last_pushed_online.get(user_id, set())),
                "balances": merged,
            },
        },
    )


async def _push_accounts_status_if_changed(
    user_id: str, online: set[str], balances: dict[str, float] | None = None
) -> None:
    """在线账号集合或余额发生变化时推送 ACCOUNTS_STATUS；若从"有账号在线"变为
    "全部离线"，额外触发一次 bridge_offline 事件通知（若用户已开启）。

    Push ACCOUNTS_STATUS when the online-login set or any balance changed; if
    the transition is from "some accounts online" to "all offline", also fire
    a bridge_offline event notification (if the user has it enabled).
    """
    previous = _last_pushed_online.get(user_id)
    # 余额单独比对：在线集合往往一整天不变，只看它会把出入金和平仓结算的
    # 余额变化整个漏掉。
    # Compare balances separately: the online set often stays unchanged all day,
    # so keying only on it would miss every balance change.
    # 合并而非替换：同一用户的 gateway 账号余额由 push_balances_if_changed 写入，
    # 直接覆盖会把它们抹掉，前端那些账号的余额就会跳回旧值。
    # Merge rather than replace: this user's gateway balances are written by
    # push_balances_if_changed, and overwriting would wipe them.
    _touch_push_state(user_id)
    previous_balances = _last_pushed_balances.get(user_id)
    # 本 worker 上已过期的 gateway 余额不参与合并（见 _gateway_balance_seen）。
    # Stale gateway balances on this worker are left out (see _gateway_balance_seen).
    balances = {**_drop_stale_gateway_balances(user_id, previous_balances), **(balances or {})}
    balance_changed = previous_balances != balances
    if previous == online and not balance_changed:
        return
    _last_pushed_online[user_id] = online
    _last_pushed_balances[user_id] = balances
    # 只有"以前确实在线过、现在变空"才算真正的断线；previous 为 None 只是
    # 第一次观测到这个用户（比如刚启动服务、或用户从未连接过），不是真的
    # 从在线掉线，不该触发"离线"提醒。
    # Only "was previously online, now empty" counts as a real disconnect;
    # previous being None just means this is the first observation of this
    # user (e.g. right after the service starts, or they've never connected)
    # — not an actual online-to-offline transition, so it shouldn't fire an
    # "offline" alert.
    if previous and not online:
        await dispatch_event_push_async(
            user_id, EVENT_BRIDGE_OFFLINE,
            "PRISMX Bridge 已离线",
            "检测到你的 MT5 桥接程序已断开连接，新信号将无法自动下单执行。",
        )
    # 带上余额，前端就能直接就地更新，不必再为此拉一次 /bridge/accounts。
    # Ship balances so the frontend can update in place instead of refetching.
    await manager.push_to_client(
        user_id,
        {
            "type": "ACCOUNTS_STATUS",
            "data": {"onlineLogins": sorted(online), "balances": balances},
        },
    )


def get_bridge_user(
    x_api_token: str | None = Header(default=None),
    db: Session = Depends(get_db),
    request: Request = None,
) -> User:
    """通过 API Token 鉴权桥接程序 / authenticate bridge app by API token.

    鉴权失败按来源 IP 计数（BRIDGE_AUTH_FAIL_RATE），超了 429。命中正向缓存的有效 Token
    完全不看这只桶；没命中时，已经把失败额度用光的来源先挡在查库之前——否则换着花样发
    不同的假 Token，每个请求仍要一次 SELECT。`request` 可空只为直接调用本函数的老测试。
    Failed auth is counted per source IP (BRIDGE_AUTH_FAIL_RATE) and answered 429 once
    over. A valid token already in the positive cache never looks at that bucket; on a
    miss, a source that has used up its failure budget is refused *before* the DB lookup,
    or rotating fake tokens would still cost one SELECT each. `request` may be None only
    for older tests that call this function directly."""
    # 桥接停用：桥接程序的接口全靠本函数鉴权，在这里挡就全挡住，且不查库。用 503 不用 403——桥接程序
    # 见到 403 会叫用户检查 Token，而且不退避；见到 503 会说明与 Token 无关并放慢重试。
    # Bridge switched off: every bridge-program endpoint authenticates here, so this closes them all
    # without touching the DB. 503, not 403: the program answers 403 with "check your token" and no backoff.
    if not settings.BRIDGE_ENABLED:
        raise HTTPException(
            status_code=503,
            detail="桥接暂停使用 / Bridge connections are paused",
            headers={"Retry-After": "300"},
        )
    ip = client_ip_key(request) if request is not None else None
    user = _cached_bridge_user(x_api_token)
    if user is None:
        if ip is not None and limit_exhausted(BRIDGE_AUTH_FAIL_RATE, "bridge:auth:fail", ip):
            raise HTTPException(status_code=429, detail="请求过于频繁 / Too many requests")
        user = _authenticate_cached(db, x_api_token)
    if not user:
        if ip is not None and not hit_limit(BRIDGE_AUTH_FAIL_RATE, "bridge:auth:fail", ip):
            raise HTTPException(status_code=429, detail="请求过于频繁 / Too many requests")
        raise HTTPException(status_code=401, detail="API Token 无效 / Invalid API token")
    # 账号停用闸门：与 JWT 路径（deps.get_current_user）同一判定、同样 403 与原因。
    # 桥接不走 get_current_user，这里不挡的话，被停用的人桥接照常上报、照常领单下单。
    # 缓存命中也要过这一道：管理员停用 / 恢复时会换 BRIDGE_AUTH_VERSION，缓存里的
    # 旧实例（disabled_at 还是装载时的值）在所有 worker 上最迟约 1 秒被当未命中回库。
    # The disabled-account gate, identical to the JWT path (403 + reason). The
    # bridge never goes through get_current_user, so without this a disabled user
    # keeps reporting and executing orders. Admin disable/enable bumps
    # BRIDGE_AUTH_VERSION, so stale cached instances are reloaded within ~1s.
    if user.disabled_at is not None:
        raise disabled_account_error(user)
    if not _bridge_rate_ok(user.id):
        raise HTTPException(status_code=429, detail="请求过于频繁 / Too many requests")
    return user


# 每个用户每分钟最多多少个桥接请求（每个 worker 各算各的）。正常桥接一秒 3~4 个，一键平仓时一阵
# 十几个；以前不限，一个免费号就能把数据库连接占满（审计 2026-12-25，H9）。计数放在进程内：桥接
# 请求太密，不值得每个都多一次 Redis 往返。同时在处理的请求数另在 core/admission 里限。
# Bridge requests per user per minute, per worker. A real bridge sends 3-4 a second with short bursts
# on close-all; unlimited, one free account could exhaust the DB pool. In-process on purpose: these
# requests are too frequent to pay a Redis round trip each. In-flight requests are capped in admission.
BRIDGE_USER_RATE_PER_MINUTE = 1200
_bridge_rate: dict[str, list] = {}
_bridge_rate_lock = Lock()


def _bridge_rate_ok(user_id: str) -> bool:
    minute = int(time.monotonic() // 60)
    with _bridge_rate_lock:
        entry = _bridge_rate.get(user_id)
        if entry is None or entry[0] != minute:
            if len(_bridge_rate) > 20000:
                for k in [k for k, v in _bridge_rate.items() if v[0] != minute]:
                    del _bridge_rate[k]
            _bridge_rate[user_id] = [minute, 1]
            return True
        entry[1] += 1
        return entry[1] <= BRIDGE_USER_RATE_PER_MINUTE


# ---------- Token 鉴权缓存 / API-token auth cache ----------
# 桥接每秒发多个请求，每个请求都要查库做 Token 鉴权，是最重复的一笔 DB 开销。
# 这里按 token 哈希缓存已鉴权用户一小段时间（TTL 秒级），命中即跳过查库。
# 代价：用户等级变更 / Token 撤销最多延迟 TTL 秒生效——对高频轮询完全可接受。
# 缓存的是 ORM 实例，跨请求复用有个硬性前提：它必须已脱离会话且所有列都已加载
# （见 _authenticate_cached 里的 expunge 与 _cached_user_usable）。
# The bridge fires several requests per second and each re-queries the DB just
# to authenticate its token — the single most repeated DB cost. Cache the
# authenticated user per token-hash for a few seconds; on a hit we skip the DB
# query. Cost: a plan change / token revocation takes at most TTL seconds to
# apply — fine for high-frequency polling. Reusing an ORM instance across
# requests has one hard requirement: it must be detached with every column
# loaded (see the expunge in _authenticate_cached and _cached_user_usable).
_AUTH_CACHE_TTL = 10.0  # 秒 / seconds
# 值：(过期时刻, 用户, 装载时的共享版本号) / (expiry, user, shared version at load time)
_auth_cache: dict[str, tuple[float, User, str | None]] = {}
_auth_cache_lock = Lock()
# 多 worker 下的 Token 失效：重置 Token 的请求只落在一个 worker 上，只清本进程的
# 缓存的话，别的 worker 还会按旧条目再放行旧 Token 最多 TTL 秒。所以失效时同时
# 换掉这个共享版本号，各 worker 命中缓存前比对它（本地缓存 1 秒），版本一变就
# 整体当未命中、回库重新鉴权——旧 Token 在所有 worker 上最迟约 1 秒被拒。
# 按整体版本而不是按单个哈希失效：重置是罕见操作，偶尔让全部缓存回源一次的代价
# 远小于每个桥接请求都去 Redis 查一次「这个哈希有没有被吊销」。
# Redis 不可用时退回原行为（仅本进程立即失效，其它 worker 按 TTL）。
# Multi-worker token revocation: the reset request lands on one worker, and
# clearing only that process's cache would let the other workers keep
# accepting the old token for up to the TTL. The invalidation therefore also
# replaces this shared version, which every worker checks (cached locally for
# 1s) before trusting a hit — on a change every entry counts as a miss and is
# re-authenticated against the DB, so the old token is refused everywhere
# within ~1s. A whole-cache version rather than a per-hash check: resets are
# rare, and an occasional full reload is far cheaper than a Redis lookup on
# every bridge request. Without Redis the old behaviour stands (this process
# immediately, others by TTL).
_auth_version = BRIDGE_AUTH_VERSION

# ---------- 否定缓存 / negative auth cache ----------
# 正向缓存只记「认得的」Token；不认识的 Token 以前每个请求都要一次 SELECT——一个拿着过期 /
# 编造 Token 的客户端（或故意刷的人）每秒好几次打到库上。这里把「查无此人」也记一小会儿：
# 键同样是 Token 的 SHA-256，值是 (过期时刻, 装载时的共享版本号)。有上限、满了踢最旧的，
# 刷大量不同 Token 撑不爆内存（那条路另由 get_bridge_user 的按 IP 失败限流管）。
# 有效 Token 绝不会被它挡住：任何新 Token 落库（/ea/token/reset、改密 / 重置密码的
# rotate_api_token）之后都会调 invalidate_auth_cache_for_hash——它清空本进程的否定缓存并换
# 共享版本号，其它 worker 上的否定条目按版本不符当未命中；就算有哪条路径没调，最迟也就
# TTL（60 秒）。新 Token 本身是 256 位随机数，事先被人撞进否定缓存的概率可以忽略。
# The positive cache only remembers known tokens; an unknown one used to cost a SELECT
# per request — a client holding a stale or made-up token (or someone doing it on
# purpose) hits the DB several times a second. Remember "no such token" briefly too:
# same SHA-256 key, value (expiry, shared version at load time). Bounded with
# oldest-first eviction so a spray of distinct tokens can't grow it without limit (that
# path is also covered by get_bridge_user's per-IP failure limit). A valid token is never
# blocked by it: every path that stores a new token (/ea/token/reset, rotate_api_token on
# password change / reset) calls invalidate_auth_cache_for_hash, which clears this
# process's negative cache and bumps the shared version so other workers treat their
# entries as misses; a path that forgot would still wait at most the TTL (60s). New tokens
# are 256-bit random, so one being pre-seeded here is negligible.
_AUTH_NEGATIVE_TTL = 60.0  # 秒 / seconds
_AUTH_NEGATIVE_MAX = 4096
_auth_negative_cache: dict[str, tuple[float, str | None]] = {}

# 桥接鉴权失败的按 IP 额度。真桥接拿着过期 Token 时大约每秒 2~3 个请求（状态 + 报价线程）
# 都会失败，这个数要留足余量：只有每秒 10 个以上的失败才会被 429。
# Per-IP budget for failed bridge auth. A real bridge holding a stale token fails ~2-3
# requests a second (status loop + quote thread), so this leaves ample headroom: only
# more than ~10 failures a second get 429s.
BRIDGE_AUTH_FAIL_RATE = "600/minute"


def invalidate_auth_cache_for_hash(token_hash: str | None) -> None:
    """按 token 哈希清除鉴权缓存条目。Token 重置时调用，让旧 Token 立即失效，
    不再有"重置后旧 Token 仍能用最多 TTL 秒"的窗口——重置本就是为了封掉一个
    可能已泄露的 Token，这个窗口必须归零。数据库里存的 user.api_token 就是
    Token 的 SHA-256 哈希，与本缓存的键完全一致，所以传旧的哈希即可精确命中。
    Drop a token-hash entry from the auth cache. Called on token reset so the old
    token stops working immediately, closing the "old token still valid for up to
    TTL seconds after reset" window — resetting exists precisely to kill a
    possibly-leaked token, so that window must be zero. The stored
    user.api_token is the token's SHA-256 hash, identical to this cache's key, so
    passing the old hash targets the exact entry."""
    if not token_hash:
        return
    with _auth_cache_lock:
        _auth_cache.pop(token_hash, None)
        # 刚落库的新 Token 可能正好在否定缓存里（极不可能，但不能赌）：本进程整个清掉，
        # 其它 worker 靠下面的版本号。/ The freshly stored token could sit in the negative
        # cache; clear it here, other workers follow the version bump below.
        _auth_negative_cache.clear()
    # 调用方已 commit（新哈希已落库）之后才换版本号：拿到新版本号的 worker，
    # 回库时一定读到新哈希。/ Bumped after the caller's commit, so any worker
    # holding the new version re-reads the new hash.
    _auth_version.bump()


def _cached_user_usable(user: User) -> bool:
    """缓存实例是否还能安全读属性：必须是"游离且未过期"。
    Whether a cached instance is still safe to read: detached AND not expired.

    过期实例读任意一列都会触发一次刷新，而它已经没有会话可用，直接抛
    DetachedInstanceError。仍绑在某个会话上的实例同样不安全——那个会话属于
    另一个请求，随时可能提交（进而过期它）或被关闭。两种情况都当缓存未命中
    处理，回落到查库重新鉴权，代价只是一次 SELECT。
    Reading any column of an expired instance triggers a refresh, and with no
    session left that raises DetachedInstanceError. An instance still bound to a
    session is equally unsafe — that session belongs to another request and may
    commit (expiring it) or close at any moment. Both cases are treated as a
    cache miss and fall back to a DB lookup, costing just one SELECT.
    """
    state = sa_inspect(user)
    return state.session is None and not state.expired


def _version_stale(entry_ver: str | None, ver: str | None) -> bool:
    return ver is not None and entry_ver is not None and ver != entry_ver


def _cached_bridge_user(x_api_token: str | None) -> User | None:
    """只看正向缓存、不碰数据库：命中且仍可用就返回用户，否则 None。
    Positive-cache lookup only, never the DB: the user on a usable hit, else None."""
    if not x_api_token:
        return None
    hit = _auth_cache.get(hash_api_token(x_api_token))
    if (
        hit is not None
        and hit[0] > time.monotonic()
        and not _version_stale(hit[2], _auth_version.current())
        and _cached_user_usable(hit[1])
    ):
        return hit[1]
    return None


def _remember_unknown(key: str, now: float, ver: str | None) -> None:
    """把一个查无此人的 Token 哈希记进否定缓存；满了先清过期项，仍满就按插入顺序踢最旧的。
    Record an unknown token hash; when full, prune expired entries, then evict the oldest."""
    with _auth_cache_lock:
        _auth_negative_cache.pop(key, None)
        if len(_auth_negative_cache) >= _AUTH_NEGATIVE_MAX:
            for k in [k for k, (exp, _v) in _auth_negative_cache.items() if exp <= now]:
                del _auth_negative_cache[k]
            while len(_auth_negative_cache) >= _AUTH_NEGATIVE_MAX:
                del _auth_negative_cache[next(iter(_auth_negative_cache))]
        _auth_negative_cache[key] = (now + _AUTH_NEGATIVE_TTL, ver)


def _authenticate_cached(db: Session, x_api_token: str | None) -> User | None:
    if not x_api_token:
        return None
    key = hash_api_token(x_api_token)
    now = time.monotonic()
    # 版本号必须在回库之前读（见 SharedVersion）：先读版本再查库，就不可能出现
    # 「拿着新版本号、却缓存了旧哈希查出来的用户」。
    # Read the version before the DB lookup (see SharedVersion), so an entry can
    # never carry the new version alongside a user found by the old hash.
    ver = _auth_version.current()
    hit = _auth_cache.get(key)
    if (
        hit is not None
        and hit[0] > now
        and not _version_stale(hit[2], ver)
        and _cached_user_usable(hit[1])
    ):
        return hit[1]
    # 否定缓存：最近确认过「没有这个 Token」且版本号没变，就不再查库。
    # Negative cache: recently confirmed unknown and the version hasn't moved — skip the DB.
    miss = _auth_negative_cache.get(key)
    if miss is not None and miss[0] > now and not _version_stale(miss[1], ver):
        return None
    user = authenticate_api_token(db, x_api_token)
    if user is None:
        _remember_unknown(key, now, ver)
        return None
    if miss is not None:
        with _auth_cache_lock:
            _auth_negative_cache.pop(key, None)
    if user is not None:
        # 缓存前先把实例摘出会话。SQLAlchemy 的 expire_on_commit 默认为 True，
        # 只要本请求后续任何一次 db.commit()，留在会话里的实例就会被整体标记为
        # 过期；请求结束会话一关，它就同时是 detached 又是 expired，下一个命中
        # 缓存的请求读任意一列即抛 DetachedInstanceError，端点 500。
        #
        # 这正是生产上桥接持续 500 的原因：/bridge/positions 每 1.5 秒上报一次，
        # mark_positions_seen() 和自动仓管评估都会 commit，而该端点在 commit 之后
        # 再没读过 user 的任何属性，于是把"已过期"的实例留在了缓存里；下一拍
        # /bridge/poll 命中缓存读 user.plan 就崩。/bridge/poll 自己不炸只是因为
        # 它在 commit 之后还访问了一次 user.id，顺手把实例刷活了——纯属巧合。
        #
        # expunge 之后，实例的所有列值都已加载且不再属于任何会话，任何人的
        # commit 都不会再让它过期，游离读取是安全的（也正是原注释设想的状态）。
        #
        # Expunge before caching. With SQLAlchemy's default expire_on_commit=True,
        # any later db.commit() in this request expires every instance still in
        # the session; once the request ends and the session closes, the instance
        # is both detached and expired, so the next request that hits the cache
        # raises DetachedInstanceError on the first column read and 500s.
        #
        # That is exactly the production outage: /bridge/positions reports every
        # 1.5s, mark_positions_seen() and the auto-manage pass both commit, and
        # that endpoint never touches user afterwards — leaving an expired
        # instance in the cache for the next /bridge/poll to trip over.
        # /bridge/poll survives its own commits only because it happens to read
        # user.id afterwards, incidentally refreshing the instance.
        #
        # After expunge, every column is loaded and the instance belongs to no
        # session, so nobody's commit can expire it and detached reads are safe —
        # the state the original comment assumed it already had.
        db.expunge(user)
        with _auth_cache_lock:
            _auth_cache[key] = (now + _AUTH_CACHE_TTL, user, ver)
            # 简单容量兜底：条目过多时清掉已过期项 / prune expired entries when large
            if len(_auth_cache) > 5000:
                for k, (exp, _u, _v) in list(_auth_cache.items()):
                    if exp <= now:
                        _auth_cache.pop(k, None)
    return user


# ---------- 桥接程序上报的单个账号 / one account reported by the bridge ----------
class BridgeAccount(BaseModel):
    login: str = Field(pattern=LOGIN_PATTERN)
    server: str | None = Field(default=None, max_length=64)
    accountName: str | None = Field(default=None, max_length=128)
    accountCurrency: str | None = Field(default=None, max_length=16)
    # 资金字段拒 NaN / ±Infinity：它们会进账户卡片、竞赛对账与兜底合理性核对。
    # Funds reject NaN / ±Infinity: they feed the account card, comp reconciliation and checks.
    balance: float | None = Field(default=None, allow_inf_nan=False)
    equity: float | None = Field(default=None, allow_inf_nan=False)
    # 已用保证金（MT5 的 account_info().margin）。桥接 1.4.1 起上报，旧版不带这个
    # 字段 → None，服务端不覆盖已有值（也就不会把「未知」写成 0）。
    # Margin in use; reported by bridge >= 1.4.1. Absent on older builds, in which
    # case the server keeps whatever it had rather than writing a fake 0.
    margin: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    leverage: int | None = Field(default=None, ge=0, le=100000)
    company: str | None = Field(default=None, max_length=128)
    detectedSuffix: str | None = Field(default=None, pattern=SUFFIX_PATTERN)
    # 账户类型：0=模拟 1=竞赛 2=实盘（MT5 的 account_info().trade_mode 原值）。
    # 可空：旧版桥接不带这个字段，服务端按 None 处理、不覆盖已有值。
    # ⚠ 这是**用户侧程序自报**的值，理论上可伪造或故意缺省，可信度低于 gateway
    # 通道按券商组名判定的结果——见 models.MT5Account.trade_mode 的说明。
    # Account type as reported by the client (MT5's ACCOUNT_TRADE_MODE). Optional
    # so older bridges keep working. Self-reported, hence less trustworthy than
    # the gateway channel's broker-derived value.
    tradeMode: int | None = Field(default=None, ge=0, le=2)


# 账号数的绝对上限（2026-10-26 安全审计）：套餐上限对 PRO / 试用是「不限」，而桥接上报的
# login / server 是自报的、不需要密码，一个用户就能无限建 mt5_accounts 行和 mt5.bind 操作日志，
# 还会拖大全站 2 秒一轮的离线扫描。这里给三层兜底，真实用户远远碰不到：
#   · 单次上报最多 MAX_POLL_ACCOUNTS 个账号（一台电脑开不了这么多 MT5 终端）；
#   · 套餐不限时，同时在册的桥接账号最多 MAX_BRIDGE_ACCOUNTS 个（新建 / 复活受限）；
#   · 本人的非 gateway 账号行（含软删）累计最多 MAX_BRIDGE_ACCOUNT_ROWS 行——软删不硬删，
#     删了再建也会一直攒，到顶后只能复活旧行，不再建新行。
# Absolute account bounds: PRO / trial have no plan cap, and bridge logins are
# self-reported without a password, so one user could mint unlimited account rows and
# bind events and inflate the 2s offline scan. Real users never get near these.
MAX_POLL_ACCOUNTS = 50
MAX_BRIDGE_ACCOUNTS = 20
MAX_BRIDGE_ACCOUNT_ROWS = 100


class BridgePollRequest(BaseModel):
    accounts: list[BridgeAccount] = Field(default=[], max_length=MAX_POLL_ACCOUNTS)
    # Bridge 桌面程序自身的版本号（如 "1.3.15"），用于网页端提示更新——
    # 见 bridge_version_check.py。旧版 Bridge 不带这个字段，可选。
    # The Bridge desktop app's own version (e.g. "1.3.15"), used to power the
    # web app's update notice — see bridge_version_check.py. Older Bridge
    # builds don't send this field, so it's optional.
    bridgeVersion: str | None = Field(default=None, max_length=32)
    # 长轮询（桥接 v1.4 起）：没有待执行指令时最多挂这么久，期间有指令落库立即返回。
    # 0 = 立即返回，旧版桥接不带这个字段就是这个行为。上限 5 秒是硬约束：账号在线
    # 判定看 10 秒内的心跳（deps.ONLINE_WINDOW），而心跳正是每次 /poll 刷的，等待必须
    # 明显短于这个窗口，否则桥接一边挂着一边被判离线。
    # Long-poll budget (bridge >= 1.4): hold the request this long when there is
    # nothing to deliver, return at once when a command lands. 0 = immediate (older
    # bridges). Capped at 5s because liveness is a 10-second heartbeat window and the
    # heartbeat is refreshed by this very call.
    waitSeconds: float = Field(default=0.0, ge=0, le=5)
    # 是否领取指令。桥接 v1.4 拆成两条循环：状态上报循环每 1.5 秒上报账号（刷心跳）
    # 但不领指令，指令循环用长轮询领指令并立刻执行。旧版桥接不带这个字段 → True。
    # Whether to fetch commands. Bridge 1.4 runs two loops: a status loop that reports
    # accounts every 1.5s without taking commands, and a long-polling command loop.
    fetchCommands: bool = True


# 心跳落库节流：距上次写入不足这么久就不再 UPDATE last_heartbeat。桥接状态循环每
# 1.5 秒一拍，取 2.5 秒 → 实际每 3 秒写一次；ONLINE_WINDOW=10 秒仍能容忍连丢两拍
# （最长间隔 3.0+1.5+1.5=6 秒 < 10）。绝不能把这个值拉到逼近 ONLINE_WINDOW。
# Heartbeat write throttle: skip the last_heartbeat UPDATE when the stored value is
# fresher than this. Bridge beats every 1.5s → a write every ~3s; two consecutive lost
# beats still fit in ONLINE_WINDOW=10. Never raise this close to ONLINE_WINDOW.
HEARTBEAT_WRITE_MIN_INTERVAL = 2.5


# ---------- 状态上报快路径 / status-report fast path ----------
# 桥接每 1.5 秒报一次到，绝大多数时候和上一次一模一样；可完整的一拍要查该用户全部账号行、
# 逐个比对、提交一次事务（2026-10-10 压测：单这一项就是后端 CPU 的最大头，一个桥接用户的
# 服务端开销约是纯网页用户的 9 倍）。这里按用户记住上一次完整上报的结果：内容没变、且心跳
# 写入还不到 HEARTBEAT_WRITE_MIN_INTERVAL，就直接沿用上次的结果，不碰数据库——完整那一拍
# 这时本来也不会写心跳（见 _upsert_account 的节流），省下的纯粹是重复劳动。
#
# 「内容」不含 equity / margin：持仓时浮动盈亏每拍都变，算进去快路径就形同虚设；而这两项
# 网页只经 /bridge/accounts 每分钟读一次，库里晚两三秒没有人看得出来，下一次完整上报
# （最多 HEARTBEAT_WRITE_MIN_INTERVAL + 一拍后）就写进去了。余额、账号、版本、套餐有任何
# 变化都走完整路径，在线判定（ONLINE_WINDOW = 10 秒）不受影响：心跳最长约 4 秒写一次。
#
# 每个 worker 各一份，不跨进程共享：同一个桥接的请求落到另一个 worker，只是那边多走一次
# 完整路径。快路径不写库、也不推 ACCOUNTS_STATUS（从桥接的角度什么都没变），所以缓存
# 晚几秒不会把删掉的账号「推回来」；同进程里的删除 / 改后缀会立即作废缓存。
#
# The bridge reports every 1.5s, almost always identical to the previous report, yet a
# full pass loads all the user's account rows, compares them and commits (2026-10-10:
# the single largest backend CPU item; a bridge user cost ~9x a web-only user). Remember
# each user's last full result: if the content is unchanged and the heartbeat was written
# less than HEARTBEAT_WRITE_MIN_INTERVAL ago, reuse it without touching the DB — the full
# pass would not have written the heartbeat then anyway (see _upsert_account's throttle).
# "Content" excludes equity/margin: with open positions they change every beat, which
# would defeat the fast path, and the web reads them only via /bridge/accounts once a
# minute; the next full pass writes them. Any change to balance, accounts, version or
# plan takes the full path, and liveness (ONLINE_WINDOW = 10s) is unaffected: the
# heartbeat is still written at least every ~4s. Per worker, not shared: a request on
# another worker just runs one full pass there. The fast path neither writes nor pushes
# ACCOUNTS_STATUS (nothing changed from the bridge's point of view), so a few seconds of
# staleness cannot resurrect a deleted account; same-process deletes / suffix changes
# invalidate immediately.
STATUS_FAST_MAX_AGE = HEARTBEAT_WRITE_MIN_INTERVAL
# user_id -> (心跳写入时刻 epoch, 指纹, 上报结果) / (heartbeat epoch, fingerprint, result)
_status_cache: dict[str, tuple[float, bytes, tuple]] = {}
_STATUS_CACHE_MAX = 20000


def _status_fingerprint(user: User, req: BridgePollRequest) -> bytes:
    parts = [user.plan or "", user.bridge_version or "", req.bridgeVersion or ""]
    for a in sorted(req.accounts, key=lambda a: (a.login, a.server or "")):
        parts.append(repr((
            a.login, a.server, a.accountName, a.accountCurrency, a.balance, a.leverage,
            a.company, a.detectedSuffix, a.tradeMode,
        )))
    return hashlib.blake2b("\x1f".join(parts).encode("utf-8"), digest_size=16).digest()


def _status_fast_hit(user_id: str, fingerprint: bytes) -> tuple | None:
    hit = _status_cache.get(user_id)
    if hit is None or hit[1] != fingerprint or time.time() - hit[0] >= STATUS_FAST_MAX_AGE:
        return None
    return hit[2]


def _remember_status(user_id: str, heartbeat_epoch: float, fingerprint: bytes, result: tuple) -> None:
    if len(_status_cache) >= _STATUS_CACHE_MAX:
        cutoff = time.time() - 60.0
        for uid, entry in list(_status_cache.items()):
            if entry[0] < cutoff:
                _status_cache.pop(uid, None)
    _status_cache[user_id] = (heartbeat_epoch, fingerprint, result)


def invalidate_status_cache(user_id: str) -> None:
    """账号被删 / 改后缀之后调用：下一次上报走完整路径。/ Force the next report down the full path."""
    _status_cache.pop(user_id, None)


def _epoch(dt: datetime | None) -> float:
    if dt is None:
        return 0.0
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _upsert_account(
    db: Session,
    user_id: str,
    acc: BridgeAccount,
    existing_count: int,
    account_limit: int | None,
    known_rows: dict[tuple[str, str | None], MT5Account] | None = None,
) -> tuple[MT5Account | None, bool]:
    """插入或更新一个账号记录。若是全新账号且该用户等级的账户上限已用满，
    返回 (None, False)，不插入——调用方据此把该 login 记入"超额被拒"列表。

    Insert or update one account row. If this is a brand-new account and the
    user's plan-based account limit is already reached, returns (None, False)
    without inserting — the caller records this login as rejected.
    """
    key = (acc.login, acc.server or None)
    # 只认桥接自己的行，绝不碰 gateway 行：gateway 行建行时 server=""，而桥接不报 server
    # 时 key 也是 (login, None)，两者会撞上。撞上就意味着桥接（用户侧程序、无需 MT5 密码）
    # 能给 gateway 行刷心跳、改资金，甚至把用户删除 / 改密撤销的绑定复活——复活后订单
    # 就直接经 gateway 下到券商。gateway 绑定只能由 /gateway/verify（重新输入密码）恢复。
    # Bridge rows only, never a gateway row: gateway rows carry server="", so a bridge
    # report without a server keys onto them. That would let the (password-less) bridge
    # heartbeat, overwrite, or revive a removed / revoked gateway binding, after which
    # orders route straight through the gateway. Only /gateway/verify may revive one.
    if known_rows is not None:
        # 调用方已一次取全该用户的非 gateway 账号行（含软删），这里不再逐账号 SELECT。
        # Caller preloaded this user's non-gateway rows (soft-removed included): no per-account SELECT.
        row = known_rows.get(key)
    else:
        row = (
            db.query(MT5Account)
            .filter(
                MT5Account.user_id == user_id,
                MT5Account.login == acc.login,
                MT5Account.server == (acc.server or None),
                or_(MT5Account.source.is_(None), MT5Account.source != "gateway"),
            )
            .first()
        )
    if row is not None and row.source == "gateway":  # 兜底：调用方传进来的查找表混了 gateway 行
        return None, False
    created = False
    # 用户删过、桥接又报上来了：按"新账号"对待——受账户数上限约束，放行则复活。
    # A soft-removed row the bridge reports again counts as new: subject to the
    # plan limit, revived if allowed.
    if row is not None and is_removed(row):
        if account_limit is not None and existing_count >= account_limit:
            return None, False
        restore_removed(row)
        created = True
    if row is None:
        if account_limit is not None and existing_count >= account_limit:
            return None, False
        # server 为空串时落 NULL：空串会和同 login 的 gateway 行（server=""）撞唯一约束。
        # An empty server is stored as NULL: "" would collide with the gateway row's unique key.
        row = MT5Account(user_id=user_id, login=acc.login, server=acc.server or None, source="bridge")
        db.add(row)
        created = True
        if known_rows is not None:
            known_rows[key] = row
    if acc.accountName is not None:
        row.account_name = acc.accountName
    if acc.accountCurrency is not None:
        row.account_currency = acc.accountCurrency
    if acc.balance is not None:
        row.balance = acc.balance
    if acc.equity is not None:
        row.equity = acc.equity
    if acc.margin is not None:
        row.margin = acc.margin
    if acc.leverage is not None:
        row.leverage = acc.leverage
    if acc.company is not None:
        row.company = acc.company
    # 探测后缀仅作兜底（用户未手动设置时）/ detected suffix is fallback only
    if acc.detectedSuffix is not None and not (row.symbol_suffix or "").strip():
        row.symbol_suffix = acc.detectedSuffix
    # 实盘标记：信得过的说了算，信不过的只做参考（services/account_type.py）。
    #   1. 券商组名 / 后台登录号段规则 / 服务器名规则（含 demo 字样）先判——这些
    #      用户碰不到；判出来了桥接自报压不过它，唯一例外是自报把账号往下降
    #      （规则说实盘、MT5 自己说模拟），往下降是安全方向。
    #   2. 规则判不出来才采用桥接自报值，来源标 self（管理端预览会标「自报」，
    #      每小时循环还会拿规则重判）。
    #   3. 有券商组名但组名没判出来的账号，不采用自报值——那是"运维还没配前缀"
    #      的状态，该留 None 等配置，不该让用户侧的值替券商说话。
    #   4. 旧版桥接不报 tradeMode、规则也判不出来：保持原值不动（None 让 None
    #      把已有值抹掉是最早的一条约定）。
    # Real-account flag: trusted sources decide, the self-report is only a hint.
    # Rules (broker group / admin login-prefix / server name incl. "demo") go
    # first and outrank the bridge's claim, except a downgrade; the self-report is
    # used only when no rule applies, marked self; a known-but-unclassified broker
    # group stays None for ops rather than taking the user's word.
    settings = get_account_type_settings(db)
    ruled, ruled_src = classify_account_with_source(
        row.mt5_group, acc.server or row.server, acc.login, settings
    )
    if ruled is not None:
        final = apply_self_reported(ruled, acc.tradeMode)
        row.trade_mode = final
        row.trade_mode_source = ruled_src if final == ruled else SOURCE_SELF
    elif acc.tradeMode is not None and not (row.mt5_group or "").strip():
        row.trade_mode = acc.tradeMode
        row.trade_mode_source = SOURCE_SELF
    now_hb = datetime.now(timezone.utc)
    last_hb = row.last_heartbeat
    if last_hb is not None and last_hb.tzinfo is None:
        last_hb = last_hb.replace(tzinfo=timezone.utc)
    # 已在线且心跳很新：不写（其余字段没变时 SQLAlchemy 也不会产生 UPDATE）。
    # Already online with a fresh heartbeat: leave it (no UPDATE if nothing else changed).
    if (
        created
        or not row.online
        or last_hb is None
        or (now_hb - last_hb).total_seconds() >= HEARTBEAT_WRITE_MIN_INTERVAL
    ):
        row.online = True
        row.last_heartbeat = now_hb
    return row, created


def _log_bridge_binds(
    db: Session, user_id: str, binds: list[tuple[MT5Account, bool, datetime | None]]
) -> None:
    """这一拍新建 / 复活的账号各记一条 mt5.bind（操作日志，设计 §4.2）。必须是提交前最后一步。

    只有真正建出新行或把删过的行复活时才会走到这里，每拍都有的稳态上报（刷心跳）一条
    语句都不加。带去重键，因为桥接 1.4 起有两条循环（状态上报 + 领指令）都会上报账号，
    同一个新账号可能被两个请求同时建出来（server 为空时唯一约束挡不住，NULL 互不相等）：
      · 新建：'mt5bind:<user_id>:<login>:<server>:new' —— 按账号身份拼，两边算出同一个键；
      · 复活：'mt5bind:<账号行 id>:<复活前的 revoked_at>' —— 同一次复活一个键，下次删了
        再绑回来 revoked_at 不同，是另一个键。
    先 flush 拿到新行的 id（ref_id 要用）；这次 flush 抛的是业务自己的异常（commit 本来也会
    抛），不接。按 login 排序后用 activity_log.log_events 一次写（一个 SAVEPOINT 里一条多行
    INSERT，不随账号数增加语句），两个事务不会以相反顺序去抢同一组唯一键。
    组装出错的那一条只告警跳过。

    One mt5.bind per account created or revived on this report, as the last step
    before the commit. The steady per-poll path never gets here. Keyed for dedupe
    because bridge 1.4 reports accounts from two loops, so one new account can be
    created by two requests at once (a NULL server escapes the unique constraint):
    new rows key on the account identity, revivals on the row id plus the
    pre-revival revoked_at. The flush gives new rows their ids for ref_id; its
    errors are the business's own and propagate. Written in login order through
    activity_log.log_events (one multi-row INSERT in one SAVEPOINT, however many
    accounts) so two transactions never take the same keys in opposite orders.
    """
    db.flush()
    events: list[dict] = []
    for row, revived, prior_revoked_at in sorted(
        binds, key=lambda b: (str(b[0].login), b[0].server or "")
    ):
        try:
            if revived:
                key = activity_log.bridge_bind_revived_key(row.id, prior_revoked_at)
            else:
                key = activity_log.bridge_bind_new_key(user_id, row.login, row.server)
            data = bind_event_data(row, revived=revived)
        except Exception:
            logger.warning("桥接绑定操作日志组装失败，已跳过 / bridge bind activity skipped: login=%s",
                           getattr(row, "login", None), exc_info=True)
            continue
        events.append({
            "kind": activity_log.MT5_BIND, "user_id": user_id, "mt5_login": row.login,
            "actor_id": user_id, "ref_id": row.id, "data": data, "dedupe_key": key,
        })
    # 开户 / 转化识别（客服台 §6）：合作券商实盘才写，幂等。必须在 log_events 之前——那一步
    # 要是提交前的最后一步。/ Conversion tracking (support desk §6), before log_events,
    # which must stay the last step before the commit.
    from app.services import conversions

    for row, _revived, _prior in binds:
        conversions.record_mt5_bind(db, user_id, row)
    if events:
        activity_log.log_events(db, events)


def _report_accounts_db_work(
    db: Session, user: User, req: BridgePollRequest
) -> tuple[set[str], dict[str, float], dict[str, str], list[str], list[str], set[str]]:
    """第一段：上报账号（闸门 + upsert + 提交）。
    Stage one: report the accounts (gates + upsert + commit).

    返回 (在线账号集合, 余额 {login: balance}, 后缀 {login: suffix}, 超额被拒 login,
    非合作券商被拒 login, 该用户网关来源账号的 login 集合)。
    Returns (online logins, balances, suffix by login, over-limit rejected, broker
    rejected, this user's gateway-sourced logins).
    """
    # 1) upsert 本次上报的账号。两道闸门，先券商后配额：
    #    ① 合作券商锁开启时，MT5 服务器名不含任一关键字的账号一律拒绝——
    #       包括锁开启前就绑定过的旧账号（跳过 upsert 即不再刷新心跳，数秒内
    #       转为离线，指令也不会再路由过去）；
    #    ② 全新账号超出该用户等级的账户数上限时拒绝。
    #    Upsert reported accounts behind two gates, broker first then quota:
    #    ① with the partner-broker lock on, any account whose MT5 server name
    #       contains none of the keywords is rejected — including accounts
    #       bound before the lock was enabled (skipping the upsert stops the
    #       heartbeat, so they drop offline within seconds and no commands
    #       route to them);
    #    ② brand-new accounts beyond the plan's account limit are rejected.
    broker = get_broker_settings(db)
    broker_lock = bool(broker.get("broker_lock_enabled"))
    broker_patterns = broker.get("broker_patterns") or []
    account_limit = max_mt5_accounts(user.plan)
    # 该用户所有已绑定账号的 login，按 login 升序——用于账户数上限的"稳定裁剪"。
    # This user's bound account logins, sorted ascending — the stable ordering
    # used to enforce the plan's account-count cap.
    # 该用户的全部账号行（含软删）只查这一次：绑定名单、逐账号 upsert 的查找表、
    # 网关来源名单都从这份列表里分组，以前是 3+N 次查询。
    # One query for all of this user's rows (soft-removed included); the bound list,
    # the per-account upsert lookup and the gateway list are all grouped in Python
    # (used to be 3+N queries).
    all_rows = db.query(MT5Account).filter(MT5Account.user_id == user.id).all()
    # 查找表不收 gateway 行（见 _upsert_account）：桥接上报永远匹配不到、复活不了 gateway 绑定。
    # The lookup excludes gateway rows (see _upsert_account): a bridge report never
    # matches or revives a gateway binding.
    known_rows: dict[tuple[str, str | None], MT5Account] = {}
    for r in all_rows:
        if r.source != "gateway":
            known_rows.setdefault((r.login, r.server or None), r)
    # FREE 的额外直连模拟名额只给 gateway 行（plans.plan_slot_rows）：占着那个名额的网关
    # 模拟户不算进桥接这边的配额，桥接 / 自报的模拟户永远不享受它。
    # FREE's extra direct-connect demo slot belongs to a gateway row only: a gateway
    # demo account sitting in it doesn't count toward the bridge quota.
    slot_rows = plan_slot_rows(user.plan, [r for r in all_rows if not is_removed(r)])
    bound_logins_ordered = sorted(r.login for r in slot_rows)
    gateway_logins: set[str] = {r.login for r in all_rows if r.source == "gateway"}
    existing_count = len(bound_logins_ordered)
    bound_set = set(bound_logins_ordered)
    # 受订阅等级账户数上限约束时，已绑定账号里只有"按 login 升序的前 N 个"允许
    # 继续在线；超出的旧账号（典型是从 PRO 降级到 FREE 后多出来的账号）本次跳过
    # upsert——不再刷新心跳，数秒内转离线、不再接收任何指令。此前 _upsert_account
    # 只拦"新账号超额"，已绑定的老账号不受限，导致降级用户仍能多账号交易。
    # None 表示不限（PRO），走原有逻辑。选"前 N 个"而非"本次上报的前 N 个"是为了
    # 稳定：保留的账号不随每次上报的账号集合变化而抖动。
    # When the plan caps the account count, only the first N bound logins (by
    # ascending login) may stay online; any extra older accounts (typically the
    # ones left over after a PRO→FREE downgrade) skip the upsert this poll — no
    # heartbeat refresh, so they drop offline within seconds and receive no
    # commands. Previously _upsert_account only blocked *new* over-limit
    # accounts; already-bound ones were exempt, letting a downgraded user keep
    # trading on multiple accounts. None means unlimited (PRO). Using "first N
    # bound" rather than "first N reported" keeps the kept set stable across
    # polls instead of flapping with whatever the bridge happens to report.
    allowed_bound: set[str] | None = (
        set(bound_logins_ordered[:account_limit]) if account_limit is not None else None
    )
    # 新建 / 复活用的上限：套餐不限时退回绝对上限；行数累计上限另算（见 MAX_BRIDGE_ACCOUNT_ROWS）。
    # Cap for new / revived rows: the absolute cap when the plan is unlimited; total rows apart.
    create_limit = account_limit if account_limit is not None else MAX_BRIDGE_ACCOUNTS
    # 桥接停开期间不收新用户：从没用过桥接的人登记不了账号，老用户照旧。
    # While bridge sign-up is closed, users with no bridge history can't register accounts.
    signup_ok = settings.BRIDGE_SIGNUP_OPEN or any(r.source != "gateway" for r in all_rows)
    bridge_row_count = sum(1 for r in all_rows if r.source != "gateway")
    suffix_by_login: dict[str, str] = {}
    online_logins: set[str] = set()
    balances: dict[str, float] = {}
    rejected_logins: list[str] = []
    broker_rejected: list[str] = []
    # 这一拍新建 / 复活的账号：(行, 是否复活, 复活前的 revoked_at)，提交前记操作日志。
    # Accounts created / revived on this report, logged right before the commit.
    new_binds: list[tuple[MT5Account, bool, datetime | None]] = []
    oldest_hb = float("inf")
    for acc in req.accounts:
        if broker_lock and not server_matches_broker(acc.server, broker_patterns):
            broker_rejected.append(acc.login)
            continue
        # 已绑定但超出账户数上限（降级后的多余旧账号）：跳过，令其转离线。
        # 新账号的超额拦截仍由 _upsert_account 负责（见其 existing_count 判断）。
        # Already bound but over the cap (leftover accounts after a downgrade):
        # skip so it goes offline. New-account over-cap rejection is still
        # handled inside _upsert_account (its existing_count check).
        if allowed_bound is not None and acc.login in bound_set and acc.login not in allowed_bound:
            rejected_logins.append(acc.login)
            continue
        # 绑过直连的号（含已撤销 / 已删除的）不再收桥接上报：指令本来就只走直连、桥接领不到，
        # 而多出来的桥接行余额和类型都是自报的，能干扰对账与比赛快照（审计 2026-12-25，H3）。
        # A login ever bound via the gateway takes no bridge reports: its orders never go to the
        # bridge anyway, and a self-reported twin row could skew reconciliation and end snapshots.
        if acc.login in gateway_logins:
            continue
        if not signup_ok:
            rejected_logins.append(acc.login)
            continue
        # 复活前先记下这行原来是不是用户删掉的、哪一刻删的：_upsert_account 里的
        # restore_removed 会把这两样清掉，而复活的去重键要用删除时间。纯内存读。
        # Note whether the row was user-removed, and when, before restore_removed in
        # _upsert_account clears both; the revival's dedupe key needs that time.
        prior = known_rows.get((acc.login, acc.server or None))
        prior_removed = prior is not None and is_removed(prior)
        prior_revoked_at = prior.revoked_at if prior_removed else None
        # 全新的行受累计行数上限约束 / brand-new rows are subject to the total-row cap
        if prior is None and bridge_row_count >= MAX_BRIDGE_ACCOUNT_ROWS:
            rejected_logins.append(acc.login)
            continue
        row, created = _upsert_account(
            db, user.id, acc, existing_count, create_limit, known_rows=known_rows
        )
        if row is None:
            rejected_logins.append(acc.login)
            continue
        if created:
            existing_count += 1
            if prior is None:
                bridge_row_count += 1
            new_binds.append((row, prior_removed, prior_revoked_at))
        suffix_by_login[acc.login] = (row.symbol_suffix or "").strip()
        online_logins.add(acc.login)
        # 快路径要知道「最旧的那条心跳」是什么时候写的 / the fast path keys on the stalest heartbeat
        oldest_hb = min(oldest_hb, _epoch(row.last_heartbeat))
        # 取 row 而非 acc 的余额：被接受的账号才在这里，且 row 上的值已经过
        # _upsert_account 的"None 不覆盖"处理，与 /bridge/accounts 返回的完全一致。
        # Read balance off row, not acc: only accepted accounts reach here, and
        # row already went through _upsert_account's "don't overwrite with None"
        # handling, so it matches what /bridge/accounts returns.
        balances[acc.login] = float(row.balance or 0.0)
    # 记录这个用户最近上报的 Bridge 版本，供网页端"有新版本可更新"提示使用。
    # 注意：这里的 `user` 可能来自 get_bridge_user 的鉴权缓存（脱离本 db 会话的
    # detached 实例），直接改它的属性不会被 db.commit() 落库。必须按 id 显式
    # UPDATE，才能真正写进数据库。
    # Record this user's most recently reported Bridge version. NOTE: `user` may
    # come from get_bridge_user's auth cache (a detached instance not attached to
    # this db session), so mutating its attribute would NOT be persisted by
    # db.commit(). Persist via an explicit UPDATE keyed by id instead.
    if req.bridgeVersion and req.bridgeVersion != user.bridge_version:
        db.query(User).filter(User.id == user.id).update(
            {"bridge_version": req.bridgeVersion}, synchronize_session=False
        )
        user.bridge_version = req.bridgeVersion  # 同步缓存实例，避免下拍重复 UPDATE / keep the cached instance in sync
    if new_binds:
        # 用 user.id 而不是 user 实例：它可能是鉴权缓存里的游离实例（见上）。
        # user.id, not the instance: it may be a detached one from the auth cache (above).
        _log_bridge_binds(db, user.id, new_binds)
    db.commit()
    result = (online_logins, balances, suffix_by_login, rejected_logins, broker_rejected, gateway_logins)
    # 一个账号都没被接受（全被拒 / 没上报）就不进快路径：没有心跳可依凭，照旧每拍完整走。
    # Nothing accepted (all rejected / none reported): no heartbeat to key on, stay on the full path.
    if online_logins and oldest_hb != float("inf"):
        _remember_status(user.id, oldest_hb, _status_fingerprint(user, req), result)
    return result


def _fetch_commands_db_work(
    db: Session,
    user: User,
    online_logins: set[str],
    suffix_by_login: dict[str, str],
    gateway_logins: set[str],
) -> tuple[list[dict], list[dict]]:
    """第二段：取待执行指令 + 作废陈旧单 + 标记已下发。长轮询被唤醒后只跑这一段。
    Stage two: fetch pending commands, void stale ones, mark delivered. After a
    long-poll wake only this stage runs.

    返回 (待下发指令, 被作废订单的推送载荷)。/ Returns (commands, voided payloads).
    """
    # 2) 取该用户、目标账号匹配的待执行订单 / fetch matching pending orders.
    #    包含两类：从未下发的；以及已下发但超时未回执的（可能回执丢失，需重发）。
    #    Includes: never-delivered orders, and delivered-but-unacked orders past
    #    the ack timeout (the ack may have been lost; safe to re-deliver because
    #    the bridge dedupes by clientOrderId).
    now = datetime.now(timezone.utc)
    ack_deadline = now - timedelta(seconds=settings.ORDER_ACK_TIMEOUT_SECONDS)
    # 自动仓管指令单独的超时窗口（30 秒）：追踪止损/保本的 MODIFY 和分批止盈的
    # CLOSE 是价格敏感的——桥接断线 3 分钟后重连，当初的止损价/止盈价已过时，
    # 再发出去是危险的。30 秒对桥接短暂的抖动（网络闪断、MT5 崩溃重启）足够宽容，
    # 对真正的长时间离线则直接作废。
    # Auto-manage commands get their own shorter timeout (30s): MODIFY for
    # trailing-stop/break-even and CLOSE for partial take-profit are price-
    # sensitive — if the bridge was gone for 3 minutes and reconnects, the
    # original SL/TP price is dangerously stale. 30s is forgiving enough for
    # transient blips (network flap, MT5 crash-restart) but voids commands that
    # are genuinely too old.
    AUTO_TTL_SECONDS = 30
    auto_deadline = now - timedelta(seconds=AUTO_TTL_SECONDS)
    pending = (
        db.query(Order)
        .filter(Order.user_id == user.id, Order.status == "PENDING")
        .order_by(Order.created_at.asc())
        .all()
    )
    # Gateway 账号的订单由 orders.py 实时执行，bridge 不轮询：gateway_logins 由
    # 第一段从账号行里分组得到，循环里直接跳过对应订单。
    # Gateway-sourced orders are executed directly by orders.py — skipped via the
    # gateway_logins set grouped in stage one.
    commands = []
    voided: list[Order] = []
    # 关联信号一次查完再进循环。这条路径挂在桥接 1.5 秒轮询后面，是全站最热的
    # 循环之一；以前对每个待下发订单单独 .first() 一次 Signal，N 单 N 次往返。
    # Prefetch the linked signals before the loop. This sits behind the bridge's
    # 1.5s poll — one of the hottest loops in the service — and used to issue one
    # Signal .first() per pending order, N round trips for N orders.
    signal_ids = {o.signal_id for o in pending if o.signal_id}
    signal_by_id: dict[str, Signal] = (
        {sig.id: sig for sig in db.query(Signal).filter(Signal.id.in_(signal_ids)).all()}
        if signal_ids else {}
    )
    for o in pending:
        # 跳过 gateway 账号的订单（已由 orders.py 实时执行）
        if o.mt5_login and o.mt5_login in gateway_logins:
            continue
        # 超时未执行的陈旧指令：作废而非下发，防止按过时价格成交。
        # Stale command past the pending timeout: void instead of dispatching,
        # so it can't fill at an outdated price.
        if is_stale_pending(o, now):
            # 条件作废（审计 M1）：库里仍是 PENDING 才作废，只推真的改到的。
            # Conditional void (audit M1): only while still PENDING; push only real changes.
            if void_stale_order_if_pending(db, o):
                voided.append(o)
            continue
        # 自动仓管指令的超时窗口比通用指令短得多（30s vs 5min）：追踪止损/分批
        # 止盈是价格敏感的，旧指令的执行价已不可靠。已下发过一次且未回执、且超过
        # auto_deadline 的自动指令直接作废——下一轮持仓评估会按最新价格重新判断。
        # Auto-manage commands have a much shorter timeout (30s vs 5min):
        # trailing-stop/partial-take-profit are price-sensitive and an old
        # command's price is no longer trustworthy. Void any auto command that
        # was delivered at least once, is still unacked, and is past the
        # auto_deadline — the next evaluation pass will re-assess at current price.
        # created_at 落库为不带时区的列（Postgres TIMESTAMP / SQLite DATETIME），
        # 读回来是 naive；auto_deadline 是 aware。直接比较会抛
        # TypeError（can't compare offset-naive and offset-aware datetimes），
        # 整个 /bridge/poll 变 500——而这条自动指令永远作废不掉，桥接就会一直
        # 500 下去。与下面 delivered_at 的处理保持一致：先补上 UTC 时区。
        # created_at is stored in a timezone-naive column (Postgres TIMESTAMP /
        # SQLite DATETIME) and reads back naive, while auto_deadline is aware.
        # Comparing them directly raises TypeError and turns the whole
        # /bridge/poll into a 500 — and since the void never commits, the auto
        # command stays PENDING and every later poll 500s too. Normalize to UTC
        # first, same as delivered_at below.
        created = o.created_at
        if created is not None and created.tzinfo is None:
            created = created.replace(tzinfo=timezone.utc)
        if (
            o.client_order_id and o.client_order_id.startswith(AUTO_PREFIX)
            and created is not None and created < auto_deadline
        ):
            if void_stale_order_if_pending(db, o):
                voided.append(o)
            continue
        # 跳过已下发且仍在等待回执窗口内的订单 / skip recently delivered, still within ack window
        if o.delivered and o.delivered_at is not None:
            last = o.delivered_at
            if last.tzinfo is None:
                last = last.replace(tzinfo=timezone.utc)
            if last > ack_deadline:
                continue
        # 仅下发给目标账号在本机在线的指令 / only deliver to a locally-online target
        if o.mt5_login and o.mt5_login not in online_logins:
            continue
        # 若订单未指定账号且只有一个在线账号，则发给它 / single-account fallback
        target = o.mt5_login or (next(iter(online_logins)) if len(online_logins) == 1 else None)
        if target is None:
            continue
        entry = stop_loss = take_profit = 0.0
        if o.signal_id:
            sig = signal_by_id.get(o.signal_id)
            if sig:
                entry = sig.entry or 0.0
                # 反向跟单的兜底止损止盈是信号的对调值（下单时已写进 o.sl / o.tp，
                # 这里只在那两列为空时才用得上）。/ A reverse copy falls back to the
                # signal's swapped levels (normally already stored in o.sl / o.tp).
                if is_reverse_order(o):
                    stop_loss = sig.take_profit or 0.0
                    take_profit = sig.stop_loss or 0.0
                else:
                    stop_loss = sig.stop_loss or 0.0
                    take_profit = sig.take_profit or 0.0
        # 订单自定义 SL/TP 优先于信号默认值 / order's custom SL·TP overrides signal defaults
        if o.sl is not None:
            stop_loss = o.sl
        if o.tp is not None:
            take_profit = o.tp
        suffix = suffix_by_login.get(target, "")
        # 下发的是"券商基础名 + 该账号的组后缀"：o.symbol 存的是信号侧的写法
        # （比特币是 TradingView 发来的 BTCUSDT），券商品种表里只有 BTCUSD.s
        # 这种名字，直接拼后缀会得到不存在的 BTCUSDT.s。桥接侧还会再解析一次
        # （见 mt5_worker._resolve_broker_symbol），那一层能兜住后缀探测出错和
        # 更冷门的命名漂移；这里先收敛名字，让旧版桥接也能受益。
        # Dispatch the broker base name plus this account's group suffix:
        # o.symbol holds the signal-side spelling (Bitcoin arrives from
        # TradingView as BTCUSDT) while the broker's table only has names like
        # BTCUSD.s, so appending the suffix raw yields a non-existent
        # BTCUSDT.s. The bridge resolves once more on its side (see
        # mt5_worker._resolve_broker_symbol), which also covers a mis-detected
        # suffix and rarer naming drift; collapsing the name here means older
        # bridge builds get the fix too.
        action = o.action or "ORDER"
        # MODIFY 的「没指定」必须发 null，不能发 0。
        #
        # MT5 的 TRADE_ACTION_SLTP 是「把这个仓位的止损止盈设成这两个值」，其中 0 的
        # 语义是**清除**。而自动仓管移动止损时只写 `o.sl`，`o.tp` 是 None——上面那段
        # 把 None 收敛成 0.0，于是一条「只想把止损挪到保本」的指令会连带把用户的止盈
        # 抹掉，没有任何提示。这是 2026-09-19 审计查出的 B-04。
        #
        # 发 null，桥接侧（mt5_worker._modify_position）会保留仓位上的现值；显式传 0
        # 仍然表示清除，两者从此不再是一回事。
        #
        # 开仓（ORDER）不走这条：那里 0 的意思本来就是「不设止损」，是对的。
        #
        # For MODIFY, "unspecified" must go out as null rather than 0. MT5's
        # TRADE_ACTION_SLTP sets both sides, and 0 means clear — so an
        # auto-management update that only writes o.sl (leaving o.tp None, collapsed
        # to 0.0 above) silently wiped the user's take-profit. Sending null makes the
        # bridge keep the position's current value, while an explicit 0 still clears.
        # Opens are unaffected: there 0 genuinely means "no stop".
        if action in ("MODIFY", "MODIFY_PENDING"):
            out_sl = o.sl if o.sl is not None else None
            out_tp = o.tp if o.tp is not None else None
        else:
            out_sl, out_tp = stop_loss, take_profit
        # 2026-12-01 审计 M2：原子领取。两条并发轮询（两个 worker / 长轮询唤醒与首轮重叠）
        # 会读到同一批 PENDING，以前各自把它下发一遍再无条件写 delivered。现在先用条件
        # UPDATE 领取：仍是 PENDING，且「从未下发」或「上次下发已过回执窗口」才算领到；
        # rowcount=0（被另一条轮询领走、已有结果、已撤销）就不下发。逐行判 rowcount，
        # Postgres 与 SQLite 一样可靠。
        # Audit 2026-12-01 M2: atomic claim. Two concurrent polls (two workers, or a
        # long-poll wake overlapping a first pass) read the same PENDING rows and each
        # dispatched them, then wrote delivered unconditionally. Claim first with a
        # conditional UPDATE: still PENDING and never delivered or past the ack window;
        # rowcount 0 (claimed by the other poll, settled, cancelled) means skip. Per-row
        # rowcount is equally reliable on Postgres and SQLite.
        ack_cutoff_naive = ack_deadline.replace(tzinfo=None)
        if not conditional_order_update(
            db, o, {"delivered": True, "delivered_at": now},
            or_(
                Order.delivered.is_(False),
                Order.delivered.is_(None),
                Order.delivered_at.is_(None),
                Order.delivered_at <= ack_cutoff_naive,
            ),
        ):
            continue
        commands.append({
            "clientOrderId": o.client_order_id,
            "action": action,
            "login": target,
            "symbol": broker_symbol(o.symbol) + suffix,
            "side": o.side,
            "volume": o.volume,
            "ticket": o.ticket or 0,
            "entry": entry,
            "stopLoss": out_sl,
            "takeProfit": out_tp,
            # 挂单专用：触发价与 MT5 挂单类型。只有 action=PENDING 会读它们；
            # 其余指令带的是 0 / None，老桥接不认识这两个键也一样照旧工作。
            # Pending-order only: trigger price and MT5 type. Read only when
            # action=PENDING; other commands carry 0/None and older bridges that
            # don't know these keys keep working unchanged.
            # 改挂单的触发价必须发 null 而不是 0：`or 0.0` 会把「这次不改触发价、
            # 只动止损」变成「把触发价改成 0」。下挂单那边 0 不可能出现（schema 要求
            # price > 0），所以只有 MODIFY_PENDING 需要区分。
            # A MODIFY_PENDING must send null, not 0: `or 0.0` would turn "keep the
            # trigger, move the stop" into "set the trigger to 0". Placement can never
            # see 0 (the schema requires price > 0), so only the modify needs the split.
            "price": (o.price if action == "MODIFY_PENDING" else (o.price or 0.0)),
            "pendingType": o.pending_type,
            # 下单来源（SIG / CHART），桥接写进备注；老桥接不认识就照旧写 PRISMX。
            # Order source (SIG / CHART) for the comment; older bridges ignore it.
            "tag": order_source_tag(o),
        })
    db.commit()

    # 被作废订单的推送载荷（推送本身回到事件循环里做）
    # payloads for voided orders (the actual push happens back on the event loop)
    voided_payloads = [order_update_payload(o) for o in voided]

    return commands, voided_payloads


def _poll_first_pass(db: Session, user: User, req: BridgePollRequest) -> tuple:
    """首轮：上报账号 + （fetchCommands 时）取指令（全部同步数据库工作，在线程池里跑）。

    返回 (待下发指令, 被作废订单的推送载荷, 在线账号集合, 账号余额 {login: balance},
    超额被拒的 login 列表, 非合作券商被拒的 login 列表, suffix_by_login, gateway_logins)；
    最后两项供长轮询唤醒后的「只取指令」复用。
    First pass: report accounts + (when fetchCommands) fetch commands; blocking DB work, run
    in a thread pool. Returns (commands to deliver, voided-order push payloads, online logins,
    balances keyed by login, logins rejected for exceeding the plan's account limit, logins
    rejected for not matching the partner broker, suffix_by_login, gateway_logins); the last
    two serve the wake-up fetch-only pass."""
    (
        online_logins, balances, suffix_by_login, rejected_logins, broker_rejected, gateway_logins,
    ) = _report_accounts_db_work(db, user, req)
    # 只上报状态的那条循环到此为止：指令由带长轮询的那条循环领，这里若也领走，
    # 指令就落到了"先读完整轮终端再执行"的慢路径上。陈旧指令的作废另有
    # stale_order_monitor_loop 每 10 秒兜底，不靠这里。
    # The status-only loop stops here: commands go to the long-polling loop, which
    # executes them immediately instead of after a full terminal read.
    if not req.fetchCommands:
        return (
            [], [], online_logins, balances, rejected_logins, broker_rejected,
            suffix_by_login, gateway_logins,
        )
    commands, voided_payloads = _fetch_commands_db_work(
        db, user, online_logins, suffix_by_login, gateway_logins
    )
    return (
        commands, voided_payloads, online_logins, balances, rejected_logins, broker_rejected,
        suffix_by_login, gateway_logins,
    )


@router.post("/poll")
async def bridge_poll(
    req: BridgePollRequest,
    user: User = Depends(get_bridge_user),
    db: Session = Depends(get_db),
):
    """桥接程序轮询：上报本机所有账号 + 拉取这些账号的待执行指令。
    Bridge polling: report all local accounts + fetch pending commands for them.

    同步数据库工作放线程池执行，避免阻塞事件循环（WS 推送共用该循环）；
    回到事件循环后再做 WS 推送。
    Blocking DB work runs in a thread pool so it can't stall the event loop
    (shared with the WS pushes); pushes happen back on the loop afterwards.
    """
    # 长轮询：先清唤醒再查库（顺序见 bridge_wake.arm），没指令就挂起等落库的那一刻。
    # 等待期间**不占数据库连接**——几十个桥接同时挂着，连接池早就被占满了。
    # Long poll: arm the wake before the read, then hold the request until a command
    # lands. The DB connection is released before waiting so idle polls never pin the pool.
    long_poll = req.fetchCommands and req.waitSeconds > 0
    if long_poll:
        bridge_wake.arm(user.id)

    # 快路径：内容没变、心跳还新（见 STATUS_FAST_MAX_AGE）——不重跑账号上报。只报状态的那一拍
    # 连线程池都不进；领指令的那一拍只跑取指令那一段。
    # Fast path: unchanged content, fresh heartbeat (see STATUS_FAST_MAX_AGE) — skip the
    # account report. A status-only beat never even enters the thread pool; a command
    # beat runs only the fetch stage.
    cached = _status_fast_hit(user.id, _status_fingerprint(user, req))
    if cached is not None:
        online_logins, balances, suffix_by_login, rejected_logins, broker_rejected, gateway_logins = cached
        if req.fetchCommands:
            commands, voided_payloads = await run_in_threadpool(
                _fetch_commands_db_work, db, user, online_logins, suffix_by_login, gateway_logins,
            )
        else:
            commands, voided_payloads = [], []
    else:
        (
            commands, voided_payloads, online_logins, balances,
            rejected_logins, broker_rejected, suffix_by_login, gateway_logins,
        ) = await run_in_threadpool(
            _poll_first_pass, db, user, req
        )

    if long_poll and not commands:
        db.close()
        if await bridge_wake.wait(user.id, req.waitSeconds):
            # 被唤醒：账号刚在几秒内上报过（心跳、上限闸门都刚过），只取指令，不再
            # 重跑整套账号 upsert + commit；在线名单/后缀沿用首轮结果。
            # Woken: accounts were reported seconds ago, so only fetch commands —
            # no second upsert + commit; online set / suffixes reuse stage one.
            commands, voided_again = await run_in_threadpool(
                _fetch_commands_db_work, db, user, online_logins, suffix_by_login, gateway_logins,
            )
            voided_payloads = voided_payloads + voided_again

    # 推送被作废订单的状态给前端 / push voided orders' status to the client
    for payload in voided_payloads:
        await manager.push_to_client(user.id, payload)

    # 作废掉的若是一键平仓的子指令，整批到齐后补发那条汇总通知——桥接一直没上线
    # 的那一批就是在这里收尾的，否则用户只会在订单页看到一片"已取消"。
    # If any voided command belonged to a close-all batch, close that batch's
    # summary here; a batch the bridge never fetched ends its life on this path.
    if any(close_all.is_close_all((p.get("data") or {}).get("clientOrderId")) for p in voided_payloads):
        await run_in_threadpool(
            close_all.push_summaries_for_children,
            db, user.id,
            [(p.get("data") or {}).get("clientOrderId") for p in voided_payloads],
        )

    # 账号在线状态：仅变化时推送。快路径的结果与上一次完整上报相同，不必再比。
    # Account status: push only on change. A fast-path result equals the last full
    # report, so there is nothing to compare.
    if cached is None:
        await _push_accounts_status_if_changed(user.id, online_logins, balances)

    # accountLimitExceeded：超出当前订阅等级账户上限、未被接受的 login 列表。
    # brokerRejected：MT5 服务器名不匹配合作券商、未被接受的 login 列表。
    # 当前桥接程序版本尚未读取这两个字段，供后续版本据此提示用户升级/换券商。
    # accountLimitExceeded: logins rejected for exceeding the plan's account
    # limit. brokerRejected: logins rejected because the MT5 server name
    # doesn't match the partner broker. The current bridge app doesn't read
    # these yet; a future version can surface them to the user.
    # tradeHistoryBackfill：近一年内还有缺 MT5 完整字段的平仓记录的账号，桥接对
    # 每个账号做一次近一年的回扫补齐（桥接进程内只做一次，见 bridge_app）。
    # tradeHistoryBackfill: accounts whose closed legs from the last year still
    # lack the detail columns; the bridge rescans a year once per process.
    hit = _backfill_cache.get(user.id)
    if hit is not None and time.monotonic() - hit[0] < _BACKFILL_CACHE_TTL:
        backfill = hit[1]  # 缓存命中不必进线程池 / a cache hit needs no thread hop
    else:
        backfill = await run_in_threadpool(
            _backfill_logins_cached, db, user.id, [a.login for a in req.accounts]
        )

    return {
        "commands": commands,
        "accountLimitExceeded": rejected_logins,
        "brokerRejected": broker_rejected,
        "tradeHistoryBackfill": backfill,
        # 给桥接 1.4.7+：没人开着网页时它可以放慢报价上报；旧桥接忽略这个键。
        # For bridge >= 1.4.7: may slow quote uploads when nobody is watching.
        "wantQuotes": await _want_quotes(user.id),
    }


# wantQuotes：该用户此刻有没有网页 WS 在线。先看本进程的连接表（纯字典读）；没命中再看
# 全站在线名单——名单本进程共用一份、3 秒过期才重读一次 Redis（不是每次 poll 一次），
# 读失败一律当「有人在看」（宁可多推几秒报价也不能让页面没有报价）。
# wantQuotes: does this user have a web WS online right now? Local connection table
# first (a dict read); otherwise the site-wide roster, shared per process and re-read
# at most once per 3s (never per poll). Any failure means "yes, someone is watching".
_WANT_QUOTES_TTL = 3.0
_roster_cache: tuple[float, frozenset[str]] | None = None
_roster_refreshing = False


async def _want_quotes(user_id: str) -> bool:
    global _roster_cache, _roster_refreshing
    try:
        if user_id in manager._clients:
            return True
        if not shared_state.enabled():
            return False  # 单进程：本进程没有连接就是没人在看 / single process: no local client = nobody
        now = time.monotonic()
        cached = _roster_cache
        if (cached is None or now - cached[0] >= _WANT_QUOTES_TTL) and not _roster_refreshing:
            _roster_refreshing = True
            try:
                roster = await manager.connected_user_ids_async()
                cached = _roster_cache = (time.monotonic(), frozenset(roster))
            finally:
                _roster_refreshing = False
        if cached is None:
            return True
        return user_id in cached[1]
    except Exception:  # noqa: BLE001
        return True


# 回扫名单每用户缓存一分钟：轮询两秒一拍，这条查询不值得每拍都跑。
# Cached per user for a minute — the poll ticks every 2s.
_backfill_cache: dict[str, tuple[float, list[str]]] = {}
_BACKFILL_CACHE_TTL = 60.0


def _backfill_logins_cached(db: Session, user_id: str, logins: list[str]) -> list[str]:
    now = time.monotonic()
    hit = _backfill_cache.get(user_id)
    if hit is not None and now - hit[0] < _BACKFILL_CACHE_TTL:
        return hit[1]
    out = logins_needing_backfill(db, user_id, logins) if logins else []
    _backfill_cache[user_id] = (now, out)
    return out


RESULT_MESSAGE_MAX = 500


class BridgeResultRequest(BaseModel):
    clientOrderId: str = Field(max_length=128)
    success: bool
    # 执行结果的三态。桥接 1.4.2 起发这个字段；更老的桥接只发 success，那时按
    # 老口径回落（见 _result_status）。
    #
    # 为什么必须有第三态：`success: bool` 表达不了「不知道成没成」，而这正是 MT5
    # 最常见的一种结局——order_send 返回 TRADE_RETCODE_PLACED（券商收单但还没成交）、
    # 或者干脆返回 None / 超时。老口径把 PLACED 算成 success=True 落 FILLED，于是
    # 平仓没真平时订单页显示「已平」而仓位还在；把「不知道」算成 success=False 落
    # REJECTED，而 REJECTED 在界面上的语义是「已被拒绝，可以重下」，用户重下就可能
    # 重复建仓。网关那条通道早就有 PLACED_UNCONFIRMED → FAILED（见
    # services/gateway_execute.py），桥接这条一直没有，两条通道的状态机因此不一致。
    #
    # 三态语义：
    #   FILLED   已确认成交（retcode DONE，或 PLACED 之后二次确认查到了仓位/成交）
    #   REJECTED 券商明确拒绝（有明确的拒绝 retcode）——可以安全重下
    #   FAILED   不知道成没成（PLACED 但二次确认没查到、返回 None、超时、异常）
    #            ——**不可**直接重下，必须先核对持仓
    #
    # Three-state execution result. Bridges >= 1.4.2 send this; older ones send
    # only `success` and fall back to the legacy mapping (see _result_status).
    #
    # Why a third state is required: `success: bool` cannot express "we do not
    # know", which is MT5's most common ambiguous outcome — order_send returning
    # TRADE_RETCODE_PLACED (accepted, not yet filled), or None, or timing out. The
    # legacy mapping recorded PLACED as FILLED, so a close that never filled shows
    # as closed while the position is still open; and it recorded "unknown" as
    # REJECTED, whose UI meaning is "rejected, safe to retry" — inviting a
    # duplicate position. The gateway channel has had PLACED_UNCONFIRMED → FAILED
    # all along (services/gateway_execute.py); the bridge channel had no way to
    # say it, which is why the two channels' state machines disagreed.
    # PLACED 是挂单专用的第四态（桥接 >= 1.4.3）："单已经挂在券商那边了，但还没
    # 成交，而且本来也不该成交"。不能并进 FILLED——那会让一张可能永远不触发的挂单
    # 立刻被算成一笔完成的交易（胜率、勋章、竞赛、管理端统计都按 FILLED 数）。
    # PLACED is a fourth state, for pending orders only (bridge >= 1.4.3): the order
    # now sits at the broker, unfilled — and is not supposed to fill yet. It cannot be
    # folded into FILLED, which would count an order that may never trigger as a
    # completed trade everywhere FILLED is counted.
    status: Literal["FILLED", "REJECTED", "FAILED", "PLACED"] | None = None
    mt5Ticket: int | None = None
    # 成交价 / 手数拒 NaN / ±Infinity：它们会落进订单行、推给前端、进个人胜率。
    # Fill price / volume reject NaN / ±Infinity: they land in the order row, the push and stats.
    filledPrice: float | None = Field(default=None, allow_inf_nan=False)
    # 实际执行的手数（桥接 1.4.2 起上报）。桥接会按券商的步长与上下限规整用户填的
    # 手数——0.005 手在最小 0.01 的品种上会被抬成 0.01，也就是仓位比用户意图大一倍。
    # 不把真实值写回去的话，订单行、持仓对账与个人胜率用的都是用户当初填的数。
    # 老桥接不带这个字段，此时保留原值（不覆盖）。
    #
    # The volume actually executed (bridges >= 1.4.2). The bridge aligns the request
    # to the broker's step and limits, so 0.005 on a 0.01-minimum symbol becomes a
    # doubled position. Without writing the real value back, the order row,
    # reconciliation and personal win-rate all use what the user typed. Older
    # bridges omit it, in which case the stored value is left alone.
    volume: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    message: str | None = None

    @field_validator("message")
    @classmethod
    def _cap_message(cls, v: str | None) -> str | None:
        """原文只留前 500 字：它会落库、推给前端，长度由客户端决定。/ Client text, stored and pushed: cap it."""
        return v[:RESULT_MESSAGE_MAX] if v else v

    # 实际执行该指令的 MT5 账号 login。未指定目标账号、靠"唯一在线账号"兜底
    # 路由时，落库的指令本身不知道最终打到了哪个账号；有了这个字段，个人胜率
    # 按 (login, position ticket) 匹配平仓明细时才不会因为 mt5_login 缺失而配不上。
    # The MT5 login the command actually executed on. When an order has no
    # target account and was routed via the single-online-account fallback,
    # the stored command otherwise never learns which account it landed on;
    # this field lets personal win-rate matching key on (login, position
    # ticket) without falling over from a missing mt5_login.
    login: str | None = Field(default=None, pattern=LOGIN_PATTERN)


def _result_status(req: "BridgeResultRequest") -> str:
    """把桥接回执映射成订单状态，兼容不带 status 字段的老桥接。

    新桥接（>= 1.4.2）直接给三态，原样采用。老桥接只有 `success`，只能回落到老口径
    FILLED / REJECTED——这条回落路径是**已知有损**的：老桥接把 TRADE_RETCODE_PLACED
    也算成 success=True，所以"下单已受理但未成交"仍会被记成 FILLED。修不了，因为那
    个信息在协议层就没传上来。回落分支保留只是为了不把还没升级的用户挡在门外；
    升级完这段就该删掉。

    Map a bridge result onto an order status, tolerating bridges that predate the
    `status` field. New bridges (>= 1.4.2) send all three states and are taken at
    their word. Older ones only have `success`, so we fall back to the legacy
    mapping — which is knowingly lossy: those bridges count TRADE_RETCODE_PLACED
    as success, so "accepted but not filled" still lands as FILLED. It cannot be
    fixed here because the information never reaches the wire. The fallback exists
    only so un-upgraded clients keep working, and should be deleted once they are
    all upgraded.
    """
    if req.status is not None:
        return req.status
    return "FILLED" if req.success else "REJECTED"


def _result_db_work(db: Session, user_id: str, req: "BridgeResultRequest"):
    """回执落库的同步段。返回 (order, duplicate)。

    幂等判重下沉进 UPDATE 的 WHERE，用受影响行数判定，而不是"先读状态再无条件写"。

    原来那套读-改-写靠单事件循环天然串行：整段没有 await，第二个并发回执只可能在
    第一个 commit 之后才开始执行，必然读到 FILLED/REJECTED 而走 duplicate 分支。
    搬进线程池后两个回执会在各自的工作线程里同时读到 PENDING、同时提交，于是同一笔
    订单推两帧 ORDER_UPDATE、发两条 Web Push，第二个还会返回 {"ok": true} 而不是
    {"ok": true, "duplicate": true}。既然事件循环不再仲裁，就得让数据库来仲裁。

    SQL：订单 SELECT + gateway 账号核对 SELECT + 1 条 UPDATE + COMMIT + 1 条 refresh。

    Idempotency moves into the UPDATE's WHERE clause and is decided by the affected
    row count instead of "read the status, then write unconditionally". The old
    read-modify-write was serialized by the single event loop — no await inside, so
    a concurrent second result could only start after the first commit and would
    always take the duplicate branch. In a thread pool both would observe PENDING
    and both commit, emitting two ORDER_UPDATE frames and two web pushes. With the
    event loop no longer arbitrating, the database has to. SQL: order SELECT, gateway
    account check SELECT, one UPDATE, COMMIT, one refresh.
    """
    order = (
        db.query(Order)
        .filter(Order.user_id == user_id, Order.client_order_id == req.clientOrderId)
        .first()
    )
    if not order:
        return None, False

    # 执行账号核对（2026-10-26 安全审计）：回执只凭用户自己的 API Token，status / 票号 /
    # login 全是桥接自报的。gateway 账号的订单由服务端直连执行、/bridge/poll 从不下发，
    # 桥接对它没有任何可回报的；而 PLACED 回执会写 mt5_position，网关平仓扫描又按
    # mt5_position 认「平台开的仓」并记 verified——放行就等于让用户把直连账户上手动开的
    # 盈利仓位冒充成平台单进榜单 / 比赛。所以订单的账号（或兜底路由时回执里报的账号）
    # 只要是本人的 gateway 账号（含已撤销 / 已删除，与 /bridge/poll 的跳过口径一致），整条
    # 回执不生效，按重复回执应答让桥接别再重试。
    # Execution-account check: the result is authenticated only by the user's own
    # token and every field is self-reported. Gateway-account orders are executed
    # server-side and never handed to the bridge (/bridge/poll skips them), yet a PLACED
    # result writes mt5_position, which the gateway close scan accepts as proof of a
    # platform-opened (verified) position. So a result whose order login — or, for a
    # fallback-routed order, reported login — is one of the user's gateway logins (any,
    # matching /bridge/poll) is a no-op answered as a duplicate so the bridge stops
    # retrying. A reported gateway login is never used to fill mt5_login / stamp either.
    candidates = [x for x in {order.mt5_login, req.login} if x]
    gateway_owned: set[str] = set()
    if candidates:
        gateway_owned = {
            r[0]
            for r in db.query(MT5Account.login)
            .filter(
                MT5Account.user_id == user_id,
                MT5Account.source == "gateway",
                MT5Account.login.in_(candidates),
            )
            .all()
        }
    if order.mt5_login in gateway_owned or (not order.mt5_login and req.login in gateway_owned):
        logger.warning(
            "桥接回执指向 gateway 账号的订单，已忽略 / bridge result for a gateway-account order "
            "ignored: user=%s order=%s login=%s", user_id, req.clientOrderId, order.mt5_login or req.login,
        )
        return order, True
    reported_login = req.login if req.login not in gateway_owned else None

    final_status = _result_status(req)
    # 开仓单的票号一单一个：本人这个账号下已有别的开仓单用了这个票号，就不记（审计 2026-12-25，
    # #9：几张单填同一个票号，一笔平仓会被算成好几笔成绩）。
    # An opening order's ticket is unique: refuse one already held by another of this user's opening
    # orders on the account, or one close would score several times.
    ticket_login = order.mt5_login or reported_login
    if req.mt5Ticket and order.action in ("ORDER", "PENDING") and (
        db.query(Order.id)
        .filter(
            Order.user_id == user_id,
            Order.id != order.id,
            or_(Order.mt5_login == ticket_login, Order.mt5_login.is_(None)),
            OPENED_POSITION,
            or_(Order.mt5_ticket == req.mt5Ticket, Order.mt5_position == req.mt5Ticket),
        )
        .first()
    ) is not None:
        logger.warning(
            "桥接回执的票号已属于另一张单，不记 / duplicate ticket in bridge result dropped: "
            "user=%s order=%s ticket=%s", user_id, req.clientOrderId, req.mt5Ticket,
        )
        req = req.model_copy(update={"mt5Ticket": None})
    values = {
        "status": final_status,
        "mt5_ticket": req.mt5Ticket,
        "filled_price": req.filledPrice,
        "message": req.message,
    }
    # 真实成交手数覆盖下单时写的意向手数；老桥接不带就保持原值。
    # The executed volume replaces the intended one; older bridges omit it.
    # 但不能超过下单时的手数（MT5 只会少成交、不会多成交）：开仓单手数是平仓腿合理性核对的
    # 手数上限（closed_trade_store.platform_position_facts），放任桥接改大，等于让它自己定
    # 上限——报 1000 手再伪造盈利就能「已核验」进榜（2026-11-10 Strix 扫描）。
    # Never above the ordered lots (MT5 can under-fill, never over-fill): the opening
    # order's volume caps closing legs in the P&L plausibility check, so letting the
    # bridge raise it would let it pick its own bound.
    if req.volume is not None:
        ordered = order.volume
        values["volume"] = min(req.volume, ordered) if ordered and ordered > 0 else req.volume
    # 挂单挂出成功：票号同时写进 mt5_position。MT5 里挂单触发后生成的仓位沿用
    # 这张挂单的票号，所以现在记下来，等它成交再平仓时，平仓明细按仓位号归属
    # （order_payload.OPENED_POSITION）不用任何回填就能对上。
    # A placed pending order: record its ticket as mt5_position too. The position it
    # eventually opens keeps that ticket, so the later close attributes correctly
    # (see OPENED_POSITION) with no backfill.
    if final_status == "PLACED" and req.mt5Ticket:
        values["mt5_position"] = req.mt5Ticket
    # 兜底路由时补上实际执行账号，指定过目标账号的订单不覆盖已有值。
    # Backfill the actual executing account for fallback-routed orders; never
    # overwrite an order that already specified its target account.
    # 订单自己指定过账号就以订单为准（回执报的 login 不能把打章换到别的账号上）。
    # The order's own account wins (a reported login can't redirect stamping elsewhere).
    login = order.mt5_login or reported_login
    if reported_login and not order.mt5_login:
        values["mt5_login"] = reported_login

    # 成交打章：从账号行拷贝 trade_mode 快照（设计 §1.2），失败/拒绝不打章。
    # 认 FILLED 与挂出成功的挂单（PLACED，理由见 gamification/stamp.py）——
    # FAILED 是「不知道成没成」，打章等于当成交，正是要避免的。
    # Stamp the trade_mode snapshot from the account row on a genuine fill
    # (design §1.2), or on a placed pending order (see gamification/stamp.py);
    # rejected orders are left unstamped. Never FAILED — it means "we don't
    # know", and stamping it would assert a fill we can't prove.
    from app.services.gamification.stamp import is_stampable, lookup_trade_mode
    if is_stampable(final_status, order.action):
        tm = lookup_trade_mode(db, user_id, login)
        if tm is not None:
            values["trade_mode"] = tm

    # 操作日志「结果更正」（设计 §4.2 trade.corrected）要的原状态与订单字段，**必须在下面的
    # UPDATE 之前**从内存里取：会话 expire_on_commit=True，提交后再读 order.status 拿到的
    # 已经是新值（而且会为此多发一条 SELECT）。只在原状态可能被更正时才拍快照；纯内存读，
    # 不发语句。
    # The activity log's trade.corrected needs the prior status and the order's
    # fields, read from memory *before* the UPDATE: with expire_on_commit=True a read
    # after the commit returns the new value (and costs a SELECT). Snapshotted only
    # when the prior status is correctable; memory only, no statement.
    # note：原来那条 FAILED 是不是桥接超时作废（当时告诉用户「已自动取消，请重新下单」），
    # 同样趁 message 还没被下面的 UPDATE 覆写时取（见 correction_note）。
    # note: whether that FAILED was the bridge's timeout void (the user was told
    # "cancelled, re-place it"), read before the UPDATE below overwrites message.
    prev_status = order.status
    correction = (
        correction_snapshot(
            order, mt5_login=login, vol=values.get("volume", order.volume), px=req.filledPrice,
            note=correction_note(order.message),
        )
        if prev_status in CORRECTABLE_STATUSES else None
    )

    # 真实回执覆盖状态（包括迟到回执纠正已超时作废的 FAILED——实际执行结果为准），
    # 但已是终态的不覆盖：这正是幂等判重，现在由 WHERE 条件表达。
    # The genuine result wins, including a late result correcting a timed-out
    # FAILED order — reality beats our assumption. Already-terminal rows are left
    # alone: that's the idempotency check, now expressed by the WHERE clause.
    claimed = (
        db.query(Order)
        .filter(Order.id == order.id, Order.status.notin_(("FILLED", "REJECTED", "PLACED")))
        .update(values, synchronize_session=False)
    )
    db.commit()
    if not claimed:
        return order, True

    # 抢占成功、原来是失败 / 已撤回、这次真成交了：记一条「结果更正」。业务已经提交，
    # 日志自己开一个短事务；会话的连接刚在 commit 时还回池里，下面 refresh 才再取，
    # 所以前后不会同时占两条连接。从不抛异常。
    # Claimed, previously failed / cancelled, now actually filled: record a
    # correction. The business has committed, so the log takes its own short
    # transaction; the session handed its connection back at the commit and only
    # takes one again for the refresh below, so two are never held at once. Never raises.
    if correction is not None:
        record_correction(correction, was=prev_status, now=final_status, bind=db)

    db.refresh(order)
    return order, False


def _close_all_summary_bg(user_id: str, client_order_id: str) -> None:
    """后台线程里自己开会话补发一键平仓汇总（请求那条会话在响应发出后就关了）。
    Send the close-all summary from a worker thread with its own session (the request's
    session is closed once the response is out)."""
    db = SessionLocal()
    try:
        close_all.push_summary_for_child(db, user_id, client_order_id)
    finally:
        db.close()


def _result_push_args(order: Order) -> tuple[str, str, str, str] | None:
    """回执之后要发的 Web Push（user 之外的参数）；不需要推送返回 None。
    The Web Push to send after a result (args after user_id), or None for no push."""
    # Web Push 通知（若用户开启了对应事件类型）：跳过自动仓管生成的指令——
    # 那类指令已经在触发那一刻（auto_manage.evaluate_positions）单独推送过
    # 一次"自动仓管触发"通知，回执阶段不用再重复通知同一个动作。
    # Web Push notification (if the user has this event type enabled): skip
    # commands auto-management generated — those already got an
    # "auto-manage triggered" push at the moment the rule fired
    # (auto_manage.evaluate_positions), no need to notify the same action twice.
    if order.client_order_id.startswith(AUTO_PREFIX):
        return None
    # 标题里的品种名去掉券商后缀：平仓 / 改单行存的是持仓上的 MT5 名字（XAUUSD.s）。
    # The title shows the symbol without the broker suffix (close / modify rows store
    # the position's MT5 name).
    sym = display_symbol(order.symbol)
    if order.status == "PLACED":
        # 「已挂出」不是「已成交」，措辞必须分开：用户看到"成交"会以为仓位已经
        # 建立，从而按已有仓位去设止损、算风险，而实际上什么都还没发生。
        # "Placed" must not read as "filled": a user told their order filled will
        # manage a position that does not exist yet.
        return (
            EVENT_ORDER_FILLED,
            f"挂单已挂出 {sym}",
            f"{order.side} {order.volume} 手 @ {order.price}｜触发后才会成交 / fills when triggered",
        )
    if order.status == "FILLED":
        return (
            EVENT_ORDER_FILLED,
            f"订单已成交 {sym}",
            f"{order.side} {order.volume} 手 @ {order.filled_price}",
        )
    if order.status == "FAILED":
        # FAILED 是「不知道成没成」，措辞绝不能说成「被拒绝」——那是在请用户重下，
        # 而重下正是这个状态下最危险的动作（可能已经成交，再下就是双倍仓位）。
        # FAILED means "we don't know". It must never read as "rejected",
        # which invites a retry — the single most dangerous action here, since
        # the order may already have filled and a retry doubles the position.
        return (
            EVENT_ORDER_REJECTED,
            f"执行结果未确认 {sym}",
            f"{order.message or '-'}｜请先在 MT5 核对持仓再决定是否重试 / verify the position before retrying",
        )
    return (EVENT_ORDER_REJECTED, f"订单被拒绝 {sym}", order.message or "-")


async def _result_followups(
    user_id: str, client_order_id: str, close_all_child: bool,
    push_args: tuple[str, str, str, str] | None,
) -> None:
    """回执 ack 之后的后台收尾：Web Push / 一键平仓汇总。慢（要逐个连 FCM/APNs，
    最长 10 秒）所以绝不放在 ack 前面，桥接的「回执→重读持仓→领下一条指令」不等它。
    异常只记日志。
    Post-ack background work: Web Push / close-all summary. Slow (per-subscription
    FCM/APNs calls, up to 10s), so never ahead of the ack. Errors are only logged."""
    try:
        if close_all_child:
            await run_in_threadpool(_close_all_summary_bg, user_id, client_order_id)
        elif push_args is not None:
            await dispatch_event_push_async(user_id, *push_args)
    except Exception:  # noqa: BLE001
        logger.exception("bridge_result 后台推送失败 / background push failed (user=%s)", user_id)


@router.post("/result")
async def bridge_result(
    req: BridgeResultRequest,
    background: BackgroundTasks,
    user: User = Depends(get_bridge_user),
    db: Session = Depends(get_db),
):
    """桥接程序回报执行结果 / bridge reports execution result."""
    order, duplicate = await run_in_threadpool(_result_db_work, db, user.id, req)

    if order is None:
        raise HTTPException(status_code=404, detail="订单不存在 / Order not found")
    if duplicate:
        return {"ok": True, "duplicate": True}

    # ORDER_UPDATE 的 WS 推送保持在响应之前（用户看到订单状态不受影响）。
    # The ORDER_UPDATE WS push stays ahead of the response.
    await manager.push_to_client(user.id, order_update_payload(order))

    # 一键平仓的子指令：逐条不推，整批回执齐了由 close_all 发一条汇总。十笔仓位
    # 十条通知既吵又看不出结果，而"全部平仓"这个动作用户只做了一次。
    # Close-all children: no per-command push; close_all sends one summary once
    # the whole batch has resolved. Ten positions must not mean ten notifications
    # for what the user experienced as a single action.
    is_child = close_all.is_close_all(order.client_order_id)
    background.add_task(
        _result_followups,
        user.id,
        order.client_order_id,
        is_child,
        None if is_child else _result_push_args(order),
    )
    # 后台推送用自己的会话，请求这条连接先还掉 / the follow-ups use their own session; release this one
    await run_in_threadpool(release_connection, db)
    return {"ok": True}


def _finite_number(v: Any) -> int | float:
    """有限的 JSON 数：int / float 原样返回（不转换类型），NaN / ±Infinity、字符串、布尔一律拒。
    A finite JSON number, returned as is (no type coercion); NaN / ±Infinity, strings and
    booleans are rejected."""
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise ValueError("must be a number")
    if isinstance(v, float) and not math.isfinite(v):
        raise ValueError("must be a finite number")
    return v


def _numeric_id(v: Any) -> int | str:
    """ticket / login：非布尔的整数，或纯数字字符串，原样返回。
    ticket / login: a non-bool int or an all-digit string, returned unchanged."""
    if isinstance(v, int) and not isinstance(v, bool):
        return v
    if isinstance(v, str) and 0 < len(v) <= 20 and v.isascii() and v.isdigit():
        return v
    raise ValueError("must be an integer or a numeric string")


FiniteNumber = Annotated[int | float, PlainValidator(_finite_number)]
NumericId = Annotated[int | str, PlainValidator(_numeric_id)]


def _has_non_finite(v: Any) -> bool:
    if isinstance(v, float):
        return not math.isfinite(v)
    if isinstance(v, dict):
        return any(_has_non_finite(x) for x in v.values())
    if isinstance(v, list):
        return any(_has_non_finite(x) for x in v)
    return False


class _BridgeRow(BaseModel):
    """未知键照收，但其中也不许有 NaN / ±Infinity：它们同样原样进 WS 推送与快照。
    Unknown keys are allowed, but not with NaN / ±Infinity inside: they reach the WS
    push and snapshots verbatim too."""
    model_config = ConfigDict(extra="allow")

    @model_validator(mode="after")
    def _extras_finite(self):
        if self.__pydantic_extra__ and _has_non_finite(self.__pydantic_extra__):
            raise ValueError("extra fields must not contain NaN / Infinity")
        return self


class BridgePositionRow(_BridgeRow):
    """桥接上报的一行持仓（形状见 bridge/mt5_worker._positions_payload）。

    以前 `data` 是裸 list，任何东西都原样进 WS 推送、Redis 快照、自动仓管和比赛结束拍照。
    一个 NaN 盈亏写成 JSON 是裸 `NaN`——前端 JSON.parse 当场抛错、整张持仓表停更，而且
    还会进比赛结束快照与浮亏核对。这里只卡类型：数值必须是有限数（不做 int→float 转换），
    ticket / login 是整数或纯数字字符串；全部可缺省（旧桥接 / 部分字段缺失照收），未知键
    放行（extra="allow"）。下游拿到的是 model_dump(exclude_unset=True)——没上报的键不会被
    补成 None，字段声明顺序与桥接的输出顺序一致，所以对真实桥接而言 dict 一字不差。
    One position row as the bridge reports it. `data` used to be a bare list, so anything
    went straight into the WS push, the Redis snapshot, auto-manage and the comp end
    capture; a NaN profit serialises as bare `NaN`, which kills JSON.parse on the client.
    Only types are enforced: numbers must be finite (no int->float coercion), ticket /
    login an int or digit string; every field optional and unknown keys allowed. Downstream
    receives model_dump(exclude_unset=True), with fields declared in the bridge's own
    order, so a real bridge's dicts come through byte-for-byte.
    """
    ticket: NumericId | None = None
    symbol: str | None = Field(default=None, max_length=64)
    side: str | None = Field(default=None, max_length=16)
    volume: FiniteNumber | None = None
    profit: FiniteNumber | None = None
    entryPrice: FiniteNumber | None = None
    currentPrice: FiniteNumber | None = None
    stopLoss: FiniteNumber | None = None
    takeProfit: FiniteNumber | None = None
    login: NumericId | None = None
    swap: FiniteNumber | None = None


class BridgePendingOrderRow(_BridgeRow):
    """桥接上报的一张挂单（形状见 bridge/mt5_worker._pending_orders_payload），规则同上。
    One pending order as the bridge reports it; same rules as BridgePositionRow."""

    ticket: NumericId | None = None
    symbol: str | None = Field(default=None, max_length=64)
    type: str | None = Field(default=None, max_length=32)
    side: str | None = Field(default=None, max_length=16)
    volume: FiniteNumber | None = None
    price: FiniteNumber | None = None
    stopLoss: FiniteNumber | None = None
    takeProfit: FiniteNumber | None = None
    login: NumericId | None = None


# 单次持仓 / 挂单上报的行数上限。桥接只报本平台魔术号的仓位，按 MAX_POLL_ACCOUNTS 个终端
# 算也远到不了；以前这里没有上限，16MB 的桥接请求体能塞进十万行，逐行进推送、快照与评估。
# Per-report row cap for positions / pending orders. The bridge only reports this
# platform's magic-number positions, nowhere near this even across MAX_POLL_ACCOUNTS
# terminals; there was no cap before, and the 16MB bridge body could carry ~100k rows.
MAX_POSITIONS_PER_REPORT = 2000


def _rows_as_dicts(rows: list[BaseModel] | None) -> list[dict] | None:
    if rows is None:
        return None
    return [r.model_dump(exclude_unset=True) for r in rows]


class BridgePositionsRequest(BaseModel):
    data: list[BridgePositionRow] = Field(default=[], max_length=MAX_POSITIONS_PER_REPORT)
    # 券商服务器上真实挂着的挂单（桥接 >= 1.4.3）。可选：旧桥接不带这个键，
    # 此时**不推**空列表——推空会把前端那份挂单清掉，而"旧桥接没上报"并不等于
    # "这个账号没有挂单"。None 与 [] 必须区分，所以缺省是 None 而不是 []。
    # Pending orders living at the broker (bridge >= 1.4.3). Optional, and when
    # absent nothing is pushed: an empty push would clear the frontend's list, but
    # "an old bridge didn't report" is not "this account has no pending orders".
    # None and [] mean different things, hence the None default.
    pendingOrders: list[BridgePendingOrderRow] | None = Field(
        default=None, max_length=MAX_POSITIONS_PER_REPORT)


async def _positions_body(request: Request) -> BridgePositionsRequest:
    """自己解析 /bridge/positions 的请求体，校验失败给一个**能序列化**的 422。

    FastAPI 默认的 422 会把出错的原值（input）原样回显；值是 NaN / Infinity 时，回显本身
    又不是合法 JSON，JSONResponse 渲染直接抛错——本该是 422 的请求变成 500。这里去掉
    input / ctx 再回，loc 仍按 FastAPI 的形状带 "body" 前缀。
    Parse the /bridge/positions body ourselves so a validation failure is a 422 that
    can actually be serialised. FastAPI's default 422 echoes the offending input; for
    NaN / Infinity that echo is itself not valid JSON, so rendering raises and the 422
    becomes a 500. input / ctx are dropped; loc keeps FastAPI's "body" prefix."""
    try:
        raw = await request.json()
    except ValueError:
        raise HTTPException(status_code=422, detail=[
            {"type": "json_invalid", "loc": ["body"], "msg": "JSON decode error"}])
    try:
        return BridgePositionsRequest.model_validate(raw)
    except ValidationError as e:
        errors = e.errors(include_url=False, include_context=False, include_input=False)
        for err in errors:
            err["loc"] = ["body", *err["loc"]]
        raise HTTPException(status_code=422, detail=errors)


@router.post("/positions")
async def bridge_positions(
    # 先鉴权、再解析请求体：没带对 Token 的请求一律 401 / 429，不先告诉它请求体哪里不对。
    # Authenticate before parsing the body: a bad token gets 401 / 429, not body feedback.
    user: User = Depends(get_bridge_user),
    req: BridgePositionsRequest = Depends(_positions_body),
    db: Session = Depends(get_db),
):
    """桥接程序上报持仓 / bridge reports open positions.

    上报同时驱动自动仓位管理（PRO）：对本平台开出的仓位评估保本/追踪/分批
    规则，需要动作时向指令队列写入 MODIFY/CLOSE，由桥接下一拍拉取执行。
    评估失败绝不影响持仓上报本身。
    The report also drives auto position management (PRO): platform-opened
    positions are evaluated against the break-even/trailing/partial rules and
    any required MODIFY/CLOSE commands are enqueued for the bridge's next
    poll. An evaluation failure never breaks the report itself.
    """
    # push_positions 内部会缓存快照、附带按 login 汇总的浮动盈亏，并跳过与上一拍
    # 完全相同的推送。账户卡片因此和持仓表同源同拍，不再等 /bridge/accounts 那条
    # 5 秒轮询。
    # push_positions caches the snapshot, attaches per-login floating P/L, and
    # skips ticks identical to the previous one. The account card now shares the
    # positions table's data instead of waiting on the 5s /bridge/accounts poll.
    # 下游一律拿普通 dict（与改类型之前完全一样），见 BridgePositionRow。
    # Downstream keeps receiving plain dicts, exactly as before; see BridgePositionRow.
    rows = _rows_as_dicts(req.data)
    pending = _rows_as_dicts(req.pendingOrders)
    await manager.push_positions(user.id, rows, source="bridge")
    if pending is not None:
        await manager.push_pending_orders(user.id, pending, source="bridge")
    # 拿实时持仓给个人胜率对账：给仍持仓的本平台仓位盖时间戳，让平仓明细漏报的
    # 仓位最终退出"进行中"。对账失败绝不影响持仓上报本身。
    # Reconcile personal win-rate against live positions: stamp still-open
    # platform positions so ones with missed close-legs eventually leave
    # "进行中". A reconciliation failure never breaks the report itself.
    try:
        await run_in_threadpool(mark_positions_seen, db, user.id, rows)
    except Exception:
        logger.exception("position reconciliation failed (user=%s)", user.id)
    try:
        await run_in_threadpool(evaluate_positions, db, user.id, rows, source="bridge")
    except Exception:
        logger.exception("auto_manage evaluation failed (user=%s)", user.id)
    return {"ok": True}


class BridgeQuote(BaseModel):
    symbol: str = Field(max_length=32)
    # 上报该报价的 MT5 账号 login：下单确认页按用户选中的账户取对应报价，
    # 而不是跨账户合并后的一份，不同交易商的报价可能不同。可选（而非必填）
    # 是迁移期的兼容考虑：旧版 Bridge.exe（v1.3.7 及更早）还没打包发布这个
    # 新字段，若设为必填，旧版桌面程序上报的每一条报价都会被 422 拒收——
    # 见 manager.update_quotes，缺 login 的条目会被安静丢弃而不是报错。
    # The MT5 login that reported this quote: the order-confirmation page
    # looks up the quote for whichever account the user selected, rather than
    # a cross-account merged one — different brokers can quote differently.
    # Optional (not required) for migration compatibility: older Bridge.exe
    # builds (v1.3.7 and earlier) haven't been repackaged with this new field
    # yet: making it required would 422-reject every quote reported by the
    # currently-deployed desktop app — see manager.update_quotes, which
    # silently drops entries missing login instead of erroring.
    login: str | None = Field(default=None, pattern=LOGIN_PATTERN)
    # 报价拒 NaN / ±Infinity：原样推给前端，裸 NaN 会让 JSON.parse 抛错、报价面板停更。
    # Quotes reject NaN / ±Infinity: they are pushed as is, and a bare NaN breaks JSON.parse.
    bid: float = Field(allow_inf_nan=False)
    ask: float = Field(allow_inf_nan=False)
    digits: int | None = Field(default=None, ge=0, le=10)
    ts: str | None = Field(default=None, max_length=40)
    # 券商对该品种的真实合约规格（桥接 v1.3.23 起上报，见 mt5_worker._symbol_spec）：
    # 每手标的数量、最小变动价位及其亏损方向的盈亏（账户货币）。网页端下单表单
    # 拿它算风险金额 / 按风险%建议手数，不再依赖写死的合约规模表。全部可选：
    # 旧版桥接不带，网页端自动退回估算表。原样透传给前端（update_quotes 存整条）。
    # The broker's real contract spec (bridge >= 1.3.23): units per lot, tick
    # size and loss-side tick value in the deposit currency. Optional so older
    # bridges keep working; passed through to the web app as-is.
    contractSize: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    tickSize: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    tickValue: float | None = Field(default=None, gt=0, allow_inf_nan=False)


# 单次报价条数上限：桥接每个终端只报几个平台品种（mt5_worker.QUOTE_SYMBOLS），按
# MAX_POLL_ACCOUNTS 个终端算也远不到这个数；每用户累计键数另由 connection_manager 封顶。
# Per-request quote cap: the bridge reports a handful of platform symbols per terminal;
# the per-user key total is capped separately in connection_manager.
MAX_QUOTES_PER_REPORT = 500


class BridgeQuotesRequest(BaseModel):
    data: list[BridgeQuote] = Field(default=[], max_length=MAX_QUOTES_PER_REPORT)


@router.post("/quotes")
async def bridge_quotes(
    req: BridgeQuotesRequest,
    user: User = Depends(get_bridge_user),
):
    """桥接程序上报按账户区分的实时报价（bid/ask）。仅把发生变化的条目推给
    前端，控制 WebSocket 流量。
    Bridge reports live bid/ask quotes per account. Only changed entries are
    pushed to clients to keep WebSocket traffic minimal.
    """
    incoming = [q.model_dump() for q in req.data]
    changed = await manager.update_quotes_async(user.id, incoming)
    if changed:
        await manager.push_to_client(user.id, {"type": "QUOTES", "data": changed})
    return {"ok": True}


# ---------- 真实平仓明细上报（个人胜率用）/ closed-trade reporting (for personal win-rate) ----------
# 平仓腿数值的绝对上限：价格（BTC 十万量级，留足余量）与金额（单腿盈亏 / 费用，账户币种，
# 美分账户也够）。只挡垃圾值。/ Absolute bounds for leg prices and money amounts; garbage only.
TRADE_PRICE_MAX = 1e8
TRADE_MONEY_MAX = 1e9


def _as_utc(dt: datetime) -> datetime:
    """库里的时间是无时区的 UTC，桥接报的带时区；比较前统一成带时区的 UTC。
    DB datetimes are naive UTC, bridge ones are aware; normalise before comparing."""
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)


class BridgeClosedTrade(BaseModel):
    """桥接程序上报的一笔 MT5 平仓成交（可能是部分平仓）。
    One MT5 closing deal reported by the bridge (may be a partial close)."""

    login: str = Field(pattern=LOGIN_PATTERN)
    symbol: str = Field(max_length=32)
    side: str = Field(pattern=r"^(BUY|SELL)$")
    # 数值字段一律拒 NaN / ±Infinity 并给绝对上下限：这些值直接进胜率 / 榜单 / 勋章的求和与
    # 排序，一个 NaN 就能让整页统计 500 或把排序搅乱（JSON 里 NaN / Infinity 字面量 Python
    # 是能解析的）。上限按"任何真实单腿都到不了"取，只挡垃圾值，不替代下面的合理性核对。
    # Every number rejects NaN / ±Infinity and has absolute bounds: these feed win-rate,
    # board and badge sums and sorts, where one NaN 500s or scrambles the page. The
    # bounds only stop garbage; the plausibility check below does the real screening.
    closeVolume: float = Field(gt=0, le=10000, allow_inf_nan=False)
    closePrice: float = Field(ge=0, le=TRADE_PRICE_MAX, allow_inf_nan=False)
    profit: float = Field(ge=-TRADE_MONEY_MAX, le=TRADE_MONEY_MAX, allow_inf_nan=False)
    positionTicket: int = Field(gt=0)
    dealTicket: int = Field(gt=0)
    closedAt: datetime
    # ---- MT5 历史「仓位」视图的其余字段（桥接 v1.3.23 起上报，见 mt5_worker._closed_trades_payload）。
    # 全部可选：旧版桥接不带，落库为空，等回扫补齐。手续费 / 隔夜利息 / 毛盈亏是这条
    # 平仓腿分摊到的份额；reason 是桥接侧从终端枚举转好的名字。
    # The rest of MT5's positions-view fields (bridge >= 1.3.23), all optional so
    # older bridges keep working. Fees / gross are this leg's allocated share.
    openTime: datetime | None = None
    openPrice: float | None = Field(default=None, ge=0, le=TRADE_PRICE_MAX, allow_inf_nan=False)
    grossProfit: float | None = Field(
        default=None, ge=-TRADE_MONEY_MAX, le=TRADE_MONEY_MAX, allow_inf_nan=False)
    commission: float | None = Field(
        default=None, ge=-TRADE_MONEY_MAX, le=TRADE_MONEY_MAX, allow_inf_nan=False)
    swap: float | None = Field(
        default=None, ge=-TRADE_MONEY_MAX, le=TRADE_MONEY_MAX, allow_inf_nan=False)
    sl: float | None = Field(default=None, ge=0, le=TRADE_PRICE_MAX, allow_inf_nan=False)
    tp: float | None = Field(default=None, ge=0, le=TRADE_PRICE_MAX, allow_inf_nan=False)
    reason: str | None = Field(default=None, max_length=16)
    comment: str | None = Field(default=None, max_length=64)
    # 费用分摊算法版本：2 = 只看成交记录的稳定算法（桥接 v1.3.24 起），后端据此允许
    # 覆盖旧的费用 / 净盈亏；缺省 / 其它值只补空列（见 closed_trade_store.upsert_leg）。
    # Fee-allocation version: 2 = scan-independent (bridge >= 1.3.24), allowed to
    # overwrite older fee/net values; anything else only fills nulls.
    feeAlloc: int | None = None


# 单次平仓腿条数上限：桥接按 100 条一批上报（bridge_app._TRADES_PER_POST），留足余量。
# Per-request leg cap: the bridge posts in batches of 100; generous headroom.
MAX_TRADES_PER_REPORT = 500
# 每用户累计「未核验」平仓腿上限（2026-10-26 安全审计）：核不过的腿照常入库是有意的（回执
# 丢失等正当原因），但 dealTicket 是桥接随便填的，不封顶就能无限往共享库里灌行。到顶后
# 新的未核验腿不再落库（计入被拒），已核验的腿与已有腿的补列不受影响。真实账户一年也就
# 几千笔。/ Per-user cap on stored unverified legs: they are kept on purpose, but deal
# tickets are client-chosen, so without a cap one user could grow the shared table
# forever. Past it, new unverified legs are dropped; verified legs and enrichment are not.
MAX_UNVERIFIED_LEGS_PER_USER = 50000
# 不分核没核过的总上限。/ Cap on stored legs altogether, verified or not.
MAX_LEGS_PER_USER = 200000


class BridgeClosedTradesRequest(BaseModel):
    data: list[BridgeClosedTrade] = Field(default=[], max_length=MAX_TRADES_PER_REPORT)


# 归属核验的仓位号集合搬到 services/trade_performance.known_position_ids；
# 保留别名，落库路径与既有测试的调用不动。
# Moved to services/trade_performance.known_position_ids; alias kept for callers.
_known_position_ids = known_position_ids


def _live_bridge_logins(db: Session, user_id: str, logins: set[str]) -> set[str]:
    """本用户名下仍挂着（未软删）桥接行的 login。桥接上报的平仓腿只收这些账号的。
    Logins this user still has a live (not removed) bridge row for."""
    if not logins:
        return set()
    rows = (
        db.query(MT5Account.login)
        .filter(
            MT5Account.user_id == user_id,
            MT5Account.source == "bridge",
            MT5Account.login.in_(list(logins)),
            not_removed(),
        )
        .all()
    )
    return {r[0] for r in rows}


def _trade_history_db_work(
    db: Session, user_id: str, legs: list["BridgeClosedTrade"]
) -> tuple[int, int, int]:
    """核验 + 落库，返回 (新插入条数, 未通过核验条数, 被拒条数)。

    被拒：这条腿的账号不是本人仍挂着的桥接账号（只经 gateway 绑定、已删除、或根本不是
    本人的），或者本人绑过这个账号的直连——撤销、解绑之后也一样：以前只看仍有效的绑定，
    解绑再挂条桥接行就能往直连时期的订单上补假平仓（审计 2026-12-25，H2）。这类腿没有任何正当理由走桥接通道上来——而 known_position_ids 会认 gateway
    订单的仓位号，不挡的话，拿自己的 API Token 就能给直连账户的真实仓位伪造一条
    verified 的高盈利平仓腿进比赛成绩；还会抢先占住 deal_ticket，让网关稍后写入的真腿
    只能补空列、永远继承伪造腿的结论。所以直接丢弃，不入库。

    与 `_result_db_work` 同样的理由抽成模块级函数：端点把它丢进线程池执行，
    留在闭包里就没法单独测——而这里的判定逻辑正是最需要测的部分。
    Returns (inserted, unverified, rejected). Legs for logins without a live bridge
    row are dropped: known_position_ids also matches gateway orders, so they would
    otherwise let a user forge verified profits onto a direct-connect account and
    squat the deal_ticket the gateway later writes.
    """
    leg_logins = {leg.login for leg in legs}
    # 有过 gateway 行就不收：_upsert_account 按 (login, server) 建行，换个服务器名就能给
    # 直连账号临时挂一条桥接行，报完伪造腿再删掉、连 nonGateway 标记一起抹掉。
    # Any gateway row, past or present, wins: _upsert_account keys rows by (login, server), so a
    # throwaway bridge row under another server name must not open this channel.
    bridged = _live_bridge_logins(db, user_id, leg_logins) - gateway_logins_ever(
        db, user_id, leg_logins)
    accepted = [leg for leg in legs if leg.login in bridged]
    rejected = len(legs) - len(accepted)
    accepted_logins = {leg.login for leg in accepted}
    known = _known_position_ids(db, user_id, accepted_logins)
    # 盈亏合理性核对要用的账号信息（币种 / 后缀 / 自报余额），与已入库的成交号（重发的腿
    # 结论早已定下，不再查行情）。各一次查询。
    # Account facts for the plausibility check, and the deal tickets already stored
    # (a re-sent leg's verdict is settled, so it skips the candle query). One query each.
    acct_by_login: dict[str, MT5Account] = {}
    stored_deals: set[tuple[str, int]] = set()
    if accepted_logins:
        for r in (
            db.query(MT5Account)
            .filter(
                MT5Account.user_id == user_id,
                MT5Account.source == "bridge",
                MT5Account.login.in_(list(accepted_logins)),
                not_removed(),
            )
            .all()
        ):
            acct_by_login.setdefault(r.login, r)
        # 分块查：回扫一批可能上千条，别把 IN 列表撑过驱动的参数上限。
        # Chunked: a rescan batch can run into the thousands of tickets.
        deal_tickets = sorted({leg.dealTicket for leg in accepted})
        for i in range(0, len(deal_tickets), 500):
            stored_deals.update(
                (row[0], int(row[1]))
                for row in db.query(ClosedTrade.mt5_login, ClosedTrade.deal_ticket)
                .filter(
                    ClosedTrade.user_id == user_id,
                    ClosedTrade.mt5_login.in_(list(accepted_logins)),
                    ClosedTrade.deal_ticket.in_(deal_tickets[i:i + 500]),
                )
                .all()
            )
    # 本人已入库的未核验腿数：到 MAX_UNVERIFIED_LEGS_PER_USER 就不再收新的未核验腿。
    # Stored unverified legs so far; new ones stop at MAX_UNVERIFIED_LEGS_PER_USER.
    unverified_stored = total_stored = 0
    if accepted:
        verified_stored, total_stored = (
            db.query(func.coalesce(func.sum(case((ClosedTrade.verified.is_(True), 1), else_=0)), 0),
                     func.count(ClosedTrade.id))
            .filter(ClosedTrade.user_id == user_id)
            .one()
        )
        unverified_stored = total_stored - verified_stored
    inserted = 0
    unverified = 0
    implausible = 0
    for leg in accepted:
        is_ours = (leg.login, leg.positionTicket) in known
        is_new = (leg.login, leg.dealTicket) not in stored_deals
        if is_new:
            if total_stored >= MAX_LEGS_PER_USER:
                rejected += 1
                continue
            total_stored += 1
        payload = leg.model_dump()
        # 归属对得上、且是新腿：再拿服务端行情核一遍盈亏。超出物理上限的照常入库但标
        # verified=False——所有公开统计只认 True，于是它不计分（2026-10-10 产品决定）。
        # 开仓时间缺省时用平台订单记的（核对要用区间，不能让桥接靠不报开仓时间关掉它），
        # 品种也要和平台订单对得上（不能挑一个波动大的品种把上限撑大）。
        # Attributed new legs also get the P&L plausibility check; implausible ones are
        # stored with verified=False, which every public statistic excludes. A missing
        # openTime is taken from the platform order (omitting it must not switch the
        # check off), and the symbol must match the platform order's.
        if is_ours and is_new:
            acct = acct_by_login.get(leg.login)
            facts = platform_position_facts(db, user_id, leg.login, leg.positionTicket)
            if payload.get("openTime") is None and facts.get("open_time") is not None:
                payload["openTime"] = facts["open_time"]
            # 核对用平台记的开仓时间（有就用它）：桥接把开仓时间往前报能把行情区间撑大。
            # 落库的 openTime 仍是桥接报的（展示用），只有核对不信它。
            # The check uses the platform's open time when it has one: reporting an earlier
            # openTime widens the candle range. The stored openTime stays the bridge's.
            # 挂单没有平台开仓时间，就拿下单时刻给自报的开仓时间设下限（成交不会早于下单）。
            # Pending-origin positions have no platform open time; floor the reported one
            # with the placement time instead (a fill can't predate its order).
            check_leg = payload
            if facts.get("open_time") is not None:
                check_leg = {**payload, "openTime": facts["open_time"]}
            elif facts.get("placed_at") is not None and payload.get("openTime") is not None:
                placed = _as_utc(facts["placed_at"])
                if _as_utc(payload["openTime"]) < placed:
                    check_leg = {**payload, "openTime": placed}
            # 手数上限按整个仓位累计：同一仓位已核验的其他平仓腿要先扣掉，否则拆成多笔
            # 部分平仓、每笔都报满手数，照样能把上限撑大。
            # The lot cap is cumulative per position: other verified legs of the same
            # position are subtracted, or splitting into many full-size "partial
            # closes" would widen the bound again.
            remaining = None
            order_volume = facts.get("volume")
            prior_profit, prior_closed_at = 0.0, None
            if order_volume is not None and order_volume > 0:
                closed_before, prior_profit, prior_closed_at = (
                    db.query(func.coalesce(func.sum(ClosedTrade.close_volume), 0.0),
                             func.coalesce(func.sum(ClosedTrade.profit), 0.0),
                             func.max(ClosedTrade.closed_at))
                    .filter(
                        ClosedTrade.user_id == user_id,
                        ClosedTrade.mt5_login == leg.login,
                        ClosedTrade.position_ticket == leg.positionTicket,
                        ClosedTrade.deal_ticket != leg.dealTicket,
                        ClosedTrade.verified.is_(True),
                    )
                    .one()
                )
                remaining = max(float(order_volume) - float(closed_before), 0.0)
            ok, basis = leg_profit_plausible(
                db, check_leg,
                account_currency=getattr(acct, "account_currency", None),
                symbol_suffix=getattr(acct, "symbol_suffix", None),
                expected_symbol=facts.get("symbol"),
                expected_volume=remaining,
                order_volume=order_volume or None,
                prior_profit=float(prior_profit or 0.0),
                prior_closed_at=prior_closed_at,
            )
            if not ok:
                is_ours = False
                implausible += 1
                logger.warning(
                    "平仓腿盈亏超出行情上限，标未核验 / implausible leg profit: user=%s login=%s "
                    "deal=%s symbol=%s volume=%s profit=%s basis=%s",
                    user_id, leg.login, leg.dealTicket, leg.symbol, leg.closeVolume, leg.profit, basis,
                )
        if not is_ours:
            if is_new:
                if unverified_stored >= MAX_UNVERIFIED_LEGS_PER_USER:
                    rejected += 1
                    continue
                unverified_stored += 1
            unverified += 1
        # 撞去重键不再丢弃，只补空列（一次性回扫补齐旧记录），见 closed_trade_store。
        # "inserted" 计数把补齐也算进去：都是新落地的数据，都该推 CLOSED_TRADE_NEW。
        # 桥接是不可信通道（trusted=False）：已 verified 的腿重发不能改盈亏。
        # Duplicate keys back-fill null columns instead of being dropped (deep
        # rescans enrich old rows); enrichment counts as inserted for the push. The
        # bridge is untrusted: a re-send can't rewrite a verified leg's P&L.
        if upsert_leg(db, user_id, leg.login, payload, is_ours, trusted=False) in ("inserted", "enriched"):
            inserted += 1
    if inserted:
        # 新平仓落库 / 补列：胜率与已平仓明细的 60 秒缓存立刻作废。
        # New / enriched legs: drop the 60s win-rate and closed-trades caches.
        invalidate_trade_caches(user_id, {leg.login for leg in accepted})
    return inserted, unverified, rejected


@router.post("/trade-history")
async def bridge_trade_history(
    req: BridgeClosedTradesRequest,
    user: User = Depends(get_bridge_user),
    db: Session = Depends(get_db),
):
    """桥接程序上报真实平仓明细：按 (用户, 账号, MT5 成交编号) 去重后落库。

    与用户是否通过网页下单/平仓无关——只要仓位当初是本平台开的，后续不管是
    网页平仓还是在 MT5 客户端手动平仓，都会被上报到这里。

    **服务端归属核验**：这个端点的数据来自用户自己电脑上的桥接程序，凭的是该
    用户自己的 API Token。"只收本平台开的仓位"这条规则原本只跑在客户端（靠魔术
    号码筛选），服务端收到什么写什么——任何人都能用自己的 token 直接 POST 一批
    凭空捏造的盈利记录。这里补上与 gateway 通道同款的核对（见 routers/gateway.py
    的 _save_closed_trades）：平仓腿的 (账号, 仓位编号) 必须对得上本用户一笔已成交
    的开仓订单，对得上才 verified=True。

    核不过的记录**照常入库**、只是标 False：回执丢失、历史遗留等正当原因都会让
    订单侧缺号，因存疑就丢掉用户真实的交易记录代价更大。凡是"对外代表用户成绩"
    的统计（未来的排行榜/比赛/等级考核）都只应认 True。

    Bridge reports real closing deals, deduped by (user, login, deal ticket).
    Adds the server-side attribution check the bridge channel never had (the
    magic-number filter runs only on the user's own machine, so the endpoint
    used to store whatever it was sent): a leg's (login, position id) must match
    one of this user's filled opening orders. Unmatched legs are still stored,
    flagged verified=False, since a lost fill callback is a legitimate cause —
    but any statistic that represents the user's record to others must require
    True.
    """
    if not req.data:
        return {"ok": True, "inserted": 0}

    inserted, unverified, rejected = await run_in_threadpool(
        _trade_history_db_work, db, user.id, req.data
    )

    if rejected:
        logger.warning(
            "平仓明细被拒：用户 %s 本次 %d 条中有 %d 条的账号没有本人的桥接绑定 / "
            "%d of %d reported legs had no live bridge binding",
            user.id, len(req.data), rejected, rejected, len(req.data),
        )

    # 核不过的记录留一条日志：正式启用"只认 verified"之前，先靠它观察真实世界里
    # 有多少**正当**记录会被误判（回执丢失、历史遗留），避免日后一刀切误伤。
    # Log unverified legs: before anything starts requiring verified=True, this
    # is how we learn how many legitimate records would be caught by it.
    if unverified:
        logger.warning(
            "平仓明细归属核验：用户 %s 本次 %d 条中有 %d 条对不上本平台订单 / "
            "%d of %d reported legs matched no platform order",
            user.id, len(req.data), unverified, unverified, len(req.data),
        )

    # 有新平仓就立刻通知前端重拉，别等它自己的 45 秒轮询。
    # 上报是幂等的（唯一约束去重），所以只在真有新增时推，避免每轮都发无用消息。
    # Nudge the web app as soon as something new lands instead of waiting for
    # its own 45s poll. Reports are idempotent, so only push on real inserts.
    if inserted:
        await manager.push_to_client(user.id, {"type": "CLOSED_TRADE_NEW"})

    return {"ok": True, "inserted": inserted, "rejected": rejected}


# ---------- 用户面向：Bridge 版本状态 / user-facing: Bridge version status ----------
@router.get("/version-status")
async def bridge_version_status(user: User = Depends(get_current_user)):
    """网页端"有新版本 Bridge 可更新"提示用：该用户最近上报的版本 + 当前
    GitHub 最新发布版本。`current` 为 null 表示这个用户从未连过带版本号
    上报的 Bridge（旧版或从未连接）——前端此时不应该提示更新（没有基准可比）。
    Powers the web app's "a newer Bridge is available" notice: this user's
    most recently reported version + the current latest GitHub release.
    `current` being null means this user has never connected a
    version-reporting Bridge (an old build, or never connected) — the
    frontend shouldn't show an update notice with nothing to compare against.
    """
    latest = await run_in_threadpool(bridge_version_check.get_latest)
    return {
        "current": user.bridge_version,
        "latest": (latest or {}).get("latest"),
        "downloadUrl": (latest or {}).get("downloadUrl"),
    }


# ---------- 用户面向：账号列表与后缀设置 / user-facing: account list & suffix ----------
@router.get("/accounts", response_model=dict)
def list_accounts(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """列出当前用户的所有 MT5 账号 / list all MT5 accounts of the user."""
    rows = (
        db.query(MT5Account)
        .filter(MT5Account.user_id == user.id, not_removed())
        .order_by(MT5Account.login.asc())
        .all()
    )
    return accounts_payload(db, user, rows)


def accounts_payload(db: Session, user: User, rows: list[MT5Account]) -> dict:
    """/bridge/accounts 的响应体；rows 为该用户未删除的账号（按 login 升序）。/bootstrap 传入同一次
    请求里已查到的行。/ Response body from the user's non-removed rows, ordered by login;
    /bootstrap passes the rows it already loaded in the same request."""
    # 每个组只查一次（缓存命中时是纯内存读）/ one lookup per group (memory read when cached)
    blocked = {r.mt5_group: blocked_symbols(db, r.mt5_group) for r in rows if r.mt5_group}
    accounts = [
        MT5AccountOut(
            login=r.login,
            server=r.server,
            source=r.source,
            accountName=r.account_name,
            accountCurrency=r.account_currency,
            balance=r.balance,
            equity=r.equity,
            margin=r.margin,
            leverage=r.leverage,
            company=r.company,
            symbolSuffix=r.symbol_suffix or "",
            online=is_account_online(r),
            lastHeartbeat=r.last_heartbeat,
            needsReverify=is_revoked(r),
            revokedReason=r.revoked_reason,
            tradeMode=r.trade_mode,
            blockedSymbols=blocked.get(r.mt5_group, []) if r.mt5_group else [],
        )
        for r in rows
    ]
    # accountLimit：当前订阅等级最多可连接的账户数（含正被占用的 FREE 额外直连模拟名额，
    # 见 plans.shown_account_limit），null 表示不限。
    # brokerLock：合作券商限制的展示信息，供绑定页提示"仅支持 XX 账户"。
    # accountLimit: max accounts for the current plan, including FREE's extra
    # demo slot while it is in use; null means unlimited.
    # brokerLock: partner-broker lock display info for the Bind page notice.
    broker = get_broker_settings(db)
    return {
        "accounts": [a.model_dump(mode="json") for a in accounts],
        "accountLimit": shown_account_limit(user.plan, rows),
        "brokerLock": {
            "enabled": bool(broker.get("broker_lock_enabled")),
            "displayName": broker.get("broker_display_name") or "",
            # 归属推荐官填了自己的 MC 开户链接就用它，否则后台统一的券商推荐链接。
            # The owning ambassador's own MC link when set, else the admin referral URL.
            "referralUrl": agent_open_account_url(db, user) or broker.get("broker_referral_url") or "",
        },
    }


@router.delete("/accounts/{login}")
def delete_account(
    login: str,
    server: str | None = None,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """删除一个已知 MT5 账号（如已换券商的旧账号）。**软删**（见
    gateway_binding.REASON_USER_REMOVED）：行留着，历史战绩不丢；列表不再显示。

    在线账号拒绝删除：桥接仍在上报的话，下次轮询会立刻把它复活，
    删除只会看起来"闪一下又出现"，不如直接提示用户先断开。

    Remove a known MT5 account (e.g. a stale one after switching brokers). Soft
    delete: the row stays so the user's history keeps its owner; it just leaves
    the list. Refuses while online: the bridge's next poll would revive it.
    """
    # FOR UPDATE：两个同时到的删除（两个标签页）不会都记一条 mt5.unbind——后到的等先到的
    # 提交后按新行重判 not_removed()，拿到 None 走 404。同一条语句，不加往返（同直连解绑）。
    # FOR UPDATE: of two concurrent deletes (two tabs) only one logs mt5.unbind; the
    # second waits, re-checks not_removed() on the committed row and gets the 404.
    # Same statement, no extra round trip (as in the gateway unbind).
    row = (
        db.query(MT5Account)
        .filter(
            MT5Account.user_id == user.id,
            MT5Account.login == login,
            MT5Account.server == (server or None),
            not_removed(),
        )
        .with_for_update()
        .first()
    )
    if not row:
        raise HTTPException(status_code=404, detail="账号不存在 / Account not found")
    if is_account_online(row):
        raise HTTPException(
            status_code=409,
            detail="账号仍在线，请先断开桥接程序再删除 / Account is online; disconnect the bridge before deleting",
        )
    # 操作日志 mt5.unbind，随 mark_removed 的提交一起落库；上面 404 / 409 的路径不写。
    # Activity log, riding mark_removed's commit; the 404 / 409 paths above write nothing.
    log_unbind(db, row, user.id)
    mark_removed(db, row)
    # 绑定集合变了：胜率/已平仓明细的按用户缓存立刻作废。
    # The bound set changed: drop the per-user win-rate / closed-trades caches.
    invalidate_trade_caches(user.id, [login])
    invalidate_status_cache(user.id)
    return {"ok": True}


@router.post("/accounts/suffix")
def set_account_suffix(
    req: AccountSuffixRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """为指定账号设置品种后缀 / set symbol suffix for a specific account."""
    row = (
        db.query(MT5Account)
        .filter(MT5Account.user_id == user.id, MT5Account.login == req.login, not_removed())
        .order_by(gateway_first())
        .first()
    )
    if not row:
        raise HTTPException(status_code=404, detail="账号不存在 / Account not found")
    row.symbol_suffix = (req.symbolSuffix or "").strip()
    db.commit()
    # 快路径缓存里存着旧后缀，领指令那一拍会用它拼品种名 / the fast-path cache holds the old suffix
    invalidate_status_cache(user.id)
    return {"ok": True, "login": req.login, "symbolSuffix": row.symbol_suffix}


# ---------- 离线检测后台任务 / offline-detection background task ----------
async def offline_monitor_loop() -> None:
    """周期性检测账号从在线转离线并推送给前端。

    桥接停止轮询时不会再发 ACCOUNTS_STATUS，仅靠 last_heartbeat 过期，
    前端要等下次主动刷新才知道。此任务每 2 秒扫描一次，发现某用户的在线
    账号集合发生变化（尤其是变空）就主动推送，使断线在数秒内反映到前端。

    Periodically detect accounts that transitioned online->offline and push to
    clients. When the bridge stops polling it no longer sends ACCOUNTS_STATUS,
    so without this the UI only updates on the next manual refresh. Scanning
    every 2s and pushing on change makes a disconnect show up within seconds.
    """
    import asyncio

    from app.core.database import SessionLocal

    def _scan_online() -> dict[str, set[str]]:
        """扫描当前在线的账号（同步 DB 操作）/ scan online logins (blocking DB work).

        只查心跳还新鲜的行，且只取两列。此前是 `db.query(MT5Account).all()`——
        每 2 秒把全表所有用户的所有账号整行取回，再在 Python 里逐行判在线。这个
        循环 24 小时不停，每分钟 30 次；生产库是远端 Supabase，每次都带一次网络
        往返，取回的行数随注册用户数线性增长，而其中绝大多数账号根本不在线。
        判定条件与 is_account_online 完全一致（同一个 ONLINE_WINDOW），只是把它
        从 Python 挪进 WHERE，让数据库走索引直接过滤。

        Query only rows whose heartbeat is still fresh, and only two columns. This
        used to be `db.query(MT5Account).all()` — every 2 seconds it pulled whole
        rows for every account of every user and evaluated liveness in Python. The
        loop never stops, 30 times a minute; production talks to a remote Supabase
        so each pass is a network round trip, the row count grows linearly with
        registered users, and nearly all of those accounts aren't online anyway.
        The predicate is identical to is_account_online (same ONLINE_WINDOW),
        just moved from Python into the WHERE clause so the database can use an
        index instead.
        """
        db = SessionLocal()
        try:
            cutoff = datetime.now(timezone.utc) - timedelta(seconds=ONLINE_WINDOW)
            current: dict[str, set[str]] = {}
            rows = (
                db.query(MT5Account.user_id, MT5Account.login)
                .filter(MT5Account.last_heartbeat >= cutoff)
                .all()
            )
            for user_id, login in rows:
                current.setdefault(user_id, set()).add(login)
            return current
        finally:
            db.close()

    # 系统状态页的心跳：每轮开头记一次（内部限频）/ status-page heartbeat
    from app.services import loop_health

    while True:
        loop_health.beat("offline_monitor")
        await asyncio.sleep(2)
        try:
            # 没有活跃 WebSocket 连接时休眠 30 秒，避免无谓的数据库查询。
            # 断线检测的意义只在于把状态推给「正在看」的前端；没有任何前端
            # 连着时，扫库纯属浪费——生产库是远端 Supabase，每 2 秒一次网络往返
            # 的出站流量常年累积得非常可观。有连接时立即恢复 2 秒的灵敏度。
            # When no client is connected, sleep 30s to avoid needless DB queries:
            # offline detection only matters for a frontend that's actively
            # watching. With a remote Supabase, a round trip every 2s adds up.
            # Sensitivity returns to 2s the moment a client connects.
            # 在线名单配了 Redis 时是一次网络往返，用 async 版，别在事件循环上同步等。
            # With Redis the roster is a network round-trip; use the async variant.
            if not await manager.connected_user_ids_async():
                await asyncio.sleep(30)
                continue

            # DB 扫描放线程池，避免阻塞事件循环 / DB scan off the event loop
            current = await run_in_threadpool(_scan_online)
            # 合并历史里出现过的用户，确保「全部离线」也能被检测到；
            # 与 bridge_poll 共用 _last_pushed_online，状态未变不重复推送。
            # Include users seen before so an all-offline transition is caught;
            # shares _last_pushed_online with bridge_poll to avoid duplicate pushes.
            for uid in set(_last_pushed_online) | set(current):
                # 不传余额：这个循环只负责在线状态。函数内部会与上次推送的
                # 余额合并，所以已知余额不会丢，也不会被误判成变化。
                # No balances here: this loop only tracks liveness. The function
                # merges with the last pushed balances, so nothing is lost or
                # misread as a change.
                await _push_accounts_status_if_changed(uid, current.get(uid, set()))

            # 在线名单在这里（推送之后）异步取，与原先在函数里同步读的时机一致。
            # Fetch the roster here, after the pushes, asynchronously.
            _forget_idle_users(set(current), set(await manager.connected_user_ids_async()))
        except Exception:
            # 后台任务不因单次异常退出，但必须留下日志便于排查。
            # Never let the loop die on a transient error, but do log it.
            logger.exception("offline_monitor_loop error")
