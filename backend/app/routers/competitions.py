"""比赛（设计 §1.7/§1.8/§1.9，Phase 3 Task 5/6）：管理端 CRUD/状态推进/参赛管理/
终审 + 用户端公开列表/详情/报名。

用户端 `router`（本任务）与管理端 `admin_router`（Task 5）拆成两个 router 是照
gamification.py 的先例——权限收口方式也一样：admin_router 本身不带 require_admin，
在 main.py 的 include_router(..., dependencies=[Depends(require_admin)]) 里统一
挂上；用户端则是每个端点各自挂 `require_competitions_visible`（内测开关，克隆自
gamification.py 的 `require_leaderboard_visible`）。
"""
from datetime import datetime, timezone
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.rate_limit import limiter
from app.models import (
    Competition, CompetitionParticipant, LeaderboardSnapshot, PeriodBaseline, User,
    UserNotification)
from app.services import shared_cache
from app.services.audit import log_change as _log_change
from app.routers.gamification import build_board_rows_payload
from app.schemas import (
    CompetitionCreateIn, CompetitionParticipantPatchIn, CompetitionPatchIn,
    CompetitionPublicNameIn, CompetitionRegisterIn, CompetitionSettleIn)
from app.services.deps import get_current_user, get_db, require_admin
from app.services.gamification import identity
from app.services.gamification.badges import equipped_badge_tiers
from app.services.gamification.finite import (
    finite_board as _finite_board, finite_or_none as _finite_or_none, score_ok as _score_ok,
    scrub as _scrub)
from app.services.gamification.competitions import (
    TRACKS, auto_enroll, comp_gates, comp_period_key, competition_integrity,
    participant_details, refresh_comp_board, register_participant, settle_competition)
from app.services.gamification.public_board import (
    build_funnel, build_public_payload, is_publicly_viewable, public_cache_key)
from app.services.open_account import resolve_open_account_for_user
from app.services.notification_feed import (
    KIND_COMP_PUBLIC_NAME, create_notification, notify_ws)
from app.services.settings_store import get_gamification_settings
from app.utils.timeutil import aware as _aware

# ---- 用户端 / user-facing ----
router = APIRouter(prefix="/competitions", tags=["competitions"])

MSG_COMP_NOT_FOUND = "比赛不存在 / Competition not found"
MSG_ENTRY_NOT_FOUND = "参赛条目不存在 / Entry not found"


def _check_competitions_visible(db: Session, user: User) -> None:
    if user.role == "admin":
        return
    if not get_gamification_settings(db).get("competitions_visible"):
        raise HTTPException(403, "比赛内测中，暂未开放 / Competitions in beta, not yet available")


def require_competitions_visible(db: Session = Depends(get_db),
                                  user: User = Depends(get_current_user)) -> User:
    _check_competitions_visible(db, user)
    return user


# 非有限分数的出口清洗（finalScore -> null，榜单行整行不出）统一在 services/gamification/finite.py；
# 常设榜、比赛榜（build_board_rows_payload）与公开页（build_public_payload）出口处已经清洗过，
# 这里再套一层是幂等的兜底。
# Non-finite score sanitising (finalScore -> null, board rows dropped) lives in
# services/gamification/finite.py; build_board_rows_payload and build_public_payload already
# apply it, so the wrappers here are an idempotent second layer.


def _summary_out(comp: Competition, top: list[dict] | None = None,
                 participants: int = 0) -> dict:
    top = top or []
    return {
        # 榜首三行（列表头版的跑马灯用）与参赛账户数，由 _leaders / 列表端点一次
        # 查齐；champion 只在已终审时给（荣誉墙用），其余 None。
        # Top three rows (for the list front page's ticker) and the entered-account
        # count, fetched for all rows at once; champion only once settled (hall of
        # champions), None otherwise.
        "top": top,
        "participants": participants,
        "champion": top[0] if comp.status == "settled" and top else None,
        "id": comp.id,
        "name": comp.name,
        "description": comp.description,
        "metric": comp.metric,
        "enrollment": comp.enrollment,
        "status": comp.status,
        # 用户端也要知道赛道：报名时账户选择器按它过滤（实盘赛只列实盘、
        # 模拟赛只列模拟），否则模拟赛的选择器会是空的。
        # The user side needs the track too: the registration selector filters by it
        # (a live competition lists live accounts, a demo one lists demo accounts);
        # without it a demo competition would show an empty selector.
        "track": comp.track,
        "regOpensAt": comp.reg_opens_at.isoformat() if comp.reg_opens_at else None,
        "regClosesAt": comp.reg_closes_at.isoformat() if comp.reg_closes_at else None,
        "startsAt": comp.starts_at.isoformat() if comp.starts_at else None,
        "endsAt": comp.ends_at.isoformat() if comp.ends_at else None,
        "prizeNote": comp.prize_note,
    }


def _leaders(db: Session, comps: list[Competition]) -> dict[str, list[dict]]:
    """各场比赛的前三行 → {comp_id: [{displayName, score, equippedBadge}, ...]}，
    按名次排好。一次 IN 查询取所有 rank<=3 的快照行，再一次取用户，不逐场查；
    名字与榜单行同一个 identity.display_name（昵称原样）；卡片上只有名次、名字
    与分数，不带账户号，所以这里没有打码一说。只认 board == comp.metric 的行——
    同一个 period_key 理论上只有一种 board，防御性地过滤一下。
    Top-three snapshot rows per competition → {comp_id: [...]} in rank order. One
    IN query for every rank<=3 row, one for the users, no per-competition lookups;
    names come from the same identity.display_name the board rows use. These card
    previews carry no account number at all, so nothing needs masking here. Only
    rows whose board matches comp.metric count; a period_key should only ever
    carry one board, so this is a defensive filter."""
    by_key = {comp_period_key(c.id): c for c in comps}
    if not by_key:
        return {}
    rows = (db.query(LeaderboardSnapshot)
              .filter(LeaderboardSnapshot.period_key.in_(list(by_key)),
                      LeaderboardSnapshot.rank <= 3)
              .order_by(LeaderboardSnapshot.rank)
              .all())
    users = ({u.id: u for u in db.query(User).filter(User.id.in_({r.user_id for r in rows}))}
             if rows else {})
    badge_tiers = equipped_badge_tiers(db, users.values())
    out: dict[str, list[dict]] = {}
    for r in rows:
        comp = by_key[r.period_key]
        if r.board != comp.metric:
            continue
        # 修复前写进库的非有限分数：整行不进前三预览（见 _finite_board）。
        # A non-finite score stored before the fix stays out of the preview (see _finite_board).
        if not _score_ok(r.score):
            continue
        u = users.get(r.user_id)
        out.setdefault(comp.id, []).append({
            "displayName": identity.display_name(
                u.nickname if u else None, u.email if u else None),
            "score": r.score,
            "equippedBadge": u.equipped_badge if u else None,
            "equippedBadgeTier": badge_tiers.get(r.user_id, 0),
            "profileId": u.public_id if u else None,
        })
    return out


