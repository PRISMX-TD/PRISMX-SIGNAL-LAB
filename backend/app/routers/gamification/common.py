"""路由和开关检查 / routers and visibility checks"""
import logging

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from app.models import User
from app.services.deps import get_current_user, get_db
from app.services.gamification import periods
from app.services.settings_store import get_gamification_settings


LEADERBOARD_BOARDS = ("return_pct", "win_rate")

# 榜单前 50 行的共享缓存时长。快照每轮重算后 snapshot_boards 会主动删键，这个 TTL
# 兜的只是上榜者改昵称 / 换佩戴勋章这类不触发重算的变化。
# TTL of the cached top 50. snapshot_boards deletes the key after every
# recompute; this only bounds changes that don't trigger one (a ranked user's
# nickname or equipped badge).
_BOARD_CACHE_SECONDS = 60
# 形状校验与 week/month → 当期 key 的解析在 services/gamification/periods（幸运轮盘按名次发券也用）。
# Shape check and week/month resolution live in services/gamification/periods (lucky issue uses them too).
_PERIOD_KEY_RE = periods.PERIOD_KEY_RE
resolve_period_key = periods.resolve_period_key

logger = logging.getLogger("prismx.gamification")

router = APIRouter(prefix="/gamification", tags=["gamification"])

# 单人判定节流：设计 §6 要求 /me 不能每次请求都跑全量判定（数据库查询代价不小），
# 但又要让用户操作后（如设了昵称、绑了账号）尽快看到新等级/勋章，60 秒是折中。
# 时间戳放在 services/shared_state（配了 REDIS_URL 全体 worker 共享，没配就是进程内），
# 键 60 秒过期：键在 = 60 秒内判过，不再判。
# Per-user judging throttle: §6 says /me can't re-run the full judging pass on
# every request (the queries aren't cheap), but a user should still see a new
# level/badge shortly after acting (setting a nickname, binding an account) —
# 60s is the compromise. The stamp lives in services/shared_state (shared across
# workers with REDIS_URL, in-process otherwise) as a key with a 60s expiry:
# key present = judged within the last 60s, skip.
_JUDGE_THROTTLE_SECONDS = 60


def _check_visible(db: Session, user: User) -> None:
    if user.role == "admin":
        return
    if not get_gamification_settings(db).get("user_visible"):
        raise HTTPException(403, "功能内测中，暂未开放 / Feature in beta, not yet available")


def require_gamification_visible(db: Session = Depends(get_db),
                                  user: User = Depends(get_current_user)) -> User:
    _check_visible(db, user)
    return user


def _check_leaderboard_visible(db: Session, user: User) -> None:
    if user.role == "admin":
        return
    if not get_gamification_settings(db).get("leaderboard_visible"):
        raise HTTPException(403, "排行榜内测中，暂未开放 / Leaderboard in beta, not yet available")


def require_leaderboard_visible(db: Session = Depends(get_db),
                                 user: User = Depends(get_current_user)) -> User:
    _check_leaderboard_visible(db, user)
    return user
