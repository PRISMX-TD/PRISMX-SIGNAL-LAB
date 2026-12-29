"""数据库连接与会话管理 / Database engine and session management."""
import json
import logging
import time
import uuid
from contextlib import contextmanager

from sqlalchemy import create_engine, event, inspect, text
from sqlalchemy import exc as sa_exc
from sqlalchemy.orm import declarative_base, sessionmaker

from app.core.config import settings

logger = logging.getLogger("prismx.database")

# SQLite 需要 check_same_thread=False 以支持多线程 / SQLite needs this for multithreading
_is_sqlite = settings.DATABASE_URL.startswith("sqlite")
connect_args = {"check_same_thread": False} if _is_sqlite else {}
# 连 Supabase 必须加密：驱动默认是「能加密就加密」，被人从中间挡一下就会退回明文。连接串里写了就听它的。
# Supabase connections must use TLS: the driver's default falls back to plaintext if TLS is blocked.
# An explicit sslmode in the URL wins.
if ".supabase.co" in settings.DATABASE_URL and "sslmode=" not in settings.DATABASE_URL:
    connect_args["sslmode"] = "require"

# 连接池参数仅对 Postgres 等真实连接池生效；SQLite 不使用 QueuePool，传了会报错。
# pool_pre_ping：取用前先探活，跨区/Pooler 断连时自动重连，避免拿到坏连接。
# Pool params apply to real pools (Postgres); SQLite doesn't use QueuePool.
# pool_pre_ping checks a connection before use so a dropped cross-region /
# pooler connection is transparently replaced instead of erroring.
def _make_engine_kwargs(is_sqlite: bool) -> dict:
    kwargs: dict = {"connect_args": connect_args}
    if not is_sqlite:
        kwargs.update(
            pool_size=settings.DB_POOL_SIZE,
            max_overflow=settings.DB_MAX_OVERFLOW,
            pool_recycle=settings.DB_POOL_RECYCLE,
            # DB_PING_IDLE_SECONDS > 0 时由下面的 _ping_if_idle 按空闲时长探活，内置的每次探活关掉。
            # With DB_PING_IDLE_SECONDS > 0, _ping_if_idle below pings by idle time instead.
            pool_pre_ping=settings.DB_PING_IDLE_SECONDS <= 0,
            # 取连接超时：过载时快速失败（main.py 转 503），而不是 30 秒后与前端超时一起崩。
            # Fail fast under overload (main.py maps it to 503) instead of expiring with the
            # client's 30s timeout.
            pool_timeout=settings.DB_POOL_TIMEOUT,
            # LIFO：优先复用最近用过的连接，空闲的那几条沉到池底、被 pool_recycle 回收，
            # 高峰过后 Supabase 30 连接的上限占用回落得更快。
            # LIFO reuse keeps the hot connections hot and lets the idle ones age out via
            # pool_recycle, so the Supabase 30-connection ceiling relaxes faster after a peak.
            pool_use_lifo=True,
        )
    return kwargs


_engine_kwargs: dict = _make_engine_kwargs(_is_sqlite)

engine = create_engine(settings.DATABASE_URL, **_engine_kwargs)
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

# 按空闲时长探活（见 config.DB_PING_IDLE_SECONDS）。连接记录的 info 跟着 DBAPI 连接走：
# 新建时记一次、每次还回来记一次；取出时空闲不到阈值就直接用，超过才 SELECT 1。探活失败
# 抛 DisconnectionError，连接池会丢掉这条、换一条新的再试（SQLAlchemy 的标准做法）。
# Ping by idle time (see config.DB_PING_IDLE_SECONDS). The record's info travels with the
# DBAPI connection: stamped on connect and on every checkin; a checkout within the
# threshold is used as is, an older one gets SELECT 1 first. A failed ping raises
# InvalidatePoolError, so the pool drops its connections and retries with a fresh one.
# 代价：数据库端在 10 秒内掐断的「刚用过」的连接不会被探到，那一次查询会报断连
# （SQLAlchemy 随即作废整个池）——下单写回对这种错误会重试（gateway_execute）。
# The trade-off: a connection used within the threshold and killed server-side is not
# caught, and that one query fails as a disconnect (SQLAlchemy then drops the pool); the
# order write-back retries that case (gateway_execute).
_LAST_USED = "prismx_last_used"


def _stamp(dbapi_connection, connection_record) -> None:
    connection_record.info[_LAST_USED] = time.monotonic()


def _ping_if_idle(dbapi_connection, connection_record, connection_proxy) -> None:
    last = connection_record.info.get(_LAST_USED)
    if last is not None and time.monotonic() - last < settings.DB_PING_IDLE_SECONDS:
        return
    cursor = dbapi_connection.cursor()
    try:
        cursor.execute("SELECT 1")
    except Exception as e:  # noqa: BLE001 —— 任何失败都当断连 / any failure means "disconnected"
        # InvalidatePoolError 而不只是 DisconnectionError：一条死了多半是整批都死了（Pooler 重启、
        # 网络抖动），与内置 pre_ping 一样把整个池作废，其余连接下次取用时重连，而不是一条条撞上。
        # InvalidatePoolError, not plain DisconnectionError: one dead connection usually means
        # the whole batch is (pooler restart, network blip). Like the built-in pre_ping, drop
        # the whole pool so the rest reconnect instead of each failing in turn.
        raise sa_exc.InvalidatePoolError(f"idle connection failed its ping: {e}") from e
    finally:
        try:
            cursor.close()
        except Exception:  # noqa: BLE001
            pass


if not _is_sqlite and settings.DB_PING_IDLE_SECONDS > 0:
    event.listen(engine, "connect", _stamp)
    event.listen(engine, "checkin", _stamp)
    event.listen(engine, "checkout", _ping_if_idle)
Base = declarative_base()


