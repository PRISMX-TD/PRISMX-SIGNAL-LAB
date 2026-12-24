"""自定义策略和手动策略 / user and manual strategies"""
from sqlalchemy import (
    BigInteger, Boolean, Column, DateTime, Float, ForeignKey, Index, Integer, String, Text,
    UniqueConstraint,
)

from app.core.database import Base
from .common import _now, _uuid


class UserStrategy(Base):
    """用户自定义策略：从模板选一个、调好参数，对指定品种/周期持续评估。

    User-customized strategy: pick a template, tune its parameters, and it's
    continuously evaluated against a chosen symbol/interval.
    """
    __tablename__ = "user_strategies"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    # 纯自定义 AST 的策略没有起源模板，因此可空；有值时表示"从哪个预设起步"。
    # A pure-custom-AST strategy has no originating preset, hence nullable; when
    # set, it records which preset the strategy started from.
    template = Column(String, nullable=True)  # ma_trend / rsi_reversal / macd_rsi_combo ...
    # 用户自定义名称，留空则前端按模板名兜底展示 / user-given name; falls back to the template label when empty
    name = Column(String, nullable=True)
    symbol = Column(String, nullable=False)
    interval = Column(String, nullable=False)
    params = Column(Text, default="{}")  # 模板专属参数 JSON / template-specific params JSON
    # 止损/止盈方式可独立选择，而不是只有"百分比距离 + R 倍数"一种组合：
    # 止损 method: percent(按入场价百分比距离) / price(固定价格距离，同 EA 报价单位)。
    # 止盈 method: rr(止损距离的倍数，与 auto_manage.py 的 R 值约定一致) / percent / price。
    # SL/TP method is independently selectable rather than one fixed combo:
    # stop_loss method: percent (distance as % of entry) / price (fixed price
    # distance, same unit as the EA's quotes). take_profit method: rr
    # (multiple of the SL distance, consistent with auto_manage.py's R
    # convention) / percent / price.
    stop_loss_method = Column(String, nullable=False, default="percent")
    stop_loss_value = Column(Float, nullable=False, default=1.0)
    take_profit_method = Column(String, nullable=False, default="rr")
    take_profit_value = Column(Float, nullable=False, default=2.0)
    # 一次一单：开着仓时(上一次触发的信号还没等到止损/止盈)不再触发新信号，
    # 关闭则只要入场条件满足就触发,不管前一笔是否还"开着"。回测与实盘评估
    # 都读这个开关,见 services/strategy/backtest.py 的 run_backtest 与
    # services/strategy/live.py 的 evaluate_new_candle。
    # One trade at a time: while a position is open (the previous fired
    # signal hasn't hit its SL/TP yet), no new signal fires; when off, any
    # bar meeting the entry condition fires regardless of whether the prior
    # one is still open. Read by both the backtest and the live evaluator — see
    # run_backtest in services/strategy/backtest.py and evaluate_new_candle in
    # services/strategy/live.py.
    one_trade_at_a_time = Column(Boolean, nullable=False, default=True)
    # 条件配置（JSON）：{"symbol", "interval", "logic": AND|OR, "conditions": [...]}。
    # 每个条件是 {indicator, usage, params}，做空侧由 usage 的镜像自动推出，不单独
    # 存。模板降级为这个字段的预设值，引擎侧不再有模板概念（见
    # services/strategy/presets.py）。symbol / interval 在这里与外层列各存一份：
    # 外层列供订阅与查询（strategy_watch、索引），这里的副本让 rules 在求值时自
    # 成一体。写入路径保证两者一致，见 routers/strategies.py 的 _resolve_rules。
    # Condition payload (JSON): {"symbol", "interval", "logic": AND|OR,
    # "conditions": [...]}, each condition being {indicator, usage, params}. The
    # short side is derived from each usage's mirror rather than stored. Templates
    # demote to preset values of this column; the engine no longer knows what a
    # template is (see services/strategy/presets.py). symbol/interval live both
    # here and in the columns above: the columns drive subscription and queries
    # (strategy_watch, indexes), while this copy keeps `rules` self-contained at
    # evaluation time. The write path keeps them equal — see _resolve_rules in
    # routers/strategies.py.
    rules = Column(Text, nullable=True)
    # 超时平仓：持仓超过 N 根 K 线仍未触及 SL/TP 则按当根收盘价平仓，记为
    # TIMEOUT。None = 不启用。回测与实盘同口径。
    # Timeout exit: after N bars without an SL/TP touch, close at that bar's
    # close and record TIMEOUT. None disables it. Same semantics in backtest
    # and live.
    exit_timeout_bars = Column(Integer, nullable=True)
    # 交易时段过滤：JSON {"startHour": int, "endHour": int}，UTC+8 小时区间，
    # 左闭右开。None = 不限制。跨零点由 startHour > endHour 表达。
    # Session filter: JSON {"startHour", "endHour"} in UTC+8, half-open. None
    # means no restriction; startHour > endHour expresses a window over midnight.
    session_filter = Column(Text, nullable=True)
    # 每日信号上限与时间冷却（分钟）。与既有的"同一根 K 线不重复"并存，不互相
    # 替代——前者按自然日计数，后者按分钟计时，各挡一类过度触发。
    # Daily signal cap and cooldown in minutes. Both coexist with the existing
    # "never twice on one bar" guard rather than replacing it — one counts per
    # calendar day, the other measures elapsed minutes.
    daily_signal_cap = Column(Integer, nullable=True)
    cooldown_minutes = Column(Integer, nullable=True)
    enabled = Column(Boolean, default=False)
    # 防止同一根 K 线重复触发信号 / de-dup guard: last bar this strategy fired a signal on
    last_signal_bar_t = Column(Integer, nullable=True)
    created_at = Column(DateTime, default=_now)
    updated_at = Column(DateTime, default=_now)


