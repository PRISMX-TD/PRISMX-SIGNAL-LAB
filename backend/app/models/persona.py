"""交易性格 / trading persona"""
from sqlalchemy import (
    Boolean, Column, DateTime, Float, ForeignKey, Integer, String, Text, UniqueConstraint,
)

from app.core.database import Base
from .common import _now, _uuid


class PersonaState(Base):
    """交易人格的当前结果（2026-11-22，rev 53），每个用户一行。

    人格不是实时算的：首次解锁那一刻算一次并存下来，之后每月 1 号重算（见 services/persona/loop.py）。
    letters 是四个字母的代号（判断、风控、节奏、管理），axes_json 是四个主轴的数值，下次重算时
    落在缓冲带里的主轴沿用这里的字母。provisional = 「初测」（算的时候不足 50 笔）。
    One user's current trading persona (rev 53). Not live: computed once at first unlock and stored,
    then recomputed on the 1st of each month. letters is the 4-letter code; axes_json the four axis
    values; an axis landing in its buffer band keeps the letter stored here. provisional = the
    first-look label (fewer than 50 positions when computed)."""
    __tablename__ = "persona_states"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, unique=True, index=True)
    code = Column(String, nullable=False)
    axes_json = Column(Text, nullable=False, default="{}")
    positions = Column(Integer, nullable=False, default=0)
    provisional = Column(Boolean, nullable=False, default=True)
    computed_at = Column(DateTime, nullable=False, default=_now)
    created_at = Column(DateTime, default=_now)


class PersonaReport(Base):
    """一个用户一个月的交易报告存档（rev 53）。当月的报告实时算、不落库；每月 1 号把上个月存成一行，
    之后不再改（除了补写 AI 评语）。period 是 UTC 月份 YYYY-MM；report_json 是整份报告（含当月人格）；
    ai_comment_json 是 AI 评语（各语言一份），没开或没写成时为空。
    One user's archived monthly trading report (rev 53). The current month is computed live and never
    stored; on the 1st the previous month is frozen into one row. period is the UTC month YYYY-MM;
    report_json the full report including that month's persona; ai_comment_json the AI note per
    language, empty when switched off or not written."""
    __tablename__ = "persona_reports"
    __table_args__ = (UniqueConstraint("user_id", "period", name="uq_persona_report_user_period"),)

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    period = Column(String, nullable=False)
    code = Column(String, nullable=True)
    report_json = Column(Text, nullable=False, default="{}")
    ai_comment_json = Column(Text, nullable=True)
    ai_status = Column(String, nullable=True)          # ok / failed / off
    ai_model = Column(String, nullable=True)
    archived_at = Column(DateTime, nullable=False, default=_now)


class PersonaWeekComment(Base):
    """周小结的 AI 点评（2026-12-10，rev 60）。每周一给上周有实盘平仓的用户写一次，之后不再改。
    week_start 是那一周周一的 UTC 日期 YYYY-MM-DD；comment_json 是各语言一份；ai_status：
    ok / failed / empty（上周没有平仓，不写）。
    AI comment on the weekly digest (rev 60), written once on Monday for last week's active users.
    week_start is that Monday's UTC date; comment_json one text per language; ai_status ok / failed /
    empty (no closed trades that week)."""
    __tablename__ = "persona_week_comments"
    __table_args__ = (UniqueConstraint("user_id", "week_start", name="uq_persona_week_comment_user_week"),)

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    week_start = Column(String, nullable=False)
    comment_json = Column(Text, nullable=True)
    ai_status = Column(String, nullable=True)
    ai_model = Column(String, nullable=True)
    created_at = Column(DateTime, nullable=False, default=_now)


class PersonaAnnualReport(Base):
    """一个用户一年的年度交易报告存档（2026-11-28，rev 58）。12 月的月报存完之后（1 月 1 号）生成一次，
    之后不再改。report_json 是整份年度报告（全年成绩、逐月走势、人格变化、各项纪录）。
    One user's archived annual trading report (rev 58), written once after December's monthly archive
    completes on January 1st. report_json holds the whole report."""
    __tablename__ = "persona_annual_reports"
    __table_args__ = (UniqueConstraint("user_id", "year", name="uq_persona_annual_user_year"),)

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    year = Column(Integer, nullable=False)
    report_json = Column(Text, nullable=False, default="{}")
    archived_at = Column(DateTime, nullable=False, default=_now)


class PersonaPref(Base):
    """交易报告里用户自己设的东西（rev 58），每个用户一行：
    - 本月目标：goals_json 是 [{key, target}, …]（最多 3 条，键见 persona/engine.GOAL_METRICS），
      target_code 是目标人格的四字母代号。设了就一直沿用到用户改掉；每月存档时把达标情况写进月报。
    - 每日亏损提醒：loss_limit 是用户设的金额（账户货币，正数），loss_enabled 是开关，
      loss_fired_day 是上次提醒的那一天（UTC，YYYY-MM-DD），一天只提醒一次。
    What the user sets in the trading report (rev 58), one row per user: standing monthly goals plus a
    target persona, and the self-set daily loss alert (limit, switch, the UTC day it last fired)."""
    __tablename__ = "persona_prefs"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, unique=True, index=True)
    goals_json = Column(Text, nullable=True)
    target_code = Column(String, nullable=True)
    goals_set_at = Column(DateTime, nullable=True)
    loss_limit = Column(Float, nullable=True)
    loss_enabled = Column(Boolean, nullable=False, default=False)
    loss_fired_day = Column(String, nullable=True)
    updated_at = Column(DateTime, default=_now, onupdate=_now)
