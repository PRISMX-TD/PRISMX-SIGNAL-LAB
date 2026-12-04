//+------------------------------------------------------------------+
//| 接入服务器自动切换                                                |
//|                                                                  |
//| 券商(MC)有多台接入服务器(Access Server),地址各不相同,连上任何一台 |
//| 读到的都是同一份数据、都能下单(2026-12-04 用模拟账号逐台实测过开仓 |
//| /改单/挂单/撤单/平仓)。2026-12-04 凌晨 LD-Access Server 2 NEW 出故障,|
//| 我们的查询连接卡在它上面 44 分钟,而换一台就能马上恢复。            |
//|                                                                  |
//| 规则:                                                            |
//|  - 每条连接(交易连接、每条查询通道)各有一个游标,指向名单里的一台。|
//|  - 在同一台上连续失败 failover_after 次(连不上,或连上后不到        |
//|    stable_session_sec 秒又断)就换下一台;轮完一圈回到第一台。      |
//|  - 别的连接刚在某台上成功连上过,失败的连接直接跟过去,不再自己数满。|
//|  - 换过去之后不主动切回:那台好好的就一直用,免得来回横跳。重启网关 |
//|    回到名单第一台。                                                |
//|  - emergency_servers(香港 4 号、日本 5 号)默认不进名单,只有       |
//|    emergency_failover = true 时才会被连上。                         |
//|                                                                  |
//| Access-server failover. Each connection keeps its own cursor into  |
//| the server list; after failover_after consecutive failures on one  |
//| server (connect error, or a session that dies within               |
//| stable_session_sec) it moves to the next. A connection that fails  |
//| jumps straight to a server another connection just connected to.  |
//| No automatic fail-back (avoids flapping). Emergency servers join   |
//| the rotation only when emergency_failover = true.                  |
//+------------------------------------------------------------------+

using System;
using System.Collections.Generic;
using System.Threading;

namespace Prismx.Mt5Gateway
{
    internal sealed class AccessServer
    {
        public string Name;
        public string Address;
        public bool Emergency;

        public override string ToString()
        {
            return string.IsNullOrEmpty(Name) ? Address : Name + "(" + Address + ")";
        }

        /// <summary>
        /// 解析 "名字=地址" 或 "地址"。/ Parses "name=address" or a bare "address".
        /// </summary>
        public static AccessServer Parse(string token, bool emergency)
        {
            string t = (token ?? "").Trim();
            if (t.Length == 0)
                return null;

            string name = null;
            int eq = t.IndexOf('=');
            if (eq > 0)
            {
                name = t.Substring(0, eq).Trim();
                t = t.Substring(eq + 1).Trim();
            }

            if (t.Length == 0)
                return null;

            return new AccessServer { Name = name, Address = t, Emergency = emergency };
        }
    }

    internal sealed class ServerPool
    {
        private readonly AccessServer[] _servers;
        private readonly int _failoverAfter;
        private readonly int _stableMs;

        // 最近一次有连接成功连上的那台,及时刻。/ Last server any connection connected to.
        private volatile int _lastGood = -1;
        private int _lastGoodAt;

        /// <summary>\"跟上次成功的那台走\"只认这么近的成功。/ How fresh a success must be to follow it.</summary>
        private const int FollowWindowMs = 180000;

        private int _switches;
        private readonly List<ServerCursor> _cursors = new List<ServerCursor>();

        public ServerPool(Config cfg)
        {
            var list = new List<AccessServer>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (AccessServer s in cfg.Servers)
                if (seen.Add(s.Address))
                    list.Add(s);

            if (cfg.EmergencyFailover)
                foreach (AccessServer s in cfg.EmergencyServers)
                    if (seen.Add(s.Address))
                        list.Add(s);

            _servers = list.ToArray();
            _failoverAfter = Math.Max(1, cfg.FailoverAfter);
            _stableMs = Math.Max(0, cfg.StableSessionSec) * 1000;
        }

        public int Count
        {
            get { return _servers.Length; }
        }

        public AccessServer this[int i]
        {
            get { return _servers[i]; }
        }

        public int FailoverAfter
        {
            get { return _failoverAfter; }
        }

        public int StableMs
        {
            get { return _stableMs; }
        }

        public int Switches
        {
            get { return Thread.VolatileRead(ref _switches); }
        }

        public AccessServer[] Servers
        {
            get { return (AccessServer[])_servers.Clone(); }
        }

        public ServerCursor NewCursor(string owner)
        {
            var c = new ServerCursor(this, owner);
            lock (_cursors)
            {
                // 查询通道被判卡死换新时会新建游标:同名旧游标去掉,/health 不重复列。
                // A stuck query channel is replaced with a fresh cursor of the same name.
                _cursors.RemoveAll(x => x.Owner == owner);
                _cursors.Add(c);
            }
            return c;
        }

        public ServerCursor[] Cursors
        {
            get { lock (_cursors) { return _cursors.ToArray(); } }
        }

        /// <summary>所有连接此刻都没连上、且每台都在当前这轮里失败过。/ Every server failed this round.</summary>
        public bool AllDown
        {
            get
            {
                ServerCursor[] cs = Cursors;
                if (cs.Length == 0)
                    return false;
                foreach (ServerCursor c in cs)
                    if (!c.AllFailedThisRound)
                        return false;
                return true;
            }
        }

        internal void NoteGood(int index)
        {
            Thread.VolatileWrite(ref _lastGoodAt, Environment.TickCount);
            _lastGood = index;
        }

