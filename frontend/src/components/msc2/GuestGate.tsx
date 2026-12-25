// 2.0 游客预览的「门」（样稿 首页预览.html 的 .gt）：左边一块画「你刚才点的是什么」，右边说注册以后能得到什么。
// 文案、数字、试用开关的规矩和原来的 guest/GateModal 完全一样（那个文件留着）：
//   点了某条信号 → 左边是这条信号的小票（价位锁着，倒计时是真的失效时间）；要离开 → 最近一条的倒计时；
//   点了某个页面 → 那一页的图标；其余 → 品牌标。试用开关关着时，承诺换成 FREE 账户真实能拿到的东西。
// 弹窗是样稿的 LQ.pop（cls 'gate'，圆角 36，居中、模态）：一块液态玻璃从刚才按下的那颗钮里长出来，关掉时缩回去；
// 共用 pops/GlassPop。「要离开」不是点出来的，从屏幕正中长出来。
//
// The 2.0 guest gate: left a picture of what was clicked, right what signing up gets. Copy, numbers and the
// trial rule are the same as guest/GateModal (kept). It is the sample's LQ.pop (radius 36, centred, modal) via
// the shared GlassPop: liquid glass growing out of the pressed control and shrinking back on close.
import { useId, useState, type FC, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { CompetitionSummary, Signal } from '../../api/types'
import { displaySymbol } from '../../api/utils'
import GlassPop from '../pops/GlassPop'
import { medalSvg } from '../ar2a/art'
import LockedPx from '../signals/LockedPx'
import Logo from '../ui/Logo'
import SymbolLogo from '../charts/pro/SymbolLogo'
import { Ttl } from '../dash2/FocusHero'
import Ic from '../dash2/Ic'
import type { GatePage, GateReason } from '../../guest/gate'
import type { GuestOffer } from '../../guest/previewData'
import shSig from './shots/sig.webp'
import shCh from './shots/ch.webp'
import shTrade from './shots/trade.webp'
import shStrat from './shots/strat.webp'
import StratName from '../signals/StratName'

// 最近一次按下的那颗钮：门从它里面长出来 / the control last pressed; the gate grows out of it
let lastEl: HTMLElement | null = null
export function rememberPointer(e: PointerEvent) {
  const t = e.target
  lastEl = t instanceof Element ? t.closest<HTMLElement>('a,button,[role="button"],[role="tab"],[role="link"],[data-gate],[data-signal-id]') : null
}
// 宽度照样稿：手机上屏宽 − 24，电脑上 min(900, 屏宽 − 48) / width as the sample
const gateWidth = () => (typeof window === 'undefined' || window.innerWidth <= 760 ? 900 : Math.min(900, window.innerWidth - 48))
// 竞技场：样稿放三枚勋章（老将、赛场、常青）；静态标记，不含用户输入 / arena: the sample's three medals (static markup)
const medals = () => (
  <div className="dsh-gs-md" aria-hidden="true">
    <span dangerouslySetInnerHTML={{ __html: medalSvg('veteran', 2, 104) }} />
    <span dangerouslySetInnerHTML={{ __html: medalSvg('arena', 3, 172) }} />
    <span dangerouslySetInnerHTML={{ __html: medalSvg('evergreen', 1, 104) }} />
  </div>
)

const PAGE_IC: Record<GatePage, string> = { signals: 'signal', charts: 'layers', orders: 'swap', growth: 'target', analysis: 'clock' }
// 左边那块：样稿放的是那一页的截图（竞技场没有截图，照旧用图标）/ the left pane shows a shot of that page, as in the sample
const PAGE_SHOT: Partial<Record<GatePage, string>> = { signals: shSig, charts: shCh, orders: shTrade, analysis: shStrat }
const shot = (src: string) => <div className="dsh-gs-im" aria-hidden="true"><img src={src} alt="" /></div>
const isShot = (n: ReactNode) => !!n && typeof n === 'object' && 'props' in (n as object) && ['dsh-gs-im', 'dsh-gs-md'].includes((n as { props: { className?: string } }).props.className ?? '')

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
  const titleId = useId()
  // 打开那一刻按下的钮；「要离开」没有钮，从正中长出来 / the control pressed when it opened; exit has none
  const [from] = useState<HTMLElement | null>(() => (reason.kind === 'exit' ? null : lastEl))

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
            <small><StratName name={s.indicator} fallback={t('signals.indicatorNone')} />{rr != null && <> · {t('dash2.sig.rr')} <span className="num">1:{rr.toFixed(2)}</span></>}</small>
          </div>
        </div>
        <dl className="dsh-gs-tk-l">
          <div><dt>{t('dash2.sig.entry')}</dt><dd className="num"><LockedPx symbol={s.symbol} seed={`${s.id}:e`} /></dd></div>
          <div><dt>{t('dash2.sig.sl')}</dt><dd className="num"><LockedPx symbol={s.symbol} seed={`${s.id}:sl`} /></dd></div>
          <div><dt>{t('dash2.sig.tp')}</dt><dd className="num"><LockedPx symbol={s.symbol} seed={`${s.id}:tp`} /></dd></div>
        </dl>
        {s.status === 'ACTIVE' && (
          <p className="dsh-gs-tk-ttl"><Ttl expireAt={s.expireAt} label={t('msc2.guest.gate.trade.expires')} /><span>{t('msc2.guest.gate.trade.fomo')}</span></p>
        )}
      </div>
    )
  }
  const glyph = (ic: string, label: string) => (
    <div className="dsh-gs-gl" aria-hidden="true"><span><Ic n={ic} /></span><b>{label}</b></div>
  )

  switch (reason.kind) {
    case 'trade':
      title = t('msc2.guest.gate.trade.title', { symbol: signal ? displaySymbol(signal.symbol) : '' })
      sub = pro ? t('msc2.guest.gate.trade.subPro', { days: trialDays }) : t('msc2.guest.gate.trade.subFree')
      if (signal) art = ticket(signal)
      break
    case 'nav':
      title = t(`msc2.guest.gate.nav.${reason.page}.title`)
      sub = t(`msc2.guest.gate.nav.${reason.page}.sub`)
      art = reason.page === 'growth' ? medals() : PAGE_SHOT[reason.page] ? shot(PAGE_SHOT[reason.page]!) : glyph(PAGE_IC[reason.page] ?? 'signal', t(reason.page === 'analysis' ? 'dashboard.sessionWinrate.title' : `nav.${reason.page}`))
      break
    case 'competition':
      title = competition ? t('msc2.guest.gate.comp.title', { name: competition.name }) : t('guest.gate.comp.titleNone')
      sub = competition?.participants ? t('msc2.guest.gate.comp.sub', { n: competition.participants }) : t('guest.gate.comp.subNone')
      art = medals()
      break
    case 'personal':
      title = t('msc2.guest.gate.personal.title')
      sub = t('msc2.guest.gate.personal.sub')
      art = shot(shTrade)
      break
    case 'history':
      title = t('msc2.guest.gate.history.title')
      sub = t('msc2.guest.gate.history.sub')
      art = shot(shSig)
      break
    // 此刻没有进行中的信号时，「现在有 0 条信号」说不通，换成通用的那句 / with nothing live, use the generic line
    case 'exit':
      title = activeCount ? t('msc2.guest.gate.exit.title', { n: activeCount }) : t('msc2.guest.gate.generic.title')
      sub = activeCount ? t('msc2.guest.gate.exit.sub') : t('msc2.guest.gate.generic.sub')
      if (nextExpiry) {
        art = (
          <div className="dsh-gs-tk dsh-gs-tk-exit">
            <p className="dsh-eyebrow">{t('msc2.guest.gate.nextLabel')}</p>
            <p className="dsh-gs-tk-ttl"><Ttl expireAt={nextExpiry} label={t('msc2.guest.gate.trade.expires')} /><span>{t('guest.gate.exit.next')}</span></p>
          </div>
        )
      }
      break
    default:
      title = t('msc2.guest.gate.generic.title')
      sub = t('msc2.guest.gate.generic.sub')
  }
  // 其余（通用）：样稿放行情图表的截图 / generic: the sample shows the charts shot
  if (!art) art = reason.kind === 'generic' ? shot(shCh) : <div className="dsh-gs-gl dsh-gs-gl-brand" aria-hidden="true"><Logo size={88} /><b>Signal Lab</b></div>

  const perks = pro
    ? [t('msc2.guest.gate.perkPro1'), t('msc2.guest.gate.perkPro2'), t('msc2.guest.gate.perkPro3')]
    : [t('msc2.guest.gate.perkFree1'), t('msc2.guest.gate.perkFree2'), t('msc2.guest.gate.perkFree3')]

  // 面板在 body 下面，不在游客页里：data-guest-allow 让里面的钮不被门拦下
  // the panel lives under body, outside the guest page: data-guest-allow keeps the gate catcher off its buttons
  return (
    <GlassPop open onClose={onClose} from={from} labelledBy={titleId} width={gateWidth()} radius={36} className="dsh-gs-gtp">
      <div className={`dsh-gs-gt${isShot(art) ? ' dsh-gs-gt-pic' : ''}`} data-guest-allow>
        <button type="button" className="dsh-gs-x" onClick={onClose} aria-label={t('guest.gate.close')}><Ic n="x" /></button>
        <div className={`dsh-gs-gt-a${isShot(art) ? ' dsh-gs-gt-shot' : ''}`}>{art}</div>
        <div className="dsh-gs-gt-b">
          <h2 id={titleId}>{title}</h2>
          <p>{sub}</p>
          {pro && (
            <p className="dsh-gs-gold">
              {offer.inviteTrialDays != null ? t('msc2.guest.gate.offerInvite', { days: trialDays }) : t('msc2.guest.gate.offerTrial', { days: trialDays })}
              <small>{t('guest.gate.offerNote')}</small>
            </p>
          )}
          <ul>{perks.map((p) => <li key={p}><Ic n="check" />{p}</li>)}</ul>
          <button type="button" className="dsh-btn dsh-primary dsh-gs-cta" onClick={onRegister}>{pro ? t('msc2.guest.gate.ctaPro') : t('guest.gate.cta')}</button>
          <p className="dsh-gs-n">{t('msc2.guest.gate.ctaNote')}</p>
          <p className="dsh-gs-l">
            <button type="button" onClick={onLogin}>{t('msc2.guest.gate.login')}</button>
            <button type="button" onClick={onLearnMore}>{t('guest.gate.learnMore')}</button>
          </p>
          {reason.kind === 'competition' && competition && (
            <p className="dsh-gs-l"><button type="button" onClick={onCompetition}>{t('msc2.guest.gate.comp.view')}</button></p>
          )}
          {competition?.participants && reason.kind !== 'competition' ? (
            <p className="dsh-gs-social"><i className="dsh-lamp" />{t('guest.gate.social', { n: competition.participants, name: competition.name })}</p>
          ) : null}
        </div>
      </div>
    </GlassPop>
  )
}

export default GuestGate
