"""取值、清洗、游标 / value parsing, scrubbing, cursors"""
from __future__ import annotations

import base64
import binascii
import json
from datetime import datetime, timezone
from typing import Any, Iterable

from app.services import activity_log as al
from .kinds import _DATETIME_RE, _EPOCH, _ONE_US, _PLAN_VALUE_RE, _TRIAL_DAYS_RE, _VOL_EPS


class FeedError(ValueError):
    """参数不合法（分类、时间、游标、key 格式）→ 路由回 400。
    Bad parameters (category, time, cursor, key format) -> 400 at the router."""


_BAD_TEXT = "参数含非法字符 / invalid character in parameters"


def _bad_text(value: Any) -> bool:
    """文本参数里有 NUL 或孤立代理字符（编不成 UTF-8）。psycopg2 拒绝绑定含 NUL 的字符串
    （ValueError；SQLite 照收，所以只在 Postgres 上是 500），孤立代理两种驱动都编码失败
    （只可能从游标 JSON 的 \\u 转义进来）——统一当坏参数 400，不让它们走到数据库。
    A text parameter carrying NUL or a lone surrogate (not UTF-8 encodable).
    psycopg2 refuses to bind a string containing NUL (ValueError; SQLite accepts it,
    so the 500 was Postgres-only) and neither driver can encode a lone surrogate
    (reachable only through the cursor JSON's \\u escapes) — both are bad input
    (400) and never reach the database."""
    if not isinstance(value, str) or not value:
        return False
    if "\x00" in value:
        return True
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return True
    return False


# ─────────────────────────────────────────────────────────────────────────────
# 小工具 / small helpers
# ─────────────────────────────────────────────────────────────────────────────
def _naive_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is not None:
        return dt.astimezone(timezone.utc).replace(tzinfo=None)
    return dt


def _us(dt: datetime) -> int:
    return (dt - _EPOCH) // _ONE_US


def _iso(dt: datetime | None) -> str | None:
    return al.iso_utc(dt) if dt is not None else None


def _blank(value):
    """'' → None，其余原样 / '' -> None, anything else unchanged."""
    if isinstance(value, str) and value == "":
        return None
    return value


def _like_escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _num(value) -> float | None:
    if value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _price(value) -> float | None:
    """止损 / 止盈 / 价格：0 或空都表示「没有」，统一成 None。
    SL / TP / price: 0 and empty both mean "none"."""
    v = _num(value)
    if v is None or abs(v) <= _VOL_EPS:
        return None
    return v


def _same(a: float, b: float) -> bool:
    return abs(a - b) <= _VOL_EPS * max(1.0, abs(a), abs(b))


def _parse_dt(value) -> datetime | None:
    """审计里的时间是 str(datetime)，有的带 +00:00、有的用空格——宽松解析成 naive UTC。
    Audit timestamps are str(datetime), with or without +00:00 / 'T'; parse leniently."""
    if isinstance(value, datetime):
        return _naive_utc(value)
    if not isinstance(value, str) or not _DATETIME_RE.match(value.strip()):
        return None
    s = value.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        return _naive_utc(datetime.fromisoformat(s))
    except (ValueError, OverflowError):
        # OverflowError：换算到 UTC 后超出 1–9999 年 / out of range once shifted to UTC
        return None


def _parse_value(value, *, json_always: bool = False):
    """审计 old/new 文本 → 结构化的值：'' → None；JSON（对象 / 数组 / 带引号的字符串 /
    true·false·null）→ 解析；str(bool) → bool；时间 → ISO（…Z）；其余原样字符串。
    json_always：值一定是 json.dumps 写的（setting:* / gamification:*），数字也解析。
    Audit old/new text -> a structured value (see above). json_always is for fields
    always written through json.dumps, where numbers are parsed as well."""
    if value is None:
        return None
    if not isinstance(value, str):
        return value
    s = value.strip()
    if s == "":
        return None
    if json_always or s[0] in "{[\"" or s in ("true", "false", "null"):
        try:
            return json.loads(s)
        except ValueError:
            pass
    if s == "True":
        return True
    if s == "False":
        return False
    dt = _parse_dt(s)
    if dt is not None:
        return _iso(dt)
    return value


def _as_dict(value) -> dict:
    parsed = _parse_value(value)
    return parsed if isinstance(parsed, dict) else {}


