// 登录/注册页 / Login & register page
//
// 2.0（样稿 03 页面样稿/登录注册.html）：登录和注册是同一张表，切过去时邮箱、密码留在原位，只有注册多出来的
// 那几行（密码强度、手机号、条款）长出来。背景是一条走到止盈的立体 K 线；注册时左边写着免费能用什么。
// 出错写在那一格下面、用人话，并且给一个能按的（改正邮箱、去登录、复制网址）。
// 2.0: login and register share one form — switching keeps email and password, only the register rows grow in.
// Errors sit under the field they belong to, in plain words, with something to press.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Navigate, useNavigate, useSearchParams, Link } from 'react-router-dom'
import { Trans, useTranslation } from 'react-i18next'
import { useAuth } from '../store/auth'
import { localizeApiError } from '../api/utils'
import { inviteApi, readRef } from '../api/client'
import { postAuthDestination, readCompIntent } from '../utils/competition/compIntent'
import { isInAppBrowser, newTabHref } from '../utils/inAppBrowser'
import { suggestEmailFix } from '../utils/emailTypo'
import { mustReloadAfterLogin, reloadInto } from '../utils/leaveLogin'
import GoogleLoginButton from '../components/msc2/GoogleLoginButton'
import Ic from '../components/dash2/Ic'
import { dialCodeOf } from '../components/ui/PhoneField'
import { DEFAULT_DIAL_ISO } from '../data/dialCodes'
import { trackSignupFromHome } from '../guest/homeMode'
import {
  AuthNote, AuthPhone, AuthShell, EyeBtn, Field, FieldMsg, GiftIc, GoBtn, Grow, InBox, PwMeter, TrophyIc,
  legalPath, mailOk, shake, useCaps, type Msg, type PhoneVal,
} from '../components/msc2/AuthParts'
import type { AuthStageHandle } from '../components/msc2/AuthStage'

type Key = 'em' | 'pw' | 'ph' | 'gg'

