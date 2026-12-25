"""刷新榜单、推进比赛状态 / refreshing boards and advancing statuses"""
from datetime import datetime

from sqlalchemy.exc import IntegrityError

from .. import input_sig
from ..boards import _aware, reconcile_deposits, replace_snapshot_rows, touch_snapshot_if_stale
from app.models import Competition
from .rules import comp_period_key
from .rows import compute_comp_rows
from .entry import auto_enroll


def _snapshot_one_comp(db, comp: Competition, force: bool = False) -> list[dict]:
    """单场比赛的算行 + 排名 + 快照原子替换（delete-then-insert），不 commit——
    commit 时机由调用方决定：`snapshot_competitions` 每场比赛提交一次；
    `settle_competition` 把这一步并入终审第一段事务，不单独提交。

    返回排好名次的行（在 `compute_comp_rows` 的行基础上原地加了 `rank`），供
    调用方直接使用，不必再回查一遍 `leaderboard_snapshots`。
    """
    key = comp_period_key(comp.id)
    rows = compute_comp_rows(db, comp)
    # 排序键与周期榜完全一致，并列名次同样不存在——理由见 boards.snapshot_boards
    # 同一处的说明（名次必须唯一，下面 settle_competition 才能按 rank == 1 发出
    # 恰好一枚冠军金牌）。
    # Same sort key as the standing board, and likewise no ties — see the note at
    # the same spot in boards.snapshot_boards (ranks must be unique so
    # settle_competition awards exactly one champion on rank == 1).
    rows.sort(key=lambda r: (-r["score"], -r["sample"], r["login"]))
    # 名次没变就不 delete+insert（见 boards.replace_snapshot_rows）；settle 用 force=True 强制写。
    # Skip delete+insert when the ranking is unchanged; settle_competition forces a write.
    replace_snapshot_rows(db, comp.metric, key, rows, force=force)   # 同时写入 r["rank"]
    return rows


# 按需刷新的节流：榜单页会被多个用户同时轮询，每次都重算一遍聚合查询没有
# 意义——同一场比赛 REFRESH_MIN_INTERVAL 秒内只真正算一次，其余请求直接读刚
# 落盘的快照。
#
# 节流状态走 shared_state（配了 REDIS_URL 就跨进程，没配退回进程内内存，行为与
# 原来的模块级 dict 一致）。原来是进程内 dict，多 worker 下每个 worker 各算各
# 的：N 个 worker = N 倍重算，而且两个 worker 可以同时进到下面的
# delete-then-insert，一方 commit 就会撞 leaderboard_snapshots 的唯一约束
# (board, period_key, user_id, mt5_login)，把用户端的 GET /competitions/{id}
# 打成 500。
#
# 用 incr_with_ttl 而不是「读一次再写一次」：自增在两种后端上都是原子的，先到
# 的那个请求拿到 1、真的去算，同一窗口内的其余请求拿到 >1 直接读快照——这正是
# 单靠 get+set 会在并发下漏掉的那一格。
#
# Throttle for on-demand refreshes, kept in shared_state (cross-process when
# REDIS_URL is set, in-process memory otherwise — identical to the module-level
# dict this replaces). As a per-process dict each worker throttled on its own: N
# workers meant N recomputes, and two of them could enter the delete-then-insert
# below at once, so one commit would hit the leaderboard_snapshots unique
# constraint and turn a user's GET /competitions/{id} into a 500.
# incr_with_ttl rather than get-then-set: the increment is atomic on both
# backends, so the first request in a window gets 1 and does the work while the
# rest get >1 and read the snapshot — exactly the race a get+set pair loses.
REFRESH_MIN_INTERVAL = 20.0


def _comp_inputs(db, comp: Competition) -> str | None:
    """这场比赛计分输入的指纹（见 input_sig）。/ Fingerprint of this contest's scoring inputs."""
    from app.services.settings_store import get_gamification_settings
    return input_sig.input_signature(
        db, "comp", comp.id, {"cid": comp.id, "key": comp_period_key(comp.id)},
        get_gamification_settings(db))


