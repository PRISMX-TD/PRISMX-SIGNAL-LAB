// 通用确认弹窗：替代原生 confirm()。2.0 起照样稿的确认框（基本面分析 fund.js 的 ask = LQ.pop）：
// 一块液态玻璃从按下的那颗钮里长出来、停在屏幕正中，手机上也居中；标题 22、说明一行、两颗等宽的大钮。
// Generic confirm modal: replaces native confirm(). From 2.0 it is the sample's confirmation (fund.js ask =
// LQ.pop): a liquid-glass panel grows out of the pressed button and settles in the centre, on phones too;
// a 22px title, one line of text, two equal large buttons.
import { useId, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import GlassPop from '../pops/GlassPop'

interface Props {
  title: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  /** 只是告知一声：不放取消，剩一颗「知道了」/ a plain notice: no cancel, one acknowledging button */
  noCancel?: boolean
  danger?: boolean
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
  // 正文下面的附加内容（如「连同客户迁移」勾选框）。/ Extra content under the message (e.g. an option checkbox).
  children?: ReactNode
}

export default function ConfirmModal({
  title,
  message,
  confirmLabel,
  cancelLabel,
  noCancel,
  danger,
  busy,
  onConfirm,
  onCancel,
  children,
}: Props) {
  const { t } = useTranslation()
  const titleId = useId()
  const msgId = useId()
  // 从哪里长出来：打开那一刻焦点所在的那颗钮（就是刚按下的那颗）；没有就从屏幕正中
  // grow out of the control that held focus when it opened (the one just pressed), else the screen centre
  const [from] = useState<HTMLElement | null>(() => {
    if (typeof document === 'undefined') return null
    const a = document.activeElement as HTMLElement | null
    return a && a !== document.body && a.closest('button, a, [role="button"]') ? a : null
  })

  // 键盘与读屏（Esc 取消、Tab 困在框内、焦点进出）、遮罩、锁滚动都由 GlassPop / 引擎做；提交中 Esc、遮罩、取消都不关。
  // 这是平仓确认的载体：提交中点遮罩关掉会让用户以为取消了，动作其实照常执行。手机返回手势仍由渲染方自己挂。
  // Keyboard and screen reader (Escape cancels, Tab trapped, focus in and out), scrim and scroll lock come
  // from GlassPop / the engine; while busy nothing closes it. This fronts position closes: a scrim tap that
  // closed it mid-submit made users think they had cancelled. The back gesture stays the renderer's job.
  return (
    <GlassPop open onClose={() => { if (!busy) onCancel() }} from={from} labelledBy={titleId} describedBy={msgId}
      width={440} radius={30} busy={busy} top noBack className="dsh-cfm">
      <h2 id={titleId}>{title}</h2>
      <p id={msgId}>{message}</p>
      {children}
      <div className="dsh-cfm-acts">
        {!noCancel && (
          <button type="button" onClick={onCancel} disabled={busy} className="dsh-tbtn">
            {cancelLabel ?? t('common.cancel')}
          </button>
        )}
        <button type="button" onClick={onConfirm} disabled={busy} className={danger ? 'dsh-tbtn dsh-cfm-danger' : 'dsh-tbtn dsh-cfm-go'}>
          {confirmLabel ?? t('common.confirm')}
        </button>
      </div>
    </GlassPop>
  )
}
