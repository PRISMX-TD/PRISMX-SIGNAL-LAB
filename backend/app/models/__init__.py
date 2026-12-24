"""ORM 数据模型 / ORM data models."""
import secrets
import uuid
from datetime import datetime, timezone

from sqlalchemy import BigInteger, Boolean, Column, Date, DateTime, Float, ForeignKey, Index, Integer, String, Text, UniqueConstraint, text
from sqlalchemy.orm import relationship, validates

from app.core.database import Base


def _uuid() -> str:
    return str(uuid.uuid4())


def _now() -> datetime:
    return datetime.now(timezone.utc)


# 公开主页标识：10 位随机串，字符集去掉易混的 0/o/1/l。与 user_id 无关、不可
# 枚举，是榜面上「点名字进主页」唯一下发给用户端的身份标识（设计 §4.3 的
# 「不下发 user_id」契约不变）。32^10 ≈ 1e15，撞键概率可忽略，但列上仍有唯一约束兜底。
# Public profile id: 10 random chars from an alphabet without the confusable
# 0/o/1/l. Unrelated to user_id and not enumerable — the only identity token
# the user-facing board rows carry for "click a name to open a profile" (the
# §4.3 "no user_id" contract stands). 32^10 ≈ 1e15 makes collisions negligible;
# the unique constraint on the column is the backstop.
PUBLIC_ID_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789"


def new_public_id() -> str:
    return "".join(secrets.choice(PUBLIC_ID_ALPHABET) for _ in range(10))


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
    # （见 routers/invite.py 的 apply_invite 与 admin 列表的 GROUP BY）。
    # Signup attribution: the invite link's code, written once at registration
    # and never changed. Registration counts group by this column — decoupled
    # from the label snapshot in plan_note, so admins editing notes can't skew
    # the stats (see apply_invite in routers/invite.py).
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


# 外部策略信号的来源：TradingView 警报与 MT5 信号 EA。胜率统计只看这两类，
# 不含 mock 引擎。新增来源时在这里补上，统计口径自动跟随。
# Sources of external strategy signals: TradingView alerts and the MT5 signal
# EA. Win-rate stats count only these (never the mock engine); add new sources
# here and every stats query follows.
EXTERNAL_SIGNAL_SOURCES = ("tradingview", "mt5")


