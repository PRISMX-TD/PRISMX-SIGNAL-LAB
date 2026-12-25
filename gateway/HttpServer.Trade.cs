// HttpServer 的交易接口：开仓、平仓、改单、挂单 / trade endpoints: open, close, modify, pending
using System;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using MetaQuotes.MT5CommonAPI;

namespace Prismx.Mt5Gateway
{
    internal sealed partial class HttpServer
    {
        //+------------------------------------------------------------------+
        //| POST /trade/open  市价开仓                                       |
        //| { login, symbol, side:"BUY"|"SELL", volume, stopLoss, takeProfit,|
        //|   tag }                                                          |
        //+------------------------------------------------------------------+
        private void HandleOpen(HttpListenerContext ctx, JsonObject body)
        {
            ulong login = body.GetUlong("login");
            string symbol = body.GetString("symbol");
            string side = body.GetString("side").ToUpperInvariant();
            double volume = body.GetDouble("volume");

            if (login == 0 || symbol.Length == 0 || volume <= 0)
            {
                WriteError(ctx, 400, "bad_request", "login/symbol/volume 必填且 volume>0");
                return;
            }

            if (side != "BUY" && side != "SELL")
            {
                WriteError(ctx, 400, "bad_request", "side 只能是 BUY 或 SELL");
                return;
            }

            // 交易连接不在就立刻回,不去排 _gate(见 RejectWhileLinkDown)。
            // Answer at once while the link is down; see RejectWhileLinkDown.
            if (RejectBadClientOrderId(ctx, body))
                return;

            if (RejectWhileLinkDown(ctx, login, "open", body.GetString("clientOrderId")))
                return;

            // 已知 key 先回放,再查账号(见 ReplayIfCompleted)。/ Replay known keys before the account check.
            if (ReplayIfCompleted(ctx, login, "open", body.GetString("clientOrderId")))
                return;

            if (!EnsureTradableAccount(ctx, login))
                return;

            // 手数校验搬进 Mt5Link.OpenPositionCore 了。这里查不到带后缀的真实品种
            // (请求里是基础名 XAUUSD,券商是 XAUUSD.s),SymbolGet 必然落空,这段校验
            // 对本券商从来没生效过;补后缀发生在 ResolveSymbol,只能在那之后校验。
            // Volume validation moved into Mt5Link.OpenPositionCore: here the symbol is
            // still the unsuffixed base name, so SymbolGet always missed and this check
            // never ran. Suffix resolution happens inside, so validation must too.

            double stopLoss = body.GetDouble("stopLoss");
            double takeProfit = body.GetDouble("takeProfit");
            string tag = body.GetString("tag");

            ExecuteIdempotent(ctx, login, "open", body.GetString("clientOrderId"), delegate
            {
                TradeResult r = _link.OpenPosition(login, symbol, side == "BUY", volume,
                    stopLoss, takeProfit, tag, body.GetString("clientOrderId"));

                // 两个耗时并排打:总耗时减 dealer 等待就是网关自己花的时间(取价、
                // 反查、核对),一眼能看出"慢"在哪一侧。
                // Both timings side by side: total minus dealer wait is the gateway's
                // own share (quote, lookups), so the log shows which side is slow.
                Log.Info("开仓 login={0} {1} {2} {3} 手 -> {4} {5} 耗时 {6}ms(其中 dealer {7}ms)",
                    login, symbol, side, volume, r.Ok ? "成交" : "失败", r.Retcode,
                    r.ElapsedMs, r.DealerMs);

                // 回执顺带这个账号的最新持仓(本地 pump,内存读),只在它已经包含这笔新仓位时
                // 才带——后端拿到就直接推给页面,不必再读一次。/ Attach the account's positions
                // when the local pump already shows the new one; the backend pushes them as is.
                if (r.Ok && !r.Placed && r.Position != 0)
                    _replyPositions = _link.PositionsForReply(login, r.Position, 0);

                return r;
            });
        }

