// Mt5Link 发送交易指令的最底层：发出、等回执、收尾、错误说明 / the lowest layer: send a dealer request, wait for the answer, clean up, describe errors
using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Threading;
using MetaQuotes.MT5CommonAPI;

namespace Prismx.Mt5Gateway
{
    internal sealed partial class Mt5Link
    {
        //+------------------------------------------------------------------+
        //| dealer 请求的公共流程:建对象 -> 填参数 -> 发送 -> 等回执         |
        //+------------------------------------------------------------------+
        private TradeResult SendDealerRequest(Action<CIMTRequest> fill)
        {
            if (!_connected)
                return LinkDownResult();

            // dealer 通道没起来时立刻说清楚,而不是白等满 DealerTimeoutMs(默认 60 秒)
            // 再报一个"超时"。这条以前没有,于是 Program 的 closeall(用 ConnectOnly()
            // 连接,根本没 DealerStart)会在每一笔仓位上空等 60 秒——而那是出事时最后
            // 的人工兜底手段,最不该是这个表现。
            // Fail fast when the dealer channel isn't up instead of waiting out the full
            // 60s timeout per request — which is exactly what the emergency close-all
            // tool used to do on every position.
            if (!_dealerActive)
                return TradeResult.Fail("MT_RET_ERR_NOTIMPLEMENT",
                    "dealer 通道未启动,无法代客下单(用 Start() 而不是 ConnectOnly(),"
                    + "或检查 manager 账号的 RIGHT_TRADES_DEALER 权限)");

            CIMTRequest request = null;
            CIMTRequest result = null;
            DealerSink sink = null;

            try
            {
                uint requestId;
                MTRetCode res;

                // 拿锁最多等 gate_fail_fast_ms(默认 3 秒):拿不到说明锁被别的调用攥住了,
                // 这时什么都还没发出去,直接回"繁忙、未发出",不让这笔单陪着干等。
                // Wait at most gate_fail_fast_ms for the lock: failing that, nothing has
                // been sent, so answer "busy, not sent" instead of waiting along.
                int failFast = EffectiveFailFastMs;
                if (failFast > 0)
                {
                    if (!Monitor.TryEnter(_gate, failFast))
                        return GateBusyResult(_gateTrace.HeldMs);
                }
                else
                {
                    Monitor.Enter(_gate);
                }

                NoteGateAcquired();

                try
                {
                    // 上几笔单留下的收尾(退订回调、释放请求对象)顺手在这里做掉,
                    // 每笔单因此只进一次锁。见 DeferDealerCleanup。
                    // Finish earlier orders' cleanup here (unsubscribe, dispose), so each
                    // order enters the lock once. See DeferDealerCleanup.
                    DrainDealerCleanupLocked();

                    request = _manager.RequestCreate();
                    result = _manager.RequestCreate();

                    if (request == null || result == null)
                        return TradeResult.Fail("MT_RET_ERR_MEM", "创建 request 对象失败");

                    request.Clear();
                    fill(request);

                    sink = new DealerSink(result);
                    _liveSinks[sink] = 0;

                    // 必须先注册,否则原生层不会回调,表现为"发出去了但永远没答复"
                    MTRetCode reg = sink.RegisterSink();
                    if (reg != MTRetCode.MT_RET_OK)
                        return TradeResult.Fail(reg.ToString(), "注册 dealer 回调失败");

                    res = _manager.DealerSend(request, sink, out requestId);
                }
                finally
                {
                    NoteGateReleasing();
                    Monitor.Exit(_gate);
                }

                if (res != MTRetCode.MT_RET_OK)
                    return TradeResult.Fail(res.ToString(), "DealerSend 失败");

                Log.Info("dealer 请求已发送(id={0}),等待服务器答复(上限 {1} 秒)",
                    requestId, _cfg.DealerTimeoutMs / 1000);

                // 等待时不持锁,否则会把其它请求全堵住
                Stopwatch dsw = Stopwatch.StartNew();
                res = sink.Wait(_cfg.DealerTimeoutMs);
                long dealerMs = dsw.ElapsedMilliseconds;
                NoteDealerMs(dealerMs);

                // 超时或等待中断线:请求**已经发出去了**,券商那边可能已经成交。以前回的是
                // 普通失败码 MT_RET_REQUEST_TIMEOUT,后端把它落成 REJECTED("被拒绝"),用户
                // 于是换一个新 clientOrderId 重下——真仓里就多一笔。改回"已发出、结果未知",
                // 后端落 FAILED 并提示先核对持仓。
                // Timed out or the link dropped mid-wait: the request *was sent* and may
                // have filled. Report "sent, outcome unknown" so the backend records FAILED.
                if (res == MTRetCode.MT_RET_REQUEST_TIMEOUT)
                {
                    bool dropped = sink.LinkDropped;
                    Log.Warn("dealer 请求 {0} {1},未收到答复,结果未知", requestId,
                        dropped ? "等待中连接断开" : "超时");

                    // 请 watchdog 立刻补探一次:dealer 不答往往就是连接半开的第一个信号。
                    // Ask the watchdog to probe now: a silent dealer is often the first
                    // sign of a half-open link.
                    _probeRequested = true;

                    TradeResult unknown = TradeResult.Fail(PlacedUnconfirmed,
                        (dropped ? "等待成交回执时与 MT5 的连接断开" : "等待成交回执超时")
                        + ",这笔指令可能已经执行。请先核对持仓与成交记录,不要直接重下。");
                    unknown.DealerMs = dealerMs;
                    unknown.SentUnknown = true;
                    return unknown;
                }

                // 收到了回执(不论成交与否):这条连接此刻确实能和服务器往返。
                // An answer arrived, fill or not: the link round-trips right now.
                _lastRoundTripAt = Environment.TickCount;

                if (res == MTRetCode.MT_RET_REQUEST_RETURN ||
                    res == MTRetCode.MT_RET_REQUEST_REQUOTE_RETURN)
                {
                    Log.Warn("dealer 请求 {0} 被退回队列({1}),未成交", requestId, res);
                }

                // 回执字段在 sink 自己的锁里读,不再为此进 _gate。
                // Answer fields are read under the sink's own lock, not _gate.
                ulong deal, order;
                double price;
                string comment;
                sink.ReadResult(out deal, out order, out price, out comment);

                // MT_RET_REQUEST_PLACED 也是成功(市价执行模式先回 PLACED,成交紧随其后);
                // 是否真成交由调用方确认,见 TradeResult.Placed。
                // PLACED counts as success (market execution answers PLACED first);
                // callers confirm the fill, see TradeResult.Placed.
                if (res == MTRetCode.MT_RET_REQUEST_DONE ||
                    res == MTRetCode.MT_RET_REQUEST_DONE_PARTIAL ||
                    res == MTRetCode.MT_RET_REQUEST_PLACED)
                {
                    return new TradeResult
                    {
                        Ok = true,
                        Retcode = res.ToString(),
                        Deal = deal,
                        Order = order,
                        Price = price,
                        Message = comment,
                        DealerMs = dealerMs,
                        Placed = res == MTRetCode.MT_RET_REQUEST_PLACED
                    };
                }

                TradeResult failed = TradeResult.Fail(res.ToString(),
                    comment.Length > 0 ? comment : DescribeTradeError(res));
                failed.DealerMs = dealerMs;
                return failed;
            }
            finally
            {
                // 先弃用 sink:这一步会等已经进入回调的那一次执行完,之后回调再也不碰回执
                // 对象。退订和释放挪到下一次进锁时做(DeferDealerCleanup),sink 在那之前
                // 一直被队列引用着,原生层不会回调到已回收的对象上。
                // Abandon first: this waits out any running callback, after which no
                // callback touches the answer object. Unsubscribe and dispose move to the
                // next lock entry (DeferDealerCleanup); the queue keeps the sink alive
                // until then, so the native layer never calls into a collected object.
                if (sink != null)
                {
                    byte ignoredByte;
                    _liveSinks.TryRemove(sink, out ignoredByte);
                    sink.Abandon();
                    sink.ReleaseWait();
                }

                DeferDealerCleanup(sink, request, result);
            }
        }

