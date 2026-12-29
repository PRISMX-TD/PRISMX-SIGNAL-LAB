"""上榜条件、排名、落库 / gates, ranking, persistence"""
from collections import defaultdict
from datetime import datetime, timedelta, timezone

from ..periods import active_period_keys, period_bounds, previous_period_key
from app.core.config import settings
from app.models import LeaderboardSnapshot, PeriodBaseline
from app.services import shared_cache
from .baselines import (
    REAL, _aware, ensure_baselines, excluded_user_ids, ranked_accounts, unlinked_accounts,
)
from .carried import with_carried_capital
from .flows import return_score
from .open_losses import as_resolved, capture_state, load_carry, period_entries
from .deposits import reconcile_deposits


def _resolved_in_period(db, user_id, logins, period_key, taken_at_by_login,
                         bounds: tuple[datetime, datetime] | None = None,
                         modes: tuple[int, ...] = (REAL,), with_pid: bool = False):
    """整仓判定 + 归期：返回 login -> list[(opened_at, closed_at, profit)]。归期 =
    最后一腿时间落在 [max(期初, 该账户 taken_at), 期末)。订单锚定 lifetime（开仓可
    早于期初）。开/平仓时刻给 return_score 取「当时本金」用；胜率榜只看 profit。

    `bounds` 可选：显式传 (start, end) 时跳过 `period_bounds(period_key)` 解析
    （比赛 key 不是自然周/月格式，解析不了）；默认 None 时行为与 Phase 2 完全
    一致。

    `modes`：参与计分的 `orders.trade_mode` 集合，默认只认实盘。周期榜永远只
    算实盘（设计 §4），传默认值即可；**模拟盘比赛**必须把赛道对应的模式传进来
    （`competitions.track_modes`），否则模拟账户的成交单会在这里被整个滤掉，
    比赛榜永远算不出行——2026-09-04 加赛道时就漏了这一处。
    `modes`: which `orders.trade_mode` values count, real-only by default. The
    standing boards are always real-only (design §4) and take the default; a
    **demo-track competition** must pass its track's modes
    (`competitions.track_modes`) or every fill from a demo account is filtered out
    right here and the competition board can never produce a row — exactly the case
    missed when tracks were added on 2026-09-04.
    """
    from ..stats import _filled_orders, _legs_by_position, _resolve
    from app.services.trade_performance import position_id_of
    # with_pid：每条多带一个仓位号（周期榜要用它对上以前已计入的亏损，见 open_losses）。
    # with_pid adds the position id to each tuple (see open_losses).
    start, end = bounds if bounds is not None else period_bounds(period_key)
    # 账户、trade_mode、开仓时刻上界三个筛子全部下推到 SQL。以前是
    # `_filled_orders(db, user_id, cutoff=None)` 把这个用户**全生命周期**的
    # 订单整张读进内存再在 Python 侧筛——而 `compute_board_rows` 对每个有基线的
    # 用户各调一次、`snapshot_boards` 每趟又要跑 2~4 个周期 key，于是整趟 pass
    # 的榜单阶段是 O(用户 × 全部订单)，用户和订单一涨就先顶到
    # SLOW_PASS_WARN_SECONDS。下推之后读的是「这几个账户、这个赛道、开在期末
    # 之前」的那一小片。
    # 口径不变：这三个条件本来就是下面 Python 侧在做的同一件事（开仓时刻上界是
    # 新加的，但仓位不可能先平后开，开在期末之后的单原本也一定过不了窗口那一
    # 关）。**下界不能下推**，理由见 `_filled_orders` 的 docstring。
    # Account, trade_mode and an upper bound on the open instant are pushed into
    # SQL. This used to read every order in the user's lifetime and filter in
    # Python, once per user with a baseline, times the 2-4 period keys per pass —
    # O(users × orders), the first thing to blow past SLOW_PASS_WARN_SECONDS as
    # the tables grow. Semantics are unchanged: those were already the conditions
    # applied below (the upper bound is new but implied — a position cannot close
    # before it opens). The lower bound cannot be pushed down; see _filled_orders.
    orders = _filled_orders(db, user_id, cutoff=None, logins=logins,
                            modes=modes, before=end)
    keys = {(o.mt5_login, position_id_of(o)) for o in orders if position_id_of(o)}
    legs_map = _legs_by_position(db, user_id, keys)
    out = defaultdict(list)
    for o, p in _resolve(orders, legs_map):
        legs = legs_map[(o.mt5_login, position_id_of(o))]
        last_close = _aware(max(l.closed_at for l in legs))
        lower = max(start, _aware(taken_at_by_login[o.mt5_login]))
        if lower <= last_close < end:
            row = (_aware(o.created_at), last_close, p)
            out[o.mt5_login].append((*row, position_id_of(o)) if with_pid else row)
    return out


