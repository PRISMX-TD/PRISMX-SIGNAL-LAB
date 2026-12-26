// MT5 推过来的回调：成交回执、断线、持仓、挂单、成交 / MT5 callbacks: dealer answers, disconnects, positions, orders, deals
using System;
using System.Collections.Generic;
using System.Threading;
using MetaQuotes.MT5CommonAPI;
using MetaQuotes.MT5ManagerAPI;

namespace Prismx.Mt5Gateway
{
    /// <summary>
    /// 把异步的 DealerSend 转成同步等待。每次下单用一个新实例。
    ///
    /// 关键:回执是通过 OnDealerAnswer 的参数传进来的,必须在回调里 Assign
    /// 到自己的对象上。回调返回后那个 request 就不归我们管了,不能只存引用。
    /// </summary>
    internal sealed class DealerSink : CIMTDealerSink
    {
        private readonly ManualResetEventSlim _done = new ManualResetEventSlim(false);
        private readonly CIMTRequest _result;
        private readonly object _lock = new object();
        private MTRetCode _assign = MTRetCode.MT_RET_ERR_NOTFOUND;

        public DealerSink(CIMTRequest result)
        {
            _result = result;
        }

        /// <summary>
        /// 弃用这个 sink:之后到达的回调一律不再碰 _result。
        ///
        /// 为什么必须有:超时路径上调用方会 DealerUnsubscribe 然后 Dispose 掉 _result,
        /// 而 DealerUnsubscribe **不保证**等待已经进入回调的那一次调用返回——超时那
        /// 一刻恰恰是"回执正在路上"的典型场景。托管对象被 Dispose 之后原生层再回调
        /// 写进来,就是进程级 AccessViolation:catch 不住,直接杀进程,所有在途下单
        /// 一起中断。
        ///
        /// 这个方法本身要拿 _lock,所以它会**等待**正在执行的那次回调做完再返回;
        /// 返回之后再 Dispose 就是安全的。
        /// Abandon this sink so later callbacks never touch _result. DealerUnsubscribe
        /// does not wait for an in-flight callback, and a native callback writing into
        /// a disposed managed object is an uncatchable AccessViolation. Taking _lock
        /// here waits for any callback already running, making a later Dispose safe.
        /// </summary>
        public void Abandon()
        {
            lock (_lock)
            {
                _abandoned = true;
            }
        }

        /// <summary>
        /// 释放等待用的事件句柄。每笔交易 new 一个 DealerSink,而每笔都会 Wait(最长 60 秒)
        /// ——ManualResetEventSlim 一旦真正阻塞就会升级成内核事件;以前 finally 里把
        /// request / result 都 Dispose 了,独独漏了这个,于是交易路径上每笔漏一个句柄,
        /// 靠 GC 终结器慢慢回收。
        /// 必须在 Abandon() 之后调用:Abandon 会等正在执行的回调结束,此后回调只走
        /// 「_abandoned 分支」,而那个分支在 _waitReleased 为真时不再碰 _done。
        /// Release the wait handle. One DealerSink per trade, and every trade Waits (up to
        /// 60s), so the ManualResetEventSlim escalates to a kernel event; finally disposed
        /// request/result but never this, leaking one handle per trade to the finalizer.
        /// Call after Abandon(): from then on callbacks take the abandoned branch, which
        /// no longer touches _done once _waitReleased is set.
        /// </summary>
        public void ReleaseWait()
        {
            lock (_lock)
            {
                _waitReleased = true;
                _done.Dispose();
            }
        }

        private bool _abandoned;
        private bool _waitReleased;
        private bool _answered;
        private bool _linkDropped;

        /// <summary>连接断了、回执不会再来:叫醒等待方。回执已经到了的不受影响。
        /// The link died and no answer will come: wake the waiter. An answer that
        /// already arrived wins.</summary>
        public void CancelLinkDropped()
        {
            lock (_lock)
            {
                if (_answered || _abandoned || _waitReleased)
                    return;

                _linkDropped = true;
                _done.Set();
            }
        }

