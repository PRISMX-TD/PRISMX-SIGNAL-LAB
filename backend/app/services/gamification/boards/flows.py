"""出入金流水与当时本金 / cash flows and capital at a point in time"""
import json
import math
from bisect import bisect_right
from collections import defaultdict
from datetime import datetime

from app.models import ClosedTrade
from .baselines import _aware


# ---- 出入金流水与「当时本金」 / cash flows and capital-at-time ---------------------
#
# 2026-09-06 之前分母是「基线 + 期内全部入金」，出金一律不减。对出金的人不公平
# （出掉大半资金后继续赚，收益率被大分母压低），但改成「出金直接减分母」会开一个
# 洞：先赚 1000 再把 9000 提走，分母从 10000 变 1000，同一笔利润的收益率从 10%
# 变 100%。所以分母不再是一个数，而是**每一笔仓位各算各的**：
#   这笔仓位的本金 = max(开仓那一刻账户里的钱, 平仓那一刻账户里的钱)
#   收益率 = Σ 每笔盈亏 ÷ 该笔本金
# 「钱只要在开仓或平仓任一时刻在账户里，就算这笔的本金」——赚完再提走，本金按提走
# 前算，放大不了；提走后再交易，本金按提走后算，不再被压低；交易中途入金，本金按
# 入金后算，与原来「入金摊薄」的保守方向一致。没有出入金时公式与原来完全相同
# （Σp ÷ D）。
# 流水记在基线行的 flows（JSON [[iso 时刻, 金额], ...]），`adjust` 仍是流水总和，
# rev 15 之前只有 adjust 没流水的旧行按「全程生效」处理（capital_at 里的 residue）。
#
# Before 2026-09-06 the denominator was baseline + all deposits, withdrawals
# ignored. Subtracting withdrawals naively opens a hole (earn 1000 on 10000,
# withdraw 9000, the same profit now reads 100%). So each position gets its own
# denominator: max(capital when it opened, capital when it closed) — money counts
# as this position's capital if it was in the account at either moment. Earn-then-
# withdraw can't inflate; withdraw-then-trade is no longer deflated; deposit mid-
# trade keeps the old dilute-conservatively direction. With no flows the formula
# reduces to the old Σp ÷ D exactly. Flows live on the baseline row as JSON;
# `adjust` stays their running sum, and legacy rows with adjust but no flows are
# treated as "in effect for the whole period" (the residue term in capital_at).

def _flow_items(b) -> list[tuple[datetime, float, dict | None]]:
    """基线行的出入金流水（含每条的对账元数据），按时间升序；坏 JSON 当作没有流水（不抛）。

    每条是 [时刻, 金额] 或 [时刻, 金额, 元数据]。元数据（2026-10-26 起新记的流水才有）是
    _reverse_flows 判断「这笔能不能原地冲回」用的，见那里的说明：
      at  记账的那一轮对账时刻；r 那一刻已入库、平仓时刻不晚于 at 的已实现盈亏；
      e   记账那一轮里由平仓行先到、余额没跟上解释得了的金额；
      w   那一轮的起点；op 补记的「一进一出」对应的券商成交号（只有这一项，不能冲回）；
      late（只有比赛）拖过 FLOW_ARTIFACT_WINDOW 才被冲回的金额——留作资金进出的证据。
    Flow entries with their reconcile metadata, oldest first; bad JSON reads as none.
    Each is [time, amount] or [time, amount, meta]; see _reverse_flows for the meta."""
    raw = getattr(b, "flows", None)
    if not raw:
        return []
    try:
        items = json.loads(raw)
        out = []
        for it in items:
            t, a = it[0], it[1]
            meta = it[2] if len(it) > 2 and isinstance(it[2], dict) else None
            out.append((_aware(datetime.fromisoformat(t)), float(a), meta))
    except (ValueError, TypeError, IndexError, KeyError):
        return []
    out.sort(key=lambda x: x[0])
    return out


def _flows(b) -> list[tuple[datetime, float]]:
    """基线行的出入金流水 [(时刻, 金额)]，按时间升序；坏 JSON 当作没有流水（不抛）。"""
    return [(t, a) for t, a, _m in _flow_items(b)]


