"""赛道、报名条件、收益率算法 / tracks, entry gates, return formula"""
import logging
import math

from ..boards import REAL, baseline_in_range, board_gates
from app.models import Competition
from app.services.account_type import CONTEST, DEMO


log = logging.getLogger("gamification")

TRACKS = ("real", "demo")
# 赛道 → 允许参赛的 trade_mode 集合。demo 赛道收模拟与赛区账户（都不是真金白银）；
# trade_mode 为 NULL（尚未判定）的账户两个赛道都不收——宁可不让报名，也不能把
# 一个还没判出类型的账户放进以本金论英雄的榜里。
# Track → the trade_mode values it accepts. The demo track takes both demo and
# contest accounts (neither is real money). Accounts with a NULL trade_mode (not yet
# classified) are accepted by neither: better to refuse entry than to admit an
# unclassified account to a board scored on capital.
_TRACK_MODES = {"real": (REAL,), "demo": (DEMO, CONTEST)}

# 每人每场最多能报几个条目（设计 §1.7 的反刷榜闸）。
#
# 为什么必须有这道闸：名次是按「条目」（login）出行的，不是按人。同一个人报进
# N 个账户、两两反向对冲下单，总有一个账户跑出漂亮的收益率——期望为零的操作
# 却能稳定拿到榜首，奖金场就是被这么套的。
#
# 两个赛道给不同的值，因为成本不同：模拟账户可以零成本无限开，所以 demo 赛道
# 每人只认一个条目——这只挡住「一个人自己多开账户互相对冲」。两个人串通、各报一个
# 账户反向下单照样能做（对一方必赚），这道闸管不到；那一类靠管理端完整性报告里的
# 对冲嫌疑配对（competition_integrity / hedge_pairs）加终审闸门由人来把关。实盘每开
# 一个账户都要真金白银入金，对冲的代价是真实的点差与手续费，所以留 3 个——足够覆盖
# 「一个人确实同时在几家/几个账户上跑不同策略」这类正当用法，又把批量对冲的成本抬到
# 不划算。
#
# How many entries one user may have in one competition (the anti-gaming gate
# from §1.7). Ranks are per entry (login), not per person, so one user entering N
# accounts and hedging them against each other is guaranteed to leave one account
# at the top of the board — a zero-expectation trick that reliably wins prizes.
# The demo track allows one entry per user because demo accounts are free. That
# stops a single user hedging their own accounts, but NOT two colluding users who
# each enter one account and trade opposite sides; that case is surfaced by the
# admin integrity report's hedge pairs (competition_integrity / hedge_pairs) and
# the settle gate, and decided by a human. A real account costs real money and
# the hedge pays real spread and commission, so three entries are allowed —
# enough for the legitimate "I really do run a few accounts" case while keeping
# bulk hedging uneconomical.
MAX_ENTRIES_DEMO = 1
MAX_ENTRIES_REAL = 3
_TRACK_MAX_ENTRIES = {"real": MAX_ENTRIES_REAL, "demo": MAX_ENTRIES_DEMO}


def track_modes(track: str) -> tuple[int, ...]:
    return _TRACK_MODES.get(track or "real", _TRACK_MODES["real"])


def max_entries_per_user(track: str) -> int:
    return _TRACK_MAX_ENTRIES.get(track or "real", MAX_ENTRIES_REAL)


def comp_gates(comp: Competition, gset: dict) -> dict:
    """这场比赛实际生效的门槛：比赛自己配了就用自己的，没配回落全局。

    形状与 `board_gates()` 完全一致，因为下游（`compute_comp_rows` 与比赛详情
    页的 gates 回显）就是照那份形状读的——"页面上写的门槛"与"计算时用的门槛"
    必须永远是同一个来源，这条约定见 `board_gates` 的说明。

    The gates actually in force for this competition: its own values when set,
    otherwise the global ones. Shape is identical to `board_gates()` because
    that's what the consumers read — the number shown on the page and the number
    used to compute rows must come from one source (see `board_gates`).
    """
    gates = dict(board_gates(gset))
    if comp.min_baseline_usd is not None:
        gates["min_baseline_usd"] = float(comp.min_baseline_usd)
    # 本金上限只有比赛有（周期榜没有这一说），None = 不设上限。
    # Only competitions have a capital ceiling (standing boards don't); None = none.
    gates["max_baseline_usd"] = (float(comp.max_baseline_usd)
                                 if comp.max_baseline_usd is not None else None)
    if comp.min_trades is not None:
        n = max(1, int(comp.min_trades))
        gates["min_trades_return"] = n
        gates["min_trades_winrate"] = n
    return gates


def comp_period_key(comp_id: str) -> str:
    return f"comp:{comp_id}"


# 资金进出超过报名本金的这个比例，后台参赛名单标黄、等管理员人工复核（不自动出榜）。
# Net cash flow beyond this share of the signup capital is flagged for admin review
# in the participant list (it no longer drops the row by itself).
CASHFLOW_FLAG_FRAC = 0.05


def comp_return_score(b, resolved, min_baseline: float, max_baseline: float | None):
    """比赛收益率：平台单盈亏合计 ÷ **报名时的本金**（基线），比赛期间的入金、出金、
    平台外交易一律不改分母（2026-10-06 起，方案 3）。报名本金不在本场门槛内 → None。

    与周期榜的 return_score（逐仓按当时本金）刻意分开：比赛要的是「人人同一个起点、
    规则一句话说得清」，以前按当时本金算时，余额与平仓行错拍、手续费零头、MT5 里自己
    下的单都会让限额比赛整行掉榜。出入金不再影响成绩，改由后台标黄人工复核
    （CASHFLOW_FLAG_FRAC）。
    Competition return: platform P/L / the signup capital (baseline); deposits,
    withdrawals and off-platform trading never move the denominator. Kept apart
    from the standing boards' per-position capital on purpose: one starting line
    for everyone and a one-sentence rule. Cash flow is flagged for admin review."""
    base = float(b.baseline or 0.0)
    if not math.isfinite(base) or base <= 0 or not baseline_in_range(base, min_baseline, max_baseline):
        return None
    score = sum(pr for _o, _c, pr in resolved) / base
    # 与 boards.return_score 同一道闸：NaN 会让排序名次全乱、写进 final_score、JSON 输出直接 500。
    # Same guard as boards.return_score: a NaN scrambles every rank, becomes a final_score
    # and breaks JSON rendering.
    if not math.isfinite(score):
        return None
    return score, len(resolved)
