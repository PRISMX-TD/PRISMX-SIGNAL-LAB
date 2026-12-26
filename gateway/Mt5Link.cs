//+------------------------------------------------------------------+
//| PRISMX MT5 Gateway - MT5 连接层                                  |
//|                                                                  |
//| 职责:持有一条 Manager 长连接,断线自动重连,对外提供读账户/读持仓/ |
//| 下单/平仓/改单。所有 MT5 调用都在这里,上层 HTTP 不直接碰 SDK。   |
//|                                                                  |
//| 线程模型:Manager API 的调用不保证线程安全,而 HttpListener 是多   |
//| 线程的,所以所有 SDK 调用统一用 _gate 串行化。dealer 成交是毫秒级 |
//| 的,串行不会成为瓶颈,换来的是不会踩内存问题。                    |
//+------------------------------------------------------------------+
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Threading;
using MetaQuotes.MT5CommonAPI;
using MetaQuotes.MT5ManagerAPI;

namespace Prismx.Mt5Gateway
{
    /// <summary>下单/平仓/改单的统一返回。</summary>
    internal sealed class TradeResult
    {
        public bool Ok;
        public string Retcode = "";
        public string Message = "";
        public ulong Deal;
        public ulong Order;
        public double Price;

        // 仓位号。dealer 回执只给 Deal/Order,拿不到仓位号,开仓后从成交订阅送来的
        // 那条成交记录里取(见 FillInfo);订阅不可用时才按成交号向服务器反查。后端
        // 靠这个号判断某笔平仓是不是本平台开的仓位——这是唯一不受回看窗口和
        // comment 被券商覆盖影响的依据。
        // The dealer confirmation exposes only Deal/Order; this comes from the deal
        // pushed by the subscription (see FillInfo), or from a server lookup when the
        // subscription is unavailable. The backend needs it to tell whether a close
        // belongs to a platform-opened position: the only signal that survives both
        // the lookback window and brokers overwriting comments.
        public ulong Position;

        // 耗时(毫秒)。写进日志与回执,让"下单慢"能区分是网关内部慢还是券商 dealer
        // 慢——此前线上没有任何一个数字能回答这个问题。
        // Timings in ms, logged and returned so "orders are slow" can be split into
        // gateway-internal time and broker dealer time; nothing measured this before.
        public long ElapsedMs;   // 整个开仓/平仓/改单调用 / the whole call
        public long DealerMs;    // 其中等 dealer 回执的部分 / of which: waiting for the dealer

        // dealer 只答了 MT_RET_REQUEST_PLACED:请求被接受、订单已建立——但这条答复
        // 本身**不证明它成交了**。DONE/DONE_PARTIAL 才是服务器认账的成交。
        // 2026-09-17 的事故就出在这个差别上:一笔 0.015 手的平仓拿到 PLACED,被当成
        // 成交回给用户,实际订单挂在仓位上从未执行,此后该仓位的每一次平仓都被
        // MT_RET_REQUEST_CLOSE_ORDER_EXIST 挡下,持续三个半小时直到爆仓。
        // 调用方看到这个标志,就必须自己确认成交,不能直接当成功。
        //
        // The dealer answered PLACED: accepted and an order was created — which does
        // not prove it executed. Only DONE/DONE_PARTIAL are fills the server stands
        // behind. A 0.015-lot close that answered PLACED was reported as filled while
        // its order sat on the position, blocking every later close for 3.5 hours
        // until stop-out. Callers seeing this flag must confirm the fill themselves.
        public bool Placed;

        // 请求确实发到了券商、却没等到回执(超时或等待中断线)。只有这种才值得事后按
        // comment 短码到服务器核对(见 Mt5Link.Reconcile.cs)。
        // The request reached the broker but no answer came (timeout or a drop mid-wait).
        // Only these are worth reconciling by the comment code afterwards.
        public bool SentUnknown;

        // 事后核对出的结论:"filled" / "not_filled",空 = 没核对过。
        // Reconciliation verdict: "filled" / "not_filled", empty when never reconciled.
        public string Resolved = "";

        public static TradeResult Fail(string retcode, string message)
        {
            return new TradeResult { Ok = false, Retcode = retcode, Message = message };
        }
    }

    /// <summary>仓位的静态字段快照,平仓/改单前读一次。</summary>
    internal struct PositionSnapshot
    {
        public ulong Login;
        public string Symbol;
        public bool IsBuy;
        public double Volume;
    }

    //+------------------------------------------------------------------+
    //| 全局锁占用记录:谁拿着、从什么时候起                              |
    //+------------------------------------------------------------------+
    // 2026-11-01 / 11-10 全局锁被一次挂住的 MT5 调用攥了 180 秒、触发自愈重启共 5 次,
    // 日志里只有"拿不到锁",看不出是哪个调用。现在每次拿到 _gate 都记下调用处
    // (方法名:行号)、线程和时刻;探测拿不到锁、自愈退出时把它打出来,锁占用超过
    // GateSlowHoldMs 的在释放时也记一条。
    // Who holds the global lock and since when. Five 180s self-heal restarts on 11-01 and
    // 11-10 logged only "lock unobtainable"; every acquire of _gate now records the call
    // site, thread and time, logged by the probe / self-heal and on slow releases.
    internal sealed class GateTrace
    {
        /// <summary>
        /// 占用超过这么久,释放时记一条 WARN。2026-11-11 由 1000 降到 200:下单专线上只该剩
        /// 毫秒级的内存操作和发单,200ms 已经是异常。
        /// Holds longer than this are logged on release. Lowered from 1000 on 2026-11-11:
        /// only millisecond memory work and sends should remain on the trading link.
        /// </summary>
        public const int GateSlowHoldMs = 200;

        private sealed class Holder
        {
            public readonly string Site;
            public readonly int ThreadId;
            public readonly int Since;

            public Holder(string site, int threadId, int since)
            {
                Site = site;
                ThreadId = threadId;
                Since = since;
            }
        }

        // 只由持锁线程改写;其它线程(探测、自愈)只读这个引用,不碰 _depth。
        // Written only by the thread holding the lock; other threads only read the reference.
        private volatile Holder _holder;
        private int _depth;
        private int _slowHolds;
        private int _maxHoldMs;

        public void Acquired(string member, int line)
        {
            if (_depth++ == 0)
                _holder = new Holder(member + ":" + line,
                    Thread.CurrentThread.ManagedThreadId, Environment.TickCount);
        }

        public void Releasing()
        {
            if (_depth <= 0 || --_depth > 0)
                return;

            Holder h = _holder;
            _holder = null;

            if (h == null)
                return;

            int heldMs = unchecked(Environment.TickCount - h.Since);
            if (heldMs > _maxHoldMs)
                _maxHoldMs = heldMs;

            if (heldMs >= GateSlowHoldMs)
            {
                Interlocked.Increment(ref _slowHolds);
                try { Log.Warn("全局锁占用偏久 {0} 毫秒:{1}(线程 {2})", heldMs, h.Site, h.ThreadId); }
                catch { }
            }
        }

        /// <summary>当前占用者已占了多久(毫秒),没人占为 0。/ How long the current holder has held it.</summary>
        public int HeldMs
        {
            get
            {
                Holder h = _holder;
                return h == null ? 0 : Math.Max(0, unchecked(Environment.TickCount - h.Since));
            }
        }

        /// <summary>当前占用者的调用处,没人占为 null。/ Current holder's call site.</summary>
        public string Site
        {
            get
            {
                Holder h = _holder;
                return h == null ? null : h.Site;
            }
        }

        /// <summary>
        /// 一次取出当前占用者的调用处和已占时长(毫秒)。分两次读的话,中间换了占用者,就会拿
        /// 甲的调用处配乙的时长。没人占(或正在交接)返回 false。
        /// Current holder's call site and hold time read together; two separate reads could mix
        /// two holders. False when nobody holds it (or it is changing hands).
        /// </summary>
        public bool TryGetHolder(out string site, out int heldMs)
        {
            Holder h = _holder;
            site = h == null ? null : h.Site;
            heldMs = h == null ? 0 : Math.Max(0, unchecked(Environment.TickCount - h.Since));
            return h != null;
        }

        /// <summary>累计慢占用次数(≥ GateSlowHoldMs)。/ Slow holds so far.</summary>
        public int SlowHolds
        {
            get { return Thread.VolatileRead(ref _slowHolds); }
        }

        /// <summary>进程启动以来最长的一次占用(毫秒)。/ Longest hold since start.</summary>
        public int MaxHoldMs
        {
            get { return Thread.VolatileRead(ref _maxHoldMs); }
        }

        /// <summary>当前占用者的描述,给日志用。/ Current holder, for logs.</summary>
        public string Describe()
        {
            Holder h = _holder;
            if (h == null)
                return "占用者未记录";

            return string.Format("占用者 {0}(线程 {1},已占 {2} 毫秒)",
                h.Site, h.ThreadId, unchecked(Environment.TickCount - h.Since));
        }
    }

    /// <summary>
    /// 代替 lock (_gate):进锁时记下调用处,出锁时清掉。trace 为 null 时就是普通的 lock。
    /// Replacement for lock (_gate) that records the call site; a plain lock when trace is null.
    /// </summary>
    internal struct GateScope : IDisposable
    {
        private readonly object _lock;
        private readonly GateTrace _trace;

        public GateScope(object lockObj, GateTrace trace, string member, int line)
        {
            _lock = lockObj;
            _trace = trace;
            Monitor.Enter(lockObj);

            if (trace != null)
                trace.Acquired(member, line);
        }

        /// <summary>锁已经由调用方 TryEnter 拿到,这里只负责记录与释放。
        /// The caller already holds the lock (via TryEnter); only record and release.</summary>
        public GateScope(object heldLock, GateTrace trace, string member, int line, bool alreadyHeld)
        {
            _lock = heldLock;
            _trace = trace;

            if (!alreadyHeld)
                Monitor.Enter(heldLock);

            if (trace != null)
                trace.Acquired(member, line);
        }

        public void Dispose()
        {
            try
            {
                if (_trace != null)
                    _trace.Releasing();
            }
            finally
            {
                Monitor.Exit(_lock);
            }
        }
    }

    internal sealed partial class Mt5Link : IDisposable
    {
        // 重连时 ConnectOnce 在 _gate 里最长攥这么久。没有缩短:带 pump 的首次同步在
        // 券商慢时本来就要十几秒,缩了会把"慢但能连上"变成"永远连不上"。交易入口改成
        // 连接不在就立刻回 LinkDownResult,不再排这把锁,这 30 秒也就不再卡下单。
        // How long ConnectOnce may hold _gate while reconnecting. Not shortened: the
        // initial pump sync can take over ten seconds on a slow broker. Trade entries now
        // return LinkDownResult at once while disconnected instead of queueing on _gate.
        private const uint ConnectTimeoutMs = 30000;

        private readonly Config _cfg;
        private readonly object _gate = new object();
        private readonly GateTrace _gateTrace = new GateTrace();

        /// <summary>拿 _gate 并记下调用处。用法:using (EnterGate()) { ... },等同 lock (_gate)。
        /// Takes _gate and records the call site; same as lock (_gate).</summary>
        private GateScope EnterGate([CallerMemberName] string member = "",
            [CallerLineNumber] int line = 0)
        {
            return new GateScope(_gate, _gateTrace, member, line);
        }

