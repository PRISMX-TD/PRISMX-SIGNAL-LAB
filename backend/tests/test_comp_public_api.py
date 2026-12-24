from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException

from app.core import rate_limit
from app.models import Competition, CompetitionParticipant, LeaderboardSnapshot, MT5Account, User, UserTask
from app.routers.account import get_account
from app.routers.competitions import (
    _check_competitions_visible, get_competition, list_competitions,
    register_for_competition, set_entry_public_name,
)
from app.schemas import CompetitionPublicNameIn, CompetitionRegisterIn
from app.services import shared_cache
from app.services.gamification.public_board import public_cache_key
from app.services.gamification.competitions import comp_period_key
from app.services.gamification.conditions import GROUPS
from app.services.settings_store import invalidate_gamification_cache, save_gamification_settings


@pytest.fixture(autouse=True)
def _disable_rate_limiter(monkeypatch):
    """三个端点（list/get/register）都挂了 `@limiter.limit`，直接函数调用（本
    文件的 direct-function-call 约定）传 `request=None`——同
    test_gateway_binding_revoke.py 的先例，绕开 slowapi 对 `request` 类型的
    校验，不测限流本身（限流值本身没有业务逻辑好测，装饰器接的是现成的
    settings.RATE_LIMIT_COMPETITION）。"""
    monkeypatch.setattr(rate_limit.limiter, "enabled", False)


@pytest.fixture(autouse=True)
def _fake_live_funds(monkeypatch):
    """报名会经网关实时核资（2026-10-08 §1.12）；本文件不测网关，桩成库里的余额 / 净值。
    Registration reads live funds from the gateway; stub it with the stored values."""
    import app.services.gamification.competitions as comp_mod
    monkeypatch.setattr(comp_mod.entry, "read_live_funds", lambda acct: (
        float(acct.balance), float(acct.equity if acct.equity is not None else acct.balance)))

UTC = timezone.utc
T0 = datetime(2026, 9, 1, 0, 0, tzinfo=UTC)
ENDS = T0 + timedelta(days=7)
REG_OPENS = T0 - timedelta(days=3)
REG_CLOSES = T0 - timedelta(hours=1)
IN_WINDOW = REG_OPENS + timedelta(days=1)


def _user(db, email, role="user"):
    u = User(email=email, api_token="tok_" + email, role=role)
    db.add(u); db.commit(); return u


def _acct(db, u, login, balance=2000.0, tm=2):
    # 报名只收直连账户（2026-10-08 §1.11）/ registration accepts gateway accounts only
    a = MT5Account(user_id=u.id, login=login, server="s", balance=balance, trade_mode=tm,
                   source="gateway")
    db.add(a); db.commit(); return a


def _comp(db, enrollment="signup", status="upcoming", starts_at=T0, ends_at=ENDS,
          reg_opens_at=REG_OPENS, reg_closes_at=REG_CLOSES, metric="return_pct",
          name="Comp A"):
    c = Competition(name=name, metric=metric, enrollment=enrollment, status=status,
                     starts_at=starts_at, ends_at=ends_at,
                     reg_opens_at=reg_opens_at, reg_closes_at=reg_closes_at)
    db.add(c); db.commit(); return c


def _make_visible(db):
    save_gamification_settings(db, {"competitions_visible": True})
    db.commit(); invalidate_gamification_cache()


# ---- gate / admin bypass / switch flip --------------------------------------

def test_gate_and_admin_bypass_and_switch_flip(db_session):
    invalidate_gamification_cache()
    u = _user(db_session, "g1@t.co")
    with pytest.raises(HTTPException) as exc:
        _check_competitions_visible(db_session, u)
    assert exc.value.status_code == 403
    assert exc.value.detail == "比赛内测中，暂未开放 / Competitions in beta, not yet available"

    admin = _user(db_session, "ga@t.co", role="admin")
    _check_competitions_visible(db_session, admin)  # 不抛

    save_gamification_settings(db_session, {"competitions_visible": True})
    db_session.commit(); invalidate_gamification_cache()
    _check_competitions_visible(db_session, u)       # 开关开了，普通用户也不抛
    invalidate_gamification_cache()


