"""公布值兜底的匹配引擎（2026-12-05）：给 Narwhal 缺的一项指标，在免费来源（TradingView、FXStreet）的事件里
找对应的那一条。只用标准库，审计脚本可以单独加载它。

事件统一成：{"src", "title", "key", "country"（三位码）, "at"（naive UTC）, "actual", "previous", "revised"}；
key = 标题分词排序后拼起来，作为「学到的对应关系」的键（不受 Prel / Final 之类后缀影响）。

匹配分两步，宁可漏不可错：
1. **学到的对应关系优先**（learned：{"国家|measure": ["src|key", ...]}）。Narwhal 每次给出公布值时，
   在同一时刻找数值相同、名字相近（或前值一致）、且唯一的那条，记下来（learn）。下次 Narwhal 缺值就按它直接取。
2. 没学到时按名字：重合度 ≥ 0.75、最佳候选唯一、前值一致（前值或修正后的前值）优先；前值不一致时只在
   标题没有多余词且差在修正幅度内才收；两边都没前值时只收名字完全一致的百分比 / 指数。
两个来源都给出值时必须一致，不一致就不填（reason = "conflict"）。

Matching engine for the actuals fallback. Pure standard library so the audit script can load it.
Events are normalised across sources; a learned mapping (built whenever Narwhal publishes and a
source carries the same figure) takes priority over name heuristics; when two sources both answer
they must agree.
"""
import re
from datetime import datetime, timedelta

TIME_TOLERANCE = timedelta(minutes=10)
MIN_SCORE = 0.75
PREV_TOLERANCE = 0.005
# 前值修正容差：相对差 ≤ 20%；百分比类再要求绝对差 ≤ 0.3 个百分点
# Revision tolerance: relative ≤ 20 %; percent figures also within 0.3 points
REVISION_TOLERANCE = 0.2
PERCENT_REVISION_ABS = 0.3
LEARN_MIN_SCORE = 0.5
MAX_KEYS_PER_MEASURE = 6
GENERIC_KEYS = 2

_SYN = {"mm": "mom", "yy": "yoy", "qq": "qoq", "n": "services", "mfg": "manufacturing", "idx": "index",
        "unemp": "unemployment", "svcs": "services", "comp": "composite"}
_DROP = {"final", "prelim", "preliminary", "prel", "flash", "advance", "adv", "sa", "nsa", "the", "of", "and",
         "s", "a", "r", "index", "rate", "change", "total", "est", "estimate", "2nd", "3rd", "1st", "second",
         "third", "first", "us", "in", "for", "to"}
# 出处词：来源标题常带（「Michigan …」「HCOB …」「S&P Global …」），我们的名字里没有时不算多出来的词
# Source / publisher words; not counted as extra when our name lacks them
# 只放「不区分指标」的出版方词；ISM / ADP / Ivey / ZEW 这类本身就是指标名的一部分，不能忽略
# Only publisher words that never tell indicators apart; ISM / ADP / Ivey / ZEW are part of the name
_NOISE = {"michigan", "umich", "hcob", "jibun", "bank", "global", "p", "caixin", "ratingdog"}


# 央行主利率的各种叫法统一成「policy」：我们的 measure 叫 policy_rate / bank_rate / cash_rate，来源标题叫
# 「SNB Interest Rate Decision」「RBA Cash Rate」——不统一的话一个词都对不上，既匹配不到也学不到（2026-12-10）。
# 存款便利利率、边际借贷利率是另外的指标，不并进来。
# Every name for a central bank's headline rate becomes "policy" (our policy_rate / bank_rate / cash_rate vs
# source titles like "SNB Interest Rate Decision"); deposit-facility / marginal-lending rates stay separate.
_POLICY_RE = re.compile(r"\b(?:interest[\s_-]+rate[\s_-]+decision|rate[\s_-]+decision|policy[\s_-]+rate|"
                        r"cash[\s_-]+rate|bank[\s_-]+rate)(?![\s_-]*(?:statement|"
                        r"projection|outlook|expectation|swap|differential))")
