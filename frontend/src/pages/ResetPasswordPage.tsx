// 找回密码 / Password reset
//
// 一个组件挂两条路由，按 ?token= 在两个阶段之间切换：
//   /forgot-password            → 填邮箱，申请链接
//   /reset-password?token=...   → 设新密码（邮件里的链接落在这里）
//
// 不拆成两个页面，是因为两者共用登录页那套外壳（2.0：立体 K 线背景 + 一块玻璃，见 components/msc2/AuthParts）。
// 这两个阶段是同一条流程的前后两步，放在一起读反而更清楚。
//
// One component on two routes, switching on ?token=. They share the login page's shell (2.0: the 3D-candle backdrop
// and one glass card); the two stages are steps of one flow and read better together.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, Navigate } from 'react-router-dom'
import { Trans, useTranslation } from 'react-i18next'
import { useAuth } from '../store/auth'
import { authApi } from '../api/client'
import { localizeApiError } from '../api/utils'
import { currentLang } from '../i18n'
import { useUrlToken } from '../utils/urlToken'
import { AuthShell, BackBtn, EyeBtn, Field, GoBtn, InBox, OkMark, PwMeter, mailOk, shake, useCaps, type Msg } from '../components/msc2/AuthParts'
import type { AuthStageHandle } from '../components/msc2/AuthStage'

// 常见邮箱的网页版：「去邮箱看看」那一步给一颗直接打开的按钮 / webmail for common domains, for the "check your inbox" step
const BOX: Record<string, [string, string, string]> = {
  'gmail.com': ['Gmail', 'Gmail', 'https://mail.google.com/'],
  'googlemail.com': ['Gmail', 'Gmail', 'https://mail.google.com/'],
  'outlook.com': ['Outlook', 'Outlook', 'https://outlook.live.com/mail/'],
  'hotmail.com': ['Outlook', 'Outlook', 'https://outlook.live.com/mail/'],
  'live.com': ['Outlook', 'Outlook', 'https://outlook.live.com/mail/'],
  'yahoo.com': ['Yahoo Mail', 'Yahoo 邮箱', 'https://mail.yahoo.com/'],
  'icloud.com': ['iCloud Mail', 'iCloud 邮箱', 'https://www.icloud.com/mail/'],
  'qq.com': ['QQ Mail', 'QQ 邮箱', 'https://mail.qq.com/'],
  'foxmail.com': ['QQ Mail', 'QQ 邮箱', 'https://mail.qq.com/'],
  '163.com': ['163 Mail', '网易邮箱', 'https://mail.163.com/'],
  '126.com': ['126 Mail', '网易邮箱', 'https://mail.126.com/'],
}
// 这几家常把境外来信直接拦下：「没收到」那句换成去拦截记录里找 / these often block mail from abroad
const STRICT = ['qq.com', 'foxmail.com', '163.com', '126.com']
const COOL = 60 // 再发一封要等的秒数 / seconds before another link can be requested

