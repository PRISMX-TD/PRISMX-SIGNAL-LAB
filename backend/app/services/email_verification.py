"""注册邮箱验证：令牌、那封信，以及「验证通过」这件事本身。

软拦截：没验证的用户照样能登录、能看，只有绑定 MT5 与领 PRO 试用要求先验证
（守门在 services/deps.require_verified_email）。验证通过时顺手补发注册那一刻
扣下的邀请试用（services/invite_trial.grant_deferred_invite_trial）。

和找回密码共用的约定：库里只存令牌哈希；发信走 mailer，失败不抛；收件地址不进
日志。不同的是验证**幂等**——同一个链接点两次都算成功（见 EmailVerificationToken
的说明）。

Sign-up email verification: tokens, the email, and what "verified" triggers.
A soft gate — unverified users can sign in and browse; binding MT5 and claiming
a PRO trial require verification (guarded by services/deps.require_verified_email).
Verifying also grants the invite trial held back at sign-up. Shares the reset
flow's conventions (hash-only storage, mailer never raises, no addresses in
logs) but is idempotent: the same link clicked twice succeeds both times.
"""
import logging
import secrets
from datetime import datetime, timedelta, timezone

from sqlalchemy import or_
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models import EmailVerificationToken, User
from app.services import activity_log, email_signature, mail_budget
from app.services.mailer import send_email
from app.services.password_reset import _aware, hash_token

logger = logging.getLogger("prismx.email_verification")

_TOKEN_BYTES = 32

# 同一个账号每小时最多发几封验证信（注册那封也算一封）。挡的是脚本对着「重新
# 发送」连打把 Resend 额度和发信域名信誉烧掉，真用户点两三次已经是上限。
# Verification mails one account can trigger per hour, the sign-up mail
# included. Stops a script on "resend" from burning quota and sender
# reputation; a real user tops out at two or three clicks.
VERIFY_MAX_PER_HOUR = 4
_VERIFY_COUNT_KEY = "emailverify:{user_id}"

# 6 位验证码：和链接写在同一封信里，两种方式任选其一。码短，所以有效期短，且每个
# 账号每小时最多输错 CODE_MAX_FAILS_PER_HOUR 次，超了就要等。只能核对**自己账号**
# 的码（要求登录），不存在拿码去撞别人账号的问题。
# 6-digit code sent alongside the link; either works. Short code: short TTL and
# a per-account wrong-guess cap per hour. Checked only against the caller's own
# account (authenticated), so it cannot be sprayed across accounts.
CODE_TTL_MINUTES = 15
CODE_MAX_FAILS_PER_HOUR = 10
_CODE_FAIL_KEY = "emailverifycode:{user_id}"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def too_many_recent_sends(user_id: str) -> bool:
    """这个账号这一小时里是不是已经发满 VERIFY_MAX_PER_HOUR 封了。

    计数后端与找回密码同一套（shared_state，配了 Redis 即多 worker 共享）。判定
    失败一律放行：这是防滥用，不是鉴权，Redis 抖一下不该让真用户收不到信。
    Same counter backend as the reset flow; fails open, since this is abuse
    control, not authentication.
    """
    from app.services import shared_state

    try:
        n = shared_state.incr_with_ttl(_VERIFY_COUNT_KEY.format(user_id=user_id), 3600)
    except Exception:  # noqa: BLE001
        logger.warning("验证邮件频次计数失败，放行 / verify-mail counter failed, allowing", exc_info=True)
        return False
    return n > VERIFY_MAX_PER_HOUR


def issue_token(db: Session, user: User) -> str:
    """签发一个新令牌，返回**明文**（只在这一刻存在）。

    旧的未过期令牌**不作废**：用户点了「重新发送」之后，先到的那封旧信照样能
    用——国内邮箱经常是旧信、新信一起到，作废旧的只会让人点到一封「已失效」。
    顺手清掉这个人已过期或已用过的行，这张表没有别的清理时机。
    Older live tokens stay valid: after a resend, mail often arrives in a batch
    and the first one opened should work. Expired/used rows are pruned here,
    the table's only cleanup point.
    """
    now = _now()
    db.query(EmailVerificationToken).filter(
        EmailVerificationToken.user_id == user.id,
        or_(
            EmailVerificationToken.used_at.isnot(None),
            EmailVerificationToken.expires_at < now,
        ),
    ).delete(synchronize_session=False)

    raw = secrets.token_urlsafe(_TOKEN_BYTES)
    db.add(EmailVerificationToken(
        user_id=user.id,
        token_hash=hash_token(raw),
        expires_at=now + timedelta(hours=settings.EMAIL_VERIFY_TTL_HOURS),
    ))
    return raw


