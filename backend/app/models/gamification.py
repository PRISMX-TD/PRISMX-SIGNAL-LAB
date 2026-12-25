"""等级、勋章、排行榜、比赛 / levels, badges, leaderboards, competitions"""
from sqlalchemy import (
    Boolean, Column, DateTime, Float, ForeignKey, Index, Integer, String, Text, UniqueConstraint,
)

from app.core.database import Base
from .common import _now, _uuid


class UserTask(Base):
    """升级条件完成记录。等级由本表派生（连续完整完成的组数），不单独存等级列。"""
    __tablename__ = "user_tasks"
    __table_args__ = (UniqueConstraint("user_id", "task_id", name="uq_user_task"),)
    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    task_id = Column(String, nullable=False)
    completed_at = Column(DateTime, default=_now)


class UserBadge(Base):
    """勋章授予记录。发出不收回（内测期除外，见设计 §11 发布策略）。"""
    __tablename__ = "user_badges"
    __table_args__ = (UniqueConstraint("user_id", "badge_id", name="uq_user_badge"),)
    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    badge_id = Column(String, nullable=False)
    # 档位：进阶勋章 1 铜 / 2 银 / 3 金，独立勋章 0。只升不降（badges.award_badge）。
    # rev 16 加列，旧的 17 枚 id 在迁移里并成"新 id + 档位"。
    # Tier: 1 bronze / 2 silver / 3 gold for tiered badges, 0 for standalone ones.
    # Only ever goes up (badges.award_badge). Added in rev 16, where the old 17 ids
    # were folded into "new id + tier".
    tier = Column(Integer, nullable=False, default=0, server_default="0")
    awarded_at = Column(DateTime, default=_now)


class UserActiveDay(Base):
    """活跃日标记，「三日之约」数据源。写入点在 deps._touch_last_active。"""
    __tablename__ = "user_active_days"
    __table_args__ = (UniqueConstraint("user_id", "day", name="uq_user_active_day"),)
    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    day = Column(String, nullable=False)  # UTC ISO 日期 "2026-09-02"


class PeriodBaseline(Base):
    """收益率榜分母基线（设计 §1.5）：按账户各拍各的，周期内冻结。"""
    __tablename__ = "period_baselines"
    __table_args__ = (
        UniqueConstraint("user_id", "mt5_login", "period_key", name="uq_baseline_acct_period"),
    )
    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    mt5_login = Column(String, nullable=False)
    period_key = Column(String, nullable=False)   # 2026-W36 / 2026-09 / comp:<id>
    baseline = Column(Float, nullable=False)      # 拍照时该账户 MT5Account.balance
    taken_at = Column(DateTime, default=_now)     # 分子只计此刻之后的平仓（防双计）
    adjust = Column(Float, nullable=False, default=0.0)  # 期内出入金净额（流水总和），入金正、出金负
    # 出入金流水 JSON [[iso 时刻, 金额], ...]：计分时按每笔仓位开/平仓时刻取「当时本金」
    # （boards.capital_at）。NULL = rev 15 之前的行，adjust 按全程生效处理。
    # Cash-flow ledger as JSON; scoring reads capital-at-time per position
    # (boards.capital_at). NULL on pre-rev-15 rows: adjust applies to the whole period.
    flows = Column(Text, nullable=True)
    # 周 / 月到期时还没平的亏损单（JSON，见 boards/open_losses.py）；NULL = 还没拍 / 没拍到 / 比赛行。
    # Losers still open at a week / month end (JSON, see boards/open_losses.py); NULL = not captured.
    open_losses = Column(Text, nullable=True)
    created_at = Column(DateTime, default=_now)


class LeaderboardSnapshot(Base):
    """榜单快照（设计 §1.6）：一行 = 一个账户；一人多账户 = 多行多名次（设计意图）。"""
    __tablename__ = "leaderboard_snapshots"
    __table_args__ = (
        UniqueConstraint("board", "period_key", "user_id", "mt5_login",
                         name="uq_board_period_acct"),
        Index("idx_snapshot_board_period_rank", "board", "period_key", "rank"),
    )
    id = Column(String, primary_key=True, default=_uuid)
    board = Column(String, nullable=False)        # return_pct / win_rate
    period_key = Column(String, nullable=False)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    mt5_login = Column(String, nullable=False)
    rank = Column(Integer, nullable=False)
    score = Column(Float, nullable=False)         # 小数：0.124 = 12.4%
    sample = Column(Integer, nullable=True)       # 期内已判定整仓数
    computed_at = Column(DateTime, default=_now)


