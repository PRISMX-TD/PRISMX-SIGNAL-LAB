"""K 线和财经日历 / candles and the economic calendar"""
from sqlalchemy import (
    Boolean, Column, DateTime, Float, Index, Integer, String, Text, UniqueConstraint,
)

from app.core.database import Base
from .common import _now, _uuid


class Candle(Base):
    """K 线历史：EA 推送的、已经走完（收盘）的 K 线长期落库，供策略回测与
    未来更长回看使用；仍在形成中的那根不落库。内存里的 `chart_store` 继续
    单独负责图表的实时读取，两者互不影响、互不依赖。

    Candle history: closed (finished) bars pushed by the EA, persisted
    long-term for strategy backtesting and future lookback; the
    still-forming bar is never written here. The in-memory `chart_store`
    remains solely responsible for the chart's live reads — independent of,
    and unaffected by, this table.
    """
    __tablename__ = "candles"
    __table_args__ = (
        # 唯一约束自带同列同序的索引，查询与去重都走它。曾经另有一条同列的
        # idx_candle_symbol_interval_t，纯冗余，rev 29 删除。
        # The unique constraint carries an index on exactly these columns, which
        # serves both lookups and dedup; a duplicate idx_candle_symbol_interval_t
        # used to sit alongside it and was dropped in rev 29.
        UniqueConstraint("symbol", "interval", "t", name="uq_candle_symbol_interval_t"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    symbol = Column(String, nullable=False)
    interval = Column(String, nullable=False)
    t = Column(Integer, nullable=False)  # K 线开盘时间, epoch 秒 / bar open time, epoch seconds
    o = Column(Float, nullable=False)
    h = Column(Float, nullable=False)
    l = Column(Float, nullable=False)
    c = Column(Float, nullable=False)
    v = Column(Float, default=0)


class CandleEval(Base):
    """待评估的收盘 K 线（rev 62）：与 K 线同一个事务写入，评估提交时同一个事务删除，平时是空表。
    规则见 services/strategy/eval_queue.py。时间都是 epoch 秒。
    Closed bars awaiting evaluation (rev 62): written in the bars' transaction, deleted in the
    evaluation's, normally empty. Rules in services/strategy/eval_queue.py. Times are epoch seconds."""
    __tablename__ = "candle_evals"

    id = Column(Integer, primary_key=True, autoincrement=True)   # 也是先后顺序 / also the order
    symbol = Column(String, nullable=False)
    interval = Column(String, nullable=False)
    new_ts = Column(Text, nullable=False)                        # 本批新 K 线的 t，JSON 数组 / JSON array
    # 落库时本批是否含最新一根；补空洞的批次为 False，只判定不开仓。
    # Whether the batch held the newest bar when stored; gap fills are False and never open a trade.
    entry_ok = Column(Boolean, nullable=False)
    stored_at = Column(Float, nullable=False)
    # 这个时刻之前不可认领：认领中 = 认领到期时刻，失败后 = 下次重试时刻。
    # Not claimable before this: the claim's expiry while claimed, the retry time after a failure.
    not_before = Column(Float, nullable=False, default=0)
    attempts = Column(Integer, nullable=False, default=0)
    claim_token = Column(String, nullable=True)


class EconRelease(Base):
    """财经日历的一次发布（2026-11-20，rev 52），一行对应 Narwhal 的一个 release_id。
    一次发布含一组数值（例如美国零售销售：月率、核心、对照组、年率），整组存在 values_json：
    [{measure, unit, actual, consensus, previous, provisional, ...}]，原样保留 Narwhal 的字段。
    时间一律 naive UTC；at 为空的是只给了日期的发布（全天）。importance 由我们自己的表算
    （Narwhal 没有重要度）：0 无 / 1 低 / 2 中 / 3 高。
    One economic-calendar release (2026-11-20, rev 52), one row per Narwhal release_id. A release
    carries a group of figures kept as-is in values_json. Times are naive UTC; a null `at` is a
    date-only release. importance comes from our own table (Narwhal has none): 0 none … 3 high."""
    __tablename__ = "econ_releases"
    __table_args__ = (Index("idx_econ_releases_at", "at"), Index("idx_econ_releases_group", "group_key"))

    id = Column(String, primary_key=True)                 # Narwhal release_id
    revision = Column(Integer, nullable=False, default=0)
    country = Column(String, nullable=False)              # 三位代码，欧元区 EMU / ISO alpha-3, EMU for the euro area
    currency = Column(String, nullable=True)
    series_id = Column(String, nullable=True)
    name = Column(String, nullable=False)                 # Narwhal 的英文名 / Narwhal's English name
    family = Column(String, nullable=True)
    topic = Column(String, nullable=True)
    period = Column(String, nullable=True)
    status = Column(String, nullable=False)               # scheduled / published / cancelled
    at = Column(DateTime, nullable=True)
    date = Column(String, nullable=True)                  # 只有日期时的 YYYY-MM-DD / date-only releases
    indicative = Column(Boolean, nullable=False, default=False)   # 时间只是示意 / time is indicative
    values_json = Column(Text, nullable=False, default="[]")
    importance = Column(Integer, nullable=False, default=0)
    # 同一时刻同一国家的发布合成一组写一份预案 / releases at the same moment in one country share a preview
    group_key = Column(String, nullable=True)
    has_actual = Column(Boolean, nullable=False, default=False)
    actual_seen_at = Column(DateTime, nullable=True)      # 我们第一次看到公布值的时刻 / when we first saw an actual
    check_stage = Column(Integer, nullable=False, default=0)   # 公布后补查进行到第几轮 / post-release re-check stage
    # 红色数据公布前推过提醒的时刻（rev 54），非空就不再推 / when the pre-release alert went out (rev 54)
    alert_sent_at = Column(DateTime, nullable=True)
    fetched_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=_now)


class EconPreview(Base):
    """公布前的影响预案（rev 52）：一组发布（同国同时刻）一份。content_json 是校验过的结构化内容
    （中英各一份，见 services/econ/previews.py 的 PreviewContent）。consensus_sig 记录生成时用的
    预期值，预期值变了就重写。outcome_* 是公布后程序比较「主指标」公布值与预期值的结果，不调模型。
    Pre-release impact preview (rev 52), one per release group. content_json is the validated
    structured content (zh + en; PreviewContent in services/econ/previews.py). consensus_sig records
    the consensus it was written against — a changed consensus triggers a rewrite. outcome_* is the
    program's comparison of the primary figure against consensus after release; no model call."""
    __tablename__ = "econ_previews"

    id = Column(String, primary_key=True, default=_uuid)
    group_key = Column(String, nullable=False, unique=True)
    country = Column(String, nullable=False)
    at = Column(DateTime, nullable=False)
    primary_measure = Column(String, nullable=True)
    consensus_sig = Column(String, nullable=True)
    status = Column(String, nullable=False, default="pending")   # ok / failed
    content_json = Column(Text, nullable=True)
    error = Column(String, nullable=True)
    attempts = Column(Integer, nullable=False, default=0)
    model = Column(String, nullable=True)
    tokens_in = Column(Integer, nullable=True)
    tokens_out = Column(Integer, nullable=True)
    generated_at = Column(DateTime, nullable=True)
    outcome = Column(String, nullable=True)               # above / inline / below
    outcome_actual = Column(String, nullable=True)
    outcome_consensus = Column(String, nullable=True)
    outcome_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=_now)
