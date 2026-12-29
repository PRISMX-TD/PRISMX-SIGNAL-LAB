"""下单路由：提交下单、查询订单 / Orders router: place & query orders.

所有指令落库为 PENDING，由 PRISMX Bridge 轮询 /api/bridge/poll 拉取执行；
Gateway 来源的账号（Make Capital）不走桥接轮询，落库后由后端直接调 gateway HTTP
实时执行。
All commands are persisted as PENDING and fetched by the PRISMX Bridge via
/api/bridge/poll. Gateway-sourced accounts (Make Capital) skip the bridge
polling path — the backend calls the gateway HTTP directly after persisting.
"""
import asyncio
import logging
import re
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, Response
from starlette.concurrency import run_in_threadpool
from sqlalchemy import and_, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.database import get_db, release_connection
from app.core.rate_limit import hit_limit, limiter
from app.core.strategy_limits import user_limiter
from app.models import ClosedTrade, MT5Account, Order, Signal, User
from app.schemas import (
    CancelPendingRequest,
    ModifyPendingRequest,
    CloseAllOut,
    CloseAllRequest,
    CloseBatchRequest,
    ClosePositionRequest,
    ModifyPositionRequest,
    OrderOut,
    OrderRequest,
)
from app.schemas.common import SYMBOL_PATTERN
from app.services.connection_manager import manager
from app.services.deps import (get_current_user, is_account_online,
                               validate_order, validate_sl_tp_direction)
from app.services.symbol_aliases import is_volume_on_step, lot_step, min_lot, symbol_match_set
from app.services import bridge_wake, close_all
from app.services.closed_trade_store import _base_symbol
from app.services.gateway_binding import gateway_first, not_removed
# 网关执行与订单载荷都搬到了 services（2026-09-06）：自动仓管与 routers/bridge 现在
# 直接 import 服务模块，不再反向 import 本路由。这里的下划线别名只供本文件内部用。
# Gateway execution and order payload helpers live in services now; auto-manage
# and routers/bridge import them directly instead of this router. The
# underscored aliases below are for this file's own call sites only.
from app.services.gateway_execute import (
    ORDER_REPLY_WITHIN,
    apply_trade_result,
    commit_keep_loaded,
    gateway_account,
    is_gateway_target,
    mark_delivered,
    try_gateway_execute as _try_gateway_execute,
)
from app.services.gateway_client import (
    TradeRsp,
    get_trade_result as gw_trade_result,
    run_on_main_loop,
)
from app.services.order_payload import (
    ORDER_SOURCE_REVERSE,
    is_stale_pending,
    order_update_payload,
    serialize_order as _serialize,
    void_stale_order_if_pending,
)
from app.services.pending_orders import gateway_logins, push_gateway_pending_orders, submit_to_main_loop
from app.services import market_hours
from app.services.plans import is_realtime_plan, max_mt5_accounts, plan_slot_rows
from app.services import shared_cache
from app.services.trade_performance import (
    TRADE_CACHE_TTL,
    closed_trades_cache_key,
    compute_personal_winrate,
    winrate_cache_key,
)

logger = logging.getLogger("prismx.orders")

router = APIRouter(prefix="/orders", tags=["orders"])

# 说明：下单/平仓/改单端点声明为普通 def——FastAPI 会放到线程池执行，
# 同步 SQLAlchemy 查询不再阻塞事件循环（WS 推送与桥接轮询共用该循环）。
# Note: these endpoints are plain `def` so FastAPI runs them in a thread pool;
# the blocking SQLAlchemy calls no longer stall the event loop shared by the
# WebSocket pushes and bridge polling.

# 预热：网页与接口不同域名，浏览器在每个地址的第一次 POST 之前要先发一次
# 「问路」请求（CORS 预检），平仓里约六成、下单里约四成因此多跑一趟网络。页面在用户打开下单
# 弹窗 / 看着持仓时先对这几个地址发一个空的 OPTIONS，把问路结果和连接都备好（前端
# api/tradeWarm.ts）。不鉴权、不碰数据库、什么都不做；预检本身由 CORS 中间件答，走不到这里。
# Warm-up: the site and API are on different origins, so a browser's first POST to each URL is
# preceded by a CORS preflight — an extra network round trip on ~60% of closes and ~40% of opens.
# Pages send an empty OPTIONS to these URLs while the order sheet is open or positions are shown,
# so the preflight answer and the connection are ready (frontend api/tradeWarm.ts). No auth, no
# database, no effect; the preflight itself is answered by the CORS middleware.
@router.options("", status_code=204, include_in_schema=False)
@router.options("/close", status_code=204, include_in_schema=False)
@router.options("/modify", status_code=204, include_in_schema=False)
async def warm_trade_route() -> Response:
    return Response(status_code=204)


