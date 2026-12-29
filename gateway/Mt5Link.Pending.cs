// Mt5Link 的挂单部分：下挂单、改挂单、撤挂单 / pending orders: place, modify, cancel
using System;
using System.Diagnostics;
using System.Globalization;
using MetaQuotes.MT5CommonAPI;

namespace Prismx.Mt5Gateway
{
    internal sealed partial class Mt5Link
    {
        //+------------------------------------------------------------------+
        //| 挂单(限价 / 止损)                                                |
        //|                                                                  |
        //| 与市价开仓的三处关键差别:                                        |
        //|  1. Action 用 TA_DEALER_ORD_PENDING,不是 POS_EXECUTE;            |
        //|  2. PriceOrder 是**用户指定的触发价**,不是当前市价——这里取价     |
        //|     只为校验方向,不参与请求;                                     |
        //|  3. MT_RET_REQUEST_PLACED 在这里就是**正确的成功**:挂单本来就     |
        //|     只是"订单已建立、等待触发",没有"已挂单但未成交"的歧义。      |
        //|     因此绝不能像开仓那样走 ConfirmOpen 去找仓位——那笔仓位本来     |
        //|     就不该存在,确认只会把一次成功的挂单判成失败。                 |
        //|                                                                  |
        //| A pending order differs from a market open in three ways: the     |
        //| dealer action, PriceOrder carrying the user's trigger price       |
        //| rather than the market, and PLACED being the correct success      |
        //| (there is no fill to confirm — running ConfirmOpen here would     |
        //| turn a successful placement into a reported failure).             |
        //+------------------------------------------------------------------+
        private TradeResult PlacePendingUnguarded(ulong login, string symbol,
            CIMTOrder.EnOrderType orderType, double lots, double price,
            double stopLoss, double takeProfit, string tag)
        {
            if (!_connected)
                return LinkDownResult();

            Stopwatch sw = Stopwatch.StartNew();
            TradeResult r = PlacePendingCore(login, symbol, orderType, lots, price,
                stopLoss, takeProfit, tag);
            r.ElapsedMs = sw.ElapsedMilliseconds;
            return r;
        }

