"""PRISMX Signal Lab 后端入口 / Backend entrypoint."""
import asyncio
import functools
import logging
import math
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from slowapi import _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded
from sqlalchemy.exc import TimeoutError as SQLAlchemyPoolTimeoutError
from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

from app.core.admission import AdmissionMiddleware, BodyLimitMiddleware
from app.core.config import settings, _WORKER_COUNT
from app.core.database import init_db
from app.core.rate_limit import limiter
from app.services.deps import get_current_user, require_admin, require_staff
from app.engine.signal_engine import signal_expiry_loop
from app.routers import account, admin, admin_activity, admin_econ, admin_geo, announcements, auth, automation, bootstrap, bridge, chart, chart_alerts, chart_drawings, chart_layouts, chart_market, chart_pro, competitions, ea, econ, email_automations, emails, fundamentals, gamification, gateway, invite, lucky_wheel, manual_strategies, notifications, orders, payments, persona, public_competitions, public_preview, sentiment, share, signals, site, strategies, support, telemetry, tickets, trends, webhook, ws
from app.routers import cs_diag
from app.routers.cs_diag import require_cs_diag
from app.routers import monitor
from app.routers.bridge import offline_monitor_loop
from app.routers.gateway import gateway_positions_loop
from app.routers.orders import stale_order_monitor_loop
from app.services import market_hours
from app.services.candle_store import candle_retention_sweep_loop
from app.services.strategy import eval_queue
from app.services.ip_log import ip_retention_sweep_loop
from app.services.gamification.loop import board_loop, competition_loop, gamification_loop
from app.services.plan_expiry import plan_expiry_sweep_loop
from app.services.email_broadcast import email_broadcast_loop
from app.services.email_automation import email_automation_loop
from app.services.sentiment_store import sentiment_loop
from app.services.signal_resolution import stale_signal_sweep_loop
from app.services.strategy.resolution import stale_strategy_signal_sweep_loop
from app.services.background import BackgroundLoops
from app.services.support_desk import support_desk_loop
from app.services.lucky.sweep import lucky_wheel_loop
from app.services.econ.loop import econ_calendar_loop
from app.services.persona.loop import persona_loop
from app.services.fundamentals.service import fundamentals_loop
from app.services.persona.alerts import loss_alert_loop
from app.services import capacity, loop_health
from app.services.connection_manager import manager


# uvicorn 只配置自己的 logger，不动 root，所以应用代码里的 logger.info(...) 会
# 落到未配置的 root logger 上——默认级别 WARNING，全部被丢掉。后台循环的诊断日志
# 因此完全看不见，排查只能靠猜。这里显式配一次，让 INFO 能进 journald。
#
# uvicorn configures only its own loggers and leaves root untouched, so the app's
# logger.info(...) calls hit an unconfigured root logger whose default level is
# WARNING and get dropped — making the background loops undiagnosable. Configure
# it explicitly so INFO reaches journald.
logging.basicConfig(
    level=getattr(logging, settings.LOG_LEVEL.upper(), logging.INFO),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)

# httpx 在 INFO 级别会为每个请求打一行。持仓事件是 250 毫秒拉一次的，放着不管
# 会以每秒四行的速度把 journald 冲满，真正要看的日志全被埋掉。降到 WARNING：
# 请求失败仍然会记（那才是需要看见的），成功的就不必逐条汇报了。
#
# httpx logs a line per request at INFO. The position-event tick runs every
# 250ms, which floods journald at four lines a second and buries everything
# worth reading. WARNING still surfaces failures, which is the part that matters.
logging.getLogger("httpx").setLevel(logging.WARNING)

logger = logging.getLogger("prismx.main")


# ---------- WebSocket permessage-deflate 窗口调小 ----------
# uvicorn 的 websockets 实现（uvicorn 0.30.6 protocols/websockets/websockets_impl.py）在
# **每条连接**的 WebSocketProtocol.__init__ 里执行 `ServerPerMessageDeflateFactory()`：
# 无参 = 15 位滑动窗口 + 默认 memLevel，每条连接的压缩上下文合计约 300~400 KB 内存。
# 这个名字是按模块全局在连接建立时才查的，所以在 import 期把它换成带参数的偏函数即可，
# 不用动 systemd 的启动命令。窗口 12 位 + memLevel 4：每连接降到几十 KB，压缩率略降
# （持仓帧几十 KB 的 JSON，重复度高，损失很小）。老 WebView 若不支持窗口协商，
# 退回不压缩而不是断连。每个 worker 都会先 import 本模块再收连接，所以每个进程都生效。
# 换了别的 uvicorn / websockets 版本对不上时只记日志、保持默认，不影响启动。
#
# Shrink the permessage-deflate window. uvicorn's websockets implementation builds
# ServerPerMessageDeflateFactory() inside each connection's WebSocketProtocol.__init__:
# no arguments = a 15-bit window, roughly 300-400 KB of compression context per
# connection. The name is a module global looked up at connect time, so swapping it for
# a partial at import time is enough (no systemd change). A 12-bit window with memLevel 4
# takes it to tens of KB at a small cost in ratio. If a different uvicorn / websockets
# layout is installed, it only logs and keeps the defaults.
WS_DEFLATE_WINDOW_BITS = 12
WS_DEFLATE_MEM_LEVEL = 4