# ---- GET "" -------------------------------------------------------------------

def test_list_groups_by_status_excludes_draft_and_orders_correctly(db_session):
    _make_visible(db_session)
    u = _user(db_session, "list1@t.co")
    _comp(db_session, status="draft", name="Draft")
    up_near = _comp(db_session, status="upcoming", starts_at=T0 + timedelta(days=1), name="UpNear")
    up_far = _comp(db_session, status="upcoming", starts_at=T0 + timedelta(days=5), name="UpFar")
    run_old = _comp(db_session, status="running", starts_at=T0 - timedelta(days=10), name="RunOld")
    run_new = _comp(db_session, status="running", starts_at=T0 - timedelta(days=1), name="RunNew")
    ended_old = _comp(db_session, status="ended", starts_at=T0 - timedelta(days=30), name="EndedOld")
    settled_new = _comp(db_session, status="settled", starts_at=T0 - timedelta(days=20), name="SettledNew")

    out = list_competitions(request=None, db=db_session, user=u)

    assert [c["name"] for c in out["upcoming"]] == ["UpNear", "UpFar"]
    assert [c["name"] for c in out["running"]] == ["RunNew", "RunOld"]
    assert [c["name"] for c in out["finished"]] == ["SettledNew", "EndedOld"]
    assert all("Draft" != c["name"] for group in out.values() for c in group)
    row = out["upcoming"][0]
    assert set(["id", "name", "description", "metric", "enrollment", "status",
                "regOpensAt", "regClosesAt", "startsAt", "endsAt", "prizeNote"]).issubset(row.keys())
    assert "participantCount" not in row


# 门禁本身只在 `require_competitions_visible` 里发生——直接调用端点函数（本文件
# 的 direct-function-call 约定）绕过了 FastAPI 的 Depends 解析，`user=` 参数是
# 直接塞进去的，所以「传一个开关关闭状态下的普通用户」不会触发 403。门禁行为
# 由上面 test_gate_and_admin_bypass_and_switch_flip 覆盖（同 leaderboard 先例：
# 见 test_leaderboard_api.test_gate_and_admin_bypass）。



