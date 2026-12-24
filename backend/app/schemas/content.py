"""平台策略介绍、公告、站内通知 / strategy write-ups, announcements, notifications"""
import re
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, field_validator, model_validator

from app.services.rich_text import MAX_RICH_LEN, sanitize_rich_html


# ---------- 平台策略介绍 / Platform strategy write-ups ----------
# 管理员手工维护的内容型数据，用户端只读。刻意不含胜率、盈亏比等业绩数字：
# 真实战绩的唯一来源是 signals 表的 result 判定（services/signal_resolution.py），
# 这里只描述策略的设计特征（适用行情、持仓时长、风险回报比设计、所用指标）。
# Admin-authored content, read-only for users. Deliberately carries no win-rate
# or profit-factor figures: the only source of real performance is the signals
# table's result adjudication (services/signal_resolution.py). This describes
# design characteristics only (market regime, holding time, R:R design, indicators).


class PlatformStrategyBlock(BaseModel):
    """详细说明的一个内容块。管理员逐块添加、排序，前端按顺序渲染。

    为什么用结构化块而不是一段长文本：一整块纯文本在页面上会挤成一团，而支持
    Markdown/HTML 又要引入解析器和随之而来的注入面。分块把排版表达力限制在四
    种已知类型内，渲染时不需要解析任何标记语言。（公告 2026-09-21 换成了富文本，
    见下面的 AnnouncementBlock：那边的正文每次都要重排，分块成了负担，注入面
    改由两端的白名单收口。策略介绍结构固定，仍然是分块合适。）

    text 字段的含义随 kind 而变：
      heading   小标题，单行
      paragraph 正文段落
      list      要点列表，每行一条（前端按换行切分）
      image     图注，可留空；图片本体在 imageUrl

    One block of the long description. Admins add and order blocks; the client
    renders them in sequence.

    Why structured blocks instead of one long string: a single text blob reads as
    an undifferentiated wall, while supporting Markdown/HTML would mean shipping
    a parser and its injection surface. Blocks keep layout expressiveness inside
    four known types, so rendering parses no markup at all. (Announcements moved
    to rich text on 2026-09-21 — see AnnouncementBlock below: that body is
    retypeset for every post, which made blocks a chore, and the injection surface
    is closed off by a whitelist at both ends instead. A strategy write-up has a
    fixed structure, so blocks still fit here.)

    The meaning of `text` depends on `kind`:
      heading   a single-line subheading
      paragraph a body paragraph
      list      bullet points, one per line (the client splits on newlines)
      image     an optional caption; the image itself is in imageUrl

    2026-10-12 起新内容改成第五种：kind == "rich"，整篇说明是一段受限 HTML，与公告
    同一个富文本框、同一份白名单（services/rich_text）。管理员要的是「整段粘贴，
    再选中改格式」，逐块点「+ 段落」太费事。前四种保留只为读：旧条目照常显示，
    管理员在新编辑框里改一个字、保存，就并成一块 rich。

    From 2026-10-12 new content takes a fifth kind, "rich": the whole write-up is
    restricted HTML from the same rich-text box and whitelist as announcements
    (services/rich_text). Admins wanted to paste a whole passage and restyle it,
    not press "+ paragraph" per block. The four older kinds stay for reading; one
    edit and save in the new box collapses an entry into a single rich block.
    """

    kind: Literal["heading", "paragraph", "list", "image", "rich"] = "paragraph"
    # rich 块装整篇说明，上限随 MAX_RICH_LEN；旧块型实际远达不到。
    # A rich block holds the whole write-up, so the cap follows MAX_RICH_LEN.
    textZh: str = Field(default="", max_length=MAX_RICH_LEN)
    textEn: str = Field(default="", max_length=MAX_RICH_LEN)
    # 仅 kind == "image" 使用 / used only when kind == "image"
    imageUrl: str = Field(default="", max_length=500)

    # 富文本过白名单：入库前（PUT 的请求体）与出库时（读回来构造本模型）都会走到这里，
    # 清洗是幂等的，重复一遍无害，库里任何来路的旧行也一并兜住。
    # Whitelist rich text. Runs on the way in (the PUT body) and on the way out
    # (rebuilding this model from storage); sanitising is idempotent, so the second
    # pass is harmless and also covers rows that reached storage by another path.
    @model_validator(mode="after")
    def _clean_rich(self) -> "PlatformStrategyBlock":
        if self.kind == "rich":
            self.textZh = sanitize_rich_html(self.textZh)
            self.textEn = sanitize_rich_html(self.textEn)
        return self


