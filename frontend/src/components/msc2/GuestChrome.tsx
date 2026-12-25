// 2.0 游客预览的外壳（样稿 首页预览.html）：
//   顶栏 —— 和登录后同一套 2.0 外壳（v2-shell.css：品牌、玻璃导航胶囊），导航项带锁、点了开门，右边换成语言 / 登录 / 免费注册；
//   底部玻璃条 —— 几条信号在跑、最近一条还剩多久、免费注册（取代原来手机上的吸底条，电脑上也有）；
//   右上角提示 —— 访问期间真的发出了新信号，或者逛了一会儿还没点过东西；
//   页脚 —— 了解 Signal Lab、常见问题、三份条款和风险提示。
//
// Guest preview chrome: the 2.0 shell header with locked nav items and language / log-in / sign-up on the right; a
// glass dock with the live count, the next expiry and sign-up; a corner tip for a real new signal or a 45s nudge;
// and the footer links with the risk line.
import { type FC } from 'react'
import { useTranslation } from 'react-i18next'
import type { CompetitionSummary, Signal } from '../../api/types'
import { displaySymbol, parseTime } from '../../api/utils'
import Logo from '../ui/Logo'
import { PubLangMenu } from './PubChrome'
import CompetitionNavBadge from '../competition/CompetitionNavBadge'
import SymbolLogo from '../charts/pro/SymbolLogo'
import { useNow } from '../dash2/FocusHero'
import Ic from '../dash2/Ic'
import { LockIc } from './GuestBoard'

export const GuestTop: FC<{ competition: CompetitionSummary | null; onRegister: () => void; onLogin: () => void }> = ({ competition, onRegister, onLogin }) => {
  const { t } = useTranslation()
  const nav: Array<[string, string, string]> = [
    ['nav:signals', '/app', t('nav.signals')],
    ['nav:charts', '/charts', t('nav.charts')],
    ['nav:orders', '/orders', t('nav.orders')],
    ['nav:growth', '/leaderboard', t('nav.growth')],
  ]
  const badge = competition
    ? { running: competition.status === 'running' ? [competition] : [], upcoming: competition.status === 'running' ? [] : [competition] }
    : null
  return (
    <>
      <div className="v2-edge" aria-hidden="true" />
      <div className="v2-brand-row dsh-gs-brand">
        <div className="v2-wrap flex items-center">
          <div className="v2-brand"><Logo size={36} /><span className="hdr-wordmark">Signal Lab</span></div>
        </div>
      </div>
      <header className="v2-top dsh-gs-top">
        <div className="v2-top-in v2-wrap">
          <div className="v2-navcap gl">
            <nav className="v2-nav" aria-label={t('nav.primary')}>
              <a className="on" href="/" aria-current="page" data-guest-allow onClick={(e) => { e.preventDefault(); window.scrollTo({ top: 0, behavior: 'smooth' }) }}>{t('nav.dashboard')}</a>
              {/* 其余几页要注册：链接照写真实地址，点了由门拦下 / real addresses, caught by the gate */}
              {nav.map(([gate, href, label]) => (
                <a key={gate} href={href} data-gate={gate} aria-label={`${label}${t('msc2.guest.navLocked')}`}>{label}<LockIc /></a>
              ))}
            </nav>
          </div>
          <div className="v2-top-r">
            {badge && <CompetitionNavBadge preset={badge} />}
            {/* 2.0 地球钮语言菜单（同说明页 / 条款页的 PubLangMenu）/ the 2.0 globe language menu, as on the public pages */}
            <span className="dsh-gs-lang" data-guest-allow><PubLangMenu /></span>
            <button type="button" className="dsh-gs-in" data-guest-allow onClick={onLogin}>{t('guest.header.login')}</button>
            <button type="button" className="dsh-gs-reg" data-guest-allow onClick={onRegister}>{t('guest.header.register')}</button>
          </div>
        </div>
      </header>
    </>
  )
}

