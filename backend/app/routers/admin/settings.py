"""胜率、定价、试用、邮箱、入口、社交、预览、K 线、策略设置 / platform settings endpoints"""
from fastapi import Depends, HTTPException
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.models import User
from app.schemas import (
    AdminApiEntries, AdminCandleSettings, AdminEmailGateSettings, AdminGuestPreviewIn,
    AdminGuestPreviewOut, AdminPricingSettings, AdminSocialSettings, AdminStrategyCostEntry,
    AdminStrategyCosts, AdminStrategySettings, AdminTrialSettings, AdminWinrateSettings,
    AdminWinrateSettingsIn, AdminWinrateStrategyOut,
)
from app.services.deps import require_admin
from app.services.guest_preview import funnel_rows as guest_preview_funnel_rows
from app.services.settings_store import (
    get_api_entries, get_candle_settings, get_email_gate_settings, get_guest_preview_settings,
    get_pricing_settings, get_social_settings, get_strategy_costs, get_strategy_settings,
    get_trial_settings, get_winrate_settings, invalidate_api_entries_cache,
    invalidate_candle_cache, invalidate_email_gate_cache, invalidate_guest_preview_cache,
    invalidate_pricing_cache, invalidate_social_cache, invalidate_strategy_costs_cache,
    invalidate_strategy_settings_cache, invalidate_trial_cache, invalidate_winrate_settings_cache,
    save_api_entries, save_candle_settings, save_email_gate_settings, save_guest_preview_settings,
    save_pricing_settings, save_social_settings, save_strategy_costs, save_strategy_settings,
    save_trial_settings, save_winrate_settings,
)
from app.services.strategy_winrate import compute_strategy_session_winrate
from .common import router
from .users import _log_settings_diff


# ---------- 胜率对外公开设置 / win-rate publication settings ----------

# 设置页的统计窗口。与用户端「策略分析」页固定的 30 天保持一致——管理员按这里的
# 数字决定公不公开，用户看到的必须是同一个窗口算出来的，否则勾选依据和展示结果
# 对不上。
# The settings page's window, matching the 30 days the user-facing analysis page
# is pinned to: an admin decides based on these numbers, so users must be seeing
# the same window or the basis for ticking a box and the published result diverge.
WINRATE_PUBLIC_DAYS = 30


