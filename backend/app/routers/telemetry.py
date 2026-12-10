"""页面访问上报：把「某页面被看了一次、停留 N 秒」累加进小时桶，
并按天登记一次「这个用户今天来过这一页」用于算访问人数。

访问次数与停留时长进 PageViewStat（不含任何身份）；访问人数靠
PageVisitorDay 的「页面 × 天 × 用户」去重标记算 COUNT(DISTINCT)。
两张表的分工与隐私边界见各自的模型说明——简单说：能答"周二有几个人
看过图表页"，不能答"某人几点看了多久"。

两条硬约束，都是为了防止这个端点被用来把表写爆：
1. path 必须在白名单里。表体积之所以恒定，前提是 path 的取值集合有限；
   若照抄客户端传来的任意字符串，伪造几万个不同 path 就能让行数无上限增长。
2. 停留秒数封顶。用户开着页面去吃饭会上报几小时，这种值会把平均停留时长
   彻底拉歪，所以超过上限按上限计。

Page-view reporting: accumulates "this page was viewed once, for N seconds"
into an hourly bucket, and registers "this user visited this page today" once
per day for visitor counts.

View counts and dwell time go to PageViewStat (identity-free); visitor counts
come from COUNT(DISTINCT) over PageVisitorDay's (page, day, user) dedup
markers. See each model's docstring for the split and its privacy boundary —
in short: it can answer "how many people opened the chart page on Tuesday",
not "who was there at what time for how long".

Two hard limits, both to stop this endpoint from being used to bloat the table:
1. path must be in a whitelist. Constant table size depends on path having a
   bounded value set; echoing arbitrary client strings would let a few thousand
   forged paths grow the row count without limit.
2. Dwell seconds are capped. A user who leaves a tab open over lunch reports
   hours, which would skew the average dwell time badly, so anything above the
   cap counts as the cap.
"""
import asyncio
import json
import logging
import threading
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, Request, Response
from starlette.concurrency import run_in_threadpool
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.database import SessionLocal
from app.core.rate_limit import limiter
from app.models import PageVisitorDay, PageViewStat, User
from app.schemas import PageViewIn
from app.services.deps import get_current_user
from app.services.stats_time import local_day

router = APIRouter(prefix="/telemetry", tags=["telemetry"])
logger = logging.getLogger("prismx.csp")

# 一份 CSP 违规报告最多读这么多字节：浏览器发的报告只有几百字节，超长的一律
# 是有人往这个匿名端点灌东西。Cap on a CSP report body; real ones are a few hundred bytes.
CSP_REPORT_MAX_BYTES = 8192
CSP_REPORT_FIELDS = (
    "document-uri", "violated-directive", "effective-directive", "blocked-uri",
    "source-file", "line-number", "disposition",
)

# 前端错误上报：字段白名单 → 各自的截断长度。不在表里的键一律丢弃。
# stack 给 4000：够看清前十几帧；ua 给 300：够认出机型与 WebView 版本。
# Client-error report: field whitelist → per-field truncation. Unknown keys dropped.
CLIENT_ERROR_MAX_BYTES = 16384
CLIENT_ERROR_FIELDS = {
    "kind": 40, "name": 100, "message": 500, "stack": 4000, "path": 200,
    "ua": 300, "app": 8, "online": 8, "lang": 16, "chunk": 80, "retries": 8,
    "componentStack": 1500, "step": 40,
}
# kind 只认这四个：render = 渲染期抛错（代码问题）；chunk = 懒加载 chunk 重试耗尽
# 仍拉不到（网络 / 发版陈旧）；chunk-reload = 因此触发了一次整页重载；
# push = 推送链路某一环失败（frontend/src/utils/pushDiag.ts 抽样上报，step 是哪一环，
# 前端已抹掉 endpoint / 密钥 / token）。
# 把它们分开正是这个端点存在的意义——"渲染失败"到底是网络还是代码，靠 kind 答。
# render = a throw during render (code); chunk = lazy chunk still failing after
# retries (network / stale deploy); chunk-reload = a full reload was triggered;
# push = a push-pipeline step failed (sampled by pushDiag.ts; `step` names it,
# endpoint / keys / tokens are redacted client-side).
CLIENT_ERROR_KINDS = frozenset({"render", "chunk", "chunk-reload", "push"})
pv_logger = logging.getLogger("prismx.pageview")
client_error_logger = logging.getLogger("prismx.client_error")

