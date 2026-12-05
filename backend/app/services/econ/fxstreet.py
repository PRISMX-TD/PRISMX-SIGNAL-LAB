"""公布值兜底来源之二：FXStreet 公开的财经日历 JSON（2026-12-05）。免费、无需密钥、非官方开放接口。

GET https://calendar-api.fxstreet.com/en/api/v1/eventDates/{fromUtc}/{toUtc}（带 Referer），返回数组，每条有
name / countryCode / dateUtc / actual / consensus / previous / revised。TradingView 没有值的 S&P Global /
HCOB / Jibun Bank PMI 这里有；revised 是修正后的前值，匹配时和前值一样算。
匹配逻辑在 econ/matcher.py。阻塞网络调用，调用方放线程池。

Fallback source: FXStreet's public calendar JSON (free, no key, unofficial). Carries the S&P Global /
HCOB / Jibun Bank PMIs TradingView lacks; `revised` (the revised previous) counts as a previous.
"""
import logging
from datetime import datetime, timezone

import httpx

from app.services.econ import matcher

logger = logging.getLogger("prismx.econ")

SRC = "fx"
URL = "https://calendar-api.fxstreet.com/en/api/v1/eventDates/{start}/{end}"
TIMEOUT = httpx.Timeout(25.0, connect=8.0)
HEADERS = {"Referer": "https://www.fxstreet.com/", "Accept": "application/json",
           "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
                         "Chrome/131.0 Safari/537.36"}

# Narwhal 三位代码 → FXStreet 代码 / Narwhal alpha-3 → FXStreet codes
COUNTRY = {"USA": "US", "EMU": "EMU", "DEU": "DE", "FRA": "FR", "ITA": "IT", "ESP": "ES", "GBR": "UK",
           "JPN": "JP", "CAN": "CA", "AUS": "AU", "NZL": "NZ", "CHE": "CH", "CHN": "CN"}
_BACK = {v: k for k, v in COUNTRY.items()}


class FXStreetError(Exception):
    pass


def _parse_at(raw) -> datetime | None:
    try:
        dt = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt.astimezone(timezone.utc).replace(tzinfo=None) if dt.tzinfo else dt


def normalize(e: dict) -> dict:
    """一条 FXStreet 原始事件 → matcher 的统一格式。/ Raw FXStreet event → matcher event."""
    return matcher.make_event(SRC, e.get("name"), _BACK.get(str(e.get("countryCode") or "")),
                              _parse_at(e.get("dateUtc")), e.get("actual"), e.get("previous"), e.get("revised"))


def fetch_events(start: datetime, end: datetime, countries: list[str]) -> list[dict]:
    """[start, end] 内这些国家（三位代码）的事件，已统一格式。FXStreet 不按国家过滤，取回来再筛。
    Normalised events in [start, end] for these countries (FXStreet returns all countries; filtered here)."""
    wanted = {c for c in countries if c in COUNTRY}
    if not wanted:
        return []
    url = URL.format(start=start.strftime("%Y-%m-%dT%H:%M:%SZ"), end=end.strftime("%Y-%m-%dT%H:%M:%SZ"))
    try:
        resp = httpx.get(url, headers=HEADERS, timeout=TIMEOUT)
    except httpx.HTTPError as exc:
        raise FXStreetError(f"无法连接 FXStreet / could not reach FXStreet: {exc}") from exc
    if resp.status_code >= 400:
        raise FXStreetError(f"FXStreet 返回 {resp.status_code}")
    try:
        data = resp.json()
    except ValueError as exc:
        raise FXStreetError("FXStreet 返回的不是 JSON / non-JSON response") from exc
    if not isinstance(data, list):
        raise FXStreetError("FXStreet 返回格式异常 / unexpected response shape")
    out = []
    for e in data:
        if isinstance(e, dict):
            ev = normalize(e)
            if ev["country"] in wanted:
                out.append(ev)
    return out
