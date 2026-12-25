"""PRO 专属图表指标（HY / SL / KP）：前端把 K 线发来，这里核对等级、算好发回去。
PRO-only chart indicators: the frontend posts bars, this checks the plan and returns the results.

  POST /chart/pro-indicators
    {o, h, l, c: 等长数组，最后一根还没收盘;  items: [{type, ...参数}]}
    → {items: [...]}，与请求同序，形状见下面各 _run_*

K 线由前端发来而不是这里查库：图上可能是合成周期、回放到一半、或左拖加载过更早历史，结果必须对应用户
眼前那些 K 线。前端只在新 K 线收盘、换品种 / 周期 / 参数时发整段，盘中跳动只发 SL 的最后一小段。

Bars are posted rather than read here because the chart may show a derived interval, a replay or extra
history, and the result must match what the user sees. The frontend posts the whole series only when a bar
closes or the chart changes; ticks post just SL's short tail.
"""
from __future__ import annotations

import threading
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.strategy_limits import user_limiter
from app.models import User
from app.services import pro_indicators as calc
from app.services import shared_cache
from app.services.deps import get_current_user_id_light
from app.services.plans import is_plan_expired

router = APIRouter(tags=["chart"])

# 前端 proRemote.ts 的 MAX_BARS 要与它一致 / keep in step with MAX_BARS in the frontend's proRemote.ts
MAX_BARS = 20_000
# 盘中每 3 秒一次、每个图格一份，8 格 160 次；再给换周期、回放留余量。
# One call per 3 s per pane while a bar forms (8 panes = 160), plus room for switching and replay.
RATE_LIMIT = "300/minute"
# 大请求每个进程同时最多算两份，免得几个人一起左拖历史就把 CPU 占满；忙时回 503，前端稍后再来。
# At most two big jobs at once per process; when busy, 503 and the frontend retries.
BIG_BARS = 3000
_big_jobs = threading.BoundedSemaphore(2)
# 只缓存「是 PRO」：刚升级的人立刻能用，到期 / 降级的人最多晚一分钟。
# Only a yes is cached: upgrades work at once, a downgrade is at most a minute late.
_PRO_TTL = 60

Price = Annotated[float, Field(ge=-1e9, le=1e9, allow_inf_nan=False)]
Column = Annotated[list[Price], Field(min_length=1, max_length=MAX_BARS)]


class HyItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["macandle"]
    period: int = Field(ge=1, le=500)
    delay: int = Field(ge=0, le=10)


class SlItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["shenlong"]
    period: int = Field(ge=1, le=200)
    # 接着上次的结果算：灰带在第 shenlong_reach-1 根的上下值 / continue from earlier results
    seed: tuple[Price, Price] | None = None


class KpItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["kpsq"]


class ProIndicatorsIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    o: Column
    h: Column
    l: Column  # noqa: E741
    c: Column
    items: list[Annotated[HyItem | SlItem | KpItem, Field(discriminator="type")]] = Field(min_length=1, max_length=8)

    @model_validator(mode="after")
    def _same_length(self):
        if not len(self.o) == len(self.h) == len(self.l) == len(self.c):
            raise ValueError("o / h / l / c must have the same length")
        return self


def require_pro_chart(user_id: str = Depends(get_current_user_id_light), db: Session = Depends(get_db)) -> str:
    key = f"chart:pro:{user_id}"
    if shared_cache.get_json(key) is True:
        return user_id
    row = db.query(User.plan, User.plan_expires_at).filter(User.id == user_id).first()
    if row is None or row[0] != "PRO" or is_plan_expired(row[0], row[1]):
        raise HTTPException(status_code=403, detail="这个指标是 PRO 专属功能 / This indicator is PRO-only")
    shared_cache.set_json(key, True, _PRO_TTL)
    return user_id


def _run(item: HyItem | SlItem | KpItem, bars: calc.Bars) -> dict:
    if isinstance(item, HyItem):
        return {"type": item.type, "sig": calc.ma_candle_signals(bars, item.period, item.delay)}
    if isinstance(item, KpItem):
        return {"type": item.type, "zones": calc.wall_zones(bars)}
    r = calc.shenlong(bars, item.period, item.seed)
    # 比报价多留三位就看不出差别，响应小一半 / three digits past the price precision, half the size
    d = calc.price_decimals(bars) + 3
    cols = (r.lo, r.hi, r.sell_line, r.buy_line, r.belt_hi, r.belt_lo)
    lo, hi, s1, s2, b1, b2 = ([round(v, d) for v in col] for col in cols)
    return {"type": item.type, "start": r.start, "lo": lo, "hi": hi, "sellLine": s1, "buyLine": s2, "beltHi": b1, "beltLo": b2,
            "kind": r.kind, "sig": r.sig}


# 普通 def：纯 CPU 计算，放线程池跑，不占事件循环 / a plain def: CPU work goes to the thread pool
@router.post("/chart/pro-indicators")
@user_limiter.limit(RATE_LIMIT)
def pro_indicators(request: Request, body: ProIndicatorsIn, user_id: str = Depends(require_pro_chart)):
    bars = calc.Bars(body.o, body.h, body.l, body.c)
    big = len(body.c) > BIG_BARS
    if big and not _big_jobs.acquire(blocking=False):
        raise HTTPException(status_code=503, detail="服务器正忙，请稍后再试 / Server busy, try again shortly",
                            headers={"Retry-After": "2"})
    try:
        return {"items": [_run(i, bars) for i in body.items]}
    finally:
        if big:
            _big_jobs.release()
