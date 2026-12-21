//+------------------------------------------------------------------+
//| PRISMX MT5 Gateway - HTTP 服务层                                 |
//|                                                                  |
//| 对外提供 REST 接口给 FastAPI 后端调用。                          |
//|                                                                  |
//| 安全边界(重要):                                                 |
//|   1. 默认只监听 127.0.0.1,不暴露公网。                           |
//|   2. 除 /health 外,所有接口都要求 X-Gateway-Token 头。            |
//|   3. token 比较用固定时间算法,避免计时侧信道。                    |
//|   4. 交易接口会校验账号所属组在白名单内。                         |
//| 如果要让外网的后端访问,用 SSH 隧道或 WireGuard,不要直接把端口   |
//| 开到公网 —— 这个 token 等于全体客户的下单权限。                   |
//+------------------------------------------------------------------+
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using MetaQuotes.MT5CommonAPI;

namespace Prismx.Mt5Gateway
{
    internal sealed class HttpServer : IDisposable
    {
        private readonly Config _cfg;
        private readonly Mt5Link _link;
        private readonly HttpListener _listener = new HttpListener();
        private readonly byte[] _tokenBytes;
        private volatile bool _stopping;

        /// <summary>
        /// 本机 POST /admin/shutdown 鉴权通过后调用(Program 把它接到 Quit.Set)。计划任务以
        /// SYSTEM 身份、没有控制台运行,Ctrl+C 到不了,以前只能 Stop-Process -Force,
        /// 在途交易被拦腰杀掉。
        /// Invoked after an authenticated loopback POST /admin/shutdown (Program wires it
        /// to Quit.Set). The scheduled task runs as SYSTEM with no console, so Ctrl+C never
        /// arrives and stops used to be Stop-Process -Force, killing in-flight trades.
        /// </summary>
        public Action ShutdownRequested;

        /// <summary>Dispose 是否在时限内等完了全部在途请求。false 时 Program 不能再释放
        /// Mt5Link(还有请求在调 SDK),直接结束进程。
        /// Whether Dispose drained every in-flight request in time. When false Program
        /// must not dispose Mt5Link (requests may still be inside the SDK); it exits.</summary>
        public bool DrainedCleanly { get; private set; }

        // 交易幂等缓存,见 Idempotency.cs。24 小时与桥接程序的 clientOrderId 缓存对齐,
        // 也远大于后端 GATEWAY_RECONCILE_TIMEOUT(75 秒)加网络余量。
        // **落盘**:部署方式是硬杀进程,内存缓存挡不住"重启后按同一 clientOrderId 重试"。
        // Trade idempotency cache; 24h matches the bridge and dwarfs the backend's 75s
        // reconcile timeout. Persisted, because deployment force-kills this process.
        private readonly IdempotencyCache _idem =
            new IdempotencyCache(TimeSpan.FromHours(24), IdempotencyStorePath());

        /// <summary>幂等缓存的落盘位置:与 exe 同目录的 state\ 下,和 logs\ 并列。
        /// Next to the exe under state\, alongside logs\.</summary>
        private static string IdempotencyStorePath()
        {
            string baseDir = Path.GetDirectoryName(
                System.Reflection.Assembly.GetExecutingAssembly().Location);

            return Path.Combine(baseDir ?? ".", "state", "idempotency.jsonl");
        }

        public HttpServer(Config cfg, Mt5Link link)
        {
            _cfg = cfg;
            _link = link;
            _tokenBytes = Encoding.UTF8.GetBytes(cfg.ApiToken);
            _listener.Prefixes.Add(cfg.ListenPrefix);
            DrainedCleanly = true;

            // 结果未知的单子事后核对出结论时,改写幂等记录:后端拿同一个 clientOrderId
            // 再问,就拿到真实结果(见 Mt5Link.Reconcile.cs)。
            // A reconciled verdict rewrites the idempotency record, so a same-id re-ask
            // gets the real outcome (see Mt5Link.Reconcile.cs).
            _link.TradeResolved += (login, kind, clientOrderId, r) =>
                _idem.Complete(IdempotencyCache.Key(login, kind, clientOrderId), r);
        }

        /// <summary>clientOrderId 上限,与 /trade/result 一致。/ Same cap as /trade/result.</summary>
        private const int MaxClientOrderIdLength = 128;

        /// <summary>
        /// clientOrderId 超长就回 400(返回 true 表示已经回了)。它进幂等缓存的 key、落盘、
        /// 也进日志:不设上限,一个调用方就能用超长 key 把内存与磁盘撑大。
        /// Rejects an over-long clientOrderId with 400 (true = answered). It becomes
        /// part of the idempotency key, is persisted and logged; unbounded, one caller
        /// could bloat memory and disk with huge keys.
        /// </summary>
        private bool RejectBadClientOrderId(HttpListenerContext ctx, JsonObject body)
        {
            if (body.GetString("clientOrderId").Length <= MaxClientOrderIdLength)
                return false;

            WriteError(ctx, 400, "bad_request", "clientOrderId 不得超过 " + MaxClientOrderIdLength + " 个字符");
            return true;
        }