        /// <summary>等待是被断线叫醒的,而不是等到了回执。/ Woken by a drop, not an answer.</summary>
        public bool LinkDropped
        {
            get { lock (_lock) { return _linkDropped && !_answered; } }
        }

        public override void OnDealerAnswer(CIMTRequest request)
        {
            // _done.Set() 一律在锁内做:原来正常路径的 Set 在锁外,与 ReleaseWait 的
            // Dispose 之间有一个窗口——回调释放锁之后、Set 之前,超时路径恰好跑完
            // Abandon 与 ReleaseWait,这个 Set 就打在已释放的句柄上,而它在原生回调
            // 线程里,抛出来就是进程级崩溃。
            // Set() always under the lock: the old normal path Set outside it, leaving a
            // window between releasing the lock and Set where the timeout path could run
            // Abandon + ReleaseWait, so Set hit a disposed handle — on a native callback
            // thread, where an exception takes the process down.
            lock (_lock)
            {
                // 调用方已经放弃等待并即将/已经释放 _result:什么都不能碰。
                // The caller gave up and is about to dispose _result: touch nothing.
                if (_abandoned)
                {
                    if (!_waitReleased)
                        _done.Set();
                    return;
                }

                // 已经按断线叫醒过等待方,这份迟到的回执没人读了。
                // The waiter was already woken by a drop; nobody reads a late answer.
                if (_linkDropped)
                    return;

                _answered = true;

                try
                {
                    // 把服务器答复复制出来,否则回调返回后就读不到了
                    _assign = _result.Assign(request);

                    Log.Info("OnDealerAnswer: id={0} retcode={1} price={2}",
                        request.ID(), request.ResultRetcode(), request.ResultPrice());
                }
                catch (Exception ex)
                {
                    Log.Error("拷贝 dealer 回执失败:{0}", ex.Message);
                }

                _done.Set();
            }
        }

        public override void OnDealerResult(CIMTConfirm confirm)
        {
            // 正常流程走 OnDealerAnswer;这里只记录,便于判断到底哪个回调触发了
            try
            {
                Log.Info("OnDealerResult: id={0} retcode={1}",
                    confirm.ID(), confirm.Retcode());
            }
            catch
            {
            }
        }

        /// <summary>
        /// 读回执里的成交号、订单号、价格、说明。与 Wait 读返回码一样只在本 sink 的锁里读,
        /// 不进 _gate(2026-11-11:以前为读这几个字段要再排一次全局锁)。Wait 返回非超时之后调。
        /// Reads the deal, order, price and comment from the answer under this sink's own
        /// lock, as Wait reads the retcode — no _gate (2026-11-11; this used to queue on
        /// the global lock once more). Call after Wait returned something other than a timeout.
        /// </summary>
        public void ReadResult(out ulong deal, out ulong order, out double price, out string comment)
        {
            lock (_lock)
            {
                deal = _result.ResultDeal();
                order = _result.ResultOrder();
                price = _result.ResultPrice();
                comment = _result.ResultComment() ?? "";
            }
        }

        public MTRetCode Wait(int timeoutMs)
        {
            if (!_done.Wait(timeoutMs))
                return MTRetCode.MT_RET_REQUEST_TIMEOUT;

            lock (_lock)
            {
                if (_linkDropped && !_answered)
                    return MTRetCode.MT_RET_REQUEST_TIMEOUT;

                if (_assign != MTRetCode.MT_RET_OK)
                    return _assign;

                return _result.ResultRetcode();
            }
        }
    }

