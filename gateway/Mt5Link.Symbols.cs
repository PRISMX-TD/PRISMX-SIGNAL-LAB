// Mt5Link 的品种部分：找品种、报价、手数限制、交易时段和假期 / symbols: lookup, quotes, volume limits, sessions and holidays
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Threading;
using MetaQuotes.MT5CommonAPI;

namespace Prismx.Mt5Gateway
{
    internal sealed partial class Mt5Link
    {
        //+------------------------------------------------------------------+
        //| 品种名自动后缀匹配                                              |
        //|                                                                  |
        //| 不同组交易需要不同后缀品种(例如 demo\STD-USD 用 EURUSD.s)。      |
        //| 这个方法根据用户所在组,自动把裸品种名映射为可交易的带后缀品种。  |
        //+------------------------------------------------------------------+
        public string ResolveSymbol(ulong login, string baseSymbol)
        {
            bool gateBusy;
            return ResolveSymbolCore(login, baseSymbol, false, out gateBusy);
        }

        /// <summary>
        /// 交易路径用:进锁限时(见 TryEnterGateFast),gateBusy=true 时返回 null,调用方回
        /// GateBusyResult。查询路径(品种时段、selftest)仍用上面不限时的版本,行为不变。
        /// Trade-path variant with a bounded lock wait; gateBusy=true returns null and the
        /// caller answers GateBusyResult. Read paths keep the untimed version above.
        /// </summary>
        private string ResolveSymbolForTrade(ulong login, string baseSymbol, out bool gateBusy)
        {
            return ResolveSymbolCore(login, baseSymbol, true, out gateBusy);
        }

        private string ResolveSymbolCore(ulong login, string baseSymbol, bool failFast, out bool gateBusy)
        {
            gateBusy = false;

            // 组与品种都命中缓存时不进 _gate(正常开仓几乎总是这样:前一步账号检查已填好组)。
            // Both group and symbol cached (the usual case): no _gate.
            TimedString fastGroup;
            if (_groupCache.TryGetValue(login, out fastGroup) && Fresh(fastGroup))
            {
                if (fastGroup.Value == null || fastGroup.Value.Length == 0)
                    return baseSymbol;

                TimedString fastSym;
                if (_symbolCache.TryGetValue(
                        fastGroup.Value.ToUpperInvariant() + "|" + baseSymbol.ToUpperInvariant(),
                        out fastSym) && Fresh(fastSym))
                    return fastSym.Value;
            }

            // --- 1. lookup group ---
            // 在 _gate 外取:本地没有时它要走辅助通道。/ Outside _gate: it may use the helper channel.
            string group = GroupForLogin(login);

            GateScope g;
            if (failFast)
            {
                if (!TryEnterGateFast(out g))
                {
                    gateBusy = true;
                    return null;
                }
            }
            else
            {
                g = EnterGate();
            }

            using (g)
            {

                if (group.Length == 0)
                    return baseSymbol;

                string cacheKey = group.ToUpperInvariant() + "|" + baseSymbol.ToUpperInvariant();

                TimedString cached;
                if (_symbolCache.TryGetValue(cacheKey, out cached) && Fresh(cached))
                    return cached.Value;

                // 每个别名写法都走一遍"精确匹配 -> 前缀扫描"。只按传进来的名字
                // 扫是不够的:比特币的信号名是 BTCUSDT,券商品种表里以它为前缀的
                // 名字一个也没有,于是原样发出去、必然被拒。
                // Try "exact match -> prefix scan" for each alias spelling. The
                // name as given isn't enough: Bitcoin arrives as BTCUSDT and no
                // broker symbol starts with that, so it used to go out unchanged
                // and always got rejected.
                foreach (string alias in AliasCandidates(baseSymbol))
                {
                    // --- 2. exact match first ---
                    using (CIMTConSymbol sym = _manager.SymbolCreate())
                    {
                        if (_manager.SymbolGet(alias, group, sym) == MTRetCode.MT_RET_OK)
                        {
                            _symbolCache[cacheKey] = new TimedString { Value = alias, AtTickCount = Environment.TickCount };
                            return alias;
                        }
                    }

                    // --- 3. scan symbol table for prefixed matches ---
                    //
                    // 先用一份**品种名快照**筛出前缀命中的少数几个,再只对这几个做
                    // SymbolGet 校验组可见性。原来是边遍历边对每个前缀命中的名字
                    // 现场 SymbolGet:_gate 串行化所有 MT5 调用(含正在进行的下单取价),
                    // 品种表几千条、三个别名都不命中时,会在锁内做上万次 SymbolGet,
                    // 期间所有下单/平仓/查询全排队。名字快照只建一次并缓存到重连,
                    // 之后每次未命中的解析只剩"内存里筛一遍 + 几次 SymbolGet"。
                    // Filter against a cached snapshot of symbol names first and only
                    // SymbolGet the few prefix hits. This used to SymbolGet inside the
                    // scan loop while holding _gate, which serializes every MT5 call —
                    // thousands of them per miss, with all trading queued behind it.
                    List<string> candidates = new List<string>();

                    foreach (string name in SymbolNamesLocked())
                    {
                        if (!IsNameWithSuffix(alias, name))
                            continue;

                        // Check group access
                        using (CIMTConSymbol testSym = _manager.SymbolCreate())
                        {
                            if (_manager.SymbolGet(name, group, testSym) == MTRetCode.MT_RET_OK)
                                candidates.Add(name);
                        }
                    }

                    // pick shortest suffix (closest to base name)
                    if (candidates.Count > 0)
                    {
                        candidates.Sort((a, b) => a.Length.CompareTo(b.Length));

                        string resolved = candidates[0];

                        Log.Info("品种名自动匹配: {0} -> {1} (组={2})",
                            baseSymbol, resolved, group);

                        _symbolCache[cacheKey] = new TimedString { Value = resolved, AtTickCount = Environment.TickCount };
                        return resolved;
                    }
                }

                // No match — return as-is, let caller handle the error.
                // Missing=true 记下"本组看不见":开仓/挂单据此当场给出说得清的原因,
                // 而不是发出去换一句"取价失败"(demo\STD-USD 没有比特币就是这样)。
                // Missing=true records "not visible to this group" so opens and pending
                // orders can refuse with a clear reason instead of a quote failure.
                _symbolCache[cacheKey] = new TimedString { Value = baseSymbol, AtTickCount = Environment.TickCount, Missing = true };
                Log.Warn("品种 {0} 在组 {1} 内找不到可交易的名字(该组可能没开通这个品种)", baseSymbol, group);
                return baseSymbol;
            }
        }

