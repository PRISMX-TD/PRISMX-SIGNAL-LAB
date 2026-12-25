// 补全资料：还欠手机号或昵称的用户被拦在这里，填完才能进主应用。
//
// 两件事共用一页，因为它们的性质相同——账号缺一个必填项，而缺口只能在登录后
// 补。分成两页的话，两样都欠的 Google 新用户要连过两道门，中间那次跳转除了
// 多一次白屏什么也不做。
//
// 手机号：Google 登录是「验证完身份直接建号」，中间没有表单可以插入手机号，
// 所以只能在这里拦。存量用户不会看到这一项：needsPhone 由后端算，只有
// phone_required 为真且还没填的账号才为真，迁移已把上线时已存在的用户全部
// 标成豁免。
//
// 昵称：全员必填（2026-09-10 起），**包括存量用户**——没有对应的豁免列，空
// 即是欠。所以老用户下次进来也会在这里被拦一次，填完就再也不会看到。
//
// Gate for accounts still missing a required field that can only be collected
// after login. Both live on one page because a Google-created account owes
// both, and splitting them would only add a blank redirect in between.
// Phone: Google accounts are created straight from a verified identity with no
// form in between; pre-existing users are grandfathered server-side.
// Nickname: required of everyone from 2026-09-10, existing users included —
// there is no grandfathering column, so empty simply means owed.
import { useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Navigate, useNavigate } from 'react-router-dom'
import { Trans, useTranslation } from 'react-i18next'
import { useAuth } from '../store/auth'
import { localizeApiError } from '../api/utils'
import { dialCodeOf } from '../components/ui/PhoneField'
import { DEFAULT_DIAL_ISO } from '../data/dialCodes'
import { postAuthDestination, resumeCompIntent } from '../utils/competition/compIntent'
import { AuthPhone, AuthShell, Field, FieldMsg, GoBtn, InBox, shake, type Msg, type PhoneVal } from '../components/msc2/AuthParts'
import type { AuthStageHandle } from '../components/msc2/AuthStage'

