"""全站发信总闸（审计 2026-12-25）。

注册验证信和图表警报邮件都能被批量触发，发信商的额度是全站共用的：刷光之后连「找回密码」都发不
出去。这里给这两类各设一个全站上限，找回密码不占也不受限。计数在 shared_state（多 worker 共用），
读写出错时放行——发信本身比限额重要。
Site-wide mail caps. Sign-up verification and chart-alert mail can both be triggered in bulk while the
provider quota is shared, so burning it would also stop password resets. Those two kinds get a cap;
resets are neither counted nor limited. Counters live in shared_state; errors fail open.
"""
import logging
import time

from app.services import shared_state

logger = logging.getLogger("prismx.mail_budget")

VERIFY = "verify"
ALERT = "alert"
# 种类 -> (上限, 窗口秒)。平时注册一天几十封，警报邮件每人另有每日上限。
# kind -> (cap, window seconds)
CAPS = {VERIFY: (150, 3600), ALERT: (1000, 86400)}


def _key(kind: str) -> tuple[str, int, int]:
    cap, window = CAPS[kind]
    return f"mail_budget:{kind}:{int(time.time() // window)}", cap, window


def take(kind: str) -> bool:
    """占一封的额度；已用完返回 False。/ Take one; False when the window's cap is spent."""
    key, cap, window = _key(kind)
    try:
        n = shared_state.incr_with_ttl(key, window + 60)
    except Exception:  # noqa: BLE001
        logger.warning("mail budget counter failed; allowing", exc_info=True)
        return True
    if n > cap:
        if n == cap + 1:
            logger.error("mail budget spent: kind=%s cap=%s per %ss", kind, cap, window)
        return False
    return True


def exhausted(kind: str) -> bool:
    """只看不占。/ Peek without taking."""
    key, cap, _window = _key(kind)
    try:
        return int(shared_state.kv_get(key) or 0) >= cap
    except Exception:  # noqa: BLE001
        return False
