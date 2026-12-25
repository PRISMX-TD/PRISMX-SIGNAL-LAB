"""CS AI 只读诊断接口（2026-12-07，Rex 拍板）。

CS AI 是挂在 Lark 客服群里的内部诊断助手：客服 @ 它问「这个账号为什么绑不上 / 为什么掉线 /
下单为什么失败」，它调这组接口查事实、再给结论。设计见 Rex 审过的《CS AI 权限与搭建方案 v2》。

铁律（白名单制）：
- 只有 GET。没有任何写库、下单、平仓、改单、改会员、解绑的路径——要做这些只能由人在后台操作。
- 只认一把钥匙：请求头 X-CS-Diag-Key，后端只存它的 sha256（settings.CS_DIAG_KEY_SHA256）。
  没配 = 整组 404；钥匙不对也是 404（不暴露这组接口存在）。普通用户、客服、管理员的 JWT 一律不认。
- 只看普通用户（role=user）：管理员与客服账号一律当作不存在。
- 不返回：完整邮箱（打码）、电话、任何密码 / token / 哈希、IP。
- 每次调用写一行审计日志（logger prismx.cs_diag）：提问人（X-CS-Asker）、接口、查的对象、结果。

CS AI read-only diagnostics. GET only, one sha256-pinned key (X-CS-Diag-Key), regular
users only, no phone / full email / secrets / IPs, every call audited.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import re
import time
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.database import get_db
from app.core.rate_limit import is_mt5_verify_login_locked, limiter
from app.models import ActivityEvent, ClosedTrade, MT5Account, Order, User
from app.services import deps, gateway_client
from app.services.account_type import is_real
from app.services.gateway_binding import is_removed
from app.services.support_view import mask_email

logger = logging.getLogger("prismx.cs_diag")

# 在线口径统一走 deps.is_account_online：mt5_accounts.online 只有桥接心跳会写，直连（gateway）
# 行永远是 False，直接读它会把所有直连账号显示成离线。按模块属性调用，不 from-import：测试里
# 替身打在 deps 上时不会被本模块永久绑走。
# Liveness goes through deps.is_account_online: mt5_accounts.online is only written by the bridge
# heartbeat, so it is always False for gateway rows. Called via the module attribute on purpose.

router = APIRouter(prefix="/cs-diag", tags=["cs-diag"])

# 只看这个角色的人；管理员 / 客服 / 将来的任何新角色都看不到（白名单制）。
# Only this role is visible; admins, support staff and any future role are not.
VISIBLE_ROLE = "user"

MAX_DAYS = 30
MAX_ROWS = 50
GATEWAY_TIMEOUT = 8.0
_LOGIN_RE = re.compile(r"^\d{3,12}$")
_TRADE_MODE = {0: "demo", 1: "contest", 2: "real"}


# ─────────────────────────────────────────────────────────────────────────────
# 鉴权与审计 / auth and audit
# ─────────────────────────────────────────────────────────────────────────────
def _not_found() -> HTTPException:
    return HTTPException(status_code=404, detail="Not Found")


def require_cs_diag(
    request: Request,
    x_cs_diag_key: str | None = Header(default=None),
    x_cs_asker: str | None = Header(default=None),
) -> str:
    """校验钥匙，返回提问人标识（审计用）。没配钥匙或钥匙不对一律 404。
    Check the key; return the asker id for the audit line. Disabled or wrong key → 404."""
    expected = (settings.CS_DIAG_KEY_SHA256 or "").strip().lower()
    if not expected or not x_cs_diag_key:
        raise _not_found()
    got = hashlib.sha256(x_cs_diag_key.encode("utf-8")).hexdigest()
    if not hmac.compare_digest(got, expected):
        logger.warning("cs_diag 钥匙不对 / bad key: path=%s", request.url.path)
        raise _not_found()
    asker = (x_cs_asker or "").strip()[:64] or "unknown"
    return re.sub(r"[^\w\-.:@]", "_", asker)


def _audit(asker: str, endpoint: str, target: str | None, result: str, **extra) -> None:
    """一行 JSON 审计。不记查询结果内容，只记谁查了什么、结果怎样。
    One JSON audit line: who looked up what and the outcome, never the payload."""
    row = {"asker": asker, "endpoint": endpoint, "target": target, "result": result, **extra}
    logger.info("cs_diag %s", json.dumps(row, ensure_ascii=False, default=str))


def _iso(dt: datetime | None) -> str | None:
    """DateTime 列 → UTC ISO。万一传进来的不是 datetime（比如整数时间戳），按 UTC 秒
    处理而不是抛错：一个字段格式不对不该让整个诊断接口 500。
    DateTime column → UTC ISO. A non-datetime (e.g. an int epoch) is read as UTC
    seconds instead of raising: one odd field must not 500 the whole endpoint."""
    if dt is None:
        return None
    if not isinstance(dt, datetime):
        try:
            dt = datetime.fromtimestamp(float(dt), tz=timezone.utc)
        except (TypeError, ValueError, OverflowError, OSError):
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat()


_NY = ZoneInfo("America/New_York")


def _broker_epoch_to_utc(epoch: int | None) -> datetime | None:
    """MT5 时间戳（如 mt5_accounts.pass_change_at = IMTUser::LastPassChange）是**券商服务器
    时间**的 epoch 秒，不是 UTC。本券商服务器是「纽约时间 + 7 小时」：冬令时 GMT+2、
    夏令时 GMT+3，随美国夏令时切换（同 candle_store/calendar.py 的说明）。
    偏移必须按**这个时间戳自己的日期**算：mt5_accounts.server_utc_offset 只是某次观测时的
    快照（库里 7200 与 10800 并存，夏天学到的没更新），拿它换算别的季节的时间会差一小时。
    0 / NULL = 券商没填，返回 None。
    MT5 epochs are broker-server-time seconds. This server runs New York time + 7 h
    (GMT+2 winter / GMT+3 summer, US DST), so the offset is derived from the timestamp's
    own date, not from the stored server_utc_offset snapshot. 0 / NULL → None."""
    if not epoch:
        return None
    try:
        server_wall = datetime.fromtimestamp(int(epoch), tz=timezone.utc).replace(tzinfo=None)
        ny_wall = server_wall - timedelta(hours=7)
        return ny_wall.replace(tzinfo=_NY).astimezone(timezone.utc)
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def _broker_wall(epoch: int | None) -> str | None:
    """券商服务器时钟上的原值（与 MT5 后台显示一致）/ the broker's own wall-clock reading."""
    if not epoch:
        return None
    try:
        return datetime.fromtimestamp(int(epoch), tz=timezone.utc).replace(tzinfo=None).isoformat()
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def _since(days: int) -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=days)


