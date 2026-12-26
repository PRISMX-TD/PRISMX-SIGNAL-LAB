//+------------------------------------------------------------------+
//| PRISMX MT5 Gateway - 查询通道(第二条及以上的 Manager 连接)       |
//|                                                                  |
//| 为什么要有:交易连接只有一条,所有 SDK 调用在 Mt5Link._gate 上排队。|
//| 后端给每个在线网关用户定时拉持仓(2 秒)、成交(3 秒)、挂单(5 秒)、 |
//| 资金(15 秒),每次都是一趟服务器往返(实盘几百毫秒),全程攥着 _gate |
//| ——实盘日志里下单在账号检查那一步干等 755ms,就是在等这些查询。    |
//| 在线用户一多,交易连接会被查询整个占满。                          |
//|                                                                  |
//| 做法:另开 N 条只做查询的连接(不开 pump、不开 dealer),各自一把锁。|
//| 查询走这里,交易连接的 _gate 只剩交易本身。任何一条查询连接不可用、|
//| 或者查询回了网络类错误,调用方退回交易连接照旧执行——功能不会因为 |
//| 这层优化而少一分,最差就是回到改造前的样子。                      |
//|                                                                  |
//| Why: there is one trading connection and every SDK call queues on |
//| Mt5Link._gate. The backend polls positions/deals/orders/funds for |
//| every online gateway user, each a server round trip held under    |
//| _gate — live logs showed orders waiting 755ms behind them. These  |
//| extra connections (no pump, no dealer, one lock each) carry the   |
//| queries so _gate is left to trading. Any unavailable channel or   |
//| network-class error falls back to the trading connection.         |
//+------------------------------------------------------------------+
using System;
using System.Threading;
using MetaQuotes.MT5CommonAPI;
using MetaQuotes.MT5ManagerAPI;

namespace Prismx.Mt5Gateway
{
    /// <summary>一条查询连接。/ One query-only Manager connection.</summary>
    internal sealed class ReadChannel : IDisposable
    {
        private sealed class Sink : CIMTManagerSink
        {
            private readonly ReadChannel _owner;

            public Sink(ReadChannel owner)
            {
                _owner = owner;
            }

            // 原生层回调:整段包住,异常绝不能漏回原生代码。
            // Native callbacks: wrapped whole, nothing may escape into native code.
            public override void OnConnect()
            {
                // 已被换下的通道不再算连上 / a retired channel never counts as connected again
                try { if (!_owner.Abandoned) _owner._connected = true; }
                catch { }
            }

            public override void OnDisconnect()
            {
                try
                {
                    // 先放倒标志,后面记日志、记账出什么错都不影响 / lower the flag first; nothing below may prevent it
                    bool was = _owner._connected;
                    _owner._connected = false;
                    if (was)
                    {
                        Log.Warn("查询通道 #{0} 连接断开({1}),查询暂回交易连接,稍后重连",
                            _owner._id, _owner._cursor.Current);
                        _owner.NoteDrop("SDK 报断线");
                    }
                }
                catch { }
            }
        }

        private const uint ConnectTimeoutMs = 15000;

        private readonly Config _cfg;
        private readonly int _id;

        /// <summary>这条连接在接入服务器名单里的位置(见 ServerPool.cs)。卡死换新时由新通道接着用。
        /// This channel's place in the access-server list; handed on when replaced.</summary>
        private readonly ServerCursor _cursor;

        internal ServerCursor Cursor
        {
            get { return _cursor; }
        }

        /// <summary>这条连接自己的锁,与交易连接的 _gate 无关。/ This channel's own lock.</summary>
        internal readonly object Gate = new object();

        private CIMTManagerAPI _manager;
        private Sink _sink;
        private volatile bool _connected;
        private int _nextRetryAt;
        private int _retryDelaySec = 5;
        private bool _loggedDown;

        /// <summary>
        /// 这条通道最近一次确认"服务器回过话"的时刻:连上、一次查询用完仍是连着的
        /// (调用方只在网络类错误时 MarkBroken)、或存活探测成功。
        /// Last proof of a server round trip: connect, a query released while still
        /// connected (callers MarkBroken only on network-class errors), or a probe.
        /// </summary>
        private volatile int _lastOkAt;