        private TradeResult PlacePendingCore(ulong login, string symbol,
            CIMTOrder.EnOrderType orderType, double lots, double price,
            double stopLoss, double takeProfit, string tag)
        {
            string requested = symbol;
            bool resolveBusy;
            symbol = ResolveSymbolForTrade(login, symbol, out resolveBusy);
            if (resolveBusy)
                return GateBusyResult(_gateTrace.HeldMs);

            // 手数校验与市价开仓同一套:非法手数不会被当场拒,而是变成一张永不
            // 成交的订单。挂单本来就是"挂着等"的形状,这里更难被用户发现。
            // Same volume validation as a market open — an invalid volume is not
            // refused outright but becomes an order that can never fill, which is
            // even harder to notice on an order that is supposed to sit and wait.
            string group = GroupForLogin(login);

            if (SymbolMissingForGroup(group, requested))
                return SymbolMissingResult(group, requested);

            // 挂单同样不进休市的市场:MT5 周末也不接挂单请求,会挂成「request adding」。
            // Pending orders stay out of a closed market too: MT5 parks them the same way.
            string closedMsg = MarketClosedReason(symbol, group);

            if (closedMsg != null)
            {
                Log.Warn("挂单时品种休市,已拦下:login={0} {1} -> {2}", login, symbol, closedMsg);
                return TradeResult.Fail(MTRetCode.MT_RET_REQUEST_MARKET_CLOSED.ToString(), closedMsg);
            }

            string volErr = ValidateVolumeForSymbol(symbol, group, lots, "挂单");

            if (volErr != null)
            {
                Log.Warn("挂单手数不合法,已拦下:login={0} {1} lots={2} -> {3}",
                    login, symbol, lots, volErr);
                return TradeResult.Fail(
                    MTRetCode.MT_RET_REQUEST_INVALID_VOLUME.ToString(), volErr);
            }

            if (price <= 0)
                return TradeResult.Fail("MT_RET_ERR_PARAMS",
                    "挂单必须指定触发价 / a pending order needs a trigger price");

            // 触发价方向自查:买入限价必须低于卖价、买入止损必须高于卖价,反之亦然。
            // 服务器也会拒(MT_RET_REQUEST_INVALID_PRICE),但那是个裸返回码;这里
            // 当场给出说得清的原因,用户改一个数字就能过。
            // 取不到价就跳过这一步,交给服务器判——宁可少拦一次,也不要因为本地
            // 报价缺失就拒掉一张合法的挂单。
            // Local sanity check on the trigger price. The server rejects these too,
            // but only with a bare retcode; failing here says which way the price has
            // to move. Skipped when no quote is available: better to let the server
            // decide than to refuse a valid order over a missing local quote.
            double bid, ask;
            MTRetCode qres;

            if (GetQuote(symbol, out bid, out ask, out qres) && bid > 0 && ask > 0)
            {
                string priceErr = ValidatePendingPrice(orderType, price, bid, ask);

                if (priceErr != null)
                {
                    Log.Warn("挂单触发价方向不对,已拦下:login={0} {1} {2} price={3} bid={4} ask={5}",
                        login, symbol, orderType, price, bid, ask);
                    return TradeResult.Fail(
                        MTRetCode.MT_RET_REQUEST_INVALID_PRICE.ToString(), priceErr);
                }
            }

            // 成交模式必须显式指定。
            //
            // 这一条是生产实测补的(2026-09-23):不设 TypeFill 时默认值是 0 =
            // ORDER_FILL_FOK,本券商对挂单直接回 MT_RET_REQUEST_INVALID_FILL——
            // 而**市价开仓用同一个默认值却一路正常**,所以照抄 OpenPositionCore
            // 的写法在这里是错的,且错得很隐蔽:日志里只有一个返回码,看不出
            // 是哪个字段的问题。
            //
            // RETURN 才是挂单的标准模式:触发后能成交多少成交多少,剩余部分继续挂着。
            // FOK(全部成交否则取消)/ IOC(成交部分、撤销剩余)对一张"挂在那儿等"的
            // 单语义本来就别扭,只作为券商拒绝 RETURN 时的降级。
            //
            // Filling mode must be set explicitly. Verified in production: leaving it
            // at the default (0 = FOK) makes this broker answer INVALID_FILL for
            // pending orders — while market opens with that same default work fine, so
            // copying OpenPositionCore here was wrong in a way the logs barely show.
            // RETURN is the standard mode for a pending order; FOK/IOC are only the
            // fallback if the broker refuses it.
            CIMTOrder.EnOrderFilling used;

            TradeResult r = SendPendingRequest(symbol, group, out used, mode => req =>
            {
                req.Login(login);
                req.Action(CIMTRequest.EnTradeActions.TA_DEALER_ORD_PENDING);
                req.Type(orderType);
                req.Volume(SMTMath.VolumeToInt(lots));
                req.Symbol(symbol);
                req.PriceOrder(price);
                req.TypeFill(mode);
                // GTC:挂单一直有效到成交或撤销。不做成可配置的到期时间——界面上
                // 没有这个输入,给一个用户没选过的到期时间比不给更糟。
                // GTC: valid until filled or cancelled. Deliberately not configurable —
                // the UI has no expiry field, and inventing one the user never chose
                // would be worse than none.
                req.TypeTime(CIMTOrder.EnOrderTime.ORDER_TIME_GTC);
                req.Comment(BuildComment(tag));

                // SL/TP 与开仓同一套写法:只设非 0 的那一侧并置对应 CHANGED 标志。
                // Same as the open path: only the non-zero side is set, with its flag.
                if (stopLoss > 0 || takeProfit > 0)
                {
                    CIMTRequest.EnTradeActionFlags flags = 0;

                    if (stopLoss > 0)
                    {
                        req.PriceSL(stopLoss);
                        flags |= CIMTRequest.EnTradeActionFlags.TA_FLAG_CHANGED_SL;
                    }

                    if (takeProfit > 0)
                    {
                        req.PriceTP(takeProfit);
                        flags |= CIMTRequest.EnTradeActionFlags.TA_FLAG_CHANGED_TP;
                    }

                    req.Flags(flags);
                }
            });

            // 注意:这里**不做**开仓那条"SL/TP 被拒就去掉重发"的降级。
            //
            // 开仓那边降级是对的:仓位马上就要存在,让它裸奔也好过下不出去。挂单
            // 相反——什么都还没建立,这时候悄悄把用户设的止损丢掉、回一个"挂单成功",
            // 等它某天触发时仓位是裸的,而用户完全不知情。直接报错,用户改一下价格
            // 重挂即可,零风险敞口。
            //
            // Deliberately no "retry without SL/TP" fallback here. On a market open
            // that degradation is right: the position is about to exist anyway, and
            // unprotected beats undeliverable. For a pending order nothing exists yet,
            // so silently dropping the stop and answering "placed" would leave an
            // unprotected position whenever it eventually triggers — with the user
            // never told. Failing loudly costs them one edit and risks nothing.
            if (r.Ok)
            {
                Log.Info("挂单已建立:login={0} {1} {2} {3} 手 @ {4} 成交模式={5} ticket={6}",
                    login, symbol, orderType, lots, price, used, r.Order);
            }

            return r;
        }

