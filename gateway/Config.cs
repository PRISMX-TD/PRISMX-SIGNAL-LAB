//+------------------------------------------------------------------+
//| PRISMX MT5 Gateway - 配置                                        |
//|                                                                  |
//| 配置从 gateway.ini 读取(与 exe 同目录)。凭据不写死在代码里,      |
//| 也不进 git。                                                     |
//+------------------------------------------------------------------+
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;

namespace Prismx.Mt5Gateway
{
    internal sealed class Config
    {
        // --- MT5 连接 ---
        public string Server = "";

        // --- 接入服务器自动切换(见 ServerPool.cs)---
        // servers:自动轮换的名单,按优先顺序,逗号分隔,每项 "名字=地址" 或 "地址"。
        // 留空 = 只用 server 这一台(旧行为)。填了 servers 时 server 可以不填。
        // Auto-rotation list in priority order: "name=address" or "address", comma
        // separated. Empty = just `server` (old behaviour).
        public List<AccessServer> Servers = new List<AccessServer>();
        // 紧急备用:默认不连,emergency_failover = true 才加入轮换。
        // Emergency spares: never connected unless emergency_failover = true.
        public List<AccessServer> EmergencyServers = new List<AccessServer>();
        public bool EmergencyFailover = false;
        // 同一台连续失败几次换下一台。/ Consecutive failures before moving on.
        public int FailoverAfter = 3;
        // 连上后撑过这么多秒才算这台是好的;更短就断的会话和连不上同样计数。
        // A session must last this long to count as healthy.
        public int StableSessionSec = 60;

        public ulong ManagerLogin;
        public string ManagerPassword = "";

        // --- HTTP 服务 ---
        // 默认只监听 127.0.0.1:接口不暴露到公网,由后端通过隧道/内网访问。
        // 默认只听本机、端口与 install-service.ps1 的兜底和 README 的生产写法一致
        // (8800)。以前这里是 8788,三处各写一个数字,有 ini 时无影响、没 ini 时自检
        // 与安装脚本会各猜各的。
        // Loopback-only by default; the port matches install-service.ps1's fallback
        // and the README (8800). It used to be 8788 here, a third number nobody used.
        public string ListenPrefix = "http://127.0.0.1:8800/";

        // 调用方必须带 X-Gateway-Token 头,值与此一致。
        public string ApiToken = "";

        // --- 交易行为 ---
        // 只允许操作这些组的账号(逗号分隔,前缀匹配,大小写不敏感)。
        // 留空 = 不限制。测试阶段强烈建议填 demo 组,防止误碰真实资金。
        public List<string> AllowedGroups = new List<string>();

        // 成交回执等待上限
        public int DealerTimeoutMs = 60000;

        // 启动与重连后立即选中的品种(券商真实品种名,含后缀)。Manager 只收"已选中"
        // 品种的行情,没选中的品种第一笔单要先选中再等首个 tick 推过来;这里点名的
        // 品种把这一步提前到启动时做。留空 = 不预选,只靠下过单的品种自动记住。
        // Symbols selected right after connect/reconnect (broker names, suffix
        // included). The manager only receives ticks for selected symbols, so the
        // first order on an unselected symbol waits for its first tick; listing them
        // here moves that wait to startup. Empty = rely on remembering traded symbols.
        public List<string> PreselectSymbols = new List<string>();

        // 下单时写入 comment 的前缀。Manager API 没有 magic 字段,
        // 只能靠 comment 认"哪些仓位是本平台开的"。
        public string CommentPrefix = "PRISMX";

        // --- 额外的防线 ---
        // 允许调用的来源 IP(逗号分隔,精确匹配)。留空 = 不限制。
        //
        // 生产上 listen 常写成 http://+:8800/(见 gateway.ini.example 里绑隧道 IP 会
        // 503 那段),等于把「读全体客户资料 + 代客下单」的接口绑在所有网卡上,唯一
        // 的防线是云安全组。安全组一次误配、或换机迁移忘了带规则,这个接口就直接
        // 到公网上了。填上后端那台机器的隧道地址(如 10.66.0.1),等于在网关自己这层
        // 再加一道,不必把唯一防线放在云控制台里。
        // Source-IP allowlist (exact match, empty = no restriction). Production often
        // binds to all interfaces, leaving a cloud security group as the only barrier;
        // listing the backend's tunnel address adds a second one inside the gateway.
        public List<string> AllowedIps = new List<string>();