def _get_public_comp_or_404(db: Session, comp_id: str) -> Competition:
    """草稿对用户端一律视同不存在——404 不区分「没有这条记录」和「记录还在
    draft」，避免把「有一场比赛正在筹备」这个信息透给未获授权查看的用户。"""
    comp = db.get(Competition, comp_id)
    if comp is None or comp.status == "draft":
        raise HTTPException(404, MSG_COMP_NOT_FOUND)
    return comp


# 列表全员同值（可见性在依赖里按人判，不进缓存），10 秒共享缓存。影响它的写入在提交后主动删键；
# 到点开赛 / 结束与榜单刷新靠 TTL。
# The list is identical for everyone (visibility is checked per user in the dependency, never
# cached): 10s shared cache. Writes that affect it delete the key after commit; scheduled
# status changes and board refreshes rely on the TTL.
LIST_CACHE_KEY = "comp:list"
LIST_CACHE_TTL = 10


@router.get("")
@limiter.limit(settings.RATE_LIMIT_COMPETITION)
def list_competitions(request: Request, db: Session = Depends(get_db),
                       user: User = Depends(require_competitions_visible)):
    """非 draft 比赛按状态分组；ended/settled 统一归 finished。upcoming 按开赛时间
    正序（最快开始的排前面），running/finished 按开赛时间倒序（最新的排前面）。
    """
    return shared_cache.cached_json(LIST_CACHE_KEY, LIST_CACHE_TTL, lambda: _list_payload(db))


def _list_payload(db: Session) -> dict:
    comps = db.query(Competition).filter(Competition.status != "draft").all()
    upcoming = sorted((c for c in comps if c.status == "upcoming"), key=lambda c: c.starts_at)
    running = sorted((c for c in comps if c.status == "running"),
                      key=lambda c: c.starts_at, reverse=True)
    finished = sorted((c for c in comps if c.status in ("ended", "settled")),
                       key=lambda c: c.starts_at, reverse=True)
    leaders = _leaders(db, running + finished)
    # 参赛数复用管理端同一个分组查询（含被取消资格的条目：报了名就是参赛）。
    # The count reuses the admin side's grouped query (disqualified entries
    # included: entered is entered).
    counts = _participant_counts(db, [c.id for c in comps])
    out = lambda c: _summary_out(c, leaders.get(c.id), counts.get(c.id, 0))  # noqa: E731
    return {
        "upcoming": [out(c) for c in upcoming],
        "running": [out(c) for c in running],
        "finished": [out(c) for c in finished],
    }


@router.get("/{comp_id}")
@limiter.limit(settings.RATE_LIMIT_COMPETITION)
def get_competition(request: Request, comp_id: str, db: Session = Depends(get_db),
                     user: User = Depends(require_competitions_visible)):
    """详情 + 实时榜（读快照，行构造复用 `build_board_rows_payload`——对 upcoming
    比赛而言快照还没有任何行，返回空 rows/me=None，函数本身不需要区分状态）+
    当前用户在本场比赛下的参赛条目 + pendingSettle（ended 且未终审）。

    与 `POST /register` 同样挂 `RATE_LIMIT_COMPETITION`（同 gamification.py 的
    `/me`、`/leaderboard` 两个 GET 都挂限流的先例一致）——这里每次调用都会跑一遍
    `build_board_rows_payload`，开关翻开后大概率被前端轮询，不该是唯一不设限的
    公开端点。
    """
    comp = _get_public_comp_or_404(db, comp_id)
    # 读之前先按需刷新：进行中的比赛不必等每小时那趟循环，最多 20 秒陈旧
    # （refresh_comp_board 自带节流，多人同时轮询也只真算一次）。
    # Refresh before reading: a running competition doesn't wait for the hourly pass,
    # so the board is at most ~20s stale (refresh_comp_board throttles itself, so
    # simultaneous pollers still trigger only one real recompute).
    refresh_comp_board(db, comp)
    board = build_board_rows_payload(db, user, comp.metric, comp_period_key(comp.id),
                                      gates_override=_comp_gates(db, comp))
    my_rows = (db.query(CompetitionParticipant)
                 .filter(CompetitionParticipant.competition_id == comp.id,
                         CompetitionParticipant.user_id == user.id)
                 .order_by(CompetitionParticipant.registered_at.asc()).all())
    # 本人各条目的已判定笔数（报名后引导「已平仓 x / N」用），取同一份快照；没上榜为 None。
    # Resolved-trade count per own entry (for the "closed x / N" guide), from the
    # same snapshot; None when the entry isn't on the board.
    samples = dict(db.query(LeaderboardSnapshot.mt5_login, LeaderboardSnapshot.sample)
                     .filter(LeaderboardSnapshot.board == comp.metric,
                             LeaderboardSnapshot.period_key == comp_period_key(comp.id),
                             LeaderboardSnapshot.user_id == user.id).all())
    # 参赛数与列表页同一个分组查询；以前这里漏传，详情页永远显示 0。
    # Same grouped count as the list; it used to be omitted here, so detail showed 0.
    counts = _participant_counts(db, [comp.id])
    out = _summary_out(comp, participants=counts.get(comp.id, 0))
    out["board"] = _finite_board(board)
    # 本场此刻是否有公开页（分享卡二维码指向 /c/<id> 用，设计 §4）。
    # Whether this competition has a public page right now (share-card QR, §4).
    out["publicView"] = is_publicly_viewable(db, comp)
    # 站内准备清单的「开户」一步用本场开户链接（设计 §4）；用户有归属代理、且代理填了
    # 自己的开户链接，就换成代理的（services/open_account）。
    # The in-app checklist's open-account step uses this competition's URL (§4), or
    # the owning agent's own when they have one.
    open_url = resolve_open_account_for_user(db, comp, user)
    out["openAccountUrl"] = open_url
    # 换成了代理的链接时标出来：前端对代理链接按 Make Capital 白名单再验一道，比赛自己的
    # （管理员填的，后端只要求 https）照常显示。与比赛的相同就当比赛的。
    # Flag an agent-supplied URL: the frontend re-checks agent links against the Make
    # Capital allowlist, while the competition's own (admin-set, https-only server-side)
    # shows as before. Identical to the competition's counts as the competition's.
    out["openAccountFromAgent"] = bool(open_url) and open_url != comp.open_account_url
    out["myEntries"] = [{
        "login": p.mt5_login,
        "scoringFrom": p.scoring_from.isoformat() if p.scoring_from else None,
        "finalRank": p.final_rank,
        "finalScore": _finite_or_none(p.final_score),
        "disqualified": p.disqualified,
        "sample": samples.get(p.mt5_login),
        "publicName": p.public_name,
    } for p in my_rows]
    out["pendingSettle"] = comp.status == "ended"
    return out