def _shrink_ws_deflate_window() -> bool:
    try:
        from uvicorn.protocols.websockets import websockets_impl
        from websockets.extensions.permessage_deflate import ServerPerMessageDeflateFactory

        current = getattr(websockets_impl, "ServerPerMessageDeflateFactory", None)
        if current is None:
            return False                    # 没有这个名字：无从替换 / nothing to replace
        if isinstance(current, functools.partial):
            return True                     # 已替换过 / already done
        websockets_impl.ServerPerMessageDeflateFactory = functools.partial(
            ServerPerMessageDeflateFactory,
            server_max_window_bits=WS_DEFLATE_WINDOW_BITS,
            client_max_window_bits=WS_DEFLATE_WINDOW_BITS,
            compress_settings={"memLevel": WS_DEFLATE_MEM_LEVEL},
        )
        return True
    except Exception as e:  # noqa: BLE001 —— 版本对不上就保持默认 / keep defaults on a version mismatch
        logger.warning("permessage-deflate 窗口未调小，保持默认 / could not shrink the deflate window: %s", e)
        return False


_shrink_ws_deflate_window()


def _raise_nofile_limit() -> None:
    """把 RLIMIT_NOFILE 软上限抬到硬上限（最多 65536）。

    systemd 默认软上限 1024（Ubuntu 24.04 的 DefaultLimitNOFILE=1024:524288），uvicorn 不会自己
    抬；每条 WS 占 1 个 fd，再加 DB / Redis / httpx / nginx keepalive，单 worker 约 900 条
    WebSocket 就 `Too many open files`——accept 失败、nginx 无声 502。软上限抬到硬上限以内不需要
    root；lifespan 在每个 worker 进程里各执行一次。Windows 没有 resource 模块，直接跳过。
    硬上限本身若也是 1024，得在 systemd drop-in 里设 LimitNOFILE=65536（这里只记日志）。

    Raise the soft RLIMIT_NOFILE to the hard limit (capped at 65536). systemd's default soft
    limit is 1024 and uvicorn never raises it; each WebSocket holds an fd, so ~900 sockets per
    worker hit "Too many open files" and nginx answers a silent 502. Raising soft up to hard
    needs no root; the lifespan runs once per worker. Skipped where `resource` is missing
    (Windows). If the hard limit itself is 1024, set LimitNOFILE=65536 in the systemd drop-in.
    """
    try:
        import resource
    except ImportError:
        return
    try:
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        want = 65536 if hard == resource.RLIM_INFINITY else min(hard, 65536)
        if soft == resource.RLIM_INFINITY or soft >= want:
            logger.info("RLIMIT_NOFILE soft=%s hard=%s（无需调整）", soft, hard)
            return
        resource.setrlimit(resource.RLIMIT_NOFILE, (want, hard))
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        logger.info("RLIMIT_NOFILE 已抬高 / raised: soft=%s hard=%s", soft, hard)
    except (ValueError, OSError) as e:
        logger.warning("抬高 RLIMIT_NOFILE 失败 / could not raise RLIMIT_NOFILE: %s", e)


# 同步端点线程池的大小，见 lifespan 里的说明 / sync-endpoint pool size, see lifespan
SYNC_THREAD_LIMIT = 256


