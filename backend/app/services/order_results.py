"""最近几天各品种的指令成败（管理后台「系统状态」页的「各品种下单情况」）。

为什么要有：某个品种突然全部下不了单（券商改了名字、组里没开通、止损规则变了），以前只有用户来问
才知道。这里按品种把成功 / 失败摆在一起，并列出失败的主要原因。

口径：开仓、挂单、平仓、改单、撤单都算一次指令；带不同后缀的同一个品种（XAUUSD.s / XAUUSD.p）合并。
成功 = 已成交或已挂出，失败 = 被拒绝或没有结果；还在路上的、发出前用户自己撤回的都不算。
只给数字，不带用户和账号。

Command outcomes per symbol over the last few days, for the admin status page. Every command counts
(open, pending, close, modify, cancel); broker suffixes are merged. Success = filled or placed,
failure = rejected or no result; in-flight commands and ones the user withdrew before they were sent
are left out. Numbers only, no users or accounts.
"""
from __future__ import annotations

import re
from collections import Counter
from datetime import datetime, timedelta, timezone

from sqlalchemy import func
from sqlalchemy.orm import Session

from app.models import Order
from app.services.symbol_availability import canonical_symbol

DAYS = 7
OK_STATUSES = ("FILLED", "PLACED")
FAIL_STATUSES = ("REJECTED", "FAILED")
TOP_REASONS = 3

_CODE = re.compile(r"MT_RET_(?:REQUEST_|ERR_)?([A-Z][A-Z_]*)")
# 没有返回码、由后端或网关自己写的失败文案。顺序即优先级。
# Failures worded by the backend or gateway without a return code; first match wins.
_PHRASES = (
    ("休市", "MARKET_CLOSED"),
    ("取价失败", "NO_PRICE"),
    ("没有开通", "SYMBOL_UNAVAILABLE"),
    ("网关暂时连不上", "GATEWAY_DOWN"),
    ("账号不存在或无法读取", "ACCOUNT_UNREADABLE"),
)


def reason_key(message: str | None) -> str:
    """失败原因归类；认不出来的一律 OTHER。/ Classify a failure; anything unknown is OTHER."""
    text = message or ""
    for phrase, key in _PHRASES:
        if phrase in text:
            return key
    m = _CODE.search(text)
    # MT_RET_OK 不是失败原因 / MT_RET_OK is not a failure reason
    return m.group(1) if m and m.group(1) != "OK" else "OTHER"


def collect(db: Session, now: datetime | None = None, days: int = DAYS) -> dict:
    now = now or datetime.now(timezone.utc).replace(tzinfo=None)
    since = now - timedelta(days=days)
    recent = db.query(Order).filter(Order.created_at >= since)

    ok: Counter[str] = Counter()
    failed: Counter[str] = Counter()
    reasons: dict[str, Counter[str]] = {}
    for symbol, n in (recent.filter(Order.status.in_(OK_STATUSES))
                      .with_entities(Order.symbol, func.count(Order.id)).group_by(Order.symbol)):
        ok[canonical_symbol(symbol)] += n
    # 失败按原文分组再归类：同一句话带着价格、票号会各不相同，但总量小（一周几十到几百条）。
    # Grouped by raw text, then classified; prices and tickets make texts differ, but volume is small.
    for symbol, message, n in (recent.filter(Order.status.in_(FAIL_STATUSES))
                               .with_entities(Order.symbol, Order.message, func.count(Order.id))
                               .group_by(Order.symbol, Order.message)):
        key = canonical_symbol(symbol)
        failed[key] += n
        reasons.setdefault(key, Counter())[reason_key(message)] += n

    rows = [{
        "symbol": s, "ok": ok[s], "failed": failed[s],
        "reasons": [{"key": k, "count": n} for k, n in reasons.get(s, Counter()).most_common(TOP_REASONS)],
    } for s in ok.keys() | failed.keys()]
    # 失败多的排前面 / most failures first
    rows.sort(key=lambda r: (-r["failed"], -r["ok"], r["symbol"]))
    return {"days": days, "ok": sum(ok.values()), "failed": sum(failed.values()), "symbols": rows}
