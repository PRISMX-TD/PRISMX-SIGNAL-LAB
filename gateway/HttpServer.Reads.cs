// HttpServer 的读取接口：账户、持仓、挂单、成交、事件 / read endpoints: accounts, positions, orders, deals, events
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Net;
using System.Threading;
using MetaQuotes.MT5CommonAPI;

namespace Prismx.Mt5Gateway
{
    internal sealed partial class HttpServer
    {
        private void RequirePost(HttpListenerContext ctx, string method,
            Action<HttpListenerContext, JsonObject> handler)
        {
            if (method != "POST")
            {
                WriteError(ctx, 405, "method_not_allowed", "只接受 POST");
                return;
            }

            JsonObject body;

            try
            {
                body = JsonObject.Parse(ReadBody(ctx));
            }
            catch (Exception ex)
            {
                // 解析细节只进日志。/ Parser details go to the log only.
                Log.Warn("请求体解析失败 {0} 来自 {1}:{2}", ctx.Request.Url.AbsolutePath,
                    RemoteIp(ctx), ex.Message);
                WriteError(ctx, 400, "bad_json", "请求体不是合法 JSON 或超过大小上限 / invalid or oversized JSON body");
                return;
            }

            handler(ctx, body);
        }

        /// <summary>
        /// 查询通道全忙:回 503 read_busy。请求没有碰 MT5 交易连接,后端按读失败处理、沿用上一帧。
        /// Every query channel stayed busy: 503 read_busy. Nothing touched the trading link;
        /// the backend treats it as a failed read and keeps its last snapshot.
        /// </summary>
        private void WriteReadBusy(HttpListenerContext ctx)
        {
            Interlocked.Increment(ref _readBusyCount);
            WriteError(ctx, 503, "read_busy", "查询通道繁忙,本次读取未执行,请稍后重试");
        }

        /// <summary>
        /// 单人读接口的组白名单(allowed_groups)。返回 false = 组查不出来,已回 503/502;
        /// 返回 true 时 allowed=false 表示账号不存在或组不在白名单,调用方按"不存在"
        /// 回复(与真不存在一字不差,不当存在性探针)。组查询走缓存/本地 pump,见
        /// Mt5Link.ResolveReadGroups。
        /// allowed_groups for single-login reads. false = group unknown, 503/502 already
        /// sent. true with allowed=false: missing or disallowed — answer exactly like a
        /// missing account so this is no existence oracle.
        /// </summary>
        private bool CheckReadAllowed(HttpListenerContext ctx, ulong login, out bool allowed)
        {
            // 没配白名单 = 不限制,省掉组查询。/ No whitelist: nothing to check.
            allowed = !_cfg.HasGroupWhitelist;
            if (allowed)
                return true;

            System.Collections.Generic.Dictionary<ulong, string> groups;
            MTRetCode res;
            bool readBusy;

            if (!_link.ResolveReadGroups(new ulong[] { login }, true, out groups, out res, out readBusy))
            {
                if (readBusy)
                    WriteReadBusy(ctx);
                else
                    WriteError(ctx, 502, res.ToString(), "读取账号组失败");
                return false;
            }

            string group;
            allowed = groups.TryGetValue(login, out group) && _cfg.IsGroupAllowed(group);
            return true;
        }

        /// <summary>
        /// 批量读接口的组白名单:返回 false = 组查不出来,已按批量失败回复(后端退回逐人接口);
        /// 返回 true 时 allowed 是可以读的 login(保持原顺序)。其余 login 按"不存在"处理。
        /// Batch form: false = failure already answered (backend falls back to single
        /// reads). true: allowed holds the readable logins; the rest are treated as unknown.
        /// </summary>
        private bool FilterReadAllowed(HttpListenerContext ctx, ulong[] logins, out ulong[] allowed)
        {
            allowed = logins;
            if (!_cfg.HasGroupWhitelist)
                return true;

            System.Collections.Generic.Dictionary<ulong, string> groups;
            MTRetCode res;
            bool readBusy;

            if (!_link.ResolveReadGroups(logins, false, out groups, out res, out readBusy))
            {
                WriteBatchFailure(ctx, readBusy, res);
                return false;
            }

            System.Collections.Generic.List<ulong> ok = new System.Collections.Generic.List<ulong>(logins.Length);
            foreach (ulong login in logins)
            {
                string group;
                if (groups.TryGetValue(login, out group) && _cfg.IsGroupAllowed(group))
                    ok.Add(login);
            }

            allowed = ok.ToArray();
            return true;
        }

        // 一次最多查这么多账号的组:本地 pump 读要拿 _gate,分批让下单能插进来。
        // Logins per lookup: the pump read holds _gate, so batches let orders in between.
        private const int EventGroupChunk = 200;

