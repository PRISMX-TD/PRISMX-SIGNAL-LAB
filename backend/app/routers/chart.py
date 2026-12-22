"""图表行情路由：EA 写入 K 线/报价 + 前端读取。
Chart market-data router: the EA writes candles/quotes, the frontend reads them.

写入（/feed/candles、/feed/quotes）由 MT5 EA 调用，用 X-EA-Token 头鉴权
（不是用户，没有 JWT）。读取（/chart/history、/chart/latest、/quotes）复用
站内登录态，与 ChartsPage 的其它接口一致。

Writes (/feed/candles, /feed/quotes) are called by the MT5 EA, authenticated
via the X-EA-Token header (it's not a user, no JWT). Reads (/chart/history,
/chart/latest, /quotes) reuse the site's normal login, consistent with
ChartsPage's other endpoints.
"""
import asyncio
import logging
import math
import re
import secrets
import time
from datetime import datetime, timezone

from fastapi import APIRouter, BackgroundTasks, Depends, Header, HTTPException, Query, Request
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from sqlalchemy.orm import Session

from app.core.config import feed_symbol_allowlist, feed_token, settings
from app.core.database import get_db, release_connection
from app.core.strategy_limits import user_limiter
from app.models import Candle
from app.services import candle_store, chart_store, quotes_store, shared_cache
from app.services.connection_manager import manager
from app.services.deps import get_current_user_id_light
from app.services.strategy import live as strategy_live
from app.services.chart_alerts import engine as chart_alerts

logger = logging.getLogger("prismx.chart")

router = APIRouter(tags=["chart"])

# 前端 ChartsPage 的周期 code 集合，须与 EA 推送的周期保持一致。
# Frontend ChartsPage's interval codes; must match what the EA pushes.
ALLOWED_INTERVALS = {"1", "5", "15", "60", "240", "D"}

# 单次 /chart/history 请求最多返回多少根。不是"总共能看多少"的上限——前端靠
# `before` 游标一页页往左取,总深度只受数据库里实际存了多少限制。设这个上限是为了
# 挡住单次请求把几万根一次性序列化(那会同时打爆后端内存和浏览器)。
# Max bars a single /chart/history request returns. This is not a cap on how much
# history is viewable — the client pages backwards with the `before` cursor, so
# total depth is bounded only by what's actually stored. The cap exists to stop a
# single request from serializing tens of thousands of bars at once, which would
# blow up both the backend's memory and the browser.
#
# 2026-08-06:5000 → 1000。上限越大，单个客户端（或异常请求）一次能从远端
# Supabase 拽走的行数就越多，是 Egress 的直接放大器。前端每页只取 300–500 根、
# 靠 before 游标按需翻页，1000 已远超一页所需，纯属安全上限，不影响可视深度。
# Was 5000; lowered to 1000. A larger cap lets a single client (or a stray
# request) pull that many rows from remote Supabase in one shot — a direct
# egress amplifier. The frontend pages 300–500 at a time via the `before`
# cursor, so 1000 is comfortably above one page's need: a safety ceiling only,
# viewable depth is unaffected.
CHART_HISTORY_MAX_LIMIT = 1000
# 前端首屏请求的根数（frontend chartConfig.ts HISTORY_FIRST_PAGE）。只有这一档的首页被缓存并
# 在新收盘 bar 落库时主动失效；其它 limit 的首页不缓存，免得陈旧的最新 bar 拖 15 秒。
# The first-page size the frontend asks for; only that first page is cached and
# invalidated on a new closed bar — other limits are not cached at all.
CHART_HISTORY_FIRST_PAGE = 50
_HISTORY_FIRST_TTL = 15      # 秒 / seconds
_HISTORY_BEFORE_TTL = 120
# 按用户限流（2026-10-10 审计）：每次未命中缓存都是一次最多 1000 行的远端查库。正常看图
# 是首屏一次 + 左拖翻页，一分钟远到不了这个数。
# Per-user limit: every cache miss is a remote query of up to 1000 rows. Normal charting is
# one first page plus drag-paging, nowhere near this per minute.
CHART_HISTORY_RATE_LIMIT = "120/minute"


def _history_first_key(symbol: str, interval: str) -> str:
    return f"chart:history:{symbol}:{interval}:first"

# 喂价端(EA/其运行机器)的时钟如果比服务器明显跑快,会把 K 线时间戳打进
# "未来"——超过这个阈值(5 分钟,远大于正常网络延迟/处理耗时)才当作真的时钟
# 跑偏去纠正,而不是把偶发的几秒抖动也当成异常。
# If the feed's (EA / its host machine) clock runs noticeably fast, it
# stamps bars into the "future" — only treat it as genuine clock skew (worth
# correcting) past this threshold (5 minutes, well above normal network
# latency/processing time), not the occasional few-second jitter.
FUTURE_SKEW_CORRECTION_THRESHOLD_SECONDS = 300


def _valid_ea_token(token: str | None) -> bool:
    # 审计 2026-12-01：用 FEED_TOKEN（没配就回落 EA_TOKEN），与信号 webhook 的密钥分开。
    # Audit 2026-12-01: FEED_TOKEN (falling back to EA_TOKEN), separate from the signal webhook's.
    expected = feed_token()
    if not expected or not token:
        return False
    return secrets.compare_digest(token.encode("utf-8"), expected.encode("utf-8"))