# mark_verified 的 method：用户自己证明了邮箱归他的两条路。
# How the user proved the mailbox is theirs (mark_verified's method).
METHOD_LINK = "link"    # 点了验证信里的链接 / clicked the verification link
METHOD_RESET = "reset"  # 用找回密码邮件改了密码 / completed a password reset from the mail
METHOD_CODE = "code"    # 输入了验证信里的 6 位码 / entered the 6-digit code from the mail


def mark_verified(db: Session, user: User, *, method: str | None = None) -> None:
    """把这个账号标成已验证，并补发注册时扣下的邀请试用。已验证则什么都不做。

    「证明了这个邮箱归他」的路径都该调这里，不只是点验证链接：用找回密码邮件
    改密码同样证明了邮箱所有权（见 auth.reset_password）。不 commit。

    method（METHOD_LINK / METHOD_RESET）：用户自己验证的路径传它，在真正从「未验证」
    切到「已验证」的这一刻往操作日志记一条 user.email_verified，随调用方的 commit 一起
    提交。下面那个早返回挡掉了先后到达的重复点击和邮件网关预抓取；同一封验证信被两个请求
    **同时**点开，由 consume_token 读用户时的 FOR UPDATE 排成先后，同样只记一次。剩下的
    极端情况——点验证链接与用重置邮件改密码恰好同时发生——仍可能两条各记一行（一条 link、
    一条 reset），概率极低，不为它多加语句。
    管理员手动标记（admin.mark_email_verified）**不传**：那里已经写了一条审计
    account:verify_email，再记一条就是同一件事在页面上出现两行。

    Every path that proves mailbox ownership calls this, including a completed
    password reset. Does not commit. Self-service paths pass method (METHOD_LINK /
    METHOD_RESET) and get one user.email_verified activity row at the real
    unverified → verified switch, committed with the caller. The early return
    below absorbs sequential repeat clicks and mail-gateway prefetches; two
    *concurrent* opens of one verification link are serialised by consume_token's
    FOR UPDATE on the user row, so they log once too. The remaining corner — a
    link click and a password-reset completion at the very same moment — can still
    log one row each (link + reset); rare enough not to spend a statement on. The
    admin's manual mark passes nothing: it already writes the account:verify_email
    audit row, and a second row would show the same event twice on the page.
    """
    if user.email_verified_at is not None:
        return
    # 延迟导入：routers.invite 在导入期会拉起 routers.admin 一整串，service 层
    # 在模块顶部导入路由会形成循环。
    # Deferred: importing routers.invite at module load pulls in routers.admin
    # and the service layer would import-cycle through it.
    from app.services.invite_trial import grant_deferred_invite_trial

    user.email_verified_at = _now()
    grant_deferred_invite_trial(db, user)
    # 转化识别（客服台 §6）：邮箱验证完成，幂等 / conversion tracking, idempotent
    from app.services import conversions

    conversions.record(db, user.id, conversions.KIND_VERIFIED)
    if method is not None:
        activity_log.log_event(
            db, activity_log.USER_EMAIL_VERIFIED,
            user_id=user.id, actor_id=user.id, data={"method": method},
        )


def consume_token(db: Session, raw: str) -> User | None:
    """校验令牌，有效则把对应账号标成已验证并返回该用户，否则返回 None。

    幂等：令牌已用过但账号确实已验证，照样返回用户（成功）。过期只在账号还没
    验证时才算失败——已经验证了的人点到一封过期旧信，告诉他「已失效」毫无意义。
    调用方负责 commit。
    Idempotent: a used token for a verified account still succeeds, and expiry
    only fails an account that is still unverified. Caller commits.
    """
    row = db.query(EmailVerificationToken).filter(
        EmailVerificationToken.token_hash == hash_token(raw or "")
    ).first()
    if row is None:
        return None
    # FOR UPDATE + populate_existing：同一封信被两个请求同时点开（两台设备、邮件网关预抓取
    # 撞上本人点击）时，后到的那个等先到的提交，再看到的已是「已验证」，走下面的早返回，
    # 不会再记第二条 user.email_verified。同一条语句，不加往返；锁持有到调用方的 commit。
    # FOR UPDATE + populate_existing: when one link is opened by two requests at once
    # (two devices, a mail-gateway prefetch racing the real click), the second waits
    # for the first's commit and then sees the account verified, taking the early
    # return below instead of logging a second user.email_verified. Same statement,
    # no extra round trip; held until the caller commits.
    user = (
        db.query(User)
        .filter(User.id == row.user_id)
        .with_for_update()
        .populate_existing()
        .first()
    )
    if user is None:
        return None
    if user.email_verified_at is not None:
        return user
    expires = _aware(row.expires_at)
    if expires is None or expires <= _now():
        return None
    row.used_at = _now()
    mark_verified(db, user, method=METHOD_LINK)
    return user


