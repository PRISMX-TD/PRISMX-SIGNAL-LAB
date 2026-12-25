"""图片上传和平台策略介绍 / image upload and strategy write-ups"""
import logging

from fastapi import Depends, File, HTTPException, Request, UploadFile
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.core.database import get_db
from app.models import User
from app.schemas import PlatformStrategyListOut, PlatformStrategyOut
from app.services.deps import require_admin
from app.services.image_upload import (
    UploadError, is_configured as is_upload_configured, read_upload_capped, upload_image,
)
from app.services.settings_store import (
    get_platform_strategies, invalidate_platform_strategies_cache, save_platform_strategies,
)
from .common import router
from .users import _log_settings_diff

logger = logging.getLogger("prismx.admin")


# ---------- 图片上传 / image upload ----------

@router.post("/upload-image", response_model=dict)
async def upload_admin_image(
    request: Request,
    file: UploadFile = File(...),
    admin: User = Depends(require_admin),
):
    """上传一张策略配图，返回公开 URL。仅管理员。

    两道大小判断，缺一不可：
    ① **先看声明的大小**（starlette 从 multipart 分片算出的 `file.size`，回落到
       请求头 Content-Length）。这一道纯粹是为了别把几百 MB 先 spool 到临时文件
       再整段读进内存——传错文件的人不该顺手把服务端的内存吃掉。
    ② **再看真正读到的字节数**：有界读取，最多读上限 + 1 字节（read_upload_capped，
       share / tickets 共用），upload_image 内部那道 len 检查也还在。声明值由客户端
       提供，可以随便写（或干脆不给，比如分块传输），所以它只配当快速拒绝的依据，
       永远不是最终裁决——以前这里在①之后是不限长的 `await file.read()`，谎报大小
       就能让服务端把整段请求体读进内存。

    删掉①会回到"先读完再说"，删掉②会让一个谎报 Content-Length 的请求直接绕过
    上限——两道各防一件事，别合并成一道。

    Upload one strategy illustration and return its public URL. Admin only.

    Two size checks, both load-bearing. The declared size (starlette's
    multipart-derived `file.size`, falling back to Content-Length) is checked
    first, purely to avoid spooling hundreds of megabytes to a temp file and
    reading them into memory before finding out. It is client-supplied, so it can
    only ever justify a fast rejection — the authoritative check stays on the
    bytes actually read, and the read itself is bounded at cap+1 bytes
    (read_upload_capped, shared with share / tickets; this used to be an unbounded
    `await file.read()`). Neither replaces the other.
    """
    if not is_upload_configured():
        raise HTTPException(
            status_code=503,
            detail="后台未配置图片存储，请改用外链图片地址 / Image storage isn't configured; use an external image URL instead",
        )
    # 声明大小快速拒绝 + 有界读取（最多读上限+1 字节），见 read_upload_capped
    # Declared-size fast rejection + a bounded read (cap+1 bytes), see read_upload_capped
    data = await read_upload_capped(file, request)
    try:
        # upload_image 内部是**同步** httpx.post 直连 Supabase Storage，而那个
        # timeout=30.0 是 httpx 简写，展开后 connect/read/write/pool 各 30 秒
        # ——不是整个请求 30 秒封顶。慢链路上光是把 4MB 请求体分块 write 出去就
        # 可能自己跑满 30 秒，再叠加等响应的 30 秒。留在事件循环上意味着：管理员
        # 传一张图，全站所有人的 WebSocket 推送、桥接轮询、gateway 持仓拍全都
        # 停在那里等它——这是本项目单次影响最大的一处阻塞。
        #
        # 只把这一次网络调用挪进线程池，upload_image 自身一个字不改（它的校验、
        # 嗅探、错误文案都保持原样）。UploadError 会原样穿过线程边界，仍由下面的
        # except 捕获成 400，对外行为逐字节不变。
        #
        # upload_image does a **synchronous** httpx.post to Supabase Storage, and
        # its timeout=30.0 shorthand means 30s each for connect/read/write/pool —
        # not 30s overall. On a slow link, streaming a 4MB body can burn 30s by
        # itself before the response wait even starts. Leaving that on the event
        # loop stalls every WebSocket push, bridge poll and gateway position tick
        # site-wide while one admin uploads one picture — the single largest
        # blocking stall in this codebase. Only the call moves; upload_image is
        # untouched, and UploadError still propagates across the thread boundary
        # into the except below, so the response is byte-identical.
        url = await run_in_threadpool(upload_image, data)
    except UploadError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    # 谁传了哪张图，出事时能查到 / who uploaded which image, for later tracing
    logger.info("admin image upload by %s: %s", admin.id, url)
    return {"url": url}


# ---------- 平台策略介绍 / platform strategy write-ups ----------
# 内容型 CRUD，整表覆盖保存。与用户端 GET /signals/platform-strategies 的区别：
# 这里连未发布（published=false）的草稿一起返回，用户端只给已发布的。
# Content CRUD, saved as a whole list. Unlike the user-facing
# GET /signals/platform-strategies, this returns unpublished drafts too.

@router.get("/platform-strategies", response_model=PlatformStrategyListOut)
def get_admin_platform_strategies(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """读取全部策略介绍（含未发布草稿），按 order 升序。
    Read every write-up including unpublished drafts, ordered by `order`."""
    items = [PlatformStrategyOut(**it) for it in get_platform_strategies(db)["items"]]
    items.sort(key=lambda s: (s.order, s.nameEn or s.nameZh))
    return PlatformStrategyListOut(items=items)


@router.put("/platform-strategies", response_model=PlatformStrategyListOut)
def put_admin_platform_strategies(
    body: PlatformStrategyListOut,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """整表覆盖保存策略介绍。id 必须唯一——它是前端 key 与后续引用的锚点，
    重复会让编辑器改错条目，所以在这里挡下而不是静默去重。
    Whole-list replace. Ids must be unique: they anchor the client's keys and
    any later references, and duplicates would make the editor mutate the wrong
    entry — so this rejects rather than silently de-duplicating."""
    ids = [it.id for it in body.items]
    if len(ids) != len(set(ids)):
        raise HTTPException(status_code=400, detail="策略 id 重复 / duplicate strategy id")
    items = [it.model_dump() for it in body.items]
    # 这一处只记 id 清单而不是整份内容：介绍文本一条可能上千字，把新旧两份整体
    # 写进审计表既撑爆表也没人读得动。能回答"哪条被删了/加了/换了顺序"就够，
    # 具体文案的历史不归审计表管。
    # Only the id list is audited here, not the write-ups themselves: one entry
    # can run to thousands of characters, and storing both copies would bloat the
    # table without being readable. "Which entries came, went or moved" is what
    # this row needs to answer; prose history isn't the audit table's job.
    old_items = {it.get("id"): it for it in get_platform_strategies(db)["items"]}
    # 内容改了但清单没变的，记下是哪几条：以前改文字、换图片一点痕迹都没有。
    # Entries edited in place are listed too; text or image changes used to leave no trace.
    edited = [it["id"] for it in items
              if it["id"] in old_items and PlatformStrategyOut(**old_items[it["id"]]).model_dump() != it]
    save_platform_strategies(db, items)
    _log_settings_diff(
        db, admin.id, "platform_strategies",
        {"ids": list(old_items), "edited": []}, {"ids": ids, "edited": edited},
    )
    db.commit()
    invalidate_platform_strategies_cache()
    return get_admin_platform_strategies(db, admin)