export default function ResetPasswordPage() {
  const { t } = useTranslation()
  const { isAuthed } = useAuth()
  // 令牌读一次就从地址栏抹掉（防止随页面地址泄露给第三方脚本等），刷新靠本标签页的
  // sessionStorage 副本，改密成功后清掉。见 utils/urlToken.ts。
  // The token is read once and removed from the address bar; a reload uses this tab's
  // sessionStorage copy, cleared on success. See utils/urlToken.ts.
  const [token, clearToken] = useUrlToken('prismx.resetToken')

  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [msgs, setMsgs] = useState<{ em?: Msg; p1?: Msg; p2?: Msg }>({})
  const [sent, setSent] = useState(false)
  const [sentAt, setSentAt] = useState(0)
  const [resent, setResent] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [done, setDone] = useState(false)
  const [loading, setLoading] = useState(false)
  const [caps, onCaps] = useCaps()
  const stage = useRef<AuthStageHandle>(null)
  const boxes = useRef<Record<string, HTMLDivElement | null>>({})
  const inputs = useRef<Record<string, HTMLInputElement | null>>({})

  // 「再发一封」的倒计时 / countdown for "send another"
  const left = sent ? Math.max(0, COOL - Math.floor((now - sentAt) / 1000)) : 0
  useEffect(() => {
    if (!left) return
    const id = window.setTimeout(() => setNow(Date.now()), 500)
    return () => window.clearTimeout(id)
  }, [left, now])

  // 已登录的人不该停在这里——要改密码去账户页，那条路要验旧密码，更合适。
  // Already signed in? Changing a password belongs in the account page, which
  // verifies the old one.
  if (isAuthed) return <Navigate to="/account" replace />

  const bad = (k: 'em' | 'p1' | 'p2', text: ReactNode) => {
    setMsgs((x) => ({ ...x, [k]: { text } }))
    shake(boxes.current[k])
    stage.current?.jolt()
    inputs.current[k]?.focus()
  }

  const send = async () => {
    setLoading(true)
    try {
      await authApi.forgotPassword(email.trim())
      // 成功与否都进同一个画面：后端刻意不告诉我们这个邮箱在不在库里，前端
      // 也就没有"这个邮箱没注册"这种话可说。
      if (sent) setResent(true)
      setSent(true)
      setSentAt(Date.now())
      setNow(Date.now())
    } catch (err) {
      const text = err instanceof Error ? localizeApiError(err.message) : t('auth.resetRequestError')
      if (sent) setMsgs({ em: { text } }); else bad('em', text)
    } finally {
      setLoading(false)
    }
  }
  const requestLink = async (e: FormEvent) => {
    e.preventDefault()
    if (loading) return
    const em = email.trim()
    if (!em) return bad('em', t('msc2.auth.mailEmpty'))
    if (!mailOk(em)) return bad('em', t('msc2.auth.mailBad'))
    setMsgs({})
    await send()
  }

  const submitNewPassword = async (e: FormEvent) => {
    e.preventDefault()
    if (loading) return
    if (!password) return bad('p1', t('msc2.auth.newPwEmpty'))
    if (password.length < 8) return bad('p1', t('msc2.auth.pwShort'))
    // 两次不一致在本地就挡下来。这一步后端没有、也不该有——它只收一个密码；
    // "再输一遍"是纯粹的输入防错，属于界面的事。
    if (password !== confirm) return bad('p2', t('auth.resetMismatch'))
    setMsgs({})
    setLoading(true)
    try {
      await authApi.resetPassword(token, password)
      clearToken()
      setDone(true)
    } catch (err) {
      // 多半是链接过期或用过了：写在新密码下面，并给一颗「重新申请」/ usually an expired or used link: say so and offer a new one
      setMsgs({ p1: { text: <>{err instanceof Error ? localizeApiError(err.message) : t('auth.resetError')}<Link to="/forgot-password">{t('msc2.auth.newLink')}</Link></> } })
      shake(boxes.current.p1)
      stage.current?.jolt()
    } finally {
      setLoading(false)
    }
  }

  const domain = (email.split('@')[1] || '').trim().toLowerCase()
  const box = BOX[domain]
  const zh = currentLang() === 'zh'
  const view = done ? 'done' : sent ? 'sent' : token ? 'reset' : 'forgot'

  return (
    <AuthShell viewKey={view} stageRef={stage}>
      {done ? (
        // 阶段三：改完了 / stage three: done
        <div>
          <OkMark />
          <h1 tabIndex={-1}>{t('msc2.auth.resetOkT')}</h1>
          <p>{t('msc2.auth.resetOkB')}</p>
          <Link to="/login" className="dsh-btn dsh-primary dsh-au-go">{t('msc2.auth.goLogin')}</Link>
        </div>
      ) : sent ? (
        // 阶段二：申请过了。这里的措辞必须和后端一样含糊——说成「已发送到你的邮箱」会变相确认这个邮箱是注册用户。
        // Stage two: requested. Wording stays as vague as the backend's, or it would confirm the address is registered.
        <div>
          <BackBtn to="/login">{t('auth.login')}</BackBtn>
          <h1 tabIndex={-1}>{t('msc2.auth.sentTitle2')}</h1>
          <p><Trans i18nKey="msc2.auth.sentBody2" values={{ email: email.trim() }} components={{ b: <b /> }} /></p>
          {box && <a className="dsh-au-b2 dsh-au-box" href={box[2]} target="_blank" rel="noopener noreferrer">{t('msc2.auth.openBox', { box: zh ? box[1] : box[0] })}</a>}
          <div className="dsh-au-why"><small>{t('msc2.auth.whyNo')}</small>{box && STRICT.includes(domain) ? t('msc2.auth.whyStrict', { box: zh ? box[1] : box[0] }) : t('msc2.auth.whyPlain')}</div>
          {msgs.em ? <p className="dsh-au-mini dsh-au-warn" role="alert">{msgs.em.text}</p> : resent && <p className="dsh-au-mini" role="status">{t('msc2.auth.resent')}</p>}
          <p className="dsh-au-mini">
            <button className="dsh-au-a" type="button" disabled={left > 0 || loading} onClick={() => void send()}>
              {loading ? t('msc2.auth.sending') : left > 0 ? t('emailVerify.resendIn', { s: left }) : t('msc2.auth.resend')}
            </button>
          </p>
        </div>
      ) : token ? (
        // 阶段 1b：邮件链接落地，设新密码 / stage 1b: the mail link landed, set a new password
        <form onSubmit={submitNewPassword} noValidate>
          <h1 tabIndex={-1}>{t('auth.resetTitle')}</h1>
          <p>{t('msc2.auth.resetSub2')}</p>
          <div className="dsh-au-sp2" />
          <Field id="reset-password" label={t('auth.newPassword')} msg={msgs.p1 ?? (caps ? { text: t('msc2.auth.caps'), plain: true } : null)}>
            <InBox ref={(el) => { boxes.current.p1 = el }} bad={!!msgs.p1}>
              <input
                ref={(el) => { inputs.current.p1 = el }}
                id="reset-password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                maxLength={128}
                placeholder=" "
                value={password}
                readOnly={loading}
                aria-invalid={!!msgs.p1 || undefined}
                aria-describedby="e-reset-password"
                onChange={(e) => { setPassword(e.target.value); if (msgs.p1) setMsgs((x) => ({ ...x, p1: null })) }}
                onKeyUp={onCaps}
              />
              <EyeBtn shown={showPassword} onToggle={() => setShowPassword((v) => !v)} />
            </InBox>
            <PwMeter value={password} />
          </Field>
          <Field id="reset-confirm" label={t('msc2.auth.pwAgain')} msg={msgs.p2}>
            <InBox ref={(el) => { boxes.current.p2 = el }} bad={!!msgs.p2}>
              <input
                ref={(el) => { inputs.current.p2 = el }}
                id="reset-confirm"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                maxLength={128}
                placeholder=" "
                value={confirm}
                readOnly={loading}
                aria-invalid={!!msgs.p2 || undefined}
                aria-describedby="e-reset-confirm"
                onChange={(e) => { setConfirm(e.target.value); if (msgs.p2) setMsgs((x) => ({ ...x, p2: null })) }}
                onKeyUp={onCaps}
              />
            </InBox>
          </Field>
          <GoBtn busy={loading} busyText={t('msc2.auth.saving')}>{t('msc2.auth.resetGo2')}</GoBtn>
          <p className="dsh-au-mini"><Link className="dsh-au-a" to="/login">{t('auth.backToLogin')}</Link></p>
        </form>
      ) : (
        // 阶段 1a：申请链接 / stage 1a: request a link
        <form onSubmit={requestLink} noValidate>
          <BackBtn to="/login">{t('auth.login')}</BackBtn>
          <h1 tabIndex={-1}>{t('auth.forgotTitle')}</h1>
          <p>{t('msc2.auth.forgotSub2')}</p>
          <div className="dsh-au-sp2" />
          <Field id="reset-email" label={t('auth.email')} msg={msgs.em}>
            <InBox ref={(el) => { boxes.current.em = el }} bad={!!msgs.em}>
              <input
                ref={(el) => { inputs.current.em = el }}
                id="reset-email"
                type="email"
                name="email"
                autoComplete="username"
                inputMode="email"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={t('auth.emailPlaceholder')}
                value={email}
                readOnly={loading}
                aria-invalid={!!msgs.em || undefined}
                aria-describedby="e-reset-email"
                onChange={(e) => { setEmail(e.target.value); if (msgs.em) setMsgs({}) }}
              />
            </InBox>
          </Field>
          <GoBtn busy={loading} busyText={t('msc2.auth.sending')}>{t('msc2.auth.forgotGo2')}</GoBtn>
        </form>
      )}
    </AuthShell>
  )
}

