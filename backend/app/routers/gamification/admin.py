"""管理端 / admin endpoints"""
import json
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.models import Competition, LeaderboardSnapshot, User
from app.schemas import GamificationSettingsPatchIn
from app.services.audit import log_change
from app.services.deps import get_current_user, get_db, require_admin
from app.services.gamification import identity, periods
from app.services.gamification.boards.off_book import off_book_report
from app.services.gamification.finite import score_ok
from app.services.settings_store import (
    get_gamification_settings, invalidate_gamification_cache, save_gamification_settings,
)
from .common import LEADERBOARD_BOARDS, _PERIOD_KEY_RE
from .boards import build_leaderboard_payload
from .me import build_me_payload


# ---- 管理员端 / admin endpoints ----
# 权限收口方式同 tickets.admin_router / invite.admin_router 先例：路由本身不带
# require_admin，在 main.py 的 include_router(..., dependencies=[Depends(require_admin)])
# 里统一挂上，避免每个端点各写一遍。
# Auth is gated the same way as tickets.admin_router / invite.admin_router: the
# router itself carries no require_admin dependency — it's attached once in
# main.py's include_router(..., dependencies=[Depends(require_admin)]) instead
# of repeating it on every endpoint.
# 守卫写在 router 自己身上，不只靠 main.py 挂载处的 dependencies：以后谁单独
# include_router 这个对象（测试、拆服务），端点也不会裸奔。main.py 那一层保留，
# 两层都是 require_admin，重复校验的代价是一次角色比较。
# The guard lives on the router itself, not only on main.py's include_router:
# anyone including this router elsewhere still gets it. main.py keeps its own
# layer too; a duplicated role check costs nothing.
admin_router = APIRouter(prefix="/admin/gamification", tags=["admin"],
                         dependencies=[Depends(require_admin)])


@admin_router.get("/user/{user_id}")
def admin_inspect_user(user_id: str, db: Session = Depends(get_db)):
    """管理端检查器：目标用户的完整游戏化面板，触发一次真实判定（同 60 秒节流）。
    Admin inspector: the target user's full gamification panel, triggering a
    real judging pass (same 60s throttle)."""
    target = db.get(User, user_id)
    if target is None:
        raise HTTPException(404, "用户不存在 / User not found")
    payload = build_me_payload(db, target, judge=True)
    payload["email"] = target.email
    return payload


def _audit_settings_patch(db: Session, admin, old: dict, patch: dict) -> None:
    """管理员改游戏化设置的审计：逐键一行 `gamification:<存储键>`，只写真的变了的键
    （log_change 自己跳过没变的）。值走 json.dumps，与 admin._log_settings_diff 同一口径——
    True 与 "true"、1 与 1.0 不会被 str() 的差异误判成变化。随调用方的 commit 提交。

    这两个 PATCH 以前完全不留痕：「谁把比赛公开总开关打开了」「主推比赛是谁换的」都查不到。
    拿不到管理员身份（脚本 / 测试直接调路由函数、没走 FastAPI 注入）就不写：审计行的
    admin_user_id 是非空外键，硬写只会让保存本身失败。

    Per-key audit for the gamification settings, one `gamification:<store key>`
    row per key that actually changed (log_change skips the rest). Values go
    through json.dumps like admin._log_settings_diff, so True vs "true" or 1 vs 1.0
    don't read as changes. Rides the caller's commit. These two PATCHes used to
    leave no trace at all — "who switched competitions public" had no answer.
    Without an admin identity (a direct call that bypassed FastAPI injection) it
    writes nothing: admin_user_id is a NOT NULL FK, and forcing a row would only
    make the save itself fail.
    """
    if not isinstance(admin, User):
        return
    for key, new_value in patch.items():
        log_change(
            db, admin.id, admin.id, f"gamification:{key}",
            json.dumps(old.get(key), ensure_ascii=False),
            json.dumps(new_value, ensure_ascii=False),
        )


# snake_case 存储键 ↔ camelCase API 字段——两处写死在一起，改字段时两侧一起改。
# snake_case store keys <-> camelCase API fields, kept side by side so a
# field rename touches both at once.
_SETTINGS_KEY_MAP = {
    "user_visible": "userVisible",
    "leaderboard_visible": "leaderboardVisible",
    "competitions_visible": "competitionsVisible",
    "min_baseline_usd": "minBaselineUsd",
    "min_trades_return": "minTradesReturn",
    "min_trades_winrate": "minTradesWinrate",
    "winrate_require_profit": "winrateRequireProfit",
    "competitions_public_enabled": "competitionsPublicEnabled",
    "featured_competition_id": "featuredCompetitionId",
    "persona_visible": "personaVisible",
    "persona_ai_comment": "personaAiComment",
    "persona_demo_preview": "personaDemoPreview",
    "persona_goals": "personaGoals",
    "persona_agent_board": "personaAgentBoard",
    "persona_week_ai": "personaWeekAi",
}


