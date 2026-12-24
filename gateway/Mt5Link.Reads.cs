// Mt5Link 的读取部分：账户、持仓、挂单、成交，单个和批量 / reads: accounts, positions, orders, deals, single and batch
using System;
using System.Collections.Generic;
using System.Threading;
using MetaQuotes.MT5CommonAPI;
using MetaQuotes.MT5ManagerAPI;

namespace Prismx.Mt5Gateway
{
    internal sealed partial class Mt5Link
    {
        /// <summary>
        /// 查询通道维护线程:每秒看一眼,没连上的按各自的退避重连。与 watchdog 一样,
        /// 后台线程上漏出异常就是整个进程退出,所以每圈兜住。
        /// Query-channel keeper: once a second, reconnect channels that are down,
        /// each on its own back-off. Guarded like the watchdog — an exception escaping
        /// a background thread ends the process.
        /// </summary>
        private void ReadPoolLoop()
        {
            while (!_stopping)
            {
                try
                {
                    _reads.Maintain();
                }
                catch (Exception ex)
                {
                    try { Log.Error("查询通道维护异常:{0}", ex.Message); }
                    catch { }
                }

                Thread.Sleep(1000);
            }
        }

        /// <summary>查询通道:配置的条数与当前已连上的条数,供 /health 暴露。
        /// Configured and connected query channels, for /health.</summary>
        public int ReadChannelsConfigured
        {
            get { return _reads != null ? _reads.Count : 0; }
        }

        public int ReadChannelsConnected
        {
            get { return _reads != null ? _reads.ConnectedCount : 0; }
        }

        /// <summary>网络/连接/超时类错误:说明这条连接本身出了问题,而不是查询结果。
        /// Network/connection/timeout class: the link failed, not the query.</summary>
        private static bool IsLinkError(MTRetCode res)
        {
            string code = res.ToString();
            return code.Contains("NETWORK") || code.Contains("CONNECTION") || code.Contains("TIMEOUT");
        }

        /// <summary>读账号资料 + 资金。返回 null 表示读取失败。</summary>
        public AccountInfo GetAccount(ulong login, out MTRetCode res)
        {
            bool busy;
            return GetAccountCore(login, out res, out busy, true, false);
        }

        /// <summary>
        /// allowSpill=false:查询通道全忙(排满上限)时不溢到交易连接,readBusy=true、返回 null,
        /// 由 HTTP 层回 503 read_busy。allowSpill=true 与旧行为完全一致。
        /// allowSpill=false: when every query channel stays busy for the whole wait cap,
        /// do not spill onto the trading link; readBusy=true and null come back and the
        /// HTTP layer answers 503 read_busy. allowSpill=true is the old behaviour.
        /// </summary>
        public AccountInfo GetAccount(ulong login, out MTRetCode res, out bool readBusy, bool allowSpill)
        {
            return GetAccountCore(login, out res, out readBusy, allowSpill, true);
        }

        /// <summary>
        /// allowLocalStatic=true 只给每 15 秒一次的 /account 轮询:姓名/组/杠杆/改密时间优先取交易连接
        /// 本地 pump 的用户记录(内存读),只往服务器跑资金那一趟。/verify 与 selftest 传 false,
        /// 保持原来的两趟服务器请求。
        /// allowLocalStatic=true is for the 15s /account poll only: static fields come from the
        /// trading link local user pump (memory read) and only the funds request goes to the
        /// server. /verify and selftest pass false and keep the two-request path.
        /// </summary>
        private AccountInfo GetAccountCore(ulong login, out MTRetCode res, out bool readBusy,
            bool allowSpill, bool allowLocalStatic)
        {
            readBusy = false;
            bool saturated = false;
            ReadChannel rc = _reads != null ? _reads.Acquire(out saturated) : null;

            if (rc == null && saturated && !allowSpill)
            {
                readBusy = true;
                res = MTRetCode.MT_RET_ERR_NETWORK;
                return null;
            }

            if (rc != null)
            {
                try
                {
                    AccountInfo r = GetAccountOn(rc.Manager, rc.Gate, login, out res, allowLocalStatic);
                    if (!IsLinkError(res))
                        return r;
                    rc.MarkBroken(res);
                }
                catch (Exception ex)
                {
                    Log.Warn("查询通道执行 GetAccount 异常,改走交易连接:{0}", ex.Message);
                    rc.MarkBroken(MTRetCode.MT_RET_ERR_NETWORK);
                }
                finally
                {
                    _reads.Release(rc);
                }
            }

            if (!TradingLinkReadAllowed())
                return ReadUnavailable<AccountInfo>(out res, out readBusy);

            Interlocked.Increment(ref _tradingLinkReads);
            return GetAccountOn(_manager, _gate, login, out res, allowLocalStatic);
        }

        /// <summary>
        /// 查询通道都不可用、又不许改走交易连接时的统一结局:按"忙"回(HTTP 层回 503 read_busy,
        /// 后端保留上一次的数据、稍后重试)。
        /// The one outcome when no query channel is usable and the trading link is off
        /// limits: answer busy (503 read_busy; the backend keeps its last data and retries).
        /// </summary>
        private static T ReadUnavailable<T>(out MTRetCode res, out bool readBusy) where T : class
        {
            res = MTRetCode.MT_RET_ERR_NETWORK;
            readBusy = true;
            return null;
        }

        /// <summary>某账号最近一次"从服务器读到"的改密时间与时刻。/ Last server-read password-change time.</summary>
        private struct PassSeen
        {
            public long LastPassChange;
            public int AtTickCount;
        }

        private readonly object _passSeenLock = new object();
        private readonly System.Collections.Generic.Dictionary<ulong, PassSeen> _passSeen =
            new System.Collections.Generic.Dictionary<ulong, PassSeen>();

        /// <summary>
        /// 本地静态资料的信任期:超过它就必须再向服务器读一次(顺带刷新基线)。改密时间用来撤销
        /// 失效绑定,不能只信本地 pump——pump 靠服务器推送更新,滞后就等于晚发现或(绑定刚
        /// 建立时)误判。所以本地值只在"与上次服务器读到的值完全相同"时才采用,不同(真改了
        /// 密码,或 pump 落后)一律回服务器读;相同也最多信 10 分钟。
        /// How long local static fields are trusted before a server re-read. The password-
        /// change time revokes stale bindings and the pump is push-updated, so a lagging pump
        /// could mean a late detection or, right after a bind, a false one. The local value is
        /// used only when it equals the last server-read value; any difference goes back to the
        /// server, and even an equal one is trusted for 10 minutes at most.
        /// </summary>
        private const int PassSeenTtlMs = 10 * 60 * 1000;

        /// <summary>
        /// 试着只用交易连接的本地 pump 填账号静态资料。任何一步不成立(没有服务器基线、基线
        /// 过期、_gate 忙、本地没有该用户、改密时间与基线不同、组为空)都返回 false,
        /// 调用方走原来的 UserRequest。拿 _gate 只等 50ms:不为一次读内存去和下单排队。
        /// Fill static fields from the trading link local pump. Every failed precondition
        /// returns false and the caller does the original UserRequest. _gate is tried for
        /// 50ms only - a memory read must not queue behind orders.
        /// </summary>
        private bool TryLocalUserStatic(ulong login, AccountInfo info)
        {
            if (!IsConnected)
                return false;

            if (!Monitor.TryEnter(_gate, 50))
                return false;

            NoteGateAcquired();

            try
            {
                return FillStaticFromPumpLocked(login, info);
            }
            catch
            {
                return false;
            }
            finally
            {
                NoteGateReleasing();
                Monitor.Exit(_gate);
            }
        }