        //+------------------------------------------------------------------+
        //| POST /trade/close  平仓(volume 省略或 0 = 全平,写坏或为负回 400)|
        //+------------------------------------------------------------------+
        private void HandleClose(HttpListenerContext ctx, JsonObject body)
        {
            ulong login = body.GetUlong("login");
            ulong ticket = body.GetUlong("ticket");

            if (login == 0 || ticket == 0)
            {
                WriteError(ctx, 400, "bad_request", "login 与 ticket 必填");
                return;
            }

            double closeVolume;
            if (!body.TryGetCloseVolume("volume", out closeVolume))
            {
                Log.Warn("平仓手数写坏或为负,已拒绝 login={0} ticket={1}", login, ticket);
                WriteError(ctx, 400, "bad_request", "volume 必须是不小于 0 的数字(省略或 0 = 全平)");
                return;
            }

            if (RejectBadClientOrderId(ctx, body))
                return;

            if (RejectWhileLinkDown(ctx, login, "close", body.GetString("clientOrderId")))
                return;

            // 已知 key 先回放,再查账号(见 ReplayIfCompleted)。/ Replay known keys before the account check.
            if (ReplayIfCompleted(ctx, login, "close", body.GetString("clientOrderId")))
                return;

            if (!EnsureTradableAccount(ctx, login))
                return;

            string closeTag = body.GetString("tag");

            // 平仓同样要幂等:部分平仓重复执行等于平两次。
            // Closes are guarded too: a duplicated partial close closes twice.
            ExecuteIdempotent(ctx, login, "close", body.GetString("clientOrderId"), delegate
            {
                TradeResult r = _link.ClosePosition(login, ticket, closeVolume, closeTag,
                    body.GetString("clientOrderId"));

                Log.Info("平仓 login={0} ticket={1} -> {2} {3} 耗时 {4}ms(其中 dealer {5}ms)",
                    login, ticket, r.Ok ? "成交" : "失败", r.Retcode, r.ElapsedMs, r.DealerMs);

                // 全平成功:本地 pump 里这张仓位已经没了才带持仓(部分平仓不带,手数变化
                // 判断不了新旧)。/ Full close only, and only once the pump no longer has it.
                if (r.Ok && !r.Placed && closeVolume <= 0)
                    _replyPositions = _link.PositionsForReply(login, 0, ticket);

                return r;
            });
        }

        //+------------------------------------------------------------------+
        //| POST /trade/modify  改 SL/TP                                     |
        //|   传 0 = 清除该项;不传 / 传 null = 保留仓位上的现值。            |
        //|   两者必须分开:自动仓管移动止损时只带 stopLoss,若把缺省当 0,   |
        //|   一条「把止损挪到保本」的指令会顺手把用户的止盈抹掉。            |
        //|   0 clears; missing/null keeps the position's current value.     |
        //+------------------------------------------------------------------+
        private void HandleModify(HttpListenerContext ctx, JsonObject body)
        {
            ulong login = body.GetUlong("login");
            ulong ticket = body.GetUlong("ticket");

            if (login == 0 || ticket == 0)
            {
                WriteError(ctx, 400, "bad_request", "login 与 ticket 必填");
                return;
            }

            if (RejectWhileLinkDown(ctx, login, "modify", ""))
                return;

            if (!EnsureTradableAccount(ctx, login))
                return;

            // 不能用 GetDouble:它对缺省字段回 0,而 0 在 MT5 里是「清除」。以前这里就是
            // GetDouble,于是只带 stopLoss 的改单会把止盈清掉——后端 gateway_execute 给
            // 网关账号发的自动仓管改单正是这种形状。
            // Not GetDouble: it yields 0 for a missing field, and 0 means "clear" to MT5.
            // That is exactly how a stop-only modify used to wipe the take-profit.
            double? stopLoss = body.GetNullableDouble("stopLoss");
            double? takeProfit = body.GetNullableDouble("takeProfit");

            TradeResult r = _link.ModifyPosition(login, ticket, stopLoss, takeProfit);

            Log.Info("改单 login={0} ticket={1} SL={2} TP={3} -> {4} {5} 耗时 {6}ms(其中 dealer {7}ms)",
                login, ticket,
                stopLoss.HasValue ? stopLoss.Value.ToString(CultureInfo.InvariantCulture) : "keep",
                takeProfit.HasValue ? takeProfit.Value.ToString(CultureInfo.InvariantCulture) : "keep",
                r.Ok ? "成功" : "失败", r.Retcode, r.ElapsedMs, r.DealerMs);

            // 改单天然幂等(同样的 SL/TP 设两次结果一样),不走缓存。
            // Modify is naturally idempotent; no cache needed.
            WriteTradeResult(ctx, r, false);
        }