        /// <summary>
        /// 发一个挂单类的 dealer 请求,并在券商拒绝成交模式时降级重发一次。
        ///
        /// 挂单必须显式带 TypeFill(见 PlacePendingCore 里的实测记录),而"带哪个"要看
        /// 券商:先用 RETURN(挂单的标准模式),被拒再换一个品种自己声明支持的。下挂单
        /// 与改挂单共用这一段,免得两边各写一份、其中一边忘了降级。
        ///
        /// 只在 INVALID_FILL 这一个返回码上重试,且只重试一次:这个码的含义是"这张单
        /// 没被受理",所以重发不存在挂出两张的风险;换成别的失败码就不能这么做。候选
        /// 来自品种配置的 FillFlags 位掩码,不是瞎猜——猜错只会换来第二个同样的返回码。
        ///
        /// `build(mode)` 按给定成交模式产出填请求的委托;`used` 回传最终用的那个模式。
        ///
        /// Send a pending-order dealer request, degrading once if the broker refuses the
        /// filling mode. Shared by placement and modification so the fallback cannot go
        /// missing on one of them. Retried only on INVALID_FILL ("not accepted"), so a
        /// re-send can never leave two orders resting, and only with a mode the symbol
        /// itself declares.
        /// </summary>
        private TradeResult SendPendingRequest(string symbol, string group,
            out CIMTOrder.EnOrderFilling used, Func<CIMTOrder.EnOrderFilling, Action<CIMTRequest>> build)
        {
            used = CIMTOrder.EnOrderFilling.ORDER_FILL_RETURN;
            TradeResult r = SendDealerRequest(build(used));

            if (r.Ok || r.Retcode != MTRetCode.MT_RET_REQUEST_INVALID_FILL.ToString())
                return r;

            CIMTOrder.EnOrderFilling alt;
            uint declared;

            if (!TryAlternateFilling(symbol, group, used, out alt, out declared))
            {
                // FillFlags 是排查这条路的**唯一**有用数字:0 = 品种配置没读出来,
                // 非 0 = 券商只认它里面那几种而我们都试过了。
                // FillFlags is the one number worth having here: 0 means the symbol
                // config could not be read, non-zero means we exhausted what it allows.
                Log.Warn("挂单成交模式 {0} 被拒,该品种没有其它可用模式:{1} FillFlags={2}",
                    used, symbol, declared);
                return r;
            }

            Log.Warn("挂单成交模式 {0} 被拒,改用 {1} 重试一次:{2} FillFlags={3}",
                used, alt, symbol, declared);
            used = alt;
            return SendDealerRequest(build(used));
        }

