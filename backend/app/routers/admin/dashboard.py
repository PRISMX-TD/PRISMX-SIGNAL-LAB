"""看板、系统状态、修复按钮、访问统计 / dashboard, system status, fix buttons, page stats"""
import json
from datetime import date, timedelta

from fastapi import Depends, HTTPException, Path, Query, Request
from sqlalchemy import func
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.core.database import SessionLocal, get_db
from app.models import Competition, PageViewStat, PageVisitorDay, User
from app.schemas import (
    AdminBrokerSettings, AdminOverviewOut, AdminPageStatsOut, AdminPotentialCustomersOut,
    AdminTraderLevelUsersOut, AdminTraderLevelsOut, PageDayPointOut, PageStatOut,
)
from app.services import (
    gateway_client, net_quality, order_results as order_results_service, shared_state,
    system_status as system_status_service,
)
from app.services.admin_overview import (
    build_overview, potential_customers as build_potential_customers,
)
from app.services.admin_trader_levels import (
    DEFAULT_USER_LIMIT, LEVEL_COUNT, level_rows, level_users,
)
from app.services.audit import log_change
from app.services.background import request_restart as request_loop_restart
from app.services.deps import require_admin
from app.services.gamification.competitions import refresh_comp_board
from app.services.settings_store import get_broker_settings, invalidate_settings_cache, set_setting
from app.services.stats_time import day_start_utc, local_day, today as stats_today
from .common import _resolve_range_or_422, router
from .users import _log_change


# ---------- 平台设置：合作券商锁 / platform settings: partner-broker lock ----------

def _broker_settings_out(data: dict) -> AdminBrokerSettings:
    return AdminBrokerSettings(
        brokerLockEnabled=bool(data.get("broker_lock_enabled")),
        brokerPatterns=list(data.get("broker_patterns") or []),
        brokerDisplayName=data.get("broker_display_name") or "",
        brokerReferralUrl=data.get("broker_referral_url") or "",
    )