class PlatformStrategyOut(BaseModel):
    """单条平台策略介绍 / one platform strategy write-up."""

    id: str = Field(min_length=1, max_length=64)
    # 展示顺序，用户端按升序排列 / display order, ascending on the client
    order: int = Field(default=0, ge=0, le=9_999)
    # 是否对用户可见：草稿状态下 admin 可先存后发
    # Visible to users; lets admins save a draft before publishing
    published: bool = Field(default=True)
    nameZh: str = Field(default="", max_length=80)
    nameEn: str = Field(default="", max_length=80)
    # 一句话简介 / one-line summary
    summaryZh: str = Field(default="", max_length=300)
    summaryEn: str = Field(default="", max_length=300)
    # 详细说明：结构化内容块，按顺序渲染。
    # detailZh/detailEn 是本功能第一版的单段纯文本字段，已被 blocks 取代。保留
    # 它们是为了不丢已录入的内容——库里存的是 JSON，旧记录没有 blocks 键，读出来
    # blocks 为空；详情页在 blocks 为空时回落渲染 detail 文本。新内容一律写 blocks。
    # Long description: structured blocks, rendered in order.
    # detailZh/detailEn were the first version's single-blob fields, now
    # superseded by blocks. They stay so already-entered copy isn't lost: rows are
    # stored as JSON, older ones have no blocks key and read back empty, and the
    # detail page falls back to rendering the detail text when blocks is empty.
    # New content always goes into blocks.
    blocks: list[PlatformStrategyBlock] = Field(default_factory=list, max_length=60)
    detailZh: str = Field(default="", max_length=8_000)
    detailEn: str = Field(default="", max_length=8_000)
    # 适用品种，自由文本标签（如 XAUUSD、主要货币对）
    # Applicable symbols as free-text tags (e.g. XAUUSD, majors)
    symbols: list[str] = Field(default_factory=list, max_length=20)
    # 所用技术指标标签（如 EMA(50)、RSI(14)）/ indicator tags
    indicators: list[str] = Field(default_factory=list, max_length=20)
    # 适用周期（如 M15、H1）/ timeframes
    timeframes: list[str] = Field(default_factory=list, max_length=10)
    # ---- 策略特征（方案 B：描述设计，不承诺业绩）----
    # ---- Design characteristics (describe the design, promise no performance) ----
    # 适用行情，自由文本（如"趋势行情"/"区间震荡"）/ market regime
    marketRegimeZh: str = Field(default="", max_length=120)
    marketRegimeEn: str = Field(default="", max_length=120)
    # 典型持仓时长（如"4–12 小时"）/ typical holding time
    holdingTimeZh: str = Field(default="", max_length=120)
    holdingTimeEn: str = Field(default="", max_length=120)
    # 风险回报比设计值，是策略参数而非业绩承诺（如"1:2"）
    # Designed risk:reward — a strategy parameter, not a performance claim
    riskReward: str = Field(default="", max_length=40)
    # 示意图 URL，空则不展示 / illustration URL; empty hides the image
    imageUrl: str = Field(default="", max_length=500)


class PlatformStrategyListOut(BaseModel):
    """平台策略介绍清单 / the platform strategy list."""

    items: list[PlatformStrategyOut] = Field(default_factory=list, max_length=50)


# ---------- 公告 / Announcements ----------


class AnnouncementBlock(BaseModel):
    """公告正文的一块。

    2026-09-21 起新内容只有一种形态：kind == "rich"，textZh / textEn 里是一段
    受限 HTML（后台那个富文本框的产物，白名单见 services/rich_text）。前四种
    kind 是这之前的分块模型，保留只为**读**：库里已经存着的公告不该因为换了编辑器
    就变成空白页，管理员下次打开那条公告、保存一次，就自动并成一块 rich。

    为什么不新开两列存正文：blocks 本来就是一列 JSON，rich 只是它的第五种块型，
    加列意味着一次迁移 + schema_rev，而这次改动并不需要新的查询维度。

    One block of an announcement body.

    From 2026-09-21 new content has exactly one shape: kind == "rich", with
    restricted HTML in textZh / textEn (what the admin's rich-text box produces;
    the whitelist lives in services/rich_text). The other four kinds are the older
    block model, kept for *reading*: rows already in the database must not turn
    into blank pages because the editor changed, and the next time an admin opens
    and saves one it collapses into a single rich block.

    Why not two new columns for the body: blocks is already one JSON column and
    rich is simply its fifth kind. A column would mean a migration plus a
    schema_rev bump for a change that needs no new query dimension.
    """

    kind: Literal["heading", "paragraph", "list", "image", "rich"] = "paragraph"
    # rich 块整篇正文都在这里，所以上限按 rich_text.MAX_RICH_LEN 走；旧块型实际
    # 远达不到。/ A rich block holds the whole body, so the cap follows
    # rich_text.MAX_RICH_LEN; the legacy kinds never come close.
    textZh: str = Field(default="", max_length=MAX_RICH_LEN)
    textEn: str = Field(default="", max_length=MAX_RICH_LEN)
    # 仅 kind == "image" 使用 / used only when kind == "image"
    imageUrl: str = Field(default="", max_length=500)


