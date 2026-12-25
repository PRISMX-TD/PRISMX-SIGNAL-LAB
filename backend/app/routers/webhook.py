"""TradingView Webhook 路由：接收 TradingView 警报推送的交易信号。

TradingView alert webhook: receive trading signals pushed by TradingView alerts.

TradingView 的 webhook 只能 POST 一个 URL + JSON body，不能自定义请求头，
故来源校验依赖 body 内的 "secret" 字段与服务器配置的 WEBHOOK_SECRET 常量时间比较。
TradingView can only POST a URL + JSON body without custom headers, so source
authentication relies on the "secret" field compared (constant-time) to WEBHOOK_SECRET.
"""
import asyncio
import logging
import secrets
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Annotated, Literal

from fastapi import APIRouter, BackgroundTasks, HTTPException, Request
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import and_, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.core.config import feed_token, settings, signal_webhook_token
from app.core.database import SessionLocal
from app.core.rate_limit import client_ip_key, hit_limit
from app.models import Signal, Trend
from app.schemas import SYMBOL_PATTERN
from app.services.connection_manager import manager
from app.services import shared_cache
from app.services.push_dispatch import dispatch_push_async
from app.services.signal_broadcast import (
    broadcast_signal_new_realtime,
    serialize_signal as _serialize,
)
from app.services.signal_resolution import resolve_signals_with_price

import json

router = APIRouter(prefix="/webhook", tags=["webhook"])

logger = logging.getLogger("prismx.webhook")

# 信号入口的两只桶（审计 2026-10-26）：以前 @limiter.limit("60/minute") 在验密钥之前就扣按 IP
# 的额度，TradingView 是多租户共用出口 IP 的——别的订阅者把警报指到这里、带个错密钥，就能把
# 运营方真信号的额度用光，真信号 429、不落库、不推送。现在先验密钥再扣：密钥对的记在
# 「真信号」桶，密钥错的记在另一个「失败」桶，失败再多也只会让失败的请求 429。
# Two buckets for the signal endpoints (audit 2026-10-26). The old decorator charged the
# per-IP bucket before the secret check, and TradingView shares egress IPs across tenants,
# so anyone could aim wrong-secret alerts here and starve the operator's genuine ones.
# Now the secret is checked first: genuine requests charge the producer bucket, failures
# a separate one, so a failure flood can only rate-limit failures.
SIGNAL_RATE = "60/minute"
SIGNAL_FAIL_RATE = "60/minute"
TREND_RATE = "120/minute"


def _charge(request: Request, endpoint: str, ok: bool, rate: str = SIGNAL_RATE) -> None:
    bucket = "ok" if ok else "fail"
    if not hit_limit(rate if ok else SIGNAL_FAIL_RATE, f"webhook:{endpoint}:{bucket}", client_ip_key(request)):
        raise HTTPException(status_code=429, detail="请求过于频繁 / Too many requests")


def _signal_gate(request: Request, endpoint: str, ok: bool, detail: str, rate: str = SIGNAL_RATE) -> None:
    """密钥校验之后再扣额度；失败的计入失败桶，超了 429，否则 401。同步读写 Redis，放线程池调。
    Charge the budget after the secret check; failures go to their own bucket. Blocking (Redis):
    call it on the thread pool."""
    _charge(request, endpoint, ok, rate)
    if not ok:
        raise HTTPException(status_code=401, detail=detail)


