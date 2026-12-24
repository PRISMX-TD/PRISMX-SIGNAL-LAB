"""信号、订单、成交、自动托管 / signals, orders, closed trades, auto-manage"""
from sqlalchemy import (
    BigInteger, Boolean, Column, DateTime, Float, ForeignKey, Index, Integer, String, Text,
    UniqueConstraint,
)

from app.core.database import Base
from .common import _now, _uuid


# 外部策略信号的来源：TradingView 警报与 MT5 信号 EA。胜率统计只看这两类，
# 不含 mock 引擎。新增来源时在这里补上，统计口径自动跟随。
# Sources of external strategy signals: TradingView alerts and the MT5 signal
# EA. Win-rate stats count only these (never the mock engine); add new sources
# here and every stats query follows.
EXTERNAL_SIGNAL_SOURCES = ("tradingview", "mt5")


class Signal(Base):
    """交易信号 / Trading signal."""
    __tablename__ = "signals"
    __table_args__ = (
        # 过期扫描按 (status, expire_at) 查询 / expiry sweep filters on (status, expire_at)
        Index("idx_signals_status_expire", "status", "expire_at"),
        # 行情驱动的胜负判定按 (symbol, result) 查询"该品种下所有未判定信号"，
        # 与 status/expire_at 完全独立——一个信号过期后仍可能继续追踪到胜负。
        # Price-driven resolution looks up "all unresolved signals for a symbol"
        # by (symbol, result); independent of status/expire_at — a signal can
        # keep being tracked toward a result after it's already EXPIRED for
        # trading purposes.
        Index("idx_signals_symbol_result", "symbol", "result"),
        # 信号列表（created_at 倒序前 50）、每日计数与回放（created_at 窗口）；
        # 胜率/策略分析先按 source 过滤再取时间窗口（rev 29）。
        # The list (newest 50), daily counts and replay window on created_at;
        # win rate / strategy analysis filter on source then a time window (rev 29).
        Index("idx_signals_created_at", "created_at"),
        Index("idx_signals_source_created", "source", "created_at"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    symbol = Column(String, nullable=False)
    side = Column(String, nullable=False)  # BUY / SELL
    entry = Column(Float)
    stop_loss = Column(Float)
    take_profit = Column(Float)
    indicator = Column(String)
    # 来源：mock 内置引擎 / tradingview Webhook / mt5 信号 EA / source of the signal
    source = Column(String, default="mock")
    # 外部唯一编号（如 TradingView 警报自带的 id），用于去重，可空。
    # External unique id (e.g. from a TradingView alert) for dedup; nullable.
    external_id = Column(String, nullable=True, unique=True, index=True)
    status = Column(String, default="ACTIVE")  # ACTIVE / EXPIRED
    created_at = Column(DateTime, default=_now)
    expire_at = Column(DateTime, nullable=True)

    # 胜负判定：与 status 完全独立的第二条状态线。信号一出现即视为已进场，
    # 不受 10 分钟 status 过期影响，一直追踪到真正碰到止盈/止损，或超过
    # SIGNAL_STALE_DAYS 仍无行情更新（判定为 STALE，数据源可能中断，不计入胜率）。
    # Result: a second status axis, fully independent of `status`. A signal is
    # treated as entered the moment it's created; tracking isn't cut off by the
    # 10-minute `status` expiry — it continues until price actually reaches TP
    # or SL, or until SIGNAL_STALE_DAYS pass with no price update at all (marked
    # STALE — likely a feed gap — and excluded from win-rate stats).
    result = Column(String, default="PENDING")  # PENDING / HIT_TP / HIT_SL / STALE
    resolved_at = Column(DateTime, nullable=True)
    # 价格基线：首次被行情判定逻辑观测到时的该品种 K 线高/低点快照。首次
    # 观测只记录基线、不判定胜负——那根 K 线可能早于信号创建就已经在形成，
    # 其高低点会混入信号创建前的价格波动。此后只有超出基线的新极值才计入
    # 判定，见 services/signal_resolution.py。
    # Price baseline: a snapshot of the symbol's bar high/low the first time
    # win/loss resolution observes this signal. The first observation only
    # records the baseline and never resolves — that bar may have started
    # forming before the signal existed, so its high/low can include
    # pre-signal price action. Only extremes beyond the baseline count from
    # then on; see services/signal_resolution.py.
    baseline_high = Column(Float, nullable=True)
    baseline_low = Column(Float, nullable=True)


class Order(Base):
    """下单指令与回执 / Order command and execution result."""
    __tablename__ = "orders"
    __table_args__ = (
        UniqueConstraint("user_id", "client_order_id", name="uq_user_client_order"),
        # 后台清扫按 status 查询 / the stale-order sweep filters on status
        Index("idx_orders_status", "status"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    signal_id = Column(String, ForeignKey("signals.id"), nullable=True)
    # 下单来源：STRATEGY = 个人策略信号；NULL = 按 signal_id 判跟单 / 图表（见 order_source_tag）
    # Order source: STRATEGY for personal strategy signals; NULL = SIG/CHART by signal_id.
    source = Column(String, nullable=True)
    client_order_id = Column(String, nullable=False)
    # 指令类型：ORDER 开仓 / CLOSE 平仓（含部分）/ MODIFY 改 SL·TP /
    #           PENDING 挂单（限价·止损）/ MODIFY_PENDING 改挂单 / CANCEL_PENDING 撤挂单
    # command action: ORDER (open) / CLOSE (incl. partial) / MODIFY (SL·TP) /
    #                 PENDING (place a limit·stop order) / MODIFY_PENDING (change its
    #                 trigger·SL·TP) / CANCEL_PENDING (remove one)
    action = Column(String, default="ORDER")
    symbol = Column(String, nullable=False)
    side = Column(String, nullable=False)
    volume = Column(Float, nullable=False)
    # 目标持仓 ticket（平仓/改单用）/ target position ticket (close/modify)
    #
    # 必须是 BigInteger 而不是 Integer：MT5 的票号是 ulong，而 Postgres 的 Integer
    # 是 int4，上限 2,147,483,647。越界的后果不是"存不下就截断"，是 commit 抛
    # DataError——成交之后才落库失败，于是真已成交的单被记成"指令超时未执行"，
    # 用户看到失败就重下，仓位翻倍。SQLite 的 INTEGER 本来就是 64 位，所以这条
    # 只对生产的 Postgres 有意义（迁移见 rev 25）。
    #
    # Must be BigInteger, not Integer: MT5 tickets are ulong while Postgres
    # Integer is int4 (max 2,147,483,647). Overflow does not truncate — it raises
    # DataError at commit, *after* the trade filled, so a real fill is recorded as
    # never-executed and the user re-places it. SQLite's INTEGER is already
    # 64-bit, so this matters only for production Postgres (see rev 25).
    ticket = Column(BigInteger, nullable=True)
    # 自定义/目标止损止盈（绝对价）/ custom or target SL & TP (absolute price)
    sl = Column(Float, nullable=True)
    tp = Column(Float, nullable=True)
    # 挂单的触发价（action=PENDING 时必填；其余指令为空）。
    #
    # 不复用 filled_price：那一列记的是"实际成交在哪"，是回执；这一列是"要在哪
    # 触发"，是指令。挂单成交后两者都有值且通常不相等（滑点、跳空），混在一列里
    # 会让"用户挂在哪"这个信息在成交那一刻被回执覆盖掉。
    #
    # The pending order's trigger price (required when action=PENDING, null
    # otherwise). Deliberately not reusing filled_price: that column records where
    # the order actually filled (a receipt), this one where it was asked to trigger
    # (a command). Both exist once a pending order fills and they usually differ, so
    # sharing a column would let the receipt erase where the user placed it.
    price = Column(Float, nullable=True)
    # 挂单类型：BUY_LIMIT / SELL_LIMIT / BUY_STOP / SELL_STOP（action=PENDING 时必填）。
    #
    # 显式存下来，而不是在执行层按「触发价在现价哪一侧」现推：限价和止损是两种
    # 完全相反的意图（一个在更好的价位等回调，一个在突破后追），而价格随时在动。
    # 桥接通道的指令最长可以在库里躺 5 分钟才被取走，那期间价格穿过触发价的话，
    # 现推就会把用户下的限价单静默变成止损单——方向一样、意图相反。
    #
    # The pending order's MT5 type. Stored rather than derived at execution time from
    # "which side of the market is the trigger price on": limit and stop are opposite
    # intents, and the market moves. A bridge command can sit up to five minutes
    # before it is fetched; if the price crosses the trigger in that window, deriving
    # would silently turn the user's limit order into a stop order.
    pending_type = Column(String, nullable=True)
    # 目标 MT5 账号 login（多账号路由用）/ target MT5 login for routing
    mt5_login = Column(String, nullable=True)
    status = Column(String, default="PENDING")  # PENDING / FILLED / REJECTED / FAILED / CANCELLED
    # 是否已下发给 EA（轮询模式用）/ delivered to EA (used by polling mode)
    delivered = Column(Boolean, default=False)
    # 最近一次下发时间，用于超时重发判定 / last delivery time, for ack-timeout re-delivery
    delivered_at = Column(DateTime, nullable=True)
    mt5_ticket = Column(BigInteger, nullable=True)  # 64 位，理由见上面的 ticket / 64-bit, see ticket above
    # 成交后的真实仓位号。mt5_ticket 存的是订单号或成交号，与仓位号是不同的编号
    # 体系，不能拿来匹配平仓成交。Gateway 开仓后反查填入；Bridge 侧为空（那边靠
    # 魔术号码判归属，不需要这个）。
    # The real position id after a fill. mt5_ticket holds an order or deal ticket,
    # a different numbering space, so it can't be matched against closing deals.
    # Filled in for gateway opens; stays null for bridge (which attributes by
    # magic number and doesn't need it).
    mt5_position = Column(BigInteger, nullable=True)  # 64 位，理由见上面的 ticket / 64-bit, see ticket above
    filled_price = Column(Float, nullable=True)
    message = Column(String, nullable=True)
    trade_mode = Column(Integer, nullable=True)  # 成交时从账号行拷贝的不可变快照；-1=确认无法判定
    # 桥接最近一次把该仓位报为"仍持仓"的时间；用于拿 MT5 实时持仓对账个人胜率
    # ——平仓明细可能因桥接离线/手动平仓漏报，仅靠平仓记录会让仓位永远卡在
    # "进行中"。近期没被报为持仓、又没有完整平仓记录的仓位视为已在别处平掉、
    # 不再计入"进行中"（见 services/trade_performance.py）。
    # Last time the bridge reported this position as still open; used to
    # reconcile personal win-rate against MT5's live positions. Close-legs can
    # be missed (bridge offline / manual close), so relying on close records
    # alone strands positions at "进行中" forever. A position not seen open
    # recently and without a complete close record is treated as closed
    # elsewhere and dropped from the open count (see trade_performance.py).
    position_last_seen_open = Column(DateTime, nullable=True)
    # 下指令那一刻这笔仓位的原止损 / 原止盈（只 MODIFY 写）：0 = 原来没有，NULL = 不知道
    # （持仓快照读不到、或 rev 38 之前的旧行）。操作日志靠它把「止损改为 X」说成「设置 /
    # 移动 / 移除止损」。只在 INSERT 时写一次，之后不改——所以不碍 orders 的 HOT 更新。
    # 手动改单取自持仓快照（connection_manager.find_position_shared），自动仓管取自它
    # 评估时手里那份持仓（services/auto_manage.py）。
    # The position's SL / TP at the moment the command was issued (MODIFY only):
    # 0 = there was none, NULL = unknown (snapshot unreadable, or a pre-rev-38 row).
    # The activity log uses it to say "set / moved / removed the stop" instead of
    # just "stop changed to X". Written once at INSERT and never updated, so it
    # costs orders' HOT updates nothing. Manual modifies read it from the positions
    # snapshot (connection_manager.find_position_shared); auto-manage from the
    # position it is already evaluating (services/auto_manage.py).
    prev_sl = Column(Float, nullable=True)
    prev_tp = Column(Float, nullable=True)
    # 发 CLOSE / MODIFY 那一刻这笔仓位的手数，NULL = 不知道。判断「全平还是部分平」
    # 必须用它而不是 volume：桥接回执会把 volume 改写成实际成交手数，全平和部分平在
    # volume 上看起来一样。MODIFY 行也顺手写上（值本来就在手里），操作日志的改止损句子
    # 用它显示仓位手数。来源与 prev_sl 相同。
    # The position's volume when the CLOSE / MODIFY was issued, NULL = unknown.
    # "Full or partial close" must be judged from this, not volume: a bridge receipt
    # overwrites volume with the executed lots, which makes the two look alike.
    # MODIFY rows carry it too (the value is already in hand) for the SL/TP
    # sentence's position size.
    pos_volume = Column(Float, nullable=True)
    created_at = Column(DateTime, default=_now)
    updated_at = Column(DateTime, default=_now, onupdate=_now)


class Trend(Base):
    """多周期趋势快照：每个品种一条，后来的覆盖前面的。
    Multi-timeframe trend snapshot: one row per symbol, latest overwrites previous.
    由 TradingView 指标经 /api/webhook/trend 推送，仅在任一周期翻转时更新。
    Pushed by a TradingView indicator via /api/webhook/trend, only when a TF flips.
    """
    __tablename__ = "trends"

    id = Column(String, primary_key=True, default=_uuid)
    symbol = Column(String, nullable=False, unique=True, index=True)
    # 各周期趋势的 JSON 对象，如 {"M5":"UP","M15":"DOWN",...} / per-timeframe map as JSON
    timeframes = Column(Text, default="{}")
    updated_at = Column(DateTime, default=_now, onupdate=_now)


class ClosedTrade(Base):
    """一笔真实的 MT5 平仓明细（按 MT5 的成交记录，一次平仓/部分平仓一条）。

    由桥接程序上报：先用魔术号码（778899）在 MT5 成交历史里找出"哪些仓位是本
    平台开的"，再按仓位编号收集它们后续所有的平仓成交——不管那次平仓是通过
    网页发出的指令，还是用户直接在 MT5 客户端手动操作的，只要仓位编号对得上
    就会被记录。profit 是 MT5 自己算好的真实盈亏（账户货币），不是本平台估算的。

    A real MT5 close-leg record (one row per fill of a full/partial close,
    straight from MT5's own deal history).

    Reported by the bridge app: it first uses the magic number (778899) to find
    which positions this platform opened, then collects every subsequent
    closing deal for those position ids — regardless of whether the close was
    triggered by a web command or done manually in the MT5 terminal, as long as
    the position id matches. `profit` is MT5's own computed P&L (account
    currency), not an estimate made by this platform.
    """
    __tablename__ = "closed_trades"
    __table_args__ = (
        # 去重：桥接程序可能因重试重复上报同一笔成交 / dedup: the bridge may retry-report the same deal
        #
        # 键里必须带 mt5_login：MT5 的成交编号只在**单个交易服务器内**唯一，同一
        # 用户在两家券商各绑一个账号时完全可能撞号。原先的 (user_id, deal_ticket)
        # 会把第二个账号那笔真实成交当成"重复上报"静默丢弃，该仓位从此永远补不齐
        # 平仓手数、永远算不出胜负。与 idx_closed_trades_position 的分组键一致。
        # The key must include mt5_login: MT5 deal tickets are only unique within
        # one trade server, so a user with accounts at two brokers can legitimately
        # collide. The old (user_id, deal_ticket) silently dropped the second
        # account's real deal as a duplicate, leaving that position permanently
        # short of its closing volume and never resolvable.
        UniqueConstraint("user_id", "mt5_login", "deal_ticket", name="uq_user_login_deal_ticket"),
        # 胜率聚合按 (user_id, mt5_login, position_ticket) 分组求和 / win-rate
        # aggregation groups by (user_id, mt5_login, position_ticket)
        Index("idx_closed_trades_position", "user_id", "mt5_login", "position_ticket"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    mt5_login = Column(String, nullable=False)
    symbol = Column(String, nullable=False)
    side = Column(String, nullable=False)  # 原仓位方向 BUY/SELL / the position's original direction
    close_volume = Column(Float, nullable=False)  # 这一笔平仓的手数（可能是部分平仓）/ this leg's volume
    close_price = Column(Float, nullable=False)
    profit = Column(Float, nullable=False)  # MT5 计算的真实盈亏（账户货币）/ MT5's real P&L, account currency
    position_ticket = Column(BigInteger, nullable=False)  # 仓位编号，同一仓位的多次部分平仓共享；64 位理由见 Order.ticket / shared across partial closes; 64-bit, see Order.ticket
    deal_ticket = Column(BigInteger, nullable=False)  # MT5 成交编号，用于去重；64 位理由见 Order.ticket / MT5 deal ticket for dedup; 64-bit, see Order.ticket
    closed_at = Column(DateTime, nullable=False)
    # ---- MT5 历史「仓位」视图的其余字段（2026-09-07，rev 17）。全部可空：旧记录靠
    # 桥接 / 网关一次性回扫补齐（services/closed_trade_store.upsert_leg 只补空列）。
    # 手续费 / 隔夜利息 / 毛盈亏是**这条平仓腿**分摊到的份额，profit（净）= 三者之和；
    # 按仓位展示时把各腿加总即得 MT5 那一行。止损 / 止盈是平仓时的值：网关直接读成交
    # 记录；桥接读开仓单初值 + 触发平仓的服务器单价格，再由平台改单记录兜底，用户在
    # MT5 客户端手动改过的对不上。reason 是两条通道各自从枚举转好的名字
    # （SL / TP / CLIENT / EXPERT / MOBILE / WEB / SO / …），两边枚举数值不同。
    # The remaining MT5 "positions" history columns, all nullable and back-filled
    # for old rows. Fees / gross are this leg's allocated share (net profit is
    # their sum). SL/TP are the values at close; reason is a name mapped from
    # each channel's own enum (the two enums differ numerically).
    open_time = Column(DateTime, nullable=True)
    open_price = Column(Float, nullable=True)
    gross_profit = Column(Float, nullable=True)
    commission = Column(Float, nullable=True)
    swap = Column(Float, nullable=True)
    sl = Column(Float, nullable=True)
    tp = Column(Float, nullable=True)
    reason = Column(String, nullable=True)
    comment = Column(String, nullable=True)
    # 服务端能否为这条记录背书：该平仓腿的 (账号, 仓位编号) 是否对得上本平台
    # 一笔已成交的开仓订单。
    #
    # 存在的理由是信任边界：这张表的数据由用户自己电脑上的桥接程序上报，凭的是
    # 该用户自己的 API Token。"只收本平台开的仓位"这条规则原本**只跑在客户端**
    # （靠魔术号码筛选），服务端收到什么写什么——也就是说，任何人都能用自己的
    # token 直接 POST 一批凭空捏造的盈利记录进来。gateway 通道一直是做这个核对的
    # （见 routers/gateway.py 的 _save_closed_trades 用 orders.mt5_position 反查），
    # 这一列把同一道核对补给了桥接通道。
    #
    # 核不过的记录**照常入库**（可能是回执丢失、历史数据等正当原因，不能因为
    # 存疑就丢掉用户真实的交易记录），只是打上 False；任何"对外代表用户成绩"
    # 的统计都应当只认 True。NULL = 本列上线前写入的历史行，无从判定。
    #
    # 局限，需如实认知：它能挡住"凭空捏造整个仓位"，但挡不住"给一个真实仓位报
    # 一个假盈亏"——后者需要独立于用户的行情源才能验证，本平台没有。
    #
    # Whether the server can vouch for this leg: does its (login, position id)
    # match a filled opening order this platform actually placed? The data
    # arrives from the user's own machine authenticated by their own API token,
    # and the "only platform-opened positions" rule used to run *client-side*
    # only, so anyone could POST fabricated profits. Unverifiable rows are still
    # stored (a lost fill callback is a legitimate cause) but flagged False; any
    # statistic that represents a user's record to others must require True.
    # NULL = written before this column existed. It stops fabricated positions,
    # not a forged profit on a real one — that would need an independent price
    # source this platform doesn't have.
    verified = Column(Boolean, nullable=True)
    created_at = Column(DateTime, default=_now)


class AutoManageSettings(Base):
    """自动仓位管理设置（PRO 专属），每个用户一条。

    所有阈值以 R 为单位——R = 仓位开仓时的止损距离 |入场价 - 初始止损|。
    开仓时没有止损的仓位无法定义 R，自动管理会跳过它们。

    Auto position-management settings (PRO only), one row per user.
    All thresholds are in R units — R = the position's initial stop distance
    |entry - initial SL|. Positions opened without a stop have no defined R
    and are skipped.
    """
    __tablename__ = "auto_manage_settings"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, unique=True, index=True)
    # 总开关 / master switch
    enabled = Column(Boolean, default=False, nullable=False)
    # 保本：浮盈达到 trigger R 时把止损移到入场价 / break-even: move SL to entry at trigger R
    be_enabled = Column(Boolean, default=True, nullable=False)
    be_trigger_r = Column(Float, default=1.0, nullable=False)
    # 追踪止损：浮盈达到 trigger R 后，止损跟随现价保持 distance R 的距离
    # trailing stop: once past trigger R, SL follows price at distance R behind
    trail_enabled = Column(Boolean, default=False, nullable=False)
    trail_trigger_r = Column(Float, default=1.5, nullable=False)
    trail_distance_r = Column(Float, default=1.0, nullable=False)
    # 分批止盈：浮盈达到 trigger R 时平掉 fraction 比例的仓位（每仓只执行一次）
    # partial take-profit: close `fraction` of the position at trigger R (once per position)
    ptp_enabled = Column(Boolean, default=False, nullable=False)
    ptp_trigger_r = Column(Float, default=1.0, nullable=False)
    ptp_fraction = Column(Float, default=0.5, nullable=False)
    updated_at = Column(DateTime, default=_now, onupdate=_now)


class AutoManagedPosition(Base):
    """自动仓位管理的每仓状态：初始止损距离快照 + 分批止盈是否已执行。

    R 的分母必须用"开仓时"的止损距离——止损被移动后 |入场-当前SL| 会变，
    所以在第一次见到该仓位时就把入场价/初始止损拍下来存档。

    Per-position state for auto management: a snapshot of the initial stop
    distance plus whether the partial take-profit already fired. The R
    denominator must be the stop distance AT OPEN — |entry - current SL|
    changes once the stop is moved — so entry/initial SL are snapshotted the
    first time the position is seen.
    """
    __tablename__ = "auto_managed_positions"
    __table_args__ = (
        UniqueConstraint("user_id", "position_ticket", name="uq_auto_pos_user_ticket"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    position_ticket = Column(BigInteger, nullable=False)  # 64 位理由见 Order.ticket / 64-bit, see Order.ticket
    mt5_login = Column(String, nullable=True)
    entry = Column(Float, nullable=True)
    initial_sl = Column(Float, nullable=True)  # 0/None = 开仓无止损，无法自动管理 / no SL at open, unmanageable
    risk = Column(Float, nullable=True)  # |entry - initial_sl|；None = 无法定义 R / undefined R
    partial_done = Column(Boolean, default=False, nullable=False)
    created_at = Column(DateTime, default=_now)
    updated_at = Column(DateTime, default=_now, onupdate=_now)