        /// <summary>
        /// 事件接口的组白名单。成交、持仓事件很密,所以只用已有的组缓存(60 秒)和本地 pump,
        /// 从不为事件向服务器发请求;两边都没有就是 Unknown,由调用方只给门铃。
        /// allowed_groups for the event endpoints. Events are frequent, so only the 60s group
        /// cache and the local pump are used, never a server request; neither knows = Unknown.
        /// </summary>
        private Func<ulong, EventVerdict> JudgeEventLogins(IEnumerable<ulong> logins)
        {
            if (!_cfg.HasGroupWhitelist)
                return _ => EventVerdict.Allow;

            Dictionary<ulong, EventVerdict> verdicts = new Dictionary<ulong, EventVerdict>();
            List<ulong> all = new List<ulong>(new HashSet<ulong>(logins));

            for (int i = 0; i < all.Count; i += EventGroupChunk)
            {
                ulong[] chunk = all.GetRange(i, Math.Min(EventGroupChunk, all.Count - i)).ToArray();
                Dictionary<ulong, string> groups;
                MTRetCode res;
                bool readBusy;
                bool complete = _link.ResolveReadGroups(chunk, false, out groups, out res, out readBusy, true);

                foreach (ulong login in chunk)
                {
                    string group;
                    if (groups.TryGetValue(login, out group))
                        verdicts[login] = _cfg.IsGroupAllowed(group) ? EventVerdict.Allow : EventVerdict.Deny;
                    else
                        verdicts[login] = complete ? EventVerdict.Deny : EventVerdict.Unknown;
                }
            }

            return login =>
            {
                EventVerdict v;
                return verdicts.TryGetValue(login, out v) ? v : EventVerdict.Unknown;
            };
        }

        /// <summary>{ ok:true, name:[] }——与"账号存在但没有数据"的回复逐字相同。
        /// Identical to the reply for an existing login with no data.</summary>
        private void WriteEmptyList(HttpListenerContext ctx, string name)
        {
            JsonWriter j = new JsonWriter();
            j.BeginObject().Field("ok", true).BeginArray(name).EndArray().EndObject();
            WriteJson(ctx, 200, j.ToString());
        }

        //+------------------------------------------------------------------+
        //| POST /verify  校验 MT5 账号主密码(用户绑定账号时用)             |
        //| { "login": 500123, "password": "..." }                            |
        //| 成功时额外回 lastPassChange(改密时间,后端用它撤销失效绑定)。     |
        //+------------------------------------------------------------------+
        private void HandleVerify(HttpListenerContext ctx, JsonObject body)
        {
            ulong login = body.GetUlong("login");
            string password = body.GetString("password");

            if (login == 0 || password.Length == 0)
            {
                WriteError(ctx, 400, "bad_request", "login 与 password 必填");
                return;
            }

            // 先确认账号存在且组在白名单内,再验密码
            MTRetCode res;
            AccountInfo info = _link.GetAccount(login, out res);

            if (info == null)
            {
                WriteError(ctx, 404, res.ToString(), "账号不存在或无法读取");
                return;
            }

            // 组不在白名单时回复与"账号不存在"逐字相同(404 + NOTFOUND),不验密码:
            // 否则 403 group_not_allowed 等于告诉调用方"这个号在券商那里存在"。
            // A disallowed group answers exactly like a missing account (no password
            // check), so the endpoint is not an account-existence oracle.
            if (!_cfg.IsGroupAllowed(info.Group))
            {
                Log.Warn("拒绝绑定:账号 {0} 的组 {1} 不在白名单", login, info.Group);
                WriteError(ctx, 404, MTRetCode.MT_RET_ERR_NOTFOUND.ToString(), "账号不存在或无法读取");
                return;
            }

            // investorOnly 已废弃:只认主密码(理由见 Mt5Link.CheckPassword)。
            // 后端不再发这个字段;仍然读一次,只为在有人直接打网关时留下痕迹。
            // 不报错、静默降级成主密码校验——拿投资者密码来的调用方会得到
            // valid:false,与密码填错完全一样,问不出"这个账号有没有投资者密码"。
            // investorOnly is dead: main password only (see Mt5Link.CheckPassword).
            // The backend no longer sends it; it's still read so a caller hitting
            // the gateway directly leaves a trace. No error — it silently falls
            // back to a main-password check, so such a caller sees the same
            // valid:false as a wrong password and learns nothing.
            if (body.GetBool("investorOnly"))
                Log.Warn("忽略 investorOnly:账号 {0} 只用主密码校验", login);

            MTRetCode check = _link.CheckPassword(login, password);

            bool ok = check == MTRetCode.MT_RET_OK;

            // 密码错误是正常业务结果,用 200 + valid:false 表达,
            // 避免后端把它和"网关故障"混在一起处理。
            JsonWriter j = new JsonWriter();
            j.BeginObject()
                .Field("ok", true)
                .Field("valid", ok)
                .Field("retcode", check.ToString());

            if (ok)
            {
                j.Field("login", info.Login)
                 .Field("name", info.Name)
                 .Field("group", info.Group)
                 .Field("leverage", info.Leverage)
                 .Field("balance", info.Balance)
                 .Field("equity", info.Equity)
                 .Field("lastPassChange", UnixSeconds(info.LastPassChange));
            }

            j.EndObject();

            Log.Info("验证账号 {0}:{1}", login, ok ? "通过" : check.ToString());
            WriteJson(ctx, 200, j.ToString());
        }