@router.post("/{comp_id}/register")
@limiter.limit(settings.RATE_LIMIT_COMPETITION)
def register_for_competition(request: Request, comp_id: str, body: CompetitionRegisterIn,
                              db: Session = Depends(get_db),
                              user: User = Depends(require_competitions_visible)):
    comp = _get_public_comp_or_404(db, comp_id)
    participant = register_participant(db, comp, user, body.mt5Login, now=datetime.now(timezone.utc))
    shared_cache.delete(LIST_CACHE_KEY)  # 参赛数立刻更新 / participant count updates at once
    return {
        "login": participant.mt5_login,
        "scoringFrom": participant.scoring_from.isoformat() if participant.scoring_from else None,
    }


@router.patch("/{comp_id}/entries/{login}/public-name")
@limiter.limit(settings.RATE_LIMIT_COMPETITION)
def set_entry_public_name(request: Request, comp_id: str, login: str,
                          body: CompetitionPublicNameIn, db: Session = Depends(get_db),
                          user: User = Depends(require_competitions_visible)):
    """本人切换某个参赛条目在公开榜上是否显示昵称（设计 §1.8）。只认自己的条目，
    别人的与不存在的一律 404（不区分）。管理员的 name_hidden 仍然优先。
    Toggle whether one's own entry shows the nickname on the public board. Only
    one's own entries; anything else is the same 404. The admin's name_hidden
    still wins."""
    comp = _get_public_comp_or_404(db, comp_id)
    p = (db.query(CompetitionParticipant)
           .filter(CompetitionParticipant.competition_id == comp.id,
                   CompetitionParticipant.mt5_login == login,
                   CompetitionParticipant.user_id == user.id).first())
    if p is None:
        raise HTTPException(404, MSG_ENTRY_NOT_FOUND)
    p.public_name = bool(body.show)
    db.commit()
    shared_cache.delete(public_cache_key(comp.id))
    return {"login": p.mt5_login, "publicName": p.public_name}


# ---- 管理员端 / admin endpoints ----
# 权限收口方式同 gamification.admin_router 先例：见模块docstring。
# 守卫写在 router 自己身上（见 gamification.py 同一处的说明）。
# Guard on the router itself (see the note in gamification.py).
admin_router = APIRouter(prefix="/admin/competitions", tags=["admin"],
                         dependencies=[Depends(require_admin)])

_METRICS = ("return_pct", "win_rate")
_ENROLLMENTS = ("signup", "auto")
# draft→upcoming→running→ended 只进不退一步；settled 只能走 /settle 端点，PATCH
# 一律拒绝（哪怕当前状态是 ended，"相邻"也不包含它——见 PATCH 端点里用到 _ADVANCE 的那一处）。
_ADVANCE = {"draft": "upcoming", "upcoming": "running", "running": "ended"}
# 非 draft 状态下 PATCH 仅允许改这些「文案 + 报名窗口」字段；其余出现在
# model_fields_set 里一律 400。
_NON_DRAFT_ALLOWED = {"name", "description", "prizeNote", "regOpensAt", "regClosesAt",
                      "publicView", "openAccountUrl"}

MSG_START_BEFORE_END = "开赛时间需早于结束时间 / Start must precede end"
MSG_SIGNUP_WINDOW = "报名制比赛需设置报名窗口 / Signup competitions require a registration window"
MSG_UNKNOWN_METRIC = "未知计分指标 / Unknown metric"
MSG_UNKNOWN_ENROLLMENT = "未知参赛方式 / Unknown enrollment mode"
MSG_UNKNOWN_TRACK = "未知参赛账户类型 / Unknown account track"
MSG_BAD_MIN_BASELINE = "最低本金需大于 0 / Minimum baseline must be > 0"
MSG_BAD_MAX_BASELINE = "最高本金需大于 0 / Maximum baseline must be > 0"
MSG_BASELINE_RANGE = "最低本金不能高于最高本金 / Minimum baseline cannot exceed the maximum"
MSG_BAD_MIN_TRADES = "最低笔数需至少为 1 / Minimum trade count must be at least 1"
MSG_NON_DRAFT_FIELDS = "比赛开始后仅可修改文案与报名窗口 / Only copy and registration window are editable after draft"
MSG_STATUS_SEQUENCE = "状态只能按顺序推进 / Status can only advance sequentially"
MSG_SETTLED_FROZEN = "已终审的比赛不可再改参赛状态 / Settled competitions are frozen"
MSG_PUBLIC_DEMO_SIGNUP = "仅模拟赛且报名制的比赛可公开 / Only demo, sign-up competitions can be public"
MSG_PUBLIC_NEEDS_URL = "公开比赛需填写本场开户链接 / A public competition needs an open-account URL"
MSG_BAD_OPEN_URL = "开户链接需为 https 地址 / Open-account URL must start with https://"
MSG_PARTICIPANT_NOT_FOUND = "参赛条目不存在 / Participant not found"