        /// <summary>
        /// 交易路径上(还没发出任何东西之前)的本地读用这个进锁:最多等 EffectiveFailFastMs,
        /// 等不到返回 false,调用方回 GateBusyResult("繁忙、未发出")。以前这几处是不限时
        /// 的 Monitor.Enter,锁被一次挂住的 MT5 调用攥着时,下单会跟着无限期干等,
        /// SendDealerRequest 里的 fail-fast 根本轮不到。gate_fail_fast_ms 不大于 0 时照旧死等。
        /// Lock entry for local reads on trade paths (before anything is sent): wait at
        /// most EffectiveFailFastMs and return false on timeout so the caller answers
        /// GateBusyResult ("busy, not sent"). These used to be untimed Monitor.Enter, so an
        /// order queued forever behind a hung MT5 call and never reached the fail-fast in
        /// SendDealerRequest. With gate_fail_fast_ms not above 0 it still waits indefinitely.
        /// </summary>
        private bool TryEnterGateFast(out GateScope scope, [CallerMemberName] string member = "",
            [CallerLineNumber] int line = 0)
        {
            int ms = EffectiveFailFastMs;
            if (ms <= 0)
            {
                scope = new GateScope(_gate, _gateTrace, member, line);
                return true;
            }

            if (!Monitor.TryEnter(_gate, ms))
            {
                scope = default(GateScope);
                return false;
            }

            scope = new GateScope(_gate, _gateTrace, member, line, true);
            return true;
        }

        /// <summary>给 *On(m, gate, ...) 这类既跑交易连接也跑查询通道的方法用:
        /// 只有传进来的是 _gate 才记录。/ For the *On helpers shared with read channels:
        /// records only when the lock is _gate.</summary>
        private GateScope EnterGateOf(object gate, [CallerMemberName] string member = "",
            [CallerLineNumber] int line = 0)
        {
            return new GateScope(gate, ReferenceEquals(gate, _gate) ? _gateTrace : null, member, line);
        }

        /// <summary>Monitor.TryEnter(_gate) 成功后调。/ Call after a successful TryEnter on _gate.</summary>
        private void NoteGateAcquired([CallerMemberName] string member = "",
            [CallerLineNumber] int line = 0)
        {
            _gateTrace.Acquired(member, line);
        }

        /// <summary>Monitor.Exit(_gate) 之前调。/ Call right before Monitor.Exit(_gate).</summary>
        private void NoteGateReleasing()
        {
            _gateTrace.Releasing();
        }

        // 已加进 Selected 列表的品种,避免重复调用 SelectedAdd
        private readonly HashSet<string> _selected =
            new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        // 本进程曾选中过的全部品种。Selected 列表是连接级状态,重连时 _selected 要
        // 清空,而这一份不清:它们就是这条网关实际交易过的品种,重连后整批重新选上,
        // 断线后的第一笔单就不必再等首个 tick(见 GetQuote)。
        // Every symbol ever selected by this process. The Selected list is per
        // connection so _selected is cleared on reconnect; this set is not, and gets
        // re-selected wholesale after a reconnect so the first order afterwards does
        // not wait for a first tick (see GetQuote).
        private readonly HashSet<string> _everSelected =
            new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        private CIMTManagerAPI _manager;
        private ManagerSink _sink;

        // 持仓订阅。开/平仓由服务器主动推,后端不必靠轮询才发现。
        // 探针实测:PositionSubscribe 返回 MT_RET_OK,回调在后台线程,
        // 且券商只推 ADD/DELETE 不推 UPDATE(浮盈仍需轮询)。
        private PositionSink _posSink;
        private volatile bool _posSubscribed;

        private DealSink _dealSink;
        private volatile bool _dealSubscribed;

        // 挂单订阅(只计数,验证用)。/ Pending-order subscription (counting only, for validation).
        private OrderSink _ordSink;
        private volatile bool _ordSubscribed;
        private int _ordSubscribedAt;

        private volatile bool _connected;
        private volatile bool _stopping;
        private Thread _watchdog;
        private Thread _selfHeal;

        // dealer 通道是否可用。代客下单必须先 DealerStart 成功,否则发出去的单
        // 收不到成交回执。
        //
        // 这个标志刻意与 _connected 分开:重连之后 DealerStart 可能失败(券商临时
        // 抽掉 RIGHT_TRADES_DEALER、或服务端一时不接受重入),而**连接本身是好的**。
        // 若把这种情况当成"重连失败"整体回退,查持仓、查余额这些只读接口会跟着一起
        // 不可用——为了下单不能用而让看盘也不能用,不划算。
        //
        // 所以这里的处理是:照常进入已连接状态,把 dealer 不可用记成 ERROR 日志并
        // 通过 /health 的 dealerActive 暴露出去,同时由 watchdog 每 10 秒单独重试
        // DealerStart。原本的故障形态是"下单静默失败直到人工重启",现在变成"看得见、
        // 且会自己恢复"。
        //
        // Whether the dealer channel is usable. Deliberately separate from
        // _connected: after a reconnect DealerStart can fail while the connection
        // itself is fine, and treating that as a failed reconnect would take the
        // read-only endpoints (positions, balance) down too — losing the ability to
        // watch the market because you can't trade is a bad trade. Instead we enter
        // the connected state as usual, log an ERROR, surface it via /health's
        // dealerActive, and let the watchdog retry DealerStart every 10s. The old
        // failure mode was "orders silently get no confirmation until someone
        // restarts it"; now it's visible and self-healing.
        private volatile bool _dealerActive;

        // 缓存: auto-resolve symbol suffix per (group, baseSymbol)。带 TTL,见下。
        // 这几份缓存改成 ConcurrentDictionary(2026-11-11):命中时不必进 _gate——以前账号检查、
        // 品种解析、手数校验即使全命中缓存也要先排 _gate,锁被别的调用占着时一笔单要干等几秒
        // (日志里的「账号可交易检查偏慢 1.5~15 秒」)。未命中照旧在 _gate 里读 MT5。
        // These caches are ConcurrentDictionary (2026-11-11) so a hit needs no _gate: the
        // account check, symbol resolve and lot check used to queue on _gate even when fully
        // cached, waiting seconds behind other holders. Misses still read MT5 under _gate.
        private readonly ConcurrentDictionary<string, TimedString> _symbolCache =
            new ConcurrentDictionary<string, TimedString>(StringComparer.OrdinalIgnoreCase);

        // 缓存: user's group per login。
        //
        // 以前这两个缓存永久有效、重连也不清:理由是"猜错后缀只是下单失败"。
        // 但券商把账号换组之后,这里会一直拿旧组名去解析品种,下单就**持续**失败
        // 直到 gateway 重启——不是失败一次,而是每一次。5 分钟 TTL 把"换组后不可
        // 交易"的窗口压到可接受,重连时也一并清空(断线期间最可能发生换组)。
        // These two used to live forever and survive reconnects, on the theory that
        // a wrong suffix only fails one order. But after a broker moves an account
        // to another group, the stale group name makes *every* order fail until the
        // gateway restarts. A 5-minute TTL bounds that window; both are also
        // cleared on reconnect, when a group change is most likely to have happened.
        private readonly ConcurrentDictionary<ulong, TimedString> _groupCache =
            new ConcurrentDictionary<ulong, TimedString>();

        private const int ResolveCacheTtlMs = 5 * 60 * 1000;

        private struct TimedString
        {
            public string Value;
            public int AtTickCount;
            public bool Missing;   // 仅品种缓存用:本组没有这个品种 / symbol cache only: not in the group
        }

        private static bool Fresh(TimedString entry)
        {
            // age 为负说明 TickCount 回绕(约 49.7 天一次)或条目来自"未来":一律当过期。
            // 只判 < TTL 的话负数永远算新鲜,缓存会卡住近 25 天不刷新。与 _tradableCache 一致。
            // A negative age means TickCount wrapped (every ~49.7 days); treat it as stale.
            // With only "< TTL" a negative age stays fresh for ~25 days. Matches _tradableCache.
            int age = unchecked(Environment.TickCount - entry.AtTickCount);
            return age >= 0 && age < ResolveCacheTtlMs;
        }

        // 缓存:品种手数限制(volMin/volMax/volStep)。每次开仓都要校验手数,
        // 原本每次都进 _gate 锁查一次 MT5。这些值几乎不变,缓存后既省一次
        // 往返,更重要的是少占 _gate 锁——那把锁串行化所有 MT5 调用,
        // 少占锁直接提升并发下单能力。断线重连时清空。
        // Symbol volume limits cache. Every open validates lot size, which used
        // to hit MT5 under _gate each time. These values rarely change; caching
        // saves a round trip and — more importantly — reduces _gate contention,
        // since that lock serialises every MT5 call. Cleared on reconnect.
        private readonly ConcurrentDictionary<string, SymbolLimits> _limitsCache =
            new ConcurrentDictionary<string, SymbolLimits>(StringComparer.OrdinalIgnoreCase);

        // 缓存:交易前的账号校验结果(账号是否存在 + 组是否在白名单)。
        //
        // 与 _groupCache 不同,这里**必须带 TTL**:白名单校验是安全边界,
        // 券商把账号移出允许交易的组之后,永久缓存会让它继续能下单直到
        // gateway 重启。_groupCache 用在 ResolveSymbol 里没这个问题
        // (猜错后缀只是下单失败),所以那边可以永久缓存。
        //
        // Tradability check cache (account exists + group allowed). Unlike
        // _groupCache this MUST expire: the whitelist is a security boundary, so
        // a permanent entry would keep letting an account trade after the broker
        // moved it out of an allowed group, until the gateway restarts.
        private readonly ConcurrentDictionary<ulong, TradableEntry> _tradableCache =
            new ConcurrentDictionary<ulong, TradableEntry>();

        private const int TradableCacheTtlMs = 60000;

        /// <summary>品种手数限制。</summary>
        internal struct SymbolLimits
        {
            public double VolMin;
            public double VolMax;
            public double VolStep;
            // 该品种允许的成交模式位掩码(CIMTConSymbol.EnFillingFlags:FOK=1 / IOC=2 / BOC=4)。
            // 与手数限制同一次 SymbolGet 读出来,不额外多一次往返。
            // Allowed filling modes; read in the same SymbolGet as the volume limits.
            public uint FillFlags;
        }

        /// <summary>账号可交易性的缓存条目。Group 留着供日志与错误信息用。</summary>
        private struct TradableEntry
        {
            public bool Exists;
            public string Group;
            public MTRetCode Res;
            public int AtTickCount;
        }

        public Mt5Link(Config cfg)
        {
            _cfg = cfg;
            _servers = new ServerPool(cfg);
            _tradeCursor = _servers.NewCursor("交易连接");
        }

        /// <summary>接入服务器名单与各连接的位置(见 ServerPool.cs)。/ Access-server failover state.</summary>
        private readonly ServerPool _servers;
        private readonly ServerCursor _tradeCursor;