        //+------------------------------------------------------------------+
        //| POST /account  读账号资料与资金                                  |
        //+------------------------------------------------------------------+
        private void HandleAccount(HttpListenerContext ctx, JsonObject body)
        {
            ulong login = body.GetUlong("login");
            if (login == 0)
            {
                WriteError(ctx, 400, "bad_request", "login 必填");
                return;
            }

            MTRetCode res;
            bool readBusy;
            AccountInfo info = _link.GetAccount(login, out res, out readBusy, false);

            if (info == null && readBusy)
            {
                WriteReadBusy(ctx);
                return;
            }

            if (info == null)
            {
                WriteError(ctx, 404, res.ToString(), "读取账号失败");
                return;
            }

            // 组不在白名单:与账号不存在回得一模一样。/ Disallowed group: same as not found.
            if (!_cfg.IsGroupAllowed(info.Group))
            {
                WriteError(ctx, 404, MTRetCode.MT_RET_ERR_NOTFOUND.ToString(), "读取账号失败");
                return;
            }

            _link.RememberReadGroup(login, info.Group);

            JsonWriter j = new JsonWriter();
            j.BeginObject()
                .Field("ok", true)
                .Field("login", info.Login)
                .Field("name", info.Name)
                .Field("group", info.Group)
                .Field("leverage", info.Leverage)
                .Field("balance", info.Balance)
                .Field("equity", info.Equity)
                .Field("margin", info.Margin)
                .Field("marginFree", info.MarginFree)
                .Field("lastPassChange", UnixSeconds(info.LastPassChange))
             .EndObject();

            WriteJson(ctx, 200, j.ToString());
        }

        //+------------------------------------------------------------------+
        //| POST /diag/account  客服诊断:账号在不在、在哪个组、组在不在白名单 |
        //+------------------------------------------------------------------+
        /// <summary>
        /// 只给后端的 CS AI 只读诊断用(2026-12-07,/api/cs-diag/accounts/{login}/broker-check)。
        /// 回 {ok, exists, group, allowed}:不验密码、不给资金、不碰交易。和 /account 的区别只有一条:
        /// 白名单外的账号这里照实说「存在、组是 X、不在白名单」——客服排查「密码对却绑不上」
        /// 需要的正是这句话,以前只能上 VPS 跑 selftest 或翻日志。
        /// 这条信息能被拿来探号,所以只在后端经 X-Gateway-Token 调用,后端那一侧再限流,
        /// CS AI 本身拿不到网关 token。
        /// Support diagnostics only: whether the login exists, its group and whether that
        /// group is whitelisted. No password check, no funds, no trading. Unlike /account it
        /// tells the truth about non-whitelisted accounts, which is exactly what "the password
        /// is right but binding fails" needs; the backend rate-limits it and the CS AI never
        /// holds the gateway token.
        /// </summary>
        private void HandleDiagAccount(HttpListenerContext ctx, JsonObject body)
        {
            ulong login = body.GetUlong("login");
            if (login == 0)
            {
                WriteError(ctx, 400, "bad_request", "login 必填");
                return;
            }

            MTRetCode res;
            bool readBusy;
            AccountInfo info = _link.GetAccount(login, out res, out readBusy, false);

            if (info == null && readBusy)
            {
                WriteReadBusy(ctx);
                return;
            }

            JsonWriter j = new JsonWriter();
            j.BeginObject().Field("ok", true).Field("login", login);
            if (info == null)
            {
                j.Field("exists", false).Field("retcode", res.ToString());
            }
            else
            {
                j.Field("exists", true)
                 .Field("group", info.Group)
                 .Field("allowed", _cfg.IsGroupAllowed(info.Group));
            }
            j.EndObject();

            Log.Info("诊断查询 /diag/account: login={0} exists={1} group={2}",
                login, info != null, info != null ? info.Group : "");
            WriteJson(ctx, 200, j.ToString());
        }

        //+------------------------------------------------------------------+
        //| POST /positions  读持仓                                          |
        //+------------------------------------------------------------------+
        private void HandlePositions(HttpListenerContext ctx, JsonObject body)
        {
            ulong login = body.GetUlong("login");
            if (login == 0)
            {
                WriteError(ctx, 400, "bad_request", "login 必填");
                return;
            }

            // 组不在白名单 / 账号不存在:与没有持仓的账号一样回空列表(PositionRequest 对
            // 不存在的账号本来就回 NOTFOUND → 空列表)。
            // Disallowed or missing: an empty list, exactly what a missing login gets.
            bool allowed;
            if (!CheckReadAllowed(ctx, login, out allowed))
                return;

            if (!allowed)
            {
                WriteEmptyList(ctx, "positions");
                return;
            }

            // priority=true:成交后、开平仓事件后那一次"马上要推给用户"的读。查询通道全忙时
            // 在查询通道上多排一会儿(而不是 1.5 秒就回 read_busy);仍不改走交易连接——
            // 那会和同时段的下单抢 _gate(2026-11-11 实测把一笔开仓拖到 5 秒)。
            // priority=true marks the read right after a fill / position event: it queues
            // longer on the query channels but still never uses the trading link, where
            // it would contend with concurrent orders.
            bool priority = body.GetBool("priority");

            MTRetCode res;
            bool readBusy;
            PositionInfo[] list = _link.GetPositions(login, out res, out readBusy, false, priority);
            // 查询通道全断、改读交易连接本地副本时为 true:浮盈可能不是最新的,后端据此标「非实时」。
            // True when the query channels were all down and the trading link's pump answered.
            bool stale = list != null && _link.LastPositionsFromPump;

            if (list == null && readBusy)
            {
                WriteReadBusy(ctx);
                return;
            }

            if (list == null)
            {
                WriteError(ctx, 502, res.ToString(), "读取持仓失败");
                return;
            }

            JsonWriter j = new JsonWriter();
            j.BeginObject().Field("ok", true);
            if (stale)
                j.Field("stale", true);
            j.BeginArray("positions");

            foreach (PositionInfo p in list)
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

            j.EndArray().EndObject();
            WriteJson(ctx, 200, j.ToString());
        }