        private sealed class DealerLeftover
        {
            public DealerSink Sink;
            public CIMTRequest Request;
            public CIMTRequest Result;
        }

        private readonly ConcurrentQueue<DealerLeftover> _dealerCleanup = new ConcurrentQueue<DealerLeftover>();

        /// <summary>
        /// 一笔 dealer 请求用完后的退订与释放,排到下一次进 _gate 时做(下一笔单的发单锁里,
        /// 或 watchdog 每秒一次的空闲清理)。以前每笔单回执到达后还要再进三次锁做这些事,
        /// 券商一慢、单一多,这三次排队就叠在下单时间上。
        /// Unsubscribe-and-dispose after a dealer request is queued for the next _gate
        /// entry (the next order's send, or the watchdog's once-a-second idle sweep).
        /// Each order used to enter the lock three more times after its answer for this.
        /// </summary>
        private void DeferDealerCleanup(DealerSink sink, CIMTRequest request, CIMTRequest result)
        {
            if (sink == null && request == null && result == null)
                return;

            _dealerCleanup.Enqueue(new DealerLeftover { Sink = sink, Request = request, Result = result });
        }

        /// <summary>调用方持有 _gate。/ Caller holds _gate.</summary>
        private void DrainDealerCleanupLocked()
        {
            DealerLeftover x;
            int n = 0;

            // 一次最多清 64 条,别让某一笔单替前面几百笔收尾。/ At most 64 per pass.
            while (n++ < 64 && _dealerCleanup.TryDequeue(out x))
            {
                try
                {
                    if (x.Sink != null && _manager != null)
                        _manager.DealerUnsubscribe(x.Sink);
                }
                catch { }

                try { if (x.Request != null) x.Request.Dispose(); }
                catch { }

                try { if (x.Result != null) x.Result.Dispose(); }
                catch { }

                GC.KeepAlive(x.Sink);
            }
        }