        /// <summary>
        /// 带幂等保护地执行一次交易动作。clientOrderId 为空时退回旧行为(每次都执行)。
        ///
        /// 同一个 key 已经有结果 → 原样回,response 里 replayed=true;正在执行 → 等它
        /// 完成再回同一份结果(最多等 dealer 超时再加 5 秒,覆盖"后端超时重发时上一次
        /// 还没等到回执"的窗口);等不到 → 200 + ok:false + retcode IN_PROGRESS,后端
        /// 据此不把它当拒绝,而是稍后再问一次。
        ///
        /// Runs one trade action under idempotency. Empty clientOrderId keeps the
        /// old always-execute behaviour. A completed key replays its result; an
        /// in-flight key waits (dealer timeout + 5s) for the same result; if it
        /// still isn't done the response is ok:false / IN_PROGRESS, which the
        /// backend treats as "ask again", not as a rejection.
        /// </summary>
        private void ExecuteIdempotent(HttpListenerContext ctx, ulong login, string action,
            string clientOrderId, Func<TradeResult> run)
        {
            // 整笔耗时(含等锁、取价、dealer 回执、成交确认),每笔一行日志,用来看
            // 高峰时到底慢在网关里还是慢在券商那边(dealer 那一段另有 dealerMs)。
            // Whole-trade wall time, one line per trade; the dealer leg is logged
            // separately as dealerMs, so the rest is time spent inside the gateway.
            // 上一个请求异常退出时可能留下没用掉的持仓快照,先清掉。/ Drop any leftover.
            _replyPositions = null;

            Func<TradeResult> timedRun = run;
            run = () =>
            {
                Stopwatch sw = Stopwatch.StartNew();
                TradeResult tr = timedRun();
                Log.Info("{0} 耗时 {1} 毫秒 login={2} -> {3} {4}", action, sw.ElapsedMilliseconds,
                    login, tr != null && tr.Ok ? "成功" : "失败", tr != null ? tr.Retcode : "");
                return tr;
            };

            // 没有 clientOrderId 就没有幂等保护:超时重发会真的再下一次。后端每条交易
            // 指令都带(Order.client_order_id 非空),缺了只可能是调用方的 bug,直接拒绝,
            // 什么都还没发出去。
            // Without a clientOrderId there is no idempotency and a retried request
            // would execute twice. The backend always sends one, so a missing id is a
            // caller bug: reject before anything reaches MT5.
            if (string.IsNullOrWhiteSpace(clientOrderId))
            {
                Log.Warn("{0} 缺少 clientOrderId,拒绝执行 login={1}", action, login);
                WriteError(ctx, 400, "bad_request", "clientOrderId 必填");
                return;
            }

            string key = IdempotencyCache.Key(login, action, clientOrderId);
            TradeResult existing;
            bool replayed;

            if (!_idem.TryBegin(key, _cfg.DealerTimeoutMs + 5000, out existing, out replayed))
            {
                if (existing == null)
                {
                    Log.Warn("{0} 重复请求仍在执行中 login={1} clientOrderId={2}", action, login, clientOrderId);
                    WriteTradeResult(ctx, TradeResult.Fail("IN_PROGRESS",
                        "同一 clientOrderId 的请求仍在执行,请稍后重新查询"), true);
                    return;
                }

                Log.Info("{0} 重复请求,回放缓存结果 login={1} clientOrderId={2} -> {3} {4}",
                    action, login, clientOrderId, existing.Ok ? "成功" : "失败", existing.Retcode);
                WriteTradeResult(ctx, existing, true);
                return;
            }

            TradeResult r;

            try
            {
                r = run();
            }
            catch (Exception ex)
            {
                // 记成失败而不是删条目:异常若发生在 dealer 请求发出之后,仓位可能已
                // 经开了,放重试再开一次比回"失败"危险(见 Idempotency.cs)。
                // Recorded as a failure, not dropped — see Idempotency.cs.
                // 异常原文只进日志,不进回给调用方(也会被回放)的结果。
                // The exception text goes to the log only, not into the (replayable) result.
                Log.Error("{0} 执行异常 login={1} clientOrderId={2}:{3}", action, login, clientOrderId, ex);
                _idem.Complete(key, TradeResult.Fail("exception",
                    "网关内部错误,结果未知,请按 clientOrderId 查询 / internal gateway error, outcome unknown"));
                throw;
            }

            _idem.Complete(key, r);
            WriteTradeResult(ctx, r, false);
        }

        /// <summary>在途请求的名额。/health 不占名额。
        /// Slots for in-flight requests; /health never takes one.</summary>
        private SemaphoreSlim _slots;

        /// <summary>因查询通道全忙而回 503 read_busy 的次数(进程内累计),/health 暴露。
        /// Count of read_busy 503s since start, exposed on /health.</summary>
        private int _readBusyCount;

        public void Start()
        {
            _slots = new SemaphoreSlim(_cfg.HttpMaxConcurrent, _cfg.HttpMaxConcurrent);

            // 线程池默认按每秒一两条的速度慢慢加线程。在途请求大多是在睡着等 dealer
            // 回执,一波行情同时进来几十笔时,慢速扩容本身就会变成排队。所以把下限直接
            // 抬到并发上限:这些线程平时不存在,要用时立刻有。
            // The pool normally grows by a thread or two per second; with most requests
            // asleep on the dealer, a burst would queue on that ramp. Raise the floor to
            // the cap so threads are there the moment they're needed.
            int minWorker, minIo;
            ThreadPool.GetMinThreads(out minWorker, out minIo);
            ThreadPool.SetMinThreads(Math.Max(minWorker, _cfg.HttpMaxConcurrent + _cfg.HttpThreads), minIo);

            _listener.Start();
            Log.Info("HTTP 服务已启动:{0}(接收线程 {1},并发上限 {2})",
                _cfg.ListenPrefix, _cfg.HttpThreads, _cfg.HttpMaxConcurrent);

            // 这些线程只 accept:接到请求就交给线程池,自己马上回去接下一个。以前每条线程
            // 要把一个请求处理完(最坏等 dealer 60 秒)才回来,线程数就是并发上限。
            // These threads only accept and hand off; they used to serve each request to
            // completion (up to the 60s dealer wait), which made their count the ceiling.
            for (int i = 0; i < _cfg.HttpThreads; i++)
            {
                Thread t = new Thread(AcceptLoop);
                t.IsBackground = true;
                t.Name = "http-accept-" + i;
                t.Start();
            }
        }