        //+------------------------------------------------------------------+
        //| GET /position-events  取走订阅积压的开/平仓事件                  |
        //|                                                                  |
        //| 这是「开平仓要等 2 秒轮询才被发现」的解法:MT5 服务器在仓位建立/  |
        //| 关闭的瞬间就回调过来,事件进队列,后端取到即推前端。              |
        //|                                                                  |
        //| 语义是「取走」而不是「查看」:一次调用把队列清空,同一个事件不会  |
        //| 返回两次。所以只能有一个消费者(后端那一个循环),这与现状相符。  |
        //|                                                                  |
        //| 用 GET 而不是 POST:没有请求体,而且这个接口是幂等消费,GET 更直  |
        //| 白。鉴权仍走 X-Gateway-Token,与其他接口一致。                    |
        //|                                                                  |
        //| 券商只推 ADD/DELETE,不推 UPDATE(已用探针确认),所以浮盈仍靠    |
        //| 轮询。subscribed=false 时后端会退回纯轮询,行为与改动前一致。     |
        //+------------------------------------------------------------------+
        private void HandlePositionEvents(HttpListenerContext ctx, string method)
        {
            if (method != "GET")
            {
                WriteError(ctx, 405, "method_not_allowed", "只接受 GET");
                return;
            }

            PositionEvent[] events = _link.DrainPositionEvents();

            // 组不在白名单的丢掉;查不到组的照给(这里本来就只有账号、票号、增删)。
            // Drop disallowed groups; unknown ones pass, this payload is only a doorbell.
            Func<ulong, EventVerdict> judge =
                JudgeEventLogins(Array.ConvertAll(events, e => e.Login));

            JsonWriter j = new JsonWriter();
            j.BeginObject()
                .Field("ok", true)
                .Field("subscribed", _link.PositionSubscribed)
                .BeginArray("events");

            foreach (PositionEvent e in events)
            {
                if (judge(e.Login) == EventVerdict.Deny)
                    continue;

                j.BeginObject()
                    .Field("login", e.Login)
                    .Field("ticket", e.Ticket)
                    .Field("action", e.Action)
                 .EndObject();
            }

            j.EndArray().EndObject();
            WriteJson(ctx, 200, j.ToString());
        }

        //+------------------------------------------------------------------+
        //| GET /events?cursor=N&wait=20000&max=500  事件流长轮询(2026-11-11) |
        //|                                                                  |
        //| 成交、仓位、挂单变动、连接起落、核对结论,按 seq 顺序。cursor=上次 |
        //| 回的 head;没有新事件就挂着等到 wait(最多 25 秒)。resync=true 或  |
        //| instance 变了:后端整体重读一次再从 head 接着跟。和旧的            |
        //| /position-events、/deal-events 并存,互不影响。                   |
        //|                                                                  |
        //| Long-poll event stream. Pass the last head as cursor; resync or a |
        //| changed instance means re-read everything and continue from head.|
        //| Runs alongside the old drain endpoints without affecting them.   |
        //+------------------------------------------------------------------+
        private void HandleEvents(HttpListenerContext ctx, string method)
        {
            if (method != "GET")
            {
                WriteError(ctx, 405, "method_not_allowed", "只接受 GET");
                return;
            }

            System.Collections.Specialized.NameValueCollection q = ctx.Request.QueryString;
            long cursor;
            int wait, max;

            if (!long.TryParse(q["cursor"] ?? "0", out cursor) || cursor < 0)
                cursor = 0;
            if (!int.TryParse(q["wait"] ?? "0", out wait))
                wait = 0;
            if (!int.TryParse(q["max"] ?? "500", out max))
                max = 500;

            wait = Math.Max(0, Math.Min(25000, wait));
            max = Math.Max(1, Math.Min(2000, max));

            long head;
            bool resync;
            List<string> events;
            int until = unchecked(Environment.TickCount + wait);

            // 订阅是服务器级的,别的客户的事件也在环里:按组白名单筛掉再给。整批都被筛掉时从
            // 新游标接着等,不拿空响应把后端叫醒。
            // The ring holds server-wide events; filter by allowed_groups before answering.
            // If a whole batch is filtered out, keep waiting from the new cursor.
            while (true)
            {
                int left = Math.Max(0, unchecked(until - Environment.TickCount));
                List<EventRing.Entry> raw = _link.Events.Read(cursor, max, left, out head, out resync);

                List<ulong> logins = new List<ulong>();
                foreach (EventRing.Entry e in raw)
                {
                    if (e.FromBroker)
                        logins.Add(e.Login);
                }

                events = EventRing.Select(raw, JudgeEventLogins(logins));

                if (events.Count > 0 || resync || raw.Count == 0 || left == 0 || _stopping)
                    break;

                cursor = head;
            }

            JsonWriter j = new JsonWriter();
            j.BeginObject()
                .Field("ok", true)
                .Field("instance", EventRing.InstanceId)
                .Field("resync", resync)
                .FieldLong("head", head)
                .Field("connected", _link.IsConnected)
                .Field("subscribed", _link.PositionSubscribed)
                .Field("dealSubscribed", _link.DealSubscribed)
                .BeginArray("events");

            foreach (string e in events)
                j.RawElement(e);

            j.EndArray().EndObject();
            WriteJson(ctx, 200, j.ToString());
        }

