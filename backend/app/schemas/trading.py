"""自定义策略、MT5 账户、信号、下单 / user strategies, MT5 accounts, signals, orders"""
from datetime import datetime
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, Field, field_validator, model_validator

from app.services.strategy.presets import TEMPLATE_KEYS as STRATEGY_TEMPLATES
from .common import LOGIN_PATTERN, SUFFIX_PATTERN, SYMBOL_PATTERN, _normalize_symbol


# ---------- 自定义策略 / User strategies ----------
# 模板清单的唯一来源在引擎侧（services/strategy/presets.py）。此前这里有两份
# 硬写的 Literal，加一个模板要改三处、漏一处就是"能建不能回测"的静默不一致。
# 品种数/周期数的上限同理不在这里硬写：它们的唯一来源是 rules.MAX_SYMBOLS /
# MAX_INTERVALS，由端点校验并返回点名上限值的 400。
# The template list has a single source of truth on the engine side
# (services/strategy/presets.py). There used to be two hardcoded Literals here;
# adding a template meant editing three places, and missing one produced a
# silent "creatable but not backtestable" inconsistency. Symbol/interval count
# caps likewise aren't hardcoded here — rules.MAX_SYMBOLS / MAX_INTERVALS own
# them, and the endpoint returns a 400 naming the actual limit.


def validate_template_key(v: str | None) -> str | None:
    """两个请求模型共用的模板名校验器，取代原先各写一遍的 Literal。
    Shared template-name validator for both request models, replacing the
    per-model Literals."""
    if v is None:
        return None
    if v not in STRATEGY_TEMPLATES:
        raise ValueError(f"未知模板 {v}，可选 {list(STRATEGY_TEMPLATES)} / unknown template")
    return v


class SessionFilterIn(BaseModel):
    """交易时段过滤：UTC+8 小时区间，左闭右开。startHour > endHour 表示跨零点。
    Session filter: UTC+8 hour range, half-open. startHour > endHour spans
    midnight."""

    startHour: int = Field(ge=0, le=23)
    endHour: int = Field(ge=0, le=23)


class StrategyCreate(BaseModel):
    # template 现在只是"从哪个预设起步"的记录，可以完全不传（纯自定义 AST）。
    # 不传 rules 时用该 template 的预设 AST；两者都不传则 400。
    # `template` is now just a record of which preset this started from and may
    # be omitted entirely (pure custom AST). With no `rules`, the template's
    # preset AST is used; omitting both is a 400.
    template: str | None = None
    # 用户自定义名称，留空由前端按模板名兜底 / user-given name; frontend falls back to the template label when empty
    name: str | None = Field(default=None, max_length=60)
    rules: dict | None = None
    symbol: str = Field(min_length=1, max_length=20)
    interval: str = Field(min_length=1, max_length=4)
    stopLossMethod: Literal["percent", "steps", "atr"] = "percent"
    stopLossValue: float = Field(default=1.0, gt=0, le=1_000_000)
    takeProfitMethod: Literal["rr", "percent", "steps", "atr"] = "rr"
    takeProfitValue: float = Field(default=2.0, gt=0, le=1_000_000)
    # 一次一单：开着仓时不再触发新信号，关闭则只要条件满足就触发
    # One trade at a time: no new signal while a position is open; off means
    # any bar meeting the condition fires regardless
    oneTradeAtATime: bool = True
    exitTimeoutBars: int | None = Field(default=None, ge=1, le=1000)
    sessionFilter: SessionFilterIn | None = None
    dailySignalCap: int | None = Field(default=None, ge=1, le=100)
    cooldownMinutes: int | None = Field(default=None, ge=1, le=10_080)

    @field_validator("template")
    @classmethod
    def _check_template(cls, v: str | None) -> str | None:
        return validate_template_key(v)

    @field_validator("symbol")
    @classmethod
    def _check_symbol(cls, v: str) -> str:
        return _normalize_symbol(v)


