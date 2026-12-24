// Mt5Link 的下单部分：开仓、平仓、改止损止盈，以及成交确认 / trading: open, close, modify and fill confirmation
using System;
using System.Diagnostics;
using MetaQuotes.MT5CommonAPI;

namespace Prismx.Mt5Gateway
{
    internal sealed partial class Mt5Link
    {
        //+------------------------------------------------------------------+
        //| 市价开仓                                                         |
        //+------------------------------------------------------------------+
        /// <summary>
        /// 市价开仓。
        ///
        /// dealer 请求必须带明确成交价:dealer 扮演交易台角色,由它给出价格,
        /// 传 0 会被服务器判定 MT_RET_REQUEST_INVALID。这里取当前 ask/bid。
        ///
        /// SL/TP 直接放在开仓请求里,不再事后补一次 POS_MODIFY——省掉一整轮
        /// 券商往返,而多数订单都带止损止盈。
        ///
        /// 这一点是**实测**确认的,不是照搬文档:此前注释称「官方示例开仓不带
        /// SL/TP,要用独立的 POS_MODIFY」,但那只是示例的写法,不是 API 约束。
        /// SDK 里 IMTRequest 确实有 PriceSL/PriceTP,只是找不到 POS_EXECUTE
        /// 携带它们的先例,语义未知。用 SlTpProbe 在 demo\STD-USD 组实测:
        /// 请求 SL=1.05322/TP=1.25322,回执 MT_RET_REQUEST_DONE,回查仓位
        /// #18649601 的实际值与请求值完全一致。
        /// (SlTpProbe 是一次性验证工具,会真实下单,验证完成后已从部署目录移除;
        ///  需要重跑时从 git 历史取回 SlTpProbe.cs 与 build-sltp-probe.ps1。
        ///  SlTpProbe was a one-shot verification tool that places a real order;
        ///  it was removed from the deployment directory once this was confirmed.
        ///  Recover it from git history if the experiment ever needs repeating.)
        ///
        /// 仍保留成交后的补救改单:仅在服务器确实没落上 SL/TP 时触发。合并后
        /// 正常路径不会走到那里,但这是止损,静默丢失的代价是仓位裸奔,
        /// 值得留一层兜底。
        ///
        /// SL/TP go in the open request itself rather than a follow-up
        /// POS_MODIFY, saving a full broker round trip. Verified empirically
        /// with SlTpProbe (the old comment claimed the API required a separate
        /// modify, but that was only how the samples happened to do it). The
        /// post-fill repair path is kept as a safety net: it now only fires if
        /// the server silently dropped the levels, and a lost stop-loss means
        /// an unprotected position.
        /// </summary>
        private TradeResult OpenPositionUnguarded(ulong login, string symbol, bool isBuy, double lots,
            double stopLoss, double takeProfit, string tag)
        {
            // 连接不在就不去排 _gate,见 LinkDownResult。/ Don't queue on _gate; see LinkDownResult.
            if (!_connected)
                return LinkDownResult();

            Stopwatch sw = Stopwatch.StartNew();
            TradeResult r = OpenPositionCore(login, symbol, isBuy, lots, stopLoss, takeProfit, tag);
            r.ElapsedMs = sw.ElapsedMilliseconds;
            return r;
        }

        /// <summary>发单前置步骤合计超过这个毫秒数就记一行分段耗时。
        /// Log the per-step breakdown when the pre-send steps exceed this.</summary>
        internal const int PrepSlowLogMs = 100;

