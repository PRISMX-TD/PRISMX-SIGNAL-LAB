"""测试期的编码兜底。

starlette 的 `Config` 用系统默认编码读 `.env`。中文版 Windows 默认是 GBK，而
`.env` 里有 UTF-8 中文注释，于是 `import app.routers.gateway`（经 rate_limit →
slowapi → starlette.Config）会抛 UnicodeDecodeError，pytest 连用例都收集不完。

生产环境不受影响（Linux 默认 UTF-8），这纯粹是本地跑测试的问题，所以修在
conftest 而不是产品代码里。

conftest 在测试模块导入之前加载，因此这里替换 `io.open` 的默认编码来得及生效；
只对读 `.env` 生效，其余调用原样透传。

Encoding fallback for tests.

starlette's `Config` reads `.env` with the system default encoding. On Chinese
Windows that's GBK, but `.env` contains UTF-8 Chinese comments, so importing
app.routers.gateway (via rate_limit -> slowapi -> starlette.Config) raises
UnicodeDecodeError and pytest can't even finish collection.

Production is unaffected (Linux defaults to UTF-8), so this is fixed here rather
than in product code. conftest loads before test modules are imported, so
patching the default encoding here is early enough; only `.env` reads are
touched, everything else passes through unchanged.
"""

import builtins
import os

_real_open = builtins.open


def _open_env_as_utf8(file, *args, **kwargs):
    if (
        isinstance(file, (str, bytes, os.PathLike))
        and os.fspath(file).endswith(".env")
        and "b" not in str(kwargs.get("mode", args[0] if args else "r"))
        and kwargs.get("encoding") is None
    ):
        kwargs["encoding"] = "utf-8"
    return _real_open(file, *args, **kwargs)


builtins.open = _open_env_as_utf8


import pytest  # noqa: E402  —— 必须在上面的 open 补丁之后导入


@pytest.fixture(scope="session", autouse=True)
def _restore_builtin_open():
    """跑完把 `builtins.open` 还回去。

    补丁本身必须在**导入期**打（上面那几行）：pytest 收集用例时就会 import 各测试
    模块，那一刻已经会去读 `.env`，等到 fixture 才打就来不及了。但「打得早」不等于
    「永远不还」——这个补丁原来是打完就不管，整个 pytest 进程的 `open` 从此与生产
    不同；插件、报告器、跟在测试后面跑的任何东西都在这个改过的 `open` 上运行。
    这条 session 级 fixture 在最后一个用例结束后把原函数放回去，把影响范围收敛到
    「测试会话之内」。

    Restore `builtins.open` when the session ends. The patch has to be applied at
    import time (above): collection imports the test modules, which already read
    `.env`, so a fixture would be too late. Applying it early is fine; never
    undoing it is not — the process's `open` stayed different from production for
    plugins, reporters and anything running after the tests. This session-scoped
    fixture puts the original back once the last test finishes, so the change is
    scoped to the test session.
    """
    yield
    builtins.open = _real_open


@pytest.fixture(autouse=True)
def _fresh_gamification_settings_cache():
    """每个用例前后各清一次游戏化设置缓存。

    `settings_store` 的游戏化设置是**进程级 30 秒缓存**，而测试全在一个进程里跑：
    一条用例把 min_trades 改成 1 之后不复位，后面任何直接调 `compute_board_rows`
    的用例就会读到上一条用例写进缓存的门槛。在这条 fixture 之前，全仓 65 处手写
    的 `invalidate_gamification_cache()` 是唯一的同步手段，漏写一处就靠文件字母序
    侥幸不炸——换个执行顺序（单跑某两个文件、`--lf`、xdist）就会翻车，而且翻的是
    看起来完全无关的那条用例。

    前后各清一次：前置保证本用例从全局默认开始，后置保证本用例写进去的设置不会
    漏给下一条。

    Clear the gamification settings cache before and after every test. Those
    settings are cached per process for 30 seconds and the whole suite shares one
    process, so a test that writes min_trades without resetting leaks into any
    later test that calls compute_board_rows directly. Until this fixture the only
    synchronisation was 65 hand-written invalidate_gamification_cache() calls, and
    the suite only passed because alphabetical file order happened to be kind —
    changing the order (running two files alone, --lf, xdist) broke a seemingly
    unrelated test. Clearing on both sides means a test starts from the global
    defaults and can't leak its own writes forward.
    """
    from app.services.settings_store import invalidate_gamification_cache
    invalidate_gamification_cache()
    yield
    invalidate_gamification_cache()