        /// <summary>调用方须持有 _gate。前置条件与 TryLocalUserStatic 相同。
        /// Caller holds _gate; same preconditions as TryLocalUserStatic.</summary>
        private bool FillStaticFromPumpLocked(ulong login, AccountInfo info)
        {
            PassSeen seen;
            lock (_passSeenLock)
            {
                if (!_passSeen.TryGetValue(login, out seen))
                    return false;
            }

            int age = unchecked(Environment.TickCount - seen.AtTickCount);
            if (age < 0 || age >= PassSeenTtlMs)
                return false;

            if (_manager == null)
                return false;

            using (CIMTUser user = _manager.UserCreate())
            {
                if (user == null)
                    return false;

                if (_manager.UserGet(login, user) != MTRetCode.MT_RET_OK)
                    return false;

                long lastPass = user.LastPassChange();
                string group = user.Group();

                if (lastPass != seen.LastPassChange || string.IsNullOrEmpty(group))
                    return false;

                info.Name = user.Name();
                info.Group = group;
                info.Leverage = user.Leverage();
                info.LastPassChange = lastPass;
                return true;
            }
        }

        /// <summary>批量版:一次拿 _gate(50ms),命中的填进 infos,没命中的进 needUsers。
        /// Batch form: one 50ms try on _gate; hits go to infos, misses to needUsers.</summary>
        private void TryLocalUserStaticBatch(ulong[] logins,
            System.Collections.Generic.Dictionary<ulong, AccountInfo> infos,
            System.Collections.Generic.List<ulong> needUsers)
        {
            bool gotGate = IsConnected && Monitor.TryEnter(_gate, 50);
            if (gotGate)
                NoteGateAcquired();

            try
            {
                foreach (ulong login in logins)
                {
                    AccountInfo info = new AccountInfo();
                    info.Login = login;
                    bool hit = false;

                    if (gotGate)
                    {
                        try { hit = FillStaticFromPumpLocked(login, info); }
                        catch { hit = false; }
                    }

                    if (hit)
                        infos[login] = info;
                    else
                        needUsers.Add(login);
                }
            }
            finally
            {
                if (gotGate)
                {
                    NoteGateReleasing();
                    Monitor.Exit(_gate);
                }
            }
        }

        private AccountInfo GetAccountOn(CIMTManagerAPI m, object gate, ulong login, out MTRetCode res,
            bool allowLocalStatic)
        {
            AccountInfo info = new AccountInfo();
            info.Login = login;

            // 本地静态资料在进这条连接的锁之前取:它自己只短暂碰 _gate。
            // Local static fields first, before this connection lock is taken.
            bool haveStatic = allowLocalStatic && TryLocalUserStatic(login, info);

            using (EnterGateOf(gate))
            {
                if (!haveStatic)
                {
                    using (CIMTUser user = m.UserCreate())
                    {
                        res = m.UserRequest(login, user);
                        if (res != MTRetCode.MT_RET_OK)
                            return null;

                        info.Name = user.Name();
                        info.Group = user.Group();
                        info.Leverage = user.Leverage();
                        info.LastPassChange = user.LastPassChange();
                    }

                    // 记下这次服务器读到的改密时间,作为之后本地 pump 值的比对基线。
                    // Record it as the baseline the local pump value is compared with.
                    PassSeen ps;
                    ps.LastPassChange = info.LastPassChange;
                    ps.AtTickCount = Environment.TickCount;
                    lock (_passSeenLock)
                        _passSeen[login] = ps;
                }

                using (CIMTAccount account = m.UserCreateAccount())
                {
                    res = m.UserAccountRequest(login, account);
                    if (res != MTRetCode.MT_RET_OK)
                        return null;

                    info.Balance = account.Balance();
                    info.Equity = account.Equity();
                    info.Margin = account.Margin();
                    info.MarginFree = account.MarginFree();
                }

                return info;
            }
        }

        /// <summary>
        /// 交易前的账号校验:账号是否存在 + 所在组。带 60 秒 TTL 缓存。
        ///
        /// 原本交易前调 GetAccount 做这件事,那会发**两次** MT5 请求
        /// (UserRequest + UserAccountRequest),而校验只用得到 group——
        /// 资金字段查了就丢。这里只发 UserRequest,并把结果缓存 60 秒。
        ///
        /// TTL 是刻意的:白名单是安全边界,不能像 _groupCache 那样永久缓存,
        /// 否则券商把账号移出允许组之后它还能继续下单。60 秒窗口是可接受的
        /// 有界损失。
        ///
        /// Pre-trade account check (existence + group), cached for 60s. The old
        /// path called GetAccount, which issues two MT5 requests where only the
        /// group is needed. The TTL is deliberate: the whitelist is a security
        /// boundary and must not be cached forever the way _groupCache is.
        /// </summary>
        /// <param name="group">账号所在组。账号不存在时为空字符串。</param>
        /// <returns>账号是否存在且可读。</returns>
        public bool CheckAccountGroup(ulong login, out string group, out MTRetCode res)
        {
            int now = Environment.TickCount;

            // 命中缓存不进 _gate。/ A cache hit skips _gate.
            TradableEntry fast;
            if (_tradableCache.TryGetValue(login, out fast))
            {
                int fastAge = unchecked(now - fast.AtTickCount);
                if (fastAge >= 0 && fastAge < TradableCacheTtlMs)
                {
                    group = fast.Group;
                    res = fast.Res;
                    return fast.Exists;
                }
            }

            // 不再整段攥着 _gate:本地 pump 只短暂进锁,本地没有才走辅助通道问服务器
            // (2026-11-11)。缓存是并发字典,不需要锁保护。
            // No longer held under _gate end to end: the local pump takes the lock briefly
            // and a miss asks the server on the helper channel (2026-11-11). The caches are
            // concurrent dictionaries and need no lock.
            res = ReadUserGroup(login, out group);
            bool exists = res == MTRetCode.MT_RET_OK;

            // 只缓存确定的结论:查到了、或服务器明确答复"没有/无权"。网络、超时这类
            // 临时错误不缓存——否则一次抖动会让这个账号整整 60 秒下不了单。
            // Cache only definitive answers (found, or an explicit not-found / no
            // rights). A transient network/timeout error must not lock the account
            // out of trading for the full 60s TTL.
            bool definitive = exists ||
                res == MTRetCode.MT_RET_ERR_NOTFOUND ||
                res == MTRetCode.MT_RET_ERR_PERMISSIONS;

            if (definitive)
            {
                TradableEntry entry;
                entry.Exists = exists;
                entry.Group = group;
                entry.Res = res;
                entry.AtTickCount = now;
                _tradableCache[login] = entry;
            }
            else
            {
                TradableEntry dropped;
                _tradableCache.TryRemove(login, out dropped);
            }

            // 顺手喂给 ResolveSymbol 的组缓存:同一笔开仓紧接着就要按组解析品种,
            // 没必要为同一个 login 再读一次。
            // Also feed ResolveSymbol's group cache: the same order resolves the
            // symbol by group right after this, no point reading the login twice.
            if (exists)
                _groupCache[login] = new TimedString { Value = group, AtTickCount = now };

            return exists;
        }

