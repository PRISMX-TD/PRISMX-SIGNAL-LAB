"""点击统计、报名页信息、管理端的链接增删改 / clicks, offers, and admin link CRUD"""
import json
from datetime import datetime, timezone
from typing import Literal

from fastapi import Depends, HTTPException, Query, Request, Response
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.database import get_db
from app.core.rate_limit import limiter
from app.models import Competition, InviteLink, InviteLinkAgent, User
from app.schemas import (
    AdminLinkOwnerUpdate, InviteClickRequest, InviteLinkCreate, InviteLinkOut, InviteLinkUpdate,
)
from app.services.audit import log_change as _log_change
from app.services.deps import require_admin
from app.services.open_account import MSG_COMP_LINK_OPEN_URL, normalize_agent_open_url
from .common import _audit_value, admin_router, new_unique_code, offer_days, record_click, router
from .agents import _link_outs
from .tree import admin_set_link_owner


def _clean_channel(raw: str | None) -> str | None:
    """渠道标签去首尾空白，空白存 NULL——统计按渠道汇总时不会多出一个「空」渠道。
    Trim the channel tag; blank stores NULL so per-channel stats get no "empty" bucket."""
    ch = (raw or "").strip()
    return ch or None


def _set_open_account_url(link: InviteLink, raw: str | None) -> None:
    """管理端与代理自助共用：校验后写入，空则清除。比赛推广链接不许设（它们用比赛自己的
    开户链接），但清空对它们是无害的 no-op，照放行。两边谁后写谁算。
    Shared by admin and agent self-service: validate, then store (blank clears).
    Competition promo links can't carry one (they use the competition's), though
    clearing is a harmless no-op. Last write wins between the two callers."""
    url = normalize_agent_open_url(raw)
    if url is not None and link.competition_id:
        raise HTTPException(status_code=400, detail=MSG_COMP_LINK_OPEN_URL)
    link.open_account_url = url


@router.post("/click", status_code=204)
@limiter.limit(settings.RATE_LIMIT_INVITE_CLICK)
def click(request: Request, req: InviteClickRequest, db: Session = Depends(get_db)):
    """公开打点：一律 204，不区分 code 是否存在（防枚举探测）。"""
    record_click(db, req.code)
    return Response(status_code=204)


@router.get("/offer")
@limiter.limit(settings.RATE_LIMIT_INVITE_CLICK)
def offer(
    request: Request,
    code: str = Query(min_length=1, max_length=32),
    db: Session = Depends(get_db),
):
    """公开查询：这个 ref 码此刻能带来几天 PRO 试用；不带则 trialDays 为 null。

    为什么它存在：注册前就告诉访客有这份权益，是这条链路上最强的转化钩子；藏
    到注册之后等于没有。落地页与注册页据此选择文案。

    **这是对 /invite/click「一律 204、不给任何 code 存活信号」那条防枚举原则的
    一次有意放宽**，不是漏写。别把它改回不可区分——那会让上面两个页面无法在
    注册前说任何话，功能就没了。放宽的边界收得很窄，请一并保持：

    ① 「码不存在」「码已停用」「码没开送试用」返回**完全相同**的 null，因此现有
       那些不发试用的合作链接仍然完全不可探测；能被探出来的只有正在对外宣传送
       礼的那批码，而那本来就是主动广而告之的东西。
    ② 不返回 label，不返回 is_active——合作方名字与链接状态都不出网。
    ③ 天数并非新增泄露：/payments/public 本就公开返回「当前有无试用活动 + 几
       天」。本端点新增的信息量只有「这一个 code 送不送」。
    ④ 判定走 _trial_grant_days，与实际发放同源，前台承诺不可能与后端分叉。

    Public lookup: how many PRO trial days this ref code currently carries, or
    null. Exists because telling visitors before they sign up is the strongest
    conversion hook on this path. This is a *deliberate* relaxation of click's
    always-204 no-oracle rule, not an oversight — do not "fix" it back. The
    relaxation is deliberately narrow; keep it that way: unknown, disabled and
    non-granting codes all answer identically, so existing non-granting partner
    links stay unprobeable; no label or active flag ever leaves the server; the
    day count is already public via /payments/public; and the decision reuses
    _trial_grant_days so the promise can never diverge from the grant.
    """
    return {"trialDays": offer_days(db, code)}