        //+------------------------------------------------------------------+
        //| POST /trade/pending  挂单(限价 / 止损)                           |
        //| { login, symbol, type:"BUY_LIMIT"|"SELL_LIMIT"|"BUY_STOP"|       |
        //|   "SELL_STOP", volume, price, stopLoss, takeProfit, tag,         |
        //|   clientOrderId }                                                |
        //|                                                                  |
        //| price 是触发价,必填——与 /trade/open 最大的区别就在这里:开仓由    |
        //| 网关取市价,挂单由用户指定。                                      |
        //| price is the trigger price and is required: unlike /trade/open,  |
        //| where the gateway reads the market, the user names it here.      |
        //+------------------------------------------------------------------+
        private void HandlePending(HttpListenerContext ctx, JsonObject body)
        {
            ulong login = body.GetUlong("login");
            string symbol = body.GetString("symbol");
            double volume = body.GetDouble("volume");
            double price = body.GetDouble("price");

            if (login == 0 || symbol.Length == 0 || volume <= 0 || price <= 0)
            {
                WriteError(ctx, 400, "bad_request", "login/symbol/volume/price 必填且 volume>0、price>0");
                return;
            }

            CIMTOrder.EnOrderType orderType;

            if (!Mt5Link.TryParsePendingType(body.GetString("type"), out orderType))
            {
                WriteError(ctx, 400, "bad_request",
                    "type 只能是 BUY_LIMIT / SELL_LIMIT / BUY_STOP / SELL_STOP");
                return;
            }

            if (RejectBadClientOrderId(ctx, body))
                return;

            if (RejectWhileLinkDown(ctx, login, "pending", body.GetString("clientOrderId")))
                return;

            // 已知 key 先回放,再查账号(见 ReplayIfCompleted)。/ Replay known keys before the account check.
            if (ReplayIfCompleted(ctx, login, "pending", body.GetString("clientOrderId")))
                return;

            if (!EnsureTradableAccount(ctx, login))
                return;

            double stopLoss = body.GetDouble("stopLoss");
            double takeProfit = body.GetDouble("takeProfit");
            string tag = body.GetString("tag");

            // 挂单同样要幂等:重复请求等于在券商那边挂出两张一模一样的单,而这种
            // 重复远比重复开仓难发现——它不会立刻变成仓位,要等触发那一刻才双倍。
            // Pending orders are guarded too: a duplicate leaves two identical orders
            // at the broker, which is harder to notice than a duplicate position —
            // nothing looks wrong until the moment they both trigger.
            ExecuteIdempotent(ctx, login, "pending", body.GetString("clientOrderId"), delegate
            {
                TradeResult r = _link.PlacePending(login, symbol, orderType, volume, price,
                    stopLoss, takeProfit, tag, body.GetString("clientOrderId"));

                Log.Info("挂单 login={0} {1} {2} {3} 手 @ {4} -> {5} {6} 耗时 {7}ms(其中 dealer {8}ms)",
                    login, symbol, orderType, volume, price, r.Ok ? "已挂" : "失败", r.Retcode,
                    r.ElapsedMs, r.DealerMs);

                return r;
            });
        }