class TradingViewSignal(BaseModel):
    """TradingView 警报推送的信号载荷 / signal payload pushed by a TradingView alert."""

    secret: str = Field(min_length=1, max_length=128)
    symbol: str = Field(pattern=SYMBOL_PATTERN)
    side: Literal["BUY", "SELL", "buy", "sell"]
    # entry 与下面两个字段同样要卡下界并禁掉 NaN/Inf。Python 的 float("nan")
    # 是合法输入，但 json.dumps 会把它写成裸 `NaN`——那不是合法 JSON，而这个值
    # 会经 WS 广播直达前端，JSON.parse 当场抛错，表现为"整个信号面板不刷新了"，
    # 且服务端一切正常、日志干干净净。价格没有负数，ge=0 顺带把符号也管住。
    # entry needs the same lower bound and non-finite rejection as the two fields
    # below. float("nan") is accepted by Python but json.dumps emits a bare NaN,
    # which is not valid JSON — and this value is broadcast over WS, so
    # JSON.parse throws on the client and the whole signal panel stops updating
    # while the server looks perfectly healthy. Prices are never negative either.
    entry: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    stopLoss: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    takeProfit: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    # 策略名，展示在前端 indicator 字段 / strategy name shown in the UI
    strategy: str | None = Field(default=None, max_length=128)
    # 外部唯一编号，用于去重；省略则不去重 / external unique id for dedup; optional
    id: str | None = Field(default=None, max_length=128)

    @model_validator(mode="after")
    def _stops_on_the_right_side(self):
        """买单止损要低于止盈、卖单反过来；反了的信号没法跟单，也会把胜率判错。0 / 空 = 没给。
        A BUY's stop must sit below its target (SELL: above); the reverse can't be traded and would
        be graded wrongly. 0 / null means not given."""
        sl, tp = self.stopLoss, self.takeProfit
        if sl and tp and (sl >= tp if self.side.upper() == "BUY" else sl <= tp):
            raise ValueError("stopLoss / takeProfit are on the wrong side")
        return self


# 每个品种一把锁，/trend 用。
#
# 改造前 224-256 那段整体同步跑在事件循环上、中间没有 await，所以同品种的两次
# 上报天然串行。搬进线程池后会交错，带来两个真实后果：
#   ① Trend 行与 TREND_UPDATE 广播回退到较旧数据——先到的那个可能后提交，而
#      前端 live.tsx 按 symbol 无条件覆盖、不比较 updatedAt。
#   ② resolve_signals_with_price 的 PENDING 扫描被重复执行：两个线程各扫一遍、
#      互相看不见对方刚写下的终态，重叠部分的行被重复传输。该查询自己的注释写明
#      它占总 egress 的 36%，所以这条直接踩红线一。
#
# 用 threading.Lock 而不是 asyncio.Lock：临界区整体在工作线程里执行，锁必须能被
# 工作线程持有。锁本身在事件循环上取、在线程内加解，语义清晰。
#
# One lock per symbol for /trend. Before this change the whole block ran on the
# event loop with no await inside, so same-symbol reports were naturally
# serialized. Interleaving would let an older snapshot win the Trend upsert (the
# frontend overwrites by symbol without comparing updatedAt) and would run the
# PENDING scan twice with neither pass seeing the other's writes — and that query
# accounts for ~36% of total egress, so it breaks the "no new queries" rule.
# threading.Lock rather than asyncio.Lock because the critical section runs
# inside the worker thread and the lock must be held there.
_trend_locks: dict[str, threading.Lock] = {}
_trend_locks_guard = threading.Lock()


# 每品种上次「已落库」的趋势指纹 -> (指纹, 落库时刻 monotonic)。趋势方向几分钟才变一次，
# EA 每 5 秒推一次：指纹没变就不 UPDATE/commit、不广播（前端也不必每 5 秒白重渲染）。
# 每个 worker 一份，重启后首帧各写一次，无害。每 _TREND_REFRESH_SECONDS 兜底刷一次
# updated_at，免得 /trends 的 updatedAt 停在几小时前。
# Per-symbol fingerprint of the last *persisted* trend. Directions change every few
# minutes while the EA pushes every 5s: an unchanged fingerprint skips the UPDATE and
# commit and the broadcast. Per worker; a restart just rewrites once. updated_at is
# refreshed every _TREND_REFRESH_SECONDS so it doesn't go hours stale.
_TREND_REFRESH_SECONDS = 300.0
_trend_state: dict[str, tuple[str, float, object]] = {}


def reset_trend_state_for_tests() -> None:
    _trend_state.clear()


def _trend_lock(symbol: str) -> threading.Lock:
    """取（必要时新建）某品种的锁。品种集合有界，无需清理。
    Fetch (creating on first use) the lock for a symbol. Bounded key space."""
    with _trend_locks_guard:
        lock = _trend_locks.get(symbol)
        if lock is None:
            lock = threading.Lock()
            _trend_locks[symbol] = lock
        return lock