@router.get("/winrate-settings", response_model=AdminWinrateSettings)
def get_winrate_publication_settings(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """列出全部策略、各自近 30 天胜率、以及是否已对用户公开。

    **这里不过滤白名单**：管理员要看着全部策略的胜率才能决定公开谁，只显示已公开
    的等于让人闭着眼睛勾。白名单里存在、但窗口内没有信号的策略也补进列表（胜率
    null），否则管理员会以为自己没勾过。

    Lists every strategy with its 30-day win rate and whether it is published.
    **No whitelist filtering here**: an admin decides by comparing all strategies,
    and showing only the published ones would mean ticking boxes blind. Names in
    the whitelist with no signals in the window are appended (null win rate) or
    the admin would think the box was never ticked.
    """
    public = set(get_winrate_settings(db)["public_strategies"])
    data = compute_strategy_session_winrate(db, WINRATE_PUBLIC_DAYS)
    rows = [
        AdminWinrateStrategyOut(
            strategy=row["strategy"],
            resolved=row["total"]["resolved"],
            winRate=row["total"]["winRate"],
            public=row["strategy"] in public,
        )
        for row in data["strategies"]
    ]
    seen = {r.strategy for r in rows}
    rows.extend(
        AdminWinrateStrategyOut(strategy=name, resolved=0, winRate=None, public=True)
        for name in sorted(public - seen)
    )
    return AdminWinrateSettings(days=WINRATE_PUBLIC_DAYS, strategies=rows)


@router.put("/winrate-settings", response_model=AdminWinrateSettings)
def put_winrate_publication_settings(
    body: AdminWinrateSettingsIn,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """保存公开名单。名单直接决定用户端「策略分析」与仪表盘卡片统计哪些信号。
    Save the whitelist; it decides which signals the user-facing analysis page and
    the dashboard card are computed from."""
    # 去重并保持稳定顺序；空串（信号没带策略名的那一桶）不允许进名单——它在界面上
    # 显示成「未命名策略」，公开一个没有名字的策略对用户没有意义。
    # De-duplicate with a stable order. The empty string (the bucket for signals
    # that carried no strategy name) is never publishable: it renders as "unnamed
    # strategy", and publishing a nameless one means nothing to a user.
    names = sorted({n.strip() for n in body.publicStrategies if n.strip()})
    old = get_winrate_settings(db)
    data = {"public_strategies": names}
    save_winrate_settings(db, data)
    _log_settings_diff(db, admin.id, "winrate", old, data)
    db.commit()
    invalidate_winrate_settings_cache()
    return get_winrate_publication_settings(db, admin)


# ---------- 订阅定价设置 / subscription pricing settings ----------

@router.get("/pricing", response_model=AdminPricingSettings)
def get_pricing(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """读取订阅定价。Read subscription pricing."""
    p = get_pricing_settings(db)
    return AdminPricingSettings(
        proMonthlyPrice=float(p["pro_monthly_price"]),
        proYearlyPrice=float(p["pro_yearly_price"]),
        saleEnabled=bool(p["sale_enabled"]),
        salePercent=int(p["sale_percent"]),
        saleBadge=str(p.get("sale_badge", "")),
        saleEndAt=str(p.get("sale_end_at") or ""),
    )


@router.put("/pricing", response_model=AdminPricingSettings)
def put_pricing(
    body: AdminPricingSettings,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """保存订阅定价。Save subscription pricing.

    刻意不校验「年付是否便宜于月付×12」：定价是运营决策，年付贵于月付虽然反直觉，
    但可能是有意为之（比如只想推月付），后端不该替运营拍板。此处原先留着一个
    `if ...: pass` 的空判断表达这个意思，但空分支读起来像「这里少写了点什么」，
    不如直接写成一句话。
    Deliberately no "yearly must be cheaper than monthly x12" check: pricing is an
    operational decision, and a yearly price above 12x monthly — counter-intuitive
    as it looks — may well be intentional (e.g. steering everyone to monthly). The
    backend shouldn't overrule that. This used to be expressed as an empty
    `if ...: pass`, but an empty branch reads like something is missing; a sentence
    says it better.
    """
    # 价格必须为正、折扣不能到 100%：schema 只卡了 ge=0 / le=100，而 0 元套餐和
    # 100% 折扣都会算出 0 元订单 —— NOWPayments 直接拒收，用户侧看到的是一句
    # "支付订单创建失败"（502），没人会想到是后台把价格设成了 0。价格本身是运营
    # 决策（年付贵过月付也随他），但"0 元 PRO"不是定价，是个开不了的口子。
    # 约束写在路由里而不是 schema：那份 schema 归另一处维护，见审计报告 F-12。
    # Prices must be positive and a sale cannot reach 100%: the schema only bounds
    # ge=0 / le=100, but either extreme produces a zero-value order that
    # NOWPayments refuses, surfacing to the user as "could not create the payment"
    # with nothing pointing at the admin who typed a 0. Pricing itself stays an
    # operational call; a free PRO plan isn't pricing, it's an open door.
    if body.proMonthlyPrice <= 0 or body.proYearlyPrice <= 0:
        raise HTTPException(
            status_code=400,
            detail="套餐价格必须大于 0 / plan prices must be greater than zero",
        )
    if body.saleEnabled and body.salePercent >= 100:
        raise HTTPException(
            status_code=400,
            detail="折扣必须小于 100% / the sale percentage must be below 100",
        )
    old = get_pricing_settings(db)
    data = {
        "pro_monthly_price": body.proMonthlyPrice,
        "pro_yearly_price": body.proYearlyPrice,
        "sale_enabled": body.saleEnabled,
        "sale_percent": body.salePercent,
        "sale_badge": body.saleBadge.strip(),
        "sale_end_at": body.saleEndAt.strip() or None,
    }
    save_pricing_settings(db, data)
    _log_settings_diff(db, admin.id, "pricing", old, data)
    db.commit()
    invalidate_pricing_cache()
    return get_pricing(db, admin)


# ---------- 免费试用设置 / free-trial settings ----------

@router.get("/trial", response_model=AdminTrialSettings)
def get_trial(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """读取免费试用设置。Read free-trial settings."""
    t = get_trial_settings(db)
    return AdminTrialSettings(
        trialEnabled=bool(t["trial_enabled"]),
        trialDays=int(t["trial_days"]),
    )


@router.put("/trial", response_model=AdminTrialSettings)
def put_trial(
    body: AdminTrialSettings,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """保存免费试用设置。Save free-trial settings."""
    old = get_trial_settings(db)
    data = {
        "trial_enabled": body.trialEnabled,
        "trial_days": body.trialDays,
    }
    save_trial_settings(db, data)
    _log_settings_diff(db, admin.id, "trial", old, data)
    db.commit()
    invalidate_trial_cache()
    return get_trial(db, admin)


# ---------- 一次性邮箱闸门 / disposable-email gate ----------

@router.get("/email-gate", response_model=AdminEmailGateSettings)
def get_email_gate(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """读取一次性邮箱闸门设置。Read the disposable-email gate settings."""
    g = get_email_gate_settings(db)
    return AdminEmailGateSettings(
        disposableBlockEnabled=bool(g["disposable_block_enabled"]),
        extraBlockedDomains=list(g["extra_blocked_domains"]),
        extraAllowedDomains=list(g["extra_allowed_domains"]),
    )


@router.put("/email-gate", response_model=AdminEmailGateSettings)
def put_email_gate(
    body: AdminEmailGateSettings,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """保存一次性邮箱闸门设置。Save the disposable-email gate settings."""
    old = get_email_gate_settings(db)
    data = {
        "disposable_block_enabled": body.disposableBlockEnabled,
        "extra_blocked_domains": body.extraBlockedDomains,
        "extra_allowed_domains": body.extraAllowedDomains,
    }
    save_email_gate_settings(db, data)
    _log_settings_diff(db, admin.id, "email_gate", old, data)
    db.commit()
    invalidate_email_gate_cache()
    return get_email_gate(db, admin)


# ---------- 后端入口列表 / API entry list（2026-11-11） ----------

@router.get("/api-entries", response_model=AdminApiEntries)
def get_admin_api_entries(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """读取管理员追加的后端入口列表。Read the admin-added API entry list."""
    return AdminApiEntries(entries=get_api_entries(db))


@router.put("/api-entries", response_model=AdminApiEntries)
def put_admin_api_entries(
    body: AdminApiEntries,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """保存后端入口列表。客户端在还能连上时定期拉取，被封时切到这里的新入口。
    Save the API entry list; clients fetch it while still connected and fail over to it."""
    old = {"entries": get_api_entries(db)}
    save_api_entries(db, body.entries)
    _log_settings_diff(db, admin.id, "api_entries", old, {"entries": body.entries})
    db.commit()
    invalidate_api_entries_cache()
    return get_admin_api_entries(db, admin)


# ---------- 官方社交主页 / official social links ----------

@router.get("/social", response_model=AdminSocialSettings)
def get_social(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """读取官方社交主页地址。Read the official social links."""
    s = get_social_settings(db)
    return AdminSocialSettings(
        facebookUrl=s["facebook_url"],
        instagramUrl=s["instagram_url"],
        xUrl=s["x_url"],
        discordUrl=s["discord_url"],
        telegramUrl=s["telegram_url"],
    )


@router.put("/social", response_model=AdminSocialSettings)
def put_social(
    body: AdminSocialSettings,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """保存官方社交主页地址。Save the official social links."""
    old = get_social_settings(db)
    data = {
        "facebook_url": body.facebookUrl,
        "instagram_url": body.instagramUrl,
        "x_url": body.xUrl,
        "discord_url": body.discordUrl,
        "telegram_url": body.telegramUrl,
    }
    save_social_settings(db, data)
    _log_settings_diff(db, admin.id, "social", old, data)
    db.commit()
    invalidate_social_cache()
    return get_social(db, admin)


# ---------- 游客预览 / guest preview ----------

@router.get("/guest-preview", response_model=AdminGuestPreviewOut)
def get_guest_preview(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """游客预览开关 + 近 30 天首页漏斗（两种模式各自的访问 / 弹窗 / 点注册 / 注册成功）。
    The guest-preview switch plus 30 days of home-page funnel counters for both modes."""
    return AdminGuestPreviewOut(
        enabled=get_guest_preview_settings(db)["enabled"],
        funnel=guest_preview_funnel_rows(db),
    )


@router.put("/guest-preview", response_model=AdminGuestPreviewOut)
def put_guest_preview(
    body: AdminGuestPreviewIn,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """打开 / 关闭游客预览。关掉后首页立即回到落地页，预览接口随之 404。
    Turn the guest preview on / off. Off sends the home page back to the landing page at
    once and the preview endpoints start returning 404."""
    old = get_guest_preview_settings(db)
    data = {"enabled": body.enabled}
    save_guest_preview_settings(db, data)
    _log_settings_diff(db, admin.id, "guest_preview", old, data)
    db.commit()
    invalidate_guest_preview_cache()
    return get_guest_preview(db, admin)


# ---------- K 线历史保留策略设置 / candle-history retention settings ----------

@router.get("/candle-history", response_model=AdminCandleSettings)
def get_candle_history(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """读取 K 线历史保留天数。Read the candle-history retention window."""
    c = get_candle_settings(db)
    return AdminCandleSettings(m1RetentionDays=int(c["m1_retention_days"]))


@router.put("/candle-history", response_model=AdminCandleSettings)
def put_candle_history(
    body: AdminCandleSettings,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """保存 K 线历史保留天数（只影响 1 分钟线；其余周期永久保留）。
    Save the candle-history retention window (only affects 1-minute candles;
    other intervals are kept permanently)."""
    old = get_candle_settings(db)
    data = {"m1_retention_days": body.m1RetentionDays}
    save_candle_settings(db, data)
    _log_settings_diff(db, admin.id, "candle_history", old, data)
    db.commit()
    invalidate_candle_cache()
    return get_candle_history(db, admin)


# ---------- 自定义策略平台设置 / custom-strategy platform settings ----------

@router.get("/strategy-settings", response_model=AdminStrategySettings)
def get_strategy_platform_settings(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """读取自定义策略平台设置。Read the custom-strategy platform settings."""
    c = get_strategy_settings(db)
    return AdminStrategySettings(
        maxStrategiesPerUser=int(c["max_strategies_per_user"]),
        proOnly=bool(c["pro_only"]),
    )


@router.put("/strategy-settings", response_model=AdminStrategySettings)
def put_strategy_platform_settings(
    body: AdminStrategySettings,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """保存自定义策略平台设置（每用户策略数上限、是否 PRO 专属）。
    Save the custom-strategy platform settings (max strategies per user,
    whether the feature is PRO-exclusive)."""
    old = get_strategy_settings(db)
    data = {"max_strategies_per_user": body.maxStrategiesPerUser, "pro_only": body.proOnly}
    save_strategy_settings(db, data)
    _log_settings_diff(db, admin.id, "strategy", old, data)
    db.commit()
    invalidate_strategy_settings_cache()
    return get_strategy_platform_settings(db, admin)


# ---------- 策略交易成本设置 / strategy trading-cost settings ----------

@router.get("/strategy-costs", response_model=AdminStrategyCosts)
def get_strategy_cost_settings(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """读取策略回测/实盘的交易成本配置。
    Read the trading-cost config used by strategy backtests and live eval."""
    c = get_strategy_costs(db)
    per_symbol = [
        AdminStrategyCostEntry(
            symbol=sym,
            spread=float(v.get("spread", c["default_spread"])),
            commissionPerLot=float(v.get("commissionPerLot", c["default_commission_per_lot"])),
            slippage=float(v.get("slippage", c["default_slippage"])),
        )
        for sym, v in sorted((c.get("per_symbol") or {}).items())
    ]
    return AdminStrategyCosts(
        defaultSpread=float(c["default_spread"]),
        defaultCommissionPerLot=float(c["default_commission_per_lot"]),
        defaultSlippage=float(c["default_slippage"]),
        perSymbol=per_symbol,
    )


@router.put("/strategy-costs", response_model=AdminStrategyCosts)
def put_strategy_cost_settings(
    body: AdminStrategyCosts,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """保存交易成本配置：写审计日志、提交后失效缓存，与 candle-history 同构。
    Save the trading-cost config: audit-logged, cache invalidated after commit;
    same shape as the candle-history endpoint."""
    old = get_strategy_costs(db)
    data = {
        "default_spread": body.defaultSpread,
        "default_commission_per_lot": body.defaultCommissionPerLot,
        "default_slippage": body.defaultSlippage,
        "per_symbol": {
            e.symbol.upper(): {
                "spread": e.spread,
                "commissionPerLot": e.commissionPerLot,
                "slippage": e.slippage,
            }
            for e in body.perSymbol
        },
    }
    save_strategy_costs(db, data)
    _log_settings_diff(db, admin.id, "strategy_costs", old, data)
    db.commit()
    invalidate_strategy_costs_cache()
    return get_strategy_cost_settings(db, admin)