        /// <summary>
        /// 空闲这么久没有任何查询经过,才做一次存活探测。查询通道和交易连接一样会
        /// 半开,而它空闲时没有查询替它发现;但探测是一次真实的服务器请求,券商对
        /// manager 请求有频率限制,忙的时候查询本身就是探测,不必再加。
        /// Probe only after this much idle time. Query channels can go half-open too,
        /// and an idle one has no query to notice; but a probe is a real server request
        /// against a rate-limited manager login, and a busy channel's queries already
        /// serve as probes.
        /// </summary>
        private const int ProbeIdleMs = 30000;

        /// <summary>当前持锁者拿到 Gate 的时刻,供 Acquire 判断"是不是卡在一次超时里"。
        /// 由 ReadPool 在持锁时写。/ When the current holder took Gate; written by ReadPool
        /// under Gate so Acquire can tell a stuck holder from a busy one.</summary>
        internal volatile int HeldSince;

        /// <summary>有查询正攥着这条通道(Acquire 置、Release 清)。/ A query holds this channel.</summary>
        internal volatile bool Busy;

        /// <summary>
        /// 被判卡死、已从池里换下:不再接新查询,攥着它的那次查询放手后由 ReadPool 关掉。
        /// Swapped out of the pool as stuck: takes no new queries and is closed by
        /// ReadPool once the query holding it lets go.
        /// </summary>
        internal volatile bool Abandoned;

        /// <summary>换下后由谁来关:0 = 还没人认领,1 = 已认领(只关一次、只减一次计数)。
        /// Who closes a retired channel: 0 = unclaimed, 1 = claimed (closed and
        /// counted exactly once).</summary>
        internal int RetireClaimed;

        /// <summary>保留给交易路径(下单确认、密码核对等)的辅助通道。/ Reserved helper channel.</summary>
        internal bool IsHelper;

        internal int Id
        {
            get { return _id; }
        }

        /// <summary>换下这条通道:立刻不算"已连接",谁也不会再挑到它。
        /// Retire this channel: it stops counting as connected at once.</summary>
        internal void Abandon()
        {
            Abandoned = true;
            _connected = false;
        }

        public ReadChannel(Config cfg, int id, ServerCursor cursor)
        {
            _cfg = cfg;
            _id = id;
            _cursor = cursor;

            // 必须从"现在"起算,不能留默认的 0:Environment.TickCount 在开机约 24.9 天后
            // 变成负数,TickCount - 0 < 0 会被当成"还没到重试时间",于是永远不去连
            // ——实盘 VPS 上正是这样,两条通道一次都没尝试,日志里也没有任何报错。
            // Must start from "now", not 0: TickCount goes negative after ~24.9 days of
            // uptime, and TickCount - 0 < 0 then reads as "not yet" forever — exactly
            // what happened on the live VPS, silently.
            _nextRetryAt = Environment.TickCount;
            _lastOkAt = Environment.TickCount;
            HeldSince = Environment.TickCount;
        }

        public bool IsConnected
        {
            get { return _connected; }
        }

        /// <summary>调用方须持有 Gate。/ Caller holds Gate.</summary>
        internal CIMTManagerAPI Manager
        {
            get { return _manager; }
        }

