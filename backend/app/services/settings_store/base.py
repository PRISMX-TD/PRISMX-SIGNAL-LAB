"""读写平台设置的共用部分，和合作券商设置 / shared read-write layer and the partner-broker settings"""
import json
import logging
import threading
import time

from app.models import PlatformSetting
from app.services.shared_cache import SharedVersion


logger = logging.getLogger("prismx.settings")

# 默认值：合作券商锁。数据库没有对应行时使用（也是全新部署的初始状态）。
# Defaults for the partner-broker lock, used when no DB row exists
# (i.e. the initial state of a fresh deployment).
BROKER_DEFAULTS: dict = {
    # 是否启用"仅限合作券商"限制 / whether the partner-broker-only lock is on
    "broker_lock_enabled": True,
    # MT5 服务器名匹配关键字（大小写不敏感的包含匹配，实盘/模拟一视同仁：
    # "MakeCapital" 同时命中 MakeCapital-Live 与 MakeCapital-Demo）。
    # Server-name match keywords (case-insensitive substring; live and demo
    # alike: "MakeCapital" hits both MakeCapital-Live and MakeCapital-Demo).
    "broker_patterns": ["MakeCapital"],
    # 对外显示名（绑定页提示等）/ display name shown in the UI
    "broker_display_name": "MakeCapital",
    # 开户推荐链接，空 = 不展示按钮 / referral URL; empty hides the button
    "broker_referral_url": "",
}

# 定价默认值。DB 无记录时使用，管理员在后台修改后写入 PlatformSetting。
# Pricing defaults. Used when no DB row exists; admin changes persist to PlatformSetting.
PRICING_DEFAULTS: dict = {
    "pro_monthly_price": 49.0,
    "pro_yearly_price": 470.0,
    "sale_enabled": False,
    "sale_percent": 0,
    "sale_badge": "",
    "sale_end_at": None,  # ISO 8601 string or null
}

# 免费试用默认值。DB 无记录时使用，管理员在后台修改后写入 PlatformSetting（key="trial"）。
# Free-trial defaults. Used when no DB row exists; admin changes persist to
# PlatformSetting (key="trial").
TRIAL_DEFAULTS: dict = {
    "trial_enabled": False,
    "trial_days": 7,
}

_CACHE_TTL_SECONDS = 30
_lock = threading.Lock()

# 全部设置段共用一个跨 worker 版本号：任何一段失效都会让所有 worker 上的所有段
# 回源一次。管理员保存设置一天也没几次，而共用一个版本号意味着每个 worker 每秒
# 至多读一次 Redis（不随段数增长）。
# One cross-worker version shared by every section: invalidating any section
# makes every worker reload every section once. Admin saves are rare, and one
# shared version keeps it to at most one Redis read per worker per second
# regardless of how many sections exist.
_settings_version = SharedVersion("settings")


class _TtlCache:
    """一段设置的进程内 TTL 缓存。每个设置段（券商锁、定价、试用……）各持有一个实例。

    以前每段都是一份手抄的「模块级 `_xxx_cache` + `_xxx_cache_at` + `global` +
    `with _lock` + 比 TTL + `invalidate_xxx()`」——同一个模板抄了 12 遍，约 400 行。
    加第 13 段要照抄 5 处，而漏抄 `invalidate` **不报错**，只表现为「后台改了设置 30 秒
    不生效」，属于最难查的那种静默失败。收口成一个类之后，每段只剩一行声明。

    锁是模块级共享的：这些段的读写都是几十字节的字典拷贝，锁内不做 I/O，分段加锁
    没有可测量的收益。

    One settings section's in-process TTL cache; each section (broker lock, pricing,
    trial, …) owns one instance. Previously every section hand-copied the same
    "module-level `_xxx_cache` + `_xxx_cache_at` + `global` + lock + TTL compare +
    `invalidate_xxx()`" template — 12 copies, ~400 lines. Adding a 13th meant copying
    five places, and forgetting `invalidate` raised nothing: the only symptom was an
    admin change taking up to 30s to land. One class, one line per section.

    The lock is shared module-wide on purpose: reads and writes here are dict copies
    of a few dozen bytes with no I/O under the lock, so per-section locks would buy
    nothing measurable.
    """

    def __init__(self) -> None:
        self._data: dict = {}
        self._at: float = 0.0
        # 装载时的共享版本号（见 _settings_version）/ shared version at load time
        self._ver: str | None = None

    def get(self, db, loader) -> dict:
        """命中且未过期、且期间没有任何 worker 失效过，就回缓存；否则用 `loader(db)`
        回源并刷新。返回的是缓存本体，调用方按需拷贝（各 get_* 都会 dict()/list()
        一层再交出去）。

        版本号在回源**之前**读（理由见 SharedVersion 的说明）。

        Return the cached dict if fresh and no worker has invalidated since it was
        loaded, else reload via `loader(db)`. Returns the cached object itself;
        callers copy as needed (every get_* does). The version is read *before*
        reloading (see SharedVersion)."""
        now = time.time()
        ver = _settings_version.current()
        with _lock:
            if (self._data and now - self._at < _CACHE_TTL_SECONDS
                    and not (ver is not None and self._ver is not None and ver != self._ver)):
                return self._data
        data = loader(db)
        with _lock:
            self._data = data
            self._at = now
            self._ver = ver
        return data

    def invalidate(self) -> None:
        """管理员保存（并 commit）后调用：本进程下次读取立即回源，其它 worker 经
        共享版本号在约 1 秒内跟上。
        Called after an admin save (and commit): this process reloads on the next
        read; other workers follow within ~1s via the shared version."""
        with _lock:
            self._at = 0.0
        _settings_version.bump()


