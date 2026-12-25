"""审计 2026-12-01（C 组）：给此前只被路由测试间接覆盖的四个 service 补直接单元测试。

paid_entitlement（叠加年付 + 月付后退掉年付、credited_until 为空时回落审计行、退款扣减）、
invite_trial（链接判定与补发试用）、support_view（客服卡片按权限脱敏）、attribution（来源与归属分开挑）。

Audit 2026-12-01 (group C): direct unit tests for four services that were only covered
indirectly through routers.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from app.models import AdminAuditLog, InviteLink, MT5Account, Payment, User
from app.services import attribution, invite_trial, paid_entitlement, support_view
from app.services.deps import SUPPORT_TIER_INTERNAL, SUPPORT_TIER_OUTSOURCED, StaffCtx
from app.services.settings_store import invalidate_trial_cache, save_trial_settings
from app.utils.timeutil import aware

NOW = datetime.now(timezone.utc).replace(tzinfo=None, microsecond=0)


def _user(db, email="u@example.com", **kw) -> User:
    u = User(email=email, password_hash="x", api_token=f"tok-{email}", **kw)
    db.add(u)
    db.commit()
    return u


def _pay(db, user, pid, plan, finished_at, status="FINISHED", credited_until=None) -> Payment:
    p = Payment(user_id=user.id, nowpayments_payment_id=pid, plan=plan, amount_usd=19.0,
                pay_currency="usdttrc20", pay_amount=19.0, status=status,
                finished_at=finished_at, credited_until=credited_until)
    db.add(p)
    db.commit()
    return p


# ---------------------------------------------------------------- paid_entitlement

def test_paid_end_stacked_annual_then_monthly(db_session):
    """年付后叠月付：两笔都有效时，权益到 年付起点 + 365 + 30。
    Annual then a stacked monthly: entitlement runs to start + 365 + 30."""
    u = _user(db_session)
    t0 = NOW - timedelta(days=100)
    _pay(db_session, u, "a", "pro_yearly", t0, credited_until=t0 + timedelta(days=365))
    _pay(db_session, u, "m", "pro_monthly", t0 + timedelta(days=10), credited_until=t0 + timedelta(days=395))
    assert paid_entitlement.paid_entitlement_end(db_session, u.id) == aware(t0 + timedelta(days=395))


def test_paid_end_refunding_the_annual_deducts_its_days_from_the_stacked_monthly(db_session):
    """退掉年付：月付的 credited_until 里叠着年付的 365 天，要扣掉；只剩月付自己的 30 天。
    Refunding the annual takes its 365 days off the monthly's observed expiry."""
    u = _user(db_session)
    t0 = NOW - timedelta(days=100)
    _pay(db_session, u, "a", "pro_yearly", t0, status="REFUNDED", credited_until=t0 + timedelta(days=365))
    _pay(db_session, u, "m", "pro_monthly", t0 + timedelta(days=10), credited_until=t0 + timedelta(days=395))
    # 链：月付 finished_at + 30；观测值 395 - 365 = 30 天 → 取大 = t0 + 40
    assert paid_entitlement.paid_entitlement_end(db_session, u.id) == aware(t0 + timedelta(days=40))


def test_paid_end_exclude_payment_treats_it_as_refunded(db_session):
    """exclude_payment_id：还没改成 REFUNDED 的那一笔也按已退处理（退款收回下限用）。
    exclude_payment_id acts as if that payment were already refunded."""
    u = _user(db_session)
    t0 = NOW - timedelta(days=100)
    a = _pay(db_session, u, "a", "pro_yearly", t0, credited_until=t0 + timedelta(days=365))
    _pay(db_session, u, "m", "pro_monthly", t0 + timedelta(days=10), credited_until=t0 + timedelta(days=395))
    assert paid_entitlement.paid_entitlement_end(db_session, u.id, exclude_payment_id=a.id) \
        == aware(t0 + timedelta(days=40))
    # 只有那一笔 → None / nothing left → None
    v = _user(db_session, "v@example.com")
    b = _pay(db_session, v, "b", "pro_monthly", t0, credited_until=t0 + timedelta(days=30))
    assert paid_entitlement.paid_entitlement_end(db_session, v.id, exclude_payment_id=b.id) is None


