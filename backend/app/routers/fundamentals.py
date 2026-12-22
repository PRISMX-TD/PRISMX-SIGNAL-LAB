"""经济数据面接口（2026-12-10）。

- GET  /fundamentals         最新结果。开关 fundamentals.public 关着时只有管理员能看（其他人 404，
                              不暴露页面存在），正式推出后在后台打开开关即对登录用户开放。
- GET  /fundamentals/history 每日分数历史（同样的权限）。
- GET  /admin/fundamentals/settings、PUT 同路径：管理员看 / 改开关（写审计日志）。
- POST /admin/fundamentals/refresh：管理员手动重新取数并重算。

Economic-data panel API. While fundamentals.public is off only admins can read it (others get 404);
flipping it on in the admin settings opens it to all signed-in users.
"""
import json

from fastapi import APIRouter, Depends, HTTPException, Query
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


def _can_view(user: User, db: Session) -> bool:
    # 2.0 起对所有登录用户开放（用户要求，2026-12-21）；fundamentals.public 开关留着但不再挡人。
    # Open to every signed-in user from 2.0 (user request, 2026-12-21); the public switch is kept but no longer gates.
    return True


def _guard(user: User, db: Session) -> None:
    if not _can_view(user, db):
        raise HTTPException(status_code=404, detail="Not found")


@router.get("")
def get_fundamentals(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    # 普通 def：里面是同步的缓存 / 查库，由 FastAPI 放线程池跑，不占事件循环。
    # A plain def: the body is blocking cache / DB work and belongs on the thread pool.
    _guard(user, db)
    data = service.latest()
    if data is None and user.role == "admin":
        # 刚部署、循环还没跑过：管理员打开时当场算一次 / first open before the loop ran: compute now
        data = service.run_once()
    return {"ready": data is not None, **(data or {}), "public": service.get_settings(db)["public"]}


@router.get("/history")
def get_history(days: int = Query(60, ge=1, le=400), user: User = Depends(get_current_user),
                db: Session = Depends(get_db)):
    _guard(user, db)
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
