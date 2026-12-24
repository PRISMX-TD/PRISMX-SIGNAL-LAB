// 我的策略信号的有效期：固定 10 分钟。
//
// TTL 与平台信号一致：策略信号带的是触发那一刻的入场/止损/止盈价，
// 十分钟后行情已经走开，照着旧价格下单等于按一个不存在的位置进场。
//
// The lifespan of a my-strategy signal: a fixed 10 minutes, matching platform
// signals. A strategy signal carries the entry/SL/TP from the instant it fired,
// and ten minutes later the market has moved — ordering off the stale price means
// entering at a level that no longer exists.
export const SIGNAL_TTL_MS = 10 * 60 * 1000
