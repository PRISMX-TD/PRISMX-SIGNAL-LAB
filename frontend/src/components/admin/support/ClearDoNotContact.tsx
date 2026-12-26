// 「不再联系」标签 + 撤销按钮（仅管理员）：客服标错了，或者用户改了主意。撤销只清标记，
// 被它关掉的跟进不会恢复，要跟进得重新分配——确认框里写明。
// The do-not-contact tag with its undo button (admins only), for a mistaken mark or a change of
// mind. It clears the flag only; follow-ups it closed stay closed, as the confirm text says.
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { adminSupportApi } from '../../../api/client'
import ConfirmModal from '../../ui/ConfirmModal'
import { errText } from '../../support/supportUi'

export default function ClearDoNotContact({ userId, onCleared }: { userId: string; onCleared: () => void }) {
  const { t } = useTranslation()
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const clear = async () => {
    setBusy(true)
    setError(null)
    try {
      await adminSupportApi.clearDoNotContact(userId)
      onCleared()
    } catch (err) {
      setError(errText(err, t('admin.saveError')))
    } finally {
      setBusy(false)
      setAsking(false)
    }
  }

  return (
    <>
      <span className="adm-pill is-down">{t('admin.support.progress.dnc')}</span>
      <button type="button" className="adm-link-btn" disabled={busy} onClick={() => setAsking(true)}>
        {t('admin.support.progress.dncClear')}
      </button>
      {error && <span role="alert" className="text-xs text-down">{error}</span>}
      {asking && (
        <ConfirmModal
          busy={busy}
          title={t('admin.support.progress.dncClear')}
          message={t('admin.support.progress.dncClearBody')}
          onConfirm={() => void clear()}
          onCancel={() => setAsking(false)}
        />
      )}
    </>
  )
}