# ---------- 行情数据校验（审计 2026-12-01）/ feed data validation (audit 2026-12-01) ----------
# 品种名格式与 chart_market._SYMBOL_RE 一致（大写后）。品种集合本身跟着 EA 的 InpSymbols 走，
# 不写死；配了 FEED_SYMBOLS 才按名单收。不合格的跳过并记日志，不让整批 500。
# Symbol format matches chart_market._SYMBOL_RE (after upper-casing). The symbol set follows the
# EA's InpSymbols and is not hard-coded; FEED_SYMBOLS, when set, is an allowlist. Rejects are
# skipped and logged, never a 500 for the whole batch.
_FEED_SYMBOL_RE = re.compile(r"^[A-Z0-9._#-]{1,32}$")
# 一个 series 最多多少根：EA 全量回补 500 根、历史回填每批 2000 根（InpHistoryBatch），5000 留余量。
# Bars per series: the EA backfill sends 500 and history seeding 2000 per batch; 5000 leaves headroom.
FEED_MAX_BARS = 5000
# 一次请求最多多少个 series：品种数 × 6 个周期（现在 7 × 6 = 42），200 够 33 个品种。
# Series per request: symbols x 6 intervals (42 today); 200 covers 33 symbols.
FEED_MAX_SERIES = 200
# 单个报价相对上一次的跳变超过这个比例就丢弃（20%：外汇/黄金/原油/BTC 两次推送之间——最多几秒——
# 正常不可能动这么多，周末跳空也远小于此）。连续被拒 FEED_QUOTE_JUMP_ACCEPT_AFTER 次就认为是
# 真的换了价位，接受新价，避免一个坏的"上一次价格"把后面的真实报价永远挡住。
# Drop a quote that moved more than 20% from the previous one (FX, gold, oil and BTC never move
# that much between pushes seconds apart; weekend gaps are far smaller). After
# FEED_QUOTE_JUMP_ACCEPT_AFTER consecutive rejections the new level is accepted, so one bad
# "previous" price can't block real quotes forever.
FEED_QUOTE_MAX_JUMP = 0.20
FEED_QUOTE_JUMP_ACCEPT_AFTER = 5
# 每个品种上一次接受的中间价、连续被拒次数（进程内；重启后第一条直接接受）。
# Last accepted mid and consecutive-reject count per symbol (in-process; first quote after restart passes).
_last_mid: dict[str, float] = {}
_jump_rejects: dict[str, int] = {}


def _feed_symbol_ok(symbol: str) -> bool:
    if not _FEED_SYMBOL_RE.match(symbol):
        return False
    allow = feed_symbol_allowlist()
    return not allow or symbol in allow


def _bar_ok(b: dict) -> bool:
    """OHLC 都是有限正数，且 high ≥ max(open, close)、low ≤ min(open, close)；成交量有限且不为负。
    OHLC finite and positive, high >= max(open, close), low <= min(open, close); volume finite, >= 0."""
    o, h, l, c, v = b["o"], b["h"], b["l"], b["c"], b.get("v", 0)
    if not all(math.isfinite(x) and x > 0 for x in (o, h, l, c)):
        return False
    if not (math.isfinite(v) and v >= 0):
        return False
    return h >= max(o, c) and l <= min(o, c) and h >= l


def _quote_jump_ok(symbol: str, bid: float, ask: float) -> bool:
    mid = (bid + ask) / 2
    prev = _last_mid.get(symbol)
    if prev and abs(mid - prev) / prev > FEED_QUOTE_MAX_JUMP:
        n = _jump_rejects.get(symbol, 0) + 1
        if n < FEED_QUOTE_JUMP_ACCEPT_AFTER:
            _jump_rejects[symbol] = n
            logger.warning("feed quote dropped: %s mid %.6g vs last %.6g (%d in a row)", symbol, mid, prev, n)
            return False
        logger.warning("feed quote accepted after %d jumps: %s mid %.6g (was %.6g)", n, symbol, mid, prev)
    _jump_rejects.pop(symbol, None)
    _last_mid[symbol] = mid
    return True


# ---------- EA 写入 / EA write ----------
class FeedBar(BaseModel):
    t: int
    o: float
    h: float
    l: float
    c: float
    v: float = 0


class FeedSeries(BaseModel):
    symbol: str = Field(max_length=32)
    interval: str
    bars: list[FeedBar] = Field(default_factory=list, max_length=FEED_MAX_BARS)


class FeedRequest(BaseModel):
    # "backfill" 整段替换内存缓存 | "tick" 合并最新几根 | "history" 只落库
    # "backfill" replaces the cache | "tick" merges latest | "history" stores only
    mode: str
    series: list[FeedSeries] = Field(default_factory=list, max_length=FEED_MAX_SERIES)


# 每个(品种,周期)当前生效的纠偏量(秒)。用带迟滞的"同一挡位内取最小值"
# 缓存,不能直接拿"这一刻现算的偏差"——同一根 bar 在形成期间(最长可以是
# 整个周期的时长,比如日线最长 24 小时)自己的时间戳不变,服务器时钟却一直
# 在走,两者差值会持续缩小(见 _correct_future_skew 内的详细注释);如果每次
# 请求都直接用现算值纠正,同一根还在形成中的 bar 会在其形成过程中被纠正到
# 不停变化的时间点,chart_store 把每次都当成一根新 bar,图表看起来就像"每次
# 请求都冒出一根新蜡烛"(2026-07-21 真实回归:纠偏功能刚上线当天就复现)。
# 进程重启后自然清空,不需要持久化。
# The correction currently in effect per (symbol, interval), in seconds. Uses
# a hysteresis-and-maximum cache — not "whatever the skew computes to right
# now": a single bar's own timestamp doesn't change for as long as it's
# forming (up to the interval's full duration, e.g. 24h for a daily bar)
# while the server clock keeps advancing, so the raw gap between them keeps
# shrinking (see the detailed comment inside _correct_future_skew). Applying
# the raw value on every request would correct the same still-forming bar to
# a different point in time each time, and chart_store would treat every one
# as a brand-new bar — the chart appears to spawn a fresh candle on every
# request (a real regression reproduced the day this correction feature
# shipped, 2026-07-21). Resets naturally on process restart; no persistence
# needed.
_skew_cache: dict[tuple[str, str], float] = {}