def _persist_signal_sync(payload: TradingViewSignal, source: str = "tradingview",
                         default_indicator: str = "TradingView"):
    """信号落库的同步段。返回 (去重命中的既有 id, 序列化数据, ORM 实例)。

    now 刻意留在这个函数内、且仍在去重查询之后计算——保持与改造前逐行相同的位置，
    否则 created_at/expire_at 会被提前到去重查询之前，语义就变了。

    Blocking half of signal persistence. `now` deliberately stays inside this
    function and still after the dedup query, matching the original line order —
    hoisting it would shift created_at/expire_at before the dedup lookup.
    """
    # TradingView 入口的编号加上来源前缀：两个入口共用一张唯一表，EA 的编号按「品种-周期-时间」拼、
    # 猜得到，拿到 TradingView 密钥的人能先占住编号，让 EA 的真信号被当成重复丢掉。
    # TradingView ids get a source prefix. Both entries share one unique column and the EA's ids are
    # predictable, so a TradingView-secret holder could claim them and have real EA signals dropped.
    ext_id = f"tv:{payload.id}" if payload.id and source == "tradingview" else payload.id
    db: Session = SessionLocal()
    try:
        # 2) 去重：带 external_id 且已存在则直接返回，不重复入库 / dedup by external_id
        if ext_id:
            # 加前缀之前入库的旧编号也认，免得上线那一刻 TradingView 重发的信号存两份。
            # Ids stored before the prefix still count, so a resend across the deploy isn't stored twice.
            existing = db.query(Signal).filter(or_(
                Signal.external_id == ext_id,
                and_(Signal.external_id == payload.id, Signal.source == source))).first()
            if existing is not None:
                return existing.id, None, None

        now = datetime.now(timezone.utc)
        sig = Signal(
            symbol=payload.symbol,
            side=payload.side.upper(),
            entry=payload.entry,
            stop_loss=payload.stopLoss,
            take_profit=payload.takeProfit,
            indicator=payload.strategy or default_indicator,
            source=source,
            external_id=ext_id,
            status="ACTIVE",
            created_at=now,
            expire_at=now + timedelta(minutes=settings.SIGNAL_EXPIRE_MINUTES),
        )
        db.add(sig)
        try:
            db.commit()
        except IntegrityError:
            # external_id 唯一约束并发冲突：视为重复，回滚后返回已存在记录。
            # Unique-constraint race on external_id: treat as duplicate.
            db.rollback()
            existing = db.query(Signal).filter(Signal.external_id == ext_id).first()
            if existing is not None:
                return existing.id, None, None
            raise
        db.refresh(sig)
        # 新信号已落库：信号列表/计数/胜率的读缓存立即失效（见 routers/signals.py）。
        # New signal stored: drop the signal read caches (see routers/signals.py).
        shared_cache.invalidate_signal_caches()
        return None, _serialize(sig), sig
    finally:
        db.close()


async def _fan_out_new_signal(data: dict, sig: Signal) -> None:
    """新信号落库之后的推送：WS 广播给实时等级的在线用户，同时发 Web Push。

    作为响应之后的后台任务跑（见两个信号 webhook）：以前 webhook 要等 WS 广播和
    **全部** Web Push 逐条发完才返回——订阅一多就是几秒到几十秒，而调用方是 EA 的
    同步 WebRequest（等它的时候整个 EA 定时器都停着）和有超时重试的 TradingView，
    慢了只会招来重发。信号在这之前已经落库，推送晚几百毫秒无所谓，调用方却不该陪着等。

    两步各自兜住异常并记日志：后台任务里抛出去的异常没人接，只会在 ASGI 层留一行
    难以对应的报错；WS 广播失败也不该让 Web Push 跟着不发。

    Post-persist fan-out for a new signal: WS broadcast to real-time users and,
    in parallel, Web Push. Runs as a background task after the response (see the two signal
    webhooks): the webhook used to return only once the broadcast and *every* Web
    Push had gone out — seconds with many subscriptions — while its callers are
    the EA's synchronous WebRequest (the EA's timer is frozen meanwhile) and
    TradingView, which retries on timeout. The signal is already stored, so a
    few hundred ms of push latency is fine; the caller shouldn't wait for it.
    Each step catches and logs its own failure: nothing would catch an exception
    escaping a background task, and a failed broadcast must not skip Web Push.
    """
    async def _broadcast() -> None:
        try:
            await broadcast_signal_new_realtime(data)
        except Exception:
            logger.exception("新信号 WS 广播失败 / new-signal WS broadcast failed (id=%s)", data.get("id"))

    async def _push() -> None:
        try:
            await dispatch_push_async(sig)
        except Exception:
            logger.exception("新信号 Web Push 派发失败 / new-signal web push failed (id=%s)", data.get("id"))

    # 两路并行：手机推送不必等站内广播走完。/ In parallel: phones don't wait for the WS broadcast.
    await asyncio.gather(_broadcast(), _push())


