"""用户、MT5 账户、登录验证 / users, MT5 accounts, sign-in tokens"""
from sqlalchemy import (
    BigInteger, Boolean, Column, DateTime, Float, ForeignKey, Integer, String, Text,
    UniqueConstraint,
)
from sqlalchemy.orm import validates

from app.core.database import Base
from .common import _now, _uuid, new_public_id


class User(Base):
    """用户 / Platform user."""
    __tablename__ = "users"

    id = Column(String, primary_key=True, default=_uuid)
    email = Column(String, unique=True, nullable=False, index=True)
    # 密码哈希：Google 登录的用户没有密码，故可空 / nullable: Google users have no password
    password_hash = Column(String, nullable=True)
    # API Token 的 SHA-256 哈希（明文只在生成时展示一次，不落库）
    # SHA-256 hash of the API token (plaintext shown once at generation, never stored)
    api_token = Column(String, unique=True, nullable=False, index=True)
    created_at = Column(DateTime, default=_now)

    # 手机号，统一存 E.164（区号+号码，如 +60123456789）。
    # 不拆成「区号」「号码」两列：拆开之后每个消费方都要自己拼，迟早有人拼错
    # （漏加号、区号带前导 0）。前端用两个输入框只是录入方式，落库前合成一个值。
    # 只做格式校验，不做短信验证——号码是「记录」不是「已验证」，别把它当成
    # 可信的身份凭据用（比如拿来做找回密码）。
    # Phone in E.164 (dial code + number). Deliberately one column, not a split
    # dial-code/number pair: every consumer would otherwise re-assemble it and
    # someone eventually gets it wrong. Format-checked only, never SMS-verified —
    # treat it as recorded, not proven, and don't build account recovery on it.
    phone = Column(String, nullable=True)
    # 是否必须提供手机号才能使用。
    #
    # 存在的唯一理由是分清「存量用户」和「新用户」：这次上线要求新注册强制填写，
    # 但已有用户豁免（产品决定）。迁移时把当时库里所有行回填为 False，之后新建的
    # 用户走模型默认值 True。这比「注册时间早于某个日期」可靠——不依赖部署时刻的
    # 时钟，也不会因为补跑迁移而误判。
    #
    # 与 google_linked_at 是同一种取舍（见 core/database.py 那段回填注释）：
    # 新规则只管这次上线之后出现的账号，老用户一个都不被追溯要求。
    #
    # Whether this account must supply a phone before using the app. Exists solely
    # to separate pre-existing users (grandfathered) from new ones: the migration
    # backfills every row present at that moment to False, and rows created later
    # take the model default of True. More reliable than comparing created_at to a
    # launch date — no dependence on deploy-time clocks, and re-running the
    # migration can't misclassify anyone. Same tradeoff as google_linked_at.
    phone_required = Column(Boolean, default=True, nullable=True)

    # 权力轴：user（默认）/ admin。与订阅等级（plan）完全独立——管理员权限
    # 不代表任何信号等级，订阅等级也不授予任何后台管理权限。
    # Power axis: user (default) / admin. Fully independent of `plan` — admin
    # rights don't imply any signal tier, and no plan grants admin rights.
    role = Column(String, default="user", nullable=False)
    # 商业轴：FREE（默认）/ PRO。两级各自的定位与权益见
    # services/plans.py 顶部说明。
    # Business axis: FREE (default) / PRO. See the header of
    # services/plans.py for what each tier means and grants.
    plan = Column(String, default="FREE", nullable=False)
    # 订阅到期时间，空 = 永久（内部赠送/内测用户不设到期）。
    # Subscription expiry; null = never expires (comp/beta users typically unset).
    plan_expires_at = Column(DateTime, nullable=True)
    # 内部备注，供管理员留痕（如"KOL 合作赠送"），不展示给用户本人。
    # Internal note for admins (e.g. "KOL partnership grant"); never shown to the user.
    plan_note = Column(String, nullable=True)
    # 免费试用：领取时间（终身一次的凭据，NULL=从未用过）；是否处于试用期
    # （试用领取时置 True，付费转正/到期降级/管理员改动时清 False）。
    # Free trial: claim time (lifetime-once credential; NULL = never used), and
    # whether the current PRO is a trial (set on claim; cleared on paid
    # conversion, expiry downgrade, or any admin plan change).
    trial_used_at = Column(DateTime, nullable=True)
    plan_is_trial = Column(Boolean, default=False, nullable=False)
    # 注册来源归因：经邀请链接注册时写入该链接的 code，此后永不改动。注册人数
    # 统计按它分组——与 plan_note 里的标记名快照解耦，管理员手改备注不影响统计
    # （见 routers/invite/ 的 apply_invite 与 admin 列表的 GROUP BY）。
    # Signup attribution: the invite link's code, written once at registration
    # and never changed. Registration counts group by this column — decoupled
    # from the label snapshot in plan_note, so admins editing notes can't skew
    # the stats (see apply_invite in routers/invite/).
    invite_code = Column(String, nullable=True)
    # rev 50：归属代理（users.id）。与 invite_code（来源）分开存：注册时如果带的是代理链接，
    # 写入那条链接当时的主人；之后只有管理员手动改、撤销代理、转链接时勾了「连同客户迁移」
    # 才会变——链接被删、停用、转手都不会把客户带走。代理本人在树上的位置只看 AgentNode，
    # 这一列对代理本人不参与任何范围判断。软引用（ALTER 路径不建外键，同 competition_id）。
    # rev 50: the owning agent (users.id), stored apart from invite_code (the
    # source). Written at signup from the agent link's owner at that moment;
    # changed only by an admin, by revoking an agent, or by a link transfer with
    # "move customers" ticked — deleting, disabling or reassigning a link never
    # moves customers. An agent's own place in the tree is AgentNode only.
    agent_user_id = Column(String, nullable=True, index=True)
    # 最近一次带凭证请求的时间，用于计算 DAU；在 get_current_user 里限流更新
    # （同一用户 5 分钟内只写一次库），避免每个请求都触发一次 UPDATE。
    # Last authenticated request time, used to compute DAU; throttled in
    # get_current_user (written at most once per 5 minutes per user) to avoid
    # an UPDATE on every single request.
    last_active_at = Column(DateTime, nullable=True)
    # 最后所在地区（rev 48，用户分布地图）：每次记录 IP 时同步更新，长期保留；
    # 完整 IP 在 user_ips 里只留 90 天。台湾 / 香港 / 澳门只写名字。
    # Last known region (rev 48): updated on every IP record, kept long-term; the
    # raw IPs in user_ips are kept 90 days. TW/HK/MO are plain names.
    geo_country = Column(String, nullable=True)
    geo_country_code = Column(String, nullable=True)
    geo_province = Column(String, nullable=True)
    geo_city = Column(String, nullable=True)
    geo_at = Column(DateTime, nullable=True)
    # 该用户最近一次上报的 Bridge 桌面程序版本号（如 "1.3.15"），随
    # POST /api/bridge/poll 上报，用于网页端提示"有新版本 Bridge 可更新"。
    # 空表示还没连过带这个字段的新版 Bridge（或从未连过）。
    # This user's most recently reported Bridge desktop app version (e.g.
    # "1.3.15"), reported via POST /api/bridge/poll, used to power the web
    # app's "a newer Bridge is available" notice. Null means no Bridge build
    # carrying this field has reported in yet (or none ever has).
    bridge_version = Column(String, nullable=True)
    # 会话版本号：写进每个 JWT 的 "tv" 字段，登录时校验必须与当前值一致。
    # 改密码时自增一次，使改密前签发的所有旧 token（包括被盗的）立即失效；
    # 改密的这次请求会拿到一个带新版本号的 token 作为响应，避免用户改完自己
    # 的密码后被自己刚发起的这次操作反手登出。
    # Session/token version: stamped into every JWT's "tv" claim; login
    # requires it to match the current value. Incremented on password change,
    # instantly invalidating every token (including a stolen one) issued
    # before the change; the password-change request itself gets back a
    # freshly stamped token so the user isn't logged out by their own action.
    token_version = Column(Integer, default=0, nullable=False)
    # 账号被管理员停用的时刻；null = 正常。停用与 plan 是两件事：
    #
    #   plan = FREE   「你能用，但没有付费权益」——这是**等级**
    #   disabled_at   「你不能用」——这是**闸门**
    #
    # 之所以要分开：此前遇到恶意用户只能把他降成 FREE，而 FREE 仍然能登录、能下单、
    # 能上榜，等于没处理。把两者混在 plan 里会让「免费用户」和「被封的人」共用一条
    # 判断，任何一处写 `if plan == "FREE"` 的地方都会跟着变味。
    #
    # 判定点在 services/deps.get_current_user：停用后**所有**需要登录的接口一律 403，
    # 不是只挡登录——已经拿着有效 token 的会话必须立刻失效，否则封号要等 30 天 token
    # 过期才生效。停用时同步自增 token_version，滑动续期也就跟着断了。
    #
    # 停用不删数据、不动 plan、不动成绩：恢复时只要清掉这一列即可，历史与归因都还在
    # （与 mt5_accounts.revoked_at 的软删同一思路）。
    #
    # When an admin disabled this account; null = normal. Disabling is a gate, not a
    # tier: plan=FREE still means "may use the product", so reusing plan for bans made
    # every `if plan == "FREE"` branch ambiguous. Enforced in get_current_user, so every
    # authenticated endpoint refuses — not just login — otherwise a ban would not take
    # effect until the 30-day token expired. Nothing is deleted; clearing the column
    # restores the account with its history intact.
    disabled_at = Column(DateTime, nullable=True)
    # 停用原因，给管理员自己看的备注，也会原样回给被停用的用户（所以别写内部黑话）。
    # Reason shown to the admin and echoed to the disabled user — keep it presentable.
    disabled_reason = Column(String, nullable=True)
    # 该邮箱首次成功通过 Google 验证的时间；null = 从未通过 Google 验证过。
    # 唯一用途：区分"账号预劫持"防护里两种表面相同、实质不同的情况——
    # ① 攻击者抢先用受害者邮箱注册了密码账号，受害者第一次尝试 Google 登录
    #    时，此邮箱的 Google 身份从未被验证过，必须拒绝（见 routers/auth.py
    #    google_login 的说明）；
    # ② 用户本来就是通过 Google 登录创建的账号（此刻即验证成功，见
    #    google_login 里创建分支），后来自己在账户设置里为账号加了一个密码
    #    （见 routers/account.py 的 change_password）——这个邮箱的 Google 身份
    #    早就验证过，用密码登录是他自己的选择，不该反过来把 Google 登录堵死。
    # 没有这个字段时两种情况在"password_hash 是否非空"这一个信号上完全无法
    # 区分，导致②被误杀——这正是 2026-07 报告的"设置密码后再也无法用 Google
    # 登录"的问题根因。
    # When this email first passed Google verification; null = never verified
    # via Google. Sole purpose: disambiguate two situations the account-
    # pre-hijack guard otherwise can't tell apart from "password_hash is set"
    # alone — ① an attacker pre-registered the victim's email with a password
    # before the victim's first Google login ever verifies that email (must
    # stay blocked, see google_login's docstring); ② the account originated
    # from Google login itself (verified at creation, see google_login's
    # create branch) and the user later chose to add a password from their own
    # account settings (see account.py's change_password) — this email's
    # Google identity was already verified, so choosing to also use a password
    # is the user's own choice and must not lock out Google login afterward.
    # Without this field the two are indistinguishable, wrongly blocking ②,
    # which is exactly the "can't use Google login after setting a password"
    # bug reported 2026-07.
    google_linked_at = Column(DateTime, nullable=True)
    # 邮箱验证通过的时间；NULL = 还没验证。软拦截：没验证照样能登录、能看，只是
    # 绑定 MT5 与领 PRO 试用要先验证（见 services/deps.require_verified_email）。
    # 迁移时存量用户一律回填为已验证（rev 32），Google 注册的账号创建即验证；
    # 只有上线之后用邮箱密码注册的新账号会是 NULL。
    # When the email address was verified; NULL = not yet. A soft gate: unverified
    # users can still sign in and browse, but binding MT5 and claiming a PRO trial
    # require it (see services/deps.require_verified_email). Every pre-existing
    # row is backfilled as verified (rev 32) and Google sign-ups are verified at
    # creation, so only password sign-ups after launch start out NULL.
    email_verified_at = Column(DateTime, nullable=True)
    nickname = Column(String, nullable=True)            # 2-20 字，榜单/主页原样展示；保留词校验在写入端
    # 重名判定用的归一形式（NFKC + 去空白 + 小写，见 gamification.nickname_key），
    # 唯一索引建在它上面而不是 nickname：显示要保留用户敲的原样大小写与空格，
    # 但「Alice」「alice」「a l i c e」必须算同一个名字。两列永远同写，nickname
    # 为空时它也为空（NULL 在两种库里都不参与唯一性，所以未设昵称的人不互相冲突）。
    # Normalized form used for uniqueness (see gamification.nickname_key). The
    # unique index sits here rather than on nickname so display keeps the user's
    # own casing and spacing while "Alice" / "alice" / "a l i c e" still collide.
    # Always written together with nickname; NULL when unset, and NULL doesn't
    # participate in uniqueness on either backend, so unset users never clash.
    nickname_key = Column(String, nullable=True)
    # 2026-09-19 起不再参与任何展示判定：榜单与公开主页一律展示昵称原样，藏的
    # 换成了账户号（gamification.identity.mask_account），账户页那个开关也下线了。
    # 列与 PATCH /auth/profile 的入参保留，纯为不动既有数据与接口形状——谁要重新
    # 启用它，先确认是不是在推翻那次决定。
    # No longer read by any display path as of 2026-09-19: boards and public
    # profiles always show the nickname as typed and what's hidden is the account
    # number instead (gamification.identity.mask_account); the account-page switch
    # is gone. The column and the PATCH /auth/profile field stay so stored data and
    # the API shape are untouched — re-enabling it means reversing that decision.
    nickname_public = Column(Boolean, nullable=False, default=False)
    leaderboard_opt_out = Column(Boolean, nullable=False, default=False)
    equipped_badge = Column(String, nullable=True)      # 佩戴的勋章 id，只能佩戴已获得的
    # 佩戴的全部勋章（有序，逗号分隔，最多 3 枚），第一枚即上面的默认。两列同写：
    # equipped_badge 是派生值，榜单/比赛/auth 那几条读单枚的路径一行不用改。空串 = 全部卸下。
    # All equipped badges (ordered, comma-separated, max 3); the first is the default
    # above. Written together: equipped_badge is derived, so the leaderboard /
    # competition / auth paths that read a single id stay untouched. Empty string = none.
    equipped_badges = Column(String, nullable=True)
    # 公开主页（2026-09-07）：public_id 是主页 URL 与榜单行 profileId 用的不透明
    # 标识（见 new_public_id）；stats_public 是「允许他人在我的主页看到综合胜率
    # 与考核笔数」开关，默认关。迁移 rev 18 给存量用户回填 public_id。
    # Public profile (2026-09-07): public_id is the opaque token used in the
    # profile URL and as the board rows' profileId (see new_public_id);
    # stats_public is the "let others see my win rate / trade count" switch,
    # off by default. Migration rev 18 backfills public_id for existing users.
    public_id = Column(String(16), unique=True, nullable=True, default=new_public_id)
    stats_public = Column(Boolean, nullable=False, default=False)
    # 规范邮箱（rev 40，见 services/email_domains.canonical_email）：小写、去 "+标签"、
    # Gmail 再去点。只用于判「是不是同一个收件箱」——注册查重、试用防别名白嫖。
    # 有索引但**不唯一**：上线前线上可能已经有别名重复的账号，加唯一约束会让迁移
    # 直接失败。不需要任何调用点手写：下面的 validates 在每次给 email 赋值时（含
    # 构造函数）同步算好，新的建号路径不会漏。
    # Canonical email (rev 40): lowercase, "+tag" stripped, Gmail dots removed.
    # Only answers "same mailbox?" — the registration duplicate check and the
    # trial alias guard. Indexed but NOT unique: production may already hold alias
    # duplicates and a unique constraint would fail the migration. No call site
    # sets it by hand: the validator below fills it on every email assignment
    # (constructor included), so a new creation path can't forget it.
    email_canonical = Column(String, nullable=True, index=True)

    # 客服台（rev 41，设计 2026-10-17 §2.1）：仅 role='support' 时有意义。
    # support_tier：internal（内部）/ outsourced（外包）；NULL 按外包处理（最小权限）。
    # support_reveal_limit：外包每日「查看完整电话」上限，NULL = 用全局设置
    # support_outsourced_reveal_daily。
    # Support desk (rev 41): meaningful only for role='support'. A NULL tier is
    # treated as outsourced (least privilege); a NULL reveal limit uses the global
    # support_outsourced_reveal_daily setting.
    support_tier = Column(String, nullable=True)
    support_reveal_limit = Column(Integer, nullable=True)
    # 用户要求「不再联系」的时刻（rev 41）：之后的跟进分配一律拦截。
    # When the user asked not to be contacted again; blocks future follow-up assignment.
    do_not_contact_at = Column(DateTime, nullable=True)

    @validates("email")
    def _sync_email_canonical(self, _key, value):
        from app.services.email_domains import canonical_email

        self.email_canonical = canonical_email(value) if value else None
        return value