def test_list_carries_champion_for_settled_only(db_session):
    """荣誉墙数据：已终审比赛带榜首行（昵称、分数、佩戴勋章），未终审的 ended
    与空榜的 settled 都是 None。卡片上不带账户号，昵称原样展示（nickname_public
    已不参与判定），邮箱任何情况下都不出现。"""
    _make_visible(db_session)
    viewer = _user(db_session, "listc@t.co")
    winner = _user(db_session, "champion@t.co")
    winner.nickname = "Ace Trader"; winner.nickname_public = False; winner.equipped_badge = "first_trade"
    db_session.commit()
    settled = _comp(db_session, status="settled", starts_at=T0 - timedelta(days=20), name="Settled")
    ended = _comp(db_session, status="ended", starts_at=T0 - timedelta(days=30), name="Ended")
    empty = _comp(db_session, status="settled", starts_at=T0 - timedelta(days=40), name="Empty")
    for comp, uid, rank, score in ((settled, winner.id, 1, 0.093), (settled, viewer.id, 2, 0.041),
                                   (ended, viewer.id, 1, 0.5)):
        db_session.add(LeaderboardSnapshot(board="return_pct", period_key=comp_period_key(comp.id),
                                           user_id=uid, mt5_login=f"70000{rank}", rank=rank, score=score))
    db_session.commit()

    out = list_competitions(request=None, db=db_session, user=viewer)
    by_name = {c["name"]: c for c in out["finished"]}
    champ = by_name["Settled"]["champion"]
    assert champ["score"] == 0.093 and champ["equippedBadge"] == "first_trade"
    assert champ["displayName"] == "Ace Trader"      # 昵称原样，开关关着也一样
    assert "champion@t.co" not in champ["displayName"]
    assert by_name["Ended"]["champion"] is None      # 未终审不挂冠军
    assert by_name["Empty"]["champion"] is None      # 终审了但没人上榜
    assert all(c["champion"] is None for c in out["upcoming"] + out["running"])
    # 前三行按名次给全（跑马灯用），未终审的也给；参赛数按未取消资格的条目数
    assert [r["score"] for r in by_name["Settled"]["top"]] == [0.093, 0.041]
    assert [r["score"] for r in by_name["Ended"]["top"]] == [0.5]
    assert by_name["Empty"]["top"] == []
    db_session.add(CompetitionParticipant(competition_id=settled.id, user_id=winner.id, mt5_login="L1"))
    db_session.add(CompetitionParticipant(competition_id=settled.id, user_id=viewer.id, mt5_login="L2",
                                          disqualified=True))
    db_session.commit()
    shared_cache.clear_for_tests()   # 直接改库，绕过了接口的失效 / a direct write skips the API's invalidation
    out = list_competitions(request=None, db=db_session, user=viewer)
    by_name = {c["name"]: c for c in out["finished"]}
    # 参赛数含被取消资格的条目（报了名就是参赛），与管理端口径一致
    assert by_name["Settled"]["participants"] == 2 and by_name["Empty"]["participants"] == 0

# ---- GET "/{id}" ----------------------------------------------------------------

def test_detail_404_for_missing_and_draft(db_session):
    _make_visible(db_session)
    u = _user(db_session, "det1@t.co")
    with pytest.raises(HTTPException) as exc:
        get_competition(request=None, comp_id="nope", db=db_session, user=u)
    assert exc.value.status_code == 404
    assert exc.value.detail == "比赛不存在 / Competition not found"

    draft = _comp(db_session, status="draft")
    with pytest.raises(HTTPException) as exc2:
        get_competition(request=None, comp_id=draft.id, db=db_session, user=u)
    assert exc2.value.status_code == 404


def test_detail_board_rows_no_user_id_and_isself(db_session):
    _make_visible(db_session)
    # 用 ended 比赛：进行中的比赛现在读之前会按需重算快照（refresh_comp_board），
    # 手工种进去的快照行会被真实计算结果覆盖掉。这条测的是「负载形状」，不是
    # 刷新行为，所以选一个刷新不生效的状态；刷新本身另有测试。
    # Uses an ended competition: a running one now recomputes its snapshot before
    # the read (refresh_comp_board), which would overwrite hand-planted rows. This
    # test is about payload shape, not refresh, so it picks a status where refresh
    # is a no-op; refreshing has its own test.
    comp = _comp(db_session, status="ended")
    viewer = _user(db_session, "det2@t.co")
    other = _user(db_session, "det3@t.co")
    db_session.add(LeaderboardSnapshot(board=comp.metric, period_key=comp_period_key(comp.id),
                                       user_id=viewer.id, mt5_login="800001", rank=1,
                                       score=0.2, sample=10))
    db_session.add(LeaderboardSnapshot(board=comp.metric, period_key=comp_period_key(comp.id),
                                       user_id=other.id, mt5_login="800002", rank=2,
                                       score=0.1, sample=10))
    db_session.commit()

    out = get_competition(request=None, comp_id=comp.id, db=db_session, user=viewer)

    assert out["board"]["board"] == comp.metric
    assert out["board"]["periodKey"] == comp_period_key(comp.id)
    rows = out["board"]["rows"]
    assert len(rows) == 2
    assert all("userId" not in r for r in rows)
    by_rank = {r["rank"]: r for r in rows}
    # 自己那行真号照出，别人那行账户号打码——比赛榜与常设榜同一套口径。
    # The viewer's own row keeps the real number, another entrant's is masked —
    # competition boards follow the standing ones.
    assert by_rank[1]["isSelf"] is True and by_rank[1]["login"] == "800001"
    assert by_rank[2]["isSelf"] is False and by_rank[2]["login"] == "***002"
    assert out["board"]["me"]["rank"] == 1
    assert out["board"]["me"]["login"] == "800001"
    # comp:<id> 不是 period_bounds 能解析的自然周/月格式——periodStart/End/
    # sealAt 必须被 build_board_rows_payload 的 guard 整段省略，而不是让
    # 详情页构造抛错。
    # comp:<id> is not a natural week/month key period_bounds can parse —
    # periodStart/End/sealAt must be entirely omitted by
    # build_board_rows_payload's guard rather than the detail page build
    # throwing.
    assert "periodStart" not in out["board"]
    assert "periodEnd" not in out["board"]
    assert "sealAt" not in out["board"]