        /// <summary>发一次开仓 dealer 请求(SL/TP 随单)。/ One open request, levels attached.</summary>
        private TradeResult SendOpenRequest(ulong login, string symbol, bool isBuy, double lots,
            double price, bool wantLevels, double stopLoss, double takeProfit, string tag)
        {
            return SendDealerRequest(req =>
            {
                req.Login(login);
                req.Action(CIMTRequest.EnTradeActions.TA_DEALER_POS_EXECUTE);
                req.Type(isBuy ? CIMTOrder.EnOrderType.OP_BUY : CIMTOrder.EnOrderType.OP_SELL);
                req.Volume(SMTMath.VolumeToInt(lots));
                req.Symbol(symbol);
                req.PriceOrder(price);
                req.Comment(BuildComment(tag));

                // SL/TP 随开仓请求一起发。只设非 0 的那一侧,并对应置 CHANGED 标志:
                // 没要求的一侧不该被当成「改成 0」。
                if (wantLevels)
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
        }

        private TradeResult OpenPositionCore(ulong login, string symbol, bool isBuy, double lots,
            double stopLoss, double takeProfit, string tag)
        {
            // 发单前各步分段计时。实盘日志里见过 dealer 只用 155ms、整笔却 1.7 秒的开仓,
            // 多出来的时间就在这几步里;合计超过 PrepSlowLogMs 才记一行,平时不刷屏。
            // Per-step timing before the dealer send. Live logs showed a 1.7s open whose
            // dealer leg was 155ms; the rest is in these steps. Logged only when slow.
            Stopwatch prep = Stopwatch.StartNew();

            // 自动补后缀:不同组需要不同后缀品种(如 EURUSD.s)
            string requested = symbol;
            bool resolveBusy;
            symbol = ResolveSymbolForTrade(login, symbol, out resolveBusy);
            if (resolveBusy)
                return GateBusyResult(_gateTrace.HeldMs);
            long tResolve = prep.ElapsedMilliseconds;

            // 手数校验必须在补完后缀之后做,否则查不到品种、校验白写(详见
            // ValidateVolumeForSymbol 的注释)。非法手数不会被服务器当场拒绝,
            // 而是变成一张永不成交的订单,后患远大于一次明确的报错。
            // 手数限制按**账号所在组**读:组配置可以覆盖品种的最小/最大/步长。
            // Volume limits are read per account group, which can override the symbol's.
            string group = GroupForLogin(login);
            long tGroup = prep.ElapsedMilliseconds;

            // 本组压根没有这个品种(如 Make Capital demo 的 STD 组没有比特币):当场说清楚,
            // 别再走到取价那一步换一句"取价失败"。
            // The group doesn't offer this symbol at all: say so, not "quote failed".
            if (SymbolMissingForGroup(group, requested))
                return SymbolMissingResult(group, requested);

            // 休市不发 dealer 请求:发了也只会挂成「request adding」。见 MarketClosedReason。
            // Never send a dealer request into a closed market; see MarketClosedReason.
            string closedMsg = MarketClosedReason(symbol, group);

            if (closedMsg != null)
            {
                Log.Warn("开仓时品种休市,已拦下:login={0} {1} -> {2}", login, symbol, closedMsg);
                return TradeResult.Fail(MTRetCode.MT_RET_REQUEST_MARKET_CLOSED.ToString(), closedMsg);
            }

            string volErr = ValidateVolumeForSymbol(symbol, group, lots, "开仓");
            long tVolume = prep.ElapsedMilliseconds;

            if (volErr != null)
            {
                Log.Warn("开仓手数不合法,已拦下:login={0} {1} lots={2} -> {3}",
                    login, symbol, lots, volErr);
                return TradeResult.Fail(
                    MTRetCode.MT_RET_REQUEST_INVALID_VOLUME.ToString(), volErr);
            }

            // 先取价:买用 ask,卖用 bid
            double bid, ask;
            MTRetCode qres;

            bool quoted = GetQuote(symbol, out bid, out ask, out qres);
            long tQuote = prep.ElapsedMilliseconds;

            if (tQuote >= PrepSlowLogMs)
            {
                Log.Warn("开仓前置步骤偏慢 {0}ms:品种解析 {1}ms,账号组 {2}ms,手数校验 {3}ms,取价 {4}ms"
                    + "(login={5} {6})",
                    tQuote, tResolve, tGroup - tResolve, tVolume - tGroup, tQuote - tVolume,
                    login, symbol);
            }

            if (!quoted)
            {
                return TradeResult.Fail(qres.ToString(),
                    "取价失败,无法下单(品种名是否正确?该品种是否有行情?)");
            }

            double price = isBuy ? ask : bid;

            if (price <= 0)
                return TradeResult.Fail("MT_RET_REQUEST_PRICE_OFF", "该品种当前无有效报价");

            bool wantLevels = stopLoss > 0 || takeProfit > 0;

            // 重报价类拒绝(价格变了/没价/太频繁)换新价重发,最多 2 次,见 RetryRequotes。
            // Requote-type rejections are re-sent at a fresh price; see RetryRequotes.
            TradeResult r = RetryRequotes("开仓", attempt =>
            {
                if (attempt > 0)
                {
                    double b2, a2;
                    MTRetCode q2;
                    if (GetQuote(symbol, out b2, out a2, out q2))
                    {
                        double p2 = isBuy ? a2 : b2;
                        if (p2 > 0)
                            price = p2;
                    }
                }

                return SendOpenRequest(login, symbol, isBuy, lots, price, wantLevels, stopLoss, takeProfit, tag);
            });

            // SL/TP 无效导致整单被拒时,去掉 SL/TP 重发,把开仓和设止损的成败解耦。
            //
            // 这是必须的:合并前这两件事是分开的两个请求,止损价违反品种最小距离
            // (MT_RET_REQUEST_INVALID_STOPS)只会让改单失败,仓位照样开出来。
            // 合并后同一个请求里带了无效止损会让**开仓本身**失败——用户本来能下的
            // 单变成下不了。生产日志里这个返回码真实出现过,不是假想场景。
            //
            // 降级后仍会走下面的补救改单,失败时提示与旧实现一致。
            //
            // If invalid stops sink the whole request, retry without them so that
            // opening and setting levels fail independently, as they did before the
            // merge. Otherwise an order that used to fill (unprotected) would now be
            // rejected outright — this retcode does occur in production logs.
            // 但带了**止损**时不降级,整单拒绝:手数是按入场到止损的距离算的,止损
            // 被拒通常就是距离太近,此时手数被放得极大,去掉止损重发等于开一张无保护
            // 的重仓。2026-10-01 100405 就是这样:SL 距成交价 0.15、9.75 手裸奔,亏 6035。
            // 只带 TP 时仍降级——没有止损就没有按风险放大的手数,裸开风险与旧行为一致。
            //
            // With a stop-loss requested, reject instead: risk-sized lots scale with the
            // entry-to-SL distance, so a rejected stop usually means a tiny distance and a
            // huge volume — retrying without it opens an unprotected oversized position.
            if (wantLevels && !r.Ok && IsInvalidStops(r.Retcode) && stopLoss > 0)
            {
                Log.Warn("开仓请求的止损被拒({0}),整单拒绝不裸开:login={1} {2} lots={3} sl={4} price={5}",
                    r.Retcode, login, symbol, lots, stopLoss, price);

                return TradeResult.Fail(r.Retcode,
                    "止损离当前价太近,已拒绝下单(避免无止损开仓)/ Stop-loss too close to price, order rejected");
            }

            if (wantLevels && !r.Ok && IsInvalidStops(r.Retcode))
            {
                Log.Warn("开仓请求带的 SL/TP 被拒({0}),去掉 SL/TP 重发:login={1} {2}",
                    r.Retcode, login, symbol);

                r = SendDealerRequest(req =>
                {
                    req.Login(login);
                    req.Action(CIMTRequest.EnTradeActions.TA_DEALER_POS_EXECUTE);
                    req.Type(isBuy ? CIMTOrder.EnOrderType.OP_BUY : CIMTOrder.EnOrderType.OP_SELL);
                    req.Volume(SMTMath.VolumeToInt(lots));
                    req.Symbol(symbol);
                    req.PriceOrder(price);
                    req.Comment(BuildComment(tag));
                });
            }

            // 回执没有仓位号。成交订阅通常在 dealer 回执之前或同时就把这笔成交推过来了,
            // 里面既有仓位号,也有成交时刻仓位上的 SL/TP——先用它,下面两次服务器往返
            // (反查仓位号、核对 SL/TP)在正常路径上就都省掉了。订阅没建立、或事件迟迟
            // 不到,才退回原来的 DealRequestByTickets 反查。
            // 查不到也只是退化成旧行为(0),不影响这笔已成交的仓位。
            //
            // The confirmation carries no position id. The deal subscription usually
            // delivers this fill before or alongside the dealer answer, with both the
            // position id and the position's SL/TP at fill time — use that and skip
            // both post-fill server round trips on the happy path. Fall back to the
            // DealRequestByTickets lookup when the subscription is down or the event
            // is late. A miss just degrades to 0 and never affects the filled position.
            FillInfo fill = null;

            if (r.Ok)
            {
                Stopwatch fw = Stopwatch.StartNew();
                fill = WaitRecentFill(r.Deal, r.Order);

                if (fill != null)
                {
                    r.Position = fill.Position;
                    Log.Info("成交事件 {0}ms 内到达,仓位号与 SL/TP 就地取得,免两次反查:deal={1} position={2}",
                        fw.ElapsedMilliseconds, fill.Deal, fill.Position);
                }
                else
                {
                    if (r.Deal != 0)
                        r.Position = GetDealPosition(r.Deal);

                    Log.Info("成交事件 {0}ms 内未到(订阅{1}),退回服务器反查仓位号:deal={2} order={3}",
                        fw.ElapsedMilliseconds, _dealSubscribed ? "在" : "不在", r.Deal, r.Order);
                }

                // PLACED 的回执里成交号可能还是 0(成交在订单建立之后才产生),这时退回
                // 用订单号:MT5 的仓位号就是开仓订单的 ticket,两者在同一个编号空间。
                // 这只是拿不到成交号时的兜底——填错的代价与填 0 相同(归属退化成靠
                // comment 前缀判断),不会影响这笔已成交的仓位本身。
                // On a PLACED confirmation the deal ticket can still be 0, since the
                // deal is created after the order. Fall back to the order ticket: in
                // MT5 a position id is the ticket of the order that opened it.
                if (r.Position == 0 && r.Order != 0)
                    r.Position = r.Order;
            }

            // 开仓答 PLACED 时也要确认真的成交了,与平仓路径对齐(见 ConfirmOpen)。
            // 必须排在补 SL/TP 之前:一张从未成交的订单上补改单毫无意义,
            // 只会再浪费一个 dealer 请求并可能把一条误导性的 Warn 写进日志。
            // Confirm a PLACED open actually filled, mirroring the close path. This
            // must run before the SL/TP repair: repairing levels on a position that
            // does not exist wastes a dealer request and logs a misleading warning.
            if (r.Ok && r.Placed)
                ConfirmOpen(login, symbol, fill, ref r);

            // 兜底:确认 SL/TP 真的落在仓位上,没落上才补一次改单。
            //
            // 实测服务器会正确接受开仓请求里的 SL/TP,所以正常路径下这里应该什么都
            // 不用发。成交事件在手时,直接比成交记录里的 SL/TP,零往返;成交记录说没
            // 落上(或压根没拿到成交记录),再向服务器核对一次仓位——成交记录里这两个
            // 字段在这家券商上是否总是填的没有实测过,不能只凭它就多发一个 dealer 请求。
            // 留着整段是因为静默丢失止损的后果是仓位裸奔——宁可多查一次。
            //
            // Safety net: verify the levels actually landed and only repair when they
            // did not. With the fill event in hand this is a local comparison (zero
            // round trips); when the event says the levels are missing, or there is
            // no event, confirm against the server once before spending a dealer
            // request on a repair — whether this broker always fills the deal's SL/TP
            // fields has not been verified. The block stays because a silently
            // dropped stop-loss leaves the position unprotected.
            if (r.Ok && (stopLoss > 0 || takeProfit > 0))
            {
                // 改单要的是仓位号;订阅拿到了就用真仓位号(净额账号里它可能不等于
                // 订单号),否则沿用旧的订单号/成交号假设。
                // Modify wants the position id; prefer the real one from the fill
                // (on netting accounts it can differ from the order ticket).
                ulong ticket = r.Position != 0 ? r.Position : (r.Order != 0 ? r.Order : r.Deal);

                bool levelsOk = fill != null
                    && LevelsMatch(fill.PriceSL, fill.PriceTP, stopLoss, takeProfit,
                        LevelTolerance(fill.Digits, stopLoss > 0 ? stopLoss : takeProfit));

                if (!levelsOk && ticket != 0)
                    levelsOk = PositionHasLevels(ticket, stopLoss, takeProfit);

                if (ticket != 0 && !levelsOk)
                {
                    Log.Warn("开仓请求的 SL/TP 未生效,补发改单:login={0} ticket={1}",
                        login, ticket);

                    // 这里的 0 是「没要求这一侧」,不是「清除」——翻译成 null。
                    // A 0 here means "not requested", not "clear": pass null.
                    TradeResult m = ModifyPositionUnguarded(login, ticket,
                        stopLoss > 0 ? (double?)stopLoss : null,
                        takeProfit > 0 ? (double?)takeProfit : null);

                    if (!m.Ok)
                    {
                        Log.Warn("开仓成功但设置 SL/TP 失败:login={0} ticket={1} {2}",
                            login, ticket, m.Retcode);

                        r.Message = "已成交,但 SL/TP 设置失败:" + m.Retcode;

                        // 要了止损却带不上:不让仓位裸奔,立刻全平,整张单按拒绝回给后端。
                        // 平仓本身失败时仓位还在,只能照旧回成功并留下上面那句提示。
                        // A requested stop-loss that will not stick: close the position at
                        // once and report the whole order as rejected. If that close fails
                        // the position still exists, so fall back to the filled-with-note reply.
                        if (stopLoss > 0)
                        {
                            TradeResult c = ClosePositionUnguarded(login, ticket, 0, tag);
                            if (c.Ok)
                            {
                                Log.Warn("止损无效,已自动平掉刚开的仓位:login={0} ticket={1}", login, ticket);
                                r.Ok = false;
                                r.Retcode = "SL_REJECTED";
                                r.Message = "止损不被券商接受(" + m.Retcode + "),已自动平仓,本单作废 / "
                                    + "stop loss rejected by the broker; the position was closed and the order voided";
                            }
                            else
                            {
                                Log.Error("止损无效且自动平仓失败,仓位无止损:login={0} ticket={1} {2}",
                                    login, ticket, c.Retcode);
                                r.Message = "已成交,但 SL/TP 设置失败:" + m.Retcode + ";自动平仓也失败:" + c.Retcode;
                            }
                        }
                    }
                }
            }

            return r;
        }

        //+------------------------------------------------------------------+
        //| 平仓(支持部分平仓:lots 传 0 表示全平)                          |
        //|                                                                  |
        //| 平仓要先读出原仓位:方向要反,而且必须带 TA_FLAG_CLOSE 标记,      |
        //| 否则服务器会当成反向开新仓(变成对锁),不是平仓。                 |
        //+------------------------------------------------------------------+
        /// <summary>
        /// 按品种的手数限制校验手数(最小、最大、步长)。返回 null 表示通过。
        ///
        /// symbol 必须是**已补后缀的真实品种名**。这一点踩过坑:原先开仓的校验写在
        /// HttpServer.HandleOpen 里,拿的是请求里的基础名(XAUUSD),而券商真实品种是
        /// XAUUSD.s,SymbolGet 查不到就直接跳过校验——那段校验对本券商从来没生效过。
        /// 现在两条路径都在补完后缀之后才校验:开仓在 ResolveSymbol 之后,平仓用仓位
        /// 快照里的品种名(本来就是真实名)。
        ///
        /// Validates a volume against the symbol's min/max/step. `symbol` must be the
        /// resolved broker name: the old check lived in HandleOpen and used the base
        /// name (XAUUSD) while the real symbol is XAUUSD.s, so SymbolGet missed and the
        /// check silently did nothing. Both paths now validate after resolution.
        /// </summary>
        private string ValidateVolumeForSymbol(string symbol, string group, double lots, string what)
        {
            double volMin, volMax, volStep;
            MTRetCode sres;

            if (!GetSymbolLimits(symbol, group, out volMin, out volMax, out volStep, out sres))
            {
                Log.Warn("读不到 {0} 的手数限制({1}),跳过{2}手数校验", symbol, sres, what);
                return null;
            }

            if (volMin > 0 && lots < volMin - VolumeEpsilon)
                return string.Format("{0}手数 {1} 低于 {2} 的最小手数 {3}",
                    what, lots, symbol, volMin);

            if (volMax > 0 && lots > volMax + VolumeEpsilon)
                return string.Format("{0}手数 {1} 超过 {2} 的最大手数 {3}",
                    what, lots, symbol, volMax);

            if (!IsMultipleOf(lots, volStep))
                return string.Format("{0}手数 {1} 不是 {2} 手数步长 {3} 的整数倍",
                    what, lots, symbol, volStep);

            return null;
        }

        /// <summary>
        /// 平仓手数是否合法。返回 null 表示通过,否则返回给用户看的原因。
        ///
        /// 全平(lots<=0)不校验:仓位自身的手数必然是合法的。部分平仓才需要,
        /// 而且要卡三件事——不超过仓位手数、不低于品种最小手数、是手数步长的
        /// 整数倍,外加平完之后的**剩余**手数也得能独立成立。
        ///
        /// 为什么非卡不可:非法手数不会被服务器当场拒绝,而是被接受成一张永远
        /// 不会成交的订单(答复 MT_RET_REQUEST_PLACED),然后挂在仓位上,让这张
        /// 仓位再也平不掉。2026-09-17 就是这么爆的——0.015 手,黄金步长 0.01。
        /// 拿不到品种限制时不拦,维持旧行为交给服务器裁决。
        ///
        /// Validates a partial-close volume. A full close is exempt: the position's
        /// own volume is valid by definition. An out-of-step volume is not rejected
        /// outright by the server — it is accepted as an order that can never fill
        /// (answered PLACED) and then blocks every further close on that position.
        /// </summary>
        private string ValidateCloseVolume(PositionSnapshot pos, double lots)
        {
            if (lots <= 0)
                return null;

            if (lots > pos.Volume + VolumeEpsilon)
                return string.Format("平仓手数 {0} 超过仓位手数 {1}", lots, pos.Volume);

            // 按仓位所属账号的组取限制:平仓和开仓必须用同一套档位,否则一边放行
            // 一边拦下,或者更糟——按别的组的步长放行一笔会锁死仓位的部分平仓。
            // Use the position owner's group so open and close share one rule set.
            string group = GroupForLogin(pos.Login);

            string err = ValidateVolumeForSymbol(pos.Symbol, group, lots, "平仓");
            if (err != null)
                return err;

            double volMin, volMax, volStep;
            MTRetCode sres;

            if (!GetSymbolLimits(pos.Symbol, group, out volMin, out volMax, out volStep, out sres))
                return null;

            // 剩余手数同样要能独立成立,否则服务器一样不会执行这笔部分平仓。
            double rest = pos.Volume - lots;

            if (rest > VolumeEpsilon && volMin > 0 && rest < volMin - VolumeEpsilon)
                return string.Format("平掉 {0} 手后仅剩 {1} 手,低于 {2} 的最小手数 {3},请改为全平",
                    lots, rest, pos.Symbol, volMin);

            return null;
        }

        /// <summary>手数比较用的容差。MT5 手数以 1/10000 手为整数单位,1e-9 远小于它。</summary>
        private const double VolumeEpsilon = 1e-9;

        /// <summary>确认平仓时两次重读仓位之间的间隔,见 ConfirmClose。</summary>
        private const int ConfirmRecheckDelayMs = 250;

        /// <summary>
        /// value 是否为 step 的整数倍。step<=0(拿不到步长)时一律通过。
        /// 浮点直接取模不可靠:0.03/0.01 在二进制里是 2.9999999999999996。
        /// Whether value is a whole multiple of step; a plain modulo is unreliable
        /// because 0.03/0.01 evaluates to 2.9999999999999996 in binary floating point.
        /// </summary>
        private static bool IsMultipleOf(double value, double step)
        {
            if (step <= 0)
                return true;

            double n = Math.Round(value / step);
            return Math.Abs(value - n * step) <= step * 1e-6 + VolumeEpsilon;
        }

        /// <summary>
        /// 确认一笔答复为 PLACED 的**开仓**是否真的成交了,没成交就把结果改成失败。
        ///
        /// 为什么需要它:SendDealerRequest 里那段注释论证过「这条路径只发市价单,
        /// PLACED 没有『已挂单但未成交』的歧义」——平仓腿用的是同一套论证,而生产
        /// 事故已经把它证伪了(订单挂上去、从未执行,并挡住后续平仓)。开仓腿踩到
        /// 同一个机制时的表现更糟:网关回 Ok=true,后端落 FILLED,用户看到一张服务器
        /// 上并不存在的仓位,之后的平仓一律 NOTFOUND。
        ///
        /// 两级确认,与 ConfirmClose 同构:
        ///   1. 成交订阅——开仓成交事件正常 150~200ms 内到,到了就是确认成交;
        ///   2. 向服务器重读仓位——订阅没建立或事件晚到时的权威依据。读到仓位=成交;
        ///      两次都读到 NOTFOUND=这张订单没执行。
        ///
        /// 重读失败(网络/权限)时不改判,维持"当成交"——与 ConfirmClose 取同一个
        /// 保守方向:把一笔真成交报成失败会诱导用户重复开仓,那是更贵的错误。
        ///
        /// 判定没成交时把 Position 清 0:否则那个"拿不到成交号就拿订单号顶替"的兜底
        /// 会给后端一个看似合法、服务器上却不存在的仓位号,平仓明细会挂在空号上。
        ///
        /// Confirms a PLACED open actually executed, mirroring ConfirmClose: fill
        /// subscription first, then an authoritative re-read. A failed re-read leaves
        /// the verdict alone (reporting a real fill as a failure invites a duplicate
        /// open). On a confirmed non-fill the position id is cleared, because the
        /// "fall back to the order ticket" path would otherwise hand the backend a
        /// plausible-looking id for a position that does not exist.
        /// </summary>
        private void ConfirmOpen(ulong login, string symbol, FillInfo fill, ref TradeResult r)
        {
            if (fill != null)
            {
                Log.Info("开仓成交事件已到,确认成交:login={0} {1} deal={2} position={3}",
                    login, symbol, fill.Deal, fill.Position);
                return;
            }

            // 上面那段已经把仓位号解析好了(成交事件 → 反查成交 → 退回订单号)。
            // 三条路都没给出编号时无从确认,只能维持原判并留一条日志。
            // The block above already resolved the ticket; with none of its three
            // sources yielding one there is nothing to re-read.
            ulong ticket = r.Position;

            if (ticket == 0)
            {
                Log.Warn("开仓答复 PLACED 但既无成交号也无订单号,无法确认是否成交:login={0} {1}",
                    login, symbol);
                return;
            }

            for (int attempt = 0; attempt < 2; attempt++)
            {
                if (attempt > 0)
                    System.Threading.Thread.Sleep(ConfirmRecheckDelayMs);

                PositionSnapshot snap;
                bool ignored;
                MTRetCode res;

                // forceServer:本地 pump 快照可能还没收到这笔新仓位,这里要的是权威答案。
                // forceServer: the local pump may not have this brand-new position yet.
                if (ReadPosition(ticket, true, out snap, out ignored, out res))
                {
                    if (snap.Login == login)
                    {
                        Log.Info("仓位 #{0} 已在服务器上,确认开仓成交:login={1} {2} 手数={3}",
                            ticket, login, snap.Symbol, snap.Volume);
                        return;
                    }

                    // 编号存在但不属于这个账号:说明拿订单号顶替仓位号那一步撞号了,
                    // 这个编号不能交给后端。当成"没确认"处理。
                    // The id exists but belongs to someone else: the order-ticket
                    // fallback collided, so this id must not reach the backend.
                    Log.Warn("仓位 #{0} 属于账号 {1} 而非 {2},开仓仓位号不可信",
                        ticket, snap.Login, login);
                    break;
                }

                if (res != MTRetCode.MT_RET_ERR_NOTFOUND)
                {
                    Log.Warn("开仓后重读仓位 #{0} 失败({1}),无法确认是否成交,按成交处理", ticket, res);
                    return;
                }
            }

            Log.Warn("开仓请求被接受但未成交:login={0} {1} order={2} 服务器上查不到仓位 #{3},"
                     + "该订单可能挂在券商队列里",
                     login, symbol, r.Order, ticket);

            r.Ok = false;
            r.Retcode = PlacedUnconfirmed;
            r.Position = 0;
            r.Message = "开仓请求已被服务器接受,但未在确认时限内成交,服务器上查不到对应仓位。"
                      + "这张订单可能仍挂在券商的交易队列里。请不要重复提交,"
                      + "稍后核对持仓,必要时联系券商。";
        }

        /// <summary>
        /// 确认一笔答复为 PLACED 的平仓是否真的成交了,没成交就把结果改成失败。
        ///
        /// 两级确认,都不成立才判定没成交:
        ///   1. 成交订阅——平仓成交与开仓成交同源,按成交号/订单号就地认领,正常
        ///      路径 150~200ms 内到,不必往服务器跑。
        ///   2. 向服务器重读仓位——订阅没建立或事件晚到时的权威依据。仓位没了
        ///      =全平成交;手数变小=部分成交;手数一点没动=这张订单没执行。
        ///
        /// 重读失败(网络/权限)时不改判:宁可维持旧的"当成交"行为,也不要把一笔
        /// 真成交报成失败——那会诱导用户重复平仓。
        ///
        /// Confirms a PLACED close actually executed, downgrading the result if not.
        /// Deal subscription first, then an authoritative re-read of the position. A
        /// failed re-read leaves the result alone: reporting a real fill as a failure
        /// would invite a duplicate close, which is the worse error.
        /// </summary>
        private void ConfirmClose(ulong ticket, double volumeBefore, ref TradeResult r)
        {
            FillInfo fill = WaitRecentFill(r.Deal, r.Order);

            // 光"有成交事件"还不够,得是**这个仓位**的成交。
            // WaitRecentFill 也按订单号索引,而按订单号索引的那份记录在容量淘汰之前
            // 一直留着、读取也不会消耗它;dealer 回执给出 Deal==0、Order!=0 时,
            // 命中的可能是同一订单号下更早的一笔成交。所以仓位号对不上就不认,
            // 退回下面那两次向服务器重读——慢一点,但结论是权威的。
            // Having *a* fill isn't enough; it must be this position's. Fills are also
            // indexed by order ticket and reads don't consume them, so a confirmation
            // with Deal==0 could match an earlier fill under the same order. If the
            // position id disagrees, fall through to the authoritative re-read.
            if (fill != null && (fill.Position == 0 || fill.Position == ticket))
            {
                Log.Info("平仓成交事件已到,确认成交:ticket={0} deal={1}", ticket, fill.Deal);
                return;
            }

            if (fill != null)
            {
                Log.Warn("收到的成交事件属于仓位 #{0} 而非 #{1},不据此确认,改为向服务器重读",
                    fill.Position, ticket);
            }

            // 向服务器重读仓位。读到「手数没变」不能立刻定罪:成交订阅整个断开时
            // WaitRecentFill 是立即返回的,这一读会紧贴着 dealer 回执发出,完全可能
            // 读到还没更新的仓位。所以复核一次,两次都说没变才判定没成交。
            // Re-read from the server. "Unchanged" on the first read is not proof: with
            // the subscription down WaitRecentFill returns instantly, so this read can
            // race the server's own update. Only a second, later read settles it.
            for (int attempt = 0; attempt < 2; attempt++)
            {
                if (attempt > 0)
                    System.Threading.Thread.Sleep(ConfirmRecheckDelayMs);

                PositionSnapshot after;
                bool ignored;
                MTRetCode res;

                if (!ReadPosition(ticket, true, out after, out ignored, out res))
                {
                    if (res == MTRetCode.MT_RET_ERR_NOTFOUND)
                    {
                        Log.Info("仓位 #{0} 已不存在,确认全平成交", ticket);
                        return;
                    }

                    Log.Warn("平仓后重读仓位 #{0} 失败({1}),无法确认是否成交,按成交处理", ticket, res);
                    return;
                }

                if (after.Volume < volumeBefore - VolumeEpsilon)
                {
                    Log.Info("仓位 #{0} 手数 {1} -> {2},确认成交", ticket, volumeBefore, after.Volume);
                    return;
                }
            }

            // 两次重读手数都纹丝不动:订单建立了,但这笔平仓没有成交。
            Log.Warn("平仓请求被接受但未成交:ticket={0} order={1} 仓位手数仍是 {2},"
                     + "该订单可能挂在券商队列里并挡住后续平仓",
                     ticket, r.Order, volumeBefore);

            r.Ok = false;
            r.Retcode = PlacedUnconfirmed;
            r.Message = "平仓请求已被服务器接受,但未在确认时限内成交,仓位手数没有变化。"
                      + "这张订单可能仍挂在券商的交易队列里,并会挡住对同一仓位的后续平仓。"
                      + "请不要重复提交,稍后核对持仓,必要时联系券商。";
        }

        /// <summary>
        /// 「服务器收下了但没成交」的返回码。不是 MT5 的原生码,是网关自己的判定,
        /// 后端据此把订单落成 FAILED 而不是 REJECTED——它既不是成交也不是拒绝。
        /// Gateway-issued retcode (not an MT5 one) for "accepted but never executed",
        /// which the backend records as FAILED rather than REJECTED: it is neither.
        /// </summary>
        public const string PlacedUnconfirmed = "MT_RET_REQUEST_PLACED_UNCONFIRMED";

        /// <summary>
        /// 交易连接不在(SDK 报断线、半开探测判死、或正在重连)时的统一回复。
        ///
        /// 所有交易入口第一步就查 _connected,不在就立刻回这个,**不去排队等 _gate**:
        /// 重连时 ConnectOnce 在锁里最长攥 30 秒(ConnectTimeoutMs),以前这段时间进来的
        /// 下单先在账号解析、取价那几步排到锁,再白等,最后还是失败。这时什么都还没发往
        /// 券商,所以用 MT5 的 MT_RET_ERR_CONNECTION(SendDealerRequest 原本就回这个码):
        /// 后端不把它当"结果未知",按普通拒绝落 REJECTED——确定没执行、可以重下。
        /// The single answer while the trading link is down or reconnecting. Every trade
        /// entry checks _connected first and returns this at once instead of queueing on
        /// _gate, which ConnectOnce may hold for up to 30s. Nothing has reached the broker,
        /// so it is the plain MT_RET_ERR_CONNECTION (what SendDealerRequest already
        /// returned), which the backend records as REJECTED: certainly not executed.
        /// </summary>
        internal static TradeResult LinkDownResult()
        {
            return TradeResult.Fail(MTRetCode.MT_RET_ERR_CONNECTION.ToString(),
                "交易连接重连中,本次指令未发往券商,请稍后重试 / trading link is reconnecting, "
                + "nothing was sent to the broker");
        }

        private TradeResult ClosePositionUnguarded(ulong login, ulong ticket, double lots, string tag)
        {
            if (!_connected)
                return LinkDownResult();

            Stopwatch sw = Stopwatch.StartNew();

            PositionSnapshot pos;
            bool fromPump;
            MTRetCode pres;

            // 仓位先从本地 pump 库读(内存),不再每次都向服务器要一次——这是平仓路径
            // 上除 dealer 回执之外唯一的一次网络往返。
            // Read the position from the local pump first; this was the only network
            // round trip on the close path besides the dealer answer itself.
            bool posGateBusy;
            if (!ReadPosition(ticket, false, out pos, out fromPump, out pres, out posGateBusy))
            {
                if (posGateBusy)
                    return GateBusyResult(_gateTrace.HeldMs);
                return TradeResult.Fail(pres.ToString(), "找不到仓位 #" + ticket);
            }

            if (pos.Login != login)
                return TradeResult.Fail("MT_RET_ERR_PERMISSIONS",
                    "仓位 #" + ticket + " 不属于账号 " + login);

            // 手数先过一遍本地校验。非法手数发出去不会被当场拒绝,而是变成一张
            // 挂在仓位上、永远不会成交的订单,把这张仓位彻底锁死(见 ValidateCloseVolume)。
            string volErr = ValidateCloseVolume(pos, lots);

            if (volErr != null)
            {
                Log.Warn("平仓手数不合法,已拦下:login={0} ticket={1} lots={2} -> {3}",
                    login, ticket, lots, volErr);

                TradeResult bad = TradeResult.Fail(
                    MTRetCode.MT_RET_REQUEST_INVALID_VOLUME.ToString(), volErr);
                bad.ElapsedMs = sw.ElapsedMilliseconds;
                return bad;
            }

            // 休市不发平仓:dealer 请求会被挂成「request adding」,还带着收盘前的旧价。见 ManageClosedReason。
            // No close into a closed session; see ManageClosedReason.
            string closedMsg = ManageClosedReason(pos.Symbol, GroupForLogin(login));

            if (closedMsg != null)
            {
                Log.Warn("平仓时品种休市,已拦下:login={0} ticket={1} {2} -> {3}",
                    login, ticket, pos.Symbol, closedMsg);

                TradeResult shut = TradeResult.Fail(
                    MTRetCode.MT_RET_REQUEST_MARKET_CLOSED.ToString(), closedMsg);
                shut.ElapsedMs = sw.ElapsedMilliseconds;
                return shut;
            }

            // 确认成交时要拿"发请求之前"的仓位手数做对照。下面手数过期重发那条
            // 分支会换用服务器读回来的手数,所以这里是个变量而不是常量。
            double volumeBefore = pos.Volume;

            TradeResult r = SendClose(login, ticket, pos, lots, tag);

            // 本地快照的手数可能过期:部分平仓之后,服务器若不推 UPDATE,本地还是旧手数,
            // 全平就会带着偏大的手数被拒。手数类拒绝 + 快照来自本地 → 向服务器重读一次,
            // 手数确实不同才重发。被拒的请求没有成交,重发不会平两次;仍是同一笔 HTTP
            // 请求,幂等键也不变。
            // The pump volume can be stale: after a partial close, if the server does
            // not push UPDATE, a full close goes out with the old, larger volume and is
            // rejected. On a volume rejection of a pump-sourced snapshot, re-read from
            // the server and re-send once if the volume actually differs. A rejected
            // request executed nothing, so re-sending cannot close twice.
            if (!r.Ok && fromPump && IsVolumeRejection(r.Retcode))
            {
                PositionSnapshot fresh;
                bool ignored;
                MTRetCode fres;

                if (ReadPosition(ticket, true, out fresh, out ignored, out fres)
                    && fresh.Login == login
                    && Math.Abs(fresh.Volume - pos.Volume) > 1e-9)
                {
                    // 按服务器手数重新校验一遍:请求的是部分平仓、而服务器手数已经不够时,
                    // SendClose 会把 lots >= 仓位手数当成全平——一笔部分平仓悄悄变成全平。
                    // 这种情况直接拒绝,让用户按真实手数重下。
                    // Re-validate against the server volume: if a partial close asks for
                    // more than is actually left, SendClose would treat it as a full
                    // close, silently turning a partial close into a full one. Reject.
                    string freshErr = ValidateCloseVolume(fresh, lots);
                    if (freshErr != null)
                    {
                        Log.Warn("本地仓位快照手数过期(本地 {0} / 服务器 {1}),按服务器手数校验不通过,不重发:login={2} ticket={3} lots={4} -> {5}",
                            pos.Volume, fresh.Volume, login, ticket, lots, freshErr);

                        TradeResult bad = TradeResult.Fail(
                            MTRetCode.MT_RET_REQUEST_INVALID_VOLUME.ToString(), freshErr);
                        bad.ElapsedMs = sw.ElapsedMilliseconds;
                        return bad;
                    }

                    Log.Warn("本地仓位快照手数过期(本地 {0} / 服务器 {1}),按服务器数据重发平仓:login={2} ticket={3}",
                        pos.Volume, fresh.Volume, login, ticket);

                    volumeBefore = fresh.Volume;
                    r = SendClose(login, ticket, fresh, lots, tag);
                }
            }

            // dealer 答 PLACED 只说明订单已建立,不等于成交。必须确认,否则一笔
            // 从未执行的平仓会被当成成功回给用户,而它还会挡住后续所有平仓。
            // A PLACED answer is not a fill; confirm it, or an unexecuted close is
            // reported as success while it blocks every further close.
            if (r.Ok && r.Placed)
                ConfirmClose(ticket, volumeBefore, ref r);

            r.ElapsedMs = sw.ElapsedMilliseconds;
            return r;
        }

        private TradeResult SendClose(ulong login, ulong ticket, PositionSnapshot pos, double lots, string tag)
        {
            // 重报价类拒绝换新价重发(SendCloseOnce 每次自己取价)。见 RetryRequotes。
            // Requote-type rejections re-send at a fresh price; see RetryRequotes.
            return RetryRequotes("平仓", attempt => SendCloseOnce(login, ticket, pos, lots, tag));
        }

        private TradeResult SendCloseOnce(ulong login, ulong ticket, PositionSnapshot pos, double lots, string tag)
        {
            string symbol = pos.Symbol;
            bool posIsBuy = pos.IsBuy;
            double closeVolume = (lots > 0 && lots < pos.Volume) ? lots : pos.Volume;

            // 同开仓:dealer 请求必须带明确价格。
            // 平仓方向与持仓相反,所以买仓用 bid 平,卖仓用 ask 平。
            double bid, ask;
            MTRetCode qres;

            if (!GetQuote(symbol, out bid, out ask, out qres))
                return TradeResult.Fail(qres.ToString(), "取价失败,无法平仓");

            double price = posIsBuy ? bid : ask;

            if (price <= 0)
                return TradeResult.Fail("MT_RET_REQUEST_PRICE_OFF", "该品种当前无有效报价");

            return SendDealerRequest(req =>
            {
                req.Login(login);
                req.Action(CIMTRequest.EnTradeActions.TA_DEALER_POS_EXECUTE);
                // 平仓 = 反方向成交
                req.Type(posIsBuy ? CIMTOrder.EnOrderType.OP_SELL : CIMTOrder.EnOrderType.OP_BUY);
                req.Volume(SMTMath.VolumeToInt(closeVolume));
                req.Symbol(symbol);
                req.PriceOrder(price);
                req.Position(ticket);
                req.Flags(CIMTRequest.EnTradeActionFlags.TA_FLAG_CLOSE);
                req.Comment(BuildComment(tag));
            });
        }

        /// <summary>
        /// 手数类拒绝:INVALID_VOLUME(10014)与 INVALID_CLOSE_VOLUME(10038)。只有这两个
        /// 值得按服务器手数重发;其它拒绝原因换了手数也一样过不去。
        /// Volume rejections worth a re-send with the server's volume; other reasons
        /// would fail again regardless.
        /// </summary>
        private static bool IsVolumeRejection(string retcode)
        {
            return retcode == MTRetCode.MT_RET_REQUEST_INVALID_VOLUME.ToString()
                || retcode == MTRetCode.MT_RET_REQUEST_INVALID_CLOSE_VOLUME.ToString();
        }

        // 成交事件通常与 dealer 回执几乎同时到,这个上限只防订阅静默失效时白等。
        // 等不到就退回服务器反查,行为与改造前一致,只是多花了这点时间。
        // The fill event normally lands alongside the dealer answer; this cap only
        // bounds the wait when the subscription has silently died. On expiry the
        // caller falls back to the server lookup, as before.
        private const int FillEventWaitMs = 300;

        private FillInfo WaitRecentFill(ulong deal, ulong order)
        {
            DealSink sink = _dealSink;
            if (sink == null || !_dealSubscribed)
                return null;

            return sink.WaitFill(deal, order, FillEventWaitMs);
        }

        /// <summary>
        /// SL/TP 的比对容差:品种最小报价单位的 50 倍。券商可能因最小止损距离微调
        /// 价位,那不算丢失。digits 拿不到(0)时退回一个宽松的相对值。
        /// Tolerance for SL/TP comparison: 50 points of the symbol; brokers may nudge
        /// a level to satisfy the minimum stop distance, which is not a loss. Falls
        /// back to a loose relative value when digits are unknown.
        /// </summary>
        private static double LevelTolerance(uint digits, double reference)
        {
            if (digits > 0 && digits < 15)
                return Math.Pow(10, -(int)digits) * 50;

            return Math.Max(Math.Abs(reference), 1.0) * 0.001;
        }

        /// <summary>只比较 stopLoss/takeProfit 中非 0 的那一侧。</summary>
        private static bool LevelsMatch(double actualSl, double actualTp,
            double stopLoss, double takeProfit, double tolerance)
        {
            if (stopLoss > 0 && Math.Abs(actualSl - stopLoss) > tolerance)
                return false;

            if (takeProfit > 0 && Math.Abs(actualTp - takeProfit) > tolerance)
                return false;

            return true;
        }

        /// <summary>
        /// 判断返回码是否为「止损止盈价位无效」。
        ///
        /// 只认这一个返回码才降级重发:别的失败原因(余额不足、无交易权限、
        /// 市场关闭)去掉 SL/TP 也一样会失败,重发只是白发一个请求。
        ///
        /// MT_RET_REQUEST_INVALID_STOPS = 10016,SDK 里只有这一个表示止损无效
        /// (MT5APIConstants.h:150),没有其它同义返回码。
        /// </summary>
        private static bool IsInvalidStops(string retcode)
        {
            return retcode == MTRetCode.MT_RET_REQUEST_INVALID_STOPS.ToString();
        }

        /// <summary>
        /// 查仓位上的 SL/TP 是否已符合预期。用于开仓后确认服务器真的落上了。
        ///
        /// 只比较 stopLoss/takeProfit 中非 0 的那一侧。容差取品种最小报价单位的
        /// 若干倍:券商可能因最小止损距离微调价位,那不算丢失。
        ///
        /// 读不到仓位时返回 **false**(视为未生效),让调用方多发一次改单。
        ///
        /// 这里原来返回 true,理由是"真丢了 SL/TP 会在后续持仓推送里暴露"——但
        /// PositionSink 明确不消费 UPDATE(见它的注释),那条兜底并不存在。于是网络
        /// 抖动或权限问题下,一个真的没落上的止损会被当成已生效,仓位裸奔且日志里
        /// 一个字都没有。两种错法的代价不对等:多发一次改单只是一个请求,漏掉止损
        /// 是仓位无保护,所以宁可多发。
        /// Returns false on a failed read so the caller re-sends the modify. It used
        /// to return true on the theory that a lost stop would surface in a later
        /// position push — but PositionSink deliberately ignores UPDATE events, so
        /// that fallback does not exist. An extra modify request is cheap; an
        /// unprotected position is not.
        /// </summary>
        private bool PositionHasLevels(ulong ticket, double stopLoss, double takeProfit)
        {
            try
            {
                double sl = 0, tp = 0;
                string symbol = null;
                bool have = false;

                // 先看本地 pump(内存读)。这是下单**之后**的核对,不能回"未发出";等锁超过
                // fail-fast 就跳过本地,直接走下面的服务器重读(辅助通道,不占 _gate)。
                // Local pump first (memory read). This runs after the order was sent, so
                // it must not answer "not sent": on a lock timeout skip the local read and
                // use the server re-read below (helper channel, off _gate).
                GateScope g;
                if (TryEnterGateFast(out g))
                using (g)
                {
                    using (CIMTPosition p = _manager.PositionCreate())
                    {
                        if (p != null && _manager.PositionGetByTicket(ticket, p) == MTRetCode.MT_RET_OK)
                        {
                            sl = p.PriceSL();
                            tp = p.PriceTP();
                            symbol = p.Symbol();
                            have = true;
                        }
                    }
                }

                uint digits = 0;
                if (have)
                    digits = SymbolDigits(symbol);

                // 本地已经对得上就不必问服务器;本地没有、或本地说没落上(本地可能还没收到
                // 改动),再走辅助通道问服务器一次(2026-11-11 起不在下单专线上做)。
                // A local match settles it. Missing locally, or locally unmatched (the pump
                // may lag), ask the server once on the helper channel (off the trading link
                // since 2026-11-11).
                if (have && LevelsMatch(sl, tp, stopLoss, takeProfit,
                        LevelTolerance(digits, stopLoss > 0 ? stopLoss : takeProfit)))
                    return true;

                have = false;
                MTRetCode rres = OnHelper("核对止损止盈", m =>
                {
                    using (CIMTPositionArray arr = m.PositionCreateArray())
                    {
                        MTRetCode r = m.PositionRequestByTickets(new ulong[] { ticket }, arr);
                        if (r != MTRetCode.MT_RET_OK || arr.Total() == 0)
                            return r == MTRetCode.MT_RET_OK ? MTRetCode.MT_RET_ERR_NOTFOUND : r;

                        CIMTPosition p = arr.Next(0);
                        if (p == null)
                            return MTRetCode.MT_RET_ERR_NOTFOUND;

                        sl = p.PriceSL();
                        tp = p.PriceTP();
                        symbol = p.Symbol();
                        have = true;
                        return r;
                    }
                });

                if (!have)
                {
                    Log.Warn("核对仓位 #{0} 的 SL/TP 时读不到仓位({1}),按未生效处理并补发改单",
                        ticket, rres);
                    return false;
                }

                if (digits == 0)
                    digits = SymbolDigits(symbol);

                return LevelsMatch(sl, tp, stopLoss, takeProfit,
                    LevelTolerance(digits, stopLoss > 0 ? stopLoss : takeProfit));
            }
            catch (Exception ex)
            {
                // 与上面同理:核对不出来就按"没落上"处理,多发一次改单。
                // Same reasoning: unknown means re-send, not assume it landed.
                Log.Warn("核对仓位 SL/TP 失败,按未生效处理并补发改单:{0}", ex.Message);
                return false;
            }
        }

        /// <summary>品种精度(本地品种表,内存读);读不到为 0。/ Symbol digits from the local table, 0 if unknown.</summary>
        private uint SymbolDigits(string symbol)
        {
            if (string.IsNullOrEmpty(symbol))
                return 0;

            // 只在下单后的 SL/TP 核对里用;等锁超时就回 0(精度未知,调用方按默认容差)。
            // Used only by the post-order SL/TP check; a lock timeout returns 0 (unknown
            // digits, the caller falls back to its default tolerance).
            GateScope g;
            if (!TryEnterGateFast(out g))
                return 0;

            using (g)
            {
                using (CIMTConSymbol sym = _manager.SymbolCreate())
                {
                    if (_manager.SymbolGet(symbol, sym) == MTRetCode.MT_RET_OK)
                        return sym.Digits();
                }
            }

            return 0;
        }

        //+------------------------------------------------------------------+
        //| 改持仓的 SL/TP。0 = 清除该项;null = 保留仓位上的现值,不碰。      |
        //|                                                                  |
        //| 两者必须分开。以前这里无条件对两侧都置 CHANGED 标志,而 MT5 对    |
        //| 「CHANGED + 价格 0」的语义是清除:一条只带 stopLoss 的改单(自动   |
        //| 仓管的保本 / 追踪止损就是这种形状)会把用户的止盈一并抹掉。       |
        //| 「保留」的做法与 OpenPositionCore 一致:不置该侧的 CHANGED 标志,  |
        //| 服务器就不碰那一侧。                                             |
        //| 桥接侧 mt5_worker._modify_position 同一语义;它的注释曾声称网关    |
        //| 「早就只对非 0 的一侧置标志」——那只对开仓成立,改单是这次才改的。 |
        //|                                                                  |
        //| 0 clears a side; null keeps the position's current value. These  |
        //| used to be the same thing here: both CHANGED flags were always    |
        //| set, so a stop-only modify (exactly what auto-management sends)   |
        //| wiped the take-profit. "Keep" mirrors OpenPositionCore: no        |
        //| CHANGED flag for that side, so the server leaves it alone.        |
        //+------------------------------------------------------------------+
        private TradeResult ModifyPositionUnguarded(ulong login, ulong ticket,
            double? stopLoss, double? takeProfit)
        {
            if (!_connected)
                return LinkDownResult();

            Stopwatch sw = Stopwatch.StartNew();

            if (!stopLoss.HasValue && !takeProfit.HasValue)
                return TradeResult.Fail("MT_RET_ERR_PARAMS", "改单请求两侧都未指定 / neither stopLoss nor takeProfit given");

            // 改单只要品种名和归属校验,本地 pump 快照足够——品种不会变,登录号不会变,
            // 手数过期与否在这里无关紧要。
            // Modify only needs the symbol and the ownership check; the pump snapshot
            // is enough since neither symbol nor login ever changes, and a stale volume
            // is irrelevant here.
            PositionSnapshot pos;
            bool fromPump;
            MTRetCode pres;

            bool posGateBusy;
            if (!ReadPosition(ticket, false, out pos, out fromPump, out pres, out posGateBusy))
            {
                if (posGateBusy)
                    return GateBusyResult(_gateTrace.HeldMs);
                return TradeResult.Fail(pres.ToString(), "找不到仓位 #" + ticket);
            }

            if (pos.Login != login)
                return TradeResult.Fail("MT_RET_ERR_PERMISSIONS",
                    "仓位 #" + ticket + " 不属于账号 " + login);

            string symbol = pos.Symbol;

            // 休市不改止损止盈,见 ManageClosedReason / no modify into a closed session
            string closedMsg = ManageClosedReason(symbol, GroupForLogin(login));

            if (closedMsg != null)
            {
                Log.Warn("改单时品种休市,已拦下:login={0} ticket={1} {2} -> {3}",
                    login, ticket, symbol, closedMsg);

                TradeResult shut = TradeResult.Fail(
                    MTRetCode.MT_RET_REQUEST_MARKET_CLOSED.ToString(), closedMsg);
                shut.ElapsedMs = sw.ElapsedMilliseconds;
                return shut;
            }

            TradeResult r = SendDealerRequest(req =>
            {
                req.Login(login);
                req.Action(CIMTRequest.EnTradeActions.TA_DEALER_POS_MODIFY);
                req.Symbol(symbol);
                req.Position(ticket);

                CIMTRequest.EnTradeActionFlags flags = 0;

                if (stopLoss.HasValue)
                {
                    req.PriceSL(stopLoss.Value);
                    flags |= CIMTRequest.EnTradeActionFlags.TA_FLAG_CHANGED_SL;
                }

                if (takeProfit.HasValue)
                {
                    req.PriceTP(takeProfit.Value);
                    flags |= CIMTRequest.EnTradeActionFlags.TA_FLAG_CHANGED_TP;
                }

                req.Flags(flags);
            });

            r.ElapsedMs = sw.ElapsedMilliseconds;
            return r;
        }
    }
}