        /// <summary>
        /// 挑一个该品种声明支持、且与当前不同的成交模式;没有就返回 false。
        ///
        /// 位掩码来自品种配置(`CIMTConSymbol.FillFlags`):FOK=1 / IOC=2 / BOC=4。
        /// 刻意**不把 BOC 当候选**:那是 book-or-cancel(只挂不吃),语义与"到价成交"
        /// 完全不同,拿它当降级会把用户的单变成另一种东西。读不到品种配置时也返回
        /// false——宁可回那个明确的 INVALID_FILL,也不要瞎试一个模式。
        ///
        /// Pick a filling mode the symbol declares and that differs from the current
        /// one. BOC is deliberately excluded: book-or-cancel is a different instruction,
        /// not a degraded form of this one. Unreadable symbol config yields false, so
        /// the caller returns the broker's explicit INVALID_FILL rather than guessing.
        /// </summary>
        private bool TryAlternateFilling(string symbol, string group,
            CIMTOrder.EnOrderFilling current, out CIMTOrder.EnOrderFilling alt, out uint flags)
        {
            alt = CIMTOrder.EnOrderFilling.ORDER_FILL_RETURN;
            flags = 0;

            double volMin, volMax, volStep;
            MTRetCode sres;

            if (!GetSymbolLimits(symbol, group, out volMin, out volMax, out volStep,
                    out flags, out sres))
                return false;

            const uint FILL_FLAGS_FOK = 1;
            const uint FILL_FLAGS_IOC = 2;

            if ((flags & FILL_FLAGS_FOK) != 0 && current != CIMTOrder.EnOrderFilling.ORDER_FILL_FOK)
            {
                alt = CIMTOrder.EnOrderFilling.ORDER_FILL_FOK;
                return true;
            }

            if ((flags & FILL_FLAGS_IOC) != 0 && current != CIMTOrder.EnOrderFilling.ORDER_FILL_IOC)
            {
                alt = CIMTOrder.EnOrderFilling.ORDER_FILL_IOC;
                return true;
            }

            return false;
        }

        /// <summary>
        /// 挂单触发价的方向自查。合法返回 null,不合法返回可直接展示给用户的原因。
        ///
        /// 限价 = 在比现价更有利的位置等,止损 = 在更不利的位置突破后追。买单参照
        /// ask(买入的成交价),卖单参照 bid,与市价开仓取价的口径一致。
        ///
        /// 不检查最小止损距离(SYMBOL_TRADE_STOPS_LEVEL):那是按品种配的,这里没有
        /// 现成入口,而服务器会拒。方向搞反是最常见的一种错,挡住它收益最大。
        ///
        /// Direction check for a pending order's trigger price. Limit orders wait at a
        /// better price than the market, stop orders chase a worse one; buys compare
        /// against ask and sells against bid, matching how market opens pick a price.
        /// The per-symbol minimum stop distance is left to the server — getting the
        /// direction backwards is the common mistake and the one worth catching.
        /// </summary>
        internal static string ValidatePendingPrice(CIMTOrder.EnOrderType orderType,
            double price, double bid, double ask)
        {
            switch (orderType)
            {
                case CIMTOrder.EnOrderType.OP_BUY_LIMIT:
                    return price < ask ? null
                        : "买入限价必须低于当前卖价 " + ask.ToString(CultureInfo.InvariantCulture)
                          + " / buy limit must be below ask";
                case CIMTOrder.EnOrderType.OP_BUY_STOP:
                    return price > ask ? null
                        : "买入止损必须高于当前卖价 " + ask.ToString(CultureInfo.InvariantCulture)
                          + " / buy stop must be above ask";
                case CIMTOrder.EnOrderType.OP_SELL_LIMIT:
                    return price > bid ? null
                        : "卖出限价必须高于当前买价 " + bid.ToString(CultureInfo.InvariantCulture)
                          + " / sell limit must be above bid";
                case CIMTOrder.EnOrderType.OP_SELL_STOP:
                    return price < bid ? null
                        : "卖出止损必须低于当前买价 " + bid.ToString(CultureInfo.InvariantCulture)
                          + " / sell stop must be below bid";
                default:
                    return "不支持的挂单类型 / unsupported pending order type";
            }
        }