def test_paid_end_refund_outside_the_window_is_not_deducted(db_session):
    """已退款那笔在本笔入账时早已过期：不扣（它的天数不在观测值里）。
    A refunded payment that had expired before this one was credited isn't deducted."""
    u = _user(db_session)
    t0 = NOW - timedelta(days=100)
    _pay(db_session, u, "old", "pro_monthly", t0 - timedelta(days=200), status="REFUNDED",
         credited_until=t0 - timedelta(days=170))
    _pay(db_session, u, "m", "pro_monthly", t0, credited_until=t0 + timedelta(days=45))
    assert paid_entitlement.paid_entitlement_end(db_session, u.id) == aware(t0 + timedelta(days=45))


def test_paid_end_credited_until_null_falls_back_to_audit_row(db_session):
    """老行（credited_until 为空）：用 finished_at 前后 300 秒内的 plan:payment 审计行里的到期。
    Legacy rows use the plan:payment audit row paired by time."""
    u = _user(db_session)
    f = NOW - timedelta(days=5)
    _pay(db_session, u, "m", "pro_monthly", f)
    db_session.add(AdminAuditLog(admin_user_id=u.id, target_user_id=u.id, field="plan:payment",
                                 old_value="FREE", new_value=f"PRO({(f + timedelta(days=60)).isoformat()})",
                                 created_at=f + timedelta(seconds=5)))
    db_session.commit()
    assert paid_entitlement.paid_entitlement_end(db_session, u.id) == aware(f + timedelta(days=60))


def test_paid_end_audit_row_outside_window_is_ignored(db_session):
    u = _user(db_session)
    f = NOW - timedelta(days=5)
    _pay(db_session, u, "m", "pro_monthly", f)
    db_session.add(AdminAuditLog(admin_user_id=u.id, target_user_id=u.id, field="plan:payment",
                                 old_value="FREE", new_value=f"PRO({(f + timedelta(days=60)).isoformat()})",
                                 created_at=f + timedelta(seconds=paid_entitlement.PAYMENT_AUDIT_MATCH_SECONDS + 60)))
    db_session.commit()
    # 只剩叠加链：finished_at + 30 / only the chain remains
    assert paid_entitlement.paid_entitlement_end(db_session, u.id) == aware(f + timedelta(days=30))


def test_paid_end_none_without_finished_payments(db_session):
    u = _user(db_session)
    _pay(db_session, u, "r", "pro_monthly", NOW, status="REFUNDED", credited_until=NOW + timedelta(days=30))
    _pay(db_session, u, "w", "pro_monthly", None, status="waiting")
    assert paid_entitlement.paid_entitlement_end(db_session, u.id) is None


@pytest.mark.parametrize("raw, ok", [
    ("PRO(2026-12-01T00:00:00)", True), ("PRO(None)", False), ("PRO()", False),
    ("PRO", False), (None, False), ("PRO(not-a-date)", False),
])
def test_audit_expiry_parsing(raw, ok):
    got = paid_entitlement.audit_expiry(raw)
    assert (got == datetime(2026, 12, 1, tzinfo=timezone.utc)) if ok else got is None


# ---------------------------------------------------------------- invite_trial

@pytest.fixture()
def trial_on(db_session):
    invalidate_trial_cache()
    save_trial_settings(db_session, {"trial_enabled": True, "trial_days": 7})
    db_session.commit()
    invalidate_trial_cache()
    yield
    invalidate_trial_cache()


def _link(db, code, **kw) -> InviteLink:
    link = InviteLink(code=code, label=code, **kw)
    db.add(link)
    db.commit()
    return link


def test_active_link_normalizes_and_skips_deleted(db_session):
    _link(db_session, "abcd2345")
    _link(db_session, "dead2345", is_active=True, deleted_at=NOW)
    _link(db_session, "off23456", is_active=False)
    assert invite_trial.active_link(db_session, "  ABCD2345 ").code == "abcd2345"
    assert invite_trial.active_link(db_session, "dead2345") is None
    assert invite_trial.active_link(db_session, "off23456") is None