        // HTTP 处理线程数。一次平仓最坏 = dealer 超时(默认 60 秒)+ 两次确认重读,
        // 而每个线程处理完一个请求才回去 accept 下一个——线程数就是并发上限。
        // 原来写死 4:四笔卡住的慢单就能把**所有**接口(含不鉴权的 /health)排到队尾,
        // 监控于是把网关判成「完全失联」,运维按失联处置去重启,反而撞上重启期间的
        // 重复下单风险。调大不是根治(根治要改异步 I/O),但把「监控误判」的门槛从
        // 4 笔抬到这个数,代价只是几个空闲线程。
        // Handler threads: each serves one request to completion before accepting the
        // next, so this is the concurrency ceiling. It was hard-coded to 4, and four
        // stuck closes queued every endpoint including the unauthenticated /health.
        public int HttpThreads = 16;

        // 同时在处理中的请求上限。HttpThreads 条线程现在只负责 accept,接到请求就交给
        // 线程池去处理,自己立刻回去接下一个——所以 16 笔在等 dealer 回执的慢单不会再
        // 把第 17 笔(以及 /health)堵在门外。每笔在途请求大部分时间是在等券商,只占一条
        // 睡着的线程,几百条的代价很小。到上限后新请求排队等空位,不会被拒绝。
        // Requests in flight at once. HttpThreads now only accept and hand each request
        // to the pool, so 16 slow closes waiting on the dealer no longer lock out the
        // 17th (or /health). An in-flight request mostly sleeps on the broker, so a few
        // hundred cost little. At the cap new requests wait for a slot, not rejected.
        public int HttpMaxConcurrent = 256;

        // 查询通道条数:另开几条只做查询的 Manager 连接(同一个 manager 账号),把持仓/
        // 成交/挂单/资金这些服务器查询从交易连接上挪走,见 ReadChannel.cs。0 = 不开,
        // 全部走交易连接(改造前的行为)。券商须允许同一 manager 账号多处同时登录。
        // Extra query-only Manager connections (same manager account) that take the
        // server queries off the trading link; 0 = off. The broker must allow the
        // manager account to be logged in more than once.
        public int ReadChannels = 2;

        // ---- 2026-11-11 下单架构优化(见 README「下单专线」一节)----
        // ---- 2026-11-11 order-path work (README, "trading link does trading only") ----

        // 查询通道 ≥ 2 条时,最后一条留给交易路径(下单后的确认、反查仓位号、核对止损、
        // 读挂单、核对密码),周期查询不用它。/ With ≥2 channels, reserve the last one for
        // the trade path; periodic polls never use it.
        public bool HelperChannel = true;

        // 查询通道被一次查询攥着超过这么久(毫秒)就换一条新的顶上;0 = 不换。
        // Replace a query channel held by one query longer than this; 0 = never.
        public int StuckChannelReplaceMs = 8000;

        // 存活判断先看"有没有数据在进来"(报价推送、已收字节数),有就不做占锁的探测。
        // Passive liveness first (ticks, bytes read); probe actively only without evidence.
        public bool PassiveLiveness = true;

        // 报价缓存:off = 不订阅;shadow = 订阅并只做对比计数;auto = 对比通过后自动启用(默认);
        // on = 直接用。/ Tick cache: off / shadow (compare only) / auto (use once validated) / on.
        public string TickCache = "auto";

        // 休市判断结果缓存到这一分钟结束(最多 30 秒)。/ Cache market-hours verdicts per minute.
        public bool SessionCache = true;

        // 查询通道连上过之后,查询是否还允许改走交易连接(旧行为)。默认不允许。
        // Whether reads may still spill onto the trading link once channels are up (old behaviour).
        public bool ReadSpillToTrading = false;

        // 全局锁被占超过这么久(毫秒),新交易直接回"繁忙、未发出";0 = 关。
        // New trades fail fast as "busy, not sent" while the gate is held past this; 0 = off.
        public int GateFailFastMs = 3000;

