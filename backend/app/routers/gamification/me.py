"""我的等级、勋章、胜率汇总 / my level, badges, win-rate summary"""
import time

from fastapi import Depends, Request
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.rate_limit import limiter
from app.models import User, UserBadge, UserTask
from app.services import shared_cache, shared_state
from app.services.deps import get_db
from app.services.gamification import (
    BADGES, GROUPS, LEVEL_TITLES, compute_comprehensive_stats, condition_states, equipped_list,
    judge_and_award_badges, judge_and_record_conditions, level_of,
)
from app.services.gamification.badge_progress import badge_progress
from app.services.gamification.conditions import WINRATE_CONDITIONS
from app.services.gamification.stats import compute_account_lifetime_stats, load_trade_data
from .common import (
    _JUDGE_THROTTLE_SECONDS, logger, require_gamification_visible, require_leaderboard_visible,
    router,
)
from .boards import build_leaderboard_payload


# /me 里全站计数的缓存时长（见 build_me_payload）/ TTL of /me's sitewide counts
_SITEWIDE_COUNTS_SECONDS = 300
_SITEWIDE_COUNTS_KEY = "gamification:sitewide-badge-counts"


def _sitewide_badge_counts(db: Session) -> dict:
    """全站 (勋章, 档位) 持有人数 + 全站用户数，JSON 形状（供 shared_cache）。
    Sitewide holders per (badge, tier) plus the user count, JSON-shaped."""
    tiers = [
        [bid, tier or 0, n]
        for bid, tier, n in (db.query(UserBadge.badge_id, UserBadge.tier,
                                      func.count(UserBadge.id.distinct()))
                               .group_by(UserBadge.badge_id, UserBadge.tier).all())
    ]
    return {"tiers": tiers, "population": db.query(func.count(User.id)).scalar() or 0}


def _judge_due(user_id: str, now: float) -> bool:
    """本次 /me 要不要跑一遍勋章判定（节流键不在才跑，并顺手占位）。

    Redis 出错时朝「少做」退化：读失败视为「刚判定过」直接跳过，而不是每个 /me 都去跑
    一遍判定与发勋章的重查询（那会在 Redis 故障窗口里给数据库加压）；写占位失败只记
    日志——最坏是下一次 /me 再判一次。
    Whether this /me should run badge judging (only when the throttle key is absent,
    claiming it on the way). On a Redis error it degrades towards doing *less*: a failed
    read counts as "just judged" and skips, rather than every /me running the heavy
    judge-and-award queries during a Redis outage; a failed claim only logs.
    """
    key = f"judge:{user_id}"
    try:
        if shared_state.kv_get(key) is not None:
            return False
    except Exception:  # noqa: BLE001
        logger.debug("judge throttle read failed, skipping this pass", exc_info=True)
        return False
    try:
        shared_state.kv_set(key, str(now), ttl=_JUDGE_THROTTLE_SECONDS)
    except Exception:  # noqa: BLE001
        logger.debug("judge throttle write failed", exc_info=True)
    return True