def _visible_user(db: Session, user_id: str) -> User:
    u = db.get(User, user_id)
    if u is None or u.role != VISIBLE_ROLE:
        raise HTTPException(status_code=404, detail="用户不存在 / User not found")
    return u


def _check_login(login: str) -> str:
    login = (login or "").strip()
    if not _LOGIN_RE.match(login):
        raise HTTPException(status_code=400, detail="MT5 账号格式不对（应为 3–12 位数字）")
    return login


def _visible_accounts_for_login(db: Session, login: str) -> list[tuple[MT5Account, User]]:
    rows = (
        db.query(MT5Account, User)
        .join(User, User.id == MT5Account.user_id)
        .filter(MT5Account.login == login, User.role == VISIBLE_ROLE)
        .order_by(MT5Account.id)
        .all()
    )
    return list(rows)


# ─────────────────────────────────────────────────────────────────────────────
# 序列化（白名单字段）/ serialisers (whitelisted fields only)
# ─────────────────────────────────────────────────────────────────────────────
def _user_brief(u: User) -> dict:
    return {
        "userId": u.id,
        "nickname": u.nickname,
        "email": mask_email(u.email),
    }


def _user_view(u: User) -> dict:
    return {
        **_user_brief(u),
        "createdAt": _iso(u.created_at),
        "lastActiveAt": _iso(u.last_active_at),
        "plan": u.plan,
        "planExpiresAt": _iso(u.plan_expires_at),
        "planIsTrial": bool(u.plan_is_trial),
        "trialUsed": u.trial_used_at is not None,
        "emailVerified": u.email_verified_at is not None,
        "disabled": u.disabled_at is not None,
        "disabledReason": u.disabled_reason if u.disabled_at is not None else None,
        "bridgeVersion": u.bridge_version,
        "country": u.geo_country,
        "inviteCode": u.invite_code,
    }


