"""几个分区共用的格式和校验 / shared patterns and validators"""
import re


# 共用校验规则 / shared validation rules
# 品种：大写字母/数字/点，长度 1-20（含券商后缀）/ symbol: upper-alnum + dot
SYMBOL_PATTERN = r"^[A-Za-z0-9._-]{1,20}$"
# 券商后缀：可空，仅限有限字符集 / broker suffix: optional, limited charset
SUFFIX_PATTERN = r"^[A-Za-z0-9._-]{0,10}$"
# MT5 登录号：纯数字 / MT5 login: digits only
LOGIN_PATTERN = r"^[0-9]{1,20}$"

# 密码的真实长度上限，单位是**字节**不是字符：bcrypt 只看前 72 字节（见
# core/security._to_72），后面的被静默丢弃，于是两个只在第 73 字节之后不同的密码
# 在登录时完全等价。原来只有 max_length=128（按字符算），而 UTF-8 下一个汉字占
# 3 字节 —— 24 个汉字就到顶，用户以为"密码越长越安全"，其实后面全白打。
#
# 只在**设置密码**的入口卡（注册、重置，以及账户设置里的改密码——见
# routers/account.ChangePasswordRequest），登录的 AuthRequest 保持 128 字符不动：
# 存量里可能已经有超过 72 字节的密码，在登录侧收紧会把这些人直接挡在门外，而
# bcrypt 本来就能用前 72 字节验通他们。
#
# 不改哈希方式（例如先 SHA-256 预哈希再 bcrypt）：那能真正支持任意长度，但要给
# 存量哈希做迁移，是另一件事，不该混在一次口径对齐里。
#
# The real password limit, in *bytes* rather than characters: bcrypt reads only
# the first 72 (see core/security._to_72) and silently drops the rest, so two
# passwords differing only past byte 73 are the same password at login. The old
# max_length=128 counted characters, and a CJK character is 3 bytes in UTF-8 — 24
# of them reach the cap, and everything the user types after that does nothing.
#
# Enforced only where a password is *set* (register, reset). Login's AuthRequest
# keeps its 128 characters: existing accounts may already have passwords longer
# than 72 bytes, and tightening the login side would lock those people out of an
# account bcrypt still authenticates from its first 72 bytes.
#
# The hashing itself is left alone (e.g. SHA-256 pre-hashing before bcrypt would
# genuinely support any length): that needs a migration plan for existing hashes
# and doesn't belong in a consistency fix.
MAX_PASSWORD_BYTES = 72


def _validate_password_bytes(v: str) -> str:
    used = len(v.encode("utf-8"))
    if used > MAX_PASSWORD_BYTES:
        raise ValueError(
            f"密码过长：按 UTF-8 编码为 {used} 字节，上限 {MAX_PASSWORD_BYTES} 字节"
            f"（英文数字每个 1 字节，中文每个 3 字节）。超出部分不会生效，请改短一些。"
            f" / Password too long: {used} bytes in UTF-8, limit {MAX_PASSWORD_BYTES}"
            " (1 byte per ASCII character, 3 per CJK character). The excess would be"
            " ignored, so please shorten it."
        )
    return v


def _normalize_symbol(v: str) -> str:
    """统一大写、去空白，并按 SYMBOL_PATTERN 校验。
    Upper-case, strip, and validate against SYMBOL_PATTERN."""
    s = v.strip().upper()
    if not re.fullmatch(SYMBOL_PATTERN, s):
        raise ValueError(f"非法品种代码 {v} / invalid symbol code")
    return s