        /// <summary>
        /// 由查询通道自己的维护线程每秒调一次(Mt5Link.ReadPoolLoop,不占 watchdog):没连上
        /// 就按退避重试。只拿自己的锁,不碰 _gate。
        /// Called every second by the query-channel keeper thread (Mt5Link.ReadPoolLoop,
        /// not the watchdog); reconnects with back-off under this channel's own lock only.
        /// </summary>
        public void Maintain()
        {
            if (Abandoned)
                return;

            if (_connected)
            {
                ProbeIfIdle();
                return;
            }

            if (unchecked(Environment.TickCount - _nextRetryAt) < 0)
                return;

            // 拿不到锁说明有查询正在用它(比如正卡在一次超时里),下一秒再说。
            // Busy with a query (maybe mid-timeout); try again next second.
            if (!Monitor.TryEnter(Gate))
                return;

            try
            {
                MTRetCode res = ConnectLocked();

                if (res == MTRetCode.MT_RET_OK)
                {
                    _connected = true;
                    _lastOkAt = Environment.TickCount;
                    _retryDelaySec = 5;
                    _loggedDown = false;
                    _cursor.NoteConnected();
                    Log.Info("查询通道 #{0} 已连接({1})", _id, _cursor.Current);
                }
                else
                {
                    bool authFail = res.ToString().StartsWith("MT_RET_AUTH") ||
                        res == MTRetCode.MT_RET_ERR_PERMISSIONS;

                    // 同一台连续失败够次数就换下一台,换了就马上连,不再退避。
                    // Enough failures on one server: move on and connect at once.
                    if (_cursor.NoteFailure(res.ToString(), authFail))
                    {
                        _retryDelaySec = 5;
                        _loggedDown = false;
                        _nextRetryAt = Environment.TickCount;
                        return;
                    }

                    // 只在第一次失败时记 WARN,之后退避重试不刷屏;鉴权类错误退到 5 分钟,
                    // 免得被券商按反复登录失败封掉。
                    // Warn once, then back off quietly; auth errors back off to 5 min.
                    if (!_loggedDown)
                    {
                        _loggedDown = true;
                        Log.Warn("查询通道 #{0} 连接失败({1}):{2} {3}(查询继续走交易连接,后台重试)",
                            _id, _cursor.Current, res, Mt5Link.DescribeConnectError(res));
                    }

                    _retryDelaySec = authFail ? 300 : Math.Min(_retryDelaySec * 2, 60);
                    _nextRetryAt = unchecked(Environment.TickCount + _retryDelaySec * 1000);
                }
            }
            catch (Exception ex)
            {
                if (!_loggedDown)
                {
                    _loggedDown = true;
                    Log.Warn("查询通道 #{0} 连接异常({1}):{2}", _id, _cursor.Current, ex.Message);
                }
                if (_cursor.NoteFailure("异常 " + ex.Message, false))
                    _nextRetryAt = Environment.TickCount;
                else
                    _nextRetryAt = unchecked(Environment.TickCount + 60000);
            }
            finally
            {
                Monitor.Exit(Gate);
            }
        }

        /// <summary>
        /// 轻量存活探测:空闲超过 ProbeIdleMs 才做,查一次 manager 自己的用户记录
        /// (与交易连接的半开探测同一个请求;这条连接不开 pump,本地没有可读的缓存,
        /// 每个查询都是服务器往返)。只有网络/连接/超时类错误判死——业务错误说明服务器
        /// 在回话。通道正被查询占着就不探:它忙就说明有人在用,用的结果自会说明死活。
        /// Idle-only liveness probe: the same UserRequest the trading link uses (this
        /// connection has no pump, so every query is a server round trip). Only network
        /// class errors count as dead. Skipped while a query holds the channel.
        /// </summary>
        private void ProbeIfIdle()
        {
            if (unchecked(Environment.TickCount - _lastOkAt) < ProbeIdleMs)
                return;

            if (!Monitor.TryEnter(Gate))
                return;

            HeldSince = Environment.TickCount;
            Busy = true;

            try
            {
                if (!_connected || _manager == null)
                    return;

                MTRetCode r;
                using (CIMTUser u = _manager.UserCreate())
                {
                    r = _manager.UserRequest(_cfg.ManagerLogin, u);
                }

                string code = r.ToString();
                if (code.Contains("NETWORK") || code.Contains("CONNECTION") || code.Contains("TIMEOUT"))
                    MarkBroken(r);
                else
                    _lastOkAt = Environment.TickCount;
            }
            catch (Exception ex)
            {
                if (_connected)
                    Log.Warn("查询通道 #{0} 存活探测异常:{1}", _id, ex.Message);
                MarkBroken(MTRetCode.MT_RET_ERR_NETWORK);
            }
            finally
            {
                Busy = false;
                Monitor.Exit(Gate);
            }
        }

        /// <summary>一次查询用完、通道仍连着:记为一次成功往返。调用方持 Gate。
        /// A query finished and the channel is still up: counts as a round trip.</summary>
        internal void NoteReleased()
        {
            if (_connected)
                _lastOkAt = Environment.TickCount;
        }

