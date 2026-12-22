"""直连账号在券商那边找不到了（被券商删除，常见于过期的模拟账号）：什么时候才算数。

读资金失败的原因很多（网关忙、断线、超时、券商收回权限），网关对其中好几种都回同一个
「找不到」。所以这里只负责攒证据，三条都满足才值得去做最终确认：
  1. 这个账号**连续**读不到满 MISSING_AFTER 秒，中间一次成功就清零；
  2. 同一时间别的账号读得到——全都读不到是网关 / 券商的问题，与账号无关；
  3. 同时读不到的账号没有多到像整组出事（MASS_*）。一批账号一起「消失」多半是券商改了
     权限或在迁移，宁可照旧轮询，也不能把一整组用户踢下线。
最终确认由 confirmed_missing 看网关诊断接口的原始错误码；撤销本身走 gateway_binding.revoke。

全部是进程内状态、纯内存判断：重启后重新计时，只会晚一点发现。

Decides when a direct-connect login counts as gone at the broker. Many failures look
alike, so evidence is collected first: an unbroken failing streak, other logins reading
fine meanwhile, and not so many failing at once that it looks like a group-wide fault.
In-memory only; a restart merely delays detection.
"""
from __future__ import annotations

# 连续读不到多久才去确认 / unbroken failure needed before confirming
MISSING_AFTER = 1800.0
# 两次失败隔得比这久就重新计时：中间那段没人在读，不能算「连续」。离线账号 5 分钟读一次。
# A longer gap restarts the clock; offline logins are read every 5 minutes.
STREAK_GAP = 900.0
# 别的账号最近一次读成功必须在这么久以内 / how recent another login's success must be
HEALTHY_WITHIN = 600.0
# 确认没通过时，多久后再确认一次 / retry spacing for an inconclusive confirmation
CONFIRM_RETRY = 1800.0
# 同时读不到的账号超过 max(MASS_MIN, 已知账号 × MASS_SHARE) 就不动 / group-wide fault guard
MASS_MIN = 5
MASS_SHARE = 0.05
# 同一个账号的失败日志最多多久一条 / per-login failure log spacing
LOG_EVERY = 1800.0
# 判定失效后多久回头看一次 / how often a login marked missing is looked at again
RECHECK_INTERVAL = 6 * 3600.0

NOT_FOUND = "MT_RET_ERR_NOTFOUND"


class MissingTracker:
    def __init__(self) -> None:
        self._since: dict[str, tuple[float, float]] = {}   # login -> (起点, 最近一次失败)
        self._ok: dict[str, float] = {}                    # login -> 最近一次成功
        self._confirm_at: dict[str, float] = {}
        self._log_at: dict[str, float] = {}

    def found(self, login: str, now: float) -> None:
        self._ok[login] = now
        self.forget(login)

    def forget(self, login: str) -> None:
        for d in (self._since, self._confirm_at, self._log_at):
            d.pop(login, None)

    def missing(self, login: str, now: float) -> None:
        since, last = self._since.get(login, (now, now))
        if now - last > STREAK_GAP:
            since = now
        self._since[login] = (since, now)

    def should_log(self, login: str, now: float) -> bool:
        last = self._log_at.get(login)
        if last is not None and now - last < LOG_EVERY:
            return False
        self._log_at[login] = now
        return True

    def mass_failure(self, now: float) -> bool:
        failing = sum(1 for _s, last in self._since.values() if now - last <= STREAK_GAP)
        return failing > max(MASS_MIN, MASS_SHARE * len(self._ok.keys() | self._since.keys()))

    def due(self, login: str, now: float) -> bool:
        """该去做最终确认了吗。返回 True 时顺带记下时刻，CONFIRM_RETRY 内不再返回 True。
        Time to confirm? A True answer stamps the attempt, spacing out retries."""
        streak = self._since.get(login)
        if streak is None or now - streak[0] < MISSING_AFTER:
            return False
        tried = self._confirm_at.get(login)
        if tried is not None and now - tried < CONFIRM_RETRY:
            return False
        if not any(lg != login and now - at <= HEALTHY_WITHIN for lg, at in self._ok.items()):
            return False
        if self.mass_failure(now):
            return False
        self._confirm_at[login] = now
        return True


def confirmed_missing(diag: dict | None) -> bool:
    """网关诊断接口是否明确说「券商没有这个账号」。超时、忙、旧网关没有这个接口、其它
    错误码一律不算。/ Only an explicit "no such login"; every other answer is inconclusive."""
    return bool(diag) and diag.get("ok") is True and diag.get("exists") is False \
        and diag.get("retcode") == NOT_FOUND