class Signal(Base):
    """交易信号 / Trading signal."""
    __tablename__ = "signals"
    __table_args__ = (
        # 过期扫描按 (status, expire_at) 查询 / expiry sweep filters on (status, expire_at)
        Index("idx_signals_status_expire", "status", "expire_at"),
        # 行情驱动的胜负判定按 (symbol, result) 查询"该品种下所有未判定信号"，
        # 与 status/expire_at 完全独立——一个信号过期后仍可能继续追踪到胜负。
        # Price-driven resolution looks up "all unresolved signals for a symbol"
        # by (symbol, result); independent of status/expire_at — a signal can
        # keep being tracked toward a result after it's already EXPIRED for
        # trading purposes.
        Index("idx_signals_symbol_result", "symbol", "result"),
        # 信号列表（created_at 倒序前 50）、每日计数与回放（created_at 窗口）；
        # 胜率/策略分析先按 source 过滤再取时间窗口（rev 29）。
        # The list (newest 50), daily counts and replay window on created_at;
        # win rate / strategy analysis filter on source then a time window (rev 29).
        Index("idx_signals_created_at", "created_at"),
        Index("idx_signals_source_created", "source", "created_at"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    symbol = Column(String, nullable=False)
    side = Column(String, nullable=False)  # BUY / SELL
    entry = Column(Float)
    stop_loss = Column(Float)
    take_profit = Column(Float)
    indicator = Column(String)
    # 来源：mock 内置引擎 / tradingview Webhook / mt5 信号 EA / source of the signal
    source = Column(String, default="mock")
    # 外部唯一编号（如 TradingView 警报自带的 id），用于去重，可空。
    # External unique id (e.g. from a TradingView alert) for dedup; nullable.
    external_id = Column(String, nullable=True, unique=True, index=True)
    status = Column(String, default="ACTIVE")  # ACTIVE / EXPIRED
    created_at = Column(DateTime, default=_now)
    expire_at = Column(DateTime, nullable=True)

    # 胜负判定：与 status 完全独立的第二条状态线。信号一出现即视为已进场，
    # 不受 10 分钟 status 过期影响，一直追踪到真正碰到止盈/止损，或超过
    # SIGNAL_STALE_DAYS 仍无行情更新（判定为 STALE，数据源可能中断，不计入胜率）。
    # Result: a second status axis, fully independent of `status`. A signal is
    # treated as entered the moment it's created; tracking isn't cut off by the
    # 10-minute `status` expiry — it continues until price actually reaches TP
    # or SL, or until SIGNAL_STALE_DAYS pass with no price update at all (marked
    # STALE — likely a feed gap — and excluded from win-rate stats).
    result = Column(String, default="PENDING")  # PENDING / HIT_TP / HIT_SL / STALE
    resolved_at = Column(DateTime, nullable=True)
    # 价格基线：首次被行情判定逻辑观测到时的该品种 K 线高/低点快照。首次
    # 观测只记录基线、不判定胜负——那根 K 线可能早于信号创建就已经在形成，
    # 其高低点会混入信号创建前的价格波动。此后只有超出基线的新极值才计入
    # 判定，见 services/signal_resolution.py。
    # Price baseline: a snapshot of the symbol's bar high/low the first time
    # win/loss resolution observes this signal. The first observation only
    # records the baseline and never resolves — that bar may have started
    # forming before the signal existed, so its high/low can include
    # pre-signal price action. Only extremes beyond the baseline count from
    # then on; see services/signal_resolution.py.
    baseline_high = Column(Float, nullable=True)
    baseline_low = Column(Float, nullable=True)


class Order(Base):
    """下单指令与回执 / Order command and execution result."""
    __tablename__ = "orders"
    __table_args__ = (
        UniqueConstraint("user_id", "client_order_id", name="uq_user_client_order"),
        # 后台清扫按 status 查询 / the stale-order sweep filters on status
        Index("idx_orders_status", "status"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    signal_id = Column(String, ForeignKey("signals.id"), nullable=True)
    # 下单来源：STRATEGY = 个人策略信号；NULL = 按 signal_id 判跟单 / 图表（见 order_source_tag）
    # Order source: STRATEGY for personal strategy signals; NULL = SIG/CHART by signal_id.
    source = Column(String, nullable=True)
    client_order_id = Column(String, nullable=False)
    # 指令类型：ORDER 开仓 / CLOSE 平仓（含部分）/ MODIFY 改 SL·TP /
    #           PENDING 挂单（限价·止损）/ MODIFY_PENDING 改挂单 / CANCEL_PENDING 撤挂单
    # command action: ORDER (open) / CLOSE (incl. partial) / MODIFY (SL·TP) /
    #                 PENDING (place a limit·stop order) / MODIFY_PENDING (change its
    #                 trigger·SL·TP) / CANCEL_PENDING (remove one)
    action = Column(String, default="ORDER")
    symbol = Column(String, nullable=False)
    side = Column(String, nullable=False)
    volume = Column(Float, nullable=False)
    # 目标持仓 ticket（平仓/改单用）/ target position ticket (close/modify)
    #
    # 必须是 BigInteger 而不是 Integer：MT5 的票号是 ulong，而 Postgres 的 Integer
    # 是 int4，上限 2,147,483,647。越界的后果不是"存不下就截断"，是 commit 抛
    # DataError——成交之后才落库失败，于是真已成交的单被记成"指令超时未执行"，
    # 用户看到失败就重下，仓位翻倍。SQLite 的 INTEGER 本来就是 64 位，所以这条
    # 只对生产的 Postgres 有意义（迁移见 rev 25）。
    #
    # Must be BigInteger, not Integer: MT5 tickets are ulong while Postgres
    # Integer is int4 (max 2,147,483,647). Overflow does not truncate — it raises
    # DataError at commit, *after* the trade filled, so a real fill is recorded as
    # never-executed and the user re-places it. SQLite's INTEGER is already
    # 64-bit, so this matters only for production Postgres (see rev 25).
    ticket = Column(BigInteger, nullable=True)
    # 自定义/目标止损止盈（绝对价）/ custom or target SL & TP (absolute price)
    sl = Column(Float, nullable=True)
    tp = Column(Float, nullable=True)
    # 挂单的触发价（action=PENDING 时必填；其余指令为空）。
    #
    # 不复用 filled_price：那一列记的是"实际成交在哪"，是回执；这一列是"要在哪
    # 触发"，是指令。挂单成交后两者都有值且通常不相等（滑点、跳空），混在一列里
    # 会让"用户挂在哪"这个信息在成交那一刻被回执覆盖掉。
    #
    # The pending order's trigger price (required when action=PENDING, null
    # otherwise). Deliberately not reusing filled_price: that column records where
    # the order actually filled (a receipt), this one where it was asked to trigger
    # (a command). Both exist once a pending order fills and they usually differ, so
    # sharing a column would let the receipt erase where the user placed it.
    price = Column(Float, nullable=True)
    # 挂单类型：BUY_LIMIT / SELL_LIMIT / BUY_STOP / SELL_STOP（action=PENDING 时必填）。
    #
    # 显式存下来，而不是在执行层按「触发价在现价哪一侧」现推：限价和止损是两种
    # 完全相反的意图（一个在更好的价位等回调，一个在突破后追），而价格随时在动。
    # 桥接通道的指令最长可以在库里躺 5 分钟才被取走，那期间价格穿过触发价的话，
    # 现推就会把用户下的限价单静默变成止损单——方向一样、意图相反。
    #
    # The pending order's MT5 type. Stored rather than derived at execution time from
    # "which side of the market is the trigger price on": limit and stop are opposite
    # intents, and the market moves. A bridge command can sit up to five minutes
    # before it is fetched; if the price crosses the trigger in that window, deriving
    # would silently turn the user's limit order into a stop order.
    pending_type = Column(String, nullable=True)
    # 目标 MT5 账号 login（多账号路由用）/ target MT5 login for routing
    mt5_login = Column(String, nullable=True)
    status = Column(String, default="PENDING")  # PENDING / FILLED / REJECTED / FAILED / CANCELLED
    # 是否已下发给 EA（轮询模式用）/ delivered to EA (used by polling mode)
    delivered = Column(Boolean, default=False)
    # 最近一次下发时间，用于超时重发判定 / last delivery time, for ack-timeout re-delivery
    delivered_at = Column(DateTime, nullable=True)
    mt5_ticket = Column(BigInteger, nullable=True)  # 64 位，理由见上面的 ticket / 64-bit, see ticket above
    # 成交后的真实仓位号。mt5_ticket 存的是订单号或成交号，与仓位号是不同的编号
    # 体系，不能拿来匹配平仓成交。Gateway 开仓后反查填入；Bridge 侧为空（那边靠
    # 魔术号码判归属，不需要这个）。
    # The real position id after a fill. mt5_ticket holds an order or deal ticket,
    # a different numbering space, so it can't be matched against closing deals.
    # Filled in for gateway opens; stays null for bridge (which attributes by
    # magic number and doesn't need it).
    mt5_position = Column(BigInteger, nullable=True)  # 64 位，理由见上面的 ticket / 64-bit, see ticket above
    filled_price = Column(Float, nullable=True)
    message = Column(String, nullable=True)
    trade_mode = Column(Integer, nullable=True)  # 成交时从账号行拷贝的不可变快照；-1=确认无法判定
    # 桥接最近一次把该仓位报为"仍持仓"的时间；用于拿 MT5 实时持仓对账个人胜率
    # ——平仓明细可能因桥接离线/手动平仓漏报，仅靠平仓记录会让仓位永远卡在
    # "进行中"。近期没被报为持仓、又没有完整平仓记录的仓位视为已在别处平掉、
    # 不再计入"进行中"（见 services/trade_performance.py）。
    # Last time the bridge reported this position as still open; used to
    # reconcile personal win-rate against MT5's live positions. Close-legs can
    # be missed (bridge offline / manual close), so relying on close records
    # alone strands positions at "进行中" forever. A position not seen open
    # recently and without a complete close record is treated as closed
    # elsewhere and dropped from the open count (see trade_performance.py).
    position_last_seen_open = Column(DateTime, nullable=True)
    # 下指令那一刻这笔仓位的原止损 / 原止盈（只 MODIFY 写）：0 = 原来没有，NULL = 不知道
    # （持仓快照读不到、或 rev 38 之前的旧行）。操作日志靠它把「止损改为 X」说成「设置 /
    # 移动 / 移除止损」。只在 INSERT 时写一次，之后不改——所以不碍 orders 的 HOT 更新。
    # 手动改单取自持仓快照（connection_manager.find_position_shared），自动仓管取自它
    # 评估时手里那份持仓（services/auto_manage.py）。
    # The position's SL / TP at the moment the command was issued (MODIFY only):
    # 0 = there was none, NULL = unknown (snapshot unreadable, or a pre-rev-38 row).
    # The activity log uses it to say "set / moved / removed the stop" instead of
    # just "stop changed to X". Written once at INSERT and never updated, so it
    # costs orders' HOT updates nothing. Manual modifies read it from the positions
    # snapshot (connection_manager.find_position_shared); auto-manage from the
    # position it is already evaluating (services/auto_manage.py).
    prev_sl = Column(Float, nullable=True)
    prev_tp = Column(Float, nullable=True)
    # 发 CLOSE / MODIFY 那一刻这笔仓位的手数，NULL = 不知道。判断「全平还是部分平」
    # 必须用它而不是 volume：桥接回执会把 volume 改写成实际成交手数，全平和部分平在
    # volume 上看起来一样。MODIFY 行也顺手写上（值本来就在手里），操作日志的改止损句子
    # 用它显示仓位手数。来源与 prev_sl 相同。
    # The position's volume when the CLOSE / MODIFY was issued, NULL = unknown.
    # "Full or partial close" must be judged from this, not volume: a bridge receipt
    # overwrites volume with the executed lots, which makes the two look alike.
    # MODIFY rows carry it too (the value is already in hand) for the SL/TP
    # sentence's position size.
    pos_volume = Column(Float, nullable=True)
    created_at = Column(DateTime, default=_now)
    updated_at = Column(DateTime, default=_now, onupdate=_now)


class NotificationPref(Base):
    """通知偏好（白名单模式），每个用户一条 / Notification prefs (whitelist), one per user."""
    __tablename__ = "notification_prefs"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, unique=True, index=True)
    # 是否启用通知 / whether notifications are enabled at all
    enabled = Column(Boolean, default=False)
    # 用户选择开启的指标类别（JSON array of strings）；空(非 null)表示全关闭 / selected indicator categories
    selected_categories = Column(Text, default="[]")
    # 用户选择开启的品种白名单（JSON array of strings），与 selected_categories
    # 按"与"关系联合过滤：一条新信号必须策略类别与品种都命中才推送。列表内容
    # 可以是 "__ALL__" 哨兵值（不限品种，且自动覆盖后续新增品种）或具体品种代码。
    # Selected symbol whitelist (JSON array), ANDed with selected_categories: a
    # new signal only pushes if BOTH its category and its symbol match. Entries
    # can be the "__ALL__" sentinel (matches any symbol, including ones added
    # later) or specific symbol codes.
    selected_symbols = Column(Text, default="[]")
    # 事件类通知白名单（JSON array）：order_filled / order_rejected /
    # auto_manage / bridge_offline / strategy_signal。与上面的指标类别是两套
    # 独立的白名单——指标类别只管"新信号推送该不该发"，这个字段管"账户/交易
    # 事件该不该推"。
    # 语义约定：NULL = 用户从未配置过（push_dispatch._parse_event_types 按全部
    # 事件开启处理；2026-09-07 起账户 / 交易 / 成就事件在 ALWAYS_ON_EVENTS 里，
    # 派发时不看这份白名单，实际只约束 strategy_signal），"[]" = 用户明确全部取消。因此新行
    # 默认 NULL 而不是 "[]"——产品要求这些提醒对新用户默认开启，同时保留老
    # 用户明确关掉的选择。下面列出的具体事件名只是举例，可能滞后于
    # push_dispatch.EVENT_TYPES 的实际清单。
    # Event-notification whitelist (JSON array): order_filled / order_rejected
    # / auto_manage / bridge_offline / strategy_signal. A separate whitelist
    # from the indicator categories above — those gate "should a new-signal
    # push fire", this gates "should an account/trading-event push fire".
    # Semantics: NULL = never configured (push_dispatch._parse_event_types treats
    # it as all events on; since 2026-09-07 account / trading / achievement events
    # are in ALWAYS_ON_EVENTS and dispatch ignores this list for them, so it only
    # constrains strategy_signal),
    # "[]" = explicitly opted out of everything. New rows therefore default to
    # NULL rather than "[]" — the product wants these alerts on by default
    # while preserving an explicit opt-out. The enumerated event names above
    # are illustrative only and may lag the actual list in
    # push_dispatch.EVENT_TYPES.
    event_types = Column(Text, default=None)
    # 推送时段限制（用户本地时间的 "HH:MM"）。两者都非空才生效；支持跨零点
    # （start > end 视为隔夜时段，如 22:00–07:00）。时区存 IANA 名称（如
    # "Asia/Shanghai"），由前端设备时区上报；缺失/无效时按 UTC 兜底。
    # NULL = 不限制，全天可推。
    # Push time-window (user-local "HH:MM"). Active only when both are set;
    # start > end wraps overnight (e.g. 22:00–07:00). Timezone is an IANA name
    # reported from the device; missing/invalid falls back to UTC. NULL = no
    # restriction, push all day.
    push_window_start = Column(String, nullable=True)
    push_window_end = Column(String, nullable=True)
    push_window_tz = Column(String, nullable=True)


class PushSubscription(Base):
    """Web Push 订阅：每个用户的每个设备一条 / One push subscription per device per user."""
    __tablename__ = "push_subscriptions"
    __table_args__ = (
        UniqueConstraint("user_id", "endpoint", name="uq_user_endpoint"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    endpoint = Column(String, nullable=False)
    keys_p256dh = Column(String, nullable=False)
    keys_auth = Column(String, nullable=False)
    created_at = Column(DateTime, default=_now)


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


class Trend(Base):
    """多周期趋势快照：每个品种一条，后来的覆盖前面的。
    Multi-timeframe trend snapshot: one row per symbol, latest overwrites previous.
    由 TradingView 指标经 /api/webhook/trend 推送，仅在任一周期翻转时更新。
    Pushed by a TradingView indicator via /api/webhook/trend, only when a TF flips.
    """
    __tablename__ = "trends"

    id = Column(String, primary_key=True, default=_uuid)
    symbol = Column(String, nullable=False, unique=True, index=True)
    # 各周期趋势的 JSON 对象，如 {"M5":"UP","M15":"DOWN",...} / per-timeframe map as JSON
    timeframes = Column(Text, default="{}")
    updated_at = Column(DateTime, default=_now, onupdate=_now)


class ClosedTrade(Base):
    """一笔真实的 MT5 平仓明细（按 MT5 的成交记录，一次平仓/部分平仓一条）。

    由桥接程序上报：先用魔术号码（778899）在 MT5 成交历史里找出"哪些仓位是本
    平台开的"，再按仓位编号收集它们后续所有的平仓成交——不管那次平仓是通过
    网页发出的指令，还是用户直接在 MT5 客户端手动操作的，只要仓位编号对得上
    就会被记录。profit 是 MT5 自己算好的真实盈亏（账户货币），不是本平台估算的。

    A real MT5 close-leg record (one row per fill of a full/partial close,
    straight from MT5's own deal history).

    Reported by the bridge app: it first uses the magic number (778899) to find
    which positions this platform opened, then collects every subsequent
    closing deal for those position ids — regardless of whether the close was
    triggered by a web command or done manually in the MT5 terminal, as long as
    the position id matches. `profit` is MT5's own computed P&L (account
    currency), not an estimate made by this platform.
    """
    __tablename__ = "closed_trades"
    __table_args__ = (
        # 去重：桥接程序可能因重试重复上报同一笔成交 / dedup: the bridge may retry-report the same deal
        #
        # 键里必须带 mt5_login：MT5 的成交编号只在**单个交易服务器内**唯一，同一
        # 用户在两家券商各绑一个账号时完全可能撞号。原先的 (user_id, deal_ticket)
        # 会把第二个账号那笔真实成交当成"重复上报"静默丢弃，该仓位从此永远补不齐
        # 平仓手数、永远算不出胜负。与 idx_closed_trades_position 的分组键一致。
        # The key must include mt5_login: MT5 deal tickets are only unique within
        # one trade server, so a user with accounts at two brokers can legitimately
        # collide. The old (user_id, deal_ticket) silently dropped the second
        # account's real deal as a duplicate, leaving that position permanently
        # short of its closing volume and never resolvable.
        UniqueConstraint("user_id", "mt5_login", "deal_ticket", name="uq_user_login_deal_ticket"),
        # 胜率聚合按 (user_id, mt5_login, position_ticket) 分组求和 / win-rate
        # aggregation groups by (user_id, mt5_login, position_ticket)
        Index("idx_closed_trades_position", "user_id", "mt5_login", "position_ticket"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    mt5_login = Column(String, nullable=False)
    symbol = Column(String, nullable=False)
    side = Column(String, nullable=False)  # 原仓位方向 BUY/SELL / the position's original direction
    close_volume = Column(Float, nullable=False)  # 这一笔平仓的手数（可能是部分平仓）/ this leg's volume
    close_price = Column(Float, nullable=False)
    profit = Column(Float, nullable=False)  # MT5 计算的真实盈亏（账户货币）/ MT5's real P&L, account currency
    position_ticket = Column(BigInteger, nullable=False)  # 仓位编号，同一仓位的多次部分平仓共享；64 位理由见 Order.ticket / shared across partial closes; 64-bit, see Order.ticket
    deal_ticket = Column(BigInteger, nullable=False)  # MT5 成交编号，用于去重；64 位理由见 Order.ticket / MT5 deal ticket for dedup; 64-bit, see Order.ticket
    closed_at = Column(DateTime, nullable=False)
    # ---- MT5 历史「仓位」视图的其余字段（2026-09-07，rev 17）。全部可空：旧记录靠
    # 桥接 / 网关一次性回扫补齐（services/closed_trade_store.upsert_leg 只补空列）。
    # 手续费 / 隔夜利息 / 毛盈亏是**这条平仓腿**分摊到的份额，profit（净）= 三者之和；
    # 按仓位展示时把各腿加总即得 MT5 那一行。止损 / 止盈是平仓时的值：网关直接读成交
    # 记录；桥接读开仓单初值 + 触发平仓的服务器单价格，再由平台改单记录兜底，用户在
    # MT5 客户端手动改过的对不上。reason 是两条通道各自从枚举转好的名字
    # （SL / TP / CLIENT / EXPERT / MOBILE / WEB / SO / …），两边枚举数值不同。
    # The remaining MT5 "positions" history columns, all nullable and back-filled
    # for old rows. Fees / gross are this leg's allocated share (net profit is
    # their sum). SL/TP are the values at close; reason is a name mapped from
    # each channel's own enum (the two enums differ numerically).
    open_time = Column(DateTime, nullable=True)
    open_price = Column(Float, nullable=True)
    gross_profit = Column(Float, nullable=True)
    commission = Column(Float, nullable=True)
    swap = Column(Float, nullable=True)
    sl = Column(Float, nullable=True)
    tp = Column(Float, nullable=True)
    reason = Column(String, nullable=True)
    comment = Column(String, nullable=True)
    # 服务端能否为这条记录背书：该平仓腿的 (账号, 仓位编号) 是否对得上本平台
    # 一笔已成交的开仓订单。
    #
    # 存在的理由是信任边界：这张表的数据由用户自己电脑上的桥接程序上报，凭的是
    # 该用户自己的 API Token。"只收本平台开的仓位"这条规则原本**只跑在客户端**
    # （靠魔术号码筛选），服务端收到什么写什么——也就是说，任何人都能用自己的
    # token 直接 POST 一批凭空捏造的盈利记录进来。gateway 通道一直是做这个核对的
    # （见 routers/gateway.py 的 _save_closed_trades 用 orders.mt5_position 反查），
    # 这一列把同一道核对补给了桥接通道。
    #
    # 核不过的记录**照常入库**（可能是回执丢失、历史数据等正当原因，不能因为
    # 存疑就丢掉用户真实的交易记录），只是打上 False；任何"对外代表用户成绩"
    # 的统计都应当只认 True。NULL = 本列上线前写入的历史行，无从判定。
    #
    # 局限，需如实认知：它能挡住"凭空捏造整个仓位"，但挡不住"给一个真实仓位报
    # 一个假盈亏"——后者需要独立于用户的行情源才能验证，本平台没有。
    #
    # Whether the server can vouch for this leg: does its (login, position id)
    # match a filled opening order this platform actually placed? The data
    # arrives from the user's own machine authenticated by their own API token,
    # and the "only platform-opened positions" rule used to run *client-side*
    # only, so anyone could POST fabricated profits. Unverifiable rows are still
    # stored (a lost fill callback is a legitimate cause) but flagged False; any
    # statistic that represents a user's record to others must require True.
    # NULL = written before this column existed. It stops fabricated positions,
    # not a forged profit on a real one — that would need an independent price
    # source this platform doesn't have.
    verified = Column(Boolean, nullable=True)
    created_at = Column(DateTime, default=_now)


class AutoManageSettings(Base):
    """自动仓位管理设置（PRO 专属），每个用户一条。

    所有阈值以 R 为单位——R = 仓位开仓时的止损距离 |入场价 - 初始止损|。
    开仓时没有止损的仓位无法定义 R，自动管理会跳过它们。

    Auto position-management settings (PRO only), one row per user.
    All thresholds are in R units — R = the position's initial stop distance
    |entry - initial SL|. Positions opened without a stop have no defined R
    and are skipped.
    """
    __tablename__ = "auto_manage_settings"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, unique=True, index=True)
    # 总开关 / master switch
    enabled = Column(Boolean, default=False, nullable=False)
    # 保本：浮盈达到 trigger R 时把止损移到入场价 / break-even: move SL to entry at trigger R
    be_enabled = Column(Boolean, default=True, nullable=False)
    be_trigger_r = Column(Float, default=1.0, nullable=False)
    # 追踪止损：浮盈达到 trigger R 后，止损跟随现价保持 distance R 的距离
    # trailing stop: once past trigger R, SL follows price at distance R behind
    trail_enabled = Column(Boolean, default=False, nullable=False)
    trail_trigger_r = Column(Float, default=1.5, nullable=False)
    trail_distance_r = Column(Float, default=1.0, nullable=False)
    # 分批止盈：浮盈达到 trigger R 时平掉 fraction 比例的仓位（每仓只执行一次）
    # partial take-profit: close `fraction` of the position at trigger R (once per position)
    ptp_enabled = Column(Boolean, default=False, nullable=False)
    ptp_trigger_r = Column(Float, default=1.0, nullable=False)
    ptp_fraction = Column(Float, default=0.5, nullable=False)
    updated_at = Column(DateTime, default=_now, onupdate=_now)


class AutoManagedPosition(Base):
    """自动仓位管理的每仓状态：初始止损距离快照 + 分批止盈是否已执行。

    R 的分母必须用"开仓时"的止损距离——止损被移动后 |入场-当前SL| 会变，
    所以在第一次见到该仓位时就把入场价/初始止损拍下来存档。

    Per-position state for auto management: a snapshot of the initial stop
    distance plus whether the partial take-profit already fired. The R
    denominator must be the stop distance AT OPEN — |entry - current SL|
    changes once the stop is moved — so entry/initial SL are snapshotted the
    first time the position is seen.
    """
    __tablename__ = "auto_managed_positions"
    __table_args__ = (
        UniqueConstraint("user_id", "position_ticket", name="uq_auto_pos_user_ticket"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    position_ticket = Column(BigInteger, nullable=False)  # 64 位理由见 Order.ticket / 64-bit, see Order.ticket
    mt5_login = Column(String, nullable=True)
    entry = Column(Float, nullable=True)
    initial_sl = Column(Float, nullable=True)  # 0/None = 开仓无止损，无法自动管理 / no SL at open, unmanageable
    risk = Column(Float, nullable=True)  # |entry - initial_sl|；None = 无法定义 R / undefined R
    partial_done = Column(Boolean, default=False, nullable=False)
    created_at = Column(DateTime, default=_now)
    updated_at = Column(DateTime, default=_now, onupdate=_now)


class PlatformSetting(Base):
    """平台级设置（键值对，值为 JSON 字符串）。

    存放"管理员想在后台改、不想改代码"的运营配置——当前是合作券商锁
    （broker_lock_enabled / broker_patterns / broker_display_name /
    broker_referral_url），未来的同类配置也放这里。读取走
    services/settings_store.py 的进程内缓存，未写入的键回落到代码里的默认值。

    Platform-wide settings (key-value, JSON-encoded values). Holds operational
    config admins want to change from the panel without a deploy — currently
    the partner-broker lock; future knobs of the same kind belong here too.
    Reads go through the in-process cache in services/settings_store.py, and
    missing keys fall back to code defaults.
    """
    __tablename__ = "platform_settings"

    id = Column(String, primary_key=True, default=_uuid)
    key = Column(String, unique=True, nullable=False, index=True)
    value = Column(Text, nullable=False)  # JSON 编码 / JSON-encoded
    updated_at = Column(DateTime, default=_now, onupdate=_now)


class Payment(Base):
    """NOWPayments 支付记录 / NOWPayments payment record.

    每笔用户发起的支付（购买 PRO 套餐），记录对应 NOWPayments 支付 ID、
    应付款项、到账地址、状态等。支付完成时自动将用户升级为 PRO。
    """

    __tablename__ = "payments"
    __table_args__ = (
        UniqueConstraint("nowpayments_payment_id", name="uq_np_payment_id"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    nowpayments_payment_id = Column(String, nullable=False, unique=True, index=True)
    plan = Column(String, nullable=False)  # pro_monthly / pro_yearly
    amount_usd = Column(Float, nullable=False)
    pay_currency = Column(String, nullable=False)  # btc / eth / usdttrc20 ...
    pay_amount = Column(Float, nullable=True)
    pay_address = Column(String, nullable=True)
    status = Column(String, default="NEW")  # NEW / PENDING / PROCESSING / FINISHED / EXPIRED / FAILED
    # NOWPayments 报告的实际到账金额（同 pay_currency 计价）：低于 pay_amount
    # 说明用户少转了（常见于没算准链上手续费）。同步时持续更新，不止终态才写，
    # 让用户在支付窗口还开着的时候就能看到"已收到部分金额"，而不是只有一句
    # "已过期"却不知道钱去哪儿了。
    # Actual amount received, as reported by NOWPayments (same currency as
    # pay_currency): less than pay_amount means the user under-sent (commonly
    # from misjudging the network fee). Updated on every sync, not just at a
    # terminal state, so the user can see "partial amount received" while the
    # payment window is still open, instead of just an "expired" message with
    # no idea where the funds went.
    actually_paid = Column(Float, nullable=True)
    created_at = Column(DateTime, default=_now)
    finished_at = Column(DateTime, nullable=True)
    # rev 49：入账那一刻用户新的 plan_expires_at（UTC）。付款是叠在「现有到期」之后加的，
    # 而现有到期可能来自代理 / 管理员 / 客服给的时长，事后只看 finished_at + 套餐天数
    # 推不出这笔钱真正买到哪天——当场记下来最准。NULL = rev 49 之前的老行，或入账时
    # 什么都没加（不限期 PRO 走 pass 分支）；读的一侧见 services/paid_entitlement。
    # rev 49: the user's new plan_expires_at (UTC) at the moment this payment was
    # credited. Crediting stacks after the current expiry, which may come from
    # agent/admin/support grants, so finished_at + plan days can't reconstruct
    # what the money bought — record it on the spot. NULL means a pre-rev-49 row
    # or a credit that added nothing (permanent PRO); see services/paid_entitlement.
    credited_until = Column(DateTime, nullable=True)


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


class UserStrategy(Base):
    """用户自定义策略：从模板选一个、调好参数，对指定品种/周期持续评估。

    User-customized strategy: pick a template, tune its parameters, and it's
    continuously evaluated against a chosen symbol/interval.
    """
    __tablename__ = "user_strategies"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    # 纯自定义 AST 的策略没有起源模板，因此可空；有值时表示"从哪个预设起步"。
    # A pure-custom-AST strategy has no originating preset, hence nullable; when
    # set, it records which preset the strategy started from.
    template = Column(String, nullable=True)  # ma_trend / rsi_reversal / macd_rsi_combo ...
    # 用户自定义名称，留空则前端按模板名兜底展示 / user-given name; falls back to the template label when empty
    name = Column(String, nullable=True)
    symbol = Column(String, nullable=False)
    interval = Column(String, nullable=False)
    params = Column(Text, default="{}")  # 模板专属参数 JSON / template-specific params JSON
    # 止损/止盈方式可独立选择，而不是只有"百分比距离 + R 倍数"一种组合：
    # 止损 method: percent(按入场价百分比距离) / price(固定价格距离，同 EA 报价单位)。
    # 止盈 method: rr(止损距离的倍数，与 auto_manage.py 的 R 值约定一致) / percent / price。
    # SL/TP method is independently selectable rather than one fixed combo:
    # stop_loss method: percent (distance as % of entry) / price (fixed price
    # distance, same unit as the EA's quotes). take_profit method: rr
    # (multiple of the SL distance, consistent with auto_manage.py's R
    # convention) / percent / price.
    stop_loss_method = Column(String, nullable=False, default="percent")
    stop_loss_value = Column(Float, nullable=False, default=1.0)
    take_profit_method = Column(String, nullable=False, default="rr")
    take_profit_value = Column(Float, nullable=False, default=2.0)
    # 一次一单：开着仓时(上一次触发的信号还没等到止损/止盈)不再触发新信号，
    # 关闭则只要入场条件满足就触发,不管前一笔是否还"开着"。回测与实盘评估
    # 都读这个开关,见 services/strategy/backtest.py 的 run_backtest 与
    # services/strategy/live.py 的 evaluate_new_candle。
    # One trade at a time: while a position is open (the previous fired
    # signal hasn't hit its SL/TP yet), no new signal fires; when off, any
    # bar meeting the entry condition fires regardless of whether the prior
    # one is still open. Read by both the backtest and the live evaluator — see
    # run_backtest in services/strategy/backtest.py and evaluate_new_candle in
    # services/strategy/live.py.
    one_trade_at_a_time = Column(Boolean, nullable=False, default=True)
    # 条件配置（JSON）：{"symbol", "interval", "logic": AND|OR, "conditions": [...]}。
    # 每个条件是 {indicator, usage, params}，做空侧由 usage 的镜像自动推出，不单独
    # 存。模板降级为这个字段的预设值，引擎侧不再有模板概念（见
    # services/strategy/presets.py）。symbol / interval 在这里与外层列各存一份：
    # 外层列供订阅与查询（strategy_watch、索引），这里的副本让 rules 在求值时自
    # 成一体。写入路径保证两者一致，见 routers/strategies.py 的 _resolve_rules。
    # Condition payload (JSON): {"symbol", "interval", "logic": AND|OR,
    # "conditions": [...]}, each condition being {indicator, usage, params}. The
    # short side is derived from each usage's mirror rather than stored. Templates
    # demote to preset values of this column; the engine no longer knows what a
    # template is (see services/strategy/presets.py). symbol/interval live both
    # here and in the columns above: the columns drive subscription and queries
    # (strategy_watch, indexes), while this copy keeps `rules` self-contained at
    # evaluation time. The write path keeps them equal — see _resolve_rules in
    # routers/strategies.py.
    rules = Column(Text, nullable=True)
    # 超时平仓：持仓超过 N 根 K 线仍未触及 SL/TP 则按当根收盘价平仓，记为
    # TIMEOUT。None = 不启用。回测与实盘同口径。
    # Timeout exit: after N bars without an SL/TP touch, close at that bar's
    # close and record TIMEOUT. None disables it. Same semantics in backtest
    # and live.
    exit_timeout_bars = Column(Integer, nullable=True)
    # 交易时段过滤：JSON {"startHour": int, "endHour": int}，UTC+8 小时区间，
    # 左闭右开。None = 不限制。跨零点由 startHour > endHour 表达。
    # Session filter: JSON {"startHour", "endHour"} in UTC+8, half-open. None
    # means no restriction; startHour > endHour expresses a window over midnight.
    session_filter = Column(Text, nullable=True)
    # 每日信号上限与时间冷却（分钟）。与既有的"同一根 K 线不重复"并存，不互相
    # 替代——前者按自然日计数，后者按分钟计时，各挡一类过度触发。
    # Daily signal cap and cooldown in minutes. Both coexist with the existing
    # "never twice on one bar" guard rather than replacing it — one counts per
    # calendar day, the other measures elapsed minutes.
    daily_signal_cap = Column(Integer, nullable=True)
    cooldown_minutes = Column(Integer, nullable=True)
    enabled = Column(Boolean, default=False)
    # 防止同一根 K 线重复触发信号 / de-dup guard: last bar this strategy fired a signal on
    last_signal_bar_t = Column(Integer, nullable=True)
    created_at = Column(DateTime, default=_now)
    updated_at = Column(DateTime, default=_now)


class StrategySignal(Base):
    """用户策略触发的个人信号：只有策略所有者自己能看到，与全站信号表完全
    独立（全站信号表假定"所有人共享同一份"，个人策略信号天然不满足这个前提，
    分开建表避免污染客观胜率/纪律分等既有统计口径）。

    A signal fired by a user's own strategy: visible only to its owner,
    intentionally kept separate from the shared, platform-wide `signals`
    table (which assumes "the same row is shared by everyone" — personal
    strategy signals don't fit that, so a separate table avoids polluting
    the objective-win-rate/discipline-score statistics built on `signals`).
    """
    __tablename__ = "strategy_signals"
    __table_args__ = (
        Index("idx_strategy_signals_strategy_result", "strategy_id", "result"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    strategy_id = Column(String, ForeignKey("user_strategies.id"), nullable=False, index=True)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    symbol = Column(String, nullable=False)
    side = Column(String, nullable=False)  # BUY / SELL
    entry = Column(Float, nullable=False)
    stop_loss = Column(Float, nullable=False)
    take_profit = Column(Float, nullable=False)
    bar_t = Column(Integer, nullable=False)  # 触发那根 K 线的时间 / the triggering bar's time
    # 触发该信号的周期。多值化后同一策略可产生不同周期的信号，判定与超时计数
    # 都需要知道具体是哪一个。
    # The interval that fired this signal. After multi-interval support the same
    # strategy can fire on several, and both resolution and timeout counting
    # need to know which.
    interval = Column(String, nullable=True)
    # 价格基线：与平台信号 (Signal 表) 同名同义。首次观测只记录基线不判定，
    # 此后只有超出基线的新极值才计入命中——避免把信号出现之前的波动记成命中。
    # 详见 services/strategy/resolution.py。
    # Price baseline, same meaning as on the platform Signal table: the first
    # observation only records it, and only later extremes beyond it count as a
    # hit — so price action from before the signal existed can't be recorded as
    # one. See services/strategy/resolution.py.
    baseline_high = Column(Float, nullable=True)
    baseline_low = Column(Float, nullable=True)
    # 自触发以来经过的收盘 K 线数，每次判定递增；达到策略的 exit_timeout_bars
    # 时按当根收盘价平仓并记为 TIMEOUT。
    # Closed bars elapsed since firing, incremented on each resolution pass;
    # at the strategy's exit_timeout_bars it closes at that bar's close as
    # TIMEOUT.
    bars_held = Column(Integer, nullable=False, default=0)
    # 胜负判定：与 signals 表 result 字段同一套口径(PENDING/HIT_TP/HIT_SL)，
    # 由 evaluate_new_candle() 在每根新收盘 K 线到达时顺带判定——不是单独的
    # 后台清扫任务,因为策略信号天然绑定"这个品种/周期有新 K 线才有必要看"。
    # "一次一单"开关就是靠这个字段判断"上一笔是否还开着"。
    # Win/loss resolution, same vocabulary as the signals table's `result`
    # column (PENDING/HIT_TP/HIT_SL). Resolved inline by evaluate_new_candle()
    # whenever a new bar closes — not a separate sweep job, since a strategy
    # signal is naturally tied to "there's a new bar for this symbol/interval
    # worth checking" anyway. The "one trade at a time" gate reads this field
    # to know whether the previous trade is still open.
    # 允许值：PENDING / HIT_TP / HIT_SL / TIMEOUT / STALE。
    # TIMEOUT 计入绩效（按平仓价的实际盈亏），STALE 不计入（数据源中断的兜底）。
    # Allowed: PENDING / HIT_TP / HIT_SL / TIMEOUT / STALE. TIMEOUT counts
    # toward performance (real P&L at the close price); STALE does not (it's the
    # feed-outage safety net).
    result = Column(String, nullable=False, default="PENDING")
    resolved_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=_now)


class StrategyWatch(Base):
    """策略盯盘三元组 (策略, 品种, 周期)：多品种多周期展开成行，让实时评估仍能
    用一次索引查询取候选。

    不用"取全部 enabled 策略再在应用层过滤 JSON 数组"：那样候选集随平台启用
    策略总数增长，而每根新收盘 K 线都要评估一次（6 周期 × N 品种），在 2 核
    单进程的生产环境上不可接受。

    A (strategy, symbol, interval) watch triple: the multi-symbol/interval
    cartesian product flattened into rows so live evaluation still fetches its
    candidates with a single indexed query.

    The alternative — load every enabled strategy and filter the JSON arrays in
    Python — grows the candidate set with the platform's total enabled strategy
    count, and evaluation runs on every closed bar (6 intervals x N symbols),
    which a 2-core single-process deployment can't absorb.
    """
    __tablename__ = "strategy_watch"
    __table_args__ = (
        UniqueConstraint("strategy_id", "symbol", "interval", name="uq_strategy_watch_triple"),
        Index("idx_strategy_watch_symbol_interval", "symbol", "interval"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    strategy_id = Column(String, ForeignKey("user_strategies.id"), nullable=False, index=True)
    symbol = Column(String, nullable=False)
    interval = Column(String, nullable=False)


class AdminAuditLog(Base):
    """管理员操作审计日志：谁在什么时候把哪个用户的哪个字段改成了什么。

    只记录用户等级/权限这类变更，不记录一般业务操作。团队不止一人管理时，这是
    唯一能查清"谁改的、改成了什么"的依据。

    2026-09-19 起写入方不止管理后台：邀请链接的**代理**也能调整自己名下客户的
    会员（见 routers/invite.agent_set_plan），那些行的 admin_user_id 记的是代理
    本人、field 带 `agent:{链接码}:` 前缀——查"这个等级是谁改的"时按前缀就能分开
    两种来源。

    Admin action audit log: who changed which field on which user, and when.
    Only covers admin-initiated role/plan changes, not general business
    actions. Once more than one person has admin access, this is the sole
    record of who changed what.
    """
    __tablename__ = "admin_audit_logs"

    id = Column(String, primary_key=True, default=_uuid)
    admin_user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    target_user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    field = Column(String, nullable=False)  # role / plan / plan_expires_at / plan_note
    old_value = Column(String, nullable=True)
    new_value = Column(String, nullable=True)
    created_at = Column(DateTime, default=_now)
    # 同一次操作的编号（rev 38）：services/audit.log_change 在同一个会话里写的多行共用一个，
    # 操作日志据此把「一次改了会员 + 到期 + 备注」或「批量改 30 个人」合成一行。直接
    # `AdminAuditLog(...)` 的系统行（自动降级、试用、付款）留 NULL；rev 38 之前的旧行也是
    # NULL，读取端按「同操作人 + 同字段族 + 2 秒内」兜底合并。不回填、不建索引。
    # One id per operation (rev 38): every row services/audit.log_change writes within
    # one session shares it, so the activity log can fold "plan + expiry + note" or a
    # 30-user bulk edit into one line. System rows written as a direct
    # `AdminAuditLog(...)` (auto-expire, trials, payments) stay NULL, as do pre-rev-38
    # rows, which the reader groups by actor + field family + 2 seconds instead.
    # Not backfilled, not indexed.
    op_id = Column(String, nullable=True)


class ActivityEvent(Base):
    """操作日志里「别处没有记录」的那部分事件：绑定 / 解绑 MT5、授权失效、登录、密码、
    邮箱验证、昵称、手机号、API Token、一键平仓、结果更正、自动仓管设置（kind 清单与每种
    的 data 键见 services/activity_log.py）。交易指令、平仓成交、管理员改动各有自己的表，
    管理后台的「操作日志」页读的时候把这几张表按时间合并，不往这里重复写。

    刻意**不加外键**、String 不限长：这张表只追加、只给人看，任何一列都不该有机会让
    业务提交失败——它的行搭在业务原有的那次提交里（db.add 在 commit 之前），带 dedupe_key
    的写入一律 `INSERT … ON CONFLICT (dedupe_key) DO NOTHING`。user_id 不带外键也让日志在
    用户行将来被删时仍然留得住。保留 ACTIVITY_RETENTION_DAYS 天（K 线每日清扫里顺带分批删）。

    The part of the activity log nothing else records: MT5 bind / unbind, revoked
    bindings, logins, passwords, email verification, nickname, phone, API-token
    resets, close-all, result corrections and auto-manage settings (kinds and each
    one's data keys: services/activity_log.py). Orders, closing deals and admin
    edits have their own tables; the admin "activity log" page merges those by time
    at read time rather than duplicating them here.

    Deliberately no foreign keys and unbounded strings: the table is append-only and
    human-facing, and no column should ever be able to fail a business commit —
    rows ride the business's own commit (db.add before it), and writes carrying a
    dedupe_key are always `INSERT … ON CONFLICT (dedupe_key) DO NOTHING`. No FK on
    user_id also keeps the history if a user row is ever deleted. Kept for
    ACTIVITY_RETENTION_DAYS days (batched delete in the daily candle sweep).
    """
    __tablename__ = "activity_events"
    __table_args__ = (
        # 全站按时间倒序的游标翻页 / global newest-first keyset paging
        Index("idx_activity_events_created", "created_at", "id"),
        # 按用户筛选 / per-user filter
        Index("idx_activity_events_user", "user_id", "created_at"),
        # 有并发抢跑的路径（桥接两条轮询、撤销、一键平仓）靠它只记一次；NULL 不参与唯一性。
        # Racy writers (two bridge loops, revoke, close-all) record once through this;
        # NULLs don't take part in uniqueness.
        Index("uq_activity_events_dedupe", "dedupe_key", unique=True),
    )

    id = Column(String, primary_key=True, default=_uuid)
    # UTC（不带时区）/ naive UTC
    created_at = Column(DateTime, nullable=False, default=_now)
    kind = Column(String, nullable=False)
    # 'user' / 'system' / 'admin'
    actor_type = Column(String, nullable=False)
    actor_id = Column(String, nullable=True)
    user_id = Column(String, nullable=True)
    mt5_login = Column(String, nullable=True)
    # 一键平仓批次号、mt5_accounts.id、订单 id 等 / close-all batch, account id, order id…
    ref_id = Column(String, nullable=True)
    # 紧凑 JSON（ensure_ascii=False），不超过 1000 字 / compact JSON, at most 1000 chars
    data = Column(Text, nullable=True)
    dedupe_key = Column(String, nullable=True)


class PageViewStat(Base):
    """页面访问统计：按「页面 × 小时」预聚合，本表**不记录是哪个用户**。

    刻意不存 user_id：后台只需要回答"哪些页面最常被打开、平均看多久"，
    这不需要个人身份。存了 user_id 就变成可下钻到个人的行为轨迹，性质从
    产品度量变成用户监控，也让表随「用户数 × 页面数」膨胀。按小时分桶后
    表体积只随「页面数 × 小时」增长（12 个静态路由，一天最多 288 行），
    多久都不用清理。

    访问**人数**不在本表，见 PageVisitorDay——那张表只为去重而存在，
    同样不保留任何时刻与时长信息。次数与人数分两张表而不是合并成一张，
    正是为了让本表保持"无身份"这个性质：合并后每行都会带上 user_id，
    连"某人某小时看了某页多久"都能读出来。

    time_bucket 是截断到整小时的 UTC 时间。累加而非插明细：同一小时同一页
    的第 N 次访问只更新这一行，因此写放大恒定，不会因为用户多就把库写爆。

    total_seconds 存的是停留秒数总和，平均值由 total_seconds / views 在查询
    时算出——存总和而不是存平均，才能在跨桶合并时正确加权（先平均再平均是
    错的）。

    Page-view stats, pre-aggregated per (path, hour), with NO user identity.
    Deliberately no user_id: the admin view only needs "which pages get opened
    most, and how long people stay", which requires no personal identity.
    Storing user_id would turn this into per-person behavioural tracking rather
    than a product metric, and would grow the table by users × pages. Bucketed
    hourly, size grows only with pages × hours (12 static routes, at most 288
    rows/day), so it never needs pruning.

    time_bucket is a UTC timestamp truncated to the hour. Rows accumulate
    instead of storing raw events: the Nth visit to the same page in the same
    hour just updates this row, so write amplification stays constant no matter
    how many users there are.

    total_seconds holds the SUM of dwell seconds; the average is derived as
    total_seconds / views at query time — storing the sum rather than the
    average is what makes merging buckets correctly weighted (averaging
    averages is wrong).
    """
    __tablename__ = "page_view_stats"
    __table_args__ = (
        # 累加的前提：(path, time_bucket) 唯一，靠它做 upsert 定位
        # Accumulation relies on (path, time_bucket) being unique for upserts
        UniqueConstraint("path", "time_bucket", name="uq_page_view_path_bucket"),
        # 后台查的是"最近 N 天"，按时间桶范围扫
        # The admin view queries a recent window, scanned by bucket range
        Index("idx_page_view_bucket", "time_bucket"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    path = Column(String, nullable=False)  # 前端路由 pathname，如 /dashboard
    time_bucket = Column(DateTime, nullable=False)  # 截断到整小时的 UTC 时间
    views = Column(Integer, default=0, nullable=False)
    total_seconds = Column(Float, default=0.0, nullable=False)


class PageVisitorDay(Base):
    """页面日活去重标记：「某用户某天访问过某页」，一天一页一人**只有一行**。

    存在的唯一目的是让 COUNT(DISTINCT) 能算出访问人数——这是 PageViewStat
    的纯计数模型无法回答的问题（10 次访问是 1 个人还是 10 个人，聚合完就
    永远分不出来了）。

    **刻意只存到"天"这个粒度，且不存任何时长或时刻**。这是隐私与功能之间
    的取舍点：知道"周二有 8 个人看过图表页"是产品数据，知道"张三周二下午
    3 点看了图表页 12 分钟"是行为监控。省掉小时与时长后，本表能回答前者、
    无法回答后者，而这正是后台需要的全部。

    与 PageViewStat 的分工：本表只管人数，次数与停留时长仍走那张无身份的
    表。所以任何"每人平均停留多久"之类的下钻都做不到，是设计使然。

    体积：随「活跃用户数 × 其访问过的页面数 × 天数」增长，不像纯聚合表那样
    有硬上界，因此配了 RETENTION_DAYS 定期清理（见 services/page_stats.py）。

    Per-day unique-visitor markers: "user U opened page P on day D", exactly one
    row per (page, day, user).

    Its only purpose is to make COUNT(DISTINCT) possible for visitor counts — a
    question PageViewStat's pure counters cannot answer (once aggregated, 10
    views are indistinguishable between 1 person and 10).

    Deliberately stored only at DAY granularity, with no dwell time and no
    timestamp. That is the privacy/utility trade-off: "8 people opened the chart
    page on Tuesday" is a product metric; "Alice spent 12 minutes on the chart
    page at 3pm Tuesday" is behavioural surveillance. Dropping the hour and the
    duration means this table can answer the former and not the latter, which is
    all the admin view needs.

    Division of labour with PageViewStat: this table only supplies visitor
    counts; view counts and dwell time stay in that identity-free table. Any
    per-person dwell drill-down is therefore impossible by construction.

    Size grows with active users × pages they visited × days, so unlike a pure
    aggregate it has no hard ceiling — hence RETENTION_DAYS pruning (see
    services/page_stats.py).
    """
    __tablename__ = "page_visitor_days"
    __table_args__ = (
        # 去重靠这条约束本身实现：重复上报撞唯一约束后忽略即可
        # Dedup is enforced by this constraint: repeat reports hit it and are ignored
        UniqueConstraint("path", "day", "user_id", name="uq_page_visitor_day"),
        # 按天范围扫 + 按天分组，都走这个索引
        # Both the range scan and the group-by run on this index
        Index("idx_page_visitor_day", "day"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    path = Column(String, nullable=False)
    day = Column(Date, nullable=False)  # STATS_TZ 日期（2026-09-16 之前写入的是 UTC 日）/ STATS_TZ calendar date (rows before 2026-09-16 are UTC days)
    # 不加外键：用户注销后这行留着也无妨（它只是个去重标记，不含任何个人信息），
    # 反而避免删用户时被外键挡住。
    # No FK: leaving the row after a user is deleted is harmless (it is a dedup
    # marker holding no personal data) and avoids blocking user deletion.
    user_id = Column(String, nullable=False)


class Ticket(Base):
    """工单：用户提交的客服请求。按 category 分类、priority 设优先级，
    状态 open → in_progress → closed（closed 后用户可重开）。
    Support ticket: a user-submitted help request, categorized and
    prioritised, flowing open → in_progress → closed (reopenable by user).
    """
    __tablename__ = "tickets"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    title = Column(String, nullable=False)
    category = Column(String, nullable=False)  # account / payment / claim（申领）/ technical / feature
    priority = Column(String, nullable=False, default="normal")  # low / normal / urgent
    status = Column(String, nullable=False, default="open")  # open / in_progress / closed
    created_at = Column(DateTime, default=_now)
    updated_at = Column(DateTime, default=_now, onupdate=_now)
    # 指派给哪位客服 / 管理员（rev 41），NULL = 未分配。
    # Assigned staff member (rev 41); NULL = unassigned.
    assignee_id = Column(String, ForeignKey("users.id"), nullable=True)

    user = relationship("User", backref="tickets", foreign_keys=[user_id])
    replies = relationship("TicketReply", backref="ticket", order_by="TicketReply.created_at")


class TicketReply(Base):
    """工单回复：一条工单下的一组对话，作者可以是提交者或管理员。
    A reply in a ticket thread; author can be the submitter or an admin.
    """
    __tablename__ = "ticket_replies"
    # rev 62：工单列表取每单最新一条、详情按时间排 / newest reply per ticket, thread by time
    __table_args__ = (
        Index("idx_ticket_replies_ticket_created", "ticket_id", text("created_at DESC")),
    )

    id = Column(String, primary_key=True, default=_uuid)
    ticket_id = Column(String, ForeignKey("tickets.id"), nullable=False, index=True)
    author_id = Column(String, ForeignKey("users.id"), nullable=False)
    # 纯图片消息的 body 是空串，不是 NULL / an images-only message has body "", not NULL
    body = Column(Text, nullable=False)
    # 附图：私有桶对象键的 JSON 数组（`<作者 id>/<uuid>.<ext>#w=&h=`），NULL = 没有图。
    # 存键不存 URL——看图用的签名链接会过期，每次返回工单时现签（services/image_upload）。
    # Attached images: JSON array of private-bucket object keys, NULL = none. Keys rather
    # than URLs, because the signed URLs used for viewing expire; they are minted per
    # response (services/image_upload).
    images = Column(Text, nullable=True)
    created_at = Column(DateTime, default=_now)
    # 内部备注（rev 41）：只给客服 / 管理员看，用户侧接口永不返回。
    # Internal note (rev 41): staff-only, never returned by user-facing endpoints.
    internal = Column(Boolean, nullable=False, default=False)
    # 写这条时作者的角色 user / support / admin（rev 41）。存快照而不是每次读 author.role：
    # 客服后来被降回 user，他当时以客服身份回的话仍应显示为客服。
    # The author's role when written (rev 41). A snapshot, so a support agent later
    # demoted to user still shows as staff on the replies they wrote as staff.
    author_role = Column(String, nullable=True)

    author = relationship("User", backref="ticket_replies")


class Announcement(Base):
    """平台公告：管理员在后台撰写、发布，用户在顶栏铃铛面板与 /announcements 页看到。

    正文沿用策略介绍的四种内容块（heading / paragraph / list / image，JSON 数组，
    字段 camelCase 与 schemas.PlatformStrategyBlock 一致），不做富文本：渲染侧零解析、
    无注入面，图片走同一条管理员上传通道。中英各一份标题 / 摘要，英文可空回落中文。
    单独建表而不塞 platform_settings：公告会越攒越多，且要按条记已读。

    Platform announcements, written and published by admins, shown in the top-bar
    bell panel and on /announcements. The body reuses the strategy guide's four
    content-block kinds (JSON, same camelCase shape as schemas.PlatformStrategyBlock)
    rather than rich text: nothing to parse at render time, no injection surface,
    images go through the same admin upload path. Bilingual title/summary with
    English falling back to Chinese. Its own table rather than platform_settings:
    the list grows without bound and read state is tracked per row.
    """
    __tablename__ = "announcements"

    id = Column(String, primary_key=True, default=_uuid)
    title_zh = Column(String, nullable=False, default="")
    title_en = Column(String, nullable=False, default="")
    summary_zh = Column(String, nullable=False, default="")
    summary_en = Column(String, nullable=False, default="")
    blocks = Column(Text, nullable=False, default="[]")  # JSON 数组 / JSON array of blocks
    cover_image_url = Column(String, nullable=False, default="")
    pinned = Column(Boolean, nullable=False, default=False)
    # 弹窗展示：发布后在用户端弹一张整图卡片（大促海报那种），点图进详情页。
    # 只对填了封面图的公告有意义——弹窗主体就是这张图，没有图就没有弹窗，
    # 所以取弹窗的查询里带着 cover_image_url != "" 的条件，管理页也会按这条禁用开关。
    # Popup: after publishing, show the cover image as a full-card modal
    # (promo-poster style) that links to the detail page. Meaningful only with a
    # cover image — the image *is* the popup — so the query that picks one
    # requires a non-empty cover_image_url, and the admin toggle is disabled
    # without one.
    popup = Column(Boolean, nullable=False, default=False)
    published = Column(Boolean, nullable=False, default=False, index=True)
    # 首次发布时间；取消发布再发布不重置，未读判定与排序都用它。
    # Set on first publish and kept across unpublish/republish; ordering and unread use it.
    published_at = Column(DateTime, nullable=True, index=True)
    created_by = Column(String, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=_now)
    updated_at = Column(DateTime, default=_now, onupdate=_now)


class AnnouncementRead(Base):
    """用户 × 公告 的已读标记：打开详情页，或按了「全部已读」，即写入一行。

    source 记的是这行怎么来的，因为这两种「已读」在别处含义不同：真的点进去看过
    （open）才算看过内容，「全部已读」（read_all）只是把角标清掉，人并没有读。
    公告弹窗据此判定——按一下「全部已读」不该顺手把一个还没看过的活动弹窗永久
    关掉。先按了全部已读、后来又点进详情的，get_announcement 会把 source 升级成
    open（已读状态本来就是一行，不能因为已经有行就把「真读了」这件事丢掉）。

    Per-user read marks, written when the detail page is opened or when
    mark-all-read is pressed. `source` records which, because the two mean
    different things elsewhere: only `open` means the content was actually seen,
    while `read_all` merely clears a badge. The announcement popup keys off this
    — pressing "mark all read" shouldn't silently retire a campaign popup nobody
    has looked at. Someone who pressed mark-all-read and later opens the detail
    gets their row upgraded to `open` by get_announcement (read state is one row,
    and "actually read" must not be lost just because a row already exists).
    """
    __tablename__ = "announcement_reads"
    __table_args__ = (UniqueConstraint("user_id", "announcement_id", name="uq_announcement_read"),)

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    announcement_id = Column(String, ForeignKey("announcements.id"), nullable=False, index=True)
    read_at = Column(DateTime, default=_now)
    # open = 打开过详情页；read_all = 只是按了「全部已读」。
    # open = the detail page was opened; read_all = mark-all-read was pressed.
    source = Column(String, nullable=False, default="open")


class AnnouncementPopupSnooze(Base):
    """公告弹窗的「7 天不再提醒」：点了就写一行，到期后自动重新弹。

    单独一张表而不是复用 announcement_reads：已读与免打扰是两件事——用户可以
    在没打开过详情的情况下按掉弹窗（那时它仍然是未读，铃铛里的紫点要留着），
    也可以读过之后再也不想看见弹窗。行到期不清理，下次取弹窗时按时间判定即可。

    Per-user popup snooze ("don't remind me for 7 days"): one row per dismissal,
    re-armed automatically once it expires. Its own table rather than reusing
    announcement_reads, because read and snoozed are different states — a user
    can dismiss the popup without ever opening the detail (it stays unread, and
    the bell keeps its violet dot). Expired rows aren't swept; the popup query
    compares timestamps.
    """
    __tablename__ = "announcement_popup_snoozes"
    __table_args__ = (UniqueConstraint("user_id", "announcement_id", name="uq_announcement_popup_snooze"),)

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    announcement_id = Column(String, ForeignKey("announcements.id"), nullable=False, index=True)
    snooze_until = Column(DateTime, nullable=False)
    created_at = Column(DateTime, default=_now)


class UserNotification(Base):
    """站内通知：发给某一个具体用户的一条消息，与全站公告并排显示在铃铛面板里。

    与公告的分工：公告是一条内容发给所有人（自带详情页、按人记已读），站内通知
    是一件"发生在你身上的事"（工单有人回了），没有正文页，点进去是那件事本身。

    文案不入库：只存 kind（哪类事）+ text（那件事的名字，例如工单标题）+ link，
    标题由前端按 kind 取 i18n 文案。存中英两份标题会让语言切换只对新通知生效，
    存一份则会把发生时的界面语言永久钉在这一行上。

    In-app notification addressed to one user, shown alongside platform-wide
    announcements in the bell panel. Division of labour: an announcement is one
    piece of content for everyone (own detail page, per-user read marks); a
    notification is something that happened to *you* (someone replied to your
    ticket) with no body page — following it takes you to the thing itself.

    Wording is not stored: only kind (what happened), text (what it happened to,
    e.g. the ticket title) and link. The frontend renders the title from kind via
    i18n. Storing both languages would leave a language switch applying only to
    new rows; storing one pins whatever UI language was active at the time.
    """
    __tablename__ = "user_notifications"
    __table_args__ = (Index("ix_user_notifications_user_created", "user_id", "created_at"),)

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    kind = Column(String, nullable=False)  # ticket_reply
    # 来源对象 id（工单 id 等），用于去重/跳转，渲染不依赖它。
    # Source object id (a ticket id, …) for dedupe and navigation; rendering doesn't use it.
    ref_id = Column(String, nullable=True)
    text = Column(String, nullable=False, default="")
    link = Column(String, nullable=False, default="")
    # NULL = 未读。用时间而不是布尔：将来要按"最近读过"排序或做保留期清理都不用再迁移。
    # NULL = unread. A timestamp rather than a boolean so "recently read" ordering
    # or retention sweeps never need another migration.
    read_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=_now, index=True)


class InviteLink(Base):
    """邀请链接：管理员生成的带标记推广链接。code 进 URL（?ref=code），label 是
    管理员起的标记名；用户经链接注册时 label 快照进 users.plan_note、code 写进
    users.invite_code 做永久归因。临时下线合作用 is_active 停用。

    删除（DELETE /admin/invite-links/{id}，rev 37）分两种，取决于有没有人归因到它：
    - 没有任何用户 invite_code == code → 硬删：行与 invite_link_agents 行一起删。码被释放、
      将来可能重新生成——安全，因为没有人挂在这个码上（promo_funnel_daily 只按文本记码，
      作为软指标历史保留）。
    - 有人归因 → 软删：写 deleted_at、置 is_active=False、删掉代理行；行本身保留，所以
      new_unique_code 仍视此码为已占用，老用户永远不会被错误归因到一条新链接上。用户的
      invite_code / plan_note 不动。软删后的链接不出现在默认列表、不能再改/指派、
      点击不计、注册不归因；管理端带 includeDeleted 才会返回（用户表的归因列靠它显示名字）。
    Admin-generated promo link. `code` goes into the URL (?ref=code); at
    registration the label is snapshotted into users.plan_note and the code
    into users.invite_code for permanent attribution. Retire temporarily by
    flipping is_active. Deleting (rev 37) is HARD when no user carries the code
    (row + agent rows removed; the code may be regenerated, which is safe since
    nobody is attributed to it) and SOFT otherwise: deleted_at is set,
    is_active cleared and agent rows removed, but the row stays so the code is
    never reissued and old users are never misattributed. Users' invite_code /
    plan_note are untouched. Soft-deleted links are hidden from the default list,
    reject edits/assignments, count no clicks and attribute no signups; the admin
    list returns them only with includeDeleted (for the users table's labels).
    """
    __tablename__ = "invite_links"

    id = Column(String, primary_key=True, default=_uuid)
    code = Column(String, unique=True, nullable=False, index=True)
    label = Column(String, nullable=False)
    # 点击计数：软指标（限流兜底但防不了刷量，跨设备点击也不计）；注册数才是硬数。
    # Soft metric — rate-limited but not abuse-proof, and cross-device clicks
    # are invisible; registrations are the hard number.
    clicks = Column(Integer, nullable=False, default=0)
    is_active = Column(Boolean, nullable=False, default=True)
    # 经此链接注册是否自动开通 PRO 免费试用。默认关——上线当天不能让存量合作
    # 链接突然开始发放会员。天数取全局 trial_days，不做每条链接单独配置；全局
    # trial_enabled 是总闸，它关着时本开关一律不生效（见 invite.py 的
    # _trial_grant_days，那是唯一的判定处）。
    # nullable=True 是为存量行留的：补列后它们是 NULL，声明 NOT NULL 会与库里
    # 的实际状态不符（同 User.phone_required 的取舍）。迁移会把它们回填成
    # False，读取处再一律 bool() 兜底。
    # Whether registering through this link auto-grants the PRO free trial.
    # Defaults off. Duration always comes from the global trial_days; the global
    # trial_enabled switch is the master gate (see _trial_grant_days in
    # invite.py, the single place that decides). nullable=True mirrors
    # User.phone_required: pre-existing rows are NULL after the column is added,
    # so NOT NULL would contradict the actual database state. The migration
    # backfills them to False and every read wraps in bool().
    grants_trial = Column(Boolean, default=False, nullable=True)
    # rev 35：比赛推广链接。非空 = 这条链接属于某场比赛（软引用，不建外键——与生产
    # ALTER 路径一致；创建后不可改）。索引 idx_invite_links_competition 只在
    # database._migrate_columns 的统一索引块里建，这里刻意不写 index=True。
    # rev 35: competition promo link. Non-null = belongs to a competition (soft
    # reference, no FK, immutable after creation). Its index lives only in the
    # unified index block of _migrate_columns, hence no index=True here.
    competition_id = Column(String, nullable=True)
    # 渠道标签（自由文本 ≤32，如「FB广告」「微信群」），统计可按它汇总。
    # Channel tag (free text ≤32, e.g. "FB ads"); stats can group by it.
    channel = Column(String, nullable=True)
    # rev 36：代理专属开户链接（Make Capital 的 https 地址，见 services/open_account.py）。
    # 只给非比赛链接用；这条链接带来的访客在比赛页点「开户」时跳这里，否则用比赛自己的。
    # rev 36: the agent's own open-account URL (an https Make Capital link, see
    # services/open_account.py). Non-competition links only; visitors attributed to
    # this link are sent here from a competition's open-account button.
    open_account_url = Column(String, nullable=True)
    # rev 37：软删时间（见类注释）。NULL = 未删除。
    # rev 37: soft-delete timestamp (see the class docstring). NULL = not deleted.
    deleted_at = Column(DateTime, nullable=True)
    # rev 50：链接主人（必须是代理，即 agent_nodes 里有节点）。取代 invite_link_agents 表——
    # 那张表自 rev 47 起就是一条链接一行，本质就是一列。主人只决定「以后经这条链接注册的人
    # 归谁」（写进 users.agent_user_id）；换主人、删链接都不改已注册客户的归属。比赛推广链接
    # 不能有主人。软删的链接保留主人，便于追溯。软引用，理由同 competition_id。
    # rev 50: the link's owner (must be an agent). Replaces invite_link_agents,
    # which has been one row per link since rev 47. The owner only decides who
    # future signups through this link belong to; changing owners or deleting
    # the link never moves existing customers. Competition links have none.
    owner_user_id = Column(String, nullable=True, index=True)
    owner_assigned_by = Column(String, nullable=True)
    owner_assigned_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=_now)


class InviteLinkAgent(Base):
    """**rev 50 起停止读写**，由 invite_links.owner_user_id 取代；表留一版以便回滚，下一版删除。
    rev 50: no longer read or written (replaced by invite_links.owner_user_id);
    kept for one release so a rollback still finds its data.

    邀请链接的「代理」指派：管理员把一条链接指派给某个用户，该用户就能在
    /agent 页看到这条链接的点击数、注册人数与经它注册的用户名单（只读）。

    「代理」不是角色。users.role 不改、权益不变——代理身份完全由「本表里有没有
    这个人的行」派生（见 services/agents.py 的 is_agent）。这样后端所有 require_admin
    判定与前端所有 role === 'admin' 判定都不必碰，也不会出现代理被误当成半个
    管理员的可能。一个人可持有多条链接（一条链接只能有一个代理，见下）；取消指派删本表
    的行即可，不碰 invite_links。删除链接（硬删或软删）时本表该链接的行一并删除。

    An invite link's "agent" assignment: an admin assigns a link to a user, who
    can then see that link's clicks, signups and the (read-only) list of users
    it brought in on the /agent page. "Agent" is not a role: users.role is
    untouched and entitlements are unchanged — agent-ness is derived purely from
    having a row here (see is_agent in routers/invite.py), so no require_admin
    or role === 'admin' check anywhere needs to know about it. Many links per
    agent; unassigning deletes the row here and leaves invite_links alone.
    Deleting a link (hard or soft) removes its rows here too.

    rev 47（代理层级）起**一条链接只属于一个代理**（uq_invite_link_agents_link）：客户按
    users.invite_code 归到链接、再按链接归到代理，一条链接挂两个代理时客户就说不清挂在
    树的哪个位置。上下级关系不在本表，见 AgentNode。
    Since rev 47 (agent hierarchy) a link has exactly one agent: customers hang off
    links and links off agents, so a shared link would put its customers in two
    places in the tree. Parent/child lives in AgentNode, not here.
    """
    __tablename__ = "invite_link_agents"
    __table_args__ = (
        UniqueConstraint("link_id", "user_id", name="uq_invite_link_agent"),
        # 老库由 _migrate_columns 补建（先查重，有重复就跳过并告警，不挡启动）。
        # Built for old databases by _migrate_columns (skipped with a warning on duplicates).
        Index("uq_invite_link_agents_link", "link_id", unique=True),
    )

    id = Column(String, primary_key=True, default=_uuid)
    link_id = Column(String, ForeignKey("invite_links.id"), nullable=False, index=True)
    # 代理页每次打开都按 user_id 查「我的链接」，所以单独建索引。
    # The agent page looks up "my links" by user_id on every open, hence the index.
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    # 指派人（管理员）。审计行另有一份，这里留着是为了列表里能直接显示，不必反查。
    # The assigning admin. The audit log has its own copy; kept here so the list
    # can show it without a reverse lookup.
    assigned_by = Column(String, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=_now)


class AgentNode(Base):
    """代理层级树上的一个节点（rev 47，2026-10-24 产品决定）。

    每个代理一行：parent_user_id 为空 = 一级代理，否则指向上级代理。
    depth 是层级（一级 = 1），冗余存一份，是为了「不能超过最大层级」与「只有一级能改」
    这两条判定不必每次沿树往上数。

    rev 50 起本表是「谁是代理、上级是谁」的**唯一来源**（设计 2026-10-27）：有节点就是代理，
    与持有几条链接无关；上级只看 parent_user_id，不再从任何人的 invite_code 推。

    树怎么长出来：管理员任命（可选上级，默认一级）；或一级代理在自己整棵树里把某个普通客户
    升为代理，新节点的上级是这个客户当时的归属代理（users.agent_user_id）；二级起（最后一级
    除外，10-28）只能升自己的直属客户。管理员可以把一个代理连同子树改挂到别处
    （services/agent_tree.move_node）。

    可见范围：一个代理看得到归属在自己与所有下级名下的客户、以及所有下级代理本人；
    看不到上级与同级。写权限：升代理见上；只有一级代理能撤代理；改会员看 can_set_plan（rev 51，
    只有管理员能开关，与层级无关），其余只读（自己链接的开户网址除外）。

    撤销（见 services/agent_tree.remove_node）：他的客户与链接转给他的上级（一级则变成平台的），
    下级代理整体上移一级挂到他的上级下面。

    One node of the agent tree (rev 47). Since rev 50 this table is the single
    source of who is an agent and who their parent is: a node makes an agent,
    regardless of links held, and the parent is parent_user_id only. depth
    (top = 1) is stored so the max-depth and top-level-only checks never walk
    the tree. Admins appoint (any parent, default top) and re-parent; a
    top-level agent promotes a customer in their tree, whose parent becomes the
    customer's owning agent (users.agent_user_id); lower agents, except at the
    last level, promote their own direct customers only. An agent sees the customers
    owned by themselves and every descendant plus the descendant agents; only
    top-level agents revoke, and changing plans needs can_set_plan
    (rev 51, set by admins only, any level). Removal hands customers and links to the parent
    and lifts the subtree one level.
    """
    __tablename__ = "agent_nodes"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, unique=True, index=True)
    # 上级代理；NULL = 一级。按它查「我的直属下级」，所以建索引。
    # The parent agent; NULL = top level. Indexed for "my direct children" lookups.
    parent_user_id = Column(String, ForeignKey("users.id"), nullable=True, index=True)
    depth = Column(Integer, nullable=False, default=1)
    # 谁让他成为代理：一级是指派链接的管理员，下级是点「升为代理」的一级代理。
    # Who made them an agent: the assigning admin for top level, else the promoting agent.
    created_by = Column(String, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=_now)
    # rev 51：能不能在代理页给自己整支团队的客户改会员。只有管理员能开关，默认关，与层级无关
    # （一级代理也要管理员开）。节点随撤销删掉，权限也就跟着没了。
    # rev 51: may change plans for their whole team's customers. Admin-only switch,
    # off by default, independent of level; it goes away with the node on revoke.
    # server_default：迁移里的回填直接 INSERT 本表、不带这一列。/ Raw backfill INSERTs omit it.
    can_set_plan = Column(Boolean, nullable=False, default=False, server_default=text("FALSE"))
    # rev 53：能不能看自己**直属**客户的交易报告与人格。只有管理员能开关，默认关（2026-11-22 产品决定）。
    # rev 53: may view their direct customers' trading reports and personas. Admin-only, off by default.
    can_view_reports = Column(Boolean, nullable=False, default=False, server_default=text("FALSE"))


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


class UserIp(Base):
    """用户登录 IP（rev 48）。写入点 services/ip_log.record（鉴权链里每用户每 5 分钟
    最多一次）；ip_retention_sweep_loop 删除 last_seen_at 超过 90 天的行。
    同 IP 只做提醒，不做封号依据。
    A user's login IPs (rev 48), written by ip_log.record and swept after 90 days."""
    __tablename__ = "user_ips"
    __table_args__ = (
        UniqueConstraint("user_id", "ip", name="uq_user_ip"),
        Index("ix_user_ips_ip", "ip"),
        Index("ix_user_ips_last_seen_at", "last_seen_at"),
    )
    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    ip = Column(String, nullable=False)
    country = Column(String, nullable=True)
    country_code = Column(String, nullable=True)
    province = Column(String, nullable=True)
    city = Column(String, nullable=True)
    first_seen_at = Column(DateTime, nullable=False)
    last_seen_at = Column(DateTime, nullable=False)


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


class PromoFunnelDaily(Base):
    """比赛推广漏斗的按天计数（rev 35）：公开比赛页的 view / cta / open_account 三步，
    按 (天, 比赛, 邀请码, 步骤) 累加，不记录是谁——同 PageViewStat 的「无身份」取舍。
    没带 ref 的访问 code 记 ''（不是 NULL：NULL 不参与唯一约束，累加会插出重复行）。
    Daily promo-funnel counters for public competition pages, keyed by
    (day, competition, code, step) with no user identity. No-ref visits use
    code='' rather than NULL, since NULLs escape the unique constraint.
    """
    __tablename__ = "promo_funnel_daily"
    __table_args__ = (
        UniqueConstraint("day", "competition_id", "code", "step",
                         name="uq_promo_funnel_day_comp_code_step"),
        # 漏斗表按比赛取数 / the funnel query filters by competition
        Index("idx_promo_funnel_comp", "competition_id"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    day = Column(String, nullable=False)              # 'YYYY-MM-DD'（UTC）
    competition_id = Column(String, nullable=False)   # 软引用，无外键 / soft reference
    code = Column(String, nullable=False, default="")
    step = Column(String, nullable=False)             # view / cta / open_account
    count = Column(Integer, nullable=False, default=0)


class GuestPreviewFunnelDaily(Base):
    """游客预览漏斗的按天计数（rev 39）：首页两种模式（preview = 带锁的仪表盘，landing =
    原落地页）各自的 view / gate / cta / signup，按 (天, 模式, 步骤) 累加，不记录是谁——
    同 PromoFunnelDaily 的「无身份」取舍。模式与步骤都走白名单，任意字符串造不出行。
    Daily guest-preview funnel counters (rev 39): view / gate / cta / signup for each home
    mode (preview = the locked dashboard, landing = the old landing page), keyed by
    (day, mode, step) with no identity — same trade-off as PromoFunnelDaily. Both mode and
    step are allow-listed, so arbitrary strings can't mint rows.
    """
    __tablename__ = "guest_preview_funnel_daily"
    __table_args__ = (
        UniqueConstraint("day", "mode", "step", name="uq_guest_preview_funnel_day_mode_step"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    day = Column(String, nullable=False)    # 'YYYY-MM-DD'（UTC）
    mode = Column(String, nullable=False)   # preview / landing
    step = Column(String, nullable=False)   # view / gate / cta / signup
    count = Column(Integer, nullable=False, default=0)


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


class EmailCampaign(Base):
    """管理员发起的一次群发邮件。

    正文按「中文 / 英文」各存一份：后端不知道用户用哪种语言（users 没有这一列），
    所以和找回密码的信一样，两种语言写进同一封信；英文可以不填。

    `audience` 存的是**发起时的筛选条件快照**（JSON），只用于在历史里回答「这次
    发给了谁」。真正的收件人名单在发起那一刻就展开成 email_deliveries 的行，之后
    新注册的人不会被补发，条件也不会被重新求值。

    `kind`：marketing（推广，带退订链接，已退订的人收不到）/ notice（服务通知，
    不看退订——用于维护停机这类必须送达的消息，谨慎使用）。

    An admin-initiated broadcast. Bodies are stored per language because the
    backend has no per-user language; both go into one message, English
    optional. `audience` is a snapshot of the filter for the history view only —
    recipients are expanded into email_deliveries rows at creation and never
    re-evaluated. `kind` marketing honours opt-outs and carries an unsubscribe
    link; notice ignores opt-outs and is meant for must-deliver service notices.
    """

    __tablename__ = "email_campaigns"

    id = Column(String, primary_key=True, default=_uuid)
    created_by = Column(String, ForeignKey("users.id"), nullable=False)
    created_at = Column(DateTime, default=_now, index=True)
    kind = Column(String, nullable=False, default="marketing")
    subject_zh = Column(String, nullable=True)
    body_zh = Column(Text, nullable=True)
    subject_en = Column(String, nullable=True)
    body_en = Column(Text, nullable=True)
    audience = Column(Text, nullable=True)
    # sending / paused / done / cancelled
    status = Column(String, nullable=False, default="sending")
    # 暂停原因（发信商拒绝了我们的配置之类），给管理员看 / why it paused, for the admin
    last_error = Column(String, nullable=True)
    finished_at = Column(DateTime, nullable=True)


class EmailDelivery(Base):
    """群发里的一位收件人。

    **不存邮箱地址**，发送那一刻再从 users 取：用户在排队期间改了邮箱、被停用、
    点了退订，都以发送时为准。这张表同时承担三件事：
    ① 去重——(campaign_id, user_id) 唯一，同一封群发不会给同一个人发两次；
    ② 断点续发——进程重启后后台循环从 pending 的行接着发；
    ③ 事后核对——每一行都有终态（sent / failed / skipped）与错误码。

    status：pending → sending（已认领、正在发）→ sent / failed / skipped。
    认领是一条带 `WHERE status='pending'` 的 UPDATE，受影响行数为 1 才算抢到，
    领导权切换的瞬间两个进程同时跑也不会重复发。

    One recipient of a broadcast. The address is deliberately not stored — it is
    read from users at send time, so an address change, a ban or an unsubscribe
    while queued all take effect. The unique (campaign_id, user_id) pair dedupes,
    pending rows make the run resumable across restarts, and every row ends in a
    terminal state with an error code. Claiming is a conditional UPDATE, so even
    two processes overlapping during a leader hand-over cannot double-send.
    """

    __tablename__ = "email_deliveries"
    __table_args__ = (
        UniqueConstraint("campaign_id", "user_id", name="uq_email_delivery_campaign_user"),
        Index("idx_email_deliveries_status_campaign", "status", "campaign_id"),
        # 每日上限按 sent_at 数当天已发 / the daily cap counts today's sends by sent_at
        Index("idx_email_deliveries_sent_at", "sent_at"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    campaign_id = Column(String, ForeignKey("email_campaigns.id"), nullable=False)
    user_id = Column(String, ForeignKey("users.id"), nullable=False)
    status = Column(String, nullable=False, default="pending")
    attempts = Column(Integer, nullable=False, default=0)
    # 失败 / 跳过的原因：http_422、opted_out、disabled、cancelled…… / reason code
    error = Column(String, nullable=True)
    claimed_at = Column(DateTime, nullable=True)
    sent_at = Column(DateTime, nullable=True)


class EmailOptOut(Base):
    """退订了推广邮件的用户。一行 = 一个人退订了。

    单独一张表而不是 users 上加一列：users 是全库读得最频繁的表，为一个只有群发
    才关心的开关去改它不值得；这里只有群发和退订页两处读写。

    Users who unsubscribed from marketing email. A separate table rather than a
    users column: users is the hottest table in the schema, and only the
    broadcaster and the unsubscribe page care about this flag.
    """

    __tablename__ = "email_opt_outs"

    user_id = Column(String, ForeignKey("users.id"), primary_key=True)
    created_at = Column(DateTime, default=_now)


class EmailAutomation(Base):
    """自动邮件规则（rev 44）：「什么情景 + 延迟多久 → 发哪封信」。

    触发条件（trigger 的取值与判定见 services/email_automation.TRIGGERS）由后台循环每 5 分钟
    扫一遍，满足条件的人展开成 email_automation_sends 的一行，再由群发那条发送循环发出去。

    **不补发老用户。** activated_at 是这条规则最近一次「开启」（或改了触发条件）的时间；只有
    事件发生在它之后的人才会收到——一打开「新注册」就给全部老用户发欢迎信是事故。

    正文与群发一样中英各一份；可以写 {昵称} 之类的变量，发送那一刻按收件人替换。
    deleted_at 是软删：发送记录还挂在这条规则上，历史要看得到。

    An automated-email rule (rev 44): trigger + delay → message. The scan loop
    expands matching users into email_automation_sends rows, which the broadcast
    send loop delivers. Only events after activated_at (the last enable or
    trigger change) count — enabling a rule never backfills existing users.
    Bodies are zh + en like broadcasts, with per-recipient variables. Soft-deleted
    so the send history stays attached.
    """

    __tablename__ = "email_automations"

    id = Column(String, primary_key=True, default=_uuid)
    name = Column(String, nullable=False)
    trigger = Column(String, nullable=False)
    # 延迟 / 提前量（分钟）；含义随 trigger 变：注册后多久、到期前多久、多久没活跃……
    # delay / lead time in minutes; its meaning depends on the trigger
    delay_minutes = Column(Integer, nullable=False, default=0)
    # 只有「沉睡召回」用：同一个人最多召回几次 / recall cap, inactive trigger only
    max_times = Column(Integer, nullable=True)
    # all / FREE / PRO / TRIAL / PAID，与群发的筛选同义 / same values as the broadcast filter
    plan_filter = Column(String, nullable=False, default="all")
    # 越小越先发；同一个人一天只收一封自动邮件，几条同时命中时先发小的
    # lower sends first; with one automated email per person per day, the lowest wins
    priority = Column(Integer, nullable=False, default=100)
    kind = Column(String, nullable=False, default="marketing")
    subject_zh = Column(String, nullable=True)
    body_zh = Column(Text, nullable=True)
    subject_en = Column(String, nullable=True)
    body_en = Column(Text, nullable=True)
    enabled = Column(Boolean, nullable=False, default=False)
    activated_at = Column(DateTime, nullable=True)
    created_by = Column(String, ForeignKey("users.id"), nullable=False)
    created_at = Column(DateTime, default=_now)
    updated_at = Column(DateTime, default=_now)
    deleted_at = Column(DateTime, nullable=True)


class EmailAutomationSend(Base):
    """自动邮件的一次发送：某条规则在某个人身上的一次触发。

    (rule_id, user_id, occurrence) 唯一 = 「同一件事只发一次」。occurrence 是这次触发的身份：
    一次性的情景（新注册、首次绑定……）恒为 "1"；会重复出现的情景各有各的键——会员到期提醒
    是那一次的到期时间，到期后是那一行降级审计的 id，沉睡召回是那一次的最后活跃时间。

    与 email_deliveries 一样不存邮箱、认领靠条件 UPDATE、终态 sent / failed / skipped。
    due_at 是最早可发时间：「每人每天一封」顶掉的那封会把 due_at 推到第二天。

    One firing of a rule for one user, unique on (rule_id, user_id, occurrence) so
    each event sends once. occurrence is "1" for one-off triggers and the event's
    own identity for repeatable ones (that expiry, that downgrade audit row, that
    last-active time). Like email_deliveries: no stored address, conditional-UPDATE
    claims, terminal sent / failed / skipped. due_at is the earliest send time; the
    one-per-day cap pushes a deferred send to the next day.
    """

    __tablename__ = "email_automation_sends"
    __table_args__ = (
        UniqueConstraint("rule_id", "user_id", "occurrence", name="uq_email_automation_send"),
        Index("idx_email_automation_sends_status_due", "status", "due_at"),
        Index("idx_email_automation_sends_sent_at", "sent_at"),
        Index("idx_email_automation_sends_user_sent", "user_id", "sent_at"),
        Index("idx_email_automation_sends_rule_created", "rule_id", "created_at"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    rule_id = Column(String, ForeignKey("email_automations.id"), nullable=False)
    user_id = Column(String, ForeignKey("users.id"), nullable=False)
    occurrence = Column(String, nullable=False, default="1")
    status = Column(String, nullable=False, default="pending")
    attempts = Column(Integer, nullable=False, default=0)
    error = Column(String, nullable=True)
    created_at = Column(DateTime, default=_now)
    due_at = Column(DateTime, nullable=False, default=_now)
    claimed_at = Column(DateTime, nullable=True)
    sent_at = Column(DateTime, nullable=True)


# ─────────────────────────────────────────────────────────────────────────────
# 客服台（rev 41，设计 docs/superpowers/specs/2026-10-17-support-desk-design.md）
# Support desk (rev 41; see the 2026-10-17 support-desk design).
# 客户归平台，不归客服：这些表只记「谁在跟进」「谁促成了某次转化」。
# Customers belong to the platform: these tables only record who is following up
# and who was credited with a conversion.
# ─────────────────────────────────────────────────────────────────────────────

# 进行中的跟进状态。客服能选的状态都只是标签，选了不结束跟进（rev 43）；只有 admin 收回
# （revoked，含「用户要求不再联系」）或到期（expired）才结束。
# Active follow-up statuses. Every agent-settable status is just a label and never closes the
# follow-up (rev 43); only revoked (incl. do-not-contact) or expired end it.
FOLLOW_UP_ACTIVE_STATUSES = ("pending", "contacted", "interested", "converted", "no_interest", "unreachable")


class FollowUp(Base):
    """跟进名单：admin 把一个用户分配给一位客服跟进（BD）。同一用户同时最多一条进行中。
    A follow-up assignment of one user to one support agent; at most one active per user."""
    __tablename__ = "follow_ups"
    __table_args__ = (
        Index("idx_follow_ups_assignee_status", "assignee_id", "status"),
        # 部分唯一索引：同一用户同时只能有 1 条进行中的跟进。
        # Partial unique index: one active follow-up per user.
        Index(
            "uq_follow_ups_active_user", "user_id", unique=True,
            sqlite_where=text("status IN ('pending','contacted','interested','converted','no_interest','unreachable')"),
            postgresql_where=text("status IN ('pending','contacted','interested','converted','no_interest','unreachable')"),
        ),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    assignee_id = Column(String, ForeignKey("users.id"), nullable=False)
    assigned_by = Column(String, ForeignKey("users.id"), nullable=True)
    # open_mt5 / open_signallab / activate_trial / revisit / other（renew 只在旧记录里）
    goal = Column(String, nullable=False)
    priority = Column(String, nullable=False, default="normal")  # low / normal / high
    note = Column(Text, nullable=True)
    # pending / contacted / interested / converted / no_interest / unreachable / revoked / expired
    status = Column(String, nullable=False, default="pending")
    next_contact_at = Column(DateTime, nullable=True)
    expires_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=_now)
    closed_at = Column(DateTime, nullable=True)
    # 首次写跟进记录的时间（业绩看板「平均首次联系时长」）/ first note time, for the dashboard
    first_contact_at = Column(DateTime, nullable=True)
    # 提醒去重：最近一次「到点」提醒对应的 next_contact_at、是否已发「即将过期」、是否已发「新分配」。
    # Reminder dedupe: the next_contact_at last reminded, and whether expiring / new-assignment pushes went out.
    reminded_next_at = Column(DateTime, nullable=True)
    expiring_notified = Column(Boolean, nullable=False, default=False)
    assigned_notified = Column(Boolean, nullable=False, default=False)


class FollowUpNote(Base):
    """跟进记录：只追加、不可删改。/ Follow-up log entries; append-only."""
    __tablename__ = "follow_up_notes"

    id = Column(String, primary_key=True, default=_uuid)
    follow_up_id = Column(String, ForeignKey("follow_ups.id"), nullable=False, index=True)
    author_id = Column(String, ForeignKey("users.id"), nullable=False)
    channel = Column(String, nullable=False, default="other")  # phone / email / in_app / other
    content = Column(Text, nullable=False)
    outcome = Column(String, nullable=True)
    created_at = Column(DateTime, default=_now)


class Conversion(Base):
    """开户 / 转化记录（设计 §6）。按 (user_id, kind, dedupe_key) 唯一，record() 幂等。
    A conversion event; unique on (user_id, kind, dedupe_key) so record() is idempotent."""
    __tablename__ = "conversions"
    __table_args__ = (
        UniqueConstraint("user_id", "kind", "dedupe_key", name="uq_conversions_user_kind_key"),
        Index("idx_conversions_credited_created", "credited_to", "created_at"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    # mt5_real / signallab_register / signallab_verified / signallab_paid
    kind = Column(String, nullable=False)
    source = Column(String, nullable=False, default="auto")  # auto / manual
    # 去重键：mt5_real = "<login>@<server>"，其余 kind 恒为 ""（每人一次）。
    # Dedupe key: "<login>@<server>" for mt5_real, "" for the once-per-user kinds.
    dedupe_key = Column(String, nullable=False, default="")
    detail = Column(Text, nullable=True)  # JSON
    follow_up_id = Column(String, ForeignKey("follow_ups.id"), nullable=True)
    credited_to = Column(String, ForeignKey("users.id"), nullable=True)
    status = Column(String, nullable=False, default="confirmed")  # confirmed / pending_review / rejected
    reviewed_by = Column(String, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=_now)


class SupportRequest(Base):
    """客服发起、admin 审批的申请：comp_days / follow_up / conversion_manual。
    Staff-initiated requests awaiting admin review."""
    __tablename__ = "support_requests"

    id = Column(String, primary_key=True, default=_uuid)
    kind = Column(String, nullable=False)
    requester_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    target_user_id = Column(String, ForeignKey("users.id"), nullable=False)
    payload = Column(Text, nullable=True)  # JSON
    status = Column(String, nullable=False, default="pending")  # pending / approved / rejected
    reviewer_id = Column(String, ForeignKey("users.id"), nullable=True)
    reviewed_at = Column(DateTime, nullable=True)
    note = Column(Text, nullable=True)
    created_at = Column(DateTime, default=_now)


class SupportReplyTemplate(Base):
    """快捷回复模板：admin 维护，客服只读使用。/ Canned replies; admin-maintained."""
    __tablename__ = "support_reply_templates"

    id = Column(String, primary_key=True, default=_uuid)
    title = Column(String, nullable=False)
    body = Column(Text, nullable=False)
    lang = Column(String, nullable=True)
    created_by = Column(String, ForeignKey("users.id"), nullable=True)
    updated_at = Column(DateTime, default=_now, onupdate=_now)


class SupportAction(Base):
    """客服动作流水：查重（重置试用终身一次）与计数（每日查看电话上限、每小时异常阈值）。
    ActivityEvent 负责给人看，这张表负责给程序数——它有外键与按 (actor, kind, 时间) 的索引。
    Support action ledger used for checks (reset-trial once per user) and counting
    (daily reveal cap, hourly anomaly thresholds). ActivityEvent is for humans;
    this one is for the code to count."""
    __tablename__ = "support_actions"
    __table_args__ = (
        Index("idx_support_actions_actor_kind_created", "actor_id", "kind", "created_at"),
        Index("idx_support_actions_target_kind", "target_user_id", "kind"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    actor_id = Column(String, ForeignKey("users.id"), nullable=False)
    target_user_id = Column(String, ForeignKey("users.id"), nullable=True)
    # view_customer / reveal_phone / search / reset_trial / comp_days / unbind / resend_verification ...
    kind = Column(String, nullable=False)
    data = Column(Text, nullable=True)
    created_at = Column(DateTime, default=_now)


# ─────────────────────────────────────────────────────────────────────────────
# 幸运轮盘（rev 45 建，rev 46 改成多期；设计 docs/superpowers/specs/2026-10-22-lucky-wheel-design.md）
# Lucky wheel (built in rev 45, multi-round since rev 46; see the 2026-10-22 lucky-wheel design).
# 每一期自带名称、开放时间、奖品模式（按份量 / 按概率）、自己的一套奖品和「在用户端显示」开关；
# 多期可以同时进行。券属于发放时的那一期，有效期 = 那一期的 ends_at（不在券上另存，延长结束时间
# 券就跟着延长）。
# Every round carries its own name, open window, prize mode (by quantity / by probability), its
# own prize set and a "shown to users" switch; rounds may overlap. A ticket belongs to the round it
# was issued in and is valid until that round's ends_at (not stored per ticket, so extending the
# round extends every ticket).
# ─────────────────────────────────────────────────────────────────────────────


class LuckyRound(Base):
    """一期。多期可以并存；visible 关着时普通用户看不到这一期（管理员不受限，用来内部测试）。
    mode：qty = 按份量（抽奖箱，剩余份数就是权重），prob = 按概率（万分比权重）。
    One round. Several may run at once; while visible is off ordinary users can't see it (admins
    always can, for internal testing). mode: qty = by quantity (a raffle box, remaining stock is the
    weight), prob = by probability (basis-point weights)."""
    __tablename__ = "lucky_wheel_rounds"
    __table_args__ = (Index("idx_lucky_rounds_ended_ends", "ended_at", "ends_at"),)

    id = Column(String, primary_key=True, default=_uuid)
    name = Column(String, nullable=False)
    # 英文名（rev 63）：非中文界面显示它，空就显示 name / English name (rev 63): shown outside Chinese UIs, falls back to name
    name_en = Column(String, nullable=True)
    mode = Column(String, nullable=False, default="prob")   # qty / prob
    visible = Column(Boolean, nullable=False, default=False)
    starts_at = Column(DateTime, nullable=False)
    ends_at = Column(DateTime, nullable=False)
    # 实际结束时刻：到点或管理员「立即结束」，作废跑完才写 / set once voiding has run
    ended_at = Column(DateTime, nullable=True)
    reminder_sent_at = Column(DateTime, nullable=True)
    created_by = Column(String, ForeignKey("users.id"), nullable=False)
    created_at = Column(DateTime, default=_now)


class LuckyPrize(Base):
    """某一期轮盘上的一格。抽中过的不硬删，只下架（archived）——抽奖记录要能对上；
    删整期时连同记录一起硬删。
    One slot on a round's wheel. A slot that has been won is archived, never hard-deleted (draw
    rows reference it) — except when the whole round is deleted along with its draws."""
    __tablename__ = "lucky_wheel_prizes"

    id = Column(String, primary_key=True, default=_uuid)
    round_id = Column(String, ForeignKey("lucky_wheel_rounds.id"), nullable=False, index=True)
    sort_order = Column(Integer, nullable=False, default=0)
    name = Column(String, nullable=False)
    description = Column(Text, nullable=True)
    # 英文版（rev 63）：非中文界面显示，空就退回中文那一份 / English copies (rev 63), falling back to the Chinese ones
    name_en = Column(String, nullable=True)
    description_en = Column(Text, nullable=True)
    image_url = Column(String, nullable=True)
    color = Column(String, nullable=True)
    kind = Column(String, nullable=False)              # pro_days / none / retry / custom
    pro_days = Column(Integer, nullable=True)
    prob_bp = Column(Integer, nullable=False, default=0)  # 万分比；qty 模式存 0 / basis points; 0 in qty mode
    stock = Column(Integer, nullable=True)             # NULL = 不限（仅 prob 模式）/ unlimited (prob mode only)
    stock_used = Column(Integer, nullable=False, default=0)
    claim_mode = Column(String, nullable=True)         # custom 才有：form / ticket
    claim_hint = Column(String, nullable=True)
    claim_hint_en = Column(String, nullable=True)
    archived = Column(Boolean, nullable=False, default=False)
    updated_at = Column(DateTime, default=_now)


class LuckyTicketBatch(Base):
    """一次发券。notified_at 为空 = 发的时候轮盘关着，打开开关时补通知。
    One issuance. notified_at NULL = issued while the wheel was hidden; notified on open."""
    __tablename__ = "lucky_ticket_batches"

    id = Column(String, primary_key=True, default=_uuid)
    round_id = Column(String, ForeignKey("lucky_wheel_rounds.id"), nullable=False, index=True)
    reason = Column(String, nullable=False)
    created_by = Column(String, ForeignKey("users.id"), nullable=False)
    created_at = Column(DateTime, default=_now)
    user_count = Column(Integer, nullable=False, default=0)
    ticket_count = Column(Integer, nullable=False, default=0)
    notified_at = Column(DateTime, nullable=True)
    # 前端每次点「确认发放」生成一次：网络重试不会发两批 / one per confirm click
    request_id = Column(String, nullable=False, unique=True)


class LuckyTicket(Base):
    """一张券一行（逐张可查）。状态 unused → used / voided / revoked。
    One row per ticket. Status unused → used / voided / revoked."""
    __tablename__ = "lucky_tickets"
    __table_args__ = (
        Index("idx_lucky_tickets_user_round_status", "user_id", "round_id", "status"),
        Index("idx_lucky_tickets_round_status", "round_id", "status"),
        Index("idx_lucky_tickets_batch", "batch_id"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False)
    round_id = Column(String, ForeignKey("lucky_wheel_rounds.id"), nullable=False)
    batch_id = Column(String, ForeignKey("lucky_ticket_batches.id"), nullable=True)  # retry 补发为空
    source = Column(String, nullable=False)       # manual / comp_rank / board_rank / retry
    source_ref = Column(String, nullable=True)    # 比赛 id / "board:period" / 产生它的抽奖记录 id
    rank = Column(Integer, nullable=True)
    status = Column(String, nullable=False, default="unused")
    issued_at = Column(DateTime, default=_now)
    used_at = Column(DateTime, nullable=True)
    voided_at = Column(DateTime, nullable=True)


class LuckyDraw(Base):
    """一次抽奖。prize_snapshot 是抽中那一刻奖项的 JSON（改配置不影响历史账）。
    ticket_id 唯一：并发下同一张券最多落一条；(user_id, request_id) 唯一：重放返回同一条。
    One spin. prize_snapshot freezes the slot as it was. ticket_id unique so a ticket lands
    at most once under concurrency; (user_id, request_id) unique so a replay returns the same row."""
    __tablename__ = "lucky_draws"
    __table_args__ = (
        UniqueConstraint("user_id", "request_id", name="uq_lucky_draw_request"),
        Index("idx_lucky_draws_user_round", "user_id", "round_id"),
        Index("idx_lucky_draws_round_created", "round_id", "created_at"),
        Index("idx_lucky_draws_fulfillment", "fulfillment_status", "created_at"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False)
    round_id = Column(String, ForeignKey("lucky_wheel_rounds.id"), nullable=False)
    ticket_id = Column(String, ForeignKey("lucky_tickets.id"), nullable=False, unique=True)
    prize_id = Column(String, ForeignKey("lucky_wheel_prizes.id"), nullable=False)
    prize_snapshot = Column(Text, nullable=False)
    request_id = Column(String, nullable=False)
    created_at = Column(DateTime, default=_now)
    # auto_done / pending / submitted / delivered / cancelled
    fulfillment_status = Column(String, nullable=False)
    claim_info = Column(Text, nullable=True)       # 可能含地址：只给本人与管理员看 / may hold an address
    support_ticket_id = Column(String, ForeignKey("tickets.id", ondelete="SET NULL"), nullable=True)
    handled_by = Column(String, ForeignKey("users.id"), nullable=True)
    handled_at = Column(DateTime, nullable=True)
    admin_note = Column(String, nullable=True)     # 发放备注或取消原因（用户看得到）
    # 按概率模式下抽中的格份数已用完：券照常用掉，但不发奖、不加已发出数（rev 46）。
    # By-probability round landed on a slot whose stock is used up: the ticket is spent, but
    # nothing is granted and the used count stays put (rev 46).
    sold_out_miss = Column(Boolean, nullable=False, default=False)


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


class ManualStrategy(Base):
    """手动策略（rev 61）：用户给自己的一种手动打法起的名字，下单时贴在单子上，交易报告按它分开算成绩。
    只是标签，不出信号、不下单。归档（archived_at 有值）后下单时不再出现，过去的成绩照算。
    A manual strategy (rev 61): a name the user gives one of their own manual setups, tagged onto trades so
    the report can split results by it. A label only — never signals or trades. Archived ones (archived_at
    set) no longer show when ordering; their past results still count."""
    __tablename__ = "manual_strategies"

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    name = Column(String, nullable=False)
    color = Column(String, nullable=False)
    rules = Column(Text, nullable=True)
    archived_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=_now)
    updated_at = Column(DateTime, default=_now, onupdate=_now)


class ManualStrategyTag(Base):
    """一笔单贴的手动策略（rev 61），按 (用户, MT5 账号, 仓位编号) 一行，和 closed_trades 的分组键一致。

    下单那一刻还没有单号：先按 client_order_id 存一行（mt5_login / ticket 为空），读标签时到 orders 表找
    那张单的 login 和 ticket 补上——不管单子是哪条路成交的都能补到。挂单的单号在 MT5 里就是成交后仓位的编号，
    所以挂单贴的标签成交后自然跟着仓位走。
    One tagged trade (rev 61), keyed (user, MT5 login, position ticket) like closed_trades. At order time there
    is no ticket yet, so a row is first stored by client_order_id and resolved from the orders table when tags
    are read — whichever path filled it. A pending order's ticket becomes the position id in MT5, so its tag
    follows the position after it fills."""
    __tablename__ = "manual_strategy_tags"
    __table_args__ = (
        UniqueConstraint("user_id", "mt5_login", "ticket", name="uq_manual_tag_position"),
        UniqueConstraint("user_id", "client_order_id", name="uq_manual_tag_client_order"),
    )

    id = Column(String, primary_key=True, default=_uuid)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    strategy_id = Column(String, ForeignKey("manual_strategies.id"), nullable=False, index=True)
    mt5_login = Column(String, nullable=True)
    ticket = Column(BigInteger, nullable=True)  # 64 位理由见 Order.ticket / 64-bit, see Order.ticket
    client_order_id = Column(String, nullable=True)
    created_at = Column(DateTime, default=_now)
    updated_at = Column(DateTime, default=_now, onupdate=_now)