        /// <summary>
        /// name 是不是「基础名」或「基础名 + 券商后缀」(不分大小写)。后缀必须以分隔符开头:本券商
        /// 六套后缀(.s .p .sc .pc .n .a)都是这样。以前只比前缀,XAU 这种残缺名字也会配上
        /// XAUUSD.s 并真的成交,订单记录却写着 XAU。
        /// Whether name is the base name, or the base name plus a broker suffix (case-insensitive).
        /// The suffix must start with a separator, as all six families here do. A bare prefix
        /// test let a truncated name like XAU trade XAUUSD.s under the wrong recorded name.
        /// </summary>
        internal static bool IsNameWithSuffix(string baseName, string name)
        {
            if (string.IsNullOrEmpty(baseName) || string.IsNullOrEmpty(name)
                || !name.StartsWith(baseName, StringComparison.OrdinalIgnoreCase))
                return false;

            return name.Length == baseName.Length || !char.IsLetterOrDigit(name[baseName.Length]);
        }

        /// <summary>
        /// 上一次 ResolveSymbol 是否判定该品种在账号所在组里不存在。读的是 ResolveSymbol
        /// 刚写进去的缓存,不多一次 MT5 调用;读不到组时返回 false,交给服务器判。
        /// Whether ResolveSymbol found no tradable name for this account's group. Reads
        /// the cache ResolveSymbol just filled (no extra MT5 call); false when the group
        /// is unknown, leaving the verdict to the server.
        /// </summary>
        private bool SymbolMissingForGroup(string group, string baseSymbol)
        {
            if (group.Length == 0)
                return false;

            // 纯缓存读,ConcurrentDictionary 不需要 _gate。/ Pure cache read, no _gate needed.
            TimedString cached;
            return _symbolCache.TryGetValue(
                       group.ToUpperInvariant() + "|" + baseSymbol.ToUpperInvariant(), out cached)
                   && Fresh(cached) && cached.Missing;
        }

        private static TradeResult SymbolMissingResult(string group, string baseSymbol)
        {
            return TradeResult.Fail(MTRetCode.MT_RET_ERR_NOTFOUND.ToString(),
                string.Format("该账号所在组({0})没有开通 {1},无法下单", group, baseSymbol));
        }

        //+------------------------------------------------------------------+
        //| 品种别名:同一个品种在信号侧与券商侧的不同写法                   |
        //|                                                                  |
        //| 传进来的名字排第一,其余别名依次兜底。桥接(mt5_worker)与后端     |
        //| (symbol_aliases)各有一份同样的表,三处各自维护:这边解决的是      |
        //| "券商把它叫什么",不要合并。                                      |
        //|                                                                  |
        //| 表外的加密品种走通用规则:TradingView 的加密警报一律以 USDT 计价  |
        //| (BTCUSDT/ETHUSDT/XRPUSDT),券商的加密 CFD 一律是 …USD,去掉尾巴   |
        //| 那个 T 即可,不必逐个币种登记。                                   |
        //+------------------------------------------------------------------+
        private static readonly string[][] AliasGroups = new string[][]
        {
            new string[] { "BTCUSD", "BTCUSDT" },
            new string[] { "WTI", "USOIL", "XTIUSD", "WTICOUSD", "CL" },
        };

        internal static List<string> AliasCandidates(string baseSymbol)
        {
            List<string> list = new List<string>();
            if (string.IsNullOrEmpty(baseSymbol))
                return list;

            list.Add(baseSymbol);
            string upper = baseSymbol.ToUpperInvariant();

            foreach (string[] alias_group in AliasGroups)
            {
                if (Array.IndexOf(alias_group, upper) < 0)
                    continue;
                foreach (string name in alias_group)
                {
                    if (!list.Contains(name))
                        list.Add(name);
                }
            }

            if (upper.Length > 4 && upper.EndsWith("USDT"))
            {
                string alt = upper.Substring(0, upper.Length - 1);
                if (!list.Contains(alt))
                    list.Add(alt);
            }

            return list;
        }

        // 等首个 tick 的节奏。以前是固定睡 700 毫秒再看一次:tick 通常几十毫秒就到,
        // 那 700 毫秒里绝大部分是白等;偶尔慢过 700 毫秒的又直接判失败。现在每 20 毫秒
        // 看一次,到了就走;刚选中的品种最多等 1.5 秒,早已选中却没报价的(停市、无
        // 行情)不值得等那么久,最多 300 毫秒。
        // First-tick wait pacing. The old fixed 700ms sleep was mostly dead time (the
        // tick usually lands within tens of ms) and still failed the occasional slower
        // one. Poll every 20ms instead: up to 1.5s for a freshly selected symbol, only
        // 300ms for one selected long ago that simply has no quote (closed market).
        private const int TickPollStepMs = 20;
        private const int FirstTickWaitMs = 1500;
        private const int StaleTickWaitMs = 300;