        /// <summary>
        /// 把 HTTP 层的挂单类型名解析成 SDK 枚举。认不出来返回 false。
        /// Parse the wire-level pending type name into the SDK enum.
        /// </summary>
        internal static bool TryParsePendingType(string name, out CIMTOrder.EnOrderType type)
        {
            switch ((name ?? "").ToUpperInvariant())
            {
                case "BUY_LIMIT": type = CIMTOrder.EnOrderType.OP_BUY_LIMIT; return true;
                case "SELL_LIMIT": type = CIMTOrder.EnOrderType.OP_SELL_LIMIT; return true;
                case "BUY_STOP": type = CIMTOrder.EnOrderType.OP_BUY_STOP; return true;
                case "SELL_STOP": type = CIMTOrder.EnOrderType.OP_SELL_STOP; return true;
                default: type = CIMTOrder.EnOrderType.OP_BUY; return false;
            }
        }

        //+------------------------------------------------------------------+
        //| 改挂单:触发价 / 止损 / 止盈                                      |
        //|                                                                  |
        //| 三项的语义与改持仓(ModifyPosition)完全一致:null = 保留现值、     |
        //| 0 = 清除(仅 SL/TP;触发价没有"清除"这回事,0 当作没传)。          |
        //| 三项都没传就不发 dealer,直接回参数错——发一个什么都不改的请求    |
        //| 只会白占一个 dealer 名额,还会在日志里留下一条看不出意图的记录。  |
        //|                                                                  |
        //| Same semantics as ModifyPosition: null keeps, 0 clears (SL/TP only —    |
        //| a trigger price has no "clear", so 0 reads as absent). With nothing      |
        //| specified no dealer request goes out.                                    |
        //+------------------------------------------------------------------+
        private TradeResult ModifyPendingUnguarded(ulong login, ulong ticket,
            double? price, double? stopLoss, double? takeProfit)
        {
            if (!_connected)
                return LinkDownResult();

            Stopwatch sw = Stopwatch.StartNew();
            TradeResult r = ModifyPendingCore(login, ticket, price, stopLoss, takeProfit);
            r.ElapsedMs = sw.ElapsedMilliseconds;
            return r;
        }