# 说明：旧的 EABinding（ea_bindings 表，EA 单账号绑定）已随 EA 接入方式移除。
# 生产库中的旧表保留不删，只是不再读写；多账号统一使用 MT5Account。
# Note: the legacy EABinding model (ea_bindings, single-account EA binding) was
# removed together with the EA integrations. The old table is left in place in
# production but no longer read or written; MT5Account is the single source.


class MT5Account(Base):
    """单个 MT5 账号（一个用户可挂多个）。
    A single MT5 account (a user may bind multiple).
    由桥接程序或 EA 上报，用 (user_id, login, server) 唯一标识。
    Reported by the bridge app or EA, identified by (user_id, login, server).
    """
    __tablename__ = "mt5_accounts"
    __table_args__ = (
        UniqueConstraint("user_id", "login", "server", name="uq_user_login_server"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    login = Column(String, nullable=False)
    server = Column(String, nullable=True)
    # 来源：bridge（Python 程序）/ ea（MT5 EA）/ source of the report
    source = Column(String, default="bridge")
    account_name = Column(String, nullable=True)
    account_currency = Column(String, nullable=True)
    balance = Column(Float, nullable=True)
    equity = Column(Float, nullable=True)
    # 已用保证金（占用的预付款，账户货币）。网页端拿它和 equity 算保证金比例
    # （equity / margin × 100%，即 MT5 终端里的「预付款比例」）。
    # NULL = 还没刷新过（rev 24 之前的存量行、或刚绑完还没走过一轮资金刷新）；
    # 0 = 券商说的「当前没有占用保证金」，也就是空仓——两者前端都显示「—」，
    # 但别把 NULL 写成 0：那等于把"不知道"说成"确定空仓"。
    # gateway 侧每轮资金刷新写；bridge 侧要 1.4.1 及以上才上报，旧版保持 NULL。
    # Margin in use (account currency). The web app derives the margin level
    # from it (equity / margin, MT5's "margin level"). NULL = never refreshed
    # (legacy rows, or a fresh bind before its first funds tick); 0 = the broker
    # says nothing is tied up. Both render as "—", but NULL must never be
    # written as 0 — that turns "unknown" into "certainly flat".
    margin = Column(Float, nullable=True)
    leverage = Column(Integer, nullable=True)
    company = Column(String, nullable=True)
    # 该账号的品种后缀（如 ".sc"）/ symbol suffix for this account
    symbol_suffix = Column(String, nullable=True, default="")
    # 券商侧的组名（如 "real\\forex\\standard"）。列名刻意不叫 group：那是
    # PostgreSQL 的保留字，而本项目的迁移走裸 SQL 的 ALTER TABLE，撞上就得处处加引号。
    # 存原始值而不是只存判定结果，有两个用处：① 运维能核对"这个账号到底在哪个组"，
    # ② 前缀规则改了之后可以重新判定，不必等券商那边有任何变化。
    # 目前只有 gateway 通道会写（组名由券商 Manager API 给出）；bridge 通道拿不到组名。
    # The broker-side group name. Deliberately not named `group` — that's a
    # PostgreSQL reserved word and this project's migrations use raw ALTER TABLE.
    # The raw value is kept (not just the verdict) so ops can audit it and so a
    # changed prefix rule can re-classify without waiting on the broker.
    mt5_group = Column(String, nullable=True)
    # 账户类型：0=模拟 1=竞赛 2=实盘，NULL=未知。取值与 MT5 的 ACCOUNT_TRADE_MODE
    # 一致，好让两条通道共用这一列——gateway 侧由组名判定（见 services/account_type.py），
    # bridge 侧由客户端上报 account_info().trade_mode。
    #
    # ⚠ 两条来源的可信度**不对等**：gateway 的组名来自券商、经本平台服务端取得，用户
    # 碰不到；bridge 的值来自用户自己电脑上的程序，理论上可伪造或故意缺省。凡是"对外
    # 代表用户成绩"的统计都应当知道这个差别。
    # Account type (0=demo, 1=contest, 2=real, NULL=unknown), same values as
    # MT5's ACCOUNT_TRADE_MODE so both channels share the column. Gateway derives
    # it from the broker's group name; bridge self-reports it. The two are NOT
    # equally trustworthy — see the note above.
    trade_mode = Column(Integer, nullable=True)
    # trade_mode 是怎么来的（services/account_type.py 的 SOURCE_*）：group=券商组名、
    # login_rule=后台登录号段规则、server_rule=后台服务器名规则/含 demo 字样，这三种
    # 用户碰不到；self=桥接程序自报、未经核实。管理端榜单预览按它标「自报」，每小时
    # 循环会拿规则重判 self 行。NULL = 还没判定或 rev 15 之前的行。
    # Provenance of trade_mode: group / login_rule / server_rule are broker- or
    # admin-derived and out of the user's reach; self is the bridge's own claim,
    # unverified. Admin previews flag self rows; the hourly loop re-checks them.
    trade_mode_source = Column(String, nullable=True)
    # 绑定当时券商记录的「上次改密码时间」（Unix 秒），只有 gateway 通道写。
    #
    # **为什么需要**：gateway 绑定只在验证那一刻校验一次主密码，之后读持仓、
    # 下单全部由 manager 代劳，不再经过用户密码。也就是说这条链路上没有任何
    # 可过期的凭证——用户改了密码、账号转手、密码被券商重置，旧绑定照样能代客
    # 下单。这一列是补上撤销能力的唯一依据：每轮资金刷新拿券商侧的当前值来比，
    # 对不上就说明绑定时的那次授权已经作废（见 routers/gateway.py）。
    #
    # NULL 表示**没有信号**，不是「时间为 0」：券商服务器不填这个字段、网关是旧
    # 版本、或这一行是本列上线前就绑好的历史绑定。这三种都不撤销任何东西——
    # 宁可这道闸在某家券商上不生效，也不能因为读不到值就把所有人踢下线。
    #
    # Unix seconds of the account's last password change as recorded by the
    # broker at bind time; gateway channel only. A gateway bind checks the main
    # password exactly once and everything afterwards runs through the manager,
    # so the link holds no expirable credential — a changed password, a sold
    # account or a broker-side reset all leave the old binding fully able to
    # trade. This column is what makes revocation possible. NULL means "no
    # signal" (server doesn't fill it, old gateway, or a pre-existing binding),
    # never "time zero", and revokes nothing.
    pass_change_at = Column(BigInteger, nullable=True)
    # 绑定失效时刻与原因。非 NULL = 这次绑定已撤销：不下单、不轮询、界面上显示
    # 「需重新验证」，用户重新输一次主密码即可恢复（verify 会清空这两列）。
    #
    # 不直接删行：订单与平仓明细都按 (user, login) 关联，删了会让历史战绩失去
    # 归属；用户重新验证后也不必从头再来一次。
    #
    # When the binding was revoked and why. Non-NULL means: no orders, no
    # polling, and the UI asks for re-verification (which clears both columns).
    # The row is kept rather than deleted because orders and closed trades are
    # keyed by (user, login) and dropping it would orphan the user's history.
    revoked_at = Column(DateTime, nullable=True)
    revoked_reason = Column(String, nullable=True)
    # 重新绑定后还没补完的成交从哪一刻起（rev 65），只有 gateway 通道写。断开期间的平仓和出入金
    # 要从这里往后补扫；补完并刷新余额后清空。非 NULL 期间不对账、不进周期榜（见
    # gateway_binding.reopen、boards.baselines.unlinked_accounts）。
    # Deals still to be fetched after a re-bind start here (rev 65, gateway only). Cleared once the
    # gap has been scanned and the balance refreshed; until then the account is neither reconciled
    # nor ranked.
    catchup_from = Column(DateTime, nullable=True)
    # 券商 MT5 服务器墙钟相对 UTC 的偏移（秒，半小时的整数倍），只有 gateway 通道写。
    #
    # Manager API 给的成交时间是服务器本地时间，不是 UTC；平仓腿落库前必须减掉这个
    # 偏移（见 routers/gateway.observe_server_offset）。偏移是从「本平台开仓腿的服务器
    # 时间 − 我们自己 orders.created_at」观测出来的，以前只放在进程内存里：后端一重启
    # 就忘，要等该账号再出现一笔本平台开仓才学得回来，学不回来就按 0 处理——而
    # closed_trades 按 deal_ticket 去重，错的时间一旦入库就永远不会自愈。存到这里之后
    # 重启即可读回；NULL = 从未观测到（不是 0）。
    #
    # Offset of the broker's MT5 server clock from UTC (seconds, half-hour multiple),
    # gateway channel only. Deal times from the Manager API are server-local, so
    # closing legs subtract this before persisting. Previously memory-only: lost on
    # restart, re-learned only when the account next opened a platform position,
    # and treated as 0 until then — while closed_trades dedupes on deal_ticket, so a
    # wrong timestamp never self-corrects. NULL means never observed, not zero.
    server_utc_offset = Column(Integer, nullable=True)
    online = Column(Boolean, default=False)
    last_heartbeat = Column(DateTime, nullable=True)


class UserPref(Base):
    """用户通用偏好（跨设备同步），每个用户一条 JSON 文档。
    Generic per-user preferences (cross-device sync), one JSON document per user.
    用于信号面板等界面设置的云端同步 / used to sync UI settings like the signals panel.
    """
    __tablename__ = "user_prefs"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, unique=True, index=True)
    # 偏好 JSON 文档（按命名空间存放，如 {"signals": {...}}）/ prefs JSON keyed by namespace
    data = Column(Text, default="{}")
    updated_at = Column(DateTime, default=_now, onupdate=_now)


class PasswordResetToken(Base):
    """找回密码的一次性令牌。

    **只存哈希，不存明文**——和 `users.api_token` 同一个道理：这张表落在
    Supabase 上，备份、只读副本、任何一次误导出都会带走它。存明文等于把「谁都
    能改任意账号密码」这件事写进了数据库；存哈希则即使整表泄露，攻击者手里也
    只有一堆改不回去的摘要。明文只在生成那一刻出现在发出去的那封邮件里。

    **不复用 JWT。** JWT 做不到这里必须有的三件事：单次使用（用过即作废）、
    可撤销（改完密码把这个人其余未用的令牌一起作废）、可审计（什么时候申请的、
    用没用过）。无状态正是它在这个场景下的缺点。

    `used_at` 而不是删行：留着才看得出「这个链接被用过了」与「这个链接根本不
    存在」的区别——排查用户报「链接点了没反应」时，这两种情况的处理完全不同。
    过期与已用的行由申请新链接时顺手清理（见 routers/auth.py）。

    One-time password-reset tokens. Only the hash is stored, for the same reason
    as users.api_token: this table lives in a managed Postgres with backups and
    replicas, and a plaintext token there would mean anyone holding a dump can
    change any password. The plaintext exists only inside the email that was
    sent. Deliberately not a JWT — statelessness costs the three properties that
    matter here: single use, revocability, and an audit trail. Rows are marked
    used rather than deleted so "already used" stays distinguishable from "never
    existed" when a user reports a dead link.
    """

    __tablename__ = "password_reset_tokens"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    # 明文令牌的 SHA-256 / SHA-256 of the plaintext token
    token_hash = Column(String, unique=True, nullable=False, index=True)
    expires_at = Column(DateTime, nullable=False)
    used_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=_now)
    # 申请来源 IP，仅用于事后排查滥用；不参与任何判定。
    # Requesting IP, for abuse forensics only; never part of any decision.
    requested_ip = Column(String, nullable=True)


class EmailVerificationToken(Base):
    """注册邮箱验证的令牌。与 PasswordResetToken 同样只存哈希。

    与找回密码令牌的区别是**用过之后再点仍算成功**：验证是幂等的（已验证的人
    再验证一次什么都不改变），而邮件网关预抓取、React 开发模式下的双发、用户
    手快点两下都会让同一个链接被请求不止一次——第二次报「链接已失效」只会让
    人以为没验证成功。`used_at` 只作记录。

    Sign-up email verification tokens; hash-only like PasswordResetToken. Unlike
    reset tokens, a used token still answers success: verification is
    idempotent, and gateway prefetch or a double click would otherwise show a
    real user "link expired" right after it worked. `used_at` is bookkeeping.
    """

    __tablename__ = "email_verification_tokens"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    # 明文令牌的 SHA-256 / SHA-256 of the plaintext token
    token_hash = Column(String, unique=True, nullable=False, index=True)
    expires_at = Column(DateTime, nullable=False)
    used_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=_now)
