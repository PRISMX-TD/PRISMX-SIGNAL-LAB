// 推广链接编辑抽屉（设计 §5.4）：标记、渠道、代理开户链接（非比赛链接）、链接与二维码、送试用、启停、链接主人、
// 创建时间、只读的关联比赛。所有写操作都交给面板（单一 busyId 闸门在面板里），
// 这里的按钮一律按 busy 禁用——理由见 InviteLinksPanel 里那段「禁用必须如实反映处理
// 函数行为」的注释。
// The invite-link edit drawer (§5.4). Every write goes through the panel (which owns the
// single busyId gate); every button here disables on busy — see the panel's note on why
// the disabled state must mirror what the handlers do.
import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import AdminSheet from '../AdminSheet'
import Switch from '../../ui/Switch'
import { fmtTime } from '../../../api/utils'
import { promoLinkUrl } from '../../../utils/promoLinkUrl'
import { isAgentOpenUrl } from '../../../utils/openAccountLink'
import type { Toast } from '../../../utils/hooks/useToast'
import type { AdminAgentTreeNode, InviteLink, InviteLinkPatch } from '../../../api/types'
import AgentPicker from './AgentPicker'
import ChannelField from './ChannelField'
import CopyLinkButton from './CopyLinkButton'
import LinkQrCode from './LinkQrCode'
import ToastBar from './ToastBar'
import { kindBadgeClass, labelPatch, linkKind } from './inviteLinkLogic'

