"""排行榜 / leaderboards"""
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.models import LeaderboardSnapshot, MT5Account, PeriodBaseline, User
from app.services import shared_cache
from app.services.gamification import equipped_badge_tiers, identity, periods
from app.services.gamification.boards import (
    _resolved_in_period, as_resolved, board_gates, leaderboard_cache_key, load_carry, period_entries,
    return_score,
)
from app.services.gamification.finite import finite_board
from app.services.gateway_binding import prefer_gateway
from app.services.settings_store import get_gamification_settings
from .common import LEADERBOARD_BOARDS, _BOARD_CACHE_SECONDS, _PERIOD_KEY_RE, resolve_period_key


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
                bounds=(period_start, period_end), with_pid=True)
            carry = load_carry(db, period_key, {viewer.id})
            # 收益榜只数本金达标的仓位（与 compute_board_rows 同一个 return_score）。
            # The return board counts only in-range positions (same return_score as the board).
            def _sample(b):
                entries = period_entries(b, profits_by_login.get(b.mt5_login, []), period_end,
                                         carry.get((viewer.id, b.mt5_login)))
                if board != "return_pct" or not entries:
                    return sum(1 for e in entries if e.win is not None)
                scored = return_score(b, as_resolved(entries), gates["min_baseline_usd"])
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
            # 同号有直连行就只认直连行：留着的旧桥接行会把券商已核实的账户标成「自报」。
            # The gateway row speaks for the login; a leftover bridge row would mislabel it.
            accts = prefer_gateway(db.query(MT5Account).filter(MT5Account.user_id.in_(ids)))
            source_by_acct = {key: a.trade_mode_source for key, a in accts.items()}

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