        /// <summary>watchdog 每秒调:锁空着才清,不排队。/ Watchdog sweep: only when the lock is free.</summary>
        private void SweepDealerCleanup()
        {
            if (_dealerCleanup.IsEmpty || !Monitor.TryEnter(_gate, 0))
                return;

            NoteGateAcquired();
            try
            {
                DrainDealerCleanupLocked();
            }
            finally
            {
                NoteGateReleasing();
                Monitor.Exit(_gate);
            }
        }

        private static string DescribeTradeError(MTRetCode res)
        {
            switch (res)
            {
                case MTRetCode.MT_RET_REQUEST_TIMEOUT:
                    return "服务器未在超时内答复,确认 dealer 通道与请求路由配置";
                case MTRetCode.MT_RET_ERR_PERMISSIONS:
                    return "权限不足,确认 manager 账号有 RIGHT_TRADES_DEALER";
                case MTRetCode.MT_RET_REQUEST_INVALID_FILL:
                    // 兜底那句("检查品种名、手数、保证金、市场是否开市")把人引向
                    // 四个都不相干的方向:这个码只说明**成交模式**不被该品种接受,
                    // 与品种名、手数、保证金、开市与否统统无关。挂单路径已经会自动
                    // 换一个品种声明支持的模式重试,走到这里说明连那个也被拒了。
                    // The generic fallback points at four irrelevant things; this code is
                    // only ever about the filling mode. The pending path already retries
                    // with a mode the symbol declares, so reaching here means that failed too.
                    return "该品种不接受本次请求的成交模式(filling mode),日志里的 FillFlags 是它声明支持的模式";
                case MTRetCode.MT_RET_REQUEST_INVALID_PRICE:
                    // 同理:价格类拒绝不该被说成"检查手数和保证金"。挂单最常见的原因
                    // 是触发价离现价太近(小于品种的最小止损距离)。
                    // Price rejections must not read as "check your volume and margin";
                    // for a pending order the usual cause is a trigger too close to market.
                    return "价格不被接受(挂单触发价可能离现价太近,小于该品种的最小距离)";
                default:
                    return "交易被拒绝(检查品种名、手数、保证金、市场是否开市)";
            }
        }

        private string BuildComment(string tag)
        {
            // Manager API 的 request 没有 magic 字段,只能用 comment 标记来源。
            // MT5 的 comment 字段有长度上限,这里截断到 31 字符保险。
            string c = string.IsNullOrEmpty(tag)
                ? _cfg.CommentPrefix
                : _cfg.CommentPrefix + "-" + tag;

            // 结果未知时靠 comment 末尾的短码到服务器核对(Mt5Link.Guard.cs)。短码要留全,
            // 超长就截前面那段。后端只按前缀认来源,后缀不影响。
            // The trailing code lets an unknown outcome be reconciled (Mt5Link.Guard.cs).
            // Keep it whole and trim the front part instead. The backend matches prefixes only.
            string code = _commentCode;
            if (!string.IsNullOrEmpty(code))
            {
                string suffix = "-" + code;
                int room = 31 - suffix.Length;
                return (c.Length > room ? c.Substring(0, room) : c) + suffix;
            }

            return c.Length > 31 ? c.Substring(0, 31) : c;
        }
    }
}