def _dump_flow_items(items) -> str:
    return json.dumps([[t.isoformat(), a] + ([m] if m else []) for t, a, m in items])


def _append_flow(b, at: datetime, amount: float, meta: dict | None = None) -> None:
    items = _flow_items(b)
    items.append((_aware(at), float(amount), meta))
    b.flows = _dump_flow_items(items)


def peak_flow_deviation(b) -> float:
    """期内任一时刻「入金本金偏离基线」的最大绝对值（含无时间信息的旧 adjust 残差）。
    入金后又全部出金，net adjust 回到 0，这个数仍是那笔入金——比赛的资金进出标黄用它，
    不只看期末的净额（2026-10-26 审计）。
    The largest |capital − baseline| at any instant from recorded flows (legacy residue
    included). A deposit later withdrawn nets adjust back to 0 but still shows here."""
    flows = _flows(b)
    residue = float(b.adjust or 0.0) - sum(a for _, a in flows)
    run, peak = residue, abs(residue)
    for _t, a in flows:
        run += a
        peak = max(peak, abs(run))
    return peak


def ticketed_deposits(b) -> float:
    """按券商成交号补记的入金合计（余额差里看不出来的那些）。/ Deposits booked by broker ticket."""
    return sum(a for _t, a, m in _flow_items(b) if a > 0 and m and m.get("op") is not None)


def late_reversed_total(b) -> float:
    """比赛基线行上「拖得太久才被冲回」的流水合计（见 _reverse_flows 的 late）。"""
    return sum(float(m.get("late") or 0.0) for _t, _a, m in _flow_items(b) if m)


def capital_at(b, t: datetime) -> float:
    """t 时刻账户里的本金：基线 + 在 t 之前（含）发生的流水 + 无时间信息的残差。
    残差 = adjust − 流水总和，只有 rev 15 之前记的入金会落在这里，按全程生效。"""
    flows = _flows(b)
    residue = float(b.adjust or 0.0) - sum(a for _, a in flows)
    t = _aware(t)
    return float(b.baseline) + residue + sum(a for at, a in flows if at <= t)


# 本金门槛比较的容差。比赛可以把上下限设成同一个数（「只收 1000 USD 的账户」），
# 这时本金必须"等于"它——而本金是基线加一串浮点流水算出来的，1000 可能变成
# 999.9999999999 或 1000.0000000001。差这一点就整行掉榜显然不对；0.005 是半美分，
# 余额本身只精确到分，所以不会放进任何真正超限的账户。
# Tolerance for the capital gates. A competition may set floor == ceiling ("1000
# USD accounts only"), and capital is a baseline plus float flows, so 1000 can come
# out as 999.9999999999. Half a cent: balances are only exact to the cent, so this
# never admits a genuinely out-of-range account.
BASELINE_EPS = 0.005


def baseline_in_range(capital: float, min_baseline: float, max_baseline: float | None) -> bool:
    """本金是否落在 [min, max]（max 为 None = 不设上限），两端各带 BASELINE_EPS 容差。
    报名闸与计分闸共用这一个函数，两边的口径不会分叉。
    Whether capital lies in [min, max] (max None = no ceiling), with BASELINE_EPS
    slack at both ends. Shared by the signup gate and scoring so they can't diverge."""
    if capital < min_baseline - BASELINE_EPS:
        return False
    return max_baseline is None or capital <= max_baseline + BASELINE_EPS