@router.post("/tradingview", response_model=dict)
async def tradingview_webhook(request: Request, payload: TradingViewSignal, background_tasks: BackgroundTasks):
    """接收 TradingView 信号：校验密钥 -> 限流 -> 去重 -> 存库 -> 广播。
    Receive a TradingView signal: verify secret -> rate limit -> dedup -> persist -> broadcast.
    """
    # 1) 来源校验：常量时间比较，密钥未配置则一律拒绝 / verify source, reject if unset
    # 按 UTF-8 字节比较，避免非 ASCII 密钥触发 compare_digest 的 TypeError（应返回 401 而非 500）。
    # Compare as UTF-8 bytes so a non-ASCII secret returns 401 instead of crashing compare_digest.
    # 限流在校验之后、按结果分桶，见 _signal_gate / rate limit after the check, see _signal_gate
    ok = bool(settings.WEBHOOK_SECRET) and secrets.compare_digest(
        payload.secret.encode("utf-8"), settings.WEBHOOK_SECRET.encode("utf-8")
    )
    await run_in_threadpool(_signal_gate, request, "tradingview", ok, "Webhook 密钥无效 / invalid webhook secret")

    # 落库整段是同步 SQLAlchemy，走线程池。去重的并发竞态由 external_id 的唯一
    # 约束 + IntegrityError 回退兜底，与改造前一致，不需要额外加锁。
    # The persistence half is blocking SQLAlchemy and moves to the thread pool.
    # The dedup race is still handled by the external_id unique constraint plus
    # the IntegrityError fallback, exactly as before — no extra lock needed.
    deduped_id, data, sig = await run_in_threadpool(_persist_signal_sync, payload)
    if deduped_id is not None:
        return {"ok": True, "deduped": True, "id": deduped_id}

    # 3) 推送：只给实时等级的在线用户；FREE 等级要等信号过期后才第一次看到。
    #    WS 广播与 Web Push 都放到响应之后的后台任务里，见 _fan_out_new_signal。
    # push: real-time-tier clients only; FREE tier sees it once it expires. Both
    # the WS broadcast and Web Push run after the response, see _fan_out_new_signal.
    background_tasks.add_task(_fan_out_new_signal, data, sig)
    return {"ok": True, "deduped": False, "id": data["id"]}


@router.post("/mt5-signal", response_model=dict)
async def mt5_signal_webhook(request: Request, payload: TradingViewSignal, background_tasks: BackgroundTasks):
    """接收 MT5 信号 EA 推送的交易信号，载荷与 /tradingview 相同。
    密钥用 EA_TOKEN（与行情 EA 同一个），放在 body 的 "secret" 字段；落库 source="mt5"，
    其余去重/广播/推送流程与 /tradingview 完全一致。
    Receive a trading signal from the MT5 signal EA; same payload as /tradingview.
    Authenticated with EA_TOKEN (shared with the market-feed EA) in the body's
    "secret" field; stored with source="mt5", otherwise identical pipeline.
    """
    # 审计 2026-12-01：用 SIGNAL_WEBHOOK_TOKEN（没配就回落 EA_TOKEN），与行情 EA 的密钥分开。
    # Audit 2026-12-01: SIGNAL_WEBHOOK_TOKEN (falling back to EA_TOKEN), split from the feed secret.
    expected = signal_webhook_token()
    ok = bool(expected) and secrets.compare_digest(
        payload.secret.encode("utf-8"), expected.encode("utf-8")
    )
    await run_in_threadpool(_signal_gate, request, "mt5-signal", ok, "EA Token 无效 / invalid EA token")

    deduped_id, data, sig = await run_in_threadpool(_persist_signal_sync, payload, "mt5", "MT5")
    if deduped_id is not None:
        return {"ok": True, "deduped": True, "id": deduped_id}

    background_tasks.add_task(_fan_out_new_signal, data, sig)
    return {"ok": True, "deduped": False, "id": data["id"]}