def _correct_future_skew(
    bars: list[dict], now: float, cache_key: tuple[str, str], interval_seconds: int,
) -> tuple[list[dict], float, bool]:
    """喂价端(EA/其运行机器)时钟跑偏、把 K 线时间戳打进"未来"时,用这一批里
    最新一根(通常是仍在形成中的那根)跟服务器当前时间的差值反向纠正全部
    时间戳,让存进内存缓存/数据库的都是对齐服务器时钟的时间——不依赖喂价端
    与服务器的绝对时钟一致,也不需要改动喂价端那台机器或经纪商服务器时间
    (真实场景里两者都不方便/不允许调整)。只在明显是"未来"时才纠正(超过
    `FUTURE_SKEW_CORRECTION_THRESHOLD_SECONDS` 阈值);喂价端时钟偏慢、或者
    行情在收市期间原地不动导致最新一根落在过去,都不触发纠正——那种情况下
    "把旧数据往前挪"只是瞎猜，不是纠正。

    纠偏量不能直接拿"这一刻现算的偏差"——同一根 bar 在形成期间(最长可以是
    整个周期时长)自己的时间戳不变,服务器时钟却一直在走,两者差值会持续
    缩小;一到下一根 bar 开始形成,差值又跳回接近真实基准偏差的高点。这是
    一个随每根 bar 重复的"锯齿"形状:每根 bar 刚开始形成、刚被观测到时差值
    最大、最接近真实基准偏差(这一刻服务器时钟还没来得及在这根 bar 自己的
    时间戳上"追"出多少差距);越往后同一根 bar 被反复请求,差值越小,到下
    一根 bar 开始时跳回高点。直接用现算值会让同一根 bar 在形成过程中被纠正
    到不停变化的时间点。用带迟滞的"同一挡位内取最大值"缓存锁定纠偏量:
    偏差量真的跳变(超出这个周期一整根 bar 的自然漂移范围,说明喂价端断线
    重连、DST 切换等真的换挡了)才重新起算,否则在同一挡位内持续取观测到
    的最大值——收敛到真实基准偏差,不会被同一根 bar 形成越久、差值越小的
    后续观测拉低,也不会因为反复现算而抖动。

    If the feed's (EA / its host machine) clock runs fast, it stamps bars
    into the "future" — use the newest bar in the batch (usually the one
    still forming) vs the server's own current time to shift every bar back
    by that gap, so what lands in the in-memory cache / database is aligned
    to the server clock — without requiring the feed's and server's absolute
    clocks to agree, or touching the feed's host machine or the broker's
    server time (in the real scenario neither is convenient or allowed to
    adjust). Only corrects when clearly "future" (past
    `FUTURE_SKEW_CORRECTION_THRESHOLD_SECONDS`); a feed clock running slow,
    or a market-closed period where the newest bar is genuinely in the past,
    never triggers this — shifting old data "forward" would be a guess, not
    a correction.

    The correction can't just be "whatever the skew computes to right now" —
    a single bar's own timestamp doesn't change for as long as it's forming
    (up to the interval's full duration), so the gap naturally shrinks as the
    server clock keeps advancing (a sawtooth that resets — largest, closest
    to the true base offset, right when a bar is first observed just as it
    starts forming — the server clock hasn't had time to "catch up" against
    that bar's own fixed timestamp yet — then shrinks the longer that same
    bar keeps getting re-requested, resetting back up at the next bar). Using
    the raw value directly would correct the same forming bar to a different
    point in time on every request. A hysteresis-and-maximum cache pins the
    correction instead: only re-anchor when the skew jumps by more than this
    interval's own full duration (a genuine regime change — the feed
    reconnecting, a DST transition); otherwise keep the maximum observed
    value within the current regime, converging to the true base offset
    instead of getting pulled down by later, deeper-into-formation
    observations of the same bar, and without jitter from re-deriving it on
    every request.

    返回(纠正后的 bars,本次生效的纠偏量,这次是不是刚发生了"换挡"——仅供
    调用方决定要不要打日志,不代表本次是否真的做了纠正)。
    Returns (corrected bars, the correction currently in effect, whether this
    call just detected a regime change — for the caller's logging decision
    only, not whether a correction was actually applied this call).
    """
    if not bars:
        return bars, 0.0, False
    latest_t = max(b["t"] for b in bars)
    raw_skew = latest_t - now
    if raw_skew <= FUTURE_SKEW_CORRECTION_THRESHOLD_SECONDS:
        _skew_cache.pop(cache_key, None)
        return bars, 0.0, False

    hysteresis = interval_seconds + 60  # 覆盖这个周期一整根 bar 的自然漂移 + 余量
    cached = _skew_cache.get(cache_key)
    is_new_regime = cached is None or abs(raw_skew - cached) > hysteresis
    cached = raw_skew if is_new_regime else max(cached, raw_skew)
    _skew_cache[cache_key] = cached

    # 纠偏量必须是这个周期长度的整数倍,否则减完之后 bar 的时间戳会偏离自己
    # 所在的周期网格(比如 5 分钟线不再落在 :00/:05/:10 这种整点上),存进数据库
    # 后跟同周期其它干净的 bar 对不上格,图表上看起来就是错位/重复的蜡烛——
    # 这正是 2026-07-21 那次回测图表蜡烛错位事故的根因。四舍五入到最近的整
    # 周期数,既贴近真实偏差,又保证纠正后的时间戳和原始时间戳落在同一个网格。
    # The correction must be a whole multiple of this interval's length,
    # otherwise subtracting it knocks the bar's timestamp off its own periodic
    # grid (e.g. a 5-minute bar no longer lands on :00/:05/:10) — once stored,
    # it won't line up with the other clean bars of the same interval, and the
    # chart renders it as a duplicate/misaligned candle. This was the root
    # cause of the 2026-07-21 backtest-chart misaligned-candle incident.
    # Rounding to the nearest whole interval keeps the correction close to the
    # true offset while guaranteeing the corrected timestamp stays on the same
    # grid as the original.
    shift = round(cached / interval_seconds) * interval_seconds
    return [{**b, "t": b["t"] - shift} for b in bars], cached, is_new_regime