    /// <summary>连接状态回调:用于把断线记进日志并触发重连。每次连接用一个新的(见 Mt5Link.RenewSink)。
    /// Connection-state callbacks; a fresh one per connect (see Mt5Link.RenewSink).</summary>
    internal sealed class ManagerSink : CIMTManagerSink
    {
        private readonly Mt5Link _link;
        private readonly object _lock = new object();
        private bool _retired;
        // 这一次连接连上过没有。SDK 按订阅发通知,不分是哪次会话,旧会话迟到的断开也可能送到这里;
        // 没连上过就不可能断。/ Whether this session ever came up. The SDK notifies by subscription,
        // not by session, so a late drop of the old one may land here; what never came up can't drop.
        private bool _up;

        public ManagerSink(Mt5Link link)
        {
            _link = link;
        }

        /// <summary>Connect 返回成功。/ Connect returned OK.</summary>
        public void NoteUp()
        {
            lock (_lock)
            {
                _up = true;
            }
        }

        /// <summary>
        /// 作废:之后到达的回调一律忽略。会等正在执行的那次回调做完再返回,所以返回之后旧连接
        /// 再也改不了连接状态。回调里只碰事件流、游标和等回执的请求,不拿 _gate,不会互相等死。
        /// Retire: later callbacks are ignored, and a running one is waited for, so the old
        /// session can't change the link state afterwards. Callbacks never take _gate, hence no deadlock.
        /// </summary>
        public void Retire()
        {
            lock (_lock)
            {
                _retired = true;
            }
        }

        // 这几个回调都是原生层调进来的:异常若从这里漏回原生代码,整个进程直接退出,
        // 所有在途交易一起中断。所以每个回调都整段包住,最多丢一条日志。
        // Called from native code: an exception escaping here ends the process and every
        // in-flight trade with it, so each callback is wrapped whole.
        public override void OnConnect()
        {
            try
            {
                lock (_lock)
                {
                    if (_retired) return;
                    _up = true;
                    Log.Info("MT5 连接已建立");
                    _link.MarkConnected(true);
                }
            }
            catch { }
        }

        public override void OnDisconnect()
        {
            try
            {
                lock (_lock)
                {
                    if (_retired || !_up) return;
                    _up = false;
                    Log.Warn("MT5 连接断开,将自动重连");
                    _link.MarkConnected(false);
                }
            }
            catch { }
        }
    }

    /// <summary>
    /// 持仓变化事件。用于立即推送开/平仓,无需等 2 秒轮询。
    /// </summary>
    internal sealed class PositionEvent
    {
        public ulong Login;
        public ulong Ticket;
        public string Action = "";  // "add" 或 "delete"
    }

    /// <summary>
    /// 持仓订阅回调。探针已验证:回调在后台线程 tid=3,需要线程安全队列。
    /// 只关心 ADD/DELETE(结构变化),UPDATE(浮盈变化)不推——探针显示券商不推 UPDATE。
    /// </summary>
    internal sealed class PositionSink : CIMTPositionSink
    {
        // 线程安全队列:后台线程写,HTTP 线程读
        private readonly System.Collections.Concurrent.ConcurrentQueue<PositionEvent> _queue =
            new System.Collections.Concurrent.ConcurrentQueue<PositionEvent>();

        // 限流:避免队列无限增长(后端挂了或调用太慢时)
        private const int MaxQueueSize = 10000;
        private int _queueSize = 0;

        // 原生层回调:整段包住,异常绝不能漏回原生代码(见 ManagerSink)。
        // Native callbacks: wrapped whole, nothing may escape into native code.
        public override void OnPositionAdd(CIMTPosition p)
        {
            try
            {
                if (p == null) return;
                Enqueue(p.Login(), p.Position(), "add");
                PublishPosition(p, "add");
            }
            catch { }
        }

        public override void OnPositionDelete(CIMTPosition p)
        {
            try
            {
                if (p == null) return;
                Enqueue(p.Login(), p.Position(), "delete");
                PublishPosition(p, "delete");
            }
            catch { }
        }