def _comp_check(db, comp: Competition) -> tuple[str | None, dict | None]:
    """(输入指纹, same)：计分输入与快照都和上次重算一致时 same 为上次记下的附加信息
    （此时不必重算，顺带照旧刷 computed_at），否则 None。输入没变名次就不可能变，
    跳过与重算的结果逐行相同。重算的调用方把这个指纹在提交后 remember 下来。
    (input fingerprint, same): `same` is the stored extra info when inputs and snapshot
    both match the last recompute (skip it; the computed_at touch still happens), else
    None. Recomputing callers remember the fingerprint after committing."""
    sig = _comp_inputs(db, comp)
    same = input_sig.unchanged(db, "comp", comp.id, sig, comp_period_key(comp.id))
    if same is not None:
        touch_snapshot_if_stale(db, comp.metric, comp_period_key(comp.id))
    return sig, same
_REFRESH_KEY_PREFIX = "comp-refresh:"


def _refresh_throttle_key(comp_id: str) -> str:
    return f"{_REFRESH_KEY_PREFIX}{comp_id}"


def refresh_comp_board(db, comp: Competition, force: bool = False) -> bool:
    """把这场比赛的榜单快照重算一遍并落盘，返回是否真的算了。

    进行中的比赛才有必要刷（未开始没有行、已结束/已终审的行不该再动）；
    `force=True` 由管理端「立即刷新」按钮使用，跳过节流但仍守状态这一关。

    Recomputes and persists this competition's board snapshot; returns whether it
    actually ran. Only a running competition is worth refreshing (an upcoming one
    has no rows, and an ended/settled one's rows must not move). `force=True` comes
    from the admin "refresh now" button: it skips the throttle but still respects
    the status guard.
    """
    from app.services import shared_state

    if comp.status != "running":
        return False
    if not force:
        try:
            n = shared_state.incr_with_ttl(_refresh_throttle_key(comp.id),
                                            int(REFRESH_MIN_INTERVAL))
        except Exception:  # noqa: BLE001 — Redis 抖：视为 n>1，跳过本轮 / Redis blip: skip this round
            n = 2
        if n > 1:
            return False
    try:
        sig, same = _comp_check(db, comp)
        if not force and same is not None:
            db.commit()
            return False
        _snapshot_one_comp(db, comp)
        snap_sig = input_sig.snapshot_signature(db, comp_period_key(comp.id))
        db.commit()
        input_sig.remember("comp", comp.id, sig, snap_sig)
    except IntegrityError:
        # delete-then-insert 撞唯一约束 (board, period_key, user_id, mt5_login)：
        # 节流已经把常态挡掉，剩下的是「节流键刚过期 + 两个 worker 同时进来」这
        # 类窄窗口。这条路径挂在用户端的 GET 上，别人已经写好的快照就是我们要写
        # 的那一份，回滚、报告「这次没算」即可——绝不能让读榜变成 500。
        # The delete-then-insert hit the unique constraint: the throttle covers
        # the common case, leaving only the narrow window where it just expired
        # and two workers entered together. This runs on a user-facing GET and the
        # snapshot the other worker wrote is the one we were about to write, so
        # roll back and report "did not run" — reading a board must never 500.
        db.rollback()
        return False
    return True