        //+------------------------------------------------------------------+
        //| GET /deal-events  取走订阅积压的成交事件                          |
        //|                                                                  |
        //| 与 /position-events 同构:破坏性读取,取走即从队列移除。            |
        //| 事件本身只是"该去查了"的门铃,后端拿到 login 后触发它自己那套平仓   |
        //| 扫描(带 15 分钟回看窗与归因逻辑),明细不从这里走。                  |
        //|                                                                  |
        //| Mirrors /position-events: a destructive drain. The events are a   |
        //| doorbell, not a data channel — the backend uses the login to fire |
        //| its own closed-trade scan, which owns the lookback and attribution.|
        //+------------------------------------------------------------------+
        private void HandleDealEvents(HttpListenerContext ctx, string method)
        {
            if (method != "GET")
            {
                WriteError(ctx, 405, "method_not_allowed", "只接受 GET");
                return;
            }

            DealEvent[] events = _link.DrainDealEvents();

            // 组白名单,同 /position-events / allowed_groups, same as /position-events
            Func<ulong, EventVerdict> judge =
                JudgeEventLogins(Array.ConvertAll(events, e => e.Login));

            JsonWriter j = new JsonWriter();
            j.BeginObject()
                .Field("ok", true)
                .Field("subscribed", _link.DealSubscribed)
                .BeginArray("events");

            foreach (DealEvent e in events)
            {
                if (judge(e.Login) == EventVerdict.Deny)
                    continue;

                j.BeginObject()
                    .Field("login", e.Login)
                    .Field("deal", e.Deal)
                    .Field("position", e.Position)
                 .EndObject();
            }

            j.EndArray().EndObject();
            WriteJson(ctx, 200, j.ToString());
        }

        //+------------------------------------------------------------------+
        //| POST /orders  读挂单                                             |
        //+------------------------------------------------------------------+
        private void HandleOrders(HttpListenerContext ctx, JsonObject body)
        {
            ulong login = body.GetUlong("login");
            if (login == 0)
            {
                WriteError(ctx, 400, "bad_request", "login 必填");
                return;
            }

            // 组白名单,同 /positions / allowed_groups, same as /positions
            bool allowed;
            if (!CheckReadAllowed(ctx, login, out allowed))
                return;

            if (!allowed)
            {
                WriteEmptyList(ctx, "orders");
                return;
            }

            MTRetCode res;
            bool readBusy;
            OrderInfo[] list = _link.GetOrders(login, out res, out readBusy, false);

            if (list == null && readBusy)
            {
                WriteReadBusy(ctx);
                return;
            }

            if (list == null)
            {
                WriteError(ctx, 502, res.ToString(), "读取挂单失败");
                return;
            }

            // 只观测:本地 pump 结果与服务器结果对比计数,返回值仍是服务器的。
            // Observation only: the server result below is what gets returned.
            _link.CompareLocalOrders(login, list);

            JsonWriter j = new JsonWriter();
            j.BeginObject().Field("ok", true).BeginArray("orders");

            foreach (OrderInfo o in list)
            {
                j.BeginObject()
                    .Field("ticket", o.Ticket)
                    .Field("symbol", o.Symbol)
                    .Field("type", o.Type)
                    .Field("volume", o.Volume)
                    .Field("priceOrder", o.PriceOrder)
                    .Field("stopLoss", o.StopLoss)
                    .Field("takeProfit", o.TakeProfit)
                    .Field("comment", o.Comment)
                 .EndObject();
            }

            j.EndArray().EndObject();
            WriteJson(ctx, 200, j.ToString());
        }

        //+------------------------------------------------------------------+
        //| 批量读接口。body 是平的一层 JSON,所以 logins 用逗号分隔的字符串:    |
        //|   { "logins": "500123,500124" }  /deals-batch 另带 from / to        |
        //| 响应 { ok, results:[ 每个 login 一项,形状与对应单人接口一致,另带    |
        //| login 字段;取不到的账号 ok:false + error ] }。整体失败回 502/503,    |
        //| 后端据此退回逐人接口。                                              |
        //| Batch reads. Bodies are flat JSON, hence the comma-separated string. |
        //+------------------------------------------------------------------+
        private const int MaxBatchLogins = 100;

        private bool TryParseLogins(HttpListenerContext ctx, JsonObject body, out ulong[] logins)
        {
            logins = null;
            string raw = body.GetString("logins");
            System.Collections.Generic.List<ulong> list = new System.Collections.Generic.List<ulong>();
            System.Collections.Generic.HashSet<ulong> seen = new System.Collections.Generic.HashSet<ulong>();

            foreach (string part in raw.Split(new char[] { ',' }, StringSplitOptions.RemoveEmptyEntries))
            {
                ulong v;
                if (!ulong.TryParse(part.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out v) || v == 0)
                {
                    WriteError(ctx, 400, "bad_request", "logins 必须是逗号分隔的正整数");
                    return false;
                }

                if (seen.Add(v))
                    list.Add(v);
            }

            if (list.Count == 0 || list.Count > MaxBatchLogins)
            {
                WriteError(ctx, 400, "bad_request", "logins 数量须在 1~" + MaxBatchLogins + " 之间");
                return false;
            }

            logins = list.ToArray();
            return true;
        }