@asynccontextmanager
async def lifespan(app: FastAPI):
    # 启动：建表 + 信号引擎 + 离线检测 + 超时订单清理
    # startup: tables + signal engine + offline monitor + stale-order sweep
    #
    # 这里的后台任务都不能在首个 await 之前跑同步阻塞代码:create_task 之间没有
    # await,任务要等 yield 才被调度,谁在那时同步阻塞就会把 uvicorn 的 bind 端口
    # 一起拖住,nginx 在整个窗口内只能回 502。曾经 candle_retention_sweep_loop 的
    # 首轮清扫就这样卡了 83.7 秒,startup 全程 85.6 秒。新增循环任务时同样注意。
    # None of the background tasks below may run synchronous blocking code before
    # their first await: there is no await between the create_task calls, so tasks
    # are only scheduled at the yield, and whatever blocks then also holds up
    # uvicorn's port bind — leaving nginx to serve 502s for the whole window. The
    # first candle_retention_sweep_loop pass once stalled it 83.7s, making startup
    # take 85.6s. Keep this in mind when adding loops.
    _raise_nofile_limit()
    init_db()

    # 进程内状态的部署前提，在日志里说一次。config.py 已经在「明确读出多 worker
    # + 进程内计数」时拒绝启动，这里补的是读不出 worker 数的那一半情况：容器、
    # supervisor、反代托管都可能在命令行之外拉起多个进程，判不出来时不能拦，但
    # 也不该一声不吭——真出事时，这一行是唯一能让人想起「限流是按进程算的」的线索。
    # State the deployment premise of the in-process counters once, in the log.
    # config.py already refuses to start when "multiple workers + in-process
    # counters" can be read off positively; this covers the other half, where the
    # worker count can't be determined — containers, supervisors and process
    # managers can all fan out beyond the command line. An unreadable count must
    # not block startup, but it shouldn't pass in silence either: when something
    # does go wrong, this line is the only thing that will remind anyone that the
    # limits are counted per process.
    if not settings.REDIS_URL.strip():
        logger.warning(
            "REDIS_URL 为空：限流/登录锁定/回测闸门/后台循环/WS 推送/EA 行情全在进程内，"
            "本部署必须是单 worker；多进程会让这些各算各的（检测到的 worker 数: %s）"
            " / REDIS_URL is empty: rate limits, lockouts, the backtest gate, background loops,"
            " WS pushes and the EA market stores are per-process; this deployment must run a"
            " single worker (detected worker count: %s)",
            _WORKER_COUNT if _WORKER_COUNT is not None else "未知/unknown",
            _WORKER_COUNT if _WORKER_COUNT is not None else "未知/unknown",
        )

    # 捕获主事件循环，供 gateway_client 的 run_on_main_loop 使用。
    # 必须在任何可能调用 gateway 客户端的代码之前设置。
    # Capture the main event loop for gateway_client's run_on_main_loop.
    # Must be set before any code that might call the gateway client.
    from app.services.gateway_client import init_client, set_main_loop, close_client
    set_main_loop(asyncio.get_running_loop())
    init_client()

    # 同步端点（下单/平仓/改单都是 def）跑在 anyio 的线程池里，默认只有 40 条。
    # 一笔网关交易会占住一条线程直到 dealer 回执（用户下的单最长 8 秒，后台批次最长 65 秒），
    # 于是 40 笔同时在途就把**所有**同步接口一起排队——包括跟交易无关的页面。线程大部分时间
    # 在睡，放到 256 条只多一点内存。
    # Sync endpoints (every order route is a def) run on anyio's pool of 40. A gateway
    # trade holds one thread until the dealer answers (up to 8s for a user's own order, 65s
    # for a background batch), so 40 in flight queued every sync route in the app. The threads mostly sleep; 256 costs little.
    import anyio.to_thread
    anyio.to_thread.current_default_thread_limiter().total_tokens = SYNC_THREAD_LIMIT
    from app.services import bridge_wake
    bridge_wake.bind_loop(asyncio.get_running_loop())
    
    # 后台循环统一交给 BackgroundLoops：单 worker 直接全部起（与从前一样）；配了
    # REDIS_URL 时每个 worker 只起一个监督协程去抢领导锁，抢到的那个跑全部循环
    # （见 services/background.py）。各条循环的用途见各自模块的 docstring。
    # Background loops go through BackgroundLoops: started directly on a single
    # worker (as before); with REDIS_URL each worker runs one supervisor and only
    # the lock holder runs the loops (see services/background.py).
    # 把后台循环里打出的 ERROR 日志记成该循环的「最近报错」，给管理后台系统状态页看
    # （services/loop_health.py）。/ Record loop ERROR logs for the admin status page.
    loop_health.install_error_handler()
    loops = BackgroundLoops({
        "offline_monitor": offline_monitor_loop,
        "stale_orders": stale_order_monitor_loop,
        # 信号过期广播 / expiry broadcast
        "signal_expiry": signal_expiry_loop,
        # 信号胜负判定的保险丝：清扫长期无行情更新的 PENDING 信号 / stale-signal safety net
        "stale_signals": stale_signal_sweep_loop,
        # 策略信号的 STALE 兜底（与平台信号的清扫各自独立）/ strategy-signal STALE safety net
        "stale_strategy_signals": stale_strategy_signal_sweep_loop,
        # 社区情绪定时抓取 / community sentiment fetch
        "sentiment": sentiment_loop,
        # 会员到期自动降级 / membership expiry downgrade
        "plan_expiry": plan_expiry_sweep_loop,
        # 管理后台群发邮件：逐封发送、限速、每日上限 / admin email broadcasts
        "email_broadcast": email_broadcast_loop,
        # 自动邮件：每 5 分钟按规则扫一遍，满足条件的人入队（发信仍在 email_broadcast 里）/ automated-email scan
        "email_automation": email_automation_loop,
        # 游戏化每小时循环（startup_delay 25s，与 K 线 30s 错开）/ gamification hourly pass
        "gamification": gamification_loop,
        # 比赛榜快循环（60 秒）/ fast competition-board loop
        "competitions": competition_loop,
        # 周期榜循环（5 分钟，startup_delay 40s）/ period-board loop
        "boards": board_loop,
        # K 线历史保留策略 / candle retention sweep
        "candle_retention": candle_retention_sweep_loop,
        # K 线评估队列的兜底：重试、接手死掉的认领（5 秒，rev 62）/ bar-evaluation retries and recovery
        "candle_eval": eval_queue.candle_eval_loop,
        "ip_retention": ip_retention_sweep_loop,
        # Gateway 账号持仓轮询 / gateway position polling
        "gateway_positions": gateway_positions_loop,
        # 在线峰值采样（每分钟），给系统状态页的「容量」灯 / per-minute peak sampling for the capacity light
        "capacity": capacity.capacity_loop,
        # 客服台跟进提醒 / 过期（5 分钟，rev 41）/ support-desk reminders and expiry
        "support_desk": support_desk_loop,
        # 幸运轮盘：到点作废未用券、结束前 24 小时提醒（60 秒）/ lucky wheel: void at end, 24h reminder
        "lucky_wheel": lucky_wheel_loop,
        # 财经日历：同步日程、补查公布值、写预案（30 秒；总开关关着时什么都不发）/ economic calendar
        "econ_calendar": econ_calendar_loop,
        # 交易报告月底存档（10 分钟看一眼，每月 1 号存上个月）/ trading-report month-end archive
        "persona": persona_loop,
        # 全站报价的「休市」标记：每分钟按券商时段与假日表刷新 / closed labels from the broker's schedule
        "market_labels": market_hours.closed_labels_loop,
        # 每日亏损提醒（60 秒，只看开着提醒的人）/ self-set daily loss alerts
        "persona_alerts": loss_alert_loop,
        # 经济数据面：取免费数据 + 每 15 分钟 / 公布值一到就重算（2026-12-10）/ economic-data panel
        "fundamentals": fundamentals_loop,
    })
    loops.launch()
    app.state.background_loops = loops
    # 上次停机时没评估完的 K 线立刻接着做，不等领导锁（认领是原子的，多个 worker 一起做也只做一次）。
    # Resume bars left unevaluated by the last stop without waiting for the leader lock (claims are atomic).
    await eval_queue.kick()
    # 多 worker 时每个进程都要跑的 WS 转发订阅与在线名单续期（单 worker 为空）。
    # Per-worker WS fan-out subscriber and presence refresh (empty on a single worker).
    cross_worker_tasks = manager.start_cross_worker_tasks() + bridge_wake.start_tasks()
    # 网关探活：每个 worker 一条，不选主——每个 worker 的请求线程都要读在线状态，
    # 各自要有新鲜的缓存（见 gateway_client.gateway_health_monitor_loop）。
    # Gateway liveness probe: one per worker, not leader-elected, since every
    # worker's request threads read the liveness cache.
    from app.services.gateway_client import gateway_health_monitor_loop
    cross_worker_tasks.append(
        asyncio.create_task(gateway_health_monitor_loop(), name="gateway-health")
    )
    # 页面埋点：每个 worker 各起一个 30 秒批量落库任务（不进只在领导 worker 跑的 BackgroundLoops）。
    # Pageview telemetry: a per-worker 30s batch flusher (not in the leader-only BackgroundLoops).
    pv_task = telemetry.start_pageview_flusher()
    yield
    await telemetry.stop_pageview_flusher(pv_task)
    # 关闭：停止后台任务（多 worker 时顺带释放领导锁），并等各循环的 finally 跑完——
    # 这里一返回 uvicorn 就重新 raise SIGTERM 结束进程，没跑完的收尾（比如网关事件泵
    # 交还消费权）会直接丢掉（见 BackgroundLoops.aclose）。
    # Shutdown: stop the loops and wait for their finally blocks; uvicorn kills
    # the process as soon as this returns (see BackgroundLoops.aclose).
    await loops.aclose()
    # 手上这根评估与已提交信号的推送做完再走 / finish the evaluation in hand and committed pushes
    await eval_queue.aclose()
    for t in cross_worker_tasks:
        t.cancel()
    
    # 关闭 gateway 客户端连接池
    await close_client()
    # 丢掉排队中的健康记录写入，Redis 卡住时不拖慢退出 / drop queued health writes
    loop_health.shutdown()


