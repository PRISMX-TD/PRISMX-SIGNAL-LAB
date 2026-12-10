"""经济数据面的免费数据源（2026-12-10）。全部是公开、允许商用展示的数据，取不到就返回 None，不抛给调用方。

- FRED（圣路易斯联储）：只用美联储 / 财政部自有的系列（公有领域）。第三方版权系列（如 VIXCLS）一律不用。
  一次一个系列（多个 id 一起请求时 FRED 有时回 zip），带 cosd 只取近一年多。
- CFTC 持仓报告：美国政府数据。用 CFTC 官网的年度历史包 deacot{年}.zip（传统报告，期货口径），不用
  publicreporting.cftc.gov 的 Socrata 接口——2026-12-10 实测那个接口对生产服务器 IP 一律 403；年度包
  要带浏览器样式的 User-Agent，否则同样 403。每周五更新，包里有当年每一周。
- GDELT：全球新闻事件库，条款允许商用，需注明 GDELT 并附链接。不用 api.gdeltproject.org 的查询接口
  （2026-12-10 实测对生产 IP 连续 429），改读原始 15 分钟事件文件（data.gdeltproject.org，每个约 60 KB，
  无限速）：统计「实质冲突」（QuadClass = 4：攻击、战斗、大规模暴力、封锁制裁等）占全部事件的比例。

阻塞网络调用，调用方放线程池。

Free, display-safe sources: FRED (Fed / Treasury-owned series only); CFTC COT from the yearly history zips
on cftc.gov (the Socrata API 403s the prod IP; the zips need a browser-like User-Agent); GDELT raw
15-minute event files (the DOC API 429s the prod IP) — share of "material conflict" events (QuadClass 4).
Failures return None. Blocking; run in a thread pool.
"""
import csv
import io
import logging
import zipfile
from datetime import date, datetime, timedelta

import httpx

logger = logging.getLogger("prismx.fundamentals")

TIMEOUT = httpx.Timeout(30.0, connect=8.0)
UA = {"User-Agent": "Mozilla/5.0 (compatible; signallab-fundamentals/1.0; +https://prismxsignallab.com)"}
# CFTC 官网对非浏览器 UA 回 403 / cftc.gov 403s non-browser user agents
BROWSER_UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
                            "Chrome/120.0 Safari/537.36"}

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

CFTC_ZIP_URL = "https://www.cftc.gov/files/dea/history/deacot{year}.zip"
CFTC_CODES = {"XAUUSD": "088691", "XAGUSD": "084691"}   # COMEX 黄金 / 白银 / COMEX gold / silver
# annual.txt 的列名 / column names in annual.txt
_COT_COLS = {"code": "CFTC Contract Market Code", "date": "As of Date in Form YYYY-MM-DD",
             "oi": "Open Interest (All)", "long": "Noncommercial Positions-Long (All)",
             "short": "Noncommercial Positions-Short (All)"}

GDELT_FILE_URL = "https://data.gdeltproject.org/gdeltv2/{stamp}.export.CSV.zip"
_GDELT_QUAD_COL = 29          # QuadClass：1 口头合作 2 实质合作 3 口头冲突 4 实质冲突 / 4 = material conflict
_GDELT_MIN_COLS = 30


def _get(url: str, params: dict | None = None, headers: dict | None = None) -> httpx.Response | None:
    try:
        resp = httpx.get(url, params=params, headers=headers or UA, timeout=TIMEOUT, follow_redirects=True)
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


# ---- CFTC ----

def parse_cot_annual(text: str, codes: set[str]) -> dict[str, list[dict]]:
    """解析年度包里的 annual.txt，按合约代码分组。/ Parse annual.txt, grouped by contract code."""
    reader = csv.DictReader(io.StringIO(text))
    if reader.fieldnames:
        reader.fieldnames = [f.strip() for f in reader.fieldnames]
    out: dict[str, list[dict]] = {c: [] for c in codes}
    for r in reader:
        code = (r.get(_COT_COLS["code"]) or "").strip()
        if code not in out:
            continue
        try:
            out[code].append({"date": (r.get(_COT_COLS["date"]) or "").strip()[:10],
                              "oi": float(r[_COT_COLS["oi"]]), "long": float(r[_COT_COLS["long"]]),
                              "short": float(r[_COT_COLS["short"]])})
        except (KeyError, TypeError, ValueError):
            continue
    return out


def _cot_year(year: int, codes: set[str]) -> dict[str, list[dict]] | None:
    resp = _get(CFTC_ZIP_URL.format(year=year), headers=BROWSER_UA)
    if resp is None:
        return None
    try:
        with zipfile.ZipFile(io.BytesIO(resp.content)) as z:
            name = next((n for n in z.namelist() if n.lower().endswith(".txt")), None)
            if name is None:
                return None
            text = z.read(name).decode("latin-1")
    except (zipfile.BadZipFile, KeyError, OSError) as exc:
        logger.warning("CFTC zip %s unreadable: %s", year, exc)
        return None
    return parse_cot_annual(text, codes)


def cftc_cot_all(today: date, weeks: int = 53) -> dict[str, list[dict]] | None:
    """黄金、白银近一年每周的投机多空与总持仓（今年 + 去年两个包），按日期升序。键是平台品种名。
    Weekly speculative positions for gold and silver over ~1 year (this year's and last year's zips)."""
    codes = set(CFTC_CODES.values())
    merged: dict[str, dict[str, dict]] = {c: {} for c in codes}
    got = False
    for year in (today.year - 1, today.year):
        part = _cot_year(year, codes)
        if part is None:
            continue
        got = True
        for code, rows in part.items():
            for r in rows:
                merged[code][r["date"]] = r
    if not got:
        return None
    out = {}
    for sym, code in CFTC_CODES.items():
        rows = [merged[code][d] for d in sorted(merged[code])][-weeks:]
        if rows:
            out[sym] = rows
    return out or None


# ---- GDELT ----

def gdelt_slot(stamp: str) -> tuple[int, int] | None:
    """一个 15 分钟事件文件里的（实质冲突事件数，全部事件数）。stamp 形如 20261210120000。
    (material-conflict events, all events) in one 15-minute file."""
    resp = _get(GDELT_FILE_URL.format(stamp=stamp))
    if resp is None:
        return None
    try:
        with zipfile.ZipFile(io.BytesIO(resp.content)) as z:
            text = z.read(z.namelist()[0]).decode("utf-8", errors="replace")
    except (zipfile.BadZipFile, IndexError, KeyError, OSError) as exc:
        logger.warning("GDELT file %s unreadable: %s", stamp, exc)
        return None
    return count_conflict(text)


def count_conflict(text: str) -> tuple[int, int] | None:
    conflict = total = 0
    for line in text.splitlines():
        cols = line.split("\t")
        if len(cols) < _GDELT_MIN_COLS:
            continue
        total += 1
        if cols[_GDELT_QUAD_COL].strip() == "4":
            conflict += 1
    return (conflict, total) if total else None


def utc_today() -> date:
    return datetime.utcnow().date()