class Competition(Base):
    """比赛 = 后台可配置的限时榜单模板（设计 §1.7）。行永不删除。"""
    __tablename__ = "competitions"
    id = Column(String, primary_key=True, default=_uuid)
    name = Column(String, nullable=False)
    description = Column(Text, nullable=True)
    # 参赛账户类型：real = 只收实盘，demo = 只收模拟/赛区账户。一场比赛只收一类，
    # 不混着算——两类账户的本金与风险完全不可比，混在一张榜上没有意义。
    # Which accounts may enter: real = live accounts only, demo = demo/contest only.
    # One competition takes one kind; mixing them on a single board is meaningless
    # because the capital and risk behind the two aren't comparable.
    track = Column(String, nullable=False, default="real")      # real / demo
    # 本场比赛专属的入榜门槛，留空则回落到全局设置（管理端「游戏化」页签那两个）。
    # min_trades 一个值同时管两种 metric——比赛只用其中一种，分成两列没有意义。
    # Per-competition entry gates; NULL falls back to the global settings (the two
    # on the admin Gamification tab). One min_trades covers either metric, since a
    # competition only ever uses one of them.
    min_baseline_usd = Column(Float, nullable=True)
    # 本金上限（rev 33），与 min_baseline_usd 配对：留空 = 不设上限；两者相等 = 只收这一个金额。
    # Capital ceiling (rev 33), paired with min_baseline_usd: NULL = no ceiling;
    # equal to the floor = that exact amount only.
    max_baseline_usd = Column(Float, nullable=True)
    min_trades = Column(Integer, nullable=True)
    metric = Column(String, nullable=False, default="return_pct")  # return_pct / win_rate
    enrollment = Column(String, nullable=False, default="signup")  # signup / auto
    reg_opens_at = Column(DateTime, nullable=True)
    reg_closes_at = Column(DateTime, nullable=True)
    starts_at = Column(DateTime, nullable=False)
    ends_at = Column(DateTime, nullable=False)
    status = Column(String, nullable=False, default="draft")    # draft→upcoming→running→ended→settled 只进不退
    prize_note = Column(Text, nullable=True)
    # rev 35：公开比赛页开关（读取一律 bool()；迁移把存量行回填 False）与本场开户链接
    # （https，公开页「去开户」按钮用）。
    # rev 35: public page switch (always read via bool(); existing rows backfilled
    # False) and this competition's open-account URL (https).
    public_view = Column(Boolean, nullable=True, default=False)
    open_account_url = Column(String, nullable=True)
    created_at = Column(DateTime, default=_now)


class CompetitionParticipant(Base):
    """参赛条目 = 一个账户（设计 §1.8；基线统一存 period_baselines，见计划约束）。"""
    __tablename__ = "competition_participants"
    __table_args__ = (
        UniqueConstraint("competition_id", "mt5_login", name="uq_comp_login"),
    )
    id = Column(String, primary_key=True, default=_uuid)
    competition_id = Column(String, ForeignKey("competitions.id"), nullable=False, index=True)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    mt5_login = Column(String, nullable=False)
    registered_at = Column(DateTime, default=_now)
    scoring_from = Column(DateTime, nullable=True)   # 计分起点 = max(开赛, 报名, 基线拍照)
    final_score = Column(Float, nullable=True)       # 终审写死
    final_rank = Column(Integer, nullable=True)
    disqualified = Column(Boolean, nullable=False, default=False)
    disqualify_reason = Column(String, nullable=True)
    # 比赛结束时的持仓快照（rev 34）：{"at": ISO, "pnl": {仓位号: 浮动盈亏}}。结束那一刻
    # 还开着的平台单按它计入成绩（competitions._end_valuation）；NULL = 还没拍到。
    # Open positions at the end (rev 34): platform positions still open then are
    # scored at this floating P/L; NULL = not captured yet.
    end_positions = Column(Text, nullable=True)
    # rev 35：公开页是否显示昵称。NULL = 未表态（公开页按匿名处理）；报名公开比赛即写 True。
    # rev 35: show nickname on the public page. NULL = undecided (anonymous).
    public_name = Column(Boolean, nullable=True)
    # rev 35：管理员隐藏名字（迁移回填 False，读取一律 bool()）。
    # rev 35: admin-hidden name (backfilled False, always read via bool()).
    name_hidden = Column(Boolean, nullable=True, default=False)