        private TradeResult ModifyPendingCore(ulong login, ulong ticket,
            double? price, double? stopLoss, double? takeProfit)
        {
            if (!price.HasValue && !stopLoss.HasValue && !takeProfit.HasValue)
                return TradeResult.Fail("MT_RET_ERR_PARAMS",
                    "改挂单请求三项都未指定 / neither price, stopLoss nor takeProfit given");

            OrderInfo ord;
            ulong ordLogin;
            MTRetCode ores;

            // 与撤单同一条前置:读回这张挂单。这里除了校验归属,还要拿它的品种、
            // 类型、手数填进请求——ORD_MODIFY 改的是这张单的某几项,其余项必须
            // 原样带上,不能留空让服务器去猜。
            // Same prologue as the cancel path: read the order back, both to verify
            // ownership and to echo the fields this request is not changing.
            // 有任何一项要「保持现值」,就先向服务器读最新的:现值会原样写回这张单,本地 pump
            // 若还没收到上一次修改,就会把用户刚改好的价格改回去。服务器读不通才用本地的。
            // When any field is kept, read it from the server first: the value is written
            // back, and a local pump lagging behind the previous edit would undo it. Fall
            // back to the usual read only if the server read itself failed.
            bool keepsAny = !(price.HasValue && stopLoss.HasValue && takeProfit.HasValue);
            bool ordGateBusy = false;
            ord = null;
            ordLogin = 0;
            ores = MTRetCode.MT_RET_ERR_NETWORK;
            bool ordFound = keepsAny && ReadPendingOrderFromServer(ticket, out ord, out ordLogin, out ores);

            if (!ordFound && ores != MTRetCode.MT_RET_ERR_NOTFOUND)
                ordFound = ReadPendingOrder(ticket, out ord, out ordLogin, out ores, out ordGateBusy);

            if (!ordFound)
            {
                if (ordGateBusy)
                    return GateBusyResult(_gateTrace.HeldMs);
                return TradeResult.Fail(ores.ToString(),
                    "找不到挂单 #" + ticket + "(可能已成交、已过期或已撤销)");
            }

            if (ordLogin != login)
                return TradeResult.Fail("MT_RET_ERR_PERMISSIONS",
                    "挂单 #" + ticket + " 不属于账号 " + login);

            // 休市不改挂单,见 ManageClosedReason / no pending modify into a closed session
            string closedMsg = ManageClosedReason(ord.Symbol, GroupForLogin(login));

            if (closedMsg != null)
            {
                Log.Warn("改挂单时品种休市,已拦下:login={0} ticket={1} {2} -> {3}",
                    login, ticket, ord.Symbol, closedMsg);
                return TradeResult.Fail(MTRetCode.MT_RET_REQUEST_MARKET_CLOSED.ToString(), closedMsg);
            }

            double newPrice = price.HasValue && price.Value > 0 ? price.Value : ord.PriceOrder;

            // 改了触发价就再查一次方向。挂单挂了一阵之后行情可能已经走到触发价的另
            // 一侧,这时把买入限价往上拖会越过市价、变成一张服务器必拒的单——当场
            // 说清楚"该往哪边改",比回一个 MT_RET_REQUEST_INVALID_PRICE 有用得多。
            // Re-check the direction when the trigger moves: the market may have crossed
            // the order's price while it rested, and dragging a buy limit above the
            // market produces a request the server will certainly refuse. Saying which
            // way it has to move beats echoing INVALID_PRICE.
            if (price.HasValue)
            {
                double bid, ask;
                MTRetCode qres;

                if (GetQuote(ord.Symbol, out bid, out ask, out qres) && bid > 0 && ask > 0)
                {
                    string priceErr = ValidatePendingPrice(
                        (CIMTOrder.EnOrderType)ord.Type, newPrice, bid, ask);

                    if (priceErr != null)
                    {
                        Log.Warn("改挂单触发价方向不对,已拦下:login={0} ticket={1} price={2} bid={3} ask={4}",
                            login, ticket, newPrice, bid, ask);
                        return TradeResult.Fail(
                            MTRetCode.MT_RET_REQUEST_INVALID_PRICE.ToString(), priceErr);
                    }
                }
            }

            CIMTOrder.EnOrderFilling usedFill;

            TradeResult r = SendPendingRequest(ord.Symbol, GroupForLogin(login), out usedFill, mode => req =>
            {
                req.Login(login);
                req.Action(CIMTRequest.EnTradeActions.TA_DEALER_ORD_MODIFY);
                req.Order(ticket);
                req.Symbol(ord.Symbol);
                req.Type((CIMTOrder.EnOrderType)ord.Type);
                req.Volume(SMTMath.VolumeToInt(ord.Volume));
                req.PriceOrder(newPrice);
                req.TypeFill(mode);
                req.TypeTime(CIMTOrder.EnOrderTime.ORDER_TIME_GTC);

                // 备注也要原样带上:留空的话服务器会把它清掉,挂单触发后的仓位就没有
                // PRISMX 前缀,后端会把平台单认成 MT5 手动单。
                // Echo the comment too: left empty, the server clears it, and the
                // position the order opens no longer carries our prefix.
                if (!string.IsNullOrEmpty(ord.Comment))
                    req.Comment(ord.Comment);

                CIMTRequest.EnTradeActionFlags flags = 0;

                if (price.HasValue)
                    flags |= CIMTRequest.EnTradeActionFlags.TA_FLAG_CHANGED_PRICE;

                // 没传的那一侧要把现值原样带上。ORD_MODIFY 不看 CHANGED 标志:留空就是清除
                // (2026-12-29 证实,设了止损止盈就没了,反过来也一样)。传 0 仍然是清除。
                // An unspecified side must echo its current value: ORD_MODIFY ignores a
                // missing CHANGED flag and treats an empty price as "clear". An explicit 0
                // still clears.
                double newSl = stopLoss.HasValue ? stopLoss.Value : ord.StopLoss;
                double newTp = takeProfit.HasValue ? takeProfit.Value : ord.TakeProfit;

                if (stopLoss.HasValue || newSl > 0)
                {
                    req.PriceSL(newSl);
                    flags |= CIMTRequest.EnTradeActionFlags.TA_FLAG_CHANGED_SL;
                }

                if (takeProfit.HasValue || newTp > 0)
                {
                    req.PriceTP(newTp);
                    flags |= CIMTRequest.EnTradeActionFlags.TA_FLAG_CHANGED_TP;
                }

                req.Flags(flags);
            });

            if (r.Ok)
            {
                Log.Info("改挂单成功:login={0} ticket={1} price={2} SL={3} TP={4}",
                    login, ticket,
                    price.HasValue ? newPrice.ToString(CultureInfo.InvariantCulture) : "keep",
                    stopLoss.HasValue ? stopLoss.Value.ToString(CultureInfo.InvariantCulture) : "keep " + ord.StopLoss.ToString(CultureInfo.InvariantCulture),
                    takeProfit.HasValue ? takeProfit.Value.ToString(CultureInfo.InvariantCulture) : "keep " + ord.TakeProfit.ToString(CultureInfo.InvariantCulture));
            }

            return r;
        }

