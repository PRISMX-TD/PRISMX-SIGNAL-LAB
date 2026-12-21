// 邮箱验证提示（软拦截）。
//
// 没验证的账号照样能登录、能看，只有绑定 MT5 与领 PRO 试用要先验证（后端守门见
// services/deps.require_verified_email）。这里两种形态：
//   - EmailVerifyBanner：挂在 Layout 顶部、跟着用户走每一页，直到验证完；不给关闭
//     按钮——它是用户在这个产品里唯一没做完的一步，也只有新注册的人会看到。
//   - EmailVerifyInline：放在被拦的那个操作旁边（绑定表单、生成 Token、领试用），
//     说清楚「为什么这个按钮用不了」，并就地给一个重新发送。
//
// 只有 user.emailVerified === false 才显示：上线前缓存的 user 没有这个键，
// undefined 不能当成没验证（见 User.emailVerified 的说明）。
//
// Email verification prompt (soft gate). Unverified accounts can sign in and
// browse; binding MT5 and claiming a PRO trial need verification. The banner
// rides on Layout across every page until verified (no dismiss — it's the one
// unfinished step, and only new sign-ups ever see it); the inline variant sits
// next to the blocked action and explains why it's disabled. Shown only when
// emailVerified is strictly false.
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { authApi } from '../api/client'
import { localizeApiError } from '../api/utils'
import { useAuth } from '../store/auth'

// 发完之后按钮冷却多久。国内邮箱经常晚到一两分钟，冷却期挡住「没收到→连点」，
// 后端还有每小时上限兜底。
// Cooldown after a send: mail to Chinese providers often lags a minute or two,
// and this stops "not here yet → click again"; the backend caps per hour too.
const COOLDOWN_S = 60

function useResend() {
  const { t } = useTranslation()
  const [sending, setSending] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [cooldown, setCooldown] = useState(0)

  useEffect(() => {
    if (cooldown <= 0) return
    const id = window.setTimeout(() => setCooldown((s) => s - 1), 1000)
    return () => window.clearTimeout(id)
  }, [cooldown])

  const resend = useCallback(async () => {
    setSending(true)
    setMsg(null)
    try {
      await authApi.resendVerification()
      setMsg({ ok: true, text: t('emailVerify.sent') })
      setCooldown(COOLDOWN_S)
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? localizeApiError(err.message) : t('emailVerify.sendFailed') })
    } finally {
      setSending(false)
    }
  }, [t])

  const label = sending
    ? t('emailVerify.sending')
    : cooldown > 0
      ? t('emailVerify.resendIn', { s: cooldown })
      : t('emailVerify.resend')

  return { resend, sending, msg, label, disabled: sending || cooldown > 0 }
}

// 输入验证信里的 6 位码。只收数字、最多 6 位（整串粘贴带空格也行）；满 6 位自动提交。
// 成功后刷新登录态，提示条与各处「先验证」引导随之消失。
// 6-digit code entry: digits only, paste-friendly, auto-submits at 6 digits;
// on success refreshes the session so every "verify first" prompt disappears.
// v2：2.0 的样式（v2-r-bits.css），顶部那条和行内那一种都用。
// v2: the 2.0 glass-strip styling (v2-r-bits.css); used by the top banner and the inline variant.
function CodeForm({ v2 = false }: { v2?: boolean }) {
  const { t } = useTranslation()
  const { refreshUser } = useAuth()
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const submit = useCallback(
    async (value: string) => {
      if (value.length !== 6 || busy) return
      setBusy(true)
      setMsg(null)
      try {
        await authApi.verifyEmailCode(value)
        setMsg({ ok: true, text: t('emailVerify.codeDone') })
        refreshUser()
      } catch (err) {
        setMsg({ ok: false, text: err instanceof Error ? localizeApiError(err.message) : t('emailVerify.codeFailed') })
        setCode('')
      } finally {
        setBusy(false)
      }
    },
    [busy, refreshUser, t],
  )

  return (
    <form
      className={v2 ? 'v2b-form' : 'flex flex-wrap items-center gap-2'}
      onSubmit={(e) => {
        e.preventDefault()
        submit(code)
      }}
    >
      <input
        value={code}
        onChange={(e) => {
          const v = e.target.value.replace(/\D/g, '').slice(0, 6)
          setCode(v)
          if (v.length === 6) submit(v)
        }}
        inputMode="numeric"
        autoComplete="one-time-code"
        placeholder={t('emailVerify.codePlaceholder')}
        aria-label={t('emailVerify.codePlaceholder')}
        disabled={busy}
        className={
          v2
            ? 'v2b-code'
            : 'w-32 rounded-lg border border-warn/30 bg-black/20 px-2.5 py-1 font-mono tracking-[0.3em] text-neutral-100 placeholder:tracking-normal placeholder:text-neutral-500 focus:border-warn/60 focus:outline-none'
        }
      />
      <button
        type="submit"
        disabled={busy || code.length !== 6}
        className={
          v2
            ? 'v2b-btn v2b-btn-p'
            : 'rounded-lg bg-warn px-2.5 py-1 font-semibold text-black transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50'
        }
      >
        {busy ? t('emailVerify.codeChecking') : t('emailVerify.codeSubmit')}
      </button>
      {msg && (
        <span className={v2 ? `v2b-msg${msg.ok ? '' : ' v2b-bad'}` : msg.ok ? 'text-up' : 'text-down'} aria-live="polite">
          {msg.text}
        </span>
      )}
    </form>
  )
}