        //+------------------------------------------------------------------+
        //| 读接口的组白名单:/positions /orders /deals 及其批量版要先知道账号  |
        //| 在哪个组,才能按 allowed_groups 拒绝。                              |
        //|                                                                  |
        //| 顺序:本缓存(60 秒 TTL,与 _tradableCache 同理——白名单是安全边界, |
        //| 不能永久缓存)→ 交易连接本地 pump(内存读,_gate 只等 50ms,不和下单 |
        //| 排队)→ 都没有才向服务器 UserRequestByLogins 一次(整批一趟)。     |
        //| /account 与 /accounts-batch 读到的组经 RememberReadGroup 喂进来, |
        //| 所以 2 秒一轮的持仓批量几乎总是命中缓存,不增加往返。              |
        //| 服务器明确答复"没有"的 login 也缓存(Group=null),免得已删账号每轮  |
        //| 都触发一次往返。                                                   |
        //|                                                                  |
        //| Group lookup for the allowed_groups check on read endpoints. Cache |
        //| (60s TTL — a security boundary, same as _tradableCache) → local    |
        //| pump on the trading link (memory read, 50ms try on _gate) → one     |
        //| UserRequestByLogins for whatever is left. /account reads feed the  |
        //| cache, so the 2s positions poll practically never pays a round     |
        //| trip. Definitive not-found answers are cached too (Group=null).    |
        //+------------------------------------------------------------------+
        private struct ReadGroupEntry
        {
            public string Group;     // null = 服务器明确答复没有这个账号 / definitively not found
            public int AtTickCount;
        }

        private readonly object _readGroupLock = new object();
        private readonly Dictionary<ulong, ReadGroupEntry> _readGroupCache =
            new Dictionary<ulong, ReadGroupEntry>();

        private const int ReadGroupTtlMs = 60000;

        // 上限:批量接口每次最多 100 个 login,但调用方可以换着 login 打;只是缓存,满了就清。
        // Bounded: callers can cycle through logins; it is only a cache, so overflow clears it.
        private const int ReadGroupCacheMax = 100000;

        /// <summary>账号读接口拿到的组喂给读缓存。/ Feed a group seen by an account read.</summary>
        public void RememberReadGroup(ulong login, string group)
        {
            if (login != 0 && !string.IsNullOrEmpty(group))
                StoreReadGroup(login, group, Environment.TickCount);
        }

        private void StoreReadGroup(ulong login, string group, int now)
        {
            lock (_readGroupLock)
            {
                if (_readGroupCache.Count >= ReadGroupCacheMax && !_readGroupCache.ContainsKey(login))
                {
                    List<ulong> stale = new List<ulong>();
                    foreach (KeyValuePair<ulong, ReadGroupEntry> kv in _readGroupCache)
                    {
                        int age = unchecked(now - kv.Value.AtTickCount);
                        if (age < 0 || age >= ReadGroupTtlMs)
                            stale.Add(kv.Key);
                    }

                    foreach (ulong k in stale)
                        _readGroupCache.Remove(k);

                    if (_readGroupCache.Count >= ReadGroupCacheMax)
                        _readGroupCache.Clear();
                }

                ReadGroupEntry e;
                e.Group = group;
                e.AtTickCount = now;
                _readGroupCache[login] = e;
            }
        }

        /// <summary>重连时清空(断线期间券商可能换过组)。/ Cleared on reconnect.</summary>
        private void ClearReadGroups()
        {
            lock (_readGroupLock)
                _readGroupCache.Clear();
        }

        /// <summary>
        /// 解析一批 login 的组。返回 true 时 groups 里是存在的账号(login → 组),不在里面的
        /// 就是服务器明确答复没有;返回 false 表示有账号的组没能确定(通道忙 readBusy / 连接
        /// 错误 res),调用方须按读取失败处理——**不能**当成"没有"回空列表,否则后端会以为
        /// 持仓全平了。allowTradingLink=false(批量接口)时查询通道不可用就直接失败,不溢到 _gate。
        /// Resolves groups. true: groups holds every existing login; absent = definitively
        /// not found. false: some login could not be decided (busy / link error) — callers
        /// must treat it as a failed read, never as "no data". allowTradingLink=false (batch
        /// endpoints) fails instead of spilling onto the trading link.
        /// </summary>
        public bool ResolveReadGroups(ulong[] logins, bool allowTradingLink,
            out Dictionary<ulong, string> groups, out MTRetCode res, out bool readBusy)
        {
            groups = new Dictionary<ulong, string>();
            res = MTRetCode.MT_RET_OK;
            readBusy = false;

            int now = Environment.TickCount;
            List<ulong> miss = new List<ulong>();

            lock (_readGroupLock)
            {
                foreach (ulong login in logins)
                {
                    ReadGroupEntry e;
                    if (_readGroupCache.TryGetValue(login, out e))
                    {
                        int age = unchecked(now - e.AtTickCount);
                        if (age >= 0 && age < ReadGroupTtlMs)
                        {
                            if (e.Group != null)
                                groups[login] = e.Group;
                            continue;
                        }
                    }

                    miss.Add(login);
                }
            }

            if (miss.Count == 0)
                return true;

            // 本地 pump:内存读。_gate 只等 50ms,忙就跳过、走服务器。
            // Local pump: a memory read. Only a 50ms try on _gate; busy means go to the server.
            if (IsConnected && _manager != null && Monitor.TryEnter(_gate, 50))
            {
                NoteGateAcquired();

                try
                {
                    using (CIMTUser user = _manager.UserCreate())
                    {
                        if (user != null)
                        {
                            for (int i = miss.Count - 1; i >= 0; i--)
                            {
                                if (_manager.UserGet(miss[i], user) != MTRetCode.MT_RET_OK)
                                    continue;

                                string g = user.Group();
                                if (string.IsNullOrEmpty(g))
                                    continue;

                                groups[miss[i]] = g;
                                StoreReadGroup(miss[i], g, now);
                                miss.RemoveAt(i);
                            }
                        }
                    }
                }
                catch (Exception ex)
                {
                    Log.Warn("本地 pump 读账号组异常,改问服务器:{0}", ex.Message);
                }
                finally
                {
                    NoteGateReleasing();
                    Monitor.Exit(_gate);
                }
            }

            if (miss.Count == 0)
                return true;

            bool saturated = false;
            ReadChannel rc = _reads != null ? _reads.Acquire(out saturated) : null;

            if (rc == null && (saturated || !allowTradingLink))
            {
                readBusy = saturated;
                res = MTRetCode.MT_RET_ERR_NETWORK;
                return false;
            }

            if (rc != null)
            {
                try
                {
                    if (RequestGroupsOn(rc.Manager, rc.Gate, miss, groups, now, out res))
                        return true;
                    if (!IsLinkError(res))
                        return false;
                    rc.MarkBroken(res);
                }
                catch (Exception ex)
                {
                    Log.Warn("查询通道读账号组异常:{0}", ex.Message);
                    rc.MarkBroken(MTRetCode.MT_RET_ERR_NETWORK);
                    res = MTRetCode.MT_RET_ERR_NETWORK;
                }
                finally
                {
                    _reads.Release(rc);
                }

                if (!allowTradingLink)
                    return false;
            }

            if (!TradingLinkReadAllowed())
            {
                readBusy = true;
                res = MTRetCode.MT_RET_ERR_NETWORK;
                return false;
            }

            Interlocked.Increment(ref _tradingLinkReads);
            return RequestGroupsOn(_manager, _gate, miss, groups, now, out res);
        }