# 允许上报的前端路由，与 App.tsx 的受保护路由一一对应。新增页面时要同步加，
# 否则该页的访问不会被统计（宁可漏统计，也不放开任意 path 写入）。
#
# 刻意排除 /admin：后台只有管理员自己会进，统计它等于统计自己看统计的次数，
# 反而会在排行里占一席、把真实用户页面挤下去。
#
# Reportable frontend routes, mirroring the protected routes in App.tsx. Add
# here when adding a page, otherwise its views go uncounted — under-counting is
# preferable to accepting arbitrary paths.
#
# /admin is deliberately excluded: only admins ever open it, so counting it just
# measures how often you check your own stats while taking a slot in the ranking
# away from real user-facing pages.
# 带参路由用**模板**登记（`/u/:publicId` 而不是 `/u/gebnck49j5`）。前端在上报前
# 就归一成模板（`pageTracking.normalizePath`），所以这里只需要把模板列进来。
# 逐个 id 各占一行既会让表随内容增长（正是白名单要防的），也答不上真正的问题
# ——想知道的是"公告详情页有多少人看"，不是"第 7 号公告有多少人看"。
# Parameterised routes are registered as templates (`/u/:publicId`, not
# `/u/gebnck49j5`); the client normalises before reporting. Per-id rows would
# grow the table with content — the very thing the whitelist prevents — and
# answer the wrong question anyway.
ALLOWED_PATHS = frozenset({
    "/dashboard",
    "/app",
    "/app/strategy/:id",
    "/charts",
    "/bind",
    "/bind/bridge",
    "/orders",
    "/strategies",
    "/achievements",
    "/leaderboard",
    "/competitions",
    "/u/:publicId",
    "/announcements",
    "/announcements/:id",
    "/calendar",
    "/fundamentals",
    "/support",
    "/upgrade",
    "/account",
    "/download",
    "/app-download",
    "/simulator",
    "/agent",
    "/lucky",
    "/lucky/prizes",
})

# 单次停留上限（秒）：30 分钟。超过基本可以断定是挂着页面没在看。
# Per-visit dwell cap (seconds): 30 minutes. Beyond that it's almost certainly
# an abandoned open tab rather than actual reading.
MAX_DWELL_SECONDS = 1800.0


@router.post("/csp-report", status_code=204)
@limiter.limit("60/minute")
async def csp_report(request: Request) -> Response:
    """接收浏览器的 CSP 违规报告（vercel.json 里 `report-uri` 指向这里），只写日志。

    **为什么有它**：前端的 Content-Security-Policy 一直是 Report-Only 且没配上报
    地址——浏览器算出违规后无处可送，等于策略根本没在观察。有了这个端点，先看
    一周 journald 里 `csp violation` 的日志：有误杀就改策略，没有就把响应头从
    Report-Only 换成正式的 Content-Security-Policy。

    匿名端点（浏览器不带我们的 token），所以：按 IP 限流、只读固定几个字段、
    正文超过 8KB 直接丢、任何格式错误都静默 204——这是观测，不是业务。
    Content-Type 是 application/csp-report（老规范）或 application/reports+json，
    所以自己读 body 而不是让 FastAPI 按 JSON 解析。

    Receives browser CSP violation reports (vercel.json's report-uri) and logs
    them. The frontend CSP has been Report-Only with no report endpoint, i.e. not
    observed at all; watch these logs for a week, fix false positives, then
    promote the header to enforcing. Anonymous, so: IP rate limit, fixed field
    whitelist, 8KB cap, and always 204.
    """
    body = await request.body()
    if not body or len(body) > CSP_REPORT_MAX_BYTES:
        return Response(status_code=204)
    try:
        data = json.loads(body)
    except ValueError:
        return Response(status_code=204)
    report = data.get("csp-report") if isinstance(data, dict) else None
    if not isinstance(report, dict):
        # Reporting API 新格式：[{"type":"csp-violation","body":{...}}]
        # Newer Reporting API shape: a list of {type, body}.
        if isinstance(data, list) and data and isinstance(data[0], dict):
            report = data[0].get("body")
        if not isinstance(report, dict):
            return Response(status_code=204)
    fields = {k: str(report.get(k))[:300] for k in CSP_REPORT_FIELDS if report.get(k) is not None}
    if not fields:
        fields = {k: str(v)[:300] for k, v in report.items() if k in ("documentURL", "effectiveDirective", "blockedURL", "disposition")}
    logger.warning("csp violation %s", json.dumps(fields, ensure_ascii=False))
    return Response(status_code=204)