def _apply_cached_skew(bars: list[dict], cache_key: tuple[str, str], interval_seconds: int) -> list[dict]:
    """按当前已探测到的纠偏量纠正一批历史 bar,但不读写迟滞缓存。

    历史回填批次不能走 _correct_future_skew():那个函数用"这一批最新一根 vs 服务器
    当前时间"来探测偏差,而历史批次最新的一根本来就在很久以前,算出来的差值必然为
    负,于是它会把该(品种,周期)的缓存整条 pop 掉——等于用历史数据擦掉了实时链路
    好不容易收敛出来的纠偏量,下一批实时 bar 得从头重新起算。

    但纠偏本身仍要做:如果 EA 那台机器时钟偏了,它推来的历史时间戳同样是偏的,不
    纠正就会和实时链路存进去的 bar 在时间轴上错开一截。所以这里复用实时链路已经
    探测好的那个值,只应用、不更新。缓存为空(时钟本来就是对的)时原样返回。

    Correct a batch of history bars using the already-detected skew, without
    reading or writing the hysteresis cache.

    History batches must not go through _correct_future_skew(): it detects the
    offset from "this batch's newest bar vs the server's current time", and a
    history batch's newest bar is old by definition, so the computed skew is
    negative and the function pops that (symbol, interval)'s cache entry —
    history data would wipe out the correction the live path worked to converge
    on, forcing it to start over on the next live batch.

    The correction itself is still needed: if the EA's host clock is off, the
    history timestamps it pushes are off by the same amount, and leaving them
    uncorrected would offset them from the bars the live path stored. So this
    applies the value the live path already detected without updating it. With
    an empty cache (the clock was fine all along) the bars pass through.
    """
    cached = _skew_cache.get(cache_key)
    if not cached:
        return bars
    shift = round(cached / interval_seconds) * interval_seconds
    return [{**b, "t": b["t"] - shift} for b in bars]


# 每个 (品种, 周期) 一把锁。
#
# 改造前这段"过滤 → 写内存缓存 → 落库"整体同步跑在事件循环上，中间一个 await
# 都没有，因此对同一 key 天然是原子的：第二个请求只可能在第一个整段跑完之后
# 才开始。把阻塞工作切进线程池后，361→374 之间出现了 await，同一 key 的两个
# 请求会交错，这会带来两个真实故障：
#
#   ① 旧快照盖掉新快照。cacheable 的计算时刻与写入 chart_store 的时刻被拆开，
#      A 先算出结果、让出循环，B 算出更新的结果并先写入，A 回来再把旧的写进去。
#      merge_bars 对相同 t 是直接覆盖，backfill 的 replace_series 更是整段 500
#      根覆盖——表现为最右侧那根蜡烛回退，或整条序列被旧数据顶掉。
#   ② persist_closed_bars 是 check-then-insert（先 SELECT t IN(...) 再 add），
#      两个请求同时判定"这根还没有"就会双双 INSERT，撞 UniqueConstraint
#      (symbol, interval, t) 抛 IntegrityError。异常会中断整个 for s in
#      req.series 循环，一批 42 个 series 里第 17 个炸掉意味着后面 25 个完全
#      不被处理——现状下不存在这种整批半途夭折。
#
# 触发条件不是边缘情况：EA 每 3 秒发一个请求、单请求打包 42 个 series，而它的
# 客户端超时是 5 秒。后端慢一点，EA 超时放弃后 3 秒又发下一批，上一批还在处理
# —— 单台 EA 就能造出重叠请求，且专挑后端最慢的时候造。
#
# 这把锁只是把改造前就有的串行语义原样还原，不改变任何对外行为，也不新增任何
# 查询。它同时也是 candle_store 内存窗口「同一序列同一时刻只有一个写者」的前提。
#
# One lock per (symbol, interval). Before this change the "filter → write cache
# → persist" block ran synchronously on the event loop with no await inside, so
# it was atomic per key. Moving the blocking work into a thread pool introduces
# awaits, letting two requests for the same key interleave — which would let an
# older snapshot overwrite a newer one, and let two concurrent check-then-insert
# passes collide on UniqueConstraint(symbol, interval, t), aborting the rest of
# the batch. This lock merely restores the serialization that already existed.
_feed_locks: dict[tuple[str, str], asyncio.Lock] = {}


def _feed_lock(key: tuple[str, str]) -> asyncio.Lock:
    """取（必要时新建）某 (品种, 周期) 的锁。

    只在事件循环线程上被调用，所以 dict 的读改写本身不需要再加锁保护。
    key 集合有界（品种数 × 周期数），不会无限增长，无需清理。

    Fetched (and created on first use) from the event-loop thread only, so the
    dict itself needs no extra guarding. The key space is bounded by symbols ×
    intervals, so it never grows without limit and needs no eviction.
    """
    lock = _feed_locks.get(key)
    if lock is None:
        lock = asyncio.Lock()
        _feed_locks[key] = lock
    return lock


def _persist_history_sync(db: Session, symbol: str, interval: str, bars: list[dict]) -> list[int]:
    """history 批次落库：不带 prefiltered，闸门由 persist_closed_bars 内部自行跑。
    整段是同步 SQLAlchemy（两次闸门查库 + 一次存在性查询 + 一次 commit）。
    History batch persist; the gates run inside persist_closed_bars itself."""
    return candle_store.persist_closed_bars(db, symbol, interval, bars, resume_after_stall=True)


def _persist_live_sync(
    db: Session, symbol: str, interval: str, bars: list[dict], tradeable: list[dict]
) -> list[int]:
    """实时批次落库。**必须**带 prefiltered=tradeable。

    不带的话 persist_closed_bars 会把休市/停滞/重放三道闸门重跑一遍，等于每次
    喂价多两条查库——tick 每秒都在推，丢掉 prefiltered 就是直接的 egress 回归
    （见本文件 feed_candles 内部那段关于 filter_tradeable_bars_both 的说明）。
    抽成具名函数而不是直接把 kwargs 丢给 run_in_threadpool，就是为了把这个约束
    钉在代码里，避免以后重构时被悄悄丢掉。

    Live batch persist. Passing prefiltered is mandatory: without it the three
    gates are re-run and every feed costs two extra queries. Named function
    rather than an inline kwargs call so this constraint is hard to lose.
    """
    return candle_store.persist_closed_bars(db, symbol, interval, bars, prefiltered=tradeable)