def _account_view(a: MT5Account) -> dict:
    return {
        "login": str(a.login),
        "server": a.server or None,
        "company": a.company,
        "accountName": a.account_name,
        "channel": a.source,
        "group": a.mt5_group,
        "type": _TRADE_MODE.get(a.trade_mode) if a.trade_mode is not None else "unknown",
        "isReal": is_real(a.trade_mode),
        "leverage": a.leverage,
        "currency": a.account_currency,
        "balance": a.balance,
        "equity": a.equity,
        "margin": a.margin,
        "online": bool(deps.is_account_online(a)),
        "lastHeartbeat": _iso(a.last_heartbeat),
        "removedByUser": is_removed(a),
        "revokedAt": _iso(a.revoked_at),
        "revokedReason": a.revoked_reason,
        # pass_change_at 是券商服务器时间的 epoch 秒（BigInteger），不是 DateTime。
        # passwordChangedAt = 换算后的 UTC；passwordChangedServerTime = 券商时钟原值。
        "passwordChangedAt": _iso(_broker_epoch_to_utc(a.pass_change_at)),
        "passwordChangedServerTime": _broker_wall(a.pass_change_at),
    }


def _order_view(o: Order) -> dict:
    return {
        "createdAt": _iso(o.created_at),
        "updatedAt": _iso(o.updated_at),
        "mt5Login": o.mt5_login,
        "source": o.source,
        "action": o.action,
        "symbol": o.symbol,
        "side": o.side,
        "volume": o.volume,
        "pendingType": o.pending_type,
        "requestPrice": o.price,
        "sl": o.sl,
        "tp": o.tp,
        "status": o.status,
        "delivered": bool(o.delivered),
        "deliveredAt": _iso(o.delivered_at),
        "filledPrice": o.filled_price,
        "mt5Ticket": o.mt5_ticket,
        "message": o.message,
    }


def _trade_view(t: ClosedTrade) -> dict:
    return {
        "closedAt": _iso(t.closed_at),
        "openTime": _iso(t.open_time),
        "mt5Login": t.mt5_login,
        "symbol": t.symbol,
        "side": t.side,
        "volume": t.close_volume,
        "openPrice": t.open_price,
        "closePrice": t.close_price,
        "sl": t.sl,
        "tp": t.tp,
        "profit": t.profit,
        "commission": t.commission,
        "swap": t.swap,
        "reason": t.reason,
        "comment": t.comment,
    }


# ─────────────────────────────────────────────────────────────────────────────
# 接口 / endpoints
# ─────────────────────────────────────────────────────────────────────────────
@router.get("/lookup")
@limiter.limit("60/minute")
def lookup(
    request: Request,
    q: str = Query(min_length=1, max_length=200),
    db: Session = Depends(get_db),
    asker: str = Depends(require_cs_diag),
):
    """按**精确**邮箱 / 用户 ID / MT5 登录号找人。不支持模糊、不翻页。
    Exact lookup by email, user id or MT5 login. No fuzzy matching, no browsing."""
    term = q.strip()
    found: dict[str, User] = {}
    if "@" in term:
        u = db.query(User).filter(func.lower(User.email) == term.lower()).first()
        if u is not None:
            found[u.id] = u
    elif _LOGIN_RE.match(term):
        for _a, u in _visible_accounts_for_login(db, term):
            found[u.id] = u
    else:
        u = db.get(User, term)
        if u is not None:
            found[u.id] = u
    results = []
    for u in list(found.values())[:10]:
        if u.role != VISIBLE_ROLE:
            continue
        accounts = (
            db.query(MT5Account).filter(MT5Account.user_id == u.id).order_by(MT5Account.login).all()
        )
        results.append({
            **_user_brief(u),
            "accounts": [
                {"login": str(a.login), "channel": a.source, "online": bool(deps.is_account_online(a)),
                 "removedByUser": is_removed(a)}
                for a in accounts
            ],
        })
    kind = "email" if "@" in term else ("login" if _LOGIN_RE.match(term) else "id")
    # 查询词可能是邮箱，审计只记类型和命中数 / the term may be an email: log its kind only
    _audit(asker, "lookup", None, "ok", kind=kind, hits=len(results))
    return {"results": results}


