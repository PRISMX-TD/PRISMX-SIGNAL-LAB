"""K 线保留、胜率公开、自定义策略、交易成本、策略介绍 / candles, win rate, strategies, costs, write-ups"""
import json

from app.models import PlatformSetting
from .base import _TtlCache, logger, set_setting


CANDLE_DEFAULTS: dict = {
    "m1_retention_days": 30,
}

_candle_cache = _TtlCache()


def invalidate_candle_cache() -> None:
    _candle_cache.invalidate()


def _load_candle_from_db(db) -> dict:
    data = dict(CANDLE_DEFAULTS)
    row = db.query(PlatformSetting).filter(PlatformSetting.key == "candle_history").first()
    if row:
        try:
            stored = json.loads(row.value)
            if isinstance(stored, dict):
                for k in CANDLE_DEFAULTS:
                    if k in stored:
                        data[k] = stored[k]
        except (ValueError, TypeError):
            logger.warning("platform_settings: invalid JSON for candle_history, using defaults")
    return data


def get_candle_settings(db) -> dict:
    """读取 K 线历史保留策略设置（独立缓存）。
    Read candle-history retention settings (separate cache)."""
    data = _candle_cache.get(db, _load_candle_from_db)
    return dict(data)


def save_candle_settings(db, data: dict) -> None:
    merged = _load_candle_from_db(db)
    merged.update(data)
    set_setting(db, "candle_history", merged)


# 胜率对外公开设置。`public_strategies` 是**白名单**，存的是 signals.indicator 里的
# 原始策略名。
#
# 默认空列表 = 一个都不公开，用户端「策略分析」显示空态。这是刻意的：默认全公开会
# 让这个设置一上线就把所有策略（包括胜率 46% 的）推到所有用户面前，而公开与否是
# 有对外承诺含义的决定，必须由人主动做一次。
#
# 白名单**不只过滤列表，还改变分母**：用户端的时段胜率、品种胜率都只用白名单内策略
# 的信号计算（见 compute_strategy_session_winrate 的 only_strategies）。
#
# 名单里可能留着已停用、近 30 天没有信号的策略名——无害，设置页会如实显示"近 30 天
# 没有信号"，不静默丢弃：静默丢弃会让管理员以为自己没勾过。
#
# Win-rate publication settings. `public_strategies` is a **whitelist** of raw
# strategy names as they appear in signals.indicator.
#
# The default is an empty list — nothing published, and the user-facing page shows
# its empty state. Deliberate: defaulting to "publish everything" would push every
# strategy (including the 46% ones) at every user the moment this ships, and
# publishing win rates carries a promise to users, so a human has to opt in once.
#
# The whitelist does not merely filter a list — **it changes the denominator**:
# session and symbol win rates on the user-facing page are computed from
# whitelisted strategies only (see only_strategies in
# compute_strategy_session_winrate).
#
# The list may retain names of retired strategies with no recent signals. That is
# harmless and the settings page says so explicitly rather than dropping them
# silently, which would read to an admin as "I never ticked that".
WINRATE_DEFAULTS: dict = {
    "public_strategies": [],
}

_winrate_settings_cache = _TtlCache()


def invalidate_winrate_settings_cache() -> None:
    _winrate_settings_cache.invalidate()


def _load_winrate_settings_from_db(db) -> dict:
    data = dict(WINRATE_DEFAULTS)
    row = db.query(PlatformSetting).filter(PlatformSetting.key == "winrate").first()
    if row:
        try:
            stored = json.loads(row.value)
            if isinstance(stored, dict):
                for k in WINRATE_DEFAULTS:
                    if k in stored:
                        data[k] = stored[k]
        except (ValueError, TypeError):
            logger.warning("platform_settings: invalid JSON for winrate, using defaults")
    # 存坏了也不能让公开名单变成"全部"：类型不对一律退回空名单（不公开），
    # 宁可少给也不多给。
    # A corrupt value must never widen the whitelist: anything but a list of
    # strings falls back to publishing nothing.
    names = data.get("public_strategies")
    if not isinstance(names, list):
        data["public_strategies"] = []
    else:
        data["public_strategies"] = [n for n in names if isinstance(n, str)]
    return data


def get_winrate_settings(db) -> dict:
    """读取胜率对外公开设置（独立缓存）。
    Read the win-rate publication settings (its own cache)."""
    data = _winrate_settings_cache.get(db, _load_winrate_settings_from_db)
    return {"public_strategies": list(data["public_strategies"])}


def save_winrate_settings(db, data: dict) -> None:
    merged = _load_winrate_settings_from_db(db)
    merged.update(data)
    set_setting(db, "winrate", merged)


STRATEGY_DEFAULTS: dict = {
    "max_strategies_per_user": 3,
    "pro_only": True,
}

_strategy_settings_cache = _TtlCache()


def invalidate_strategy_settings_cache() -> None:
    _strategy_settings_cache.invalidate()


def _load_strategy_settings_from_db(db) -> dict:
    data = dict(STRATEGY_DEFAULTS)
    row = db.query(PlatformSetting).filter(PlatformSetting.key == "strategy").first()
    if row:
        try:
            stored = json.loads(row.value)
            if isinstance(stored, dict):
                for k in STRATEGY_DEFAULTS:
                    if k in stored:
                        data[k] = stored[k]
        except (ValueError, TypeError):
            logger.warning("platform_settings: invalid JSON for strategy, using defaults")
    return data


def get_strategy_settings(db) -> dict:
    """读取自定义策略平台参数（每用户策略数上限、是否 PRO 专属，独立缓存）。
    Read the custom-strategy platform settings (max strategies per user,
    PRO-exclusive flag; separate cache)."""
    data = _strategy_settings_cache.get(db, _load_strategy_settings_from_db)
    return dict(data)