        /// <summary>最近成功过的那台(太旧不算);没有返回 -1。/ Recently good server or -1.</summary>
        internal int RecentGood()
        {
            int g = _lastGood;
            if (g < 0)
                return -1;
            if (unchecked(Environment.TickCount - Thread.VolatileRead(ref _lastGoodAt)) > FollowWindowMs)
                return -1;
            return g;
        }

        internal void NoteSwitch()
        {
            Interlocked.Increment(ref _switches);
        }
    }

    /// <summary>
    /// 一条连接在名单里的位置与失败计数。线程安全(内部锁),但调用方本来也是在
    /// 自己连接的锁/线程里调。
    /// One connection's position in the server list plus its failure count.
    /// </summary>
    internal sealed class ServerCursor
    {
        private readonly ServerPool _pool;
        private readonly object _lock = new object();
        public readonly string Owner;

        private int _index;
        private int _fails;
        private int _connectedAt;
        private bool _sessionUp;
        private int _triedThisRound;   // 本轮已失败过的台数(切一次 +1,连上清零)
        private int _switches;
        private string _lastError = "";

        internal ServerCursor(ServerPool pool, string owner)
        {
            _pool = pool;
            Owner = owner;
        }

        public AccessServer Current
        {
            get { lock (_lock) { return _pool[_index]; } }
        }

        public string Address
        {
            get { return Current.Address; }
        }

        public bool Connected
        {
            get { lock (_lock) { return _sessionUp; } }
        }

        public int ConsecutiveFails
        {
            get { lock (_lock) { return _fails; } }
        }

        public int Switches
        {
            get { lock (_lock) { return _switches; } }
        }

        public string LastError
        {
            get { lock (_lock) { return _lastError; } }
        }

        internal bool AllFailedThisRound
        {
            get { lock (_lock) { return !_sessionUp && _triedThisRound >= _pool.Count; } }
        }

        /// <summary>连上了。/ The connection is up on Current.</summary>
        public void NoteConnected()
        {
            lock (_lock)
            {
                _sessionUp = true;
                _connectedAt = Environment.TickCount;
                _triedThisRound = 0;
                _lastError = "";
                _pool.NoteGood(_index);
            }
        }

        /// <summary>
        /// 一次失败:连接失败,或已连上的会话断了。返回 true 表示已换到另一台,调用方
        /// 应立即(不退避)重连。auth=true 的失败(密码/权限)不计数——换哪台都一样。
        /// A failure: a failed connect, or an established session dropping. Returns
        /// true when the cursor moved to another server (reconnect at once, no
        /// back-off). Auth failures are not counted: every server would say the same.
        /// </summary>
        public bool NoteFailure(string why, bool auth)
        {
            lock (_lock)
            {
                _lastError = why ?? "";

                if (_sessionUp)
                {
                    _sessionUp = false;
                    // 会话撑过了 stable_session_sec 才算这台是好的,计数从头来。
                    // 连上没几秒又断,和连不上一样算失败,继续累计——凌晨那次就是这样:
                    // 登录成功,15 秒后又被踢。
                    // A session that lasted counts as a good server: start counting
                    // afresh. One that died within seconds counts like a failed connect
                    // (the 2026-12-04 pattern: login OK, kicked 15s later).
                    if (unchecked(Environment.TickCount - _connectedAt) >= _pool.StableMs)
                        _fails = 0;
                }

                if (auth || _pool.Count < 2)
                    return false;

                _fails++;

                // 别的连接刚在另一台上连上过:直接跟过去,不必自己数满。
                // Another connection just connected elsewhere: follow it now.
                int good = _pool.RecentGood();
                if (good >= 0 && good != _index)
                    return SwitchTo(good, "其他连接在该台正常");

                if (_fails < _pool.FailoverAfter)
                    return false;

                return SwitchTo((_index + 1) % _pool.Count,
                    string.Format("连续失败 {0} 次", _fails));
            }
        }

        /// <summary>
        /// 已连上的会话断了(SDK 报断线、探测判死、查询回网络错误)。没连着就不重复计数——
        /// 同一次掉线常常会从两处各报一次。返回值同 NoteFailure。
        /// An established session dropped. No-op when not up (one drop is often
        /// reported from two places). Returns as NoteFailure.
        /// </summary>
        public bool NoteDropped(string why)
        {
            lock (_lock)
            {
                if (!_sessionUp)
                    return false;
                return NoteFailure(why, false);
            }
        }

        /// <summary>立刻换下一台(启动时第一台连不上用)。名单只有一台时什么都不做。
        /// Move on at once (used at startup). No-op with a single server.</summary>
        public bool ForceNext(string why)
        {
            lock (_lock)
            {
                _lastError = why ?? "";
                _sessionUp = false;
                if (_pool.Count < 2)
                    return false;
                return SwitchTo((_index + 1) % _pool.Count, "连接失败(" + why + ")");
            }
        }

        private bool SwitchTo(int next, string reason)
        {
            AccessServer from = _pool[_index];
            AccessServer to = _pool[next];

            _index = next;
            _fails = 0;
            _switches++;
            _triedThisRound++;
            _pool.NoteSwitch();

            // 只在刚好轮完一圈时报一次,券商整体故障期间不刷屏。/ Once per outage, not per switch.
            if (_triedThisRound == _pool.Count)
                Log.Error("{0}:名单里的 {1} 台接入服务器都试过了仍连不上(最后错误 {2}),"
                    + "很可能是券商整体故障,继续轮换重试", Owner, _pool.Count, _lastError);

            Log.Warn("{0}:接入服务器 {1} {2},切换到 {3}{4}", Owner, from, reason, to,
                to.Emergency ? "(紧急备用)" : "");
            return true;
        }
    }
}
