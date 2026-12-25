// 快速下单弹窗的账户条：点一下在原地展开账户菜单，换了账户弹窗不关（和信号下单弹窗同一套菜单样式与键盘规矩）。
// 只有一个在线账户时只显示、不能点。
// The quick-order popup's account row: tapping opens the account menu in place and the popup stays open after a
// switch (same menu look and keyboard rules as the signal order popup). Display only with a single online account.
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { MT5Account } from '../../api/types'
import { EMPTY } from '../../utils/format'
import { useBackToClose } from '../../utils/hooks/useBackToClose'
import { AccountLiveEquity } from './AccountSummary'
import { fmtPx } from './v2/fmt'
import '../../styles/v2-order.css'

export default function TicketAccount({ account, accounts, onPick, locked }: {
  account: MT5Account
  accounts: MT5Account[]
  onPick: (login: string) => void
  /** 单子在路上时不让换 / no switching while an order is in flight */
  locked: boolean
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const listId = useId()
  const many = accounts.length > 1
  const shown = open && many && !locked
  // 返回键先收菜单，再收弹窗 / back closes the menu first, then the popup
  useBackToClose(shown, () => setOpen(false))

  // Esc 和点菜单外面只收菜单、不关弹窗。引擎在 document 的捕获阶段听按键和按下、遮罩在 click 里关，
  // 所以在 window 的捕获阶段先拦下，并把这一下补发的 click 也吃掉。
  // Escape and outside presses close only the menu. The engine listens on document (capture) and the scrim closes on
  // click, so intercept on window first and swallow the click that follows this press.
  useEffect(() => {
    if (!shown) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault(); e.stopPropagation()
      setOpen(false); trigger.current?.focus({ preventScroll: true })
    }
    const onDown = (e: PointerEvent) => {
      if (wrap.current?.contains(e.target as Node)) return
      e.stopPropagation()
      setOpen(false)
      const eat = (c: MouseEvent) => { c.preventDefault(); c.stopPropagation(); off() }
      const off = () => { window.removeEventListener('click', eat, true); window.clearTimeout(timer) }
      const timer = window.setTimeout(off, 600)
      window.addEventListener('click', eat, true)
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointerdown', onDown, true)
    const opts = menu.current
    ;(opts?.querySelector<HTMLElement>('[aria-selected="true"]') ?? opts?.querySelector<HTMLElement>('[role="option"]'))?.focus({ preventScroll: true })
    return () => { window.removeEventListener('keydown', onKey, true); window.removeEventListener('pointerdown', onDown, true) }
  }, [shown])

  const place = (a: MT5Account) => [a.accountName, a.company || a.server].filter(Boolean).join(' · ') || EMPTY
  return (
    <div
      ref={wrap}
      className="dsh-ot-accw"
      onKeyDown={(e) => {
        if (!shown) return
        if (e.key === 'Tab') { e.preventDefault(); setOpen(false); trigger.current?.focus(); return }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
        const opts = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [])
        if (!opts.length) return
        e.preventDefault()
        const cur = opts.indexOf(document.activeElement as HTMLButtonElement)
        opts[e.key === 'Home' ? 0 : e.key === 'End' ? opts.length - 1 : e.key === 'ArrowDown' ? Math.min(opts.length - 1, cur + 1) : Math.max(0, cur - 1)].focus()
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={`dsh-ot-acc${many ? ' is-pick' : ''}`}
        disabled={!many || locked}
        onClick={() => setOpen(!shown)}
        aria-haspopup={many ? 'listbox' : undefined}
        aria-expanded={many ? shown : undefined}
        aria-controls={shown ? listId : undefined}
        aria-label={`${t('order.account')}: ${account.login}${account.accountName ? ` · ${account.accountName}` : ''}`}
      >
        <i className="dsh-lamp" aria-hidden="true" />
        <b className="num">{account.login}</b>
        <small>{place(account)}</small>
        {/* 净值走实时口径（同账户条）/ live equity, same basis as the account strip */}
        <AccountLiveEquity account={account} render={(v) => String(t('chv2.tk.eq', { v: fmtPx(v ?? account.equity ?? null, 2) }))} />
        {many && <svg className="dsh-os-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m6.5 9.5 5.5 5.5 5.5-5.5" /></svg>}
      </button>
      {shown && (
        <div ref={menu} id={listId} className="dsh-os-menu" role="listbox" aria-label={String(t('order.account'))}>
          {accounts.map((a) => (
            <button
              key={a.login}
              type="button"
              role="option"
              aria-selected={a.login === account.login}
              tabIndex={-1}
              onClick={() => { onPick(a.login); setOpen(false); trigger.current?.focus({ preventScroll: true }) }}
            >
              <i className="dsh-os-lamp" aria-hidden="true" />
              <span className="dsh-os-mt"><b className="num">{a.login}</b><small>{place(a)}</small></span>
              <span className="dsh-os-mq"><AccountLiveEquity account={a} render={(v) => fmtPx(v ?? a.equity ?? null, 2)} /><small>{a.accountCurrency ?? ''}</small></span>
              <svg className="dsh-os-ck" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