def test_detail_upcoming_has_empty_board_rows(db_session):
    """upcoming 比赛还没有任何快照——榜必须能正常返回空行，而不是报错。"""
    _make_visible(db_session)
    comp = _comp(db_session, status="upcoming")
    u = _user(db_session, "det4@t.co")

    out = get_competition(request=None, comp_id=comp.id, db=db_session, user=u)

    assert out["board"]["rows"] == []
    assert out["board"]["me"] is None
    # 未上榜 + comp:<id> 无法解出 period bounds → progress 也必须原样省略
    # （不是抛错）。previousWinner 这个键本身在 comp 榜上整段不出现（不是
    # "键在但是 null"）——它跟 periodStart/periodEnd/sealAt 走的是同一条
    # guard（只对自然周/月 key 出现），comp key 没有"上一期"概念。
    # Unranked + comp:<id> has no parseable period bounds → progress must
    # likewise come back None (not throw). The previousWinner key itself is
    # entirely absent on a competition board (not "present but null") — it
    # shares the same guard as periodStart/periodEnd/sealAt (natural
    # week/month keys only); a comp key has no "previous period" concept.
    assert out["board"]["progress"] is None
    assert "previousWinner" not in out["board"]
    assert "snapshotAt" not in out["board"]
    assert out["myEntries"] == []
    assert out["pendingSettle"] is False


def test_detail_unranked_participant_with_comp_baseline_does_not_crash(db_session):
    """回归用例：比赛参与者在 comp:<id> 这个 period_key 下拍了基线
    （PeriodBaseline），但本人未上榜（没有 LeaderboardSnapshot 行）——这正是
    `progress` 计算分支会摸到的输入形状（me is None 且该用户有基线行）。
    `period_start is not None` 这道 guard 如果被误删或误改，`_resolved_in_period`
    会拿 `bounds=(None, None)` 去跑，从 period_bounds(period_key) 的兜底解析
    (comp:<id> 不是 -W 也不是 YYYY-MM 格式) 里炸出 ValueError/TypeError——这个
    用例专门盯住这条路径不回归。
    Regression: a competition participant has taken a baseline
    (PeriodBaseline) under the comp:<id> period key but is themselves
    unranked (no LeaderboardSnapshot row) — exactly the input shape that
    reaches the `progress` branch (me is None, and this user has a baseline
    row). If the `period_start is not None` guard were ever weakened, this
    would call `_resolved_in_period` with unparseable bounds and raise. This
    test exists to pin that path.
    """
    from app.models import PeriodBaseline
    _make_visible(db_session)
    comp = _comp(db_session, status="running")
    u = _user(db_session, "det6@t.co")
    _acct(db_session, u, "A", balance=2000.0)
    db_session.add(PeriodBaseline(user_id=u.id, mt5_login="A",
                                  period_key=comp_period_key(comp.id),
                                  baseline=2000.0, taken_at=T0))
    db_session.commit()

    out = get_competition(request=None, comp_id=comp.id, db=db_session, user=u)

    assert out["board"]["me"] is None
    assert out["board"]["progress"] is None
    assert "periodStart" not in out["board"]
    assert "periodEnd" not in out["board"]
    assert "sealAt" not in out["board"]
    assert "previousWinner" not in out["board"]