        private bool RequestGroupsOn(CIMTManagerAPI m, object gate, List<ulong> miss,
            Dictionary<ulong, string> groups, int now, out MTRetCode res)
        {
            using (EnterGateOf(gate))
            {
                using (CIMTUserArray ua = m.UserCreateArray())
                {
                    res = m.UserRequestByLogins(miss.ToArray(), ua);

                    // NOTFOUND = 一个都没有;单个 login 时 PERMISSIONS 也是确定的"看不见"
                    // (与 CheckAccountGroup 的口径一致)。
                    // NOTFOUND = none exist; for a single login PERMISSIONS is equally
                    // definitive (same rule as CheckAccountGroup).
                    bool none = res == MTRetCode.MT_RET_ERR_NOTFOUND ||
                        (res == MTRetCode.MT_RET_ERR_PERMISSIONS && miss.Count == 1);

                    if (!none && res != MTRetCode.MT_RET_OK)
                        return false;

                    HashSet<ulong> want = new HashSet<ulong>(miss);
                    uint total = none ? 0 : ua.Total();

                    for (uint i = 0; i < total; i++)
                    {
                        CIMTUser u = ua.Next(i);
                        if (u == null)
                            continue;

                        ulong l = u.Login();
                        if (!want.Remove(l))
                            continue;

                        string g = u.Group() ?? "";
                        groups[l] = g;
                        StoreReadGroup(l, g, now);
                    }

                    // 服务器没给的:不存在或本 manager 看不见——确定的"没有"。
                    // Not returned: missing or invisible to this manager — definitive.
                    foreach (ulong l in want)
                        StoreReadGroup(l, null, now);

                    res = MTRetCode.MT_RET_OK;
                    return true;
                }
            }
        }

        /// <summary>
        /// 读账号所在组。调用方**不**持有 _gate(2026-11-11 起本地读只短暂进锁,服务器读走辅助通道)。
        ///
        /// 先查本地 pump 库:连接时开了 PUMP_MODE_USERS,账号资料的改动(含换组)由
        /// 服务器主动推过来,所以 UserGet 是内存读,不发网络请求。本地没有(pump 还没
        /// 同步到、或 manager 无权看见这个账号)才退回 UserRequest 向服务器要一次——
        /// 无权看见的账号两边都是 NOTFOUND,行为与只走 UserRequest 时一致。
        ///
        /// Reads the account's group; caller does NOT hold _gate. Local pump database first:
        /// PUMP_MODE_USERS is on and user changes (group moves included) are pushed,
        /// so UserGet is an in-memory read. Falls back to a UserRequest round trip
        /// only when the pump lacks the login (not yet synced, or not visible to this
        /// manager — NOTFOUND either way, same as the old UserRequest-only path).
        /// </summary>
        private MTRetCode ReadUserGroup(ulong login, out string group)
        {
            // 本地 pump:内存读,只短暂进锁。/ Local pump: a memory read, brief lock.
            using (EnterGate())
            {
                using (CIMTUser user = _manager.UserCreate())
                {
                    MTRetCode r = _manager.UserGet(login, user);
                    if (r == MTRetCode.MT_RET_OK)
                    {
                        group = user.Group() ?? "";
                        return r;
                    }
                }
            }

            // 本地没有:服务器往返,走辅助通道,不占下单专线(2026-11-11)。
            // Not in the pump: a server round trip on the helper channel (2026-11-11).
            string g = "";
            MTRetCode rr = OnHelper("读账号组", m =>
            {
                using (CIMTUser u = m.UserCreate())
                {
                    MTRetCode x = m.UserRequest(login, u);
                    if (x == MTRetCode.MT_RET_OK)
                        g = u.Group() ?? "";
                    return x;
                }
            });

            group = rr == MTRetCode.MT_RET_OK ? g : "";
            return rr;
        }

        /// <summary>
        /// 读仓位的静态字段(账号、品种、方向、手数)。调用方**不**持锁。
        ///
        /// 先查本地 pump 库(PUMP_MODE_POSITIONS,开/平仓由服务器推过来),命中就是
        /// 内存读;本地没有才向服务器 PositionRequestByTickets 要一次。forceServer 跳过
        /// 本地直接问服务器,给"本地快照可能过期"的兜底路径用。
        ///
        /// fromPump 告诉调用方这份快照来自本地:手数可能落后于服务器(部分平仓之后
        /// 服务器若不推 UPDATE,本地还是旧手数),平仓拿到手数类拒绝时要据此决定要不要
        /// 按服务器数据重发。
        ///
        /// Reads a position's static fields; caller does not hold the lock. Local pump
        /// snapshot first (PUMP_MODE_POSITIONS is on), server request only when the
        /// pump lacks the ticket. forceServer skips the pump for the "snapshot may be
        /// stale" fallback. fromPump lets ClosePosition know the volume may lag the
        /// server and decide whether to re-send on a volume rejection.
        /// </summary>
        private bool ReadPosition(ulong ticket, bool forceServer,
            out PositionSnapshot snap, out bool fromPump, out MTRetCode res)
        {
            bool gateBusy;
            return ReadPosition(ticket, forceServer, out snap, out fromPump, out res, out gateBusy);
        }

        /// <summary>gateBusy=true:本地读等锁超过 fail-fast,什么都没发出,调用方回 GateBusyResult。
        /// gateBusy: the local read timed out on the lock; nothing was sent, answer GateBusyResult.</summary>
        private bool ReadPosition(ulong ticket, bool forceServer,
            out PositionSnapshot snap, out bool fromPump, out MTRetCode res, out bool gateBusy)
        {
            snap = new PositionSnapshot();
            fromPump = false;
            gateBusy = false;
            res = MTRetCode.MT_RET_ERR_NOTFOUND;

            if (!forceServer)
            {
                GateScope g;
                if (!TryEnterGateFast(out g))
                {
                    gateBusy = true;
                    return false;
                }

                using (g)
                {
                    using (CIMTPosition p = _manager.PositionCreate())
                    {
                        if (p != null)
                        {
                            res = _manager.PositionGetByTicket(ticket, p);
                            if (res == MTRetCode.MT_RET_OK)
                            {
                                FillSnapshot(ref snap, p);
                                fromPump = true;
                                return true;
                            }
                        }
                    }
                }
            }

            // 服务器往返:走辅助通道,不在下单专线上等(2026-11-11)。确认成交那两次重读、
            // 手数过期后的重读都走这里——以前它们在 _gate 里各要一趟服务器往返。
            // Server round trip on the helper channel, off the trading link (2026-11-11).
            // The confirmation re-reads and the stale-volume re-read all land here; each
            // used to cost a round trip under _gate.
            PositionSnapshot found = new PositionSnapshot();
            bool have = false;

            res = OnHelper("重读仓位", m =>
            {
                using (CIMTPositionArray arr = m.PositionCreateArray())
                {
                    MTRetCode r = m.PositionRequestByTickets(new ulong[] { ticket }, arr);
                    if (r != MTRetCode.MT_RET_OK)
                        return r;

                    CIMTPosition p = arr.Total() > 0 ? arr.Next(0) : null;
                    if (p == null)
                        return MTRetCode.MT_RET_ERR_NOTFOUND;

                    FillSnapshot(ref found, p);
                    have = true;
                    return MTRetCode.MT_RET_OK;
                }
            });

            if (res != MTRetCode.MT_RET_OK || !have)
                return false;

            snap = found;
            return true;
        }