class StrategyUpdate(BaseModel):
    name: str | None = Field(default=None, max_length=60)
    rules: dict | None = None
    symbol: str | None = Field(default=None, min_length=1, max_length=20)
    interval: str | None = Field(default=None, min_length=1, max_length=4)
    stopLossMethod: Literal["percent", "steps", "atr"] | None = None
    stopLossValue: float | None = Field(default=None, gt=0, le=1_000_000)
    takeProfitMethod: Literal["rr", "percent", "steps", "atr"] | None = None
    takeProfitValue: float | None = Field(default=None, gt=0, le=1_000_000)
    oneTradeAtATime: bool | None = None
    exitTimeoutBars: int | None = Field(default=None, ge=1, le=1000)
    sessionFilter: SessionFilterIn | None = None
    dailySignalCap: int | None = Field(default=None, ge=1, le=100)
    cooldownMinutes: int | None = Field(default=None, ge=1, le=10_080)
    enabled: bool | None = None

    @field_validator("symbol")
    @classmethod
    def _check_symbol(cls, v: str | None) -> str | None:
        return None if v is None else _normalize_symbol(v)


class StrategyOut(BaseModel):
    id: str
    template: str | None = None
    name: str | None = None
    rules: dict
    symbol: str
    interval: str
    stopLossMethod: str
    stopLossValue: float
    takeProfitMethod: str
    takeProfitValue: float
    oneTradeAtATime: bool
    exitTimeoutBars: int | None = None
    sessionFilter: dict | None = None
    dailySignalCap: int | None = None
    cooldownMinutes: int | None = None
    enabled: bool
    createdAt: datetime


class StrategyBacktestRequest(BaseModel):
    # 回测一次只跑一个 (品种, 周期) 组合：多组合的净值无法叠加成一条有意义的
    # 曲线（同时持多品种仓位是另一回事，不在本次范围）。前端要比多个组合就
    # 分别发请求。
    # A backtest covers exactly one (symbol, interval) pair: equity across pairs
    # can't be summed into one meaningful curve (holding positions in several
    # symbols at once is a different feature, out of scope). The frontend issues
    # one request per pair.
    template: str | None = None
    rules: dict | None = None
    symbol: str = Field(pattern=SYMBOL_PATTERN)
    interval: str
    stopLossMethod: Literal["percent", "steps", "atr"] = "percent"
    stopLossValue: float = Field(default=1.0, gt=0, le=1_000_000)
    takeProfitMethod: Literal["rr", "percent", "steps", "atr"] = "rr"
    takeProfitValue: float = Field(default=2.0, gt=0, le=1_000_000)
    oneTradeAtATime: bool = True
    exitTimeoutBars: int | None = Field(default=None, ge=1, le=1000)
    days: int = Field(default=90, ge=7, le=730)
    riskPct: float = Field(default=1.0, ge=0.1, le=3.0)
    capital: float = Field(default=10000, ge=1, le=1e9)
    mode: Literal["compound", "flat"] = "compound"

    @field_validator("template")
    @classmethod
    def _check_template(cls, v: str | None) -> str | None:
        return validate_template_key(v)


class StrategySignalOut(BaseModel):
    id: str
    strategyId: str
    symbol: str
    interval: str | None = None
    side: str
    entry: float
    stopLoss: float
    takeProfit: float
    result: str
    barsHeld: int
    resolvedAt: datetime | None = None
    createdAt: datetime


# ---------- API Token / MT5 连接凭证 ----------
class EATokenOut(BaseModel):
    # 明文 token 仅在重置（生成）响应中出现一次；查询时为 None（库中只存哈希）。
    # The plaintext token appears only once in the reset response; None on
    # reads (the DB stores just the hash).
    apiToken: str | None = None
    boundAccount: str | None = None


# ---------- 多账号 / Multi-account ----------
class MT5AccountOut(BaseModel):
    login: str
    server: str | None = None
    source: str | None = None
    accountName: str | None = None
    accountCurrency: str | None = None
    balance: float | None = None
    equity: float | None = None
    # 已用保证金（账户货币）。网页端拿它和 equity 算保证金比例；None = 还没刷新过
    # 或桥接版本太旧没上报，前端显示「—」，不要当成 0。
    # Margin in use; the web app derives the margin level from it and equity.
    # None = never refreshed / bridge too old to report it — render as "—", not 0.
    margin: float | None = None
    leverage: int | None = None
    company: str | None = None
    symbolSuffix: str | None = None
    online: bool = False
    lastHeartbeat: datetime | None = None
    # gateway 绑定已失效、需要用户重新输一次主密码（见 services/gateway_binding.py）。
    # 与 online 分开，是因为两者的用户动作完全不同：离线是"等一会儿或检查网关"，
    # 失效是"你必须去重新验证，否则永远不会自己好"。前端把它们显示成同一个灰色
    # 徽标，用户只会一直等下去。bridge 账号恒为 False。
    # A revoked gateway binding needing the main password re-entered. Kept
    # separate from `online` because the required user action differs: offline
    # means wait, revoked means act — rendering both as one grey badge would
    # leave the user waiting forever. Always False for bridge accounts.
    needsReverify: bool = False
    revokedReason: str | None = None
    # 账户类型：0=模拟，1=竞赛，2=实盘，None=尚未判定（见 services/account_type.py）。
    # 消费方（如比赛报名选择器）必须把 None 当"非实盘"处理，不能默认放行。
    # Account trade mode: 0=demo, 1=contest, 2=real, None=not yet determined
    # (see services/account_type.py). Consumers (e.g. the competition
    # registration picker) must treat None as "not real", never default-allow.
    tradeMode: int | None = None
    # 这个账号所在的券商组已知做不了的品种（券商基础名，如 BTCUSD），从网关的「组没有
    # 开通」拒单里学来（services/symbol_availability.py）。下单票据此提前说明并禁用下单。
    # Symbols this account's broker group is known not to offer (broker base names),
    # learned from the gateway's rejections; the order ticket warns and disables up front.
    blockedSymbols: list[str] = []