@router.post("/feed/candles")
async def feed_candles(
    req: FeedRequest,
    background_tasks: BackgroundTasks,
    x_ea_token: str | None = Header(default=None),
    db: Session = Depends(get_db),
):
    """EA 上报 K 线：mode=backfill 整段替换，mode=tick 合并最新几根，
    mode=history 只落库（一次性历史回填）。
    EA reports candles: mode=backfill replaces the full series, mode=tick
    merges the latest few bars, mode=history only persists (one-off backfill).

    mode=history 是 EA 首次上线时一次性灌入历史的通道，与日常的 backfill/tick
    刻意分开处理，两点差异都是必须的：

    ① 不碰 chart_store。内存缓存服务的是"最新一屏"，replace_series 会整段替换
       成这一批。历史批次推的是很久以前的一段，替换进去会让实时图表突然显示
       两年前的蜡烛，而且下一次日常 backfill 才会恢复。
    ② 不触发 evaluate_new_candle。策略求值的语义是"刚有一根新 K 线收盘"，会
       写信号、推送通知、并推进去重游标 last_signal_bar_t。历史数据灌进来时
       每一批都会被当成"刚收盘"，凭空产生成千上万条两年前的历史信号并给用户
       发推送；游标被推到历史某个点之后，真实的新 K 线反而可能被判为已处理。

    mode=history is the one-off channel for seeding history when the EA is first
    deployed, deliberately handled apart from the routine backfill/tick paths.
    Both differences are necessary:

    ① It doesn't touch chart_store. The in-memory cache serves "the latest
       screenful", and replace_series swaps the whole series for this batch. A
       history batch carries a stretch from long ago, so writing it there makes
       the live chart suddenly display two-year-old candles until the next
       routine backfill repairs it.
    ② It doesn't trigger evaluate_new_candle. Strategy evaluation means "a new
       bar just closed": it writes signals, sends push notifications and
       advances the last_signal_bar_t dedup cursor. Seeding history would treat
       every batch as just-closed, fabricating thousands of two-year-old signals
       and pushing them to users; and once the cursor is dragged to some point
       in the past, genuinely new bars can be judged already-handled.

    顺手把已经走完的 K 线写进数据库长期保存（供策略回测/更长回看用），并对
    这个品种/周期下所有已启用的用户策略求值——两者都只在真的有一根新
    K 线收盘时才触发实质工作，绝大多数 tick 调用（bar 还在形成中）直接
    是空操作。见 services/candle_store.py、services/strategy/live.py。

    Also persists closed bars to the database (for strategy backtests/longer
    lookback) and evaluates every enabled user strategy on this symbol/
    interval — both are near-no-ops on most tick calls (the bar is still
    forming); real work only happens when a bar has actually just closed.
    """
    if not _valid_ea_token(x_ea_token):
        raise HTTPException(status_code=401, detail="invalid feed token")
    # 落库、策略评估都在回复之前做完；策略信号的推送放到回复之后，EA 不用陪着等每个用户的推送。
    # Storage and evaluation finish before the reply; strategy pushes go out after it, so the EA
    # doesn't wait on every user's push.
    pushes: list[tuple] = []
    try:
        await _ingest_candles(req, db, pushes)
    except Exception:
        # 出错时后台任务不会跑，而前面几组的信号已经提交，推送不能跟着丢。
        # Background tasks don't run on an error, yet earlier series' signals are committed.
        if pushes:
            await strategy_live.deliver_pushes(pushes)
        raise
    if pushes:
        # 会话要等后台任务结束才由依赖收回，先把连接还掉。
        # The dependency only closes the session after background tasks; release it now.
        await run_in_threadpool(release_connection, db)
        background_tasks.add_task(strategy_live.deliver_pushes, pushes)
    return {"ok": True}