export default function LoginPage() {
  const { t } = useTranslation()
  const { login, register, loginWithGoogle, isAuthed, user } = useAuth()
  const navigate = useNavigate()
  const [params] = useSearchParams()

  const [mode, setMode] = useState<'login' | 'register'>(
    params.get('mode') === 'register' ? 'register' : 'login',
  )
  const reg = mode === 'register'
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [phone, setPhone] = useState<PhoneVal>({ iso: DEFAULT_DIAL_ISO, national: '' })
  // 每一格下面那句话 / the line under each field
  const [msgs, setMsgs] = useState<Partial<Record<Key, Msg>>>({})
  const [loading, setLoading] = useState(false)
  const [caps, onCaps] = useCaps()
  const [copied, setCopied] = useState(false)
  const stage = useRef<AuthStageHandle>(null)
  const boxes = useRef<Partial<Record<Key, HTMLDivElement | null>>>({})
  const inputs = useRef<Partial<Record<Key, HTMLInputElement | null>>>({})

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
  // 从比赛页来的（存着报名意图）：登录 / 注册后直接回比赛 / arriving from a competition: we go back there afterwards
  const [fromComp] = useState(() => !!readCompIntent())
  // 有鼠标的设备：进来光标就在邮箱里（手机上不自动弹键盘）/ pointer devices start in the email box; phones don't pop the keyboard
  useEffect(() => {
    if (!window.matchMedia('(hover: hover)').matches) return
    const id = window.setTimeout(() => { const i = inputs.current.em; if (i && !i.value && document.activeElement === document.body) i.focus({ preventScroll: true }) }, 500)
    return () => window.clearTimeout(id)
  }, [])

  // 统计脚本在跑：整页跳转，跳走之前表单照旧留在屏幕上（见 leaveLogin.ts）
  // Meta's script is running: leave by a full load, keeping the form on screen until then (see leaveLogin.ts)
  const reloadTo = isAuthed && mustReloadAfterLogin() ? postAuthDestination(user) : null
  useEffect(() => { if (reloadTo) reloadInto(reloadTo) }, [reloadTo])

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
  if (isAuthed && !reloadTo) return <Navigate to={postAuthDestination(user)} replace />

  const say = (k: Key, m: Msg) => setMsgs((x) => ({ ...x, [k]: m }))
  // 出错：写在那一格下面、那一格抖一下、背景跟着顿一下、光标回到那一格
  // an error: write it under the field, shake the box, jolt the backdrop, focus the field
  const bad = (k: Key, text: ReactNode) => {
    say(k, { text })
    shake(boxes.current[k])
    stage.current?.jolt()
    inputs.current[k]?.focus()
  }
  const switchTo = (m: 'login' | 'register') => {
    if (m === mode || loading) return
    setMode(m)
    setMsgs({})
  }
  // 邮箱写法：填完离开那一格才检查，边打边报错太吵 / email shape is checked on leaving the field, not per keystroke
  const typoMsg = (fix: string): Msg => ({
    text: <><Trans i18nKey="msc2.auth.typo2" values={{ x: fix }} components={{ b: <b /> }} /><button type="button" onClick={() => { setEmail(fix); say('em', null); inputs.current[password ? 'ph' : 'pw']?.focus() }}>{t('msc2.auth.fix2', { x: fix.slice(fix.lastIndexOf('@') + 1) })}</button></>,
  })
  const onEmailBlur = () => {
    const v = email.trim()
    if (!v || loading) return
    if (!mailOk(v)) { say('em', { text: t('msc2.auth.mailBad') }); return }
    const fix = reg ? suggestEmailFix(v) : null
    if (fix) say('em', typoMsg(fix))
  }

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (loading) return
    const em = email.trim()
    if (!em) return bad('em', t('msc2.auth.mailEmpty'))
    if (!mailOk(em)) return bad('em', t('msc2.auth.mailBad'))
    // 域名拼错直接拦下，不发请求：拼错的地址收不到验证信，注册了也是死号。后端同一套
    // 规则兜底（老 App 包），这里只是能用界面语言说清楚、并给一键改正。
    // A misspelled domain is stopped here without a request: it can never receive
    // the verification mail. The backend enforces the same rule (old app bundles);
    // this just says it in the UI language and offers a one-tap fix.
    if (reg) {
      const fix = suggestEmailFix(em)
      if (fix) { say('em', typoMsg(fix)); shake(boxes.current.em); stage.current?.jolt(); return }
    }
    if (!password) return bad('pw', t('msc2.auth.pwEmpty'))
    // 注册要求密码至少 8 位（与后端一致）/ registration requires ≥8 chars (matches the backend)
    if (reg && password.length < 8) return bad('pw', t('msc2.auth.pwShort'))
    if (reg && !phone.national.replace(/\D/g, '')) return bad('ph', t('msc2.auth.phoneEmpty'))
    setMsgs({})
    setLoading(true)
    try {
      const u = mode === 'login'
        ? await login(em, password)
        : await register(em, password, dialCodeOf(phone.iso), phone.national)
      // 首页漏斗：注册成功记到「最近一次从首页进来时的模式」上（见 guest/homeMode.ts）。
      // Home funnel: a sign-up counts toward the mode of the latest home visit.
      if (mode === 'register') trackSignupFromHome()
      // 有比赛报名意图就回比赛页，否则照旧去仪表盘（与上面的声明式跳转同一判据）。
      // Back to the competition when there is an intent, else the dashboard as before
      // (same rule as the declarative redirect above).
      if (!mustReloadAfterLogin()) navigate(postAuthDestination(u), { replace: true })
    } catch (err) {
      // 后端对「邮箱已注册」只回一句防枚举的「无法完成注册」。常见真相是上一次注册其实成功了、
      // 只是手机没收到响应（2026-12-01 一位用户就这样卡住），所以这里明说可能已注册并给「去登录」。
      // The backend answers "email taken" only with the vague anti-enumeration line. Usually the
      // previous attempt actually succeeded but the response was lost (a user got stuck this way
      // on 2026-12-01), so say it may already exist and offer a one-tap switch to sign-in.
      if (mode === 'register' && err instanceof Error && err.message.startsWith('无法完成注册')) {
        bad('em', <>{t('auth.registerMaybeExists')}<button type="button" onClick={() => switchTo('login')}>{t('auth.goToLogin')}</button></>)
      } else {
        // 其余（密码不对、试太多次、断网……）写在最后一格下面 / anything else goes under the last field
        const k: Key = reg ? 'ph' : 'pw'
        say(k, { text: err instanceof Error ? localizeApiError(err.message) : t('auth.errorFailed') })
        shake(boxes.current[k])
        stage.current?.jolt()
        if (!reg) inputs.current.pw?.select()
      }
    } finally {
      setLoading(false)
    }
  }

  const onGoogleCredential = async (credential: string) => {
    say('gg', null)
    setLoading(true)
    try {
      const u = await loginWithGoogle(credential)
      // Google 新号一定还欠手机号（Google 不给），据此认定这次是注册。
      // A new Google account always still owes a phone number, which marks this as a sign-up.
      if (u.needsPhone) trackSignupFromHome()
      if (!mustReloadAfterLogin()) navigate(postAuthDestination(u), { replace: true })
    } catch (err) {
      say('gg', { text: err instanceof Error ? localizeApiError(err.message) : t('auth.googleError') })
    } finally {
      setLoading(false)
    }
  }

  const copyUrl = () => {
    const done = () => setCopied(true)
    try { void navigator.clipboard?.writeText(window.location.href).then(done, done) } catch { done() }
  }

  // 密码格下面：出错优先，其次大写锁定 / under the password: an error first, else the Caps Lock note
  const pwMsg = msgs.pw ?? (caps ? { text: t('msc2.auth.caps'), plain: true } : null)

  const perks = (
    <>
      <h2>{t('msc2.auth.free')}</h2>
      <ul className="dsh-au-fr">
        {(['f1', 'f2', 'f3'] as const).map((k) => <li key={k}><Ic n="check" /><span>{t(`msc2.auth.${k}`)}</span></li>)}
      </ul>
    </>
  )

  return (
    <AuthShell hero={reg ? 'free' : 'none'} heroContent={perks} heroKey="free" viewKey="form" stageRef={stage}>
      <form onSubmit={onSubmit} noValidate>
        <h1 className="sr-only">{reg ? t('auth.registerTitle') : t('auth.loginTitle')}</h1>
        {/* 登录 / 注册切换：全站分段控制器（.dsh-sgm），这里撑满一行 / the app-wide segmented control, full width here */}
        <div className="dsh-sgm dsh-au-sg" role="group" aria-label={`${t('auth.login')} / ${t('auth.register')}`}>
          <button type="button" aria-pressed={!reg} onClick={() => switchTo('login')}>{t('auth.login')}</button>
          <button type="button" aria-pressed={reg} onClick={() => switchTo('register')}>{t('auth.register')}</button>
        </div>

        {/* 一行提醒：邀请链接送 PRO（只在注册）、从比赛来 / notes: invite trial (register only), coming from a competition */}
        {reg && inviteTrialDays !== null ? (
          <AuthNote gift icon={<GiftIc />}><Trans i18nKey="msc2.auth.invite2" values={{ days: inviteTrialDays }} components={{ b: <b />, br: <br /> }} /></AuthNote>
        ) : fromComp ? (
          <AuthNote icon={<TrophyIc />}><Trans i18nKey={reg ? 'msc2.auth.noteCompReg' : 'msc2.auth.noteComp'} components={{ b: <b /> }} /></AuthNote>
        ) : null}

        <Field id="login-email" label={t('auth.email')} msg={msgs.em}>
          <InBox ref={(el) => { boxes.current.em = el }} bad={!!msgs.em}>
            <input
              ref={(el) => { inputs.current.em = el }}
              id="login-email"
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
              aria-describedby="e-login-email"
              onChange={(e) => { setEmail(e.target.value); if (msgs.em) say('em', null) }}
              onBlur={onEmailBlur}
            />
          </InBox>
        </Field>

        <Field
          id="login-password"
          label={t('auth.password')}
          msg={pwMsg}
          // 只在登录时出现：注册表单里放「忘记密码」没有意义，还会让刚要注册的人以为自己曾经注册过。
          // Login only: on a sign-up form it is meaningless and makes a new user wonder if they already have an account.
          extra={!reg && <Link className="dsh-au-a" to="/forgot-password">{t('auth.forgotLink')}</Link>}
        >
          <InBox ref={(el) => { boxes.current.pw = el }} bad={!!msgs.pw}>
            <input
              ref={(el) => { inputs.current.pw = el }}
              id="login-password"
              type={showPassword ? 'text' : 'password'}
              name="password"
              // 登录填已存的密码、注册生成新密码：密码管理器靠这个区分「填」还是「建议新密码」。
              // Sign-in fills a saved password, sign-up suggests a new one: password managers
              // tell the two apart by this token.
              autoComplete={reg ? 'new-password' : 'current-password'}
              placeholder=" "
              value={password}
              readOnly={loading}
              aria-invalid={!!msgs.pw || undefined}
              aria-describedby="e-login-password"
              onChange={(e) => { setPassword(e.target.value); if (msgs.pw) say('pw', null) }}
              onKeyUp={onCaps}
            />
            <EyeBtn shown={showPassword} onToggle={() => { setShowPassword((v) => !v); inputs.current.pw?.focus() }} />
          </InBox>
          <Grow on={reg}><PwMeter value={password} /></Grow>
        </Field>

        {/* 手机号：仅注册时出现且必填。放在密码之后——先账号密码，再联系方式。
            Phone: register-only and required, after the password (account first, then contact). */}
        <Grow on={reg}>
          <div className="dsh-au-f1">
            <div className="dsh-au-l"><label htmlFor="login-phone">{t('auth.phone')}</label></div>
            <div ref={(el) => { boxes.current.ph = el?.firstElementChild as HTMLDivElement | null }}>
              <AuthPhone id="login-phone" value={phone} onChange={(v) => { setPhone(v); if (msgs.ph) say('ph', null) }} bad={!!msgs.ph} describedBy="e-login-phone login-phone-hint" />
            </div>
            <FieldMsg id="login-phone" msg={msgs.ph ?? null} />
            <p className="dsh-au-hint" id="login-phone-hint">{t('msc2.auth.phoneHint2')}</p>
          </div>
        </Grow>

        <GoBtn busy={loading} busyText={reg ? t('msc2.auth.ing2') : t('msc2.auth.ing')}>{reg ? t('msc2.auth.goReg') : t('auth.login')}</GoBtn>

        {/* 注册即同意条款（在新标签页打开，填了一半的表不会丢）/ consent line; opens in a new tab so the form survives */}
        <Grow on={reg}>
          <p className="dsh-au-tc">
            <Trans
              i18nKey="msc2.auth.agree"
              components={{
                a: <a href={newTabHref(legalPath('terms'))} target="_blank" rel="noopener noreferrer" />,
                b: <a href={newTabHref(legalPath('privacy'))} target="_blank" rel="noopener noreferrer" />,
              }}
            />
          </p>
        </Grow>

        {inAppBrowser ? (
          // 内置浏览器：不渲染 GoogleLoginButton（连 GIS 脚本都不加载），只给一句去浏览器打开的提示。
          // In-app browser: no GoogleLoginButton (the GIS script never loads), just the hint.
          <>
            <div className="dsh-au-or"><span>{t('auth.or')}</span></div>
            <div role="note" className="dsh-au-no">
              <Trans i18nKey="msc2.auth.inApp2" components={{ br: <br /> }} />
              <button className="dsh-au-b2" type="button" onClick={copyUrl}>{copied ? t('msc2.auth.copied') : t('msc2.auth.copyUrl')}</button>
            </div>
          </>
        ) : (
          <>
            <div className="dsh-au-or"><span>{t('auth.or')}</span></div>
            <div className="dsh-au-gg">
              <GoogleLoginButton onCredential={onGoogleCredential} onError={(m) => say('gg', { text: m })} />
            </div>
            <FieldMsg id="login-gg" msg={msgs.gg ?? null} />
          </>
        )}
      </form>
    </AuthShell>
  )
}

