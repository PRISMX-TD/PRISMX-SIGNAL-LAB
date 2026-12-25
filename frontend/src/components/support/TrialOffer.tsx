// 免费试用：找客服升级时一并给出（工单弹窗顶上）。领取入口原来在升级页，那一页封存后搬到这里，全站只有这一处。
// 只在后台开着试用、这个账号又没用过时出现；状态拿不到就当没有，不影响下面的工单。
// Free trial, offered at the top of the "contact support to upgrade" dialog. It used to live on the upgrade page,
// now sealed; this is the only place to claim it. Shown only while the admin switch is on and the account hasn't
// used it; if the status can't be read it stays hidden and the ticket form is unaffected.
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { paymentApi } from '../../api/client'
import type { TrialStatus } from '../../api/types'
import { fmtDate, localizeApiError } from '../../api/utils'
import { useAuth } from '../../store/auth'
import { EmailVerifyInline } from '../notices/EmailVerifyNotice'

export default function TrialOffer() {
  const { t } = useTranslation()
  const { user, refreshUser } = useAuth()
  const [status, setStatus] = useState<TrialStatus | null>(null)
  const [until, setUntil] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => {
    let alive = true
    paymentApi.getTrial().then((s) => { if (alive) setStatus(s) }).catch(() => {})
    return () => { alive = false }
  }, [])

  const claim = async () => {
    setBusy(true)
    setErr('')
    try {
      const res = await paymentApi.claimTrial()
      setUntil(res.planExpiresAt)
      void refreshUser()
    } catch (e) {
      setErr(e instanceof Error ? localizeApiError(e.message) : t('common.error'))
    } finally {
      setBusy(false)
    }
  }

  if (until) return <p className="dsh-su-try dsh-is-ok" role="status">{t('upgrade.trialStarted', { date: fmtDate(until) })}</p>
  if (!status?.eligible) return null
  return (
    <section className="dsh-su-try">
      <b>{t('upgrade.trialTitle')}</b>
      <p>{t('upgrade.trialDesc', { n: status.days })}</p>
      {err && <p className="dsh-su-try-e" role="alert">{err}</p>}
      {/* 没验证邮箱后端会 403：先给验证；验证完 refreshUser 会把 emailVerified 刷成 true，按钮就出来
          Unverified accounts get a 403: offer verification first; refreshUser then brings the button back */}
      {status.needsEmailVerification && user?.emailVerified !== true
        ? <EmailVerifyInline reason="trial" />
        : (
          <button type="button" className="dsh-tbtn" onClick={() => void claim()} disabled={busy} aria-busy={busy}>
            {busy ? t('upgrade.trialClaiming') : t('upgrade.trialCta')}
          </button>
        )}
    </section>
  )
}
