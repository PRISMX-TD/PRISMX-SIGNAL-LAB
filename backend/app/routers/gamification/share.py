"""分享卡和公开主页 / share cards and public profiles"""
import math
import re
from datetime import datetime, timezone

from fastapi import Depends, HTTPException, Request
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.rate_limit import limiter
from app.models import (
    ClosedTrade, Competition, CompetitionParticipant, LeaderboardSnapshot, PeriodBaseline, User,
    UserBadge, UserTask,
)
from app.services import shared_cache
from app.services.deps import get_current_user, get_db
from app.services.gamification import (
    BADGES, LEVEL_TITLES, compute_comprehensive_stats, equipped_list, identity, level_of, periods,
)
from app.services.gamification.boards import (
    _resolved_in_period, as_resolved, board_gates, load_carry, period_entries, position_capitals,
    return_score,
)
from app.services.gamification.finite import finite_or_none, score_ok
from app.services.settings_store import get_gamification_settings
from .common import LEADERBOARD_BOARDS, require_leaderboard_visible, router


# ---- 分享卡收益率 / share-card returns ----
# 分享卡上的收益率必须和收益榜同一个数（2026-10-01 用户定的口径）：分母是收益榜的
# 「当时本金」——期初基线 + 截至当时的出入金，不含已实现盈亏——而不是前端拿当前余额
# 倒推的估算。这里只读当前用户自己的基线，复用 boards 的同一组函数，不另起一套算法。
# 没有基线（该账户这个月没拍照）或本金低于入榜门槛时返回 null，前端就不显示百分比。
# Share-card returns must equal the return board's number (product call, 2026-10-01):
# the denominator is the board's capital-at-time (period baseline + flows so far, excluding
# realized P&L), not a frontend estimate from today's balance. Reads only the caller's own
# baselines and reuses the boards functions. null when there's no baseline or the capital
# is under the board floor, and the frontend then shows no percentage.
_MONTH_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")


def _share_baseline(db: Session, user: User, login: str, period_key: str):
    return db.query(PeriodBaseline).filter(
        PeriodBaseline.user_id == user.id, PeriodBaseline.mt5_login == login,
        PeriodBaseline.period_key == period_key).first()