async def _ingest_candles(req: FeedRequest, db: Session, pushes: list[tuple]) -> None:
    """feed_candles 的正文：逐组落库、评估，待推送的策略信号追加进 pushes。
    Body of feed_candles: store and evaluate each series, appending due pushes to `pushes`."""
    now = datetime.now(timezone.utc).timestamp()
    for s in req.series:
        if s.interval not in ALLOWED_INTERVALS:
            continue
        symbol = s.symbol.upper()
        if not _feed_symbol_ok(symbol):
            logger.warning("feed candles: unknown symbol %r skipped", symbol[:40])
            continue
        raw = [b.model_dump() for b in s.bars]
        bars = [b for b in raw if _bar_ok(b)]
        if len(bars) != len(raw):
            logger.warning("feed candles: %s %s dropped %d invalid bars", symbol, s.interval, len(raw) - len(bars))
        if not bars and raw:
            continue
        interval_seconds = candle_store.INTERVAL_SECONDS.get(s.interval, 60)
        # history 批次只落库,不碰内存缓存也不求值策略,理由见本函数 docstring;
        # 纠偏也走只读那条,不能让历史批次擦掉实时链路的迟滞缓存(见 _apply_cached_skew)。
        # history batches only persist; see this function's docstring. Skew
        # correction goes through the read-only path so a history batch can't wipe
        # the live hysteresis cache (see _apply_cached_skew).
        if req.mode == "history":
            bars = _apply_cached_skew(bars, (symbol, s.interval), interval_seconds)
            async with _feed_lock((symbol, s.interval)):
                new_ts = await run_in_threadpool(
                    _persist_history_sync, db, symbol, s.interval, bars
                )
            logger.info(
                "feed_candles: %s/%s history batch stored %d/%d bar(s)",
                symbol, s.interval, len(new_ts), len(bars),
            )
            continue
        bars, skew, is_new_regime = _correct_future_skew(bars, now, (symbol, s.interval), interval_seconds)
        if is_new_regime:
            logger.warning(
                "feed_candles: %s/%s feed clock is %.1fh ahead of server time, "
                "correcting timestamps by -%ds before storing (check the EA/its "
                "host machine's clock if this persists)",
                symbol, s.interval, skew / 3600, int(skew),
            )
        # 内存缓存与数据库必须写同一份已过滤的数据。
        #
        # 这里以前直接写未过滤的 bars,于是休市期间的伪造 K 线被闸门正确地拦在数据库
        # 之外,却照样进了内存缓存,并通过 GET /chart/latest 出现在前端图表最右侧那根
        # 跳动的蜡烛上——同一份数据经过两套判断,库里干净、界面上还是假的。
        #
        # 缓存这条路要 include_forming=True 保留仍在形成中的那根:它正是图表最右侧那根
        # 跳动的蜡烛(GET /chart/latest 取的就是它)。若跟着数据库一起把未收盘的过滤掉,
        # 日线图上"今天"会整根消失、分钟图永远慢一个周期。休市闸门对这根照常生效,所以
        # 保留它不会让伪造蜡烛漏出去。数据库那条路不能带它——库里只存已收盘的 bar。
        #
        # 以前调两次 filter_tradeable_bars（一次 include_forming=True 给缓存,一次
        # False 给数据库）,而闸门里那两次查库（前序收盘价、重放基线）与 include_forming
        # 无关——等于每次喂价都白查一遍。现在用 filter_tradeable_bars_both 一次过滤
        # 同时产出两份,闸门只跑一次。tick 模式每秒推一次,这是 Egress 优化的关键点。
        #
        # The cache and the database must be written from the same filtered data.
        #
        # This previously wrote the raw, unfiltered bars, so fabricated candles during
        # a closure were correctly kept out of the database yet still entered the cache
        # and surfaced via GET /chart/latest as the live rightmost candle — one dataset
        # judged by two code paths, leaving the database clean and the UI still wrong.
        #
        # The cache path passes include_forming=True to keep the still-forming bar: it is
        # the live rightmost candle (exactly what GET /chart/latest serves). Filtering it
        # out alongside the database would make "today" vanish from a daily chart and
        # leave minute charts an interval behind. The closure gates still apply to it, so
        # keeping it leaks no fabricated candle. The database path must not include it —
        # only closed bars belong in storage.
        #
        # This used to call filter_tradeable_bars twice (once include_forming=True for
        # cache, once False for database), but the two queries inside the gates (preceding
        # closes, replay baseline) don't depend on include_forming — one call was pure
        # waste. Now filter_tradeable_bars_both yields both in one pass. Tick mode pushes
        # every second, making this the critical egress optimization point.
        #
        # 闸门整段是同步 SQLAlchemy，走线程池；但"过滤 → 写缓存 → 落库"这三步
        # 必须整体在同一把 (品种,周期) 锁里完成，否则中间新出现的 await 会让同
        # key 的请求交错（详见 _feed_locks 上方的说明）。锁只还原改造前就有的串
        # 行语义，不改变任何对外行为。
        #
        # chart_store 的两次写入：进程内 dict 那条路刻意留在事件循环上（纯内存、
        # 不阻塞，而 merge_bars 先建 index 再按索引写、稳态下每次追加都触发 500 根
        # 截断，放进工作线程只会平添撕裂风险）；配了 Redis 时它们是同步网络往返，
        # *_async 会把它们挪进线程池（仍在上面那把锁里，顺序语义不变）。
        #
        # The gate work is blocking SQLAlchemy and moves to the thread pool, but
        # filter → cache → persist must stay atomic under one per-key lock: the
        # newly introduced awaits would otherwise let same-key requests interleave.
        # The chart_store writes: the in-process dict path deliberately stays on the
        # event loop (pure memory work; merge_bars' index-then-write plus 500-bar
        # truncation would only gain tearing risk from a worker thread). With Redis
        # they are blocking round-trips, so the *_async wrappers offload them — still
        # inside the lock above, so ordering is unchanged.
        async with _feed_lock((symbol, s.interval)):
            cacheable, tradeable = await run_in_threadpool(
                candle_store.filter_tradeable_bars_both, db, symbol, s.interval, bars
            )
            if req.mode == "backfill":
                # backfill 是整段替换。过滤后为空时不能替换:那会把缓存里原有的真实历史
                # 清空,前端图表直接空白。保留旧数据、等下一批有效数据再替换。
                # backfill replaces the whole series. Don't replace when the filtered result
                # is empty: that would wipe the genuine history already cached and blank the
                # chart. Keep the old data and wait for the next valid batch.
                if cacheable:
                    await chart_store.replace_series_async(symbol, s.interval, cacheable)
            else:
                await chart_store.merge_bars_async(symbol, s.interval, cacheable)
            new_ts = await run_in_threadpool(
                _persist_live_sync, db, symbol, s.interval, bars, tradeable
            )
        if new_ts:
            # 新收盘 bar 落库：首页缓存立即作废（前端首屏 50 根那份）。
            # A new closed bar landed: drop the cached first page.
            await run_in_threadpool(shared_cache.delete, _history_first_key(symbol, s.interval))
            # 策略评估是同步 SQLAlchemy + 纯 Python 指标循环：留在事件循环里会
            # 拖住 WebSocket 推送与桥接轮询（生产 2 核单进程）。推送不在这里发，
            # 交给 feed_candles 在回复之后统一发（见 strategy/live.deliver_pushes）。
            # Strategy evaluation is blocking SQLAlchemy plus a pure-Python
            # indicator loop: leaving it on the event loop stalls the WebSocket
            # pushes and bridge polling it shares (2 cores, single process in
            # production). Pushes aren't sent here: feed_candles sends them after
            # the reply (see strategy/live.deliver_pushes).
            pushes.extend(await strategy_live.evaluate_new_candle(symbol, s.interval, new_ts))
            # 图表警报的收盘类条件（rev 56）：自己兜住异常，不影响落库与策略。
            # Close-based chart alerts (rev 56); swallows its own errors.
            await chart_alerts.on_bars_closed(symbol, s.interval, new_ts)