def _validate_core(metric: str, enrollment: str,
                    starts_at: datetime | None, ends_at: datetime | None) -> None:
    if metric not in _METRICS:
        raise HTTPException(400, MSG_UNKNOWN_METRIC)
    if enrollment not in _ENROLLMENTS:
        raise HTTPException(400, MSG_UNKNOWN_ENROLLMENT)
    if starts_at is None or ends_at is None or not (_aware(starts_at) < _aware(ends_at)):
        raise HTTPException(400, MSG_START_BEFORE_END)


def _validate_options(track: str | None, min_baseline: float | None,
                       min_trades: int | None, max_baseline: float | None = None) -> None:
    """赛道白名单 + 门槛的下限。都允许为 None（跟随默认/全局、不设上限），只有
    给了值才校验——空值和坏值是两回事，不能一起拒。上下限都给了时要求
    min ≤ max；相等是合法的，意思是「只收这一个金额」。
    Track whitelist plus the floors for the gates. All may be None (follow the
    default / the global settings, no ceiling); only a supplied value is checked,
    since "absent" and "invalid" are different things. With both bounds given,
    min ≤ max; equal is valid and means "this exact amount only"."""
    if track is not None and track not in TRACKS:
        raise HTTPException(400, MSG_UNKNOWN_TRACK)
    if min_baseline is not None and min_baseline <= 0:
        raise HTTPException(400, MSG_BAD_MIN_BASELINE)
    if max_baseline is not None and max_baseline <= 0:
        raise HTTPException(400, MSG_BAD_MAX_BASELINE)
    if min_baseline is not None and max_baseline is not None and min_baseline > max_baseline:
        raise HTTPException(400, MSG_BASELINE_RANGE)
    if min_trades is not None and min_trades < 1:
        raise HTTPException(400, MSG_BAD_MIN_TRADES)


def _validate_reg_window(enrollment: str, reg_opens_at: datetime | None,
                          reg_closes_at: datetime | None) -> None:
    """signup 赛必须给两端且 opens<closes；报名窗口允许与比赛重叠（开赛后仍可
    补报名——scoring_from 兜住实际计分起点），所以这里不比对 starts_at。"""
    if enrollment != "signup":
        return
    if (reg_opens_at is None or reg_closes_at is None
            or not (_aware(reg_opens_at) < _aware(reg_closes_at))):
        raise HTTPException(400, MSG_SIGNUP_WINDOW)


def _normalize_open_url(url: str | None) -> str | None:
    """开户链接：去首尾空白，空串当 None；只收 https、不许含空白。
    Open-account URL: trimmed, empty means None; https only, no whitespace."""
    url = (url or "").strip()
    if not url:
        return None
    if not url.lower().startswith("https://") or any(ch.isspace() for ch in url):
        raise HTTPException(400, MSG_BAD_OPEN_URL)
    return url


def _validate_public(public_view: bool, track: str | None, enrollment: str | None,
                     open_url: str | None) -> None:
    """§1.7：公开页只允许「模拟赛 + 报名制」，且必须填了本场 https 开户链接。
    §1.7: only demo, sign-up competitions with an https open-account URL go public."""
    if not public_view:
        return
    if track != "demo" or enrollment != "signup":
        raise HTTPException(400, MSG_PUBLIC_DEMO_SIGNUP)
    if not open_url:
        raise HTTPException(400, MSG_PUBLIC_NEEDS_URL)


# 审计用的 API 字段 <-> 模型属性；patch 前后各取一份，逐项 log_change（值没变自动跳过）。
# API field <-> model attribute for the audit; snapshot before and after a patch and
# log each (log_change skips unchanged values).
_AUDIT_FIELDS = (
    ("name", "name"), ("description", "description"), ("metric", "metric"),
    ("enrollment", "enrollment"), ("track", "track"), ("status", "status"),
    ("regOpensAt", "reg_opens_at"), ("regClosesAt", "reg_closes_at"),
    ("startsAt", "starts_at"), ("endsAt", "ends_at"), ("prizeNote", "prize_note"),
    ("minBaselineUsd", "min_baseline_usd"), ("maxBaselineUsd", "max_baseline_usd"),
    ("minTrades", "min_trades"), ("publicView", "public_view"),
    ("openAccountUrl", "open_account_url"),
)


def _audit_state(comp: Competition) -> dict:
    state = {field: getattr(comp, attr) for field, attr in _AUDIT_FIELDS}
    state["publicView"] = bool(state["publicView"])   # NULL 与 False 同义 / NULL means False
    return state


def _notify_public_flip(db: Session, comp: Competition) -> list[str]:
    """比赛 public_view 由关变开：给尚未表态（public_name 为 NULL）的参赛者各发一条站内通知，
    同一场比赛每人只发一次（按 kind + ref_id 去重），所以反复开关不会刷屏。只 add，不提交。
    public_view went off->on: notify each undecided entrant (public_name NULL) once
    per competition (deduped on kind + ref_id), so toggling doesn't spam. No commit."""
    user_ids = {uid for (uid,) in (db.query(CompetitionParticipant.user_id)
                                     .filter(CompetitionParticipant.competition_id == comp.id,
                                             CompetitionParticipant.public_name.is_(None))
                                     .distinct().all())}
    if not user_ids:
        return []
    already = {uid for (uid,) in (db.query(UserNotification.user_id)
                                    .filter(UserNotification.kind == KIND_COMP_PUBLIC_NAME,
                                            UserNotification.ref_id == comp.id,
                                            UserNotification.user_id.in_(user_ids)).all())}
    targets = sorted(user_ids - already)
    for uid in targets:
        create_notification(
            db, uid, KIND_COMP_PUBLIC_NAME,
            text=(f"「{comp.name}」的榜单将公开展示，你目前以匿名显示，可在比赛页选择显示昵称 / "
                  f"The {comp.name} board is going public; you appear anonymously unless "
                  f"you choose to show your nickname"),
            link=f"/competitions?c={comp.id}",
            ref_id=comp.id,
        )
    return targets


