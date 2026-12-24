"""官方社交主页、后端入口、游客预览、一次性邮箱 / social links, API entries, guest preview, email gate"""
import json
import re

from app.models import PlatformSetting
from .base import _TtlCache, logger, set_setting


# ---------- 官方社交主页 / official social links ----------
#
# 五个官方账号地址。空字符串 = 这个平台我们还没有（或不想露出），前端按
# "填了才显示"渲染，不会留一个点不开的图标。默认全空：新部署在管理员填之前
# 一个社交入口都不会出现。
# Five official account URLs. An empty string means "we have no such account
# (or don't want it shown)" — the UI renders on a filled-means-shown basis
# rather than leaving a dead icon. All empty by default, so a fresh deployment
# shows no social entry point until an admin fills one in.
SOCIAL_DEFAULTS: dict = {
    "facebook_url": "",
    "instagram_url": "",
    "x_url": "",
    "discord_url": "",
    "telegram_url": "",
}

_social_cache = _TtlCache()


def invalidate_social_cache() -> None:
    _social_cache.invalidate()


def _load_social_from_db(db) -> dict:
    """读社交主页 JSON；非字符串或非 http(s) 的值一律丢弃回落到空。

    这些值最终会变成页面上的 href，所以读的时候再过一遍协议白名单，而不是
    只信写入时的校验——写入路径不止管理端一条（运维直接改库、旧数据、将来
    的导入脚本），而 `javascript:` 开头的一行就够在页脚上挂一个脚本执行点。
    往严格的方向兜底：不认识的值当作没填。

    Read the social-links JSON; any non-string or non-http(s) value is dropped
    back to empty. These end up as hrefs on the page, so the scheme allowlist is
    re-applied on read rather than trusting write-time validation alone — the
    write path is not only the admin panel (direct DB edits, old rows, future
    import scripts), and one `javascript:` value would hang a script-execution
    point off the footer. Fail closed: anything unrecognised counts as unset.
    """
    data = dict(SOCIAL_DEFAULTS)
    row = db.query(PlatformSetting).filter(PlatformSetting.key == "social").first()
    if row:
        try:
            stored = json.loads(row.value)
            if isinstance(stored, dict):
                for k in SOCIAL_DEFAULTS:
                    if k in stored:
                        data[k] = stored[k]
        except (ValueError, TypeError):
            logger.warning("platform_settings: invalid JSON for social, using defaults")
    for k in SOCIAL_DEFAULTS:
        v = data.get(k)
        if not isinstance(v, str):
            data[k] = ""
            continue
        v = v.strip()
        low = v.lower()
        data[k] = v if (low.startswith("http://") or low.startswith("https://")) else ""
    return data


def get_social_settings(db) -> dict:
    """读取官方社交主页地址（独立缓存）。
    Read the official social links (its own cache)."""
    data = _social_cache.get(db, _load_social_from_db)
    return dict(data)


def save_social_settings(db, data: dict) -> None:
    """写入官方社交主页地址（不提交，调用方 commit 后 invalidate）。
    Write the social links (no commit; caller commits then invalidates)."""
    merged = _load_social_from_db(db)
    merged.update(data)
    set_setting(db, "social", merged)


# ---------- 后端入口列表 / API entry list（2026-11-11） ----------
#
# 前端内置了一组入口（域名、直连、两个 IP，见 frontend/src/api/apiBase.ts）。这里是管理员
# 在后台追加的「新入口」：App / 网页在还能连上的时候定期拉一份记在本地，某个入口被封时就能
# 切到管理员事先加上的新 IP / 新域名——不用发版本、不用热更新。只存 https 基址（无查询串、
# 无结尾斜杠），按管理员排的顺序；前端始终把内置入口接在后面，列表写坏了也丢不了内置的。
# The admin-maintained extra API bases. Clients fetch this while they can still connect and
# keep it locally, so when an entry gets blocked they can move to a new IP / domain the admin
# added beforehand — no release, no hot update. https bases only (no query, no trailing slash),
# in admin order; the client always appends its built-in entries, so a bad list cannot lose them.
API_ENTRIES_MAX = 20
_API_ENTRY_RE = re.compile(
    r"^https://(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)"
    r"(?::[0-9]{1,5})?(?:/[A-Za-z0-9._~-]+)*$"
)