        // UPDATE 不入队:探针显示券商不推浮盈变化,只推结构变化。但要**数一数**:
        // 平仓/改单现在先读本地 pump 库里的仓位快照(见 Mt5Link.ReadPosition),
        // 快照能不能跟上部分平仓/改 SL·TP,取决于服务器是否推 UPDATE。这个计数
        // 经 /health 的 positionUpdateEvents 暴露——上线后它一直是 0,就说明快照
        // 只能靠 ADD/DELETE 刷新,手数类拒绝后的服务器重读兜底就不是白写的。
        // UPDATE events are counted (not queued): close/modify now read the local
        // pump snapshot first, and whether that snapshot tracks partial closes and
        // SL/TP edits depends on the server pushing UPDATE. Exposed via /health so
        // production tells us; a permanent 0 means the server-reread fallback matters.
        private int _updateCount = 0;

        public override void OnPositionUpdate(CIMTPosition p)
        {
            System.Threading.Interlocked.Increment(ref _updateCount);

            try
            {
                if (p != null)
                    PublishPosition(p, "update");
            }
            catch { }
        }

        /// <summary>事件环(2026-11-11 阶段 3),由 Mt5Link 订阅时设置。/ The event ring, set on subscribe.</summary>
        public EventRing Ring;

        private void PublishPosition(CIMTPosition p, string action)
        {
            EventRing ring = Ring;
            if (ring == null)
                return;

            ulong ticket = p.Position();
            string symbol = p.Symbol();
            bool buy = p.Action() == (uint)CIMTPosition.EnPositionAction.POSITION_BUY;
            double volume = SMTMath.VolumeToDouble(p.Volume());
            double open = p.PriceOpen(), sl = p.PriceSL(), tp = p.PriceTP();

            ring.Publish("position", p.Login(), j => j
                .Field("action", action)
                .Field("ticket", ticket)
                .Field("symbol", symbol)
                .Field("side", buy ? "BUY" : "SELL")
                .Field("volume", volume)
                .Field("priceOpen", open)
                .Field("stopLoss", sl)
                .Field("takeProfit", tp), action, ticket);
        }

        /// <summary>收到过的 UPDATE 事件数。只用于 /health 诊断。</summary>
        public int UpdateCount
        {
            get { return _updateCount; }
        }

        private void Enqueue(ulong login, ulong ticket, string action)
        {
            // 限流:队列满时丢弃最老的事件
            int sz = System.Threading.Interlocked.Increment(ref _queueSize);
            if (sz > MaxQueueSize)
            {
                PositionEvent dummy;
                if (_queue.TryDequeue(out dummy))
                    System.Threading.Interlocked.Decrement(ref _queueSize);
            }

            _queue.Enqueue(new PositionEvent
            {
                Login = login,
                Ticket = ticket,
                Action = action
            });
        }

        /// <summary>
        /// 原子性取走队列全部事件。HTTP 接口调用,每 2 秒一次。
        /// </summary>
        public PositionEvent[] DequeueAll()
        {
            var list = new System.Collections.Generic.List<PositionEvent>();
            PositionEvent evt;

            while (_queue.TryDequeue(out evt))
            {
                list.Add(evt);
                System.Threading.Interlocked.Decrement(ref _queueSize);
            }

            return list.ToArray();
        }

        /// <summary>
        /// 队列当前长度。用于监控,超过阈值说明后端调用太慢或挂了。
        /// </summary>
        public int QueueSize
        {
            get { return _queueSize; }
        }
    }

    /// <summary>
    /// 挂单订阅回调:只**数** ADD/UPDATE/DELETE,不入队、不改任何行为。用途是验证券商是否推
    /// 挂单 UPDATE、本地 pump 库里的挂单能否代替 /orders 的服务器查询(见 Mt5Link.CompareLocalOrders),
    /// 计数经 /health 暴露。与 PositionSink 同样:回调整段包住,异常不能漏回原生层。
    /// Counts ADD/UPDATE/DELETE only; queues nothing and changes no behaviour. It exists to
    /// find out whether the broker pushes pending-order UPDATE and whether the local pump
    /// could stand in for the /orders server query. Counters go to /health.
    /// </summary>
    internal sealed class OrderSink : CIMTOrderSink
    {
        private int _add;
        private int _update;
        private int _delete;