        /// <summary>
        /// 取当前买卖价。
        ///
        /// 注意:品种在配置表里存在,并不等于有报价。Manager 只会收到"已选中"
        /// (Selected)品种的行情推送。所以这里先把品种加进选中列表,再取价;
        /// 首个 tick 还没推到就短间隔轮询等它,见上面的常量。
        /// </summary>
        public bool GetQuote(string symbol, out double bid, out double ask, out MTRetCode res)
        {
            bid = 0;
            ask = 0;

            // 连接不在就不去排 _gate(重连时它可能被 ConnectOnce 攥着 30 秒),直接说清楚。
            // Don't queue on _gate while the link is down; ConnectOnce may hold it 30s.
            if (!_connected)
            {
                res = MTRetCode.MT_RET_ERR_CONNECTION;
                return false;
            }

            // 报价缓存命中:不进锁(2026-11-11,见 Mt5Link.Fast.cs)。
            // Tick cache hit: no lock (2026-11-11, see Mt5Link.Fast.cs).
            if (TryCachedQuote(symbol, out bid, out ask))
            {
                res = MTRetCode.MT_RET_OK;
                return true;
            }

            res = MTRetCode.MT_RET_ERR_NOTFOUND;

            bool justSelected = false;
            int deadline = 0;

            for (int attempt = 0; ; attempt++)
            {
                using (EnterGate())
                {
                    if (attempt == 0 && _selected.Add(symbol))
                    {
                        // 返回码原来被直接丢弃:一个写错的品种名会被永久当成"已选中",
                        // 之后每次取价只等 StaleTickWaitMs(300ms) 而不是 FirstTickWaitMs,
                        // 而且会被带进重连后的整批重选,日志里没有任何线索。
                        // 与 PreselectSymbols 一致:失败就回滚并 Warn。
                        // The return code used to be dropped, so a typo'd symbol was
                        // remembered as "selected" forever — later quotes waited only
                        // the short timeout and the name rode along into every
                        // post-reconnect re-selection, with nothing in the log.
                        MTRetCode sel = _manager.SelectedAdd(symbol);

                        if (sel != MTRetCode.MT_RET_OK)
                        {
                            _selected.Remove(symbol);
                            Log.Warn("SelectedAdd 失败:{0} -> {1}(品种名是否正确?)", symbol, sel);
                        }
                        else
                        {
                            _selectedFast[symbol] = 0;
                            _everSelected.Add(symbol);
                            justSelected = true;
                        }
                    }

                    MTTickShort tick;
                    res = _manager.TickLast(symbol, out tick);

                    if (res == MTRetCode.MT_RET_OK && (tick.bid > 0 || tick.ask > 0))
                    {
                        bid = tick.bid;
                        ask = tick.ask;
                    }
                }

                if (bid > 0 || ask > 0)
                {
                    // 锁外做影子对比,只计数。/ Shadow comparison outside the lock, counting only.
                    ShadowCompareTick(symbol, bid, ask);
                    return true;
                }

                if (attempt == 0)
                    deadline = unchecked(Environment.TickCount +
                        (justSelected ? FirstTickWaitMs : StaleTickWaitMs));

                if (unchecked(deadline - Environment.TickCount) <= 0)
                    return false;

                Thread.Sleep(TickPollStepMs);
            }
        }

