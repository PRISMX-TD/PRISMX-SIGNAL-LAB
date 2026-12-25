"""手动策略路由（rev 61，2026-12-21）：用户给自己的手动打法起名字，下单时贴在单子上，交易报告按策略分开算成绩。

只是标签：不出信号、不下单、不碰 MT5（不写券商备注）。标签按 (用户, MT5 账号, 仓位编号) 存在我们自己的库里。

- GET    /manual-strategies               全部策略（含归档的）+ 全部标签 + 上限
- POST   /manual-strategies               新建
- PATCH  /manual-strategies/{id}          改名字 / 颜色 / 规则，归档 / 恢复
- DELETE /manual-strategies/{id}          彻底删除（连同它的标签）
- PUT    /manual-strategies/tags          给一笔仓位（login + ticket）贴 / 换 / 取消标签
- PUT    /manual-strategies/tags/order    刚下的单（按 clientOrderId）贴标签，单号回来后读取时补上

上限：FREE 2 个、PRO 20 个，只数没归档的（归档的不占名额，恢复时要有名额）。
名字在同一用户下不能重复（不分大小写，归档的也算），免得报告里两行同名分不清。

Manual strategies router (rev 61): users name their own manual setups, tag them onto trades when ordering,
and the report splits results by them. Labels only — no signals, no orders, nothing written to MT5. Tags are
stored in our database keyed by (user, MT5 login, position ticket). Limit: 2 on FREE, 20 on PRO, counting
only unarchived ones. Names are unique per user (case-insensitive, archived included).
"""
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import or_
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.rate_limit import hit_limit
from app.models import ManualStrategy, ManualStrategyTag, Order, User
from app.schemas import LOGIN_PATTERN
from app.services.deps import get_current_user
from app.services.user_lock import lock_user

router = APIRouter(prefix="/manual-strategies", tags=["manual-strategies"])

# 六种颜色，和样稿一致；不用紫（留给「你」和主操作）、不用绿红（留给盈亏）
# Six colours as in the design; no violet (reserved for "you" / main action), no green or red (P/L).
COLORS = ("#e4be6a", "#62b6ff", "#4fd6dc", "#ff9f55", "#ff86c0", "#a3abc0")
LIMIT_FREE = 2
LIMIT_PRO = 20
NAME_MAX = 16
RULES_MAX = 300
AUTO_DAYS = 120
# 策略总数（含归档）与标签总数的上限 / totals, archived strategies included
STRATEGIES_MAX = 100
TAGS_MAX = 20000
# 单子落定却没有单号（被拒 / 失败 / 撤了）：这张单不会有仓位，挂着的标签删掉
# Orders that settled without a ticket will never become a position: drop their pending tag.
_DEAD = {"REJECTED", "FAILED", "CANCELLED"}


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _limit(user: User) -> int:
    return LIMIT_PRO if user.plan == "PRO" else LIMIT_FREE


def _out(s: ManualStrategy) -> dict:
    return {
        "id": s.id,
        "name": s.name,
        "color": s.color,
        "rules": s.rules or "",
        "archived": s.archived_at is not None,
        "archivedAt": s.archived_at.isoformat() + "Z" if s.archived_at else None,
        "createdAt": s.created_at.isoformat() + "Z" if s.created_at else None,
    }


class StrategyIn(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    color: str = Field(max_length=16)
    rules: str | None = Field(default=None, max_length=RULES_MAX * 2)


class StrategyPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=40)
    color: str | None = Field(default=None, max_length=16)
    rules: str | None = Field(default=None, max_length=RULES_MAX * 2)
    archived: bool | None = None


class TagIn(BaseModel):
    mt5Login: str = Field(pattern=LOGIN_PATTERN)
    ticket: int = Field(gt=0)
    strategyId: str | None = Field(default=None, max_length=64)


class OrderTagIn(BaseModel):
    clientOrderId: str = Field(min_length=1, max_length=64)
    strategyId: str = Field(min_length=1, max_length=64)


def _clean_name(v: str) -> str:
    v = " ".join(v.split())
    if not v:
        raise HTTPException(status_code=400, detail="名字不能是空的 / name is required")
    if len(v) > NAME_MAX:
        raise HTTPException(status_code=400, detail=f"名字最多 {NAME_MAX} 个字 / name is at most {NAME_MAX} characters")
    return v


def _clean_rules(v: str | None) -> str | None:
    if v is None:
        return None
    v = v.strip()
    if len(v) > RULES_MAX:
        raise HTTPException(status_code=400, detail=f"规则最多 {RULES_MAX} 个字 / rules are at most {RULES_MAX} characters")
    return v or None