        private MTRetCode ConnectLocked()
        {
            if (_manager == null)
            {
                MTRetCode cres;
                _manager = SMTManagerAPIFactory.CreateManager(
                    SMTManagerAPIFactory.ManagerAPIVersion, out cres);

                if (_manager == null || cres != MTRetCode.MT_RET_OK)
                {
                    _manager = null;
                    return cres == MTRetCode.MT_RET_OK ? MTRetCode.MT_RET_ERR_MEM : cres;
                }

                // 先登记再订阅,理由见 Mt5Link.RenewSink / register before subscribing, see Mt5Link.RenewSink
                _sink = new Sink(this);
                MTRetCode sres = _sink.RegisterSink();
                if (sres == MTRetCode.MT_RET_OK)
                    sres = _manager.Subscribe(_sink);
                if (sres != MTRetCode.MT_RET_OK)
                    Log.Warn("查询通道 #{0} 连接状态订阅失败:{1},断线要靠探测才能发现", _id, sres);
            }
            else
            {
                // 先彻底断开旧会话再连,理由同交易连接的重连。
                // Tear down the old session first, as the trading reconnect does.
                try { _manager.Disconnect(); }
                catch { }
            }

            // 只做请求-应答式查询,不需要服务器推任何数据。
            // Request/response queries only; nothing needs to be pumped.
            return _manager.Connect(_cursor.Address, _cfg.ManagerLogin, _cfg.ManagerPassword,
                null, CIMTManagerAPI.EnPumpModes.PUMP_MODE_NONE, ConnectTimeoutMs);
        }

        /// <summary>查询回了网络类错误:判这条连接坏了,交给 Maintain 重连。调用方持 Gate。
        /// A network-class error: mark broken for Maintain to reconnect. Caller holds Gate.</summary>
        internal void MarkBroken(MTRetCode why)
        {
            if (_connected)
            {
                Log.Warn("查询通道 #{0} 查询返回 {1}({2}),判定断开,稍后重连", _id, why, _cursor.Current);
                NoteDrop(why.ToString());
            }

            _connected = false;
            _nextRetryAt = unchecked(Environment.TickCount + 2000);
        }

        /// <summary>会话断了:记到游标上;够次数换了台就马上重连。
        /// A session dropped: tell the cursor; reconnect at once if it moved.</summary>
        private void NoteDrop(string why)
        {
            if (_cursor.NoteDropped(why))
            {
                _retryDelaySec = 5;
                _loggedDown = false;
                _nextRetryAt = Environment.TickCount;
            }
        }

        public void Dispose()
        {
            lock (Gate)
            {
                _connected = false;

                if (_manager == null)
                    return;

                try
                {
                    if (_sink != null)
                        _manager.Unsubscribe(_sink);
                    _manager.Disconnect();
                    _manager.Dispose();
                }
                catch { }

                _manager = null;
            }
        }
    }

    /// <summary>
    /// 查询通道池。Acquire 挑一条空闲且已连接的;都忙就在它们上面限时排队;一条都没连上、
    /// 或连着的全被卡住的查询攥着,返回 null,调用方退回交易连接。
    /// Pool of query channels. Acquire picks an idle connected one, waits on them for a
    /// bounded time if all are busy, or returns null (none connected, or every connected
    /// one held by a stuck query) so the caller falls back to the trading link.
    /// </summary>
    internal sealed class ReadPool : IDisposable
    {
        private readonly Config _cfg;
        private readonly ReadChannel[] _channels;
        private int _rr;

        /// <summary>
        /// 都忙时每条通道每次试等的时长。原来是 Monitor.Enter 无限期等:一条通道卡在
        /// 一次网络超时里,排在它后面的查询就跟着一起等,直到后端 15 秒读超时。
        /// Per-attempt wait on a busy channel (this used to be an unbounded Monitor.Enter).
        /// </summary>
        private const int AcquireSliceMs = 250;