        private void AcceptLoop()
        {
            // 连续接收失败的次数。listener 进入持续报错状态(不是停止)时,以前这里是
            // 无退避的 continue——HttpThreads(默认 16)条线程一起空转把 CPU 打满,
            // 而且一条日志都不留。现在按次数线性退避到 1 秒,并在第 1 次和之后每
            // 100 次记一条错误。
            // Consecutive accept failures. When the listener is in a persistent error
            // state (not stopping) this used to `continue` with no back-off, so all
            // HttpThreads (16 by default) spun the CPU flat out and logged nothing.
            // Now back off linearly up to 1s and log the 1st and every 100th failure.
            int consecutiveErrors = 0;

            while (!_stopping)
            {
                HttpListenerContext ctx;

                try
                {
                    ctx = _listener.GetContext();
                    consecutiveErrors = 0;
                }
                catch (Exception ex)
                {
                    if (_stopping)
                        break;

                    consecutiveErrors++;
                    if (consecutiveErrors == 1 || consecutiveErrors % 100 == 0)
                        Log.Error("接收连接失败(连续 {0} 次):{1}", consecutiveErrors, ex.Message);

                    Thread.Sleep(Math.Min(1000, 50 * consecutiveErrors));
                    continue;
                }

                // 接收线程上的一切都要兜住:这是普通线程,异常漏出去就是整个进程退出,
                // 而这里还在鉴权之前——一个畸形请求就能把网关打挂。
                // Everything on the accept thread is guarded: it's a plain thread, so an
                // escaping exception ends the process, and this runs before auth.
                try
                {
                    // /health 就地回答,不占名额也不进线程池:网关再忙,监控也要能立刻
                    // 得到答复,否则会被误判成失联而去重启。
                    // /health is answered inline, outside the slots and the pool, so a
                    // busy gateway never looks dead to monitoring.
                    if (IsHealth(ctx))
                    {
                        Serve(ctx);
                        continue;
                    }

                    // 接收线程从不等名额,接到就派出去、马上回去接下一个。等名额的是
                    // 派出去的那个工作项——否则名额满时接收线程全堵在这里,连 /health
                    // 都没人去接。
                    // The acceptor never waits for a slot; the work item does. Otherwise a
                    // full house parks every acceptor here and nobody picks up /health.
                    ThreadPool.QueueUserWorkItem(ServeQueued, ctx);
                }
                catch (Exception ex)
                {
                    Log.Error("接收后处理异常:{0}", ex.Message);

                    try { ctx.Response.Abort(); }
                    catch { }
                }
            }
        }

        /// <summary>排队等名额的上限。到点还没轮到就回 503,让后端按"未执行"处理重试,
        /// 而不是无限期挂着。此时请求还没碰 MT5,回 503 是安全的。
        /// How long a queued request waits for a slot before a 503. Nothing has touched
        /// MT5 yet, so the 503 is safe.</summary>
        private const int SlotWaitMs = 30000;

        private static bool IsLiveReadPath(string path)
        {
            switch (path)
            {
                case "/verify":
                case "/account":
                case "/diag/account":
                case "/positions":
                case "/orders":
                case "/deals":
                case "/symbol-sessions":
                case "/positions-batch":
                case "/accounts-batch":
                case "/deals-batch":
                    return true;
                default:
                    return false;
            }
        }

        private static bool IsHealth(HttpListenerContext ctx)
        {
            Uri url = ctx.Request.Url;
            if (url == null)
                return false;

            string path = (url.AbsolutePath ?? "").TrimEnd('/');
            return path.Equals("/health", StringComparison.OrdinalIgnoreCase);
        }

        private void ServeQueued(object state)
        {
            HttpListenerContext ctx = (HttpListenerContext)state;

            if (!_slots.Wait(SlotWaitMs))
            {
                Log.Warn("并发已满 {0} 秒仍未轮到,回 503", SlotWaitMs / 1000);

                try { WriteError(ctx, 503, "busy", "网关繁忙,本次请求未执行,请稍后重试"); }
                catch { }
                return;
            }

            try
            {
                // 正在停止:拿到名额也不执行。这样 Dispose 收名额时不会再有新活插进来。
                // Stopping: refuse even with a slot, so nothing new starts while Dispose drains.
                if (_stopping && !IsHealth(ctx))
                {
                    try { WriteShuttingDown(ctx); }
                    catch { }
                    return;
                }

                Serve(ctx);
            }
            finally
            {
                _slots.Release();
            }
        }

        private static void WriteShuttingDown(HttpListenerContext ctx)
        {
            WriteError(ctx, 503, "shutting_down", "网关正在停止,本次请求未执行,请稍后重试");
        }

        private void Serve(HttpListenerContext ctx)
        {
            try
            {
                Handle(ctx);
            }
            catch (Exception ex)
            {
                // 异常详情只写日志;回给调用方的是固定文案,不泄露内部路径/SDK 信息。
                // Details go to the log only; the client gets a fixed message, so nothing
                // about internals (paths, SDK state) leaks.
                Log.Error("处理请求异常:{0}", ex);

                try
                {
                    WriteError(ctx, 500, "internal_error", "网关内部错误 / internal error");
                }
                catch
                {
                    // 连接可能已断,忽略
                }
            }
        }