def build_me_payload(db: Session, user: User, judge: bool) -> dict:
    now = time.monotonic()
    if judge and _judge_due(user.id, now):
        judge_and_record_conditions(db, user.id)
        if judge_and_award_badges(db, user.id):
            # 刚发了新勋章：全站持有人数缓存作废，免得本人看到自己那枚「0 人拥有」。
            # A badge was just awarded: drop the sitewide counts so the user's own
            # new badge doesn't read "0 holders".
            shared_cache.delete(_SITEWIDE_COUNTS_KEY)
    # 一次读全该用户的成交数据：综合统计、终身统计、勋章进度三处共用，不各自查库。
    # Load the user's trade data once; stats, lifetime stats and badge progress share it.
    data = load_trade_data(db, user.id)
    stats = compute_comprehensive_stats(db, user.id, data)
    ctx = {"stats": stats, "lifetime": compute_account_lifetime_stats(db, user.id, data), "data": data}
    progress = badge_progress(db, user, ctx)
    done = {t.task_id for t in db.query(UserTask).filter(UserTask.user_id == user.id)}
    owned = {b.badge_id: b for b in db.query(UserBadge).filter(UserBadge.user_id == user.id)}
    level = level_of(done)
    # 详情层「全站拥有 N 人」——一次按 (勋章, 档位) 分组计数覆盖全部勋章，不逐枚
    # 各查一次；owners 是不分档的总数，tierOwners 是各档当前持有人数（升档后只算
    # 在新档里）。未出现在结果里的勋章补零，不需要 LEFT JOIN 到注册表（那是个 dict）。
    # Detail-layer "N holders sitewide": one count grouped by (badge, tier) covers
    # every badge; owners is the total across tiers, tierOwners the current holders
    # per tier (an upgrade moves someone to the new tier). Absent badges zero-fill.
    #
    # 这两个全站计数（勋章持有人分组计数 + 全站用户数）与观众无关，却是每次打开
    # 等级页都要跑的两条全表聚合，放进 shared_cache 5 分钟：「全站 N 人拥有」晚几
    # 分钟没有人会察觉。JSON 的对象键只能是字符串，所以缓存成 [勋章, 档位, 人数]
    # 三元组列表，取出后再还原成按整数档位索引的字典。
    # These two sitewide counts are the same for every viewer yet were two
    # full-table aggregates on every visit to the level page; cached in
    # shared_cache for 5 minutes ("N holders" lagging a few minutes is invisible).
    # JSON object keys must be strings, so the cache holds [badge, tier, n]
    # triples, rebuilt below into the int-keyed dict.
    sitewide = shared_cache.cached_json(
        _SITEWIDE_COUNTS_KEY, _SITEWIDE_COUNTS_SECONDS,
        lambda: _sitewide_badge_counts(db))
    tier_counts: dict[str, dict[int, int]] = {}
    for bid, tier, n in sitewide["tiers"]:
        tier_counts.setdefault(bid, {})[tier] = n
    population = sitewide["population"]
    equipped = equipped_list(user)
    equipped_set = set(equipped)
    return {
        "level": level,
        "title": LEVEL_TITLES[level - 1],
        "groups": condition_states(db, user.id, stats),
        "badges": [{
            "id": bid, "category": meta["category"], "maxTier": meta["max_tier"],
            "shelf": meta["shelf"],
            "closesAt": meta["closes_at"].isoformat() if meta.get("closes_at") else None,
            "progress": progress.get(bid),
            "tier": (owned[bid].tier or 0) if bid in owned else 0,
            "earned": bid in owned,
            "awardedAt": owned[bid].awarded_at.isoformat() if bid in owned and owned[bid].awarded_at else None,
            "equipped": bid in equipped_set,
            "owners": sum(tier_counts.get(bid, {}).values()),
            "tierOwners": ([tier_counts.get(bid, {}).get(t, 0) for t in (1, 2, 3)]
                           if meta["max_tier"] else []),
        } for bid, meta in BADGES.items()],
        "winRate": {
            "value": stats["win_rate"], "windowDays": stats["window_days"],
            "perLogin": [{"login": lg, **d} for lg, d in stats["per_login"].items()],
        },
        "nickname": user.nickname, "nicknamePublic": user.nickname_public,
        "leaderboardOptOut": user.leaderboard_opt_out,
        "equippedBadge": user.equipped_badge,
        "equippedBadges": equipped,
        "population": population,
    }


# 仪表盘胜率卡摘要（设计 §2.4/§7）：独立缓存，与 /me 的 60 秒判定节流是两回事——
# 这里从不触发 judge_and_record_conditions/judge_and_award_badges（那是重的一
# 半在“判定”，不在“统计”），只读 compute_comprehensive_stats + 已落库的
# UserTask。但 compute_comprehensive_stats 本身仍是 365 天整仓聚合，仪表盘卡
# 45 秒轮询一次，所以照样按用户缓存 60 秒——避免每次轮询都把这条查询打一遍。
# 缓存也在 services/shared_state，60 秒过期，多 worker 共享。
# Dashboard win-rate-card summary (§2.4/§7): a separate cache from /me's 60s
# judging throttle — this endpoint never triggers judge_and_record_conditions/
# judge_and_award_badges (the expensive half is "judging", not "reading
# stats"), it only reads compute_comprehensive_stats + already-persisted
# UserTask rows. But compute_comprehensive_stats is itself a 365-day
# full-position aggregation, and the dashboard card polls it every 45s, so it
# still gets a 60s per-user cache to avoid re-running that query on every
# poll. Cached in services/shared_state with a 60s expiry, shared across workers.
_SUMMARY_CACHE_SECONDS = 60


