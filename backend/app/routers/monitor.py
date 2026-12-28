"""监控专用只读接口（2026-12-28，Rex 拍板）。

小静、小可两边的监控脚本每几分钟来问一次「后台、数据库、交易网关、行情还活着吗」。
只给红绿灯，不给任何经营数字或客户资料。

铁律：
- 只有一个 GET：/api/monitor/system。
- 只认请求头 X-Monitor-Key。后端只存钥匙的 sha256（settings.MONITOR_KEY_SHA256S，逗号分隔，
  每个监控方一把，可单独作废）。没配 / 钥匙不对一律 404（不暴露接口存在）。JWT 一律不认。
- 鉴权不查数据库、不碰 Redis：数据库或 Redis 坏了的时候，正是最需要这个接口的时候。
- 不返回：用户数、账号、地址、报错原文。
- 不复用 CS AI 的钥匙（X-CS-Diag-Key 只给 CS AI）。

Monitoring-only read endpoint. One GET, one header (X-Monitor-Key) checked against a
comma-separated list of sha256 digests; disabled or wrong key → 404; JWTs are ignored.
Auth touches neither the database nor Redis. Lights only: no user counts, accounts,
addresses or raw error text.
"""
from __future__ import annotations

import hashlib
import hmac
import logging
import re
import time
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, Header, HTTPException, Request

from app.core.config import settings
from app.core.rate_limit import limiter

logger = logging.getLogger("prismx.monitor")

router = APIRouter(prefix="/monitor", tags=["monitor"])

_HEX64 = re.compile(r"^[0-9a-f]{64}$")
_COMPONENTS = ("backend", "database", "redis", "feed", "signals", "loops")


def _not_found() -> HTTPException:
    return HTTPException(status_code=404, detail="Not Found")


def allowed_digests() -> list[str]:
    """配置里的钥匙指纹，去空格、转小写，格式不对的丢掉。
    Configured key digests, normalised; malformed entries are ignored."""
    raw = settings.MONITOR_KEY_SHA256S or ""
    out = []
    for part in raw.split(","):
        d = part.strip().lower()
        if _HEX64.match(d):
            out.append(d)
    return out


def require_monitor_key(
    request: Request,
    x_monitor_key: str | None = Header(default=None),
) -> None:
    """校验钥匙。不查库、不碰 Redis。没配或不对 → 404。
    Key check without DB or Redis. Disabled or wrong key → 404."""
    digests = allowed_digests()
    if not digests or not x_monitor_key:
        raise _not_found()
    got = hashlib.sha256(x_monitor_key.encode("utf-8")).hexdigest()
    ok = False
    for d in digests:  # 逐个比完，不提前退出 / compare all, no early exit
        ok = hmac.compare_digest(got, d) | ok
    if not ok:
        logger.warning("monitor 钥匙不对 / bad key: path=%s", request.url.path)
        raise _not_found()


def _int_or_none(v) -> int | None:
    if isinstance(v, bool) or v is None:
        return None
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def _bool_or_none(v) -> bool | None:
    return v if isinstance(v, bool) else None


@router.get("/system", dependencies=[Depends(require_monitor_key)])
@limiter.limit("30/minute")
async def system(request: Request):
    """各部件的灯（ok / warn / down / idle）+ 网关是否在线 + 最新行情是几秒前。
    Per-component lights, gateway liveness and the age of the newest quote."""
    from app.services import system_status

    data = await system_status.collect(request.app)
    comps = data.get("components") or {}
    gw = comps.get("gateway") or {}
    feed = comps.get("feed") or {}
    return {
        "overall": data.get("overall"),
        "components": {k: (comps.get(k) or {}).get("level") for k in _COMPONENTS},
        "gateway": {
            "level": gw.get("level"),
            "online": _bool_or_none(gw.get("online")),
            "mt5Connected": _bool_or_none(gw.get("mt5Connected")),
            "dealerActive": _bool_or_none(gw.get("dealerActive")),
        },
        "feedNewestAgoSec": _int_or_none(feed.get("newestAgoSec")),
        "checkedAt": datetime.fromtimestamp(
            data.get("generatedAt") or time.time(), tz=timezone.utc
        ).isoformat(),
    }