def save_strategy_settings(db, data: dict) -> None:
    merged = _load_strategy_settings_from_db(db)
    merged.update(data)
    set_setting(db, "strategy", merged)


# 交易成本默认值。default_spread/default_slippage 为价格单位，只用来补 per_symbol
# 里某个品种缺的字段；**没配置的品种**按 default_*_frac（成交价的比例，0.0001 =
# 1 基点）计点差/滑点——绝对的价格单位默认值套到不同量级的品种上会离谱（0.2 对
# 黄金合理，对 EURUSD 是 2000 pip），见 strategy/costs.py。
# 点差/滑点为价格单位；手续费为「一手往返合计、折算到价格
# 单位」——回测在价格空间结算（见 strategy/backtest.py），不引入合约规模与
# 点值假设，故手续费必须与价格同量纲。per_symbol 为 品种 -> 覆盖项 的映射，
# 缺失的字段逐项回落到 default_*。
# Trading-cost defaults. default_spread/default_slippage are price units and only
# fill fields missing from a per_symbol entry; **unconfigured symbols** use
# default_*_frac (a fraction of the fill price, 0.0001 = 1 bp) — one absolute
# price-unit default is absurd across magnitudes (0.2 is fine for gold, 2000
# pips on EURUSD); see strategy/costs.py.
# Spread/slippage are in price units; commission is
# "per lot, round trip, expressed in price units" — the backtest settles in
# price space (see strategy/backtest.py) and deliberately assumes no contract
# size or point value, so commission has to share the price unit. per_symbol
# maps symbol -> overrides, each missing field falling back to its default_*.
STRATEGY_COST_DEFAULTS: dict = {
    "default_spread": 0.2,
    "default_commission_per_lot": 0.0,
    "default_slippage": 0.05,
    "default_spread_frac": 0.0001,
    "default_slippage_frac": 0.00002,
    "per_symbol": {},
}

_strategy_costs_cache = _TtlCache()


def invalidate_strategy_costs_cache() -> None:
    _strategy_costs_cache.invalidate()


def _load_strategy_costs_from_db(db) -> dict:
    data = dict(STRATEGY_COST_DEFAULTS)
    row = db.query(PlatformSetting).filter(PlatformSetting.key == "strategy_costs").first()
    if row:
        try:
            stored = json.loads(row.value)
            if isinstance(stored, dict):
                for k in STRATEGY_COST_DEFAULTS:
                    if k in stored:
                        data[k] = stored[k]
        except (ValueError, TypeError):
            logger.warning("platform_settings: invalid JSON for strategy_costs, using defaults")
    if not isinstance(data.get("per_symbol"), dict):
        data["per_symbol"] = {}
    return data


def get_strategy_costs(db) -> dict:
    """读取按品种的交易成本配置（独立缓存，与其他设置段互不影响）。
    Read the per-symbol trading-cost config (its own cache, independent of the
    other settings sections)."""
    data = _strategy_costs_cache.get(db, _load_strategy_costs_from_db)
    return dict(data)


def save_strategy_costs(db, data: dict) -> None:
    merged = _load_strategy_costs_from_db(db)
    merged.update(data)
    set_setting(db, "strategy_costs", merged)


# 平台策略介绍：纯内容数据，由管理员在后台手工维护。
#
# 为什么不从代码枚举：生产环境的全站信号来自 TradingView Webhook
# （routers/webhook.py），判定逻辑在平台外部，后端只拿到一个自由文本的
# indicator 字段，无从知道"平台上共有哪些策略"。所以这份清单只能是人工声明的
# 内容，与信号表没有外键关系。
#
# 刻意不含胜率/盈亏比等业绩数字：真实战绩由 signals 表的 result 字段判定
# （services/signal_resolution.py），那才是唯一可验证的来源；在这里手填一组
# 数字只会和它冲突。本结构只描述策略的设计特征。
#
# Platform strategy write-ups: pure content, maintained by admins by hand.
#
# Why not enumerated from code: in production every shared signal arrives via
# the TradingView webhook (routers/webhook.py), the decision logic lives
# outside the platform, and the backend only receives a free-text indicator
# string — it cannot know "which strategies exist". So this list can only be a
# human-authored document with no foreign key to the signals table.
#
# Deliberately carries no win-rate / profit-factor figures: real performance is
# adjudicated by the signals table's result column
# (services/signal_resolution.py), the only verifiable source; hand-entered
# numbers here would merely contradict it. This structure describes design
# characteristics only.
_platform_strategies_cache = _TtlCache()


def invalidate_platform_strategies_cache() -> None:
    _platform_strategies_cache.invalidate()


def _load_platform_strategies_from_db(db) -> dict:
    data = {"items": []}
    row = db.query(PlatformSetting).filter(PlatformSetting.key == "platform_strategies").first()
    if row:
        try:
            stored = json.loads(row.value)
            if isinstance(stored, dict) and isinstance(stored.get("items"), list):
                data["items"] = stored["items"]
        except (ValueError, TypeError):
            logger.warning("platform_settings: invalid JSON for platform_strategies, using defaults")
    return data


def get_platform_strategies(db) -> dict:
    """读取平台策略介绍清单（独立缓存）。
    Read the platform strategy write-ups (its own cache)."""
    data = _platform_strategies_cache.get(db, _load_platform_strategies_from_db)
    return {"items": list(data["items"])}


def save_platform_strategies(db, items: list) -> None:
    """整表覆盖保存：管理员编辑的是完整清单（含排序），逐项 merge 无意义。
    Whole-list replace: the admin edits the complete ordered list, so merging
    item by item would be meaningless."""
    set_setting(db, "platform_strategies", {"items": items})