        // 全局锁连续这么久(秒)拿不到就自愈重启;重连、重开 dealer 这类本来就慢的仍按 180 秒。
        // Self-heal restart after the gate is unobtainable this long; reconnect-type holders keep 180s.
        public int GateStuckExitSec = 20;

        // 阶段 2:读接口改读交易连接本地副本(内存读)。默认全关,先看 /health 的影子对比。
        // Phase 2: serve reads from the trading link's local mirror. Off until shadow
        // comparison on /health looks clean.
        public bool LocalOrders = false;
        public bool LocalPositions = false;

        // 阶段 4:并发规则。/ Phase 4: concurrency rules.
        public int MaxInflightTrades = 64;          // 全网关同时在途的交易 / gateway-wide trades in flight
        public int MaxOpenInflightPerAccount = 8;   // 每个账号同时在途的开仓 / opens in flight per account
        public int TradeQueueWaitMs = 2000;         // 排队等空位的上限(开仓)/ queueing cap for opens
        public int CloseQueueWaitMs = 3000;         // 平仓 / 改单排队上限 / queueing cap for closes and modifies
        public bool AutoRetryRequotes = true;       // 重报价类拒绝自动重试(最多 2 次,0.5 秒内)/ retry requotes

        // 在 comment 末尾加一个由 clientOrderId 算出的短码,结果未知时据此到服务器核对。
        // Append a short code derived from clientOrderId to the comment for reconciliation.
        public bool CommentCode = true;

        // 断线时平仓/改止损排队等连接回来的上限(毫秒);0 = 不排队,直接回"重连中"。开仓从不排队。
        // How long closes / stop changes wait for a reconnect; 0 = answer at once. Opens never wait.
        public int QueueClosesOnDisconnectMs = 10000;

