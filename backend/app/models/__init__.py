"""ORM 数据模型 / ORM data models."""

# 拆成几个文件，外面照旧从这里取 / split into files; importers keep using this module
from .common import _now, _uuid, new_public_id, PUBLIC_ID_ALPHABET
from .account import EmailVerificationToken, MT5Account, PasswordResetToken, User, UserPref
from .trading import (
    AutoManagedPosition, AutoManageSettings, ClosedTrade, EXTERNAL_SIGNAL_SOURCES, Order, Signal,
    Trend,
)
from .notify import (
    Announcement, AnnouncementPopupSnooze, AnnouncementRead, NotificationPref, PushSubscription,
    UserNotification,
)
from .charts import ChartAlert, ChartAlertLog, ChartDrawing, ChartLayout, ChartTechNote
from .platform import (
    ActivityEvent, AdminAuditLog, GuestPreviewFunnelDaily, PageViewStat, PageVisitorDay, Payment,
    PlatformSetting, PromoFunnelDaily, UserIp,
)
from .market import Candle, CandleEval, EconPreview, EconRelease
from .strategy import ManualStrategy, ManualStrategyTag, StrategySignal, StrategyWatch, UserStrategy
from .support import (
    Conversion, FOLLOW_UP_ACTIVE_STATUSES, FollowUp, FollowUpNote, SupportAction,
    SupportReplyTemplate, SupportRequest, Ticket, TicketReply,
)
from .invite import AgentNode, InviteLink, InviteLinkAgent
from .gamification import (
    Competition, CompetitionParticipant, LeaderboardSnapshot, PeriodBaseline, UserActiveDay,
    UserBadge, UserTask,
)
from .email import EmailAutomation, EmailAutomationSend, EmailCampaign, EmailDelivery, EmailOptOut
from .lucky import LuckyDraw, LuckyPrize, LuckyRound, LuckyTicket, LuckyTicketBatch
from .persona import (
    PersonaAnnualReport, PersonaPref, PersonaReport, PersonaState, PersonaWeekComment,
)
