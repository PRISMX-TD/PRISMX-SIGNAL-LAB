"""幸运轮盘 / lucky wheel"""
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field


# ---------- 幸运轮盘（rev 45，rev 46 改多期）/ lucky wheel (multi-round since rev 46) ----------

class LuckyRoundIn(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    # 英文名，可空（空 = 非中文界面也显示 name）/ English name, optional (empty = name everywhere)
    nameEn: str | None = Field(default=None, max_length=60)
    startsAt: datetime
    endsAt: datetime
    mode: Literal["qty", "prob"]


class LuckyRoundPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=40)
    # None = 不改；"" = 清空 / None = unchanged; "" = clear
    nameEn: str | None = Field(default=None, max_length=60)
    startsAt: datetime | None = None
    endsAt: datetime | None = None


class LuckyVisibleIn(BaseModel):
    visible: bool


class LuckySpinIn(BaseModel):
    requestId: str = Field(min_length=8, max_length=64)
    roundId: str = Field(min_length=1, max_length=64)


class LuckyPrizeIn(BaseModel):
    id: str | None = None
    name: str = Field(min_length=1, max_length=40)
    description: str | None = Field(default=None, max_length=300)
    # 英文版，可空（空 = 非中文界面也显示中文那一份）/ English copies, optional (empty = the Chinese one)
    nameEn: str | None = Field(default=None, max_length=60)
    descriptionEn: str | None = Field(default=None, max_length=400)
    imageUrl: str | None = Field(default=None, max_length=500)
    color: str | None = Field(default=None, pattern=r"^#[0-9a-fA-F]{6}$")
    kind: Literal["pro_days", "none", "retry", "custom"]
    proDays: int | None = Field(default=None, ge=1, le=3650)
    # 百分比，两位小数；落库换成万分比。prob 模式必填，qty 模式忽略（存 0）。
    # percent with two decimals, stored as basis points; required in prob mode, ignored in qty mode.
    probPct: float | None = Field(default=None, ge=0, le=100)
    # 份数：qty 模式必填；prob 模式可空（= 不限）/ quantity: required in qty mode, optional (= unlimited) in prob
    stock: int | None = Field(default=None, ge=0, le=1_000_000)
    claimMode: Literal["form", "ticket"] | None = None
    claimHint: str | None = Field(default=None, max_length=200)
    claimHintEn: str | None = Field(default=None, max_length=300)


class LuckyPrizesIn(BaseModel):
    mode: Literal["qty", "prob"]
    # 格数 2–12 由 odds.validate 报中文错；这里只挡离谱的请求体 / 2–12 is checked by odds.validate
    prizes: list[LuckyPrizeIn] = Field(max_length=50)


class LuckyTierIn(BaseModel):
    fromRank: int = Field(ge=1, le=1000)
    toRank: int = Field(ge=1, le=1000)
    count: int = Field(ge=1, le=100)


class LuckyRankSourceIn(BaseModel):
    type: Literal["comp", "board"]
    compId: str | None = None
    board: Literal["return_pct", "win_rate"] | None = None
    period: str | None = Field(default=None, max_length=16)
    tiers: list[LuckyTierIn] = Field(min_length=1, max_length=20)


class LuckyIssueItemIn(BaseModel):
    userId: str
    count: int = Field(ge=1, le=100)
    source: Literal["manual", "comp_rank", "board_rank"]
    sourceRef: str | None = Field(default=None, max_length=80)
    rank: int | None = None


class LuckyIssueIn(BaseModel):
    roundId: str = Field(min_length=1, max_length=64)
    reason: str = Field(min_length=1, max_length=80)
    requestId: str = Field(min_length=8, max_length=64)
    items: list[LuckyIssueItemIn] = Field(min_length=1, max_length=2000)


class LuckyRevokeIn(BaseModel):
    roundId: str = Field(min_length=1, max_length=64)
    batchId: str | None = None
    userId: str | None = None


class LuckyClaimInfoIn(BaseModel):
    text: str = Field(min_length=1, max_length=1000)


class LuckyHandleIn(BaseModel):
    note: str = Field(default="", max_length=200)