def test_link_trial_days_needs_link_switch_and_master_switch(db_session, trial_on):
    on = _link(db_session, "tron2345", grants_trial=True)
    off = _link(db_session, "troff234", grants_trial=False)
    assert invite_trial.link_trial_days(db_session, on) == 7
    assert invite_trial.link_trial_days(db_session, off) is None
    save_trial_settings(db_session, {"trial_enabled": False})
    db_session.commit()
    invalidate_trial_cache()
    assert invite_trial.link_trial_days(db_session, on) is None


def test_grant_deferred_trial_grants_once_with_audit(db_session, trial_on):
    _link(db_session, "tron2345", grants_trial=True)
    u = _user(db_session, invite_code="tron2345")
    assert invite_trial.grant_deferred_invite_trial(db_session, u) == 7
    db_session.commit()
    db_session.refresh(u)
    assert u.plan == "PRO" and u.plan_is_trial and u.trial_used_at is not None
    assert aware(u.plan_expires_at) - aware(u.trial_used_at) == timedelta(days=7)
    audit = db_session.query(AdminAuditLog).filter_by(target_user_id=u.id, field="plan:invite_trial").one()
    assert audit.new_value == "PRO(7d)"
    # 第二次（另一台设备同时点开）不再发 / a second click grants nothing
    assert invite_trial.grant_deferred_invite_trial(db_session, u) is None


def test_grant_deferred_trial_refusals(db_session, trial_on):
    _link(db_session, "troff234", grants_trial=False)
    _link(db_session, "tron2345", grants_trial=True)
    no_code = _user(db_session, "a@example.com")
    link_off = _user(db_session, "b@example.com", invite_code="troff234")
    unknown = _user(db_session, "c@example.com", invite_code="zzzz9999")
    assert invite_trial.grant_deferred_invite_trial(db_session, no_code) is None
    assert invite_trial.grant_deferred_invite_trial(db_session, link_off) is None
    assert invite_trial.grant_deferred_invite_trial(db_session, unknown) is None
    # 同一收件箱的别名账号已经领过 / an alias of the same mailbox already used its trial
    _user(db_session, "dup@example.com", trial_used_at=NOW)
    alias = _user(db_session, "dup+2@example.com", invite_code="tron2345")
    assert invite_trial.grant_deferred_invite_trial(db_session, alias) is None
    db_session.refresh(alias)
    assert alias.plan == "FREE" and alias.trial_used_at is None


# ---------------------------------------------------------------- support_view

def _staff(db, is_admin, tier):
    s = _user(db, f"staff-{is_admin}-{tier}@example.com")
    return StaffCtx(user=s, is_admin=is_admin, tier=tier)


@pytest.fixture()
def customer(db_session):
    u = _user(db_session, "someone@example.com", phone="+8613812345678")
    db_session.add(MT5Account(user_id=u.id, login="12345678", server="MC-Live", balance=3000.0,
                              equity=2500.0, trade_mode=2, company="MC Markets"))
    db_session.add(Payment(user_id=u.id, nowpayments_payment_id="np1", plan="pro_monthly", amount_usd=19.0,
                           pay_currency="usdttrc20", pay_amount=19.0, status="FINISHED", finished_at=NOW))
    db_session.commit()
    return u


def test_support_view_admin_sees_everything(db_session, customer):
    out = support_view.serialize_customer(db_session, customer, _staff(db_session, True, SUPPORT_TIER_INTERNAL))
    assert out["email"] == "someone@example.com" and out["emailMasked"] is False
    assert out["phone"] == "+86 13812345678" and out["phoneMasked"] is False
    acc = out["mt5Accounts"][0]
    assert acc["login"] == "12345678" and acc["balance"] == 3000.0 and acc["real"] is True
    assert out["paidTotalUsd"] == 19.0
    assert out["region"] == "+86"


def test_support_view_internal_gets_ranges_not_amounts(db_session, customer):
    out = support_view.serialize_customer(db_session, customer, _staff(db_session, False, SUPPORT_TIER_INTERNAL))
    assert out["email"] == "someone@example.com"
    acc = out["mt5Accounts"][0]
    assert acc["login"] == "****5678"
    assert acc["balanceRange"] == "1k-5k" and acc["equityRange"] == "1k-5k"
    assert "balance" not in acc and "equity" not in acc
    assert "paidTotalUsd" not in out