def _comp_gates(db: Session, comp: Competition) -> dict:
    """本场比赛实际生效的门槛（比赛自己的值优先，否则全局），下发给前端回显。
    The gates actually in force for this competition (its own values first,
    otherwise the global ones), sent to the frontend for display."""
    return comp_gates(comp, get_gamification_settings(db))


def _comp_out(comp: Competition, participant_count: int) -> dict:
    return {
        "id": comp.id,
        "name": comp.name,
        "description": comp.description,
        "metric": comp.metric,
        "enrollment": comp.enrollment,
        "status": comp.status,
        "track": comp.track,
        # 两个门槛：null 表示跟随全局设置，前端据此显示"跟随全局"而不是一个假数字。
        # Both gates: null means "follow the global settings", which the frontend shows
        # as such rather than inventing a number.
        "minBaselineUsd": comp.min_baseline_usd,
        # 本金上限：null = 不设上限（全局没有上限这一说，所以不是"跟随全局"）。
        # Capital ceiling: null = none (there is no global ceiling to follow).
        "maxBaselineUsd": comp.max_baseline_usd,
        "minTrades": comp.min_trades,
        "regOpensAt": comp.reg_opens_at.isoformat() if comp.reg_opens_at else None,
        "regClosesAt": comp.reg_closes_at.isoformat() if comp.reg_closes_at else None,
        "startsAt": comp.starts_at.isoformat() if comp.starts_at else None,
        "endsAt": comp.ends_at.isoformat() if comp.ends_at else None,
        "prizeNote": comp.prize_note,
        "createdAt": comp.created_at.isoformat() if comp.created_at else None,
        "participantCount": participant_count,
        # 公开推广（设计 §1.7）；public_view 是可空列，读取一律 bool()。
        # Public promotion (design §1.7); public_view is nullable, always bool() it.
        "publicView": bool(comp.public_view),
        "openAccountUrl": comp.open_account_url,
    }


def _participant_counts(db: Session, comp_ids: list[str]) -> dict[str, int]:
    """一次分组查询取全部比赛的参赛数，避免逐条比赛各查一次（N+1）。"""
    if not comp_ids:
        return {}
    rows = (db.query(CompetitionParticipant.competition_id, func.count(CompetitionParticipant.id))
              .filter(CompetitionParticipant.competition_id.in_(comp_ids))
              .group_by(CompetitionParticipant.competition_id).all())
    return {cid: cnt for cid, cnt in rows}


def _participant_out(p: CompetitionParticipant, email: str | None,
                     nickname: str | None = None, details: dict | None = None) -> dict:
    return {
        "id": p.id,
        "userId": p.user_id,
        "email": email,
        "nickname": nickname,
        "login": p.mt5_login,
        "registeredAt": p.registered_at.isoformat() if p.registered_at else None,
        "scoringFrom": p.scoring_from.isoformat() if p.scoring_from else None,
        "finalScore": _finite_or_none(p.final_score),
        "finalRank": p.final_rank,
        "disqualified": p.disqualified,
        "disqualifyReason": p.disqualify_reason,
        # 公开榜上的名字（设计 §1.8）：publicName 是本人的选择（null = 未表态），
        # nameHidden 是管理员的强制隐藏。
        # Public-board name: publicName is the entrant's choice (null = undecided),
        # nameHidden the admin override.
        "publicName": p.public_name,
        "nameHidden": bool(p.name_hidden),
        # 管理端名单才有的明细（见 participant_details）；PATCH 的回包不带。
        # Admin-list-only detail (see participant_details); absent from PATCH replies.
        **_scrub(details or {}),
    }


def _get_comp_or_404(db: Session, comp_id: str) -> Competition:
    comp = db.get(Competition, comp_id)
    if comp is None:
        raise HTTPException(404, MSG_COMP_NOT_FOUND)
    return comp


def _lock_comp_or_404(db: Session, comp_id: str) -> Competition:
    """带行锁取比赛（FOR UPDATE + 重读），用于要和终审串行化的写操作。
    Fetch the competition row FOR UPDATE (re-read), for writes that must serialise
    with settlement."""
    comp = (db.query(Competition).filter(Competition.id == comp_id)
              .with_for_update().populate_existing().first())
    if comp is None:
        raise HTTPException(404, MSG_COMP_NOT_FOUND)
    return comp


@admin_router.get("")
def admin_list_competitions(db: Session = Depends(get_db)):
    comps = db.query(Competition).order_by(Competition.created_at.desc()).all()
    counts = _participant_counts(db, [c.id for c in comps])
    return [_comp_out(c, counts.get(c.id, 0)) for c in comps]


@admin_router.post("")
def admin_create_competition(body: CompetitionCreateIn, db: Session = Depends(get_db),
                             admin: User = Depends(get_current_user)):
    _validate_core(body.metric, body.enrollment, body.startsAt, body.endsAt)
    _validate_reg_window(body.enrollment, body.regOpensAt, body.regClosesAt)
    _validate_options(body.track, body.minBaselineUsd, body.minTrades, body.maxBaselineUsd)
    open_url = _normalize_open_url(body.openAccountUrl)
    _validate_public(bool(body.publicView), body.track or "real", body.enrollment, open_url)
    comp = Competition(
        name=body.name, description=body.description, metric=body.metric,
        enrollment=body.enrollment, reg_opens_at=body.regOpensAt,
        reg_closes_at=body.regClosesAt, starts_at=body.startsAt, ends_at=body.endsAt,
        prize_note=body.prizeNote, status="draft",
        track=body.track or "real",
        min_baseline_usd=body.minBaselineUsd, max_baseline_usd=body.maxBaselineUsd,
        min_trades=body.minTrades,
        public_view=bool(body.publicView), open_account_url=open_url,
    )
    db.add(comp)
    db.flush()          # 拿到 id 再写审计 / need the id for the audit row
    _log_change(db, admin.id, admin.id, f"competition:{comp.id}:create", None, comp.name)
    db.commit()
    shared_cache.delete(LIST_CACHE_KEY)
    db.refresh(comp)
    return _comp_out(comp, 0)