# 接口文档（/docs、/redoc、/openapi.json）只在非生产环境开放：生产上它们等于把全部
# 端点、参数与管理接口的形状公开给任何人，对用户没有用处，只给探测省事。
# API docs (/docs, /redoc, /openapi.json) are served outside production only: in
# production they publish every endpoint's shape — admin ones included — to anyone,
# helping nobody but a prober.
_API_DOCS_ENABLED = settings.ENV.lower() != "production"
app = FastAPI(
    title=settings.APP_NAME,
    lifespan=lifespan,
    docs_url="/docs" if _API_DOCS_ENABLED else None,
    redoc_url="/redoc" if _API_DOCS_ENABLED else None,
    openapi_url="/openapi.json" if _API_DOCS_ENABLED else None,
)

# 限流：注册 limiter、超限处理器与中间件 / rate limiting: limiter, handler, middleware
app.state.limiter = limiter
# 策略端点用按用户维度的第二个限流器；slowapi 的中间件读 app.state.limiter，
# 因此用户维度的这个通过端点装饰器直接生效，只需把超限异常处理器共用。
# The strategy endpoints use a second, user-keyed limiter. slowapi's middleware
# reads app.state.limiter, so the user-keyed one takes effect through its
# endpoint decorators; only the rate-limit exception handler is shared.
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)


