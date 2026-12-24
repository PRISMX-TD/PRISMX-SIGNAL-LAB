"""图表画线、布局、提醒 / chart drawings, layouts, alerts"""
from sqlalchemy import (
    Boolean, Column, DateTime, Float, ForeignKey, Index, Integer, String, Text, UniqueConstraint,
)

from app.core.database import Base
from .common import _now, _uuid


class ChartDrawing(Base):
    """图表画线（rev 55，2026-11-25），每个用户每个品种一行。
    Chart drawings (rev 55), one row per (user, symbol).

    以前画线存在 user_prefs 的 chartDraw 命名空间里（键 = 品种），那份文档每次登录都要整份读回来、
    每次保存都要整份推给所有在线设备，总量还卡在 1MB。画线工具要扩到近百种，所以单独成表：
    打开哪个品种只读哪个品种的那一行，保存只写那一行，推送只发「哪个品种变了」。
    data 是画线对象数组的 JSON（后端不解析内容）；count 是数组长度，给品种列表用，免得为了
    数个数去读 data。唯一约束 (user_id, symbol) 的索引同时承担按 user_id 查的需要（最左前缀），
    不再单建 user_id 索引。

    Drawings used to live in user_prefs under the chartDraw namespace (key = symbol): that document
    is read back whole at every login, pushed whole to every online device on every save, and capped
    at 1MB in total. With the drawing tools growing toward ~100 they get their own table: opening a
    symbol reads only that symbol's row, a save writes only that row, and the push only says which
    symbol changed. data is the JSON array of drawing objects (opaque to the backend); count is its
    length, so the symbol list never has to read data. The unique (user_id, symbol) index also serves
    lookups by user_id (leftmost prefix), so there is no separate user_id index.
    """
    __tablename__ = "chart_drawings"
    __table_args__ = (UniqueConstraint("user_id", "symbol", name="uq_chart_drawings_user_symbol"),)

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False)
    symbol = Column(String(64), nullable=False)
    data = Column(Text, nullable=False, default="[]")
    count = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime, default=_now)
    updated_at = Column(DateTime, nullable=False, default=_now)


class ChartLayout(Base):
    """图表布局（rev 57，2026-11-27）：用户存的整套图表布局（多图分屏、各格品种 / 周期 / 指标等），
    每个用户最多 30 份。data 是前端自定的 JSON（≤64KB，后端不解析内容）。
    Chart layouts (rev 57): a user's saved chart layouts (multi-chart grid, each cell's symbol /
    interval / indicators…), at most 30 per user. data is frontend-owned JSON (≤64KB, opaque here).
    """
    __tablename__ = "chart_layouts"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    name = Column(String(60), nullable=False)
    data = Column(Text, nullable=False, default="{}")
    created_at = Column(DateTime, nullable=False, default=_now)
    updated_at = Column(DateTime, nullable=False, default=_now)


class ChartAlert(Base):
    """图表警报（rev 56，2026-11-25）：用户在行情图表上建的价格 / 画线 / 指标警报，服务端求值。
    Chart alerts (rev 56): price / drawing / indicator alerts created on the chart, evaluated server-side.

    求值见 services/chart_alerts。价格与画线警报在 EA 报价入口逐跳判（触发方式 once / bar），收盘类
    （trigger = close、指标警报、按幅度移动）在 K 线落库处判。spec 是条件参数的 JSON（价位、画线几何、
    指标与参数），后端校验形状后原样存。seq 每次编辑或触发 +1：触发时按 (id, seq) 条件更新，多个 worker
    同时判中同一次穿越也只会有一个写成功，不会重复通知。status：active / paused（用户停了）/ fired
    （仅一次的已触发）/ expired（过了到期时间）。

    Evaluation lives in services/chart_alerts. Price and drawing alerts are checked on every EA quote
    push (trigger once / bar); close-based ones (trigger close, indicator alerts, moving-by conditions)
    when closed bars are persisted. spec is the JSON of the condition's parameters, shape-checked and
    stored as is. seq goes up on every edit or fire: a fire is a conditional update on (id, seq), so two
    workers seeing the same crossing produce one notification. status: active / paused / fired (a
    once-only alert that went off) / expired.
    """
    __tablename__ = "chart_alerts"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    symbol = Column(String(64), nullable=False)
    # price / drawing / indicator
    kind = Column(String(12), nullable=False)
    # cross / crossUp / crossDown / gt / lt / enter / exit / inside / outside / moveUp / moveDown / moveUpPct / moveDownPct
    cond = Column(String(12), nullable=False)
    spec = Column(Text, nullable=False, default="{}")
    # once / bar / close
    trigger = Column(String(8), nullable=False, default="once")
    # 收盘类与「每根 K 线一次」用的周期（1/5/15/60/240/D）/ interval for close-based and once-per-bar
    interval = Column(String(4), nullable=False, default="15")
    message = Column(String(200), nullable=False, default="")
    notify_push = Column(Boolean, nullable=False, default=True)
    notify_email = Column(Boolean, nullable=False, default=False)
    status = Column(String(8), nullable=False, default="active", index=True)
    expires_at = Column(DateTime, nullable=True)
    # 画线警报对应的画线 id（前端删画线时一并删警报）/ the drawing a drawing alert follows
    drawing_id = Column(String(64), nullable=True)
    seq = Column(Integer, nullable=False, default=0)
    fire_count = Column(Integer, nullable=False, default=0)
    last_fired_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, nullable=False, default=_now)
    updated_at = Column(DateTime, nullable=False, default=_now)


class ChartAlertLog(Base):
    """图表警报的触发记录（rev 56）。alert_id 不设外键：警报删了，记录照样留着看。每个用户只留最近 300 条。
    Chart alert fire log (rev 56). alert_id has no foreign key so the log outlives a deleted alert.
    The latest 300 rows per user are kept."""
    __tablename__ = "chart_alert_logs"
    __table_args__ = (Index("ix_chart_alert_logs_user_fired", "user_id", "fired_at"),)

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False)
    alert_id = Column(String, nullable=True)
    symbol = Column(String(64), nullable=False)
    price = Column(Float, nullable=True)
    message = Column(String(200), nullable=False, default="")
    emailed = Column(Boolean, nullable=False, default=False)
    fired_at = Column(DateTime, nullable=False, default=_now)


class ChartTechNote(Base):
    """技术评级的 AI 一句话解读（rev 59）。一行 = 一种评级状态（总评 / 均线 / 振荡三个档位 + RSI 区间 +
    趋势强弱，共 750 种），不分品种、不分用户：同一种状态所有人看到同一句话。五种语言一次生成，存在
    texts_json 里；过了保存期或提示词版本变了才重写。
    AI one-liner for a technical-rating state (rev 59). One row per state (overall / MA / oscillator bands,
    RSI zone, trend strength — 750 in all), shared by every symbol and user. All five languages are
    written in one call and kept in texts_json until the row expires or the prompt version changes."""
    __tablename__ = "chart_tech_notes"

    sig = Column(String, primary_key=True)
    texts_json = Column(Text, nullable=False)
    model = Column(String, nullable=True)
    prompt_ver = Column(Integer, nullable=False, default=1)
    created_at = Column(DateTime, default=_now)