def normalize_api_entry(value) -> str | None:
    """规范化一个入口基址；不合格返回 None。去掉首尾空白与结尾斜杠，只认 https、主机名或
    IPv4、可选端口与路径前缀（如 /_b），不许查询串 / 片段 / 用户名。
    Normalise one API base, or None if invalid: trimmed, trailing slashes dropped; https only,
    hostname or IPv4, optional port and path prefix (e.g. /_b); no query, fragment or userinfo."""
    if not isinstance(value, str):
        return None
    v = value.strip().rstrip("/")
    if not v or len(v) > 200 or not _API_ENTRY_RE.match(v):
        return None
    return v


def normalize_api_entries(values) -> list[str]:
    """逐个规范化、去重（保留第一次出现的位置）、截到上限；不合格的丢弃。
    Normalise each, dedupe keeping first occurrences, cap at the limit; invalid ones dropped."""
    out: list[str] = []
    for item in values if isinstance(values, list) else []:
        v = normalize_api_entry(item)
        if v and v not in out:
            out.append(v)
        if len(out) >= API_ENTRIES_MAX:
            break
    return out


_api_entries_cache = _TtlCache()


def invalidate_api_entries_cache() -> None:
    _api_entries_cache.invalidate()


def _load_api_entries_from_db(db) -> dict:
    """读入口列表；读的时候再过一遍校验（写入路径不止管理端一条，坏值当没填）。
    Read the entry list, re-validated on read (fail closed on anything unrecognised)."""
    row = db.query(PlatformSetting).filter(PlatformSetting.key == "api_entries").first()
    entries: list[str] = []
    if row:
        try:
            stored = json.loads(row.value)
            if isinstance(stored, dict):
                entries = normalize_api_entries(stored.get("entries"))
        except (ValueError, TypeError):
            logger.warning("platform_settings: invalid JSON for api_entries, using empty list")
    return {"entries": entries}


def get_api_entries(db) -> list[str]:
    """读取管理员追加的入口列表（独立缓存）。Read the admin-added entry list (its own cache)."""
    data = _api_entries_cache.get(db, _load_api_entries_from_db)
    return list(data["entries"])


def save_api_entries(db, entries: list[str]) -> None:
    """写入入口列表（不提交，调用方 commit 后 invalidate）。
    Write the entry list (no commit; caller commits then invalidates)."""
    set_setting(db, "api_entries", {"entries": normalize_api_entries(entries)})


# 游客预览（2026-10-09）：开着时，未登录访客打开首页看到的是带锁的仪表盘（价位抹除、
# 点任何操作弹注册），落地页挪到 /intro；关着就是原来的落地页。默认关，上线后由管理员
# 在「运营设置」里打开——部署本身不改变任何访客看到的东西。
# Guest preview (2026-10-09): on, a logged-out visitor's home page is the locked dashboard
# (prices stripped, every action opens sign-up) and the landing page moves to /intro; off,
# the old landing page. Off by default and flipped by an admin in Ops settings — deploying
# changes nothing any visitor sees.
GUEST_PREVIEW_DEFAULTS: dict = {
    "enabled": False,
}

_guest_preview_cache = _TtlCache()


def invalidate_guest_preview_cache() -> None:
    _guest_preview_cache.invalidate()