_CB_NAMES = {"snb", "rba", "rbnz", "boc", "boe", "boj", "ecb", "fed", "fomc", "pboc", "decision"}


# 同义说法（2026-12-10 重放审计后加）：「Consumer Price Index / Inflation Rate」都是 CPI；「Growth Rate」不区分指标；
# 「core core」（日本剔除食品能源）与「Final Consumption」（含政府）是独立指标，合成一个词，不能被拆开或丢掉。
# Synonyms added after the replay audit: consumer price index / inflation rate = cpi; "growth" is filler;
# "core core" and "final consumption" are distinct indicators, fused into one token so they can't be lost.
_PHRASES = ((re.compile(r"\bcore[\s_-]+core\b"), " corecore "),
            (re.compile(r"\bfinal[\s_-]+consumption\b"), " finalconsumption "),
            (re.compile(r"\bconsumer[\s_-]+price[\s_-]+index\b|\bconsumer[\s_-]+prices?\b"), " cpi "),
            (re.compile(r"\binflation[\s_-]+rate\b"), " cpi "))
# 限定词：来源标题多出这些词而我们的名字里没有，就一定是另一个指标（「核心」「剔除…」「销售」「4 周均值」…），
# 不管前值是否碰巧一致都不收。
# Qualifiers: a source title carrying one of these that our name lacks is a different indicator, whatever the
# previous value says.
_QUALIFIERS = {"core", "corecore", "ex", "excl", "excluding", "less", "sales", "average", "finalconsumption",
               "trimmed", "median", "weighted", "underlying", "goods", "services", "manufacturing", "private",
               "government", "nonfarm", "ppi", "import", "export", "cpi", "pce", "deflator", "chain", "real",
               "nominal", "harmonised", "hicp"}
_PERIODS = {"mom", "yoy", "qoq", "annualized"}


def tokens(text: str | None) -> set[str]:
    # 下划线先换空格，词组规则的 \b 才认得出 measure 里的词 / underscores → spaces so \b sees measure words
    text = re.sub(r"(\d+)[\s-]*years?\b", r"\1y", (text or "").lower().replace("_", " "))   # 「5 Year」→ 5y
    text = _POLICY_RE.sub(" policy ", text)
    for rx, rep_ in _PHRASES:
        text = rx.sub(rep_, text)
    text = text.replace("m/m", " mm ").replace("y/y", " yy ").replace("q/q", " qq ")
    text = text.replace("non-manufacturing", "services").replace("s&p", " ")
    out = {_SYN.get(w, w) for w in re.split(r"[^a-z0-9]+", text) if w}
    return {w for w in out if w not in _DROP and w != "growth"}


def _legacy_tokens(text: str | None) -> set[str]:
    """学到的对应表的键沿用最初的分词，改进匹配规则不会让已学到的 356 条失效。
    Learned-map keys keep the original tokenisation so matching improvements don't orphan learned entries."""
    text = re.sub(r"(\d+)[\s-]*years?\b", r"\1y", (text or "").lower())
    text = text.replace("m/m", " mm ").replace("y/y", " yy ").replace("q/q", " qq ")
    text = text.replace("non-manufacturing", "services").replace("s&p", " ")
    out = {_SYN.get(w, w) for w in re.split(r"[^a-z0-9]+", text) if w}
    return {w for w in out if w not in _DROP}


def title_key(title: str | None) -> str:
    return " ".join(sorted(_legacy_tokens(title)))


def num(x) -> float | None:
    if x is None or x == "" or isinstance(x, bool):
        return None
    try:
        return float(str(x).replace(",", "").rstrip("%"))
    except ValueError:
        return None


def same(a: float, b: float) -> bool:
    return abs(a - b) <= max(abs(a), abs(b), 1e-9) * PREV_TOLERANCE + 1e-9


def revision(a: float, b: float, unit: str | None = None) -> bool:
    diff = abs(a - b)
    if diff > max(abs(a), abs(b)) * REVISION_TOLERANCE + 1e-9:
        return False
    return unit != "percent" or diff <= PERCENT_REVISION_ABS + 1e-9


def fmt(x: float) -> str:
    s = f"{x:.6f}".rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