        private void Handle(HttpListenerContext ctx)
        {
            string path = (ctx.Request.Url.AbsolutePath ?? "").TrimEnd('/').ToLowerInvariant();
            string method = ctx.Request.HttpMethod.ToUpperInvariant();

            if (path.Length == 0)
                path = "/";

            // /health 不鉴权:供监控探活。只暴露连接状态,不含敏感信息。
            if (path == "/health")
            {
                JsonWriter j = new JsonWriter();
                j.BeginObject()
                    .Field("ok", true)
                    .Field("mt5Connected", _link.IsConnected)
                    // false = 连接正常但代客下单拿不到成交回执。与 mt5Connected 分开
                    // 报,是因为这两件事会独立失效:重连之后 DealerStart 可能失败而连接
                    // 本身完好,此时查持仓/查余额照常可用、只有下单不行。
                    // false = connected but orders get no confirmation. Reported apart
                    // from mt5Connected because the two fail independently.
                    .Field("dealerActive", _link.IsDealerActive)
                    .Field("positionSubscribed", _link.PositionSubscribed)
                    .Field("positionEventBacklog", (uint)_link.PositionEventBacklog)
                    // 成交订阅：后端据此决定平仓兜底扫描用 3 秒还是 15 秒。
                    // false 不是故障，只是退回改造前的纯轮询节奏。
                    // Deal subscription: the backend picks a 3s or 15s fallback scan
                    // from this. False isn't a fault — it's the pre-change polling pace.
                    .Field("dealSubscribed", _link.DealSubscribed)
                    .Field("dealEventBacklog", (uint)_link.DealEventBacklog)
                    // 服务器推过来的持仓 UPDATE 事件数。平仓/改单先读本地 pump 快照,
                    // 这个数一直是 0 就说明快照跟不上部分平仓/改 SL·TP,只能靠手数被拒后
                    // 的服务器重读兜底(见 Mt5Link.ClosePosition)。
                    // Count of position UPDATE events pushed by the server. Close/modify
                    // read the local pump snapshot first; a permanent 0 here means the
                    // snapshot cannot track partial closes / SL·TP edits and the
                    // server-reread fallback in ClosePosition is what keeps closes working.
                    .Field("positionUpdateEvents", (uint)_link.PositionUpdateEvents)
                    // 自愈用的两个计时:全局锁多久没拿到、连续多久不能交易。到阈值
                    // (锁:普通操作 gate_stuck_exit_sec 默认 20 秒、重连类慢操作 180 秒;不能交易 15 分钟)
                    // 网关会自己退出重启,见 Mt5Link.CheckSelfHeal。
                    // Self-heal timers; past the limit (lock: gate_stuck_exit_sec, 20s by default, or
                    // 180s for slow reconnect-type holders; 15min unable to trade) the gateway restarts itself.
                    .Field("gateBlockedSec", (uint)_link.GateBlockedSec)
                    .Field("degradedSec", (uint)_link.DegradedSec)
                    // 查询通道:配了几条、连上几条。连上的少于配置的,查询部分回到了交易连接上。
                    // Query channels configured / connected; fewer connected means some
                    // queries are back on the trading link.
                    .Field("readChannels", (uint)_link.ReadChannelsConfigured)
                    .Field("readChannelsConnected", (uint)_link.ReadChannelsConnected)
                    // 累计因查询通道全忙回过多少次 503 read_busy(读接口不再溢到交易连接)。
                    // Total read_busy 503s (reads no longer spill onto the trading link).
                    .Field("readBusyCount", (uint)Thread.VolatileRead(ref _readBusyCount))
                    // 接入服务器自动切换:名单、每条连接此刻连在哪台、累计切换次数(见 ServerPool.cs)。
                    // Access-server failover: list, where each connection is, switch count.
                    .With(_link.WriteAccessServers)
                    // 支持 /positions-batch、/accounts-batch、/deals-batch 与 GET /trade/result。
                    // 后端据此决定是否走批量;旧网关没有这个字段 = 不支持。
                    // Supports the batch read endpoints and GET /trade/result; absent on old builds.
                    .Field("batchSupported", true)
                    // 挂单订阅验证(只计数):券商推不推挂单 UPDATE、本地 pump 与 /orders 服务器
                    // 结果是否一致。ordersSetMismatch/ordersFieldMismatch 长期为 0 且
                    // ordersCompared 足够大,才有理由把 /orders 改走本地。
                    // Pending-order validation (counting only): does the broker push order
                    // UPDATE, and does the local pump match the /orders server result.
                    .Field("orderSubscribed", _link.OrderSubscribed)
                    .Field("orderAddEvents", (uint)_link.OrderAddEvents)
                    .Field("orderUpdateEvents", (uint)_link.OrderUpdateEvents)
                    .Field("orderDeleteEvents", (uint)_link.OrderDeleteEvents)
                    .Field("ordersCompared", (uint)_link.OrdersCompared)
                    .Field("ordersSetMismatch", (uint)_link.OrdersSetMismatch)
                    .Field("ordersFieldMismatch", (uint)_link.OrdersFieldMismatch);

                // 下单路径(2026-11-11):四档状态、耗时分位、锁占用、在途数、核对、镜像。
                // 必须写在顶层对象**里面**,EndObject 放在它之后——先关对象再写会产出非法
                // JSON,后端探活解析失败,所有网关账户被判离线(2026-11-11 事故)。
                // Order path (2026-11-11). Must be written inside the top-level object,
                // before EndObject: closing first produced invalid JSON, the backend's
                // liveness probe failed to parse it and every gateway account showed offline.
                _link.DescribeOrderPath(j);
                j.EndObject();
                // 这里刻意不报 server 与 managerLogin。/health 是唯一不鉴权的接口,
                // 而那两个字段恰好是攻击 manager 账号所需的两个前提(接入地址 + 登录号),
                // 等于把侦察素材白送给任何能连到端口的人。运维要查这两项,看启动日志
                // (Program.cs 的 selftest)或 gateway.ini 本身,不必走公开接口。
                // Deliberately omits server and managerLogin: /health is the one
                // unauthenticated endpoint, and those two fields are exactly the
                // prerequisites for attacking the manager account (endpoint + login).
                // Ops can read both from the startup log or gateway.ini instead.

                WriteJson(ctx, 200, j.ToString());
                return;
            }

            // 正在停止:/health 之外一律不接新活(在途的照常做完)。
            // Stopping: take no new work besides /health (in-flight requests finish).
            if (_stopping)
            {
                WriteShuttingDown(ctx);
                return;
            }

            // 优雅停止,只认本机回环 + 同一个 token。排在 IP 白名单之前:白名单里通常
            // 只有后端地址,没有 127.0.0.1;而回环这一条本身就比白名单更严。
            // Graceful stop: loopback only, plus the same token. Checked before the IP
            // allowlist, which usually lists only the backend; loopback is stricter anyway.
            if (path == "/admin/shutdown")
            {
                HandleAdminShutdown(ctx, method, path);
                return;
            }

            // 来源 IP 白名单(配了才生效)。排在 token 校验之前:不在白名单里的来源
            // 连"试 token"的机会都不该有。/health 不受限,监控探活可能来自别处。
            // Source-IP allowlist, checked before the token so a disallowed source
            // never gets to guess it. /health is exempt so probes still work.
            if (!_cfg.IsIpAllowed(RemoteIp(ctx)))
            {
                Log.Warn("来源 IP 不在白名单:{0} {1} 来自 {2}", method, path, RemoteIp(ctx));
                WriteError(ctx, 403, "forbidden", "来源地址不被允许");
                return;
            }

            if (!CheckAuth(ctx, method, path))
                return;

            // 请求体上限。HttpListener 自己不限制,而 ReadBody 会把整个 body 读进内存、
            // JsonObject.Parse 再复制一份——一次大 POST 就能把进程 OOM,而这个进程一崩,
            // 全体 Gateway 直连用户同时掉线。真实请求都是几百字节量级。
            // HttpListener imposes no limit and ReadBody buffers the whole body; one
            // large POST could OOM the process and drop every direct-connect user at
            // once. Real requests are a few hundred bytes.
            if (ctx.Request.ContentLength64 > MaxRequestBodyBytes)
            {
                Log.Warn("请求体过大已拒绝:{0} {1} {2} 字节 来自 {3}",
                    method, path, ctx.Request.ContentLength64, RemoteIp(ctx));

                WriteError(ctx, 413, "payload_too_large",
                    "请求体超过 " + MaxRequestBodyBytes + " 字节上限");
                return;
            }

            // 断线时读接口不再拿本地缓存冒充实时数据。持仓/资金/挂单/成交在断线后
            // 仍能从 pump 缓存读出来,原来照样回 ok,后端就把断线前的旧余额旧持仓当
            // 成最新的推给用户。现在回 503:后端对读失败本来就是"保留上一次、不覆盖"。
            // 事件队列(/position-events、/deal-events)不在此列,那是取走已收到的事件。
            // While disconnected, reads stop passing the local cache off as live data.
            // The pump cache still answers after a drop, and used to return ok, so the
            // backend pushed pre-drop balances and positions as current. 503 instead —
            // the backend already keeps its last snapshot on a failed read. The event
            // queues are exempt: they hand over events already received.
            if (!_link.IsConnected && IsLiveReadPath(path))
            {
                WriteError(ctx, 503, "mt5_disconnected", "与 MT5 的连接已断开,数据暂不可用");
                return;
            }

            switch (path)
            {
                case "/verify":
                    RequirePost(ctx, method, HandleVerify);
                    return;
                case "/account":
                    RequirePost(ctx, method, HandleAccount);
                    return;
                case "/diag/account":
                    RequirePost(ctx, method, HandleDiagAccount);
                    return;
                case "/positions":
                    RequirePost(ctx, method, HandlePositions);
                    return;
                case "/positions-batch":
                    RequirePost(ctx, method, HandlePositionsBatch);
                    return;
                case "/accounts-batch":
                    RequirePost(ctx, method, HandleAccountsBatch);
                    return;
                case "/deals-batch":
                    RequirePost(ctx, method, HandleDealsBatch);
                    return;
                case "/trade/result":
                    HandleTradeResult(ctx, method);
                    return;
                case "/position-events":
                    HandlePositionEvents(ctx, method);
                    return;
                case "/events":
                    HandleEvents(ctx, method);
                    return;
                case "/orders":
                    RequirePost(ctx, method, HandleOrders);
                    return;
                case "/deals":
                    RequirePost(ctx, method, HandleDeals);
                    return;
                case "/deal-events":
                    HandleDealEvents(ctx, method);
                    return;
                case "/symbol-sessions":
                    RequirePost(ctx, method, HandleSymbolSessions);
                    return;
                case "/trade/open":
                    RequirePost(ctx, method, HandleOpen);
                    return;
                case "/trade/close":
                    RequirePost(ctx, method, HandleClose);
                    return;
                case "/trade/modify":
                    RequirePost(ctx, method, HandleModify);
                    return;
                case "/trade/pending":
                    RequirePost(ctx, method, HandlePending);
                    return;
                case "/trade/cancel":
                    RequirePost(ctx, method, HandleCancel);
                    return;
                case "/trade/modify-pending":
                    RequirePost(ctx, method, HandleModifyPending);
                    return;
                case "/admin/reconnect":
                    RequirePost(ctx, method, HandleAdminReconnect);
                    return;
                default:
                    WriteError(ctx, 404, "not_found", "未知接口:" + path);
                    return;
            }
        }