        //+------------------------------------------------------------------+
        //| POST /trade/cancel  撤挂单                                       |
        //| { login, ticket, clientOrderId }                                 |
        //+------------------------------------------------------------------+
        private void HandleCancel(HttpListenerContext ctx, JsonObject body)
        {
            ulong login = body.GetUlong("login");
            ulong ticket = body.GetUlong("ticket");

            if (login == 0 || ticket == 0)
            {
                WriteError(ctx, 400, "bad_request", "login 与 ticket 必填");
                return;
            }

            if (RejectBadClientOrderId(ctx, body))
                return;

            if (RejectWhileLinkDown(ctx, login, "cancel", body.GetString("clientOrderId")))
                return;

            // 已知 key 先回放,再查账号(见 ReplayIfCompleted)。/ Replay known keys before the account check.
            if (ReplayIfCompleted(ctx, login, "cancel", body.GetString("clientOrderId")))
                return;

            if (!EnsureTradableAccount(ctx, login))
                return;

            // 撤单本身天然幂等(撤两次的结果一样是"这张单没了"),但仍走缓存:第二次
            // 会因为挂单已不存在而回"找不到挂单",把一次成功的撤单说成失败。
            // Cancelling twice ends in the same state, but the second call answers
            // "order not found" — which would report a successful cancel as a failure.
            // The cache replays the real outcome instead.
            ExecuteIdempotent(ctx, login, "cancel", body.GetString("clientOrderId"), delegate
            {
                TradeResult r = _link.CancelPending(login, ticket);

                Log.Info("撤挂单 login={0} ticket={1} -> {2} {3} 耗时 {4}ms(其中 dealer {5}ms)",
                    login, ticket, r.Ok ? "已撤" : "失败", r.Retcode, r.ElapsedMs, r.DealerMs);

                return r;
            });
        }

        //+------------------------------------------------------------------+
        //| POST /trade/modify-pending  改挂单(触发价 / SL / TP)            |
        //| { login, ticket, price, stopLoss, takeProfit }                    |
        //|                                                                  |
        //| 三项都是「不传 / null = 保留现值」,SL/TP 传 0 = 清除。与          |
        //| /trade/modify 同一套语义,理由见那边的注释。                      |
        //| All three are "missing/null = keep"; 0 clears SL/TP. Same         |
        //| semantics as /trade/modify — see the note there.                  |
        //+------------------------------------------------------------------+
        private void HandleModifyPending(HttpListenerContext ctx, JsonObject body)
        {
            ulong login = body.GetUlong("login");
            ulong ticket = body.GetUlong("ticket");

            if (login == 0 || ticket == 0)
            {
                WriteError(ctx, 400, "bad_request", "login 与 ticket 必填");
                return;
            }

            if (RejectBadClientOrderId(ctx, body))
                return;

            if (RejectWhileLinkDown(ctx, login, "modify-pending", body.GetString("clientOrderId")))
                return;

            // 已知 key 先回放,再查账号(见 ReplayIfCompleted)。/ Replay known keys before the account check.
            if (ReplayIfCompleted(ctx, login, "modify-pending", body.GetString("clientOrderId")))
                return;

            if (!EnsureTradableAccount(ctx, login))
                return;

            // 同 /trade/modify:绝不能用 GetDouble,它对缺省字段回 0,而 0 在 SL/TP 上
            // 是「清除」。触发价那一项 0 也不能当成「改成 0」——挂单没有 0 这个价。
            // As in /trade/modify: GetDouble yields 0 for a missing field and 0 means
            // "clear" for SL/TP. A 0 trigger price is likewise never a real request.
            double? price = body.GetNullableDouble("price");
            double? stopLoss = body.GetNullableDouble("stopLoss");
            double? takeProfit = body.GetNullableDouble("takeProfit");

            // 改单天然幂等(同样的价位改两次结果一样),但仍走缓存:第二次会因为挂单
            // 的现值已经等于目标值而…… 不,服务器照样会答成功。真正的理由与撤单不同——
            // 这里走缓存只是为了让「超时后后端用同一 clientOrderId 再问一次」拿到
            // 首次的结果,而不是再发一个 dealer 请求。
            // Idempotent by nature, but still cached so the backend's post-timeout
            // re-ask replays the first result instead of spending another dealer slot.
            ExecuteIdempotent(ctx, login, "modify-pending", body.GetString("clientOrderId"), delegate
            {
                TradeResult r = _link.ModifyPending(login, ticket, price, stopLoss, takeProfit);

                Log.Info("改挂单 login={0} ticket={1} price={2} SL={3} TP={4} -> {5} {6} 耗时 {7}ms(其中 dealer {8}ms)",
                    login, ticket,
                    price.HasValue ? price.Value.ToString(CultureInfo.InvariantCulture) : "keep",
                    stopLoss.HasValue ? stopLoss.Value.ToString(CultureInfo.InvariantCulture) : "keep",
                    takeProfit.HasValue ? takeProfit.Value.ToString(CultureInfo.InvariantCulture) : "keep",
                    r.Ok ? "成功" : "失败", r.Retcode, r.ElapsedMs, r.DealerMs);

                return r;
            });
        }