def set_setting(db, key: str, value) -> None:
    """写入单个设置项（不提交事务，调用方负责 commit 后再 invalidate）。
    Write one setting (no commit; caller commits, then invalidates the cache)."""
    row = db.query(PlatformSetting).filter(PlatformSetting.key == key).first()
    encoded = json.dumps(value, ensure_ascii=False)
    if row is None:
        db.add(PlatformSetting(key=key, value=encoded))
    else:
        row.value = encoded


_cache = _TtlCache()


def invalidate_settings_cache() -> None:
    """管理员保存后调用，强制下次读取回源数据库。
    Called after an admin save so the next read hits the DB."""
    _cache.invalidate()


def _load_broker_from_db(db) -> dict:
    data = dict(BROKER_DEFAULTS)
    # 只取这几个键，不拉整表：platform_settings 同表里还存着 platform_strategies
    # （带图文的 JSON）、一次性邮箱名单、account_type 规则这些大值，而这里要的只有
    # 四个小键。这条路径挂在桥接 1.5 秒轮询后面，每 30 秒回源一次——整表拉回来
    # 再丢掉 99% 是纯白烧 Supabase 的出网流量（本项目对 Egress 敏感，见运维手册）。
    # Fetch only the keys we need instead of the whole table: platform_settings
    # also holds platform_strategies (JSON with rich text), the disposable-email
    # list and the account_type rules, while this function wants four small keys.
    # It sits behind the bridge's 1.5s poll and refetches every 30s, so pulling
    # everything and discarding 99% of it is pure wasted Supabase egress.
    rows = db.query(PlatformSetting).filter(PlatformSetting.key.in_(tuple(BROKER_DEFAULTS))).all()
    for row in rows:
        if row.key not in BROKER_DEFAULTS:
            continue  # 未知键忽略，防脏数据 / ignore unknown keys
        try:
            data[row.key] = json.loads(row.value)
        except (ValueError, TypeError):
            logger.warning("platform_settings: invalid JSON for key %r, using default", row.key)
    return data


def _load_pricing_from_db(db) -> dict:
    """从 DB 读定价 JSON，缺失的 key 回落到默认值。"""
    data = dict(PRICING_DEFAULTS)
    row = db.query(PlatformSetting).filter(PlatformSetting.key == "pricing").first()
    if row:
        try:
            stored = json.loads(row.value)
            if isinstance(stored, dict):
                for k in PRICING_DEFAULTS:
                    if k in stored:
                        data[k] = stored[k]
        except (ValueError, TypeError):
            logger.warning("platform_settings: invalid JSON for pricing, using defaults")
    return data


def get_broker_settings(db) -> dict:
    """读取合作券商设置（带缓存）。调用方传入现成的 db session。
    Read partner-broker settings (cached). Caller supplies its db session."""
    data = _cache.get(db, _load_broker_from_db)
    return dict(data)