# ---------- EA 全局报价写入 / EA global quotes write ----------
class FeedQuote(BaseModel):
    symbol: str = Field(max_length=32)
    # 审计 2026-12-01：必须是有限正数。/ Audit 2026-12-01: finite and positive.
    bid: float = Field(gt=0, allow_inf_nan=False)
    ask: float = Field(gt=0, allow_inf_nan=False)
    digits: int | None = Field(default=None, ge=0, le=10)
    # 休市兜底：EA 在市场关闭、SymbolInfoDouble 读不到实时报价时,退回最后一次
    # 真实成交价继续推送(不然该品种会因收不到报价而被判定"不活跃"从网页消失),
    # 并用这个字段告诉后端/前端"这不是实时跳动的价格"。
    # Closed-market fallback: the EA falls back to each symbol's last genuine
    # trade price when the market is closed and SymbolInfoDouble can't read a
    # live quote (otherwise the symbol goes quiet long enough to be marked
    # inactive and vanish from the web app); this field tells the backend/
    # frontend "this isn't a live-moving price".
    closed: bool = False


class FeedQuotesRequest(BaseModel):
    data: list[FeedQuote] = Field(default_factory=list, max_length=FEED_MAX_SERIES)


@router.post("/feed/quotes")
async def feed_quotes(req: FeedQuotesRequest, x_ea_token: str | None = Header(default=None)):
    """EA 上报全站统一报价（不区分用户）。仅把发生变化的条目广播给所有在线
    前端，控制 WebSocket 流量。
    EA reports one site-wide quote snapshot (not per-user). Only changed
    entries are broadcast to all online clients to keep WebSocket traffic
    minimal."""
    if not _valid_ea_token(x_ea_token):
        raise HTTPException(status_code=401, detail="invalid EA token")
    incoming = []
    for q in req.data:
        sym = q.symbol.upper()
        if not _feed_symbol_ok(sym):
            logger.warning("feed quotes: unknown symbol %r skipped", sym[:40])
            continue
        if not _quote_jump_ok(sym, q.bid, q.ask):
            continue
        incoming.append({"symbol": sym, "bid": q.bid, "ask": q.ask, "digits": q.digits, "closed": q.closed})
    # 配了 Redis 时 update 是同步往返，经线程池跑 / blocking with Redis, so offloaded
    changed = await quotes_store.update_async(incoming)
    if changed:
        await manager.broadcast_to_clients({"type": "GLOBAL_QUOTES", "data": changed})
        # 图表警报逐跳求值（rev 56）：纯内存判定，触发后的写库与通知另起任务，不拖这次请求。
        # Per-tick chart alert evaluation (rev 56): in-memory checks; firing runs as its own task.
        await chart_alerts.on_quotes(changed)
    return {"ok": True}


@router.get("/quotes")
async def list_quotes(user_id: str = Depends(get_current_user_id_light)):
    """前端读取全站统一报价快照（首屏用，之后靠 WS GLOBAL_QUOTES 增量更新）。
    Frontend reads the site-wide quote snapshot (first load; WS GLOBAL_QUOTES
    delivers deltas afterwards)."""
    return {"quotes": await quotes_store.get_all_async()}


@router.get("/symbols")
async def list_active_symbols(user_id: str = Depends(get_current_user_id_light)):
    """当前活跃品种：EA 的 InpSymbols 里配了什么、正在推什么，这里就返回什么，
    不是写死的列表。前端的报价表/图表选择器/仪表盘英雄板都应该以这份列表为
    准渲染，EA 端增删品种后数十秒内前端会自动跟上，不需要改前端代码。
    Currently active symbols: whatever the EA's InpSymbols is configured with
    and actively pushing, not a hardcoded list. The frontend's quotes table /
    chart symbol picker / dashboard hero should all render from this list —
    adding or removing a symbol on the EA side is reflected within seconds,
    no frontend code change needed."""
    return {"symbols": await quotes_store.get_active_symbols_async()}