class StrategySignal(Base):
    """用户策略触发的个人信号：只有策略所有者自己能看到，与全站信号表完全
    独立（全站信号表假定"所有人共享同一份"，个人策略信号天然不满足这个前提，
    分开建表避免污染客观胜率/纪律分等既有统计口径）。

    A signal fired by a user's own strategy: visible only to its owner,
    intentionally kept separate from the shared, platform-wide `signals`
    table (which assumes "the same row is shared by everyone" — personal
    strategy signals don't fit that, so a separate table avoids polluting
    the objective-win-rate/discipline-score statistics built on `signals`).
    """
    __tablename__ = "strategy_signals"
    __table_args__ = (
        Index("idx_strategy_signals_strategy_result", "strategy_id", "result"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    strategy_id = Column(String, ForeignKey("user_strategies.id"), nullable=False, index=True)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    symbol = Column(String, nullable=False)
    side = Column(String, nullable=False)  # BUY / SELL
    entry = Column(Float, nullable=False)
    stop_loss = Column(Float, nullable=False)
    take_profit = Column(Float, nullable=False)
    bar_t = Column(Integer, nullable=False)  # 触发那根 K 线的时间 / the triggering bar's time
    # 触发该信号的周期。多值化后同一策略可产生不同周期的信号，判定与超时计数
    # 都需要知道具体是哪一个。
    # The interval that fired this signal. After multi-interval support the same
    # strategy can fire on several, and both resolution and timeout counting
    # need to know which.
    interval = Column(String, nullable=True)
    # 价格基线：与平台信号 (Signal 表) 同名同义。首次观测只记录基线不判定，
    # 此后只有超出基线的新极值才计入命中——避免把信号出现之前的波动记成命中。
    # 详见 services/strategy/resolution.py。
    # Price baseline, same meaning as on the platform Signal table: the first
    # observation only records it, and only later extremes beyond it count as a
    # hit — so price action from before the signal existed can't be recorded as
    # one. See services/strategy/resolution.py.
    baseline_high = Column(Float, nullable=True)
    baseline_low = Column(Float, nullable=True)
    # 自触发以来经过的收盘 K 线数，每次判定递增；达到策略的 exit_timeout_bars
    # 时按当根收盘价平仓并记为 TIMEOUT。
    # Closed bars elapsed since firing, incremented on each resolution pass;
    # at the strategy's exit_timeout_bars it closes at that bar's close as
    # TIMEOUT.
    bars_held = Column(Integer, nullable=False, default=0)
    # 胜负判定：与 signals 表 result 字段同一套口径(PENDING/HIT_TP/HIT_SL)，
    # 由 evaluate_new_candle() 在每根新收盘 K 线到达时顺带判定——不是单独的
    # 后台清扫任务,因为策略信号天然绑定"这个品种/周期有新 K 线才有必要看"。
    # "一次一单"开关就是靠这个字段判断"上一笔是否还开着"。
    # Win/loss resolution, same vocabulary as the signals table's `result`
    # column (PENDING/HIT_TP/HIT_SL). Resolved inline by evaluate_new_candle()
    # whenever a new bar closes — not a separate sweep job, since a strategy
    # signal is naturally tied to "there's a new bar for this symbol/interval
    # worth checking" anyway. The "one trade at a time" gate reads this field
    # to know whether the previous trade is still open.
    # 允许值：PENDING / HIT_TP / HIT_SL / TIMEOUT / STALE。
    # TIMEOUT 计入绩效（按平仓价的实际盈亏），STALE 不计入（数据源中断的兜底）。
    # Allowed: PENDING / HIT_TP / HIT_SL / TIMEOUT / STALE. TIMEOUT counts
    # toward performance (real P&L at the close price); STALE does not (it's the
    # feed-outage safety net).
    result = Column(String, nullable=False, default="PENDING")
    resolved_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=_now)


class StrategyWatch(Base):
    """策略盯盘三元组 (策略, 品种, 周期)：多品种多周期展开成行，让实时评估仍能
    用一次索引查询取候选。

    不用"取全部 enabled 策略再在应用层过滤 JSON 数组"：那样候选集随平台启用
    策略总数增长，而每根新收盘 K 线都要评估一次（6 周期 × N 品种），在 2 核
    单进程的生产环境上不可接受。

    A (strategy, symbol, interval) watch triple: the multi-symbol/interval
    cartesian product flattened into rows so live evaluation still fetches its
    candidates with a single indexed query.

    The alternative — load every enabled strategy and filter the JSON arrays in
    Python — grows the candidate set with the platform's total enabled strategy
    count, and evaluation runs on every closed bar (6 intervals x N symbols),
    which a 2-core single-process deployment can't absorb.
    """
    __tablename__ = "strategy_watch"
    __table_args__ = (
        UniqueConstraint("strategy_id", "symbol", "interval", name="uq_strategy_watch_triple"),
        Index("idx_strategy_watch_symbol_interval", "symbol", "interval"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    strategy_id = Column(String, ForeignKey("user_strategies.id"), nullable=False, index=True)
    symbol = Column(String, nullable=False)
    interval = Column(String, nullable=False)


class ManualStrategy(Base):
    """手动策略（rev 61）：用户给自己的一种手动打法起的名字，下单时贴在单子上，交易报告按它分开算成绩。
    只是标签，不出信号、不下单。归档（archived_at 有值）后下单时不再出现，过去的成绩照算。
    A manual strategy (rev 61): a name the user gives one of their own manual setups, tagged onto trades so
    the report can split results by it. A label only — never signals or trades. Archived ones (archived_at
    set) no longer show when ordering; their past results still count."""
    __tablename__ = "manual_strategies"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    name = Column(String, nullable=False)
    color = Column(String, nullable=False)
    rules = Column(Text, nullable=True)
    archived_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=_now)
    updated_at = Column(DateTime, default=_now, onupdate=_now)


class ManualStrategyTag(Base):
    """一笔单贴的手动策略（rev 61），按 (用户, MT5 账号, 仓位编号) 一行，和 closed_trades 的分组键一致。

    下单那一刻还没有单号：先按 client_order_id 存一行（mt5_login / ticket 为空），读标签时到 orders 表找
    那张单的 login 和 ticket 补上——不管单子是哪条路成交的都能补到。挂单的单号在 MT5 里就是成交后仓位的编号，
    所以挂单贴的标签成交后自然跟着仓位走。
    One tagged trade (rev 61), keyed (user, MT5 login, position ticket) like closed_trades. At order time there
    is no ticket yet, so a row is first stored by client_order_id and resolved from the orders table when tags
    are read — whichever path filled it. A pending order's ticket becomes the position id in MT5, so its tag
    follows the position after it fills."""
    __tablename__ = "manual_strategy_tags"
    __table_args__ = (
        UniqueConstraint("user_id", "mt5_login", "ticket", name="uq_manual_tag_position"),
        UniqueConstraint("user_id", "client_order_id", name="uq_manual_tag_client_order"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    strategy_id = Column(String, ForeignKey("manual_strategies.id"), nullable=False, index=True)
    mt5_login = Column(String, nullable=True)
    ticket = Column(BigInteger, nullable=True)  # 64 位理由见 Order.ticket / 64-bit, see Order.ticket
    client_order_id = Column(String, nullable=True)
    created_at = Column(DateTime, default=_now)
    updated_at = Column(DateTime, default=_now, onupdate=_now)
