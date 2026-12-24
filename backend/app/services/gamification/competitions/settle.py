"""结算和收盘持仓留底 / settlement and end-position capture"""
import json
import math
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException

from ..badge_judges import campaigner_tier, finished_competition_count
from ..badges import award_badge
from ..boards import _aware
from app.models import Competition, CompetitionParticipant, MT5Account
from .rules import log
from .flags import SETTLE_FLAG_TOP_N, top_entry_flags
from .refresh import _snapshot_one_comp


def settle_competition(db, comp: Competition, admin_id: str,
                        now: datetime | None = None, acknowledge_flags: bool = False) -> dict:
    """终审（设计 §1.7/§1.9，Phase 3 Task 4；§5.3 宽限期，Task F）：不可重跑，
    一切以 status 为闸。

    §5.3：比赛结束（`ends_at`，计分上界）后 24 小时内不可终审——留出宽限期让
    迟到入库的平仓行与结束持仓快照（capture_end_positions，结束时还开着的平台单
    按当时浮动盈亏计入，见 _end_valuation）都收进最后一次快照。宽限期从 `ends_at` 起算，不是从 status 被人工推到
    "ended" 那一刻起算：管理端状态推进是人工操作，可能早于/晚于 ends_at，
    只有 ends_at 才是 §5.3 里定义的计分截止点。
    Grace period counts from `ends_at` (the scoring upper bound per §5.3), not
    from whenever an admin manually advances status to "ended" — the two can
    diverge, and only `ends_at` is the cutoff the spec defines.

    终审前先刷新一遍本场比赛的快照（`_snapshot_one_comp`，与比赛快循环
    `snapshot_competitions` 共用同一份实现）：最近一次落盘的快照总有一段陈旧窗口
    （快循环最长约一分钟）——「取消资格 → 立刻终审」这个自然的管理流程会踩到这个陈旧窗口：
    被取消资格的人还占着上一次快照里的名次（compute_comp_rows 已经把 disqualified
    参赛者排除在计分之外，但那是下一次快照才生效），若终审直接读旧快照，永久
    名次表会把他钉在榜上、幸存者拿不到该有的名次（比如没有 rank 1）、
    comp_winner 也会因此静默漏发。这里的刷新和后面「名次 + status + 审计」的
    落盘算在同一段事务里，一起 commit。

    两段式、中间夹一次 commit，且顺序不可换：第一段把（刷新后的）名次和
    status="settled" 连同审计行一起落盘并 commit——这一段完成后，比赛就已经
    终局，`comp.status != "ended"` 的前置校验会挡住任何重复调用。第二段才发
    奖：award_badge 内部自行 commit（沿用既有 house pattern），单枚失败只会
    漏发一枚勋章（可人工补发，幂等），绝不会传导回去把已经写死的名次或 status
    撤回——所以失败被捕获进返回值的 badgeErrors，而不是抛出让调用方以为终审
    本身失败了。

    完整性闸门（2026-10-08 §1.14）：刷新后的前 SETTLE_FLAG_TOP_N 名里任一条目带完整性标记
    （对冲嫌疑 / 出入金 / 账户已撤销 / 非直连，见 competition_integrity）→ 回滚刷新、400，
    除非 acknowledge_flags=True——那样照常终审，并把被放行的 login 写进审计
    （competition:<id>:acknowledgeFlags）。
    Integrity gate: any flagged entry in the refreshed top N → roll back and 400,
    unless acknowledge_flags=True, which settles and audits the waived logins.
    """
    # 内测期这里有过 force=True 跳过全部前置条件的分支（2026-09-04 为测试放开），
    # 上线前移除（2026-09-05）：早于实际结束时间终审会漏掉尚未平仓和迟到的单，
    # 而名次一旦定格就是永久的。要在测试库里快速终审，改 ends_at 或改时钟，不要
    # 给生产代码留后门。
    # A force=True bypass lived here during the closed beta (2026-09-04) and was
    # removed before launch (2026-09-05): settling early drops still-open and
    # late closes, and ranks are permanent once locked. To settle quickly in a test
    # database, move ends_at or the clock — don't leave a backdoor in production code.
    now = _aware(now) or datetime.now(timezone.utc)
    # 行锁 + 锁内重读 status：两个并发终审（或终审与取消资格）在这里串行化，后到的一方
    # 读到 settled 直接 400，不会把名次写两遍、勋章发两遍。SQLite 忽略 FOR UPDATE。
    # Lock the competition row and re-read status under the lock, so concurrent
    # settles (or settle vs. disqualify) serialise; the loser sees "settled" and bails.
    locked = (db.query(Competition).filter(Competition.id == comp.id)
                .with_for_update().populate_existing().first())
    if locked is not None:
        comp = locked
    if comp.status != "ended":
        raise HTTPException(
            status_code=400,
            detail="仅可终审已结束的比赛 / Only ended competitions can be settled")
    if now < _aware(comp.ends_at) + timedelta(hours=24):
        raise HTTPException(
            status_code=400,
            detail="比赛结束后需等待 24 小时方可终审，以收齐迟到的平仓 / "
                    "Settlement opens 24 hours after the competition ends, "
                    "so late closes are counted")

    rows = _snapshot_one_comp(db, comp, force=True)   # 先落定最新名次，再读——见上方 docstring
    # 完整性闸门：读的是刚刷新的名次（rows 已带 rank）。挡下时回滚，连刷新一起撤掉——
    # 名次只能在真正终审时落盘。
    # Integrity gate on the freshly ranked rows; on refusal roll back the refresh too.
    flagged = top_entry_flags(db, comp, rows)
    if flagged and not acknowledge_flags:
        db.rollback()
        logins = "、".join(f["login"] for f in flagged)
        raise HTTPException(
            status_code=400,
            detail=(f"前 {SETTLE_FLAG_TOP_N} 名中有 {len(flagged)} 个条目带完整性标记（{logins}），"
                    f"请先查看完整性报告；核实后确认知悉再终审 / "
                    f"{len(flagged)} top-{SETTLE_FLAG_TOP_N} entries carry integrity flags "
                    f"({logins}); review the integrity report, then settle with acknowledgeFlags"))
    by_login = {p.mt5_login: p for p in
                db.query(CompetitionParticipant).filter(
                    CompetitionParticipant.competition_id == comp.id)
                .with_for_update().populate_existing()}

    ranked = 0
    finisher_users: set[str] = set()
    podium_users: set[str] = set()
    winner_user = None
    for r in rows:
        participant = by_login.get(r["login"])
        # 双保险：disqualified 的参赛者理论上根本不会出现在刚刷新的 rows 里
        # （compute_comp_rows 已经把他们排除在计分之外），但终审是终局动作，
        # 宁可多判一次也不让意外情况把取消资格的人写进名次或发出奖。
        if participant is None or participant.disqualified:
            continue
        participant.final_score = r["score"]
        participant.final_rank = r["rank"]
        ranked += 1
        finisher_users.add(participant.user_id)
        if r["rank"] <= 3:
            podium_users.add(participant.user_id)
        if r["rank"] == 1:
            winner_user = participant.user_id

    comp.status = "settled"

    # 审计走 services/audit.log_change（admin 路由的 _log_change 就是它的别名）——
    # 服务层不 import 路由模块。old/new 特意给出两个不同的值——两者相等时直接静默跳过写入。
    # Audit via services/audit.log_change (the admin router's _log_change is an
    # alias of it); the service layer never imports a router.
    from app.services.audit import log_change as _log_change
    _log_change(db, admin_id, admin_id, f"competition:settle:{comp.id}", "ended", "settled")
    if flagged:
        # 管理员确认知悉后放行：被放行的条目留痕 / waived flagged entries are audited
        _log_change(db, admin_id, admin_id, f"competition:{comp.id}:acknowledgeFlags",
                    "", ",".join(sorted(f["login"] for f in flagged)))

    db.commit()   # 名次 + status + 审计：终局状态到此为止，下面发奖失败不会回退到这里

    badges: list[dict] = []
    badge_errors: list[dict] = []

    def _award(user_id: str, badge_id: str, tier: int = 0) -> None:
        try:
            if award_badge(db, user_id, badge_id, tier):
                badges.append({"userId": user_id, "badgeId": badge_id, "tier": tier})
        except Exception as exc:
            # award_badge 自己只兜住 IntegrityError；任何其它异常（推送逻辑之外，
            # 比如 commit 中途的连接错误）会把 session 撂在一个"脏"事务里——
            # Postgres 下这类 session 后续任何语句都会被级联拒绝（当前语句失败后
            # 事务已 abort），必须先 rollback 清空，才能继续发下一枚勋章或做别的
            # 查询。失败本身不重新抛出，收进 badge_errors 供人工补发。
            db.rollback()
            badge_errors.append({"userId": user_id, "badgeId": badge_id, "error": str(exc)})

    # 赛场勋章一枚三档：完赛铜 / 前三银 / 冠军金。每人只发其最高档一次——
    # award_badge 只升不降，之前的比赛拿过银的这次夺冠会升成金。
    # One arena badge, three tiers: finisher bronze / podium silver / champion gold.
    # Each user gets their highest tier once; award_badge only moves up, so a
    # silver from an earlier competition becomes gold on winning this one.
    arena_tier: dict[str, int] = {}
    for uid in finisher_users:
        arena_tier[uid] = max(arena_tier.get(uid, 0), 1)
    for uid in podium_users:
        arena_tier[uid] = max(arena_tier.get(uid, 0), 2)
    if winner_user is not None:
        arena_tier[winner_user] = 3
    for uid, tier in arena_tier.items():
        _award(uid, "arena", tier)

    # 老将：完赛场次到档就发，和赛场勋章同一场到手。本场的 final_rank 与 status
    # 已在上面那次 commit 落盘，所以这里数到的场次已含本场。每小时循环也会判
    # 这枚（badge_judges._j_campaigner），这里只是让"第三场完赛"当场就有反馈。
    # Campaigner: awarded here so the third finish shows up at settlement, not an
    # hour later. This competition is already committed, so the count includes it.
    for uid in finisher_users:
        tier = campaigner_tier(finished_competition_count(db, uid))
        if tier:
            _award(uid, "campaigner", tier)

    # 卫冕王：按 starts_at 升序取全部已 settled 的比赛（含本场——本场的 status
    # 与 final_rank 已经在上面那次 commit 里落盘），相邻两届冠军是同一人才发奖。
    settled_comps = (db.query(Competition)
                        .filter(Competition.status == "settled")
                        .order_by(Competition.starts_at.asc()).all())
    # 冠军一次查完：以前是对每场比赛单独发一次 .first()，比赛场次只增不减，
    # 结算耗时随历史线性变长。final_rank == 1 每场至多一人（final_rank 唯一），
    # 所以按 competition_id 建字典不会互相覆盖；没有冠军的场次在字典里缺席，
    # 下面 .get() 读出 None，与原先的语义一致。
    # Fetch every champion in one query: this used to issue one .first() per
    # settled competition, and the count only grows, so settlement got slower
    # with every season. final_rank == 1 holds at most one row per competition,
    # so keying by competition_id cannot collide; competitions without a
    # champion are simply absent and .get() below yields None as before.
    winner_by_comp: dict[str, str | None] = {}
    if settled_comps:
        rows = (db.query(CompetitionParticipant.competition_id, CompetitionParticipant.user_id)
                  .filter(CompetitionParticipant.competition_id.in_([c.id for c in settled_comps]),
                          CompetitionParticipant.final_rank == 1).all())
        winner_by_comp = {comp_id: uid for comp_id, uid in rows}
    for prev, cur in zip(settled_comps, settled_comps[1:]):
        w_prev, w_cur = winner_by_comp.get(prev.id), winner_by_comp.get(cur.id)
        if w_prev is not None and w_prev == w_cur:
            _award(w_cur, "comp_back_to_back")

    return {"ranked": ranked, "badges": badges, "badgeErrors": badge_errors}