        /// <summary>/health 的 accessServers 段。detail=false(没带 token)时不给地址和报错。
        /// The accessServers block of /health; without detail, no addresses or errors.</summary>
        internal void WriteAccessServers(JsonWriter j, bool detail)
        {
            AccessServer[] servers = _servers.Servers;

            j.BeginObject("accessServers")
                .Field("switches", (uint)_servers.Switches)
                .Field("failoverAfter", (uint)_servers.FailoverAfter)
                .Field("emergencyEnabled", _cfg.EmergencyFailover)
                .Field("allDown", _servers.AllDown);

            j.BeginArray("servers");
            foreach (AccessServer s in servers)
            {
                j.BeginObject().Field("name", AccessServerLabel(servers, s));
                if (detail)
                    j.Field("address", s.Address);
                j.Field("emergency", s.Emergency).EndObject();
            }
            j.EndArray();

            j.BeginArray("connections");
            foreach (ServerCursor c in _servers.Cursors)
            {
                AccessServer cur = c.Current;
                j.BeginObject()
                    .Field("owner", c.Owner)
                    .Field("server", AccessServerLabel(servers, cur));
                if (detail)
                    j.Field("address", cur.Address);
                j.Field("connected", c.Connected)
                    .Field("consecutiveFails", (uint)c.ConsecutiveFails)
                    .Field("switches", (uint)c.Switches);
                if (detail)
                    j.Field("lastError", c.LastError);
                j.EndObject();
            }
            j.EndArray();
            j.EndObject();
        }

        /// <summary>没起名字的接入服务器用序号代替,免得看不出连的是哪台。
        /// Unnamed servers are shown by position.</summary>
        private static string AccessServerLabel(AccessServer[] servers, AccessServer s)
        {
            return string.IsNullOrEmpty(s.Name) ? "#" + (Array.IndexOf(servers, s) + 1) : s.Name;
        }

        public bool IsConnected
        {
            get { return _connected; }
        }

        // 供 /health 暴露。false 表示连接正常但代客下单不可用——运维看到这个就该
        // 去查 manager 账号的 RIGHT_TRADES_DEALER 权限,而不是盲目重启进程。
        // Exposed via /health. False means the connection is fine but placing
        // orders on behalf of clients is not available.
        public bool IsDealerActive
        {
            get { return _dealerActive; }
        }

        internal void MarkConnected(bool value)
        {
            if (!value)
            {
                // 断开时服务器侧的订阅就已经清空了。以前这里只翻 _connected,而
                // watchdog 只在 `!_connected` 的分支里重建订阅——SDK 自己完成一次
                // 断-连(OnDisconnect 紧跟 OnConnect)时,watchdog 那一秒看到的已经是
                // _connected==true,于是 _posSubscribed/_dealSubscribed 仍是 true 而
                // 服务器那边早就没有订阅了:事件永久不再到达,/health 还显示订阅"在"。
                // 在这里就把标志放倒,并请 watchdog 在"连着"的分支里补订阅。
                // The server clears our subscriptions on disconnect. This used to only
                // flip _connected, while resubscription lived in the watchdog's
                // "not connected" branch — so an SDK-internal reconnect (OnDisconnect
                // immediately followed by OnConnect) left both flags true with no
                // server-side subscription: events stop forever and /health still says
                // they are up. Lower the flags here and ask for a rebuild.
                _posSubscribed = false;
                _dealSubscribed = false;
                _ordSubscribed = false;
                _tickSubscribed = false;
                _needResubscribe = true;

                // dealer 通道也随连接一起没了。以前这个标志断线后仍是 true,SDK 自己重连
                // 回来时没人重开 dealer,下单全部白等 60 秒超时,/health 还显示 dealer 正常。
                // The dealer channel dies with the connection. This used to stay true, so
                // after an SDK self-reconnect nobody restarted it and every order sat out
                // the 60s timeout while /health still said dealerActive.
                _dealerActive = false;

                // 正在等回执的请求一个也等不到了(旧会话上的回执不会再来)。立刻叫醒它们,
                // 按"结果未知"回给后端,而不是每笔都干等满 60 秒。
                // Requests waiting for an answer will never get one on the dead session.
                // Wake them now as "outcome unknown" instead of each waiting 60s.
                foreach (DealerSink s in _liveSinks.Keys)
                    s.CancelLinkDropped();

                // 断线期间推送会丢:事件流里留个记号,后端恢复后整体重读。
                // Pushes are lost while down: mark it so the backend resyncs afterwards.
                if (_connected)
                {
                    try { Events.Publish("link", 0, j => j.Field("state", "down")); }
                    catch { }

                    // 记到接入服务器游标上:够次数,下一次重连就换台。
                    // Count it against the access server; enough drops move the next reconnect.
                    _tradeCursor.NoteDropped("交易连接断开");
                }
            }
            else if (!_connected)
            {
                // SDK 自己连回来了(OnConnect)。/ The SDK reconnected by itself.
                _tradeCursor.NoteConnected();
            }

            _connected = value;
        }

        /// <summary>连接翻转过,订阅需要重建。由 watchdog 在"已连接"分支里消费。
        /// Set on any disconnect; consumed by the watchdog's connected branch.</summary>
        private volatile bool _needResubscribe;

        /// <summary>正在等回执的 dealer 请求。断线时逐个叫醒。
        /// Dealer requests awaiting an answer; woken on disconnect.</summary>
        private readonly System.Collections.Concurrent.ConcurrentDictionary<DealerSink, byte> _liveSinks =
            new System.Collections.Concurrent.ConcurrentDictionary<DealerSink, byte>();

        //+------------------------------------------------------------------+
        //| 启动 dealer 通道,记录结果。返回是否成功。                        |
        //|                                                                  |
        //| 首次启动与重连后重试共用这一处,避免两边对返回码的处理长歪。      |
        //| 只在状态发生翻转时打日志:watchdog 每 10 秒重试一次,权限被永久吊销 |
        //| 时不能把日志刷满(那正是 #9 刚治过的病)。                          |
        //+------------------------------------------------------------------+
        private MTRetCode TryStartDealer(string reason)
        {
            MTRetCode res;
            using (EnterGate())
            {
                res = _manager.DealerStart();
            }

            bool ok = res == MTRetCode.MT_RET_OK;
            if (ok)
            {
                if (!_dealerActive)
                    Log.Info("dealer 通道已启动({0})", reason);
            }
            else if (_dealerActive)
            {
                // 由可用翻转为不可用:这一条必须显眼,它意味着此刻所有下单都拿不到回执。
                Log.Error("DealerStart 失败:{0}({1})。代客下单将无法收到成交回执,"
                    + "通常是 manager 账号缺 RIGHT_TRADES_DEALER 权限;watchdog 会每 10 秒重试。",
                    res, reason);
            }

            _dealerActive = ok;
            return res;
        }

        //+------------------------------------------------------------------+
        //| 加载 SDK 并建立首次连接                                          |
        //+------------------------------------------------------------------+
        public void Start()
        {
            MTRetCode res = SMTManagerAPIFactory.Initialize(null);
            if (res != MTRetCode.MT_RET_OK)
                throw new Exception("加载 Manager API 失败:" + res +
                    "(确认 MT5APIManager64.dll 与 exe 同目录)");

            uint version;
            res = SMTManagerAPIFactory.GetVersion(out version);
            if (res != MTRetCode.MT_RET_OK)
                throw new Exception("获取 Manager API 版本失败:" + res);

            if (version != SMTManagerAPIFactory.ManagerAPIVersion)
                throw new Exception(string.Format(
                    "Manager API 版本不匹配:DLL={0},需要={1}",
                    version, SMTManagerAPIFactory.ManagerAPIVersion));

            _manager = SMTManagerAPIFactory.CreateManager(
                SMTManagerAPIFactory.ManagerAPIVersion, out res);

            if (_manager == null || res != MTRetCode.MT_RET_OK)
                throw new Exception("创建 manager 接口失败:" + res);

            Log.Info("Manager API 已加载(版本 {0})", version);

            // 首次连接:名单里每台试一次,全都连不上才让进程启动失败。
            // First connect: try each listed server once; fail startup only if all fail.
            MTRetCode cres = ConnectFirstAvailable();
            if (cres != MTRetCode.MT_RET_OK)
                throw new Exception("连接 MT5 失败:" + cres + " " + DescribeConnectError(cres));

            // dealer 通道:代客下单必须先启动。
            // 首次启动仍然是硬失败——带着不能下单的通道把服务跑起来毫无意义,不如
            // 当场退出让人看见。**重连之后**的处理不同,见 _dealerActive 的说明。
            // First start still fails hard: booting a gateway that cannot place
            // orders is pointless. Post-reconnect handling differs — see _dealerActive.
            MTRetCode dres = TryStartDealer("首次启动");
            if (dres != MTRetCode.MT_RET_OK)
                throw new Exception("DealerStart 失败:" + dres +
                    "(通常是 manager 账号缺 RIGHT_TRADES_DEALER 权限)");

            SubscribePositions();
            SubscribeDeals();
            SubscribeOrders();
            SubscribeTicks();

            // 配置里点名的品种在启动时就选上,进程起来后的第一笔单不等首个 tick。
            // Pre-select the configured symbols so the very first order after start
            // does not wait for a first tick.
            PreselectSymbols(_cfg.PreselectSymbols, "启动");

            // 查询通道:连不上不影响启动,查询自动走交易连接。
            // Query channels: a failure never blocks startup; queries fall back to the
            // trading link.
            //
            // 连接与重连放在自己的线程里,不再占 watchdog,也不再拖慢启动:每条通道连接
            // 最长等 15 秒,券商慢或连不上时两条就是 30 秒——以前这段时间 watchdog 整个
            // 停着(交易连接的半开探测、重连、dealer 重试都跟着推迟),启动时则是 HTTP 迟迟
            // 不开始监听,后端把全部网关用户判离线。
            // Connects and reconnects run on their own thread, off the watchdog and off
            // the startup path: each channel may wait 15s to connect, so a slow broker
            // used to stall the watchdog (half-open probe, reconnect, dealer retry) or
            // delay the HTTP listener at startup by up to 30s.
            if (_cfg.ReadChannels > 0)
            {
                _reads = new ReadPool(_cfg, _servers);
                _readsKeeper = new Thread(ReadPoolLoop);
                _readsKeeper.IsBackground = true;
                _readsKeeper.Name = "mt5-read-channels";
                _readsKeeper.Start();
                Log.Info("查询通道 {0} 条,后台连接中(连上之前查询走交易连接)", _reads.Count);
            }

            _watchdog = new Thread(WatchdogLoop);
            _watchdog.IsBackground = true;
            _watchdog.Name = "mt5-watchdog";
            _watchdog.Start();

            // 自愈检查单独一条线程,且永远不会无限期地等 _gate(见 SelfHealLoop)。
            // Self-heal runs on its own thread that never blocks on _gate (see SelfHealLoop).
            _selfHeal = new Thread(SelfHealLoop);
            _selfHeal.IsBackground = true;
            _selfHeal.Name = "mt5-selfheal";
            _selfHeal.Start();
        }