def board_gates(gset: dict) -> dict:
    """把游戏化设置收敛成两块榜（及走同一套规则的比赛榜）共用的入榜门槛。

    与 `settings_store._load_gamification_from_db` 的坏值兜底是两层不同的
    防线：那边保证存进缓存的值本身可信（读时已经做过 int/float 转换和
    负值/坏值回退默认），这里再做一次 `max(1, ...)` 下限收敛，是因为门槛的
    语义下限（笔数至少 1）比"值是不是能转成 int"更严格——两层防线独立，
    任何一层失手另一层仍能兜住，不能只留一层。

    `compute_board_rows`（周期榜）与 `compute_comp_rows`（比赛榜，复用同一
    metric 的门槛）都必须调用这个函数，不能各自重复 max(1, int(...)) 的算法——
    两处逻辑分叉是历史上真实出现过的 bug 来源（一处改了下限、另一处忘改）。
    `build_board_rows_payload` 把它下发给前端展示，同一个函数保证"页面上写的
    门槛"与"计算时用的门槛"永远是同一个数。

    Distills gamification settings into the entry gates shared by both boards
    (and by the competition board, which reuses whichever metric's rules
    apply).

    This is a second line of defense on top of
    `settings_store._load_gamification_from_db`'s own bad-value fallback: that
    one guarantees the cached value is itself trustworthy (int/float coercion
    and negative/bad-value fallback already happened at read time); this one
    additionally floors the value at its semantic minimum (a trade count can
    never mean "fewer than 1"), which is a stricter requirement than merely
    "convertible to int". The two layers are independent so a failure in
    either is still caught by the other.

    Both `compute_board_rows` (the standing boards) and `compute_comp_rows`
    (competitions, which reuse whichever metric's rules apply) must call this
    rather than each re-deriving max(1, int(...)) — divergence between the two
    has been a real bug source (one side's floor gets changed, the other
    forgotten). `build_board_rows_payload` hands the same dict to the frontend,
    so the number shown on the page and the number used to compute the rows
    are guaranteed to be the same value.
    """
    return {
        "min_baseline_usd": float(gset.get("min_baseline_usd", 500.0)),
        "min_trades_return": max(1, int(gset.get("min_trades_return", 5))),
        "min_trades_winrate": max(1, int(gset.get("min_trades_winrate", 20))),
        "winrate_require_profit": bool(gset.get("winrate_require_profit", False)),
    }