        public override void OnOrderAdd(CIMTOrder o)
        {
            try
            {
                System.Threading.Interlocked.Increment(ref _add);
                PublishOrder(o, "add");
            }
            catch { }
        }

        public override void OnOrderUpdate(CIMTOrder o)
        {
            try
            {
                System.Threading.Interlocked.Increment(ref _update);
                PublishOrder(o, "update");
            }
            catch { }
        }

        public override void OnOrderDelete(CIMTOrder o)
        {
            try
            {
                System.Threading.Interlocked.Increment(ref _delete);
                PublishOrder(o, "delete");
            }
            catch { }
        }

        public int AddCount { get { return _add; } }
        public int UpdateCount { get { return _update; } }
        public int DeleteCount { get { return _delete; } }

        /// <summary>事件环(2026-11-11 阶段 3)。/ The event ring.</summary>
        public EventRing Ring;

        private void PublishOrder(CIMTOrder o, string action)
        {
            EventRing ring = Ring;
            if (ring == null || o == null)
                return;

            ulong ticket = o.Order();
            string symbol = o.Symbol();
            uint type = (uint)o.Type();
            uint state = (uint)o.State();
            double volume = SMTMath.VolumeToDouble(o.VolumeCurrent());
            double price = o.PriceOrder(), sl = o.PriceSL(), tp = o.PriceTP();

            ring.Publish("order", o.Login(), j => j
                .Field("action", action)
                .Field("ticket", ticket)
                .Field("symbol", symbol)
                .Field("type", type)
                .Field("state", state)
                .Field("volume", volume)
                .Field("price", price)
                .Field("stopLoss", sl)
                .Field("takeProfit", tp), action, ticket);
        }
    }

    internal sealed class DealEvent
    {
        public ulong Login;
        public ulong Deal;      // 成交号 / deal ticket
        public ulong Position;  // 所属仓位号,0 表示这笔成交不挂在仓位上(入金/出金等)
    }

    /// <summary>
    /// 一笔成交在订阅回调里带来的、dealer 开仓回执本身没有的几个字段。
    ///
    /// OpenPosition 拿它省掉成交后的两次服务器往返:回执只有成交号/订单号,仓位号
    /// 以前要 DealRequestByTickets 反查,SL/TP 是否落上以前要 PositionRequestByTickets
    /// 核对——而这两样成交记录里本来就有(PriceSL/PriceTP 是成交时刻仓位上的止损止盈,
    /// 后端的平仓明细一直在用这两个字段)。
    ///
    /// The fields a deal callback carries that the dealer confirmation lacks. The
    /// confirmation has only deal/order tickets; the position id used to cost a
    /// DealRequestByTickets and the SL/TP check a PositionRequestByTickets, yet the
    /// deal record already has both (its PriceSL/PriceTP are the position's levels
    /// at fill time — the closed-trade feed has relied on them all along).
    /// </summary>
    internal sealed class FillInfo
    {
        public ulong Deal;
        public ulong Order;
        public ulong Position;
        public double PriceSL;
        public double PriceTP;
        public uint Digits;
    }