@router.get("/users/{user_id}")
@limiter.limit("60/minute")
def user_detail(
    request: Request,
    user_id: str,
    db: Session = Depends(get_db),
    asker: str = Depends(require_cs_diag),
):
    """用户账户状态 + 名下全部 MT5 账户的连接状态。
    Account status plus every bound MT5 account's connection state."""
    u = _visible_user(db, user_id)
    accounts = db.query(MT5Account).filter(MT5Account.user_id == u.id).order_by(MT5Account.login).all()
    _audit(asker, "user", u.id, "ok")
    return {"user": _user_view(u), "accounts": [_account_view(a) for a in accounts]}


@router.get("/accounts/{login}")
@limiter.limit("60/minute")
def account_detail(
    request: Request,
    login: str,
    db: Session = Depends(get_db),
    asker: str = Depends(require_cs_diag),
):
    """这个 MT5 登录号在平台上的全部绑定（可能被多个平台用户绑过），以及锁定状态。
    Every platform binding of this login, plus its failed-bind lockout state."""
    login = _check_login(login)
    rows = _visible_accounts_for_login(db, login)
    _audit(asker, "account", login, "ok", bindings=len(rows))
    return {
        "login": login,
        "bindings": [{"user": _user_brief(u), "account": _account_view(a)} for a, u in rows],
        "bindLockedByFailures": bool(is_mt5_verify_login_locked(login)),
    }


@router.get("/accounts/{login}/broker-check")
@limiter.limit("20/minute")
def broker_check(
    request: Request,
    login: str,
    db: Session = Depends(get_db),
    asker: str = Depends(require_cs_diag),
):
    """实时问网关：账号在券商是否存在、在哪个组、组在不在网关白名单。专门回答
    「密码明明对却绑不上」——用户看到的「账号或密码不正确」里混着「组未开放」。
    Ask the gateway live: does the login exist, which group, is it whitelisted."""
    login = _check_login(login)
    try:
        data = gateway_client.run_on_main_loop(
            gateway_client.get_diag_account(int(login)), timeout=GATEWAY_TIMEOUT + 2,
        )
    except Exception:  # noqa: BLE001
        logger.warning("cs_diag broker-check 调网关失败 login=%s", login, exc_info=True)
        data = {"ok": False, "error": "request_failed", "status": 0}

    locked = bool(is_mt5_verify_login_locked(login))
    if data.get("ok"):
        exists = bool(data.get("exists"))
        out = {
            "login": login,
            "gatewayReachable": True,
            # 网关管理账号只看得到它有权限的组：查不到 ≠ 账号不存在，所以查不到时 existsAtBroker=None（未知）。
            # The manager login only sees groups it is permitted for: not found != nonexistent.
            "visibleToGateway": exists,
            "existsAtBroker": True if exists else None,
            "group": data.get("group") if exists else None,
            "groupWhitelisted": bool(data.get("allowed")) if exists else None,
            "bindLockedByFailures": locked,
        }
        if not exists:
            out["verdict"] = (
                "网关查不到这个账号。注意：这不等于账号不存在——网关的管理账号只看得到 Signal Lab 的组，"
                "别的组里的账号一律显示查不到（已用多个真实存在的 Make Capital 实盘账号验证过）。"
                "可能原因按常见程度：1) 账号开在 Make Capital 但不在 Signal Lab 的组里（最常见；用户密码是对的，"
                "但我们连不上）；2) 号码打错；3) 不是 Make Capital 的账号，或已被券商注销。"
                "建议：先让用户核对号码和 MT5 登录界面的服务器名称；号码和服务器都对的话，"
                "请管理员找券商确认这个账号的组别，必要时转到 Signal Lab 的组。"
            )
        elif not out["groupWhitelisted"]:
            out["verdict"] = (f"账号存在，但所在组「{out['group']}」不在网关白名单里。用户会看到「账号或密码不正确」。"
                              "需要管理员把这个组加进网关白名单。")
        elif locked:
            out["verdict"] = "账号和组都没问题，但这个账号最近验证失败太多次，被临时锁定 15 分钟。请用户稍后再试，并确认用的是主密码（不是投资者密码）。"
        else:
            out["verdict"] = "账号存在、组在白名单里。如果还是绑不上，最可能是密码不对（必须是主密码，不能用投资者密码），或用户近期改过密码。"
        _audit(asker, "broker-check", login, "ok", exists=exists, whitelisted=out["groupWhitelisted"])
        return out

    status = int(data.get("status") or 0)
    if data.get("error") == "read_busy" or status == 503:
        reason = "网关正忙，请稍后再试。"
    elif status == 404:
        reason = "网关还没升级到支持这个检查（缺 /diag/account），请联系 Rex。"
    else:
        reason = "连不上网关，可能网关本身有问题，请联系 Rex。"
    _audit(asker, "broker-check", login, "gateway_error", status=status, error=data.get("error"))
    return {"login": login, "gatewayReachable": status not in (0,), "bindLockedByFailures": locked,
            "verdict": reason}