def build_winrate_summary_payload(db: Session, user: User) -> dict:
    cached = shared_cache.get_json(f"winrate-summary:{user.id}")
    if cached is not None:
        return cached

    stats = compute_comprehensive_stats(db, user.id)
    done = {t.task_id for t in db.query(UserTask).filter(UserTask.user_id == user.id)}
    level = level_of(done)
    win_rate = stats["win_rate"]

    # 下一级的毕业线：GROUPS 里第一个尚未全部完成的组——与 level_of 走的是同一条
    # 判定路径，所以这里找到的组恰好是「用户正在闯的下一关」。isMaxLevel（没有
    # 下一关）与 remainingToNext（下一关里还没做完的条件数，含非胜率条件——跟
    # AchievementsPage.tsx 的 nextGroup/remaining 是同一份算法）给前端，不再靠
    # `level >= 6` 硬编码判满级，也不再对"下一关不是胜率关"（如一级 qicheng）
    # 什么都不显示。next_target 仅在该组含胜率条件时才有值。
    # The next level's graduation bar: the first group in GROUPS not yet fully
    # done — the same walk level_of does, so the group found here is exactly
    # "the level the user is working toward next". isMaxLevel (no next group)
    # and remainingToNext (undone conditions in that next group, including
    # non-win-rate ones — the same algorithm as AchievementsPage.tsx's
    # nextGroup/remaining) go to the frontend so it stops hardcoding
    # `level >= 6` for max level and stops showing nothing when the next group
    # isn't a win-rate group (e.g. level 1's qicheng). next_target is only set
    # when that group actually has a win-rate condition.
    next_target: float | None = None
    remaining_to_next: int | None = None
    is_max_level = True
    for _gid, conds in GROUPS:
        if all(c in done for c in conds):
            continue
        is_max_level = False
        remaining_to_next = sum(1 for c in conds if c not in done)
        for c in conds:
            if c in WINRATE_CONDITIONS:
                next_target = WINRATE_CONDITIONS[c]
        break

    # metNext/gapPct 必须跟 conditions.py 的判定口径一致，而那边是 `>=`
    # （2026-09-19 从严判 `>` 统一过来的：`condition_states` 下发的
    # progressTarget 就是门槛值本身，胜率恰好等于门槛时进度条满格，严判会让用户
    # 看着满格的条永远过不了那一关）。三处——判定、进度条、这份摘要——现在同一个
    # 方向：够到门槛即算达标。
    # metNext/gapPct must agree with how conditions.py judges, which is `>=` as of
    # 2026-09-19 (unified from a strict `>`: condition_states hands the frontend
    # the threshold itself as progressTarget, so exactly-on-the-bar drew a full
    # bar that never completed). Judging, the progress bar and this summary now
    # read the same way: reaching the bar counts as met.
    met_next: bool | None = None
    gap_pct: float | None = None
    if next_target is not None and win_rate is not None:
        met_next = win_rate >= next_target
        gap_pct = 0.0 if met_next else round(max(next_target - win_rate, 0.0) * 100, 1)

    payload = {
        "winRate": win_rate,
        "windowDays": stats["window_days"],
        "trades": stats["trades"],
        "level": level,
        "title": LEVEL_TITLES[level - 1],
        "nextWinRateTarget": next_target,
        "metNext": met_next,
        "gapPct": gap_pct,
        "remainingToNext": remaining_to_next,
        "isMaxLevel": is_max_level,
    }
    shared_cache.set_json(f"winrate-summary:{user.id}", payload, ttl=_SUMMARY_CACHE_SECONDS)
    return payload


@router.get("/winrate-summary")
@limiter.limit(settings.RATE_LIMIT_GAMIFICATION)
def gamification_winrate_summary(request: Request, db: Session = Depends(get_db),
                                  user: User = Depends(require_gamification_visible)):
    return build_winrate_summary_payload(db, user)


@router.get("/me")
@limiter.limit(settings.RATE_LIMIT_GAMIFICATION)
def gamification_me(request: Request, db: Session = Depends(get_db),
                     user: User = Depends(require_gamification_visible)):
    return build_me_payload(db, user, judge=True)


@router.get("/leaderboard")
@limiter.limit(settings.RATE_LIMIT_LEADERBOARD)
def gamification_leaderboard(request: Request, board: str, period: str,
                              db: Session = Depends(get_db),
                              user: User = Depends(require_leaderboard_visible)):
    return build_leaderboard_payload(db, user, board, period)