@router.post("", response_model=OrderOut)
@limiter.limit(settings.RATE_LIMIT_ORDER)
def place_order(
    request: Request,
    req: OrderRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """提交下单：风控 + 幂等，落库为 PENDING 等待桥接拉取。
    Place an order: risk check + idempotency; persist as PENDING for the bridge.
    """
    # 0) 指定了目标账号就校验归属，防止传入不属于自己/不存在的 mt5Login——
    #    否则该单会绕过下面的"按净值限手数"风控（找不到账号 → equity 为
    #    None → 跳过净值上限），入库后再滞留 5 分钟被作废，白白坑一次用户。
    #    与 /orders/close、/orders/modify 的 _assert_account_owned 校验对齐。
    #    Verify ownership when a target account is named, so a mt5Login that
    #    isn't the user's (or doesn't exist) can't be submitted — otherwise the
    #    order bypasses the equity-based lot cap below (no account → equity None
    #    → cap skipped) only to sit 5 minutes and get voided, wasting the user's
    #    attempt. Mirrors the _assert_account_owned check in close/modify.
    # 归属校验并入下面那次账号查询（一笔下单只查一次 mt5_accounts；下游网关执行和
    # trade_mode 打章直接复用这一行）。
    # The ownership check reuses the single accounts query below; the gateway execution
    # and the trade_mode stamp reuse that row too.

    # 1) 风控校验：按净值粗估手数上限。指定了目标账号就用它；没指定但只有
    #    一个账号在线时，也用那唯一的在线账号——它正是桥接稍后单账号兜底
    #    路由会实际打过去的目标（见 bridge.py 的 target 逻辑），不取它的净值
    #    会让"不传 mt5Login"变成绕开净值上限的漏洞。只有多个账号在线、
    #    确实无法确定目标账号时才不做净值校验（后面的 online_count 检查会
    #    直接拒单，不会走到下单这一步）。
    #    Risk validation: cap volume by equity. Use the named target account if
    #    given; if none was given but exactly one account is online, use that
    #    one too — it's exactly the account the bridge's single-account
    #    fallback would route the order to (see bridge.py's `target` logic),
    #    so skipping its equity would let omitting mt5Login bypass the cap
    #    entirely. Only when multiple accounts are online (target genuinely
    #    unknown) is the equity check skipped — but that case is rejected
    #    outright by the online_count check below before an order is ever placed.
    accounts = db.query(MT5Account).filter(MT5Account.user_id == user.id, not_removed()).all()
    online_accounts = [acc for acc in accounts if is_account_online(acc)]
    target_acc = None
    if req.mt5Login:
        same = [acc for acc in accounts if acc.login == req.mt5Login]
        # 同号两条记录时直连优先 / the gateway row wins over a bridge twin
        target_acc = next((acc for acc in same if acc.source == "gateway"), same[0] if same else None)
        if target_acc is None:
            raise HTTPException(status_code=404, detail="账号不存在或不属于当前用户 / Account not found")
    elif len(online_accounts) == 1:
        target_acc = online_accounts[0]
    # 0b) 套餐账户名额（审计 A2）：降级 / 试用到期后多出来的 gateway 账号不能再开仓。桥接那边
    #     早就只让「按 login 升序的前 N 个」在线（routers/bridge.py 的 allowed_bound），网关
    #     通道此前只在绑定那一刻查名额，旧绑定照样能下单。平仓 / 改单 / 撤单不受影响。
    # 0b) Plan account slots (audit A2): a gateway account left over the limit after a
    #     downgrade or an expired trial may not open. The bridge already keeps only the
    #     first N logins online (routers/bridge.py allowed_bound); the gateway channel
    #     checked the limit only at bind time. Closes / modifies / cancels stay allowed.
    if _over_plan_account_limit(user.plan, accounts, target_acc):
        raise HTTPException(
            status_code=403,
            detail=f"已达到账户数上限（{max_mt5_accounts(user.plan)}），请升级或删除旧账号",
        )
    equity = target_acc.equity if target_acc and target_acc.equity else None
    validate_order(req.symbol, req.side, req.volume, equity)

    # 1b) 交易时段：MT5 不能交易的时候平台也不收单（周末只有加密货币能下）。放在
    #     幂等与落库之前——休市单根本不该成为一条 PENDING 指令，否则桥接 / 网关会
    #     把它发到券商，MT5 挂成「request adding」。按目标账号（网关账号时）的组解析
    #     品种后缀；没有目标账号就按品种表最短匹配，网关不可达退回固定周末日历。
    # 1b) Market hours: when MT5 cannot trade, neither does the platform (weekends:
    #     crypto only). Before idempotency and persistence — a closed-market order
    #     must never become a PENDING command, or the bridge / gateway forwards it
    #     and MT5 parks it as "request adding".
    gw_login = None
    if target_acc is not None and target_acc.source == "gateway":
        try:
            gw_login = int(target_acc.login)
        except (TypeError, ValueError):
            gw_login = None
    # 时段缓存没命中就要等网关，等之前先还连接；命中时不多花一次往返。此处还没有任何写入，
    # 幂等检查、账号重查都在后面，不受影响。
    # A cache miss waits on the gateway, so release first; a hit pays no extra round trip.
    # Nothing has been written yet; idempotency and account rechecks come later, unchanged.
    if market_hours.needs_gateway(req.symbol, gw_login):
        release_connection(db)
    market_hours.assert_market_open(req.symbol, gw_login)

    # 未指定目标账号且有多个账号在线：直接拒单并提示，而不是让指令
    # 静默滞留 5 分钟后作废（桥接只在恰好一个在线账号时才能兜底路由）。
    # No target account while multiple accounts are online: reject with a
    # clear message instead of letting the command silently sit until the
    # 5-minute void (the bridge can only fall back when exactly one is online).
    if not req.mt5Login and len(online_accounts) > 1:
        raise HTTPException(
            status_code=400,
            detail="多个 MT5 账号在线，请指定目标账户 / Multiple accounts online; choose a target account",
        )

    # 2) 幂等：同一 clientOrderId 不重复下单 / idempotency by clientOrderId
    existing = (
        db.query(Order)
        .filter(Order.user_id == user.id, Order.client_order_id == req.clientOrderId)
        .first()
    )
    if existing:
        return _serialize(existing)

    # 3) 取信号的入场价与止损止盈（若提供 signalId）/ fetch entry, SL & TP from signal
    stop_loss = 0.0
    take_profit = 0.0
    # 反向跟单必须挂在一条真实存在的信号上：方向与止盈止损都要从信号推出来，
    # 没有信号就无从「反向」。/ A reverse copy needs a real signal to reverse.
    reverse = bool(req.reverse)
    if reverse and not req.signalId:
        raise HTTPException(status_code=400, detail="反向下单需要信号 / reverse order requires a signal")
    if req.signalId:
        sig = db.query(Signal).filter(Signal.id == req.signalId).first()
        if reverse and sig is None:
            raise HTTPException(status_code=404, detail="信号不存在 / Signal not found")
        if sig:
            # 拒绝按已过期信号下单，防止按过时价格成交。
            # Reject orders on an expired signal to avoid trading on stale prices.
            is_expired = sig.status == "EXPIRED"
            if not is_expired and sig.expire_at is not None:
                exp = sig.expire_at
                if exp.tzinfo is None:
                    exp = exp.replace(tzinfo=timezone.utc)
                is_expired = exp < datetime.now(timezone.utc)
            # FREE 只能用行情图表手动下单，不能跟信号下单：带 signalId 且信号仍
            # 有效时，FREE 一律拒绝（免费只看得到已过期信号，这里再兜底一层，
            # 防止有人拿到一条仍在有效期内的 signalId——如降级前保存的——绕过）。
            # 不带 signalId 的手动图表下单不走这里，任何等级都放行。
            # FREE users may trade manually from the chart but not by following
            # signals: with a signalId on a still-live signal, FREE is rejected
            # (FREE only ever sees expired signals; this is the server-side
            # backstop in case someone obtains a still-live signalId, e.g. one
            # saved before downgrading). Manual chart orders carry no signalId,
            # never reach here, and are allowed on any plan.
            if not is_realtime_plan(user.plan) and not is_expired:
                raise HTTPException(
                    status_code=403,
                    detail="免费版信号延迟显示，请升级查看实时信号后再下单 / Free tier sees delayed signals only; upgrade for real-time trading",
                )
            if is_expired:
                raise HTTPException(
                    status_code=409,
                    detail="信号已过期，无法下单 / Signal expired, cannot place order",
                )
            # 信号必须和这张单说的是同一个品种、同一个方向，否则拒单。
            #
            # 不校验的话，可以拿 A 品种的 signalId 去给 B 品种下单：下面两行会把 A 的
            # 止损止盈原样套到 B 上（黄金的 3900 当成欧元的止损），MT5 多半会以
            # invalid stops 拒掉，但这笔的 signal_id 已经记在订单上了——信号胜率的
            # 归因被污染，而那正是平台对外展示的数字。方向对不上同理。
            #
            # 用 symbol_match_set 而不是字面相等：同一个品种在信号侧与下单侧可能写法
            # 不同（BTCUSDT / BTCUSD、带不带券商后缀），直接比字符串会误伤正常下单。
            #
            # The signal must be for the same symbol and side as the order. Without
            # this, symbol A's signalId can be attached to an order on symbol B: the
            # two lines below then copy A's SL/TP onto B (gold's 3900 as a stop on
            # EURUSD). MT5 would usually reject it as invalid stops, but the
            # signal_id is already recorded on the order, polluting signal win-rate
            # attribution — the number the platform publishes. Same for a mismatched
            # side. Matching goes through symbol_match_set rather than string
            # equality because the two sides may legitimately spell a symbol
            # differently (BTCUSDT vs BTCUSD, broker suffixes).
            if sig.symbol and req.symbol.upper() not in symbol_match_set(sig.symbol):
                raise HTTPException(
                    status_code=400,
                    detail="信号与下单品种不一致 / signal and order symbol do not match",
                )
            # 反向跟单：方向必须正好是信号的反方向，止盈止损对调（信号的止盈当止损、
            # 止损当止盈）。对调由后端按信号自己算，不靠前端传——前端改过的止盈止损
            # 仍按下面「用户自定义覆盖」那条生效，与正向跟单一致。
            # Reverse copy: side must be exactly the signal's opposite and SL/TP swap
            # (the signal's TP becomes the stop, its SL the target), derived here from
            # the signal rather than trusted from the client. Values the user edited
            # still override below, exactly as for a forward copy.
            expected_side = (sig.side or "").upper()
            if reverse and expected_side:
                expected_side = "SELL" if expected_side == "BUY" else "BUY"
            if expected_side and req.side.upper() != expected_side:
                raise HTTPException(
                    status_code=400,
                    detail="信号与下单方向不一致 / signal and order side do not match",
                )
            if reverse:
                stop_loss = sig.take_profit or 0.0
                take_profit = sig.stop_loss or 0.0
            else:
                stop_loss = sig.stop_loss or 0.0
                take_profit = sig.take_profit or 0.0

    # 用户自定义 SL/TP 覆盖信号默认值 / user's custom SL·TP overrides signal defaults
    if req.stopLoss is not None:
        stop_loss = req.stopLoss
    if req.takeProfit is not None:
        take_profit = req.takeProfit

    # 止损止盈方向校验：两者都填时买单必须 SL<TP、卖单 SL>TP，挡住绕过前端
    # 直接发的"填反了"订单（前端已拦一层，这里是服务端兜底）。
    # SL/TP direction check (server-side backstop for the UI's own check).
    validate_sl_tp_direction(req.side, stop_loss, take_profit)

    # 挂单还能多校一层：触发价是已知的，所以止损止盈必须落在它正确的那一侧。
    # 市价单做不到这一步（后端没有报价），但挂单的入场价就写在请求里，放过去
    # 只会换来券商的 invalid stops——那时用户看到的只是一个裸返回码。
    # A pending order allows one more check the market path cannot do: its entry
    # price is in the request, so SL/TP must sit on the right side of it. Letting it
    # through only earns an "invalid stops" rejection from the broker, which reaches
    # the user as a bare retcode.
    pending_type = None
    if req.orderType != "MARKET":
        pending_type = f"{req.side}_{req.orderType}"
        _validate_pending_levels(req.side, req.price or 0.0, stop_loss, take_profit)

    # 4) 落库为 PENDING，等待桥接轮询拉取 / persist as PENDING for the bridge to poll
    #    注意 status 与 action 是两件事：status=PENDING 说的是「这条平台指令还没被
    #    执行」，action=PENDING 说的是「这条指令要在 MT5 里挂一张单」。挂单指令也
    #    从 status=PENDING 开始，执行成功后落 PLACED（见 gateway_execute）。
    #    status and action are unrelated: status=PENDING means "this platform command
    #    has not executed yet", action=PENDING means "what it asks for is an MT5
    #    pending order". A pending-order command also starts at status=PENDING and
    #    settles at PLACED once executed.
    order = Order(
        user_id=user.id,
        signal_id=req.signalId,
        # 带 signalId 的一律算跟单，不接受 STRATEGY 标记；反向跟单记 REVERSE。
        # A signalId always wins over STRATEGY; a reverse copy is recorded as REVERSE.
        source=(req.source if not req.signalId else (ORDER_SOURCE_REVERSE if reverse else None)),
        client_order_id=req.clientOrderId,
        action="ORDER" if req.orderType == "MARKET" else "PENDING",
        pending_type=pending_type,
        price=req.price,
        symbol=req.symbol,
        side=req.side,
        volume=req.volume,
        sl=stop_loss or None,
        tp=take_profit or None,
        # 没指定账号时回填上面解析出的唯一在线账号。桥接账号靠 bridge 的兜底
        # 路由也能成，但 gateway 账号必须有明确 login 才能直接执行，否则指令会
        # 一直悬在 PENDING（gateway 没有 bridge 来取）。
        # Fall back to the single online account resolved above. The bridge can
        # route without it, but gateway accounts need an explicit login to
        # execute — otherwise the command sits PENDING with no bridge to poll it.
        mt5_login=req.mt5Login or (target_acc.login if target_acc else None),
        status="PENDING",
    )
    # 成交后要给该用户的全部 gateway 账号推一帧持仓：账号行就在手里，趁现在算好，
    # 网关执行完就不必再查一次。口径与 pending_orders.gateway_logins 相同（未撤销；
    # accounts 本身已排除软删）。
    # The post-fill positions push covers all of the user's gateway logins. The rows
    # are already loaded, so work the list out now instead of querying after the fill.
    # Same rule as pending_orders.gateway_logins (not revoked; removed rows are already
    # excluded from accounts).
    gw_logins = [a.login for a in accounts if a.source == "gateway" and a.revoked_at is None]
    result, created = _commit_order_or_existing(
        db, order, user.id, req.clientOrderId, account=target_acc
    )
    # 并发撞上同一 clientOrderId：那笔已经存在（且已经或正在被执行），直接把它返回。
    # 绝不能拿被回滚掉的 order 再去调网关——见 _commit_order_or_existing 的说明。
    # Lost the race on this clientOrderId: the order already exists and is already
    # being executed. Never hand the rolled-back object to the gateway.
    if not created:
        return result

    # Gateway 账号实时执行，不走 bridge 轮询
    # 已经查到的目标账号行直接交给网关执行（它会自己复核 source == "gateway"）。
    # Hand the already-loaded target row to the gateway executor (it re-checks the source).
    gw_payload = _try_gateway_execute(
        db, order, account=target_acc, logins=gw_logins, reply_within=ORDER_REPLY_WITHIN)
    if gw_payload is not None:
        # 不再阻塞等主循环推完 WS、也不再多做一次 SELECT 刷新：try_gateway_execute
        # 收尾时订单字段已是最终值。ORDER_UPDATE 可能晚于本次 HTTP 响应到达——前端
        # 按订单 id 整条替换，先后顺序不影响最终状态。
        # Don't block on the WS push or re-SELECT the order: try_gateway_execute leaves
        # it final. ORDER_UPDATE may land after this HTTP response; the frontend
        # replaces by order id, so ordering doesn't matter.
        _push_gateway_payload(order, gw_payload)
        if order.action == "PENDING":
            _refresh_pending_after(db, order, gw_logins)
        return _serialize(order)

    return result


@router.get("", response_model=dict)
def list_orders(
    limit: int = 100,
    offset: int = 0,
    since: datetime | None = None,
    until: datetime | None = None,
    login: str | None = None,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """查询当前用户订单（先作废超时的 PENDING）。

    limit/offset 支持分页；since/until 可选，按 created_at 筛选时间范围
    （until 用 < 而非 <=，前端传"选中截止日+1天"实现"含当天"的直觉）。
    login 可选，只看某一个 MT5 账号的指令——过滤在 SQL 里做，所以 total 与
    分页数字始终和筛选结果一致（前端按页本地过滤会让页码算错）。与
    /orders/winrate 不同，这里不校验账号是否仍绑定：订单是历史操作日志，
    换绑后仍应查得到。
    不传这些参数时行为与此前完全一致（最新 100 条），不影响 useLive() 里
    依赖这个接口做实时订单跟踪的既有调用方。

    List current user's orders (voiding stale PENDING ones first).

    limit/offset support pagination; since/until optionally filter by
    created_at (until uses < rather than <=; the frontend sends "selected end
    date + 1 day" to make the picked end date feel inclusive). login optionally
    narrows to one MT5 account — filtered in SQL so total and page numbers stay
    consistent with the filtered set (client-side per-page filtering would
    corrupt the page count). Unlike /orders/winrate this does not require the
    account to still be bound: orders are a historical action log and should
    remain queryable after a rebind.
    Behavior is unchanged (latest 100) when none of these are passed, so the
    live-order tracking that already calls this endpoint via useLive() isn't
    affected.
    """
    stale = [
        o
        for o in db.query(Order)
        .filter(Order.user_id == user.id, Order.status == "PENDING")
        .all()
        if is_stale_pending(o)
    ]
    if stale:
        _void_stale_orders(db, stale)
        db.commit()
    limit = max(1, min(limit, 500))
    offset = max(0, offset)
    query = db.query(Order).filter(Order.user_id == user.id)
    if since is not None:
        query = query.filter(Order.created_at >= since)
    if until is not None:
        query = query.filter(Order.created_at < until)
    if login is not None:
        query = query.filter(Order.mt5_login == login)
    rows = query.order_by(Order.created_at.desc()).offset(offset).limit(limit).all()
    # 第一页没装满就已经是全部，不必再数一遍 / a first page that isn't full is the whole set; no count needed
    total = len(rows) if offset == 0 and len(rows) < limit else query.count()
    return {"orders": [_serialize(o) for o in rows], "total": total}


@router.post("/{order_id}/cancel", response_model=OrderOut)
@limiter.limit(settings.RATE_LIMIT_ORDER)
def cancel_order(
    request: Request,
    order_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """撤销一条尚未执行的挂单（PENDING）。

    只能撤销仍处于 PENDING **且尚未下发**的指令。

    「尚未下发」这个条件是 2026-09-19 审计补的。此前只看 status：指令已经交给桥接、
    桥接正在 MT5 里执行、回执还没回来的那个窗口里，status 仍是 PENDING，于是撤销
    会成功并显示「已撤销」——而几秒后真回执回来，又被 _result_db_work 的 WHERE
    覆写成 FILLED。用户看到的是先「已撤销」后「已成交」，中间大概率已经按「撤销
    成功」重下了一笔。这不是本地队列模型的固有限制，是可以拦住的。

    真正的固有限制只剩一条：指令刚下发、这里还没看到 delivered 落库的那一瞬。窗口
    从「整个 ack 超时」缩到「一次数据库写入」。

    Cancel a PENDING order that has **not yet been delivered**.

    The delivery check was added by the 2026-09-19 audit. Checking status alone
    left a window: once the command is handed to the bridge and is executing in
    MT5, its status is still PENDING, so the cancel succeeded and the UI said
    "cancelled" — until the real result arrived seconds later and _result_db_work's
    WHERE clause overwrote it to FILLED. The user saw "cancelled" then "filled",
    having most likely re-placed the order in between. That was preventable.

    The genuinely inherent limit is now only the instant between dispatch and the
    `delivered` flag being committed — the window shrinks from a full ack timeout
    to a single database write.
    """
    order = (
        db.query(Order)
        .filter(Order.id == order_id, Order.user_id == user.id)
        .first()
    )
    if not order:
        raise HTTPException(status_code=404, detail="订单不存在 / Order not found")
    if order.status != "PENDING":
        raise HTTPException(
            status_code=409,
            detail="订单已不是待执行状态，无法撤销 / Order is no longer pending and cannot be cancelled",
        )
    if order.delivered and not is_stale_pending(order):
        # 已下发且还在 ack 窗口内：桥接很可能正在执行它。撤销会给用户一个假的
        # 「没发生」，而真结果随后就到。/ Delivered and still within the ack window:
        # the bridge is probably executing it right now. Cancelling would assert a
        # "nothing happened" that the incoming result is about to contradict.
        raise HTTPException(
            status_code=409,
            detail=(
                "指令已下发执行，无法撤销，请等待回执 / "
                "already dispatched for execution; wait for the result"
            ),
        )
    # 2026-12-01 审计 M3：上面两道检查读的是内存里的旧快照，读与写之间桥接可能刚领走它
    # （delivered 落库）、网关可能刚标好「已下发」、回执可能刚落了 FILLED。所以真正的撤销是
    # 一条条件 UPDATE：仍是 PENDING，并且「未下发」或「已超时」（与上面同一条规则）才写；
    # rowcount=0 说明执行方先赢了，回 409，绝不再把一笔正在执行 / 已成交的单写成「已撤销」。
    # Audit 2026-12-01 M3: the checks above read a stale in-memory snapshot; between
    # read and write the bridge may have claimed it, the gateway marked it delivered, or a
    # receipt recorded FILLED. The cancel itself is therefore a conditional UPDATE: still
    # PENDING, and undelivered or stale (the same rule as above). rowcount 0 means the
    # executor won: answer 409, never write "cancelled" over an executing / filled order.
    from app.services.order_payload import conditional_order_update

    stale_cutoff = (
        datetime.now(timezone.utc) - timedelta(seconds=settings.ORDER_PENDING_TIMEOUT_SECONDS)
    ).replace(tzinfo=None)
    won = conditional_order_update(
        db, order,
        {"status": "CANCELLED", "message": "用户已撤销 / Cancelled by user"},
        Order.user_id == user.id,
        or_(Order.delivered.is_(False), Order.delivered.is_(None), Order.created_at < stale_cutoff),
    )
    if not won:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail=(
                "指令已下发执行或已有结果，无法撤销，请等待回执 / "
                "already dispatched for execution or settled; wait for the result"
            ),
        )
    db.commit()
    db.refresh(order)
    return _serialize(order)


def _commit_order_or_existing(
    db: Session, order: Order, user_id: str, client_order_id: str,
    account: MT5Account | None = None,
) -> tuple[dict, bool]:
    """提交新订单；若与并发请求撞上同一 clientOrderId 的唯一约束，回滚后
    返回那个已存在的订单而非把 500 抛给客户端。

    account：调用方已经查到的目标账号行。它正是这条指令要打过去的 gateway 账号时，
    落库这一刻就把指令标成「已下发」（见 gateway_execute.mark_delivered）：紧接着就调
    网关，不必为这个标记再单独 UPDATE + COMMIT 一次。桥接账号、没传账号行的照旧不标，
    由桥接轮询 / 网关执行自己去标。

    account: the target row when the caller already loaded it. If it is the gateway
    account this command goes to, the command is stored already marked delivered (see
    gateway_execute.mark_delivered) — the gateway call follows immediately, so the
    flag needs no UPDATE + COMMIT of its own. Bridge accounts, or no row, are left for
    the bridge poll / the gateway executor to mark as before.

    返回 (载荷, created)。**created 必须被调用方检查**：撞约束那条路径 `db.rollback()`
    之后，传进来的 `order` 变回 transient（没有主键、不在 session 里），此时
    ① 拿它去调网关等于用同一个 clientOrderId 再执行一次——目前只靠网关的幂等缓存
       兜住，缓存一过期就是真的重复下单；
    ② 对它 `db.refresh()` 会抛 InvalidRequestError，把并发重试变成 500，客户端再
       重试一次，雪上加霜。
    所以 created=False 时调用方应当直接返回已存在的那笔，不要再走执行分支。

    Commit a new order; on a concurrent race against the clientOrderId unique
    constraint, roll back and return the winning order instead of a raw 500.

    Returns (payload, created). **Callers must check `created`**: after the
    rollback the passed-in `order` is transient again, so (1) handing it to the
    gateway re-executes the same clientOrderId, today caught only by the gateway's
    idempotency cache and a genuine duplicate once that expires, and (2)
    `db.refresh()` on it raises InvalidRequestError, turning a concurrent retry
    into a 500 that invites yet another retry.
    """
    if is_gateway_target(order, account):
        mark_delivered(order)
    db.add(order)
    try:
        # 提交后不再 refresh：订单的列都是 Python 侧默认值，内存里已是最终值；用户与
        # 账号行也保持已加载，后面读 user.id、账号来源不会再各查一次（2026-11-16）。
        # No refresh after the commit: every Order column has a Python-side default, so
        # memory already holds the final values; the user and account rows stay loaded
        # too, so reading user.id or the account's source later costs no query.
        commit_keep_loaded(db, order)
    except IntegrityError:
        db.rollback()
        existing = (
            db.query(Order)
            .filter(Order.user_id == user_id, Order.client_order_id == client_order_id)
            .first()
        )
        if existing:
            return _serialize(existing), False
        raise
    # 落库成功就叫醒长轮询中的桥接（gateway 账号的单也会叫一声，桥接那边查一次
    # 发现没有自己的指令就继续等，代价可忽略）。
    # Wake a long-polling bridge as soon as the row is committed.
    bridge_wake.notify(user_id)
    return _serialize(order), True


def _require_close_login(db: Session, user_id: str, requested: str | None) -> str | None:
    """给 CLOSE / MODIFY 解析目标账号；**只有在「多个账号在线」这一种解析不出来的
    情况下**当场 400，其余沿用原行为。

    要解决的问题：多个账号同时在线而请求没带 mt5Login 时，指令以 mt5_login=None
    落库，而 bridge_poll 在下发时同样解析不出目标（`target = o.mt5_login or
    (唯一在线账号 if 只有一个 else None)`，None 就 continue），于是这条指令**永远**
    不会被下发，只能在 5 分钟后被 stale 判定作废。开仓单慢 5 分钟只是烦，平仓单
    慢 5 分钟是要赔钱的——用户以为平仓已经提交，实际从头到尾没人执行，行情还在走。
    这种情况下前端本来就该带上 ticket 对应的账号，带不上是前端的 bug，当场 400
    比静默拖 5 分钟诚实。

    为什么「一个账号都不在线」反而不能报错：那种情况下 mt5_login 留 None 是**有用**
    的。目标账号是在 bridge_poll 里按当时的在线情况重新解析的，所以桥接稍后恢复
    （比如笔记本从睡眠醒来）、且只有一个账号在线时，这条指令会被正常下发执行。
    在这里 409 掉等于把「排队等桥接回来」这个正常用法砍掉。

    Resolve the target account for CLOSE / MODIFY. Fails with 400 **only** for the
    ambiguous case, and otherwise preserves the existing behaviour.

    The bug: with several accounts online and no mt5Login in the request, the row is
    stored with mt5_login=None, and bridge_poll re-resolves to None as well (it
    takes the single online account or nothing), so the command is *never*
    delivered and is simply voided by the stale sweep five minutes later. Five
    minutes is annoying for an open and expensive for a close. The frontend knows
    which account the ticket belongs to; failing to send it is a frontend bug, and a
    400 now beats a silent stall.

    Why "no account online" must NOT fail: there, a null login is useful. The target
    is re-resolved at poll time, so once the bridge comes back (a laptop waking up)
    with a single account online, the queued command is delivered and executed.
    Rejecting here would remove that legitimate "queue until the bridge returns"
    behaviour.
    """
    if requested:
        return requested
    accounts = db.query(MT5Account).filter(MT5Account.user_id == user_id, not_removed()).all()
    online = [a for a in accounts if is_account_online(a)]
    if len(online) == 1:
        return online[0].login
    if len(online) > 1:
        raise HTTPException(
            status_code=400,
            detail=(
                "有多个账号在线，请指定要操作的 MT5 账号 / "
                "several accounts are online; specify which MT5 login to act on"
            ),
        )
    # 一个都不在线：留空排队，等桥接回来由 bridge_poll 解析目标。
    # None online: queue with a null target for bridge_poll to resolve on return.
    return None


def _gateway_login_pairs(db: Session, orders: list[Order]) -> set[tuple[str, str]]:
    """这批订单里属于网关通道的 (user_id, mt5_login) 集合；没有订单/都没带账号时不查库。
    Which of these orders' (user_id, mt5_login) are gateway-channel; no query when
    nothing needs looking up. Removed rows count too: the order was sent while bound."""
    logins = {o.mt5_login for o in orders if o.mt5_login}
    if not logins:
        return set()
    rows = (
        db.query(MT5Account.user_id, MT5Account.login)
        .filter(MT5Account.login.in_(logins), MT5Account.source == "gateway")
        .all()
    )
    return {(r[0], r[1]) for r in rows}


# Order.action -> 网关幂等记录里的动作名（gateway/HttpServer.cs 各 ExecuteIdempotent 调用）。
# MODIFY（改持仓 SL/TP）网关不做幂等缓存，查不到，所以不在表里。
# Order.action -> the gateway's idempotency action name. MODIFY has no cache entry.
_GATEWAY_RESULT_ACTIONS = {
    "ORDER": "open",
    "CLOSE": "close",
    "PENDING": "pending",
    "CANCEL_PENDING": "cancel",
    "MODIFY_PENDING": "modify-pending",
}
# 一次清扫 / 一次列订单最多问几笔网关；超出的这一轮先不作废，10 秒后的下一轮接着问。
# Lookups per pass; the rest are left PENDING and picked up by the next sweep.
_STALE_LOOKUPS_PER_PASS = 10
_STALE_LOOKUP_TIMEOUT = 6.0


def _lookup_gateway_result(o: Order) -> tuple[int, TradeRsp | None]:
    """只问网关、不碰数据库：这条超时网关单的 clientOrderId 在网关那边有没有可采信的结果。

    只在网关明确答 status=done 时才采信，且 retcode 必须是 MT5 / 网关的正式返回码
    （或 ok=true）：网关内部异常（retcode=exception）、仍在执行（in_progress）、没有记录
    （not_found）、旧网关不认识接口、连不上、超时——全部不采信，调用方照旧走「结果未知」文案。
    返回 (1, rsp) = 有可采信结果；(0, None) = 网关答了但没有可采信的结果（该动作没有幂等
    记录可查也算 0）；(-1, None) = 没问通（旧网关 / 连不上 / 超时）。
    2026-12-01 审计 M1：拆成「问」与「落库」两步，问网关的这段不持有数据库事务，也不改
    任何 ORM 行——落库由 _apply_gateway_settlement 以条件 UPDATE 完成。

    Ask the gateway only, no database: does this stale gateway order's clientOrderId have
    a usable result? Acted on only for status=done with a proper retcode (or ok); every
    other answer is unusable and the caller keeps the "outcome unknown" wording. Returns
    (1, rsp) usable; (0, None) answered without a verdict; (-1, None) unreachable / old
    gateway. Audit 2026-12-01 M1: split "ask" from "record" so the network wait holds no
    DB transaction and mutates no ORM row; recording is a conditional UPDATE.
    """
    action = _GATEWAY_RESULT_ACTIONS.get(o.action or "")
    if action is None or not o.client_order_id or not o.mt5_login:
        return 0, None
    try:
        login = int(o.mt5_login)
    except (TypeError, ValueError):
        return 0, None

    try:
        data = run_on_main_loop(
            gw_trade_result(login, o.client_order_id, action, timeout=_STALE_LOOKUP_TIMEOUT),
            timeout=_STALE_LOOKUP_TIMEOUT + 4.0,
        )
    except Exception as e:
        logger.warning("查网关订单结果失败 %s: %s", o.client_order_id, e)
        return -1, None
    if not data:
        return -1, None
    if data.get("status") != "done":
        return 0, None

    retcode = str(data.get("retcode", "") or "")
    trade_ok = bool(data.get("tradeOk"))
    if not trade_ok and not retcode.startswith("MT_RET_"):
        return 0, None

    try:
        rsp = TradeRsp(
            ok=trade_ok,
            retcode=retcode,
            message=str(data.get("message", "") or ""),
            deal=int(data.get("deal", 0) or 0),
            order=int(data.get("order", 0) or 0),
            price=float(data.get("price", 0.0) or 0.0),
            position=int(data.get("position", 0) or 0),
            replayed=True,
        )
    except (TypeError, ValueError):
        return 0, None
    return 1, rsp


def _apply_gateway_settlement(db: Session, o: Order, rsp: TradeRsp) -> bool:
    """把网关的真实结果以条件 UPDATE 落库（仅当库里仍是 PENDING），返回是否真的落了。

    结果先套在一份内存副本上（apply_trade_result 与下单当时收到同样回执完全一致），只把
    变了的列写进 `UPDATE ... WHERE id=? AND status='PENDING'`。期间若回执 / 另一轮清扫 /
    list_orders 已经先落了结果，rowcount=0，这里什么都不写、调用方也不推送——以前是改 ORM
    属性后无条件 flush，会把别人刚提交的结果覆盖掉。不提交事务。
    Record the gateway's real result with a conditional UPDATE (only while still PENDING);
    returns whether it landed. The result is applied to an in-memory copy (same
    apply_trade_result as a live receipt) and only changed columns go into
    `UPDATE ... WHERE id=? AND status='PENDING'`. If a receipt / another sweep /
    list_orders recorded first, rowcount is 0: nothing is written and the caller pushes
    nothing — previously the ORM attributes were set and flushed unconditionally,
    clobbering the other result. No commit.
    """
    from types import SimpleNamespace

    from sqlalchemy import inspect as sa_inspect

    from app.services.gamification.stamp import is_stampable
    from app.services.order_payload import conditional_order_update

    cols = [a.key for a in sa_inspect(Order).column_attrs]
    before = {k: getattr(o, k) for k in cols}
    scratch = SimpleNamespace(**before)
    apply_trade_result(scratch, rsp)
    values = {k: getattr(scratch, k) for k in cols if getattr(scratch, k) != before[k]}
    values["status"] = scratch.status
    if is_stampable(scratch.status, scratch.action) and before.get("trade_mode") is None:
        acc = gateway_account(db, o.mt5_login, o.user_id)
        if acc is not None and acc.trade_mode is not None:
            values["trade_mode"] = acc.trade_mode
    landed = conditional_order_update(db, o, values)
    if landed:
        logger.info(
            "超时订单按网关记录落库: %s %s -> %s (retcode=%s)",
            o.action, o.client_order_id, values["status"], rsp.retcode,
        )
    else:
        logger.info(
            "超时订单已被别处落定，网关记录不再覆写 / already settled elsewhere: %s",
            o.id,
        )
    return landed


def _void_stale_orders(db: Session, stale: list[Order]) -> list[Order]:
    """作废一批超时 PENDING 单，返回**实际被改动**的订单（只有这些才可以推送 / 发汇总）。

    网关通道的单先问一次网关（_lookup_gateway_result），问到成交 / 拒绝就落真实结果；问不到
    才作废（网关文案「结果未知，先核对持仓」）。一次最多问 _STALE_LOOKUPS_PER_PASS 笔，某次
    问不通（网关不可达 / 旧网关）就不再问这一批的其余订单，直接按未知处理。超出额度的网关
    单这一轮保持 PENDING，由下一轮清扫接着处理。不提交事务，由调用方提交。

    2026-12-01 审计 M1（作废覆盖新鲜结果）：
      · 问网关之前先结束当前事务（只读，不作废已加载字段），网络等待期间不攥连接、不持锁；
      · 每一笔的落库都是条件 UPDATE（WHERE id=? AND status='PENDING'），rowcount=1 才算
        「本次改了」。回执 / 网关结果 / 另一轮清扫 / list_orders 抢先落定的，这里跳过，
        不覆盖、不重复推送、不重复发一键平仓汇总；
      · 不再改 ORM 属性等提交时无条件 flush。

    Void a batch of stale PENDING orders; returns only those this call actually changed
    (the only ones that may be pushed / summarised). Gateway orders are first settled from
    the gateway's record; only unanswered ones are voided. Lookups are capped per pass and
    stop after the first unreachable answer; gateway orders beyond the cap stay PENDING for
    the next sweep. No commit.

    Audit 2026-12-01 M1 (sweep overwrote fresh results): the read transaction is ended
    before asking the gateway (fields kept loaded) so no connection or lock is held over the
    network; every write is a conditional UPDATE (WHERE id=? AND status='PENDING') and counts
    only at rowcount 1 — a row settled first by a receipt, a gateway result, another sweep or
    list_orders is skipped, never overwritten, pushed or summarised twice; no ORM attribute is
    left to an unconditional flush.
    """
    gw_pairs = _gateway_login_pairs(db, stale)
    # 先决定问哪些（纯内存），再一次性问完，最后逐条条件落库。
    # Decide which to ask (memory only), ask them all, then record each conditionally.
    plan: list[tuple[Order, bool, bool]] = []  # (order, is_gw, ask)
    asks = 0
    for o in stale:
        is_gw = (o.user_id, o.mt5_login) in gw_pairs
        ask = is_gw and o.action in _GATEWAY_RESULT_ACTIONS
        if ask:
            if asks >= _STALE_LOOKUPS_PER_PASS:
                continue  # 超额：留给下一轮 / over the cap: next sweep
            asks += 1
        plan.append((o, is_gw, ask))

    if asks:
        # 结束只读事务、归还连接，再去等网络；保留已加载字段，不为此再查库。
        # End the read-only transaction (returning the connection) before the network
        # wait; keep loaded fields so nothing is re-queried.
        prev_expire = db.expire_on_commit
        db.expire_on_commit = False
        try:
            db.commit()
        finally:
            db.expire_on_commit = prev_expire

    results: dict[str, TradeRsp | None] = {}
    lookup_alive = True
    for o, _is_gw, ask in plan:
        if not ask or not lookup_alive:
            continue
        verdict, rsp = _lookup_gateway_result(o)
        results[o.id] = rsp if verdict == 1 else None
        # -1 = 网关没问通：这一批后面的不再问。0 = 网关答了只是没有可采信的结果，后面的照常问。
        # -1 = unreachable: stop asking for the rest of this batch. 0 = keep asking.
        if verdict < 0:
            lookup_alive = False

    changed: list[Order] = []
    for o, is_gw, _ask in plan:
        rsp = results.get(o.id)
        if rsp is not None:
            if _apply_gateway_settlement(db, o, rsp):
                changed.append(o)
            continue
        if void_stale_order_if_pending(db, o, gateway=is_gw):
            changed.append(o)
    return changed


def _bound_logins(db: Session, user_id: str) -> list[str]:
    """该用户名下所有 MT5 账号登录名，**含用户已删除（软删）的**。

    这是胜率 / 已平仓明细的过滤集：删除账号是"不想再看到它、不想再往里下单"，
    不是"抹掉我在它上面的战绩"。软删之前这里的行真的没了，历史随之消失，重绑
    才回来——正是软删要修的问题。
    All of this user's logins **including soft-removed ones**: this feeds the
    win-rate / closed-trade filters, and removing an account means "stop showing
    and trading it", not "erase my record on it"."""
    return [row[0] for row in db.query(MT5Account.login).filter(MT5Account.user_id == user_id).all()]


def _gateway_login_for_status(db: Session, user_id: str) -> int | None:
    """有网关账号就带上它的 login，让网关按该组解析后缀（XAUUSD → XAUUSD.s）。
    A gateway login when the user has one, so the group suffix resolves."""
    row = (
        db.query(MT5Account.login)
        .filter(MT5Account.user_id == user_id, MT5Account.source == "gateway", not_removed())
        .first()
    )
    release_connection(db)
    try:
        return int(row[0]) if row is not None else None
    except (TypeError, ValueError):
        return None


@router.get("/market-status", response_model=dict)
@user_limiter.limit("60/minute")
async def order_market_status(
    request: Request,
    symbol: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """某品种现在能不能下单：下单表单打开时查一次，休市就禁用确认并显示预计开盘时间。
    与 place_order 用同一份判定（网关 /symbol-sessions，退回固定周末日历）。
    Whether the symbol can be traded now — the order forms poll this to disable the
    confirm control and show the expected reopen time. Same judgement as place_order."""
    symbol = symbol.strip().upper()
    if not re.fullmatch(SYMBOL_PATTERN, symbol):
        raise HTTPException(status_code=400, detail="品种无效 / Invalid symbol")
    # 查库放线程池，查完就还连接，不带着它等网关 / query off the loop, release before the gateway wait
    gw_login = await run_in_threadpool(_gateway_login_for_status, db, user.id)
    status = await market_hours.market_status_async(symbol, gw_login)
    return market_hours.serialize(status)


@router.get("/winrate", response_model=dict)
def order_winrate(
    login: str | None = None,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """当前用户的个人跟单胜率：基于真实平仓明细，一个仓位全部平完才算数
    （方案 B，见 app/services/trade_performance.py）。只有自己能看到自己的。

    不传 login：统计范围限定在当前仍绑定的账号（已删除的旧账号不计入）。
    传 login：进一步只看这一个账号——账号必须是当前绑定的，否则视为不存在。

    The current user's personal win rate, based on real close records; a
    position only counts once fully closed (design B). Visible only to the
    user themself.

    Without login: scoped to currently-bound accounts (deleted ones excluded).
    With login: narrowed to that one account — it must be currently bound, or
    it's treated as not found.
    """
    # 按用户缓存 60 秒（见 trade_performance.TRADE_CACHE_TTL 处的说明）；命中时零 DB。
    # Per-user 60s cache; a hit costs no DB at all.
    key = winrate_cache_key(user.id, login)
    hit = shared_cache.get_json(key)
    if hit is not None:
        return hit
    return _winrate_uncached(db, user.id, login, _bound_logins(db, user.id))


def winrate_with_logins(db: Session, user_id: str, load_logins) -> dict:
    """全部账号的胜率，给 /bootstrap：缓存没命中才取登录号，用同一次请求里已查到的行。
    All-accounts win rate for /bootstrap: logins are only needed on a miss and come from the
    rows already loaded in the same request."""
    hit = shared_cache.get_json(winrate_cache_key(user_id, None))
    return hit if hit is not None else _winrate_uncached(db, user_id, None, load_logins())


def _winrate_uncached(db: Session, user_id: str, login: str | None, bound: list[str]) -> dict:
    key = winrate_cache_key(user_id, login)
    if login is not None and login not in bound:
        raise HTTPException(status_code=404, detail="账号不存在 / Account not found")
    out = compute_personal_winrate(db, user_id, bound_logins=bound, login=login)
    shared_cache.set_json(key, out, TRADE_CACHE_TTL)
    return out


# 已平仓明细一页的平仓腿数 / closing legs per closed-trades page
CLOSED_TRADES_PAGE = 200


def _closed_cursor(closed_at: datetime, row_id: str) -> str:
    return f"{closed_at.isoformat()}|{row_id}"


def _parse_closed_cursor(cursor: str) -> tuple[datetime, str]:
    """游标 = 上一页最后一条的「平仓时间|id」。只认本接口自己发出去的格式。
    A cursor is the previous page's last row as "closed_at|id"."""
    at, sep, row_id = cursor.partition("|")
    try:
        when = datetime.fromisoformat(at)
    except ValueError:
        when = None
    if when is None or not sep or not row_id:
        raise HTTPException(status_code=400, detail="翻页游标无效 / Invalid cursor")
    if when.tzinfo is not None:
        when = when.astimezone(timezone.utc).replace(tzinfo=None)
    return when, row_id


@router.get("/closed-trades", response_model=dict)
def list_closed_trades(
    login: str | None = None,
    cursor: str | None = None,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """当前用户的真实平仓成交明细，最新在前，限定当前仍绑定的账号（已删除的
    旧账号不再出现；重新绑回后自动恢复，记录从不删除）。只有自己能看到自己的。

    分页（2026-11-24）：以前固定取「所有账号合计最新 200 条」，前端再按账号筛，
    一个账号平仓多就把另一个账号的记录挤出这 200 条——真实账号 166 条只显示得出 5 条。
    现在：
    - login：只取这一个账号（必须是自己名下的，否则 404）。不传 = 名下全部账号，
      留给还没更新的旧客户端。
    - cursor：上一页返回的 nextCursor，取更早的一页；不传 = 最新一页。
    - 每页 CLOSED_TRADES_PAGE 条平仓腿，nextCursor 为 null 表示到头了。
    - 一个仓位分批平仓时各腿可能跨页。本页出现的仓位，把它落在后面页里的腿也一并
      带上，这样前端合成的每一行（手数 / 盈亏相加）从一开始就是完整的；下一页会再
      返回这些腿，前端按 id 去重。
    - 第一页带 totalPositions（该范围内的仓位总数），给分页器显示总页数。

    Paged per account. The old fixed "newest 200 legs across every account" let
    one busy account crowd another out of the window. `login` narrows to one
    account, `cursor` (a previous `nextCursor`) fetches the next older page, and
    `nextCursor` is null at the end. Legs of a position on this page that fall
    on later pages are appended so each assembled row is complete from the
    start; the client de-dupes by id. The first page carries `totalPositions`.

    与个人跟单胜率同一份数据源（ClosedTrade），但这里给出逐笔记录而非聚合
    数字——"透明度"承诺不能只停在一个百分比上，用户应该能看到构成这个百分比
    的每一笔真实成交。

    The current user's real closed-trade legs, newest first, scoped to
    currently-bound accounts (a deleted account's history disappears; it comes
    back automatically once re-bound — nothing is ever deleted). Visible only
    to the user themself.

    Same underlying data as the personal win rate (ClosedTrade), but exposed
    as individual records instead of an aggregate — the "transparency"
    promise shouldn't stop at a single percentage; the user should be able to
    see every real fill that number is built from.
    """
    cursor = cursor or None
    before = _parse_closed_cursor(cursor) if cursor else None
    # 只缓存最新一页（订单页轮询的就是它）；更早的页是用户翻到才取，不缓存。
    # Only the newest page is cached (it is what the Orders page polls).
    key = closed_trades_cache_key(user.id, login)
    if before is None:
        hit = shared_cache.get_json(key)
        if hit is not None:
            return hit
    bound = _bound_logins(db, user.id)
    if login is not None and login not in bound:
        raise HTTPException(status_code=404, detail="账号不存在 / Account not found")
    # 只取用到的列，不拉整行 ORM 对象 / only the columns actually serialised
    C = ClosedTrade
    cols = (
        C.id, C.mt5_login, C.symbol, C.side, C.close_volume, C.close_price, C.profit,
        C.position_ticket, C.deal_ticket, C.closed_at, C.open_time, C.open_price,
        C.gross_profit, C.commission, C.swap, C.sl, C.tp, C.reason, C.comment,
    )
    scope = (C.user_id == user.id, C.mt5_login.in_([login] if login is not None else bound))
    # 排序带上 id：同一秒平掉的几条腿顺序固定，翻页才不会漏或重。
    # id breaks ties so legs closed in the same second page deterministically.
    newest_first = (C.closed_at.desc(), C.id.desc())

    def older_than(at: datetime, row_id: str):
        return or_(C.closed_at < at, and_(C.closed_at == at, C.id < row_id))

    query = db.query(*cols).filter(*scope)
    if before is not None:
        query = query.filter(older_than(*before))
    rows = query.order_by(*newest_first).limit(CLOSED_TRADES_PAGE + 1).all()
    next_cursor = None
    if len(rows) > CLOSED_TRADES_PAGE:
        rows = rows[:CLOSED_TRADES_PAGE]
        last = rows[-1]
        next_cursor = _closed_cursor(last.closed_at, last.id)
        # 本页仓位落在后面页里的腿。仓位号只在单个账号内唯一，所以按 (账号, 仓位号) 再筛一遍。
        # Later-page legs of this page's positions; tickets are per-account, hence the pair check.
        positions = {(r.mt5_login, r.position_ticket) for r in rows}
        tail = (
            db.query(*cols)
            .filter(
                *scope,
                C.position_ticket.in_({ticket for _login, ticket in positions}),
                older_than(last.closed_at, last.id),
            )
            .order_by(*newest_first)
            .all()
        )
        rows.extend(r for r in tail if (r.mt5_login, r.position_ticket) in positions)
    out = {
        "nextCursor": next_cursor,
        "trades": [
            {
                "id": r.id,
                "mt5Login": r.mt5_login,
                "symbol": r.symbol,
                "side": r.side,
                "closeVolume": r.close_volume,
                "closePrice": r.close_price,
                "profit": r.profit,
                "positionTicket": r.position_ticket,
                "dealTicket": r.deal_ticket,
                "closedAt": r.closed_at.isoformat() if r.closed_at else None,
                # MT5 历史「仓位」视图的其余字段；旧记录为 null，回扫后补上
                # The rest of MT5's positions view; null on legacy rows until rescanned
                "openTime": r.open_time.isoformat() if r.open_time else None,
                "openPrice": r.open_price,
                "grossProfit": r.gross_profit,
                "commission": r.commission,
                "swap": r.swap,
                "sl": r.sl,
                "tp": r.tp,
                "reason": r.reason,
                "comment": r.comment,
            }
            for r in rows
        ]
    }
    if before is None:
        out["totalPositions"] = (
            db.query(C.mt5_login, C.position_ticket).filter(*scope).distinct().count()
        )
        shared_cache.set_json(key, out, TRADE_CACHE_TTL)
    return out


def _push_gateway_payload(order: Order, payload: dict) -> None:
    """把网关执行结果推给用户的所有页面。仍是 PENDING 的不推：那是券商 8 秒内没回话、转到后台
    继续等的单（见 gateway_execute.ORDER_REPLY_WITHIN），结果由后台推；这里再推一帧 PENDING，
    可能反而排在后台那帧成交的后面。
    Push the outcome to all of the user's pages. A still-PENDING order is skipped: the broker
    has not answered yet and the background will push the outcome; a PENDING frame from here
    could land after that fill."""
    if order.status != "PENDING":
        submit_to_main_loop(manager.push_to_client(order.user_id, payload), "ORDER_UPDATE")


def _refresh_pending_after(
    db: Session, order: Order, logins: list[str] | None = None,
) -> None:
    """挂单 / 撤挂单执行完之后，立刻重推一帧挂单快照。

    不等 gateway 慢拍那 5 秒：用户刚按下的动作要马上在「挂单」页签里看得见，
    否则会以为没生效而再按一次。只对 gateway 账号做——桥接账号的挂单快照跟着
    桥接自己下一拍（约 1.5 秒）的 /bridge/positions 一起上来，已经够快了。

    失败只记日志：这是一次锦上添花的刷新，慢拍稍后会补上，绝不能让它把一次
    已经成功的挂单变成给用户的报错。
    Re-push the pending-orders snapshot right after a place/cancel instead of waiting
    out the gateway's 5s tick, so the user sees their action land and doesn't press
    again. Gateway accounts only — a bridge reports its own within ~1.5s. Failures are
    logged and swallowed: this is a courtesy refresh, and it must never turn a
    successful placement into an error.
    """
    if order.status == "PENDING":
        return   # 还没结果，后台收尾时会刷 / no outcome yet; the background finish refreshes
    try:
        # 调用方已经有账号列表（挂单下单时那次账号查询）就不再查一遍。
        # Skip the query when the caller already has the list (placing a pending order).
        if logins is None:
            logins = gateway_logins(db, order.user_id)
        if logins:
            # 提交即返回，不等网关读完：这帧快照是锦上添花，慢了/失败了都不该拖住响应。
            # Fire and forget: the snapshot is a courtesy, never worth delaying the response.
            submit_to_main_loop(
                push_gateway_pending_orders(order.user_id, logins), "PENDING_ORDERS 快照"
            )
    except Exception:
        logger.exception("挂单快照即时刷新失败 user=%s", order.user_id)


def _validate_pending_levels(
    side: str, price: float, stop_loss: float, take_profit: float
) -> None:
    """挂单的止损止盈必须落在触发价正确的那一侧。

    买单：SL < 触发价 < TP；卖单反之。0 表示该侧没设，跳过。

    与 validate_sl_tp_direction 的分工：那条只看 SL 与 TP 的相对关系（不需要入场
    价，所以市价单也能用），这条比的是它们与**入场价**的关系。挂单是少数几种后端
    确实知道入场价的情形，不用白不用——否则这笔单会一路走到券商才被判 invalid
    stops，用户拿到的是一个裸返回码，而不是「止损要低于买入价」。

    A pending order's SL/TP must sit on the correct side of its trigger price (BUY:
    SL < price < TP). Complements validate_sl_tp_direction, which only compares SL
    against TP because a market order has no entry price on the server. A pending
    order does carry one, and using it turns a bare broker "invalid stops" retcode
    into a sentence the user can act on.
    """
    if price <= 0:
        return
    if side == "BUY":
        if stop_loss and stop_loss > 0 and stop_loss >= price:
            raise HTTPException(
                status_code=400,
                detail="买入挂单的止损必须低于触发价 / a buy order's stop-loss must be below the trigger price",
            )
        if take_profit and take_profit > 0 and take_profit <= price:
            raise HTTPException(
                status_code=400,
                detail="买入挂单的止盈必须高于触发价 / a buy order's take-profit must be above the trigger price",
            )
    else:
        if stop_loss and stop_loss > 0 and stop_loss <= price:
            raise HTTPException(
                status_code=400,
                detail="卖出挂单的止损必须高于触发价 / a sell order's stop-loss must be above the trigger price",
            )
        if take_profit and take_profit > 0 and take_profit >= price:
            raise HTTPException(
                status_code=400,
                detail="卖出挂单的止盈必须低于触发价 / a sell order's take-profit must be below the trigger price",
            )


def _position_symbol(before: dict | None, claimed: str) -> str:
    """平仓 / 改单用的品种。和持仓对不上就以持仓为准：休市检查、记录都看它，前端传错或故意传别的
    品种会让检查查到另一个市场。同一个品种的不同写法（带不带后缀）照用前端传的。
    The symbol for a close / modify. When it doesn't match the position, the position wins: the
    market-hours check and the log both rely on it. Spelling variants of one symbol stay as sent."""
    held = (before or {}).get("symbol")
    return held if held and _base_symbol(held) != _base_symbol(claimed) else claimed


def _position_before(user_id: str, login: str | None, ticket: int) -> dict | None:
    """发 MODIFY / CLOSE 之前这笔仓位此刻的止损 / 止盈 / 手数，给操作日志记「原值」
    （orders.prev_sl / prev_tp / pos_volume，只在 INSERT 时写这一次）。返回
    {'sl', 'tp', 'volume'}，读不到返回 None，对应列留空。

    取自持仓快照（connection_manager.find_position_shared）：一次 Redis MGET，0.3 秒超时
    加 30 秒熔断，不碰数据库。它本身已保证不抛异常；这里再兜一层，是因为它挡在手动平仓
    的路上——哪天被改出一个漏网的异常，代价应该是日志里少一个原值，而不是用户平不了仓。

    The position's SL / TP / volume just before a MODIFY / CLOSE is issued, for the
    activity log's "previous" values (orders.prev_sl / prev_tp / pos_volume, written
    once at INSERT). Returns {'sl', 'tp', 'volume'}, or None when unreadable, which
    leaves the columns NULL. Read from the positions snapshot: one Redis MGET behind a
    0.3s timeout and a 30s breaker, no database. find_position_shared already never
    raises; the extra guard is because this sits in front of a manual close — a stray
    exception there must cost the log a value, never the user their close.
    """
    try:
        return manager.find_position_shared(user_id, login, ticket)
    except Exception:  # noqa: BLE001 —— 只是少记一个原值 / only a log value is lost
        logger.warning("读持仓原值失败，留空 / position lookup failed, leaving prev values empty",
                       exc_info=True)
        return None


def _over_plan_account_limit(
    plan: str | None, accounts: list[MT5Account], target: MT5Account | None,
) -> bool:
    """target 是不是一个超出套餐账户名额的 gateway 账号（只用于开仓 / 挂单）。

    与 routers/bridge.py 的 allowed_bound 同一条规则：plan_slot_rows 先让额外的直连模拟
    名额吸收符合条件的行，剩下占常规名额的行按 login 升序只有前 max_mt5_accounts 个可用。
    占着额外名额的那一行永远可用。PRO（不限）直接放行。
    Whether target is a gateway account beyond the plan's account slots (opens only).
    Same rule as bridge allowed_bound: plan_slot_rows lets the extra demo slot absorb
    eligible rows, then only the first max_mt5_accounts regular rows by ascending login
    are usable. A row sitting in the extra slot is always usable; PRO is unlimited.
    """
    if target is None or target.source != "gateway":
        return False
    limit = max_mt5_accounts(plan)
    if limit is None:
        return False
    slot_rows = plan_slot_rows(plan, accounts)
    if not any(r is target for r in slot_rows):
        return False
    allowed = set(sorted(r.login for r in slot_rows)[:limit])
    return target.login not in allowed


def _assert_manage_market_open(
    db: Session, user_id: str, mt5_login: str | None, symbol: str | None,
    account: MT5Account | None = None,
) -> None:
    """平仓 / 改单 / 改挂单 / 撤挂单落库前的休市闸门（审计 A2），只管 gateway 账号。

    网关直接发 dealer 请求，休市时会被 MT5 挂成删不掉的「request adding」；桥接走 MT5
    终端，休市当场就被终端拒，不需要这一层。与开仓同一句 409 文案；「只平」品种放行。
    Market-hours gate before a close / modify / pending modify / pending cancel is
    persisted (audit A2), gateway accounts only: the gateway sends dealer requests,
    which MT5 parks in a closed session, while the bridge's terminal refuses them at
    once. Same 409 text as an open; close-only symbols pass.

    account：归属校验时已经查到的那一行（_assert_account_owned 的返回值）。是这个登录号
    的行就直接用，不再查第二遍。
    account: the row the ownership check already loaded; reused when it is this login's.
    """
    if not settings.MARKET_HOURS_GATE or not mt5_login:
        return
    if account is not None and account.login == mt5_login and account.user_id == user_id:
        acc = account if account.source == "gateway" else None
    else:
        acc = gateway_account(db, mt5_login, user_id)
    if acc is None:
        return
    try:
        login = int(acc.login)
    except (TypeError, ValueError):
        login = None
    market_hours.assert_market_open_for_manage(symbol, login)


def _assert_account_owned(
    db: Session, user_id: str, mt5_login: str | None,
) -> MT5Account | None:
    """校验目标账号归属当前用户（指定 mt5Login 时），并把查到的那一行还给调用方。

    返回账号行（没指定 mt5Login 时 None）。平仓 / 改单这几条路后面还要用同一行两次
    （休市闸门、网关执行），以前各查一遍，一笔单 3 次 mt5_accounts（2026-11-16）。
    Verify the target account belongs to the current user (when mt5Login given) and
    return the row (None when no login was named). The manage paths need the same row
    twice more (market-hours gate, gateway execution); each used to query it again.
    """
    if not mt5_login:
        return None
    acc = (
        db.query(MT5Account)
        .filter(MT5Account.user_id == user_id, MT5Account.login == mt5_login, not_removed())
        .order_by(gateway_first())
        .first()
    )
    if acc is None:
        raise HTTPException(status_code=404, detail="账号不存在或不属于当前用户 / Account not found")
    return acc


@router.post("/close", response_model=OrderOut)
@limiter.limit(settings.RATE_LIMIT_ORDER)
def close_position(
    request: Request,
    req: ClosePositionRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """平仓（含部分平仓）：以 CLOSE 指令落库，等待桥接拉取。
    Close a position (incl. partial): persist a CLOSE command for the bridge.
    """
    # 校验目标账号归属，防止越权操控他人/不存在账号 / verify account ownership
    account = _assert_account_owned(db, user.id, req.mt5Login)

    # 部分平仓手数不得低于单笔最小手数（省略或 0 表示全平，不受此限）。
    # 否则一笔拆不开的小额平仓会被下发、再由 MT5 拒绝，白白回执一条报错。
    # A partial-close volume must not fall below the per-order minimum (omit or
    # 0 means full close, which is exempt). Otherwise an un-fillable tiny close
    # gets dispatched only to be rejected by MT5, wasting an error receipt.
    if req.volume is not None and 0 < req.volume < min_lot(req.symbol):
        raise HTTPException(
            status_code=400,
            detail=f"低于 {req.symbol} 的最小手数 {min_lot(req.symbol)} / Below min volume",
        )

    # 部分平仓手数必须落在手数步长上。不是整数倍的手数（黄金 0.015）不会被 MT5
    # 当场拒绝，而是被接受成一张永远不会成交的订单，挂在仓位上把这张仓位后续的
    # 平仓全部挡掉——2026-09-17 有用户因此三个半小时平不掉仓，最后爆仓。
    # 全平（省略或 0）不受此限：仓位自身的手数必然合法。
    # An off-step partial close is not rejected by MT5; it becomes an order that can
    # never fill and blocks every later close on that position. A full close is exempt.
    if req.volume is not None and req.volume > 0 and not is_volume_on_step(req.volume, req.symbol):
        raise HTTPException(
            status_code=400,
            detail=f"手数必须是 {lot_step(req.symbol)} 的整数倍 / Volume must be a multiple of {lot_step(req.symbol)}",
        )

    # 幂等 / idempotency by clientOrderId
    # 审计 L1（2026-12-01）：同一条 SELECT 顺带查这张仓位有没有在途的一键平仓子指令（不多加
    # 语句）；有就 409，不再叠一条平仓——全平 + 部分平同时打到券商，部分平那条要么被拒、要么
    # 在「部分成交」窗口里多平。先拿与 close_all.queue 共用的按用户事务级锁（Postgres；SQLite
    # 空操作），检查与落库之间插不进一批新的。
    # Audit L1: the same SELECT also looks for an in-flight close-all child on this
    # position (no extra statement); if found, 409 instead of stacking another close.
    # Takes close_all.queue's per-user transaction lock first (Postgres; no-op on
    # SQLite) so no batch can be queued between this check and the insert.
    close_all.lock_user_closes(db, user.id)
    rows = (
        db.query(Order)
        .filter(
            Order.user_id == user.id,
            or_(
                Order.client_order_id == req.clientOrderId,
                close_all.inflight_child_clause(req.mt5Login, req.ticket),
            ),
        )
        .all()
    )
    existing = next((r for r in rows if r.client_order_id == req.clientOrderId), None)
    if existing:
        return _serialize(existing)
    if rows:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail=(
                "该仓位正在一键平仓中，请等待结果 / "
                "this position is already being closed by close-all; wait for the result"
            ),
        )

    mt5_login = _require_close_login(db, user.id, req.mt5Login)
    before = _position_before(user.id, mt5_login, req.ticket)
    symbol = _position_symbol(before, req.symbol)
    _assert_manage_market_open(db, user.id, mt5_login, symbol, account)
    # 平仓前的仓位手数：操作日志判断「全平还是部分平」只能靠它（桥接回执会把 volume
    # 改写成实际成交手数）。放在幂等早返回之后，重放不读快照；读不到留空，不挡单。
    # The position's volume before the close — the only reliable "full or partial"
    # signal for the activity log (a bridge receipt rewrites volume). After the
    # idempotent return so replays skip the lookup; a miss leaves it NULL.
    order = Order(
        user_id=user.id,
        client_order_id=req.clientOrderId,
        action="CLOSE",
        symbol=symbol,
        side=req.side,
        volume=req.volume or 0.0,
        ticket=req.ticket,
        mt5_login=mt5_login,
        pos_volume=before.get("volume") if before else None,
        status="PENDING",
    )
    result, created = _commit_order_or_existing(
        db, order, user.id, req.clientOrderId, account=account
    )
    if not created:
        return result

    # 归属校验时查到的那一行直接交给网关执行（它会复核是不是本单的 gateway 账号；
    # 没带 mt5Login 时为 None，照旧按 order.mt5_login 查）。
    # Hand over the row the ownership check loaded (re-verified inside; None when
    # no mt5Login was sent, which falls back to the lookup by order.mt5_login).
    gw_payload = _try_gateway_execute(db, order, account=account, reply_within=ORDER_REPLY_WITHIN)
    if gw_payload is not None:
        # 不再阻塞等主循环推完 WS、也不再多做一次 SELECT 刷新：try_gateway_execute
        # 收尾时订单字段已是最终值。ORDER_UPDATE 可能晚于本次 HTTP 响应到达——前端
        # 按订单 id 整条替换，先后顺序不影响最终状态。
        # Don't block on the WS push or re-SELECT the order: try_gateway_execute leaves
        # it final. ORDER_UPDATE may land after this HTTP response; the frontend
        # replaces by order id, so ordering doesn't matter.
        _push_gateway_payload(order, gw_payload)
        return _serialize(order)

    return result


@router.post("/modify-pending", response_model=OrderOut)
@limiter.limit(settings.RATE_LIMIT_ORDER)
def modify_pending_order(
    request: Request,
    req: ModifyPendingRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """改一张真实的 MT5 挂单：触发价 / 止损 / 止盈，以 MODIFY_PENDING 指令落库。

    没传的那一项保留券商上的现值（落库为 NULL，一路 null 传到网关 / 桥接）。
    止损止盈传 0 = 清除；触发价没有「清除」，schema 已经把 0 挡在门外。
    Unspecified fields keep the broker's current value (stored NULL and sent as null
    all the way down). 0 clears SL/TP; a trigger price has no "clear" and the schema
    already refuses 0.
    """
    account = _assert_account_owned(db, user.id, req.mt5Login)

    # 方向校验需要知道这是买单还是卖单，而这条指令里没有 side——它只认票号。
    # 从当初下这张挂单的那条记录上把方向找回来：平台只显示自己挂的单，所以正常
    # 情况下这条记录一定在。找不到就跳过（老记录、或票号对不上），把判断交给网关
    # ——它读得到那张单自己的类型，本来就是更权威的那一层。
    #
    # 这里能校到的是「SL/TP 相对新触发价是否合理」。只拖触发价、不动 SL/TP 时，
    # 后端不知道券商上现有的 SL/TP 是多少（那份实时快照不落库），所以「把触发价
    # 拖过了现有止损」这种情况只能由券商拒绝——这是已知的缺口，不是遗漏。
    #
    # The direction rules need a side, and this command carries only a ticket. Recover
    # it from the row that placed the order (the platform only ever shows its own, so
    # it is normally there); a miss just defers to the gateway, which can read the
    # order's own type and is the authority anyway.
    #
    # What this catches is SL/TP against the *new* trigger. Dragging only the trigger
    # cannot be checked here — the broker's live SL/TP is not persisted — so "trigger
    # dragged past the existing stop" is left to the broker. A known gap, not an oversight.
    placed = (
        db.query(Order)
        .filter(
            Order.user_id == user.id,
            Order.action == "PENDING",
            Order.mt5_ticket == req.ticket,
            Order.pending_type.isnot(None),
        )
        .order_by(Order.created_at.desc())
        .first()
    )
    side = None
    if placed and placed.pending_type:
        side = "BUY" if placed.pending_type.startswith("BUY") else "SELL"
    if side:
        validate_sl_tp_direction(side, req.stopLoss or 0.0, req.takeProfit or 0.0)
        if req.price is not None:
            _validate_pending_levels(side, req.price, req.stopLoss or 0.0, req.takeProfit or 0.0)

    existing = (
        db.query(Order)
        .filter(Order.user_id == user.id, Order.client_order_id == req.clientOrderId)
        .first()
    )
    if existing:
        return _serialize(existing)

    mt5_login = _require_close_login(db, user.id, req.mt5Login)
    _assert_manage_market_open(db, user.id, mt5_login, req.symbol, account)
    order = Order(
        user_id=user.id,
        client_order_id=req.clientOrderId,
        action="MODIFY_PENDING",
        symbol=req.symbol,
        # 与 CANCEL_PENDING 同理：改单没有方向，side 只为满足非空列。
        # As with CANCEL_PENDING: a modify has no side; this only satisfies the column.
        side="BUY",
        volume=0.0,
        ticket=req.ticket,
        price=req.price,
        sl=req.stopLoss,
        tp=req.takeProfit,
        mt5_login=mt5_login,
        status="PENDING",
    )
    result, created = _commit_order_or_existing(
        db, order, user.id, req.clientOrderId, account=account
    )
    if not created:
        return result

    # 归属校验时查到的那一行直接交给网关执行（它会复核是不是本单的 gateway 账号；
    # 没带 mt5Login 时为 None，照旧按 order.mt5_login 查）。
    # Hand over the row the ownership check loaded (re-verified inside; None when
    # no mt5Login was sent, which falls back to the lookup by order.mt5_login).
    gw_payload = _try_gateway_execute(db, order, account=account, reply_within=ORDER_REPLY_WITHIN)
    if gw_payload is not None:
        # 不再阻塞等主循环推完 WS、也不再多做一次 SELECT 刷新：try_gateway_execute
        # 收尾时订单字段已是最终值。ORDER_UPDATE 可能晚于本次 HTTP 响应到达——前端
        # 按订单 id 整条替换，先后顺序不影响最终状态。
        # Don't block on the WS push or re-SELECT the order: try_gateway_execute leaves
        # it final. ORDER_UPDATE may land after this HTTP response; the frontend
        # replaces by order id, so ordering doesn't matter.
        _push_gateway_payload(order, gw_payload)
        _refresh_pending_after(db, order)
        return _serialize(order)

    return result


@router.post("/cancel-pending", response_model=OrderOut)
@limiter.limit(settings.RATE_LIMIT_ORDER)
def cancel_pending_order(
    request: Request,
    req: CancelPendingRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """撤销一张真实的 MT5 挂单：以 CANCEL_PENDING 指令落库，等待桥接拉取。

    与 POST /orders/{order_id}/cancel 不是一回事，两个都要留着：
      - 这里撤的是**券商服务器上**的挂单，按券商票号定位，要真的发一条指令出去；
      - 那里撤的是平台侧还没被桥接取走的指令行，纯数据库操作，碰不到券商。
    Distinct from POST /orders/{order_id}/cancel, which voids a not-yet-dispatched
    platform command row without ever reaching the broker. This removes an order
    that already lives at the broker, addressed by its broker ticket.
    """
    account = _assert_account_owned(db, user.id, req.mt5Login)

    # 幂等：同一 clientOrderId 只撤一次 / idempotency by clientOrderId
    existing = (
        db.query(Order)
        .filter(Order.user_id == user.id, Order.client_order_id == req.clientOrderId)
        .first()
    )
    if existing:
        return _serialize(existing)

    mt5_login = _require_close_login(db, user.id, req.mt5Login)
    _assert_manage_market_open(db, user.id, mt5_login, req.symbol, account)
    order = Order(
        user_id=user.id,
        client_order_id=req.clientOrderId,
        action="CANCEL_PENDING",
        symbol=req.symbol,
        # 撤单没有方向可言，但 side 是非空列。填 BUY 只为满足约束，任何消费方
        # 都不该读 CANCEL_PENDING 指令的 side——与 CLOSE 指令带的是真实持仓方向
        # 不同，这里没有对应的真实方向可填。
        # A cancel has no direction, but `side` is NOT NULL. This placeholder exists
        # only to satisfy the column; no consumer should read a CANCEL_PENDING's side.
        # (A CLOSE does carry the position's real side — there is no analogue here.)
        side="BUY",
        volume=0.0,
        ticket=req.ticket,
        mt5_login=mt5_login,
        status="PENDING",
    )
    result, created = _commit_order_or_existing(
        db, order, user.id, req.clientOrderId, account=account
    )
    if not created:
        return result

    # 归属校验时查到的那一行直接交给网关执行（它会复核是不是本单的 gateway 账号；
    # 没带 mt5Login 时为 None，照旧按 order.mt5_login 查）。
    # Hand over the row the ownership check loaded (re-verified inside; None when
    # no mt5Login was sent, which falls back to the lookup by order.mt5_login).
    gw_payload = _try_gateway_execute(db, order, account=account, reply_within=ORDER_REPLY_WITHIN)
    if gw_payload is not None:
        # 不再阻塞等主循环推完 WS、也不再多做一次 SELECT 刷新：try_gateway_execute
        # 收尾时订单字段已是最终值。ORDER_UPDATE 可能晚于本次 HTTP 响应到达——前端
        # 按订单 id 整条替换，先后顺序不影响最终状态。
        # Don't block on the WS push or re-SELECT the order: try_gateway_execute leaves
        # it final. ORDER_UPDATE may land after this HTTP response; the frontend
        # replaces by order id, so ordering doesn't matter.
        _push_gateway_payload(order, gw_payload)
        _refresh_pending_after(db, order)
        return _serialize(order)

    return result


@router.post("/close-all", response_model=CloseAllOut)
@limiter.limit(settings.RATE_LIMIT_ORDER)
def close_all_positions(
    request: Request,
    req: CloseAllRequest,
    background: BackgroundTasks,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """一键平仓：把当前持仓（可限定单个账号）一次全部排成 CLOSE 指令。

    平仓对象取自后端自己的持仓快照（connection_manager，桥接 ~1.5 秒 / 网关 2 秒
    上报一次），不取客户端传来的列表——客户端那份也是这里推过去的，让它回传只是
    多一次可被篡改的往返。

    返回的是**受理**回执而不是成交结果：网关账号的执行放进后台（单笔最坏 65 秒，
    十笔串起来必然超时），桥接账号的由桥接轮询取走，两边的结果都沿既有的
    ORDER_UPDATE / POSITIONS 推送回前端。整批完成后再发一条汇总 Web Push，逐条
    的那份在 routers/bridge 里按前缀跳过——一次"全部平仓"只该响一次。

    Close every open position (optionally scoped to one account) in one batch.
    The position set comes from the backend's own snapshot rather than the
    client's copy. The response acknowledges acceptance, not fills: gateway
    execution runs off-request and results arrive over the existing pushes, with
    a single summary push once the whole batch resolves.
    """
    return _close_scope(req, background, user, db, None)


@router.post("/close-batch", response_model=CloseAllOut)
@limiter.limit(settings.RATE_LIMIT_ORDER)
def close_batch_positions(
    request: Request,
    req: CloseBatchRequest,
    background: BackgroundTasks,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """批量平仓（只平盈利 / 亏损 / 买单 / 卖单 / 某个品种）：和一键平仓同一条路，只平 req.tickets。

    仓位仍取自后端自己的快照，传来的票号只用来挑；快照里没有的票号直接忽略。
    Same path as close-all, limited to req.tickets. Positions still come from the
    backend's own snapshot; the tickets only select, and unknown ones are ignored.
    """
    return _close_scope(req, background, user, db, set(req.tickets))


CLOSE_SCOPE_RATES = ("20/minute", "200/hour")


def _close_scope(req, background, user: User, db: Session, only: set[int] | None):
    """一键平仓 / 批量平仓共用的主体；only 为 None 表示范围内全部。
    Shared body of close-all and close-batch; only=None means everything in scope."""
    # 每次最多写 200 行，单独按人限次（路由上的限流是按 IP 的）。
    # Each call can write 200 rows, so it is limited per user (the route's limit is per IP).
    if not all(hit_limit(r, "close_scope", user.id) for r in CLOSE_SCOPE_RATES):
        raise HTTPException(status_code=429, detail="操作过于频繁，请稍后再试 / Too many requests, try again shortly")
    # 校验目标账号归属，防止越权操控他人/不存在账号 / verify account ownership
    _assert_account_owned(db, user.id, req.mt5Login)

    # 必须取跨 worker 的快照：网关持仓只在领导 worker 的内存里，请求落到另一个
    # worker 时本进程快照是空的，会误报「没有可平仓的持仓」。
    # Cross-worker snapshot: gateway positions live only in the leader's memory, so
    # the local one is empty whenever this request lands on the other worker.
    positions = manager.get_positions_shared(user.id)
    # 落在 gateway 账号上的仓位只认网关自己报的那一份（审计 A2）：桥接令牌可以往「桥接」
    # 那一路塞任意行、自称是网关账号的仓位，以前每一行都会变成一次网关平仓调用。
    # Rows targeting a gateway account must be in the gateway's own slice (audit A2): a
    # bridge token can stuff arbitrary rows naming a gateway login into the bridge slice,
    # and each used to become one gateway close call.
    gw_logins = close_all.gateway_logins(db, user.id)
    if gw_logins:
        try:
            by_source = manager._shared_by_source("positions", user.id)
        except Exception:  # noqa: BLE001 —— 读不到网关那一路就不平网关仓 / fail closed
            logger.warning("一键平仓读取分来源持仓失败 (user=%s)", user.id, exc_info=True)
            by_source = {"gateway": []}
        positions = close_all.drop_unverified_gateway_rows(
            positions, by_source, gw_logins, req.mt5Login,
        )
    if only is not None:
        # 只留下要平的那几张票 / keep just the requested tickets
        def _tk(p) -> int:
            try:
                return int(p.get("ticket") or 0)
            except (TypeError, ValueError):
                return 0

        positions = [p for p in positions if _tk(p) in only]
    batch, created, skipped = close_all.queue(
        db, user.id, req.clientOrderId, req.mt5Login, positions
    )

    if not created:
        # 一笔都没排下去：要么范围内本来就没持仓，要么全都已经有平仓指令在途。
        # 后者不是错误（连点第二下），照常返回受理回执，由前端说清楚。
        # Nothing queued: either nothing is open in scope, or every position
        # already has a close in flight (a double tap). Neither is an error.
        if skipped == 0:
            raise HTTPException(
                status_code=400,
                detail="当前没有可平仓的持仓 / No open positions to close",
            )
        return CloseAllOut(
            batchId=batch, requested=skipped, queued=0, skipped=skipped, orders=[]
        )

    # 落库成功就叫醒长轮询中的桥接，别等它下一拍才发现有活 / wake the long poll
    bridge_wake.notify(user.id)

    gw_ids = [o.id for o in created if o.mt5_login and o.mt5_login in gw_logins]
    if gw_ids:
        # 响应发出之后才跑（Starlette 的 BackgroundTasks）。同步函数会被放到线程池，
        # 而那时请求的 DB 会话已经关闭，所以后台任务自己开一个新会话。
        # Runs after the response is sent; the request's session is already closed
        # by then, so the task opens its own.
        background.add_task(close_all.execute_gateway_batch, user.id, batch, gw_ids)

    out = CloseAllOut(
        batchId=batch,
        requested=len(created) + skipped,
        queued=len(created),
        skipped=skipped,
        orders=[_serialize(o) for o in created],
    )
    # 后台逐笔等网关期间，请求会话不再占着连接（那边用自己的会话）。
    # Don't pin the request's connection while the batch waits on the gateway.
    release_connection(db)
    return out


@router.post("/modify", response_model=OrderOut)
@limiter.limit(settings.RATE_LIMIT_ORDER)
def modify_position(
    request: Request,
    req: ModifyPositionRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """修改持仓止损止盈：以 MODIFY 指令落库，等待桥接拉取。
    Modify a position's SL/TP: persist a MODIFY command for the bridge.
    """
    # 校验目标账号归属，防止越权操控他人/不存在账号 / verify account ownership
    account = _assert_account_owned(db, user.id, req.mt5Login)

    # 止损止盈方向校验：两者都非 0 时买单必须 SL<TP、卖单 SL>TP（0 表示清除该侧）。
    # SL/TP direction check (0 means "clear that side" and is skipped).
    validate_sl_tp_direction(req.side, req.stopLoss, req.takeProfit)

    existing = (
        db.query(Order)
        .filter(Order.user_id == user.id, Order.client_order_id == req.clientOrderId)
        .first()
    )
    if existing:
        return _serialize(existing)

    mt5_login = _require_close_login(db, user.id, req.mt5Login)
    before = _position_before(user.id, mt5_login, req.ticket)
    symbol = _position_symbol(before, req.symbol)
    _assert_manage_market_open(db, user.id, mt5_login, symbol, account)
    # 改单前的止损 / 止盈（0 = 原来没有），操作日志据此把「止损改为 X」说成「设置 / 移动 /
    # 移除止损」；顺带记下仓位手数。放在幂等早返回之后，重放不读快照；读不到留空，不挡单。
    # The SL / TP before this modify (0 = none), letting the activity log say "set /
    # moved / removed the stop" rather than "stop changed to X"; the position's volume
    # rides along. After the idempotent return so replays skip the lookup; a miss
    # leaves them NULL.
    order = Order(
        user_id=user.id,
        client_order_id=req.clientOrderId,
        action="MODIFY",
        symbol=symbol,
        side=req.side,
        volume=0.0,
        ticket=req.ticket,
        sl=req.stopLoss,
        tp=req.takeProfit,
        mt5_login=mt5_login,
        prev_sl=before.get("sl") if before else None,
        prev_tp=before.get("tp") if before else None,
        pos_volume=before.get("volume") if before else None,
        status="PENDING",
    )
    result, created = _commit_order_or_existing(
        db, order, user.id, req.clientOrderId, account=account
    )
    if not created:
        return result

    # 归属校验时查到的那一行直接交给网关执行（它会复核是不是本单的 gateway 账号；
    # 没带 mt5Login 时为 None，照旧按 order.mt5_login 查）。
    # Hand over the row the ownership check loaded (re-verified inside; None when
    # no mt5Login was sent, which falls back to the lookup by order.mt5_login).
    gw_payload = _try_gateway_execute(db, order, account=account, reply_within=ORDER_REPLY_WITHIN)
    if gw_payload is not None:
        # 不再阻塞等主循环推完 WS、也不再多做一次 SELECT 刷新：try_gateway_execute
        # 收尾时订单字段已是最终值。ORDER_UPDATE 可能晚于本次 HTTP 响应到达——前端
        # 按订单 id 整条替换，先后顺序不影响最终状态。
        # Don't block on the WS push or re-SELECT the order: try_gateway_execute leaves
        # it final. ORDER_UPDATE may land after this HTTP response; the frontend
        # replaces by order id, so ordering doesn't matter.
        _push_gateway_payload(order, gw_payload)
        return _serialize(order)

    return result


# ---------- 超时订单后台清理 / stale-order background sweep ----------
async def stale_order_monitor_loop() -> None:
    """周期性把超时未执行的 PENDING 订单置为 FAILED 并推送前端。

    覆盖用户下单后既不刷新订单页、桥接也一直不上线的场景：
    没有任何请求触发作废时，由本任务兜底，让前端及时看到"已取消"。

    Periodically void stale PENDING orders and push ORDER_UPDATE, covering the
    case where neither the orders page nor the bridge ever touches them.
    """
    from app.core.database import SessionLocal

    def _sweep() -> list[tuple[str, dict]]:
        """作废超时订单（同步 DB 操作），返回 (user_id, payload) 列表。
        Void stale orders (blocking DB work); return (user_id, payload) pairs."""
        db = SessionLocal()
        try:
            voided: list[Order] = []
            # 时间条件推进 SQL（naive UTC，与列一致）；Python 侧 is_stale_pending 照旧兜底。
            # Push the cutoff into SQL; is_stale_pending below stays as the safety net.
            cutoff = (datetime.now(timezone.utc) - timedelta(seconds=settings.ORDER_PENDING_TIMEOUT_SECONDS)).replace(tzinfo=None)
            pending = db.query(Order).filter(Order.status == "PENDING", Order.created_at < cutoff).all()
            stale = [o for o in pending if is_stale_pending(o)]
            if stale:
                # 网关通道的单换成「结果未知，请先核对持仓」的文案（见 order_payload）。
                # Gateway-channel orders get the "outcome unknown, verify positions" wording.
                voided.extend(_void_stale_orders(db, stale))
            if voided:
                db.commit()
            out = []
            for o in voided:
                db.refresh(o)
                out.append((o.user_id, order_update_payload(o)))
            # 作废的若是一键平仓的子指令，这一批就此收尾——补发那条汇总通知，
            # 否则"桥接从头到尾没上线"的一批只会在订单页留下一片"已取消"，
            # 而按下按钮的人始终不知道其实一笔都没平。
            # A voided close-all child ends its batch here; send the summary the
            # ack path would otherwise have sent, so "nothing actually closed"
            # doesn't stay silent.
            by_user: dict[str, list[str]] = {}
            for o in voided:
                if close_all.is_close_all(o.client_order_id):
                    by_user.setdefault(o.user_id, []).append(o.client_order_id)
            for user_id, cids in by_user.items():
                close_all.push_summaries_for_children(db, user_id, cids)
            return out
        finally:
            db.close()

    # 系统状态页的心跳：每轮开头记一次（内部限频）/ status-page heartbeat
    from app.services import loop_health

    while True:
        loop_health.beat("stale_orders")
        await asyncio.sleep(10)
        try:
            # DB 扫描放线程池，避免阻塞事件循环 / DB sweep off the event loop
            for user_id, payload in await run_in_threadpool(_sweep):
                await manager.push_to_client(user_id, payload)
        except Exception:
            logger.exception("stale_order_monitor_loop error")