        /// <summary>
        /// 交易连接不在时,交易接口在碰 MT5 之前就回答,返回 true 表示已经回了。
        ///
        /// 以前这时请求照常往下走:先在 EnsureTradableAccount 查账号、再在 Mt5Link 里
        /// 解析品种、取价,每一步都要排 _gate——而重连时 ConnectOnce 在锁里最长攥 30 秒。
        /// 结果是下单白挂半分钟,最后还是失败,账号查询失败时甚至回成"账号不存在"。
        ///
        /// 顺序要紧:同一 clientOrderId **已有记录**时(后端超时后拿同一个号再问一次,
        /// 正好常落在断线窗口里),必须照常回放那份结果——那笔可能早已成交,回一句
        /// "重连中"会被后端落成 REJECTED,诱导用户重下。只有从没见过的 key 才直接回
        /// Mt5Link.LinkDownResult(MT_RET_ERR_CONNECTION,后端落 REJECTED = 确定未执行),
        /// 且不写进幂等缓存:连回来之后同一个号再来,应该真正执行。
        ///
        /// While the trading link is down, answer before touching MT5 (true = answered).
        /// Such requests used to queue on _gate at every step while ConnectOnce held it
        /// for up to 30s, then fail anyway — sometimes as "account not found". A key the
        /// idempotency cache already knows (the backend's same-id re-ask tends to land in
        /// exactly this window) is replayed as usual: it may have filled, and "reconnecting"
        /// would be recorded as REJECTED. Only unseen keys get LinkDownResult, uncached, so
        /// the same id executes for real once the link is back.
        /// </summary>
        private bool RejectWhileLinkDown(HttpListenerContext ctx, ulong login, string action,
            string clientOrderId)
        {
            if (_link.IsConnected)
                return false;

            // 平仓、改单、撤单、改挂单:断线时先排队等连接回来(最多
            // queue_closes_on_disconnect_ms,默认 10 秒),回来了照常执行。开仓/挂单不排队:
            // 行情十秒后可能已经完全不同,让用户自己决定要不要重下。
            // Close-type actions wait up to queue_closes_on_disconnect_ms for the link and
            // then run normally. Opens never queue: ten seconds later the market may differ.
            bool closeType = action == "close" || action == "modify" || action == "cancel"
                || action == "modify-pending";

            if (closeType && _cfg.QueueClosesOnDisconnectMs > 0)
            {
                Log.Info("{0} 遇到断线,排队等连接恢复(最多 {1} 毫秒)login={2}", action,
                    _cfg.QueueClosesOnDisconnectMs, login);

                if (_link.WaitForLinkUp(_cfg.QueueClosesOnDisconnectMs))
                    return false;
            }

            if (clientOrderId.Length > 0)
            {
                string key = IdempotencyCache.Key(login, action, clientOrderId);
                TradeResult done;

                if (_idem.TryPeek(key, out done))
                {
                    if (done != null)
                    {
                        Log.Info("{0} 交易连接不在,回放已有结果 login={1} clientOrderId={2} -> {3} {4}",
                            action, login, clientOrderId, done.Ok ? "成功" : "失败", done.Retcode);
                        WriteTradeResult(ctx, done, true);
                        return true;
                    }

                    // 还在执行:照常排到它后面拿同一份结果(断线会立刻叫醒它)。万一
                    // 条目恰好刚被清掉、轮到本请求执行,run 也只回"重连中",不碰 MT5。
                    // Still in flight: wait for its result as usual (the drop wakes it at
                    // once). Should the entry vanish meanwhile, run only answers
                    // "reconnecting" and never touches MT5.
                    ExecuteIdempotent(ctx, login, action, clientOrderId, Mt5Link.LinkDownResult);
                    return true;
                }
            }

            Log.Warn("{0} 交易连接重连中,直接拒绝 login={1} clientOrderId={2}", action, login, clientOrderId);
            WriteTradeResult(ctx, Mt5Link.LinkDownResult(), false);
            return true;
        }