def test_support_view_outsourced_is_masked(db_session, customer):
    out = support_view.serialize_customer(db_session, customer, _staff(db_session, False, SUPPORT_TIER_OUTSOURCED))
    assert out["email"] == "so***@example.com" and out["emailMasked"] is True
    assert out["phone"] == "+86 138****5678" and out["phoneMasked"] is True
    acc = out["mt5Accounts"][0]
    assert set(acc) == {"id", "bound", "real", "broker", "channel", "online"}
    assert acc["broker"] == "MC Markets"
    assert "paidTotalUsd" not in out
    # 密钥 / 令牌永不出现 / secrets never appear
    assert not any(k in out for k in ("api_token", "apiToken", "password_hash"))


def test_support_view_helpers():
    assert support_view.split_phone("+85291234567") == ("+852", "91234567")
    assert support_view.split_phone("13812345678") is None
    assert support_view.mask_phone("+861234") == "+86 ****34"
    assert support_view.mask_email("noat") == "***"
    assert support_view.balance_range(None) is None
    assert support_view.balance_range(999) == "<1k"
    assert support_view.balance_range(100_000) == ">100k"


# ---------------------------------------------------------------- attribution

def test_pick_signup_splits_source_and_owner(db_session):
    _link(db_session, "ad234567")                                   # 广告链接，无主人 / ad, no owner
    _link(db_session, "ag234567", owner_user_id="agent-1")          # 代理链接 / agent link
    _link(db_session, "gone2345", owner_user_id="agent-2", is_active=False)
    # 最新在前 / newest first
    src, owner = attribution.pick_signup(db_session, ["gone2345", " AD234567 ", "ag234567"])
    assert src == "ad234567"          # 最新可用的任意链接 / newest usable link of any kind
    assert owner == "agent-1"         # 最新可用、有主人的链接的主人 / owner of the newest owned link
    # 旧口径（开户跳转）：代理优先 / legacy agent-first pick
    assert attribution.pick_ref(db_session, ["gone2345", "ad234567", "ag234567"]) == "ag234567"
    assert attribution.pick_ref(db_session, ["ad234567"]) == "ad234567"


def test_pick_signup_only_looks_at_max_refs_and_handles_empty(db_session):
    _link(db_session, "ag234567", owner_user_id="agent-1")
    filler = [f"none{i:04d}" for i in range(attribution.MAX_REFS)]
    assert attribution.pick_signup(db_session, filler + ["ag234567"]) == (None, None)
    assert attribution.pick_signup(db_session, None) == (None, None)
    assert attribution.pick_signup(db_session, ["", "  "]) == (None, None)
    assert attribution.pick_ref(db_session, []) is None


# ---------------------------------------------------------------- rev46 守卫 / rev46 guard

def test_rev46_reset_never_wipes_new_structure_even_if_revision_reads_low(db_session, monkeypatch):
    """版本号读成 < 46（版本行丢了 / 被改小），但表已是 v2 结构：绝不清表，只删废弃开关行。
    A low revision with the v2 structure must not wipe the tables; only the retired switch row goes."""
    from sqlalchemy import text

    import app.core.database as db_mod

    eng = db_session.get_bind()
    monkeypatch.setattr(db_mod, "engine", eng)
    with eng.begin() as conn:
        conn.execute(text("INSERT INTO lucky_wheel_rounds (id, name, mode, visible, starts_at, ends_at, created_by) "
                          "VALUES ('r1', '正式一期', 'prob', 1, '2026-10-22 00:00:00', '2026-10-30 00:00:00', 'u1')"))
        conn.execute(text("INSERT INTO platform_settings (id, key, value) VALUES ('s9', 'lucky_wheel_visible', 'true')"))
    db_mod._reset_lucky_wheel_rev46(45, False)
    with eng.connect() as conn:
        assert conn.execute(text("SELECT COUNT(*) FROM lucky_wheel_rounds")).scalar() == 1
        assert conn.execute(text("SELECT COUNT(*) FROM platform_settings WHERE key='lucky_wheel_visible'")).scalar() == 0