@router.get("/accounts/{login}/positions")
@limiter.limit("30/minute")
def account_positions(
    request: Request,
    login: str,
    db: Session = Depends(get_db),
    asker: str = Depends(require_cs_diag),
):
    """当前持仓快照（只读）。只查平台上有普通用户绑定过的 gateway 账号，免得被拿来看任意账号。
    Open positions, read-only; only for logins a regular user bound via the gateway."""
    login = _check_login(login)
    rows = [(a, u) for a, u in _visible_accounts_for_login(db, login) if a.source == "gateway"]
    if not rows:
        _audit(asker, "positions", login, "not_bound")
        raise HTTPException(status_code=404, detail="这个账号没有通过直连（Gateway）绑定在平台上，查不了持仓。")
    try:
        positions, err = gateway_client.run_on_main_loop(
            gateway_client.get_positions(int(login), timeout=GATEWAY_TIMEOUT), timeout=GATEWAY_TIMEOUT + 2,
        )
    except Exception:  # noqa: BLE001
        positions, err = [], "request_failed"
    _audit(asker, "positions", login, "ok" if not err else "gateway_error", count=len(positions))
    return {
        "login": login,
        "error": err or None,
        "positions": [
            {"ticket": p.ticket, "symbol": p.symbol, "side": p.side, "volume": p.volume,
             "openPrice": p.price_open, "currentPrice": p.price_current, "sl": p.stop_loss,
             "tp": p.take_profit, "profit": p.profit, "comment": p.comment}
            for p in positions
        ],
    }


@router.get("/users/{user_id}/orders")
@limiter.limit("60/minute")
def user_orders(
    request: Request,
    user_id: str,
    days: int = Query(default=7, ge=1, le=MAX_DAYS),
    limit: int = Query(default=20, ge=1, le=MAX_ROWS),
    db: Session = Depends(get_db),
    asker: str = Depends(require_cs_diag),
):
    """最近的下单记录（含状态与报错信息），新的在前。/ Recent orders with status and error text."""
    u = _visible_user(db, user_id)
    rows = (
        db.query(Order)
        .filter(Order.user_id == u.id, Order.created_at >= _since(days))
        .order_by(Order.created_at.desc())
        .limit(limit)
        .all()
    )
    _audit(asker, "orders", u.id, "ok", days=days, count=len(rows))
    return {"userId": u.id, "days": days, "orders": [_order_view(o) for o in rows]}


@router.get("/users/{user_id}/trades")
@limiter.limit("60/minute")
def user_trades(
    request: Request,
    user_id: str,
    days: int = Query(default=7, ge=1, le=MAX_DAYS),
    limit: int = Query(default=20, ge=1, le=MAX_ROWS),
    db: Session = Depends(get_db),
    asker: str = Depends(require_cs_diag),
):
    """最近的平仓记录（含平仓原因），新的在前。/ Recent closed trades with close reason."""
    u = _visible_user(db, user_id)
    rows = (
        db.query(ClosedTrade)
        .filter(ClosedTrade.user_id == u.id, ClosedTrade.closed_at >= _since(days))
        .order_by(ClosedTrade.closed_at.desc())
        .limit(limit)
        .all()
    )
    _audit(asker, "trades", u.id, "ok", days=days, count=len(rows))
    return {"userId": u.id, "days": days, "trades": [_trade_view(t) for t in rows]}