        private static void FillSnapshot(ref PositionSnapshot snap, CIMTPosition p)
        {
            snap.Login = p.Login();
            snap.Symbol = p.Symbol();
            snap.IsBuy = p.Action() == (uint)CIMTPosition.EnPositionAction.POSITION_BUY;
            snap.Volume = SMTMath.VolumeToDouble(p.Volume());
        }

        /// <summary>读持仓。</summary>
        public PositionInfo[] GetPositions(ulong login, out MTRetCode res)
        {
            bool busy;
            return GetPositions(login, out res, out busy, true);
        }

        /// <summary>
        /// allowSpill=false:查询通道全忙(排满上限)时不溢到交易连接,readBusy=true、返回 null,
        /// 由 HTTP 层回 503 read_busy。allowSpill=true 与旧行为完全一致。
        /// allowSpill=false: when every query channel stays busy for the whole wait cap,
        /// do not spill onto the trading link; readBusy=true and null come back and the
        /// HTTP layer answers 503 read_busy. allowSpill=true is the old behaviour.
        /// </summary>
        public PositionInfo[] GetPositions(ulong login, out MTRetCode res, out bool readBusy, bool allowSpill)
        {
            return GetPositions(login, out res, out readBusy, allowSpill, false);
        }

        /// <summary>
        /// 优先读的排队上限(毫秒)。优先读(成交后马上推给用户的那一次)不溢到交易连接——
        /// 2026-11-11 实测,查询一挤上交易连接,同时段的下单就从 0.3 秒变成 5 秒;它改为在查询
        /// 通道上多排一会儿,仍排不上就回 read_busy,后端短暂重试。
        /// Queueing cap for priority reads. They no longer spill onto the trading link
        /// (a read there pushed a concurrent order from 0.3 s to 5 s on 2026-11-11); they
        /// queue longer on the query channels and answer read_busy if still none is free.
        /// </summary>
        private const int PriorityReadWaitMs = 3000;

        public PositionInfo[] GetPositions(ulong login, out MTRetCode res, out bool readBusy, bool allowSpill,
            bool priority)
        {
            readBusy = false;
            _lastPositionsFromPump = false;

            // 本地镜像(local_positions=true 时)。/ Local mirror when local_positions=true.
            PositionInfo[] local;
            if (TryLocalPositions(login, out local))
            {
                res = MTRetCode.MT_RET_OK;
                return local;
            }

            bool saturated = false;
            ReadChannel rc = _reads == null ? null
                : priority ? _reads.Acquire(out saturated, PriorityReadWaitMs)
                : _reads.Acquire(out saturated);

            if (rc == null && saturated && !allowSpill)
            {
                readBusy = true;
                res = MTRetCode.MT_RET_ERR_NETWORK;
                return null;
            }

            if (rc != null)
            {
                try
                {
                    PositionInfo[] r = GetPositionsOn(rc.Manager, rc.Gate, login, out res);
                    if (!IsLinkError(res))
                    {
                        if (res == MTRetCode.MT_RET_OK)
                            ShadowComparePositions(login, r);
                        return r;
                    }
                    rc.MarkBroken(res);
                }
                catch (Exception ex)
                {
                    Log.Warn("查询通道执行 GetPositions 异常,改走交易连接:{0}", ex.Message);
                    rc.MarkBroken(MTRetCode.MT_RET_ERR_NETWORK);
                }
                finally
                {
                    _reads.Release(rc);
                }
            }

            if (!TradingLinkReadAllowed())
            {
                // 查询通道一条都用不了:先试交易连接的本地副本(见 TryOutageLocalPositions)。
                // No usable query channel: try the trading link's local pump first.
                PositionInfo[] fallback;
                if (TryOutageLocalPositions(login, out fallback))
                {
                    _lastPositionsFromPump = true;
                    res = MTRetCode.MT_RET_OK;
                    return fallback;
                }

                return ReadUnavailable<PositionInfo[]>(out res, out readBusy);
            }

            Interlocked.Increment(ref _tradingLinkReads);
            return GetPositionsOn(_manager, _gate, login, out res);
        }

        private PositionInfo[] GetPositionsOn(CIMTManagerAPI m, object gate, ulong login, out MTRetCode res)
        {
            using (EnterGateOf(gate))
            {
                using (CIMTPositionArray arr = m.PositionCreateArray())
                {
                    res = m.PositionRequest(login, arr);

                    // 账号一笔持仓都没有时,服务器返回 NOTFOUND。
                    // 这是正常状态而非错误,要返回空列表,不能当失败。
                    if (res == MTRetCode.MT_RET_ERR_NOTFOUND)
                    {
                        res = MTRetCode.MT_RET_OK;
                        return new PositionInfo[0];
                    }

                    if (res != MTRetCode.MT_RET_OK)
                        return null;

                    uint total = arr.Total();
                    PositionInfo[] list = new PositionInfo[total];
                    int n = 0;

                    for (uint i = 0; i < total; i++)
                    {
                        CIMTPosition p = arr.Next(i);
                        if (p == null)
                            continue;

                        list[n++] = new PositionInfo
                        {
                            Ticket = p.Position(),
                            Symbol = p.Symbol(),
                            Side = p.Action() == (uint)CIMTPosition.EnPositionAction.POSITION_BUY
                                ? "BUY" : "SELL",
                            Volume = SMTMath.VolumeToDouble(p.Volume()),
                            PriceOpen = p.PriceOpen(),
                            PriceCurrent = p.PriceCurrent(),
                            StopLoss = p.PriceSL(),
                            TakeProfit = p.PriceTP(),
                            Profit = p.Profit(),
                            Storage = p.Storage(),
                            Comment = p.Comment()
                        };
                    }

                    if (n != total)
                        Array.Resize(ref list, n);

                    return list;
                }
            }
        }

        /// <summary>读挂单。</summary>
        public OrderInfo[] GetOrders(ulong login, out MTRetCode res)
        {
            bool busy;
            return GetOrders(login, out res, out busy, true);
        }