    /// <summary>
    /// 成交订阅回调。与 PositionSink 同构:回调在券商的后台线程上，所以队列必须线程安全。
    ///
    /// 这里的用途**不是**把成交明细直接喂给后端，而只是当一个"该去查了"的门铃：
    /// 收到事件就立刻触发那个已有的平仓扫描（它自带 15 分钟回看窗与归因逻辑），
    /// 而不是傻等下一次 3 秒轮询。所以只取 login 与仓位号，不搬运金额、手续费这些
    /// ——那些字段的口径（部分平仓分摊、隔夜费归属）已经在后端那套扫描里定好了，
    /// 在这里再实现一遍必然长歪。
    ///
    /// 只处理 OnDealAdd。OnDealUpdate/OnDealDelete 不管：成交是既成事实，
    /// 券商极少改写，真被改写了也会由兜底扫描纠正。
    ///
    /// Deal subscription callback, mirroring PositionSink: callbacks arrive on the
    /// broker's background thread, so the queue must be thread-safe.
    ///
    /// This is a doorbell, not a data channel. An event only means "go look now"
    /// and triggers the existing closed-trade scan (which owns the 15-minute
    /// lookback and the attribution rules) instead of waiting for the next 3s poll.
    /// Hence only login and position id travel across — reimplementing the money
    /// fields (partial-close allocation, swap attribution) here would inevitably
    /// drift from the backend's version.
    /// </summary>
    internal sealed class DealSink : CIMTDealSink
    {
        private readonly System.Collections.Concurrent.ConcurrentQueue<DealEvent> _queue =
            new System.Collections.Concurrent.ConcurrentQueue<DealEvent>();

        private const int MaxQueueSize = 10000;
        private int _queueSize = 0;

        // 最近成交的按号索引。与上面的队列是两条互不相干的消费路径:队列是给后端的
        // 门铃(破坏性读取),这份索引是给 OpenPosition 就地取仓位号和 SL/TP 的,按
        // 容量淘汰最老的,不随队列被取走而消失。开仓线程按成交号(或 PLACED 回执里
        // 只有的订单号)等在 _fillLock 上,回调一到就 PulseAll 唤醒。
        // Index of recent fills by ticket, independent of the queue above: the queue
        // is the backend's doorbell (drained destructively); this index serves
        // OpenPosition's post-fill lookup and is evicted by capacity, not by reads.
        // The opening thread waits on _fillLock keyed by deal (or, for a PLACED
        // confirmation that has no deal yet, by order) and is woken by PulseAll.
        private readonly object _fillLock = new object();
        private readonly Dictionary<ulong, FillInfo> _fillsByDeal = new Dictionary<ulong, FillInfo>();
        private readonly Dictionary<ulong, FillInfo> _fillsByOrder = new Dictionary<ulong, FillInfo>();
        private readonly Queue<ulong> _fillArrival = new Queue<ulong>();
        // 这是整台服务器所有账号的成交,不只是我们的。512 在几百笔同时在途、别的账号
        // 也在成交时可能被挤掉,等的那一方只好退回服务器反查(慢、还要进 _gate)。
        // Every account's deals on the server, not just ours; 512 could evict a fill
        // before its waiter looked once hundreds of trades are in flight.
        private const int MaxFills = 4096;

        public override void OnDealAdd(CIMTDeal d)
        {
            // 原生层回调:整段包住(见 ManagerSink)。/ native callback, wrapped whole
            try
            {
                if (d == null) return;
                Enqueue(d.Login(), d.Deal(), d.PositionID());
                RememberFill(d);
                PublishDeal(d);
            }
            catch { }
        }

        // 成交是既成事实,改写/删除极少见,交给兜底扫描纠正即可。
        // Deals are facts on the ground; rewrites are rare and the fallback scan covers them.
        public override void OnDealUpdate(CIMTDeal d) { }
        public override void OnDealDelete(CIMTDeal d) { }

        /// <summary>事件环(2026-11-11 阶段 3)。/ The event ring.</summary>
        public EventRing Ring;

        private void PublishDeal(CIMTDeal d)
        {
            EventRing ring = Ring;
            if (ring == null)
                return;

            ulong deal = d.Deal(), order = d.Order(), position = d.PositionID();
            uint action = d.Action(), entry = d.Entry();
            string symbol = d.Symbol(), comment = d.Comment();
            double volume = SMTMath.VolumeToDouble(d.Volume());
            double price = d.Price(), profit = d.Profit();

            ring.Publish("deal", d.Login(), j => j
                .Field("deal", deal)
                .Field("order", order)
                .Field("position", position)
                .Field("action", action)
                .Field("entry", entry)
                .Field("symbol", symbol)
                .Field("volume", volume)
                .Field("price", price)
                .Field("profit", profit)
                .Field("comment", comment));
        }