@app.exception_handler(SQLAlchemyPoolTimeoutError)
async def _db_pool_timeout_handler(request: Request, exc: SQLAlchemyPoolTimeoutError) -> JSONResponse:
    """连接池取不到连接（pool_timeout 到期）：回 503 + Retry-After，而不是一片 500。
    过载时让客户端「稍后再试」比抛 500 更准确，前端也能据此退避而不是当成业务错误。
    The pool ran out of connections within pool_timeout: answer 503 + Retry-After
    instead of a blanket 500, so clients back off rather than treating it as a bug."""
    logger.warning("DB 连接池等待超时 / DB pool timeout on %s %s: %s", request.method, request.url.path, exc)
    # 系统状态页「容量」灯：用户又看到了一次「繁忙请重试」/ the capacity light counts every "busy, retry"
    capacity.note_overload("db_pool")
    return JSONResponse(
        status_code=503,
        content={"detail": "服务繁忙，请稍后重试 / Service busy, please retry shortly"},
        headers={"Retry-After": "2"},
    )


def _json_safe(obj):
    """把非有限浮点换成它的字符串形式（"nan" / "inf" / "-inf"），其余原样（递归）。
    Replace non-finite floats with their string form, recursively; everything else as is."""
    if isinstance(obj, float) and not math.isfinite(obj):
        return str(obj)
    if isinstance(obj, dict):
        return {k: _json_safe(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_json_safe(v) for v in obj]
    return obj


# 422 最多回显几条错误、每条原值最多多大（审计 2026-12-25）：几千个坏元素会让回显比请求体大上百倍。
# Cap the 422 echo (audit 2026-12-25): thousands of bad items used to amplify the body a hundredfold.
_VALIDATION_ERRORS_MAX = 20
_VALIDATION_INPUT_MAX = 500


def _short_input(v):
    if isinstance(v, (str, bytes)):
        return v if len(v) <= _VALIDATION_INPUT_MAX else v[:_VALIDATION_INPUT_MAX]
    if isinstance(v, (dict, list, tuple)):
        # 只看大小不遍历整棵树：repr 一个几 MB 的结构本身就很贵。
        # Bounded walk: repr of a multi-MB structure is itself expensive.
        budget = _VALIDATION_INPUT_MAX
        stack = [v]
        while stack:
            cur = stack.pop()
            budget -= len(cur) if isinstance(cur, (str, bytes)) else 1
            if isinstance(cur, dict):
                if len(cur) > budget:
                    return "…"
                stack.extend(cur.values())
            elif isinstance(cur, (list, tuple)):
                if len(cur) > budget:
                    return "…"
                stack.extend(cur)
            if budget <= 0:
                return "…"
    return v


@app.exception_handler(RequestValidationError)
async def _request_validation_handler(request: Request, exc: RequestValidationError) -> JSONResponse:
    """与 FastAPI 自带的 422 同一个形状（detail 列表，每项 loc / msg / type / input …），
    只是把回显里的非有限值变成字符串。

    自带处理器会把出错的原值（input，有时还有 ctx）原样回显。请求体里写裸 NaN / Infinity 是
    Python 的 json 能解析的，模型用 allow_inf_nan=False 拒掉它之后，回显里还是那个 NaN——
    JSONResponse 用 allow_nan=False 渲染，当场抛错，本该是 422 的请求变成 500（还会刷一条
    错误日志）。这里只动非有限浮点（改成 "nan" / "inf" / "-inf"），别的字段、键名、顺序一律
    不变，现有客户端与测试读到的 422 一模一样。
    Same shape as FastAPI's own 422 (a detail list of loc / msg / type / input ...), with
    non-finite echoes turned into strings. The stock handler echoes the offending input
    (and sometimes ctx) verbatim; Python's json parses bare NaN / Infinity, so after a model
    rejects it with allow_inf_nan=False the echo still holds that NaN, JSONResponse
    (allow_nan=False) raises, and a 422 becomes a 500. Only non-finite floats change;
    every other field, key and order is identical, so existing clients and tests see the
    same 422 as before."""
    errors = [
        {**e, "input": _short_input(e["input"])} if isinstance(e, dict) and "input" in e else e
        for e in exc.errors()[:_VALIDATION_ERRORS_MAX]
    ]
    return JSONResponse(status_code=422, content={"detail": _json_safe(jsonable_encoder(errors))})


# 响应压缩：≥1 KB 的 JSON 才压（信号列表、榜单、订单页这些几十 KB 的负载压完只剩
# 零头；更小的压了反而多花 CPU）。线上 nginx 没有对 API 开 gzip，这是应用层的兜底。
# compresslevel 取 5：JSON 在 5 以上压缩率几乎不再提高，CPU 却成倍上涨（Starlette
# 默认 9）。
# 对其它通道无影响：Starlette 的 GZipMiddleware 只处理 scope["type"] == "http"，
# WebSocket 原样放过；text/event-stream 默认不压（本项目也没有 SSE /
# StreamingResponse 端点）；已带 Content-Encoding 的响应原样透传。
# 位置：最里层。曾经这里还有个 SlowAPIMiddleware（BaseHTTPMiddleware，把响应改成分块
# 流式转发），GZip 必须排在它前面才不会把每个响应都当「流式」处理；那个中间件已删除
# （限流全靠端点装饰器 @limiter.limit 完成，限流器没有 default_limits，中间件什么都不做），
# 但 GZip 仍保持最内层：直接面对路由返回的完整响应体。CORS 在更外层：预检由它直接
# 应答（远小于 1 KB，不压），普通响应先压缩、再补跨域头，Vary 头两边各自追加、互不覆盖。
# Response compression for JSON of 1 KB and up (production nginx doesn't gzip
# the API; this is the application-level fallback). compresslevel 5: past that
# JSON barely shrinks while CPU climbs (Starlette defaults to 9). WebSockets are
# untouched (only "http" scopes are handled), text/event-stream is excluded by
# default (and there are no SSE/streaming endpoints), and responses already
# carrying Content-Encoding pass through. Innermost, so GZip sees the route's whole
# body. (A SlowAPIMiddleware used to sit outside it — a BaseHTTPMiddleware that
# re-streams every response, which is why GZip had to be inside it. It was removed:
# limits are enforced entirely by the @limiter.limit endpoint decorators and the
# limiters have no default_limits, so the middleware did nothing but add a task group
# and a memory stream per request.) CORS sits further out: it answers preflights
# itself (tiny, never compressed) and adds its headers after compression; each
# appends its own Vary.
# 入口排队（core/admission.py）：最先添加 = 最内层，排在 GZip / CORS 里面——它回的
# 503 照样带上跨域头，前端读得到状态码，而不是一个看不懂的网络错误。
# Front-door admission (core/admission.py): added first = innermost, inside GZip and
# CORS, so its 503s still carry the CORS headers and the frontend sees a real status.
app.add_middleware(AdmissionMiddleware)
app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=5)
# 请求体上限（core/admission.BodyLimitMiddleware，审计 2026-10-26）：按路径给预算，超了 413，
# 在任何解析与鉴权之前。放在入口排队外面：声明大小超限的请求连排队名额都不占；放在 CORS
# 里面：413 照样带跨域头，前端读得到状态码。
# Request-body budget (audit 2026-10-26): 413 per path before any parsing or auth. Outside
# admission, so an oversize request never takes a lane slot; inside CORS, so the 413
# still carries the CORS headers.
app.add_middleware(BodyLimitMiddleware)