# ---------- 前端读取 / frontend read ----------
@router.get("/chart/history")
@user_limiter.limit(CHART_HISTORY_RATE_LIMIT)
def chart_history(
    request: Request,
    symbol: str = Query(max_length=32),
    interval: str = Query(),
    limit: int = Query(default=1000, ge=1, le=CHART_HISTORY_MAX_LIMIT),
    before: int | None = Query(default=None, ge=0, le=2**40,
                               description="只返回 t < before 的 bar / only bars with t < before"),
    db: Session = Depends(get_db),
    # 公开行情，与 /chart/latest 同一套轻量鉴权：缓存命中时一次库都不查；停用 / 改密照样立即拒。
    # Public market data on /chart/latest's light auth: a cache hit runs no query at all;
    # disabled accounts and stale sessions are still refused at once.
    user_id: str = Depends(get_current_user_id_light),
):
    """图表历史 K 线：读数据库,支持用 `before` 时间游标往更早翻页。

    改为读库(以前读 chart_store 内存缓存)的原因有三:
      ① 与策略回测同源。回测一直读的是 Candle 表,而图表读内存缓存那 500 根,
         两边时间范围不同——同一个品种在行情图上看到的和策略据以计算的可能不是
         同一批数据(回测图曾经就因为这个分裂而标记错位,见 _load_backtest_bars)。
      ② 内存缓存进程重启即空,得等 EA 下一轮 backfill 才有数据;数据库不会。
      ③ 内存缓存硬上限 500 根,库里存着两年历史却看不到。

    仍在形成中的那根不在这里返回——数据库只存已收盘的 bar。前端用
    GET /chart/latest(读 chart_store)拿最右侧那根跳动的,两路拼接。

    `before` 是往更早翻页的游标(取前端当前最早那根的 t),配合 limit 实现左拖
    加载。取法固定为"倒序取 limit 根再翻回正序":正序 limit 会永远返回最早的
    那些,新数据再多也追不上(与 _load_backtest_bars 同一个坑)。

    Chart history bars: read from the database, paginated backwards via the
    `before` cursor.

    Reading the database (it used to read the chart_store in-memory cache) for
    three reasons: ① same source as the strategy backtest, which always read the
    Candle table while the chart read 500 cached bars — different time ranges, so
    what a user saw on the chart and what a strategy computed on could be
    different data (exactly the split that misaligned the backtest chart's
    markers, see _load_backtest_bars); ② the cache empties on restart and stays
    empty until the EA's next backfill, the database doesn't; ③ the cache is
    capped at 500 bars, so two years of stored history was invisible.

    The still-forming bar is not returned here — the database only stores closed
    bars. The frontend gets the live rightmost bar from GET /chart/latest (which
    reads chart_store) and joins the two.

    `before` is the cursor for paging backwards (pass the earliest `t` the client
    currently holds). The fetch is always "newest `limit` rows descending, then
    reversed": an ascending limit would forever return the oldest rows no matter
    how much new data arrives (the same trap documented in _load_backtest_bars).

    普通 def 而不是 async def：整段是同步查库（最多 1000 根，远端 Supabase 一次往返
    几十毫秒起），FastAPI 会把 def 端点放进线程池跑；写成 async def 则是在事件循环上
    直接同步查，期间全部 WebSocket 与 HTTP 一起停。
    A plain def, not async def: the body is a blocking query (up to 1000 rows from
    remote Supabase), and FastAPI runs def endpoints on the thread pool. As async
    def it ran on the event loop and stalled every WebSocket and request meanwhile.
    """
    if interval not in ALLOWED_INTERVALS:
        raise HTTPException(status_code=400, detail="bad interval")
    sym = symbol.upper()

    def _load() -> dict:
        # 只取用到的 6 列（元组行），不构造 ORM 实例、不传 id/symbol/interval 三列废数据。
        # Six columns only: no ORM instances, no id/symbol/interval dead weight.
        q = db.query(Candle.t, Candle.o, Candle.h, Candle.l, Candle.c, Candle.v).filter(
            Candle.symbol == sym, Candle.interval == interval
        )
        if before is not None:
            q = q.filter(Candle.t < before)
        rows = q.order_by(Candle.t.desc()).limit(limit).all()
        rows.reverse()
        return {
            "symbol": sym,
            "interval": interval,
            "bars": [{"t": r[0], "o": r[1], "h": r[2], "l": r[3], "c": r[4], "v": r[5]} for r in rows],
            # 前端据此判断"还能不能继续往左拉":拿满一整页就假定还有更早的。
            # Tells the client whether to keep paging left: a full page implies more.
            "hasMore": len(rows) == limit,
        }

    # 短缓存（全员同值）：首页（before 为空、恰好是首屏那档）缓存 15 秒，新收盘 bar 落库时
    # 主动删（见 feed 里 `if new_ts:`）——这才是全员共享的主收益。翻页（带 before）缓存 120 秒，
    # 但命中率别高估：before 取自客户端当前最早那根的 t，M1/M5 每来一根新 K 线该值就变，
    # 只有同一根 K 线内加载的用户才共享，H1/D1 才明显受益。其它 limit 的首页不缓存。
    # Short shared cache: the first page (no `before`, the frontend's first-screen size)
    # is cached 15s and deleted when a new closed bar lands — that is the real win.
    # Backward pages cache 120s, but don't overrate the hit rate: `before` is the client's
    # current earliest t, which changes with every new M1/M5 bar, so only users loading
    # within the same bar share a key; H1/D1 benefit noticeably. Other first-page limits
    # are not cached.
    if before is None and limit == CHART_HISTORY_FIRST_PAGE:
        return shared_cache.cached_json(_history_first_key(sym, interval), _HISTORY_FIRST_TTL, _load)
    # 翻页只在 `before` 落在该周期的时间网格上时才进缓存（2026-10-10 审计）：以前任意
    # before 都建一个键，逐秒换 before 就能无限造缓存键、每次都打穿到库。库里的 bar 时间戳
    # 一律在网格上（candle_store._grid_seconds，写入时把关），前端翻页传的又是自己最早那根
    # 的 t，所以正常翻页总能命中；不在网格上的 before 照常查库、只是不缓存——不去对齐它，
    # 因为向下对齐会少一根、向上对齐对历史上的错位 bar 不保证结果不变。
    # Backward pages are cached only when `before` sits on the interval's time grid (2026-10-10
    # audit): any `before` used to mint its own key, so stepping it by one second created
    # unbounded keys and hit the DB every time. Stored bars are on the grid and the frontend
    # pages with its earliest bar's t, so real paging still hits; an off-grid `before` is
    # served uncached rather than realigned (rounding down drops a bar, rounding up isn't
    # result-preserving for legacy off-grid rows).
    if before is not None:
        grid = candle_store._grid_seconds(candle_store.INTERVAL_SECONDS[interval])
        if before % grid == 0:
            return shared_cache.cached_json(
                f"chart:history:{sym}:{interval}:{limit}:{before}", _HISTORY_BEFORE_TTL, _load
            )
    return _load()


@router.get("/chart/latest")
async def chart_latest(
    symbol: str = Query(max_length=32),
    interval: str = Query(),
    # 首屏那次多要几根：库里已收盘 bar 落后时，用缓存尾部补上历史与形成中那根之间的缺口。
    # The first-screen call asks for a few more, bridging any gap between the DB's closed
    # bars and the forming bar from the cache tail. Polls keep the default 2.
    n: int = Query(default=2, ge=1, le=20),
    user_id: str = Depends(get_current_user_id_light),
):
    if interval not in ALLOWED_INTERVALS:
        raise HTTPException(status_code=400, detail="bad interval")
    out = await chart_store.get_latest_async(symbol.upper(), interval, n)
    # now：服务器当前时间（epoch 秒）。图表的 K 线收线倒计时拿它校准本机时钟——手机时间
    # 不准时，倒计时会和真实收线差出几秒甚至几分钟。新建一份 dict，不改缓存里的对象。
    # now: server epoch seconds, used by the chart's bar-close countdown to calibrate a
    # skewed device clock. A fresh dict, so the cached object is never mutated.
    return {**out, "now": time.time()}