@router.get("/share/month")
@limiter.limit(settings.RATE_LIMIT_GAMIFICATION)
def gamification_share_month(request: Request, login: str, month: str,
                              db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """月度成绩单：与月榜同口径的收益率 + 归期内的整仓盈亏、笔数、胜数。
    Monthly card: the month board's return plus the period's resolved P&L, count and wins."""
    if not _MONTH_RE.match(month):
        raise HTTPException(status_code=422, detail="bad month")
    b = _share_baseline(db, user, login, month)
    if b is None:
        return {"returnPct": None, "total": None, "trades": None, "wins": None}
    resolved = _resolved_in_period(db, user.id, {login}, month, {login: b.taken_at},
                                   with_pid=True).get(login, [])
    gates = board_gates(get_gamification_settings(db))
    # 收益率与月榜同一个数，含到期没平的亏损单；下面的盈亏、笔数、胜数只列已平仓的。
    # The return matches the month board, open losers included; the totals below are closed trades.
    entries = period_entries(b, resolved, periods.period_bounds(month)[1],
                             load_carry(db, month, {user.id}).get((user.id, login)))
    scored = return_score(b, as_resolved(entries), gates["min_baseline_usd"],
                          scores=[e.score for e in entries]) if entries else None
    profits = [p for _o, _c, p, _pid in resolved]
    return {
        "returnPct": scored[0] * 100 if scored else None,
        "total": sum(profits),
        "trades": len(profits),
        "wins": sum(1 for p in profits if p > 0),
    }


@router.get("/share/trade")
@limiter.limit(settings.RATE_LIMIT_GAMIFICATION)
def gamification_share_trade(request: Request, login: str, position: int | None = None,
                              db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """单笔战报：这笔盈亏 ÷ 收益榜对这笔仓位用的本金（开/平仓时刻本金取较大者）。

    盈亏、开 / 平仓时刻一律取服务端存的**本人**这笔仓位（login + 仓位号）的平仓腿，只认
    verified（与收益榜同口径）；不信客户端给的任何数字——以前随便填个盈利就能拿到
    一张「官方口径」的高收益率战报。找不到这笔仓位（不存在 / 不是本人的）→ 404。
    不带 position 的请求返回 null（前端就不显示百分比）。
    Single trade: profit over the capital the return board uses for this position. The
    P&L and open/close instants come from the caller's own stored verified legs for
    (login, position); no client-supplied figure is trusted. Unknown / not owned → 404.
    A request without `position` gets null."""
    if position is None:
        return {"returnPct": None}
    legs = (
        db.query(ClosedTrade)
        .filter(ClosedTrade.user_id == user.id, ClosedTrade.mt5_login == login,
                ClosedTrade.position_ticket == position)
        .all()
    )
    if not legs:
        raise HTTPException(status_code=404, detail="trade not found")
    legs = [l for l in legs if l.verified is True and l.profit is not None and math.isfinite(l.profit)]
    open_times = [l.open_time for l in legs if l.open_time is not None]
    if not legs or not open_times:
        # 没有核验过的腿，或旧记录缺开仓时间（取不到「开仓时本金」）：不给百分比。
        # No verified legs, or a legacy row without open time: no percentage.
        return {"returnPct": None}
    aware = lambda dt: dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)  # noqa: E731
    opened = aware(min(open_times))
    closed = aware(max(l.closed_at for l in legs))
    profit = sum(l.profit for l in legs)
    b = _share_baseline(db, user, login, periods.month_key(closed))
    if b is None:
        return {"returnPct": None}
    gates = board_gates(get_gamification_settings(db))
    # 与月榜同一个 position_capitals：不够门槛 → null；够的话分母还要加上本月此前不计入
    # 的单的盈利。把这笔追加在末尾取最后一个：它若已在 resolved 里，重复的「计入」仓位
    # 不影响任何分母（只有不计入的仓位进累计）。
    # Same position_capitals as the month board: below the floor → null, otherwise the
    # denominator also carries this month's earlier skipped profit. Appending this trade
    # and reading the last slot is safe even if it's already in `resolved`: a duplicate
    # counted position feeds no denominator (only skipped ones accumulate).
    resolved = _resolved_in_period(db, user.id, {login}, b.period_key, {login: b.taken_at}).get(login, [])
    denom = position_capitals(b, resolved + [(opened, closed, profit)], gates["min_baseline_usd"])[-1]
    if denom is None:
        return {"returnPct": None}
    return {"returnPct": profit / denom * 100}


# ---- 公开主页 / public profile（设计与取舍见 .trae 文档：产品文档 §5.6）----
# 交易画像是 365 天整仓聚合，重；只在对方开了 stats_public（或本人自看）时算，
# 并按 public_id 缓存 60 秒——与仪表盘胜率摘要同一手法。其余块都是按 user_id
# 索引的单表查询，不缓存。
# The trading-stats block is a 365-day full-position aggregation — computed only
# when the owner has stats_public on (or is viewing themself) and cached 60s per
# public_id, same technique as the dashboard win-rate summary. Every other block
# is a single indexed query and is not cached.
_PROFILE_STATS_CACHE_SECONDS = 60
MSG_PROFILE_NOT_FOUND = "该用户未公开主页 / Profile not available"


def _profile_stats(db: Session, target: User) -> dict:
    key = f"profile-stats:{target.public_id}"
    cached = shared_cache.get_json(key)
    if cached is not None:
        return cached
    stats = compute_comprehensive_stats(db, target.id)
    payload = {"winRate": stats["win_rate"], "windowDays": stats["window_days"], "trades": stats["trades"]}
    shared_cache.set_json(key, payload, ttl=_PROFILE_STATS_CACHE_SECONDS)
    return payload


def build_profile_payload(db: Session, viewer: User, public_id: str) -> dict:
    """他人主页负载。找不到与退榜（leaderboard_opt_out）都是同一个 404——退榜的
    语义就是「不想被看见」，且两种情况不可区分，免得拿 404/403 之差探测某个 id 是否存在。
    Profile payload. Unknown id and opted-out (leaderboard_opt_out) both 404 with the
    same message: opting out means "don't show me", and keeping the two
    indistinguishable stops the status code from leaking whether an id exists."""
    target = db.query(User).filter(User.public_id == public_id).first() if public_id else None
    if target is None or target.leaderboard_opt_out:
        raise HTTPException(404, MSG_PROFILE_NOT_FOUND)
    is_self = target.id == viewer.id

    done = {t.task_id for t in db.query(UserTask).filter(UserTask.user_id == target.id)}
    level = level_of(done)
    owned = {b.badge_id: b for b in db.query(UserBadge).filter(UserBadge.user_id == target.id)
             if b.badge_id in BADGES}
    # 勋章墙按注册表顺序列已获得的；不带进度、不带全站拥有人数（那是本人成就页的详情层）。
    # The badge wall lists earned badges in registry order — no progress, no
    # sitewide holder counts (those belong to the owner's own achievements page).
    badges = [{
        "id": bid, "tier": owned[bid].tier or 0,
        "awardedAt": owned[bid].awarded_at.isoformat() if owned[bid].awarded_at else None,
    } for bid in BADGES if bid in owned]
    equipped = [{"id": bid, "tier": owned[bid].tier or 0}
                for bid in equipped_list(target) if bid in owned]

    now = datetime.now(timezone.utc)
    boards = []
    for period, key in (("week", periods.week_key(now)), ("month", periods.month_key(now))):
        for board in LEADERBOARD_BOARDS:
            rows = (db.query(LeaderboardSnapshot)
                      .filter(LeaderboardSnapshot.board == board,
                              LeaderboardSnapshot.period_key == key,
                              LeaderboardSnapshot.user_id == target.id)
                      .order_by(LeaderboardSnapshot.rank).all())
            boards.append({
                "board": board, "period": period, "periodKey": key,
                # 账户号与榜单行（见 build_board_rows_payload 的 shown_login）同一个口径：
                # 别人的主页只给打码号，本人自看才是真号。主页是「拿到 public_id
                # 就能看」的入口，比榜单更容易被遍历，口径不能比榜单松。
                # Same rule as a board row (see shown_login in build_board_rows_payload):
                # another user's profile shows the masked number, only the owner
                # sees the real one. A profile is reachable by public_id alone, so
                # it must not be laxer than the board it mirrors.
                "entries": [{
                    "login": r.mt5_login if is_self else identity.mask_account(r.mt5_login),
                    "rank": r.rank, "score": r.score,
                # 非有限分数（修复前的旧数据）不上主页，与榜单同一口径（见 finite.py）。
                # Non-finite (pre-fix) scores stay off the profile, as on the boards.
                } for r in rows if score_ok(r.score)],
            })

    comps = (db.query(CompetitionParticipant, Competition)
               .join(Competition, Competition.id == CompetitionParticipant.competition_id)
               .filter(CompetitionParticipant.user_id == target.id,
                       CompetitionParticipant.final_rank.isnot(None),
                       CompetitionParticipant.disqualified.is_(False),
                       Competition.status == "settled")
               .order_by(Competition.ends_at.desc(), CompetitionParticipant.final_rank.asc())
               .all())
    # 参赛账户号同样打码——比赛战绩块和上面的榜单块是同一条泄露面，
    # 两处必须一起收口，否则从战绩里照样能读出别人的账户号。
    # The competition block masks the account the same way; it is the same leak
    # surface as the boards block above and has to be closed together with it.
    competitions = [{
        "id": c.id, "name": c.name,
        "login": p.mt5_login if is_self else identity.mask_account(p.mt5_login),
        "finalRank": p.final_rank, "finalScore": finite_or_none(p.final_score),
    } for p, c in comps]

    stats = _profile_stats(db, target) if (target.stats_public or is_self) else None
    created = target.created_at
    return {
        "displayName": identity.display_name(target.nickname, target.email),
        "isSelf": is_self,
        "level": level,
        "title": LEVEL_TITLES[level - 1],
        "equippedBadges": equipped,
        "memberSince": created.strftime("%Y-%m") if created else None,
        "badges": badges,
        "boards": boards,
        "competitions": competitions,
        "stats": stats,
        "statsPublic": bool(target.stats_public),
    }


@router.get("/profile/{public_id}")
@limiter.limit(settings.RATE_LIMIT_LEADERBOARD)
def gamification_profile(request: Request, public_id: str, db: Session = Depends(get_db),
                          user: User = Depends(require_leaderboard_visible)):
    return build_profile_payload(db, user, public_id)