def make_event(src: str, title, country: str | None, at: datetime | None, actual, previous, revised=None) -> dict:
    return {"src": src, "title": str(title or ""), "key": title_key(title), "country": country, "at": at,
            "actual": num(actual), "previous": num(previous), "revised": num(revised)}


def _prev_ok(ours: float | None, e: dict) -> bool:
    if ours is None:
        return False
    return any(p is not None and same(ours, p) for p in (e["previous"], e["revised"]))


def _their_prev(e: dict) -> float | None:
    return e["revised"] if e["revised"] is not None else e["previous"]


def _score(measure_tokens: set[str], e: dict, veto: bool = True) -> tuple[float, int]:
    want = set(measure_tokens)
    have = tokens(e["title"])
    # 「1y」：一年期标题常不写年份 / one-year titles often carry no year
    if "1y" in want and not any(re.fullmatch(r"\d+y", w) for w in have):
        want.discard("1y")
    have = have - (_NOISE - want)
    if "policy" in want:
        have = have - (_CB_NAMES - want)   # 央行简称不算多出来的词 / bank acronyms aren't extra words
    if not want or not have:
        return 0.0, 99
    extra = have - want
    # 多出限定词、或周期不同（月率 vs 年率）→ 另一个指标 / extra qualifier or a different period → other indicator
    # 学习时不否决：那边要求同一时刻、数值相同且唯一，本身就够严 / learning skips the veto (same moment + same value + unique)
    if veto and (extra & _QUALIFIERS or ((have & _PERIODS) and (want & _PERIODS) and not (have & want & _PERIODS))):
        return 0.0, 99
    return len(want & have) / len(want), len(have - want)


def _near(country: str, at: datetime, events: list[dict], src: str) -> list[dict]:
    return [e for e in events if e["src"] == src and e["country"] == country and e["actual"] is not None
            and e["at"] is not None and abs(e["at"] - at) <= TIME_TOLERANCE]


def _match_source(country, at, value, events, src, learned_keys) -> tuple[float | None, str]:
    cands = _near(country, at, events, src)
    if not cands:
        return None, "no_event"
    unit = value.get("unit") or ""
    ours_prev = num(value.get("previous"))
    # 1. 学到的对应关系 / learned mapping
    # 同一来源学到 3 个以上不同标题的（如各期限国债拍卖都叫 bid_to_cover），说明名字通用，不用学到的
    # A measure learned against 3+ titles in one source is generic (e.g. every auction's bid_to_cover)
    mine = [k for k in learned_keys if k.startswith(src + "|")]
    hits = [e for e in cands if f"{src}|{e['key']}" in learned_keys] if len(mine) <= GENERIC_KEYS else []
    if hits:
        vals = {fmt(e["actual"]) for e in hits}
        if len(vals) > 1:
            return None, "ambiguous"
        e = hits[0]
        tp = _their_prev(e)
        if ours_prev is not None and tp is not None and not (_prev_ok(ours_prev, e) or revision(ours_prev, tp, unit)):
            return None, "prev_mismatch"
        return e["actual"], "learned"
    # 2. 按名字 / by name
    want = tokens(value.get("measure"))
    if not want:
        return None, "no_candidate"
    ranked = []
    for e in cands:
        score, extra = _score(want, e)
        if score < MIN_SCORE:
            continue
        ranked.append(((_prev_ok(ours_prev, e), score, -extra), e, score, extra))
    if not ranked:
        return None, "no_candidate"
    ranked.sort(key=lambda t: t[0], reverse=True)
    if len(ranked) > 1 and ranked[1][0] == ranked[0][0] and not same(ranked[1][1]["actual"], ranked[0][1]["actual"]):
        return None, "ambiguous"
    key, e, score, extra = ranked[0]
    tp = _their_prev(e)
    if key[0]:
        return e["actual"], "name_prev"
    if ours_prev is not None and tp is not None:
        if extra == 0 and revision(ours_prev, tp, unit):
            return e["actual"], "name_revised"
        return None, "prev_mismatch"
    if score == 1.0 and extra == 0 and unit in ("percent", "index"):
        return e["actual"], "name_exact"
    return None, "no_previous"