def test_detail_myentries_shape_and_pending_settle(db_session):
    comp_ended = _comp(db_session, status="ended", name="EndedOne")
    _make_visible(db_session)
    u = _user(db_session, "det5@t.co")
    p = CompetitionParticipant(competition_id=comp_ended.id, user_id=u.id, mt5_login="A",
                               scoring_from=T0, final_rank=2, final_score=0.15,
                               disqualified=False)
    db_session.add(p); db_session.commit(); db_session.refresh(p)

    out = get_competition(request=None, comp_id=comp_ended.id, db=db_session, user=u)

    assert out["pendingSettle"] is True
    assert out["myEntries"] == [{
        "login": "A", "scoringFrom": p.scoring_from.isoformat(), "finalRank": 2,
        "finalScore": 0.15, "disqualified": False, "sample": None, "publicName": None,
    }]
    assert out["participants"] == 1
    assert out["publicView"] is False


def test_detail_settled_board_matches_final_ranks(db_session):
    """settled 后榜（快照）即终榜——快照本身在终审时就已经是最终名次的来源，
    这里验证详情接口读到的仍是那份快照，未被重新计算或篡改。"""
    _make_visible(db_session)
    comp = _comp(db_session, status="settled", name="SettledOne")
    u = _user(db_session, "det6@t.co")
    db_session.add(LeaderboardSnapshot(board=comp.metric, period_key=comp_period_key(comp.id),
                                       user_id=u.id, mt5_login="A", rank=1,
                                       score=0.3, sample=12))
    db_session.commit()

    out = get_competition(request=None, comp_id=comp.id, db=db_session, user=u)

    assert out["pendingSettle"] is False
    assert out["board"]["rows"][0]["rank"] == 1
    assert out["board"]["rows"][0]["login"] == "A"


# ---- POST "/{id}/register" -----------------------------------------------------

def test_register_through_and_idempotent(db_session):
    """路由内部用真实 `datetime.now(UTC)` 喂给 `register_participant`（同该服务
    函数在 admin 端 auto_enroll 触发路径上的用法），报名窗口得围着真实当下开，
    不能沿用模块级的历史 T0 常量。"""
    _make_visible(db_session)
    now = datetime.now(UTC)
    comp = _comp(db_session, status="upcoming", starts_at=now - timedelta(days=1),
                 ends_at=now + timedelta(days=7),
                 reg_opens_at=now - timedelta(hours=1), reg_closes_at=now + timedelta(hours=1))
    u = _user(db_session, "reg1@t.co")
    _acct(db_session, u, "1001", balance=1500.0)

    out1 = register_for_competition(
        request=None, comp_id=comp.id, body=CompetitionRegisterIn(mt5Login="1001"),
        db=db_session, user=u)
    assert out1["login"] == "1001"
    assert out1["scoringFrom"] is not None
    assert db_session.query(CompetitionParticipant).filter_by(
        competition_id=comp.id, mt5_login="1001").count() == 1

    # 幂等：重复报名回退到已有条目，不会二次插入
    out2 = register_for_competition(
        request=None, comp_id=comp.id, body=CompetitionRegisterIn(mt5Login="1001"),
        db=db_session, user=u)
    assert out2["login"] == "1001"
    assert out2["scoringFrom"] == out1["scoringFrom"]
    assert db_session.query(CompetitionParticipant).filter_by(
        competition_id=comp.id, mt5_login="1001").count() == 1