        /// <summary>
        /// allowSpill=false:查询通道全忙(排满上限)时不溢到交易连接,readBusy=true、返回 null,
        /// 由 HTTP 层回 503 read_busy。allowSpill=true 与旧行为完全一致。
        /// allowSpill=false: when every query channel stays busy for the whole wait cap,
        /// do not spill onto the trading link; readBusy=true and null come back and the
        /// HTTP layer answers 503 read_busy. allowSpill=true is the old behaviour.
        /// </summary>
        public OrderInfo[] GetOrders(ulong login, out MTRetCode res, out bool readBusy, bool allowSpill)
        {
            readBusy = false;

            // 本地镜像验证过就直接读内存(见 Mt5Link.Mirror.cs)。/ Local mirror when trusted.
            OrderInfo[] local;
            if (TryLocalOrders(login, out local))
            {
                res = MTRetCode.MT_RET_OK;
                return local;
            }

            bool saturated = false;
            ReadChannel rc = _reads != null ? _reads.Acquire(out saturated) : null;

            if (rc == null && saturated && !allowSpill)
            {
                readBusy = true;
                res = MTRetCode.MT_RET_ERR_NETWORK;
                return null;
            }

            if (rc != null)
            {
                try
                {
                    OrderInfo[] r = GetOrdersOn(rc.Manager, rc.Gate, login, out res);
                    if (!IsLinkError(res))
                        return r;
                    rc.MarkBroken(res);
                }
                catch (Exception ex)
                {
                    Log.Warn("查询通道执行 GetOrders 异常,改走交易连接:{0}", ex.Message);
                    rc.MarkBroken(MTRetCode.MT_RET_ERR_NETWORK);
                }
                finally
                {
                    _reads.Release(rc);
                }
            }

            if (!TradingLinkReadAllowed())
                return ReadUnavailable<OrderInfo[]>(out res, out readBusy);

            Interlocked.Increment(ref _tradingLinkReads);
            return GetOrdersOn(_manager, _gate, login, out res);
        }

        private OrderInfo[] GetOrdersOn(CIMTManagerAPI m, object gate, ulong login, out MTRetCode res)
        {
            using (EnterGateOf(gate))
            {
                using (CIMTOrderArray arr = m.OrderCreateArray())
                {
                    res = m.OrderRequestOpen(login, arr);

                    // 同上:没有挂单时返回 NOTFOUND,属正常状态
                    if (res == MTRetCode.MT_RET_ERR_NOTFOUND)
                    {
                        res = MTRetCode.MT_RET_OK;
                        return new OrderInfo[0];
                    }

                    if (res != MTRetCode.MT_RET_OK)
                        return null;

                    uint total = arr.Total();
                    OrderInfo[] list = new OrderInfo[total];
                    int n = 0;

                    for (uint i = 0; i < total; i++)
                    {
                        CIMTOrder o = arr.Next(i);
                        if (o == null)
                            continue;

                        list[n++] = new OrderInfo
                        {
                            Ticket = o.Order(),
                            Symbol = o.Symbol(),
                            Type = o.Type(),
                            Volume = SMTMath.VolumeToDouble(o.VolumeCurrent()),
                            PriceOrder = o.PriceOrder(),
                            StopLoss = o.PriceSL(),
                            TakeProfit = o.PriceTP(),
                            Comment = o.Comment()
                        };
                    }

                    if (n != total)
                        Array.Resize(ref list, n);

                    return list;
                }
            }
        }

        /// <summary>
        /// 读一段时间内的成交历史(Unix 秒,闭区间)。
        ///
        /// 时间参数与返回的 deal.time 都在**服务器墙钟**参照系里(本券商 UTC+3),
        /// 与 Bridge 那边 MetaTrader5 Python 包的陷阱是同一个。网关不换算:后端按
        /// "本平台开仓腿的服务器时间 − orders.created_at"观测偏移并在落库前减掉
        /// (routers/gateway.observe_server_offset),查询窗口的 from 也按偏移前移。
        /// 此处原先写着"Manager API 走 int64 秒,不存在那个参照系陷阱"——错的,
        /// 2026-09-05 已被一笔漂进别场比赛的平仓证伪。
        /// Both the arguments and the returned deal.time live in the **server wall
        /// clock** frame (UTC+3 for this broker) — the same trap as the bridge's
        /// MetaTrader5 package. The gateway does not convert; the backend observes
        /// the offset and subtracts it before persisting. The earlier note claiming
        /// the Manager API was immune was wrong (disproved 2026-09-05).
        /// </summary>
        public DealInfo[] GetDeals(ulong login, long fromUnix, long toUnix, out MTRetCode res)
        {
            bool busy;
            return GetDeals(login, fromUnix, toUnix, out res, out busy, true);
        }

        /// <summary>
        /// allowSpill=false:查询通道全忙(排满上限)时不溢到交易连接,readBusy=true、返回 null,
        /// 由 HTTP 层回 503 read_busy。allowSpill=true 与旧行为完全一致。
        /// allowSpill=false: when every query channel stays busy for the whole wait cap,
        /// do not spill onto the trading link; readBusy=true and null come back and the
        /// HTTP layer answers 503 read_busy. allowSpill=true is the old behaviour.
        /// </summary>
        public DealInfo[] GetDeals(ulong login, long fromUnix, long toUnix, out MTRetCode res, out bool readBusy, bool allowSpill)
        {
            readBusy = false;
            bool saturated = false;
            ReadChannel rc = _reads != null ? _reads.Acquire(out saturated) : null;

            if (rc == null && saturated && !allowSpill)
            {
                readBusy = true;
                res = MTRetCode.MT_RET_ERR_NETWORK;
                return null;
            }

            if (rc != null)
            {
                try
                {
                    DealInfo[] r = GetDealsOn(rc.Manager, rc.Gate, login, fromUnix, toUnix, out res);
                    if (!IsLinkError(res))
                        return r;
                    rc.MarkBroken(res);
                }
                catch (Exception ex)
                {
                    Log.Warn("查询通道执行 GetDeals 异常,改走交易连接:{0}", ex.Message);
                    rc.MarkBroken(MTRetCode.MT_RET_ERR_NETWORK);
                }
                finally
                {
                    _reads.Release(rc);
                }
            }

            if (!TradingLinkReadAllowed())
                return ReadUnavailable<DealInfo[]>(out res, out readBusy);

            Interlocked.Increment(ref _tradingLinkReads);
            return GetDealsOn(_manager, _gate, login, fromUnix, toUnix, out res);
        }