class AccountSuffixRequest(BaseModel):
    login: str = Field(pattern=LOGIN_PATTERN)
    symbolSuffix: str = Field(default="", pattern=SUFFIX_PATTERN)


# ---------- 信号 / Signal ----------
class SignalOut(BaseModel):
    id: str
    symbol: str
    side: str
    entry: float | None = None
    stopLoss: float | None = None
    takeProfit: float | None = None
    indicator: str | None = None
    status: str
    createdAt: datetime
    expireAt: datetime | None = None
    # 胜负判定：PENDING / HIT_TP / HIT_SL / STALE，与 status 独立 / independent of status
    result: str = "PENDING"
    resolvedAt: datetime | None = None


# ---------- 下单 / Order ----------
def _not_reserved(v: str) -> str:
    """auto_ / ca_ 开头留给系统自己（自动仓管、一键平仓的子指令），用户自带的会让记录和通知说错来源。
    auto_ and ca_ belong to the server (auto-management, close-all children); a client using them
    would have its order recorded and announced as the system's."""
    if v.startswith(("auto_", "ca_")):
        raise ValueError("clientOrderId 不能以 auto_ 或 ca_ 开头 / clientOrderId must not start with auto_ or ca_")
    return v


ClientOrderId = Annotated[str, AfterValidator(_not_reserved)]


class OrderRequest(BaseModel):
    signalId: str | None = Field(default=None, max_length=64)
    symbol: str = Field(pattern=SYMBOL_PATTERN)
    side: Literal["BUY", "SELL"]
    volume: float = Field(gt=0, le=10000, allow_inf_nan=False)
    clientOrderId: ClientOrderId = Field(min_length=1, max_length=64)
    # 目标 MT5 账号 login（多账号时指定）/ target MT5 login (multi-account)
    mt5Login: str | None = Field(default=None, pattern=LOGIN_PATTERN)
    # 自定义止损止盈（绝对价，省略则用信号默认值）/ custom SL·TP (absolute; falls back to signal)
    stopLoss: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    takeProfit: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    # 下单方式：MARKET 市价立刻成交（默认，与本字段出现前的行为一致）；
    # LIMIT / STOP 是挂单，在 price 上等触发，真的挂进 MT5。
    #
    # 只有「市价 / 限价 / 止损」三种，而不是 MT5 那四个类型名（BUY_LIMIT…）：
    # 方向已经由 side 说了，再要一个自带方向的类型名就有了两个真源，两者说法不一致
    # 时（side=BUY + type=SELL_LIMIT）无论信哪个都是猜。最终类型由 side × orderType
    # 在执行层拼出来。
    #
    # How to enter: MARKET fills now (the default, identical to the behavior before
    # this field existed); LIMIT / STOP place a real MT5 pending order waiting at
    # `price`. Only three values rather than MT5's four type names (BUY_LIMIT…):
    # `side` already carries the direction, and a type name that carries it too gives
    # two sources of truth that can disagree. The MT5 type is composed from
    # side × orderType at the execution layer.
    orderType: Literal["MARKET", "LIMIT", "STOP"] = "MARKET"
    # 下单来源：STRATEGY = 个人策略信号（券商备注 PRISMX-STRAT）；省略 = 按 signalId 判
    # 跟单（PRISMX-SIG）或图表（PRISMX-CHART）。
    # Order source: STRATEGY for personal strategy signals (comment PRISMX-STRAT);
    # omitted means SIG / CHART decided by signalId.
    source: Literal["STRATEGY"] | None = None
    # 反向跟单（2026-10-11）：按信号的**反方向**下单，止盈止损对调。只能和 signalId 一起用；
    # 方向必须正好是信号的反方向，后端按信号自己算出对调后的止损止盈（见 orders.place_order）。
    # Reverse copy (2026-10-11): trade *against* the signal with SL and TP swapped. Only
    # valid with a signalId; side must be the signal's opposite, and the backend derives
    # the swapped SL/TP from the signal itself (see orders.place_order).
    reverse: bool = False
    # 挂单的触发价（orderType != MARKET 时必填）/ trigger price, required unless MARKET
    price: float | None = Field(default=None, gt=0, allow_inf_nan=False)

    @model_validator(mode="after")
    def _pending_needs_price(self):
        """挂单必须带触发价；市价单不接受触发价。

        两个方向都拦：漏了价的挂单落库后会变成一条永远无法执行的指令（网关直接拒、
        桥接把它当 0 发出去），而给市价单带价则说明调用方以为自己在挂单——放过去
        就会立刻成交，与用户的意图正好相反。
        A pending order without a price becomes a command that can never execute; a
        price on a market order means the caller believed they were placing a pending
        one, and letting it through fills immediately instead — the opposite intent.
        """
        if self.orderType != "MARKET" and self.price is None:
            raise ValueError("挂单必须指定触发价 / a pending order needs a trigger price")
        if self.orderType == "MARKET" and self.price is not None:
            raise ValueError("市价单不接受触发价 / a market order takes no trigger price")
        return self