@admin_router.get("", response_model=dict)
def list_invite_links(
    kind: Literal["competition", "agent", "platform"] | None = Query(default=None),
    competitionId: str | None = Query(default=None, max_length=64),
    channel: str | None = Query(default=None, max_length=32),
    # 普通默认值而不是 Query(default=False)：服务级测试直接调用本函数时不传它，
    # Query 对象本身是真值，会把已删除的链接悄悄带出来。
    # A plain default, not Query(default=False): service-level callers omit it, and a
    # Query object is truthy — it would silently include deleted links.
    includeDeleted: bool = False,
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    # 分类筛选与 _link_kind 同一口径，在 SQL 里做：competition = 关联了比赛；agent /
    # platform 都要求没关联比赛，再看有没有主人。各项计数在 _link_outs 里各一条批量查询。
    # Kind filter mirrors _link_kind, done in SQL. Counts are batched in _link_outs.
    q = db.query(InviteLink)
    # 软删的链接默认不出现；用户表的归因列 / 筛选器带 includeDeleted 拉，好显示它们的名字。
    # Soft-deleted links are hidden unless includeDeleted (the users table needs labels).
    if not includeDeleted:
        q = q.filter(InviteLink.deleted_at.is_(None))
    has_agents = InviteLink.owner_user_id.isnot(None)
    if kind == "competition":
        q = q.filter(InviteLink.competition_id.isnot(None))
    elif kind == "agent":
        q = q.filter(InviteLink.competition_id.is_(None), has_agents)
    elif kind == "platform":
        q = q.filter(InviteLink.competition_id.is_(None), ~has_agents)
    if competitionId:
        q = q.filter(InviteLink.competition_id == competitionId)
    ch = (channel or "").strip()
    if ch:
        q = q.filter(InviteLink.channel == ch)
    links = q.order_by(InviteLink.created_at.desc()).all()
    return {"links": [o.model_dump(mode="json") for o in _link_outs(db, links)]}


@admin_router.post("", response_model=InviteLinkOut)
def create_invite_link(
    body: InviteLinkCreate,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    label = body.label.strip()
    if not label:
        raise HTTPException(
            status_code=422, detail="标记名不能为空 / Label must not be empty"
        )
    # 比赛推广链接：比赛得存在且没终审（终审后再拉人报名没有意义）。草稿也允许——
    # 管理员常在比赛编辑页先把推广链接备好。比赛 id 写入后不可改。
    # Competition promo link: the competition must exist and not be settled.
    # Drafts are allowed (links are often prepared on the edit page first).
    competition_id = None
    if body.competitionId:
        comp = db.get(Competition, body.competitionId)
        if comp is None:
            raise HTTPException(status_code=404, detail="比赛不存在 / Competition not found")
        if comp.status == "settled":
            raise HTTPException(
                status_code=400,
                detail="比赛已终审，不能再新建推广链接 / Competition is settled; promo links can no longer be created",
            )
        competition_id = comp.id
    # is_active 与 grants_trial 都显式传，不吃模型上的 Column(default=...) ：
    # 那是**写库时**才应用的 Python 侧默认值，而 SessionLocal 是 autoflush=False，
    # 下一行 _audit_value(link) 读到的还是 None——审计行会记成 {"isActive": null,
    # "grantsTrial": null}，把新建的链接记成状态不明。显式赋值比在这里插一次
    # db.flush() 好：不提前把 INSERT 发出去（校验失败时事务里干干净净），也不依赖
    # flush 的时机。
    # is_active and grants_trial are passed explicitly rather than relying on the
    # model's Column defaults: those are applied at flush time, and SessionLocal is
    # autoflush=False, so _audit_value(link) on the next line would still read None
    # and record null fields — a freshly created link logged in an unknown state.
    # Preferred over a db.flush() here: it doesn't emit the INSERT early and
    # doesn't depend on flush timing.
    link = InviteLink(
        code=new_unique_code(db),
        label=label,
        is_active=True,
        grants_trial=False,
        competition_id=competition_id,
        channel=_clean_channel(body.channel),
    )
    db.add(link)
    _log_change(db, admin.id, admin.id, f"invite:{link.code}", None, _audit_value(link))
    db.commit()
    db.refresh(link)
    return _link_out_full(db, link)


@admin_router.patch("/{link_id}", response_model=InviteLinkOut)
def update_invite_link(
    link_id: str,
    body: InviteLinkUpdate,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    link = _admin_link(db, link_id)
    data = body.model_dump(exclude_unset=True)
    old = _audit_value(link)
    # 先做会 400 的那一项，校验不过时别的字段还没动过。
    # The field that can 400 goes first, so nothing else is touched when it fails.
    if "openAccountUrl" in data:
        _set_open_account_url(link, data["openAccountUrl"])
    if data.get("label") is not None:
        label = data["label"].strip()
        if not label:
            raise HTTPException(
                status_code=422, detail="标记名不能为空 / Label must not be empty"
            )
        link.label = label
    if data.get("isActive") is not None:
        link.is_active = data["isActive"]
    if data.get("grantsTrial") is not None:
        link.grants_trial = data["grantsTrial"]
    if "channel" in data:
        link.channel = _clean_channel(data["channel"])
    _log_change(db, admin.id, admin.id, f"invite:{link.code}", old, _audit_value(link))
    db.commit()
    db.refresh(link)
    return _link_out_full(db, link)


def _admin_link(db: Session, link_id: str) -> InviteLink:
    """管理端按 id 取一条未删除的链接；不存在或已软删一律 404。
    Fetch a non-deleted link for admin writes; unknown or soft-deleted is 404."""
    link = (
        db.query(InviteLink)
        .filter(InviteLink.id == link_id, InviteLink.deleted_at.is_(None))
        .first()
    )
    if link is None:
        raise HTTPException(status_code=404, detail="链接不存在 / Link not found")
    return link


def _link_out_full(db: Session, link: InviteLink) -> InviteLinkOut:
    return _link_outs(db, [link])[0]


@admin_router.delete("/{link_id}", response_model=dict)
def delete_invite_link(
    link_id: str,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """删除邀请链接（规则见 InviteLink 模型注释）。

    没有任何用户归因到这个码 → 硬删：代理行与链接行一起删，码释放（没人挂在它上面，
    重新生成也不会错归因）。promo_funnel_daily 里按文本记的这个码不动——漏斗历史是
    软指标，留着。
    有人归因 → 软删：写 deleted_at、停用；链接行（连同主人）保留，new_unique_code 仍把码视为
    已占用。rev 50 起删链接**不碰任何人**：用户的来源、归属、代理身份一律不动（设计 R7）。
    不存在或已软删 → 404。两种都写一条 invite:{code} 审计。

    Delete an invite link. HARD when no user carries the code, SOFT (deleted_at,
    inactive, row and owner kept so the code is never reissued) otherwise. Since
    rev 50 deleting a link touches nobody: sources, owners and agent status all
    stay. Unknown or already soft-deleted ids are 404. Audited under invite:{code}.
    """
    link = _admin_link(db, link_id)
    attributed = db.query(User.id).filter(User.invite_code == link.code).first() is not None
    mode = "soft" if attributed else "hard"
    old = _audit_value(link)
    if attributed:
        link.deleted_at = datetime.now(timezone.utc)
        link.is_active = False
    else:
        # 冻结的旧表（rev 50 停止读写、下一版删）里可能还有指向它的行，有外键，先清掉。
        # The frozen pre-rev-50 table may still reference it via a foreign key.
        db.query(InviteLinkAgent).filter(InviteLinkAgent.link_id == link.id).delete(synchronize_session=False)
        db.delete(link)
    _log_change(
        db, admin.id, admin.id, f"invite:{link.code}", old, json.dumps({"deleted": mode})
    )
    db.commit()
    return {"mode": mode}


@admin_router.put("/{link_id}/owner", response_model=InviteLinkOut)
def put_invite_link_owner(
    link_id: str,
    body: AdminLinkOwnerUpdate,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """换链接主人 / 收回成平台链接，可选连同客户迁移（见 admin_set_link_owner）。
    Set or clear a link's owner, optionally moving its customers."""
    link = _admin_link(db, link_id)
    admin_set_link_owner(db, admin, link, body)
    return _link_out_full(db, link)