def _end_capture_todo() -> list[tuple]:
    """已结束（未终审）比赛里还没拍结束持仓快照的参赛条目：
    [(participant_id, user_id, login, 账户来源, 账户可读, 最后已知余额, 最后已知净值)]。"""
    from app.core.database import SessionLocal
    db = SessionLocal()
    try:
        rows = (db.query(CompetitionParticipant, MT5Account.source, MT5Account.revoked_at,
                         MT5Account.balance, MT5Account.equity)
                  .join(Competition, Competition.id == CompetitionParticipant.competition_id)
                  .outerjoin(MT5Account, (MT5Account.user_id == CompetitionParticipant.user_id)
                             & (MT5Account.login == CompetitionParticipant.mt5_login))
                  .filter(Competition.status == "ended",
                          CompetitionParticipant.disqualified.is_(False),
                          CompetitionParticipant.end_positions.is_(None)).all())
        return [(p.id, p.user_id, p.mt5_login, source,
                 source is not None and revoked_at is None, balance, equity)
                for p, source, revoked_at, balance, equity in rows]
    finally:
        db.close()


def _save_end_captures(snaps: dict[str, str]) -> None:
    from app.core.database import SessionLocal
    db = SessionLocal()
    try:
        for pid, raw in snaps.items():
            p = db.get(CompetitionParticipant, pid)
            if p is not None and p.end_positions is None:
                p.end_positions = raw
        db.commit()
    finally:
        db.close()


