"""平台设置存取：键值对落库 + 进程内缓存，未写入的键回落到代码默认值。

桥接程序每 1.5 秒轮询一次，每次都查设置表不划算——这里做一个 30 秒 TTL 的
进程内缓存；管理员保存设置时主动失效，改动最迟 30 秒内对桥接生效（单进程
部署下是立即生效，因为保存和失效发生在同一进程）。

多 worker：失效时同时更新 shared_cache 里的一个共享版本号，各 worker 命中缓存前
比对它（版本号本地再缓存 1 秒），于是别的 worker 最迟约 1 秒就会回源，而不是
等满 30 秒。Redis 不可用时退回单纯的 30 秒 TTL。

Platform settings: key-value rows in the DB + an in-process cache; keys never
written fall back to the code defaults below.

The bridge polls every 1.5s, so hitting the settings table on every poll is
wasteful — reads go through a 30s-TTL in-process cache, invalidated on admin
save. Changes propagate to the bridge within 30s at worst (immediately on a
single-process deployment, since save and invalidation share the process).

Multi-worker: an invalidation also refreshes a shared version in shared_cache
that every worker checks before trusting its copy (the version is cached
locally for one second), so other workers reload within ~1s instead of 30s.
Without a reachable Redis it degrades to the plain 30s TTL.
"""

# 拆成几个文件，外面照旧从这里取 / split into files; importers keep using this module
from .base import (
    _cache, _CACHE_TTL_SECONDS, _load_broker_from_db, _load_pricing_from_db, _lock,
    _settings_version, _TtlCache, BROKER_DEFAULTS, get_broker_settings, invalidate_settings_cache,
    logger, PRICING_DEFAULTS, set_setting, TRIAL_DEFAULTS,
)
from .billing import (
    _load_trial_from_db, _pricing_cache, _trial_cache, get_pricing_settings, get_trial_settings,
    invalidate_pricing_cache, invalidate_trial_cache, save_pricing_settings, save_trial_settings,
)
from .market import (
    _candle_cache, _load_candle_from_db, _load_platform_strategies_from_db,
    _load_strategy_costs_from_db, _load_strategy_settings_from_db, _load_winrate_settings_from_db,
    _platform_strategies_cache, _strategy_costs_cache, _strategy_settings_cache,
    _winrate_settings_cache, CANDLE_DEFAULTS, get_candle_settings, get_platform_strategies,
    get_strategy_costs, get_strategy_settings, get_winrate_settings, invalidate_candle_cache,
    invalidate_platform_strategies_cache, invalidate_strategy_costs_cache,
    invalidate_strategy_settings_cache, invalidate_winrate_settings_cache, save_candle_settings,
    save_platform_strategies, save_strategy_costs, save_strategy_settings, save_winrate_settings,
    STRATEGY_COST_DEFAULTS, STRATEGY_DEFAULTS, WINRATE_DEFAULTS,
)
from .site import (
    _api_entries_cache, _API_ENTRY_RE, _email_gate_cache, _guest_preview_cache,
    _load_api_entries_from_db, _load_email_gate_from_db, _load_guest_preview_from_db,
    _load_social_from_db, _social_cache, API_ENTRIES_MAX, EMAIL_GATE_DEFAULTS, get_api_entries,
    get_email_gate_settings, get_guest_preview_settings, get_social_settings,
    GUEST_PREVIEW_DEFAULTS, invalidate_api_entries_cache, invalidate_email_gate_cache,
    invalidate_guest_preview_cache, invalidate_social_cache, normalize_api_entries,
    normalize_api_entry, save_api_entries, save_email_gate_settings, save_guest_preview_settings,
    save_social_settings, SOCIAL_DEFAULTS,
)
from .accounts import (
    _account_type_cache, _load_account_type_from_db, ACCOUNT_TYPE_DEFAULTS,
    get_account_type_settings, invalidate_account_type_cache, save_account_type_settings,
    server_matches_broker,
)
from .gamification import (
    _gamification_cache, _load_gamification_from_db, GAMIFICATION_DEFAULTS,
    get_gamification_settings, invalidate_gamification_cache, save_gamification_settings,
)
from .desk import (
    _agent_cache, _load_agent_from_db, _load_support_from_db, _support_cache, AGENT_DEFAULTS,
    AGENT_MAX_DEPTH_LIMIT, get_agent_settings, get_support_settings, invalidate_agent_cache,
    invalidate_support_cache, save_agent_settings, save_support_settings, SUPPORT_DEFAULTS,
)
