"""公布值兜底来源之一：TradingView 公开的财经日历 JSON（2026-12-04）。免费、无需密钥、非官方开放接口。

GET https://economic-calendar.tradingview.com/events?from=…Z&to=…Z&countries=US,CA,…（带 Origin / Referer）。
注意：S&P Global / HCOB 等 PMI 在这里只有日程、没有公布值（授权限制），那部分靠 FXStreet（econ/fxstreet.py）。
匹配逻辑在 econ/matcher.py。阻塞网络调用，调用方放线程池。

Fallback source: TradingView's public economic-calendar JSON (free, no key, unofficial). S&P Global /
HCOB PMIs carry no actuals here (licensing); FXStreet covers those. Matching lives in econ/matcher.py.
"""
import logging
from datetime import datetime, timezone

import httpx

from app.services.econ import matcher

logger = logging.getLogger("prismx.econ")

SRC = "tv"
URL = "https://economic-calendar.tradingview.com/events"
TIMEOUT = httpx.Timeout(20.0, connect=8.0)
HEADERS = {"Origin": "https://www.tradingview.com", "Referer": "https://www.tradingview.com/",
           "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
                         "Chrome/131.0 Safari/537.36"}

# Narwhal 三位代码 → TradingView 两位代码 / Narwhal alpha-3 → TradingView alpha-2
COUNTRY = {"USA": "US", "EMU": "EU", "DEU": "DE", "FRA": "FR", "ITA": "IT", "ESP": "ES", "GBR": "GB",
           "JPN": "JP", "CAN": "CA", "AUS": "AU", "NZL": "NZ", "CHE": "CH", "CHN": "CN"}
_BACK = {v: k for k, v in COUNTRY.items()}


class TradingViewError(Exception):
    pass


def _parse_at(raw) -> datetime | None:
    try:
        dt = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt.astimezone(timezone.utc).replace(tzinfo=None) if dt.tzinfo else dt


def normalize(e: dict) -> dict:
    """一条 TradingView 原始事件 → matcher 的统一格式。/ Raw TradingView event → matcher event."""
    return matcher.make_event(SRC, e.get("title"), _BACK.get(str(e.get("country") or "")), _parse_at(e.get("date")),
                              e.get("actual"), e.get("previous"))


def fetch_events(start: datetime, end: datetime, countries: list[str]) -> list[dict]:
    """[start, end] 内这些国家（三位代码）的事件，已统一格式。/ Normalised events in [start, end]."""
    codes = sorted({COUNTRY[c] for c in countries if c in COUNTRY})
    if not codes:
        return []
    params = {"from": start.strftime("%Y-%m-%dT%H:%M:%S.000Z"), "to": end.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
              "countries": ",".join(codes)}
    try:
        resp = httpx.get(URL, params=params, headers=HEADERS, timeout=TIMEOUT)
    except httpx.HTTPError as exc:
        raise TradingViewError(f"无法连接 TradingView / could not reach TradingView: {exc}") from exc
    if resp.status_code >= 400:
        raise TradingViewError(f"TradingView 返回 {resp.status_code}")
    try:
        data = resp.json()
    except ValueError as exc:
        raise TradingViewError("TradingView 返回的不是 JSON / non-JSON response") from exc
    result = data.get("result") if isinstance(data, dict) else None
    if not isinstance(result, list):
        raise TradingViewError("TradingView 返回格式异常 / unexpected response shape")
    return [normalize(e) for e in result if isinstance(e, dict)]