function left(expireAt: string | null, now: number): string | null {
  const end = parseTime(expireAt)?.getTime()
  if (end == null) return null
  const s = Math.max(0, Math.ceil((end - now) / 1000))
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60
  const p = (n: number) => String(n).padStart(2, '0')
  return h ? `${h}:${p(m)}:${p(ss)}` : `${p(m)}:${p(ss)}`
}

// 此刻没有进行中的信号：不写「0 条信号进行中」，改说近 24 小时发了多少条（真数）
// With nothing live, say how many were issued in the last 24h (a real count) instead of "0 live"
export const GuestDock: FC<{ live: number; nextExpiry: string | null; issued?: { n: number; h: number }; onRegister: () => void }> = ({ live, nextExpiry, issued, onRegister }) => {
  const { t } = useTranslation()
  const now = useNow(1000)
  const l = left(nextExpiry, now)
  return (
    <aside className="dsh-gs-dock gl" data-guest-allow aria-label={t('guest.header.register')}>
      <span className="dsh-gs-dock-ic" aria-hidden="true"><Ic n="signal" /></span>
      <span className="dsh-gs-dock-id">
        <b>{live || !issued ? t('guest.sticky.live', { n: live }) : t('msc2.guest.dock.issued', { n: issued.n, h: issued.h })}</b>
        {l && <small>{t('msc2.guest.dock.next')} <span className="num">{l}</span></small>}
      </span>
      <button type="button" className="dsh-gs-go" onClick={onRegister}>{t('guest.sticky.cta')}</button>
    </aside>
  )
}

// 新信号：整张是一颗按钮，带 data-signal-id，点了由门打开「解锁这条信号」/ the whole tip opens the trade gate
export const GuestNewTip: FC<{ signal: Signal; onClose: () => void }> = ({ signal, onClose }) => {
  const { t } = useTranslation()
  return (
    <div className="dsh-gs-tip gl" role="status">
      <button type="button" className="dsh-gs-tb" data-signal-id={signal.id}>
        <SymbolLogo symbol={signal.symbol} size={38} />
        <span>
          <b>{t('guest.newSignal.title', { symbol: displaySymbol(signal.symbol), side: signal.side === 'BUY' ? t('common.buy') : t('common.sell') })}</b>
          <small>{t('guest.newSignal.sub')}</small>
        </span>
      </button>
      <button type="button" className="dsh-gs-tx" data-guest-allow onClick={onClose} aria-label={t('guest.gate.close')}><Ic n="x" /></button>
    </div>
  )
}

export const GuestNudge: FC<{ onClose: () => void; onRegister: () => void }> = ({ onClose, onRegister }) => {
  const { t } = useTranslation()
  return (
    <div className="dsh-gs-tip gl" role="status" data-guest-allow>
      <div className="dsh-gs-tb">
        <span className="dsh-gs-dock-ic" aria-hidden="true"><Ic n="bolt" /></span>
        <span><b>{t('guest.nudge.title')}</b><small>{t('guest.nudge.text')}</small></span>
        <button type="button" className="dsh-gs-go" onClick={onRegister}>{t('guest.nudge.cta')}</button>
      </div>
      <button type="button" className="dsh-gs-tx" onClick={onClose} aria-label={t('guest.gate.close')}><Ic n="x" /></button>
    </div>
  )
}

export const GuestFoot: FC<{ en: boolean }> = ({ en }) => {
  const { t } = useTranslation()
  const p = en ? '/en' : ''
  return (
    <footer className="dsh-gs-f" data-guest-allow>
      <nav aria-label={t('msc2.guest.foot.label')}>
        <a href={`${p}/intro`}>{t('guest.gate.learnMore')}</a>
        <a href={`${p}/faq`}>{t('msc2.guest.foot.faq')}</a>
        {(['terms', 'privacy', 'risk'] as const).map((d) => <a key={d} href={`${p}/${d}`}>{t(`legal.${d}.title`)}</a>)}
      </nav>
      <p>{t('msc2.guest.foot.risk')}</p>
      <p>© {new Date().getFullYear()} PRISMX</p>
    </footer>
  )
}