        public static Config Load(string path)
        {
            if (!File.Exists(path))
                throw new FileNotFoundException("找不到配置文件:" + path);

            Config cfg = new Config();

            foreach (string raw in File.ReadAllLines(path))
            {
                string line = raw.Trim();

                // 跳过空行与注释
                if (line.Length == 0 || line[0] == '#' || line[0] == ';' || line[0] == '[')
                    continue;

                int eq = line.IndexOf('=');
                if (eq <= 0)
                    continue;

                string key = line.Substring(0, eq).Trim().ToLowerInvariant();
                string val = line.Substring(eq + 1).Trim();

                switch (key)
                {
                    case "server":
                        cfg.Server = val;
                        break;
                    case "servers":
                        cfg.Servers = ParseServers(val, false);
                        break;
                    case "emergency_servers":
                        cfg.EmergencyServers = ParseServers(val, true);
                        break;
                    case "emergency_failover":
                        cfg.EmergencyFailover = ParseBoolLoose(val);
                        break;
                    case "failover_after":
                        cfg.FailoverAfter = ParseInt(val, 3, 1, 20);
                        break;
                    case "stable_session_sec":
                        cfg.StableSessionSec = ParseInt(val, 60, 0, 3600);
                        break;
                    case "manager_login":
                        ulong login;
                        if (ulong.TryParse(val, out login))
                            cfg.ManagerLogin = login;
                        break;
                    case "manager_password":
                        cfg.ManagerPassword = val;
                        break;
                    case "listen":
                        // 容错:补上结尾的斜杠,HttpListener 要求必须有
                        cfg.ListenPrefix = val.EndsWith("/") ? val : val + "/";
                        break;
                    case "api_token":
                        cfg.ApiToken = val;
                        break;
                    case "allowed_groups":
                        cfg.AllowedGroups.Clear();
                        foreach (string g in val.Split(','))
                        {
                            string t = g.Trim();
                            if (t.Length > 0)
                                cfg.AllowedGroups.Add(t);
                        }
                        break;
                    case "dealer_timeout_ms":
                        int ms;
                        // 上限 2 分钟:幂等缓存把执行超过 5 分钟的条目当成"已中断"收尾,
                        // dealer 超时比这还长,就会在交易还在跑时放出重复请求。
                        // Capped at 2 min: the idempotency cache closes out entries older
                        // than 5 min, so a longer dealer wait would release a duplicate
                        // while the trade is still running.
                        if (int.TryParse(val, NumberStyles.Integer, CultureInfo.InvariantCulture, out ms) && ms > 0)
                            cfg.DealerTimeoutMs = Math.Min(ms, 120000);
                        break;
                    case "comment_prefix":
                        cfg.CommentPrefix = val;
                        break;
                    case "allowed_ips":
                        cfg.AllowedIps.Clear();
                        foreach (string ip in val.Split(','))
                        {
                            string t = ip.Trim();
                            if (t.Length > 0)
                                cfg.AllowedIps.Add(t);
                        }
                        break;
                    case "http_threads":
                        int threads;
                        if (int.TryParse(val, NumberStyles.Integer, CultureInfo.InvariantCulture, out threads)
                            && threads > 0 && threads <= 256)
                            cfg.HttpThreads = threads;
                        break;
                    case "http_max_concurrent":
                        int maxc;
                        if (int.TryParse(val, NumberStyles.Integer, CultureInfo.InvariantCulture, out maxc)
                            && maxc > 0 && maxc <= 2048)
                            cfg.HttpMaxConcurrent = maxc;
                        break;
                    case "read_channels":
                        int rch;
                        if (int.TryParse(val, NumberStyles.Integer, CultureInfo.InvariantCulture, out rch)
                            && rch >= 0 && rch <= 8)
                            cfg.ReadChannels = rch;
                        break;
                    case "i_know_what_im_doing":
                        cfg.IKnowWhatImDoing = val.Equals("true", StringComparison.OrdinalIgnoreCase)
                            || val == "1";
                        break;
                    case "helper_channel": cfg.HelperChannel = ParseBool(val, cfg.HelperChannel); break;
                    case "stuck_channel_replace_ms": cfg.StuckChannelReplaceMs = ParseInt(val, cfg.StuckChannelReplaceMs, 0, 120000); break;
                    case "passive_liveness": cfg.PassiveLiveness = ParseBool(val, cfg.PassiveLiveness); break;
                    case "tick_cache":
                        {
                            string t = val.Trim().ToLowerInvariant();
                            if (t == "off" || t == "shadow" || t == "auto" || t == "on")
                                cfg.TickCache = t;
                        }
                        break;
                    case "session_cache": cfg.SessionCache = ParseBool(val, cfg.SessionCache); break;
                    case "read_spill_to_trading": cfg.ReadSpillToTrading = ParseBool(val, cfg.ReadSpillToTrading); break;
                    case "gate_fail_fast_ms": cfg.GateFailFastMs = ParseInt(val, cfg.GateFailFastMs, 0, 60000); break;
                    case "gate_stuck_exit_sec": cfg.GateStuckExitSec = ParseInt(val, cfg.GateStuckExitSec, 10, 600); break;
                    case "local_orders": cfg.LocalOrders = ParseBool(val, cfg.LocalOrders); break;
                    case "local_positions": cfg.LocalPositions = ParseBool(val, cfg.LocalPositions); break;
                    case "max_inflight_trades": cfg.MaxInflightTrades = ParseInt(val, cfg.MaxInflightTrades, 1, 1024); break;
                    case "max_open_inflight_per_account": cfg.MaxOpenInflightPerAccount = ParseInt(val, cfg.MaxOpenInflightPerAccount, 1, 256); break;
                    case "trade_queue_wait_ms": cfg.TradeQueueWaitMs = ParseInt(val, cfg.TradeQueueWaitMs, 0, 30000); break;
                    case "close_queue_wait_ms": cfg.CloseQueueWaitMs = ParseInt(val, cfg.CloseQueueWaitMs, 0, 30000); break;
                    case "auto_retry_requotes": cfg.AutoRetryRequotes = ParseBool(val, cfg.AutoRetryRequotes); break;
                    case "comment_code": cfg.CommentCode = ParseBool(val, cfg.CommentCode); break;
                    case "queue_closes_on_disconnect_ms": cfg.QueueClosesOnDisconnectMs = ParseInt(val, cfg.QueueClosesOnDisconnectMs, 0, 30000); break;
                    case "preselect_symbols":
                        cfg.PreselectSymbols.Clear();
                        foreach (string s in val.Split(','))
                        {
                            string t = s.Trim();
                            if (t.Length > 0)
                                cfg.PreselectSymbols.Add(t);
                        }
                        break;
                }
            }

            cfg.Validate();
            return cfg;
        }