def cors_origin_regex(*patterns: str | None) -> str | None:
    """把几条放行正则合成一条（任一匹配即放行）；全空则 None。
    Merge several allow regexes into one (any match passes); None when all are empty."""
    parts = [f"(?:{p})" for p in patterns if p]
    return "|".join(parts) or None


app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.CORS_ORIGINS,
    # .env 里的额外正则 + 本项目 Vercel 预览，两者任一匹配即放行（见 config）。
    # The .env extra regex plus this project's Vercel previews; either match is allowed (see config).
    allow_origin_regex=cors_origin_regex(settings.CORS_ORIGIN_REGEX, settings.CORS_PREVIEW_ORIGIN_REGEX),
    # 全站鉴权只有 Bearer 头，一个 cookie 都不用（连 WebSocket 也是先 HTTP 升级再
    # 在首帧传 token），所以 allow_credentials 对我们没有任何收益，只是白留一条
    # 「浏览器愿意带上凭证跨域」的通道。白名单里还有 https://localhost（安卓 App 的
    # WebView origin）——本机任何一个 HTTPS 开发服务都能冒充它，一旦将来引入 cookie
    # 会话，那就是一个带凭证的跨域入口。关掉是在它还没有代价的时候关掉。
    # The whole app authenticates with a Bearer header and no cookies at all (even
    # the WebSocket upgrades over HTTP and sends its token in the first frame), so
    # allow_credentials buys us nothing and only leaves open a "browsers may attach
    # credentials cross-origin" channel. The allowlist also contains
    # https://localhost (the Android WebView's origin), which any local HTTPS dev
    # server can impersonate — the day a cookie session appears, that becomes a
    # credentialed cross-origin entry point. Turned off now, while it costs nothing.
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    # 暴露滑动续期头，跨域下前端 JS 才能读取 / expose the sliding-renewal
    # header so cross-origin frontend JS can read it
    expose_headers=["X-Refreshed-Token"],
    # 预检结果让浏览器缓存一天：前端每个带 Authorization 头的跨域请求都会先发一次
    # OPTIONS，不缓存（默认 600 秒）就是隔十分钟每个接口多一个往返。浏览器自己还会
    # 封顶（Chromium 2 小时、Firefox 24 小时），这里给上限值即可。
    # Let browsers cache preflights for a day: every cross-origin request with an
    # Authorization header is preceded by an OPTIONS, which by default (600s) is
    # re-sent every ten minutes per endpoint. Browsers cap it themselves
    # (Chromium 2h, Firefox 24h), so the maximum is fine here.
    max_age=86400,
)