class ModifyPendingRequest(BaseModel):
    """改一张真实的 MT5 挂单：触发价 / 止损 / 止盈。

    三项都是「不传 = 保留现值」，止损止盈额外支持传 0 = 清除。触发价没有「清除」
    这回事，所以它只有「不传」和「改成某个正数」两种。

    为什么不复用 ModifyPositionRequest：那个的 stopLoss/takeProfit 默认值是 0，
    语义是「没说就清除」——对改持仓是历史包袱（调用方必须两条腿都填），照搬到
    挂单上会让一次「只拖触发价」的改单顺手把用户的止损止盈全抹掉。
    All three default to "keep"; 0 additionally clears SL/TP. Deliberately not
    ModifyPositionRequest, whose SL/TP default to 0 ("clear when unspecified") — a
    drag that only moves the trigger would wipe both stops.
    """
    clientOrderId: ClientOrderId = Field(min_length=1, max_length=64)
    ticket: int = Field(gt=0)
    symbol: str = Field(pattern=SYMBOL_PATTERN)
    mt5Login: str | None = Field(default=None, pattern=LOGIN_PATTERN)
    price: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    stopLoss: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    takeProfit: float | None = Field(default=None, ge=0, allow_inf_nan=False)

    @model_validator(mode="after")
    def _something_to_change(self):
        """三项全空的改单没有意义，拦在这里而不是让它一路走到券商。

        放过去的代价不只是白跑一趟：它会在 orders 表里留下一条看不出意图的
        MODIFY_PENDING 记录，日后排查「这张单到底被谁动过」时纯属噪声。
        An empty modify is refused here rather than at the broker: letting it through
        also leaves an intentless row in the orders table, pure noise when someone
        later asks who touched this order.
        """
        if self.price is None and self.stopLoss is None and self.takeProfit is None:
            raise ValueError("改单必须至少指定一项 / a modify must change at least one of price, stopLoss, takeProfit")
        return self


class CancelPendingRequest(BaseModel):
    """撤销一张真实的 MT5 挂单（按券商票号）。

    与 POST /orders/{id}/cancel 是两回事：那个撤的是平台侧还没被桥接取走的指令行，
    这个撤的是已经挂在券商服务器上的订单。
    Distinct from POST /orders/{id}/cancel, which voids a platform command row that
    was never dispatched; this removes an order that already sits at the broker.
    """
    clientOrderId: ClientOrderId = Field(min_length=1, max_length=64)
    ticket: int = Field(gt=0)
    symbol: str = Field(pattern=SYMBOL_PATTERN)
    mt5Login: str | None = Field(default=None, pattern=LOGIN_PATTERN)