def _code_hash(user_id: str, code: str) -> str:
    # 码只有百万种，带上 user_id 再哈希：不同账号同一个码不会撞唯一索引，也不会被
    # 链接令牌的查找命中。/ Salted with the user id so equal codes on two accounts
    # never collide and a code never matches a link-token lookup.
    return hash_token(f"code:{user_id}:{code}")


def issue_code(db: Session, user: User) -> str:
    """签发一个 6 位验证码，返回明文。和 issue_token 一样不作废旧码。不 commit。
    Issue a 6-digit code (plaintext returned once). Older codes stay valid."""
    code = f"{secrets.randbelow(10**6):06d}"
    h = _code_hash(user.id, code)
    # 极少数情况下新码与本人仍有效的旧码相同：先删旧行，免得撞唯一索引。
    db.query(EmailVerificationToken).filter(
        EmailVerificationToken.token_hash == h
    ).delete(synchronize_session=False)
    db.add(EmailVerificationToken(
        user_id=user.id,
        token_hash=h,
        expires_at=_now() + timedelta(minutes=CODE_TTL_MINUTES),
    ))
    return code


CODE_OK = "ok"
CODE_INVALID = "invalid"
CODE_LOCKED = "locked"


def consume_code(db: Session, user: User, code: str) -> str:
    """核对当前用户输入的验证码，返回 CODE_OK / CODE_INVALID / CODE_LOCKED。调用方 commit。

    先看错误次数是否已满（满了连对的码也不认，否则限次形同虚设）；只有输错才计数。
    计数后端出错时放行，与发信频次一致——路由上还有 slowapi 的每分钟上限兜底。
    Locked accounts are refused even with the right code; only wrong guesses
    count. Counter failures fail open (the route is also rate limited).
    """
    from app.services import shared_state

    if user.email_verified_at is not None:
        return CODE_OK
    key = _CODE_FAIL_KEY.format(user_id=user.id)
    # 先占一次再核对，对了就清零：先看后加的话，同时提交的一批都能在计数涨起来之前通过。
    # Charge first, clear on success: check-then-count let a parallel burst through.
    try:
        fails = shared_state.incr_with_ttl(key, 3600)
    except Exception:  # noqa: BLE001
        logger.warning("验证码错误计数失败，放行 / code-fail counter failed", exc_info=True)
        fails = 1
    if fails > CODE_MAX_FAILS_PER_HOUR:
        return CODE_LOCKED

    code = (code or "").strip()
    row = None
    if len(code) == 6 and code.isdigit():
        row = db.query(EmailVerificationToken).filter(
            EmailVerificationToken.user_id == user.id,
            EmailVerificationToken.token_hash == _code_hash(user.id, code),
        ).first()
    expires = _aware(row.expires_at) if row is not None else None
    if row is None or expires is None or expires <= _now():
        return CODE_INVALID
    try:
        shared_state.kv_delete(key)
    except Exception:  # noqa: BLE001
        logger.warning("验证码错误计数清零失败 / code-fail counter reset failed", exc_info=True)

    # 与 consume_token 同理：锁住用户行，并发提交只记一次日志。
    # Same as consume_token: lock the user row so concurrent submits log once.
    locked = (
        db.query(User).filter(User.id == user.id).with_for_update().populate_existing().first()
    )
    if locked is None:
        return CODE_INVALID
    row.used_at = _now()
    mark_verified(db, locked, method=METHOD_CODE)
    return CODE_OK


def _verify_url(raw_token: str) -> str:
    base = (settings.PUBLIC_WEB_URL or "").rstrip("/")
    return f"{base}/verify-email?token={raw_token}"