# 反代真实 IP 还原：挂在同机 Nginx 后面时，把 X-Forwarded-For 里的真实客户端
# IP 还原到 request.client.host，让 slowapi 的按 IP 限流与按邮箱登录锁定按真
# 实客户端计数，而不是全部落在 Nginx 的本机 IP 上（否则等于没有限流）。只信
# 任 TRUSTED_PROXY_IPS 里的对端，直连或伪造 XFF 无法借此绕过。必须最后添加
# ——Starlette 里后添加的中间件在最外层、最先执行，才能在端点装饰器限流读取
# request.client 之前把它改写好。留空则不启用（如本地开发直连）。
# Restore the real client IP behind the same-host Nginx: rewrite
# request.client.host from X-Forwarded-For so slowapi's per-IP rate limits and
# per-email login lockout count per real client instead of collapsing onto
# Nginx's loopback IP. Only peers in TRUSTED_PROXY_IPS are trusted, so a direct
# connection or a forged XFF can't abuse it. Added last on purpose — in
# Starlette the most-recently-added middleware is outermost and runs first, so
# it rewrites `client` before the endpoint decorators' limiter reads it. Empty disables it (e.g.
# local dev with a direct connection).
if settings.TRUSTED_PROXY_IPS.strip():
    app.add_middleware(ProxyHeadersMiddleware, trusted_hosts=settings.TRUSTED_PROXY_IPS)