        private static bool ParseBool(string val, bool fallback)
        {
            string t = (val ?? "").Trim().ToLowerInvariant();
            if (t == "true" || t == "1" || t == "on" || t == "yes")
                return true;
            if (t == "false" || t == "0" || t == "off" || t == "no")
                return false;
            return fallback;
        }

        private static List<AccessServer> ParseServers(string val, bool emergency)
        {
            var list = new List<AccessServer>();
            foreach (string tok in (val ?? "").Split(','))
            {
                AccessServer s = AccessServer.Parse(tok, emergency);
                if (s != null)
                    list.Add(s);
            }
            return list;
        }

        private static bool ParseBoolLoose(string val)
        {
            string v = (val ?? "").Trim().ToLowerInvariant();
            return v == "1" || v == "true" || v == "yes" || v == "on";
        }

        private static int ParseInt(string val, int fallback, int min, int max)
        {
            int v;
            if (int.TryParse((val ?? "").Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out v)
                && v >= min && v <= max)
                return v;
            return fallback;
        }

        private void Validate()
        {
            // servers 没填就用 server 这一台;填了 servers 而 server 没填,server 取名单第一台
            // (自检/日志里还在用它显示)。server 填了但不在名单里:放到名单最前,
            // 以 server 为准,免得改了 server 却被旧名单盖掉。
            // No `servers`: the list is just `server`. `server` missing: it becomes the
            // first listed one. `server` not in the list: it goes first.
            if (Servers.Count == 0)
            {
                if (string.IsNullOrEmpty(Server))
                    throw new Exception("配置缺少 server");
                Servers.Add(new AccessServer { Address = Server });
            }
            else if (string.IsNullOrEmpty(Server))
            {
                Server = Servers[0].Address;
            }
            else if (!Servers.Exists(x => string.Equals(x.Address, Server, StringComparison.OrdinalIgnoreCase)))
            {
                Servers.Insert(0, new AccessServer { Address = Server });
            }

            if (ManagerLogin == 0)
                throw new Exception("配置缺少 manager_login");

            if (string.IsNullOrEmpty(ManagerPassword))
                throw new Exception("配置缺少 manager_password");

            // 空 token 等于任何能访问端口的人都能下单,必须拦住。
            if (string.IsNullOrEmpty(ApiToken) || ApiToken.Length < 16)
                throw new Exception("api_token 缺失或太短(至少 16 位)。这是下单接口的唯一鉴权,不能留空。");

            // 下面两条以前只在 Program 里打一条 Warn——日志刷过去就没人看见,而它们
            // 各自都是"最后一道闸"。改成启动时直接拒绝,除非配置里明确写了
            // i_know_what_im_doing = true,让「我知道我在做什么」成为一次显式选择。
            // These two used to be a startup warning that scrolled past in the log,
            // though each is a last line of defence. They now refuse to start unless
            // the config says so explicitly.
            if (!IKnowWhatImDoing)
            {
                // 空白名单 = 这家券商**所有**账号都能被代客下单。
                if (AllowedGroups.Count == 0)
                    throw new Exception(
                        "allowed_groups 为空,等于允许对这家券商的所有账号代客下单。"
                        + "请填上允许的组前缀;确实要不限制就在 gateway.ini 里写 i_know_what_im_doing = true");

                // 没有来源 IP 白名单时只允许绑回环。以前只认 +、*、0.0.0.0 三种全网卡写法,
                // 绑一个具体的公网/内网 IP(或主机名)同样对外,却能不配 allowed_ips 就起来。
                // Without allowed_ips only a loopback bind is accepted. The old check only
                // caught +, * and 0.0.0.0; a specific public/LAN IP or hostname is just as
                // reachable and used to start without allowed_ips.
                if (AllowedIps.Count == 0 && !IsLoopbackPrefix(ListenPrefix))
                    throw new Exception(
                        "listen 不是回环地址(127.0.0.1 / localhost / [::1])却没有配 allowed_ips,"
                        + "下单接口的唯一防线就只剩云安全组了。请填 allowed_ips(如后端的隧道地址 10.66.0.1),"
                        + "或改成只绑 127.0.0.1;确实要这样就在 gateway.ini 里写 i_know_what_im_doing = true");
            }
        }

