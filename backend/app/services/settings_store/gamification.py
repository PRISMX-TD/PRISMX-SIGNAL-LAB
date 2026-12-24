"""等级、勋章、排行榜 / levels, badges, leaderboards"""
import json

from app.models import PlatformSetting
from .base import _TtlCache, logger, set_setting


# ---- 游戏化设置独立缓存（与其它设置分开） ----
# min_trades_return / min_trades_winrate：两块榜的入榜笔数门槛，内测期改松、
# 生产期改严，用同一套设置机制。默认值就是原来硬编码的数字，含义不变：
#   ≥5（收益榜）——挡掉"一笔运气单就冲上榜"，一笔交易不足以定义一个收益率；
#   ≥20（胜率榜）——挡掉"4 笔打 3 中=75%"这种小样本胜率冲上榜首。
# 内测期这两个数字定得太严，平台刚跑起来根本没人凑得够笔数，导致榜单永远
# 空、功能形同没上线；开放给管理员调整后，内测可以先调到 1 观察效果，正式
# 面向用户前记得调回默认值。
#
# min_trades_return / min_trades_winrate: the trade-count gate for each board.
# Loose during the admin beta, strict in production, both via this same
# settings mechanism. Defaults equal the numbers that used to be hardcoded,
# same meaning:
#   >=5 (return board) — stops a single lucky trade from defining a return
#   figure;
#   >=20 (win-rate board) — stops a small sample like "3 wins out of 4 = 75%"
#   from topping the win-rate board.
# During the beta these were too strict for the low trading volume to ever
# populate a board, making the feature unobservable. Now admin-adjustable —
# loosen to 1 to observe during beta, remember to restore the defaults before
# opening the boards to real users.
GAMIFICATION_DEFAULTS: dict = {
    "user_visible": False,
    "leaderboard_visible": False,
    "competitions_visible": False,
    "min_baseline_usd": 500.0,
    "min_trades_return": 5,
    "min_trades_winrate": 20,
    # 胜率榜是否要求本期盈亏为正才能上榜。设计上这是条原则（高胜率 ≠ 赚钱），
    # 一度写死在 boards.py 里；2026-09-04 应产品要求改成可配开关，默认关闭。
    # 想把它作为公开时的准入条件，在管理端「游戏化」页签打开即可，不用改代码。
    # Whether the win-rate board requires the period P&L to be positive. This is a
    # principle by design (a high win rate is not the same as making money) and was
    # hardcoded in boards.py until 2026-09-04, when the product owner asked for it to
    # be configurable; default off. Turn it back on from the admin Gamification tab
    # before going public — no code change needed.
    "winrate_require_profit": False,
    # 公开比赛页总开关（设计 §1.7）：关着时所有 /public/competitions/* 一律 404，
    # 默认关，上线顺序见设计 §6。
    # Master switch for public competition pages (design §1.7): off means every
    # /public/competitions/* is a 404. Off by default; rollout order in §6.
    "competitions_public_enabled": False,
    # 主推比赛（设计 §1.3）：指向一场可公开的比赛时用它，否则自动挑；None = 自动。
    # Featured competition (design §1.3): used when it points at a publicly
    # viewable competition, otherwise one is picked automatically; None = auto.
    "featured_competition_id": None,
    # 交易报告 + 交易人格（2026-11-22）：用户端总开关，默认关；管理员总能看到。
    # Trading report + persona (2026-11-22): user-facing master switch, off by default; admins always see it.
    "persona_visible": False,
    # 月底存档时让 AI 写一段点评（只发匿名的汇总数字，不发账号、昵称、单号）；由 DeepSeek 写；默认关，没配 DEEPSEEK_API_KEY 时也不写。
    # AI comment written at month-end archive (anonymous aggregates only); written by DeepSeek; off by default, skipped without DEEPSEEK_API_KEY.
    "persona_ai_comment": False,
    # 交易报告新功能的三个开关（2026-11-28），都默认关，管理员不受限制：
    # persona_demo_preview —— 没解锁的人用模拟盘的单预览人格（只给人格，不给月报）；
    # persona_goals —— 本月目标 + 目标人格；
    # persona_agent_board —— 推荐官的客户看板（还要求该推荐官有「看客户报告」的权限）。
    # Three switches for the report additions (2026-11-28), all off by default, admins unaffected:
    # demo persona preview, monthly goals + target persona, the ambassador customer board.
    "persona_demo_preview": False,
    "persona_goals": False,
    "persona_agent_board": False,
    # 周小结 AI 点评（2026-12-10）：每周一给上周有平仓的用户写一段（DeepSeek，只发匿名汇总），默认关。
    # Weekly digest AI comment, written every Monday for last week's active users; off by default.
    "persona_week_ai": False,
}

