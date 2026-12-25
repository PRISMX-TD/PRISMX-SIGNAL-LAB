//+------------------------------------------------------------------+
//| PRISMX MT5 Gateway - 事件环(2026-11-11 架构优化阶段 3)           |
//|                                                                  |
//| 成交、仓位、挂单变动与连接起落都按顺序编号放进一个固定大小的环。  |
//| 后端用 GET /events?cursor=N&wait=20000 长轮询:有新事件立刻返回,  |
//| 没有就挂着等到超时。游标太旧(被环覆盖)或网关重启过(instance 变了)|
//| 时回 resync=true,后端整账号重读一次再接着跟。                     |
//|                                                                  |
//| Phase 3: positions, deals, orders and link up/down go into a     |
//| fixed ring with sequence numbers. The backend long-polls          |
//| /events; a cursor that fell off the ring, or a restarted gateway |
//| (new instance id), answers resync=true and the backend re-reads. |
//+------------------------------------------------------------------+
using System;
using System.Collections.Generic;
using System.Threading;

namespace Prismx.Mt5Gateway
{
    /// <summary>事件所属账号的组判定。Unknown = 此刻查不到组。/ Whitelist verdict for an event's login.</summary>
    internal enum EventVerdict { Allow, Deny, Unknown }

    internal sealed class EventRing
    {
        internal struct Entry
        {
            public long Seq;
            public string Json;
            public string Type;
            public ulong Login;
            public string Action;
            public ulong Ticket;

            /// <summary>订阅是服务器级的,这三类会带出不归本平台管的账号;link 与 trade_resolved 是
            /// 网关自己发的。/ Only these come from the server-wide subscriptions.</summary>
            public bool FromBroker
            {
                get { return Type == "position" || Type == "order" || Type == "deal"; }
            }

            /// <summary>只剩「哪个账号、哪张票、增还是删」的门铃,不带品种、价格、盈亏、备注。
            /// 后端对事件也只用这几个字段。/ Doorbell form: login, ticket and action only.</summary>
            public string Doorbell()
            {
                JsonWriter j = new JsonWriter();
                j.BeginObject().FieldLong("seq", Seq).Field("type", Type).Field("login", Login);
                if (!string.IsNullOrEmpty(Action))
                    j.Field("action", Action);
                if (Ticket != 0)
                    j.Field("ticket", Ticket);
                j.EndObject();
                return j.ToString();
            }
        }

        /// <summary>本进程的标识;网关一重启就变,后端据此知道要整体重读。
        /// This process's id; it changes on restart so the backend knows to resync.</summary>
        public static readonly string InstanceId = Guid.NewGuid().ToString("N").Substring(0, 12);

        private readonly Entry[] _buf;
        private readonly object _lock = new object();
        private long _seq;   // 最后一条的编号;0 = 还没有 / last seq, 0 = none yet

        public EventRing(int capacity)
        {
            _buf = new Entry[Math.Max(256, capacity)];
        }

        public long Head
        {
            get { lock (_lock) return _seq; }
        }

        /// <summary>
        /// 发一条事件。fill 往对象里写业务字段;seq、type、login、at 由这里写。
        /// Publish an event; fill writes the payload, seq/type/login/at are added here.
        /// </summary>
        /// <param name="action">与 ticket 一起留给 Entry.Doorbell 用。/ Kept for Entry.Doorbell.</param>
        public long Publish(string type, ulong login, Action<JsonWriter> fill,
            string action = null, ulong ticket = 0)
        {
            // JSON 在锁外拼好(fill 是业务回调,可能慢),锁里只取编号、拼上 seq、入环。
            // 以前整段都在锁里,一次慢 fill 会挡住所有发布者和 /events 长轮询读者。
            // Build the JSON outside the lock (fill is a caller callback and may be
            // slow); inside it only take the seq, prepend it and enqueue. The whole thing
            // used to run under the lock, so one slow fill stalled every publisher/reader.
            JsonWriter j = new JsonWriter();
            j.BeginObject()
                .Field("type", type)
                .Field("login", login)
                .FieldLong("at", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());

            if (fill != null)
            {
                try { fill(j); }
                catch (Exception ex) { j.Field("fillError", ex.Message); }
            }

            j.EndObject();

            // body 形如 {"type":...};去掉开头的 { 接到 {"seq":N, 后面,seq 仍是第一个字段。
            // body looks like {"type":...}; drop its leading { so seq stays the first field.
            string body = j.ToString();
            string rest = body.Substring(1);

            lock (_lock)
            {
                long seq = _seq + 1;

                string json = "{\"seq\":" + seq.ToString(System.Globalization.CultureInfo.InvariantCulture)
                    + "," + rest;

                _buf[(int)(seq % _buf.Length)] = new Entry
                {
                    Seq = seq, Json = json, Type = type, Login = login, Action = action, Ticket = ticket
                };
                _seq = seq;

                Monitor.PulseAll(_lock);
                return seq;
            }
        }

        /// <summary>
        /// 取 cursor 之后的事件(最多 max 条)。没有新事件就最多等 waitMs。
        /// resync=true:cursor 已被覆盖或比当前编号还大(网关重启过),调用方该整体重读。
        /// Events after cursor (at most max), waiting up to waitMs when there are none.
        /// resync means the cursor fell off the ring or is ahead of us (a restart).
        /// </summary>
        public List<Entry> Read(long cursor, int max, int waitMs, out long head, out bool resync)
        {
            List<Entry> list = new List<Entry>();
            resync = false;

            lock (_lock)
            {
                if (cursor > _seq)
                {
                    resync = true;
                    head = _seq;
                    return list;
                }

                if (cursor == _seq && waitMs > 0)
                {
                    int until = unchecked(Environment.TickCount + waitMs);
                    while (cursor == _seq)
                    {
                        int left = unchecked(until - Environment.TickCount);
                        if (left <= 0)
                            break;
                        Monitor.Wait(_lock, left);
                    }
                }

                head = cursor;
                long oldest = Math.Max(1, _seq - _buf.Length + 1);

                if (cursor > 0 && cursor + 1 < oldest)
                {
                    resync = true;
                    cursor = oldest - 1;
                }

                // head 回"本次读到的最后一条";条数被 max 截断时,下次从这里接着读,不丢。
                // head is the last seq delivered, so a max-truncated read resumes from there.
                for (long s = Math.Max(cursor + 1, oldest); s <= _seq && list.Count < max; s++)
                {
                    Entry e = _buf[(int)(s % _buf.Length)];
                    if (e.Seq == s)
                        list.Add(e);
                    head = s;
                }
            }

            return list;
        }

        /// <summary>
        /// 按组判定筛一批事件:允许的原样给,不允许的丢掉,查不到组的只给门铃——不丢本平台
        /// 用户的真事件,也不把别人的成交内容带出去。
        /// Allow = as is, Deny = dropped, Unknown = doorbell only, so our own users' events
        /// are never lost and nobody else's trade details leak.
        /// </summary>
        public static List<string> Select(List<Entry> entries, Func<ulong, EventVerdict> judge)
        {
            List<string> list = new List<string>(entries.Count);

            foreach (Entry e in entries)
            {
                EventVerdict v = e.FromBroker ? judge(e.Login) : EventVerdict.Allow;

                if (v == EventVerdict.Allow)
                    list.Add(e.Json);
                else if (v == EventVerdict.Unknown)
                    list.Add(e.Doorbell());
            }

            return list;
        }
    }
}