def _row_pnl(rows, login, losses_only: bool) -> dict[str, float]:
    """缓存持仓行 -> {仓位号: 浮动盈亏}，只收本 login、结构正常、盈亏是有限数的行。

    缓存行来自 POST /api/bridge/positions，元素类型、字段类型全由客户端决定：以前这里
    直接 r.get() / float()，一行 1 或 profit 为 "x" 就抛异常，整轮所有参赛者的快照都
    存不下；"nan" 则变成 NaN 分数（2026-10-26 审计）。坏行一律跳过。
    losses_only：不可核验的来源（桥接，用户自己电脑上报）只记浮亏、浮盈按 0——
    结束时拖着不平的亏损单照样计入，伪造的浮盈加不了分。
    Cached rows -> {ticket: floating P/L}, keeping only well-formed rows for this login
    with a finite numeric profit; bad rows are skipped instead of failing the whole
    capture. losses_only caps unverifiable (bridge-reported) values at 0."""
    out: dict[str, float] = {}
    for r in rows or []:
        if not isinstance(r, dict) or str(r.get("login")) != str(login):
            continue
        ticket, profit = r.get("ticket"), r.get("profit")
        if isinstance(ticket, bool) or not isinstance(ticket, (int, str)) or not str(ticket).strip():
            continue
        if profit is None:
            profit = 0.0
        if isinstance(profit, bool) or not isinstance(profit, (int, float)):
            continue
        profit = float(profit)
        if not math.isfinite(profit):
            continue
        out[str(ticket).strip()] = min(profit, 0.0) if losses_only else profit
    return out