# 允许的趋势方向 / allowed trend directions
TrendDir = Literal["UP", "DOWN", "FLAT"]
# 周期名（M5、H1、240…）/ timeframe name
Timeframe = Annotated[str, Field(min_length=1, max_length=16)]
# 单个品种最多带多少个周期 / most timeframes one symbol may carry
TRENDS_MAX = 32
# /trend 请求体上限：批量 64 个品种也只有十几 KB（审计 2026-10-26；main 的
# BodyLimitMiddleware 对 /webhook/* 也是 64KB，这里是路由自己的一道）。
# /trend body cap: even a 64-symbol batch is a few dozen KB (audit 2026-10-26; the app's
# BodyLimitMiddleware applies the same 64KB to /webhook/*, this is the route's own check).
TREND_BODY_MAX_BYTES = 64 * 1024


def _valid_trend_secret(secret: str) -> bool:
    """趋势推送的密钥校验：接受 WEBHOOK_SECRET（TradingView 指标，legacy）或
    EA_TOKEN（MT5 EA），任一匹配即通过。两者都放在 JSON body 的 "secret"
    字段里，与 TradingView 不支持自定义请求头的限制保持一致。
    Trend-push secret check: accept either WEBHOOK_SECRET (the legacy
    TradingView indicator) or EA_TOKEN (the MT5 EA). Both are carried in the
    body's "secret" field, consistent with TradingView's no-custom-headers
    limitation."""
    if settings.WEBHOOK_SECRET and secrets.compare_digest(
        secret.encode("utf-8"), settings.WEBHOOK_SECRET.encode("utf-8")
    ):
        return True
    # 趋势由行情 EA 推送，所以认 FEED_TOKEN（没配就回落 EA_TOKEN）。
    # Trend is pushed by the market-feed EA, so it takes FEED_TOKEN (falling back to EA_TOKEN).
    expected = feed_token()
    if expected and secrets.compare_digest(
        secret.encode("utf-8"), expected.encode("utf-8")
    ):
        return True
    return False


def _extract_json_block(text: str) -> str | None:
    """从任意文本中抠出第一个大括号平衡的 JSON 对象。
    Extract the first brace-balanced JSON object from arbitrary text.
    用于 TradingView 把说明文字和 alert() 的 JSON 拼在一起发送的情况。
    Handles the case where TradingView concatenates description text with the JSON.
    """
    start = text.find("{")
    if start < 0:
        return None
    depth = 0
    for i in range(start, len(text)):
        c = text[i]
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return text[start : i + 1]
    return None


class TrendSignal(BaseModel):
    """TradingView 多周期趋势推送载荷 / multi-timeframe trend payload from TradingView."""

    secret: str = Field(min_length=1, max_length=128)
    symbol: str = Field(pattern=SYMBOL_PATTERN)
    # 各周期趋势，键为周期名(M5/M15/H1/H4)，值为方向 / per-timeframe map
    # 条数上限：真实周期不过十来个，防畸形载荷撑大每条的处理（审计 2026-10-26）
    # Capped: real timeframes number about ten; refuses bloated maps (audit 2026-10-26)
    trends: dict[Timeframe, TrendDir] = Field(max_length=TRENDS_MAX)
    # 该指标所在图表周期（如 5 分钟）当前 K 线的最高/最低价，用于顺带判定该品种
    # 下所有未分胜负信号是否命中止盈/止损。两者都缺省则跳过胜负判定，仅更新趋势。
    # High/low of the current bar on this indicator's chart timeframe (e.g. 5m),
    # used to opportunistically resolve any pending signals on this symbol
    # against TP/SL. Skips resolution (trend-only update) if either is missing.
    high: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    low: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    # 外部编号，仅用于日志/幂等参考，可空 / external id, optional
    id: str | None = Field(default=None, max_length=128)


