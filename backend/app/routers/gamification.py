"""等级/勋章用户端 + 管理端（设计 §6、§11 发布策略）。"""
import json
import logging
import math
import time

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import func
from sqlalchemy.orm import Session

import re
from datetime import datetime, timedelta, timezone

from app.core.config import settings
from app.core.rate_limit import limiter
from app.models import (ClosedTrade, Competition, CompetitionParticipant, LeaderboardSnapshot,
                        MT5Account, PeriodBaseline, User, UserBadge, UserTask)
from app.schemas import GamificationSettingsPatchIn, VisibilityPatchIn
from app.services.audit import log_change
from app.services.deps import get_current_user, get_db, require_admin
from app.services.gamification import (
    BADGES, GROUPS, LEVEL_TITLES, compute_comprehensive_stats, condition_states,
    judge_and_award_badges, judge_and_record_conditions, level_of, equipped_list,
    equipped_badge_tiers,
)
from app.services.gamification import identity, periods
from app.services.gamification.badge_progress import badge_progress
from app.services.gamification.finite import finite_board, finite_or_none, score_ok
from app.services.gamification.stats import compute_account_lifetime_stats, load_trade_data
from app.services.gamification.boards import (_resolved_in_period, board_gates, leaderboard_cache_key,
                                              position_capitals, return_score)
from app.services.gamification.conditions import WINRATE_CONDITIONS
from app.services.settings_store import (
    get_gamification_settings, invalidate_gamification_cache, save_gamification_settings)
from app.services import shared_cache, shared_state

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


def build_leaderboard_payload(db: Session, viewer: User, board: str, period: str,
                              reveal: bool = False) -> dict:
    """榜单页负载（设计 §4.3）：board/period 校验后转交 `build_board_rows_payload`。

    `period` 既接受 "week"/"month"（解析为以当前 UTC 时间算出的进行中周期
    key），也接受显式 key（校验格式），后者是已封存历史周期唯一的访问方式——
    快照是只读的，不需要额外的可见性判断。
    """
    if board not in LEADERBOARD_BOARDS:
        raise HTTPException(400, "未知榜单 / Unknown board")
    period_key = resolve_period_key(period)
    return build_board_rows_payload(db, viewer, board, period_key, reveal=reveal)