        /// <summary>批量读失败的统一回复:全忙 503 read_busy,其余 503 read_unavailable(没有可用的
        /// 查询通道,批量不溢到交易连接)或 502(服务器报错)。
        /// Failure reply: 503 read_busy when saturated, 503 read_unavailable when no query channel
        /// can serve (batch never spills onto the trading link), 502 on a server error.</summary>
        private void WriteBatchFailure(HttpListenerContext ctx, bool readBusy, MTRetCode res)
        {
            if (readBusy)
            {
                WriteReadBusy(ctx);
                return;
            }

            if (res == MTRetCode.MT_RET_ERR_NETWORK)
            {
                WriteError(ctx, 503, "read_unavailable", "没有可用的查询通道,批量读取未执行");
                return;
            }

            WriteError(ctx, 502, res.ToString(), "批量读取失败");
        }

        private void HandlePositionsBatch(HttpListenerContext ctx, JsonObject body)
        {
            ulong[] logins;
            if (!TryParseLogins(ctx, body, out logins))
                return;

            // 组不在白名单的 login 不去读,回复与不存在的 login 一样(空列表)。
            // Disallowed logins are not read and look like unknown ones (empty list).
            ulong[] readable;
            if (!FilterReadAllowed(ctx, logins, out readable))
                return;

            System.Collections.Generic.Dictionary<ulong, PositionInfo[]> by =
                new System.Collections.Generic.Dictionary<ulong, PositionInfo[]>();
            MTRetCode res;
            bool readBusy;

            if (readable.Length > 0 && !_link.GetPositionsBatch(readable, out by, out res, out readBusy))
            {
                WriteBatchFailure(ctx, readBusy, res);
                return;
            }

            JsonWriter j = new JsonWriter();
            j.BeginObject().Field("ok", true).BeginArray("results");

            foreach (ulong login in logins)
            {
                PositionInfo[] list;
                if (!by.TryGetValue(login, out list))
                    list = new PositionInfo[0];

                j.BeginObject().Field("login", login).Field("ok", true).BeginArray("positions");

                foreach (PositionInfo p in list)
                {
                    // 字段与 HandlePositions 逐项一致 / keep identical to HandlePositions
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

                j.EndArray().EndObject();
            }

            j.EndArray().EndObject();
            WriteJson(ctx, 200, j.ToString());
        }

        private void HandleAccountsBatch(HttpListenerContext ctx, JsonObject body)
        {
            ulong[] logins;
            if (!TryParseLogins(ctx, body, out logins))
                return;

            System.Collections.Generic.Dictionary<ulong, AccountInfo> by;
            MTRetCode res;
            bool readBusy;

            if (!_link.GetAccountsBatch(logins, out by, out res, out readBusy))
            {
                WriteBatchFailure(ctx, readBusy, res);
                return;
            }

            JsonWriter j = new JsonWriter();
            j.BeginObject().Field("ok", true).BeginArray("results");

            foreach (ulong login in logins)
            {
                AccountInfo info;

                // 组不在白名单与读不到一样回复(组随这次读取一起拿到,不多一趟往返)。
                // Disallowed group answers like not found (group came with this read).
                if (!by.TryGetValue(login, out info) || !_cfg.IsGroupAllowed(info.Group))
                {
                    j.BeginObject()
                        .Field("login", login)
                        .Field("ok", false)
                        .Field("error", MTRetCode.MT_RET_ERR_NOTFOUND.ToString())
                        .Field("message", "读取账号失败")
                     .EndObject();
                    continue;
                }

                // 喂给读接口的组缓存:持仓批量轮询据此免掉组查询。
                // Feed the read group cache so the positions poll needs no lookup.
                _link.RememberReadGroup(login, info.Group);

                // 字段与 HandleAccount 逐项一致 / keep identical to HandleAccount
                j.BeginObject()
                    .Field("ok", true)
                    .Field("login", info.Login)
                    .Field("name", info.Name)
                    .Field("group", info.Group)
                    .Field("leverage", info.Leverage)
                    .Field("balance", info.Balance)
                    .Field("equity", info.Equity)
                    .Field("margin", info.Margin)
                    .Field("marginFree", info.MarginFree)
                    .Field("lastPassChange", UnixSeconds(info.LastPassChange))
                 .EndObject();
            }

            j.EndArray().EndObject();
            WriteJson(ctx, 200, j.ToString());
        }

        private void HandleDealsBatch(HttpListenerContext ctx, JsonObject body)
        {
            ulong[] logins;
            if (!TryParseLogins(ctx, body, out logins))
                return;

            long from = (long)body.GetUlong("from");
            long to = (long)body.GetUlong("to");

            if (from <= 0 || to <= 0 || to < from)
            {
                WriteError(ctx, 400, "bad_request", "from/to 必填且 to 不得早于 from(Unix 秒)");
                return;
            }

            // 组白名单,同 /positions-batch / allowed_groups, same as /positions-batch
            ulong[] readable;
            if (!FilterReadAllowed(ctx, logins, out readable))
                return;

            System.Collections.Generic.Dictionary<ulong, DealInfo[]> by =
                new System.Collections.Generic.Dictionary<ulong, DealInfo[]>();
            MTRetCode res;
            bool readBusy;

            if (readable.Length > 0 && !_link.GetDealsBatch(readable, from, to, out by, out res, out readBusy))
            {
                WriteBatchFailure(ctx, readBusy, res);
                return;
            }

            JsonWriter j = new JsonWriter();
            j.BeginObject().Field("ok", true).BeginArray("results");

            foreach (ulong login in logins)
            {
                DealInfo[] list;
                if (!by.TryGetValue(login, out list))
                    list = new DealInfo[0];

                j.BeginObject().Field("login", login).Field("ok", true).BeginArray("deals");

                foreach (DealInfo d in list)
                {
                    // 字段与 HandleDeals 逐项一致 / keep identical to HandleDeals
                    j.BeginObject()
                        .Field("ticket", d.Ticket)
                        .Field("positionId", d.PositionId)
                        .Field("symbol", d.Symbol)
                        .Field("action", d.Action)
                        .Field("entry", d.Entry)
                        .Field("volume", d.Volume)
                        .Field("price", d.Price)
                        .Field("profit", d.Profit)
                        .Field("commission", d.Commission)
                        .Field("storage", d.Storage)
                        .Field("time", (ulong)d.Time)
                        .Field("comment", d.Comment)
                        .Field("reason", d.Reason)
                        .Field("sl", d.PriceSL)
                        .Field("tp", d.PriceTP)
                     .EndObject();
                }

                j.EndArray().EndObject();
            }

            j.EndArray().EndObject();
            WriteJson(ctx, 200, j.ToString());
        }

        //+------------------------------------------------------------------+
        //| GET /trade/result?login=&clientOrderId=[&action=]  查幂等结果      |
        //|                                                                  |
        //| **只读**:只 TryPeek 幂等记录,不登记、不执行、不碰 MT5、不改任何    |
        //| 下单行为。后端超时订单扫描据此问「这笔到底成没成」。                |
        //| status:                                                          |
        //|   done        —— 有结果:ok/retcode/message/deal/order/position/price |
        //|                  (retcode=MT_RET_REQUEST_PLACED_UNCONFIRMED 表示      |
        //|                  网关重启中断、结果未知,调用方须按「未知」处理)     |
        //|   in_progress —— 有记录但仍在执行                                  |
        //|   not_found   —— 没有记录(没到过网关,或已过 24 小时 TTL)            |
        //| action 省略时依次试 open/close/pending/cancel/modify-pending/modify。|
        //| Read-only: peeks the idempotency table, never registers or executes. |
        //+------------------------------------------------------------------+
        private static readonly string[] ResultActions =
            new string[] { "open", "close", "pending", "cancel", "modify-pending", "modify" };

        private void HandleTradeResult(HttpListenerContext ctx, string method)
        {
            if (method != "GET")
            {
                WriteError(ctx, 405, "method_not_allowed", "只接受 GET");
                return;
            }

            System.Collections.Specialized.NameValueCollection q = ctx.Request.QueryString;
            ulong login;
            string clientOrderId = (q["clientOrderId"] ?? "").Trim();
            string action = (q["action"] ?? "").Trim().ToLowerInvariant();

            if (!ulong.TryParse((q["login"] ?? "").Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out login)
                || login == 0 || clientOrderId.Length == 0 || clientOrderId.Length > MaxClientOrderIdLength)
            {
                WriteError(ctx, 400, "bad_request", "login 与 clientOrderId 必填");
                return;
            }

            string[] actions = action.Length > 0 ? new string[] { action } : ResultActions;

            foreach (string a in actions)
            {
                TradeResult done;

                if (!_idem.TryPeek(IdempotencyCache.Key(login, a, clientOrderId), out done))
                    continue;

                JsonWriter j = new JsonWriter();
                j.BeginObject().Field("ok", true).Field("action", a);

                if (done == null)
                {
                    j.Field("status", "in_progress");
                }
                else
                {
                    j.Field("status", "done")
                        .Field("tradeOk", done.Ok)
                        .Field("retcode", done.Retcode)
                        .Field("message", done.Message)
                        .Field("deal", done.Deal)
                        .Field("order", done.Order)
                        .Field("position", done.Position)
                        .Field("price", done.Price);
                }

                j.EndObject();
                WriteJson(ctx, 200, j.ToString());
                return;
            }

            JsonWriter nf = new JsonWriter();
            nf.BeginObject().Field("ok", true).Field("status", "not_found").EndObject();
            WriteJson(ctx, 200, nf.ToString());
        }

        //+------------------------------------------------------------------+
        //| POST /deals  读成交历史(后端补平仓明细用)                        |
        //| { "login": 500123, "from": 1730000000, "to": 1730001000 }         |
        //|                                                                  |
        //| from/to 为 Unix 秒。Bridge 账号的平仓明细由桥接程序自己扫历史后   |
        //| POST /api/bridge/trade-history 上报;Gateway 账号没有桥接,由后端 |
        //| 轮询这个接口补齐同一条链路。                                     |
        //+------------------------------------------------------------------+
        private void HandleDeals(HttpListenerContext ctx, JsonObject body)
        {
            ulong login = body.GetUlong("login");
            if (login == 0)
            {
                WriteError(ctx, 400, "bad_request", "login 必填");
                return;
            }

            long from = (long)body.GetUlong("from");
            long to = (long)body.GetUlong("to");

            if (from <= 0 || to <= 0 || to < from)
            {
                WriteError(ctx, 400, "bad_request", "from/to 必填且 to 不得早于 from(Unix 秒)");
                return;
            }

            // 组白名单,同 /positions / allowed_groups, same as /positions
            bool allowed;
            if (!CheckReadAllowed(ctx, login, out allowed))
                return;

            if (!allowed)
            {
                WriteEmptyList(ctx, "deals");
                return;
            }

            MTRetCode res;
            bool readBusy;
            DealInfo[] list = _link.GetDeals(login, from, to, out res, out readBusy, false);

            if (list == null && readBusy)
            {
                WriteReadBusy(ctx);
                return;
            }

            if (list == null)
            {
                WriteError(ctx, 502, res.ToString(), "读取成交历史失败");
                return;
            }

            JsonWriter j = new JsonWriter();
            j.BeginObject().Field("ok", true).BeginArray("deals");

            foreach (DealInfo d in list)
            {
                j.BeginObject()
                    .Field("ticket", d.Ticket)
                    .Field("positionId", d.PositionId)
                    .Field("symbol", d.Symbol)
                    .Field("action", d.Action)
                    .Field("entry", d.Entry)
                    .Field("volume", d.Volume)
                    .Field("price", d.Price)
                    .Field("profit", d.Profit)
                    .Field("commission", d.Commission)
                    .Field("storage", d.Storage)
                    .Field("time", (ulong)d.Time)
                    .Field("comment", d.Comment)
                    .Field("reason", d.Reason)
                    .Field("sl", d.PriceSL)
                    .Field("tp", d.PriceTP)
                 .EndObject();
            }

            j.EndArray().EndObject();
            WriteJson(ctx, 200, j.ToString());
        }

        //+------------------------------------------------------------------+
        //| POST /symbol-sessions  品种交易时段与当前是否可下单              |
        //| { symbol, login? } -> { symbol, group, tradeMode, serverTime,    |
        //|   serverUtcOffsetSec, sessionsKnown, holiday, openNow,           |
        //|   sessionOpen (不看 TradeMode / ignores TradeMode),              |
        //|   nextOpenUtc, sessions:[{day,open,close}] }                     |
        //| 后端据此在下单前拦住休市品种(周末只有加密货币能下),并给前端显示  |
        //| 「预计开盘时间」。login 可省略:省略时按品种表里的最短匹配名读。    |
        //+------------------------------------------------------------------+
        private void HandleSymbolSessions(HttpListenerContext ctx, JsonObject body)
        {
            string symbol = body.GetString("symbol");
            ulong login = body.GetUlong("login");

            if (symbol.Length == 0)
            {
                WriteError(ctx, 400, "bad_request", "symbol 必填");
                return;
            }

            // 组白名单,同 /positions:带了 login 但不在白名单(或不存在)时,当作没带 login,
            // 按品种表读通用时段。回包里的 group 字段因此不会泄露任意账号所在的组,
            // 不在白名单与不存在的账号回得一模一样(2026-11-18 审计)。
            // allowed_groups, as for /positions: a login outside the whitelist (or missing)
            // is treated as no login, so the reply's group field never reveals an arbitrary
            // account's group and disallowed looks exactly like missing.
            if (login != 0)
            {
                bool allowed;
                if (!CheckReadAllowed(ctx, login, out allowed))
                    return;

                if (!allowed)
                    login = 0;
            }

            Mt5Link.SymbolSessionInfo info;
            MTRetCode res;

            if (!_link.GetSymbolSessions(symbol, login, out info, out res))
            {
                WriteError(ctx, 404, res.ToString(), "读不到该品种的交易时段(品种名是否正确?)");
                return;
            }

            JsonWriter j = new JsonWriter();
            j.BeginObject()
                .Field("ok", true)
                .Field("symbol", info.Symbol)
                .Field("group", info.Group)
                .Field("tradeMode", (uint)info.TradeMode)
                .Field("serverTime", (double)info.ServerTime)
                .Field("serverUtcOffsetSec", (double)info.ServerUtcOffsetSec)
                .Field("sessionsKnown", info.SessionsKnown)
                .Field("holiday", info.Holiday)
                .Field("openNow", info.OpenNow)
                .Field("sessionOpen", info.SessionOpen)
                .Field("nextOpenUtc", (double)info.NextOpenUtc)
                .BeginArray("sessions");

            for (int day = 0; day < 7; day++)
            {
                List<int[]> list = info.Sessions[day];

                if (list == null)
                    continue;

                foreach (int[] s in list)
                {
                    j.BeginObject()
                        .Field("day", (uint)day)
                        .Field("open", (uint)s[0])
                        .Field("close", (uint)s[1])
                     .EndObject();
                }
            }

            j.EndArray().EndObject();
            WriteJson(ctx, 200, j.ToString());
        }
    }
}