@router.get("/settings", response_model=AdminBrokerSettings)
def get_settings(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """读取合作券商锁设置 / read the partner-broker lock settings."""
    return _broker_settings_out(get_broker_settings(db))


@router.put("/settings", response_model=AdminBrokerSettings)
def put_settings(
    body: AdminBrokerSettings,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """保存合作券商锁设置：整份覆盖，每个实际变化的键各写一条审计日志。

    审计日志的 target_user_id 记为管理员自己（该表的目标列非空且指向用户，
    平台设置没有目标用户，用操作者自身占位；field 前缀 "setting:" 区分）。

    Save the partner-broker lock settings: full overwrite, one audit row per
    key that actually changed. The audit row's target_user_id is set to the
    admin themself (the column is non-null and points at a user; platform
    settings have no target user, so the actor stands in; the "setting:"
    field prefix disambiguates).
    """
    patterns = [p.strip() for p in body.brokerPatterns if p.strip()]
    referral = body.brokerReferralUrl.strip()
    # 这个网址会变成用户点的按钮，只收 https / it becomes a button users click, so https only
    if referral and not referral.lower().startswith("https://"):
        raise HTTPException(status_code=400, detail="开户网址必须以 https:// 开头 / The URL must start with https://")
    if body.brokerLockEnabled and not patterns:
        raise HTTPException(
            status_code=400,
            detail="启用券商限制时至少需要一个匹配关键字 / At least one keyword is required while the broker lock is enabled",
        )

    current = get_broker_settings(db)
    updates = {
        "broker_lock_enabled": body.brokerLockEnabled,
        "broker_patterns": patterns,
        "broker_display_name": body.brokerDisplayName.strip(),
        "broker_referral_url": referral,
    }
    for key, new_value in updates.items():
        old_value = current.get(key)
        if old_value != new_value:
            _log_change(
                db,
                admin.id,
                admin.id,
                f"setting:{key}",
                json.dumps(old_value, ensure_ascii=False),
                json.dumps(new_value, ensure_ascii=False),
            )
            set_setting(db, key, new_value)
    db.commit()
    invalidate_settings_cache()
    return _broker_settings_out(get_broker_settings(db))


@router.get("/overview", response_model=AdminOverviewOut)
def overview(
    range_: str | None = Query(None, alias="range"),
    from_: date | None = Query(None, alias="from"),
    to: date | None = Query(None),
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """管理页看板：头部指标、活跃趋势、漏斗、留存、等级、策略与交易使用，一次返回。

    口径全部在 services/admin_overview.py；这里只解析范围。预设 `range=` 与自定义
    `from=&to=` 同时给时自定义优先；都不给默认本月。
    Admin dashboard in one call; all semantics live in services/admin_overview.
    """
    spec = _resolve_range_or_422(range_, from_, to)
    return build_overview(db, spec, stats_today())


@router.get("/net-quality", response_model=dict)
def net_quality_stats(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """用户连接质量：当前在线连接的延迟分布、最近 24 小时趋势、延迟最差的连接。
    实时数据，不受看板时间范围影响；口径在 services/net_quality.py。
    Live connection quality; not bound to the dashboard range. See services/net_quality."""
    data = net_quality.snapshot()
    ids = {w["userId"] for w in data["worst"] if w["userId"] is not None}
    emails = dict(db.query(User.id, User.email).filter(User.id.in_(ids)).all()) if ids else {}
    for w in data["worst"]:
        w["email"] = emails.get(w["userId"])
    return data


@router.get("/system-status", response_model=dict)
async def system_status(
    request: Request,
    _admin: User = Depends(require_admin),
):
    """「系统状态」页：后端、数据库、Redis、gateway、行情、信号、后台任务、在线情况各一盏灯。
    每一项都有超时、不抛异常——部件坏了这一页也要能打开。口径在 services/system_status.py。
    System-status page: one light per component; every probe bounded and non-raising."""
    return await system_status_service.collect(request.app)


@router.get("/order-results", response_model=dict)
def order_results(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """最近 7 天各品种的指令成败与主要失败原因。口径在 services/order_results.py。
    Command outcomes per symbol over the last 7 days; see services/order_results."""
    return order_results_service.collect(db)


# ---- 系统状态页上的修复按钮 / fix buttons on the status page ----
# 三个「轻」按钮走后端（后端活着时才有意义）；重启 gateway / 重启后端走看门狗
# （ops/watchdog），后端挂了也能按。每个按钮 5 分钟内只能按一次（所有管理员共用），
# 每次都写审计日志。
# The three light buttons go through the backend; the two restarts go through the
# watchdogs. Each button has a shared 5-minute cooldown and is audited.
OPS_COOLDOWN_SECONDS = 300


def _ops_cooldown_or_429(action: str) -> None:
    """同一个按钮 5 分钟内第二次按：429。计数先加，失败的那次也占冷却——防的就是连按。"""
    n = shared_state.incr_with_ttl(f"opscd:{action}", OPS_COOLDOWN_SECONDS)
    if n > 1:
        raise HTTPException(status_code=429, detail="这个按钮 5 分钟内已经有人按过，请稍后再试")


def _ops_audit(db: Session, admin: User, action: str, result: str) -> None:
    # 没有目标用户的操作沿用惯例：目标记成操作者自己，field 写 domain:action。
    log_change(db, admin.id, admin.id, f"ops:{action}", None, result)
    db.commit()


@router.post("/system-status/actions/restart-loop", response_model=dict)
def ops_restart_loop(
    request: Request,
    body: dict,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """重新启动一条后台循环（不重启后端）。由领导 worker 在 5 秒内执行。"""
    name = str(body.get("name") or "")
    loops = getattr(request.app.state, "background_loops", None)
    if loops is None or name not in loops.names:
        raise HTTPException(status_code=404, detail="没有这个后台任务")
    _ops_cooldown_or_429(f"restart-loop:{name}")
    request_loop_restart(name)
    _ops_audit(db, admin, f"restart-loop:{name}", "scheduled")
    return {"scheduled": True}


@router.post("/system-status/actions/refresh-competitions", response_model=dict)
def ops_refresh_competitions(
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """把所有进行中比赛的排行立刻重算一遍（与比赛页的「立即刷新」同一个函数，逐场）。"""
    _ops_cooldown_or_429("refresh-competitions")
    comps = db.query(Competition).filter(Competition.status == "running").all()
    refreshed = sum(1 for c in comps if refresh_comp_board(db, c, force=True))
    _ops_audit(db, admin, "refresh-competitions", f"{refreshed}/{len(comps)}")
    return {"running": len(comps), "refreshed": refreshed}


@router.post("/system-status/actions/reconnect-gateway", response_model=dict)
async def ops_reconnect_gateway(
    admin: User = Depends(require_admin),
):
    """让 gateway 断开并立刻重连券商（进程不重启，直连账户几秒内下不了单）。"""
    await run_in_threadpool(_ops_cooldown_or_429, "reconnect-gateway")
    rsp = await gateway_client.request_reconnect()
    ok = bool(rsp.get("ok"))
    result = ("accepted" if rsp.get("accepted") else "already-reconnecting") if ok else f"failed: {rsp.get('error') or rsp}"

    def _audit() -> None:
        db = SessionLocal()
        try:
            _ops_audit(db, admin, "reconnect-gateway", str(result)[:200])
        finally:
            db.close()

    await run_in_threadpool(_audit)
    if not ok:
        raise HTTPException(status_code=502, detail="gateway 没有响应重连请求（可能连不上，或 gateway 还是旧版本）")
    return {"accepted": bool(rsp.get("accepted"))}


@router.get("/potential-customers", response_model=AdminPotentialCustomersOut)
def potential_customers(
    limit: int = Query(200, ge=1, le=500),
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """潜在转化客户名单：还没绑 MT5、但最近一周常来的人，给后台主动联系用。

    **不跟看板的时间范围走**，永远是"截至今天的最近一周"——这份名单的用途是
    "现在该联系谁"，按历史区间筛出一批早就冷掉的人没有意义。口径与漏斗那一行
    同源（services/admin_overview._potential_ids），两处数字不会漂。

    Warm-lead list for outreach. Deliberately ignores the dashboard range: it
    always means "the last week up to today", because the question is who to
    contact now. Shares its definition with the funnel row.
    """
    return build_potential_customers(db, stats_today(), limit=limit)


@router.get("/trader-levels", response_model=AdminTraderLevelsOut)
def trader_levels(
    range_: str | None = Query(None, alias="range"),
    from_: date | None = Query(None, alias="from"),
    to: date | None = Query(None),
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """六级闯关的当前分布：每一级现有多少人 + 本期有多少人升到这一级。

    「现有」不跟时间范围走，「本期达成」跟。口径与名单接口同源
    （services/admin_trader_levels），所以卡片数字与展开的名单不会漂。
    Current distribution across the six trader levels: the stock per level plus
    the flow into it during the selected range.
    """
    spec = _resolve_range_or_422(range_, from_, to)
    return level_rows(db, spec)


@router.get("/trader-levels/{level}/users", response_model=AdminTraderLevelUsersOut)
def trader_level_users(
    level: int = Path(ge=1, le=LEVEL_COUNT),
    scope: str = Query("all", pattern="^(all|range)$"),
    limit: int = Query(DEFAULT_USER_LIMIT, ge=1, le=500),
    range_: str | None = Query(None, alias="range"),
    from_: date | None = Query(None, alias="from"),
    to: date | None = Query(None),
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """某一级的用户名单，带达成时刻（精确到秒）。

    `scope=all` 是当前在这一级的人（时间范围不参与筛选）；`scope=range` 是本期升到
    这一级的人，含之后又升上去的，所以每行都带 currentLevel。
    Who is at this level (scope=all) or who reached it during the range
    (scope=range, including users who have since moved up).
    """
    spec = _resolve_range_or_422(range_, from_, to)
    return level_users(db, level, spec, scope=scope, limit=limit)


@router.get("/page-stats", response_model=AdminPageStatsOut)
def page_stats(
    range_: str | None = Query(None, alias="range"),
    from_: date | None = Query(None, alias="from"),
    to: date | None = Query(None),
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """页面访问统计：每页每天的访问人数、访问次数、平均停留时长。

    平均值一律用 SUM(total_seconds) / SUM(views) 现算，不能先按桶求平均再平均——
    小时桶的访问量差别很大（凌晨可能只有 1 次、白天几百次），等权平均会让一个
    冷清时段的极端值和一个繁忙时段权重相同，算出来的"平均停留"是错的。同理，
    汇总行的平均值也不是各天平均值的平均，而是重新按总量加权。

    人数与次数来自两张不同的表，**不能互相推导**：次数在 PageViewStat（无身份），
    人数靠 PageVisitorDay 的去重标记 COUNT(DISTINCT)。因此汇总的"总人数"是
    整个窗口内的去重人数，不等于各天人数相加（同一个人连来 7 天，按天算是 7、
    去重后是 1），这是两个不同的问题，别为了让数字"对得上"而改成累加。

    Page stats: visitors, views and average dwell per page per day.

    Averages are always SUM(total_seconds) / SUM(views), never the mean of
    per-bucket means: hourly buckets differ wildly in volume (one view at 4am
    versus hundreds at midday), so equal-weighting buckets would give an
    outlier-heavy quiet hour the same weight as a busy one and yield a wrong
    "average dwell". Likewise summary averages re-weight by totals rather than
    averaging the daily averages.

    Visitors and views come from two different tables and CANNOT be derived from
    one another: views live in PageViewStat (identity-free), visitors come from
    COUNT(DISTINCT) over PageVisitorDay markers. So the summary "total visitors"
    is the distinct count across the whole window, which is NOT the sum of the
    daily figures (one person visiting 7 days running is 7 by day, 1 distinct) —
    two different questions; don't "fix" the mismatch by summing.
    """
    spec = _resolve_range_or_422(range_, from_, to)
    start_day, end_day = spec.start, spec.end
    # 桶是 UTC 整点，范围是 STATS_TZ 日；边界换成 naive UTC 再过滤，归日在 Python 侧做
    # Buckets are UTC hours, the range is STATS_TZ days: convert the bounds and
    # re-bucket per day in Python.
    cutoff = day_start_utc(start_day)
    cutoff_end = day_start_utc(end_day + timedelta(days=1))

    # 排除后台自己：/admin 已从上报白名单移除，但库里还有之前累积的行，
    # 查询侧也要滤掉，否则历史数据会一直挂在排行里。
    # Exclude the admin page itself: /admin is off the reporting whitelist, but
    # previously accumulated rows remain in the DB, so filter here too or the
    # historical data would sit in the ranking forever.
    view_rows = (
        db.query(PageViewStat.path, PageViewStat.time_bucket, PageViewStat.views, PageViewStat.total_seconds)
        .filter(PageViewStat.time_bucket >= cutoff, PageViewStat.time_bucket < cutoff_end, PageViewStat.path != "/admin")
        .all()
    )
    # 三个人数查询共用同一组过滤条件。抽出来是因为漏掉任何一个的 path != "/admin"
    # 都不会报错，只会让某个数字悄悄把后台自己算进去。
    # The three visitor queries share one filter. Extracted because omitting the
    # path != "/admin" clause anywhere fails silently, just quietly folding the
    # admin page into one of the numbers.
    visitor_window = (PageVisitorDay.day >= start_day, PageVisitorDay.day <= end_day, PageVisitorDay.path != "/admin")
    visitor_rows = (
        db.query(
            PageVisitorDay.path,
            PageVisitorDay.day,
            func.count(func.distinct(PageVisitorDay.user_id)),
        )
        .filter(*visitor_window)
        .group_by(PageVisitorDay.path, PageVisitorDay.day)
        .all()
    )
    # 每页的窗口去重人数：一次分组查完，不要在页面循环里逐页查（12 个路由就是
    # 12 次查询）。这个值不能由上面的按天人数相加得出——同一个人连来 7 天，
    # 按天是 7 人次、去重后是 1 个人。
    # Per-page distinct visitors for the window: one grouped query, not one per
    # page inside the loop. It cannot be summed from the daily figures above —
    # one person visiting 7 days is 7 daily entries but 1 distinct visitor.
    page_visitors = {
        path: int(count or 0)
        for path, count in db.query(
            PageVisitorDay.path,
            func.count(func.distinct(PageVisitorDay.user_id)),
        )
        .filter(*visitor_window)
        .group_by(PageVisitorDay.path)
        .all()
    }
    total_visitors = int(
        db.query(func.count(func.distinct(PageVisitorDay.user_id)))
        .filter(*visitor_window)
        .scalar()
        or 0
    )

    # 按 (path, day) 归拢两张表的结果。_day_key 只是把 PageVisitorDay.day 统一成
    # ISO 字符串——SQLite 下这一列可能回字符串，其他驱动可能回 date 对象。
    # view_rows 那边走的是 local_day(bucket)，本来就是 date，不需要它。
    # Merge both tables keyed by (path, day). _day_key only normalises
    # PageVisitorDay.day (SQLite may return a str, other drivers a date); the
    # view_rows side already goes through local_day(bucket) and needs no help.
    def _day_key(value) -> str:
        return value.isoformat() if hasattr(value, "isoformat") else str(value)[:10]

    per_page: dict[str, dict[str, dict]] = {}
    for path, bucket, views, seconds in view_rows:
        cell = per_page.setdefault(path, {}).setdefault(
            local_day(bucket).isoformat(), {"views": 0, "seconds": 0.0, "visitors": 0}
        )
        cell["views"] += int(views or 0)
        cell["seconds"] += float(seconds or 0.0)
    for path, day, visitors in visitor_rows:
        cell = per_page.setdefault(path, {}).setdefault(
            _day_key(day), {"views": 0, "seconds": 0.0, "visitors": 0}
        )
        cell["visitors"] += int(visitors or 0)

    # 补齐窗口内没有数据的日期为 0：折线图必须拿到连续日期序列，否则前端会把
    # "这天没人来"画成直接跨过去，看起来像访问量没掉过。
    # Backfill empty days with zeros: the line chart needs a contiguous date
    # series, otherwise a day with no traffic gets skipped and reads as "traffic
    # never dropped".
    day_keys = spec.day_keys()

    pages: list[PageStatOut] = []
    for path, by_day in per_page.items():
        page_views = sum(c["views"] for c in by_day.values())
        page_seconds = sum(c["seconds"] for c in by_day.values())
        if page_views <= 0 and not any(c["visitors"] for c in by_day.values()):
            continue
        series = [
            PageDayPointOut(
                date=key,
                views=by_day.get(key, {}).get("views", 0),
                visitors=by_day.get(key, {}).get("visitors", 0),
                avgSeconds=(
                    round(by_day[key]["seconds"] / by_day[key]["views"], 1)
                    if by_day.get(key, {}).get("views")
                    else 0.0
                ),
            )
            for key in day_keys
        ]
        pages.append(PageStatOut(
            path=path,
            views=page_views,
            visitors=page_visitors.get(path, 0),
            avgSeconds=round(page_seconds / page_views, 1) if page_views else 0.0,
            daily=series,
        ))

    pages.sort(key=lambda p: p.views, reverse=True)
    total_views = sum(p.views for p in pages)
    total_seconds = sum(c["seconds"] for by_day in per_page.values() for c in by_day.values())
    return AdminPageStatsOut(
        start=start_day.isoformat(),
        end=end_day.isoformat(),
        days=spec.days,
        totalViews=total_views,
        totalVisitors=total_visitors,
        avgSecondsOverall=round(total_seconds / total_views, 1) if total_views else 0.0,
        dates=day_keys,
        pages=pages,
    )