def _gateway_pnl(rows) -> dict[str, float]:
    """网关 /positions 的行 -> {仓位号: 浮动盈亏}；读不懂或非有限的行跳过。
    Gateway rows -> {ticket: floating P/L}, skipping unreadable / non-finite ones."""
    out: dict[str, float] = {}
    for r in rows or []:
        try:
            ticket = int(r.ticket)
            profit = float(r.profit or 0.0)
        except (AttributeError, TypeError, ValueError):
            continue
        if math.isfinite(profit):
            out[str(ticket)] = profit
    return out


async def _cached_pnl(uid, login) -> dict[str, float]:
    """该用户最近推上来的持仓缓存 -> 本 login 的 {仓位号: 浮动盈亏}，按来源区分可信度：
    网关那一路（服务端直接从券商读到的）照收；桥接那一路是用户自己的程序上报的，可以
    随便写，只记浮亏（见 _row_pnl）。同一仓位两路都有时以网关为准。
    以前读的是两路拼在一起、不带来源的合并列表，伪造一行 profit 就能把结束时还开着的
    平台单估成任意浮盈（2026-10-26 审计）。
    The user's cached positions for this login, trusted by source: the gateway slice
    (read server-side from the broker) as-is, the bridge slice (posted by the user's
    own client) losses-only; the gateway wins on overlap. This used to read the merged,
    source-less list, so one forged row could value an open platform position at any profit."""
    from starlette.concurrency import run_in_threadpool
    from app.services.connection_manager import manager
    # 合并列表不带来源，整体按不可核验处理（只记浮亏）；再单独取网关那一路，按原值覆盖。
    # The merged list carries no source, so all of it is losses-only; the gateway slice,
    # read separately, then overrides with its real values.
    try:
        merged = await manager.get_positions_shared_async(uid)
    except Exception:  # noqa: BLE001 — 缓存读不到就走账户级兜底 / fall through
        merged = []
    pnl = _row_pnl(merged if isinstance(merged, list) else [], login, losses_only=True)
    try:
        by_source = await run_in_threadpool(manager._shared_by_source, "positions", uid)
    except Exception:  # noqa: BLE001 — 来源分不清就全按不可核验处理 / unknown provenance
        log.warning("end capture: per-source position cache unreadable for %s", uid, exc_info=True)
        by_source = None
    gw_rows = by_source.get("gateway") if isinstance(by_source, dict) else None
    if isinstance(gw_rows, list):
        pnl.update(_row_pnl(gw_rows, login, losses_only=False))
    return pnl