# REST 路由 / REST routers
app.include_router(auth.router, prefix=settings.API_PREFIX)
app.include_router(signals.router, prefix=settings.API_PREFIX)
app.include_router(trends.router, prefix=settings.API_PREFIX)
app.include_router(bootstrap.router, prefix=settings.API_PREFIX)
app.include_router(orders.router, prefix=settings.API_PREFIX)
app.include_router(ea.router, prefix=settings.API_PREFIX)
app.include_router(bridge.router, prefix=settings.API_PREFIX)
app.include_router(gateway.router, prefix=settings.API_PREFIX)
app.include_router(chart.router, prefix=settings.API_PREFIX)
# 图表画线（rev 55）：每个用户每个品种一行，取代 prefs 的 chartDraw 命名空间
# Chart drawings (rev 55): one row per user and symbol, replacing the prefs chartDraw namespace
app.include_router(chart_drawings.router, prefix=settings.API_PREFIX)
app.include_router(chart_alerts.router, prefix=settings.API_PREFIX)
# 图表阶段 6：按范围 / 批量取 K 线、交易时段、品种规格、日内涨跌基准；图表布局（rev 57）
# Chart phase 6: range / batch candles, sessions, spec, day refs; chart layouts (rev 57)
app.include_router(chart_market.router, prefix=settings.API_PREFIX)
app.include_router(chart_layouts.router, prefix=settings.API_PREFIX)
# PRO 专属图表指标，公式只在后端 / PRO-only chart indicators; the formulas live only here
app.include_router(chart_pro.router, prefix=settings.API_PREFIX)
app.include_router(webhook.router, prefix=settings.API_PREFIX)
app.include_router(account.router, prefix=settings.API_PREFIX)
app.include_router(notifications.router, prefix=settings.API_PREFIX)
# 管理 router：每个端点各自 Depends(require_admin)，挂载处再兜一层，与其它管理 router 同一规矩——
# 将来新加的端点忘了写依赖，也不会因此对普通用户开放。同一依赖单次请求只求值一次。
# Admin router: every endpoint declares Depends(require_admin); the mount adds the
# backstop like the other admin routers, so a future endpoint that forgets its
# dependency isn't open to ordinary users. FastAPI evaluates it once per request.
app.include_router(admin.router, prefix=settings.API_PREFIX, dependencies=[Depends(require_admin)])
# 操作日志（只读）：router 自带 require_admin，挂载处再挂一层，与其它管理 router 同一规矩。
# Activity log (read-only): guarded on the router and again at the mount.
app.include_router(admin_activity.router, prefix=settings.API_PREFIX, dependencies=[Depends(require_admin)])
app.include_router(admin_geo.router, prefix=settings.API_PREFIX, dependencies=[Depends(require_admin)])
# 财经日历（2026-11-20，第一期只给管理员）/ economic calendar, admin-only for now
app.include_router(admin_econ.router, prefix=settings.API_PREFIX, dependencies=[Depends(require_admin)])
# 用户端只读日历（2026-11-21 对登录用户开放；设置、同步、生成预案仍只在管理接口）
# Read-only calendar for signed-in users; settings, sync and generation stay on the admin router
app.include_router(econ.router, prefix=settings.API_PREFIX)
app.include_router(econ.feed_router, prefix=settings.API_PREFIX)   # EA 推 MT5 日历 / EA-pushed MT5 calendar
app.include_router(automation.router, prefix=settings.API_PREFIX)
app.include_router(sentiment.router, prefix=settings.API_PREFIX)
app.include_router(site.router, prefix=settings.API_PREFIX)
app.include_router(payments.router, prefix=settings.API_PREFIX)
app.include_router(strategies.router, prefix=settings.API_PREFIX)
app.include_router(telemetry.router, prefix=settings.API_PREFIX)
app.include_router(tickets.router, prefix=settings.API_PREFIX)
app.include_router(share.router, prefix=settings.API_PREFIX)
# rev 41：/admin/tickets 改为客服与管理员共用（require_staff 长在 router 的每个端点上），
# 挂载级兜底换成 require_staff——再挂 require_admin 客服就进不来了（设计 2026-10-17 §3）。
# rev 41: /admin/tickets is shared by support and admins; the mount-level backstop
# becomes require_staff, since require_admin would lock support out (design §3).
app.include_router(tickets.admin_router, prefix=settings.API_PREFIX, dependencies=[Depends(require_staff)])
# 客服台：/support（require_staff）与 /admin/support（router 自带 require_admin）。
# Support desk: /support (require_staff) and /admin/support (require_admin on the router).
app.include_router(support.router, prefix=settings.API_PREFIX, dependencies=[Depends(require_staff)])
app.include_router(support.admin_router, prefix=settings.API_PREFIX, dependencies=[Depends(require_admin)])
# CS AI 只读诊断（/cs-diag，2026-12-07）：只认 X-CS-Diag-Key，见 routers/cs_diag.py。
# CS AI read-only diagnostics: key-only auth (X-CS-Diag-Key), see routers/cs_diag.py.
app.include_router(cs_diag.router, prefix=settings.API_PREFIX, dependencies=[Depends(require_cs_diag)])
# 监控专用只读接口（/monitor/system，2026-12-28）：只认 X-Monitor-Key，见 routers/monitor.py。
# Monitoring-only read endpoint: key-only auth (X-Monitor-Key), see routers/monitor.py.
app.include_router(monitor.router, prefix=settings.API_PREFIX)
app.include_router(invite.router, prefix=settings.API_PREFIX)
app.include_router(invite.admin_router, prefix=settings.API_PREFIX, dependencies=[Depends(require_admin)])
app.include_router(invite.admin_agents_router, prefix=settings.API_PREFIX, dependencies=[Depends(require_admin)])
# 代理端点要求**登录**（不是管理员）：「是不是代理」由 agent_nodes 里有没有
# 这个人的节点决定，每个端点再按范围 / 链接归属校验，见 invite.agent_router 的说明。
# 挂载级依赖与 admin_router 同一个理由：端点上各自写一次 Depends(get_current_user)
# 是给读代码的人看的，这一行才是兜底——将来有人加一个忘了写依赖的 /agent/* 端点，
# 不会因为这一处疏漏就变成任何人（含未登录）都能拉代理看板与客户名单。
# FastAPI 对同一依赖在单次请求内只求值一次，重复声明不会多打一次库。
# The agent endpoints require a *logged-in user*, not an admin: agent-ness is a
# node in agent_nodes, and each endpoint re-checks scope / link ownership (see
# invite.agent_router). The mount-level dependency exists for the same reason as
# on the admin routers — the per-endpoint Depends is what a reader sees, this
# line is the backstop, so a future /agent/* endpoint that forgets its dependency
# cannot ship as an open door onto agents' dashboards and customer lists.
# FastAPI evaluates an identical dependency once per request, so it costs nothing.
app.include_router(
    invite.agent_router,
    prefix=settings.API_PREFIX,
    dependencies=[Depends(get_current_user)],
)
app.include_router(gamification.router, prefix=settings.API_PREFIX)
app.include_router(gamification.admin_router, prefix=settings.API_PREFIX, dependencies=[Depends(require_admin)])
app.include_router(competitions.router, prefix=settings.API_PREFIX)
app.include_router(competitions.admin_router, prefix=settings.API_PREFIX, dependencies=[Depends(require_admin)])
# 公开比赛页：未登录可读（设计 §3.1），故意不带任何用户依赖；可见性由 router 自己判。
# Public competition pages: readable without login (design §3.1), deliberately no
# user dependency; the router enforces visibility itself.
app.include_router(public_competitions.router, prefix=settings.API_PREFIX)
app.include_router(public_preview.router, prefix=settings.API_PREFIX)
app.include_router(announcements.public_router, prefix=settings.API_PREFIX)
app.include_router(announcements.router, prefix=settings.API_PREFIX)
app.include_router(announcements.admin_router, prefix=settings.API_PREFIX, dependencies=[Depends(require_admin)])
app.include_router(emails.router, prefix=settings.API_PREFIX)
app.include_router(emails.admin_router, prefix=settings.API_PREFIX, dependencies=[Depends(require_admin)])
app.include_router(email_automations.admin_router, prefix=settings.API_PREFIX, dependencies=[Depends(require_admin)])
app.include_router(lucky_wheel.router, prefix=settings.API_PREFIX)
app.include_router(lucky_wheel.admin_router, prefix=settings.API_PREFIX, dependencies=[Depends(require_admin)])
app.include_router(persona.router, prefix=settings.API_PREFIX)
app.include_router(manual_strategies.router, prefix=settings.API_PREFIX)
app.include_router(fundamentals.router, prefix=settings.API_PREFIX)
app.include_router(fundamentals.admin_router, prefix=settings.API_PREFIX)
# WebSocket 路由 / WebSocket routers
app.include_router(ws.router)


@app.get("/")
def root():
    return {"app": settings.APP_NAME, "status": "ok"}