def build_board_rows_payload(db: Session, viewer: User, board: str, period_key: str,
                              reveal: bool = False,
                              gates_override: dict | None = None) -> dict:
    """行构造（设计 §4.3）：打码、isSelf、me 块——不做 board/period 格式校验。

    从 `build_leaderboard_payload` 中抽出，供两类调用方共用：一是该函数自己
    （已经校验过 board 白名单与 period 格式），二是 Phase 3 比赛管理端的实时榜
    预览（`competitions.py` 的 `/admin/competitions/{id}/board`）——比赛的
    period_key 是 `comp:<id>`，不是 `_PERIOD_KEY_RE` 能匹配的自然周/月格式，
    所以它绕过 `build_leaderboard_payload` 直接调这个函数，board 用
    `comp.metric`（已在创建/编辑时校验过白名单）。

    负载里带的 `gates` 是当前生效的入榜门槛（来自 `boards.board_gates`），
    供前端渲染榜规文案/未上榜提示用的活数字，不再由前端写死 5/20/500——
    比赛详情页复用的也是这份 gates（比赛与常设榜共用同一套门槛规则）。
    A live snapshot of the current entry gates (via `boards.board_gates`),
    for the frontend to render its rules copy / not-ranked hint from instead
    of hardcoding 5/20/500 — the competition detail page reuses this same
    key (competitions share the standing boards' gate rules).
    """
    # gates_override：比赛榜用本场比赛自己的门槛（可覆盖全局，见 competitions.comp_gates）。
    # 形状与 board_gates() 一致，所以下面的取值一行不用改——「页面上写的门槛」与「计算时用的门槛」仍是同一个来源。
    # gates_override: a competition board uses that competition's own gates (which may
    # override the global ones, see competitions.comp_gates). Same shape as
    # board_gates(), so the reads below are unchanged and the number shown still comes
    # from the same source as the number used to compute.
    gates = gates_override or board_gates(get_gamification_settings(db))

    # 前 50 行 + 快照时间：与观众无关，自然周/月榜按 (board, period_key) 放进
    # shared_cache（管理端 reveal 与比赛榜 comp:<id> 不走缓存）。观众相关的两处——
    # isSelf 与账户号是否打码——在下面逐行现算，不进缓存。
    # The top 50 and the snapshot time don't depend on the viewer, so natural
    # week/month boards cache them per (board, period_key) in shared_cache (the
    # admin reveal path and comp:<id> boards bypass it). The two viewer-specific
    # bits — isSelf and whether the account is masked — are computed per row
    # below, never cached.
    cacheable = not reveal and bool(_PERIOD_KEY_RE.match(period_key))
    cache_key = leaderboard_cache_key(board, period_key)
    base = shared_cache.get_json(cache_key) if cacheable else None
    if base is None:
        base = _board_base(db, board, period_key, reveal=reveal)
        if cacheable:
            shared_cache.set_json(cache_key, base, ttl=_BOARD_CACHE_SECONDS)

    rows = []
    for b in base["rows"]:
        is_self = b["userId"] == viewer.id
        # 名字照常展示（昵称原样，没设昵称的退回打码邮箱前缀），打码的是账户号
        # 这一列：别人的账户号中间两位换成 **。真号只在两种情况下出现：这行就是
        # 观众自己（自己的账户号自己当然能看，「我的名次」卡上本来也是全的），
        # 或管理端 reveal——两条路径与 §4.3 一样泾渭分明。
        # The name is shown as usual (the nickname as typed, falling back to a
        # masked email local part); what's masked is the account column — another
        # entrant's number keeps everything but its middle two characters. The
        # real number appears only for the viewer's own row (their own number,
        # which the "my rank" card already shows in full) or on the admin reveal
        # path — the same strict split as §4.3.
        shown_login = b["login"] if (is_self or reveal) else identity.mask_account(b["login"])
        row = {
            "rank": b["rank"],
            "displayName": b["displayName"],
            "login": shown_login,
            "score": b["score"],
            "sample": b["sample"],
            "isSelf": is_self,
            "equippedBadge": b["equippedBadge"],
            "equippedBadgeTier": b["equippedBadgeTier"],
            # profileId：公开主页的不透明标识（users.public_id），不是 user_id——
            # 见 models.new_public_id 的说明；§4.3「不下发 user_id」不变。
            # profileId: the opaque public-profile token (users.public_id), not the
            # user_id — see models.new_public_id; §4.3's "no user_id" stands.
            "profileId": b["profileId"],
        }
        # reveal 只由管理端入口传 True（见 admin_leaderboard）。用户端 §4.3 的
        # 契约不变：不下发 user_id、账户号一律打码——这三个字段永远不会出现在
        # /gamification/leaderboard 的响应里，管理员看真实身份是运营需要，
        # 与"对用户打码"不冲突，但两条路径必须泾渭分明。（缓存里虽然存着
        # userId——isSelf 要靠它判定——但只在服务端，永远不进用户端响应。）
        # reveal is passed True only by the admin entry point (see
        # admin_leaderboard). The user-facing §4.3 contract is unchanged: no
        # user_id, account numbers always masked — these three fields never appear in a
        # /gamification/leaderboard response. Admins seeing real identities is an
        # operational need and doesn't conflict with masking for users, but the
        # two paths must stay strictly separate. (The cache does hold userId —
        # isSelf needs it — but server-side only; it never reaches a user response.)
        if reveal:
            row["userId"] = b["userId"]
            row["nickname"] = b["nickname"]
            row["email"] = b["email"]
            row["tradeModeSource"] = b["tradeModeSource"]
        rows.append(row)

    # 「我的名次」单独按 user_id 查，不再把整榜拉回来找自己：唯一约束
    # uq_board_period_acct 的前缀 (board, period_key, user_id) 正好覆盖这条查询。
    # 一人多账户 = 多行，取名次最好的那行（与原来的 min(rank) 相同）。
    # "My rank" is its own query by user_id instead of scanning the whole board;
    # the (board, period_key, user_id) prefix of uq_board_period_acct covers it.
    # Several accounts = several rows; the best rank wins, as before.
    me = None
    best = (db.query(LeaderboardSnapshot)
              .filter(LeaderboardSnapshot.board == board,
                      LeaderboardSnapshot.period_key == period_key,
                      LeaderboardSnapshot.user_id == viewer.id)
              .order_by(LeaderboardSnapshot.rank)
              .first())
    if best is not None:
        me = {"rank": best.rank, "score": best.score, "sample": best.sample,
              "login": best.mt5_login}

    # 周期边界/封存时间：只对能被 `period_bounds` 解析的自然周/月 key 求值——
    # 比赛详情页复用的 period_key 是 `comp:<id>`，解析不了，此时三个字段全部
    # 省略（前端按 optional 处理），而不是让整个 payload 构造抛错。
    # Period bounds / seal time: only computed for keys `period_bounds` can
    # parse (natural week/month). The competition detail page reuses this
    # function with a `comp:<id>` key, which it can't parse — the three
    # fields are simply omitted then (the frontend treats them as optional)
    # rather than the whole payload build throwing.
    period_start = period_end = seal_at = None
    if _PERIOD_KEY_RE.match(period_key):
        period_start, period_end = periods.period_bounds(period_key)
        seal_at = period_end + timedelta(hours=periods.RECOMPUTE_GRACE_HOURS)

    # 上期冠军：只在本榜当前为空（`not rows`）时才算——前端只在空榜态渲染这个
    # 字段，非空榜时没有展示位，算了也是白算。同时只对能解析出边界的自然周/月
    # key 算：comp:<id> 没有"上一期"概念，previous_period_key 对它返回 None，
    # 天然跳过。这两条判据都收在下面 `if period_start is not None:` 的 payload
    # 组装里——comp 榜整段不带 previousWinner 键（同 periodStart 一样，不是
    # "键在但是 null"），自然周/月榜哪怕非空也带这个键（值是 None），
    # 让 types.ts 的 optional 字段保持"缺席=不适用该榜、null=适用但没有"两种
    # 语义分开，不混在一起。
    # Previous winner: only computed when this board is currently empty
    # (`not rows`) — the frontend only has a slot for it in the empty state,
    # so computing it otherwise would be wasted work. Also only for a
    # natural week/month key whose bounds we could parse: a comp:<id> key
    # has no "previous period" concept and previous_period_key returns None
    # for it, which naturally skips this. Both conditions are folded into
    # the `if period_start is not None:` payload assembly below — a
    # competition board carries no previousWinner key at all (not "present
    # but null", like periodStart), while a natural week/month board always
    # carries the key (value None when not applicable), keeping "absent =
    # doesn't apply to this board" and "null = applies but nothing there"
    # as two distinct, non-conflated signals for types.ts's optional field.
    previous_winner = None
    if period_start is not None and not rows:
        prev_key = periods.previous_period_key(period_key)
        if prev_key:
            prev_row = (db.query(LeaderboardSnapshot)
                          .filter(LeaderboardSnapshot.board == board,
                                  LeaderboardSnapshot.period_key == prev_key,
                                  LeaderboardSnapshot.rank == 1)
                          .first())
            if prev_row:
                pu = db.query(User).filter(User.id == prev_row.user_id).first()
                previous_winner = {
                    "displayName": identity.display_name(
                        pu.nickname if pu else None, pu.email if pu else None),
                    "score": prev_row.score,
                    "profileId": pu.public_id if pu else None,
                }

    # progress：观众本期未上榜（me is None）但在本期至少拍过一个账户的基线——
    # 只对能解析出 period_start/period_end 的自然周/月 key 算（同上面的
    # guard 理由，comp:<id> 传不进 `_resolved_in_period` 的 bounds 参数）。
    # 多账户取"本期已判定整仓数最多"的那个，与榜单计算同一个
    # `_resolved_in_period`，口径不会分叉。
    #
    # 退榜用户（leaderboard_opt_out）额外拦一道：`compute_board_rows` 计算
    # 快照时本就把退榜用户整段跳过（设计 §4.1「下轮快照即消失」），一个退榜
    # 用户不管拍没拍基线、笔数多少，这期永远不会真的上榜——如果这里照样算出
    # 一个 progress，前端会显示"本期已完成 s / N 笔"这种误导文案，暗示"再等等
    # 就能上榜"，而事实是永远不会。退榜状态与「是否上榜」是同一个判定源，
    # 这里必须跟 compute_board_rows 保持同一立场。
    # progress: the viewer is unranked this period (me is None) but has
    # taken at least one account baseline this period — only computed for a
    # natural week/month key whose bounds we could parse (same guard reason
    # as above; a comp:<id> key has no bounds to hand `_resolved_in_period`).
    # With multiple accounts, picks the one with the most resolved positions
    # this period, using the same `_resolved_in_period` the board itself
    # uses so the two never diverge.
    #
    # An extra gate for opted-out users: `compute_board_rows` already
    # excludes them wholesale when computing snapshots (§4.1, "gone by the
    # next snapshot") — an opted-out user will never actually rank this
    # period no matter how many trades they close. Computing a `progress`
    # for them anyway would show a misleading "completed s / N this period"
    # that implies they're about to rank, when they never will be. Opt-out
    # status and "does this viewer rank" share the same source of truth；
    # this must agree with compute_board_rows rather than diverge from it.
    progress = None
    if me is None and period_start is not None and not viewer.leaderboard_opt_out:
        baseline_rows = (db.query(PeriodBaseline)
                            .filter(PeriodBaseline.user_id == viewer.id,
                                    PeriodBaseline.period_key == period_key)
                            .all())
        # 已解绑的号不再代表这个用户：只要还有在绑的号，就只在在绑的号里挑
        # （否则会显示一个已经不用的旧号的本金）。全解绑了才退回全部基线。
        # Revoked accounts no longer represent the viewer: pick among bound ones
        # when any exist, else fall back to every baseline row.
        live_logins = {a.login for a in db.query(MT5Account.login)
                       .filter(MT5Account.user_id == viewer.id,
                               MT5Account.revoked_at.is_(None))}
        if any(b.mt5_login in live_logins for b in baseline_rows):
            baseline_rows = [b for b in baseline_rows if b.mt5_login in live_logins]
        if baseline_rows:
            logins = {b.mt5_login for b in baseline_rows}
            taken_at_by_login = {b.mt5_login: b.taken_at for b in baseline_rows}
            profits_by_login = _resolved_in_period(
                db, viewer.id, logins, period_key, taken_at_by_login,
                bounds=(period_start, period_end))
            # 收益榜只数本金达标的仓位（与 compute_board_rows 同一个 return_score）。
            # The return board counts only in-range positions (same return_score as the board).
            def _sample(b):
                resolved = profits_by_login.get(b.mt5_login, [])
                if board != "return_pct" or not resolved:
                    return len(resolved)
                scored = return_score(b, resolved, gates["min_baseline_usd"])
                return scored[1] if scored else 0
            samples = {b.mt5_login: _sample(b) for b in baseline_rows}
            # 笔数并列（常见：本期都还是 0 笔）时取最近拍基线的号，再按账户号定死，
            # 不再看数据库返回顺序。Ties: newest baseline, then login — never row order.
            best = max(baseline_rows, key=lambda b: (samples[b.mt5_login],
                                                     b.taken_at or datetime.min,
                                                     b.mt5_login))
            progress = {
                "login": best.mt5_login,
                "sample": samples[best.mt5_login],
                "baselineUsd": best.baseline + best.adjust,
                "minTrades": (gates["min_trades_return"] if board == "return_pct"
                              else gates["min_trades_winrate"]),
                "minBaselineUsd": gates["min_baseline_usd"],
            }

    payload = {
        "board": board, "periodKey": period_key, "rows": rows, "me": me,
        "progress": progress,
        "gates": {
            "minTradesReturn": gates["min_trades_return"],
            "minTradesWinrate": gates["min_trades_winrate"],
            "minBaselineUsd": gates["min_baseline_usd"],
            # 只有比赛的 comp_gates 带上限；周期榜没有这个键，下发 null。
            # Only a competition's comp_gates carries a ceiling; standing boards send null.
            "maxBaselineUsd": gates.get("max_baseline_usd"),
            "winrateRequireProfit": gates["winrate_require_profit"],
        },
    }
    if period_start is not None:
        payload["periodStart"] = period_start.isoformat()
        payload["periodEnd"] = period_end.isoformat()
        payload["sealAt"] = seal_at.isoformat()
        payload["previousWinner"] = previous_winner
    if base["snapshotAt"] is not None:
        payload["snapshotAt"] = base["snapshotAt"]
    # 修复前写进快照的非有限分数：整行不出、me / previousWinner 置 None（见 finite.py）。
    # 返回新对象，缓存里的 base 不动。常设榜、管理端预览、比赛榜都从这里出。
    # Non-finite scores stored before the fix: rows dropped, me / previousWinner -> None
    # (see finite.py). Returns new containers, the cached base is untouched. Standing
    # boards, the admin preview and competition boards all come through here.
    return finite_board(payload)