@router.post("/client-error", status_code=204)
@limiter.limit("30/minute")
async def client_error(request: Request) -> Response:
    """接收前端的渲染错误 / chunk 加载失败上报，只写日志。

    **为什么有它**：ErrorBoundary 以前只 console.error，线上一条数据都没有。用户
    反馈"渲染失败要重新加载"、大陆用户尤其频繁、App 上更甚——这句话对应的至少
    是两种不同机制（拉不到 chunk 的网络问题 vs 真的渲染期抛错的代码问题），而在
    有数据之前谁也分不出来。**要不要为大陆用户加香港节点**这个决定，就等这里一
    周的日志：`journalctl -u prismx | grep 'client error'`，按 kind / app / path
    数一数。

    **只写日志、不建表**：与 csp-report 同一路线。观察期的问题用 journald 就够，
    建表意味着 schema_rev、保留期、清理任务一整套；等它证明值得再说。

    匿名端点（ErrorBoundary 可能在未登录的落地页上触发，且上报路径绝不能带上会
    触发登出的 token 逻辑），所以：按 IP 限流、kind 白名单、字段白名单 + 逐字段
    截断、正文超 16KB 直接丢、任何格式错误都静默 204。

    Receives frontend render / chunk-load failures and logs them. Before this the
    ErrorBoundary only wrote to the console, so "the page failed to render" from
    mainland users could not be split into network (chunk) vs code (render) —
    the split this endpoint exists to provide, and the input to the "do we need a
    Hong Kong node" decision. Log-only like csp-report; anonymous, IP rate
    limited, whitelisted kinds and fields, 16KB cap, always 204.
    """
    body = await request.body()
    if not body or len(body) > CLIENT_ERROR_MAX_BYTES:
        return Response(status_code=204)
    try:
        data = json.loads(body)
    except ValueError:
        return Response(status_code=204)
    if not isinstance(data, dict) or data.get("kind") not in CLIENT_ERROR_KINDS:
        return Response(status_code=204)
    fields = {
        k: str(data[k])[:limit]
        for k, limit in CLIENT_ERROR_FIELDS.items()
        if data.get(k) is not None
    }
    client_error_logger.warning("client error %s", json.dumps(fields, ensure_ascii=False))
    return Response(status_code=204)


@router.post("/pageview", status_code=204)
@limiter.limit("60/minute")
def report_pageview(
    request: Request,
    payload: PageViewIn,
    user: User = Depends(get_current_user),
):
    """/telemetry/pageview 的薄壳；实际逻辑见 record_pageview。

    拆开是为了可测：限流装饰器要求 request 是真的 Request 实例，而本仓库的测试是
    service 级的、没有 TestClient——invite.py 的 record_click / click 是同一个先例。

    A thin shell over record_pageview. Split for testability: the rate limiter
    demands a genuine Request and this repo's tests are service-level with no
    TestClient — the same precedent as invite.py's record_click / click.
    """
    record_pageview(None, user, payload)