def _settings_to_camel(data: dict) -> dict:
    return {camel: data[snake] for snake, camel in _SETTINGS_KEY_MAP.items()}


@admin_router.get("/settings")
def admin_get_settings(db: Session = Depends(get_db)):
    return _settings_to_camel(get_gamification_settings(db))


@admin_router.patch("/settings")
def admin_patch_settings(body: GamificationSettingsPatchIn, db: Session = Depends(get_db),
                         admin: User = Depends(require_admin)):
    """设置组局部更新：全字段可选，只改 model_fields_set 里出现过的那些——
    与 `/visibility` PATCH 共用同一份 settings_store 记录，靠
    `save_gamification_settings` 的读-合并-写语义组合，互不清空对方的键。

    Partial update for the settings group: only fields present in
    model_fields_set are touched. Shares the same settings_store record with
    the `/visibility` PATCH; composed via `save_gamification_settings`'s
    read-merge-write semantics so neither endpoint clobbers the other's keys.
    """
    sent = body.model_fields_set
    patch: dict = {}
    if "userVisible" in sent:
        patch["user_visible"] = bool(body.userVisible)
    if "leaderboardVisible" in sent:
        patch["leaderboard_visible"] = bool(body.leaderboardVisible)
    if "competitionsVisible" in sent:
        patch["competitions_visible"] = bool(body.competitionsVisible)
    if "minBaselineUsd" in sent:
        if body.minBaselineUsd is None or body.minBaselineUsd <= 0:
            raise HTTPException(400, "最低本金需大于 0 / Minimum baseline must be > 0")
        patch["min_baseline_usd"] = float(body.minBaselineUsd)
    if "minTradesReturn" in sent:
        if body.minTradesReturn is None or body.minTradesReturn < 1:
            raise HTTPException(400, "入榜笔数门槛需至少为 1 / Trade-count gate must be at least 1")
        patch["min_trades_return"] = int(body.minTradesReturn)
    if "minTradesWinrate" in sent:
        if body.minTradesWinrate is None or body.minTradesWinrate < 1:
            raise HTTPException(400, "入榜笔数门槛需至少为 1 / Trade-count gate must be at least 1")
        patch["min_trades_winrate"] = int(body.minTradesWinrate)
    if "winrateRequireProfit" in sent:
        patch["winrate_require_profit"] = bool(body.winrateRequireProfit)
    if "personaVisible" in sent:
        patch["persona_visible"] = bool(body.personaVisible)
    if "personaAiComment" in sent:
        patch["persona_ai_comment"] = bool(body.personaAiComment)
    if "personaDemoPreview" in sent:
        patch["persona_demo_preview"] = bool(body.personaDemoPreview)
    if "personaGoals" in sent:
        patch["persona_goals"] = bool(body.personaGoals)
    if "personaAgentBoard" in sent:
        patch["persona_agent_board"] = bool(body.personaAgentBoard)
    if "personaWeekAi" in sent:
        patch["persona_week_ai"] = bool(body.personaWeekAi)
    if "competitionsPublicEnabled" in sent:
        patch["competitions_public_enabled"] = bool(body.competitionsPublicEnabled)
    if "featuredCompetitionId" in sent:
        fid = (body.featuredCompetitionId or "").strip() or None
        # 只校验「存在」，不校验「此刻可公开」：管理员可以先指好下一场再打开它的公开开关；
        # 不可公开时 featured_competition_id() 自动退回自动挑选。
        # Only existence is checked, not public-ness: an admin may pin the next
        # competition before switching it public; featured_competition_id() falls
        # back to automatic selection meanwhile.
        if fid is not None and db.get(Competition, fid) is None:
            raise HTTPException(400, "主推比赛不存在 / Featured competition not found")
        patch["featured_competition_id"] = fid
    if patch:
        old = get_gamification_settings(db)
        save_gamification_settings(db, patch)
        _audit_settings_patch(db, admin, old, patch)
        db.commit()
        invalidate_gamification_cache()
    return _settings_to_camel(get_gamification_settings(db))


@admin_router.get("/leaderboard")
def admin_leaderboard(board: str, period: str, db: Session = Depends(get_db),
                       admin: User = Depends(get_current_user)):
    """管理端榜单预览：以请求管理员为 viewer，不受用户端 leaderboard_visible
    开关限制（该开关只挡用户端 /gamification/leaderboard）。
    Admin leaderboard preview: the requesting admin is the viewer, and this
    is not gated by leaderboard_visible (that gate only guards the
    user-facing /gamification/leaderboard).

    `reveal=True`：管理端额外看到 user_id / 昵称原文 / 邮箱，账户号也给完整值
    （用户端那份是打码的）——运营需要知道榜上是谁、对得上哪个账户。用户端那条
    路径永远不传这个参数。
    `reveal=True`: admins additionally see user_id / raw nickname / email and get
    the full account number (the user-facing one is masked) — operations needs to
    know who is on the board and which account it maps to. The user-facing path
    never passes this flag."""
    return build_leaderboard_payload(db, admin, board, period, reveal=True)