def _check_color(v: str) -> str:
    v = v.lower()
    if v not in COLORS:
        raise HTTPException(status_code=400, detail="颜色不在可选范围内 / unsupported colour")
    return v


def _assert_unique(db: Session, user_id: str, name: str, skip_id: str | None = None) -> None:
    rows = db.query(ManualStrategy.id, ManualStrategy.name).filter(ManualStrategy.user_id == user_id).all()
    key = name.casefold()
    if any(r.name.casefold() == key and r.id != skip_id for r in rows):
        raise HTTPException(status_code=409, detail="duplicate_name")


def _active_count(db: Session, user_id: str) -> int:
    return db.query(ManualStrategy).filter(ManualStrategy.user_id == user_id, ManualStrategy.archived_at.is_(None)).count()


def _throttle(user: User) -> None:
    if not hit_limit("120/minute", "manual_strategies", user.id):
        raise HTTPException(status_code=429, detail="操作过于频繁，请稍后再试 / Too many requests, try again shortly")


def _check_tag_room(db: Session, user_id: str) -> None:
    if db.query(ManualStrategyTag.id).filter(ManualStrategyTag.user_id == user_id).count() >= TAGS_MAX:
        raise HTTPException(status_code=400, detail="标签太多了 / too many tags")


def _own(db: Session, user: User, sid: str) -> ManualStrategy:
    s = db.query(ManualStrategy).filter(ManualStrategy.id == sid, ManualStrategy.user_id == user.id).first()
    if s is None:
        raise HTTPException(status_code=404, detail="策略不存在 / strategy not found")
    return s


def _resolve_pending(db: Session, user_id: str) -> None:
    """按 clientOrderId 存着、还没单号的标签：到 orders 表找单号补上；单子失败了就删掉。
    Fill in tickets for tags stored by clientOrderId; drop those whose order died without one."""
    pend = db.query(ManualStrategyTag).filter(
        ManualStrategyTag.user_id == user_id,
        ManualStrategyTag.ticket.is_(None),
        ManualStrategyTag.client_order_id.isnot(None),
    ).all()
    if not pend:
        return
    by_cid = {t.client_order_id: t for t in pend}
    orders = db.query(Order).filter(Order.user_id == user_id, Order.client_order_id.in_(list(by_cid))).all()
    changed = False
    for o in orders:
        t = by_cid.get(o.client_order_id)
        if t is None:
            continue
        if o.ticket and o.mt5_login:
            clash = db.query(ManualStrategyTag).filter(
                ManualStrategyTag.user_id == user_id,
                ManualStrategyTag.mt5_login == o.mt5_login,
                ManualStrategyTag.ticket == o.ticket,
            ).first()
            if clash is not None:
                # 用户已经在持仓里手动改过这笔：以后来的为准 / the user already retagged this position: theirs wins
                db.delete(t)
            else:
                t.mt5_login = o.mt5_login
                t.ticket = int(o.ticket)
            changed = True
        elif (o.status or "").upper() in _DEAD:
            db.delete(t)
            changed = True
    if changed:
        db.commit()


