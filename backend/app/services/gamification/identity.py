"""榜单/成就展示身份：打码与保留词（设计 §4.3）。前端不做打码，全部后端算好下发。"""
import re
import unicodedata

RESERVED_WORDS = (
    "prismx", "signallab", "makecapital", "官方", "客服", "运营", "管理员", "admin",
    "administrator", "staff", "support", "official", "系统",
    "運營", "管理員", "系統", "官网", "官網", "客服中心",
)
# 长得像的字母归成同一个：西里尔 / 希腊字母、当字母用的数字和符号；i、l、1、| 看起来一样，都归成 l。
# Look-alikes folded together: Cyrillic / Greek letters, digits and symbols used as letters; i, l, 1
# and | read the same and all become l.
_LOOKALIKE = str.maketrans({
    **dict(zip("авекмнорстухіїѕјԁոӏгпьё", "abekmhopctyxiisjdnlrnbe")),
    **dict(zip("αβεηικνορτυχμσω", "abenikvoptuxmow")),
    **dict(zip("013457@$!|ıøđł", "oleastaslliodl")),
})

# 昵称里不许出现的「引流」形态（§1.17）：网址、@账号、6 位以上连续数字（QQ/手机号/MT5 号）。
# 都在 nickname_key 归一之后匹配，所以全角、大小写、插空格都绕不过去。
# Promo-style content barred from nicknames (§1.17): URLs, @handles and 6+ digit
# runs (QQ / phone / MT5 numbers). Matched on the nickname_key form, so
# full-width, case and inserted spaces don't get around it.
_URL_RE = re.compile(
    r"https?:|www\.|t\.me/|[a-z0-9-]+\.(com|net|org|io|cc|cn|top|xyz|vip|link|ly)\b")
_HANDLE_RE = re.compile(r"@\w")
_DIGIT_RUN_RE = re.compile(r"\d{6,}")


def mask_name(name: str) -> str:
    name = (name or "").strip()
    if len(name) <= 2:
        return "**"
    return name[0] + "***" + name[-1]   # 固定 3 星，不泄露长度


def mask_account(login) -> str:
    """交易账户号的展示口径：只露后 3 位，其余换成 `*`（12345678 → *****678）。

    榜单（常设榜与比赛榜）、公开主页、代理名单上别人的账户号都走这里；真实账户号
    只在「这行就是观众自己」或管理端 reveal 两种情况下出现。2026-10-08 由「中间两位
    打码」收紧为只露后 3 位（设计 §1.9）。长度不藏——用户能一眼核对自己的号有几位；
    短号至少盖住 2 位，露出位数随之减少。

    Display form for a trading account number: only the last three characters
    stay, the rest become `*` (12345678 → *****678). Used for other people's
    numbers on boards, public profiles and agent lists; the real number appears
    only for the viewer's own row or on the admin reveal path. Tightened from
    "middle two masked" on 2026-10-08 (design §1.9). Length is not hidden; short
    numbers still hide at least two characters.
    """
    s = str(login or "").strip()
    n = len(s)
    if n <= 2:
        return "**"
    shown = min(3, n - 2)
    return "*" * (n - shown) + s[-shown:]


def display_name(nickname, email) -> str:
    """展示名：昵称原样。没设昵称的（存量老账号）退回打码后的邮箱前缀。

    昵称是用户自己挑的公开名号，榜单/主页上就是给人看的，不再按开关打码
    （2026-09-19：「榜单完整展示昵称」开关随之下线，藏的东西换成了账户号，
    见 `mask_account`）。邮箱不是用户挑的、还是登录凭据的一半，所以那条
    回落路径永远打码。
    Display name: the nickname as typed. Accounts without one (legacy) fall back
    to a masked email local part. The nickname is a public handle the user chose,
    so boards and profiles show it as-is — the per-user masking switch is gone as
    of 2026-09-19 and what's hidden now is the account number (see mask_account).
    An email is neither chosen for display nor safe to show (half a credential),
    so that fallback stays masked.
    """
    if nickname:
        return nickname
    local = (email or "").split("@")[0]
    return mask_name(local)             # 邮箱是登录凭据的一半：永远打码