class AnnouncementIn(BaseModel):
    """管理员新建 / 修改公告的请求体 / admin create-or-update payload."""

    titleZh: str = Field(default="", max_length=120)
    titleEn: str = Field(default="", max_length=120)
    summaryZh: str = Field(default="", max_length=300)
    summaryEn: str = Field(default="", max_length=300)
    blocks: list[AnnouncementBlock] = Field(default_factory=list, max_length=60)
    coverImageUrl: str = Field(default="", max_length=500)
    pinned: bool = False
    published: bool = False
    # 弹窗展示：发布后给用户弹一张整图卡片。没有封面图就没有弹窗——弹窗主体就是
    # 那张图，所以这里直接把"勾了但没图"归一成 False，而不是留给取弹窗的查询去
    # 兜底：让库里的值自己就是真话，管理页重新打开时看到的开关才与实际行为一致。
    # Show as a popup after publishing. No cover image, no popup — the image *is*
    # the popup — so "ticked without an image" is normalised to False right here
    # instead of being filtered out later by the query: the stored value stays
    # truthful, and the toggle the admin sees on reopening matches reality.
    popup: bool = False
    # 发布时是否给开启了推送的用户发一条 Web Push；只在本次请求把 published 由
    # false 翻到 true 时生效，编辑已发布的公告不会再推。
    # Whether to Web Push subscribed users on publish; only acts when this request
    # flips published from false to true, never on edits of an already-published one.
    notify: bool = False

    @field_validator("coverImageUrl")
    @classmethod
    def _cover_http_only(cls, v: str) -> str:
        v = (v or "").strip()
        if v and not re.match(r"^https?://", v, re.IGNORECASE):
            raise ValueError("图片地址必须以 http(s):// 开头 / image URL must start with http(s)://")
        return v

    # 富文本在**入库前**过白名单，而不是渲染时再说。前端渲染侧同样按白名单解析
    # （utils/richText），但那道只保护正常路径上的浏览器；库里存什么由这里定，
    # 直接打 API 的请求也逃不掉。
    # Rich text is whitelisted on the way *in*, not at render time. The client
    # parses against the same whitelist (utils/richText), but that only protects
    # browsers on the normal path; what lands in the database is decided here, so
    # a request straight at the API gets the same treatment.
    @field_validator("blocks")
    @classmethod
    def _clean_rich_blocks(cls, blocks: list[AnnouncementBlock]) -> list[AnnouncementBlock]:
        for b in blocks:
            if b.kind == "rich":
                b.textZh = sanitize_rich_html(b.textZh)
                b.textEn = sanitize_rich_html(b.textEn)
        return blocks

    @model_validator(mode="after")
    def _popup_needs_cover(self) -> "AnnouncementIn":
        if self.popup and not self.coverImageUrl:
            self.popup = False
        return self


class AnnouncementOut(BaseModel):
    """公告（用户端与管理端共用；read 只对用户端有意义）。
    One announcement (shared by both sides; `read` is meaningful to users only)."""

    id: str
    titleZh: str
    titleEn: str
    summaryZh: str
    summaryEn: str
    blocks: list[AnnouncementBlock]
    coverImageUrl: str
    pinned: bool
    published: bool
    popup: bool = False
    publishedAt: datetime | None
    createdAt: datetime
    updatedAt: datetime
    read: bool = True


class AnnouncementListOut(BaseModel):
    """公告清单 + 未读数 / list plus unread count."""

    items: list[AnnouncementOut]
    unreadCount: int = 0
    total: int = 0


class AnnouncementPopupOut(BaseModel):
    """当前该弹的那条公告；没有就整个响应为 null。
    只带渲染弹窗要用的字段——弹窗里除了图就是标题，正文块留给详情页。
    The one announcement to pop right now, or a null response. Carries only what
    the modal renders (image plus title); the body blocks belong to the detail page."""

    id: str
    titleZh: str
    titleEn: str
    coverImageUrl: str


# ---------- 站内通知 / in-app notifications ----------


class NotificationFeedItem(BaseModel):
    """一条站内通知。title 不在这里——前端按 kind 取 i18n 文案，见
    models.UserNotification 的说明。
    One in-app notification. No title field: the frontend renders it from `kind`
    via i18n (see models.UserNotification)."""

    id: str
    kind: str
    text: str
    link: str
    read: bool
    createdAt: datetime


class NotificationFeedOut(BaseModel):
    items: list[NotificationFeedItem]
    unreadCount: int = 0


class ReadAllOut(BaseModel):
    """一键已读的结果：分别报公告与站内通知各清掉了多少条。
    Mark-all-read result, counted separately for announcements and notifications."""

    announcements: int = 0
    notifications: int = 0


class TranslateIn(BaseModel):
    """管理员一键翻译：一批文本按顺序译为目标语言。
    Admin one-click translation: a batch of strings translated in order."""

    texts: list[str] = Field(min_length=1, max_length=80)
    target: Literal["en", "zh"] = "en"

    @field_validator("texts")
    @classmethod
    def _cap_each(cls, v: list[str]) -> list[str]:
        if any(len(t) > 4000 for t in v):
            raise ValueError("单段文本不能超过 4000 字 / each text must be 4000 chars or fewer")
        return v


class TranslateOut(BaseModel):
    texts: list[str]