        /// <summary>
        /// POST /admin/shutdown:只接受来自 127.0.0.1 / ::1 的请求,且要带正确的 token。
        /// 回 202 后:立刻不再接新请求(回 503 shutting_down),Program 随即走 Dispose——
        /// 等在途请求做完(最多 dealer 超时 + 10 秒)再关 listener、释放 Mt5Link、退出。
        /// install-service.ps1 / restart-gateway.ps1 停止时先调它,等进程自己退出,
        /// 超时才 Stop-Process -Force。
        /// POST /admin/shutdown: loopback (127.0.0.1 / ::1) only, with the right token.
        /// After the 202 no new requests are taken (503 shutting_down) and Program runs
        /// Dispose: drain in-flight requests (up to dealer timeout + 10s), then close the
        /// listener, dispose Mt5Link and exit. The ps1 stop paths call this first and only
        /// fall back to Stop-Process -Force on timeout.
        /// </summary>
        private void HandleAdminShutdown(HttpListenerContext ctx, string method, string path)
        {
            if (!IsLoopback(ctx))
            {
                Log.Warn("拒绝非本机的停止请求:来自 {0}", RemoteIp(ctx));
                WriteError(ctx, 403, "forbidden", "来源地址不被允许");
                return;
            }

            if (!CheckAuth(ctx, method, path))
                return;

            if (method != "POST")
            {
                WriteError(ctx, 405, "method_not_allowed", "只接受 POST");
                return;
            }

            Action cb = ShutdownRequested;
            if (cb == null)
            {
                WriteError(ctx, 501, "not_supported", "当前运行模式不支持远程停止");
                return;
            }

            // 先置标志,本请求之后进来的一律 503;回完 202 再通知 Program。
            // Raise the flag first so anything after this gets 503; notify Program after the 202.
            _stopping = true;
            int inflight = _link.TradesInflight;
            Log.Warn("收到本机停止请求:不再接新请求,等在途请求完成后退出(交易在途 {0})", inflight);

            JsonWriter j = new JsonWriter();
            j.BeginObject()
                .Field("ok", true)
                .Field("stopping", true)
                .Field("tradesInflight", (uint)Math.Max(0, inflight))
                .Field("drainTimeoutMs", (uint)Math.Max(0, _cfg.DealerTimeoutMs + 10000))
             .EndObject();
            WriteJson(ctx, 202, j.ToString());

            try { cb(); }
            catch (Exception ex) { Log.Error("触发停止失败:{0}", ex.Message); }
        }