# Unicode 的 Default_Ignorable_Code_Point（DerivedCoreProperties.txt）：渲染时不显示的码位。
# 只按 Cc/Cf 分类去不够——U+034F 组合字形连接符、U+FE00–FE0F 变体选择符属于 Mn，韩文填充符
# U+115F/U+1160/U+3164/U+FFA0 属于 Lo，它们同样看不见，却能把「admin」拆开、给别人的昵称加一个
# 看不见的尾巴冒名（2026-10-26 审计）。表里与 Cf 重叠的部分无妨。
# Unicode Default_Ignorable_Code_Point ranges. Cc/Cf alone missed the Mn joiner /
# variation selectors and the Lo Hangul fillers, which are just as invisible and split
# reserved words or clone someone's nickname (2026-10-26 audit). Overlap with Cf is harmless.
_DEFAULT_IGNORABLE = (
    (0x00AD, 0x00AD), (0x034F, 0x034F), (0x061C, 0x061C), (0x115F, 0x1160),
    (0x17B4, 0x17B5), (0x180B, 0x180F), (0x200B, 0x200F), (0x202A, 0x202E),
    (0x2060, 0x206F), (0x3164, 0x3164), (0xFE00, 0xFE0F), (0xFEFF, 0xFEFF),
    (0xFFA0, 0xFFA0), (0xFFF0, 0xFFF8), (0x1BCA0, 0x1BCA3), (0x1D173, 0x1D17A),
    (0xE0000, 0xE0FFF),
)


def _ignorable(ch: str) -> bool:
    cp = ord(ch)
    return any(lo <= cp <= hi for lo, hi in _DEFAULT_IGNORABLE)


def strip_invisible(nick: str) -> str:
    """去掉 Unicode 控制符（Cc）、格式符（Cf，含零宽字符和双向覆盖 U+202A–202E /
    U+2066–2069）以及其余「默认可忽略」码位（见 _DEFAULT_IGNORABLE）。这些字符看不见，
    却能把「prismx」拆开躲过保留词、或把榜单行的文字方向倒过来。Drops Cc/Cf characters
    (zero-width and bidi overrides included) and every other Default_Ignorable_Code_Point:
    invisible, yet they split reserved words or flip a row's text."""
    return "".join(ch for ch in (nick or "")
                   if unicodedata.category(ch) not in ("Cc", "Cf") and not _ignorable(ch))


def nickname_key(nick: str) -> str:
    """昵称的重名比较口径：去不可见字符 + NFKC 归一 + 去掉所有空白 + 转小写。

    存进 users.nickname_key 并加唯一索引，展示仍用用户原样输入的 nickname。
    与保留词 / 引流检查共用同一套归一，免得出现「同一个名字在保留词那关算撞、在重名
    这关算不撞」的两套口径——归一分叉是这类校验最典型的裂缝。

    Comparison form for nickname uniqueness: invisible characters dropped, NFKC,
    whitespace stripped, lowercased. Stored in users.nickname_key under a unique
    index while the display value stays exactly as the user typed it. Shared with
    the reserved-word and promo checks so they never normalize differently.
    """
    # NFKC 之后再去一次：U+3164 / U+FFA0 归一后变成 U+1160，同样看不见。
    # Strip again after NFKC: U+3164 / U+FFA0 normalise to U+1160, still invisible.
    return "".join(strip_invisible(unicodedata.normalize("NFKC", strip_invisible(nick))).lower().split())


def _skeleton(key: str) -> str:
    """只剩「看起来是什么字」：去重音、形近字归一、去标点。只用来比保留词，不存库。
    What the text looks like: accents dropped, look-alikes folded, punctuation removed. Only for the
    reserved-word check, never stored."""
    s = "".join(c for c in unicodedata.normalize("NFKD", key) if not unicodedata.combining(c))
    s = "".join(c for c in s.lower().translate(_LOOKALIKE) if c.isalnum())
    return s.replace("i", "l").replace("rn", "m").replace("vv", "w")


_RESERVED_SKELETONS = tuple(_skeleton(w) for w in RESERVED_WORDS)


def nickname_reserved(nick: str) -> bool:
    key = nickname_key(nick)
    if any(w in key for w in RESERVED_WORDS):
        return True
    look = _skeleton(key)
    return any(w in look for w in _RESERVED_SKELETONS)


def nickname_forbidden(nick: str) -> bool:
    """网址、@账号、≥6 位连续数字（§1.17）。Promo content: URL, @handle, 6+ digits."""
    key = nickname_key(nick)
    return bool(_URL_RE.search(key) or _HANDLE_RE.search(key) or _DIGIT_RUN_RE.search(key))