def send_verification_email(to_email: str, raw_token: str, code: str | None = None) -> bool:
    """发那封信。中英双语同信，理由同找回密码那封（后端不知道用户语言）。
    code 有值时信里主推 6 位验证码，链接作为备用。"""
    url = _verify_url(raw_token)
    hours = settings.EMAIL_VERIFY_TTL_HOURS
    mins = CODE_TTL_MINUTES
    subject = "验证你的 PRISMX Signal Lab 邮箱 / Verify your PRISMX Signal Lab email"
    code_text = ""
    code_html = ""
    if code:
        subject = f"PRISMX Signal Lab 验证码 {code} / Your verification code {code}"
        code_text = (
            f"你的验证码：{code}（{mins} 分钟内有效），回到网页输入即可。\n"
            f"Your verification code: {code} (valid for {mins} minutes). Enter it on the site.\n\n"
            "也可以用下面的链接验证 / Or verify with the link below.\n\n"
        )
        code_html = f"""<p style="margin:0 0 6px;font-size:14px">你的验证码 / Your verification code</p>
  <p style="margin:0 0 8px;font-size:32px;font-weight:700;letter-spacing:8px;font-family:Menlo,Consolas,monospace">{code}</p>
  <p style="margin:0 0 20px;color:#52525b;font-size:13px">{mins} 分钟内有效，回到网页输入即可；也可以点下面的按钮验证。<br>Valid for {mins} minutes. Enter it on the site, or use the button below.</p>
  """
    text = code_text + (
        "欢迎注册 PRISMX Signal Lab！\n"
        f"打开下面的链接验证邮箱（{hours} 小时内有效）：\n\n"
        f"{url}\n\n"
        "验证之后即可绑定 MT5 账号、领取 PRO 试用。\n"
        "如果你没有注册过 PRISMX Signal Lab，忽略这封邮件即可。\n\n"
        "---\n\n"
        "Welcome to PRISMX Signal Lab!\n"
        f"Open the link below to verify your email. It expires in {hours} hours:\n\n"
        f"{url}\n\n"
        "Once verified you can bind your MT5 account and claim your PRO trial.\n"
        "If you didn't sign up for PRISMX Signal Lab, just ignore this email.\n"
    )
    # 内联样式、正文不放图片，理由同找回密码那封（password_reset.send_reset_email）；
    # 末尾的品牌签名栏图片被挡也看得懂（email_signature）。
    sig_html, sig_text = email_signature.render()
    html = f"""<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;max-width:720px;margin:0 auto;padding:24px;color:#18181b;line-height:1.6">
  <h2 style="margin:0 0 16px;font-size:18px;font-weight:600">验证邮箱 / Verify your email</h2>
  <p style="margin:0 0 8px">欢迎注册 PRISMX Signal Lab！点下面的按钮完成邮箱验证，之后即可绑定 MT5 账号、领取 PRO 试用。</p>
  <p style="margin:0 0 20px;color:#52525b;font-size:14px">Welcome to PRISMX Signal Lab! Use the button below to verify your email — then you can bind your MT5 account and claim your PRO trial.</p>
  {code_html}<p style="margin:0 0 20px">
    <a href="{url}" style="display:inline-block;background:#18181b;color:#fff;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:600">验证邮箱 / Verify email</a>
  </p>
  <p style="margin:0 0 20px;color:#52525b;font-size:13px">链接 {hours} 小时内有效。过期了登录后点「重新发送」即可。<br>This link expires in {hours} hours. If it does, sign in and tap "Resend".</p>
  <p style="margin:0 0 4px;color:#52525b;font-size:13px">按钮打不开就复制这个地址到浏览器 / If the button doesn't work, paste this into your browser:</p>
  <p style="margin:0 0 20px;word-break:break-all;font-size:12px;color:#71717a">{url}</p>
  <hr style="border:none;border-top:1px solid #e4e4e7;margin:20px 0">
  <p style="margin:0;color:#71717a;font-size:12px">如果你没有注册过 PRISMX Signal Lab，忽略这封邮件即可。<br>If you didn't sign up for PRISMX Signal Lab, just ignore this email.</p>
  {sig_html}
</div>"""

    ok = mail_budget.take(mail_budget.VERIFY) and send_email(to_email, subject, html, f"{text}\n{sig_text}\n")
    if not ok and settings.MAIL_DEBUG_LOG_LINKS:
        # 只在 .env 里显式打开时才走这里，默认关闭。见 config.py 的说明。
        logger.warning("email verify link (MAIL_DEBUG_LOG_LINKS): %s", url)
    return ok