        private static bool IsLoopback(HttpListenerContext ctx)
        {
            try
            {
                IPEndPoint ep = ctx.Request.RemoteEndPoint;
                if (ep == null || ep.Address == null)
                    return false;

                IPAddress a = ep.Address;
                if (a.IsIPv4MappedToIPv6)
                    a = a.MapToIPv4();

                return IPAddress.IsLoopback(a);
            }
            catch (Exception)
            {
                return false;
            }
        }

        // ---- 鉴权失败退避 / auth-failure back-off ----
        //
        // 按来源 IP 计数:窗口内失败满 AuthFailThreshold 次就封这个 IP 一段时间,期间
        // 连对的 token 也不看,直接 429(不给试探机会)。每多一轮再失败,封禁时长翻倍,
        // 封顶 AuthBlockMaxMs。成功一次清零。条目超过上限时顺手清掉久未出错的。
        // Per source IP: AuthFailThreshold failures inside the window block that IP for a
        // while; during the block even a correct token is not checked (429, no oracle).
        // Each further round doubles the block up to AuthBlockMaxMs. Success resets it.
        // Stale entries are swept when the table grows past its cap.
        private sealed class AuthFailState
        {
            public int Count;
            public int Rounds;
            public int FirstAt;
            public int LastAt;
            public int BlockedUntil;
            public bool Blocked;
        }

        private const int AuthFailThreshold = 20;
        private const int AuthFailWindowMs = 5 * 60 * 1000;
        private const int AuthBlockBaseMs = 60 * 1000;
        private const int AuthBlockMaxMs = 15 * 60 * 1000;
        private const int AuthFailTableCap = 4096;

        private readonly Dictionary<string, AuthFailState> _authFails =
            new Dictionary<string, AuthFailState>(StringComparer.Ordinal);

        private int _authBlockedCount;