def test_register_404_for_missing_and_draft(db_session):
    _make_visible(db_session)
    u = _user(db_session, "reg2@t.co")
    with pytest.raises(HTTPException) as exc:
        register_for_competition(
            request=None, comp_id="nope", body=CompetitionRegisterIn(mt5Login="1001"),
            db=db_session, user=u)
    assert exc.value.status_code == 404

    draft = _comp(db_session, status="draft")
    with pytest.raises(HTTPException) as exc2:
        register_for_competition(
            request=None, comp_id=draft.id, body=CompetitionRegisterIn(mt5Login="1001"),
            db=db_session, user=u)
    assert exc2.value.status_code == 404


def test_register_propagates_service_validation_error(db_session):
    """报名窗口以外的时间发起 —— 直接看到 `register_participant` 的 400，路由
    层不吞、不改写这条错误。"""
    _make_visible(db_session)
    comp = _comp(db_session, status="draft", reg_opens_at=None, reg_closes_at=None)
    comp.status = "upcoming"
    db_session.commit()
    u = _user(db_session, "reg3@t.co")
    _acct(db_session, u, "1001")
    with pytest.raises(HTTPException) as exc:
        register_for_competition(
            request=None, comp_id=comp.id, body=CompetitionRegisterIn(mt5Login="1001"),
            db=db_session, user=u)
    assert exc.value.status_code == 400
    assert "报名窗口" in exc.value.detail


# ---- /auth/me competitionsVisible ------------------------------------------------

def test_account_me_exposes_competitions_visible(db_session):
    invalidate_gamification_cache()
    u = _user(db_session, "acct1@t.co")
    out = get_account(db=db_session, current_user=u)
    assert out.competitionsVisible is False

    save_gamification_settings(db_session, {"competitions_visible": True})
    db_session.commit(); invalidate_gamification_cache()
    out2 = get_account(db=db_session, current_user=u)
    assert out2.competitionsVisible is True

    admin = _user(db_session, "acct2@t.co", role="admin")
    invalidate_gamification_cache()
    save_gamification_settings(db_session, {"competitions_visible": False})
    db_session.commit(); invalidate_gamification_cache()
    out3 = get_account(db=db_session, current_user=admin)
    assert out3.competitionsVisible is True
    invalidate_gamification_cache()


# ---- /auth/me gamificationLevel/gamificationTitle --------------------------------

def test_account_me_exposes_gamification_level(db_session):
    """§7：等级/称号搭 /auth/me 便车下发——只在 gamificationVisible 为真时算。"""
    invalidate_gamification_cache()

    # admin：即使没做任何任务，也因 gamificationVisible 恒真而拿到 1 级 novice。
    admin = _user(db_session, "lvl-admin@t.co", role="admin")
    out_admin = get_account(db=db_session, current_user=admin)
    assert out_admin.gamificationVisible is True
    assert out_admin.gamificationLevel == 1
    assert out_admin.gamificationTitle == "novice"

    # 普通用户，开关关闭：级别/称号都是 None。
    off_user = _user(db_session, "lvl-off@t.co")
    out_off = get_account(db=db_session, current_user=off_user)
    assert out_off.gamificationVisible is False
    assert out_off.gamificationLevel is None
    assert out_off.gamificationTitle is None

    # 普通用户，开关打开，做完第一组全部条件：升到 2 级 junior。
    # try/finally：user_visible 是进程全局设置缓存，断言若在复位前失败会让
    # 开关卡在 True，污染跑在它之后的其它测试（同 test_leaderboard_api.py 的
    # test_payload_gates_reflect_admin_settings 写法）。
    # try/finally: user_visible is a process-global settings cache — an
    # assertion failing before the reset would leave the switch stuck True and
    # pollute whatever test runs after this one (same pattern as
    # test_leaderboard_api.py's test_payload_gates_reflect_admin_settings).
    save_gamification_settings(db_session, {"user_visible": True})
    db_session.commit(); invalidate_gamification_cache()
    try:
        on_user = _user(db_session, "lvl-on@t.co")
        for task_id in GROUPS[0][1]:
            db_session.add(UserTask(user_id=on_user.id, task_id=task_id))
        db_session.commit()
        out_on = get_account(db=db_session, current_user=on_user)
        assert out_on.gamificationVisible is True
        assert out_on.gamificationLevel == 2
        assert out_on.gamificationTitle == "junior"
    finally:
        save_gamification_settings(db_session, {"user_visible": False})
        db_session.commit(); invalidate_gamification_cache()