def _plan_value(value) -> tuple[str | None, str | None]:
    """'PRO(2026-11-08 12:00:00+00:00)' / 'FREE(None)' / 'PRO(7d)' → (等级, 括号里的内容)。
    Split the "PLAN(inner)" shape payments and trials write."""
    if not value:
        return None, None
    m = _PLAN_VALUE_RE.match(str(value).strip())
    if not m:
        return str(value), None
    inner = m.group(2).strip()
    return m.group(1), (None if inner in ("", "None") else inner)


def _trial_days(inner: str | None) -> int | None:
    if not inner:
        return None
    m = _TRIAL_DAYS_RE.match(inner)
    return int(m.group(1)) if m else None


def _worst_status(statuses: Iterable[str]) -> str:
    """一组子项的总状态：有处理中就是处理中，否则结果未知 > 失败 > 已撤回 > 成功。
    The combined status of children."""
    seen = set(statuses)
    for s in ("pending", "unknown", "fail", "cancelled"):
        if s in seen:
            return s
    return "ok"


def _scrub_for_json(value):
    """params 里只放 JSON 原生类型 / params hold JSON-native types only."""
    if isinstance(value, datetime):
        return _iso(value)
    if isinstance(value, dict):
        return {str(k): _scrub_for_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_scrub_for_json(v) for v in value]
    return value


# ─────────────────────────────────────────────────────────────────────────────
# 游标 / cursor
# ─────────────────────────────────────────────────────────────────────────────
def encode_cursor(state: dict[str, Any]) -> str:
    """{源: [ts, id] | "end" | None} → base64url(JSON)（不带 = 补齐）。
    {source: [ts, id] | "end" | None} -> unpadded base64url(JSON)."""
    out: dict[str, Any] = {}
    for name, value in state.items():
        if isinstance(value, tuple):
            out[name] = [value[0].isoformat(timespec="microseconds"), value[1]]
        else:
            out[name] = value
    raw = json.dumps(out, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def decode_cursor(cursor: str | None, names: Iterable[str]) -> dict[str, Any]:
    """反过来；缺的源当「从头开始」。格式不对一律 FeedError（400）。
    The inverse; a missing source starts from the top. Malformed -> FeedError."""
    state: dict[str, Any] = {n: None for n in names}
    if not cursor:
        return state
    try:
        pad = "=" * (-len(cursor) % 4)
        data = json.loads(base64.urlsafe_b64decode(cursor + pad).decode())
    except (ValueError, binascii.Error, UnicodeDecodeError) as e:
        raise FeedError("游标无效 / invalid cursor") from e
    if not isinstance(data, dict):
        raise FeedError("游标无效 / invalid cursor")
    for name in state:
        value = data.get(name)
        if value is None or value == "end":
            state[name] = value
            continue
        if (
            not isinstance(value, list) or len(value) != 2
            or not isinstance(value[0], str) or not isinstance(value[1], str)
            # id 原样进 keyset 元组：带 NUL / 孤立代理在 Postgres 上是 500（见 _bad_text）
            # The id goes straight into the keyset tuple: NUL / lone surrogates would 500
            or _bad_text(value[0]) or _bad_text(value[1])
        ):
            raise FeedError("游标无效 / invalid cursor")
        try:
            # 换算到 UTC 也放在 try 里：偏移把日期推出 1–9999 年时是 OverflowError
            # The UTC shift stays inside the try: an offset pushing the date out of
            # years 1-9999 raises OverflowError, not ValueError
            ts = _naive_utc(datetime.fromisoformat(value[0]))
        except (ValueError, OverflowError) as e:
            raise FeedError("游标无效 / invalid cursor") from e
        state[name] = (ts, value[1])
    return state


def parse_time(value: str | None, name: str) -> datetime | None:
    """since / until：ISO（UTC，带不带 Z 都行；不带时区按 UTC）→ naive UTC。
    ISO (UTC; Z optional; naive taken as UTC) -> naive UTC."""
    if value is None or str(value).strip() == "":
        return None
    s = str(value).strip()
    if s.endswith("Z") or s.endswith("z"):
        s = s[:-1] + "+00:00"
    try:
        return _naive_utc(datetime.fromisoformat(s))
    except (ValueError, OverflowError) as e:
        # OverflowError：如 0001-01-01T00:00:00+01:00，换算成 UTC 落到公元 1 年之前——同样是 400
        # OverflowError: e.g. 0001-01-01T00:00:00+01:00 falls before year 1 in UTC — still a 400
        raise FeedError(f"{name} 不是合法的 ISO 时间 / {name} is not an ISO datetime") from e