        /// <summary>鉴权(带退避)。返回 false 表示已经回了 401/429。
        /// Auth with back-off; false means a 401/429 was already written.</summary>
        private bool CheckAuth(HttpListenerContext ctx, string method, string path)
        {
            string ip = RemoteIp(ctx);
            int now = Environment.TickCount;

            lock (_authFails)
            {
                AuthFailState st;
                if (_authFails.TryGetValue(ip, out st) && st.Blocked)
                {
                    if (unchecked(st.BlockedUntil - now) > 0)
                    {
                        Interlocked.Increment(ref _authBlockedCount);
                        WriteError(ctx, 429, "too_many_auth_failures", "鉴权失败次数过多,请稍后再试");
                        return false;
                    }

                    st.Blocked = false;
                    st.Count = 0;
                    st.FirstAt = now;
                }
            }

            if (Authorized(ctx))
            {
                lock (_authFails)
                    _authFails.Remove(ip);
                return true;
            }

            bool nowBlocked = false;
            int blockMs = 0;

            lock (_authFails)
            {
                AuthFailState st;
                if (!_authFails.TryGetValue(ip, out st))
                {
                    if (_authFails.Count >= AuthFailTableCap)
                        SweepAuthFailsLocked(now);

                    st = new AuthFailState { FirstAt = now };
                    _authFails[ip] = st;
                }

                // 窗口过了就重新计数。/ Restart the count once the window has passed.
                int sinceFirst = unchecked(now - st.FirstAt);
                if (sinceFirst < 0 || sinceFirst > AuthFailWindowMs)
                {
                    st.Count = 0;
                    st.FirstAt = now;
                }

                st.Count++;
                st.LastAt = now;

                if (st.Count >= AuthFailThreshold)
                {
                    int shift = Math.Min(st.Rounds, 4);
                    blockMs = Math.Min(AuthBlockMaxMs, AuthBlockBaseMs << shift);
                    st.Rounds++;
                    st.Blocked = true;
                    st.BlockedUntil = unchecked(now + blockMs);
                    nowBlocked = true;
                }
            }

            Log.Warn("鉴权失败:{0} {1} 来自 {2}", method, path, ip);
            if (nowBlocked)
                Log.Warn("来源 {0} 鉴权连续失败,封禁 {1} 秒", ip, blockMs / 1000);

            WriteError(ctx, 401, "unauthorized", "缺少或错误的 X-Gateway-Token");
            return false;
        }

        private void SweepAuthFailsLocked(int now)
        {
            List<string> stale = new List<string>();
            foreach (KeyValuePair<string, AuthFailState> kv in _authFails)
            {
                AuthFailState st = kv.Value;
                bool blockOver = !st.Blocked || unchecked(st.BlockedUntil - now) <= 0;
                int idle = unchecked(now - st.LastAt);
                if (blockOver && (idle < 0 || idle > AuthFailWindowMs))
                    stale.Add(kv.Key);
            }

            foreach (string k in stale)
                _authFails.Remove(k);

            // 还是满:全是近期活跃的,清空也比无限增长强(最坏让攻击者少挨一轮封禁)。
            // Still full: all recent; clearing beats unbounded growth.
            if (_authFails.Count >= AuthFailTableCap)
                _authFails.Clear();
        }

        /// <summary>
        /// 管理后台「重连 MT5」:不重启进程,只把与券商的连接断开重连(由 watchdog 线程
        /// 在 1 秒内执行)。重连期间下单回"重连中"、什么都没发出去,与平时断线一致。
        /// accepted=false 表示本来就没连上、重连已经在进行,这次请求什么也没做。
        /// Admin "reconnect MT5": drop and re-establish the broker link without
        /// restarting the process. accepted=false: already disconnected, nothing done.
        /// </summary>
        private void HandleAdminReconnect(HttpListenerContext ctx, JsonObject body)
        {
            bool accepted = _link.RequestReconnect();
            Log.Warn("收到管理后台重连请求(来自 {0}):{1}", RemoteIp(ctx),
                accepted ? "已安排" : "当前未连接,重连本已在进行");
            JsonWriter j = new JsonWriter();
            j.BeginObject().Field("ok", true).Field("accepted", accepted).EndObject();
            WriteJson(ctx, 200, j.ToString());
        }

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

            JsonWriter j = new JsonWriter();
            j.BeginObject()
                .Field("ok", true)
                .Field("subscribed", _link.PositionSubscribed)
                .BeginArray("events");

