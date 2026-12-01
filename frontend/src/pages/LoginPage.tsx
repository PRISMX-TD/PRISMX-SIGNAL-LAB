// 登录/注册页 / Login & register page
import { useEffect, useState, type FormEvent } from 'react'
import { Navigate, useNavigate, useSearchParams, Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useAuth } from '../store/auth'
import { localizeApiError } from '../api/utils'
import { inviteApi, readRef } from '../api/client'
import { postAuthDestination, resumeCompIntent } from '../utils/compIntent'
import { isInAppBrowser } from '../utils/inAppBrowser'
import { suggestEmailFix } from '../utils/emailTypo'
import Logo from '../components/Logo'
import LanguageToggle from '../components/LanguageToggle'
import AuroraBackground from '../components/AuroraBackground'
import GoogleLoginButton from '../components/GoogleLoginButton'
import PhoneField, { dialCodeOf, type PhoneValue } from '../components/PhoneField'
import { DEFAULT_DIAL_ISO } from '../data/dialCodes'
import { trackSignupFromHome } from '../guest/homeMode'
import { BackChevron } from '../components/PageHead'

export default function LoginPage() {
  const { t } = useTranslation()
  const { login, register, loginWithGoogle, isAuthed, user } = useAuth()
  const navigate = useNavigate()
  const [params] = useSearchParams()

  const [mode, setMode] = useState<'login' | 'register'>(
    params.get('mode') === 'register' ? 'register' : 'login',
  )
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [phone, setPhone] = useState<PhoneValue>({ iso: DEFAULT_DIAL_ISO, national: '' })
  const [error, setError] = useState('')
  // 注册邮箱域名拼错时改正后的写法（gamil.com → gmail.com），错误框里给一键改正。
  // The corrected address for a misspelled sign-up domain; the error box offers a one-tap fix.
  const [emailFix, setEmailFix] = useState<string | null>(null)
  const [maybeExists, setMaybeExists] = useState(false)
  const [loading, setLoading] = useState(false)

  // 邀请链接送的试用天数；null = 没有或查不到，一律不显示横幅。
  // 只在注册页签查：登录页签展示"注册送礼"是噪音，且多打一个请求。
  // 失败静默的理由同 RefCapture：这条横幅恰好只作用于带 ref 的那批流量，其中
  // 社交 App 内置浏览器占比更高，弄坏注册页的代价远大于少一条横幅。
  // Trial days offered by the stored invite link; null means no offer or lookup
  // failed, and the banner simply doesn't render. Only fetched on the register
  // tab. Failures are silent for the same reason as RefCapture: this banner
  // targets exactly the ?ref= traffic, skewed toward in-app browsers, and
  // breaking the signup form costs far more than a missing banner.
  const [inviteTrialDays, setInviteTrialDays] = useState<number | null>(null)
  useEffect(() => {
    if (mode !== 'register') return
    const code = readRef()
    if (!code) return
    let alive = true
    inviteApi
      .getOffer(code)
      .then((r) => {
        if (alive && r.trialDays) setInviteTrialDays(r.trialDays)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [mode])

  // 社交 App 内置浏览器里 Google 会拒绝登录：藏掉按钮，提示去浏览器打开。只判一次。
  // Google refuses sign-in inside social in-app browsers: hide the button and point to a real
  // browser. Decided once per mount.
  const [inAppBrowser] = useState(isInAppBrowser)

  // 已登录直接重定向；渲染期间调用 navigate 是反模式 / declarative redirect
  // 目的地必须与下面提交成功后的 navigate() 完全一致（postAuthDestination）：登录成功时
  // persist() → setUser 触发的重渲染会走到这里，而 BrowserRouter 开了 v7_startTransition，
  // 这里的声明式跳转与 onSubmit 里的命令式跳转都包在 startTransition 里，谁后提交谁赢。
  // 两边目的地不同（一边比赛页、一边 /dashboard）就会随机落错页。没有意图时恒为 /dashboard。
  // The destination must equal the post-submit navigate() below (postAuthDestination): the
  // re-render from persist() → setUser lands here, and with v7_startTransition both this
  // declarative redirect and the imperative one in onSubmit run inside startTransition — the
  // last to commit wins. Different targets would land users on a random page. With no intent
  // this is exactly /dashboard.
  if (isAuthed) return <Navigate to={postAuthDestination(user)} replace />

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setError('')
    setEmailFix(null)
    setMaybeExists(false)
    // 域名拼错直接拦下，不发请求：拼错的地址收不到验证信，注册了也是死号。后端同一套
    // 规则兜底（老 App 包），这里只是能用界面语言说清楚、并给一键改正。
    // A misspelled domain is stopped here without a request: it can never receive
    // the verification mail. The backend enforces the same rule (old app bundles);
    // this just says it in the UI language and offers a one-tap fix.
    if (mode === 'register') {
      const fix = suggestEmailFix(email)
      if (fix) {
        setEmailFix(fix)
        setError(t('auth.emailTypo', { suggestion: fix }))
        return
      }
    }
    setLoading(true)
    try {
      const u = mode === 'login'
        ? await login(email, password)
        : await register(email, password, dialCodeOf(phone.iso), phone.national)
      // 首页漏斗：注册成功记到「最近一次从首页进来时的模式」上（见 guest/homeMode.ts）。
      // Home funnel: a sign-up counts toward the mode of the latest home visit.
      if (mode === 'register') trackSignupFromHome()
      // 有比赛报名意图就回比赛页，否则照旧去仪表盘（与上面的声明式跳转同一判据）。
      // Back to the competition when there is an intent, else the dashboard as before
      // (same rule as the declarative redirect above).
      if (!resumeCompIntent(navigate, u)) navigate('/dashboard', { replace: true })
    } catch (err) {
      // 后端对「邮箱已注册」只回一句防枚举的「无法完成注册」。常见真相是上一次注册其实成功了、
      // 只是手机没收到响应（2026-12-01 一位用户就这样卡住），所以这里明说可能已注册并给「去登录」。
      // The backend answers "email taken" only with the vague anti-enumeration line. Usually the
      // previous attempt actually succeeded but the response was lost (a user got stuck this way
      // on 2026-12-01), so say it may already exist and offer a one-tap switch to sign-in.
      if (mode === 'register' && err instanceof Error && err.message.startsWith('无法完成注册')) {
        setMaybeExists(true)
        setError(t('auth.registerMaybeExists'))
      } else {
        setError(err instanceof Error ? localizeApiError(err.message) : t('auth.errorFailed'))
      }
    } finally {
      setLoading(false)
    }
  }

  const onGoogleCredential = async (credential: string) => {
    setError('')
    setLoading(true)
    try {
      const u = await loginWithGoogle(credential)
      // Google 新号一定还欠手机号（Google 不给），据此认定这次是注册。
      // A new Google account always still owes a phone number, which marks this as a sign-up.
      if (u.needsPhone) trackSignupFromHome()
      if (!resumeCompIntent(navigate, u)) navigate('/dashboard', { replace: true })
    } catch (err) {
      setError(err instanceof Error ? localizeApiError(err.message) : t('auth.googleError'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="relative min-h-screen supports-[min-height:100dvh]:min-h-[100dvh] overflow-hidden">
      <AuroraBackground />

      {/* top-[calc(1rem+env(safe-area-inset-top))]：这个容器是 min-h-[100dvh] 从物理
          屏幕顶部起算，固定 top-4 会被 iOS 刘海/灵动岛盖住、点击被系统截获
          （用户反馈的"顶部按键按不了"就是这个）。
          top-[calc(1rem+env(safe-area-inset-top))]: this container spans from the
          physical screen top, so a bare top-4 sits under the iOS notch/Dynamic
          Island and taps get swallowed by the system — this is the "top buttons
          don't respond" report. */}
      <div className="absolute left-4 top-[calc(1rem+env(safe-area-inset-top))] z-20">
        <Link to="/" className="chip transition hover:border-prism-500/50 hover:text-neutral-100">
          <BackChevron /> Signal Lab
        </Link>
      </div>
      <div className="absolute right-4 top-[calc(1rem+env(safe-area-inset-top))] z-20">
        <LanguageToggle />
      </div>

      <div className="relative z-10 flex min-h-screen supports-[min-height:100dvh]:min-h-[100dvh] items-center justify-center px-4">
        <div className="w-full max-w-md">
          {/* 品牌区改为左对齐。登录页此前是「居中 logo + 居中渐变标题 + 居中副标 +
              居中卡片」的四层同轴堆叠——这正是被反复点名的居中英雄模板。左对齐之后
              标题与下方表单的 label 共用同一条左基线，眼睛从品牌读到第一个输入框
              是一条直线，而不是先回到中轴再折返。
              Logo 上原本挂着一层 16px 紫色 drop-shadow 光晕，与全站去发光的方向直接
              冲突，已移除。
              The brand block is now left-aligned. This page used to stack a centred
              logo, a centred gradient headline, a centred subtitle and a centred card
              on one axis — the centred-hero template. Left-aligned, the headline
              shares a left baseline with the form labels below it, so the eye travels
              from brand to first input in a straight line instead of returning to the
              centre axis and back out.
              The 16px violet drop-shadow halo on the logo contradicted the system-wide
              removal of glow and is gone. */}
          <div className="mb-8">
            <Logo size={44} />
            <h1 className="mt-5 font-display-xl text-[2rem] text-white">Signal Lab</h1>
            <p className="mt-1.5 text-xs font-medium text-neutral-500">by PRISMX</p>
            <p className="mt-4 max-w-xs text-sm leading-relaxed text-neutral-400">{t('auth.tagline')}</p>
          </div>

          <div className="glass animate-fade-in-up p-6">
            {/* 登录/注册切换沿用全站分段控制器的形状与尺寸（.seg），不再是这一页
                独有的一套写法。选中态是实色紫、无外发光阴影。
                The login/register switch now uses the app-wide segmented control's
                shape and metrics (.seg) instead of a one-off implementation on this
                page. The selected state is flat violet with no glow shadow. */}
            <div className="seg mb-5 w-full">
              <button
                onClick={() => setMode('login')}
                className={`flex-1 ${mode === 'login' ? 'on' : ''}`}
              >
                {t('auth.loginTitle')}
              </button>
              <button
                onClick={() => setMode('register')}
                className={`flex-1 ${mode === 'register' ? 'on' : ''}`}
              >
                {t('auth.registerTitle')}
              </button>
            </div>

            {/* 邀请试用横幅的三处硬编码 #E0A83C 换成 tailwind 的 gold 键（读
                tokens.css 的 --gold-rgb，见 tailwind.config.js）。同一个金色在站内
                还有别的出处，写死十六进制意味着改主题时这一块会被落下。
                The invite-trial banner's three hard-coded #E0A83C values become
                tailwind's gold key (reading --gold-rgb from tokens.css, see
                tailwind.config.js). The same gold appears elsewhere on the site,
                and a literal hex here is the block left behind when the theme
                moves. */}
            {mode === 'register' && inviteTrialDays !== null && (
              <div className="mb-4 flex items-center gap-2 rounded-lg border border-gold/40 bg-gold/10 px-3 py-2.5 text-sm font-semibold text-gold">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" />
                </svg>
                {t('auth.inviteTrialBanner', { days: inviteTrialDays })}
              </div>
            )}

            <form onSubmit={onSubmit} className="space-y-4">
              <div>
                <label className="label" htmlFor="login-email">{t('auth.email')}</label>
                <input
                  id="login-email"
                  type="email"
                  required
                  autoComplete="email"
                  className="input"
                  placeholder={t('auth.emailPlaceholder')}
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value)
                    if (emailFix) {
                      setEmailFix(null)
                      setError('')
                    }
                  }}
                />
              </div>
              <div>
                <label className="label" htmlFor="login-password">{t('auth.password')}</label>
                <div className="relative">
                  <input
                    id="login-password"
                    type={showPassword ? 'text' : 'password'}
                    required
                    // 登录填已存的密码、注册生成新密码：密码管理器靠这个区分「填」还是「建议新密码」。
                    // Sign-in fills a saved password, sign-up suggests a new one: password managers
                    // tell the two apart by this token.
                    autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                    // 注册要求密码至少 8 位（与后端一致）；不加限制时短密码会被
                    // 后端 422 拒绝，错误信息还会显示得很难懂。
                    // Registration requires ≥8 chars (matches the backend);
                    // without this a short password is rejected by the backend
                    // 422 with a hard-to-read message.
                    minLength={mode === 'register' ? 8 : undefined}
                    className="input pr-10"
                    placeholder={t('auth.passwordPlaceholder')}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-neutral-400 hover:text-neutral-200 transition"
                    title={showPassword ? t('auth.hidePassword') : t('auth.showPassword')}
                    aria-label={showPassword ? t('auth.hidePassword') : t('auth.showPassword')}
                  >
                    {showPassword ? (
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-4.803m5.596-3.856a3.375 3.375 0 11-6.75 0 3.375 3.375 0 016.75 0M15.75 12a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0z" />
                      </svg>
                    ) : (
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                      </svg>
                    )}
                  </button>
                </div>
              </div>

              {/* 手机号：仅注册时出现且必填。放在密码之后——注册表单的字段顺序
                  应该跟用户的心理预期一致（先账号密码，再联系方式）。
                  Phone: register-only and required, placed after the password so
                  the field order matches what a signup form is expected to ask. */}
              {mode === 'register' && (
                <PhoneField value={phone} onChange={setPhone} />
              )}

              {error && (
                <div className="rounded-lg border border-down/40 bg-down/10 px-3 py-2 text-sm text-down" role="alert">
                  {error}
                  {emailFix && (
                    <button
                      type="button"
                      onClick={() => {
                        setEmail(emailFix)
                        setEmailFix(null)
                        setError('')
                      }}
                      className="mt-1.5 block break-all text-left font-semibold underline underline-offset-2 hover:opacity-80"
                    >
                      {t('auth.emailTypoFix', { suggestion: emailFix })}
                    </button>
                  )}
                  {maybeExists && mode === 'register' && (
                    <button
                      type="button"
                      onClick={() => {
                        setMode('login')
                        setMaybeExists(false)
                        setError('')
                      }}
                      className="mt-1.5 block text-left font-semibold underline underline-offset-2 hover:opacity-80"
                    >
                      {t('auth.goToLogin')}
                    </button>
                  )}
                </div>
              )}

              <button type="submit" disabled={loading} className="btn btn-primary w-full">
                {loading ? t('common.loading') : mode === 'login' ? t('auth.login') : t('auth.register')}
              </button>

              {/* 只在登录模式下出现：注册表单里放「忘记密码」没有意义，还会让
                  刚要注册的人以为自己曾经注册过。
                  Login mode only — a "forgot password" link on a signup form is
                  meaningless and makes a new user wonder if they already have an
                  account. */}
              {mode === 'login' && (
                <Link
                  to="/forgot-password"
                  className="block text-center text-xs text-neutral-500 transition-colors hover:text-neutral-300"
                >
                  {t('auth.forgotLink')}
                </Link>
              )}
            </form>

            {inAppBrowser ? (
              // 内置浏览器：不渲染 GoogleLoginButton（连 GIS 脚本都不加载），只给一句去浏览器打开的提示。
              // In-app browser: no GoogleLoginButton (the GIS script never loads), just the hint.
              <p
                role="note"
                className="mt-5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2.5 text-sm leading-relaxed text-neutral-300"
              >
                {t('auth.inAppBrowserHint')}
              </p>
            ) : (
              <>
                <div className="my-5 flex items-center gap-3">
                  <span className="h-px flex-1 bg-white/10" />
                  <span className="text-xs text-neutral-500">{t('auth.or')}</span>
                  <span className="h-px flex-1 bg-white/10" />
                </div>

                <GoogleLoginButton onCredential={onGoogleCredential} onError={setError} />
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