async def capture_end_positions(now: datetime | None = None) -> int:
    """比赛一进入 ended，就给每个参赛账户拍一张结束持仓快照（仓位号 -> 浮动盈亏），
    供 _end_valuation 把结束时还开着的平台单计入成绩。比赛循环每轮调用，只处理还没
    拍到的条目，所以读失败的下一轮（60 秒后）自动重试。

    gateway 账户直接向网关读（离线用户也读得到）；桥接账户只能用桥接最近推上来的
    持仓缓存。账户已解绑 / 撤销 / 不在的，退回该用户最近一次推上来的持仓缓存（最后
    已知的逐仓浮动盈亏）；缓存里也没有，就按账户行最后已知的 净值 - 余额 记一笔账户级
    浮亏（acctFloating，只记亏损），由 _end_valuation 平摊给没平完的平台单——以前这里记
    空快照，结束前解绑就能把拖着不平的亏损单整笔甩掉。快照带 lastKnown 标记，不再重试。
    缓存里桥接那一路只记浮亏（见 _cached_pnl）。逐条目隔离：一个条目出错只跳过它自己
    （下一轮重试），其余条目照常落库（2026-10-26 审计）。
    As soon as a competition is ended, snapshot each entry's open positions
    (position id -> floating P/L) for _end_valuation. Runs every competition-loop
    tick and only touches entries not yet captured, so a failed read retries on the
    next tick. Gateway accounts are read from the gateway (works for offline users);
    bridge accounts can only use the cached snapshot, whose bridge slice counts losses
    only (see _cached_pnl). Each entry is isolated: one failing entry is skipped (and
    retried next tick) without discarding everyone else's snapshot.
    """
    from starlette.concurrency import run_in_threadpool
    todo = await run_in_threadpool(_end_capture_todo)
    if not todo:
        return 0
    from app.services import gateway_client as gw
    at = (now or datetime.now(timezone.utc)).isoformat()
    snaps: dict[str, str] = {}
    extras: dict[str, dict] = {}

    async def _last_known(uid, login, balance, equity) -> tuple[dict, dict]:
        """读不到账户时的兜底：最后已知的持仓缓存；再没有就记账户级浮亏（见上）。
        Fallback for an unreadable account: last known cached positions, else the
        account-level floating loss."""
        got = await _cached_pnl(uid, login)
        extra = {"lastKnown": True}
        if not got and isinstance(balance, (int, float)) and isinstance(equity, (int, float)):
            floating = float(equity) - float(balance)
            if math.isfinite(floating) and floating < 0:
                extra["acctFloating"] = round(floating, 2)
        return got, extra

    for pid, uid, login, source, readable, balance, equity in todo:
        try:
            pnl = None
            if not readable:
                pnl, extras[pid] = await _last_known(uid, login, balance, equity)
            elif source == "gateway":
                try:
                    rows, err = await gw.get_positions(int(login))
                except Exception:
                    rows, err = [], "exception"
                if not err:
                    pnl = _gateway_pnl(rows)
                    if not pnl:
                        # 空列表不一定是空仓：网关对「组未开放」的账号同样回 ok + 空列表（/account
                        # 则回 404）。拿 /account 复核——读不到，或净值与余额对不上（还有浮动盈亏）
                        # 的，按读不到处理，走最后已知数据，免得结束时的亏损单被当成「没有持仓」。
                        # An empty list isn't proof of flat: the gateway answers ok + [] for a
                        # login whose group isn't enabled (and 404 on /account). Cross-check
                        # /account; unreadable or still carrying floating P/L → last known data.
                        try:
                            acc = await gw.get_account(int(login))
                        except Exception:  # noqa: BLE001
                            acc = None
                        try:
                            fl_now = (float(acc.equity) - float(acc.balance)) if acc is not None else None
                        except (AttributeError, TypeError, ValueError):
                            fl_now = None
                        if fl_now is None or not math.isfinite(fl_now) or abs(fl_now) > 0.005:
                            pnl, extras[pid] = await _last_known(uid, login, balance, equity)
            else:
                pnl = await _cached_pnl(uid, login)
            if pnl is not None:
                snaps[pid] = json.dumps({"at": at, "pnl": pnl, **extras.get(pid, {})},
                                        allow_nan=False)
        except Exception:  # noqa: BLE001 — 只跳过这一条，下一轮重试 / skip this entry, retry next tick
            log.warning("end capture failed for participant %s (login %s)", pid, login, exc_info=True)
            snaps.pop(pid, None)
    if snaps:
        await run_in_threadpool(_save_end_captures, snaps)
    return len(snaps)