        private DealInfo[] GetDealsOn(CIMTManagerAPI m, object gate, ulong login, long fromUnix, long toUnix, out MTRetCode res)
        {
            using (EnterGateOf(gate))
            {
                using (CIMTDealArray arr = m.DealCreateArray())
                {
                    res = m.DealRequest(login, fromUnix, toUnix, arr);

                    // 区间内没有任何成交时返回 NOTFOUND,属正常状态
                    if (res == MTRetCode.MT_RET_ERR_NOTFOUND)
                    {
                        res = MTRetCode.MT_RET_OK;
                        return new DealInfo[0];
                    }

                    if (res != MTRetCode.MT_RET_OK)
                        return null;

                    uint total = arr.Total();
                    DealInfo[] list = new DealInfo[total];
                    int n = 0;

                    for (uint i = 0; i < total; i++)
                    {
                        CIMTDeal d = arr.Next(i);
                        if (d == null)
                            continue;

                        list[n++] = new DealInfo
                        {
                            Ticket = d.Deal(),
                            PositionId = d.PositionID(),
                            Symbol = d.Symbol(),
                            Action = d.Action(),
                            Entry = d.Entry(),
                            Volume = SMTMath.VolumeToDouble(d.Volume()),
                            Price = d.Price(),
                            Profit = d.Profit(),
                            Commission = d.Commission(),
                            Storage = d.Storage(),
                            Time = d.Time(),
                            Comment = d.Comment(),
                            Reason = (uint)d.Reason(),
                            PriceSL = d.PriceSL(),
                            PriceTP = d.PriceTP()
                        };
                    }

                    if (n != total)
                        Array.Resize(ref list, n);

                    return list;
                }
            }
        }

        //+------------------------------------------------------------------+
        //| 批量查询:一次服务器往返读一批账号(*RequestByLogins)。             |
        //|                                                                  |
        //| 只走查询通道:通道全忙 → readBusy;没配/没连上/都被卡住 → 直接失败,|
        //| 由后端退回逐人接口(逐人接口自己会退回交易连接)。**不**溢到交易    |
        //| 连接的 _gate:一次批量往返比单人的更长,不能去和下单抢锁。          |
        //| 每个 login 都在结果里占一个位置(没数据 = 空列表,与单人接口的     |
        //| NOTFOUND→空列表一致);账号不存在的不出现在 by 里。                 |
        //| 出错整体返回 false,不返回残缺结果。                               |
        //+------------------------------------------------------------------+
        private ReadChannel AcquireForBatch(out bool readBusy)
        {
            readBusy = false;

            if (_reads == null)
                return null;

            bool saturated;
            ReadChannel rc = _reads.Acquire(out saturated);
            readBusy = rc == null && saturated;
            return rc;
        }

        public bool GetPositionsBatch(ulong[] logins,
            out System.Collections.Generic.Dictionary<ulong, PositionInfo[]> by,
            out MTRetCode res, out bool readBusy)
        {
            by = null;
            res = MTRetCode.MT_RET_ERR_NETWORK;

            ReadChannel rc = AcquireForBatch(out readBusy);
            if (rc == null)
                return false;

            try
            {
                lock (rc.Gate)
                {
                    using (CIMTPositionArray arr = rc.Manager.PositionCreateArray())
                    {
                        res = rc.Manager.PositionRequestByLogins(logins, arr);

                        if (res == MTRetCode.MT_RET_ERR_NOTFOUND)
                            res = MTRetCode.MT_RET_OK;
                        else if (res != MTRetCode.MT_RET_OK)
                        {
                            if (IsLinkError(res))
                                rc.MarkBroken(res);
                            return false;
                        }

                        System.Collections.Generic.Dictionary<ulong, System.Collections.Generic.List<PositionInfo>> tmp =
                            new System.Collections.Generic.Dictionary<ulong, System.Collections.Generic.List<PositionInfo>>();
                        foreach (ulong l in logins)
                            tmp[l] = new System.Collections.Generic.List<PositionInfo>();

                        uint total = res == MTRetCode.MT_RET_OK ? arr.Total() : 0;

                        for (uint i = 0; i < total; i++)
                        {
                            CIMTPosition p = arr.Next(i);
                            if (p == null)
                                continue;

                            System.Collections.Generic.List<PositionInfo> bucket;
                            if (!tmp.TryGetValue(p.Login(), out bucket))
                                continue;

                            bucket.Add(new PositionInfo
                            {
                                Ticket = p.Position(),
                                Symbol = p.Symbol(),
                                Side = p.Action() == (uint)CIMTPosition.EnPositionAction.POSITION_BUY
                                    ? "BUY" : "SELL",
                                Volume = SMTMath.VolumeToDouble(p.Volume()),
                                PriceOpen = p.PriceOpen(),
                                PriceCurrent = p.PriceCurrent(),
                                StopLoss = p.PriceSL(),
                                TakeProfit = p.PriceTP(),
                                Profit = p.Profit(),
                                Storage = p.Storage(),
                                Comment = p.Comment()
                            });
                        }

                        by = new System.Collections.Generic.Dictionary<ulong, PositionInfo[]>();
                        foreach (System.Collections.Generic.KeyValuePair<ulong, System.Collections.Generic.List<PositionInfo>> kv in tmp)
                            by[kv.Key] = kv.Value.ToArray();

                        res = MTRetCode.MT_RET_OK;
                        return true;
                    }
                }
            }
            catch (Exception ex)
            {
                Log.Warn("查询通道执行 GetPositionsBatch 异常:{0}", ex.Message);
                rc.MarkBroken(MTRetCode.MT_RET_ERR_NETWORK);
                by = null;
                res = MTRetCode.MT_RET_ERR_NETWORK;
                return false;
            }
            finally
            {
                _reads.Release(rc);
            }
        }

        public bool GetDealsBatch(ulong[] logins, long fromUnix, long toUnix,
            out System.Collections.Generic.Dictionary<ulong, DealInfo[]> by,
            out MTRetCode res, out bool readBusy)
        {
            by = null;
            res = MTRetCode.MT_RET_ERR_NETWORK;

            ReadChannel rc = AcquireForBatch(out readBusy);
            if (rc == null)
                return false;

            try
            {
                lock (rc.Gate)
                {
                    using (CIMTDealArray arr = rc.Manager.DealCreateArray())
                    {
                        res = rc.Manager.DealRequestByLogins(logins, fromUnix, toUnix, arr);

                        if (res == MTRetCode.MT_RET_ERR_NOTFOUND)
                            res = MTRetCode.MT_RET_OK;
                        else if (res != MTRetCode.MT_RET_OK)
                        {
                            if (IsLinkError(res))
                                rc.MarkBroken(res);
                            return false;
                        }

                        System.Collections.Generic.Dictionary<ulong, System.Collections.Generic.List<DealInfo>> tmp =
                            new System.Collections.Generic.Dictionary<ulong, System.Collections.Generic.List<DealInfo>>();
                        foreach (ulong l in logins)
                            tmp[l] = new System.Collections.Generic.List<DealInfo>();

                        uint total = res == MTRetCode.MT_RET_OK ? arr.Total() : 0;

                        for (uint i = 0; i < total; i++)
                        {
                            CIMTDeal d = arr.Next(i);
                            if (d == null)
                                continue;

                            System.Collections.Generic.List<DealInfo> bucket;
                            if (!tmp.TryGetValue(d.Login(), out bucket))
                                continue;

                            bucket.Add(new DealInfo
                            {
                                Ticket = d.Deal(),
                                PositionId = d.PositionID(),
                                Symbol = d.Symbol(),
                                Action = d.Action(),
                                Entry = d.Entry(),
                                Volume = SMTMath.VolumeToDouble(d.Volume()),
                                Price = d.Price(),
                                Profit = d.Profit(),
                                Commission = d.Commission(),
                                Storage = d.Storage(),
                                Time = d.Time(),
                                Comment = d.Comment(),
                                Reason = (uint)d.Reason(),
                                PriceSL = d.PriceSL(),
                                PriceTP = d.PriceTP()
                            });
                        }

                        by = new System.Collections.Generic.Dictionary<ulong, DealInfo[]>();
                        foreach (System.Collections.Generic.KeyValuePair<ulong, System.Collections.Generic.List<DealInfo>> kv in tmp)
                            by[kv.Key] = kv.Value.ToArray();

                        res = MTRetCode.MT_RET_OK;
                        return true;
                    }
                }
            }
            catch (Exception ex)
            {
                Log.Warn("查询通道执行 GetDealsBatch 异常:{0}", ex.Message);
                rc.MarkBroken(MTRetCode.MT_RET_ERR_NETWORK);
                by = null;
                res = MTRetCode.MT_RET_ERR_NETWORK;
                return false;
            }
            finally
            {
                _reads.Release(rc);
            }
        }