def get_db():
    """FastAPI 依赖：提供数据库会话 / FastAPI dependency: yield a DB session."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def release_connection(db) -> None:
    """外部等待（发信、支付商、网关、推送）之前把连接还给连接池；会话之后照常可用，再查会重新取。

    get_db 的会话要到响应**和后台任务**都结束才关，期间只要还开着事务就一直占一条连接
    （每个 worker 只有 12 条）。只在「没有未提交改动」时调用：该提交的先提交，这里只结束只读
    事务。已加载的对象保留原值（临时关 expire_on_commit），不会变成游离对象，也不会逐个重查。
    绝不抛异常：还不掉只是多占一会儿。同步阻塞，异步端点里放线程池调。

    Hand the pooled connection back before an outside wait (mail, payment provider, gateway,
    push). get_db closes only after the response and its background tasks, so an open
    transaction pins one of 12 connections per worker until then. Call it only with nothing
    left to commit; it just ends a read-only transaction. Loaded objects keep their values
    (expire_on_commit is off for this one commit), stay attached and are not re-read. Never
    raises. Blocking: use the thread pool from async code."""
    try:
        if db.new or db.dirty or db.deleted or not db.in_transaction():
            return
        keep = db.expire_on_commit
        db.expire_on_commit = False
        try:
            db.commit()
        finally:
            db.expire_on_commit = keep
    except Exception:  # noqa: BLE001
        logger.warning("提前归还数据库连接失败 / early connection release failed", exc_info=True)
        try:
            db.rollback()
        except Exception:  # noqa: BLE001
            logger.debug("release rollback failed", exc_info=True)


def init_db() -> None:
    """创建所有数据表 / Create all tables.

    在 lifespan 里同步阻塞执行,跑完之前 uvicorn 不 bind 端口,所以这里的每一步都
    要够快(生产实测合计 0.7 秒)。新增迁移逻辑时留意别把启动时间拖长。
    Runs synchronously inside the lifespan and uvicorn won't bind the port until it
    returns, so every step here has to stay fast (measured at 0.7s in production).
    Watch out for lengthening startup when adding migration logic.

    生产是 uvicorn --workers 2，两个 worker 都会走到这里：整段放在 _migration_lock 里串行跑
    （Postgres 咨询锁），后到的那个等先到的跑完，再进去时 _migrate_columns 读到的已是新版本号，
    直接走快速通道。见 _migration_lock。
    Production runs uvicorn --workers 2 and both workers get here; the whole thing
    is serialised by _migration_lock (a Postgres advisory lock), so the second one
    waits for the first and then takes _migrate_columns' fast path on the freshly
    written revision. See _migration_lock.
    """
    # 导入模型以注册到 Base / import models so they register on Base
    from app import models  # noqa: F401

    with _migration_lock():
        Base.metadata.create_all(bind=engine)
        _migrate_columns()
        _hash_legacy_api_tokens()


# 迁移互斥锁（Postgres 事务级咨询锁）的键：任意一个固定的 bigint，只要不和别处的咨询锁撞
# （全库目前只有这一处用）。0x50524D58494E4954 = "PRMXINIT"。
# Key of the migration advisory lock: any fixed bigint not used by another advisory
# lock (this is the only one in the codebase). 0x50524D58494E4954 = "PRMXINIT".
_MIGRATION_LOCK_KEY = 0x50524D58494E4954
# 后到的 worker 最多等多久。正常迁移一秒以内；等满了说明出了怪事（比如锁被一条卡死的会话
# 占着），这时宁可不加锁照旧往下跑（退回加锁以前的行为：所有语句幂等，最坏是这个 worker
# 撞上并发 DDL 报错退出、被 uvicorn 拉起重来），也不能让启动无限期卡住。
# How long the second worker waits. A normal migration takes under a second; a full
# wait means something odd (say, a stuck session holding the lock), and then it
# carries on unlocked — the pre-lock behaviour: every statement is idempotent and the
# worst case is this worker failing on a concurrent DDL and being respawned by
# uvicorn — rather than hanging startup indefinitely.
_MIGRATION_LOCK_TIMEOUT = "60s"


@contextmanager
def _migration_lock():
    """让多个 worker 的建表 + 迁移串行跑（只在 Postgres 上；SQLite 只有测试 / 本地单进程用）。

    为什么要锁：两个 worker 同时启动，都读到旧的 schema_rev、都去跑慢通道，DDL 会互撞——
    create_all 两边都看到新表不存在、都去建，输家撞 pg_type 唯一索引；ADD COLUMN 是按先前
    inspect 的快照决定的，输家等到锁之后报「列已存在」；CREATE INDEX IF NOT EXISTS 在并发下
    同样不保险。输家的 lifespan 抛异常、worker 退出，uvicorn 会把它拉起来，业务数据不受影响，
    但每次改 schema 的部署都会在日志里留一段吓人的 traceback。

    做法：单独开一条连接，在它的事务里 `SELECT pg_advisory_xact_lock(<键>)`，整段跑完再
    rollback 这条连接——事务一结束锁就放了。用**事务级**而不是会话级的锁：进程中途被杀时，
    连接断开、事务被数据库回滚，锁一定跟着放掉；会话级锁则要靠连接池在归还连接时清理，
    万一池子没清，下一次启动就会一直等。这条连接上只有这一个事务、什么表都不碰，与迁移里
    的 DDL 互不相干。等锁上限见 _MIGRATION_LOCK_TIMEOUT；拿锁这一步出任何错都只告警、
    不加锁照旧往下跑。日常重启也会过一遍这把锁：后到的 worker 多等先到的那 1 秒以内
    （create_all + 快速通道），先到的照常就绪，端口不会因此多一秒没人接。

    Serialise create_all + the migration across workers (Postgres only; SQLite is
    single-process tests / local runs).

    Why: two workers starting together both read the old schema_rev and both take
    the slow path, and their DDL collides — both see a new table missing and the
    loser of CREATE TABLE trips pg_type's unique index; ADD COLUMN is decided from an
    earlier inspect snapshot, so the loser gets "column already exists" once it has
    the lock; CREATE INDEX IF NOT EXISTS is not concurrency-safe either. The loser's
    lifespan raises and the worker exits; uvicorn respawns it and no data is
    harmed, but every schema-changing deploy leaves a scary traceback.

    How: a dedicated connection runs `SELECT pg_advisory_xact_lock(<key>)` in its
    transaction and is rolled back once everything has run, which releases the
    lock. A transaction-level lock rather than a session-level one: if the process
    is killed midway, the connection drops, the database rolls the transaction back
    and the lock is guaranteed to go with it, whereas a session lock relies on the
    pooler cleaning up a returned connection — miss that once and the next boot
    waits forever. That connection holds just this transaction and touches no
    table, so it never interferes with the DDL. The wait is capped by
    _MIGRATION_LOCK_TIMEOUT; any failure taking the lock only warns and carries on
    unlocked. Ordinary restarts pass through it too: the second worker waits under
    a second for the first's create_all + fast path, while the first comes up as
    before, so the port is never left unserved any longer.
    """
    if engine.dialect.name != "postgresql":
        yield
        return
    conn = None
    try:
        conn = engine.connect()
        # SET LOCAL 只作用于这条连接的这个事务，不会漏给连接池里的其它连接。
        # SET LOCAL only affects this connection's transaction, never the pool.
        conn.execute(text(f"SET LOCAL lock_timeout = '{_MIGRATION_LOCK_TIMEOUT}'"))
        # 角色 / 库级若配了 statement_timeout 或 idle_in_transaction_session_timeout，前者会
        # 抢在 lock_timeout 之前掐掉等锁，后者会在迁移中途把这条「空闲事务」连接杀掉、锁悄悄
        # 丢失。只在这个事务里关掉二者，让 lock_timeout 说了算。
        # A role- or database-level statement_timeout would cut the wait short of
        # lock_timeout, and an idle_in_transaction_session_timeout would kill this
        # idle-in-transaction connection mid-migration and silently drop the lock.
        # Turn both off for this transaction only so lock_timeout stays in charge.
        conn.execute(text("SET LOCAL statement_timeout = 0"))
        conn.execute(text("SET LOCAL idle_in_transaction_session_timeout = 0"))
        conn.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": _MIGRATION_LOCK_KEY})
    except Exception:
        logger.warning(
            "迁移锁没拿到，不加锁继续（另一个 worker 若同时在迁移，本 worker 可能报错退出后被"
            "拉起重来）/ migration lock not acquired, carrying on unlocked",
            exc_info=True,
        )
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass
        conn = None
    try:
        yield
    finally:
        if conn is not None:
            # rollback 结束事务 = 放锁；close 把连接还回池里。
            # Ending the transaction releases the lock; close returns the connection.
            try:
                conn.rollback()
            except Exception:  # noqa: BLE001
                logger.warning("迁移锁释放失败（连接关闭时数据库会回滚并放锁）", exc_info=True)
            finally:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass


def _hash_legacy_api_tokens() -> None:
    """把历史明文 API Token 原地哈希（一次性迁移）。

    新方案数据库只存 SHA-256；旧行以 "prismx_" 开头即为明文，哈希后覆盖。
    用户侧无感：Bridge 里填的明文 token 请求时会先哈希再比对，仍然有效。

    Hash legacy plaintext API tokens in place (one-off migration). The new
    scheme stores only the SHA-256; legacy rows start with "prismx_" and get
    hashed over. Transparent to users: the plaintext token in their bridge
    still authenticates (incoming tokens are hashed before comparison).
    """
    from app.core.security import hash_api_token
    from app.models import User

    db = SessionLocal()
    try:
        legacy = db.query(User).filter(User.api_token.like("prismx\\_%", escape="\\")).all()
        for u in legacy:
            u.api_token = hash_api_token(u.api_token)
        if legacy:
            db.commit()
    finally:
        db.close()


# 迁移版本号。**每次给 _migrate_columns 增加新的迁移步骤时 +1。**
#
# 不加的后果不是报错，而是新迁移在已跑过的库上被静默跳过——建表能力由
# create_all 兜底，但补列、回填、建索引这些全都不会执行，问题会在很久以后
# 以"某列全是 NULL"的形式暴露出来。改这个函数就顺手改这里。
#
# Bump this whenever a new step is added to _migrate_columns. Forgetting doesn't
# raise — the new step is silently skipped on databases that already ran an older
# revision, and the damage surfaces much later as an unexpectedly NULL column.
# rev 2: users.phone / users.phone_required（注册强制记录手机号）
# rev 3: users.invite_code（邀请链接注册归因）+ idx_users_invite_code
# rev 4: notification_prefs.push_window_start/end/tz（推送时段限制）
# rev 5: invite_links.grants_trial（邀请链接注册自动开通试用）
# rev 6: closed_trades.verified（服务端归属核验）+ 去重键改为 (user_id, mt5_login, deal_ticket)
# rev 7: mt5_accounts.mt5_group / trade_mode（账户实盘判定）
# rev 8: 修 closed_trades 重建：SQLite 索引撞名导致重建中途失败、数据滞留在
#        closed_trades_legacy 里。必须 +1——中招的库在第二次启动时会因为"新表已经
#        是新键"而跳过整段并写下 rev 7，此后一路走快速通道，数据永远搬不回来。
# rev 9: mt5_accounts.pass_change_at / revoked_at / revoked_reason
#        （gateway 绑定的撤销机制：券商侧改密码后作废旧绑定）
# rev 10 — users 昵称/隐私/佩戴 4 列、orders.trade_mode 快照 + 存量回填、user_active_days 等新表、游戏化索引
# rev 11 — users.equipped_badges（可佩戴 3 枚，有序，首枚 = equipped_badge 那枚默认；从旧列回填）
# rev 12 — competitions.min_baseline_usd / min_trades（每场比赛可覆盖入榜门槛；track 列已存在，本次起真正启用 real/demo）
# rev 13 — mt5_accounts.server_utc_offset（gateway 服务器时区偏移持久化，重启不再丢；不回填，NULL=从未观测）
# rev 14 — （已作废）discipline_snapshots.positions；纪律体系于 rev 16 整个撤销，表已删
# rev 15 — period_baselines.flows（出入金流水，逐仓按当时本金计分；不回填，旧行 adjust 全程生效）
#          + mt5_accounts.trade_mode_source（实盘标记来源；回填：有组名=group、其余已判定=self，循环再用规则重判）
# rev 16 — 勋章改制：user_badges.tier（铜/银/金），旧 17 枚 id 并成 6 枚 + 档位；纪律类勋章删除；
#          drop discipline_snapshots；platform_settings 里的纪律参数删除；users 佩戴列表改写
# rev 17: closed_trades 补 MT5 历史「仓位」视图的其余列（open_time / open_price /
#         gross_profit / commission / swap / sl / tp / reason / comment），全部可空，
#         旧行由桥接 / 网关一次性回扫补齐。
# rev 18 — users.public_id（公开主页的不透明标识；回填：存量用户逐个生成）
#          + users.stats_public（交易画像公开开关，默认 false）
# rev 19 — users.nickname_key（昵称重名判定的归一形式）+ uq_users_nickname_key 唯一索引。
#          回填：给已有昵称的行算 key；同名组只保留 id 最小的那个，其余两列一起清空
#          （被清的人下次登录会撞上「必须设昵称」的守卫，当场重设，不会静默顶着空名字）
# rev 20 — 新表 invite_link_agents（邀请链接指派给「代理」用户；派生身份，不动 users.role）。
#          全靠 create_all 建表建索引，无 ADD COLUMN、无回填；+1 只为让老库启动时走一次
#          完整迁移而不是快速通道。
# rev 21 — 新表 password_reset_tokens（找回密码的一次性令牌，只存哈希）。同 rev 20：
#          全靠 create_all 建表建索引，无 ADD COLUMN、无回填；+1 只为让老库启动时走一次
#          完整迁移而不是快速通道。
# rev 22 — 站内通知 + 公告弹窗：新表 user_notifications、announcement_popup_snoozes
#          （create_all 建），外加 announcements.popup 一列（ADD COLUMN + 回填 FALSE，
#          理由同 invite_links.grants_trial：留 NULL 行为不错，但管理页开关会渲染成未定态）。
# rev 23 — announcement_reads.source（open = 真打开过详情；read_all = 只按了「全部已读」）。
#          回填 'open'：这一列加之前，写这张表的只有 get_announcement 一处，存量行
#          全都是真打开过的。回填成 read_all 会让所有人的历史已读公告重新具备弹窗资格。
# rev 24 — mt5_accounts.margin（已用保证金，用来算保证金比例）。不回填：猜不出历史
#          占用，NULL 走「还没刷新过」分支显示「—」；gateway 账号下一轮资金刷新
#          （15 秒）就有值，bridge 账号要等 1.4.1 及以上的桥接上报。
# rev 25 — 六个 MT5 票号列 int4 → int8（orders.ticket / mt5_ticket / mt5_position、
#          closed_trades.position_ticket / deal_ticket、auto_managed_positions.
#          position_ticket）。MT5 票号是 ulong，int4 上限 21.47 亿，越界时 commit 抛
#          DataError——那是**成交之后**才失败，真仓已开而订单被记成「超时未执行」，
#          用户重下就双倍仓位。只在 Postgres 上执行（SQLite 的 INTEGER 已是 64 位），
#          按 information_schema 判断当前类型做到幂等。
#          ⚠ int4→int8 会重写整表并持 ACCESS EXCLUSIVE 锁，而迁移跑在 uvicorn bind
#          端口之前：停机时间随 orders / closed_trades 行数增长，上线前务必先量。
# rev 26 — users.disabled_at + users.disabled_reason（管理员停用账号）。两列都可空、
#          **不回填**：NULL 就是「没被停用」，正是存量用户该有的状态。纯 ADD COLUMN，
#          不重写表，所以这次迁移不产生可感知的停机。
#          停用是闸门不是等级：plan=FREE 仍然能登录能下单，所以不能拿 plan 当封禁用
#          （否则每一处 `if plan == "FREE"` 都会跟着变味）。判定点在
#          services/deps.get_current_user，停用后所有需要登录的接口一律 403。
# rev 27 — orders.price + orders.pending_type（图表页挂单：触发价与 MT5 挂单类型）。
#          两列都可空、**不回填**：NULL 就是「这条指令不是挂单」，正是存量每一行
#          该有的状态。纯 ADD COLUMN，不重写表，不产生可感知的停机。
#          price 与 filled_price 是两件事：后者是"成交在哪"（回执），前者是"要在
#          哪触发"（指令），挂单触发之后两者同时有值且通常不等。
# rev 28 — orders.source（下单来源：STRATEGY = 个人策略信号；NULL = 按 signal_id 判跟单 /
#          图表）。可空、不回填，纯 ADD COLUMN，不产生可感知的停机。
# rev 29 — 索引整理（无列变更）：
#          + idx_signals_created_at (signals.created_at)：信号列表按 created_at 倒序取
#            前 50、每日计数按 created_at 取近 7 天、回放按 created_at 取窗口。
#          + idx_signals_source_created (signals.source, created_at)：胜率与策略分析
#            都先按 source IN (tradingview, mt5) 过滤再按时间取窗口。
#          - idx_candle_symbol_interval_t：与唯一约束 uq_candle_symbol_interval_t 同列
#            同序，是一份纯冗余的索引——candles 是全库最大的表，每写一根 K 线都要多
#            维护一棵同样的 B 树。代码里没有任何地方按名字引用它（查询走同列的唯一
#            索引，效果完全相同）。
#          两条新索引建在普通 CREATE INDEX IF NOT EXISTS 里（与其余索引同一个事务块）：
#          signals 是小表（每天几百行），建索引亚秒级；CONCURRENTLY 不能在事务里跑，
#          失败还会留下一条 INVALID 索引让 IF NOT EXISTS 从此跳过，为小表不值得。
#          删冗余索引单独走：Postgres 上用自动提交连接执行 DROP INDEX CONCURRENTLY，
#          不拿 ACCESS EXCLUSIVE、不挡 K 线写入；失败只记警告不中断启动（冗余索引多留
#          一阵无害），见 _drop_redundant_candle_index。
# rev 30 — 管理后台群发邮件：新表 email_campaigns、email_deliveries、email_opt_outs。
#          同 rev 20 / 21：全靠 create_all 建表建索引，无 ADD COLUMN、无回填；+1 只为让
#          老库启动时走一次完整迁移而不是快速通道。
# rev 31 — ticket_replies.images（工单消息附图：私有桶对象键的 JSON 数组）。可空、**不回填**：
#          NULL 就是「这条没有图」。纯 ADD COLUMN，不重写表，不产生可感知的停机。
# rev 32 — 注册邮箱验证：users.email_verified_at + 新表 email_verification_tokens（create_all
#          建）。**刚加列时回填一次**：存量用户全部视为已验证（时间取 created_at），新规则
#          只管上线之后用邮箱密码注册的账号——与 google_linked_at / phone_required 同一种取舍。
# rev 33 — competitions.max_baseline_usd（每场比赛的本金上限，与 min_baseline_usd 配对；可空、
#          不回填，NULL = 不设上限；两者相等 = 只收这一个金额）。纯 ADD COLUMN。
# rev 34 — competition_participants.end_positions（比赛结束时的持仓快照 JSON，结束那一刻
#          还开着的平台单按它计入成绩）。可空、不回填：NULL = 还没拍到。纯 ADD COLUMN。
# rev 35 — 比赛推广链接 + 公开比赛页（设计 2026-10-08 §2）：invite_links.competition_id /
#          channel、competitions.open_account_url、competition_participants.public_name
#          可空不回填；competitions.public_view 与 competition_participants.name_hidden
#          **刚加列时回填 FALSE**（读取处仍一律 bool()）。新表 promo_funnel_daily 由
#          create_all 建；idx_invite_links_competition 放在统一索引块。全部纯 ADD COLUMN。
# rev 36 — invite_links.open_account_url（代理专属开户链接，见 services/open_account.py）。
#          可空、不回填：NULL = 用比赛默认开户链接。纯 ADD COLUMN。
# rev 37 — invite_links.deleted_at（邀请链接软删，见 InviteLink 模型注释）。可空、不回填：
#          NULL = 未删除。纯 ADD COLUMN。
# rev 38 — 管理后台「操作日志」（设计 2026-10-09）：新表 activity_events（create_all 建表建
#          索引）；orders.prev_sl / prev_tp / pos_volume 与 admin_audit_logs.op_id 四列可空、
#          不回填、纯 ADD COLUMN；统一索引块加 orders / closed_trades / admin_audit_logs 的
#          (created_at, id) 三条（都在不可变列上，不碍 orders 的 HOT 更新）。补录三类历史事件
#          （一键平仓批次、已解绑账号的最后一次解绑、当前的授权失效），确定性 dedupe_key +
#          ON CONFLICT DO NOTHING，重跑不重复；补录失败只告警、不挡启动（见
#          _backfill_activity_events）。同一版起 init_db 整段放进 Postgres 咨询锁
#          （_migration_lock），两个 worker 不再同时跑 DDL 互撞（这类竞争以前每次改 schema 都有）。
# rev 39 — 游客预览（2026-10-09）：新表 guest_preview_funnel_daily（首页两种模式的按天漏斗
#          计数）。同 rev 20 / 21：全靠 create_all 建表建索引，无 ADD COLUMN、无回填；+1 只为
#          让老库启动时走一次完整迁移而不是快速通道。
# rev 40 — 规范邮箱（防别名白嫖试用，services/email_domains.canonical_email）：users.email_canonical
#          可空、**加列后回填**（规范化规则 SQL 写不出来，在 Python 里逐行算，只挑 NULL 的行，
#          重跑幂等）；索引 ix_users_email_canonical 放在统一索引块，**不唯一**——线上可能已有
#          别名重复的账号，唯一约束会让迁移失败。纯 ADD COLUMN + 一次小表 UPDATE。
# rev 41 — 客服台（设计 2026-10-17）：新表 follow_ups / follow_up_notes / conversions /
#          support_requests / support_reply_templates / support_actions（create_all 建表建索引，
#          含 follow_ups 的部分唯一索引）；users.support_tier / support_reveal_limit /
#          do_not_contact_at、tickets.assignee_id、ticket_replies.internal / author_role 守卫式
#          ADD COLUMN。回填：ticket_replies.internal 置 false、author_role 按作者当前角色推断
#          （历史上只有 user / admin 两种）；conversions 对存量用户回填 register / verified /
#          paid / mt5_real（credited_to 为空，ON CONFLICT 幂等，失败只告警不挡启动）。统一索引块加
#          tickets(assignee_id, status)。
# rev 42 — 跟进：「联系不上」改为仍算进行中，部分唯一索引 uq_follow_ups_active_user 按新状态集重建；
#          此前被「联系不上」关掉的跟进恢复为进行中（同一用户已有进行中的则跳过）；进行中跟进的
#          默认期限清空（不再自动到期）。小表，幂等。
# rev 43 — 跟进：客服可选的状态全部只是标签（converted / no_interest 也算进行中），部分唯一索引
#          按新状态集重建；此前被这两个状态关掉的跟进恢复（同一用户已有进行中、或用户要求勿扰的改成
#          revoked）。小表，幂等。
# rev 44 — 自动邮件（2026-10-21）：新表 email_automations / email_automation_sends（create_all
#          建表建索引）。同 rev 39：无 ADD COLUMN、无回填；+1 只为让老库走一次完整迁移。
# rev 45 — 幸运轮盘（2026-10-22）：新表 lucky_wheel_rounds / lucky_wheel_prizes / lucky_ticket_batches /
#          lucky_tickets / lucky_draws（create_all 建表建索引）。同 rev 44：无 ADD COLUMN、无回填。
# rev 46 — 幸运轮盘 v2（2026-10-22）：多期并行、每期自带奖品与「在用户端显示」开关、两种奖品模式。
#          rounds +name/mode/visible，prizes +round_id、删 per_user_limit/on_sold_out，draws +sold_out_miss。
#          线上只有当天的测试数据（用户已同意清空）：库里版本 < 46 时把 5 张 lucky 表整张 DROP，再按新
#          模型重建（空表），并删掉已废弃的全站开关 platform_settings.lucky_wheel_visible。只跑这一次，
#          见 _reset_lucky_wheel_rev46。
# rev 47 — 代理层级（2026-10-24）：新表 agent_nodes（create_all 建）；invite_link_agents(link_id)
#          唯一索引（一条链接只属于一个代理，先查重，有重复就跳过并告警，不挡启动）；存量代理
#          每人回填一个一级节点（parent 为空、depth 1）。见 _migrate_agent_tree_rev47。
# rev 48 — 用户 IP 与地区（2026-10-25）：新表 user_ips（create_all 建表建索引）；users 加
#          geo_country / geo_country_code / geo_province / geo_city / geo_at（可空、不回填——
#          上线前没存过 IP，无从回填）。
# rev 49 — 付款入账到期（2026-10-26，安全审计 run-1 后续）：payments 加 credited_until（入账那一刻
#          用户新的 plan_expires_at）。可空、不回填——老行留 NULL，读的一侧（services/paid_entitlement）
#          对 NULL 退回原来的叠加链 + plan:payment 审计行推算。纯 ADD COLUMN，不重写表，不产生可感知的停机。
#          rev 49 — payment credit expiry: payments.credited_until (the user's new plan_expires_at
#          at crediting). Nullable, not backfilled; NULL falls back to the chain + audit-row logic.
# rev 50 — 代理与推广链接拆分（2026-10-27，设计 docs/superpowers/specs/2026-10-27-agent-invite-redesign.md）：
#          invite_links 加 owner_user_id / owner_assigned_by / owner_assigned_at（取代 invite_link_agents，
#          旧表停止读写、留一版）；users 加 agent_user_id（客户归属代理，与 invite_code 来源分开）。
#          回填见 _migrate_agent_attribution_rev50：链接主人从旧表搬、软删链接丢的主人从审计找回、
#          普通客户的归属 = 来源链接的主人；有链接没节点的补一级节点；depth 按实际重算。幂等。
#          rev 50 — agent / promo-link split: link owner columns replace
#          invite_link_agents; users.agent_user_id holds the owning agent apart
#          from invite_code. Backfill in _migrate_agent_attribution_rev50; idempotent.
# rev 51 — 代理改会员权限（2026-10-28）：agent_nodes 加 can_set_plan，存量回填 FALSE（产品决定：
#          上线后一律关闭，由管理员逐个打开；一级代理原来自带的改会员能力随之收回）。纯 ADD COLUMN + UPDATE。
#          rev 51 — agents' plan right: agent_nodes.can_set_plan, existing rows FALSE
#          (admins switch it on one by one; top-level agents lose the implicit right).
# rev 52 — 财经日历（2026-11-20，第一期只给管理员）：新表 econ_releases、econ_previews（create_all
#          建表建索引）。同 rev 44 / 45：无 ADD COLUMN、无回填；+1 只为让老库走一次完整迁移。
#          rev 52 — economic calendar: new tables econ_releases and econ_previews via create_all;
#          no ADD COLUMN, no backfill.
# rev 53 — 交易人格与月度报告（2026-11-22）：新表 persona_states、persona_reports（create_all 建表），
#          agent_nodes 加 can_view_reports（推荐官看直属客户报告的权限，存量回填 FALSE，管理员逐个打开）。
#          rev 53 — trading persona and monthly reports: new tables persona_states and persona_reports
#          via create_all; agent_nodes.can_view_reports (ambassadors viewing direct customers' reports),
#          existing rows FALSE.
# rev 54 — 财经日历红色数据提醒（2026-11-23）：econ_releases 加 alert_sent_at（推过提醒的时刻，防重推）；
#          新推送事件 econ_alert 默认开：已经存过事件白名单的用户（非 NULL）一次性补进 econ_alert，
#          只在库里版本 < 54 时跑。NULL 的本来就等于全开。
#          rev 54 — red-release alerts: econ_releases.alert_sent_at; the new econ_alert push event is on by
#          default, so stored (non-NULL) event whitelists get it appended once, only when the stored rev < 54.
# rev 55 — 图表画线单独成表（2026-11-25）：新表 chart_drawings（create_all 建表建索引，每个用户每个品种
#          一行，唯一约束 (user_id, symbol)）。同 rev 52：无 ADD COLUMN、无回填（user_prefs 里 chartDraw
#          命名空间的旧画线后端不搬，交给前端接入时处理）；+1 只为让老库走一次完整迁移。
#          rev 55 — chart drawings get their own table: chart_drawings via create_all (one row per user
#          and symbol, unique (user_id, symbol)). No ADD COLUMN, no backfill (old drawings in the
#          user_prefs chartDraw namespace are not moved by the backend; left to the frontend wiring).
# rev 56 — 图表警报（2026-11-25）：新表 chart_alerts、chart_alert_logs（create_all 建表建索引）。新推送事件
#          chart_alert 进 ALWAYS_ON_EVENTS（警报是用户逐条自己建的、每条带推送开关），不用补白名单。
#          同 rev 55：无 ADD COLUMN、无回填；+1 只为让老库走一次完整迁移。
#          rev 56 — chart alerts: new tables chart_alerts and chart_alert_logs via create_all. The new push
#          event chart_alert is always on (each alert is user-created with its own push switch), so no
#          whitelist backfill. No ADD COLUMN, no backfill.
# rev 57 — 图表布局（2026-11-27，图表阶段 6）：新表 chart_layouts（create_all 建表建索引，每个用户最多 30 份，
#          data 是前端自定的布局 JSON）。同 rev 56：无 ADD COLUMN、无回填；+1 只为让老库走一次完整迁移。
#          rev 57 — chart layouts (chart phase 6): new table chart_layouts via create_all (at most 30 per
#          user, data is frontend-owned layout JSON). No ADD COLUMN, no backfill.
# rev 58 — 交易报告新功能（2026-11-28）：新表 persona_annual_reports（年度报告存档）、persona_prefs（用户自设的
#          本月目标 / 目标人格 / 每日亏损提醒），都由 create_all 建表建索引。同 rev 57：无 ADD COLUMN、无回填。
#          新推送事件 persona_annual、loss_alert 进 ALWAYS_ON_EVENTS，不用补白名单。
#          rev 58 — trading-report additions: new tables persona_annual_reports and persona_prefs via
#          create_all. No ADD COLUMN, no backfill; the new push events are always on.
# rev 59 — 技术评级 AI 解读（2026-11-30）：新表 chart_tech_notes（create_all 建表，一行一种评级状态的五语解读）。
#          同 rev 58：无 ADD COLUMN、无回填；+1 只为让老库走一次完整迁移。
#          rev 59 — technical-rating AI notes: new table chart_tech_notes via create_all (one row per rating
#          state, five languages). No ADD COLUMN, no backfill.
# rev 60 — 周小结 AI 点评（2026-12-10）：新表 persona_week_comments（create_all 建表，每人每周一行）。
#          同 rev 59：无 ADD COLUMN、无回填；+1 只为让老库走一次完整迁移。
#          rev 60 — weekly digest AI comments: new table persona_week_comments via create_all
#          (one row per user and week). No ADD COLUMN, no backfill.
# rev 61 — 手动策略（2026-12-21）：新表 manual_strategies、manual_strategy_tags（create_all 建表）。
#          同 rev 60：无 ADD COLUMN、无回填；+1 只为让老库走一次完整迁移。
#          rev 61 — manual strategies: new tables manual_strategies, manual_strategy_tags via create_all.
#          No ADD COLUMN, no backfill.
# rev 62 — ① K 线收盘的评估挪到回复 EA 之后：新表 candle_evals（create_all 建表），待评估标记与 K 线同一个
#          事务写入，见 services/strategy/eval_queue。旧代码不碰这张表，回滚后剩下的行无害。
#          ② 索引 idx_ticket_replies_ticket_created (ticket_id, created_at DESC)：以前只有 ticket_id 单列。
#          小表，普通 CREATE INDEX，理由同 rev 29。无 ADD COLUMN、无回填。
#          rev 62 — ① bar-close evaluation moves after the EA's reply: new table candle_evals via create_all,
#          the pending marker being written in the bars' transaction (services/strategy/eval_queue). Old code
#          never touches it, so rows left by a rollback are harmless. ② index
#          idx_ticket_replies_ticket_created (ticket_id, created_at DESC); only ticket_id was indexed. Small
#          table, plain CREATE INDEX as in rev 29. No ADD COLUMN, no backfill.
#
# rev 63 — 幸运轮盘英文名（2026-12-24）：lucky_wheel_rounds 加 name_en；lucky_wheel_prizes 加 name_en、
#          description_en、claim_hint_en。都可空、不回填——NULL 就是「没填英文，非中文界面也显示中文那一份」。
#          纯 ADD COLUMN，不重写表。
#          rev 63 — lucky-wheel English names: rounds.name_en; prizes.name_en, description_en, claim_hint_en.
#          Nullable, no backfill (NULL = no English copy, the Chinese one is shown). A plain ADD COLUMN.
#
# rev 64 — 安全审计（2026-12-25）：① period_baselines 加 open_losses（到期没平的亏损单，见
#          gamification/boards/open_losses.py），可空、不回填；② Postgres 上给 public 里所有本角色拥有、
#          还没开行级权限的表打开 RLS（不建策略）——见 _enable_rls。纯改目录，不重写表。
#          rev 64 — security audit: period_baselines.open_losses (nullable, no backfill), and row-level
#          security switched on (no policies) for every public table this role owns — see _enable_rls.
#
# rev 65 — 解绑期间的成交补扫（2026-12-29）：mt5_accounts 加 catchup_from，可空、不回填（NULL = 没有
#          要补的）。纯 ADD COLUMN，不重写表。
#          rev 65 — catching up on deals made while unbound: mt5_accounts.catchup_from, nullable, no
#          backfill (NULL = nothing to catch up). A plain ADD COLUMN.
CURRENT_SCHEMA_REV = 65

_SCHEMA_REV_KEY = "schema_rev"


def _read_schema_rev() -> int | None:
    """读已应用的迁移版本号。表不存在或没有该行时返回 None（当成"没跑过"）。
    Read the applied migration revision; None means "never run" (or unreadable)."""
    try:
        with engine.connect() as conn:
            row = conn.execute(
                text("SELECT value FROM platform_settings WHERE key = :k"),
                {"k": _SCHEMA_REV_KEY},
            ).fetchone()
    except Exception:
        # 首次部署时 platform_settings 可能还不存在；当成没跑过，走完整迁移。
        # On a first deploy the table may not exist yet; treat as never-run.
        return None
    if not row or row[0] is None:
        return None
    try:
        return int(json.loads(row[0]))
    except (TypeError, ValueError):
        return None


def _write_schema_rev(rev: int) -> None:
    """记下已应用的版本号。写失败不致命——最多下次启动再全量跑一遍。
    Record the applied revision. A failure just means a full re-run next boot."""
    try:
        with engine.begin() as conn:
            updated = conn.execute(
                text("UPDATE platform_settings SET value = :v WHERE key = :k"),
                {"v": json.dumps(rev), "k": _SCHEMA_REV_KEY},
            ).rowcount
            if not updated:
                # id 是 String 主键、由 ORM 的 default=_uuid 生成；这里走裸 SQL
                # 绕过了 ORM，必须自己给值，否则 NOT NULL 约束会拒绝插入。
                # The id column is a String PK filled by the ORM's default; raw SQL
                # bypasses that, so supply one or the NOT NULL constraint rejects it.
                conn.execute(
                    text(
                        "INSERT INTO platform_settings (id, key, value) "
                        "VALUES (:id, :k, :v)"
                    ),
                    {
                        "id": str(uuid.uuid4()),
                        "k": _SCHEMA_REV_KEY,
                        "v": json.dumps(rev),
                    },
                )
    except Exception:
        logger.warning("写入 schema_rev 失败，下次启动会重跑一遍迁移", exc_info=True)


def _rebuild_closed_trades_sqlite() -> None:
    """把 SQLite 上的 closed_trades 重建成新的去重键。**可中断、可重入。**

    为什么要重建：SQLite 把表级 UNIQUE 实现成匿名自动索引，没法单独 DROP。

    ⚠ 这段**不能**写成"整段包在一个事务里，中途失败就整体回滚"。有两个 SQLite
    特性联手让那种写法必然出事，2026-08-27 线上就是这么丢的数据：

    ① **索引名在 SQLite 里是全库唯一的，而 `ALTER TABLE ... RENAME` 不重命名索引**
       ——它们跟着改名后的表走，名字原样占着。紧接着用模型 DDL 建新表时，模型里
       声明的具名索引（ix_closed_trades_user_id、idx_closed_trades_position）就
       撞上了还挂在 legacy 表上的同名索引，直接抛
       `index ix_closed_trades_user_id already exists`。

    ② **pysqlite 只在 DML 之前隐式开事务，DDL 是直接自动提交的**。所以 RENAME 和
       CREATE TABLE 在异常发生时早就落库了，`engine.begin()` 的回滚撤不掉它们。

    两条叠起来的结果：第一次启动崩掉、服务起不来，closed_trades 变成空表、数据
    全留在 closed_trades_legacy；**第二次启动反而"成功"**——新表已经是新键，
    legacy_unique 判定为 False，整段被跳过，然后写下 schema_rev，此后一路走快速
    通道，那批数据再也没被搬回来过。

    所以这里改成：每一步都先看库里的当前状态再决定做不做，从任何一步中断后重入
    都能继续；并且**只有逐行核对过条数才删 legacy**——宁可留着一张多余的表，
    也不能再出现"表删了、数据没搬全"。

    Rebuild closed_trades on SQLite onto the wider dedup key. **Resumable.**

    This must NOT be written as "wrap it all in one transaction and let a failure
    roll back". Two SQLite behaviours combine to break that, and did so in
    production on 2026-08-27:

    1. Index names are database-global and `ALTER TABLE ... RENAME` does not
       rename a table's indexes — they follow the renamed table while keeping
       their names, so creating the new table from the model's DDL collides with
       the still-present originals.
    2. pysqlite only opens a transaction implicitly before DML; DDL autocommits.
       The RENAME and CREATE TABLE are therefore already durable when the error
       is raised, and `engine.begin()`'s rollback cannot undo them.

    The result was a failed first start with an empty closed_trades and every row
    stranded in closed_trades_legacy — followed by a *successful* second start
    that skipped the whole block (the new table already had the new key) and
    recorded the revision, after which the fast path meant the rows were never
    recovered.

    Hence: every step checks the database's current state before acting, so an
    interrupted run resumes cleanly, and **legacy is dropped only after the row
    counts have been reconciled** — better a stray table than a repeat of
    "dropped the table, didn't finish copying".
    """
    from app.models import ClosedTrade  # 局部导入：本模块定义 Base，顶层导入会成环

    with engine.begin() as conn:
        insp = inspect(conn)
        tables = set(insp.get_table_names())

        # 步骤 1：把旧表挪到 legacy。上一次已经挪过就跳过。
        # Step 1: move the old table aside, unless a previous run already did.
        if "closed_trades_legacy" not in tables:
            conn.execute(text("ALTER TABLE closed_trades RENAME TO closed_trades_legacy"))
            tables.discard("closed_trades")
            tables.add("closed_trades_legacy")

        # 步骤 2：把跟着改名走过去的具名索引删掉，腾出名字。这一步就是原来炸掉的
        # 地方。自动索引（sqlite_autoindex_*）不用管——get_indexes 本来就把它们
        # 过滤掉了，而且它们会随 DROP TABLE 一起消失。
        # Step 2: drop the named indexes that travelled with the rename, freeing
        # their names. This is exactly where the original blew up. Auto-indexes
        # need no handling: get_indexes filters them out and they die with the
        # table.
        for idx in insp.get_indexes("closed_trades_legacy"):
            name = idx.get("name")
            if name and not name.startswith("sqlite_autoindex"):
                conn.execute(text(f'DROP INDEX IF EXISTS "{name}"'))

        # 步骤 3：建新表。上一次已经建出来了就只补索引——那次失败正是卡在建索引，
        # 表本身是建成了的。
        # Step 3: create the new table, or if a previous run already created it
        # (the failure was during index creation, after CREATE TABLE), just make
        # sure its indexes are all there.
        if "closed_trades" not in tables:
            ClosedTrade.__table__.create(bind=conn)
        else:
            # 表已经在了，但**必须核实它带的是新去重键**。这整个迁移存在的理由就是
            # 那个键（旧键太窄，会把第二个券商账号的真实成交当重复丢掉），一张没有
            # 键的表会让同一个 bug 悄悄回来。真实的半途失败留下的表是模型 DDL 建的、
            # 键是对的；但人工抢修出来的表未必，所以这里不假设。
            # The table exists, but its dedup key must be verified: that key is the
            # entire point of this migration (the old one was narrow enough to drop
            # a second broker account's genuine fills as duplicates), and a table
            # without it would quietly reintroduce the same bug. A table left by a
            # genuine half-finished run was created from the model DDL and has the
            # right key — one produced by a hand repair might not, so do not assume.
            want = {c.name for c in ClosedTrade.__table__.columns
                    if c.name in ("user_id", "mt5_login", "deal_ticket")}
            has_key = any(
                set(uc.get("column_names") or []) == want
                for uc in insp.get_unique_constraints("closed_trades")
            ) or any(
                idx.get("unique") and set(idx.get("column_names") or []) == want
                for idx in insp.get_indexes("closed_trades")
            )
            n_existing = conn.execute(text("SELECT COUNT(*) FROM closed_trades")).scalar_one()
            if not has_key and n_existing == 0:
                # 空表，重建成模型该有的样子最干净。
                # Empty, so recreating it exactly as the model declares is cleanest.
                conn.execute(text("DROP TABLE closed_trades"))
                ClosedTrade.__table__.create(bind=conn)
            elif not has_key:
                # 非空又没键：不敢猜里面的行该怎么归并，留着 legacy 交给人。
                # Non-empty and keyless: merging is a judgement call, so keep legacy
                # and hand it to a person.
                logger.error(
                    "closed_trades 已有 %d 行但缺少去重键，已中止重建并保留 "
                    "closed_trades_legacy，请人工核对后再处理", n_existing,
                )
                return
            else:
                for index in ClosedTrade.__table__.indexes:
                    index.create(bind=conn, checkfirst=True)

        # 步骤 4：搬数据。列取 legacy 表实际有的那些与模型的交集——重入时
        # closed_trades 已是新表，从它取列会漏掉 legacy 里的历史列。
        # 幂等靠**显式按主键排除已搬过的行**，不用 INSERT OR IGNORE：OR IGNORE 会把
        # 所有约束冲突一并吞掉（NOT NULL、CHECK、外键都算），一旦哪天列对不上，
        # 表现就是「一行没搬进来、也没有任何报错」——正是这次事故的那种失败方式。
        # 写成 NOT IN 之后，重复行照样跳过，而真正的错误会当场抛出来。
        # Step 4: copy. Columns come from what legacy actually has, intersected
        # with the model — on a resume, closed_trades is the new table and reading
        # columns from it would miss legacy's historical ones. Idempotency comes
        # from explicitly excluding already-copied primary keys rather than from
        # INSERT OR IGNORE, which swallows *every* constraint violation (NOT NULL,
        # CHECK and foreign keys included): the day the columns stop lining up that
        # would present as "nothing copied, nothing logged" — this incident's exact
        # failure mode. With NOT IN, duplicates are still skipped while a genuine
        # error raises on the spot.
        legacy_cols = {c["name"] for c in insp.get_columns("closed_trades_legacy")}
        carried = [c.name for c in ClosedTrade.__table__.columns if c.name in legacy_cols]
        cols_sql = ", ".join(f'"{c}"' for c in carried)
        conn.execute(text(
            f"INSERT INTO closed_trades ({cols_sql}) "
            f"SELECT {cols_sql} FROM closed_trades_legacy "
            f"WHERE id NOT IN (SELECT id FROM closed_trades)"
        ))

        # 步骤 5：核对条数，够了才删 legacy。不够就把表留着并告警——那批行还在，
        # 人工可以捞回来；删掉就真没了。
        # Step 5: reconcile the counts, and only then drop legacy. If they do not
        # match, keep the table and warn: the rows are still recoverable by hand,
        # whereas dropping makes the loss permanent.
        n_legacy = conn.execute(text("SELECT COUNT(*) FROM closed_trades_legacy")).scalar_one()
        n_new = conn.execute(text("SELECT COUNT(*) FROM closed_trades")).scalar_one()
        if n_new >= n_legacy:
            conn.execute(text("DROP TABLE closed_trades_legacy"))
            logger.info(
                "closed_trades 已重建：去重键改为 (user_id, mt5_login, deal_ticket)，搬入 %d 行",
                n_new,
            )
        else:
            logger.error(
                "closed_trades 重建未搬全（legacy %d 行 / 新表 %d 行），"
                "已保留 closed_trades_legacy 供人工核对，请勿手工删除",
                n_legacy, n_new,
            )


def _migrate_columns() -> None:
    """轻量迁移：为已存在的旧表补充新列（SQLite 不会自动加列）。
    Lightweight migration: add new columns to existing tables (SQLite won't).

    版本号快速通道：库里记的版本与 CURRENT_SCHEMA_REV 相同就直接返回。

    这段整体跑在 uvicorn bind 端口**之前**，每多花一秒就是多一秒 502。而它本身
    是一长串 inspect + ALTER + 回填 UPDATE，其中几条是无条件全表 UPDATE（历史
    档位重映射、bars_held 回填），在已经迁移完的库上每次重启都白跑一遍——命中的
    行早就是 0，但查询照发不误。

    所以日常重启走快速通道，只有真正改了 schema（手工把 CURRENT_SCHEMA_REV +1）
    才跑完整迁移。慢通道本身完全没动，全部语句仍然是幂等的，随时可以靠把库里的
    版本号调小来强制重跑。

    Fast path on a revision marker: return immediately when the database already
    records CURRENT_SCHEMA_REV. This whole function runs before uvicorn binds the
    port, so every second here is a second of 502s — and it is a long chain of
    inspect + ALTER + backfill UPDATEs, a few of which are unconditional
    full-table writes that match zero rows on an already-migrated database yet
    still get sent on every restart. The slow path is untouched and every
    statement in it remains idempotent, so lowering the stored revision forces a
    full re-run at any time.
    """
    applied = _read_schema_rev()
    if applied == CURRENT_SCHEMA_REV:
        logger.info("schema_rev=%d 已是最新，跳过列迁移", applied)
        return

    # 跨数据库的列类型映射 / cross-DB column type mapping
    is_postgres = settings.DATABASE_URL.startswith("postgres")
    datetime_type = "TIMESTAMP" if is_postgres else "DATETIME"

    inspector = inspect(engine)

    # 旧 ea_bindings 表已随 EA 接入方式停用：不再迁移、不再读写（生产库保留不删）。
    # The legacy ea_bindings table is retired with the EA integrations: no longer
    # migrated, read or written (kept in place in production).

    # orders 表：补充新列 / add new columns on orders
    if "orders" in inspector.get_table_names():
        order_cols = {c["name"] for c in inspector.get_columns("orders")}
        order_new = {
            "mt5_login": "VARCHAR",
            "delivered_at": datetime_type,
            "action": "VARCHAR",
            "ticket": "INTEGER",
            "sl": "FLOAT",
            "tp": "FLOAT",
            "position_last_seen_open": datetime_type,
            # Gateway 成交后的真实仓位号，平仓明细靠它判归属
            # real position id after a gateway fill; closed-trade attribution key
            "mt5_position": "INTEGER",
            "trade_mode": "INTEGER",
            # rev 27：挂单的触发价。不回填——NULL 就是「这条不是挂单」。
            # rev 27: a pending order's trigger price. Not backfilled: NULL means
            # "this command is not a pending order", which every existing row is.
            "price": "FLOAT",
            "pending_type": "VARCHAR",
            # 下单来源（STRATEGY / NULL）。不回填：旧单按 signal_id 判 SIG / CHART。
            # order source (STRATEGY / NULL); not backfilled.
            "source": "VARCHAR",
            # rev 38：下指令那一刻的原止损 / 原止盈 / 仓位手数（操作日志用）。不回填——
            # NULL 就是「不知道」，旧行确实不知道。
            # rev 38: the position's SL / TP / volume when the command was issued (for
            # the activity log). Not backfilled: NULL means "unknown", which old rows are.
            "prev_sl": "FLOAT",
            "prev_tp": "FLOAT",
            "pos_volume": "FLOAT",
        }
        with engine.begin() as conn:
            for name, col_type in order_new.items():
                if name not in order_cols:
                    conn.execute(text(f"ALTER TABLE orders ADD COLUMN {name} {col_type}"))

    # signals 表：补充来源、去重、胜负判定列 / add source, dedup & result columns on signals
    if "signals" in inspector.get_table_names():
        signal_cols = {c["name"] for c in inspector.get_columns("signals")}
        signal_new = {
            "source": "VARCHAR",
            "external_id": "VARCHAR",
            "result": "VARCHAR",
            "resolved_at": datetime_type,
            "baseline_high": "FLOAT",
            "baseline_low": "FLOAT",
        }
        with engine.begin() as conn:
            for name, col_type in signal_new.items():
                if name not in signal_cols:
                    conn.execute(text(f"ALTER TABLE signals ADD COLUMN {name} {col_type}"))
            # 旧行补默认值：新列刚加时都是 NULL，胜负判定要按 'PENDING' 才能被追踪到。
            # Backfill existing rows: a freshly added column is NULL for old rows,
            # but resolution logic filters on result == 'PENDING' to find them.
            if "result" not in signal_cols:
                conn.execute(text("UPDATE signals SET result = 'PENDING' WHERE result IS NULL"))

    # notification_prefs 表：补充事件类通知白名单（订单成交/拒绝、自动仓管
    # 触发、Bridge 掉线），与既有的指标类别白名单分开存放。
    # notification_prefs: add the event-notification whitelist (order
    # fill/reject, auto-manage trigger, bridge offline), stored separately
    # from the existing indicator-category whitelist.
    if "notification_prefs" in inspector.get_table_names():
        notif_cols = {c["name"] for c in inspector.get_columns("notification_prefs")}
        if "event_types" not in notif_cols:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE notification_prefs ADD COLUMN event_types TEXT"))
        # 品种白名单是新加的第二道过滤维度：老行加这列前从未按品种过滤过，
        # 直接补默认值 "[]" 会让所有已开启通知的老用户瞬间收不到任何推送
        # （与品种维度做"与"时，空白名单恒为假）。回填 __ALL__ 哨兵，保持
        # 老用户升级前后行为不变。
        # The symbol whitelist is a new second filter dimension: existing rows
        # never filtered by symbol before this column existed, so leaving it
        # at the plain "[]" default would silently stop all push for every
        # user who already had notifications on (empty ANDed with symbol is
        # always false). Backfill the __ALL__ sentinel so upgrading doesn't
        # change existing users' behavior.
        if "selected_symbols" not in notif_cols:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE notification_prefs ADD COLUMN selected_symbols TEXT"))
                conn.execute(text(
                    'UPDATE notification_prefs SET selected_symbols = \'["__ALL__"]\' WHERE selected_symbols IS NULL'
                ))
        # 推送时段限制（用户本地 "HH:MM" 起止 + IANA 时区）。NULL = 不限制，
        # 无需回填——语义上老行本来就是全天可推。
        # Push time-window (user-local "HH:MM" bounds + IANA timezone). NULL
        # means unrestricted, so no backfill: old rows already meant
        # "push all day".
        with engine.begin() as conn:
            for name in ("push_window_start", "push_window_end", "push_window_tz"):
                if name not in notif_cols:
                    conn.execute(text(f"ALTER TABLE notification_prefs ADD COLUMN {name} VARCHAR"))

    # mt5_accounts 表：补组名与账户类型（实盘/模拟判定，见 services/account_type.py），
    # 以及 gateway 绑定的撤销三列（见下方注释）。
    # 两列都可空、都没有回填：历史行的类型只能等下一次账号刷新时按组名判出来
    # （gateway 每轮资金刷新都会重写这两列），猜一个默认值反而会把模拟盘记成实盘。
    # mt5_accounts: add the broker group name and the derived account type. Both
    # nullable with no backfill — existing rows get classified on the next account
    # refresh; guessing a default here could mark demo accounts as real.
    # competitions 表：每场比赛可覆盖的两个门槛（留空 = 用全局设置）。
    # 两列都可空、不回填——NULL 本身就是"跟随全局"的语义，回填任何具体值都会把
    # 存量比赛从"跟随"钉死成"覆盖"。track 列建表时就有（默认 "real"），本次起
    # 真正启用，存量行的 "real" 恰好就是过去写死的行为，同样不需要动。
    # competitions: two per-competition gate overrides (NULL = use the global
    # settings). Both nullable with no backfill — NULL *is* the "follow global"
    # semantic, and writing any concrete value would freeze existing competitions
    # into an override. The track column already exists (default "real") and only
    # becomes meaningful now; "real" on existing rows is exactly the old hardcoded
    # behaviour, so it needs no backfill either.
    if "competitions" in inspector.get_table_names():
        comp_cols = {c["name"] for c in inspector.get_columns("competitions")}
        with engine.begin() as conn:
            if "min_baseline_usd" not in comp_cols:
                conn.execute(text("ALTER TABLE competitions ADD COLUMN min_baseline_usd FLOAT"))
            if "min_trades" not in comp_cols:
                conn.execute(text("ALTER TABLE competitions ADD COLUMN min_trades INTEGER"))
            # rev 33：本金上限，可空不回填（NULL = 不设上限）/ capital ceiling, nullable, no backfill
            if "max_baseline_usd" not in comp_cols:
                conn.execute(text("ALTER TABLE competitions ADD COLUMN max_baseline_usd FLOAT"))
            # rev 35：公开页开关是新行为的入口，存量比赛一律回填 FALSE（不公开）；
            # 本场开户链接可空不回填。
            # rev 35: the public switch gates new behaviour, so existing rows are
            # backfilled FALSE (private); the open-account URL is nullable, no backfill.
            if "public_view" not in comp_cols:
                conn.execute(text("ALTER TABLE competitions ADD COLUMN public_view BOOLEAN"))
                conn.execute(text(
                    "UPDATE competitions SET public_view = FALSE WHERE public_view IS NULL"))
            if "open_account_url" not in comp_cols:
                conn.execute(text("ALTER TABLE competitions ADD COLUMN open_account_url VARCHAR"))

    # rev 34：结束时持仓快照，可空不回填 / end-of-competition position snapshot, nullable
    # rev 35：public_name 可空不回填（NULL = 未表态、公开页匿名）；name_hidden 回填 FALSE。
    # rev 35: public_name nullable, no backfill (NULL = undecided, anonymous on the
    # public page); name_hidden backfilled FALSE.
    if "competition_participants" in inspector.get_table_names():
        cp_cols = {c["name"] for c in inspector.get_columns("competition_participants")}
        with engine.begin() as conn:
            if "end_positions" not in cp_cols:
                conn.execute(text("ALTER TABLE competition_participants ADD COLUMN end_positions TEXT"))
            if "public_name" not in cp_cols:
                conn.execute(text(
                    "ALTER TABLE competition_participants ADD COLUMN public_name BOOLEAN"))
            if "name_hidden" not in cp_cols:
                conn.execute(text(
                    "ALTER TABLE competition_participants ADD COLUMN name_hidden BOOLEAN"))
                conn.execute(text(
                    "UPDATE competition_participants SET name_hidden = FALSE "
                    "WHERE name_hidden IS NULL"))

    if "mt5_accounts" in inspector.get_table_names():
        acc_cols = {c["name"] for c in inspector.get_columns("mt5_accounts")}
        with engine.begin() as conn:
            if "mt5_group" not in acc_cols:
                conn.execute(text("ALTER TABLE mt5_accounts ADD COLUMN mt5_group VARCHAR"))
            if "trade_mode" not in acc_cols:
                conn.execute(text("ALTER TABLE mt5_accounts ADD COLUMN trade_mode INTEGER"))
            # rev 65：可空不回填 / nullable, no backfill
            if "catchup_from" not in acc_cols:
                conn.execute(text(f"ALTER TABLE mt5_accounts ADD COLUMN catchup_from {datetime_type}"))
            # gateway 绑定的撤销依据（见 models.MT5Account 的说明）。
            #
            # 三列全部可空、**一律不回填**。pass_change_at 尤其不能猜：回填一个
            # 当前值等于宣布"历史绑定的密码从没变过"，而这些行恰恰是在没有任何
            # 校验的年代绑上来的，它们的密码有没有被改过我们根本不知道。留 NULL
            # 让校验逻辑走"没有信号"分支——首次读到券商侧的值时才记下来，此后
            # 的改动才会被撤销。旧绑定因此得不到追溯保护，这是刻意的取舍：
            # 追溯的唯一实现方式是把所有人一次性踢下线，代价大于收益。
            #
            # Revocation columns for gateway bindings. All nullable and never
            # backfilled — least of all pass_change_at: seeding it with the
            # current value would assert "this binding's password never changed",
            # about rows created back when nothing was ever checked. NULL keeps
            # them on the "no signal" path until the first reading is recorded,
            # so only later changes revoke. Existing bindings get no retroactive
            # protection, deliberately: the only way to have it would be to
            # revoke everyone at once.
            if "pass_change_at" not in acc_cols:
                conn.execute(text("ALTER TABLE mt5_accounts ADD COLUMN pass_change_at BIGINT"))
            if "revoked_at" not in acc_cols:
                conn.execute(text(
                    f"ALTER TABLE mt5_accounts ADD COLUMN revoked_at {datetime_type}"
                ))
            if "revoked_reason" not in acc_cols:
                conn.execute(text("ALTER TABLE mt5_accounts ADD COLUMN revoked_reason VARCHAR"))
            # rev 13：服务器时区偏移持久化。不回填——猜一个值等于把可能错的时间
            # 写成"确定"，NULL 让读取逻辑走"从未观测"分支，首次扫到开仓腿时才记下。
            # rev 13: persisted server zone offset. Never backfilled — NULL keeps
            # the "never observed" path until the first IN leg is seen.
            if "server_utc_offset" not in acc_cols:
                conn.execute(text("ALTER TABLE mt5_accounts ADD COLUMN server_utc_offset INTEGER"))
            # rev 24：已用保证金。同 server_utc_offset 不回填——0 会被读成
            # 「确定空仓」，NULL 才是「还没刷新过」。
            # rev 24: margin in use. Not backfilled — 0 would read as "certainly
            # flat"; NULL is the honest "never refreshed".
            if "margin" not in acc_cols:
                conn.execute(text("ALTER TABLE mt5_accounts ADD COLUMN margin FLOAT"))

    # rev 15：出入金流水 + 实盘标记来源。flows 不回填——过去的入金没有时间信息，
    # 旧行的 adjust 按「全程生效」读（boards.capital_at 的 residue）。
    # trade_mode_source 回填只分两类：有券商组名的是 group（用户碰不到），其余已判定
    # 的一律先标 self（未经核实）——其中靠登录号段规则判出来的，每小时循环会用规则
    # 重判一次、把来源升级成 login_rule/server_rule，一小时内自动纠正。
    # rev 15: cash-flow ledger + trade_mode provenance. flows is never backfilled
    # (past deposits carry no timestamp; legacy adjust applies whole-period).
    # trade_mode_source backfill: group where a broker group exists, else self for
    # anything already classified — the hourly loop re-runs the rules on self rows
    # and upgrades the ones a rule actually explains within the hour.
    tables = inspector.get_table_names()
    if "period_baselines" in tables:
        cols = {c["name"] for c in inspector.get_columns("period_baselines")}
        if "flows" not in cols:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE period_baselines ADD COLUMN flows TEXT"))
    if "mt5_accounts" in tables:
        # 同一趟里上面可能刚 ALTER 过 mt5_accounts，inspector 的缓存列表不含新列——
        # 无妨：这里只问 trade_mode_source 在不在，旧库缓存里没有 → 加；新库有 → 跳。
        # The inspector may hold a pre-ALTER column list for mt5_accounts; harmless,
        # we only ask whether trade_mode_source exists (absent on legacy → add).
        cols = {c["name"] for c in inspector.get_columns("mt5_accounts")}
        if "trade_mode_source" not in cols:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE mt5_accounts ADD COLUMN trade_mode_source VARCHAR"))
                conn.execute(text(
                    "UPDATE mt5_accounts SET trade_mode_source = 'group'"
                    " WHERE trade_mode IS NOT NULL AND mt5_group IS NOT NULL AND mt5_group <> ''"
                ))
                conn.execute(text(
                    "UPDATE mt5_accounts SET trade_mode_source = 'self'"
                    " WHERE trade_mode IS NOT NULL AND trade_mode_source IS NULL"
                ))

    # orders.trade_mode 存量回填：必须排在上面的 mt5_accounts 补列之后——回填
    # 语句读 mt5_accounts.trade_mode，旧库上这一列要等 rev 7 那段 ALTER 跑完才
    # 存在，提前查会以 "no such column" 打断迁移（同 idx_* 建在补列之前那类
    # 坑，只是这次踩在 UPDATE 上而不是 CREATE INDEX 上）。
    #
    # rev 10 回填：按 (user_id, mt5_login) 从现存账号行盖章存量 FILLED 订单（设计 §1.2）。
    # 幂等：只补 orders.trade_mode 仍为 NULL 的行，重跑不会覆盖已回填/已由
    # 网关成交路径写入的值。
    #
    # orders.trade_mode backfill: must come after the mt5_accounts ADD COLUMN
    # above — it reads mt5_accounts.trade_mode, which doesn't exist on a legacy
    # database until rev 7's ALTER runs; querying it earlier fails with "no such
    # column" (the same bug class as an index built before its column, just on
    # an UPDATE instead of a CREATE INDEX).
    #
    # Idempotent: only backfills rows where orders.trade_mode is still NULL, so
    # re-running never clobbers a value already backfilled or written by the
    # gateway fill path.
    if "orders" in inspector.get_table_names() and "mt5_accounts" in inspector.get_table_names():
        with engine.begin() as conn:
            conn.execute(text(
                "UPDATE orders SET trade_mode = ("
                " SELECT a.trade_mode FROM mt5_accounts a"
                " WHERE a.user_id = orders.user_id AND a.login = orders.mt5_login"
                "   AND a.trade_mode IS NOT NULL LIMIT 1)"
                " WHERE orders.trade_mode IS NULL AND orders.status = 'FILLED'"
                "   AND orders.mt5_login IS NOT NULL"
            ))

    # closed_trades 表：① 补 verified 列（服务端归属核验结论，见 models 里的说明）；
    # ② 把去重唯一键从 (user_id, deal_ticket) 换成 (user_id, mt5_login, deal_ticket)。
    #
    # ② 是修一个静默丢数据的 bug：MT5 成交编号只在单个交易服务器内唯一，同一用户
    # 在两家券商各绑一个账号时可能撞号，旧键会把第二个账号那笔**真实**成交当成
    # 重复上报丢掉。新键比旧键更宽松，既有数据必然满足，换键本身不会失败。
    #
    # closed_trades: add the `verified` column, and widen the dedup key to
    # include mt5_login (deal tickets are only unique within one trade server,
    # so a user with two brokers could have a genuine deal silently dropped as a
    # duplicate). The new key is strictly looser, so existing rows always satisfy it.
    if "closed_trades" in inspector.get_table_names():
        ct_cols = {c["name"] for c in inspector.get_columns("closed_trades")}
        if "verified" not in ct_cols:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE closed_trades ADD COLUMN verified BOOLEAN"))
            # 不回填：历史行无从判定归属（当时既没记录核验结论，也不保证订单仍在），
            # NULL 就是"上线前写入、未知"这个语义本身。
            # No backfill: NULL *is* the "written before this column existed" state.

        # rev 17：MT5 完整字段（见 models.ClosedTrade 的说明）。逐列补、可重入。
        # rev 17: the full MT5 detail columns; added one by one, re-entrant.
        for col, ddl in (
            ("open_time", "TIMESTAMP"), ("open_price", "FLOAT"), ("gross_profit", "FLOAT"),
            ("commission", "FLOAT"), ("swap", "FLOAT"), ("sl", "FLOAT"), ("tp", "FLOAT"),
            ("reason", "VARCHAR(16)"), ("comment", "VARCHAR(64)"),
        ):
            if col not in ct_cols:
                with engine.begin() as conn:
                    conn.execute(text(f"ALTER TABLE closed_trades ADD COLUMN {col} {ddl}"))

        if is_postgres:
            # 命名约束可直接换。DROP 与 CREATE 分开跑：老库可能已经没有旧约束了。
            with engine.begin() as conn:
                conn.execute(text(
                    "ALTER TABLE closed_trades DROP CONSTRAINT IF EXISTS uq_user_deal_ticket"
                ))
                conn.execute(text(
                    "CREATE UNIQUE INDEX IF NOT EXISTS uq_user_login_deal_ticket "
                    "ON closed_trades (user_id, mt5_login, deal_ticket)"
                ))
        else:
            # SQLite 把 CREATE TABLE 里的 UNIQUE 约束实现成匿名自动索引，没法单独
            # DROP，只能整表重建。
            # 检测必须走 get_unique_constraints：SQLite 把表级 UNIQUE 实现成
            # sqlite_autoindex_*，而 SQLAlchemy 的 get_indexes 会把这类自动索引
            # 过滤掉——用它检测会永远查不到旧约束，迁移静默不执行。
            # Detection must use get_unique_constraints: a table-level UNIQUE
            # becomes a sqlite_autoindex_*, which get_indexes filters out.
            legacy_key = {"user_id", "deal_ticket"}
            legacy_unique = any(
                set(uc.get("column_names") or []) == legacy_key
                for uc in inspector.get_unique_constraints("closed_trades")
            ) or any(
                idx.get("unique") and set(idx.get("column_names") or []) == legacy_key
                for idx in inspector.get_indexes("closed_trades")
            )
            # 上一次重建死在半路会留下 closed_trades_legacy：数据全在它里面，而
            # closed_trades 是一张空的新表。**这时 legacy_unique 是 False**（新表
            # 已经是新键了），只看它会以为"没什么要做的"，数据就永远留在 legacy 里。
            # A half-finished rebuild leaves closed_trades_legacy holding the data
            # while closed_trades is a new empty table. legacy_unique is then False
            # — the new table already carries the new key — so keying only off it
            # would conclude "nothing to do" and strand the rows forever.
            leftover = "closed_trades_legacy" in inspector.get_table_names()
            if legacy_unique or leftover:
                _rebuild_closed_trades_sqlite()

    # 建索引不在这里，统一放到本函数末尾的索引块（搜 "统一索引块"）。
    # Index creation lives in the single block at the end of this function
    # (search for "统一索引块"), not here.

    # users 表：password_hash 改可空（Google 登录用户无密码）。
    # 旧表建表时为 NOT NULL，需放开约束，否则插入无密码用户会被拒。
    # users: make password_hash nullable (Google users have no password).
    if "users" in inspector.get_table_names():
        pw_col = next(
            (c for c in inspector.get_columns("users") if c["name"] == "password_hash"),
            None,
        )
        if pw_col is not None and not pw_col["nullable"] and is_postgres:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL"))

        # 用户分级：补充 role / plan 及相关列（旧表建表时没有）。
        # User tiering: add role / plan and related columns (missing on pre-existing tables).
        user_cols = {c["name"] for c in inspector.get_columns("users")}
        user_new = {
            "role": "VARCHAR",
            "plan": "VARCHAR",
            "plan_expires_at": datetime_type,
            "plan_note": "VARCHAR",
            "last_active_at": datetime_type,
            "bridge_version": "VARCHAR",
            "trial_used_at": datetime_type,
            "plan_is_trial": "BOOLEAN",
            "token_version": "INTEGER",
            "google_linked_at": datetime_type,
            "phone": "VARCHAR",
            "phone_required": "BOOLEAN",
            "invite_code": "VARCHAR",
            "nickname": "VARCHAR",
            "nickname_public": "BOOLEAN",
            "leaderboard_opt_out": "BOOLEAN",
            "equipped_badge": "VARCHAR",
            "equipped_badges": "VARCHAR",
            "public_id": "VARCHAR(16)",
            "stats_public": "BOOLEAN",
            "nickname_key": "VARCHAR",
            # rev 26：管理员停用账号。两列都可空且**不回填**——NULL 就是「没被停用」，
            # 这正是存量用户应有的状态，不需要猜也不需要写。
            # rev 26: admin account disabling. Both nullable and deliberately not
            # back-filled — NULL already means "not disabled", which is correct for
            # every existing row.
            "disabled_at": datetime_type,
            "disabled_reason": "VARCHAR",
            # rev 32：邮箱验证时间，回填见下方 / email verification, backfill below
            "email_verified_at": datetime_type,
            # rev 40：规范邮箱，回填见下方 _backfill_email_canonical / canonical email
            "email_canonical": "VARCHAR",
            # rev 41：客服台。全部可空、不回填——NULL 即「不是客服 / 用默认上限 / 没要求勿扰」。
            # rev 41: support desk; nullable, not backfilled (NULL is the right default).
            "support_tier": "VARCHAR",
            "support_reveal_limit": "INTEGER",
            "do_not_contact_at": datetime_type,
            # rev 48：最后所在地区。可空、不回填 / last known region; nullable, no backfill.
            "geo_country": "VARCHAR",
            "geo_country_code": "VARCHAR",
            "geo_province": "VARCHAR",
            "geo_city": "VARCHAR",
            "geo_at": datetime_type,
            # rev 50：归属代理，回填见 _migrate_agent_attribution_rev50 / owning agent
            "agent_user_id": "VARCHAR",
        }
        with engine.begin() as conn:
            for name, col_type in user_new.items():
                if name not in user_cols:
                    conn.execute(text(f"ALTER TABLE users ADD COLUMN {name} {col_type}"))
            # equipped_badges 回填：佩戴从「一枚」扩成「有序三枚，首枚为默认」，
            # 老行那一枚就是新列表的唯一一枚。只在本次刚加列时跑一次——之后
            # 用户主动卸下全部会把新列写成空串，无条件 UPDATE 会把它当成
            # 「还没回填」再塞回旧列的值，把卸下的勋章又戴回去。
            # equipped_badges backfill: equipping grows from one badge to an
            # ordered three (first = default), so an existing row's single badge
            # becomes the sole entry. Guarded to run only when the column is
            # first added: unequipping everything later writes an empty string,
            # and an unconditional UPDATE would read that as "not backfilled"
            # and re-equip the badge the user just took off.
            if "equipped_badges" not in user_cols:
                conn.execute(text(
                    "UPDATE users SET equipped_badges = equipped_badge "
                    "WHERE equipped_badge IS NOT NULL"
                ))
            # google_linked_at 回填：这个字段刚加进来时，无法从历史数据反推
            # "谁的账号最初是通过 Google 验证创建的"——干脆把当前所有已持有
            # 密码的老用户一律回填为已验证（用 created_at 兜底一个时间戳），
            # 即"新规则只管这次上线之后新出现的账号，老用户一个都不因为这次
            # 加固被反悔"。这正是本字段要修的那个问题（见 User 模型该列的
            # 说明）——回填错了方向，等于这次修复上线当天就把所有"Google 用户
            # 后来设了密码"的老用户重新坑一遍。留空（NULL）的分支才是真正
            # 该继续拦截的：这一行永远是 password_hash 非空、google_linked_at
            # 为空的组合，只可能出现在这次上线之后才创建的新密码账号上。
            # google_linked_at backfill: when this column first appears there is
            # no way to recover "which accounts originally came from Google" from
            # history — so every existing password-holding user is backfilled as
            # already-verified (created_at as a stand-in timestamp). In other
            # words: the stricter new rule only governs accounts that appear
            # after this ships; no existing user is retroactively punished by
            # it — which is exactly the bug this column exists to fix (see the
            # column's comment on the User model). Backfilling the other
            # direction would re-inflict the exact "set a password, Google login
            # breaks" bug on every existing Google-then-password user the day
            # this migration runs. The row shape that should keep being blocked
            # (password_hash set, google_linked_at null) can then only arise for
            # brand-new password accounts created after this ships.
            if "google_linked_at" not in user_cols:
                conn.execute(text(
                    "UPDATE users SET google_linked_at = created_at "
                    "WHERE password_hash IS NOT NULL AND google_linked_at IS NULL"
                ))
            # phone_required 回填：与上面 google_linked_at 完全同一种取舍——
            # 强制填手机号这条新规则只管本次上线之后新建的账号，此刻库里已有的
            # 用户一律豁免（产品决定）。把现存行全部置 False 就是在这一刻给
            # 「存量」划线；之后 SQLAlchemy 插入的新行走模型默认值 True。
            #
            # 必须放在 if 里只跑一次：如果每次启动都无条件 UPDATE，那些上线后
            # 新注册、还没补录手机号的用户会被反复豁免掉，强制补录直接失效。
            #
            # phone_required backfill: same tradeoff as google_linked_at above —
            # the mandatory-phone rule governs only accounts created after this
            # ships; everyone already in the table is grandfathered. Setting all
            # existing rows to False is what draws that line, at this instant;
            # rows inserted later take the model default of True.
            #
            # Guarded so it runs exactly once: an unconditional UPDATE on every
            # boot would keep re-exempting users who registered after launch and
            # haven't filled their phone in yet, silently disabling the whole rule.
            if "phone_required" not in user_cols:
                conn.execute(text("UPDATE users SET phone_required = FALSE"))
            # email_verified_at 回填（rev 32）：同上一种取舍——邮箱验证只要求本次上线
            # 之后新注册的密码账号，此刻库里的每一行一律算已验证。同样必须只在刚加列
            # 时跑一次：无条件 UPDATE 会在每次完整迁移时把上线后还没验证的新用户
            # 悄悄放行，整条规则失效。
            # email_verified_at backfill (rev 32): same tradeoff — verification is
            # only required of password sign-ups after this ships, so every row
            # present now counts as verified. Guarded to run once: an
            # unconditional UPDATE would quietly verify every post-launch
            # unverified user on the next full migration.
            if "email_verified_at" not in user_cols:
                conn.execute(text(
                    "UPDATE users SET email_verified_at = COALESCE(created_at, CURRENT_TIMESTAMP)"
                ))
            # 旧行补默认值：新列刚加时为 NULL，但 role/plan 声明为 NOT NULL。
            # Backfill existing rows: a freshly added column is NULL, but
            # role/plan are declared NOT NULL.
            if "role" not in user_cols:
                conn.execute(text("UPDATE users SET role = 'user' WHERE role IS NULL"))
            if "plan" not in user_cols:
                conn.execute(text("UPDATE users SET plan = 'FREE' WHERE plan IS NULL"))
            # 等级体系并为两级（FREE/PRO），历史值就地映射（幂等）。
            # Tier system consolidated to two (FREE/PRO);
            # remap legacy values in place (idempotent).
            conn.execute(text("UPDATE users SET plan = 'PRO' WHERE plan IN ('BETA', 'PLUS', 'PARTNER', 'ELITE')"))
            # 免费试用标记：新列刚加时为 NULL，但声明为 NOT NULL。
            # Free-trial flag: a freshly added column is NULL, but it's declared NOT NULL.
            if "plan_is_trial" not in user_cols:
                conn.execute(text("UPDATE users SET plan_is_trial = FALSE WHERE plan_is_trial IS NULL"))
            # 会话版本号：新列刚加时为 NULL，但声明为 NOT NULL；老 token 里没有
            # "tv" 字段，鉴权时按 0 处理，与这里回填的默认值一致。
            # Session/token version: a freshly added column is NULL, but it's
            # declared NOT NULL; old tokens carry no "tv" claim and are treated
            # as version 0 at auth time, matching the backfill here.
            if "token_version" not in user_cols:
                conn.execute(text("UPDATE users SET token_version = 0 WHERE token_version IS NULL"))
            # rev 10：nickname_public / leaderboard_opt_out 声明为 NOT NULL，
            # 旧行补列后为 NULL，回填为各自的模型默认值 False。
            # rev 10: nickname_public / leaderboard_opt_out are declared NOT
            # NULL; backfill existing rows to their model default of False.
            conn.execute(text("UPDATE users SET nickname_public = FALSE WHERE nickname_public IS NULL"))
            conn.execute(text("UPDATE users SET leaderboard_opt_out = FALSE WHERE leaderboard_opt_out IS NULL"))
            # rev 18：stats_public 同款 NOT NULL 补默认；public_id 给存量用户逐个
            # 生成——只挑 NULL 的行，重跑迁移不会改写已经发出去的链接。
            # rev 18: stats_public gets the same NOT NULL default fill; public_id is
            # generated per existing row — only NULL rows, so re-running the migration
            # never rewrites an id that is already out there as a link.
            conn.execute(text("UPDATE users SET stats_public = FALSE WHERE stats_public IS NULL"))
            from app.models import new_public_id
            missing = [uid for (uid,) in conn.execute(
                text("SELECT id FROM users WHERE public_id IS NULL")).fetchall()]
            taken = {pid for (pid,) in conn.execute(
                text("SELECT public_id FROM users WHERE public_id IS NOT NULL")).fetchall()}
            for uid in missing:
                pid = new_public_id()
                while pid in taken:
                    pid = new_public_id()
                taken.add(pid)
                conn.execute(text("UPDATE users SET public_id = :p WHERE id = :u"), {"p": pid, "u": uid})
            # rev 19：昵称重名。先给存量昵称算归一 key，再消歧——同一个 key 下
            # 保留 id 最小（注册最早）的那个，其余的 nickname 与 nickname_key
            # 一起清空。不能只清 key：留着重复的 nickname 而没有 key，那个人
            # 就再也不会被重名检查看见，而下一个想用这个名字的人会拿到它，同一
            # 个显示名同时挂在两个账号上——正是这次要根除的情况。被清空的人下次
            # 登录会被「必须设昵称」的守卫拦下当场重设，不会顶着空名字晃。
            # 这一段必须跑在下面建唯一索引之前，否则索引在有重复的库上直接建失败，
            # 而失败点在 uvicorn bind 之前 —— 整个服务起不来。
            #
            # rev 19: nickname collisions. Compute the normalized key for existing
            # nicknames, then de-duplicate: within a key the lowest id (earliest
            # registration) keeps it and every other row has *both* columns
            # cleared. Clearing only the key would leave a duplicate nickname
            # invisible to the uniqueness check and re-issuable to someone else —
            # the very situation this revision exists to end. Cleared users are
            # stopped by the "nickname required" guard on their next login.
            # Must run before the unique index below: on a database with
            # duplicates the CREATE would fail, and it fails before uvicorn binds.
            from app.services.gamification import nickname_key as _nick_key
            rows = conn.execute(text(
                "SELECT id, nickname FROM users WHERE nickname IS NOT NULL AND nickname <> ''"
            )).fetchall()
            seen: dict[str, int] = {}
            for uid, nick in sorted(rows, key=lambda r: r[0]):
                key = _nick_key(nick)
                if not key:
                    # 全空白的昵称：没有可比的 key，当成没设过。
                    # All-whitespace nickname: no comparable key, treat as unset.
                    conn.execute(text(
                        "UPDATE users SET nickname = NULL, nickname_key = NULL WHERE id = :u"
                    ), {"u": uid})
                    continue
                if key in seen:
                    conn.execute(text(
                        "UPDATE users SET nickname = NULL, nickname_key = NULL WHERE id = :u"
                    ), {"u": uid})
                    logger.warning(
                        "rev 19：昵称 %r 与用户 %s 重名，清空用户 %s 的昵称待其重设",
                        nick, seen[key], uid,
                    )
                    continue
                seen[key] = uid
                conn.execute(text(
                    "UPDATE users SET nickname_key = :k WHERE id = :u"), {"k": key, "u": uid})

    # user_strategies 表：止损止盈从"百分比距离 + R 倍数"一种固定组合改成
    # 两个方式独立可选，外加策略命名。已启用的策略要按原逻辑等价换算成新
    # 表示，不能让正在跑的策略静默换成别的止损止盈行为。
    # user_strategies: SL/TP moved from one fixed "% distance + R multiple"
    # combo to two independently selectable methods, plus a name field.
    # Backfill existing rows to the equivalent new representation — an
    # already-enabled strategy must not silently switch to different SL/TP
    # behavior on upgrade.
    if "user_strategies" in inspector.get_table_names():
        us_cols = {c["name"] for c in inspector.get_columns("user_strategies")}
        us_new = {
            "name": "VARCHAR",
            "stop_loss_method": "VARCHAR",
            "stop_loss_value": "FLOAT",
            "take_profit_method": "VARCHAR",
            "take_profit_value": "FLOAT",
            "one_trade_at_a_time": "BOOLEAN",
            "rules": "TEXT",
            "exit_timeout_bars": "INTEGER",
            "session_filter": "TEXT",
            "daily_signal_cap": "INTEGER",
            "cooldown_minutes": "INTEGER",
        }
        with engine.begin() as conn:
            for name, col_type in us_new.items():
                if name not in us_cols:
                    conn.execute(text(f"ALTER TABLE user_strategies ADD COLUMN {name} {col_type}"))
            if "stop_loss_method" not in us_cols:
                if "stop_loss_pct" in us_cols:
                    conn.execute(text(
                        "UPDATE user_strategies SET stop_loss_method = 'percent', stop_loss_value = stop_loss_pct "
                        "WHERE stop_loss_method IS NULL"
                    ))
                else:
                    conn.execute(text(
                        "UPDATE user_strategies SET stop_loss_method = 'percent', stop_loss_value = 1.0 "
                        "WHERE stop_loss_method IS NULL"
                    ))
            if "take_profit_method" not in us_cols:
                if "take_profit_r" in us_cols:
                    conn.execute(text(
                        "UPDATE user_strategies SET take_profit_method = 'rr', take_profit_value = take_profit_r "
                        "WHERE take_profit_method IS NULL"
                    ))
                else:
                    conn.execute(text(
                        "UPDATE user_strategies SET take_profit_method = 'rr', take_profit_value = 2.0 "
                        "WHERE take_profit_method IS NULL"
                    ))
            # 一次一单默认开启,对已有的启用中策略同样生效(不是只对新建策略);
            # 这是一个刻意收紧的默认行为——防止已经开着仓时还不断重复触发信号。
            # One-trade-at-a-time defaults on for existing enabled strategies
            # too, not just newly created ones — a deliberately tightened
            # default that stops a strategy from repeatedly firing while a
            # position is presumably still open.
            if "one_trade_at_a_time" not in us_cols:
                conn.execute(text(
                    "UPDATE user_strategies SET one_trade_at_a_time = TRUE WHERE one_trade_at_a_time IS NULL"
                ))
            # 回到单品种单周期后，多值时期建下的盯盘行会有一部分不再对应策略自己
            # 声明的 (symbol, interval)。留着它们等于让策略在它已经不声明的组合上
            # 继续被评估，必须删。策略行本身不用改：symbol / interval 两列在多值
            # 时期一直被同步写入（值为数组的首项），始终有效。
            # Back on one symbol and one interval, some watch rows created during
            # the multi-value era no longer match the strategy's own declared
            # (symbol, interval). Leaving them would keep evaluating a strategy on
            # combos it no longer declares, so they're deleted. The strategy rows
            # themselves need no change: the symbol/interval columns were kept
            # written throughout (holding the arrays' first entries) and stay valid.
            conn.execute(text(
                "DELETE FROM strategy_watch WHERE NOT EXISTS ("
                "  SELECT 1 FROM user_strategies s"
                "  WHERE s.id = strategy_watch.strategy_id"
                "    AND s.symbol = strategy_watch.symbol"
                "    AND s.interval = strategy_watch.interval"
                ")"
            ))

        # 遗留策略的停用与 strategy_watch 的回填都要跑 Python 侧逻辑，单独成
        # 函数，各自独立事务，幂等（只改不合法的行 / 只插缺失行）。
        # Disabling legacy strategies and backfilling strategy_watch both need
        # Python-side logic, so they get their own idempotent functions (only
        # touching invalid rows / inserting missing rows) in their own
        # transactions.
        _disable_legacy_strategies()
        _backfill_strategy_watch()

        # 放开历史遗留列的 NOT NULL 约束。止损止盈从 stop_loss_pct / take_profit_pct
        # / take_profit_r（旧结构）改成 method + value 后，这些旧列已不在模型里、
        # 新建策略不再给它们赋值；但生产旧表里它们仍是 NOT NULL，导致 INSERT 因
        # “旧列为 NULL”被 Postgres 拒绝（NotNullViolation），自定义策略无法保存。
        # 对任何“不在当前模型、却仍 NOT NULL”的旧列去掉非空约束即可，幂等
        # （已放开的列下次因 nullable 为真自动跳过）。仅 Postgres：全新 SQLite 库
        # 本就只按当前模型建表，不存在这些遗留列。
        # Relax NOT NULL on legacy leftover columns. After SL/TP moved from
        # stop_loss_pct / take_profit_pct / take_profit_r to method + value, those
        # old columns are gone from the model and no longer written on insert; but
        # in the production table they're still NOT NULL, so an INSERT is rejected
        # for leaving them NULL (Postgres NotNullViolation) and no custom strategy
        # can be saved. Drop NOT NULL on any column not in the current model that
        # is still NOT NULL — idempotent (already-nullable columns are skipped on
        # the next run). Postgres only: a fresh SQLite DB is built straight from
        # the current model and never has these leftovers.
        if is_postgres:
            current_us_cols = {
                "id", "user_id", "template", "name", "symbol", "interval", "params",
                "stop_loss_method", "stop_loss_value", "take_profit_method",
                "take_profit_value", "one_trade_at_a_time", "enabled",
                "last_signal_bar_t", "created_at", "updated_at",
                "rules", "exit_timeout_bars",
                "session_filter", "daily_signal_cap", "cooldown_minutes",
            }
            legacy_notnull = [
                c["name"]
                for c in inspector.get_columns("user_strategies")
                if c["name"] not in current_us_cols and not c["nullable"]
            ]
            if legacy_notnull:
                with engine.begin() as conn:
                    for name in legacy_notnull:
                        conn.execute(text(
                            f'ALTER TABLE user_strategies ALTER COLUMN "{name}" DROP NOT NULL'
                        ))
            # template 从必填变为可空：纯自定义 AST 的策略没有起源模板。旧表里它
            # 仍是 NOT NULL，不放开会让"不选预设直接搭规则"的保存被 Postgres 拒绝。
            # template went from required to nullable: a pure-custom-AST strategy
            # has no originating preset. It's still NOT NULL in an existing table,
            # so without relaxing it, saving a from-scratch rule tree is rejected.
            template_col = next(
                (c for c in inspector.get_columns("user_strategies") if c["name"] == "template"),
                None,
            )
            if template_col is not None and not template_col["nullable"]:
                with engine.begin() as conn:
                    conn.execute(text(
                        "ALTER TABLE user_strategies ALTER COLUMN template DROP NOT NULL"
                    ))

    # strategy_signals 表：补充胜负判定字段,供"一次一单"开关判断上一笔是否
    # 还开着(见 UserStrategy.one_trade_at_a_time 的说明)。
    # strategy_signals: add win/loss resolution columns, used by the
    # "one trade at a time" gate to tell whether the previous trade is still
    # open (see UserStrategy.one_trade_at_a_time's docstring).
    if "strategy_signals" in inspector.get_table_names():
        ss_cols = {c["name"] for c in inspector.get_columns("strategy_signals")}
        ss_new = {
            "result": "VARCHAR",
            "resolved_at": datetime_type,
            "baseline_high": "FLOAT",
            "baseline_low": "FLOAT",
            "interval": "VARCHAR",
            "bars_held": "INTEGER",
        }
        with engine.begin() as conn:
            for name, col_type in ss_new.items():
                if name not in ss_cols:
                    conn.execute(text(f"ALTER TABLE strategy_signals ADD COLUMN {name} {col_type}"))
            if "result" not in ss_cols:
                conn.execute(text("UPDATE strategy_signals SET result = 'PENDING' WHERE result IS NULL"))
            # bars_held 声明为 NOT NULL default 0，新列刚加时为 NULL。
            # bars_held is NOT NULL default 0, but a freshly added column is NULL.
            conn.execute(text("UPDATE strategy_signals SET bars_held = 0 WHERE bars_held IS NULL"))
            # interval 回填：旧信号表没有周期列，唯一可靠来源是它所属策略当时的
            # 单值 interval 列。取不到的留 NULL，由判定逻辑当"周期未知"处理
            # （不参与超时计数），而不是猜一个值。
            # Backfill interval: the old table had no interval column, and the
            # only reliable source is the owning strategy's single-value column.
            # Rows where that's unavailable stay NULL and are treated as
            # "interval unknown" by resolution (excluded from timeout counting)
            # rather than guessed.
            conn.execute(text(
                "UPDATE strategy_signals SET interval = ("
                "  SELECT us.interval FROM user_strategies us WHERE us.id = strategy_signals.strategy_id"
                ") WHERE interval IS NULL"
            ))

    # payments 表：补充 NOWPayments 实际到账金额，用于向少转/漏转的用户如实
    # 展示"已收到部分金额"而不是让钱看起来凭空消失。
    # payments: add the NOWPayments-reported actual amount received, so a
    # user who under-sent sees "partial amount received" instead of the funds
    # appearing to vanish.
    if "payments" in inspector.get_table_names():
        payment_cols = {c["name"] for c in inspector.get_columns("payments")}
        if "actually_paid" not in payment_cols:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE payments ADD COLUMN actually_paid FLOAT"))
        # rev 49：入账那一刻用户新的到期时间。可空、不回填——老行 NULL 由读的一侧退回旧推算。
        # rev 49: the post-credit expiry; nullable, not backfilled (NULL = legacy fallback).
        if "credited_until" not in payment_cols:
            with engine.begin() as conn:
                conn.execute(text(f"ALTER TABLE payments ADD COLUMN credited_until {datetime_type}"))

    # invite_links：新增「经此链接注册自动开通试用」开关。这张表在此之前从未
    # 改过列，所以本块是它的第一段迁移。回填成 FALSE 而不是留 NULL：NULL 在
    # Python 侧同样是 falsy，行为不会错，但管理页的开关会渲染成未定态、审计
    # 快照会记成 null，把一个状态明确的链接记成状态不明。
    # invite_links: add the "auto-grant trial on signup" switch. First migration
    # this table has ever needed. Backfilled to FALSE rather than left NULL —
    # NULL is falsy so behaviour would be correct, but the admin toggle renders
    # indeterminate and audit snapshots record null for a link whose state is
    # in fact perfectly definite.
    if "invite_links" in inspector.get_table_names():
        invite_cols = {c["name"] for c in inspector.get_columns("invite_links")}
        with engine.begin() as conn:
            if "grants_trial" not in invite_cols:
                conn.execute(text("ALTER TABLE invite_links ADD COLUMN grants_trial BOOLEAN"))
                conn.execute(text(
                    "UPDATE invite_links SET grants_trial = FALSE WHERE grants_trial IS NULL"
                ))
            # rev 35：比赛推广链接（软引用，无外键）与渠道标签，都可空不回填——存量链接
            # 本来就不属于任何比赛、也没有渠道。索引见统一索引块。
            # rev 35: competition link (soft ref, no FK) and channel tag, nullable with
            # no backfill. The index is in the unified index block.
            if "competition_id" not in invite_cols:
                conn.execute(text("ALTER TABLE invite_links ADD COLUMN competition_id VARCHAR"))
            if "channel" not in invite_cols:
                conn.execute(text("ALTER TABLE invite_links ADD COLUMN channel VARCHAR"))
            # rev 36：代理专属开户链接，可空不回填——NULL 就是「用比赛默认的」。
            # rev 36: agent open-account URL, nullable, no backfill (NULL = comp default).
            if "open_account_url" not in invite_cols:
                conn.execute(text("ALTER TABLE invite_links ADD COLUMN open_account_url VARCHAR"))
            # rev 37：软删时间，可空不回填——存量链接都没删。
            # rev 37: soft-delete timestamp, nullable, no backfill (nothing is deleted yet).
            if "deleted_at" not in invite_cols:
                conn.execute(text(f"ALTER TABLE invite_links ADD COLUMN deleted_at {datetime_type}"))
            # rev 50：链接主人（取代 invite_link_agents），回填见 _migrate_agent_attribution_rev50。
            # rev 50: link owner (replaces invite_link_agents); backfilled below.
            if "owner_user_id" not in invite_cols:
                conn.execute(text("ALTER TABLE invite_links ADD COLUMN owner_user_id VARCHAR"))
            if "owner_assigned_by" not in invite_cols:
                conn.execute(text("ALTER TABLE invite_links ADD COLUMN owner_assigned_by VARCHAR"))
            if "owner_assigned_at" not in invite_cols:
                conn.execute(text(f"ALTER TABLE invite_links ADD COLUMN owner_assigned_at {datetime_type}"))

    # rev 51：代理改会员权限，存量一律关。带 DEFAULT FALSE：rev 47 / 50 的回填直接 INSERT agent_nodes
    # 不写这一列。放在通用索引块之前（test_migration_index_order）。
    # rev 51: agents' plan right, off for everyone. DEFAULT FALSE because the rev 47 / 50
    # backfills INSERT agent_nodes without it. Kept ahead of the index block.
    if "agent_nodes" in inspector.get_table_names():
        node_cols = {c["name"] for c in inspector.get_columns("agent_nodes")}
        if "can_set_plan" not in node_cols:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE agent_nodes ADD COLUMN can_set_plan BOOLEAN DEFAULT FALSE"))
                conn.execute(text("UPDATE agent_nodes SET can_set_plan = FALSE WHERE can_set_plan IS NULL"))
        # rev 53：推荐官看直属客户报告的权限，存量一律关。/ rev 53: report-view right, off for everyone.
        if "can_view_reports" not in node_cols:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE agent_nodes ADD COLUMN can_view_reports BOOLEAN DEFAULT FALSE"))
                conn.execute(text("UPDATE agent_nodes SET can_view_reports = FALSE WHERE can_view_reports IS NULL"))

    # rev 22：公告的「弹窗展示」开关。存量公告一律不弹——这一列是新行为的入口，
    # 回填成 TRUE 等于给所有历史公告追发一轮弹窗。两张配套新表（user_notifications、
    # announcement_popup_snoozes）由 create_all 建，这里无事可做。
    # rev 22: the announcement "show as popup" switch. Existing rows are backfilled
    # to FALSE — this column gates new behaviour, and TRUE would retro-fire a popup
    # for every announcement ever published. The two companion tables
    # (user_notifications, announcement_popup_snoozes) come from create_all.
    if "announcements" in inspector.get_table_names():
        ann_cols = {c["name"] for c in inspector.get_columns("announcements")}
        if "popup" not in ann_cols:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE announcements ADD COLUMN popup BOOLEAN"))
                conn.execute(text("UPDATE announcements SET popup = FALSE WHERE popup IS NULL"))

    # rev 23：已读行记来源。这一列加进来之前，写 announcement_reads 的只有「打开
    # 详情页」一处（rev 22 的一键已读与它同一版发布，生产上还没有 read_all 行），
    # 所以存量行一律回填 'open'。反过来回填会让所有人历史上读过的公告重新具备弹窗
    # 资格——一次迁移把整批旧公告变成待弹的弹窗。
    # rev 23: record where a read row came from. Before this column, the only
    # writer was "opened the detail page" (mark-all-read shipped in rev 22 and has
    # no production rows yet), so every existing row backfills to 'open'. The other
    # way round would re-arm the popup for every announcement anyone ever read —
    # one migration turning a batch of old announcements into pending popups.
    if "announcement_reads" in inspector.get_table_names():
        read_cols = {c["name"] for c in inspector.get_columns("announcement_reads")}
        if "source" not in read_cols:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE announcement_reads ADD COLUMN source VARCHAR"))
                conn.execute(text("UPDATE announcement_reads SET source = 'open' WHERE source IS NULL"))

    # rev 63：幸运轮盘的英文名、英文说明。可空、不回填。
    # rev 63: lucky-wheel English copies. Nullable, no backfill.
    for _tbl, _cols in (("lucky_wheel_rounds", (("name_en", "VARCHAR"),)),
                        ("lucky_wheel_prizes", (("name_en", "VARCHAR"), ("description_en", "TEXT"),
                                                ("claim_hint_en", "VARCHAR")))):
        if _tbl in inspector.get_table_names():
            _have = {c["name"] for c in inspector.get_columns(_tbl)}
            with engine.begin() as conn:
                for _name, _type in _cols:
                    if _name not in _have:
                        conn.execute(text(f"ALTER TABLE {_tbl} ADD COLUMN {_name} {_type}"))

    # rev 64：到期没平的亏损单。可空、不回填（NULL = 没拍过，照旧只看已平仓的）。
    # rev 64: losers still open at a period's end. Nullable, no backfill.
    if "period_baselines" in inspector.get_table_names():
        if "open_losses" not in {c["name"] for c in inspector.get_columns("period_baselines")}:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE period_baselines ADD COLUMN open_losses TEXT"))

    # rev 31：工单消息附图。可空、不回填——NULL 就是「这条没有图」，正是存量每一行该有的
    # 状态。纯 ADD COLUMN，不重写表。
    # rev 31: ticket message images. Nullable, no backfill — NULL means "no images",
    # exactly right for every existing row. A plain ADD COLUMN, no table rewrite.
    if "ticket_replies" in inspector.get_table_names():
        reply_cols = {c["name"] for c in inspector.get_columns("ticket_replies")}
        if "images" not in reply_cols:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE ticket_replies ADD COLUMN images TEXT"))
        # rev 41：内部备注与作者角色快照。internal 加列后把 NULL 回填成 false；author_role
        # 按作者当前角色推断（rev 41 之前只有 user / admin 两种身份，推断是准的）。
        # rev 41: internal-note flag (NULL backfilled to false) and the author-role
        # snapshot, inferred from the author's current role (only user / admin existed).
        with engine.begin() as conn:
            if "internal" not in reply_cols:
                conn.execute(text("ALTER TABLE ticket_replies ADD COLUMN internal BOOLEAN"))
            if "author_role" not in reply_cols:
                conn.execute(text("ALTER TABLE ticket_replies ADD COLUMN author_role VARCHAR"))
            conn.execute(text("UPDATE ticket_replies SET internal = false WHERE internal IS NULL"))
            conn.execute(text(
                "UPDATE ticket_replies SET author_role = "
                "(SELECT CASE WHEN users.role = 'admin' THEN 'admin' ELSE 'user' END "
                "FROM users WHERE users.id = ticket_replies.author_id) "
                "WHERE author_role IS NULL"
            ))

    # rev 41：工单指派。可空、不回填（NULL = 未分配）。
    # rev 41: ticket assignee; nullable, not backfilled (NULL = unassigned).
    if "tickets" in inspector.get_table_names():
        ticket_cols = {c["name"] for c in inspector.get_columns("tickets")}
        if "assignee_id" not in ticket_cols:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE tickets ADD COLUMN assignee_id VARCHAR"))

    # rev 38：审计行的「同一次操作」编号。可空、不回填——旧行本来就分不出哪几行是同一次，
    # 读取端对 NULL 按「同操作人 + 同字段族 + 2 秒内」兜底合并。这张表此前从没补过列。
    # rev 38: the "same operation" id on audit rows. Nullable, not backfilled — old rows
    # genuinely can't be grouped, and the reader falls back to actor + field family +
    # 2 seconds for NULLs. First column ever added to this table.
    if "admin_audit_logs" in inspector.get_table_names():
        audit_cols = {c["name"] for c in inspector.get_columns("admin_audit_logs")}
        if "op_id" not in audit_cols:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE admin_audit_logs ADD COLUMN op_id VARCHAR"))

    # rev 16：勋章改制。user_badges 加 tier；旧 id 按 badges.LEGACY_BADGE_MAP 并成
    # "新 id + 档位"（同一人同一新 id 只留最高档，先删输家再改赢家——唯一约束
    # (user, badge) 在 UPDATE 时就会撞）；纪律类三枚整行删；users 的佩戴列表同步改写。
    # 只在 tier 列刚加时跑一次（守法同 rev 11 的 equipped_badges 回填）。
    # 纪律体系撤销：discipline_snapshots 表与后台参数一并删除。
    # rev 16: badge overhaul. user_badges gains tier; legacy ids fold into
    # "new id + tier" per badges.LEGACY_BADGE_MAP (one row per user and new id,
    # highest tier wins — losers are deleted before winners are rewritten, since the
    # (user, badge) unique constraint fires on UPDATE); the three discipline badges
    # are deleted outright; users' equipped lists are rewritten to match. Runs once,
    # when the tier column is first added. The discipline system is withdrawn:
    # its snapshot table and admin settings go with it.
    tables = inspector.get_table_names()
    if "user_badges" in tables:
        badge_cols = {c["name"] for c in inspector.get_columns("user_badges")}
        if "tier" not in badge_cols:
            from app.services.gamification.badges import LEGACY_BADGE_MAP, LEGACY_DROPPED
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE user_badges ADD COLUMN tier INTEGER NOT NULL DEFAULT 0"))
                rows = conn.execute(text("SELECT id, user_id, badge_id FROM user_badges")).fetchall()
                best: dict[tuple[str, str], tuple[str, int]] = {}
                losers: list[str] = []
                for rid, uid, bid in rows:
                    if bid in LEGACY_DROPPED:
                        losers.append(rid)
                        continue
                    new_id, tier = LEGACY_BADGE_MAP.get(bid, (bid, 0))
                    key = (uid, new_id)
                    cur = best.get(key)
                    if cur is None or tier > cur[1]:
                        if cur is not None:
                            losers.append(cur[0])
                        best[key] = (rid, tier)
                    else:
                        losers.append(rid)
                for rid in losers:
                    conn.execute(text("DELETE FROM user_badges WHERE id = :i"), {"i": rid})
                for (_uid, new_id), (rid, tier) in best.items():
                    conn.execute(text("UPDATE user_badges SET badge_id = :b, tier = :t WHERE id = :i"),
                                 {"b": new_id, "t": tier, "i": rid})
                urows = conn.execute(text(
                    "SELECT id, equipped_badge, equipped_badges FROM users "
                    "WHERE equipped_badge IS NOT NULL OR (equipped_badges IS NOT NULL AND equipped_badges <> '')"
                )).fetchall()
                for uid, single, multi in urows:
                    ids = [x for x in (multi or "").split(",") if x] or ([single] if single else [])
                    out: list[str] = []
                    for x in ids:
                        if x in LEGACY_DROPPED:
                            continue
                        nx = LEGACY_BADGE_MAP.get(x, (x, 0))[0]
                        if nx not in out:
                            out.append(nx)
                    conn.execute(text("UPDATE users SET equipped_badge = :s, equipped_badges = :m WHERE id = :i"),
                                 {"s": out[0] if out else None, "m": ",".join(out), "i": uid})
    if "discipline_snapshots" in tables:
        with engine.begin() as conn:
            conn.execute(text("DROP TABLE discipline_snapshots"))
    if "platform_settings" in tables:
        with engine.begin() as conn:
            conn.execute(text("DELETE FROM platform_settings WHERE key = 'discipline'"))

    # ── rev 25：MT5 票号列 int4 → int8 ────────────────────────────────────────
    #
    # 为什么非改不可：MT5 的订单号 / 成交号 / 仓位号都是 ulong，而这六列建表时用的
    # 是 SQLAlchemy 的 Integer，在 Postgres 上就是 int4，上限 2,147,483,647。券商的
    # 票号是单调增长的，越界只是时间问题。
    #
    # 越界的失败形态特别恶劣，所以值得在这里写清楚：它**不是**"存不下就截断"，而是
    # commit 时抛 DataError，也就是**交易已经在券商那边成交了、回来落库才失败**。
    # 于是订单卡在 PENDING，5 分钟后被 stale 判定改写成 FAILED「指令超时未执行」，
    # 而真仓位就挂在那里。用户看到"未执行"会重下一单 —— 仓位翻倍。平仓明细那边
    # 同理，upsert_leg 只捕 IntegrityError，DataError 会直接炸掉整批回扫。
    #
    # 只对 Postgres 执行：SQLite 的 INTEGER 本来就是 64 位动态宽度，不需要也不支持
    # 这种 ALTER。判断用 information_schema 而不是无脑 ALTER，是为了幂等 —— 已经是
    # bigint 的库重启时不该再被锁一次。
    #
    # ⚠ 运维注意：int4 → int8 在 Postgres 上**不是** binary-coercible，会重写整张表
    # 并持有 ACCESS EXCLUSIVE 锁。而本迁移是在 uvicorn bind 端口**之前**同步跑的，
    # 所以这次重启的停机时间取决于 orders / closed_trades 的行数。上线前先量一下：
    #   SELECT reltuples::bigint FROM pg_class WHERE relname IN ('orders','closed_trades');
    # 行数大到停机不可接受时，改为在维护窗口手工执行下面这几条 ALTER，再重启服务
    # （迁移是幂等的，手工执行完这里就自动跳过）。
    #
    # rev 25: widen the MT5 ticket columns from int4 to int8.
    #
    # MT5 order / deal / position ids are ulong; these six columns were created as
    # SQLAlchemy Integer, which is int4 on Postgres (max 2,147,483,647). Broker
    # tickets only ever grow, so overflow is a matter of time.
    #
    # The failure mode deserves spelling out: it does not truncate, it raises
    # DataError at commit — i.e. *after* the trade has filled at the broker. The
    # order is then stranded in PENDING, rewritten to FAILED ("command timed out,
    # never executed") by the stale sweep five minutes later, while the real
    # position sits open. A user who sees "not executed" places it again, and the
    # position doubles. Same story for close legs: upsert_leg only catches
    # IntegrityError, so a DataError takes down the whole back-fill batch.
    #
    # Postgres only: SQLite's INTEGER is already 64-bit and does not support this
    # ALTER. The information_schema check keeps it idempotent so an
    # already-migrated database is not re-locked on every restart.
    #
    # ⚠ Ops note: int4 → int8 is NOT binary-coercible on Postgres; it rewrites the
    # table under an ACCESS EXCLUSIVE lock, and this migration runs synchronously
    # *before* uvicorn binds its port. Downtime therefore scales with the row
    # counts of orders / closed_trades — measure before deploying, and if it is
    # too long, run these ALTERs by hand in a maintenance window and then restart
    # (the migration is idempotent and will skip them).
    _TICKET_COLUMNS_INT8 = (
        ("orders", "ticket"),
        ("orders", "mt5_ticket"),
        ("orders", "mt5_position"),
        ("closed_trades", "position_ticket"),
        ("closed_trades", "deal_ticket"),
        ("auto_managed_positions", "position_ticket"),
    )
    if is_postgres:
        for _table, _column in _TICKET_COLUMNS_INT8:
            if _table not in tables:
                continue
            with engine.begin() as conn:
                current = conn.execute(
                    text(
                        "SELECT data_type FROM information_schema.columns "
                        "WHERE table_name = :t AND column_name = :c"
                    ),
                    {"t": _table, "c": _column},
                ).scalar()
                # 已是 bigint（或列不存在，交给别处补）就跳过 / already bigint, or no
                # such column (added elsewhere): nothing to do.
                if current != "integer":
                    continue
                conn.execute(text(f"ALTER TABLE {_table} ALTER COLUMN {_column} TYPE BIGINT"))

    # ── 统一索引块 ────────────────────────────────────────────────────────────
    # create_all 只给**新建**的表建索引，已存在的表不会补，所以这些要手工建。
    #
    # 全部索引集中放在这里、排在上面所有补列之后，是一条结构性约束，不是排版偏好：
    # 只要索引整体位于补列之后，任何一条索引都不可能引用到"还没补上的列"，这类
    # bug 就写不出来了。反过来的代价是实打实的——建索引若跑在补列之前，旧库上会以
    # "no such column" 直接打断整段迁移，而迁移是在 uvicorn bind 端口之前同步跑的，
    # 线上等价于服务器起不来，且**只在还原旧备份/旧快照时才发作**（已迁移过的库走
    # 版本号快速通道，根本不执行到这里），偏偏那是最不该出事的时刻。
    #
    # 这个坑踩过三次：users.invite_code（commit e4bc076）、signals.result 与
    # strategy_signals.result（后两条一度被标为"已知例外、另行跟踪"，实际一直没修）。
    # 靠注释提醒挡不住第四次，所以 tests/test_migration_index_order.py 里有一条
    # 结构性断言直接对源码检查这个顺序——往上面任何位置塞 CREATE INDEX 都会让它失败。
    #
    # ── The single index block ───────────────────────────────────────────────
    # create_all only builds indexes for tables it creates, so pre-existing
    # tables need these by hand.
    #
    # Keeping every index here, after every ADD COLUMN above, is a structural
    # constraint rather than a formatting preference: with index creation wholly
    # after column addition, no index can reference a column that hasn't been
    # added yet, and the bug class becomes unwritable. The cost of the inverse is
    # concrete — an index created before its column aborts the entire migration
    # on an old database with "no such column", and since the migration runs
    # synchronously before uvicorn binds its port, that is a server that never
    # comes up. It fires *only* when restoring an old backup or snapshot (already
    # migrated databases take the schema_rev fast path and never reach here),
    # which is precisely the worst moment for it.
    #
    # This has bitten three times: users.invite_code (commit e4bc076), plus
    # signals.result and strategy_signals.result — the latter two were labelled a
    # "known exception, tracked separately" and then simply never fixed. Comments
    # did not prevent the third, so tests/test_migration_index_order.py asserts
    # the ordering against the source directly: adding a CREATE INDEX anywhere
    # above will fail it.
    with engine.begin() as conn:
        conn.execute(text("CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status)"))
        # rev 18：public_id 唯一索引。旧表 ADD COLUMN 时带不上 UNIQUE，所以在这里补。
        # rev 18: unique index on public_id — ADD COLUMN can't carry UNIQUE on an
        # existing table, so it is added here.
        conn.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS uq_users_public_id ON users(public_id)"))
        # rev 19：昵称唯一。建在归一后的 nickname_key 上，同款「ADD COLUMN 带不上
        # UNIQUE」的原因所以放这里。NULL 不参与唯一性（SQLite 与 Postgres 一致），
        # 未设昵称的人不会互撞。上面的消歧回填保证了这条建得起来。
        # rev 19: nickname uniqueness, on the normalized key, added here for the
        # same "ADD COLUMN can't carry UNIQUE" reason. NULLs don't participate in
        # uniqueness on either backend, so users without a nickname never clash.
        # The de-duplication backfill above is what lets this CREATE succeed.
        conn.execute(text(
            "CREATE UNIQUE INDEX IF NOT EXISTS uq_users_nickname_key ON users(nickname_key)"))
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_signals_status_expire ON signals(status, expire_at)"
        ))
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_strategy_watch_symbol_interval "
            "ON strategy_watch(symbol, interval)"
        ))
        # 离线检测每 2 秒按 last_heartbeat 过滤一次在线账号（见 bridge.py 的
        # offline_monitor_loop）。没有这条索引，那个查询就是每 2 秒一次全表扫描，
        # 扫描量随注册用户数增长——而其中绝大多数账号并不在线。
        # The offline monitor filters live accounts by last_heartbeat every two
        # seconds (see offline_monitor_loop in bridge.py). Without this index that
        # query is a full table scan 30 times a minute, growing with the registered
        # user count — while almost none of those accounts are actually online.
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_mt5_accounts_heartbeat "
            "ON mt5_accounts(last_heartbeat)"
        ))
        # 以下三条建在本函数补出来的列上，正是上面说的那类——必须留在这里。
        # These three sit on columns this function adds; they are exactly the case
        # described above and must stay in this block.
        #
        # 判定扫描按 (symbol, result) / (strategy_id, result) 找待判定信号；
        # 邀请注册人数按 invite_code 分组（admin 列表每次刷新都查）。
        # Resolution scans find pending signals by (symbol, result) and
        # (strategy_id, result); the admin list groups signups by invite_code.
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_signals_symbol_result ON signals(symbol, result)"
        ))
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_strategy_signals_strategy_result "
            "ON strategy_signals(strategy_id, result)"
        ))
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_users_invite_code ON users(invite_code)"
        ))
        # rev 40：注册查重 / 试用防别名按规范邮箱查。名字与模型 index=True 生成的一致，
        # 新库 create_all 建过的这里 IF NOT EXISTS 跳过。**不唯一**（见 CURRENT_SCHEMA_REV）。
        # rev 40: canonical-email lookups; same name create_all uses for index=True,
        # so a fresh database skips it. Not unique (see CURRENT_SCHEMA_REV).
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS ix_users_email_canonical ON users(email_canonical)"
        ))
        # rev 10 游戏化索引：胜率/连续活跃统计按 (user_id, closed_at) 与
        # (mt5_login, closed_at) 扫 closed_trades；升级条件之一按
        # (user_id, status, created_at) 扫 orders。
        # rev 10 gamification indexes: win-rate/streak stats scan closed_trades
        # by (user_id, closed_at) and (mt5_login, closed_at); one upgrade
        # condition scans orders by (user_id, status, created_at).
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_closed_trades_user_closed "
            "ON closed_trades(user_id, closed_at)"
        ))
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_closed_trades_login_closed "
            "ON closed_trades(mt5_login, closed_at)"
        ))
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_orders_user_status_created "
            "ON orders(user_id, status, created_at)"
        ))
        # rev 29：信号按时间取数的两条索引（见 CURRENT_SCHEMA_REV 处的说明）。第二条
        # 建在本函数补出来的 signals.source 上，所以同样必须留在这个块里。
        # rev 29: the two time-ordered signal indexes; the second sits on
        # signals.source, a column this function adds, so it belongs here too.
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_signals_created_at ON signals(created_at)"
        ))
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_signals_source_created "
            "ON signals(source, created_at)"
        ))
        # rev 35：管理端按比赛查推广链接（比赛页「本场推广链接」、漏斗表）。列由本函数
        # 补出，所以同样必须留在这个块里。
        # rev 35: admin looks up promo links by competition; the column is added by
        # this function, so the index belongs in this block.
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_invite_links_competition "
            "ON invite_links(competition_id)"
        ))
        # rev 50：按主人查链接、按归属代理查客户（代理页每次打开都要）。名字与模型 index=True
        # 生成的一致，新库 create_all 建过的这里跳过。
        # rev 50: links by owner, customers by owning agent; names match the
        # model's index=True so a fresh database skips them.
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS ix_invite_links_owner_user_id ON invite_links(owner_user_id)"
        ))
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS ix_users_agent_user_id ON users(agent_user_id)"
        ))
        # rev 38：管理后台「操作日志」按 (created_at, id) 倒序游标翻页，三张源表各一条
        # （没有它们就是全表扫描 + 排序）。created_at 写入后不再变，不影响 orders 那 99%
        # 的 HOT 更新。三张表都不大（约 1.2 万 / 6.5 千 / 1 千行），普通 CREATE INDEX 亚秒级，
        # 理由同 rev 29 不用 CONCURRENTLY。
        # rev 38: the admin activity log pages each source newest-first by
        # (created_at, id); without these it is a full scan + sort. created_at never
        # changes after insert, so orders keeps its ~99% HOT updates. All three tables
        # are small (~12k / 6.5k / 1k rows): a plain CREATE INDEX is sub-second, and
        # CONCURRENTLY is skipped for the same reasons as rev 29.
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_orders_created_id ON orders(created_at, id)"
        ))
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_closed_trades_created_id "
            "ON closed_trades(created_at, id)"
        ))
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created_id "
            "ON admin_audit_logs(created_at, id)"
        ))
        # rev 41：客服工单队列按 (assignee_id, status) 筛。列由本函数补出，所以留在这个块里。
        # rev 41: the support queue filters tickets by (assignee_id, status); the
        # column is added by this function, so the index lives in this block.
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_tickets_assignee_status ON tickets(assignee_id, status)"
        ))
        # rev 62：每张工单最新一条回复。放最后，挡写入的时间最短。
        # rev 62: newest reply per ticket. Last in the block, to hold its lock the shortest.
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS idx_ticket_replies_ticket_created "
            "ON ticket_replies(ticket_id, created_at DESC)"
        ))

    _drop_redundant_candle_index(is_postgres)

    # rev 40：规范邮箱回填（列在上面的 users 段补出）。/ canonical-email backfill.
    _backfill_email_canonical()

    # rev 46：幸运轮盘 v2，5 张 lucky 表按新结构重建（清空）。只在库里版本 < 46 时跑。
    # rev 46: lucky wheel v2 — rebuild the 5 lucky tables empty. Only when the stored revision < 46.
    _reset_lucky_wheel_rev46(applied, is_postgres, inspector)

    # rev 54：财经日历红色数据提醒——alert_sent_at 列 + 已存白名单补进 econ_alert。
    # rev 54: red-release alerts — alert_sent_at column + econ_alert added to stored whitelists.
    _migrate_econ_alerts_rev54(applied, datetime_type, inspector)

    # rev 47：代理层级——链接唯一代理的索引 + 存量代理回填一级节点。
    # rev 47: agent hierarchy — one-agent-per-link index + top-level nodes for existing agents.
    _migrate_agent_tree_rev47()
    # rev 50：来源与归属拆开——链接主人、客户归属代理的回填与体检。
    # rev 50: source vs owner split — backfill link owners and customers' agents.
    _migrate_agent_attribution_rev50()

    # rev 42：跟进「联系不上」仍算进行中 + 重建部分唯一索引 + 清空默认期限。
    # rev 42: unreachable follow-ups stay active; rebuild the partial unique index; clear deadlines.
    _migrate_follow_ups_rev42()
    # rev 43：converted / no_interest 也只是标签。/ rev 43: these are labels too.
    _migrate_follow_ups_rev43()

    # rev 41：存量用户的转化回填（register / verified / paid / mt5_real）。失败只告警。
    # rev 41: conversion backfill for existing users; failures only warn.
    _backfill_conversions()

    # rev 38：操作日志的历史补录。放在所有补列之后（它读 mt5_accounts 的撤销列与 orders）。
    # rev 38: activity-log backfill; after every column-add since it reads the
    # mt5_accounts revocation columns and orders.
    _backfill_activity_events()

    if is_postgres:
        _enable_rls()

    # 全部步骤跑完才记版本号：中途抛异常就不写，下次启动会重跑（所有步骤幂等）。
    # Only recorded after every step succeeded: an exception midway leaves the marker
    # untouched so the next boot retries (every step is idempotent).
    _write_schema_rev(CURRENT_SCHEMA_REV)
    logger.info("列迁移完成，schema_rev=%d", CURRENT_SCHEMA_REV)


def _enable_rls() -> None:
    """给 public 里还没开行级权限（RLS）的表都打开，不建任何策略 = 其他角色一行也看不到、改不了。

    Supabase 自带的公开接口（anon / authenticated 两个角色）能不能碰这些表，以前只靠「没有授权」
    这一道；哪天误把授权加回去，61 张没开 RLS 的表会整张露出去。开了以后要授权和策略都有才读得到。
    后端用表的所有者连接，所有者和带 BYPASSRLS 的角色（service_role、只读工具账号）不受影响；
    不用 FORCE。每次升版本都会跑，新加的表自动补上。

    只动自己拥有的表：别人的表开了以后后端自己会读不到数据。单张表失败（等锁超时等）也只告警，不挡启动，下次升版本再补。

    Turn on row-level security, with no policies, for every public table that lacks it. Until now only
    the absence of grants kept Supabase's public API roles out; one careless GRANT would have exposed
    whole tables. The backend connects as the owner, which (like BYPASSRLS roles) is unaffected; no
    FORCE. Runs on every revision bump, so new tables are covered. Only tables this role owns are
    touched, and a failure on one table is a warning, never a failed boot."""
    with engine.connect() as conn:
        names = [r[0] for r in conn.execute(text(
            "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
            "WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity "
            "AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) ORDER BY 1"))]
    done = 0
    for name in names:
        quoted = '"' + name.replace('"', '""') + '"'
        try:
            with engine.begin() as conn:
                conn.execute(text("SET LOCAL lock_timeout = '3s'"))
                conn.execute(text(f"ALTER TABLE public.{quoted} ENABLE ROW LEVEL SECURITY"))
            done += 1
        except Exception:  # noqa: BLE001
            logger.warning("开启行级权限失败，跳过: %s", name, exc_info=True)
    if names:
        logger.info("行级权限（RLS）已开启 %d / %d 张表", done, len(names))


# 按外键依赖顺序：先删引用别人的表。/ FK order: referencing tables first.
_LUCKY_TABLES_REV46 = ("lucky_draws", "lucky_tickets", "lucky_ticket_batches", "lucky_wheel_prizes",
                       "lucky_wheel_rounds")


def _reset_lucky_wheel_rev46(applied: int | None, is_postgres: bool, insp=None) -> None:
    """rev 46：把幸运轮盘 5 张表 DROP 掉再按新模型建一遍（空表），并删掉废弃的全站开关那一行。

    为什么整表重建而不是 ADD COLUMN：v2 给奖项加了非空的 round_id、给期加了非空的 name，旧行没有
    合理的值可回填；而线上只有当天的测试数据，用户已同意清空。为什么要在这里显式建表：init_db 里
    create_all 先于本函数执行，那时旧表还在，create_all 会跳过它们——不在这里重建，升级后就是
    「表被删了、没人再建」或者「旧结构还在」。

    触发条件（2026-12-01 起）：库里的 lucky_wheel_prizes 确实还是旧结构（没有 round_id），与版本号
    无关——旧结构在 v2 下根本不能用；结构已是新的就绝不清表，哪怕版本号 < 46（版本行丢失 / 被改小），
    免得把 v2 的正式数据当成旧数据清掉。版本 < 46 而结构已新时只删废弃开关行。

    Postgres 上 DDL 是事务性的：DROP、DELETE、CREATE 在同一个事务里，中途失败整体回滚、版本号不写，
    下次启动重来。DROP 用 CASCADE（库里若有手工加的视图 / 外键也一并处理）；SQLite 没有 CASCADE 关键字，
    按依赖顺序逐张删即可。

    rev 46: drop the 5 lucky-wheel tables, rebuild them empty from the new models, and delete the
    retired site-wide switch row.

    Why rebuild rather than ADD COLUMN: v2 adds a NOT NULL round_id to prizes and a NOT NULL name to
    rounds, which old rows have no sensible value for; production only holds the day's test data and
    the user agreed to wipe it. Why create explicitly here: init_db runs create_all before this
    function, while the old tables still exist, so create_all skips them — without rebuilding here the
    upgrade would leave either dropped tables nobody recreates or the old structure in place.

    Trigger (since 2026-12-01): lucky_wheel_prizes still has the old structure (no round_id),
    regardless of the revision. With the new structure the tables are never wiped, even when the
    revision reads < 46 (lost or lowered row), so real v2 data is never mistaken for old data; only
    the retired switch row is deleted then.

    On Postgres DDL is transactional: DROP, DELETE and CREATE share one transaction, so a failure
    midway rolls everything back, the revision isn't written and the next boot retries. DROP uses
    CASCADE (covering any hand-made view / FK); SQLite has no CASCADE keyword, and dropping in
    dependency order is enough there.
    """
    from app import models

    # 复用 _migrate_columns 开头那个 inspector（前面的步骤不碰 lucky 表，它的快照对这几张表仍准确）
    # Reuse _migrate_columns' inspector (earlier steps never touch the lucky tables, so its snapshot holds)
    insp = insp if insp is not None else inspect(engine)
    names = set(insp.get_table_names())
    legacy = ("lucky_wheel_prizes" in names
              and "round_id" not in {c["name"] for c in insp.get_columns("lucky_wheel_prizes")})
    # 2026-12-01 审计：破坏性重建只在「旧结构确实还在」时做。以前 applied < 46 单独就够触发——
    # 版本号行被误删 / 被手工改小（或从旧快照恢复了 platform_settings 而表是新的）时，会把 v2 的
    # 正式数据当旧数据清掉。版本号只决定「要不要顺手删掉废弃开关行」这种无害清理。
    # Audit 2026-12-01: the destructive rebuild now requires the legacy structure to actually
    # be present. applied < 46 alone used to suffice, so a lost / hand-lowered revision row (or
    # platform_settings restored from an old dump onto new tables) would wipe real v2 data. The
    # revision now only gates the harmless retired-switch cleanup.
    if not legacy:
        if applied is not None and applied < 46 and "platform_settings" in names:
            with engine.begin() as conn:
                conn.execute(text("DELETE FROM platform_settings WHERE key = 'lucky_wheel_visible'"))
        return
    tables = [models.LuckyRound.__table__, models.LuckyPrize.__table__, models.LuckyTicketBatch.__table__,
              models.LuckyTicket.__table__, models.LuckyDraw.__table__]
    cascade = " CASCADE" if is_postgres else ""
    with engine.begin() as conn:
        for t in _LUCKY_TABLES_REV46:
            conn.execute(text(f"DROP TABLE IF EXISTS {t}{cascade}"))
        if "platform_settings" in names:
            conn.execute(text("DELETE FROM platform_settings WHERE key = 'lucky_wheel_visible'"))
        Base.metadata.create_all(bind=conn, tables=tables)
    logger.info("rev 46：幸运轮盘 5 张表已按新结构重建（清空），全站开关行已删除")


def _migrate_econ_alerts_rev54(applied: int | None, datetime_type: str, insp=None) -> None:
    """rev 54：① econ_releases 加 alert_sent_at（幂等，看列在不在）；② 通知偏好里已经存过事件白名单
    （event_types 非 NULL）的行补进 econ_alert——这个事件默认开，而白名单语义下「没写」等于关。
    ② 只在库里版本 < 54 时跑一次：之后用户自己关掉的不能被下次启动又打开。NULL 行不动（本来就等于全开）。
    rev 54: ① econ_releases.alert_sent_at (idempotent, by column presence); ② append econ_alert to stored
    (non-NULL) event whitelists — the event is on by default and "absent" means off in a whitelist. ② runs
    once, only when the stored rev < 54, so a later opt-out is never re-enabled. NULL rows already mean all-on."""
    import json as _json

    insp = insp if insp is not None else inspect(engine)
    names = set(insp.get_table_names())
    if "econ_releases" in names and "alert_sent_at" not in {c["name"] for c in insp.get_columns("econ_releases")}:
        with engine.begin() as conn:
            conn.execute(text(f"ALTER TABLE econ_releases ADD COLUMN alert_sent_at {datetime_type}"))
    if applied is None or applied >= 54 or "notification_prefs" not in names:
        return
    changed = 0
    with engine.begin() as conn:
        rows = conn.execute(text("SELECT id, event_types FROM notification_prefs WHERE event_types IS NOT NULL")).all()
        for pid, raw in rows:
            try:
                events = _json.loads(raw)
            except (ValueError, TypeError):
                continue
            if not isinstance(events, list) or "econ_alert" in events:
                continue
            conn.execute(text("UPDATE notification_prefs SET event_types = :v WHERE id = :id"),
                         {"v": _json.dumps(events + ["econ_alert"], ensure_ascii=False), "id": pid})
            changed += 1
    logger.info("rev 54：%d 行通知偏好补进 econ_alert", changed)


def _migrate_follow_ups_rev42() -> None:
    """rev 42：「联系不上」的跟进恢复为进行中、清空进行中跟进的期限、按新状态集重建部分唯一索引。

    先恢复再建索引：恢复时跳过同一用户已有进行中跟进的行（每个用户最多恢复最新一条），
    保证新索引一定建得出来。幂等：重跑时已恢复的行 closed_at 为空，不会再挑中。
    rev 42: reopen follow-ups closed as unreachable, clear deadlines on active ones,
    and rebuild the partial unique index for the new active set. Rows are reopened
    first, skipping users who already have an active one (newest wins), so the index
    always builds. Idempotent.
    """
    active = "('pending','contacted','interested','unreachable')"
    with engine.begin() as conn:
        rows = conn.execute(text(
            "SELECT id, user_id FROM follow_ups WHERE status = 'unreachable' AND closed_at IS NOT NULL "
            "ORDER BY created_at DESC"
        )).fetchall()
        busy = {r[0] for r in conn.execute(text(
            "SELECT user_id FROM follow_ups WHERE status IN ('pending','contacted','interested') "
            "OR (status = 'unreachable' AND closed_at IS NULL)"
        ))}
        reopened = 0
        for fu_id, user_id in rows:
            if user_id in busy:
                conn.execute(text("UPDATE follow_ups SET status = 'no_interest' WHERE id = :id"), {"id": fu_id})
                continue
            conn.execute(text("UPDATE follow_ups SET closed_at = NULL WHERE id = :id"), {"id": fu_id})
            busy.add(user_id)
            reopened += 1
        conn.execute(text(f"UPDATE follow_ups SET expires_at = NULL WHERE status IN {active}"))
        conn.execute(text("DROP INDEX IF EXISTS uq_follow_ups_active_user"))
        conn.execute(text(
            f"CREATE UNIQUE INDEX uq_follow_ups_active_user ON follow_ups(user_id) WHERE status IN {active}"
        ))
    if reopened:
        logger.info("rev 42：恢复「联系不上」跟进 %d 条 / reopened %d unreachable follow-ups", reopened, reopened)


def _migrate_follow_ups_rev43() -> None:
    """rev 43：converted / no_interest 改为进行中的标签。恢复被它们关掉的跟进（每个用户最多一条，
    最新的优先；用户已要求勿扰或已有进行中跟进的改成 revoked），再按新状态集重建部分唯一索引。幂等。
    rev 43: converted / no_interest become active labels. Reopen follow-ups they closed (one per
    user, newest first; do-not-contact users or users with an active one get revoked), then
    rebuild the partial unique index. Idempotent.
    """
    active = "('pending','contacted','interested','converted','no_interest','unreachable')"
    with engine.begin() as conn:
        rows = conn.execute(text(
            "SELECT f.id, f.user_id, u.do_not_contact_at FROM follow_ups f JOIN users u ON u.id = f.user_id "
            "WHERE f.status IN ('converted','no_interest') AND f.closed_at IS NOT NULL ORDER BY f.created_at DESC"
        )).fetchall()
        busy = {r[0] for r in conn.execute(text(
            "SELECT user_id FROM follow_ups WHERE closed_at IS NULL AND status IN " + active
        ))}
        for fu_id, user_id, dnc in rows:
            if dnc is not None or user_id in busy:
                conn.execute(text("UPDATE follow_ups SET status = 'revoked' WHERE id = :id"), {"id": fu_id})
                continue
            conn.execute(text("UPDATE follow_ups SET closed_at = NULL WHERE id = :id"), {"id": fu_id})
            busy.add(user_id)
        conn.execute(text("DROP INDEX IF EXISTS uq_follow_ups_active_user"))
        conn.execute(text(
            "CREATE UNIQUE INDEX uq_follow_ups_active_user ON follow_ups(user_id) WHERE status IN " + active
        ))


def _drop_redundant_candle_index(is_postgres: bool) -> None:
    """rev 29：删掉与唯一约束同列的冗余 K 线索引。幂等（IF EXISTS）。

    Postgres 上用**自动提交**连接跑 DROP INDEX CONCURRENTLY：CONCURRENTLY 不能在
    事务里执行，而普通 DROP INDEX 要拿 candles 的 ACCESS EXCLUSIVE 锁——candles 是
    EA 持续写入的最大表，排在一个长查询后面等锁时会连带挡住后面所有 K 线读写。
    CONCURRENTLY 只等已有事务结束，不挡新请求。

    失败（锁等不到、权限、连接池不支持等）只记警告、不抛：这条索引是冗余的，多留
    着只是写入稍慢，绝不值得为它让服务起不来（迁移跑在 uvicorn bind 端口之前）。
    这种情况下 schema_rev 照样会写成 29，之后不会再自动重试，需要时手工执行：
        DROP INDEX CONCURRENTLY IF EXISTS idx_candle_symbol_interval_t;

    rev 29: drop the candle index that duplicates the unique constraint. On
    Postgres this runs as DROP INDEX CONCURRENTLY on an autocommit connection
    (CONCURRENTLY can't run inside a transaction, and a plain DROP takes an
    ACCESS EXCLUSIVE lock on the busiest table). A failure only logs — the
    index is redundant, never worth a server that won't start; the statement
    above can be run by hand.
    """
    try:
        if is_postgres:
            with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
                conn.execute(text("DROP INDEX CONCURRENTLY IF EXISTS idx_candle_symbol_interval_t"))
        else:
            with engine.begin() as conn:
                conn.execute(text("DROP INDEX IF EXISTS idx_candle_symbol_interval_t"))
    except Exception:
        logger.warning(
            "rev 29：删除冗余索引 idx_candle_symbol_interval_t 失败（不影响启动，可稍后手工执行 "
            "DROP INDEX CONCURRENTLY IF EXISTS idx_candle_symbol_interval_t）",
            exc_info=True,
        )


def _backfill_email_canonical() -> None:
    """rev 40：给 email_canonical 为 NULL 的存量用户算好规范邮箱。幂等、可重跑。

    规范化规则（去 "+标签"、Gmail 去点）用 SQL 写不出可移植的版本，所以在 Python 里
    逐行算，只挑 NULL 的行（新建的行由 User 模型的 validates 当场填好，不会是 NULL）。
    users 表是几千行的量级，一次 SELECT + 一批 executemany UPDATE，亚秒级。
    rev 40: fill email_canonical for existing rows that lack it. Idempotent. The
    normalisation isn't portable SQL, so it runs in Python over the NULL rows only
    (new rows are filled by the User model's validator)."""
    from app.services.email_domains import canonical_email

    with engine.begin() as conn:
        rows = conn.execute(text(
            "SELECT id, email FROM users WHERE email_canonical IS NULL AND email IS NOT NULL"
        )).fetchall()
        if not rows:
            return
        conn.execute(
            text("UPDATE users SET email_canonical = :c WHERE id = :id"),
            [{"c": canonical_email(email), "id": uid} for uid, email in rows],
        )
    logger.info("rev 40：规范邮箱回填 %d 行", len(rows))


def _migrate_agent_tree_rev47() -> None:
    """rev 47：代理层级的两步存量处理。幂等、可重跑。

    ① invite_link_agents(link_id) 唯一索引。建之前先查有没有一条链接挂了多个代理：有就
       跳过建索引、只告警——上线前已人工清理成一链一代理，但万一漏了一条，宁可少一道约束
       也不能让启动失败（应用层 assign_agent 照样拒绝第二个代理）。
    ② 每个持有链接、还没有节点的代理补一个一级节点（parent 为空、depth 1）：rev 47 之前的
       代理全是管理员任命的，正好就是一级。

    rev 47: (1) the one-agent-per-link unique index, skipped with a warning if any
    link still has several agents (the app layer rejects a second agent anyway);
    (2) a top-level node for every link holder that lacks one — every pre-47
    agent was appointed by an admin, i.e. top level.
    """
    import uuid as _uuid_mod

    with engine.begin() as conn:
        dup = conn.execute(text(
            "SELECT link_id FROM invite_link_agents GROUP BY link_id HAVING COUNT(*) > 1 LIMIT 1"
        )).first()
        if dup is None:
            conn.execute(text(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_invite_link_agents_link "
                "ON invite_link_agents(link_id)"
            ))
        else:
            logger.warning(
                "rev 47：invite_link_agents 里仍有一条链接挂多个代理（%s），跳过唯一索引 / "
                "a link still has several agents; unique index skipped", dup[0],
            )
        rows = conn.execute(text(
            "SELECT DISTINCT a.user_id FROM invite_link_agents a "
            "WHERE NOT EXISTS (SELECT 1 FROM agent_nodes n WHERE n.user_id = a.user_id)"
        )).fetchall()
        if rows:
            conn.execute(
                text(
                    "INSERT INTO agent_nodes (id, user_id, parent_user_id, depth, created_at) "
                    "VALUES (:id, :uid, NULL, 1, CURRENT_TIMESTAMP)"
                ),
                [{"id": str(_uuid_mod.uuid4()), "uid": uid} for (uid,) in rows],
            )
    logger.info("rev 47：代理层级迁移完成，回填一级节点 %d 个", len(rows))


def _migrate_agent_attribution_rev50() -> None:
    """rev 50：来源与归属拆开后的存量处理（设计 2026-10-27 §10）。幂等、可重跑，只补空值。

    ① 链接主人：invite_link_agents 每行搬进 invite_links.owner_*（rev 47 起一条链接一行；万一
       有一条挂了多行就跳过这条并告警）。比赛推广链接不搬。
    ② 软删链接丢掉的主人：rev 37–49 软删链接时把代理行一起删了，那批客户就从代理树上「消失」。
       从审计里找这条链接最后一条 invite:{code}:agent 记录，是 assigned 且那人仍是代理就回填。
    ③ 体检：持有链接却没有节点的人补一个一级节点；节点的 depth 按实际父子关系重算，父节点
       不存在的改成一级。都只告警，不挡启动。
    ④ 普通客户（没有节点的人）的归属代理 = 他来源链接（含软删）的主人。代理本人不回填。

    rev 50 backfill, idempotent and fill-only: (1) link owners from
    invite_link_agents; (2) owners of soft-deleted links recovered from the last
    invite:{code}:agent audit row when that user is still an agent; (3) health:
    a top node for any owner without one, depths recomputed from parent links;
    (4) each non-agent's owning agent = the owner of their source link.
    """
    import uuid as _uuid_mod

    with engine.begin() as conn:
        # ① 链接主人 / link owners
        rows = conn.execute(text(
            "SELECT a.link_id, a.user_id, a.assigned_by, a.created_at FROM invite_link_agents a "
            "JOIN invite_links l ON l.id = a.link_id "
            "WHERE l.owner_user_id IS NULL AND l.competition_id IS NULL "
            "ORDER BY a.created_at"
        )).fetchall()
        by_link: dict[str, list] = {}
        for r in rows:
            by_link.setdefault(r[0], []).append(r)
        moved = 0
        for link_id, owners in by_link.items():
            if len(owners) > 1:
                logger.warning("rev 50：链接 %s 挂了 %d 个代理，主人不回填 / several agents on one link",
                               link_id, len(owners))
                continue
            _lid, uid, by, at = owners[0]
            conn.execute(
                text("UPDATE invite_links SET owner_user_id = :u, owner_assigned_by = :b, "
                     "owner_assigned_at = :t WHERE id = :id"),
                {"u": uid, "b": by, "t": at, "id": link_id},
            )
            moved += 1

        # ② 软删链接找回主人 / recover owners of soft-deleted links
        node_ids = {uid for (uid,) in conn.execute(text("SELECT user_id FROM agent_nodes")).fetchall()}
        orphans = conn.execute(text(
            "SELECT id, code FROM invite_links WHERE deleted_at IS NOT NULL "
            "AND owner_user_id IS NULL AND competition_id IS NULL"
        )).fetchall()
        recovered = lost = 0
        for link_id, code in orphans:
            last = conn.execute(
                text("SELECT target_user_id, new_value FROM admin_audit_logs WHERE field = :f "
                     "ORDER BY created_at DESC, id DESC LIMIT 1"),
                {"f": f"invite:{code}:agent"},
            ).first()
            if last is None:
                continue
            if last[1] == "assigned" and last[0] in node_ids:
                conn.execute(text("UPDATE invite_links SET owner_user_id = :u WHERE id = :id"),
                             {"u": last[0], "id": link_id})
                recovered += 1
            elif last[1] == "assigned":
                lost += 1

        # ③ 体检 / health check
        owners_without_node = [
            uid for (uid,) in conn.execute(text(
                "SELECT DISTINCT owner_user_id FROM invite_links WHERE owner_user_id IS NOT NULL"
            )).fetchall()
            if uid not in node_ids
        ]
        for uid in owners_without_node:
            conn.execute(
                text("INSERT INTO agent_nodes (id, user_id, parent_user_id, depth, created_at) "
                     "VALUES (:id, :uid, NULL, 1, CURRENT_TIMESTAMP)"),
                {"id": str(_uuid_mod.uuid4()), "uid": uid},
            )
        if owners_without_node:
            logger.warning("rev 50：%d 个链接主人没有节点，已补成一级代理", len(owners_without_node))
        nodes = conn.execute(text("SELECT user_id, parent_user_id, depth FROM agent_nodes")).fetchall()
        parent_of = {uid: p for uid, p, _d in nodes}
        stored = {uid: d for uid, _p, d in nodes}
        fixed = 0
        for uid in parent_of:
            depth, cur, seen = 1, uid, {uid}
            while parent_of.get(cur) in parent_of and parent_of[cur] not in seen:
                cur = parent_of[cur]
                seen.add(cur)
                depth += 1
            dangling = parent_of[uid] is not None and parent_of[uid] not in parent_of
            if dangling or stored[uid] != depth:
                conn.execute(
                    text("UPDATE agent_nodes SET depth = :d, parent_user_id = :p WHERE user_id = :u"),
                    {"d": 1 if dangling else depth, "p": None if dangling else parent_of[uid], "u": uid},
                )
                fixed += 1
        if fixed:
            logger.warning("rev 50：%d 个代理节点的层级与父子关系不符，已按实际重算", fixed)

        # ④ 客户归属 / customers' owning agent
        result = conn.execute(text(
            "UPDATE users SET agent_user_id = ("
            "  SELECT l.owner_user_id FROM invite_links l WHERE l.code = users.invite_code"
            ") WHERE agent_user_id IS NULL AND invite_code IS NOT NULL "
            "AND NOT EXISTS (SELECT 1 FROM agent_nodes n WHERE n.user_id = users.id) "
            "AND EXISTS (SELECT 1 FROM invite_links l WHERE l.code = users.invite_code "
            "            AND l.owner_user_id IS NOT NULL)"
        ))
    logger.info(
        "rev 50：链接主人搬迁 %d 条，软删链接找回主人 %d 条（%d 条原主人已不是代理），客户归属回填 %d 人",
        moved, recovered, lost, result.rowcount,
    )


def _backfill_conversions() -> None:
    """rev 41：给存量用户补 conversions（credited_to 为空）。幂等，失败只告警、不挡启动。
    rev 41: backfill conversions for existing users; idempotent, warns on failure."""
    try:
        from app.services.conversions import backfill_conversions

        counts = backfill_conversions(engine)
        logger.info("rev 41：转化回填 %s", counts)
    except Exception:
        logger.warning("rev 41：转化回填失败，已跳过 / conversion backfill failed", exc_info=True)


def _backfill_activity_events() -> None:
    """rev 38：给操作日志补三类历史事件（设计 §3.5）。幂等、可重跑。

    具体补什么、去重键怎么拼都在 services/activity_log.backfill_activity_events——键必须与
    运行时埋点逐字相同，放在一处才不会两边各改各的。这里只负责「失败不挡启动」：补录
    只是让日志页在上线当天就有历史可看，没补上不影响任何业务；而迁移跑在 uvicorn bind
    端口之前，为它让服务起不来不值得。失败时 schema_rev 照样写成 38、之后不会自动重试；
    需要时把库里的 schema_rev 调回 37 重启即可重跑（全部 ON CONFLICT DO NOTHING）。

    rev 38: backfill three kinds of historical activity-log events (design §3.5).
    Idempotent and re-runnable. What gets backfilled and how the dedupe keys are
    built live in services/activity_log.backfill_activity_events, because the keys
    must match the runtime hooks character for character. This wrapper only makes a
    failure non-fatal: the backfill merely gives the log page some history on day
    one, while the migration runs before uvicorn binds its port. On failure
    schema_rev is still recorded and the backfill is not retried automatically;
    set schema_rev back to 37 and restart to re-run it (everything is ON CONFLICT
    DO NOTHING).
    """
    try:
        from app.services.activity_log import backfill_activity_events

        counts = backfill_activity_events(engine)
        if any(counts.values()):
            logger.info("rev 38：操作日志补录 %s", counts)
    except Exception:
        logger.warning(
            "rev 38：操作日志历史补录失败（不影响启动；需要时把 schema_rev 调回 37 重启重跑）",
            exc_info=True,
        )


def _disable_legacy_strategies() -> None:
    """把 rules 不符合新条件结构的策略停用（幂等）。

    旧 AST 交给新引擎不会报错，只会对每根 bar 返回 None——策略看着是启用的却
    永远不触发。静默失效比停用更坏：用户不会去检查一条"正常启用"的策略。停用
    后用户在页面上能看到它被停了，重新配置一次即可。这里不尝试自动转换：旧 AST
    的表达能力（嵌套分组、任意操作数、多周期引用）超出新结构，任何自动映射都
    只能是猜测。

    Disable strategies whose `rules` don't match the new condition structure
    (idempotent). A legacy AST doesn't raise in the new engine — it just yields
    None for every bar, leaving a strategy that looks enabled but can never
    fire. Silent failure is worse than being switched off: nobody audits a
    strategy that reads as healthy. Once disabled the user sees it and can
    reconfigure. No automatic conversion is attempted: the old AST's expressive
    range (nested groups, arbitrary operands, cross-interval references) exceeds
    the new structure, so any mapping would be guesswork.
    """
    import json as _json
    import logging as _logging

    from app.services.strategy.conditions import ConditionError, validate_conditions

    log = _logging.getLogger("prismx.migration")
    db = SessionLocal()
    try:
        from app.models import UserStrategy

        changed = 0
        for row in db.query(UserStrategy).filter(UserStrategy.enabled.is_(True)).all():
            try:
                validate_conditions(_json.loads(row.rules or "{}"))
            except (ConditionError, ValueError, TypeError):
                row.enabled = False
                changed += 1
                log.warning("disable_legacy_strategies: disabled strategy %s (legacy rules)", row.id)
        if changed:
            db.commit()
            log.info("disable_legacy_strategies: disabled %d legacy strategy row(s)", changed)
    finally:
        db.close()


def _backfill_strategy_watch() -> None:
    """按每条策略的单个 (品种, 周期) 补齐 strategy_watch 缺失行（幂等）。
    Insert the missing strategy_watch row for each strategy's single
    (symbol, interval) pair (idempotent)."""
    db = SessionLocal()
    try:
        from app.models import StrategyWatch, UserStrategy

        existing = {(w.strategy_id, w.symbol, w.interval) for w in db.query(StrategyWatch).all()}
        added = 0
        for row in db.query(UserStrategy).all():
            if not row.symbol or not row.interval:
                continue
            key = (row.id, row.symbol, row.interval)
            if key in existing:
                continue
            db.add(StrategyWatch(strategy_id=row.id, symbol=row.symbol, interval=row.interval))
            existing.add(key)
            added += 1
        if added:
            db.commit()
    finally:
        db.close()