        /// <summary>
        /// 把一批品种加进 Selected 列表,让服务器开始推它们的行情。
        ///
        /// 只处理还没选中的;逐个加而不用 SelectedAddBatch,是为了一个名字写错不至于
        /// 连累整批,并且能把写错的那个点名记进日志。
        /// Adds symbols to the Selected list so the server streams their ticks. One
        /// at a time rather than SelectedAddBatch so a single bad name neither sinks
        /// the batch nor goes unnamed in the log.
        /// </summary>
        private void PreselectSymbols(IEnumerable<string> symbols, string reason)
        {
            int added = 0;

            using (EnterGate())
            {
                foreach (string s in symbols)
                {
                    if (string.IsNullOrEmpty(s) || !_selected.Add(s))
                        continue;

                    MTRetCode r = _manager.SelectedAdd(s);
                    if (r != MTRetCode.MT_RET_OK)
                    {
                        _selected.Remove(s);
                        Log.Warn("预选品种 {0} 失败:{1}(preselect_symbols 要填券商的真实品种名,含后缀)", s, r);
                        continue;
                    }

                    _selectedFast[s] = 0;
                    _everSelected.Add(s);
                    added++;
                }
            }

            if (added > 0)
                Log.Info("已预选 {0} 个品种({1}),这些品种的首笔下单不必等首个 tick", added, reason);
        }

        //+------------------------------------------------------------------+
        //| 建立持仓订阅。失败不抛异常——订阅只是延迟优化,后端仍有轮询兜底, |
        //| 不该因为券商不给权限就让整个 gateway 起不来。                    |
        //+------------------------------------------------------------------+
        private void SubscribePositions()
        {
            try
            {
                using (EnterGate())
                {
                    // 托管 sink 内部持有原生指针,构造后必须先 RegisterSink,
                    // 否则传进去的是空指针,订阅会返回 MT_RET_ERR_PARAMS。
                    PositionSink sink = new PositionSink();
                    sink.Ring = Events;
                    MTRetCode reg = sink.RegisterSink();

                    if (reg != MTRetCode.MT_RET_OK)
                    {
                        Log.Warn("PositionSink.RegisterSink 失败:{0},持仓改由轮询兜底", reg);
                        return;
                    }

                    MTRetCode sub = _manager.PositionSubscribe(sink);
                    if (sub != MTRetCode.MT_RET_OK)
                    {
                        Log.Warn("PositionSubscribe 失败:{0},持仓改由轮询兜底", sub);
                        return;
                    }

                    // 重连重建时先退掉上一份订阅。以前直接用新 sink 覆盖字段,旧的仍注册
                    // 在原生层——断线重连是常态(含 SDK 自愈那条分支),每次都漏一个。
                    // Unsubscribe the previous sink before replacing it: the field used
                    // to be overwritten while the old sink stayed registered natively,
                    // leaking one per reconnect (including the SDK self-heal branch).
                    if (_posSink != null)
                    {
                        try { _manager.PositionUnsubscribe(_posSink); }
                        catch (Exception ex) { Log.Warn("退订旧持仓 sink 失败:{0}", ex.Message); }
                    }

                    _posSink = sink;
                    _posSubscribed = true;
                    Log.Info("持仓订阅已建立:开平仓将即时推送");
                }
            }
            catch (Exception ex)
            {
                Log.Error("建立持仓订阅异常:{0}", ex.Message);
            }
        }

        //+------------------------------------------------------------------+
        //| 建立成交订阅。与持仓订阅同样：失败不抛异常——订阅只是延迟优化,     |
        //| 后端仍有 3 秒轮询兜底,不该因为券商不给权限就让整个 gateway 起不来。|
        //|                                                                  |
        //| Establish the deal subscription. Like positions, a failure is not |
        //| fatal: this is a latency optimization and the backend still has   |
        //| its 3-second fallback scan.                                       |
        //+------------------------------------------------------------------+
        private void SubscribeDeals()
        {
            try
            {
                using (EnterGate())
                {
                    // 与 PositionSink 相同的陷阱:托管 sink 内部持有原生指针,构造后
                    // 必须先 RegisterSink,否则传进去的是空指针,订阅会返回
                    // MT_RET_ERR_PARAMS。
                    // Same trap as PositionSink: the managed sink holds a native
                    // pointer and must be registered before subscribing.
                    DealSink sink = new DealSink();
                    sink.Ring = Events;
                    MTRetCode reg = sink.RegisterSink();

                    if (reg != MTRetCode.MT_RET_OK)
                    {
                        Log.Warn("DealSink.RegisterSink 失败:{0},平仓明细改由轮询兜底", reg);
                        return;
                    }

                    MTRetCode sub = _manager.DealSubscribe(sink);
                    if (sub != MTRetCode.MT_RET_OK)
                    {
                        Log.Warn("DealSubscribe 失败:{0},平仓明细改由轮询兜底", sub);
                        return;
                    }

                    // 同 SubscribePositions:先退订旧 sink,免得每次重连漏一个。
                    // Same as SubscribePositions: drop the old sink first.
                    if (_dealSink != null)
                    {
                        try { _manager.DealUnsubscribe(_dealSink); }
                        catch (Exception ex) { Log.Warn("退订旧成交 sink 失败:{0}", ex.Message); }
                    }

                    _dealSink = sink;
                    _dealSubscribed = true;
                    Log.Info("成交订阅已建立:平仓将即时触发明细拉取");
                }
            }
            catch (Exception ex)
            {
                Log.Error("建立成交订阅异常:{0}", ex.Message);
            }
        }

        //+------------------------------------------------------------------+
        //| 挂单订阅:只为验证(见 OrderSink)。失败不抛异常、不影响任何业务。  |
        //| sink 持原生指针:构造后先 RegisterSink 再订阅;字段一直保留引用,    |
        //| 重连重建时先退订旧的,Dispose 时先 Unsubscribe——与持仓订阅同一套。  |
        //+------------------------------------------------------------------+
        private void SubscribeOrders()
        {
            try
            {
                using (EnterGate())
                {
                    OrderSink sink = new OrderSink();
                    sink.Ring = Events;
                    MTRetCode reg = sink.RegisterSink();

                    if (reg != MTRetCode.MT_RET_OK)
                    {
                        Log.Warn("OrderSink.RegisterSink 失败:{0},挂单验证计数不可用(不影响业务)", reg);
                        return;
                    }

                    MTRetCode sub = _manager.OrderSubscribe(sink);
                    if (sub != MTRetCode.MT_RET_OK)
                    {
                        Log.Warn("OrderSubscribe 失败:{0},挂单验证计数不可用(不影响业务)", sub);
                        return;
                    }

                    if (_ordSink != null)
                    {
                        try { _manager.OrderUnsubscribe(_ordSink); }
                        catch (Exception ex) { Log.Warn("退订旧挂单 sink 失败:{0}", ex.Message); }
                    }

                    _ordSink = sink;
                    _ordSubscribedAt = Environment.TickCount;
                    _ordSubscribed = true;
                    Log.Info("挂单订阅已建立(只计数,用于验证本地 pump 能否代替 /orders 服务器查询)");
                }
            }
            catch (Exception ex)
            {
                Log.Error("建立挂单订阅异常:{0}", ex.Message);
            }
        }

        // 挂单验证计数,/health 暴露。本地 pump 结果与服务器结果对比:只记数与日志,
        // /orders 始终返回服务器结果。
        // Pending-order validation counters on /health. Local pump vs server result;
        // /orders always returns the server result.
        private int _ordCompared;
        private int _ordSetMismatch;
        private int _ordFieldMismatch;
        private int _ordMismatchLogged;

        public int OrderAddEvents { get { OrderSink s = _ordSink; return s == null ? 0 : s.AddCount; } }
        public int OrderUpdateEvents { get { OrderSink s = _ordSink; return s == null ? 0 : s.UpdateCount; } }
        public int OrderDeleteEvents { get { OrderSink s = _ordSink; return s == null ? 0 : s.DeleteCount; } }
        public int OrdersCompared { get { return Thread.VolatileRead(ref _ordCompared); } }
        public int OrdersSetMismatch { get { return Thread.VolatileRead(ref _ordSetMismatch); } }
        public int OrdersFieldMismatch { get { return Thread.VolatileRead(ref _ordFieldMismatch); } }
        public bool OrderSubscribed { get { return _ordSubscribed; } }

        /// <summary>
        /// 把某账号的服务器挂单结果与本地 pump 库(OrderGetOpen)对比并计数。**只观测**:
        /// 不改 /orders 的返回值,拿不到 _gate(下单在用)就跳过这一次,任何异常吞掉。
        /// 订阅刚建立/重建后 30 秒内不比(pump 还在同步)。
        /// Compares the server's pending orders for a login with the local pump
        /// (OrderGetOpen) and counts. Observation only: never changes what /orders returns,
        /// skips when _gate is busy, swallows every exception, and stays quiet for 30s after
        /// (re)subscribing while the pump syncs.
        /// </summary>
        public void CompareLocalOrders(ulong login, OrderInfo[] server)
        {
            try
            {
                if (server == null || !_ordSubscribed || !_connected || _lastOrdersLocal)
                    return;

                if (unchecked(Environment.TickCount - _ordSubscribedAt) < 30000)
                    return;

                OrderInfo[] local;

                if (!Monitor.TryEnter(_gate, 0))
                    return;

                NoteGateAcquired();

                try
                {
                    if (_manager == null)
                        return;

                    using (CIMTOrderArray arr = _manager.OrderCreateArray())
                    {
                        MTRetCode r = _manager.OrderGetOpen(login, arr);

                        if (r == MTRetCode.MT_RET_ERR_NOTFOUND)
                        {
                            local = new OrderInfo[0];
                        }
                        else if (r != MTRetCode.MT_RET_OK)
                        {
                            return;
                        }
                        else
                        {
                            uint total = arr.Total();
                            System.Collections.Generic.List<OrderInfo> list =
                                new System.Collections.Generic.List<OrderInfo>();

                            for (uint i = 0; i < total; i++)
                            {
                                CIMTOrder o = arr.Next(i);
                                if (o == null)
                                    continue;

                                list.Add(new OrderInfo
                                {
                                    Ticket = o.Order(),
                                    Symbol = o.Symbol(),
                                    Type = o.Type(),
                                    Volume = SMTMath.VolumeToDouble(o.VolumeCurrent()),
                                    PriceOrder = o.PriceOrder(),
                                    StopLoss = o.PriceSL(),
                                    TakeProfit = o.PriceTP(),
                                    Comment = o.Comment()
                                });
                            }

                            local = list.ToArray();
                        }
                    }
                }
                finally
                {
                    NoteGateReleasing();
                    Monitor.Exit(_gate);
                }

                Interlocked.Increment(ref _ordCompared);

                bool setDiff = local.Length != server.Length;
                bool fieldDiff = false;
                string detail = "";

                if (!setDiff)
                {
                    foreach (OrderInfo s in server)
                    {
                        OrderInfo l = null;
                        foreach (OrderInfo x in local)
                        {
                            if (x.Ticket == s.Ticket)
                            {
                                l = x;
                                break;
                            }
                        }

                        if (l == null)
                        {
                            setDiff = true;
                            break;
                        }

                        if (l.Type != s.Type
                            || Math.Abs(l.Volume - s.Volume) > 1e-9
                            || Math.Abs(l.PriceOrder - s.PriceOrder) > 1e-9
                            || Math.Abs(l.StopLoss - s.StopLoss) > 1e-9
                            || Math.Abs(l.TakeProfit - s.TakeProfit) > 1e-9)
                        {
                            fieldDiff = true;
                            detail = string.Format("#{0} 服务器 价{1} SL{2} TP{3} 量{4} / 本地 价{5} SL{6} TP{7} 量{8}",
                                s.Ticket, s.PriceOrder, s.StopLoss, s.TakeProfit, s.Volume,
                                l.PriceOrder, l.StopLoss, l.TakeProfit, l.Volume);
                            break;
                        }
                    }
                }

                if (!setDiff && !fieldDiff)
                    return;

                if (setDiff)
                {
                    Interlocked.Increment(ref _ordSetMismatch);
                    detail = string.Format("挂单数 服务器 {0} / 本地 {1}", server.Length, local.Length);
                }
                else
                {
                    Interlocked.Increment(ref _ordFieldMismatch);
                }

                // 日志限量:前 20 条必记,之后每 100 条一条,免得验证期刷屏。
                // Log the first 20, then one in 100.
                int n = Interlocked.Increment(ref _ordMismatchLogged);
                if (n <= 20 || n % 100 == 0)
                    Log.Warn("挂单本地 pump 与服务器结果不一致(第 {0} 次,仅计数,返回值仍以服务器为准):login={1} {2}",
                        n, login, detail);

                // 强制开着本地读(local_orders=true)时,一有差异就停用 5 分钟;自动启用的
                // 那种在差异计数 >0 后本来就不再启用。
                // With local_orders forced on, a mismatch suspends local reads for 5 minutes;
                // auto-enabled reads stop by themselves once a mismatch is counted.
                if (_cfg.LocalOrders)
                    SuspendMirror("挂单 " + detail);
            }
            catch
            {
            }
        }