_gamification_cache = _TtlCache()


def invalidate_gamification_cache() -> None:
    _gamification_cache.invalidate()


def _load_gamification_from_db(db) -> dict:
    """从 DB 读游戏化设置 JSON，缺失的 key 回落到默认值。
    按默认值的类型收敛每个键：布尔键只认真正的 JSON 布尔，整数键用 int()，浮点键
    用 float()——任何键的坏值（类型不对或无法转换）一律回退默认，宁缺勿错，不让
    一个脏值把整组设置读挂，也不让它把开关读反。
    ⚠ isinstance(True, int) 为 True，所以 bool 分支必须排在 int 分支前面；
    int 分支同样要像 float 分支那样显式拦一次 bool，否则 JSON 里的 true 会
    被 int() 悄悄变成 1。"""
    data = dict(GAMIFICATION_DEFAULTS)
    row = db.query(PlatformSetting).filter(PlatformSetting.key == "gamification").first()
    if row:
        try:
            stored = json.loads(row.value)
            if isinstance(stored, dict):
                for k, default in GAMIFICATION_DEFAULTS.items():
                    if k not in stored:
                        continue
                    if isinstance(default, bool):
                        # 只接受真正的 JSON 布尔，其余一律回退默认——与数值键同款
                        # "坏值宁缺勿错"。原来用 bool() 收敛，而 bool("false") 是
                        # True：手改库或旧数据把开关写成字符串 "false" 时，读出来
                        # 反而是"开"。这些开关控制的是游戏化内容对用户可见不可见，
                        # 错的方向恰好是往"更公开"走，属于最不该猜的一类。
                        # Only a real JSON boolean is accepted; anything else falls
                        # back to the default, matching the numeric keys' "a bad
                        # value is worse than no value". The old bool() coercion
                        # made bool("false") True, so a hand-edited or legacy row
                        # storing the string "false" read back as *on* — and these
                        # switches govern whether gamification is visible to users,
                        # so the wrong guess leans towards more exposure.
                        data[k] = stored[k] if isinstance(stored[k], bool) else default
                    elif isinstance(default, int):
                        if isinstance(stored[k], bool):
                            data[k] = default   # bool 冒充数值：int(True)==1 会悄悄改值，必须先拦
                        else:
                            try:
                                parsed = int(stored[k])
                                # 目前所有整数键都是入榜笔数门槛，语义上不允许 <1；
                                # 负数/零一律当坏值处理，回退默认。
                                # Every int key today is a trade-count gate, which
                                # is meaningless below 1; treat negative/zero as a
                                # bad value and fall back to the default too.
                                data[k] = parsed if parsed >= 1 else default
                            except (TypeError, ValueError):
                                data[k] = default   # 坏值回退默认，宁缺勿错
                    elif isinstance(default, float):
                        if isinstance(stored[k], bool):
                            data[k] = default   # bool 冒充数值：float(True)==1.0 会悄悄改值，必须先拦
                        else:
                            try:
                                data[k] = float(stored[k])
                            except (TypeError, ValueError):
                                data[k] = default   # 坏值回退默认，宁缺勿错
                    elif default is None:
                        # 可空字符串键（目前只有 featured_competition_id）：只认字符串或 null，
                        # 其余坏值回落 None，同上「宁缺勿错」。
                        # Nullable string keys: only a string or null is accepted.
                        v = stored[k]
                        data[k] = v if (v is None or isinstance(v, str)) else None
        except (ValueError, TypeError):
            logger.warning("platform_settings: invalid JSON for gamification, using defaults")
    return data


def get_gamification_settings(db) -> dict:
    """读取游戏化设置（独立缓存）。
    Read gamification settings (separate cache)."""
    data = _gamification_cache.get(db, _load_gamification_from_db)
    return dict(data)


def save_gamification_settings(db, data: dict) -> None:
    """写入游戏化设置（不提交，调用方 commit 后 invalidate）。
    Write gamification settings (no commit; caller commits then invalidates cache)."""
    merged = _load_gamification_from_db(db)
    merged.update(data)
    set_setting(db, "gamification", merged)