def record_pageview(db: Session | None, user: User, payload: PageViewIn) -> None:
    """累加一次页面访问（只记进本进程内存，见下方「进程内聚合」，30 秒一批落库）。`db` 仅为兼容旧调用，不再使用。返回 204，前端不需要任何响应体。

    不在白名单的 path 静默忽略（照样返回 204）——这是埋点上报，不是业务操作，
    为一个统计问题给用户弹错误没有意义，也免得前端为此写错误处理分支。

    管理员的访问一概不计（见下方注释），同样静默返回。

    限流 60/分钟：正常前端一次页面切换才发一条，一分钟 60 条已经远在真实行为之
    上；没有它的话，任何一个登录用户都能靠脚本把某个页面的 views 刷成任意数字，
    而这些数字正是后台用来判断"该做哪个页面"的依据——被污染了也看不出来，因为
    它跟正常流量长得一模一样。人数不受影响（PageVisitorDay 按天去重），失真的
    只有次数与平均停留，所以限流是这里唯一能拦的地方。
    同一条路径最多三次 commit 也一并收成一次，见下面 _bump_view / _mark_visitor。

    Accumulates one page view. Returns 204; the client needs no response body.
    Unknown paths are silently ignored (still 204) — this is telemetry, not a
    business action; surfacing an error to the user over a stats issue serves
    no one and would force the client to handle a failure it can't act on.
    Admin visits are never counted (see the comment below), also silently.

    Rate limited at 60/min: a real client sends one per navigation, so this sits
    far above genuine behaviour, while without it any logged-in user can script
    a page's view count to any number — and the resulting numbers are what the
    back office reads to decide what to build next, indistinguishable from real
    traffic once written. Visitor counts are unaffected (deduped per day); views
    and average dwell are what distorts. The up-to-three commits on this path are
    also collapsed into one, see _bump_view / _mark_visitor below.
    """
    if payload.path not in ALLOWED_PATHS:
        return

    # 管理员的访问不计入统计。这里过滤的是"人"而不是"某个页面"：管理员为了
    # 检查功能会把每个页面都点一遍，那不是用户行为，会把每个页面的数字都抬高
    # 一点。在总人数只有个位数的阶段，一个人的噪声占比大到足以看错趋势。
    #
    # 放在这里（而不是查询侧）是因为这是唯一能判断"谁在访问"的地方——统计表
    # 里的 page_view_stats 刻意不存 user_id，聚合之后就再也分不出哪几次是
    # 管理员的了。宁可不写进去，也不能指望事后过滤。
    #
    # Admin visits are excluded. This filters a person, not a page: an admin
    # clicking through every page to check things isn't user behaviour, and it
    # inflates every page's numbers. While the user count is in single digits,
    # one person's noise is enough to misread a trend.
    #
    # It belongs here rather than in the query because this is the only place
    # that knows *who* is visiting — page_view_stats deliberately stores no
    # user_id, so once aggregated the admin's views can never be separated out.
    # Better to never write them than to hope for a later filter.
    if user.role == "admin":
        return

    seconds = min(max(payload.seconds, 0.0), MAX_DWELL_SECONDS)
    now_utc = datetime.now(timezone.utc)
    now = now_utc.replace(tzinfo=None)
    bucket = now.replace(minute=0, second=0, microsecond=0)
    # 人数标记按看板时区记日（北京时间），次数桶仍是 UTC 整点。两者口径不同是
    # 有意的：桶只是累加容器，查询时再按时区归天；标记只有"日"这一个粒度，
    # 写入时就得切对。/ Visitor markers use the dashboard day; hourly buckets
    # stay UTC and are re-bucketed at query time.
    visitor_day = local_day(now_utc)

    # 只在内存里累加，不碰数据库：这是全站调用最频繁的写端点，以前每次导航要 4~5 次
    # 往返 + 一个写事务。现在请求路径 0 次 DB 访问，flush_pageviews 每 30 秒批量落库。
    # 代价：后台看板的次数/人数最多晚 30 秒；进程被杀最多丢这 30 秒（正常关闭会 flush）。
    # Memory-only accumulation: this is the busiest write endpoint on the site (4-5
    # round trips and a write transaction per navigation). The request path now does
    # zero DB work and flush_pageviews writes a batch every 30s. Cost: dashboard
    # numbers lag up to 30s, and a killed process loses at most that window (a clean
    # shutdown flushes).
    with _pv_lock:
        cell = _pv_buckets.setdefault((payload.path, bucket), [0, 0.0])
        cell[0] += 1
        cell[1] += seconds
        if len(_pv_visitors) < _PV_MAX_VISITORS:
            _pv_visitors.add((payload.path, visitor_day, user.id))


