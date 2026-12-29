"""同一个号既有直连记录又留着旧桥接记录：各处都以直连那条为准（2026-12-29）。

起因：后台榜单把券商已核实的实盘标成「自报」，因为取到了早就解绑的桥接记录。
One login with both a gateway row and a leftover bridge row: the gateway row speaks for it everywhere.
"""
import ast
import re
from datetime import datetime, timezone
from pathlib import Path

import pytest

import app as app_pkg
from app.models import LeaderboardSnapshot, MT5Account, User
from app.routers import orders
from app.routers.gamification import admin_leaderboard
from app.services.activity_feed.context import _Ctx
from app.services.gateway_binding import REASON_USER_REMOVED
from app.services.gateway_execute import gateway_account

NOW = datetime(2026, 12, 1, tzinfo=timezone.utc)
LOGIN = "600001"


def _rows(db, bridge_first=True, bridge_removed=True):
    u = User(email="dup@t.co", api_token="tok_dup", role="admin")
    db.add(u); db.commit()
    bridge = dict(login=LOGIN, server="Broker-Live", source="bridge", trade_mode=2, trade_mode_source="self", balance=1.0)
    if bridge_removed:
        bridge.update(revoked_at=NOW, revoked_reason=REASON_USER_REMOVED)
    gateway = dict(login=LOGIN, server="", source="gateway", trade_mode=2, trade_mode_source="group", balance=900.0)
    # id 也按先后排：不管数据库按写入顺序还是按主键回，桥接那条都在前面
    # Ids sorted too, so the bridge row comes first by insertion and by key
    for i, r in enumerate([bridge, gateway] if bridge_first else [gateway, bridge]):
        db.add(MT5Account(id=f"{i}-row", user_id=u.id, **r)); db.commit()
    return u


@pytest.mark.parametrize("bridge_first", [True, False])
@pytest.mark.parametrize("bridge_removed", [True, False])
def test_gateway_row_wins(db_session, bridge_first, bridge_removed):
    db = db_session
    u = _rows(db, bridge_first, bridge_removed)
    db.add(LeaderboardSnapshot(board="return_pct", period_key="2026-W48", user_id=u.id, mt5_login=LOGIN, rank=1,
                               score=0.1, sample=6))
    db.commit()
    row = admin_leaderboard(board="return_pct", period="2026-W48", db=db, admin=u)["rows"][0]
    assert row["tradeModeSource"] == "group"                                # 不再误标「自报」
    assert gateway_account(db, LOGIN, u.id).source == "gateway"             # 单子走直连、超时也去网关查
    assert orders._assert_account_owned(db, u.id, LOGIN).source == "gateway"


def test_self_reported_label_stays_for_real_bridge_accounts(db_session):
    db = db_session
    u = User(email="only@t.co", api_token="tok_only", role="admin")
    db.add(u); db.commit()
    db.add(MT5Account(user_id=u.id, login=LOGIN, server="s", source="bridge", trade_mode=2, trade_mode_source="self"))
    db.add(LeaderboardSnapshot(board="return_pct", period_key="2026-W48", user_id=u.id, mt5_login=LOGIN, rank=1,
                               score=0.1, sample=6))
    db.commit()
    assert admin_leaderboard(board="return_pct", period="2026-W48", db=db, admin=u)["rows"][0]["tradeModeSource"] == "self"
    assert gateway_account(db, LOGIN, u.id) is None


def test_activity_log_describes_the_gateway_row(db_session):
    u = _rows(db_session, bridge_removed=False)
    ctx = _Ctx.__new__(_Ctx)
    ctx.accounts = {LOGIN: db_session.query(MT5Account).order_by(MT5Account.id).all()}
    assert ctx.account_row(u.id, LOGIN).source == "gateway"


def _lookups():
    """app/ 里按 login 取一条账户记录（…query(MT5Account…).first()）的每一处源码。"""
    root = Path(app_pkg.__file__).parent
    for path in root.rglob("*.py"):
        text = path.read_text(encoding="utf-8")
        if "MT5Account" not in text:
            continue
        for node in ast.walk(ast.parse(text)):
            if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                    and node.func.attr in ("first", "one", "one_or_none", "scalar")):
                src = ast.get_source_segment(text, node) or ""
                if re.search(r"query\(\s*MT5Account\b", src) and re.search(r"MT5Account\.login\s*==", src):
                    yield f"{path.relative_to(root).as_posix()}:{node.lineno}", src


def test_every_single_row_lookup_says_which_row_it_wants():
    """按 login 取一条的查询必须写明要哪条：限定 source / server，或 order_by(gateway_first())。"""
    found = list(_lookups())
    assert len(found) >= 5                                                  # 扫描本身没失灵
    assert [w for w, s in found if not re.search(r"MT5Account\.(source|server)\b|gateway_first\(", s)] == []