@admin_router.patch("/{comp_id}")
def admin_patch_competition(comp_id: str, body: CompetitionPatchIn, db: Session = Depends(get_db),
                            admin: User = Depends(get_current_user)):
    comp = _get_comp_or_404(db, comp_id)
    sent = body.model_fields_set
    field_sent = sent - {"status"}

    if comp.status != "draft" and (field_sent - _NON_DRAFT_ALLOWED):
        raise HTTPException(400, MSG_NON_DRAFT_FIELDS)

    # 公开推广按「改后的值」整体校验：只改赛道/参赛方式也可能让一场已公开的比赛不合规。
    # The public pair is validated on post-patch values: changing only the track or
    # enrollment can make an already-public competition non-compliant too.
    open_url = (_normalize_open_url(body.openAccountUrl) if "openAccountUrl" in sent
                else comp.open_account_url)
    public_view = bool(body.publicView) if "publicView" in sent else bool(comp.public_view)
    _validate_public(
        public_view,
        body.track if ("track" in sent and body.track is not None) else comp.track,
        body.enrollment if "enrollment" in sent else comp.enrollment,
        open_url)
    before = _audit_state(comp)
    was_public = bool(comp.public_view)

    if comp.status == "draft":
        metric = body.metric if "metric" in sent else comp.metric
        enrollment = body.enrollment if "enrollment" in sent else comp.enrollment
        starts_at = body.startsAt if "startsAt" in sent else comp.starts_at
        ends_at = body.endsAt if "endsAt" in sent else comp.ends_at
        reg_opens_at = body.regOpensAt if "regOpensAt" in sent else comp.reg_opens_at
        reg_closes_at = body.regClosesAt if "regClosesAt" in sent else comp.reg_closes_at
        _validate_core(metric, enrollment, starts_at, ends_at)
        _validate_reg_window(enrollment, reg_opens_at, reg_closes_at)
        # 上下限的先后关系要拿「改后的两个值」比：只改其中一个时，另一个取库里现值。
        # The min ≤ max check compares the post-patch pair: when only one side is
        # sent, the other comes from the stored row.
        _validate_options(body.track if "track" in sent else None,
                          body.minBaselineUsd if "minBaselineUsd" in sent else comp.min_baseline_usd,
                          body.minTrades if "minTrades" in sent else None,
                          body.maxBaselineUsd if "maxBaselineUsd" in sent else comp.max_baseline_usd)

        if "name" in sent:
            comp.name = body.name
        if "description" in sent:
            comp.description = body.description
        if "metric" in sent:
            comp.metric = body.metric
        if "enrollment" in sent:
            comp.enrollment = body.enrollment
        if "regOpensAt" in sent:
            comp.reg_opens_at = body.regOpensAt
        if "regClosesAt" in sent:
            comp.reg_closes_at = body.regClosesAt
        if "startsAt" in sent:
            comp.starts_at = body.startsAt
        if "endsAt" in sent:
            comp.ends_at = body.endsAt
        if "prizeNote" in sent:
            comp.prize_note = body.prizeNote
        if "track" in sent and body.track is not None:
            comp.track = body.track
        # 这两个显式传 null 表示"改回跟随全局"，与没传（不动）语义不同——用
        # model_fields_set 区分，同 ProfilePatchIn 的先例。
        # Sending null for these two means "go back to following the global
        # settings", which differs from omitting them (leave as is) —
        # distinguished via model_fields_set, matching ProfilePatchIn.
        if "minBaselineUsd" in sent:
            comp.min_baseline_usd = body.minBaselineUsd
        if "maxBaselineUsd" in sent:
            comp.max_baseline_usd = body.maxBaselineUsd
        if "minTrades" in sent:
            comp.min_trades = body.minTrades
    else:
        if "regOpensAt" in sent or "regClosesAt" in sent:
            reg_opens_at = body.regOpensAt if "regOpensAt" in sent else comp.reg_opens_at
            reg_closes_at = body.regClosesAt if "regClosesAt" in sent else comp.reg_closes_at
            _validate_reg_window(comp.enrollment, reg_opens_at, reg_closes_at)
        if "name" in sent:
            comp.name = body.name
        if "description" in sent:
            comp.description = body.description
        if "prizeNote" in sent:
            comp.prize_note = body.prizeNote
        if "regOpensAt" in sent:
            comp.reg_opens_at = body.regOpensAt
        if "regClosesAt" in sent:
            comp.reg_closes_at = body.regClosesAt

    if "publicView" in sent:
        comp.public_view = public_view
    if "openAccountUrl" in sent:
        comp.open_account_url = open_url

    auto_enrolled = None
    if "status" in sent:
        new_status = body.status
        if _ADVANCE.get(comp.status) != new_status:
            raise HTTPException(400, MSG_STATUS_SEQUENCE)
        comp.status = new_status
        # 提前手动结束：结束持仓快照（capture_end_positions）在下一轮循环就拍，
        # 而计分窗口与 _end_valuation 都以 ends_at 为上界——两者不一致会漏掉快照后、
        # 原 ends_at 前新开的单，并把这段时间里的部分平仓重复计入。所以把 ends_at
        # 收到实际结束时刻，让窗口与快照对齐（不早于 starts_at，避免窗口倒置）。
        # Ended early by hand: the end-position snapshot is taken on the next loop
        # tick, but the scoring window and _end_valuation are bounded by ends_at —
        # left as is, trades opened between snapshot and the old ends_at are missed
        # and partial closes in that gap are double counted. Pull ends_at in to the
        # actual end so window and snapshot agree (never before starts_at).
        if new_status == "ended":
            now = datetime.now(timezone.utc)
            if comp.ends_at is None or now < _aware(comp.ends_at):
                start = _aware(comp.starts_at)
                comp.ends_at = max(now, start) if start is not None else now
        if new_status == "running" and comp.enrollment == "auto":
            auto_enrolled = auto_enroll(db, comp, datetime.now(timezone.utc))

    for field, value in _audit_state(comp).items():
        _log_change(db, admin.id, admin.id, f"competition:{comp.id}:{field}", before[field], value)
    notified = _notify_public_flip(db, comp) if (not was_public and comp.public_view) else []
    db.commit()
    shared_cache.delete(public_cache_key(comp.id), LIST_CACHE_KEY)
    for uid in notified:
        notify_ws(uid)
    db.refresh(comp)
    counts = _participant_counts(db, [comp.id])
    out = _comp_out(comp, counts.get(comp.id, 0))
    if auto_enrolled is not None:
        out["autoEnrolled"] = auto_enrolled
    return out