@pytest.fixture(autouse=True)
def _fresh_shared_read_cache():
    """每个用例前后清掉 services/shared_cache 的读缓存（信号列表、榜单前 50 等）。

    同上一条的道理：这些缓存在没配 Redis 时落在进程内的 shared_state 内存后端，
    整个测试进程共用一份，一条用例写进去的信号列表会被下一条用例（另一个库）读到。

    Clear services/shared_cache's read caches around every test — same reason as
    above: without Redis they live in the process-wide shared_state memory
    backend, so one test's cached signal list would be served to the next test.
    """
    from app.services import shared_cache
    shared_cache.clear_for_tests()
    _clear_reconcile_marks()
    yield
    shared_cache.clear_for_tests()
    _clear_reconcile_marks()


@pytest.fixture(autouse=True)
def _fresh_bridge_status_cache():
    """桥接状态上报快路径的进程内缓存（routers/bridge._status_cache）按 user_id 记，各用例
    反复用同一批 id：不清的话，上一条用例的完整上报会让下一条用例的第一拍直接走快路径。
    The bridge status fast-path cache is keyed by user_id and test ids recur; clear it
    so one test's full report can't fast-path the next test's first beat."""
    from app.routers import bridge
    bridge._status_cache.clear()
    yield
    bridge._status_cache.clear()


def _clear_reconcile_marks():
    """对账的「上一次对账时刻」也落在 shared_state 内存后端（boards._reconcile_mark_key），
    同一个 period key 在不同用例里反复用，不清会把上一条用例的时刻带进下一条。
    The reconcile "previous check" marks live in the same memory backend and the
    same period keys recur across tests; clear them so one test's clock can't leak."""
    from app.services import shared_state
    mem = shared_state._memory
    keys = [*mem.keys(shared_state.PREFIX + "gami:reconciled_at:"),
            *mem.keys(shared_state.PREFIX + "gami:balance_ops")]
    if keys:
        mem.delete(*keys)
    from app.services.gamification.boards import broker_ops
    broker_ops._seen.clear()
    from app.core import session_revocation
    session_revocation.reset_for_tests()
    keys = [k for p in ("auth:revoked_sessions", "mail_budget:", "chart_alerts:mail:", "chart_alerts:fired:")
            for k in mem.keys(shared_state.PREFIX + p)]
    if keys:
        mem.delete(*keys)


@pytest.fixture(autouse=True)
def _bridge_open_in_tests(monkeypatch):
    """线上默认：桥接整个停用、桥接账号不进榜、不收新桥接用户（settings.BRIDGE_ENABLED /
    BRIDGE_RANKED / BRIDGE_SIGNUP_OPEN）。大量老用例拿没写来源的账号（默认就是桥接）测计分和上报本身，
    这里先打开；关着时的行为由 test_audit_2026_12_25_*.py 和 test_bridge_disabled_switch.py 专门测。
    Production has the bridge off, unranked and closed to new users. Many older tests use source-less
    (= bridge) accounts to exercise scoring and reporting, so all three are on here; the
    test_audit_2026_12_25_* files and test_bridge_disabled_switch.py cover the production defaults."""
    from app.core.config import settings
    monkeypatch.setattr(settings, "BRIDGE_RANKED", True)
    monkeypatch.setattr(settings, "BRIDGE_SIGNUP_OPEN", True)
    monkeypatch.setattr(settings, "BRIDGE_ENABLED", True)


