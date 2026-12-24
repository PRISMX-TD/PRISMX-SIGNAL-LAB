"""主键、时间、公开标识 / ids, timestamps, public ids"""
import secrets
import uuid
from datetime import datetime, timezone


def _uuid() -> str:
    return str(uuid.uuid4())


def _now() -> datetime:
    return datetime.now(timezone.utc)


# 公开主页标识：10 位随机串，字符集去掉易混的 0/o/1/l。与 user_id 无关、不可
# 枚举，是榜面上「点名字进主页」唯一下发给用户端的身份标识（设计 §4.3 的
# 「不下发 user_id」契约不变）。32^10 ≈ 1e15，撞键概率可忽略，但列上仍有唯一约束兜底。
# Public profile id: 10 random chars from an alphabet without the confusable
# 0/o/1/l. Unrelated to user_id and not enumerable — the only identity token
# the user-facing board rows carry for "click a name to open a profile" (the
# §4.3 "no user_id" contract stands). 32^10 ≈ 1e15 makes collisions negligible;
# the unique constraint on the column is the backstop.
PUBLIC_ID_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789"


def new_public_id() -> str:
    return "".join(secrets.choice(PUBLIC_ID_ALPHABET) for _ in range(10))
