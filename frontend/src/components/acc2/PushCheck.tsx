// 2.0 账户页「检查推送」弹窗的内容：和旧的 PushDiagnostics 同一组探测（运行环境、独立模式、SW、订阅、
// 权限、后端登记、诊断记录、最近一次收到），排成样稿那条「一环一环」的链；下面一颗「发一条测试」。
// Content of the 2.0 "check push" dialog: the same probes as the old PushDiagnostics, laid out as the sample's
// chain of checks, with "send a test" underneath.
import { useEffect, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { pushApi } from '../../api/client'
import { fmtStamp } from '../../api/utils'
import { getPushDiag } from '../../utils/push/pushDiag'
import { detectPushEnv, isStandalone } from '../../utils/push/pushEnv'
import Ic from '../dash2/Ic'

type Probe = { label: string; value: string; ok: boolean | null }

// bad：这台设备还收不到（标题换成「为什么收不到」）；dev：这台设备叫什么，写在标题下面
// bad: this device can't receive yet (title becomes "why nothing arrives"); dev: the device name under the title
export default function PushCheck({ onClose, bad = false, dev = '' }: { onClose: () => void; bad?: boolean; dev?: string }) {
  const { t } = useTranslation()
  const [probes, setProbes] = useState<Probe[] | null>(null)
  const [lastPush, setLastPush] = useState<string | null>(null)
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [testing, setTesting] = useState(false)

  useEffect(() => {
    let alive = true
    const yes = t('account.notifDiagYes'), no = t('account.notifDiagNo'), unknown = t('account.notifDiagUnknown')
    const run = async () => {
      const out: Probe[] = []
      // 每项各自 try：一项失败不挡别的 / each probe guarded on its own
      try { out.push({ label: t('account.notifDiagEnv'), value: detectPushEnv(), ok: null }) } catch { out.push({ label: t('account.notifDiagEnv'), value: unknown, ok: null }) }
      try { const sa = isStandalone(); out.push({ label: t('account.notifDiagStandalone'), value: sa ? yes : no, ok: null }) } catch { /* 忽略 / ignored */ }
      let endpoint: string | undefined
      try {
        const reg = await navigator.serviceWorker?.getRegistration()
        const active = !!reg?.active
        out.push({ label: t('account.notifDiagSw'), value: active ? yes : no, ok: active })
        try {
          const sub = await reg?.pushManager?.getSubscription()
          endpoint = sub?.endpoint
          out.push({ label: t('account.notifDiagSubscription'), value: sub ? yes : no, ok: !!sub })
        } catch { out.push({ label: t('account.notifDiagSubscription'), value: unknown, ok: null }) }
      } catch {
        out.push({ label: t('account.notifDiagSw'), value: unknown, ok: null })
        out.push({ label: t('account.notifDiagSubscription'), value: unknown, ok: null })
      }
      try {
        const perm = typeof Notification !== 'undefined' ? Notification.permission : 'unavailable'
        out.push({ label: t('account.notifDiagPermission'), value: perm, ok: perm === 'granted' })
      } catch { out.push({ label: t('account.notifDiagPermission'), value: unknown, ok: null }) }
      try {
        const st = await pushApi.getStatus(endpoint)
        out.push({ label: t('account.notifDiagBackend'), value: `${st.current_endpoint_registered ? yes : no} (${st.count})`, ok: st.current_endpoint_registered })
      } catch { out.push({ label: t('account.notifDiagBackend'), value: unknown, ok: null }) }
      try {
        for (const [step, entry] of getPushDiag()) if (!entry.ok) out.push({ label: String(step), value: entry.error ?? unknown, ok: false })
      } catch { /* 诊断记录读不出来不该让面板失效 / a failed read must not break the panel */ }
      if (alive) setProbes(out)
    }
    void run()
    // 问 SW 最近一次收到推送的时间；没有 SW 接管就直接说「无法检测」
    // Ask the SW for the last push; with no controlling SW, say "cannot detect" explicitly.
    const ctrl = navigator.serviceWorker?.controller
    if (!ctrl) setLastPush(unknown)
    else {
      try {
        const ch = new MessageChannel()
        ch.port1.onmessage = (ev) => { if (alive) setLastPush(ev.data?.lastPushAt ? fmtStamp(new Date(ev.data.lastPushAt), { clock: 'hms' }) : t('account.notifDiagNever')) }
        ctrl.postMessage({ type: 'PING_PUSH_HEARTBEAT' }, [ch.port2])
        window.setTimeout(() => { if (alive) setLastPush((p) => p ?? unknown) }, 1500)
      } catch { setLastPush(unknown) }
    }
    return () => { alive = false }
  }, [t])

  const sendTest = async () => {
    setTesting(true)
    setTestMsg(null)
    try {
      const r = await pushApi.sendTest()
      if (r.sent === 0 && r.failed === 0) setTestMsg({ ok: false, text: t('account.notifDiagSendTestNone') })
      else if (r.failed > 0) setTestMsg({ ok: false, text: t('account.notifDiagSendTestFail', { failed: r.failed }) })
      else setTestMsg({ ok: true, text: t('account.notifDiagSendTestOk', { count: r.sent }) })
    } catch (err) {
      setTestMsg({ ok: false, text: err instanceof Error ? err.message : t('account.notifDiagUnknown') })
    } finally {
      setTesting(false)
    }
  }

  const rows: Probe[] = [...(probes ?? []), { label: t('account.notifDiagLastPush'), value: lastPush ?? '…', ok: null }]
  return (
    <div className="dsh-ac-dl dsh-ac-dg">
      <header>
        <h2>{bad ? t('acc2.n.whyT') : t('acc2.n.testT')}</h2>
        <button type="button" className="dsh-a2-x" onClick={onClose} aria-label={t('common.close')}><Ic n="x" /></button>
      </header>
      {dev && <p className="dsh-ac-dn">{dev}</p>}
      {probes == null ? (
        <p className="dsh-ac-dn dsh-ac-ld">{t('common.loading')}</p>
      ) : (
        <ol>
          {rows.map((p, i) => (
            <li key={p.label + i} data-s={p.ok === null ? 'inf' : p.ok ? 'ok' : 'bad'} style={{ '--i': Math.min(i, 8) } as CSSProperties}>
              <i>{p.ok ? <Ic n="check" /> : null}</i>
              <span>{p.label}</span>
              <em className="num">{p.value}</em>
            </li>
          ))}
        </ol>
      )}
      <p className={'dsh-ac-rs' + (testMsg && !testMsg.ok ? ' dsh-is-warn' : '')} role="status">{testMsg?.text ?? (bad ? '' : t('acc2.n.testHint'))}</p>
      <button type="button" className="dsh-btn dsh-primary" onClick={() => void sendTest()} disabled={testing}>
        {testing ? <i className="dsh-a2-spin" aria-hidden="true" /> : null}
        {testMsg ? t('acc2.n.sendAgain') : t('acc2.n.sendTest')}
      </button>
    </div>
  )
}