        /// <summary>
        /// 取走订阅积压的开/平仓事件。后端每轮调一次,拿到就立即推前端。
        /// 订阅没建立时返回空数组,后端退回纯轮询,行为与改动前一致。
        /// </summary>
        public PositionEvent[] DrainPositionEvents()
        {
            PositionSink sink = _posSink;
            if (sink == null)
                return new PositionEvent[0];

            // 不进 _gate:队列是 ConcurrentQueue,自己就是线程安全的,
            // 而 _gate 上排着 MT5 调用,没必要为读队列去等锁。
            return sink.DequeueAll();
        }

        /// <summary>订阅是否可用。/health 里暴露,便于确认延迟优化生效。</summary>
        public bool PositionSubscribed
        {
            get { return _posSubscribed; }
        }

        /// <summary>积压事件数。持续不为 0 说明后端没在消费。</summary>
        public int PositionEventBacklog
        {
            get
            {
                PositionSink sink = _posSink;
                return sink == null ? 0 : sink.QueueSize;
            }
        }

        /// <summary>收到过的持仓 UPDATE 事件数。/health 诊断用,见 PositionSink。</summary>
        public int PositionUpdateEvents
        {
            get
            {
                PositionSink sink = _posSink;
                return sink == null ? 0 : sink.UpdateCount;
            }
        }

        /// <summary>
        /// 取走订阅积压的成交事件。语义与 DrainPositionEvents 一致：破坏性读取，
        /// 订阅没建立时返回空数组，后端退回纯轮询。
        /// Drain queued deal events; destructive read, empty when unsubscribed.
        /// </summary>
        public DealEvent[] DrainDealEvents()
        {
            DealSink sink = _dealSink;
            if (sink == null)
                return new DealEvent[0];

            return sink.DequeueAll();
        }

        /// <summary>成交订阅是否可用。后端据此决定兜底扫描用 3 秒还是 15 秒。</summary>
        public bool DealSubscribed
        {
            get { return _dealSubscribed; }
        }

        /// <summary>成交事件积压数。</summary>
        public int DealEventBacklog
        {
            get
            {
                DealSink sink = _dealSink;
                return sink == null ? 0 : sink.QueueSize;
            }
        }

        //+------------------------------------------------------------------+
        //| 诊断用:只连接,不启动 DealerStart                                  |
        //+------------------------------------------------------------------+
        public void ConnectOnly()
        {
            MTRetCode res = SMTManagerAPIFactory.Initialize(null);
            if (res != MTRetCode.MT_RET_OK)
                throw new Exception("加载 Manager API 失败:" + res);

            uint version;
            res = SMTManagerAPIFactory.GetVersion(out version);
            if (res != MTRetCode.MT_RET_OK)
                throw new Exception("获取版本失败:" + res);

            if (version != SMTManagerAPIFactory.ManagerAPIVersion)
                throw new Exception(string.Format("API 版本不匹配:DLL={0},需要={1}",
                    version, SMTManagerAPIFactory.ManagerAPIVersion));

            _manager = SMTManagerAPIFactory.CreateManager(
                SMTManagerAPIFactory.ManagerAPIVersion, out res);
            if (_manager == null || res != MTRetCode.MT_RET_OK)
                throw new Exception("创建 manager 接口失败:" + res);

            Log.Info("Manager API 已加载(版本 {0})", version);

            res = ConnectFirstAvailable();
            if (res != MTRetCode.MT_RET_OK)
                throw new Exception("连接失败:" + res + " " + DescribeConnectError(res));

            Log.Info("已连接(未启动 dealer 通道)");
        }

        /// <summary>
        /// 每次连接前换一个新的连接状态回调,旧的作废。调用方持有 _gate。
        ///
        /// 托管 sink 要先 RegisterSink 再 Subscribe。这里以前漏了登记,Subscribe 一直返回
        /// MT_RET_ERR_PARAMS、返回码又没人看,于是断线回调从来没有生效过,断线只能靠探测
        /// 约 20 秒后才发现(2026-12-26 实测)。
        ///
        /// 每次换新的,是为了认得出上一次连接迟到的 OnDisconnect:到旧 sink 上的直接忽略,到新 sink
        /// 上、但这次还没连上的也忽略(ManagerSink._up),不会把刚连好的新连接标成断开、再多重连一次。
        /// Fresh connection-state sink per connect; the old one is retired. Caller holds _gate.
        /// A managed sink must be registered before subscribing; that step was missing, so
        /// Subscribe returned MT_RET_ERR_PARAMS unnoticed and drops were only seen by the probe
        /// ~20s later. A new sink per connect also lets a late OnDisconnect from the previous
        /// session be told apart (retired sink, or one that isn't up yet) instead of tearing down the new link.
        /// </summary>
        private void RenewSink()
        {
            ManagerSink sink = new ManagerSink(this);
            MTRetCode res = sink.RegisterSink();
            if (res == MTRetCode.MT_RET_OK)
                res = _manager.Subscribe(sink);

            if (res != MTRetCode.MT_RET_OK)
            {
                Log.Error("连接状态订阅失败:{0},断线要靠定时探测才能发现", res);
                return;
            }

            ManagerSink old = _sink;
            _sink = sink;

            if (old != null)
            {
                old.Retire();
                try { _manager.Unsubscribe(old); }
                catch (Exception ex) { Log.Warn("退订旧连接状态 sink 失败:{0}", ex.Message); }
            }
        }

        private MTRetCode ConnectOnce()
        {
            using (EnterGate())
            {
                RenewSink();

                // 只订阅需要的数据,不用 PUMP_MODE_FULL:
                // 全量推送会带来大量无用流量和内存占用。
                MTRetCode res = _manager.Connect(
                    _tradeCursor.Address,
                    _cfg.ManagerLogin,
                    _cfg.ManagerPassword,
                    null,
                    CIMTManagerAPI.EnPumpModes.PUMP_MODE_USERS |
                    CIMTManagerAPI.EnPumpModes.PUMP_MODE_ORDERS |
                    CIMTManagerAPI.EnPumpModes.PUMP_MODE_POSITIONS |
                    CIMTManagerAPI.EnPumpModes.PUMP_MODE_SYMBOLS |
                    // 假日表也要订阅:不订阅时 HolidayTotal() 恒为 0 且不报错,圣诞那天网关一直
                    // 以为能交易,而 dealer 通道不受 MT5 客户端那道休市检查约束,单子真的成交了
                    // (2026-12-25)。/ Holidays need their own pump flag: without it HolidayTotal() is
                    // silently 0, so on Christmas the gateway thought the market was open - and dealer
                    // requests bypass the client-side session check, so orders really filled.
                    CIMTManagerAPI.EnPumpModes.PUMP_MODE_HOLIDAYS,
                    ConnectTimeoutMs);

                if (res == MTRetCode.MT_RET_OK)
                {
                    if (_sink != null)
                        _sink.NoteUp();
                    _tradeCursor.NoteConnected();
                    _connected = true;
                    Log.Info("交易连接已连上 {0}", _tradeCursor.Current);
                }

                return res;
            }
        }

        /// <summary>
        /// 启动时用:从名单第一台开始,每台试一次。密码/权限错误换哪台都一样,不再往下试。
        /// Startup: try each listed server once, starting from the first. Auth errors
        /// would be the same everywhere, so they stop the loop.
        /// </summary>
        private MTRetCode ConnectFirstAvailable()
        {
            MTRetCode res = MTRetCode.MT_RET_ERR_NETWORK;
            for (int i = 0; i < _servers.Count; i++)
            {
                res = ConnectOnce();
                if (res == MTRetCode.MT_RET_OK)
                    return res;

                Log.Error("交易连接连 {0} 失败:{1} {2}", _tradeCursor.Current, res, DescribeConnectError(res));

                if (res.ToString().StartsWith("MT_RET_AUTH") || res == MTRetCode.MT_RET_ERR_PERMISSIONS)
                    return res;

                if (!_tradeCursor.ForceNext(res.ToString()))
                    return res;

                try { using (EnterGate()) { _manager.Disconnect(); } }
                catch { }
            }
            return res;
        }

        public static string DescribeConnectError(MTRetCode res)
        {
            switch (res)
            {
                case MTRetCode.MT_RET_ERR_NETWORK:
                case MTRetCode.MT_RET_ERR_CONNECTION:
                    return "-> 地址/端口不通,或本机 IP 不在服务器白名单";
                case MTRetCode.MT_RET_ERR_PERMISSIONS:
                    return "-> 该账号没有 Manager 连接权限";
                default:
                    if (res.ToString().StartsWith("MT_RET_AUTH"))
                        return "-> 账号或密码错误";
                    return "";
            }
        }

        /// <summary>半开探测的间隔与容忍次数。10 秒一探、连续 2 次失败才动手:
        /// 一次偶发失败仍不会把正常连接踢掉,而发现时延从原来的 90 秒压到 20 秒上下
        /// ——半开期间每一笔下单都要白等满 dealer 超时,这段时延就是用户直接看到的。
        /// Probe cadence and tolerance: one blip still never kills a healthy link, but
        /// detection drops from ~90s to ~20s — every order during a half-open waits out
        /// the dealer timeout, so this latency is exactly what users feel.</summary>
        private const int HeartbeatEverySec = 10;
        private const int HeartbeatFailLimit = 2;

