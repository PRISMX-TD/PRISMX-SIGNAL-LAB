// 2.0 游客预览的「门」（样稿 首页预览.html 的 .gt）：左边一块画「你刚才点的是什么」，右边说注册以后能得到什么。
// 文案、数字、试用开关的规矩和原来的 guest/GateModal 完全一样（那个文件留着）：
//   点了某条信号 → 左边是这条信号的小票（价位锁着，倒计时是真的失效时间）；要离开 → 最近一条的倒计时；
//   点了某个页面 → 那一页的图标；其余 → 品牌标。试用开关关着时，承诺换成 FREE 账户真实能拿到的东西。
// 弹窗居中，从刚才点的地方长出来（transform-origin 落在点击处）。
//
// The 2.0 guest gate: left a picture of what was clicked, right what signing up gets. Copy, numbers and the
// trial rule are the same as guest/GateModal (kept). Centred, and it grows out of the point that was clicked.
import { useId, useLayoutEffect, useRef, type FC, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import type { CompetitionSummary, Signal } from '../../api/types'
import { displaySymbol } from '../../api/utils'
import { useDialogA11y } from '../../utils/useDialogA11y'
import { useBackToClose } from '../../utils/useBackToClose'
import LockedPx from '../signals/LockedPx'
import Logo from '../Logo'
import SymbolLogo from '../charts/pro/SymbolLogo'
import { Ttl } from '../dash2/FocusHero'
import Ic from '../dash2/Ic'
import type { GatePage, GateReason } from '../../guest/gate'
import type { GuestOffer } from '../../guest/previewData'

// 最近一次按下的位置：门从这里长出来 / where the last press happened; the gate grows from here
let lastPt: { x: number; y: number } | null = null
export function rememberPointer(e: PointerEvent) { lastPt = { x: e.clientX, y: e.clientY } }

const PAGE_IC: Record<GatePage, string> = { signals: 'signal', charts: 'layers', orders: 'swap', growth: 'target', analysis: 'clock' }

interface Props {
  reason: GateReason
  signal: Signal | null
  nextExpiry: string | null
  activeCount: number
  competition: CompetitionSummary | null
  offer: GuestOffer
  onClose: () => void
  onRegister: () => void
  onLogin: () => void
  onLearnMore: () => void
  onCompetition: () => void
}

const GuestGate: FC<Props> = ({
  reason, signal, nextExpiry, activeCount, competition, offer,
  onClose, onRegister, onLogin, onLearnMore, onCompetition,
}) => {
  const { t } = useTranslation()
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useDialogA11y(ref, onClose)
  useBackToClose(true, onClose)

  // 从点击处长出来；「要离开」不是点出来的，从顶上落下 / grow from the click; exit intent drops from the top
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const p = reason.kind === 'exit' || !lastPt ? { x: r.left + r.width / 2, y: r.top - 40 } : lastPt
    el.style.transformOrigin = `${(p.x - r.left).toFixed(0)}px ${(p.y - r.top).toFixed(0)}px`
    el.classList.add('dsh-on')
  }, [reason])

  const trialDays = offer.inviteTrialDays ?? offer.trialDays
  const pro = trialDays != null

  let title: string
  let sub: string
  let art: ReactNode = null
  const ticket = (s: Signal) => {
    const buy = s.side === 'BUY'
    const rr = s.locked?.rr
    return (
      <div className="dsh-gs-tk">
        <div className="dsh-gs-tk-h">
          <SymbolLogo symbol={s.symbol} size={40} />
          <div>
            <b>{displaySymbol(s.symbol)} <span className={`dsh-side ${buy ? 'dsh-up' : 'dsh-down'}`}>{buy ? t('common.buy') : t('common.sell')}</span></b>
            <small>{s.indicator ?? t('signals.indicatorNone')}{rr != null && <> · {t('dash2.sig.rr')} <span className="num">1:{rr.toFixed(2)}</span></>}</small>
          </div>
        </div>
        <dl className="dsh-gs-tk-l">
          <div><dt>{t('dash2.sig.entry')}</dt><dd className="num"><LockedPx symbol={s.symbol} seed={`${s.id}:e`} /></dd></div>
          <div><dt>{t('dash2.sig.sl')}</dt><dd className="num"><LockedPx symbol={s.symbol} seed={`${s.id}:sl`} /></dd></div>
          <div><dt>{t('dash2.sig.tp')}</dt><dd className="num"><LockedPx symbol={s.symbol} seed={`${s.id}:tp`} /></dd></div>
        </dl>
        {s.status === 'ACTIVE' && (
          <p className="dsh-gs-tk-ttl"><Ttl expireAt={s.expireAt} label={t('guest.gate.trade.expires')} /><span>{t('guest.gate.trade.fomo')}</span></p>
        )}
      </div>
    )
  }
  const glyph = (ic: string, label: string) => (
    <div className="dsh-gs-gl" aria-hidden="true"><span><Ic n={ic} /></span><b>{label}</b></div>
  )

  switch (reason.kind) {
    case 'trade':
      title = t('guest.gate.trade.title', { symbol: signal ? displaySymbol(signal.symbol) : '' })
      sub = pro ? t('guest.gate.trade.subPro', { days: trialDays }) : t('guest.gate.trade.subFree')
      if (signal) art = ticket(signal)
      break
    case 'nav':
      title = t(`guest.gate.nav.${reason.page}.title`)
      sub = t(`guest.gate.nav.${reason.page}.sub`)
      art = glyph(PAGE_IC[reason.page] ?? 'signal', t(reason.page === 'analysis' ? 'dashboard.sessionWinrate.title' : `nav.${reason.page}`))
      break
    case 'competition':
      title = competition ? t('guest.gate.comp.title', { name: competition.name }) : t('guest.gate.comp.titleNone')
      sub = competition?.participants ? t('guest.gate.comp.sub', { n: competition.participants }) : t('guest.gate.comp.subNone')
      art = glyph('target', t('nav.growth'))
      break
    case 'personal':
      title = t('guest.gate.personal.title')
      sub = t('guest.gate.personal.sub')
      break
    case 'history':
      title = t('guest.gate.history.title')
      sub = t('guest.gate.history.sub')
      art = glyph('signal', t('nav.signals'))
      break
    case 'exit':
      title = t('guest.gate.exit.title', { n: activeCount })
      sub = t('guest.gate.exit.sub')
      if (nextExpiry) {
        art = (
          <div className="dsh-gs-tk dsh-gs-tk-exit">
            <p className="dsh-eyebrow">{t('msc2.guest.gate.nextLabel')}</p>
            <p className="dsh-gs-tk-ttl"><Ttl expireAt={nextExpiry} label={t('guest.gate.exit.next')} /><span>{t('guest.gate.exit.next')}</span></p>
          </div>
        )
      }
      break
    default:
      title = t('guest.gate.generic.title')
      sub = t('guest.gate.generic.sub')
  }
  if (!art) art = <div className="dsh-gs-gl dsh-gs-gl-brand" aria-hidden="true"><Logo size={88} /><b>Signal Lab</b></div>

  const perks = pro
    ? [t('guest.gate.perkPro1'), t('guest.gate.perkPro2'), t('guest.gate.perkPro3')]
    : [t('guest.gate.perkFree1'), t('guest.gate.perkFree2'), t('guest.gate.perkFree3')]

  return createPortal(
    <div className="dsh dsh-gs-ov" data-guest-allow onClick={onClose}>
      <div ref={ref} className="dsh-gs-gt" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} onClick={(e) => e.stopPropagation()}>
        <button type="button" className="dsh-gs-x" onClick={onClose} aria-label={t('guest.gate.close')}><Ic n="x" /></button>
        <div className="dsh-gs-gt-a">{art}</div>
        <div className="dsh-gs-gt-b">
          <h2 id={titleId}>{title}</h2>
          <p>{sub}</p>
          {pro && (
            <p className="dsh-gs-gold">
              {offer.inviteTrialDays != null ? t('guest.gate.offerInvite', { days: trialDays }) : t('guest.gate.offerTrial', { days: trialDays })}
              <small>{t('guest.gate.offerNote')}</small>
            </p>
          )}
          <ul>{perks.map((p) => <li key={p}><Ic n="check" />{p}</li>)}</ul>
          <button type="button" className="dsh-btn dsh-primary dsh-gs-cta" onClick={onRegister}>{pro ? t('guest.gate.ctaPro') : t('guest.gate.cta')}</button>
          <p className="dsh-gs-n">{t('guest.gate.ctaNote')}</p>
          <p className="dsh-gs-l">
            <button type="button" onClick={onLogin}>{t('guest.gate.login')}</button>
            <button type="button" onClick={onLearnMore}>{t('guest.gate.learnMore')}</button>
          </p>
          {reason.kind === 'competition' && competition && (
            <p className="dsh-gs-l"><button type="button" onClick={onCompetition}>{t('guest.gate.comp.view')}</button></p>
          )}
          {competition?.participants && reason.kind !== 'competition' ? (
            <p className="dsh-gs-social"><i className="dsh-lamp" />{t('guest.gate.social', { n: competition.participants, name: competition.name })}</p>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  )
}

export default GuestGate