export function EmailVerifyBanner() {
  const { t } = useTranslation()
  const { user, refreshUser } = useAuth()
  const unverified = user?.emailVerified === false
  const { resend, msg, label, disabled } = useResend()

  // 切回这个标签页时重新拉一次登录态：用户多半是去邮箱点了链接（常常是在另一个
  // 标签页或手机上）再回来，这时提示条应该自己消失，而不是要他刷新页面。只在
  // 还没验证时挂监听，验证过的人不多发一个请求。
  // Re-fetch the session when the tab becomes visible again: the user most
  // likely just clicked the link in another tab or on their phone, and the
  // banner should vanish on its own. Only listens while unverified.
  useEffect(() => {
    if (!unverified) return
    const onVisible = () => {
      if (document.visibilityState === 'visible') refreshUser()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [unverified, refreshUser])

  if (!unverified) return null

  return (
    <div className="v2-wrap pt-4">
      {/* 2.0 玻璃条（v2-r-bits.css）：琥珀圆点说明「还差一步」，填码提交是主操作（紫），重新发送是次要钮。
          2.0 glass strip: the amber dot marks the unfinished step; submitting the code is the main action. */}
      <div className="v2b-bar v2b-warn">
        <i className="v2b-dot" aria-hidden="true" />
        <div className="v2b-bar-tx">
          <b>{t('emailVerify.bannerTitle')}</b>
          <span>{t('emailVerify.bannerBody', { email: user?.email ?? '' })}</span>
        </div>
        <div className="v2b-bar-act">
          <CodeForm v2 />
          {msg && <span className={`v2b-msg${msg.ok ? '' : ' v2b-bad'}`} aria-live="polite">{msg.text}</span>}
          <button type="button" onClick={resend} disabled={disabled} className="v2b-btn">
            {label}
          </button>
        </div>
      </div>
    </div>
  )
}

// reason 决定第一句说的是哪个被拦的操作 / which blocked action to name
export function EmailVerifyInline({ reason, className = '' }: { reason: 'bind' | 'trial'; className?: string }) {
  const { t } = useTranslation()
  const { user } = useAuth()
  const { resend, msg, label, disabled } = useResend()

  // 2.0（v2-r-bits.css 的 .v2r-ev）：和顶部那条同一套零件——琥珀圆点说明「还差一步」，填码提交是主操作（紫），
  // 重新发送是次要钮；不画底色框，放在卡片里也不会卡套卡。
  // 2.0 (.v2r-ev in v2-r-bits.css): the same parts as the top strip — amber dot for the unfinished step, the code
  // submit as the main action, resend as the secondary button; a soft wash instead of a boxed panel.
  return (
    <div className={`v2r-ev${className ? ' ' + className : ''}`}>
      <i className="v2b-dot" aria-hidden="true" />
      <div className="v2r-ev-tx">
        <b>{reason === 'bind' ? t('emailVerify.inlineBind') : t('emailVerify.inlineTrial')}</b>
        <p>{t('emailVerify.inlineBody', { email: user?.email ?? '' })}</p>
        <div className="v2r-ev-act">
          <CodeForm v2 />
          <button type="button" onClick={resend} disabled={disabled} className="v2b-btn">
            {label}
          </button>
          {msg && <span className={`v2b-msg${msg.ok ? '' : ' v2b-bad'}`} aria-live="polite">{msg.text}</span>}
        </div>
      </div>
    </div>
  )
}