        /// <summary>
        /// 持锁者攥着一条通道超过这么久,就当它卡住了,不再在它上面等。2026-11-11 由 2000 提到
        /// 8000:券商一慢普通查询就要 2~3 秒,真正的半开连接要等十几秒的网络超时。
        /// A holder past this is treated as stuck (raised from 2000 on 2026-11-11: a slow
        /// broker makes normal queries take 2-3 s; a half-open link sits out 10 s+).
        /// </summary>
        private const int StuckHolderMs = 8000;

        /// <summary>排队总时长上限,到点仍拿不到就回"忙"。/ Overall queueing cap.</summary>
        private const int AcquireMaxWaitMs = 1500;

        /// <summary>
        /// 同时"换下来、还没关掉"的卡死通道最多几条。每换一条就多一个到券商的登录,
        /// 券商对同一 manager 账号的并发登录有上限,不能无限换。
        /// At most this many retired-but-not-yet-closed channels at once: each swap is one
        /// more broker login, and brokers cap concurrent logins per manager.
        /// </summary>
        private const int MaxAbandoned = 2;

        private int _abandoned;
        private volatile bool _everConnected;

        /// <summary>辅助通道在数组里的下标;-1 = 没有单独保留(只有一条通道,或 helper_channel=false)。
        /// Index of the reserved helper channel, -1 when none is reserved.</summary>
        private readonly int _helper;

        public ReadPool(Config cfg, ServerPool servers)
        {
            _cfg = cfg;
            _channels = new ReadChannel[Math.Max(0, cfg.ReadChannels)];
            for (int i = 0; i < _channels.Length; i++)
                _channels[i] = new ReadChannel(cfg, i + 1, servers.NewCursor("查询通道 #" + (i + 1)));

            // 至少两条才单独留一条给交易路径:只有一条时留了,周期查询就没得用了。
            // Reserve one only with two or more; a lone channel must serve the polls too.
            _helper = cfg.HelperChannel && _channels.Length >= 2 ? _channels.Length - 1 : -1;
            if (_helper >= 0)
                _channels[_helper].IsHelper = true;
        }

        public int Count
        {
            get { return _channels.Length; }
        }

        public int ConnectedCount
        {
            get
            {
                int n = 0;
                foreach (ReadChannel c in _channels)
                    if (c.IsConnected)
                        n++;
                return n;
            }
        }

        /// <summary>是否曾经有任何一条通道连上过。连上过之后,查询一律不再溢到交易连接。
        /// Whether any channel has ever connected; after that, reads never spill onto the
        /// trading link.</summary>
        public bool EverConnected
        {
            get { return _everConnected; }
        }

        public void Maintain()
        {
            for (int i = 0; i < _channels.Length; i++)
            {
                try
                {
                    ReplaceIfStuck(i, _channels[i]);
                    _channels[i].Maintain();

                    if (_channels[i].IsConnected)
                        _everConnected = true;
                }
                catch { }
            }
        }