# 量级换算（2026-12-10 重放审计）：来源常把「千」写成「百万」（JOLTS 7.739 对我们 7739，新屋销售 0.701 对 701），
# 前值核对因此失败、一直补不上。只对非百分比 / 指数 / 比率的项，且只在「换算后前值对得上」时才换算。
# Scale fix: sources often quote thousands as millions (JOLTS 7.739 vs our 7739). Only for non-percent figures,
# and only when the scaled previous matches ours.
_SCALES = (1000.0, 0.001, 1e6, 1e-6)
_NO_SCALE_UNITS = {"percent", "index", "ratio", "points"}


def rescale(events: list[dict], value: dict) -> list[dict]:
    ours = num(value.get("previous"))
    if ours is None or ours == 0 or (value.get("unit") or "") in _NO_SCALE_UNITS:
        return events
    out = []
    for e in events:
        tp = [p for p in (e.get("previous"), e.get("revised")) if p is not None]
        if e.get("actual") is None or not tp or any(same(ours, p) for p in tp):
            out.append(e)
            continue
        f = next((f for f in _SCALES if any(same(ours, p * f) for p in tp)), None)
        if f is None:
            out.append(e)
            continue
        out.append({**e, **{k: (e[k] * f if e.get(k) is not None else None) for k in ("actual", "previous", "revised")}})
    return out


REASON_ORDER = ("conflict", "prev_mismatch", "ambiguous", "no_previous", "no_candidate", "no_event")


def match(country: str, at: datetime, value: dict, events: list[dict],
          learned: dict | None = None) -> tuple[str | None, str, list[str]]:
    """返回 (公布值或 None, 原因, 采用的来源)。/ Returns (actual or None, reason, sources used)."""
    keys = set((learned or {}).get(f"{country}|{value.get('measure')}", []))
    events = rescale(events, value)
    results: dict[str, float] = {}
    reasons: list[str] = []
    how: list[str] = []
    for src in sorted({e["src"] for e in events}):
        v, why = _match_source(country, at, value, events, src, keys)
        if v is None:
            reasons.append(why)
        else:
            results[src] = v
            how.append(why)
    if not results:
        return None, next((r for r in REASON_ORDER if r in reasons), "no_event"), []
    vals = list(results.values())
    if any(not same(vals[0], v) for v in vals[1:]):
        return None, "conflict", sorted(results)
    if len(results) > 1:
        return fmt(vals[0]), "agree", sorted(results)
    return fmt(vals[0]), how[0], sorted(results)


def learn(country: str, at: datetime, value: dict, events: list[dict]) -> list[str]:
    """Narwhal 给出了公布值：在每个来源里找同一时刻、数值相同、名字相近（≥ 0.5）或前值一致、且唯一的那条，
    返回要记下的键 ["src|key", ...]。
    Narwhal published a figure: per source, the unique same-moment event with the same actual and a
    similar name (≥ 0.5) or agreeing previous becomes a learned key."""
    actual = num(value.get("actual"))
    want = tokens(value.get("measure"))
    if actual is None or not want:
        return []
    ours_prev = num(value.get("previous"))
    out = []
    for src in sorted({e["src"] for e in events}):
        hits = []
        for e in _near(country, at, events, src):
            if not same(e["actual"], actual):
                continue
            score, _ = _score(want, e, veto=False)
            if score <= 0:
                continue
            if score >= LEARN_MIN_SCORE or _prev_ok(ours_prev, e):
                hits.append(e)
        if len({e["key"] for e in hits}) == 1:
            out.append(f"{src}|{hits[0]['key']}")
    return out


def merge_learned(base: dict, key: str, new_keys: list[str]) -> bool:
    """把新学到的键并进对应表，返回有没有变化。/ Merge newly learned keys; returns whether anything changed."""
    if not new_keys:
        return False
    cur = list(base.get(key, []))
    changed = False
    for k in new_keys:
        if k not in cur:
            cur.append(k)
            changed = True
    if changed:
        base[key] = cur[-MAX_KEYS_PER_MEASURE:]
    return changed