class TrendItem(BaseModel):
    """批量推送里的单个品种条目。与 TrendSignal 相同，只是不带 secret
    ——密钥在批量载荷的外层统一带一次。
    One symbol inside a batch push: same as TrendSignal minus the secret, which
    the batch envelope carries once for the whole request."""

    symbol: str = Field(pattern=SYMBOL_PATTERN)
    trends: dict[Timeframe, TrendDir] = Field(max_length=TRENDS_MAX)
    high: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    low: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    id: str | None = Field(default=None, max_length=128)


class TrendBatch(BaseModel):
    """批量趋势推送载荷。

    EA 原本每个品种发一个请求，7 个品种就是每 5 秒 7 个请求。更要命的是 EA 的
    WebRequest 是同步的：后端慢的时候，7 × 5 秒超时 = 最坏 35 秒卡在 1 秒一次的
    定时器回调里，连带把喂价和 K 线一起拖停。合并成一个请求后，最坏阻塞降到 5 秒。

    与单条格式并存、按 items 键区分，**旧 EA 不受任何影响**——后端先上线时线上
    跑的还是旧 EA，必须照常工作。

    Batch trend payload. The EA used to send one request per symbol — 7 requests
    every 5 seconds — and its WebRequest is synchronous, so a slow backend meant
    up to 7 × 5s = 35s stuck inside a 1-second timer callback, stalling the candle
    and quote feeds with it. One request caps that at 5s. Coexists with the single
    format and is told apart by the `items` key, so an older EA keeps working
    unchanged — which it must, since the backend ships first.
    """

    secret: str = Field(min_length=1, max_length=128)
    # 上限与 EA 实际发送量（7 个品种）留足余量，同时防止畸形载荷撑爆单次请求。
    # Capped well above the EA's real payload (7 symbols) while still refusing
    # a malformed request that would blow up a single call.
    items: list[TrendItem] = Field(min_length=1, max_length=64)