        /// <summary>
        /// 一条通道被一次查询攥着超过 stuck_channel_replace_ms(默认 8 秒),多半是卡在一次
        /// 网络超时里:不等它,直接换一条新的顶上,旧的那条放手后再关(SDK 对象不能在别的
        /// 线程正用着时关掉)。同时换下未关的最多 MaxAbandoned 条。
        /// A channel held by one query past stuck_channel_replace_ms is most likely sitting
        /// out a network timeout: put a fresh one in its slot and close the old one once its
        /// holder lets go (an SDK object cannot be torn down while another thread uses it).
        /// </summary>
        private void ReplaceIfStuck(int slot, ReadChannel c)
        {
            int limit = _cfg.StuckChannelReplaceMs;
            if (limit <= 0 || !c.Busy || c.Abandoned)
                return;

            int held = unchecked(Environment.TickCount - c.HeldSince);
            if (held < limit)
                return;

            if (Interlocked.Increment(ref _abandoned) > MaxAbandoned)
            {
                Interlocked.Decrement(ref _abandoned);
                return;
            }

            // 先确认锁真的被人攥着:Busy 是另读的标志,读到 true 之后持有者可能已经放手。
            // 锁能拿到就说明没人在用,不算卡死。
            // Confirm the gate is really held: Busy was read separately and the holder may
            // have let go since. If the gate is free, nothing is stuck.
            if (Monitor.TryEnter(c.Gate, 0))
            {
                Monitor.Exit(c.Gate);
                Interlocked.Decrement(ref _abandoned);
                return;
            }

            // 查询卡死多半是这台接入服务器出了问题(2026-12-04 凌晨就是 TIMEOUT 后卡住),
            // 记一次失败,够次数新通道就会连到下一台。
            // A stuck query usually means a bad access server: count it as a failure.
            c.Cursor.NoteDropped("查询卡住 " + held + "ms");
            ReadChannel fresh = new ReadChannel(_cfg, c.Id, c.Cursor);
            fresh.IsHelper = c.IsHelper;
            c.Abandon();
            _channels[slot] = fresh;

            // 竞态:持有者可能恰好在上面确认之后、Abandon 之前 Release,它当时读到
            // Abandoned=false 就不会去关——旧连接就漏了。所以置完标志再试一次锁:拿得到
            // 说明没人攥着(之后来的人看到 Abandoned 会退出),由这里认领并关掉。
            // Race: the holder may Release between the check above and Abandon(), see
            // Abandoned=false and never close it — a leaked connection. So after setting
            // the flag, try the gate again: if it's free nobody holds it (later takers see
            // Abandoned and back off), so claim and close it here.
            Thread.MemoryBarrier();
            if (Monitor.TryEnter(c.Gate, 0))
            {
                Monitor.Exit(c.Gate);
                RetireAbandoned(c);
            }

            Log.Warn("查询通道 #{0} 被一次查询攥了 {1} 毫秒,判定卡死,已换一条新连接顶上(旧连接放手后关闭)",
                c.Id, held);
        }

        /// <summary>
        /// 拿到一条已连接的查询通道并持有它的锁;调用方用完必须 Release。null = 没有可用的。
        /// saturated=true 只在"有连着的通道、也没被卡住,但排队等满上限仍全忙"时给出,
        /// 调用方据此回 503 read_busy。辅助通道不参与周期查询。
        /// Returns a connected channel with its lock held (Release it), or null. saturated
        /// is true only when healthy channels stayed busy for the whole wait cap. The helper
        /// channel never serves the periodic polls.
        /// </summary>
        public ReadChannel Acquire(out bool saturated)
        {
            return Acquire(out saturated, AcquireMaxWaitMs);
        }

        public ReadChannel Acquire(out bool saturated, int maxWaitMs)
        {
            return AcquireAmong(out saturated, maxWaitMs, false);
        }

        /// <summary>
        /// 给交易路径用(下单后的确认、反查仓位号、核对止损、读挂单、核对密码):先用保留的
        /// 辅助通道,它没连上/卡住了再去普通通道里排。null = 都不可用。
        /// For the trade path (post-send confirmation, position-id lookup, SL/TP check,
        /// pending-order read, password check): the reserved helper first, then the
        /// ordinary channels if it is down or stuck. null when none is usable.
        /// </summary>
        public ReadChannel AcquireHelper(int maxWaitMs)
        {
            bool ignored;

            if (_helper >= 0)
            {
                ReadChannel h = _channels[_helper];
                bool stuck = h.Busy && unchecked(Environment.TickCount - h.HeldSince) >= StuckHolderMs;

                if (h.IsConnected && !stuck
                    && Monitor.TryEnter(h.Gate, Math.Max(0, Math.Min(maxWaitMs, 1000))))
                {
                    if (h.IsConnected && h.Manager != null && !h.Abandoned)
                    {
                        Take(h);
                        return h;
                    }
                    Monitor.Exit(h.Gate);
                }
            }

            return AcquireAmong(out ignored, maxWaitMs, true);
        }

        private static void Take(ReadChannel c)
        {
            c.HeldSince = Environment.TickCount;
            c.Busy = true;
        }