@admin_router.get("/leaderboard/off-book")
async def admin_leaderboard_off_book(period: str):
    """这一期上榜账户里，手动反向单可能垫高了成绩的（只提示，不改成绩）。要向券商读成交，几秒到
    十几秒，结果缓存 10 分钟。口径见 boards/off_book.py。
    Ranked accounts whose score may be propped up by opposite positions opened by hand in MT5. A hint
    only. Reads broker deals, so it takes seconds; cached for 10 minutes."""
    return await off_book_report(periods.resolve_period_key(period))


# 历史期数下拉最多列多少期：周榜两年、月榜三年，够运营回查，也挡住一次拉全表。
# How far back the history picker goes: two years of weeks, three of months.
_HISTORY_LIMIT = {"week": 104, "month": 36}


def _period_kind(key: str) -> str | None:
    if not _PERIOD_KEY_RE.match(key or ""):
        return None
    return "week" if "-W" in key else "month"


def _iso_utc(dt) -> str | None:
    if dt is None:
        return None
    return (dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).isoformat()


@admin_router.get("/leaderboard/periods")
def admin_leaderboard_periods(kind: str, db: Session = Depends(get_db)):
    """管理端历史期数：某一类（week / month）有快照的期 key，新的在前，带两张榜各自的
    上榜账户数与起止时间。进行中的那一期即使还没快照也放在第一行，下拉才有「本期」。
    快照行永不清理，所以每一期封存后的名次都还在库里，按 key 取即可（见 admin_leaderboard）。
    History periods for one kind, newest first, with per-board row counts and bounds.
    The running period is always listed first even before its first snapshot.
    Snapshot rows are never pruned, so every closed period's ranks are still there."""
    if kind not in _HISTORY_LIMIT:
        raise HTTPException(400, "未知周期类型 / Unknown period kind")
    now = datetime.now(timezone.utc)
    current = periods.week_key(now) if kind == "week" else periods.month_key(now)
    counts: dict[str, dict[str, int]] = {}
    for key, board, n in (db.query(LeaderboardSnapshot.period_key, LeaderboardSnapshot.board,
                                   func.count(LeaderboardSnapshot.id))
                            .filter(LeaderboardSnapshot.period_key.notlike("comp:%"))
                            .group_by(LeaderboardSnapshot.period_key, LeaderboardSnapshot.board)):
        if _period_kind(key) == kind:
            counts.setdefault(key, {})[board] = n
    counts.setdefault(current, {})
    out = []
    # 「2026-W05」与「2026-10」各自按字典序就是时间序（周号、月份都补了两位零）。
    # Both key shapes sort chronologically as strings (zero-padded week / month).
    for key in sorted(counts, reverse=True)[:_HISTORY_LIMIT[kind]]:
        try:
            start, end = periods.period_bounds(key)
        except (ValueError, TypeError):
            continue
        out.append({
            "periodKey": key, "current": key == current,
            "start": start.isoformat(), "end": end.isoformat(),
            "counts": {b: counts[key].get(b, 0) for b in LEADERBOARD_BOARDS},
        })
    return {"periods": out}


@admin_router.get("/leaderboard/user/{user_id}")
def admin_leaderboard_user_history(user_id: str, db: Session = Depends(get_db)):
    """管理端某人的周 / 月榜历史：每一期、每张榜、每个账户的名次与分数（比赛榜不在内）。
    One user's weekly / monthly board history: rank and score per period, board and
    account, newest period first. Competition boards are excluded."""
    target = db.get(User, user_id)
    if target is None:
        raise HTTPException(404, "用户不存在 / User not found")
    rows = (db.query(LeaderboardSnapshot)
              .filter(LeaderboardSnapshot.user_id == user_id,
                      LeaderboardSnapshot.period_key.notlike("comp:%"))
              .all())
    keys = {r.period_key for r in rows}
    totals = dict(((k, b), n) for k, b, n in
                  db.query(LeaderboardSnapshot.period_key, LeaderboardSnapshot.board,
                           func.count(LeaderboardSnapshot.id))
                    .filter(LeaderboardSnapshot.period_key.in_(keys))
                    .group_by(LeaderboardSnapshot.period_key, LeaderboardSnapshot.board)) if keys else {}
    entries = []
    for r in rows:
        kind = _period_kind(r.period_key)
        if kind is None or not score_ok(r.score):
            continue
        entries.append({
            "periodKey": r.period_key, "kind": kind, "board": r.board,
            "login": r.mt5_login, "rank": r.rank, "total": totals.get((r.period_key, r.board), 0),
            "score": r.score, "sample": r.sample, "computedAt": _iso_utc(r.computed_at),
        })
    entries.sort(key=lambda e: (e["board"], e["rank"]))
    entries.sort(key=lambda e: e["periodKey"], reverse=True)
    return {"userId": target.id, "email": target.email,
            "displayName": identity.display_name(target.nickname, target.email),
            "entries": entries}