def _trend_db_work(
    symbol: str,
    tf_map: dict,
    now: datetime,
    low: float | None,
    high: float | None,
) -> dict:
    """趋势 upsert + 顺带的信号判定。整段在同品种锁内执行。

    now 由调用方在事件循环上算好传进来：它在改造前就是在 SessionLocal() 之前
    计算的，保持原位置，Trend.updated_at 与响应里的 updatedAt 才仍是同一个值。

    Trend upsert plus the opportunistic signal resolution, all inside the
    per-symbol lock. `now` is computed by the caller on the event loop because it
    was computed before SessionLocal() originally; keeping it there preserves the
    identity between Trend.updated_at and the broadcast's updatedAt.
    """
    with _trend_lock(symbol):
        fp = json.dumps(tf_map, sort_keys=True)
        prev = _trend_state.get(symbol)
        unchanged = (
            prev is not None
            and prev[0] == fp
            and prev[2] is SessionLocal   # 换了会话工厂（测试换库）就当没记过 / a swapped factory = a new DB
            and time.monotonic() - prev[1] < _TREND_REFRESH_SECONDS
        )
        data = {"symbol": symbol, "timeframes": tf_map, "updatedAt": now.isoformat()}
        if unchanged:
            # 趋势没变：不开会话写 Trend；信号判定（依赖每根 bar 的高低点，与趋势无关）
            # 仍要跑，没有高低点时整段都不必碰库。
            # Trend unchanged: no Trend write. Signal resolution depends on each bar's
            # high/low, not on the trend, so it still runs; without high/low there is
            # nothing to do at all.
            data["_changed"] = False
            if low is None or high is None:
                return data
        else:
            data["_changed"] = True
        db: Session = SessionLocal()
        try:
            if not unchanged:
                # 每个品种一条，后来的覆盖前面的 / one row per symbol, upsert
                row = db.query(Trend).filter(Trend.symbol == symbol).first()
                if row is None:
                    row = Trend(symbol=symbol, timeframes=json.dumps(tf_map), updated_at=now)
                    db.add(row)
                else:
                    row.timeframes = json.dumps(tf_map)
                    row.updated_at = now
                try:
                    db.commit()
                except IntegrityError:
                    # symbol 唯一约束并发冲突：回滚后重取再写 / unique-constraint race
                    db.rollback()
                    row = db.query(Trend).filter(Trend.symbol == symbol).first()
                    if row is not None:
                        row.timeframes = json.dumps(tf_map)
                        row.updated_at = now
                        db.commit()
                # commit 成功之后才记指纹（提交失败会抛出，指纹就不会记，下一帧重写）。
                # Record the fingerprint only after the commit succeeded.
                _trend_state[symbol] = (fp, time.monotonic(), SessionLocal)

            # 顺带用这根 K 线的高低点判定该品种下所有未分胜负信号是否命中 TP/SL。
            # 与趋势更新共用同一次 webhook 调用，不需要额外的行情通道。
            # Opportunistically resolve pending signals on this symbol against this
            # bar's high/low, riding on the same webhook call as the trend update —
            # no separate price channel needed.
            if low is not None and high is not None:
                resolve_signals_with_price(db, symbol, low, high)
                # 无论本轮有没有判出结果都要提交：resolve_signals_with_price 给
                # **扫到的每一条** PENDING 信号写价格基线，而返回值里只有真正判出
                # 结果的那几条。原来写的是 `if resolved: db.commit()`，于是没判出
                # 结果的那些轮次（绝大多数），基线写入会随 finally 里的 db.close()
                # 一起被丢掉。而基线是判定的前提——首次观测只记基线、不判定——
                # 就形成了互锁：基线要提交才存活，提交却要等有结果，结果又要等基线。
                # 每次推送都退化成"首次观测"，任何信号都永远判不出胜负。
                # 线上因此 19703 条 TradingView 信号 baseline_high 全为 NULL、
                # 64% 被 5 天后的保险丝清扫成 STALE。
                #
                # 用 db.dirty 而不是无条件提交：该品种一条 PENDING 信号都没有时
                # 什么都没改，不必为每 5 秒一次的推送白发一个 COMMIT。
                #
                # Commit whether or not anything resolved this round:
                # resolve_signals_with_price writes a price baseline to EVERY
                # pending signal it scans, while the return value holds only those
                # that actually resolved. The old `if resolved: db.commit()` threw
                # away the baseline writes on every round that resolved nothing —
                # nearly all of them — via the db.close() in `finally`. Since a
                # baseline is the precondition for resolving (the first observation
                # only records it), that deadlocked: baselines need a commit to
                # survive, the commit waited on a result, and the result waited on
                # a baseline. Every push degraded to a "first observation" and
                # nothing could ever resolve. In production that left all 19703
                # TradingView signals with a NULL baseline_high and swept 64% of
                # them to STALE after the 5-day cutoff.
                #
                # db.dirty rather than an unconditional commit: when the symbol has
                # no pending signals at all nothing was modified, and a push every
                # 5 seconds shouldn't emit a COMMIT for nothing.
                if db.dirty:
                    db.commit()
            return data
        finally:
            db.close()