        /// <summary>
        /// 下单等回执超时、或等待中连接断开时置位:watchdog 下一圈(1 秒内)立刻补一次
        /// 探测,不必等满 HeartbeatEverySec。dealer 超时往往就是半开的第一个信号。
        /// Raised on a dealer timeout or a drop mid-wait; the watchdog probes on its next
        /// pass instead of waiting for the regular slot. A dealer timeout is often the
        /// first sign of a half-open link.
        /// </summary>
        private volatile bool _probeRequested;

        /// <summary>
        /// 交易连接上最近一次确认"服务器回过话"的时刻:dealer 回执到达、或探测成功。
        /// 一个探测周期内有过回执,就说明这条连接此刻是通的,定时探测直接跳过——
        /// 探测要在 _gate 里做一次服务器往返,行情忙、下单密的时候正是最不该和下单
        /// 抢锁的时候,而那时恰好总有新鲜的回执。
        /// Last time the trading link proved a server round trip (a dealer answer or a
        /// successful probe). A fresh answer within one probe period makes the regular
        /// probe redundant, which keeps it off _gate exactly when trading is busiest.
        /// </summary>
        private volatile int _lastRoundTripAt = Environment.TickCount;

        /// <summary>
        /// 半开探测判死时置位。那一刻 SDK 并不知道连接死了(它没有回调 OnDisconnect),
        /// 也就不会自己去重连,watchdog 不必先等它自愈,直接断开重连。由 SDK 回调
        /// OnDisconnect 引起的断线不置位——SDK 自己会重连,仍要先给它一点时间,免得
        /// 两边撞车(见 WatchdogLoopCore 里"等待期间 SDK 已自行重连"那段)。
        /// Set when the half-open probe declares the link dead. The SDK doesn't know
        /// (no OnDisconnect) and won't reconnect by itself, so the watchdog reconnects
        /// without the grace period. SDK-reported drops don't set it: the SDK
        /// auto-reconnects and still gets a moment first so the two don't collide.
        /// </summary>
        private volatile bool _forcedDown;

        /// <summary>
        /// 管理后台「重连 MT5」按钮(POST /admin/reconnect)置位。HTTP 线程只立这个标志,
        /// 真正的断开重连仍由 watchdog 线程在下一圈(1 秒内)做,走与半开探测判死完全相同的
        /// 路径——连接状态只有一个线程在改,不会和 SDK 回调、重连流程撞车。
        /// Raised by the admin "reconnect MT5" button. The HTTP thread only sets it;
        /// the watchdog thread acts on its next pass via the same path as a
        /// probe-declared death, so one thread owns the link's state transitions.
        /// </summary>
        private volatile bool _reconnectRequested;

        /// <summary>请求一次主动重连;返回 false 表示当前本来就没连上(重连已在进行)。
        /// Ask for a reconnect; false when already disconnected (one is under way).</summary>
        public bool RequestReconnect()
        {
            if (!_connected)
                return false;
            _reconnectRequested = true;
            return true;
        }

        /// <summary>
        /// 存活探测:读一次品种总数,再做一次必须到服务器走一趟的查询。
        ///
        /// 选它是因为它不发交易请求、不碰 dealer,失败与否只反映"这条 Manager 连接
        /// 还能不能用"。抛异常或返回 0 都算失败——连着的时候品种表不可能是空的。
        ///
        /// 必须在 _gate 里做,也不能改走查询通道:Manager API 不保证线程安全,交易
        /// 连接上的一切调用都靠 _gate 串行(见文件头);而要探的恰恰是**交易连接**这一
        /// 根 TCP 会话——查询通道是另外几条连接,它们活着证明不了交易连接没有半开。
        /// 能做的是少探:见 _lastRoundTripAt。
        /// Must run under _gate and on the trading connection itself: the Manager API
        /// is not thread-safe (see the file header), and what is being tested is this
        /// very session — a query channel is a different connection and proves nothing
        /// about it. What we can do is probe less often; see _lastRoundTripAt.
        /// </summary>
        /// <returns>true 活着、false 判死、null 锁忙没探(不计入失败次数)。
        /// true alive, false dead, null = gate busy, probe skipped (not a failure).</returns>
        private bool? ProbeAlive()
        {
            // 带超时拿锁:锁忙只说明有调用在里面,不能证明连接死了;更不能让 watchdog
            // 无限期地卡在这里——真挂住了由 SelfHealLoop 负责退出。
            // Timed acquire: a busy gate isn't proof of death, and the watchdog must
            // not block forever here; a real hang is SelfHealLoop's job.
            if (!Monitor.TryEnter(_gate, ProbeGateWaitMs))
            {
                Log.Warn("存活探测:全局锁 {0} 毫秒内拿不到,本次跳过;{1}", ProbeGateWaitMs,
                    _gateTrace.Describe());
                return null;
            }

            NoteGateAcquired();

            try
            {
                if (_manager.SymbolTotal() <= 0)
                    return false;

                // 品种总数读的是本地 pump 缓存:隧道或券商静默断开时缓存还在,只看它
                // 永远判不出半开。再发一个必须到服务器走一趟的查询(查 manager 自己的
                // 用户记录)。只有网络/连接/超时类错误才算死——查不到、没权限之类的
                // 业务错误恰恰说明服务器在回话。
                // SymbolTotal reads the local pump cache, which survives a silent drop,
                // so it alone can never see a half-open link. Add a query that must
                // round-trip to the server. Only network/connection/timeout errors
                // count as dead — a business error (not found, no rights) means the
                // server answered.
                using (CIMTUser u = _manager.UserCreate())
                {
                    MTRetCode r = _manager.UserRequest(_cfg.ManagerLogin, u);
                    string code = r.ToString();

                    if (code.Contains("NETWORK") || code.Contains("CONNECTION") ||
                        code.Contains("TIMEOUT"))
                    {
                        Log.Warn("存活探测:服务器往返失败 {0}", r);
                        return false;
                    }
                }

                _lastRoundTripAt = Environment.TickCount;
                return true;
            }
            catch (Exception ex)
            {
                Log.Warn("存活探测异常:{0}", ex.Message);
                return false;
            }
            finally
            {
                NoteGateReleasing();
                Monitor.Exit(_gate);
            }
        }

        /// <summary>探测等锁的上限。/ Max wait for _gate before skipping a probe.</summary>
        private const int ProbeGateWaitMs = 5000;

        /// <summary>
        /// 连接恢复后要做的全部事情:清缓存、重选品种、重开 dealer、重建订阅。
        /// 两条恢复路径共用这一处——watchdog 自己重连,以及 SDK 自己断了又连上。
        /// 以前后者只补了订阅,dealer 没重开、缓存没清,于是"连着但下不了单"。
        /// Everything a restored link needs. Shared by both recovery paths — the
        /// watchdog's own reconnect and an SDK self-reconnect; the latter used to
        /// only resubscribe, leaving the dealer down and the caches stale.
        /// </summary>
        private void OnLinkRestored(string reason)
        {
            // 放在最前面:恢复过程中若又断一次,MarkConnected 会重新立起这个标志,
            // 下一圈 watchdog 就会再做一遍,而不是被末尾的清零吞掉。
            // Cleared first, so a drop during the restore re-raises it for the next pass.
            _needResubscribe = false;

            // 重连后 dealer 通道要重开,否则下单没有回执。
            // Selected 列表是连接级状态,断线即失效,缓存要清掉重建。
            // 手数限制与账号可交易性缓存同样清空:断线期间券商可能改过
            // 品种配置或账号分组,拿旧值校验会放过本该拒绝的请求。
            // Also clear the limits and tradability caches: the broker may
            // have changed symbol config or account groups while we were
            // down, and stale values would pass checks that should fail.
            List<string> reselect;
            using (EnterGate())
            {
                _selected.Clear();
                _selectedFast.Clear();
                _sessionVerdicts.Clear();
                _limitsCache.Clear();
                _tradableCache.Clear();
                _groupCache.Clear();
                _symbolCache.Clear();
                _symbolNames = null;   // 品种名快照同样重建 / rebuild the name snapshot too
                reselect = new List<string>(_everSelected);
            }

            // 读接口的组缓存同理 / same for the read-endpoint group cache
            ClearReadGroups();

            // 断线前交易过的品种 + 配置点名的品种,整批重新选上。否则重连后每个
            // 品种的第一笔单都要多等一次首个 tick。
            // Re-select everything traded before the drop plus the configured
            // list; otherwise the first order per symbol after a reconnect waits
            // for a first tick again.
            reselect.AddRange(_cfg.PreselectSymbols);
            PreselectSymbols(reselect, reason);

            // 重连后重开 dealer 通道。返回码此前被直接丢弃——它一旦失败,
            // 之后所有下单都收不到成交回执,而日志里一个字都没有,只能靠
            // 用户报"单子下不出去"才发现。现在失败会记 ERROR 并置
            // dealerActive=false,上面的分支每 10 秒重试直到恢复。
            // The return code used to be discarded here: if it failed, every
            // subsequent order silently got no confirmation with nothing in the
            // log. Now a failure is logged and retried until it recovers.
            RestartDealer(reason);

            // 持仓与成交订阅都要重建:断线时服务器已清掉我们的订阅状态
            // Both subscriptions must be rebuilt: the server dropped them on disconnect
            _posSubscribed = false;
            SubscribePositions();
            _dealSubscribed = false;
            SubscribeDeals();
            _ordSubscribed = false;
            SubscribeOrders();
            SubscribeTicks();

            // 订阅重建好了:告诉事件流的读者整体重读一次(断线期间的推送已丢)。
            // Subscriptions are back: tell event readers to resync (pushes were lost).
            try { Events.Publish("link", 0, j => j.Field("state", "up").Field("reason", reason ?? "")); }
            catch { }
        }

        /// <summary>重开 dealer 通道:先停(忽略结果)再启。SDK 自己重连时旧通道是否还
        /// 算"已启动"说不准,直接再 Start 可能被拒,先 Stop 最稳。
        /// Stop (result ignored) then start: after an SDK self-reconnect it's unclear
        /// whether the old channel still counts as started, so a bare Start may fail.</summary>
        private void RestartDealer(string reason)
        {
            using (EnterGate())
            {
                try { _manager.DealerStop(); }
                catch { }
            }

            TryStartDealer(reason);
        }

        /// <summary>
        /// watchdog 线程入口。循环体里任何一处 SDK 调用抛出异常,在后台线程上都会直接
        /// 结束整个进程(在途交易全部中断,要等计划任务 2 分钟后拉起)。这里兜住、记一条、
        /// 歇 5 秒重新进入循环。
        /// Watchdog entry. An exception from any SDK call in the loop would end the whole
        /// process from this background thread; catch it, log, pause and re-enter.
        /// </summary>
        private void WatchdogLoop()
        {
            while (!_stopping)
            {
                try
                {
                    WatchdogLoopCore();
                    return;
                }
                catch (Exception ex)
                {
                    try { Log.Error("watchdog 异常,5 秒后继续:{0}", ex); }
                    catch { }
                    Thread.Sleep(5000);
                }
            }
        }

        //+------------------------------------------------------------------+
        //| 自愈:活着但卡死时自己退出,由计划任务在 2 分钟内拉起新进程       |
        //+------------------------------------------------------------------+

