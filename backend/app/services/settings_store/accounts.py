"""券商匹配和账户类型 / broker match and account types"""
import json

from app.models import PlatformSetting
from .base import _TtlCache, logger, set_setting


def server_matches_broker(server: str | None, patterns: list) -> bool:
    """MT5 服务器名是否命中任一关键字（大小写不敏感的包含匹配）。
    服务器名缺失一律视为不匹配——无法验证来源就不放行。
    Whether the MT5 server name contains any keyword (case-insensitive).
    A missing server name never matches — unverifiable means rejected."""
    s = (server or "").strip().lower()
    if not s:
        return False
    return any(p.strip() and p.strip().lower() in s for p in (patterns or []))


# 账户类型判定：把 MT5 组名映射成实盘/竞赛/模拟。默认值按 MT5 的通行命名惯例
# 给出，覆盖常规情况；券商命名不守惯例时，运维改这一行设置即可，不用改代码、
# 也不用动 Windows 上的 C# 网关（组名本来就已经传到后端了）。
#
# 判定逻辑与"为什么只能靠组名"见 services/account_type.py。**匹配不上的一律
# 判未知（NULL），不猜**——猜错的方向是把模拟盘记成实盘，代价远大于漏算一个
# 账号；补进前缀后下一轮刷新会自动纠正。
#
# Group-name -> account type mapping, defaulted to MT5's usual naming
# convention. Ops can adjust it without touching code or redeploying the
# Windows gateway (the group name already reaches the backend). Anything that
# matches nothing stays unknown rather than being guessed — see account_type.py.
ACCOUNT_TYPE_DEFAULTS: dict = {
    # 真仓组白名单。**是两个具体组，不是 MCSA 这个宽前缀**——合作券商
    # (Make Capital) 专门为本平台开了这两个组，只有被加进这两个组的账号才
    # 连得上 gateway；MCSA 下的其他子组不属于本平台的真仓接入。
    #
    # 写宽前缀 "MCSA" 会把将来券商在同一实体下新开的任何子组（包括他们自己的
    # 测试组）一并判成实盘，方向正好是最危险的那个——把非真仓算成真仓会污染
    # 整个战绩体系。宁可新开真仓组时改一次配置。
    #
    # Live-account whitelist: two specific groups the partner broker opened for
    # this platform, not the broad "MCSA" prefix. Only accounts placed in these
    # can link to the gateway. A broad prefix would sweep in any future sibling
    # group (including the broker's own test groups) as live — the dangerous
    # direction. Adding a group here on the day a new one opens is the cheaper
    # trade.
    "real_group_prefixes": [
        r"MCSA\I-STD-SLAB-USD",
        r"MCSA\I-PLUS-SLAB-USD",
    ],
    "contest_group_prefixes": [],
    # 已知的模拟组命名。**没列到的组不会被当成实盘**（判为未知、排除在实盘统计
    # 外，并打一条 warning），所以这份表不求穷尽——它的作用是把常见模拟组明确
    # 标出来，让"未知"这个信号留给真正没见过的组名，运维一看日志就知道券商那边
    # 新开了组。
    # Known demo namings. Anything unlisted is classified unknown (excluded from
    # live stats, with a warning) rather than live, so this list needn't be
    # exhaustive — it exists so the "unknown" signal stays meaningful.
    "demo_group_prefixes": ["demo", "preliminary"],
    # 服务器名白名单：桥接通道的兜底判据，只用于账号没有组名（老版本桥接客户端
    # 不上报 tradeMode，且桥接载荷本身不含 MT5 组名）的情况——见
    # services/account_type.py 的 classify_server/classify_account。
    #
    # 这张表只做精确匹配，且**只能列"确认整台服务器都是实盘"的服务器名**。
    # `MakeCapital-Live` 原来在这张表里，2026-09-03 被移除——券商确认那台
    # MT5 服务器同时跑模拟和实盘，靠登录号段区分（见下面 server_login_rules），
    # 整台服务器判实盘的前提不成立。生产上账号 100016（模拟、余额刚好
    # 10000.00）就是这条错规则的受害者：单纯因为服务器名命中白名单被判成
    # REAL，这正是本模块 docstring 开头点名要避免的方向。已知的另一个反例：
    # `HolaPrime-Server1` 同样实盘与模拟混跑（2026-09-03 与券商确认）。
    # 这张表现在留给真正把 demo/live 分到不同服务器的券商用。
    #
    # Server-name whitelist: the bridge channel's fallback, used only when an
    # account has no group name (an older bridge client that never reports
    # tradeMode, and the bridge payload itself carries no MT5 group) — see
    # classify_server/classify_account in services/account_type.py.
    #
    # Exact match only, and only ever list a server confirmed to be **entirely**
    # live. `MakeCapital-Live` used to be here and was removed 2026-09-03: the
    # broker confirmed that MT5 server hosts both demo and live accounts, told
    # apart by login prefix (see server_login_rules below), so the whole-server
    # premise was false. In production, account 100016 (demo, balance exactly
    # 10000.00) was misclassified REAL purely by this whitelist match — exactly
    # the failure direction this module's docstring warns against. Known
    # counter-example: HolaPrime-Server1 also mixes live and demo accounts
    # (confirmed with the broker 2026-09-03). This list now exists only for
    # brokers that genuinely segregate demo/live onto separate servers.
    "real_server_names": [],
    "contest_server_names": [],
    "demo_server_names": [],
    # 服务器名子串（小写比较）命中即判模拟，压过桥接自报的实盘——见
    # services/account_type.py 的 classify_server。只往安全方向猜，所以允许子串。
    # Server-name substrings that force demo, outranking the bridge's self-reported
    # real flag (see classify_server). Substring match is allowed here because it
    # only ever guesses in the safe direction.
    "demo_server_keywords": ["demo"],
    # 服务器 + 登录号段规则：一台 MT5 服务器混跑模拟与实盘时，靠券商自己的
    # 登录号编号习惯区分（不是猜的，是跟券商确认过的）——见
    # services/account_type.py 的 classify_login/classify_account。
    #
    # Make Capital 已确认（2026-09-03）：`MakeCapital-Live` 一台服务器同时开
    # 模拟和实盘账户，登录号 `1` 开头是模拟、`6` 开头是实盘。没列在这里的号段
    # （比如 `9` 开头）一律判未知，**排除在实盘统计外**——这是有意的：往
    # "模拟记成实盘"这个方向猜，代价远大于漏算一个账号；等券商确认了具体
    # 号段再补进配置，下一轮回填自动纠正。
    #
    # Server + login-prefix rules: when one MT5 server mixes demo and live
    # accounts, the broker's own login-numbering convention tells them apart
    # (confirmed with the broker, not guessed) — see classify_login/
    # classify_account in services/account_type.py.
    #
    # Make Capital confirmed (2026-09-03): MakeCapital-Live hosts both account
    # types on one server, logins starting with 1 are demo, 6 are live. Prefixes
    # not listed here (e.g. 9) classify as unknown and are deliberately excluded
    # from live statistics — guessing in the "demo counted as live" direction
    # poisons every statistic; the next backfill self-corrects once the broker
    # confirms the missing prefix and it's added here.
    "server_login_rules": [
        {
            # Make Capital 一台 MT5 服务器同时跑模拟与实盘（2026-09-03 与券商
            # 确认），只能靠登录号段区分：**6 开头是实盘，其余一律模拟**。
            # 用 `default` 而不是把 1/9/... 逐个列出来，是因为这才是券商给的
            # 原话——列举号段的写法会在券商新开一个号段时把它判成"未知"，而
            # 事实上那也该是模拟。`default` 只接受 demo/contest（见
            # account_type._DEFAULT_MODES），兜底判实盘是被禁止的。
            # One MT5 server hosting both demo and live accounts (confirmed with
            # the broker 2026-09-03), told apart only by login prefix: 6… is
            # live, everything else is demo. Expressed as a `default` rather
            # than enumerating ranges because that is literally what the broker
            # said — enumerating would leave any newly-opened range as
            # "unknown" when it should be demo. A `default` may never be "real".
            "server": "MakeCapital-Live",
            "real_login_prefixes": ["6"],
            "demo_login_prefixes": [],
            "contest_login_prefixes": [],
            "default": "demo",
        },
    ],
}

_account_type_cache = _TtlCache()


def invalidate_account_type_cache() -> None:
    _account_type_cache.invalidate()


def _load_account_type_from_db(db) -> dict:
    data = dict(ACCOUNT_TYPE_DEFAULTS)
    row = db.query(PlatformSetting).filter(PlatformSetting.key == "account_type").first()
    if row:
        try:
            stored = json.loads(row.value)
            if isinstance(stored, dict):
                for k in ACCOUNT_TYPE_DEFAULTS:
                    if isinstance(stored.get(k), list):
                        data[k] = stored[k]
        except (ValueError, TypeError):
            logger.warning("platform_settings: invalid JSON for account_type, using defaults")
    return data


def get_account_type_settings(db) -> dict:
    """读取组名 -> 账户类型的前缀映射（独立缓存）。
    Read the group-prefix -> account-type mapping (its own cache)."""
    data = _account_type_cache.get(db, _load_account_type_from_db)
    return dict(data)


def save_account_type_settings(db, data: dict) -> None:
    merged = _load_account_type_from_db(db)
    merged.update(data)
    set_setting(db, "account_type", merged)
    invalidate_account_type_cache()