@admin_router.delete("/{comp_id}")
def admin_delete_competition(comp_id: str, db: Session = Depends(get_db),
                             admin: User = Depends(get_current_user)):
    """删除一场比赛（任何状态），连同它的参赛行、基线、榜单快照一起清掉。
    曾只允许 draft/upcoming；2026-10-02 运营要求放开到全部状态。已结算比赛发出的
    勋章不会收回（user_badges 没有来源比赛这一列）。
    Deletes a competition in any status, with its participants, baselines and
    board snapshots. Badges a settled competition already awarded stay awarded.
    Its promo links (invite_links.competition_id) are left untouched: invite links
    are never deleted, so old users keep their attribution.
    """
    comp = _get_comp_or_404(db, comp_id)
    key = comp_period_key(comp.id)
    participants = (db.query(CompetitionParticipant)
                      .filter(CompetitionParticipant.competition_id == comp.id).delete())
    db.query(PeriodBaseline).filter(PeriodBaseline.period_key == key).delete()
    db.query(LeaderboardSnapshot).filter(LeaderboardSnapshot.period_key == key).delete()
    _log_change(db, admin.id, admin.id, f"competition:{comp.id}:delete", comp.name, "deleted")
    db.delete(comp)
    db.commit()
    shared_cache.delete(public_cache_key(comp_id), LIST_CACHE_KEY)
    return {"deleted": comp_id, "participants": participants}


# 名单分页时没给 limit 的默认条数 / rows per page when paging without an explicit limit
PARTICIPANTS_PAGE = 50
ParticipantStatus = Literal["ranked", "disqualified", "no_baseline", "not_started",
                            "capital_out_of_range", "min_trades", "pending"]


@admin_router.get("/{comp_id}/participants")
def admin_list_participants(
        comp_id: str, db: Session = Depends(get_db),
        limit: Annotated[int | None, Query(ge=1, le=200)] = None,
        offset: Annotated[int | None, Query(ge=0)] = None,
        q: Annotated[str | None, Query(max_length=200)] = None,
        status: Annotated[ParticipantStatus | None, Query()] = None):
    """参赛名单。不带参数 = 整份数组（结算弹窗在用）；带任意一个参数 = {total, items} 的一页。
    q 找邮箱 / 昵称 / 账户号，status 是明细里的计分状态。
    Participants. No parameters: the full array (used by the settle dialog). Any parameter:
    one page as {total, items}. q matches email / nickname / login; status is the scoring
    status from the details."""
    comp = _get_comp_or_404(db, comp_id)
    query = (db.query(CompetitionParticipant, User.email, User.nickname)
               .join(User, User.id == CompetitionParticipant.user_id)
               .filter(CompetitionParticipant.competition_id == comp_id))
    # 报名时间相同时按 id 定序，翻页才不会重复或漏行 / id breaks ties so pages never repeat or skip a row
    order = (CompetitionParticipant.registered_at.asc(), CompetitionParticipant.id.asc())

    def _out(rows, details):
        return [_participant_out(p, email, nickname, details.get(p.id))
                for p, email, nickname in rows]

    if limit is None and offset is None and q is None and status is None:
        rows = query.order_by(*order).all()
        return _out(rows, participant_details(db, comp, [r[0] for r in rows]))

    limit, offset, term = limit or PARTICIPANTS_PAGE, offset or 0, (q or "").strip()
    if term:
        query = query.filter(or_(*(col.icontains(term, autoescape=True) for col in
                                   (User.email, User.nickname, CompetitionParticipant.mt5_login))))
    if status is not None:
        query = query.filter(CompetitionParticipant.disqualified.is_(status == "disqualified"))
    if status in (None, "disqualified"):
        total = query.count()
        rows = query.order_by(*order).offset(offset).limit(limit).all()
        details = participant_details(db, comp, [r[0] for r in rows])
    else:
        # 其余状态是算出来的，不在库里：先算全部再筛 / other statuses are computed, not stored: compute, then filter
        rows = query.order_by(*order).all()
        details = participant_details(db, comp, [r[0] for r in rows])
        rows = [r for r in rows if details[r[0].id]["status"] == status]
        total = len(rows)
        rows = rows[offset:offset + limit]
    return {"total": total, "items": _out(rows, details)}


@admin_router.patch("/{comp_id}/participants/{participant_id}")
def admin_patch_participant(comp_id: str, participant_id: str,
                             body: CompetitionParticipantPatchIn,
                             db: Session = Depends(get_db),
                             admin: User = Depends(get_current_user)):
    # 先锁比赛行再看 status：与终审（同样锁这一行）串行化，终审后的取消资格一律被拒。
    # Lock the competition row before checking status so this serialises with settle.
    comp = _lock_comp_or_404(db, comp_id)
    sent = body.model_fields_set
    dq_sent = "disqualified" in sent and body.disqualified is not None
    # 终审冻结的是成绩相关的资格状态；公开榜上隐藏名字是隐私操作，终审后照样能做。
    # Settlement freezes eligibility; hiding a name on the public board is a privacy
    # action and stays possible after settlement.
    if comp.status == "settled" and dq_sent:
        raise HTTPException(400, MSG_SETTLED_FROZEN)
    participant = (db.query(CompetitionParticipant)
                     .filter(CompetitionParticipant.id == participant_id,
                             CompetitionParticipant.competition_id == comp_id).first())
    if participant is None:
        raise HTTPException(404, MSG_PARTICIPANT_NOT_FOUND)

    if dq_sent:
        # 审计的 old/new 把 disqualified 和 reason 拼进同一个字符串一起比较——
        # `_log_change` 在 old==new 时静默跳过写入，如果只传 disqualified 会漏掉
        # "已取消资格，仅改理由" 这种重新 PATCH（disqualified 前后都是 True，
        # reason 变了）：那种情况理应留痕，不能因为 disqualified 本身没变就被吞掉。
        #
        # The audit old/new packs disqualified and reason into one comparable
        # string. `_log_change` no-ops when old==new; comparing only `disqualified`
        # would silently drop a re-PATCH that only changes the reason on an
        # already-disqualified participant (disqualified stays True, reason
        # changes) — that should still leave an audit trail.
        old_state = f"{participant.disqualified}:{participant.disqualify_reason}"
        new_reason = body.disqualifyReason if body.disqualified else None
        new_state = f"{body.disqualified}:{new_reason}"
        participant.disqualified = body.disqualified
        participant.disqualify_reason = new_reason
        _log_change(db, admin.id, participant.user_id,
                    f"competition:participant:{participant.id}:disqualified",
                    old_state, new_state)
    if "nameHidden" in sent and body.nameHidden is not None:
        _log_change(db, admin.id, participant.user_id,
                    f"competition:participant:{participant.id}:nameHidden",
                    bool(participant.name_hidden), bool(body.nameHidden))
        participant.name_hidden = bool(body.nameHidden)
    db.commit()
    # 取消/恢复资格、隐藏名字都会改公开榜内容：丢掉缓存，下个请求按新数据重建。
    # Disqualifying, requalifying and hiding a name all change the public board.
    shared_cache.delete(public_cache_key(comp.id), LIST_CACHE_KEY)
    db.refresh(participant)
    email = db.query(User.email).filter(User.id == participant.user_id).scalar()
    return _participant_out(participant, email)