        // 计划任务只会拉起"已经没了"的进程;活着却卡死的(全局锁被一次挂住的 SDK 调用
        // 攥着、或者长时间连不上/下不了单)它看不出来,只能等人工重启。这两种情况都由
        // watchdog 自己判,到阈值就记一条日志并退出进程。在途请求的幂等记录已落盘,
        // 重启后按"结果未知"回放,不会重复执行。
        // The scheduled task only revives a process that is gone; one that's alive but
        // wedged (the global lock held by a hung SDK call, or unable to trade for a
        // long stretch) needed a manual restart. The watchdog now exits in both cases.
        // In-flight requests are on disk in the idempotency store and replay as
        // "outcome unknown" after the restart — never executed twice.

        /// <summary>重连、重开 dealer 这类本来就可能慢的占用者:全局锁连续这么久拿不到才判定为卡死。
        /// 其余占用者用 gate_stuck_exit_sec(默认 20 秒),见 IsGateStuck。
        /// For slow holders (reconnect, dealer restart) only: the lock unobtainable this long = wedged.
        /// Everything else uses gate_stuck_exit_sec (20s by default); see IsGateStuck.</summary>
        private const int GateStuckExitSec = 180;

        /// <summary>连续这么久"没连上或 dealer 不可用",重启进程试试。券商真挂了时每 15 分钟
        /// 重启一次也无害。/ This long unable to trade: try a fresh process.</summary>
        private const int DegradedExitSec = 15 * 60;

        private volatile int _gateFreeAt = Environment.TickCount;
        private volatile int _healthyAt = Environment.TickCount;

        /// <summary>距上次拿到全局锁的秒数,供 /health 暴露。/ Seconds since the global lock was last free.</summary>
        public int GateBlockedSec
        {
            get { return Math.Max(0, unchecked(Environment.TickCount - _gateFreeAt) / 1000); }
        }

        /// <summary>连续不能交易的秒数,供 /health 暴露。/ Seconds continuously unable to trade.</summary>
        public int DegradedSec
        {
            get { return Math.Max(0, unchecked(Environment.TickCount - _healthyAt) / 1000); }
        }

        /// <summary>
        /// 自愈线程入口。以前 CheckSelfHeal 挂在 watchdog 循环里,而 watchdog 自己也在
        /// 多处 lock (_gate)(探测、重启 dealer、恢复步骤、重连)——某个 SDK 调用攥着锁
        /// 挂住时,watchdog 先卡死在那几处,CheckSelfHeal 永远轮不到,180 秒自退从来
        /// 不会触发。现在它单独一条线程,只用带超时的 TryEnter 碰 _gate,永不阻塞。
        /// Self-heal thread. CheckSelfHeal used to run inside the watchdog loop, which
        /// itself takes _gate in several places (probe, dealer restart, restore,
        /// reconnect) — a hung SDK call holding the lock wedged the watchdog there
        /// first, so the 180s self-exit could never fire. It now has its own thread
        /// that only touches _gate through a timed TryEnter.
        /// </summary>
        private void SelfHealLoop()
        {
            while (!_stopping)
            {
                try
                {
                    Thread.Sleep(1000);
                    if (!_stopping)
                        CheckSelfHeal();
                }
                catch (Exception ex)
                {
                    try { Log.Error("自愈线程异常,继续:{0}", ex.Message); }
                    catch { }
                }
            }
        }

        private void CheckSelfHeal()
        {
            // 最多等 2 秒拿锁:正常交易只占它几毫秒,拿不到说明有调用挂在里面。
            // Wait up to 2s: a normal trade holds it for milliseconds.
            if (Monitor.TryEnter(_gate, 2000))
            {
                Monitor.Exit(_gate);
                _gateFreeAt = Environment.TickCount;
            }

            if (_connected && _dealerActive)
                _healthyAt = Environment.TickCount;

            string why = null;

            string site;
            int heldMs;
            _gateTrace.TryGetHolder(out site, out heldMs);

            if (IsGateStuck(GateBlockedSec, site, heldMs / 1000, _cfg.GateStuckExitSec))
                why = string.Format("全局锁已 {0} 秒拿不到(某个 MT5 调用挂住了;{1})",
                    GateBlockedSec, _gateTrace.Describe());
            else if (DegradedSec >= DegradedExitSec)
                why = string.Format("已连续 {0} 分钟无法交易(connected={1} dealerActive={2})",
                    DegradedSec / 60, _connected, _dealerActive);

            // 正在正常停服(Dispose)时不要抢着 Exit。/ Don't exit during an orderly shutdown.
            if (why == null || _stopping)
                return;

            try { Log.Error("自愈:{0},退出进程,由计划任务重新拉起", why); }
            catch { }

            RequestTaskRestartAfterExit();

            Environment.Exit(3);
        }

        /// <summary>
        /// 全局锁是不是真的挂住了。
        ///
        /// 只看"我连续多久拿不到锁"会把很忙当成卡死:查询通道全断时,查询都压回下单专线,一个接
        /// 一个地占锁,谁都没挂住,自愈线程却可能一直抢不到。所以要看**同一个**占用者占了多久:
        /// 换过人就说明调用在正常返回。重连、重开 dealer 这类本来就慢的不按 20 秒算。
        /// 无论占用者是谁,连续 GateStuckExitSec(180 秒)都拿不到,下单也一样进不来,照旧重启。
        /// Is the lock really hung? "I couldn't get it for N seconds" alone mistakes busy for
        /// stuck: with the query channels down, queries pile onto the trading link and hand the
        /// lock to each other. Only one holder keeping it that long means hung; slow sites
        /// (reconnect, dealer restart) are exempt from the short limit. Unobtainable for
        /// GateStuckExitSec (180s) restarts whoever holds it, since orders can't get in either.
        /// </summary>
        internal static bool IsGateStuck(int blockedSec, string holderSite, int heldSec, int limitSec)
        {
            if (blockedSec >= GateStuckExitSec)
                return true;

            return blockedSec >= limitSec && heldSec >= limitSec && !IsSlowSiteAllowed(holderSite);
        }

        /// <summary>计划任务名,与 install-service.ps1 的 $TaskName 一致。/ Must match install-service.ps1.</summary>
        private const string ScheduledTaskName = "PRISMX-Gateway";

        /// <summary>
        /// 自愈退出前,起一个独立的 powershell:等本进程退出后立刻 Start-ScheduledTask。
        /// 以前全靠计划任务的"失败后 1 分钟重启"(任务计划程序允许的最小间隔),11-10 三次
        /// 自愈每次都多停了约 80 秒,8800 端口没人听,后端只能回"连不上"。新进程仍由计划
        /// 任务拉起(MultipleInstances=IgnoreNew、-Stop 杀进程这些都照旧);这一步失败也
        /// 无妨,1 分钟后的失败重启和 2 分钟看门狗还在。
        /// Before a self-heal exit, spawn a detached powershell that waits for this process
        /// to exit and then starts the scheduled task at once. Relying on the task's
        /// restart-on-failure (1 minute, Task Scheduler's minimum) left port 8800 dark for
        /// ~80s on each of the three 11-10 restarts. The new process is still task-owned;
        /// if this fails, the 1-minute restart and the 2-minute watchdog remain.
        /// </summary>
        private static void RequestTaskRestartAfterExit()
        {
            try
            {
                int pid = Process.GetCurrentProcess().Id;
                string script = string.Format(CultureInfo.InvariantCulture,
                    "Wait-Process -Id {0} -Timeout 60 -ErrorAction SilentlyContinue; "
                    + "Start-Sleep -Milliseconds 500; "
                    + "Start-ScheduledTask -TaskName '{1}'",
                    pid, ScheduledTaskName);

                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = "powershell.exe",
                    Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command \""
                        + script + "\"",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WorkingDirectory = Environment.SystemDirectory
                };

                using (Process.Start(psi)) { }

                Log.Info("自愈:已请求计划任务 {0} 在本进程退出后立即重新拉起", ScheduledTaskName);
            }
            catch (Exception ex)
            {
                try { Log.Warn("自愈:请求立即重启失败,等计划任务 1 分钟后的失败重启:{0}", ex.Message); }
                catch { }
            }
        }

        /// <summary>重连退避的上限(秒)。原来是 30:断一次连、连两三次没连上,下一次
        /// 就要干等半分钟,而这段时间所有下单都只能回"重连中"。
        /// Reconnect back-off ceiling; was 30s, which left orders refused for half a
        /// minute after only a couple of failed attempts.</summary>
        private const int ReconnectMaxDelaySec = 10;

