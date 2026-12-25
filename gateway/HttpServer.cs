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
using System.IO;
using System.Net;
using System.Text;
using System.Threading;

namespace Prismx.Mt5Gateway
{
    internal sealed partial class HttpServer : IDisposable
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
                        Serve(ctx, false);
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

            // 先验来源和 token 再排名额:没有密钥的请求不能占住下单平仓的位置。
            // 这里是线程池线程,异常漏出去会让整个进程退出,所以整段兜住。
            // Source and token before the slot, so unauthenticated requests never hold one.
            // An exception escaping a pool thread ends the process, hence the catch.
            try
            {
                if (!Admit(ctx))
                    return;
            }
            catch (Exception ex)
            {
                Log.Error("鉴权阶段异常:{0}", ex.Message);

                try { WriteError(ctx, 500, "internal_error", "网关内部错误 / internal error"); }
                catch { }
                return;
            }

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

                Serve(ctx, true);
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

        /// <summary>
        /// 来源与 token 检查。返回 false 表示已经回了 403/401/429。
        /// Source and token checks; false means a 403/401/429 was already written.
        /// </summary>
        private bool Admit(HttpListenerContext ctx)
        {
            string path = RequestPath(ctx);
            string method = ctx.Request.HttpMethod.ToUpperInvariant();

            // 优雅停止,只认本机回环 + 同一个 token。排在 IP 白名单之前:白名单里通常
            // 只有后端地址,没有 127.0.0.1;而回环这一条本身就比白名单更严。
            // Graceful stop: loopback only, plus the same token. Checked before the IP
            // allowlist, which usually lists only the backend; loopback is stricter anyway.
            if (path == "/admin/shutdown")
            {
                if (!IsLoopback(ctx))
                {
                    Log.Warn("拒绝非本机的停止请求:来自 {0}", RemoteIp(ctx));
                    WriteError(ctx, 403, "forbidden", "来源地址不被允许");
                    return false;
                }

                return CheckAuth(ctx, method, path);
            }

            // 来源 IP 白名单(配了才生效)。排在 token 校验之前:不在白名单里的来源
            // 连"试 token"的机会都不该有。/health 不受限,监控探活可能来自别处。
            // Source-IP allowlist, checked before the token so a disallowed source
            // never gets to guess it. /health is exempt so probes still work.
            if (!_cfg.IsIpAllowed(RemoteIp(ctx)))
            {
                Log.Warn("来源 IP 不在白名单:{0} {1} 来自 {2}", method, path, RemoteIp(ctx));
                WriteError(ctx, 403, "forbidden", "来源地址不被允许");
                return false;
            }

            return CheckAuth(ctx, method, path);
        }

        private static string RequestPath(HttpListenerContext ctx)
        {
            string path = (ctx.Request.Url.AbsolutePath ?? "").TrimEnd('/').ToLowerInvariant();
            return path.Length == 0 ? "/" : path;
        }

        /// <param name="admitted">已过 Admit。false 时只答 /health。/ Passed Admit; otherwise only /health is served.</param>
        private void Serve(HttpListenerContext ctx, bool admitted)
        {
            try
            {
                Handle(ctx, admitted);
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

        private void Handle(HttpListenerContext ctx, bool admitted)
        {
            string path = RequestPath(ctx);
            string method = ctx.Request.HttpMethod.ToUpperInvariant();

            // /health 不鉴权:供监控探活。只暴露连接状态,不含敏感信息;带对 token 才多给明细。
            // /health needs no auth and shows state only; a valid token adds the details.
            if (path == "/health")
            {
                bool detail = WantsHealthDetail(ctx, method, path);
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
                    // 地址与最近报错只在 detail 时给。
                    // Access-server failover: list, where each connection is, switch count.
                    // Addresses and last errors only with detail.
                    .With(w => _link.WriteAccessServers(w, detail))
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
                _link.DescribeOrderPath(j, detail);
                j.EndObject();
                // 这里刻意不报 managerLogin,接入地址只给带对 token 的请求。/health 是唯一不
                // 鉴权的接口,而那两项恰好是攻击 manager 账号所需的两个前提(接入地址 +
                // 登录号),等于把侦察素材白送给任何能连到端口的人。登录号看启动日志
                // (Program.cs 的 selftest)或 gateway.ini 本身。
                // Deliberately omits managerLogin, and access addresses need a valid token:
                // /health is the one unauthenticated endpoint, and those two are exactly the
                // prerequisites for attacking the manager account (endpoint + login).
                // Ops can read the login from the startup log or gateway.ini instead.

                WriteJson(ctx, 200, j.ToString());
                return;
            }

            // 走到这里的都该过了 Admit(见 ServeQueued);没过的一律不办。
            // Everything past this point must have passed Admit (see ServeQueued).
            if (!admitted)
            {
                WriteError(ctx, 403, "forbidden", "来源地址不被允许");
                return;
            }

            // 正在停止:/health 之外一律不接新活(在途的照常做完)。
            // Stopping: take no new work besides /health (in-flight requests finish).
            if (_stopping)
            {
                WriteShuttingDown(ctx);
                return;
            }

            if (path == "/admin/shutdown")
            {
                HandleAdminShutdown(ctx, method);
                return;
            }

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
        /// POST /admin/shutdown:只接受来自 127.0.0.1 / ::1 的请求,且要带正确的 token
        /// (两项都在 Admit 里查过了)。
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
        private void HandleAdminShutdown(HttpListenerContext ctx, string method)
        {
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

        /// <summary>鉴权(带退避)。返回 false 表示已经回了 401/429。
        /// Auth with back-off; false means a 401/429 was already written.</summary>
        private bool CheckAuth(HttpListenerContext ctx, string method, string path)
        {
            int status = JudgeAuth(ctx, method, path);

            if (status == 429)
                WriteError(ctx, 429, "too_many_auth_failures", "鉴权失败次数过多,请稍后再试");
            else if (status != 200)
                WriteError(ctx, 401, "unauthorized", "缺少或错误的 X-Gateway-Token");

            return status == 200;
        }

        /// <summary>
        /// /health 要不要给明细:带了 token、来源是本机或在白名单、且 token 正确。错的 token 照样
        /// 计入退避,免得 /health 变成不限次的试 token 口;探活本身不受影响,仍回基本状态。
        /// Whether /health may show details: a correct token from loopback or an allowed IP.
        /// Wrong tokens count toward the back-off, so this is no free guessing oracle; the
        /// probe itself still gets the basic state.
        /// </summary>
        private bool WantsHealthDetail(HttpListenerContext ctx, string method, string path)
        {
            if (string.IsNullOrEmpty(ctx.Request.Headers["X-Gateway-Token"]))
                return false;

            return (IsLoopback(ctx) || _cfg.IsIpAllowed(RemoteIp(ctx)))
                && JudgeAuth(ctx, method, path) == 200;
        }

        /// <summary>只判定、不回包:200 通过 / 401 token 不对 / 429 封禁中。
        /// Verdict only, writes nothing: 200, 401 or 429.</summary>
        private int JudgeAuth(HttpListenerContext ctx, string method, string path)
        {
            string ip = RemoteIp(ctx);
            int now = Environment.TickCount;

            lock (_authFails)
            {
                AuthFailState st;
                if (_authFails.TryGetValue(ip, out st) && st.Blocked)
                {
                    if (unchecked(st.BlockedUntil - now) > 0)
                        return 429;

                    st.Blocked = false;
                    st.Count = 0;
                    st.FirstAt = now;
                }
            }

            if (Authorized(ctx))
            {
                lock (_authFails)
                    _authFails.Remove(ip);
                return 200;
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

            return 401;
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