# ---- 进程内聚合与批量落库 / in-process aggregation and batched flush -------------------
# 每个 worker 各有一份聚合（所以 flush 任务必须每个 worker 各起一个，见 start_pageview_flusher；
# 不能放进只在主 worker 跑的 BackgroundLoops）。次数桶按 (页面, UTC 整点)，人数标记按
# (页面, 看板日, 用户)。
# One aggregate per worker (hence one flush task per worker — see start_pageview_flusher;
# it must not live in the leader-only BackgroundLoops).
PAGEVIEW_FLUSH_INTERVAL_SECONDS = 30
_PV_MAX_VISITORS = 100_000        # DB 长时间不可用时的内存上限 / memory cap while the DB is down
_pv_lock = threading.Lock()
_pv_buckets: dict[tuple, list] = {}     # (path, bucket) -> [views, seconds]
_pv_visitors: set[tuple] = set()        # (path, day, user_id)


def flush_pageviews(db: Session | None = None) -> int:
    """把内存里攒的访问一次写进库并 commit，返回写入的次数桶数。失败则回滚并把数据放回
    内存（下一轮再试）。`db` 可注入（测试）；缺省自开会话。同步函数，调用方放线程池。
    Write the accumulated views in one commit; returns the bucket count. On failure it
    rolls back and puts the data back for the next round. `db` is injectable for
    tests; otherwise a session is opened. Synchronous — run it in a thread."""
    with _pv_lock:
        buckets, visitors = dict(_pv_buckets), set(_pv_visitors)
        _pv_buckets.clear()
        _pv_visitors.clear()
    if not buckets and not visitors:
        return 0
    own = db is None
    session = SessionLocal() if own else db
    try:
        for (path, bucket), (views, seconds) in buckets.items():
            _bump_view(session, path, bucket, seconds, views=views)
        _mark_visitors(session, visitors)
        session.commit()
        return len(buckets)
    except Exception:
        session.rollback()
        pv_logger.exception("pageview flush failed; keeping %d bucket(s) for the next round", len(buckets))
        with _pv_lock:
            for key, (views, seconds) in buckets.items():
                cell = _pv_buckets.setdefault(key, [0, 0.0])
                cell[0] += views
                cell[1] += seconds
            room = _PV_MAX_VISITORS - len(_pv_visitors)
            if room > 0:
                _pv_visitors.update(list(visitors)[:room])
        return 0
    finally:
        if own:
            session.close()


def reset_pageviews_for_tests() -> None:
    with _pv_lock:
        _pv_buckets.clear()
        _pv_visitors.clear()


async def pageview_flush_loop(interval: float = PAGEVIEW_FLUSH_INTERVAL_SECONDS) -> None:
    """每 interval 秒把本 worker 的访问聚合落一次库。
    Flush this worker's aggregate every `interval` seconds."""
    while True:
        await asyncio.sleep(interval)
        try:
            await run_in_threadpool(flush_pageviews)
        except Exception:  # noqa: BLE001 —— flush_pageviews 自己已兜底，这里只防循环被打死
            pv_logger.exception("pageview_flush_loop error")


def start_pageview_flusher() -> "asyncio.Task":
    """在 lifespan 里**每个 worker 各调一次**（不是只在主 worker）；返回任务句柄给 stop 用。
    Call once in *every* worker's lifespan; hands back the task for the stop call."""
    return asyncio.create_task(pageview_flush_loop(), name="pageview_flush_loop")


