"""游客预览接口（2026-10-09）：未登录可读，挂在 /api 下、不带任何用户依赖。

- GET  /public/preview           实时快照（3 秒共享缓存，活跃信号价位已抹除，见 services/guest_preview）
- GET  /public/preview/analysis  时段胜率卡要的策略分析（只含已公开策略），页面只取一次
- GET  /public/preview/econ      「今日财经」卡（2026-11-26）：和登录用户同一份日历，固定参数，预案正文去掉
- POST /public/preview/event     漏斗打点，永远 204

开关关着时两个 GET 一律 404：功能没开就不对外吐任何快照，免得被人拿去当免费行情源。
开关在缓存外判（设置本身有进程缓存），关开关立即生效。打点不看开关——开关关着时首页是
落地页，落地页的访问同样要计数，才有得比。

Guest-preview endpoints (2026-10-09), readable without login. With the switch off both
GETs are a 404, so the snapshot is never served while the feature is off; the switch is
checked outside the cache, so turning it off takes effect at once. The event endpoint
ignores the switch: with it off the home page is the landing page, whose views must be
counted too or there is nothing to compare against.
"""
from datetime import timedelta

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.rate_limit import client_ip_key, limiter
from app.schemas import GuestPreviewEventIn
from app.routers.econ import calendar_payload
from app.services import shared_state
from app.services.deps import get_db
from app.services.econ import rules, store
from app.services.guest_preview import build_analysis_payload, build_preview_payload, record_event
from app.services.settings_store import get_guest_preview_settings

router = APIRouter(prefix="/public/preview", tags=["public-preview"])


def _require_enabled(db: Session) -> None:
    if not get_guest_preview_settings(db)["enabled"]:
        raise HTTPException(404, "Not found")


# 漏斗打点去重（审计 2026-12-01）：同一个 IP（按 bucket_ip 分桶）对同一个目标在 FUNNEL_DEDUPE_SECONDS
# 内只记一次——以前每次请求都 +1，刷新页面或脚本循环就能把转化数据刷到失真。用 shared_state，
# 多 worker 共享；Redis 不可用时放行（宁可多记也不让打点接口报错）。
# Funnel dedupe (audit 2026-12-01): one IP (bucketed by bucket_ip) counts once per target per
# FUNNEL_DEDUPE_SECONDS; previously every request added one, so reloads or a script loop could
# distort the funnel. Uses shared_state across workers; fails open if Redis errors.
FUNNEL_DEDUPE_SECONDS = 30 * 60


def _first_hit(request: Request, *target: str) -> bool:
    try:
        key = "funnel_dedupe:" + ":".join((client_ip_key(request), *(t or "" for t in target)))
        return shared_state.incr_with_ttl(key, FUNNEL_DEDUPE_SECONDS) == 1
    except Exception:  # noqa: BLE001 — 打点不能因去重出错而失败 / dedupe must never break the beacon
        return True


@router.get("")
@limiter.shared_limit(settings.RATE_LIMIT_GUEST_PREVIEW, scope="guest-preview")
def get_preview(request: Request, db: Session = Depends(get_db)):
    _require_enabled(db)
    return build_preview_payload(db)


@router.get("/analysis")
@limiter.shared_limit(settings.RATE_LIMIT_GUEST_PREVIEW, scope="guest-preview")
def get_preview_analysis(request: Request, db: Session = Depends(get_db)):
    _require_enabled(db)
    return build_analysis_payload(db)


@router.post("/event", status_code=204)
@limiter.limit(settings.RATE_LIMIT_INVITE_CLICK)
def post_event(request: Request, body: GuestPreviewEventIn, db: Session = Depends(get_db)):
    if _first_hit(request, "preview", str(body.mode), str(body.step)):
        record_event(db, body.mode, body.step)
    return Response(status_code=204)


# 「今日财经」卡（2026-11-26）：参数固定成仪表盘卡片那一组（从昨天起 10 天、橙红两级），
# 和登录用户共用 60 秒缓存。预案正文是登录后的内容，这里只留「有预案」的标记。
# 日历「对用户开放」关着时同样返回 public=False，卡片整张不显示。
# The "today's calendar" card (2026-11-26): fixed to the dashboard card's parameters (ten days from
# yesterday, orange and red) and sharing the signed-in 60s cache. Preview text stays behind login;
# guests only get the "has a preview" marker. With "open to users" off it is public=False, no card.
@router.get("/econ")
@limiter.shared_limit(settings.RATE_LIMIT_GUEST_PREVIEW, scope="guest-preview")
def get_preview_econ(request: Request, db: Session = Depends(get_db)):
    _require_enabled(db)
    start = store.utcnow().date() - timedelta(days=1)
    out = calendar_payload(db, start, 10, rules.MEDIUM)
    return {**out, "items": [{**g, "preview": {"status": "ok"} if g.get("preview") else None} for g in out["items"]]}