@pytest.fixture(autouse=True)
def _end_snapshot_flag_off(monkeypatch):
    """「没记到结束持仓」的标记默认关掉：终审的老用例直接造一场已结束的比赛，从不拍结束快照。
    这个标记本身由 test_audit_2026_12_25_backend.py 测。
    The "no end snapshot" flag is off by default: older settle tests build an already ended competition
    and never capture one. test_audit_2026_12_25_backend.py covers the flag itself."""
    from app.services.gamification.competitions import flags
    monkeypatch.setattr(flags, "_end_snapshot_missing", lambda comp, p: False)


@pytest.fixture(autouse=True)
def _market_hours_gate_off(monkeypatch):
    """下单前的交易时段闸门默认关掉：全仓的下单用例随时都可能在周末跑，XAUUSD 的单不能
    因为「今天是周六」被 409 拒掉。专门测这道闸的用例（test_market_hours.py）自己再打开。
    The market-hours gate is off in tests by default: the suite may run on a weekend
    and XAUUSD orders must not be refused because today is Saturday. The gate's own
    tests re-enable it."""
    from app.core.config import settings
    from app.services import market_hours
    monkeypatch.setattr(settings, "MARKET_HOURS_GATE", False)
    market_hours.clear_cache()
    yield
    market_hours.clear_cache()


@pytest.fixture(autouse=True)
def _gateway_event_stream_off(monkeypatch):
    """事件泵默认走旧的两个 drain 接口：已有用例都是替换 drain_* 来喂事件的，长轮询
    /events 不能去连一个不存在的网关。专测事件流的用例（test_gateway_event_stream.py）
    自己再打开。/ The event pump uses the old drain endpoints in tests (existing cases feed
    events by patching drain_*); the stream's own tests re-enable it."""
    from app.routers import gateway as gw
    monkeypatch.setattr(gw, "GATEWAY_EVENT_STREAM_ENABLED", False)
    yield


def _autofill_signup_owner(session) -> None:
    """测试捷径：直接 `User(invite_code=链接码)` 造出来的人，按注册时的规则补上归属代理。

    几十个用例用这种写法表示「经这条链接注册的客户」，而不是走一遍 apply_invite。rev 50 起归属
    单独存在 users.agent_user_id（注册那一刻 = 链接当时的主人），于是这里在**新插入**的行上照
    注册规则补一次：只补没显式给 agent_user_id 的。要测「来源有、归属没有」的用例，把
    session.info["no_owner_autofill"] 设成 True。

    Test shortcut: users built as `User(invite_code=code)` stand for customers who
    signed up through that link, so newly inserted rows get the signup rule
    (owner = the link's owner at that moment) unless agent_user_id is given.
    Set session.info["no_owner_autofill"] to opt out.
    """
    from sqlalchemy import event

    from app.models import InviteLink, User

    @event.listens_for(session, "before_flush")
    def _fill(sess, _ctx, _instances):
        if sess.info.get("no_owner_autofill"):
            return
        for obj in list(sess.new):
            if isinstance(obj, User) and obj.invite_code and obj.agent_user_id is None:
                row = sess.query(InviteLink.owner_user_id).filter(InviteLink.code == obj.invite_code).first()
                if row is not None and row[0] and row[0] != obj.id:
                    obj.agent_user_id = row[0]


@pytest.fixture()
def db_session():
    """一次性的内存 SQLite 会话，建全表。

    每个用例一套独立的库与引擎，用例之间互不影响，也不碰开发机上的
    backend/prismx.db。app.models 在 fixture 内部导入，确保上面的 .env 编码
    补丁已经生效。

    A throwaway in-memory SQLite session with the full schema. One engine per
    test so cases can't leak into each other, and the developer's local
    prismx.db is never touched. app.models is imported inside the fixture so the
    .env encoding patch above is already in place.
    """
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from app.core.database import Base
    import app.models  # noqa: F401  —— 触发建表所需的模型注册 / registers the tables

    engine = create_engine("sqlite://", connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    session = Session()
    _autofill_signup_owner(session)
    try:
        yield session
    finally:
        session.close()
        engine.dispose()