def compute_board_rows(db, period_key: str) -> dict:
    """两榜行计算（设计 §4.1）：按有基线的账户分组、整仓归期过滤、双闸门槛。
    返回 {"return_pct": [...], "win_rate": [...]}，行已过滤门槛、未排名。

    退榜（User.leaderboard_opt_out）在这里再判一次：即使基线已在退榜前拍好，
    只要用户当下仍标记退榜，其名下全部账户在本次快照计算时直接跳过（设计
    §4.1）——做到「下轮快照即消失」。注意这是计算期（compute）层面的过滤，
    不能挪到 build_leaderboard_payload（读取期）：那样会把已封存的历史榜也
    按当前状态重新过滤，等于回溯改写已封存快照，违反封存不可变的约定。
    """
    from app.services.settings_store import get_gamification_settings
    gset = get_gamification_settings(db)
    gates = board_gates(gset)
    min_baseline = gates["min_baseline_usd"]
    min_trades_return = gates["min_trades_return"]
    min_trades_winrate = gates["min_trades_winrate"]
    wr_require_profit = gates["winrate_require_profit"]
    # 封禁（disabled_at）与退榜同样在计算期过滤：基线可能是封禁前拍的。
    # Bans are filtered here too, like opt-outs: the baseline may predate the ban.
    opted_out = excluded_user_ids(db)
    baselines = db.query(PeriodBaseline).filter(
        PeriodBaseline.period_key == period_key).all()
    ranked = ranked_accounts(db, {b.user_id for b in baselines})
    away = unlinked_accounts(db, {b.user_id for b in baselines})
    by_user = defaultdict(dict)
    for b in baselines:
        if b.user_id in opted_out or (ranked is not None and (b.user_id, b.mt5_login) not in ranked):
            continue
        # 没连着的账号暂不排名（见 unlinked_accounts）；期末持仓已经记下的，成绩已定，之后解绑不影响。
        # Unlinked accounts aren't ranked — unless the end-of-period positions are already on record.
        state = capture_state(b)
        if state == "void" or (state is None and (b.user_id, b.mt5_login) in away):
            continue
        by_user[b.user_id][b.mt5_login] = b
    ret_rows, wr_rows = [], []
    period_start, period_end = period_bounds(period_key)
    # 上一期也在榜的账号，期初到拍起始余额之间（平时几分钟）平掉的单也算这一期的：以前两期都不算。
    # Accounts tracked last period: closes between the start and the snapshot belong to this period;
    # they used to count nowhere.
    tracked = {(u, lg) for u, lg in db.query(PeriodBaseline.user_id, PeriodBaseline.mt5_login).filter(
        PeriodBaseline.period_key == previous_period_key(period_key))}
    carry = load_carry(db, period_key, by_user)
    items: dict[tuple[str, str], tuple] = {}
    for uid, blmap in by_user.items():
        taken = {lg: period_start if (uid, lg) in tracked else b.taken_at for lg, b in blmap.items()}
        profits_by_login = _resolved_in_period(db, uid, set(blmap), period_key, taken, with_pid=True)
        # 已平的单 + 到期还没平的亏损单（以前各期已计入的亏损不重复扣，见 open_losses）。
        # Closed positions plus losers still open at the end; booked losses aren't charged twice.
        for lg, b in blmap.items():
            items[(uid, lg)] = (b, period_entries(b, profits_by_login.get(lg, []), period_end,
                                                  carry.get((uid, lg))))
    scorable = with_carried_capital(db, items)
    for uid, blmap in by_user.items():
        for lg, b in blmap.items():
            entries, floors = scorable[(uid, lg)]
            judged = [e for e in entries if e.win is not None]
            sample = len(judged)
            total = sum(e.score for e in entries)
            # 收益榜的笔数门槛只数本金达标的仓位（scored[1]）；胜率榜照旧数全部。
            # The return board's trade gate counts only in-range positions; win rate counts all.
            scored = return_score(b, as_resolved(entries), min_baseline,
                                  scores=[e.score for e in entries], floors=floors)
            if scored is not None and scored[1] >= min_trades_return:
                ret_rows.append({"userId": uid, "login": lg,
                                 "score": scored[0], "sample": scored[1]})
            # 「本期盈亏为正」原本写死在这里（高胜率 ≠ 赚钱：小赢大亏的打法能刷出
            # 高胜率却在亏钱，这道闸挡的就是它）。2026-09-04 应产品要求改成可配
            # 开关 `winrate_require_profit`，默认关闭——内测期样本太小，这道闸把
            # 大部分账户挡在榜外。**公开前建议在管理端打开**，理由见设计 §4。
            # "Period P&L must be positive" used to be hardcoded here (a high win rate
            # is not the same as making money: small-wins/big-losses trading scores a
            # high rate while losing, and this gate is what stops it). Made configurable
            # via `winrate_require_profit` on 2026-09-04 at the product owner's request,
            # default off — in beta the samples are tiny and this gate keeps most
            # accounts off the board. **Turn it back on before going public** (design §4).
            if sample >= min_trades_winrate and (total > 0 or not wr_require_profit):
                wins = sum(1 for e in judged if e.win)
                wr_rows.append({"userId": uid, "login": lg,
                                "score": wins / sample, "sample": sample})
    return {"return_pct": ret_rows, "win_rate": wr_rows}


# 快照没变时最多隔这么久才碰一次 computed_at（前端「上次刷新」读它的 MAX）。
# When nothing changed, computed_at ("last refreshed" on the page) is touched at most this often.
SNAPSHOT_TOUCH_SECONDS = 3600


