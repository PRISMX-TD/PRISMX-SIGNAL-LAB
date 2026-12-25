"""财经日历的用户端接口（2026-11-21 对登录用户开放）：只读的日历列表，带公布前预案。
设置、同步、生成预案都留在管理接口（admin_econ）。管理员在设置里关掉「对用户开放」后这里返回空。

返回的内容对所有用户相同，按参数缓存 15 秒（进程内；2026-12-04 前 60 秒）：仪表盘卡片每个在线用户 5 分钟拉一次，
不必每次都查库。预案只带写好的正文，不带模型名、token 数、失败原因这些管理信息。

Read-only calendar for signed-in users, with the pre-release previews. Settings, sync and generation
stay on the admin router. With "open to users" switched off this returns nothing. The payload is the
same for everyone, so it is cached per parameter set for 15s in-process. Previews carry only the
finished text, never the model name, token counts or failure reasons.
"""
import logging
import math
import secrets
import time
from datetime import date, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel, Field, field_validator
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.core.config import feed_token
from app.core.database import SessionLocal, get_db
from app.models import User
from app.routers.admin_econ import list_groups
from app.services.connection_manager import manager
from app.services.deps import get_current_user
from app.services.econ import loop, mt5cal, rules, store

router = APIRouter(prefix="/econ", tags=["econ"])
# EA 推送走 /feed/ 前缀：与 /feed/quotes 一样不排队、用大请求体上限（core/admission.py）
# The EA push lives under /feed/ like /feed/quotes: never queued, bulk body budget (core/admission.py)
feed_router = APIRouter(tags=["econ"])
logger = logging.getLogger("prismx.econ")

CACHE_SECONDS = 15   # 2026-12-04：60 → 15，公布值更快到页面 / faster actuals on the page
MAX_SPAN_DAYS = 120   # 与库里保留的天数一致 / matches the retention window
# (写入时刻, 版本号, 内容)：版本号变了（补上了公布值，见 store.CALENDAR_VERSION）就算过期，不等 15 秒
# (time, version, payload): a version change (an actual landed) expires it at once
_cache: dict[tuple, tuple[float, str | None, dict]] = {}


def _public_group(g: dict) -> dict:
    p = g.get("preview")
    ok = p is not None and p.get("status") == "ok" and p.get("content")
    return {
        **g,
        "releases": [{"name": r["name"], "period": r["period"]} for r in g["releases"]],
        "preview": {"status": "ok", "content": p["content"]} if ok else None,
    }


def clear_cache() -> None:
    _cache.clear()


def calendar_payload(db: Session, start: date | None, days: int, minImportance: int) -> dict:
    """登录用户和游客预览共用：参数校验 + 15 秒缓存 / shared by signed-in users and the guest preview."""
    today = store.utcnow().date()
    start = start or (today - timedelta(days=1))
    if abs((start - today).days) > MAX_SPAN_DAYS:
        raise HTTPException(400, "日期超出范围 / Date out of range")
    key = (start, days, minImportance)
    hit = _cache.get(key)
    now = time.monotonic()
    if hit and now - hit[0] < CACHE_SECONDS and not store.CALENDAR_VERSION.is_stale(hit[1]):
        return hit[2]
    version = store.CALENDAR_VERSION.current()   # 先读版本再查库 / read the version before loading
    if not store.get_settings(db)["public"]:
        out = {"public": False, "start": start.isoformat(), "days": days, "items": []}
    else:
        out = {"public": True, "start": start.isoformat(), "days": days,
               "items": [_public_group(g) for g in list_groups(db, start, days, minImportance)]}
    if len(_cache) > 200:   # 参数组合有限，这里只防意外增长 / bounded parameter space; guard anyway
        _cache.clear()
    _cache[key] = (now, version, out)
    return out


@router.get("/calendar")
def econ_calendar(
    start: date | None = None,
    days: int = Query(7, ge=1, le=14),
    minImportance: int = Query(rules.LOW, ge=rules.LOW, le=rules.HIGH),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    return calendar_payload(db, start, days, minImportance)


# ---- MT5 日历推送（2026-12-10）/ MT5 calendar push ----
# 行情 EA（ea/PRISMX_MarketFeed.mq5，1.06 起）推 MT5 终端日历的数值到 POST /api/feed/econ，鉴权同 /feed/quotes（X-EA-Token 头）。
# 见 services/econ/mt5cal.py。/ Pushed by the market-feed EA, same X-EA-Token auth as /feed/quotes.

class EaCalendarValue(BaseModel):
    id: int                                   # MqlCalendarValue.id
    event_id: int | None = None
    name: str = Field(max_length=200)
    code: str | None = Field(default=None, max_length=100)
    country: str = Field(max_length=4)        # MT5 两位码，欧元区 EU / two-letter, EU for the euro area
    currency: str | None = Field(default=None, max_length=8)
    importance: int = 0                       # 0 无 / 1 低 / 2 中 / 3 高 / MT5 importance
    time: int                                 # UTC epoch 秒（EA 已换算）/ UTC epoch seconds
    actual: float | None = None               # 按界面显示的数 / as displayed
    forecast: float | None = None
    prev: float | None = None
    revised: float | None = None
    mult: int = Field(default=0, ge=0, le=12)  # 10 的幂：K=3 M=6 B=9 T=12 / power of ten

    @field_validator("actual", "forecast", "prev", "revised")
    @classmethod
    def _finite(cls, v: float | None) -> float | None:
        """NaN / 无穷大当成没给：以前会存进去，之后整份日历都读不出来。
        NaN / infinity count as absent; stored, they made the whole calendar unreadable."""
        return v if v is None or math.isfinite(v) else None


class EaCalendarPush(BaseModel):
    mode: Literal["change", "snapshot"]
    items: list[EaCalendarValue] = Field(default_factory=list, max_length=5000)


def _valid_feed_token(token: str | None) -> bool:
    expected = feed_token()
    if not expected or not token:
        return False
    return secrets.compare_digest(token.encode("utf-8"), expected.encode("utf-8"))


def _ingest_and_fill(mode: str, items: list[dict]) -> dict:
    """阻塞，放线程池。/ Blocking; run in a thread pool."""
    now = store.utcnow()
    fresh = mt5cal.ingest(items, now)
    store.update_status(mt5LastPushAt=now.isoformat() + "Z", mt5LastMode=mode, mt5LastItems=len(items))
    if mode != "change" or not fresh:
        return {"fresh": len(fresh), "filled": 0}
    db = SessionLocal()
    try:
        return {"fresh": len(fresh), **loop.fill_now(db, fresh, now)}
    except Exception:  # noqa: BLE001 —— 补值失败不能让 EA 重推一遍 / never make the EA retry over this
        db.rollback()
        logger.exception("econ mt5 fill failed")
        return {"fresh": len(fresh), "filled": 0, "error": True}
    finally:
        db.close()


@feed_router.post("/feed/econ")
async def econ_feed(req: EaCalendarPush, x_ea_token: str | None = Header(default=None)):
    if not _valid_feed_token(x_ea_token):
        raise HTTPException(status_code=401, detail="invalid EA token")
    out = await run_in_threadpool(_ingest_and_fill, req.mode, [i.model_dump() for i in req.items])
    if out.get("filled"):
        # 只是「去拉一次」的信号，内容仍走 /econ/calendar / a refetch hint; content stays on /econ/calendar
        await manager.broadcast_to_clients({"type": "ECON_UPDATE"})
    return {"ok": True, **out}