def _board_base(db: Session, board: str, period_key: str, reveal: bool) -> dict:
    """榜单前 50 行与快照时间的「与观众无关」部分，形状可 JSON 化（供缓存）。

    只取前 50 行（`.limit(50)`），不再整榜 `.all()` 之后在 Python 里切片——整榜可能
    有几千行，而页面只展示 50 行；「我的名次」另有单独的查询。

    Viewer-independent part of the board: the top 50 rows and the snapshot time,
    JSON-shaped so it can be cached. Fetches only 50 rows with `.limit(50)`
    rather than loading the whole board and slicing in Python; "my rank" has its
    own query.
    """
    top_rows = (db.query(LeaderboardSnapshot)
                  .filter(LeaderboardSnapshot.board == board,
                          LeaderboardSnapshot.period_key == period_key)
                  .order_by(LeaderboardSnapshot.rank)
                  .limit(50)
                  .all())

    users_by_id = {}
    source_by_acct: dict[tuple[str, str], str | None] = {}
    if top_rows:
        ids = {r.user_id for r in top_rows}
        users_by_id = {u.id: u for u in db.query(User).filter(User.id.in_(ids))}
        if reveal:
            # 管理端要看得出哪些上榜账户的实盘身份只是桥接自报、没经过券商组名或
            # 后台规则核实（trade_mode_source=self）——抽查就靠这个标记。
            # Admins need to see which ranked accounts are only self-reported real
            # (trade_mode_source=self) so they can spot-check them.
            for a in db.query(MT5Account).filter(MT5Account.user_id.in_(ids)):
                source_by_acct.setdefault((a.user_id, a.login), a.trade_mode_source)

    # 佩戴勋章的档位随行下发：只有 id 画不出金银铜。
    # The equipped badge's tier travels with the row: the id alone can't tell gold from bronze.
    badge_tiers = equipped_badge_tiers(db, users_by_id.values())
    rows = []
    for r in top_rows:
        u = users_by_id.get(r.user_id)
        row = {
            "rank": r.rank,
            "userId": r.user_id,
            "login": r.mt5_login,
            "displayName": identity.display_name(
                u.nickname if u else None, u.email if u else None),
            "score": r.score,
            "sample": r.sample,
            "equippedBadge": u.equipped_badge if u else None,
            "equippedBadgeTier": badge_tiers.get(r.user_id, 0),
            "profileId": u.public_id if u else None,
        }
        if reveal:
            row["nickname"] = u.nickname if u else None
            row["email"] = u.email if u else None
            row["tradeModeSource"] = source_by_acct.get((r.user_id, r.mt5_login))
        rows.append(row)

    # snapshotAt——「上次刷新」：快照行本身没有单独的 created_at/updated_at
    # 字段，`computed_at` 就是它（每次 `snapshot_boards` 重算都先删后插，
    # 所以 computed_at 天然等于"这批快照最后一次写入的时间"）。取整榜的 MAX，
    # 与原来遍历全部行求最大值同一口径。没有行时（空榜）没有时间可取，
    # 留 None，前端按 optional 处理。
    # snapshotAt ("last refreshed"): the snapshot rows carry no separate
    # created_at/updated_at column — `computed_at` fills that role (each
    # `snapshot_boards` recompute deletes-then-inserts, so computed_at is
    # already "when this batch of snapshot rows was last written"). MAX over
    # the whole board, same as the old scan over every row. With no rows (an
    # empty board) there is nothing to take a time from; left None, the
    # frontend treats it as optional.
    snapshot_at = (db.query(func.max(LeaderboardSnapshot.computed_at))
                     .filter(LeaderboardSnapshot.board == board,
                             LeaderboardSnapshot.period_key == period_key)
                     .scalar())
    snapshot_iso = None
    if snapshot_at is not None:
        snapshot_iso = (snapshot_at if snapshot_at.tzinfo
                        else snapshot_at.replace(tzinfo=timezone.utc)).isoformat()
    return {"rows": rows, "snapshotAt": snapshot_iso}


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
    resolved = _resolved_in_period(db, user.id, {login}, month, {login: b.taken_at}).get(login, [])
    gates = board_gates(get_gamification_settings(db))
    scored = return_score(b, resolved, gates["min_baseline_usd"]) if resolved else None
    profits = [p for _o, _c, p in resolved]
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
                # 账户号与榜单行（见 _board_payload 的 shown_login）同一个口径：
                # 别人的主页只给打码号，本人自看才是真号。主页是「拿到 public_id
                # 就能看」的入口，比榜单更容易被遍历，口径不能比榜单松。
                # Same rule as a board row (see shown_login in _board_payload):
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


@admin_router.get("/visibility")
def admin_get_visibility(db: Session = Depends(get_db)):
    return {"userVisible": bool(get_gamification_settings(db).get("user_visible"))}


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


@admin_router.patch("/visibility")
def admin_set_visibility(body: VisibilityPatchIn, db: Session = Depends(get_db),
                         admin: User = Depends(require_admin)):
    # 守卫已在 admin_router 上，这里再声明一次只为拿到是谁（FastAPI 同一请求内只算一次）。
    # The router already guards this; declared again only to learn who it is
    # (FastAPI evaluates it once per request).
    old = get_gamification_settings(db)
    patch = {"user_visible": bool(body.userVisible)}
    save_gamification_settings(db, patch)
    _audit_settings_patch(db, admin, old, patch)
    db.commit()
    invalidate_gamification_cache()
    return {"userVisible": bool(body.userVisible)}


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
