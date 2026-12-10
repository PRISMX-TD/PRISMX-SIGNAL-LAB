"""经济数据面的免费数据源（2026-12-10）。全部是公开、允许商用展示的数据，取不到就返回 None，不抛给调用方。

- FRED（圣路易斯联储）：只用美联储 / 财政部自有的系列（公有领域）。第三方版权系列（如 VIXCLS）一律不用。
  一次一个系列（多个 id 一起请求时 FRED 有时回 zip），带 cosd 只取近一年多。
- CFTC 持仓报告（Socrata 公开接口）：美国政府数据。⚠ 2026-12-10 实测生产服务器的 IP 被 CFTC 拦（403），
  本机可以；拿不到时这个因子显示「暂缺」，不影响其它因子。
- GDELT：全球新闻库，条款允许商用，需注明 GDELT 并附链接；限速每 5 秒 1 次，我们每小时只查 1 次。

阻塞网络调用，调用方放线程池。

Free, display-safe sources: FRED (Fed / Treasury-owned series only), CFTC COT (blocked from the prod IP
as of 2026-12-10, so it may be missing), GDELT (commercial use allowed with attribution). Failures return
None. Blocking; run in a thread pool.
"""
import csv
import io
import logging
from datetime import date, datetime, timedelta

import httpx

logger = logging.getLogger("prismx.fundamentals")

TIMEOUT = httpx.Timeout(25.0, connect=8.0)
UA = {"User-Agent": "Mozilla/5.0 (compatible; signallab-fundamentals/1.0; +https://prismxsignallab.com)"}

FRED_URL = "https://fred.stlouisfed.org/graph/fredgraph.csv"
# 用到的 FRED 系列（全部是美联储 / 财政部数据）/ FRED series used (all Fed / Treasury data)
FRED_SERIES = {
    "DFII10": "10 年期实际利率（TIPS）/ 10Y real yield",
    "DGS10": "10 年期美债收益率 / 10Y Treasury yield",
    "DGS2": "2 年期美债收益率 / 2Y Treasury yield",
    "DFEDTARU": "联邦基金目标利率上限 / Fed funds target upper bound",
    "T10YIE": "10 年期盈亏平衡通胀率 / 10Y breakeven inflation",
    "STLFSI4": "圣路易斯联储金融压力指数 / St. Louis Fed Financial Stress Index",
}

CFTC_URL = "https://publicreporting.cftc.gov/resource/6dca-aqww.json"
CFTC_CODES = {"XAUUSD": "088691", "XAGUSD": "084691"}   # COMEX 黄金 / 白银 / COMEX gold / silver

GDELT_URL = "https://api.gdeltproject.org/api/v2/doc/doc"
GDELT_QUERY = "(war OR sanctions OR missile OR airstrike OR invasion) sourcelang:english"


def _get(url: str, params: dict) -> httpx.Response | None:
    try:
        resp = httpx.get(url, params=params, headers=UA, timeout=TIMEOUT, follow_redirects=True)
    except httpx.HTTPError as exc:
        logger.warning("fundamentals source %s unreachable: %s", url, exc)
        return None
    if resp.status_code != 200:
        logger.warning("fundamentals source %s returned %s", url, resp.status_code)
        return None
    return resp


def fred_series(series_id: str, since: date) -> list[tuple[str, float]] | None:
    """[(日期, 值)]，按日期升序，空值跳过。/ [(date, value)] ascending, blanks skipped."""
    resp = _get(FRED_URL, {"id": series_id, "cosd": since.isoformat()})
    if resp is None or not resp.text.startswith("observation_date"):
        return None
    out: list[tuple[str, float]] = []
    for row in csv.reader(io.StringIO(resp.text)):
        if len(row) < 2 or row[0] == "observation_date":
            continue
        try:
            out.append((row[0], float(row[1])))
        except ValueError:
            continue
    return out or None


def fred_all(today: date) -> dict[str, list[tuple[str, float]]]:
    since = today - timedelta(days=400)
    out = {}
    for sid in FRED_SERIES:
        s = fred_series(sid, since)
        if s:
            out[sid] = s
    return out


def cftc_cot(code: str, weeks: int = 53) -> list[dict] | None:
    """近一年每周的非商业（投机）多空与总持仓，按日期升序。/ Weekly non-commercial positions, ascending."""
    resp = _get(CFTC_URL, {
        "$where": f"cftc_contract_market_code='{code}'",
        "$order": "report_date_as_yyyy_mm_dd DESC",
        "$limit": str(weeks),
        "$select": "report_date_as_yyyy_mm_dd,open_interest_all,noncomm_positions_long_all,noncomm_positions_short_all",
    })
    if resp is None:
        return None
    try:
        rows = resp.json()
    except ValueError:
        return None
    out = []
    for r in rows if isinstance(rows, list) else []:
        try:
            out.append({"date": str(r["report_date_as_yyyy_mm_dd"])[:10], "oi": float(r["open_interest_all"]),
                        "long": float(r["noncomm_positions_long_all"]), "short": float(r["noncomm_positions_short_all"])})
        except (KeyError, TypeError, ValueError):
            continue
    out.sort(key=lambda x: x["date"])
    return out or None


def gdelt_geo() -> list[tuple[str, float]] | None:
    """近 60 天每天的「战争 / 制裁 / 冲突」报道占比（GDELT Volume Intensity）。/ Daily conflict-news intensity."""
    resp = _get(GDELT_URL, {"query": GDELT_QUERY, "mode": "timelinevol", "timespan": "60d", "format": "json"})
    if resp is None:
        return None
    try:
        data = resp.json()
    except ValueError:   # 被限速时回的是一段文字 / rate-limited replies are plain text
        return None
    try:
        points = data["timeline"][0]["data"]
        return [(str(p["date"])[:8], float(p["value"])) for p in points] or None
    except (KeyError, IndexError, TypeError, ValueError):
        return None


def utc_today() -> date:
    return datetime.utcnow().date()