        /// <summary>
        /// 同一 clientOrderId 已有**完成的**结果时直接回放,返回 true 表示已经回了。
        /// 放在 EnsureTradableAccount 之前,理由与 RejectWhileLinkDown 相同:后端超时后
        /// 拿同一个号再问,那笔可能早已成交;此时账号检查若因缓存过期、临时查询失败或
        /// 组白名单刚改而回 404/403,后端会把一笔真实成交落成失败。仍在执行的 key 不在
        /// 这里处理,照常走账号检查后进 ExecuteIdempotent 排队拿同一份结果(那笔刚过了
        /// 同一个检查,缓存命中)。
        /// Replay a completed result for a known clientOrderId (true = answered). Runs
        /// before EnsureTradableAccount for the same reason as RejectWhileLinkDown: a
        /// same-id re-ask may concern a trade that already filled, and a 404/403 from a
        /// stale/transient account check would be recorded as a failure. In-flight keys
        /// fall through and wait inside ExecuteIdempotent as usual.
        /// </summary>
        private bool ReplayIfCompleted(HttpListenerContext ctx, ulong login, string action,
            string clientOrderId)
        {
            if (clientOrderId.Length == 0)
                return false;

            string key = IdempotencyCache.Key(login, action, clientOrderId);
            TradeResult done;

            if (!_idem.TryPeek(key, out done) || done == null)
                return false;

            Log.Info("{0} 重复请求,回放缓存结果 login={1} clientOrderId={2} -> {3} {4}",
                action, login, clientOrderId, done.Ok ? "成功" : "失败", done.Retcode);
            WriteTradeResult(ctx, done, true);
            return true;
        }

        /// <summary>
        /// 交易前确认账号存在且组在白名单内。
        ///
        /// 走 CheckAccountGroup 而不是 GetAccount:后者会多发一次资金查询
        /// (UserAccountRequest),而这里只需要 group。结果带 60 秒 TTL 缓存。
        /// </summary>
        private bool EnsureTradableAccount(HttpListenerContext ctx, ulong login)
        {
            MTRetCode res;
            string group;

            // 账号检查缓存过期时要向服务器查一次,慢了单独记一行(与开仓分段计时对照看)。
            // A cache miss here costs a server round-trip; log it when slow.
            Stopwatch checkSw = Stopwatch.StartNew();
            bool allowed = _link.CheckAccountGroup(login, out group, out res);

            if (checkSw.ElapsedMilliseconds >= Mt5Link.PrepSlowLogMs)
                Log.Warn("账号可交易检查偏慢 {0}ms(login={1})", checkSw.ElapsedMilliseconds, login);

            if (!allowed)
            {
                WriteError(ctx, 404, res.ToString(), "账号不存在或无法读取");
                return false;
            }

            if (!_cfg.IsGroupAllowed(group))
            {
                Log.Warn("拒绝交易:账号 {0} 的组 {1} 不在白名单", login, group);
                WriteError(ctx, 403, "group_not_allowed",
                    "该账号所属组不允许交易(检查 gateway.ini 的 allowed_groups)");
                return false;
            }

            return true;
        }

