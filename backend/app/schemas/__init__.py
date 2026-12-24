"""Pydantic 请求/响应模型 / Pydantic request & response schemas."""

# 拆成几个文件，外面照旧从这里取 / split into files; importers keep using this module
from .common import (
    _normalize_symbol, _validate_password_bytes, LOGIN_PATTERN, MAX_PASSWORD_BYTES,
    SUFFIX_PATTERN, SYMBOL_PATTERN,
)
from .auth import (
    AuthRequest, AuthResponse, ForgotPasswordRequest, GoogleAuthRequest, MessageOut,
    PendingCompetitionOut, PhoneRequest, ProfilePatchIn, RefCode, RegisterRequest,
    ResetPasswordRequest, UserOut, VerifyEmailCodeRequest, VerifyEmailRequest,
)
from .admin import (
    ActivityDayOut, AdminApiEntries, AdminBrokerSettings, AdminBulkUserUpdate,
    AdminCandleSettings, AdminEmailGateSettings, AdminOverviewOut, AdminPageStatsOut,
    AdminPotentialCustomersOut, AdminPricingSettings, AdminSocialSettings, AdminStrategyCostEntry,
    AdminStrategyCosts, AdminStrategySettings, AdminStrategyWinRateOut, AdminTraderLevelsOut,
    AdminTraderLevelUsersOut, AdminTrialSettings, AdminUserDisableIn, AdminUserOut,
    AdminUserUpdate, AdminWinrateSettings, AdminWinrateSettingsIn, AdminWinrateStrategyOut,
    CompareOut, CompetitionCreateIn, CompetitionParticipantPatchIn, CompetitionPatchIn,
    CompetitionPublicNameIn, CompetitionRegisterIn, CompetitionSettleIn, FunnelOut,
    FunnelStepsOut, FunnelWeekOut, GamificationSettingsPatchIn, HourOutcomeOut,
    OverviewHeadlineOut, OverviewRangeOut, PageDayPointOut, PageStatOut, PageViewIn,
    PotentialCustomerOut, RetentionOut, RetentionPointOut, SessionWindowOut, StrategyUsageOut,
    StrategyWinRateOut, SymbolWinRateOut, TraderLevelRowOut, TraderLevelUserOut, TradingDayOut,
    TradingOut, WinRateBucketOut,
)
from .content import (
    AnnouncementBlock, AnnouncementIn, AnnouncementListOut, AnnouncementOut, AnnouncementPopupOut,
    NotificationFeedItem, NotificationFeedOut, PlatformStrategyBlock, PlatformStrategyListOut,
    PlatformStrategyOut, ReadAllOut, TranslateIn, TranslateOut,
)
from .trading import (
    AccountSuffixRequest, CancelPendingRequest, CloseAllOut, CloseAllRequest, CloseBatchRequest,
    ClosePositionRequest, EATokenOut, ModifyPendingRequest, ModifyPositionRequest, MT5AccountOut,
    OrderOut, OrderRequest, SessionFilterIn, SignalOut, StrategyBacktestRequest, StrategyCreate,
    StrategyOut, StrategySignalOut, StrategyUpdate, validate_template_key,
)
from .tickets import (
    _TicketMessage, AdminTicketAssign, AdminTicketReplyCreate, AdminTicketUpdate, TicketCreate,
    TicketListItem, TicketOut, TicketReplyCreate, TicketReplyOut,
)
from .invite import (
    AdminAgentAppoint, AdminAgentMove, AdminAgentPlanRight, AdminAgentSettingsUpdate,
    AdminAgentTreeLinkOut, AdminAgentTreeNodeOut, AdminAgentTreeOut, AdminGuestPreviewIn,
    AdminGuestPreviewOut, AdminLinkOwnerUpdate, AgentLinkOut, AgentLinkUserOut,
    AgentMT5AccountOut, AgentOpenAccountUrlUpdate, AgentOverviewOut, AgentPlanUpdate,
    AgentTeamNodeOut, AgentTeamOut, AgentTreeTarget, AgentTreeUserOut, AgentTreeUsersOut,
    GuestPreviewEventIn, GuestPreviewFunnelRow, InviteClickRequest, InviteLinkAgentOut,
    InviteLinkCreate, InviteLinkOut, InviteLinkUpdate, PublicCompEventIn,
)
from .email import (
    EMAIL_AUTOMATION_DELAY_MAX, EMAIL_BODY_MAX, EMAIL_LIST_MAX, EMAIL_SUBJECT_MAX,
    EmailAudienceIn, EmailAudienceOut, EmailAudienceQueryIn, EmailAutomationConditionIn,
    EmailAutomationEstimateOut, EmailAutomationIn, EmailAutomationListOut, EmailAutomationOut,
    EmailAutomationPauseOut, EmailAutomationPreviewIn, EmailAutomationSendListOut,
    EmailAutomationSendOut, EmailAutomationTrigger, EmailCampaignIn, EmailCampaignListOut,
    EmailCampaignOut, EmailContentIn, EmailPickerIdsOut, EmailPickerListOut, EmailPickerUserOut,
    EmailPreviewOut, EmailStatusOut,
)
from .lucky import (
    LuckyClaimInfoIn, LuckyHandleIn, LuckyIssueIn, LuckyIssueItemIn, LuckyPrizeIn, LuckyPrizesIn,
    LuckyRankSourceIn, LuckyRevokeIn, LuckyRoundIn, LuckyRoundPatch, LuckySpinIn, LuckyTierIn,
    LuckyVisibleIn,
)