        /// <summary>
        /// 批量读账号资料 + 资金,语义同单人 /account(allowLocalStatic 那一路):静态资料优先取
        /// 本地 pump(须与上次服务器读到的改密时间一致,见 TryLocalUserStatic),其余一次
        /// UserRequestByLogins;资金一次 UserAccountRequestByLogins。两部分都拿到的 login 才进 by。
        /// Batch account read, same semantics as the polling /account: static fields from the
        /// local pump when trustworthy, the rest via one UserRequestByLogins; funds via one
        /// UserAccountRequestByLogins. Only logins with both parts land in by.
        /// </summary>
        public bool GetAccountsBatch(ulong[] logins,
            out System.Collections.Generic.Dictionary<ulong, AccountInfo> by,
            out MTRetCode res, out bool readBusy)
        {
            by = null;
            res = MTRetCode.MT_RET_ERR_NETWORK;

            ReadChannel rc = AcquireForBatch(out readBusy);
            if (rc == null)
                return false;

            try
            {
                System.Collections.Generic.Dictionary<ulong, AccountInfo> infos =
                    new System.Collections.Generic.Dictionary<ulong, AccountInfo>();
                System.Collections.Generic.List<ulong> needUsers = new System.Collections.Generic.List<ulong>();

                // 先取本地静态资料(只短暂碰 _gate),再进查询通道自己的锁。
                // Local static fields first (a brief touch of _gate), then this channel's lock.
                TryLocalUserStaticBatch(logins, infos, needUsers);

                lock (rc.Gate)
                {
                    CIMTManagerAPI m = rc.Manager;

                    if (needUsers.Count > 0)
                    {
                        using (CIMTUserArray ua = m.UserCreateArray())
                        {
                            res = m.UserRequestByLogins(needUsers.ToArray(), ua);

                            if (res == MTRetCode.MT_RET_ERR_NOTFOUND)
                                res = MTRetCode.MT_RET_OK;
                            else if (res != MTRetCode.MT_RET_OK)
                            {
                                if (IsLinkError(res))
                                    rc.MarkBroken(res);
                                return false;
                            }

                            uint ut = ua.Total();

                            for (uint i = 0; i < ut; i++)
                            {
                                CIMTUser u = ua.Next(i);
                                if (u == null)
                                    continue;

                                ulong ul = u.Login();
                                if (!needUsers.Contains(ul))
                                    continue;

                                AccountInfo info = new AccountInfo();
                                info.Login = ul;
                                info.Name = u.Name();
                                info.Group = u.Group();
                                info.Leverage = u.Leverage();
                                info.LastPassChange = u.LastPassChange();
                                infos[ul] = info;

                                PassSeen ps;
                                ps.LastPassChange = info.LastPassChange;
                                ps.AtTickCount = Environment.TickCount;
                                lock (_passSeenLock)
                                    _passSeen[ul] = ps;
                            }
                        }
                    }

                    System.Collections.Generic.Dictionary<ulong, AccountInfo> outMap =
                        new System.Collections.Generic.Dictionary<ulong, AccountInfo>();

                    using (CIMTAccountArray aa = m.UserCreateAccountArray())
                    {
                        res = m.UserAccountRequestByLogins(logins, aa);

                        if (res == MTRetCode.MT_RET_ERR_NOTFOUND)
                            res = MTRetCode.MT_RET_OK;
                        else if (res != MTRetCode.MT_RET_OK)
                        {
                            if (IsLinkError(res))
                                rc.MarkBroken(res);
                            return false;
                        }

                        uint at = aa.Total();

                        for (uint i = 0; i < at; i++)
                        {
                            CIMTAccount a = aa.Next(i);
                            if (a == null)
                                continue;

                            AccountInfo info;
                            if (!infos.TryGetValue(a.Login(), out info))
                                continue;

                            info.Balance = a.Balance();
                            info.Equity = a.Equity();
                            info.Margin = a.Margin();
                            info.MarginFree = a.MarginFree();
                            outMap[info.Login] = info;
                        }
                    }

                    by = outMap;
                    res = MTRetCode.MT_RET_OK;
                    return true;
                }
            }
            catch (Exception ex)
            {
                Log.Warn("查询通道执行 GetAccountsBatch 异常:{0}", ex.Message);
                rc.MarkBroken(MTRetCode.MT_RET_ERR_NETWORK);
                by = null;
                res = MTRetCode.MT_RET_ERR_NETWORK;
                return false;
            }
            finally
            {
                _reads.Release(rc);
            }
        }

        /// <summary>
        /// 按成交号反查其所属仓位号,取不到返回 0。
        ///
        /// dealer 回执(CIMTRequest)只有 ResultDeal/ResultOrder,没有仓位号,而
        /// 后端判断归属只能靠仓位号:开仓腿的 comment 虽然带前缀,但平仓腿的
        /// comment 由服务器写(TP/SL 触发时会变成 "[tp 4177.62]" 之类),指望它
        /// 带前缀是不可靠的。所以开仓成功后按成交号查一次,把仓位号带回去。
        ///
        /// 单笔查询,失败不影响已成交的仓位,调用方当作 0 处理即可。
        ///
        /// Resolves a deal ticket to its position id (0 if unavailable). The
        /// dealer confirmation has no position id, and closing-leg comments are
        /// written by the server (TP/SL fills look like "[tp 4177.62]"), so the
        /// backend can't rely on the prefix to attribute a close. Looking the
        /// deal up right after the open is what makes attribution reliable.
        /// </summary>
        public ulong GetDealPosition(ulong dealTicket)
        {
            if (dealTicket == 0)
                return 0;

            // 服务器往返,走辅助通道(2026-11-11)。/ Server round trip on the helper channel.
            ulong position = 0;
            OnHelper("反查仓位号", m =>
            {
                using (CIMTDealArray arr = m.DealCreateArray())
                {
                    if (arr == null)
                        return MTRetCode.MT_RET_ERR_MEM;

                    MTRetCode r = m.DealRequestByTickets(new ulong[] { dealTicket }, arr);
                    if (r != MTRetCode.MT_RET_OK || arr.Total() == 0)
                        return r;

                    CIMTDeal d = arr.Next(0);
                    position = d == null ? 0 : d.PositionID();
                    return r;
                }
            });

            return position;
        }
    }
}