async def stop_pageview_flusher(task: "asyncio.Task | None") -> None:
    """关闭时：停掉循环并最后 flush 一次，正常重启不丢埋点。
    On shutdown: stop the loop and flush one last time so a clean restart loses nothing."""
    if task is not None:
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):  # noqa: BLE001
            pass
    try:
        await run_in_threadpool(flush_pageviews)
    except Exception:  # noqa: BLE001
        pv_logger.exception("final pageview flush failed")


def _bump_view(db: Session, path: str, bucket, seconds: float, views: int = 1) -> None:
    """把 views 次访问累加进 (页面, 小时) 桶；桶不存在就建。**不 commit**。

    先尝试更新已有桶，没有再插。并发下两个请求可能都发现"没有"然后同时插，
    唯一约束会让后到的那个报 IntegrityError——那一小段回滚到 SAVEPOINT 后重查
    并改成更新即可，行为等价。

    Accumulate one view into the (page, hour) bucket, creating it if absent; does
    not commit. Concurrent inserts collide on the unique constraint; the loser
    rolls back to the savepoint, re-reads and updates instead — equivalent.
    """
    row = (
        db.query(PageViewStat)
        .filter(PageViewStat.path == path, PageViewStat.time_bucket == bucket)
        .one_or_none()
    )
    if row is None:
        try:
            with db.begin_nested():
                db.add(PageViewStat(
                    path=path,
                    time_bucket=bucket,
                    views=views,
                    total_seconds=seconds,
                ))
            return
        except IntegrityError:
            row = (
                db.query(PageViewStat)
                .filter(PageViewStat.path == path, PageViewStat.time_bucket == bucket)
                .one()
            )

    row.views = (row.views or 0) + views
    row.total_seconds = (row.total_seconds or 0.0) + seconds


def _mark_visitor(db: Session, path: str, day, user_id: str) -> None:
    """登记「该用户当天来过该页」，重复登记是无操作。**不 commit**。

    用 INSERT 撞唯一约束来判重，而不是先 SELECT 再 INSERT：后者在并发下
    两个请求可能都查到"没有"然后都插，多出来的那行会让人数被重复计算。
    这里让数据库的唯一约束做唯一裁判，撞了就回滚那一小段（SAVEPOINT）并忽略——
    回滚范围只有这次 INSERT，同一事务里刚累加好的访问次数不受影响。

    Registers "this user visited this page today"; repeats are no-ops, and does
    not commit.

    Dedup is done by letting an INSERT hit the unique constraint rather than
    SELECT-then-INSERT: under concurrency the latter lets two requests both see
    "absent" and both insert, and the extra row would double-count a visitor.
    The DB constraint is the single arbiter; a conflict rolls back the savepoint
    only, leaving the view count accumulated in the same transaction intact.
    """
    try:
        with db.begin_nested():
            db.add(PageVisitorDay(path=path, day=day, user_id=user_id))
    except IntegrityError:
        pass


def _mark_visitors(db: Session, visitors: set) -> None:
    """批量登记人数标记：先一条查询找出已存在的，只插缺的；批量插撞了唯一约束（别的 worker
    抢先）就退回逐条 SAVEPOINT 的 _mark_visitor。**不 commit**。
    Batch-register visitor markers: one query finds the existing ones, only the missing
    are inserted; a unique-constraint clash with another worker falls back to the
    per-row SAVEPOINT path. Does not commit."""
    if not visitors:
        return
    paths = {v[0] for v in visitors}
    days = {v[1] for v in visitors}
    users = {v[2] for v in visitors}
    existing = {
        (r[0], r[1], r[2])
        for r in db.query(PageVisitorDay.path, PageVisitorDay.day, PageVisitorDay.user_id)
        .filter(PageVisitorDay.path.in_(paths), PageVisitorDay.day.in_(days), PageVisitorDay.user_id.in_(users))
    }
    missing = [v for v in visitors if v not in existing]
    if not missing:
        return
    try:
        with db.begin_nested():
            db.add_all([PageVisitorDay(path=p, day=d, user_id=u) for p, d, u in missing])
    except IntegrityError:
        for p, d, u in missing:
            _mark_visitor(db, p, d, u)