class ClosePositionRequest(BaseModel):
    clientOrderId: ClientOrderId = Field(min_length=1, max_length=64)
    ticket: int = Field(gt=0)
    symbol: str = Field(pattern=SYMBOL_PATTERN)
    side: Literal["BUY", "SELL"]
    mt5Login: str | None = Field(default=None, pattern=LOGIN_PATTERN)
    # 平仓手数；省略或为 0 表示全平 / volume to close; omit or 0 means full close
    volume: float | None = Field(default=None, ge=0, le=10000, allow_inf_nan=False)


class ModifyPositionRequest(BaseModel):
    clientOrderId: ClientOrderId = Field(min_length=1, max_length=64)
    ticket: int = Field(gt=0)
    symbol: str = Field(pattern=SYMBOL_PATTERN)
    side: Literal["BUY", "SELL"]
    mt5Login: str | None = Field(default=None, pattern=LOGIN_PATTERN)
    # 新的止损止盈（绝对价，0 表示清除）/ new SL·TP (absolute; 0 clears)
    stopLoss: float = Field(default=0.0, ge=0, allow_inf_nan=False)
    takeProfit: float = Field(default=0.0, ge=0, allow_inf_nan=False)


class OrderOut(BaseModel):
    id: str
    clientOrderId: str
    signalId: str | None = None
    action: str = "ORDER"
    symbol: str
    side: str
    volume: float
    ticket: int | None = None
    mt5Login: str | None = None
    status: str
    mt5Ticket: int | None = None
    filledPrice: float | None = None
    # 挂单的触发价（action=PENDING 才有）。与 filledPrice 并存且通常不等：
    # 前者是"挂在哪"，后者是"成交在哪"。
    # A pending order's trigger price (action=PENDING only). Coexists with
    # filledPrice and usually differs: where it waits vs. where it filled.
    price: float | None = None
    # 挂单类型 BUY_LIMIT / SELL_LIMIT / BUY_STOP / SELL_STOP（action=PENDING 才有）
    # The MT5 pending type (action=PENDING only)
    pendingType: str | None = None
    # 反向信号单（下单时选了「反向信号」：方向与信号相反、止盈止损对调）。订单列表据此打标。
    # A reverse-signal order (opposite side to the signal, TP/SL swapped); the order list tags it.
    reverse: bool = False
    message: str | None = None
    createdAt: datetime
    updatedAt: datetime


class CloseAllRequest(BaseModel):
    """一键平仓：把范围内的持仓全部排成 CLOSE 指令。

    clientOrderId 是**整批**的编号，服务端会给每条子指令拼成
    `ca_<clientOrderId>#<ticket>`；40 字符的上限是给前缀、分隔符和票号留位置
    （子指令仍要落进 64 字符的 client_order_id 列）。
    clientOrderId identifies the *batch*; children are `ca_<id>#<ticket>`, and
    the 40-char cap leaves room for the prefix, separator and ticket inside the
    64-char client_order_id column.
    """
    clientOrderId: ClientOrderId = Field(min_length=1, max_length=40)
    # 只平这个账号的仓；不传表示当前用户名下全部账号
    # Scope to one account; omitted means every account of this user
    mt5Login: str | None = Field(default=None, pattern=LOGIN_PATTERN)


class CloseBatchRequest(CloseAllRequest):
    """批量平仓：只平 tickets 里的那几笔（只平盈利 / 亏损 / 买单 / 卖单 / 某个品种，由前端挑）。

    单独一个接口而不是给 close-all 加可选字段：旧后端会把不认识的字段丢掉，
    前端发过去就成了「全部平仓」。新接口在旧后端上是 404，平不掉任何东西。
    Close only the listed tickets. A separate route rather than an optional field on
    close-all: an old backend drops unknown fields and would close everything, while
    this route simply 404s there.
    """
    tickets: list[int] = Field(min_length=1, max_length=200)


class CloseAllOut(BaseModel):
    """一键平仓的受理回执。

    注意这是"已受理"，不是"已成交"：网关账号的执行放在后台（单笔最坏 65 秒），
    桥接账号的由桥接轮询取走，结果统一沿 ORDER_UPDATE / POSITIONS 推送回来。
    An acceptance receipt, not a fill report — execution happens off the request
    and results arrive over the existing pushes.
    """
    batchId: str
    # 范围内看到的持仓数 / positions seen in scope
    requested: int
    # 本次新排下去的平仓指令数 / close commands queued by this call
    queued: int
    # 已有平仓指令在途、本次跳过的仓位数 / positions already being closed
    skipped: int
    orders: list[OrderOut] = []