@router.get("/users/{user_id}/activity")
@limiter.limit("60/minute")
def user_activity(
    request: Request,
    user_id: str,
    days: int = Query(default=14, ge=1, le=MAX_DAYS),
    limit: int = Query(default=30, ge=1, le=MAX_ROWS),
    db: Session = Depends(get_db),
    asker: str = Depends(require_cs_diag),
):
    """用户本人的操作时间线：登录、绑定 / 解绑 / 授权失效、改密、一键平仓等。
    不含工作人员（客服 / 管理员）对他做的操作。
    The user's own timeline (logins, binds, revocations, password changes, close-all).
    Staff actions on the user are excluded."""
    u = _visible_user(db, user_id)
    rows = (
        db.query(ActivityEvent)
        .filter(
            ActivityEvent.user_id == u.id,
            ActivityEvent.created_at >= _since(days),
            ~ActivityEvent.kind.like("support.%"),
        )
        .order_by(ActivityEvent.created_at.desc())
        .limit(limit)
        .all()
    )
    out = []
    for e in rows:
        try:
            data = json.loads(e.data) if isinstance(e.data, str) else (e.data or {})
        except ValueError:
            data = {}
        out.append({"at": _iso(e.created_at), "kind": e.kind, "actor": e.actor_type,
                    "mt5Login": e.mt5_login, "data": data})
    _audit(asker, "activity", u.id, "ok", days=days, count=len(out))
    return {"userId": u.id, "days": days, "events": out}


@router.get("/system")
@limiter.limit("30/minute")
async def system(
    request: Request,
    asker: str = Depends(require_cs_diag),
):
    """系统整体是否正常（先排除「是不是我们自己挂了」）。只给红绿灯，不给在线人数等经营数字。
    Overall health lights only — no user counts or other business numbers."""
    from app.services import system_status

    data = await system_status.collect(request.app)
    comps = data.get("components") or {}
    gw = comps.get("gateway") or {}
    pick = {k: (comps.get(k) or {}).get("level") for k in ("backend", "database", "redis", "feed", "signals", "loops")}
    _audit(asker, "system", None, data.get("overall") or "?")
    return {
        "overall": data.get("overall"),
        "components": pick,
        "gateway": {
            "level": gw.get("level"),
            "online": gw.get("online"),
            "mt5Connected": gw.get("mt5Connected"),
            "dealerActive": gw.get("dealerActive"),
            "readChannels": gw.get("readChannels"),
            "readChannelsConnected": gw.get("readChannelsConnected"),
        },
        "checkedAt": datetime.fromtimestamp(data.get("generatedAt") or time.time(), tz=timezone.utc).isoformat(),
    }


@router.get("/symbol/{symbol}")
@limiter.limit("30/minute")
async def symbol_sessions(
    request: Request,
    symbol: str,
    login: str | None = Query(default=None),
    asker: str = Depends(require_cs_diag),
):
    """品种现在能不能交易、下次开盘时间（网关 /symbol-sessions）。
    Whether the symbol is tradable now and when it next opens."""
    sym = symbol.strip().upper()
    if not re.match(r"^[A-Z0-9._#\-]{2,20}$", sym):
        raise HTTPException(status_code=400, detail="品种名格式不对")
    lg = int(_check_login(login)) if login else None
    try:
        data = await gateway_client.get_symbol_sessions(sym, lg, timeout=GATEWAY_TIMEOUT)
    except Exception:  # noqa: BLE001
        data = None
    _audit(asker, "symbol", sym, "ok" if data else "unavailable")
    if not data:
        return {"symbol": sym, "available": False, "verdict": "网关查不到这个品种，或网关暂时不可用。"}
    nxt = int(data.get("nextOpenUtc") or 0)
    return {
        "symbol": data.get("symbol") or sym,
        "available": True,
        "openNow": data.get("openNow"),
        "holiday": data.get("holiday"),
        "sessionsKnown": data.get("sessionsKnown"),
        "nextOpenUtc": datetime.fromtimestamp(nxt, tz=timezone.utc).isoformat() if nxt else None,
        "tradeMode": data.get("tradeMode"),
    }