export default function CompleteProfilePage() {
  const { t } = useTranslation()
  const { user, submitPhone, submitNickname, logout } = useAuth()
  const navigate = useNavigate()

  const [phone, setPhone] = useState<PhoneVal>({ iso: DEFAULT_DIAL_ISO, national: '' })
  const [nickname, setNickname] = useState('')
  const [msgs, setMsgs] = useState<{ ph?: Msg; nk?: Msg; all?: Msg }>({})
  const [loading, setLoading] = useState(false)
  const stage = useRef<AuthStageHandle>(null)
  const boxes = useRef<Record<string, HTMLDivElement | null>>({})
  const inputs = useRef<Record<string, HTMLInputElement | null>>({})

  // 已经什么都不欠的人不该停在这里（比如手动敲了这个地址，或在另一个标签页填完了）。
  // Anyone who owes nothing shouldn't sit here (hand-typed URL, or filled it in
  // from another tab).
  if (!user) return <Navigate to="/login" replace />
  const needsPhone = !!user.needsPhone
  const needsNickname = !!user.needsNickname
  // 与提交成功后的 navigate() 同一判据（v7_startTransition 下两者谁后提交谁赢，见 LoginPage）。
  // Same rule as the post-submit navigate() (under v7_startTransition the last commit wins;
  // see LoginPage).
  if (!needsPhone && !needsNickname) return <Navigate to={postAuthDestination(user)} replace />

  const subtitle = needsPhone && needsNickname
    ? t('msc2.auth.profBothB')
    : needsPhone
      ? t('msc2.auth.profPhoneB')
      : t('msc2.auth.profNickB')

  const bad = (k: 'ph' | 'nk', text: ReactNode) => {
    setMsgs({ [k]: { text } })
    shake(boxes.current[k])
    stage.current?.jolt()
    if (k === 'nk') inputs.current.nk?.focus(); else document.getElementById('complete-phone')?.focus()
  }

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (loading) return
    if (needsPhone && !phone.national.replace(/\D/g, '')) return bad('ph', t('msc2.auth.phoneEmpty'))
    const nick = nickname.trim()
    if (needsNickname && !nick) return bad('nk', t('msc2.auth.nickEmpty'))
    if (needsNickname && (nick.length < 2 || nick.length > 20)) return bad('nk', t('msc2.auth.nickLen'))
    setMsgs({})
    setLoading(true)
    try {
      // 顺序提交，不并发：两个接口都写 users 同一行，并发时后写的那次
      // db.refresh 可能看不到另一次的改动。先手机号后昵称——昵称有重名这条
      // 会真的失败的校验，放在后面，失败时手机号已经落库，页面会重画成
      // 「只差昵称」，用户不用把号码再敲一遍。
      // Sequential, not concurrent: both endpoints write the same users row.
      // Phone first because the nickname has a check that genuinely fails
      // (already taken) — on failure the phone is already saved and the page
      // redraws asking only for the nickname, with nothing to re-type.
      if (needsPhone) await submitPhone(dialCodeOf(phone.iso), phone.national)
      if (needsNickname) await submitNickname(nick)
      if (!resumeCompIntent(navigate, user)) navigate('/dashboard', { replace: true })
    } catch (err) {
      // 写在最后一格下面（昵称重名最常见）/ under the last field (a taken nickname is the usual cause)
      const k = needsNickname ? 'nk' : 'ph'
      setMsgs({ [k]: { text: err instanceof Error ? localizeApiError(err.message) : t('auth.errorFailed') } })
      shake(boxes.current[k])
      stage.current?.jolt()
    } finally {
      setLoading(false)
    }
  }

  // 2.0：背景左边，昵称边打边出现（电脑上）/ 2.0: on desktop the nickname appears on the backdrop as it is typed
  const nickShown = nickname.trim()
  const ident = (
    <div className="dsh-au-id">
      <b className={nickShown ? undefined : 'dsh-ph'}>{nickShown || t('msc2.auth.yourNick')}</b>
      <span>{user.plan}</span>
    </div>
  )

  return (
    <AuthShell hero="id" heroContent={ident} heroKey="id" lit={user.plan === 'PRO' ? 1.5 : 1} viewKey="complete" stageRef={stage}>
      <form onSubmit={onSubmit} noValidate>
        <h1 tabIndex={-1}>{needsPhone ? t(needsNickname ? 'msc2.auth.profBoth' : 'msc2.auth.profPhone') : t('msc2.auth.profNick')}</h1>
        <p>{needsPhone && <><Trans i18nKey="msc2.auth.signedInAs" values={{ email: user.email }} components={{ b: <b /> }} /> </>}{subtitle}</p>
        <div className="dsh-au-sp1" />

        {needsPhone && (
          <div className="dsh-au-f0">
            <div className="dsh-au-l"><label htmlFor="complete-phone">{t('auth.phone')}</label></div>
            <div ref={(el) => { boxes.current.ph = el?.firstElementChild as HTMLDivElement | null }}>
              <AuthPhone id="complete-phone" value={phone} onChange={(v) => { setPhone(v); if (msgs.ph) setMsgs({}) }} bad={!!msgs.ph} autoFocus describedBy="e-complete-phone complete-phone-hint" />
            </div>
            <FieldMsg id="complete-phone" msg={msgs.ph ?? null} />
            <p className="dsh-au-hint" id="complete-phone-hint">{t('msc2.auth.phoneHint2')}</p>
          </div>
        )}

        {needsNickname && (
          <Field id="complete-nickname" label={t('msc2.auth.nick')} msg={msgs.nk}>
            <InBox ref={(el) => { boxes.current.nk = el }} bad={!!msgs.nk}>
              <input
                ref={(el) => { inputs.current.nk = el }}
                id="complete-nickname"
                value={nickname}
                onChange={(e) => { setNickname(e.target.value); if (msgs.nk) setMsgs({}) }}
                maxLength={20}
                autoFocus={!needsPhone}
                autoComplete="nickname"
                spellCheck={false}
                placeholder={t('msc2.auth.nickPh')}
                readOnly={loading}
                aria-invalid={!!msgs.nk || undefined}
                aria-describedby="e-complete-nickname complete-nickname-hint"
              />
            </InBox>
          </Field>
        )}
        {needsNickname && <p className="dsh-au-hint" id="complete-nickname-hint">{t('msc2.auth.nickHint')}</p>}

        <GoBtn busy={loading} busyText={t('msc2.auth.saving')}>{t('msc2.auth.goOn')}</GoBtn>

        {/* 留一个出口。没有它，一个不想填的用户会被永久卡在这一页——既进不去
            也退不出，只能清浏览器数据，那是最糟的死角。
            An exit. Without it a user unwilling to fill this in is stuck on a
            page they can neither pass nor leave, short of clearing site data. */}
        <p className="dsh-au-mini">
          {t('msc2.auth.notYou')}
          <button className="dsh-au-a" type="button" onClick={() => { logout(); navigate('/login', { replace: true }) }}>{t('msc2.auth.signOut')}</button>
        </p>
      </form>
    </AuthShell>
  )
}