        private ReadChannel AcquireAmong(out bool saturated, int maxWaitMs, bool includeHelper)
        {
            saturated = false;
            int n = _channels.Length;
            if (n == 0)
                return null;

            int start = Interlocked.Increment(ref _rr) & int.MaxValue;

            // 先找空闲的 / an idle one first
            for (int k = 0; k < n; k++)
            {
                int idx = (start + k) % n;
                if (idx == _helper && !includeHelper)
                    continue;

                ReadChannel c = _channels[idx];
                if (!c.IsConnected)
                    continue;

                if (Monitor.TryEnter(c.Gate))
                {
                    if (c.IsConnected && c.Manager != null && !c.Abandoned)
                    {
                        Take(c);
                        return c;
                    }
                    Monitor.Exit(c.Gate);
                }
            }

            // 都忙:在已连接的通道上轮流限时等;卡住的不等;等满上限回"忙"。
            // All busy: take turns waiting with a timeout; skip stuck ones; give up at the cap.
            int deadline = unchecked(Environment.TickCount + Math.Max(0, maxWaitMs));

            while (true)
            {
                bool anyWorthWaiting = false;

                for (int k = 0; k < n; k++)
                {
                    int idx = (start + k) % n;
                    if (idx == _helper && !includeHelper)
                        continue;

                    ReadChannel c = _channels[idx];
                    if (!c.IsConnected)
                        continue;

                    if (c.Busy && unchecked(Environment.TickCount - c.HeldSince) >= StuckHolderMs)
                    {
                        if (Monitor.TryEnter(c.Gate))
                        {
                            if (c.IsConnected && c.Manager != null && !c.Abandoned)
                            {
                                Take(c);
                                return c;
                            }
                            Monitor.Exit(c.Gate);
                        }
                        continue;
                    }

                    anyWorthWaiting = true;

                    int left = unchecked(deadline - Environment.TickCount);
                    if (left <= 0)
                    {
                        saturated = true;
                        return null;
                    }

                    if (Monitor.TryEnter(c.Gate, Math.Min(AcquireSliceMs, left)))
                    {
                        if (c.IsConnected && c.Manager != null && !c.Abandoned)
                        {
                            Take(c);
                            return c;
                        }
                        Monitor.Exit(c.Gate);
                    }
                }

                if (!anyWorthWaiting || unchecked(deadline - Environment.TickCount) <= 0)
                {
                    saturated = anyWorthWaiting;
                    return null;
                }
            }
        }

        public void Release(ReadChannel c)
        {
            // 仍连着说明这次查询没有撞上网络类错误(那种调用方会先 MarkBroken),
            // 记一次成功往返,空闲探测就不必再发。
            // Still connected means no network-class error: record a round trip.
            c.NoteReleased();
            c.Busy = false;
            Monitor.Exit(c.Gate);

            // 已被换下的卡死通道:攥着它的查询终于回来了,现在可以关掉。
            // A retired stuck channel whose holder finally returned: close it now.
            Thread.MemoryBarrier();
            if (c.Abandoned)
                RetireAbandoned(c);
        }

        /// <summary>
        /// 关掉一条已换下的通道。Release 与 ReplaceIfStuck 都可能走到这里,用 RetireClaimed
        /// 保证只关一次、_abandoned 只减一次。
        /// Close a retired channel. Both Release and ReplaceIfStuck may get here;
        /// RetireClaimed makes sure it is closed and uncounted exactly once.
        /// </summary>
        private void RetireAbandoned(ReadChannel c)
        {
            if (Interlocked.CompareExchange(ref c.RetireClaimed, 1, 0) != 0)
                return;

            ThreadPool.QueueUserWorkItem(_ =>
            {
                try { c.Dispose(); }
                catch { }
                Interlocked.Decrement(ref _abandoned);
            });
        }

        /// <summary>每条通道的状态,给 /health。/ Per-channel state for /health.</summary>
        public void Describe(JsonWriter j)
        {
            int now = Environment.TickCount;
            j.BeginArray("readChannelStates");
            foreach (ReadChannel c in _channels)
            {
                j.BeginObject()
                    .Field("id", (uint)c.Id)
                    .Field("helper", c.IsHelper)
                    .Field("connected", c.IsConnected)
                    .Field("busy", c.Busy)
                    .Field("heldMs", (uint)(c.Busy ? Math.Max(0, unchecked(now - c.HeldSince)) : 0))
                 .EndObject();
            }
            j.EndArray();
        }

        public void Dispose()
        {
            foreach (ReadChannel c in _channels)
                c.Dispose();
        }
    }
}
