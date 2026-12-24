"""经济数据面接口（2026-12-10）。

- GET  /fundamentals         最新结果。2.0 起对所有登录用户开放（用户要求，2026-12-21）；
                              开关 fundamentals.public 还在（1.0 页面在读），但不再挡人。
- GET  /fundamentals/history 每日分数历史（同样只要求登录）。
- GET  /admin/fundamentals/settings、PUT 同路径：管理员看 / 改开关（写审计日志）。
- POST /admin/fundamentals/refresh：管理员手动重新取数并重算。

Economic-data panel API, open to every signed-in user since 2.0 (user request, 2026-12-21). The
fundamentals.public switch is kept (the 1.0 page reads it) but no longer gates.
"""
import json

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.core.database import get_db
from app.models import User
from app.services.audit import log_change
from app.services.deps import get_current_user, require_admin
from app.services.fundamentals import service

router = APIRouter(prefix="/fundamentals", tags=["fundamentals"])
admin_router = APIRouter(prefix="/admin/fundamentals", tags=["admin"], dependencies=[Depends(require_admin)])


@router.get("")
def get_fundamentals(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    # 普通 def：里面是同步的缓存 / 查库，由 FastAPI 放线程池跑，不占事件循环。
    # A plain def: the body is blocking cache / DB work and belongs on the thread pool.
    data = service.latest()
    if data is None and user.role == "admin":
        # 刚部署、循环还没跑过：管理员打开时当场算一次 / first open before the loop ran: compute now
        data = service.run_once()
    return {"ready": data is not None, **(data or {}), "public": service.get_settings(db)["public"]}


@router.get("/history")
def get_history(days: int = Query(60, ge=1, le=400), user: User = Depends(get_current_user),
                db: Session = Depends(get_db)):
    return {"days": service.history(db, days)}


class FundamentalsSettings(BaseModel):
    public: bool


@admin_router.get("/settings")
def admin_settings(db: Session = Depends(get_db)):
    return service.get_settings(db)


@admin_router.put("/settings")
def admin_save_settings(body: FundamentalsSettings, admin: User = Depends(require_admin),
                        db: Session = Depends(get_db)):
    before = service.get_settings(db)
    after = service.save_settings(db, body.model_dump())
    log_change(db, admin.id, admin.id, f"setting:{service.SETTINGS_KEY}",
               json.dumps(before, ensure_ascii=False), json.dumps(after, ensure_ascii=False))
    db.commit()
    return after


@admin_router.post("/refresh")
async def admin_refresh():
    return await run_in_threadpool(service.run_once, True)
