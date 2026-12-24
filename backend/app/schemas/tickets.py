"""工单 / tickets"""
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, field_validator, model_validator


# ---------- 工单系统 / Ticket System ----------

class _TicketMessage(BaseModel):
    """一条工单消息的正文 + 附图：两者至少有一样（只发一张截图也是一条完整的消息）。
    images 是 POST /tickets/upload-image 返回的对象键，属主校验在路由里做（要知道作者是谁）。
    A ticket message's text plus images; at least one of the two (a lone screenshot is a
    complete message). images are keys returned by POST /tickets/upload-image; the
    ownership check lives in the router, which knows the author.
    每条最多 6 张，前端 TicketImages.tsx 的 MAX_TICKET_IMAGES 与此一致。
    Up to 6 per message, mirrored by MAX_TICKET_IMAGES in the frontend's TicketImages.tsx."""
    body: str = Field(default="", max_length=5000)
    images: list[str] = Field(default_factory=list, max_length=6)

    @field_validator("images")
    @classmethod
    def _images_shape(cls, v: list[str]) -> list[str]:
        if any(len(k) > 200 for k in v):
            raise ValueError("图片键过长 / image key too long")
        return list(dict.fromkeys(v))

    @model_validator(mode="after")
    def _needs_content(self):
        if not self.body.strip() and not self.images:
            raise ValueError("请填写内容或添加图片 / write something or attach an image")
        return self


class TicketCreate(_TicketMessage):
    """用户提交新工单 / submit a new ticket."""
    title: str = Field(min_length=1, max_length=200)
    category: Literal["account", "payment", "claim", "technical", "feature"]
    priority: Literal["low", "normal", "urgent"] = "normal"


class TicketReplyCreate(_TicketMessage):
    """追加回复 / add a reply."""
    reopen: bool = False  # closed 工单重开 / reopen a closed ticket


class TicketReplyOut(BaseModel):
    """单条回复 / one reply."""
    id: str
    authorId: str
    authorEmail: str
    authorRole: str  # "user" | "support" | "admin"
    # 工作人员回复的昵称（用户侧显示「Signal Lab 客服 · 昵称」）；用户本人的回复为 None。
    # Staff nickname (users see "Signal Lab Support · nickname"); None on user replies.
    authorName: str | None = None
    # 内部备注（只有工作人员看得到；用户侧接口根本不返回这种行）。
    # Internal note (staff only; user-facing endpoints never return such rows).
    internal: bool = False
    body: str
    # 附图的签名 URL（会过期，别存）。列表预览不签，只给 imageCount。
    # Signed image URLs (they expire; don't persist). List previews skip signing and
    # carry only imageCount.
    images: list[str] = []
    imageCount: int = 0
    createdAt: datetime


class TicketOut(BaseModel):
    """工单详情（含全部回复）/ ticket detail with all replies."""
    id: str
    userId: str
    userEmail: str
    title: str
    category: str
    priority: str
    status: str
    createdAt: datetime
    updatedAt: datetime
    replies: list[TicketReplyOut]
    # 指派（rev 41）：只在工作人员视角下填，用户侧恒为 None。
    # Assignment (rev 41): filled for staff viewers only; always None for users.
    assigneeId: str | None = None
    assigneeName: str | None = None
    # 提交人昵称（2026-10-28，工作人员视角，快捷回复的 {nickname} 变量用）；用户侧恒为 None。
    # Submitter's nickname (2026-10-28, staff view, for the {nickname} template variable); None for users.
    userNickname: str | None = None


class TicketListItem(BaseModel):
    """工单列表项（含最新一条回复预览）/ ticket list row with latest-reply preview."""
    id: str
    userEmail: str = ""
    title: str
    category: str
    priority: str
    status: str
    updatedAt: datetime
    latestReply: TicketReplyOut | None = None
    userId: str | None = None
    assigneeId: str | None = None
    assigneeName: str | None = None


class AdminTicketUpdate(BaseModel):
    """工作人员修改工单属性（客服与管理员都可以）。2026-10-28 起还能改分类与标题——用户常把
    申领开成「账号」、标题写成「你好」，改对了列表筛选和统计才准。
    Staff update ticket properties (support and admins). Since 2026-10-28 also the category
    and title — users often file a claim as "account" or title it "hi"; fixing them keeps the
    filters and counts right."""
    status: Literal["open", "in_progress", "closed"] | None = None
    priority: Literal["low", "normal", "urgent"] | None = None
    category: Literal["account", "payment", "claim", "technical", "feature", "follow_up"] | None = None
    title: str | None = Field(default=None, min_length=1, max_length=200)


class AdminTicketReplyCreate(TicketReplyCreate):
    """管理员回复（可附带改 status/priority）/ admin reply, optionally
    with status/priority changes."""
    status: Literal["open", "in_progress", "closed"] | None = None
    priority: Literal["low", "normal", "urgent"] | None = None
    # 内部备注（rev 41）：不通知用户、用户侧永不返回 / internal note: never shown to the user
    internal: bool = False


class AdminTicketAssign(BaseModel):
    """工单指派（rev 41）：admin 可指派给任一在岗工作人员或清空；客服只能认领给自己 / 放弃自己的。
    Ticket assignment: admins assign to any on-duty staff member (or clear);
    support agents may only claim for themselves or release their own."""
    assigneeId: str | None = None