        private void RememberFill(CIMTDeal d)
        {
            FillInfo f;
            try
            {
                f = new FillInfo
                {
                    Deal = d.Deal(),
                    Order = d.Order(),
                    Position = d.PositionID(),
                    PriceSL = d.PriceSL(),
                    PriceTP = d.PriceTP(),
                    Digits = d.Digits()
                };
            }
            catch (Exception ex)
            {
                // 读不出来就当没这条事件:OpenPosition 等不到会退回服务器反查。
                // Treat as missing; OpenPosition falls back to the server lookups.
                Log.Warn("读取成交回调字段失败:{0}", ex.Message);
                return;
            }

            if (f.Deal == 0)
                return;

            lock (_fillLock)
            {
                _fillsByDeal[f.Deal] = f;
                if (f.Order != 0)
                    _fillsByOrder[f.Order] = f;
                _fillArrival.Enqueue(f.Deal);

                while (_fillArrival.Count > MaxFills)
                {
                    ulong old = _fillArrival.Dequeue();
                    FillInfo gone;
                    if (!_fillsByDeal.TryGetValue(old, out gone))
                        continue;
                    _fillsByDeal.Remove(old);

                    FillInfo byOrder;
                    if (gone.Order != 0 && _fillsByOrder.TryGetValue(gone.Order, out byOrder)
                        && byOrder.Deal == old)
                        _fillsByOrder.Remove(gone.Order);
                }

                Monitor.PulseAll(_fillLock);
            }
        }

        /// <summary>
        /// 按成交号或订单号取这笔成交,没到就等,最多 timeoutMs。两个号都为 0 直接返回 null。
        /// Look up a fill by deal or order ticket, waiting up to timeoutMs for it to arrive.
        /// </summary>
        public FillInfo WaitFill(ulong deal, ulong order, int timeoutMs)
        {
            if (deal == 0 && order == 0)
                return null;

            int deadline = unchecked(Environment.TickCount + timeoutMs);

            lock (_fillLock)
            {
                while (true)
                {
                    FillInfo f;
                    if (deal != 0 && _fillsByDeal.TryGetValue(deal, out f))
                        return f;
                    if (order != 0 && _fillsByOrder.TryGetValue(order, out f))
                        return f;

                    int remaining = unchecked(deadline - Environment.TickCount);
                    if (remaining <= 0)
                        return null;

                    Monitor.Wait(_fillLock, remaining);
                }
            }
        }

        private void Enqueue(ulong login, ulong deal, ulong position)
        {
            // 限流:队列满时丢弃最老的事件。丢事件只会退化成"等下一次兜底扫描",
            // 不会丢数据——真正的平仓明细始终由后端那次扫描从券商拉取。
            // Dropping the oldest event only degrades to "wait for the fallback scan";
            // no data is lost, since the scan is what actually fetches the details.
            int sz = System.Threading.Interlocked.Increment(ref _queueSize);
            if (sz > MaxQueueSize)
            {
                DealEvent dummy;
                if (_queue.TryDequeue(out dummy))
                    System.Threading.Interlocked.Decrement(ref _queueSize);
            }

            _queue.Enqueue(new DealEvent { Login = login, Deal = deal, Position = position });
        }

        /// <summary>原子性取走队列全部事件。</summary>
        public DealEvent[] DequeueAll()
        {
            var list = new System.Collections.Generic.List<DealEvent>();
            DealEvent evt;

            while (_queue.TryDequeue(out evt))
            {
                list.Add(evt);
                System.Threading.Interlocked.Decrement(ref _queueSize);
            }

            return list.ToArray();
        }

        /// <summary>队列当前长度。超过阈值说明后端调用太慢或挂了。</summary>
        public int QueueSize
        {
            get { return _queueSize; }
        }
    }
}