def test_detail_entries_carry_sample_and_public_name(db_session):
    _make_visible(db_session)
    # ended：running 的详情会先重算快照，把手写的快照行冲掉。
    # ended: a running detail recomputes the snapshot first, wiping the hand-written row.
    comp = _comp(db_session, status="ended")
    u = _user(db_session, "smp@t.co")
    other = _user(db_session, "smp2@t.co")
    db_session.add_all([
        CompetitionParticipant(competition_id=comp.id, user_id=u.id, mt5_login="501",
                               public_name=True),
        CompetitionParticipant(competition_id=comp.id, user_id=u.id, mt5_login="502"),
        CompetitionParticipant(competition_id=comp.id, user_id=other.id, mt5_login="503"),
        LeaderboardSnapshot(board=comp.metric, period_key=comp_period_key(comp.id),
                            user_id=u.id, mt5_login="501", rank=1, score=0.2, sample=6),
    ])
    db_session.commit()
    out = get_competition(request=None, comp_id=comp.id, db=db_session, user=u)
    by_login = {e["login"]: e for e in out["myEntries"]}
    assert by_login["501"]["sample"] == 6 and by_login["501"]["publicName"] is True
    assert by_login["502"]["sample"] is None and by_login["502"]["publicName"] is None
    assert out["participants"] == 3


def test_toggle_own_public_name_and_drop_cache(db_session):
    _make_visible(db_session)
    comp = _comp(db_session, status="running")
    u = _user(db_session, "pn@t.co")
    stranger = _user(db_session, "pn2@t.co")
    db_session.add(CompetitionParticipant(competition_id=comp.id, user_id=u.id, mt5_login="601"))
    db_session.commit()
    shared_cache.set_json(public_cache_key(comp.id), {"x": 1}, ttl=60)

    out = set_entry_public_name(request=None, comp_id=comp.id, login="601",
                                body=CompetitionPublicNameIn(show=True), db=db_session, user=u)
    assert out == {"login": "601", "publicName": True}
    assert shared_cache.get_json(public_cache_key(comp.id)) is None
    out = set_entry_public_name(request=None, comp_id=comp.id, login="601",
                                body=CompetitionPublicNameIn(show=False), db=db_session, user=u)
    assert out["publicName"] is False

    for who, login in ((stranger, "601"), (u, "999")):
        with pytest.raises(HTTPException) as e:
            set_entry_public_name(request=None, comp_id=comp.id, login=login,
                                  body=CompetitionPublicNameIn(show=True), db=db_session, user=who)
        assert e.value.status_code == 404


def test_detail_reports_public_view(db_session):
    save_gamification_settings(db_session, {"competitions_visible": True,
                                            "competitions_public_enabled": True})
    db_session.commit(); invalidate_gamification_cache()
    comp = Competition(name="Pub", metric="return_pct", enrollment="signup", track="demo",
                       status="running", starts_at=T0, ends_at=ENDS, reg_opens_at=REG_OPENS,
                       reg_closes_at=REG_CLOSES, public_view=True,
                       open_account_url="https://broker.example/open")
    db_session.add(comp); db_session.commit()
    u = _user(db_session, "pv@t.co")
    out = get_competition(request=None, comp_id=comp.id, db=db_session, user=u)
    assert out["publicView"] is True
    assert out["openAccountUrl"] == "https://broker.example/open"