def _profit_first_capital(b, resolved):
    """返回 t -> 本金 的函数，与 capital_at 相同，只是每笔出金先抵本期已平仓（平仓时刻不晚于
    出金时刻）的累计盈利、超出部分才减本金；被前面出金抵掉的盈利不能重复用。累计为亏损时
    不抵（出金整笔减本金，与以前相同）。见 position_capitals ④。
    Like capital_at, but each withdrawal first consumes this period's realized profit
    (positions closed by then, not already consumed); only the excess reduces principal."""
    flows = _flows(b)
    base = float(b.baseline) + float(b.adjust or 0.0) - sum(a for _, a in flows)
    # 拍起始余额之前平掉的，盈亏已经在 baseline 里，不再拿来抵出金。
    # P/L closed before the snapshot is already inside the baseline.
    taken = _aware(getattr(b, "taken_at", None))
    events = sorted((_aware(c), p) for _o, c, p in resolved
                    if math.isfinite(p) and (taken is None or _aware(c) >= taken))
    eff: list[tuple[datetime, float]] = []
    cum = consumed = 0.0
    k = 0
    for at, a in flows:
        while k < len(events) and events[k][0] <= at:
            cum += events[k][1]
            k += 1
        if a < 0:
            use = min(max(0.0, cum - consumed), -a)
            consumed += use
            a += use
        eff.append((at, a))
    times = [t for t, _a in eff]
    prefix = [0.0]
    for _t, a in eff:
        prefix.append(prefix[-1] + a)
    return lambda t: base + prefix[bisect_right(times, _aware(t))]


def position_capitals(b, resolved, min_baseline: float, max_baseline: float | None = None,
                      floors: list[float] | None = None) -> list[float | None]:
    """收益榜给每笔仓位用的本金，与 resolved 一一对应；None = 这笔不计入。

    两步（2026-10-26 产品定的口径）：
    ① 够不够门槛只看入金本金（基线 + 出入金，取开 / 平仓时刻较大者，
       不含盈亏）：低于门槛、高于上限或 ≤ 0 → 这一笔不计入，不连累其他笔。赚的钱凑不了门槛。
    ② 计入的那笔，分母再加上「平仓时刻之前已平掉的、不计入的单」的累计盈利（累计为亏损时
       按 0）。那笔钱确实在账户里参与了后面的交易；不加的话，门槛下赚了钱、补入金过门槛、
       再亏光的账户会出现 −137% 这种亏损超过本金的数（10 月月榜上真的出现过）。亏损不扣，是
       防止先在门槛下亏小分母、补一点入金过门槛，再拿很小的分母刷收益率——这一步只会让
       收益率更保守。
    Per-position capital for the return board, aligned with `resolved`; None = not
    counted. (1) The gate uses deposit capital only (baseline
    plus flows, the larger of open / close, no P&L); out of range → that position is
    skipped without sinking the rest, and profit can't lift an account over the floor.
    (2) A counted position's denominator adds the net profit (floored at 0) of skipped
    positions closed by its close: that money was in the account, and without it a
    profitable sub-floor run followed by a top-up and a wipe-out showed −137%. Losses
    aren't deducted so a shrunken denominator can't be farmed — this only ever makes
    returns more conservative.

    ③ 出金跌破门槛之后的单照常计入（2026-11-19）：本期已经有计入的单（平仓时刻不晚于这一笔），
       之后因出金让入金本金跌到门槛以下（或 ≤0），这之后的单（赚的、亏的都算）不再跳过，分母
       沿用最近一笔正常计入单的分母。以前这些单整笔消失：赚够了把本金出到门槛下，之后怎么亏
       月榜都不动（606370 的 11 月月榜：11-13 出 500、W47 亏光，月榜仍是 W46 的 +87%）。
       沿用的分母是出金前的本金，比账户里实际的钱多，赚的单只会被摊薄，刷不了收益率；只算亏
       不算赚又会把真实结果算得比实际更差（同一账户只算亏是 −128%，实际净亏约是本金的一倍）。
       本金跌破门槛只可能来自出金（本金不含盈亏），所以「之前计入过、现在低于门槛」就是这个
       情形；从没达标过的账户（门槛下先做、再补入金）不受影响，仍走 ①②。
    (3) Positions after a withdrawal below the floor keep counting (2026-11-19): once the
    period has a counted position (closed by this one's close), a later position skipped
    for low capital (below the floor or <= 0), win or loss, counts on the most recent
    regularly counted denominator. Otherwise withdrawing below the floor froze the score
    against any later loss. That denominator is the pre-withdrawal capital, larger than
    the money actually in the account, so wins are diluted, never inflated; counting
    losses only would overstate the damage. Capital excludes P&L, so only a withdrawal can
    drop a counted account below the floor; never-counted accounts still follow (1)(2).

    ④ 出金先算提走本期赚的钱（2026-11-19，`_profit_first_capital`）：以前出金一律从本金里
       扣——1 万本金赚 1000、提走 9900，本金只剩 100（≥ 门槛 100），可账上还有 1100，之后
       赚 110 被算成 +110%（实际 10%）。现在这笔出金先抵掉本期已平仓的累计盈利（1000），
       只有超出的 8900 才减本金，本金 = 1100，与账上的钱一致。本金只会比原来大（更保守），
       而且永远不超过净入金——赚的钱照样凑不了门槛。
    (4) Withdrawals consume this period's realized profit first (2026-11-19): charging them
    all to principal let "earn 1000 on 10000, withdraw 9900" leave principal at 100 while
    1100 stayed in the account, so a later +110 read as +110%. Only the part beyond the
    realized profit (closed by the withdrawal) reduces principal now. Principal only grows
    versus before (more conservative) and never exceeds net deposits.

    ⑤ floors（2026-12-29）：每笔的本金下限，给跨期的仓位用——开仓时的本金在上一期就提走了，本期的
       流水里看不出来（见 carried.py）。门槛和分母都按它算。
    (5) floors: a per-position minimum for carried positions whose capital was withdrawn before this
    period began; applies to both the gate and the denominator (see carried.py)."""
    cap_at = _profit_first_capital(b, resolved)
    gates = [max(cap_at(o), cap_at(c), f) for (o, c, _p), f in
             zip(resolved, floors if floors is not None else [0.0] * len(resolved))]
    # 非有限的本金（库里残留的 NaN 余额）与 ≤0 同样不计：NaN 过得了区间判断。
    # A non-finite capital (a stale NaN balance) is skipped like <= 0; NaN would pass the range check.
    ok = [math.isfinite(g) and g > 0 and baseline_in_range(g, min_baseline, max_baseline) for g in gates]
    order = sorted(range(len(resolved)), key=lambda j: resolved[j][1])
    # ③ 先认出「出金跌破门槛之后」的单：按平仓顺序，前面已有正常计入的单，这一笔本金偏低。
    # (3) first: in close order, a low-capital position after a regularly counted one.
    late = [False] * len(resolved)
    seen_ok = False
    for i in order:
        if ok[i]:
            seen_ok = True
        elif (seen_ok and math.isfinite(resolved[i][2]) and math.isfinite(gates[i])
              and (gates[i] <= 0 or gates[i] < min_baseline - BASELINE_EPS)):
            late[i] = True
    skipped = sorted((c, p) for (_o, c, p), k, lt in zip(resolved, ok, late) if not k and not lt)
    times = [c for c, _p in skipped]
    prefix = [0.0]
    for _c, p in skipped:
        prefix.append(prefix[-1] + p)
    out: list[float | None] = []
    for (_o, c, _p), g, k in zip(resolved, gates, ok):
        if not k:
            out.append(None)
            continue
        out.append(g + max(0.0, prefix[bisect_right(times, c)]))
    last_denom = None
    for i in order:
        if ok[i]:
            last_denom = out[i]
        elif late[i]:
            out[i] = last_denom
    return out