def advance_competition_statuses(db, now: datetime) -> dict:
    """按 `starts_at` / `ends_at` 自动推进比赛状态：upcoming→running、running→ended。

    **为什么必须自动推进**：`snapshot_competitions` 只处理 running/ended，所以一场
    过了 `starts_at` 却还挂在 upcoming 的比赛**一行快照都不产生**——用户打开比赛页
    看到的是一张永远空的榜，而报名窗口照常开着。同理 running 不推到 ended 就永远
    进不了终审。这两件事此前完全依赖管理员记得手动点一下状态，忘一次就是一场
    比赛静默失效。

    **哪些状态不碰**：
      · draft：草稿对用户端根本不存在，什么时候发布是运营决定，不是时间决定；
      · settled：终局状态，只能由管理员终审（`settle_competition`）写入。
        自动推进绝不越过 ended→settled 这条线——终审要发勋章、定永久名次，
        还要守 §5.3 的 24 小时宽限期，那必须是人按下去的。

    推进到 running 时对 `enrollment == "auto"` 的比赛顺带自动入场，与管理端
    PATCH 推进状态时的行为一致（auto_enroll 幂等，重复调用安全）。

    Advances competition status by the clock: upcoming→running once `starts_at`
    has passed, running→ended once `ends_at` has. Without this a competition left
    in upcoming produces no snapshot rows at all (snapshot_competitions only
    handles running/ended), so entrants stare at a permanently empty board, and a
    competition left in running can never be settled — both previously depended on
    an admin remembering to click. draft and settled are never touched: publishing
    a draft is an operational decision, and settling is a permanent, badge-awarding
    action that must stay in human hands (see settle_competition and its §5.3
    grace period). Advancing to running also auto-enrolls, matching what the admin
    PATCH does; auto_enroll is idempotent.
    """
    now = _aware(now)
    started = ended = 0
    just_started = []
    comps = (db.query(Competition)
               .filter(Competition.status.in_(("upcoming", "running"))).all())
    for comp in comps:
        if comp.status == "upcoming" and _aware(comp.starts_at) is not None \
                and now >= _aware(comp.starts_at):
            comp.status = "running"
            started += 1
            just_started.append(comp)
        # 不用 elif：一场已经结束的比赛可能整段都没被扫到（循环停过、比赛很短），
        # 这一趟要能把它从 upcoming 一路推到 ended，而不是每趟只走一格。
        # Not elif: a short competition, or one whose window elapsed while the loop
        # was down, must go all the way from upcoming to ended in a single pass.
        if comp.status == "running" and _aware(comp.ends_at) is not None \
                and now >= _aware(comp.ends_at):
            comp.status = "ended"
            ended += 1
    if started or ended:
        db.commit()
    # 自动入场只对「这一趟刚推成 running」的比赛做，不对全部 running 的比赛做：
    # auto_enroll 要全表扫一遍 MT5Account，而这条循环 60 秒一趟——对每场进行中
    # 的比赛每分钟扫一次全账户表不划算。入场时机与管理端 PATCH 推进状态时一致
    # （都是「刚开赛那一下」）。放在 commit 之后：auto_enroll 内部逐账户 commit，
    # 状态先落盘，入场中途失败不会把状态推进一起回滚掉。
    # Auto-enrollment runs only for competitions advanced in *this* pass, not for
    # every running one: auto_enroll scans the whole MT5Account table and this loop
    # ticks every 60s. That matches when the admin PATCH path enrolls (the moment
    # it starts). It runs after the commit because auto_enroll commits per account,
    # so the status change is already persisted and a mid-enrollment failure can't
    # roll the advance back with it.
    enrolled = 0
    for comp in just_started:
        if comp.enrollment == "auto":
            enrolled += auto_enroll(db, comp, now)
    return {"started": started, "ended": ended, "autoEnrolled": enrolled}


def snapshot_competitions(db, now: datetime) -> dict:
    """对 status in ("running", "ended")（未 settled）的比赛算行、排名、快照。

    running：先 `reconcile_deposits(db, comp_key, now=now, bounds=(starts_at,
    ends_at))`（基线拍照在报名/自动入场时完成，快照不补拍），再算行。
    ended（未 settled）：重算计分；对账只在结束后的宽限期内继续（RECONCILE_GRACE，与周期榜
    一致）。settled/draft/upcoming 绝不触碰。

    单场比赛的算行/排名/快照替换逻辑复用 `_snapshot_one_comp`——`settle_competition`
    终审前刷新快照走的是同一份实现，不重复维护两套。
    """
    comps = (db.query(Competition)
               .filter(Competition.status.in_(("running", "ended"))).all())
    total_rows = 0
    for comp in comps:
        key = comp_period_key(comp.id)
        starts_at = _aware(comp.starts_at)
        ends_at = _aware(comp.ends_at)
        # 刚结束的再对一小会儿账，补上最后一分钟的入金（reconcile_deposits 自己有宽限期）。
        # Keep reconciling briefly past the end for last-minute deposits (it stops itself).
        reconcile_deposits(db, key, now=now, bounds=(starts_at, ends_at))
        sig, same = _comp_check(db, comp)
        if same is not None:
            total_rows += int(same.get("rows", 0))
            db.commit()
            continue
        rows = _snapshot_one_comp(db, comp)
        total_rows += len(rows)
        snap_sig = input_sig.snapshot_signature(db, key)
        db.commit()
        input_sig.remember("comp", comp.id, sig, snap_sig, {"rows": len(rows)})
    return {"comps": len(comps), "rows": total_rows}