        /// <summary>
        /// listen 前缀的主机是不是回环(127.0.0.1 / localhost / [::1])。HttpListener 的
        /// http://+:8800/ 这类写法 Uri 解析不了,所以手工取 "://" 与下一个 "/" 之间、去掉端口。
        /// Whether the listen prefix host is loopback. Parsed by hand: HttpListener
        /// wildcards such as http://+:8800/ are not valid Uri hosts.
        /// </summary>
        internal static bool IsLoopbackPrefix(string prefix)
        {
            if (string.IsNullOrEmpty(prefix))
                return false;

            int start = prefix.IndexOf("://", StringComparison.Ordinal);
            if (start < 0)
                return false;
            start += 3;

            int end = prefix.IndexOf('/', start);
            string hostPort = end < 0 ? prefix.Substring(start) : prefix.Substring(start, end - start);
            string host;

            if (hostPort.StartsWith("["))
            {
                int close = hostPort.IndexOf(']');
                if (close < 0)
                    return false;
                host = hostPort.Substring(0, close + 1);
            }
            else
            {
                int colon = hostPort.IndexOf(':');
                host = colon < 0 ? hostPort : hostPort.Substring(0, colon);
            }

            return string.Equals(host, "127.0.0.1", StringComparison.Ordinal)
                || string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase)
                || string.Equals(host, "[::1]", StringComparison.Ordinal);
        }

        /// <summary>显式解除上面两条启动检查。只应在临时排障时打开。
        /// Explicitly waives the two startup checks above; for temporary triage only.</summary>
        public bool IKnowWhatImDoing;

        /// <summary>来源 IP 是否被允许。列表为空表示不限制。
        /// Whether a caller's IP is allowed; an empty list means no restriction.</summary>
        public bool IsIpAllowed(string ip)
        {
            if (AllowedIps.Count == 0)
                return true;

            if (string.IsNullOrEmpty(ip))
                return false;

            // IPv6 映射写法 ::ffff:10.66.0.1 要能匹配上 10.66.0.1。
            // Accept the IPv4-mapped IPv6 spelling of the same address.
            string bare = ip.StartsWith("::ffff:", StringComparison.OrdinalIgnoreCase)
                ? ip.Substring(7)
                : ip;

            foreach (string allowed in AllowedIps)
            {
                if (string.Equals(allowed, ip, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(allowed, bare, StringComparison.OrdinalIgnoreCase))
                    return true;
            }

            return false;
        }

        /// <summary>配了组白名单(为空时不限制,读接口可以省掉组查询)。
        /// Whether a group whitelist is configured (empty = unrestricted).</summary>
        public bool HasGroupWhitelist
        {
            get { return AllowedGroups.Count > 0; }
        }

        /// <summary>组是否在白名单内。白名单为空表示不限制。</summary>
        public bool IsGroupAllowed(string group)
        {
            if (AllowedGroups.Count == 0)
                return true;

            if (string.IsNullOrEmpty(group))
                return false;

            // 前缀必须落在边界上:完全相等,或前缀本身以 \ / - 结尾,或组名里紧跟前缀的
            // 字符是 \ / -。以前是裸 StartsWith,"real" 会放行 "realX\..." 这种无关的组。
            // The prefix must end on a boundary: exact match, a prefix that itself ends
            // with \ or -, or a group whose next char after the prefix is \ or -. A bare
            // StartsWith let "real" also admit unrelated groups such as "realX\...".
            foreach (string prefix in AllowedGroups)
            {
                if (!group.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                    continue;

                if (group.Length == prefix.Length)
                    return true;

                char last = prefix[prefix.Length - 1];
                if (last == '\\' || last == '-')
                    return true;

                char next = group[prefix.Length];
                if (next == '\\' || next == '-')
                    return true;
            }

            return false;
        }
    }
}