        //+------------------------------------------------------------------+
        //| 撤挂单                                                           |
        //|                                                                  |
        //| 先读回这张挂单:一是校验归属(不能让 A 账号撤掉 B 账号的单),      |
        //| 二是把品种/类型/手数/价格原样填回请求——服务器对 ORD_REMOVE 主要  |
        //| 认订单号,但填全了才不至于在某些配置下被判成参数不全。            |
        //| 读不到就说明它已经不在了(成交、过期、或早就被撤),这时回一个      |
        //| 说得清的"挂单不存在",而不是让 dealer 白等一轮再回裸返回码。      |
        //|                                                                  |
        //| Read the order back first: to verify ownership, and to echo its   |
        //| fields into the request. A missing order means it already filled, |
        //| expired or was cancelled — answered here rather than after a      |
        //| wasted dealer round trip.                                         |
        //+------------------------------------------------------------------+
        private TradeResult CancelPendingUnguarded(ulong login, ulong ticket)
        {
            if (!_connected)
                return LinkDownResult();

            Stopwatch sw = Stopwatch.StartNew();
            TradeResult r = CancelPendingCore(login, ticket);
            r.ElapsedMs = sw.ElapsedMilliseconds;
            return r;
        }

        private TradeResult CancelPendingCore(ulong login, ulong ticket)
        {
            OrderInfo ord;
            ulong ordLogin;
            MTRetCode ores;

            bool ordGateBusy;
            if (!ReadPendingOrder(ticket, out ord, out ordLogin, out ores, out ordGateBusy))
            {
                if (ordGateBusy)
                    return GateBusyResult(_gateTrace.HeldMs);
                return TradeResult.Fail(ores.ToString(),
                    "找不到挂单 #" + ticket + "(可能已成交、已过期或已撤销)");
            }

            if (ordLogin != login)
                return TradeResult.Fail("MT_RET_ERR_PERMISSIONS",
                    "挂单 #" + ticket + " 不属于账号 " + login);

            // 休市不撤挂单,见 ManageClosedReason / no pending cancel into a closed session
            string closedMsg = ManageClosedReason(ord.Symbol, GroupForLogin(login));

            if (closedMsg != null)
            {
                Log.Warn("撤挂单时品种休市,已拦下:login={0} ticket={1} {2} -> {3}",
                    login, ticket, ord.Symbol, closedMsg);
                return TradeResult.Fail(MTRetCode.MT_RET_REQUEST_MARKET_CLOSED.ToString(), closedMsg);
            }

            return SendDealerRequest(req =>
            {
                req.Login(login);
                req.Action(CIMTRequest.EnTradeActions.TA_DEALER_ORD_REMOVE);
                req.Order(ticket);
                req.Symbol(ord.Symbol);
                req.Type((CIMTOrder.EnOrderType)ord.Type);
                req.Volume(SMTMath.VolumeToInt(ord.Volume));
                req.PriceOrder(ord.PriceOrder);
            });
        }