@router.get("", response_model=dict)
def list_manual_strategies(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    _resolve_pending(db, user.id)
    rows = db.query(ManualStrategy).filter(ManualStrategy.user_id == user.id).order_by(ManualStrategy.created_at).all()
    tags = db.query(ManualStrategyTag).filter(ManualStrategyTag.user_id == user.id, ManualStrategyTag.ticket.isnot(None)).all()
    # 近 AUTO_DAYS 天跟信号 / 自动策略下的单：前端据此把其余的平仓算成「手动单」（包括直接在 MT5 里下的）。
    # 平仓记录的备注是平仓那一笔的（止损触发时 MT5 会写成 [sl …]），靠备注分不出来源，所以由这里给。
    # Signal / automated-strategy orders of the last AUTO_DAYS days; everything else counts as manual on the
    # frontend (MT5-direct trades included). A closed trade's comment belongs to the closing deal, so it can't tell.
    since = datetime.now(timezone.utc) - timedelta(days=AUTO_DAYS)
    auto = (
        db.query(Order.mt5_login, Order.ticket)
        .filter(
            Order.user_id == user.id,
            Order.ticket.isnot(None),
            Order.mt5_login.isnot(None),
            Order.created_at >= since,
            or_(Order.signal_id.isnot(None), Order.source == "STRATEGY"),
        )
        .distinct()
        .all()
    )
    return {
        "items": [_out(s) for s in rows],
        "tags": [{"login": t.mt5_login, "ticket": int(t.ticket), "strategyId": t.strategy_id} for t in tags],
        "auto": [{"login": a.mt5_login, "ticket": int(a.ticket)} for a in auto],
        "limit": _limit(user),
        "colors": list(COLORS),
    }


@router.post("", response_model=dict)
def create_manual_strategy(body: StrategyIn, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    name = _clean_name(body.name)
    color = _check_color(body.color)
    rules = _clean_rules(body.rules)
    _throttle(user)
    lock_user(db, user.id, "manual_strategies")
    if _active_count(db, user.id) >= _limit(user):
        raise HTTPException(status_code=403, detail="limit_reached")
    if db.query(ManualStrategy.id).filter(ManualStrategy.user_id == user.id).count() >= STRATEGIES_MAX:
        raise HTTPException(status_code=400, detail="归档的策略太多了，先删掉一些 / too many archived strategies, delete some first")
    _assert_unique(db, user.id, name)
    s = ManualStrategy(user_id=user.id, name=name, color=color, rules=rules)
    db.add(s)
    db.commit()
    db.refresh(s)
    return _out(s)


@router.patch("/{strategy_id}", response_model=dict)
def update_manual_strategy(strategy_id: str, body: StrategyPatch, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    s = _own(db, user, strategy_id)
    if body.name is not None:
        name = _clean_name(body.name)
        _assert_unique(db, user.id, name, skip_id=s.id)
        s.name = name
    if body.color is not None:
        s.color = _check_color(body.color)
    if body.rules is not None:
        s.rules = _clean_rules(body.rules)
    if body.archived is not None:
        if body.archived and s.archived_at is None:
            s.archived_at = _now()
        elif not body.archived and s.archived_at is not None:
            if _active_count(db, user.id) >= _limit(user):
                raise HTTPException(status_code=403, detail="limit_reached")
            s.archived_at = None
    db.commit()
    db.refresh(s)
    return _out(s)


@router.delete("/{strategy_id}", response_model=dict)
def delete_manual_strategy(strategy_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    s = _own(db, user, strategy_id)
    n = db.query(ManualStrategyTag).filter(ManualStrategyTag.user_id == user.id, ManualStrategyTag.strategy_id == s.id).delete(synchronize_session=False)
    db.delete(s)
    db.commit()
    return {"ok": True, "untagged": n}


@router.put("/tags", response_model=dict)
def set_position_tag(body: TagIn, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """给一笔仓位贴 / 换 / 取消（strategyId 为空）手动策略。持仓、平仓的都用这个。
    Tag, retag or untag (empty strategyId) one position, open or closed."""
    _throttle(user)
    if body.strategyId:
        _own(db, user, body.strategyId)
    t = db.query(ManualStrategyTag).filter(
        ManualStrategyTag.user_id == user.id,
        ManualStrategyTag.mt5_login == body.mt5Login,
        ManualStrategyTag.ticket == body.ticket,
    ).first()
    if not body.strategyId:
        if t is not None:
            db.delete(t)
            db.commit()
        return {"ok": True, "strategyId": None}
    if t is None:
        _check_tag_room(db, user.id)
        t = ManualStrategyTag(user_id=user.id, mt5_login=body.mt5Login, ticket=body.ticket, strategy_id=body.strategyId)
        db.add(t)
    else:
        t.strategy_id = body.strategyId
    db.commit()
    return {"ok": True, "strategyId": body.strategyId}


@router.put("/tags/order", response_model=dict)
def set_order_tag(body: OrderTagIn, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """刚下的单还没单号：先按 clientOrderId 记下，读标签时补上单号（见 _resolve_pending）。
    A just-placed order has no ticket yet: store by clientOrderId and resolve on read."""
    _throttle(user)
    s = _own(db, user, body.strategyId)
    if s.archived_at is not None:
        raise HTTPException(status_code=400, detail="策略已归档 / strategy is archived")
    t = db.query(ManualStrategyTag).filter(ManualStrategyTag.user_id == user.id, ManualStrategyTag.client_order_id == body.clientOrderId).first()
    if t is None:
        _check_tag_room(db, user.id)
        db.add(ManualStrategyTag(user_id=user.id, client_order_id=body.clientOrderId, strategy_id=s.id))
    else:
        t.strategy_id = s.id
    db.commit()
    _resolve_pending(db, user.id)
    return {"ok": True}