        /// <summary>
        /// 按子串查品种名。用于确认真实品种名(可能带 .m / .raw 等后缀)。
        /// contains 留空则返回前 limit 个。
        /// </summary>
        public string[] FindSymbols(string contains, int limit, out MTRetCode res)
        {
            res = MTRetCode.MT_RET_OK;

            List<string> names = new List<string>();

            using (EnterGate())
            {
                // 枚举内存里的品种表(连接时已订阅 PUMP_MODE_SYMBOLS)。
                // 不用 SymbolRequestArray:它的 mask/group 匹配语义不好把握,
                // 本地枚举后自己过滤更可靠。
                uint total = _manager.SymbolTotal();

                using (CIMTConSymbol sym = _manager.SymbolCreate())
                {
                    for (uint i = 0; i < total && names.Count < limit; i++)
                    {
                        if (_manager.SymbolNext(i, sym) != MTRetCode.MT_RET_OK)
                            continue;

                        string name = sym.Symbol();
                        if (string.IsNullOrEmpty(name))
                            continue;

                        if (string.IsNullOrEmpty(contains) ||
                            name.IndexOf(contains, StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            names.Add(name);
                        }
                    }
                }
            }

            return names.ToArray();
        }

        /// <summary>品种表总数。用于判断品种数据是否已同步。</summary>
        public uint SymbolTotal()
        {
            using (EnterGate())
            {
                return _manager.SymbolTotal();
            }
        }

        /// <summary>
        /// 券商品种名的快照,按需建一次。调用方须持有 _gate。
        ///
        /// 品种表在运行期几乎不变(券商上新品种是罕见操作),而遍历它是 ResolveSymbol
        /// 未命中时最贵的一步。断线重连会连同其它缓存一起清空(见 WatchdogLoop),
        /// 所以重连后能看到新上的品种。
        /// A cached snapshot of broker symbol names; caller holds _gate. Cleared on
        /// reconnect along with the other caches, so new symbols still show up.
        /// </summary>
        private List<string> SymbolNamesLocked()
        {
            if (_symbolNames != null)
                return _symbolNames;

            List<string> names = new List<string>();
            uint total = _manager.SymbolTotal();

            using (CIMTConSymbol scanSym = _manager.SymbolCreate())
            {
                for (uint i = 0; i < total; i++)
                {
                    if (_manager.SymbolNext(i, scanSym) != MTRetCode.MT_RET_OK)
                        continue;

                    string name = scanSym.Symbol();

                    if (!string.IsNullOrEmpty(name))
                        names.Add(name);
                }
            }

            _symbolNames = names;
            Log.Info("品种名快照已建立:{0} 条", names.Count);
            return _symbolNames;
        }

        private List<string> _symbolNames;

        /// <summary>
        /// 取账号所在组(带缓存),读不到返回空串。
        ///
        /// 这段原来内联在 ResolveSymbol 里,现在 GetSymbolLimits 也要按组读,所以抽出来。
        /// _gate 是 Monitor,同线程可重入,调用方持不持锁都能调。
        /// The account's group (cached), "" when unreadable. Extracted from
        /// ResolveSymbol now that the volume limits need it too; _gate is re-entrant.
        /// </summary>
        private string GroupForLogin(ulong login)
        {
            TimedString fastHit;
            if (_groupCache.TryGetValue(login, out fastHit) && Fresh(fastHit))
                return fastHit.Value;

            // 本地 pump 优先,见 ReadUserGroup;不在 _gate 里调它(它自己会短暂进锁,
            // 本地没有时还要走辅助通道)。正常开仓路径走不到这里:前一步的
            // CheckAccountGroup 已经把组填进缓存了。
            // Pump first (see ReadUserGroup), called outside _gate since it may go to the
            // helper channel. The normal open path rarely gets here.
            string group;
            if (ReadUserGroup(login, out group) != MTRetCode.MT_RET_OK)
                return "";

            _groupCache[login] = new TimedString { Value = group, AtTickCount = Environment.TickCount };
            return group;
        }

        /// <summary>
        /// 取品种在**某个组**下的手数限制,用于下单前校验。
        ///
        /// 为什么必须带组:MT5 的组配置可以覆盖品种的 VolumeMin/Max/Step
        /// (「原油 WTI 步长 0.1、其余 0.01」这条约定本身就说明步长是分档的)。
        /// 原来这里用的是两参 SymbolGet,读到的是品种的**全局**配置,而同一个文件里
        /// ResolveSymbol 早就用的是带组的三参重载——两处口径不一致。
        /// 读错档位的后果不是下单被券商拒绝,而是订单被接受成一张永不成交的单并
        /// **锁死这张仓位**(2026-09-17 就是这么爆的),所以这里宁可多传一个参数。
        ///
        /// 带缓存:命中时不进 MT5,只读字典。缓存键必须带组,否则 A 组先查过
        /// XAUUSD.s,B 组再查就会拿到 A 组的限制——跨组串味比不缓存更糟。
        /// 手数限制属于品种/组配置,券商极少改动,断线重连时连同 Selected 列表一起清空重建。
        ///
        /// Volume limits for a symbol **as seen by one group**. MT5 groups can override
        /// VolumeMin/Max/Step, and this used to read the symbol's global config via the
        /// two-arg SymbolGet while ResolveSymbol already used the group-aware overload.
        /// An out-of-step volume is not rejected by the server; it is accepted as an
        /// order that can never fill and then blocks every close on that position.
        /// The cache key carries the group: without it the first group to look a symbol
        /// up would answer for every other group.
        /// </summary>
        public bool GetSymbolLimits(string symbol, string group, out double volMin, out double volMax,
            out double volStep, out MTRetCode res)
        {
            uint ignored;
            return GetSymbolLimits(symbol, group, out volMin, out volMax, out volStep,
                out ignored, out res);
        }

        public bool GetSymbolLimits(string symbol, string group, out double volMin, out double volMax,
            out double volStep, out uint fillFlags, out MTRetCode res)
        {
            volMin = 0;
            volMax = 0;
            volStep = 0;
            fillFlags = 0;
            res = MTRetCode.MT_RET_OK;

            string groupKey = string.IsNullOrEmpty(group) ? "" : group.ToUpperInvariant();
            string cacheKey = groupKey + "|" + symbol.ToUpperInvariant();

            // 命中缓存不进 _gate。/ A cache hit skips _gate.
            SymbolLimits fastLim;
            if (_limitsCache.TryGetValue(cacheKey, out fastLim))
            {
                volMin = fastLim.VolMin;
                volMax = fastLim.VolMax;
                volStep = fastLim.VolStep;
                fillFlags = fastLim.FillFlags;
                return true;
            }

            using (EnterGate())
            {
                SymbolLimits hit;
                if (_limitsCache.TryGetValue(cacheKey, out hit))
                {
                    volMin = hit.VolMin;
                    volMax = hit.VolMax;
                    volStep = hit.VolStep;
                    fillFlags = hit.FillFlags;
                    return true;
                }

                using (CIMTConSymbol sym = _manager.SymbolCreate())
                {
                    // 组读不出来时(账号查不到/pump 没同步)退回全局配置,与改动前同行为:
                    // 有一份可能不精确的限制,好过完全不校验。
                    // With no group (unknown login) fall back to the global config —
                    // the pre-change behavior. An approximate limit beats none.
                    res = groupKey.Length > 0
                        ? _manager.SymbolGet(symbol, group, sym)
                        : _manager.SymbolGet(symbol, sym);

                    if (res != MTRetCode.MT_RET_OK)
                        return false;

                    volMin = SMTMath.VolumeToDouble(sym.VolumeMin());
                    volMax = SMTMath.VolumeToDouble(sym.VolumeMax());
                    volStep = SMTMath.VolumeToDouble(sym.VolumeStep());
                    fillFlags = (uint)sym.FillFlags();

                    SymbolLimits entry;
                    entry.VolMin = volMin;
                    entry.VolMax = volMax;
                    entry.VolStep = volStep;
                    entry.FillFlags = fillFlags;
                    _limitsCache[cacheKey] = entry;

                    return true;
                }
            }
        }

        //+------------------------------------------------------------------+
        //| 交易时段 / Trading sessions                                      |
        //+------------------------------------------------------------------+
        // 为什么要在网关判休市(2026-10-25):周末用户在平台下单,dealer 请求照样发到
        // 券商,MT5 把它挂成一条「request adding」的待处理请求——既不成交也不拒绝,
        // 用户在 MT5 里看到一条自己删不掉的东西。下单前按品种配置里的交易时段
        // (SessionTrade,服务器时间)、假日表与 TradeMode 判一次,休市就当场拒。
        // 后端也会提前按同一份数据拦住,这里是最后一道闸。
        //
        // Why the gateway checks the session (2026-10-25): an order placed on a
        // weekend still reaches the broker as a dealer request, which MT5 parks as
        // "request adding" — neither filled nor rejected, and the user cannot remove
        // it. Before sending, check the symbol's trade sessions (server time), the
        // holiday table and TradeMode; refuse outright when closed. The backend
        // gates earlier on the same data; this is the last line.

        /// <summary>一个品种的交易时段快照,供 /symbol-sessions 与下单前检查共用。
        /// A symbol's trading-session snapshot, shared by /symbol-sessions and the
        /// pre-send check.</summary>
        public sealed class SymbolSessionInfo
        {
            public string Symbol = "";
            public string Group = "";
            /// <summary>CIMTConSymbol.EnTradeMode:0 禁止 / 1 只多 / 2 只空 / 3 只平 / 4 全部</summary>
            public int TradeMode;
            /// <summary>MT5 服务器本地时间(unix 秒,按服务器时区)/ server-local unix seconds</summary>
            public long ServerTime;
            /// <summary>服务器时间 − UTC,秒(按 15 分钟取整)/ server minus UTC, seconds</summary>
            public int ServerUtcOffsetSec;
            /// <summary>品种配置里是否配了任何交易时段。全空视为「读不到」,不据此拒单。
            /// Whether any trade session is configured; none at all means "unknown",
            /// and we never refuse on unknown.</summary>
            public bool SessionsKnown;
            /// <summary>今天(服务器日期)对该品种是不是假日 / whether today is a holiday for it</summary>
            public bool Holiday;
            public bool OpenNow;
            /// <summary>只看时段与假日、不看 TradeMode:此刻是不是开市。「只平」品种开市时
            /// OpenNow=false 而它是 true,平仓据此放行;判不了时为 true。
            /// Sessions and holidays only, ignoring TradeMode. A close-only symbol in session has
            /// OpenNow=false but this true, which is what lets a close through; true when unknown.</summary>
            public bool SessionOpen;
            /// <summary>下一次开盘的 UTC unix 秒;0 = 未知 / next open, UTC unix seconds; 0 = unknown</summary>
            public long NextOpenUtc;
            /// <summary>按星期(0=周日)的交易时段,每段 [开始分钟, 结束分钟) / per weekday (0=Sunday)</summary>
            public List<int[]>[] Sessions = new List<int[]>[7];
        }

        private struct HolidayRule
        {
            public int Year;   // 0 = 每年 / every year
            public int Month;
            public int Day;
            public int WorkFrom;
            public int WorkTo;
            public List<string> Masks;
        }

        private static readonly DateTime UnixEpoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        /// <summary>
        /// 读品种交易时段。login 非 0 时按该账号的组解析品种名(XAUUSD -> XAUUSD.s)并
        /// 按组读配置;login 为 0(后端只是查状态、没有网关账号)时按基础名在品种表
        /// 里找最短匹配。
        /// Read a symbol's sessions. With a login the name is resolved through that
        /// account's group; without one (status query, no gateway account) the
        /// shortest match in the symbol table is used.
        /// </summary>
        public bool GetSymbolSessions(string symbol, ulong login, out SymbolSessionInfo info, out MTRetCode res)
        {
            info = null;
            res = MTRetCode.MT_RET_OK;

            if (!_connected)
            {
                res = MTRetCode.MT_RET_ERR_CONNECTION;
                return false;
            }

            // 在 _gate 外取组和品种名:本地没有时要走辅助通道。
            // Group and symbol outside _gate: a miss goes to the helper channel.
            string group = login != 0 ? GroupForLogin(login) : "";
            string resolved = login != 0 ? ResolveSymbol(login, symbol) : symbol;

            using (EnterGate())
            {

                using (CIMTConSymbol sym = _manager.SymbolCreate())
                {
                    res = group.Length > 0
                        ? _manager.SymbolGet(resolved, group, sym)
                        : _manager.SymbolGet(resolved, sym);

                    if (res != MTRetCode.MT_RET_OK && group.Length == 0)
                    {
                        string any = AnySymbolNameLocked(symbol);

                        if (any != null)
                        {
                            resolved = any;
                            res = _manager.SymbolGet(resolved, sym);
                        }
                    }

                    if (res != MTRetCode.MT_RET_OK)
                        return false;

                    info = BuildSessionInfoLocked(sym, resolved, group);
                    return true;
                }
            }
        }

        /// <summary>没有账号上下文时,按基础名(含别名 BTCUSDT->BTCUSD)在品种表里找最短的
        /// 「同名或同名加后缀」。Without an account, find the shortest "same name or
        /// name plus suffix" in the symbol table (aliases included).</summary>
        private string AnySymbolNameLocked(string baseSymbol)
        {
            List<string> names = SymbolNamesLocked();
            string best = null;

            foreach (string alias in AliasCandidates(baseSymbol))
            {
                foreach (string name in names)
                {
                    if (!name.Equals(alias, StringComparison.OrdinalIgnoreCase)
                        && !name.StartsWith(alias + ".", StringComparison.OrdinalIgnoreCase))
                        continue;

                    if (best == null || name.Length < best.Length)
                        best = name;
                }

                if (best != null)
                    return best;
            }

            return null;
        }

        /// <summary>下单前的休市检查。休市返回一句说得清的原因,可交易或**判不了**返回 null:
        /// 服务器时间读不到、品种没配任何时段,都不据此拒单——宁可放给服务器判,也不
        /// 因为本地读不到配置就拒掉合法的单。
        /// Pre-send closed-market check. Returns a reason when closed, null when
        /// tradable or undeterminable (no server time, no sessions configured): never
        /// refuse on missing data.</summary>
        private string MarketClosedReason(string symbol, string group)
        {
            return ClosedReasonCore(symbol, group, false);
        }

        /// <summary>平仓 / 改单 / 改挂单 / 撤挂单前的休市检查(审计 A2,2026-10-26)。
        /// 这几条路以前不判时段,休市时 dealer 请求照样发出去:MT5 挂成删不掉的
        /// 「request adding」,平仓还带着收盘前最后一跳的价格。与开仓同一份判定,只是
        /// 「只平」品种照常放行(那是不许开新仓,不是休市);TradeMode 禁止交易时交给
        /// 服务器判。
        /// Closed-session check before a close / modify / pending modify / pending
        /// cancel (audit A2). These paths used to send dealer requests into a closed
        /// session, which MT5 parks as an unremovable "request adding" (a close also
        /// carrying the last pre-close tick). Same verdict as an open, except that a
        /// close-only symbol still passes (it bars new positions, it is not closed) and
        /// a disabled symbol is left to the server.</summary>
        private string ManageClosedReason(string symbol, string group)
        {
            return ClosedReasonCore(symbol, group, true);
        }

        private string ClosedReasonCore(string symbol, string group, bool manage)
        {
            // 结果缓存到这一分钟结束(2026-11-11):以前每笔单都要进锁读一遍品种配置、
            // 时段和假日表。/ Verdict cached to the end of the minute (2026-11-11): every
            // order used to read symbol config, sessions and holidays under the lock.
            string key = SessionKey(symbol, group, manage);
            string cached;
            if (TryCachedVerdict(key, out cached))
                return cached;

            try
            {
                long serverTime = 0;
                string verdict = null;

                using (EnterGate())
                {
                    using (CIMTConSymbol sym = _manager.SymbolCreate())
                    {
                        MTRetCode res = group.Length > 0
                            ? _manager.SymbolGet(symbol, group, sym)
                            : _manager.SymbolGet(symbol, sym);

                        if (res != MTRetCode.MT_RET_OK)
                            return null;

                        SymbolSessionInfo info = BuildSessionInfoLocked(sym, symbol, group, manage);
                        serverTime = info.ServerTime;
                        verdict = SessionVerdictFrom(info, manage);
                    }
                }

                StoreVerdict(key, verdict, serverTime);
                return verdict;
            }
            catch (Exception ex)
            {
                // 判定本身出错不该挡下单 / a failure in the check must not block the order
                Log.Warn("交易时段判定出错,已跳过:{0} -> {1}", symbol, ex.Message);
                return null;
            }
        }

        private static string SessionVerdictFrom(SymbolSessionInfo info, bool manage)
        {
            if (info.OpenNow || info.ServerTime <= 0)
                return null;

            if (manage)
            {
                if (info.TradeMode == (int)CIMTConSymbol.EnTradeMode.TRADE_DISABLED)
                    return null;
            }
            else if (info.TradeMode == (int)CIMTConSymbol.EnTradeMode.TRADE_DISABLED
                || info.TradeMode == (int)CIMTConSymbol.EnTradeMode.TRADE_CLOSEONLY)
                return "该品种当前禁止开仓(券商 TradeMode 限制) / trading disabled for this symbol";

            if (!info.SessionsKnown)
                return null;

            string when = "";

            if (info.NextOpenUtc > 0)
            {
                DateTime next = UnixEpoch.AddSeconds(info.NextOpenUtc).AddHours(8);
                when = ",预计 " + next.ToString("MM-dd HH:mm", CultureInfo.InvariantCulture) + " (UTC+8) 开盘";
            }

            return "该品种休市中,不能下单" + when + " / market closed for this symbol";
        }

        /// <summary>假日表的可读清单,给 holidays 命令核对用(含已停用的)。
        /// Human-readable holiday table for the "holidays" command (disabled entries included).</summary>
        public List<string> DescribeHolidays()
        {
            List<string> lines = new List<string>();
            using (EnterGate())
            {
                uint total = _manager.HolidayTotal();
                using (CIMTConHoliday hol = _manager.HolidayCreate())
                {
                    for (uint i = 0; i < total; i++)
                    {
                        if (_manager.HolidayNext(i, hol) != MTRetCode.MT_RET_OK)
                            continue;

                        List<string> masks = new List<string>();
                        for (uint k = 0; k < hol.SymbolTotal(); k++)
                            masks.Add(hol.SymbolNext(k));

                        lines.Add(string.Format(CultureInfo.InvariantCulture,
                            "{0:0000}-{1:00}-{2:00} {3} work={4:00}:{5:00}-{6:00}:{7:00} [{8}] {9}",
                            hol.Year(), hol.Month(), hol.Day(),
                            hol.Mode() == CIMTConHoliday.EnHolidayMode.HOLIDAY_ENABLED ? "on " : "off",
                            hol.WorkFrom() / 60, hol.WorkFrom() % 60, hol.WorkTo() / 60, hol.WorkTo() % 60,
                            string.Join(",", masks.ToArray()), hol.Description()));
                    }
                }
            }
            return lines;
        }

        private List<HolidayRule> _holidayCache;
        private int _holidayCacheAt;
        private const int HolidayCacheMs = 60000;

        /// <summary>假日表(缓存 60 秒:几百条、每条十几个掩码,不必每次判时段都在锁里重读)。
        /// 空表不缓存并记一条警告:券商有几百条假日,读到 0 条说明没订阅上或还没同步。
        /// The holiday table, cached 60s: hundreds of rows with a dozen masks each are not worth
        /// re-reading under the lock. An empty table is never cached and is logged, since this broker
        /// has hundreds: zero rows means the pump is not subscribed or not synced yet.</summary>
        private List<HolidayRule> ReadHolidaysLocked()
        {
            List<HolidayRule> cachedRules = _holidayCache;
            if (cachedRules != null && unchecked(Environment.TickCount - _holidayCacheAt) < HolidayCacheMs)
                return cachedRules;

            List<HolidayRule> rules = LoadHolidaysLocked();
            if (rules.Count > 0)
            {
                if (cachedRules == null || cachedRules.Count != rules.Count)
                    Log.Info("券商假日表已读到 {0} 条", rules.Count);
                _holidayCache = rules;
                _holidayCacheAt = Environment.TickCount;
                return rules;
            }

            if (unchecked(Environment.TickCount - _holidayWarnAt) > 600000 || _holidayWarnAt == 0)
            {
                _holidayWarnAt = Environment.TickCount;
                Log.Warn("券商假日表读到 0 条,节假日会被当成开市");
            }
            // 刚重连、还没同步时用上一份,别把假日当成开市 / keep the last good table while a reconnect syncs
            return cachedRules ?? rules;
        }

        private int _holidayWarnAt;

        private List<HolidayRule> LoadHolidaysLocked()
        {
            List<HolidayRule> rules = new List<HolidayRule>();
            uint total = _manager.HolidayTotal();

            if (total == 0)
                return rules;

            using (CIMTConHoliday hol = _manager.HolidayCreate())
            {
                for (uint i = 0; i < total; i++)
                {
                    if (_manager.HolidayNext(i, hol) != MTRetCode.MT_RET_OK)
                        continue;

                    if (hol.Mode() != CIMTConHoliday.EnHolidayMode.HOLIDAY_ENABLED)
                        continue;

                    HolidayRule r;
                    r.Year = (int)hol.Year();
                    r.Month = (int)hol.Month();
                    r.Day = (int)hol.Day();
                    r.WorkFrom = (int)hol.WorkFrom();
                    r.WorkTo = (int)hol.WorkTo();
                    r.Masks = new List<string>();

                    uint masks = hol.SymbolTotal();

                    for (uint k = 0; k < masks; k++)
                    {
                        string m = hol.SymbolNext(k);

                        if (!string.IsNullOrEmpty(m))
                            r.Masks.Add(m);
                    }

                    rules.Add(r);
                }
            }

            return rules;
        }

        /// <summary>MT5 的品种掩码匹配:支持 * 与 ?,"!" 开头为排除;对品种路径与品种名各试一次。
        /// MT5 symbol-mask matching: * and ?, a leading "!" excludes; tried against both
        /// the symbol path and its name.</summary>
        private static bool HolidayAppliesTo(HolidayRule r, string name, string path)
        {
            bool included = false;

            foreach (string raw in r.Masks)
            {
                bool exclude = raw.StartsWith("!");
                string mask = exclude ? raw.Substring(1) : raw;
                bool hit = WildcardMatch(mask, path) || WildcardMatch(mask, name);

                if (!hit)
                    continue;

                if (exclude)
                    return false;

                included = true;
            }

            return included;
        }

        private static bool WildcardMatch(string pattern, string text)
        {
            if (string.IsNullOrEmpty(pattern) || text == null)
                return false;

            int p = 0, t = 0, starP = -1, starT = -1;

            while (t < text.Length)
            {
                if (p < pattern.Length && (pattern[p] == '?'
                    || char.ToUpperInvariant(pattern[p]) == char.ToUpperInvariant(text[t])))
                {
                    p++;
                    t++;
                }
                else if (p < pattern.Length && pattern[p] == '*')
                {
                    starP = p++;
                    starT = t;
                }
                else if (starP >= 0)
                {
                    p = starP + 1;
                    t = ++starT;
                }
                else
                {
                    return false;
                }
            }

            while (p < pattern.Length && pattern[p] == '*')
                p++;

            return p == pattern.Length;
        }

        /// <summary>某一天(服务器日期的天序号)对该品种的假日工作窗口:null = 不是假日,
        /// 否则 [from, to) 分钟,两者都 0 表示全天休市。
        /// The holiday work window for one server day: null = not a holiday, else
        /// [from, to) minutes with 0/0 meaning closed all day.</summary>
        private static int[] HolidayWindowFor(List<HolidayRule> rules, long dayIndex, string name, string path)
        {
            if (rules.Count == 0)
                return null;

            DateTime date = UnixEpoch.AddDays(dayIndex);

            foreach (HolidayRule r in rules)
            {
                if (r.Month != date.Month || r.Day != date.Day)
                    continue;

                if (r.Year != 0 && r.Year != date.Year)
                    continue;

                if (!HolidayAppliesTo(r, name, path))
                    continue;

                return new int[] { r.WorkFrom, r.WorkTo };
            }

            return null;
        }

        /// <summary>某一天实际可交易的时段:常规时段与假日窗口取交集。
        /// The day's effective sessions: regular sessions intersected with the holiday window.</summary>
        private static List<int[]> EffectiveSessions(List<int[]> regular, int[] holiday)
        {
            if (holiday == null)
                return regular;

            List<int[]> outList = new List<int[]>();

            if (holiday[0] == 0 && holiday[1] == 0)
                return outList;

            foreach (int[] s in regular)
            {
                int open = Math.Max(s[0], holiday[0]);
                int close = Math.Min(s[1], holiday[1]);

                if (close > open)
                    outList.Add(new int[] { open, close });
            }

            return outList;
        }

        private SymbolSessionInfo BuildSessionInfoLocked(CIMTConSymbol sym, string name, string group,
            bool closeOnlyTradable = false)
        {
            SymbolSessionInfo info = new SymbolSessionInfo();
            info.Symbol = name;
            info.Group = group;
            info.TradeMode = (int)sym.TradeMode();

            long serverTime = _manager.TimeServer();
            long utcNow = (long)(DateTime.UtcNow - UnixEpoch).TotalSeconds;
            info.ServerTime = serverTime;
            // 服务器时区不从配置猜(夏令时那周会错),直接拿「服务器时间 − 本机 UTC」按
            // 一刻钟取整。/ Derive the offset from server-vs-UTC rounded to 15 minutes
            // instead of trusting a configured zone (wrong in the DST changeover week).
            info.ServerUtcOffsetSec = (int)(Math.Round((serverTime - utcNow) / 900.0) * 900);

            bool any = false;

            using (CIMTConSymbolSession sess = _manager.SymbolSessionCreate())
            {
                for (uint w = 0; w < 7; w++)
                {
                    List<int[]> list = new List<int[]>();
                    uint total = sym.SessionTradeTotal(w);

                    for (uint i = 0; i < total; i++)
                    {
                        if (sym.SessionTradeNext(w, i, sess) != MTRetCode.MT_RET_OK)
                            continue;

                        int open = (int)sess.Open();
                        int close = (int)sess.Close();

                        if (close > open)
                            list.Add(new int[] { open, close });
                    }

                    list.Sort((a, b) => a[0].CompareTo(b[0]));
                    info.Sessions[w] = list;
                    any |= list.Count > 0;
                }
            }

            info.SessionsKnown = any;

            // closeOnlyTradable:平仓 / 改单 / 撤单的检查把「只平」也算可交易,只看时段
            // (见 ManageClosedReason)。/ For the manage check close-only counts as
            // tradable, so only the session decides (see ManageClosedReason).
            bool tradable = info.TradeMode == (int)CIMTConSymbol.EnTradeMode.TRADE_FULL
                || info.TradeMode == (int)CIMTConSymbol.EnTradeMode.TRADE_LONGONLY
                || info.TradeMode == (int)CIMTConSymbol.EnTradeMode.TRADE_SHORTONLY
                || (closeOnlyTradable
                    && info.TradeMode == (int)CIMTConSymbol.EnTradeMode.TRADE_CLOSEONLY);

            if (serverTime <= 0 || !any)
            {
                // 读不到就按「可交易」报,但 SessionsKnown=false 让调用方知道这是没判。
                // Report tradable when unknown; SessionsKnown=false tells callers it wasn't judged.
                info.OpenNow = tradable;
                info.SessionOpen = true;
                return info;
            }

            List<HolidayRule> holidays = ReadHolidaysLocked();
            string path = sym.Path() ?? "";

            long dayIndex = serverTime / 86400;
            int minute = (int)((serverTime - dayIndex * 86400) / 60);
            int[] todayHoliday = HolidayWindowFor(holidays, dayIndex, name, path);
            info.Holiday = todayHoliday != null;

            // 从今天起最多向前看 8 天找下一段时段。1970-01-01 是周四,MT5 的星期 0 = 周日。
            // Scan up to 8 days ahead. 1970-01-01 was a Thursday; MT5 weekday 0 = Sunday.
            for (int d = 0; d <= 8; d++)
            {
                long day = dayIndex + d;
                int weekday = (int)((day + 4) % 7);
                int[] holiday = d == 0 ? todayHoliday : HolidayWindowFor(holidays, day, name, path);
                List<int[]> sessions = EffectiveSessions(info.Sessions[weekday], holiday);

                foreach (int[] s in sessions)
                {
                    if (d == 0 && minute >= s[1])
                        continue;

                    if (d == 0 && minute >= s[0])
                    {
                        info.SessionOpen = true;
                        info.OpenNow = tradable;
                        info.NextOpenUtc = 0;
                        return info;
                    }

                    info.OpenNow = false;
                    // 不能开仓的品种不报开盘时间 / no reopen time for a symbol that cannot be opened
                    if (tradable)
                        info.NextOpenUtc = day * 86400 + (long)s[0] * 60 - info.ServerUtcOffsetSec;
                    return info;
                }
            }

            info.OpenNow = false;
            info.NextOpenUtc = 0;
            return info;
        }
    }
}