        /// <summary>本线程这一笔交易要随回执带上的持仓(见 Mt5Link.PositionsForReply);用一次就清。
        /// Positions to attach to this thread's trade reply; cleared once used.</summary>
        [ThreadStatic]
        private static PositionInfo[] _replyPositions;

        private void WriteTradeResult(HttpListenerContext ctx, TradeResult r, bool replayed)
        {
            // 回放的是旧结果,不配带"现在"的持仓。/ A replay must not carry current positions.
            PositionInfo[] positions = replayed ? null : _replyPositions;
            _replyPositions = null;

            JsonWriter j = new JsonWriter();
            j.BeginObject()
                .Field("ok", r.Ok)
                .Field("retcode", r.Retcode)
                .Field("message", r.Message)
                .Field("deal", r.Deal)
                .Field("order", r.Order)
                // 仓位号:开仓时反查得到,平仓/改单为 0。后端存进 orders 表,
                // 之后用它判断平仓明细的归属。
                // Position id, resolved on open (0 for close/modify). The backend
                // stores it and later uses it to attribute closed trades.
                .Field("position", r.Position)
                .Field("price", r.Price)
                // 这次回复是不是同一 clientOrderId 的缓存回放(见 ExecuteIdempotent)。
                // Whether this is a replay for a previously seen clientOrderId.
                .Field("replayed", replayed)
                // 耗时(毫秒):网关这一侧的总耗时,以及其中等券商 dealer 回执的部分。
                // 后端把它们记进日志,"下单慢"就能拆成网关内 / 券商侧两段看。回放的
                // 缓存结果带的是首次执行时的数字。
                // Timings in ms: the gateway's total and the dealer wait within it, so
                // the backend can split "slow orders" into gateway vs broker. A replayed
                // result carries the numbers from the original execution.
                .Field("elapsedMs", (ulong)Math.Max(0, r.ElapsedMs))
                .Field("dealerMs", (ulong)Math.Max(0, r.DealerMs))
                // 结果未知后事后核对出的结论:filled / not_filled,没核对过为空。
                // Reconciled verdict for a once-unknown outcome; empty when never reconciled.
                .Field("resolved", r.Resolved ?? "")
                // 这次是不是"繁忙、未发出"(锁被占、排队满):后端据此可以放心让用户重试。
                // Whether this was "busy, nothing sent", which is always safe to retry.
                .Field("notSent", r.Retcode == Mt5Link.GatewayBusyRetcode);

            // 2026-11-11:成交后的最新持仓(只在确定已经反映这笔成交时才有,见 PositionsForReply)。
            // 字段与 /positions 相同;没有这个字段时后端照旧自己去读。
            // Latest positions after the fill, same shape as /positions; when absent the
            // backend reads them itself as before.
            if (positions != null)
            {
                j.BeginArray("positions");
                foreach (PositionInfo p in positions)
                {
                    j.BeginObject()
                        .Field("ticket", p.Ticket)
                        .Field("symbol", p.Symbol)
                        .Field("side", p.Side)
                        .Field("volume", p.Volume)
                        .Field("priceOpen", p.PriceOpen)
                        .Field("priceCurrent", p.PriceCurrent)
                        .Field("stopLoss", p.StopLoss)
                        .Field("takeProfit", p.TakeProfit)
                        .Field("profit", p.Profit)
                        .Field("swap", p.Storage)
                        .Field("comment", p.Comment)
                     .EndObject();
                }
                j.EndArray();
            }

            j.EndObject();

            // 交易被拒是业务结果而非服务故障,统一用 200 返回,
            // 让后端只看 ok 字段做判断。
            WriteJson(ctx, 200, j.ToString());
        }
    }
}
