"""单个登录会话的作废名单（审计 2026-12-25）。

JWT 本身撤不掉：以前点「退出登录」只删了浏览器里那一份，被抄走的令牌还能用满 30 天，并且一直自动
续期。现在每次登录带一个会话号 sid（续期沿用），退出时把它记进作废名单；名单在 shared_state，每个
worker 最多 REFRESH_SECONDS 秒读一次，不给每个请求加一次往返。改密码 / 退出所有设备仍走
token_version。读名单出错时沿用上一份。
Revoked login sessions. A JWT can't be recalled, so signing out used to leave a copied token valid (and
renewing) for good. Each login now carries a session id that renewals keep; signing out records it here.
The list is read at most every REFRESH_SECONDS per worker, so requests gain no round trip. Password
changes and "sign out everywhere" still use token_version. On read errors the last list stays in use.
"""
import hashlib
import logging
import threading
import time

from app.core.config import settings

logger = logging.getLogger("prismx.session_revocation")

_KEY = "auth:revoked_sessions"
REFRESH_SECONDS = 5.0
_lock = threading.Lock()
_revoked: frozenset[str] = frozenset()
_loaded_at = float("-inf")


def session_key(payload: dict, token: str) -> str:
    """这个令牌的会话号；没有 sid 的旧令牌用它自己的哈希。
    The token's session id, or its own hash for tokens issued before sids existed."""
    sid = payload.get("sid")
    if isinstance(sid, str) and sid:
        return sid
    return "t:" + hashlib.sha256(token.encode("utf-8")).hexdigest()[:40]


def revoke(key: str) -> None:
    global _revoked
    from app.services import shared_state

    shared_state.set_add(_KEY, key, settings.JWT_EXPIRE_MINUTES * 60 + 60)
    with _lock:
        _revoked = _revoked | {key}


def is_revoked(key: str) -> bool:
    global _revoked, _loaded_at
    now = time.monotonic()
    if now - _loaded_at >= REFRESH_SECONDS:
        with _lock:
            due = now - _loaded_at >= REFRESH_SECONDS
            if due:
                _loaded_at = now
        if due:
            from app.services import shared_state

            try:
                fresh = frozenset(shared_state.set_members(_KEY))
                with _lock:
                    _revoked = fresh
            except Exception:  # noqa: BLE001
                logger.warning("revoked session list unreadable; keeping the last one", exc_info=True)
    return key in _revoked


def reset_for_tests() -> None:
    global _revoked, _loaded_at
    _revoked, _loaded_at = frozenset(), float("-inf")