def _load_guest_preview_from_db(db) -> dict:
    """读游客预览设置；enabled 只认真正的 JSON 布尔，坏值回落默认（关）。
    Read the guest-preview settings; enabled must be a real JSON boolean, anything else
    falls back to the default (off)."""
    data = dict(GUEST_PREVIEW_DEFAULTS)
    row = db.query(PlatformSetting).filter(PlatformSetting.key == "guest_preview").first()
    if row:
        try:
            stored = json.loads(row.value)
            if isinstance(stored, dict) and isinstance(stored.get("enabled"), bool):
                data["enabled"] = stored["enabled"]
        except (ValueError, TypeError):
            logger.warning("platform_settings: invalid JSON for guest_preview, using defaults")
    return data


def get_guest_preview_settings(db) -> dict:
    """读取游客预览设置（独立缓存）。/ Read the guest-preview settings (own cache)."""
    data = _guest_preview_cache.get(db, _load_guest_preview_from_db)
    return dict(data)


def save_guest_preview_settings(db, data: dict) -> None:
    """写入游客预览设置（不提交，调用方 commit 后 invalidate）。
    Write the guest-preview settings (no commit; caller commits then invalidates)."""
    merged = _load_guest_preview_from_db(db)
    merged.update(data)
    set_setting(db, "guest_preview", merged)


# 一次性邮箱闸门默认值。DB 无记录时使用，管理员在后台修改后写入
# PlatformSetting（key="email_gate"）。
#
# 默认开启（disposable_block_enabled=True）：这是产品决定的"硬拒"，新部署
# 就该是拦着的。真出了误伤，后台把开关关掉比发一次版快得多——这也是它做成
# 设置项而不是常量的全部理由。
#
# 两个增补名单都默认为空：内置放行表（email_domains.ALLOW_DOMAINS）和打包
# 快照已经覆盖了绝大多数情况，空列表意味着"没人手工干预过"，排查时一眼能看出
# 当前行为完全来自代码，而不是某次后台误操作。
#
# Disposable-email gate defaults (PlatformSetting key="email_gate"). Blocking is
# on by default — the product decision is a hard reject. Both supplementary lists
# start empty so that an empty value provably means "nobody has hand-tuned this",
# which makes incidents far easier to reason about.
EMAIL_GATE_DEFAULTS: dict = {
    "disposable_block_enabled": True,
    "extra_blocked_domains": [],
    "extra_allowed_domains": [],
}

_email_gate_cache = _TtlCache()


def invalidate_email_gate_cache() -> None:
    _email_gate_cache.invalidate()


def _load_email_gate_from_db(db) -> dict:
    """从 DB 读一次性邮箱闸门设置，缺失的 key 回落到默认值。"""
    data = dict(EMAIL_GATE_DEFAULTS)
    row = db.query(PlatformSetting).filter(PlatformSetting.key == "email_gate").first()
    if row:
        try:
            stored = json.loads(row.value)
            if isinstance(stored, dict):
                for k in EMAIL_GATE_DEFAULTS:
                    if k in stored:
                        data[k] = stored[k]
        except (ValueError, TypeError):
            logger.warning("platform_settings: invalid JSON for email_gate, using defaults")
    # 两个名单在别处会被当序列遍历；存坏了（比如手改数据库写成字符串）不能
    # 让调用方拿到一个会把每个字符当域名的 str。
    # Both lists are iterated by callers; a hand-edited string in the DB must not
    # reach them as a str whose characters would each read as a domain.
    for k in ("extra_blocked_domains", "extra_allowed_domains"):
        if not isinstance(data[k], list):
            logger.warning("platform_settings: email_gate.%s is not a list, using []", k)
            data[k] = []
    return data


def get_email_gate_settings(db) -> dict:
    """读取一次性邮箱闸门设置（独立缓存）。
    Read the disposable-email gate settings (separate cache)."""
    data = _email_gate_cache.get(db, _load_email_gate_from_db)
    return dict(data)


def save_email_gate_settings(db, data: dict) -> None:
    """写入一次性邮箱闸门设置（不提交，调用方 commit 后 invalidate）。
    Write the disposable-email gate settings (no commit; caller commits then
    invalidates cache)."""
    merged = _load_email_gate_from_db(db)
    merged.update(data)
    set_setting(db, "email_gate", merged)