@admin_router.post("/{comp_id}/refresh")
def admin_refresh_competition(comp_id: str, db: Session = Depends(get_db)):
    """立即重算本场比赛的榜单快照，跳过节流。只对进行中的比赛有意义——未开始
    没有行，已结束/已终审的行不该再动，两种情况都返回 refreshed=false。
    Recompute this competition's board snapshot now, bypassing the throttle. Only
    meaningful while running: an upcoming competition has no rows and an
    ended/settled one's rows must not move, so both return refreshed=false."""
    comp = _get_comp_or_404(db, comp_id)
    refreshed = refresh_comp_board(db, comp, force=True)
    shared_cache.delete(LIST_CACHE_KEY)
    return {"refreshed": refreshed, "status": comp.status}


@admin_router.post("/{comp_id}/settle")
def admin_settle_competition(comp_id: str,
                              body: CompetitionSettleIn | None = None,
                              db: Session = Depends(get_db),
                              admin: User = Depends(get_current_user)):
    """终审。闸门全部由 settle_competition 把守：状态必须是 ended、必须过了 §5.3 的 24 小时
    宽限期、已终审的不能再跑，以及完整性闸门（前 10 名有标记 → 400，除非请求体带
    acknowledgeFlags=true，写审计）。内测期曾有 `force=true` 跳过全部前置（2026-09-04），
    上线前已移除（2026-09-05）——早于实际结束时间终审会漏掉尚未平仓和迟到的单，名次
    一旦定格就是永久的，没有任何运营场景值得拿这个换。
    Settlement. All gates live in settle_competition: status must be ended, the 24h
    grace period must have passed, a settled competition cannot be re-run, and the
    integrity gate (flagged top-10 entry -> 400 unless acknowledgeFlags, audited).
    The beta-era `force=true` bypass was removed before launch."""
    comp = _get_comp_or_404(db, comp_id)
    out = settle_competition(db, comp, admin.id,
                             acknowledge_flags=bool(body and body.acknowledgeFlags))
    shared_cache.delete(LIST_CACHE_KEY)
    return out


@admin_router.get("/{comp_id}/integrity")
def admin_competition_integrity(comp_id: str, db: Session = Depends(get_db)):
    """完整性报告（设计 2026-10-08 §1.14）：对冲嫌疑配对 + 出入金 / 账户已撤销 / 非直连
    标记。只读；终审闸门用的是同一份报告（settle_competition → top_entry_flags）。
    Integrity report; read-only. The settle gate reads the same report."""
    comp = _get_comp_or_404(db, comp_id)
    return _scrub(competition_integrity(db, comp))


@admin_router.get("/{comp_id}/board")
def admin_competition_board(comp_id: str, db: Session = Depends(get_db),
                             admin: User = Depends(get_current_user)):
    """实时榜预览：读 `comp:<id>` 快照（`snapshot_competitions` 后台循环写入），
    行构造复用 `gamification.build_board_rows_payload`——它不做 period 格式
    校验，所以能直接吃 `comp:<id>` 这种不符合 `_PERIOD_KEY_RE` 的 key，用请求
    管理员本人作 viewer（isSelf/me 块对管理员而言没有实际业务意义，但保持
    与用户端榜单同一套负载形状，前端不用为管理端单独写一套渲染）。

    reveal=True：榜单改版后用户端下发的账户号是打码的，而这张表是运营核查用的
    ——看不到完整账户号就没法跟参赛名单/成交记录对上。与常设榜的管理端预览
    （`gamification.admin_leaderboard`）同一个口径，路由本身已在 admin_router
    上挂了 require_admin。
    reveal=True: since the board redesign the user-facing payload carries masked
    account numbers, but this table exists for operational checks — a masked
    number can't be reconciled against the participant list or the trade log.
    Same stance as the standing board's admin preview
    (`gamification.admin_leaderboard`); admin_router already requires admin.
    """
    comp = _get_comp_or_404(db, comp_id)
    refresh_comp_board(db, comp)
    return _finite_board(build_board_rows_payload(db, admin, comp.metric, comp_period_key(comp.id),
                                                  reveal=True, gates_override=_comp_gates(db, comp)))


@admin_router.get("/{comp_id}/public-preview")
def admin_public_preview(comp_id: str, db: Session = Depends(get_db)):
    """公开页预览（设计 §3.2）：与访客看到的载荷同一个 build_public_payload，但不缓存、
    不看任何开关（草稿、未公开、总开关关着都能预览）——上线前就靠它验收。
    Public-page preview: the same payload visitors get, uncached and ignoring
    every switch, so admins can check it before going live."""
    return _finite_board(build_public_payload(db, _get_comp_or_404(db, comp_id)))


@admin_router.get("/{comp_id}/funnel")
def admin_competition_funnel(comp_id: str, db: Session = Depends(get_db)):
    """本场推广漏斗（设计 §3.2）：每条本场推广链接一行，外加无码访客 noRef。
    Per-link promo funnel for this competition, plus visitors without a code."""
    return build_funnel(db, _get_comp_or_404(db, comp_id))