def return_score(b, resolved, min_baseline: float, max_baseline: float | None = None,
                 scores: list[float] | None = None, floors: list[float] | None = None):
    """收益榜一行的分数：resolved = [(opened_at, closed_at, profit), ...]。
    返回 (score, sample)，sample 只数计入的仓位；每笔用的本金与哪些笔不计入见
    `position_capitals`。一笔计入的都没有 → None。
    2026-10-26 之前是「任一笔不达标整行不入榜」：周一 90 本金做了几笔、周二入金到
    100 以上，这一整周都上不了榜（10 月月榜上真的出现过）。现在只剔除那几笔。
    Score for one return_pct row; sample counts only the counted positions (see
    `position_capitals` for which ones and on what capital). None when none count.
    Before 2026-10-26 one sub-floor position dropped the whole row.
    """
    # scores：计入成绩的盈亏，与 resolved 一一对应（周期榜要扣掉以前已计入的亏损）；本金仍按
    # resolved 里的真实盈亏算。不传就用 resolved 的。
    # scores: the P&L to score, aligned with resolved, when it differs from the real P&L that the
    # capital rules use (standing boards net off losses booked earlier).
    # 先按本金分组再各除一次，而不是逐笔相除再相加：没有出入金时结果与原来的
    # total / denom 逐位相同（逐笔相除会多出浮点尾差，让本该打平的两行分不出胜负）。
    # Sum per distinct denominator, then divide once each: with no flows this is
    # bit-for-bit the old total / denom (per-position division would introduce
    # float noise and break exact ties).
    by_denom: dict[float, float] = defaultdict(float)
    sample = 0
    for profit, denom in zip([p for _o, _c, p in resolved] if scores is None else scores,
                             position_capitals(b, resolved, min_baseline, max_baseline, floors)):
        if denom is None:
            continue
        by_denom[denom] += profit
        sample += 1
    if not sample:
        return None
    score = sum(total / d for d, total in by_denom.items())
    if not math.isfinite(score):
        return None
    return score, sample