def replace_snapshot_rows(db, board: str, period_key: str, rows: list[dict], force: bool = False) -> bool:
    """把 (board, period_key) 的快照替换成已排好序的 rows（并原地写入 rank）；返回是否真的写了库。

    先读现有快照与新名次逐行比对（rank/user/login/score/sample）：完全一致就跳过
    delete+insert——清淡时段名次一整天不动，以前每 5 分钟（比赛榜每 60 秒）照样全删
    全插。比对对象是库里的行本身而不是 Redis 里存的指纹，所以管理员删行、迁移、
    另一个 worker 抢先写这类情况下不会出现「指纹说没变、库却不一样」。不动的时候
    computed_at 也停住，超过 SNAPSHOT_TOUCH_SECONDS 才用一条 UPDATE 刷一次，页面上
    的「上次刷新」不至于几小时不动。force=True 一律重写。**调用方的 commit 照旧**：
    同一会话里 ensure_baselines / reconcile_deposits 的改动靠它落库。
    Replace a board's snapshot with the ranked rows (setting rank in place); returns
    whether the DB was written. Compare the stored rows against the new ranking first
    and skip delete+insert when identical. The comparison is against the table itself,
    not a Redis fingerprint, so admin deletes, migrations or another worker's write
    can't leave a fingerprint that disagrees with the table. computed_at is touched by
    one UPDATE at most every SNAPSHOT_TOUCH_SECONDS. force always rewrites. The caller
    still commits — baseline/reconcile changes in the same session ride on it.
    """
    for i, r in enumerate(rows, start=1):
        r["rank"] = i
    cond = (LeaderboardSnapshot.board == board, LeaderboardSnapshot.period_key == period_key)
    if not force:
        old = (db.query(LeaderboardSnapshot.rank, LeaderboardSnapshot.user_id, LeaderboardSnapshot.mt5_login,
                        LeaderboardSnapshot.score, LeaderboardSnapshot.sample, LeaderboardSnapshot.computed_at)
                 .filter(*cond).order_by(LeaderboardSnapshot.rank).all())
        new = [(r["rank"], r["userId"], r["login"], r["score"], r["sample"]) for r in rows]
        if [tuple(o[:5]) for o in old] == new:
            newest = max((o[5] for o in old if o[5] is not None), default=None)
            now = datetime.now(timezone.utc).replace(tzinfo=None)
            if newest is not None and (now - newest).total_seconds() > SNAPSHOT_TOUCH_SECONDS:
                db.query(LeaderboardSnapshot).filter(*cond).update(
                    {LeaderboardSnapshot.computed_at: now}, synchronize_session=False)
            return False
    db.query(LeaderboardSnapshot).filter(*cond).delete()
    for r in rows:
        db.add(LeaderboardSnapshot(board=board, period_key=period_key,
                                   user_id=r["userId"], mt5_login=r["login"],
                                   rank=r["rank"], score=r["score"], sample=r["sample"]))
    return True


def touch_snapshot_if_stale(db, board: str, period_key: str) -> None:
    """名次没变时 replace_snapshot_rows 做的那一下 computed_at 刷新，单独拿出来给「输入
    指纹没变、整轮跳过」的路径用（见 input_sig）：最新的 computed_at 超过
    SNAPSHOT_TOUCH_SECONDS 才用一条 UPDATE 刷一次，不读回任何行。
    The computed_at touch replace_snapshot_rows does on an unchanged ranking, for the
    path that skips the recompute entirely (see input_sig): one UPDATE, only when the
    newest computed_at is older than SNAPSHOT_TOUCH_SECONDS, no rows read back."""
    from sqlalchemy import func
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    cond = (LeaderboardSnapshot.board == board, LeaderboardSnapshot.period_key == period_key)
    newest = (db.query(func.max(LeaderboardSnapshot.computed_at))
                .filter(*cond).scalar_subquery())
    db.query(LeaderboardSnapshot).filter(
        *cond, newest < now - timedelta(seconds=SNAPSHOT_TOUCH_SECONDS)
    ).update({LeaderboardSnapshot.computed_at: now}, synchronize_session=False)


def leaderboard_cache_key(board: str, period_key: str) -> str:
    """榜单前 50 行在 shared_cache 里的键（读侧见 routers/gamification.build_board_rows_payload）。
    shared_cache key of a board's cached top 50 (read side: routers/gamification)."""
    return f"leaderboard:{board}:{period_key}"