            foreach (PositionEvent e in events)
            {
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
            System.Collections.Generic.List<string> events =
                _link.Events.Read(cursor, max, wait, out head, out resync);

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

            JsonWriter j = new JsonWriter();
            j.BeginObject()
                .Field("ok", true)
                .Field("subscribed", _link.DealSubscribed)
                .BeginArray("events");

            foreach (DealEvent e in events)
            {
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
        //| POST /trade/close  平仓(volume 省略或 0 = 全平)                 |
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

            if (RejectBadClientOrderId(ctx, body))
                return;

            if (RejectWhileLinkDown(ctx, login, "close", body.GetString("clientOrderId")))
                return;

            // 已知 key 先回放,再查账号(见 ReplayIfCompleted)。/ Replay known keys before the account check.
            if (ReplayIfCompleted(ctx, login, "close", body.GetString("clientOrderId")))
                return;

            if (!EnsureTradableAccount(ctx, login))
                return;

            double closeVolume = body.GetDouble("volume");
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

        //+------------------------------------------------------------------+
        //| 鉴权:固定时间比较,避免用字符串相等泄漏 token 前缀               |
        //+------------------------------------------------------------------+
        private bool Authorized(HttpListenerContext ctx)
        {
            string provided = ctx.Request.Headers["X-Gateway-Token"];
            if (string.IsNullOrEmpty(provided))
                return false;

            byte[] given = Encoding.UTF8.GetBytes(provided);

            if (given.Length != _tokenBytes.Length)
                return false;

            int diff = 0;
            for (int i = 0; i < given.Length; i++)
                diff |= given[i] ^ _tokenBytes[i];

            return diff == 0;
        }

        /// <summary>
        /// Unix 秒时间戳转成 JSON 能写的无符号数。负值与 0 一律归零。
        ///
        /// MT5 的时间字段是 int64,理论上可以是负数(1970 之前)或 0(没填)。
        /// JsonWriter 只有 ulong 重载,直接强转会把负数变成天文数字,后端拿它当
        /// "密码改过了"就会误撤销绑定。归零则落进后端的"没有信号"分支,不撤销。
        ///
        /// Unix seconds to a JSON-writable unsigned value; negatives and 0 both
        /// become 0. MT5 time fields are int64 and may be 0 (unset). JsonWriter
        /// only has a ulong overload, and casting a negative would produce an
        /// astronomical number that the backend would read as "password changed"
        /// and wrongly revoke the binding. 0 lands in its "no signal" branch.
        /// </summary>
        private static ulong UnixSeconds(long value)
        {
            return value > 0 ? (ulong)value : 0UL;
        }

        /// <summary>请求体上限(字节)。真实请求是几百字节量级,64 KB 留了两个数量级余量。
        /// Request body cap; real requests are a few hundred bytes.</summary>
        private const int MaxRequestBodyBytes = 64 * 1024;

        /// <summary>调用方 IP。取不到时返回空串(会被白名单当成不允许)。
        /// The caller's IP; "" when unavailable, which the allowlist treats as denied.</summary>
        private static string RemoteIp(HttpListenerContext ctx)
        {
            try
            {
                System.Net.IPEndPoint ep = ctx.Request.RemoteEndPoint;
                return ep == null || ep.Address == null ? "" : ep.Address.ToString();
            }
            catch (Exception)
            {
                return "";
            }
        }

        private static string ReadBody(HttpListenerContext ctx)
        {
            using (Stream s = ctx.Request.InputStream)
            using (StreamReader reader = new StreamReader(s, Encoding.UTF8))
            {
                // 即使 Content-Length 说得小(或分块传输时压根没有这个头),也只读到
                // 上限为止:上面那次 ContentLength64 检查挡不住撒谎的头。
                // Even with a small (or absent, on chunked transfers) Content-Length,
                // read no more than the cap: that header can lie.
                //
                // 缓冲区从小开始、不够再翻倍。以前每个请求一上来就分配 64K 字符(128KB,
                // 落在大对象堆上),而真实请求只有几百字节——几百笔并发时就是频繁的完整
                // GC 停顿,所有请求一起卡一下。
                // Start small and double as needed. Each request used to allocate 64K
                // chars (128KB, on the large object heap) for a few hundred bytes, which
                // under hundreds of concurrent requests meant frequent full-GC pauses.
                char[] buf = new char[1024];
                int total = 0;

                while (true)
                {
                    if (total == buf.Length)
                    {
                        if (buf.Length > MaxRequestBodyBytes)
                            break;

                        Array.Resize(ref buf, Math.Min(buf.Length * 2, MaxRequestBodyBytes + 1));
                    }

                    int n = reader.Read(buf, total, buf.Length - total);

                    if (n <= 0)
                        break;

                    total += n;
                }

                if (total > MaxRequestBodyBytes)
                    throw new FormatException("请求体超过 " + MaxRequestBodyBytes + " 字节上限");

                return new string(buf, 0, total);
            }
        }

        private static void WriteJson(HttpListenerContext ctx, int status, string json)
        {
            byte[] buffer = Encoding.UTF8.GetBytes(json);

            ctx.Response.StatusCode = status;
            ctx.Response.ContentType = "application/json; charset=utf-8";
            ctx.Response.ContentLength64 = buffer.Length;
            ctx.Response.OutputStream.Write(buffer, 0, buffer.Length);
            ctx.Response.OutputStream.Close();
        }

        private static void WriteError(HttpListenerContext ctx, int status,
            string code, string message)
        {
            JsonWriter j = new JsonWriter();
            j.BeginObject()
                .Field("ok", false)
                .Field("error", code)
                .Field("message", message)
             .EndObject();

            WriteJson(ctx, status, j.ToString());
        }

        public void Dispose()
        {
            // 第一步:不再接新活。置 _stopping 后,接收线程照样把连接派出去,但 Handle /
            // ServeQueued 一律回 503 shutting_down(什么都没执行),/health 仍然回答。
            // 这里刻意**不**先 _listener.Stop():HttpListener.Stop 会中止所有未完成的
            // 请求,在途交易的回执就写不回去了(单子可能已成交,调用方却只看到断连)。
            // Step 1: take no new work. With _stopping set the acceptors still hand off, but
            // Handle/ServeQueued answer 503 shutting_down (nothing executed); /health still
            // answers. The listener is deliberately NOT stopped first: HttpListener.Stop
            // aborts every outstanding request, so in-flight trades could no longer send
            // their answer (the order may have filled while the caller sees a dropped link).
            _stopping = true;

            // 第二步:等在途请求做完。紧接着 Program 会释放 Mt5Link(销毁 SDK 对象),还在
            // 跑的请求若这时调进 SDK,就是访问已释放的原生对象——catch 不住的崩溃。
            // 把名额全部收回来就说明没有在途请求了;最多等一次 dealer 超时再加余量。
            // Step 2: drain. Program disposes Mt5Link next, and a request still calling into
            // the SDK then touches freed native objects — an uncatchable crash. Holding every
            // slot means nothing is in flight.
            if (_slots != null)
            {
                int deadline = unchecked(Environment.TickCount + _cfg.DealerTimeoutMs + 10000);
                int drained = 0;

                while (drained < _cfg.HttpMaxConcurrent)
                {
                    int left = unchecked(deadline - Environment.TickCount);
                    if (left <= 0 || !_slots.Wait(left))
                        break;
                    drained++;
                }

                if (drained < _cfg.HttpMaxConcurrent)
                {
                    // 没等完:Program 看到这个就不再释放 Mt5Link,直接结束进程。
                    // Not drained: Program then skips disposing Mt5Link and exits.
                    DrainedCleanly = false;
                    Log.Warn("关闭时仍有 {0} 个请求未完成", _cfg.HttpMaxConcurrent - drained);
                }
            }

            // 第三步:关 listener。/ Step 3: close the listener.
            try
            {
                _listener.Stop();
                _listener.Close();
            }
            catch
            {
                // 关闭期异常无意义
            }
        }
    }
}