@router.post("/trend", response_model=dict)
async def tradingview_trend(request: Request):
    """接收多周期趋势：校验密钥 -> upsert 覆盖 -> 广播 TREND_UPDATE。
    Receive a multi-timeframe trend: verify secret -> upsert -> broadcast.

    手动读取原始 body 再解析，不依赖 Content-Type。
    TradingView 的 webhook 发的是 text/plain，若声明 JSON body 模型会被 FastAPI 判 422。
    Read the raw body and parse manually, independent of Content-Type. TradingView
    sends webhooks as text/plain, which would trigger a 422 with a declared JSON body.
    """
    # 超过上限立刻 413，不在事件循环上解码、扫描一个超大字符串。读取本身由 main 的
    # BodyLimitMiddleware 限在 64KB（读到超限那一块就 413），这里是路由自己的一道。
    # 413 past the cap, before decoding or scanning anything on the event loop. The read
    # itself is bounded at 64KB by the app's BodyLimitMiddleware; this is the route's own check.
    raw = await request.body()
    if len(raw) > TREND_BODY_MAX_BYTES:
        raise HTTPException(status_code=413, detail="请求体过大 / Request body too large")
    text = raw.decode("utf-8", errors="ignore").strip()
    payload = None
    batch = None
    # 先尝试整体解析；失败则从文本中抠出第一个 {...} JSON 块再解析。
    # TradingView 有时会把警报说明文字和 alert() 的 JSON 拼在一起发送。
    # 扫描只在整体解析不成时才做（以前每个请求都先扫一遍）。
    # Try whole-body parse first; if it fails, extract the first {...} block.
    # TradingView may concatenate the alert description with the alert() JSON.
    # The scan runs only when the whole-body parse fails (it used to run on every request).
    for attempt in range(2):
        candidate = text if attempt == 0 else _extract_json_block(text)
        if not candidate:
            continue
        try:
            parsed = json.loads(candidate)
        except (ValueError, TypeError, RecursionError):
            continue
        # 按 items 键区分批量与单条。批量是 EA 用的（一次带上全部品种），单条是
        # TradingView 指标的历史契约，两者必须并存：后端先于 EA 上线，那段时间
        # 线上跑的还是旧 EA，单条格式一天都不能断。
        # The `items` key tells a batch from a single push. Batch is what the EA
        # sends; the single form is TradingView's existing contract. Both must
        # work: the backend ships before the EA, so the single form cannot break
        # for even a moment.
        try:
            if isinstance(parsed, dict) and "items" in parsed:
                batch = TrendBatch.model_validate(parsed)
            else:
                payload = TrendSignal.model_validate(parsed)
            break
        except (ValueError, TypeError):
            continue
    if payload is None and batch is None:
        await run_in_threadpool(_charge, request, "trend", False)
        raise HTTPException(status_code=422, detail="请求体未包含合法趋势 JSON / no valid trend JSON in body")

    secret = batch.secret if batch is not None else payload.secret
    # 先验密钥再按结果分桶扣额度（同信号入口）：以前没验就扣，别人拿错密钥就能把真推送的额度用光。
    # Check the secret, then charge by outcome, as the signal endpoints do; it used to be charged first.
    await run_in_threadpool(_signal_gate, request, "trend", _valid_trend_secret(secret),
                            "Webhook 密钥无效 / invalid webhook secret", TREND_RATE)

    # 统一成条目列表处理，两条路径共用下面的循环——避免单条/批量各写一遍判定逻辑
    # 而慢慢长歪（信号判定就挂在这条路径上，两份实现迟早会不一致）。
    # Normalize both shapes into one list so a single loop serves them. Two copies
    # of this logic would drift, and signal resolution rides on this path.
    items = batch.items if batch is not None else [payload]

    # now 对整批取同一个值：同一次上报里各品种的 updated_at 应当一致，否则前端
    # 看到的"最后更新时间"会在同一批内相差几十毫秒，徒增困惑。
    # One `now` for the whole batch: symbols reported together should share an
    # updated_at rather than differing by tens of milliseconds within one push.
    now = datetime.now(timezone.utc)

    results = []
    for item in items:
        symbol = item.symbol.upper()
        tf_map = {str(k): str(v) for k, v in item.trends.items()}
        data = await run_in_threadpool(_trend_db_work, symbol, tf_map, now, item.low, item.high)
        results.append((symbol, data, data.pop("_changed", True)))

    # 广播维持每品种一帧：前端已按这个形状处理 TREND_UPDATE，改成一帧多品种就要
    # 同时改前端，而本次改造的目的是减少 EA→后端的请求数，不是动前端契约。
    # Still one frame per symbol: the frontend already handles TREND_UPDATE in this
    # shape. Batching frames would require a frontend change, and the point here is
    # to cut EA→backend requests, not to alter the frontend contract.
    # 只发趋势真的变了的品种（契约不变，只是帧更少）。
    # Only symbols whose trend actually changed are broadcast (same contract, fewer frames).
    for _symbol, data, changed in results:
        if changed:
            await manager.broadcast_to_clients({"type": "TREND_UPDATE", "data": data})

    if batch is not None:
        return {"ok": True, "symbols": [s for s, _d, _c in results]}
    return {"ok": True, "symbol": results[0][0]}