def snapshot_boards(db, now: datetime) -> dict:
    """快照排名（设计 §1.6/§4）：对每个 active period key，若仍在进行中先拍基线
    + 对账，再算行、排序、定名次，先删后插该 (board, period_key) 的全部快照行，
    一次 commit。出窗（>48h）的周期不在 active keys 里——天然封存，行永不再动。

    `now` 是这一趟批处理唯一的时钟基准：既用来判断哪些周期仍需拍基线/对账
    （`end > now`），也原样透传给 `reconcile_deposits`（它内部还有一层
    `now >= end` 的防御性兜底），确保「现在」在一次调用里只有一个含义。
    """
    from app.services.settings_store import get_gamification_settings
    from .. import input_sig
    total_rows = 0
    keys = active_period_keys(now)
    for key in keys:
        _start, end = period_bounds(key)
        if end > now:                                # 进行中：拍基线 + 对账
            ensure_baselines(db, key, now)
            reconcile_deposits(db, key, now=now)
        else:                                        # 刚结束：把最后几分钟的入金补记上（过了宽限期只剩晚回来的账号）
            reconcile_deposits(db, key, now=now)     # just ended: book last-minute deposits; later only for late returns
        # 计分输入（含刚才的基线 / 对账改动）与上一轮完全相同 → 名次必然不变，跳过重算，
        # 只照旧刷一下 computed_at（见 input_sig）。
        # Scoring inputs (this pass's baseline / reconcile writes included) identical to
        # the last recompute → the ranking can't have moved; skip it (see input_sig).
        sig = input_sig.input_signature(db, "board", key, {"key": key},
                                        [get_gamification_settings(db), settings.BRIDGE_RANKED])
        same = input_sig.unchanged(db, "board", key, sig)
        if same is not None:
            for board in ("return_pct", "win_rate"):
                touch_snapshot_if_stale(db, board, key)
            db.commit()
            total_rows += int(same.get("rows", 0))
            continue
        rows_by_board = compute_board_rows(db, key)
        changed_boards: list[str] = []
        key_rows = 0
        for board, rows in rows_by_board.items():
            # 排序键 = (分数降序, 笔数降序, 账户号升序)。
            # **没有并列名次的概念**：同分同笔数时按账户号字典序分先后，两行拿到的
            # 是 1 和 2，不是并列第 1。这是刻意的设计而非疏漏——名次要唯一，
            # `settle_competition` 才能按 `rank == 1` 发唯一一枚冠军金牌，快照表也
            # 才能有稳定可翻页的顺序。tests/test_comp_settle.py 与
            # tests/test_board_snapshots.py 都把这个行为钉住了（后者刻意让笔数多的
            # 账户字母序靠后，确保测的是 -sample 那一档而不是巧合命中 login 序）。
            # 已知代价：奖金场景下同分同笔数时冠军由账户号字典序决定，是否可接受
            # 属产品判断，代码这一侧先如实记下来。
            # Sort key = score desc, sample desc, login asc. There is deliberately
            # no notion of a tie: equal score and sample are broken by login, so
            # the two rows get ranks 1 and 2, never a shared 1. Ranks must be
            # unique for settle_competition to award exactly one champion on
            # `rank == 1` and for the snapshot table to paginate stably. Pinned by
            # test_comp_settle.py and test_board_snapshots.py. Known cost: with
            # prize money on the line, an exact tie is decided by account number —
            # whether that is acceptable is a product call, recorded here as-is.
            rows.sort(key=lambda r: (-r["score"], -r["sample"], r["login"]))
            if replace_snapshot_rows(db, board, key, rows):
                changed_boards.append(board)
            key_rows += len(rows)
        total_rows += key_rows
        snap_sig = input_sig.snapshot_signature(db, key)
        db.commit()
        input_sig.remember("board", key, sig, snap_sig, {"rows": key_rows})
        # 新快照已提交：删掉**真的变了**的榜的前 50 缓存，所有 worker 下一次读取即看到新名次；
        # 没变的榜不击穿缓存。
        # New snapshot committed: drop the cached top 50 of boards that really changed;
        # unchanged boards keep their cache.
        if changed_boards:
            shared_cache.delete(*(leaderboard_cache_key(b, key) for b in changed_boards))
    return {"periods": len(keys), "rows": total_rows}