        /// <summary>
        /// 按票号向服务器读一张挂单。找不到返回 false。
        /// Read one pending order by ticket from the server; false when it is gone.
        /// </summary>
        private bool ReadPendingOrder(ulong ticket, out OrderInfo info, out ulong login, out MTRetCode res,
            out bool gateBusy)
        {
            info = null;
            login = 0;
            gateBusy = false;

            // 先看本地 pump(PUMP_MODE_ORDERS,内存读)——只在本地挂单已被验证可信时
            // (见 LocalOrdersTrusted):撤单/改挂单要拿它的价格和手数去发请求。
            // Local pump first (memory read), only once local orders are proven
            // trustworthy (see LocalOrdersTrusted): cancel/modify send its price and volume.
            // 等锁限时,见 TryEnterGateFast。/ Bounded lock wait, see TryEnterGateFast.
            bool localTrusted = LocalOrdersTrusted;
            GateScope g = default(GateScope);
            if (localTrusted && !TryEnterGateFast(out g))
            {
                res = MTRetCode.MT_RET_ERR_NOTFOUND;
                gateBusy = true;
                return false;
            }

            if (localTrusted)
            using (g)
            {
                using (CIMTOrder o = _manager.OrderCreate())
                {
                    if (o != null && _manager.OrderGet(ticket, o) == MTRetCode.MT_RET_OK)
                    {
                        login = o.Login();
                        info = ToOrderInfo(o);
                        res = MTRetCode.MT_RET_OK;
                        return true;
                    }
                }
            }

            return ReadPendingOrderFromServer(ticket, out info, out login, out res);
        }

        /// <summary>
        /// 直接向服务器读一张挂单,走辅助通道(2026-11-11)。单子不在了回 MT_RET_ERR_NOTFOUND。
        /// Reads one pending order straight from the server on the helper channel; a
        /// missing order yields MT_RET_ERR_NOTFOUND.
        /// </summary>
        private bool ReadPendingOrderFromServer(ulong ticket, out OrderInfo info, out ulong login, out MTRetCode res)
        {
            info = null;
            login = 0;
            OrderInfo found = null;
            ulong foundLogin = 0;

            res = OnHelper("读挂单", m =>
            {
                using (CIMTOrderArray arr = m.OrderCreateArray())
                {
                    MTRetCode r = m.OrderRequestByTickets(new ulong[] { ticket }, arr);

                    if (r != MTRetCode.MT_RET_OK || arr.Total() == 0)
                        return r == MTRetCode.MT_RET_OK ? MTRetCode.MT_RET_ERR_NOTFOUND : r;

                    CIMTOrder o = arr.Next(0);
                    if (o == null)
                        return MTRetCode.MT_RET_ERR_NOTFOUND;

                    foundLogin = o.Login();
                    found = ToOrderInfo(o);
                    return r;
                }
            });

            if (res != MTRetCode.MT_RET_OK || found == null)
                return false;

            info = found;
            login = foundLogin;
            return true;
        }

        private static OrderInfo ToOrderInfo(CIMTOrder o)
        {
            return new OrderInfo
            {
                Ticket = o.Order(),
                Symbol = o.Symbol(),
                Type = o.Type(),
                Volume = SMTMath.VolumeToDouble(o.VolumeCurrent()),
                PriceOrder = o.PriceOrder(),
                StopLoss = o.PriceSL(),
                TakeProfit = o.PriceTP(),
                Comment = o.Comment()
            };
        }
    }
}