export default function InviteLinkEditDrawer({
  link,
  busy,
  globalTrialEnabled,
  toast,
  onSave,
  onToggleActive,
  onToggleTrial,
  onRequestOwner,
  onRequestDelete,
  onCopyFail,
  onClose,
}: {
  link: InviteLink
  busy: boolean
  globalTrialEnabled: boolean
  toast: Toast | null
  onSave: (patch: InviteLinkPatch) => Promise<boolean>
  onToggleActive: () => void
  onToggleTrial: () => void
  // 换主人 / 收回（null）：面板弹确认框（可选连同客户迁移）。/ Change or clear the owner; the panel confirms.
  onRequestOwner: (agent: AdminAgentTreeNode | null) => void
  onRequestDelete: () => void
  onCopyFail: () => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const [label, setLabel] = useState(link.label)
  const [channel, setChannel] = useState(link.channel ?? '')
  const [openUrl, setOpenUrl] = useState(link.openAccountUrl ?? '')
  const trialLabelId = useId()
  const trialHintId = useId()
  const activeLabelId = useId()

  // 保存成功后后端回来的新值同步回草稿；只在这几个值变化时重置——开关 / 代理的写操作
  // 也会换掉 link 对象，但不该冲掉正在输入的标记。
  // Sync drafts to saved values; keyed on these values only, so a toggle or agent write
  // (which also replaces the link object) doesn't wipe a label being typed.
  useEffect(() => {
    setLabel(link.label)
    setChannel(link.channel ?? '')
    setOpenUrl(link.openAccountUrl ?? '')
  }, [link.id, link.label, link.channel, link.openAccountUrl])

  const kind = linkKind(link)
  // 比赛推广链接用比赛自己的开户链接，这一栏不出现，也不进 PATCH。
  // Competition promo links use the competition's URL: no field, never in the PATCH.
  const hasOpenUrl = kind !== 'competition'
  const openUrlInvalid = hasOpenUrl && openUrl.trim() !== '' && !isAgentOpenUrl(openUrl)
  const patch = labelPatch(link, hasOpenUrl ? { label, channel, openAccountUrl: openUrl } : { label, channel })
  const url = promoLinkUrl(link)
  const owner = (link.agents ?? [])[0] ?? null
  const [picking, setPicking] = useState(false)
  useEffect(() => setPicking(false), [link.id, owner?.userId])

  return (
    <AdminSheet
      title={t('admin.invite.editTitle')}
      onClose={onClose}
      badge={
        <span className={`rounded-control px-1.5 py-0.5 text-xs ${kindBadgeClass(kind)}`}>
          {t(`admin.invite.kind.${kind}`)}
        </span>
      }
    >
      <ToastBar toast={toast} className="mt-3" />

      <form
        className="mt-4 space-y-3"
        onSubmit={(e) => {
          e.preventDefault()
          if (patch && !busy) void onSave(patch)
        }}
      >
        <div>
          <label className="label">{t('admin.invite.fieldLabel')}</label>
          <input className="input w-full" value={label} maxLength={64} onChange={(e) => setLabel(e.target.value)} />
        </div>
        <div>
          <label className="label">{t('admin.invite.fieldChannel')}</label>
          <ChannelField value={channel} onChange={setChannel} disabled={busy} />
        </div>
        {hasOpenUrl && (
          <div>
            <label className="label" htmlFor="invite-open-url">{t('admin.invite.fieldOpenAccountUrl')}</label>
            <input
              id="invite-open-url"
              className="input w-full"
              type="url"
              inputMode="url"
              value={openUrl}
              maxLength={500}
              placeholder="https://…makecapital.com/…"
              aria-invalid={openUrlInvalid || undefined}
              onChange={(e) => setOpenUrl(e.target.value)}
            />
            <p className={`mt-1 text-xs leading-snug ${openUrlInvalid ? 'text-down' : 'text-neutral-500'}`}>
              {t(openUrlInvalid ? 'admin.invite.openAccountUrlInvalid' : 'admin.invite.openAccountUrlHint')}
            </p>
          </div>
        )}
        <button type="submit" className="btn-primary px-4 py-1.5 text-xs disabled:opacity-40" disabled={!patch || busy}>
          {t('admin.invite.save')}
        </button>
      </form>

      {kind === 'competition' && (
        <div className="mt-4">
          <p className="label">{t('admin.invite.fieldCompetition')}</p>
          <p className="text-sm text-neutral-200">{link.competitionName ?? link.competitionId}</p>
        </div>
      )}

      <div className="mt-5 border-t border-white/5 pt-4">
        <p className="label">{t('admin.invite.fieldLink')}</p>
        <div className="flex items-start justify-between gap-3">
          <p className="num min-w-0 break-all text-xs text-neutral-300">{url}</p>
          <CopyLinkButton link={link} onFail={onCopyFail} />
        </div>
        <div className="mt-3">
          <LinkQrCode url={url} filename={`prismx-${link.code}`} />
        </div>
      </div>

      <div className="mt-5 space-y-3 border-t border-white/5 pt-4">
        {/* 全局免费试用关闭时给出原因。没有这句提示，管理员打开了开关却一个试用都没
            发出去，页面上没有任何线索指向真正的原因（运营设置里的那个总闸）。开关本身
            仍可点——记录意图是有意义的，全局一开它立刻生效。
            With the global trial off, say why. Without the hint an admin flips this on,
            sees zero trials granted, and nothing points at the master gate in operations
            settings. The toggle still works — the intent takes effect once the global
            switch opens. */}
        <div className="flex items-center justify-between gap-3">
          <span id={trialLabelId} className={`text-sm ${globalTrialEnabled ? 'text-neutral-300' : 'text-neutral-500'}`}>
            {t('admin.invite.fieldGrantsTrial')}
          </span>
          <Switch
            checked={link.grantsTrial}
            busy={busy}
            onChange={() => onToggleTrial()}
            aria-labelledby={trialLabelId}
            aria-describedby={globalTrialEnabled ? undefined : trialHintId}
          />
        </div>
        {!globalTrialEnabled && (
          <p id={trialHintId} className="text-xs leading-snug text-neutral-500">{t('admin.invite.grantsTrialBlocked')}</p>
        )}
        <div className="flex items-center justify-between gap-3">
          <span id={activeLabelId} className="text-sm text-neutral-300">{t('admin.invite.fieldActive')}</span>
          <Switch checked={link.isActive} busy={busy} onChange={() => onToggleActive()} aria-labelledby={activeLabelId} />
        </div>
      </div>

      <div className="mt-5 border-t border-white/5 pt-4">
        <p className="label">{t('admin.invite.fieldAgents')}</p>
        {kind === 'competition' ? (
          <p className="text-xs leading-relaxed text-neutral-500">{t('admin.invite.competitionNoAgents')}</p>
        ) : (
          <>
            {/* rev 50：主人只决定以后经这条链接注册的人归谁；已经注册的人要不要一起转，在确认框里选。
                rev 50: the owner decides who future signups belong to; moving existing customers
                is an option in the confirm dialog. */}
            <p className="text-xs leading-relaxed text-neutral-500">{t('admin.invite.ownerHint')}</p>
            {owner ? (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <span
                  className="inline-flex items-center gap-1 rounded-control bg-prism-500/15 px-2 py-0.5 text-xs text-prism-200"
                  title={owner.email}
                >
                  {owner.nickname || owner.email}
                  {owner.level != null && (
                    <span className="text-xs text-prism-300/80">{t('admin.invite.tree.level', { n: owner.level })}</span>
                  )}
                </span>
                <button
                  type="button"
                  className="text-xs text-prism-300 hover:text-prism-200 disabled:opacity-40"
                  disabled={busy}
                  onClick={() => setPicking((v) => !v)}
                >
                  {t('admin.invite.ownerChange')}
                </button>
                <button
                  type="button"
                  className="text-xs text-neutral-400 hover:text-down disabled:opacity-40"
                  disabled={busy}
                  onClick={() => onRequestOwner(null)}
                >
                  {t('admin.invite.ownerClear')}
                </button>
              </div>
            ) : (
              <p className="mt-2 text-xs text-neutral-500">{t('admin.invite.noAgents')}</p>
            )}
            {(!owner || picking) && (
              <AgentPicker currentOwnerId={owner?.userId ?? null} busy={busy} onPick={onRequestOwner} />
            )}
          </>
        )}
      </div>

      <div className="mt-5 grid grid-cols-3 gap-3 border-t border-white/5 pt-4 text-xs">
        <div>
          <p className="text-neutral-500">{t('admin.invite.colClicks')}</p>
          <p className="num text-lg text-neutral-100">{link.clicks}</p>
        </div>
        <div>
          <p className="text-neutral-500">{t('admin.invite.colRegistrations')}</p>
          <p className="num text-lg text-neutral-100">{link.registrations}</p>
        </div>
        {kind === 'competition' && (
          <div>
            <p className="text-neutral-500">{t('admin.competitionPromo.step.entries')}</p>
            <p className="num text-lg text-neutral-100">{link.entries}</p>
          </div>
        )}
      </div>
      <p className="mt-3 text-xs text-neutral-500">
        {t('admin.invite.fieldCreated')} · {fmtTime(link.createdAt)}
      </p>

      {/* 危险操作放最底下、与其它写操作隔开；真正的删除在面板的确认框里（文案按注册数分两种）。
          The danger action sits last, apart from the other writes; the panel's confirm
          dialog does the actual delete (wording depends on registrations). */}
      <div className="mt-5 border-t border-white/5 pt-4">
        <button
          type="button"
          className="rounded-lg border border-down/40 px-4 py-1.5 text-xs text-down transition hover:bg-down/10 disabled:opacity-40"
          disabled={busy}
          onClick={onRequestDelete}
        >
          {t('admin.invite.delete')}
        </button>
      </div>
    </AdminSheet>
  )
}