        /// <summary>断线重连。指数退避(1、2、4、8、10…秒),最多 10 秒一次;鉴权类错误 5 分钟。</summary>
        private void WatchdogLoopCore()
        {
            // 首次重连前的等待。SDK 报的断线(OnDisconnect)给它 1 秒自己连回去——它本来
            // 就会自动重连,我们抢着 Disconnect + Connect 只会把它刚恢复的连接踢掉;
            // 半开探测判死的那种(_forcedDown)SDK 不知情、不会自己连,不等,直接重连。
            // 原来固定先睡 2 秒,且中间不看 SDK 是否已经连回来。
            // Wait before the first attempt: 1s grace for an SDK-reported drop (it
            // auto-reconnects; racing it tears down what it just restored), none for a
            // probe-declared death (the SDK is unaware and won't reconnect). The old
            // code slept a fixed 2s without checking whether the SDK was already back.
            int delaySec = 1;
            // dealer 重试节流:连接正常但 dealer 掉了时,每 10 圈(约 10 秒)重试一次。
            // 不用每秒重试——权限类问题重试再密也不会更快好,只会白敲券商接口。
            int dealerRetryTick = 0;
            int heartbeatTick = 0;
            int heartbeatFails = 0;

            while (!_stopping)
            {
                Thread.Sleep(1000);

                // 自愈检查不在这里做:见 SelfHealLoop。
                // Self-heal lives on its own thread; see SelfHealLoop.

                // dealer 请求的延后收尾:锁空着才做,不排队。/ Deferred dealer cleanup, only when free.
                if (_connected)
                    SweepDealerCleanup();

                if (_stopping || _connected)
                {
                    delaySec = 1;

                    // SDK 自己完成了一次断-连:订阅在服务器侧已被清掉,补回来。
                    // 这条分支是 G-03 的落点,详见 MarkConnected 里的说明。
                    // The SDK healed a drop on its own; rebuild the subscriptions.
                    if (!_stopping && _connected && _needResubscribe)
                    {
                        Log.Warn("检测到连接曾经中断(SDK 已自行重连),重做恢复步骤");
                        OnLinkRestored("SDK 自动重连后");
                    }

                    // 管理后台点了「重连 MT5」:按半开判死处理——放倒连接、立即重连。
                    // Admin asked for a reconnect: treat it like a probe-declared death.
                    if (!_stopping && _connected && _reconnectRequested)
                    {
                        _reconnectRequested = false;
                        Log.Warn("管理后台请求重连 MT5,主动断开并立即重连");
                        _forcedDown = true;
                        MarkConnected(false);
                        continue;
                    }
                    _reconnectRequested = false;

                    // 半开连接探测。watchdog 原来唯一的判据是 _connected,而这个标志
                    // 只由 SDK 的回调翻转——券商侧或 WireGuard 隧道静默断开、SDK 没
                    // 回调时,网关会一直自称已连接,所有请求超时直到人工重启。
                    // 每 HeartbeatEverySec 秒做一次极轻的探测(读品种总数,纯本地缓存
                    // 读,不发交易请求),连续失败 HeartbeatFailLimit 次就主动放倒
                    // _connected,让下面的重连分支接手。
                    // Half-open detection: _connected only flips from SDK callbacks, so
                    // a silent drop leaves the gateway claiming to be connected while
                    // everything times out. Probe cheaply and force a reconnect.
                    //
                    // 两处加速:dealer 超时/等待中断线后立刻补探一次(_probeRequested);
                    // 定时探测若这一周期内已有 dealer 回执证明连接是通的就跳过,不去 _gate
                    // 里和下单抢锁(_lastRoundTripAt)。补探不走这个跳过——它要回答的正是
                    // "刚才那次超时是不是连接的问题"。
                    // Two speed-ups: probe at once after a dealer timeout or mid-wait drop;
                    // skip the regular probe when a dealer answer already proved the link
                    // this period, keeping it off _gate. A requested probe never skips —
                    // it exists to ask whether that timeout was the link's fault.
                    if (!_stopping && _connected)
                    {
                        bool requested = _probeRequested;
                        bool due = ++heartbeatTick >= HeartbeatEverySec;

                        if (requested || due)
                        {
                            heartbeatTick = 0;
                            _probeRequested = false;

                            // 被动判断(2026-11-11):最近有数据进来(报价推送、已收字节数在涨)
                            // 就算活着,不做那次要占 _gate 的服务器往返——半开的连接不会有
                            // 新数据进来。补探看最近 3 秒,定时探测看最近 15 秒;没有证据才主动探。
                            // Passive check (2026-11-11): recent inbound data (tick pushes,
                            // a moving bytes-read counter) means alive, skipping the
                            // gate-holding round trip — a half-open link receives nothing.
                            // A requested probe looks back 3s, a regular one 15s.
                            bool? probe;
                            if (!requested &&
                                unchecked(Environment.TickCount - _lastRoundTripAt) < HeartbeatEverySec * 1000)
                                probe = true;
                            else if (PassiveAlive(requested ? 3000 : (HeartbeatEverySec + 5) * 1000))
                            {
                                probe = true;
                                Interlocked.Increment(ref _passiveSkips);
                            }
                            else
                                probe = ProbeAlive();

                            if (probe == null)
                            {
                                // 锁忙,本次不算数;补探的请求留着下一圈再探。
                                // Gate busy: inconclusive; keep a requested probe pending.
                                if (requested)
                                    _probeRequested = true;
                            }
                            else if (probe.Value)
                            {
                                heartbeatFails = 0;
                            }
                            else if (++heartbeatFails >= HeartbeatFailLimit)
                            {
                                heartbeatFails = 0;
                                Log.Error("连续 {0} 次探测失败,判定连接已半开,主动断开以触发重连",
                                    HeartbeatFailLimit);
                                _forcedDown = true;
                                MarkConnected(false);
                                continue;
                            }
                            else if (requested)
                            {
                                Log.Warn("dealer 超时后的补充探测失败,{0} 秒后再探一次", HeartbeatEverySec);
                            }
                        }
                    }

                    // 连接还在、但 dealer 通道不可用:单独把它拉回来,不去动连接本身。
                    // 这是本分支存在的全部意义——旧代码在这里直接 continue,于是
                    // "连着但下不了单"这个状态一旦形成就只能靠人工重启解除。
                    // Connection is up but the dealer channel isn't: recover it on its
                    // own without touching the connection. The old code just continued
                    // here, so "connected but can't trade" could only be cleared by a
                    // manual restart.
                    if (!_stopping && _connected && !_dealerActive)
                    {
                        dealerRetryTick++;
                        if (dealerRetryTick >= 10)
                        {
                            dealerRetryTick = 0;
                            TryStartDealer("重试");
                        }
                    }
                    else
                    {
                        dealerRetryTick = 0;
                    }
                    continue;
                }

                // 断开期间不再有探测结果可言,计数清零,连回来之后重新累计。
                // Probe counters mean nothing across a drop; start afresh once back.
                heartbeatTick = 0;
                heartbeatFails = 0;

                // 半开判死后的第一次重连不等(见 _forcedDown);其余按退避等。等的过程中
                // 每 100 毫秒看一眼:SDK 自己连回来了就不必睡满,马上交给下面的判断。
                // No wait for the first attempt after a probe-declared death (see
                // _forcedDown); otherwise back off, but look every 100ms so an SDK
                // self-reconnect is picked up without sleeping out the delay.
                bool forced = _forcedDown;
                _forcedDown = false;
                int waitMs = forced ? 0 : delaySec * 1000;

                if (waitMs > 0)
                    Log.Warn("检测到未连接,{0} 秒后重连", delaySec);
                else
                    Log.Warn("检测到未连接(半开探测判死),立即重连");

                int waitUntil = unchecked(Environment.TickCount + waitMs);
                while (!_stopping && !_connected && unchecked(waitUntil - Environment.TickCount) > 0)
                    Thread.Sleep(100);

                if (_stopping)
                    break;

                // 睡的这几秒里 SDK 可能已经自己连回去了(OnDisconnect 之后紧跟 OnConnect,
                // 它本来就会自动重连)。以前这里不看,照样 Disconnect + Connect:把刚恢复
                // 的好连接亲手踢掉、重新全量同步一遍,断线时间翻倍;多出来的这次断开还会
                // 把恰好在恢复窗口里发出的下单全部叫醒成"结果未知"。连上了就交给上面
                // "已连接"分支——_needResubscribe 还立着,它会做完整的恢复步骤。
                // The SDK may have reconnected by itself during the sleep (it does
                // auto-reconnect: OnDisconnect followed by OnConnect). This used to go
                // ahead with Disconnect + Connect anyway, tearing down the freshly
                // restored link, re-syncing from scratch, doubling the outage, and waking
                // any order sent in that window as "outcome unknown". If we're connected,
                // leave it to the connected branch above; _needResubscribe is still set,
                // so it runs the full restore.
                if (_connected)
                {
                    Log.Info("等待期间 SDK 已自行重连,不再重复重连");
                    continue;
                }

                // 先把旧会话彻底断掉再连。半开探测判死时只是放倒了标志,SDK 手里还攥着旧
                // 会话;不 Disconnect 就直接 Connect,可能一直报错,也可能"成功"却还是那根
                // 死掉的连接。
                // Tear down the old session first. The half-open path only lowers the
                // flag; connecting over a live SDK session may fail forever or "succeed"
                // onto the same dead socket.
                using (EnterGate())
                {
                    try { _manager.Disconnect(); }
                    catch { }
                }

                MTRetCode res = ConnectOnce();
                if (res == MTRetCode.MT_RET_OK)
                {
                    Log.Info("重连成功");

                    OnLinkRestored("重连后");

                    delaySec = 1;
                }
                else
                {
                    Log.Error("重连失败({0}):{1} {2}", _tradeCursor.Current, res, DescribeConnectError(res));

                    // 密码/权限错误重试再勤也不会好,反而可能让券商按"反复登录失败"封 IP 或
                    // 账号。这类错误退到 5 分钟一次。
                    // Auth/permission failures won't heal by retrying and can get the IP or
                    // account blocked for repeated failed logins; back off to 5 minutes.
                    string rc = res.ToString();
                    bool authFailure = rc.StartsWith("MT_RET_AUTH") ||
                        res == MTRetCode.MT_RET_ERR_PERMISSIONS;

                    // 同一台连续失败够次数就换下一台,换了马上连。
                    // Enough failures on one server: move on and reconnect at once.
                    if (_tradeCursor.NoteFailure(rc, authFailure))
                    {
                        delaySec = 1;
                        _forcedDown = true;
                    }
                    else
                        delaySec = authFailure ? 300 : Math.Min(delaySec * 2, ReconnectMaxDelaySec);
                }
            }
        }

        //+------------------------------------------------------------------+
        //| 校验主密码。用于用户在网页上绑定 MT5 账号。                      |
        //|                                                                  |
        //| **只认主密码**,投资者密码这条路径已被移除。理由:投资者密码在券商 |
        //| 侧是只读凭证,而本网关绑定完成后所有操作都走 manager、不再校验任何 |
        //| 密码——用投资者密码绑上来,等于把"只能看"当场换成"能下单",是一次 |
        //| 权限提升。之前这里有个 investorOnly 参数,由 HTTP 请求体直接控制。 |
        //|                                                                  |
        //| Main password only; the investor-password path was removed. The   |
        //| investor password is a read-only credential at the broker, but    |
        //| everything after a successful bind here runs through the manager  |
        //| with no further password check — binding with it would upgrade    |
        //| read-only access to order placement. This used to be an           |
        //| `investorOnly` flag taken straight from the HTTP request body.    |
        //+------------------------------------------------------------------+
        public MTRetCode CheckPassword(ulong login, string password)
        {
            // 服务器往返,走辅助通道,不占下单专线(2026-11-11)。
            // A server round trip: runs on the helper channel, off the trading link.
            return OnHelper("核对密码", m => m.UserPasswordCheck(
                CIMTUser.EnUsersPasswords.USER_PASS_MAIN,
                login,
                password));
        }

        //+------------------------------------------------------------------+
        //| 服务器查询:优先走查询通道(见 ReadChannel.cs),不可用时退回交易连接 |
        //+------------------------------------------------------------------+

        /// <summary>查询通道池;null 表示没开(read_channels = 0)。
        /// Query channel pool; null when disabled.</summary>
        private ReadPool _reads;

        /// <summary>维护查询通道的线程,见 Start 里的说明。/ Keeps the query channels connected.</summary>
        private Thread _readsKeeper;

        public void Dispose()
        {
            _stopping = true;

            if (_watchdog != null)
            {
                _watchdog.Join(3000);
                _watchdog = null;
            }

            if (_manager != null)
            {
                using (EnterGate())
                {
                    try { DrainDealerCleanupLocked(); }
                    catch { }

                    if (_tickSink != null)
                    {
                        try { _manager.TickUnsubscribe(_tickSink); }
                        catch { }
                    }

                    _manager.DealerStop();

                    if (_sink != null)
                        _manager.Unsubscribe(_sink);

                    if (_posSink != null)
                    {
                        try { _manager.PositionUnsubscribe(_posSink); }
                        catch { }
                    }

                    if (_dealSink != null)
                    {
                        try { _manager.DealUnsubscribe(_dealSink); }
                        catch { }
                    }

                    if (_ordSink != null)
                    {
                        try { _manager.OrderUnsubscribe(_ordSink); }
                        catch { }
                    }

                    _manager.Disconnect();
                    _manager.Dispose();
                    _manager = null;
                }
            }

            // 先等维护线程退出,免得它在 Dispose 之后又把通道连回去。
            // Let the keeper exit first so it can't reconnect a channel after Dispose.
            if (_readsKeeper != null)
            {
                _readsKeeper.Join(3000);
                _readsKeeper = null;
            }

            if (_reads != null)
            {
                _reads.Dispose();
                _reads = null;
            }

            SMTManagerAPIFactory.Shutdown();
        }
    }
}