def _realized_legs_bulk(db, baselines, until) -> dict:
    """对一批基线一次查出各自的已实现腿：{(user_id, mt5_login): [(closed_at, profit), ...]}。
    每条基线各查一次（N+1）改成一条 `user_id IN (...) AND closed_at >= min(taken_at)`
    只取 4 列，再在 Python 里按各基线自己的 taken_at 筛（平仓时间 >= taken_at）。
    没用 tuple IN：SQLite 测试库兼容，且 idx_closed_trades_position 的 (user_id,
    mt5_login) 前缀已能服务这个过滤。
    不求和：对账要知道每条腿的平仓时刻，才能判断差额是不是平仓行与余额错拍（见 _reverse_flows）。

    **只认 verified=True 的腿（2026-10-10 审计）。** 这里不是计分，是对账：余额里减掉
    「平台内交易」的已实现盈亏，剩下的差额记成资金进出（cashflowFlagged 据此标黄）。
    以前不过滤 verified，于是用户在 MT5 客户端手动下的单——只要注释带平台前缀，网关就
    把它的平仓腿收进来（verified=False）——其盈亏被当成平台内交易抵掉，平台外交易从
    资金进出里消失，人工复核的标黄也就看不见它。只认 verified 后，未核验腿的盈亏落进
    差额：盈利记入金（摊薄本金），亏损够门槛记出金，与真实的出入金同等对待、同样可见。
    计分路径（_resolved_in_period → stats._legs_by_position）本来就只认 verified，两边
    现在同一口径：被计分的交易才从余额差里扣掉。
    Realized legs for a whole batch of baselines in one query instead of one per
    baseline: one `user_id IN (...) AND closed_at >= min(taken_at)` read of four
    columns, filtered in Python against each baseline's own taken_at. No tuple IN
    (SQLite test DB); the (user_id, mt5_login) prefix of an existing index serves it.
    Not summed: the close times let the reconcile tell a close-row / balance timing
    artifact from a real cash flow (see _reverse_flows).
    Verified legs only (2026-10-10 audit): this is reconciliation, not scoring. Counting
    unverified legs (manual MT5 trades carrying the platform comment prefix) let
    off-platform trading hide inside "realized" and never surface as cash flow; now
    their P&L lands in the delta like any other flow, matching the scoring path,
    which already counts verified legs only."""
    if not baselines:
        return {}
    taken = {(b.user_id, b.mt5_login): _aware(b.taken_at) for b in baselines}
    q = (db.query(ClosedTrade.user_id, ClosedTrade.mt5_login, ClosedTrade.closed_at, ClosedTrade.profit)
           .filter(ClosedTrade.user_id.in_({u for u, _l in taken}),
                   ClosedTrade.verified.is_(True),
                   ClosedTrade.closed_at >= min(taken.values())))
    if until is not None:
        q = q.filter(ClosedTrade.closed_at < until)
    out = {k: [] for k in taken}
    for uid, login, closed_at, profit in q.all():
        k = (uid, login)
        since = taken.get(k)
        if since is not None and _aware(closed_at) >= since and math.isfinite(profit or 0.0):
            out[k].append((_aware(closed_at), profit or 0.0))
    return out
