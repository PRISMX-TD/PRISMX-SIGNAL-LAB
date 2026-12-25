// 2.0 首页影片后面的几屏（样稿 assets/home-rest.js）：功能总览、数据、竞技场、会员、常见问题、收尾、页脚。
// 一屏讲一件事，黑底、实心色块。示意卡片里的行情和数字是演示（页脚写明）；价格、试用、邀请、比赛
// 都读线上真实数据，读不到就不显示，不编。常见问题、会员权益和风险提示用样稿的写法（msc2.pub.hm.*）。
//
// 2.0 home sections after the film (sample home-rest.js): features, data, arena, plans, FAQ, closing
// and footer. Illustrations carry demo figures (stated in the footer); price, trial, invite and the
// contest come from live data and are left out when unavailable. FAQ, plan features and the risk
// note use the sample's wording (msc2.pub.hm.*).
import { forwardRef, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { inviteApi, paymentApi, readRef } from '../../api/client'
import { publicCompetitionApi } from '../../api/publicCompetition'
import { SUPPORT_EMAIL } from '../../config/site'
import { localePath } from '../../seo/meta'
import BadgeIcon from '../badges/BadgeIcon'
import SymbolLogo from '../charts/pro/SymbolLogo'
import Ic from '../dash2/Ic'
import Logo from '../ui/Logo'
import SocialLinks from '../shell/SocialLinks'
import { Split } from './HomeFilm'
import { Anchor, HOME_NAV } from './HomeHeader'
import { usePublicLang } from './PubChrome'
import shDash from './shots/dash.webp'
import shSig from './shots/sig.webp'
import shCh from './shots/ch.webp'
import shPro from './shots/pro.webp'
import shTrade from './shots/trade.webp'
import shCal from './shots/cal.webp'
import shStrat from './shots/strat.webp'
import mDash from './shots/m-dash.webp'
import mSig from './shots/m-sig.webp'
import mCh from './shots/m-ch.webp'
import mPro from './shots/m-pro.webp'
import mTrade from './shots/m-trade.webp'
import mCal from './shots/m-cal.webp'
import mStrat from './shots/m-strat.webp'
import { markUpgradeIntent } from '../../utils/upgradeContact'

const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')

/** 进到视口就加 dsh-in（一次性），给入场动画用 / one-shot dsh-in when the section scrolls in */
function useSeen<T extends HTMLElement>(onSeen?: () => void) {
  const ref = useRef<T>(null)
  const [seen, setSeen] = useState(false)
  const cb = useRef(onSeen)
  cb.current = onSeen
  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (!('IntersectionObserver' in window)) { setSeen(true); cb.current?.(); return }
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) { setSeen(true); cb.current?.(); io.disconnect() } }, { rootMargin: '0px 0px -18% 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [])
  return [ref, seen] as const
}

/* ───────── 功能总览：一扇窗，七页真实界面 / features: one window, seven real screens ───────── */
const TABS = [
  { k: 'dash', to: '/dashboard', s: shDash, m: mDash },
  { k: 'sig', to: '/app', s: shSig, m: mSig },
  { k: 'ch', to: '/charts', s: shCh, m: mCh },
  { k: 'pro', to: '/charts', s: shPro, m: mPro },
  { k: 'trade', to: '/orders', s: shTrade, m: mTrade },
  { k: 'cal', to: '/calendar', s: shCal, m: mCal },
  { k: 'strat', to: '/strategies', s: shStrat, m: mStrat },
] as const

function All() {
  const { t } = useTranslation()
  const [tab, setTab] = useState<string>('dash')
  const [all, setAll] = useState(false)
  const [ref, seen] = useSeen<HTMLElement>(() => window.setTimeout(() => setAll(true), 900))
  const sc = useRef<HTMLDivElement>(null)
  const cur = TABS.find((x) => x.k === tab) ?? TABS[0]
  const show = (k: string, focus?: boolean) => {
    setTab(k)
    const b = sc.current?.querySelector<HTMLButtonElement>(`[data-tab="${k}"]`)
    if (!b || !sc.current) return
    if (focus) b.focus()
    const box = sc.current
    if (box.scrollWidth > box.clientWidth) box.scrollTo({ left: b.offsetLeft - (box.clientWidth - b.offsetWidth) / 2, behavior: 'smooth' })
  }
  const onKey = (e: React.KeyboardEvent) => {
    const i = TABS.findIndex((x) => x.k === tab)
    const n = e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : e.key === 'ArrowRight' ? (i + 1) % TABS.length : e.key === 'ArrowLeft' ? (i - 1 + TABS.length) % TABS.length : -1
    if (n < 0) return
    e.preventDefault()
    show(TABS[n].k, true)
  }
  const src = (k: string, u: string) => (k === tab || all ? u : undefined)
  return (
    <section className={cls('dsh-hm-s', seen && 'dsh-in')} id="all" ref={ref}>
      <div className="dsh-hm-g">
        <h2><Split text={t('msc2.pub.hm.all')} /></h2>
        <div className="dsh-hal-h">
          <div className="dsh-hal-sc" ref={sc}>
            <div className="dsh-hal-bar gl" role="tablist" aria-label={t('msc2.pub.hm.all')} onKeyDown={onKey}>
              {TABS.map((x) => (
                <button key={x.k} type="button" role="tab" id={`dsh-hal-${x.k}`} data-tab={x.k} aria-controls="dsh-hal-w" aria-selected={x.k === tab} tabIndex={x.k === tab ? 0 : -1} onClick={() => show(x.k)}>
                  {t(`msc2.pub.hm.tabs.${x.k}.n`)}
                </button>
              ))}
            </div>
          </div>
          <p>{t(`msc2.pub.hm.tabs.${tab}.p`)}</p>
        </div>
        <div className="dsh-hal-w" id="dsh-hal-w" role="tabpanel" aria-labelledby={`dsh-hal-${tab}`}>
          <Link className="dsh-hal-win" to={cur.to} aria-label={t(`msc2.pub.hm.tabs.${tab}.n`)}>
            {TABS.map((x) => <img key={x.k} className={cls(x.k === tab && 'dsh-on')} src={src(x.k, x.s)} alt="" decoding="async" />)}
          </Link>
          <div className="dsh-hal-ph"><div>
            {TABS.map((x) => <img key={x.k} className={cls(x.k === tab && 'dsh-on')} src={src(x.k, x.m)} alt="" decoding="async" />)}
          </div></div>
        </div>
      </div>
    </section>
  )
}

/* ───────── 下单之前，先看数据（示意，演示数字）/ data illustrations (demo figures) ───────── */
const HRS = [41, 38, 44, 47, 43, 46, 49, 52, 55, 51, 48, 53, 57, 66, 71, 69, 63, 54, 50, 47, 45, 42, 40, 39]
const EQ = [0, 1.2, 0.8, 2.1, 3.4, 2.6, 4.2, 5.1, 4.4, 6.3, 7.8, 7.1, 6.2, 8.4, 9.6, 11.2, 10.1, 12.4, 13.9, 13.0, 15.2, 16.8, 16.1, 18.4]
const FAN = [[4, 9, 13, 10, 15, 18], [6, 4, 8, 12, 9, 12], [3, 8, 6, 3, 7, 6], [-3, 2, -2, 4, 1, -5]]
const hh = (n: number) => `${String(n).padStart(2, '0')}:00`

function Fan({ d }: { d: number }) {
  return (
    <svg viewBox="0 0 100 50" preserveAspectRatio="none" aria-hidden="true">
      {FAN.map((p, i) => (
        <path key={i} className={i === 3 ? 'dsh-n' : d > 0 ? 'dsh-dn' : 'dsh-up'} vectorEffect="non-scaling-stroke"
          d={`M0 25${p.map((v, j) => `L${(((j + 1) * 100) / 6).toFixed(1)} ${(25 + v * d).toFixed(1)}`).join('')}`} />
      ))}
    </svg>
  )
}

// 这几张卡里的数字是写死的演示，卡上标一个小小的「示例」（页脚那句说明离得太远）
// These cards show hard-coded demo figures; each gets a small "Sample" label (the footer note is too far away)
function Sample() {
  const { t } = useTranslation()
  return <span className="v2r-demo">{t('msc2.pub.hm.sample')}</span>
}

function Data() {
  const { t } = useTranslation()
  const [ref, seen] = useSeen<HTMLElement>()
  const [hour, setHour] = useState<number | null>(null)
  const [left, setLeft] = useState(2 * 3600 + 14 * 60 + 9)
  useEffect(() => {
    if (!seen) return
    const id = window.setInterval(() => setLeft((v) => (v > 1 ? v - 1 : 8049)), 1000)
    return () => window.clearInterval(id)
  }, [seen])
  const cd = [left / 3600, (left / 60) % 60, left % 60].map((v) => String(Math.floor(v)).padStart(2, '0')).join(':')
  const P = EQ.map((v, i) => `${((i / 23) * 100).toFixed(2)} ${(48 - (v / 18.4) * 44).toFixed(2)}`).join('L')
  const fac = ['trend', 'tech', 'senti', 'fund'] as const
  return (
    <section className={cls('dsh-hm-s', seen && 'dsh-in')} id="data" ref={ref}>
      <div className="dsh-hm-g">
        <h2><Split text={t('msc2.pub.hm.data')} /></h2>
        <div className="dsh-hdt">
          <article className="dsh-hdt-c dsh-a">
            <h3>{t('msc2.pub.hm.d1.t')}<Sample /></h3>
            <div className="dsh-hd1-h"><SymbolLogo symbol="XAUUSD" size={36} /><b>XAUUSD</b><span className="dsh-hf-s">{t('msc2.pub.hm.d1.v')}</span></div>
            <ul className="dsh-hd1">
              {fac.map((f) => <li key={f}><span>{t(`msc2.pub.hm.fac.${f}`)}</span><i /><b>{t(`msc2.pub.hm.fac.${f}V`)}</b></li>)}
            </ul>
          </article>
          <article className="dsh-hdt-c dsh-b">
            <h3>{t('msc2.pub.hm.d2.t')}<Sample /></h3>
            <div className="dsh-hd2-h">
              <p>
                <b className="num">{hour == null ? 67 : HRS[hour]}%</b>
                {hour == null
                  ? <span>{t('msc2.pub.hm.d2.b')} <i className="num">13:00–17:00</i></span>
                  : <span><i className="num">{hh(hour)}–{hh(hour + 1)}</i></span>}
              </p>
              <small>{t('msc2.pub.hm.d2.s')}</small>
            </div>
            <div className={cls('dsh-hd2', hour != null && 'dsh-is-at')} role="img" aria-label={`${t('msc2.pub.hm.d2.b')} 13:00–17:00`} onPointerLeave={() => setHour(null)}>
              {HRS.map((v, i) => (
                <span key={i} className={cls(v >= 62 && 'dsh-top', hour === i && 'dsh-at')} onPointerEnter={() => setHour(i)} onClick={() => setHour(i)}>
                  <i style={{ height: `${(((v - 25) / 48) * 100).toFixed(1)}%` }} />
                </span>
              ))}
            </div>
            <div className="dsh-hd2-x num" aria-hidden="true"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>
          </article>
          <article className="dsh-hdt-c dsh-c">
            <h3>{t('msc2.pub.hm.d3.t')}<Sample /></h3>
            <div className="dsh-hd3-h">
              <div><b>{t('msc2.pub.hm.d3.e')}</b><small>{t('msc2.pub.hm.d3.fc')} 3.1% · {t('msc2.pub.hm.d3.pv')} 3.0%</small></div>
              <p className="num"><b>{cd}</b><small>{t('msc2.pub.hm.d3.left')}</small></p>
            </div>
            <ul className="dsh-hd3">
              <li><span>{t('msc2.pub.hm.d3.up')}</span><Fan d={1} /><b>{t('msc2.pub.hm.d3.upV')}</b></li>
              <li><span>{t('msc2.pub.hm.d3.dn')}</span><Fan d={-1} /><b>{t('msc2.pub.hm.d3.dnV')}</b></li>
            </ul>
          </article>
          <article className="dsh-hdt-c dsh-d">
            <h3>{t('msc2.pub.hm.d4.t')}<Sample /></h3>
            <div className="dsh-hd4"><span>{t('msc2.pub.hm.d4.a')}</span><em>{t('msc2.pub.hm.d4.and')}</em><span>{t('msc2.pub.hm.d4.b')}</span></div>
            <svg className="dsh-hd4-g" viewBox="0 0 100 50" preserveAspectRatio="none" aria-hidden="true">
              <path className="dsh-f" d={`M${P}L100 50L0 50Z`} />
              <path className="dsh-l" d={`M${P}`} vectorEffect="non-scaling-stroke" />
            </svg>
            <dl className="dsh-hd4-n">
              <div><dt>{t('msc2.pub.hm.d4.rate')}</dt><dd className="num">58.3%</dd></div>
              <div><dt>{t('msc2.pub.hm.d4.n')}</dt><dd className="num">214</dd></div>
              <div><dt>{t('msc2.pub.hm.d4.dd')}</dt><dd className="num dsh-is-down">−6.2%</dd></div>
            </dl>
          </article>
        </div>
      </div>
    </section>
  )
}

/* ───────── 竞技场 / arena ───────── */
const LEVELS = ['novice', 'junior', 'elite', 'senior', 'chief', 'legend'] as const
const ROWS = [
  { n: '一杯美式', v: 18.42, b: 'regular', tier: 2 },
  { n: 'Kelvin_FX', v: 14.07, b: 'arena', tier: 3 },
  { n: '晚点平仓', v: 11.85, b: 'evergreen', tier: 1 },
]
interface Comp { id: string; name: string; prizeNote: string | null; participants: number | null }

function useFeatured(): Comp | null {
  const [c, setC] = useState<Comp | null>(null)
  useEffect(() => {
    let alive = true
    publicCompetitionApi.featured()
      .then((f) => (f.id ? publicCompetitionApi.detail(f.id) : null))
      .then((d) => { if (alive && d) setC({ id: d.id, name: d.name, prizeNote: d.prizeNote ?? null, participants: d.participants ?? null }) })
      .catch(() => {})
    return () => { alive = false }
  }, [])
  return c
}

function Arena() {
  const { t } = useTranslation()
  const [ref, seen] = useSeen<HTMLElement>()
  const comp = useFeatured()
  const compBody = (
    <>
      <span>
        <b>{comp ? comp.name : t('msc2.pub.hm.comp')}</b>
        <small>
          {comp ? comp.prizeNote || t('msc2.pub.hm.compP') : t('msc2.pub.hm.compP')}
          {comp && comp.participants != null && comp.participants > 0 && <> · {t('msc2.pub.hm.compN', { n: comp.participants })}</>}
        </small>
      </span>
      {comp && <span className="dsh-har-g">{t('msc2.pub.hm.compGo')}<Ic n="right" /></span>}
    </>
  )
  return (
    <section className={cls('dsh-hm-s', seen && 'dsh-in')} id="arena" ref={ref}>
      <div className="dsh-hm-g">
        <div className="dsh-har-h"><h2><Split text={t('msc2.pub.hm.arena')} /></h2><p>{t('msc2.pub.hm.arenaP')}</p></div>
        <div className="dsh-har">
          <article className="dsh-har-m">
            <div className="dsh-har-p" aria-hidden="true">
              <i />
              <span className="dsh-m2"><BadgeIcon id="veteran" tier={2} earned size={150} /></span>
              <span className="dsh-m1"><BadgeIcon id="arena" tier={3} earned size={236} /></span>
              <span className="dsh-m3"><BadgeIcon id="evergreen" tier={1} earned size={150} /></span>
            </div>
            <ol className="dsh-har-l">
              {LEVELS.map((l, i) => <li key={l} className={cls(i === 0 && 'dsh-on')}><i className="num">{i + 1}</i>{t(`gamification.levelShort.${l}`)}</li>)}
            </ol>
          </article>
          <article className="dsh-har-b">
            <h3>{t('msc2.pub.hm.board')}<Sample /><small>{t('msc2.pub.hm.boardP')}</small></h3>
            <ul>
              {ROWS.map((r, i) => (
                <li key={r.n}><i className="num">{i + 1}</i><BadgeIcon id={r.b} tier={r.tier} earned size={34} /><span>{r.n}</span><b className="num dsh-is-up">+{r.v.toFixed(2)}%</b></li>
              ))}
              <li className="dsh-me"><i /><em /><span>{t('msc2.pub.hm.me')}</span><b>{t('msc2.pub.hm.meV')}</b></li>
            </ul>
          </article>
          {comp
            ? <Link className="dsh-har-c" to={`/c/${encodeURIComponent(comp.id)}`}>{compBody}</Link>
            : <div className="dsh-har-c">{compBody}</div>}
        </div>
      </div>
    </section>
  )
}

/* ───────── 会员 / plans ───────── */
function usePlans() {
  const [p, setP] = useState<{ month: number | null; year: number | null; trial: boolean }>({ month: null, year: null, trial: false })
  const [invite, setInvite] = useState(false)
  useEffect(() => {
    let alive = true
    paymentApi.getPlans().then((r) => {
      if (!alive) return
      setP({ month: r.plans.find((x) => x.days === 30)?.price_usd ?? null, year: r.plans.find((x) => x.days >= 360)?.price_usd ?? null, trial: !!r.trial?.enabled })
    }).catch(() => {})
    const code = readRef()
    if (code) inviteApi.getOffer(code).then((r) => { if (alive && r.trialDays) setInvite(true) }).catch(() => {})
    return () => { alive = false }
  }, [])
  return { ...p, invite }
}

function Pro({ regTo }: { regTo: string }) {
  const { t, i18n } = useTranslation()
  const [ref, seen] = useSeen<HTMLElement>()
  const { month, year, trial, invite } = usePlans()
  const tr = trial || invite
  const free = ['freeF1', 'freeF2', 'freeF3', 'freeF4']
  const pro = ['proF1', 'proF2', 'proF3', 'proF4', 'proF5', 'proF6', 'proF7']
  const li = (ks: string[]) => <ul>{ks.map((k) => <li key={k}><Ic n="check" />{t(`msc2.pub.hm.${k}`)}</li>)}</ul>
  const save = month && year ? Math.round((1 - year / (month * 12)) * 100) : null
  const sep = i18n.language === 'zh' || i18n.language === 'ja' ? '。' : '. '
  return (
    <section className={cls('dsh-hm-s', seen && 'dsh-in')} id="pro" ref={ref}>
      <div className="dsh-hm-g">
        <div className="dsh-har-h"><h2><Split text={t('msc2.pub.hm.pro')} /></h2><p>{t('msc2.pub.hm.proP')}</p></div>
        <div className="dsh-hpr">
          <article className="dsh-hpr-f">
            <h3>{t('landing.prFreeName')}</h3>
            <p className="dsh-hpr-d">{t('msc2.pub.hm.freeT')}</p>
            <p className="dsh-hpr-n num">$0</p>
            {li(free)}
            <Link className="dsh-hm-b dsh-lg dsh-full" data-lq="pill" data-lq-live="" to={regTo}>{t('msc2.pub.pb.reg')}</Link>
          </article>
          <article className={cls('dsh-hpr-p', tr && 'dsh-gold')}>
            {tr && <p className="dsh-hpr-g">{invite ? t('msc2.pub.hm.bandI') : t('msc2.pub.hm.band')}</p>}
            <div className="dsh-hpr-in">
              <h3>{t('landing.prProName')}</h3>
              <p className="dsh-hpr-d">{t('msc2.pub.hm.proT')}</p>
              <p className="dsh-hpr-n num">
                {tr ? <>$0{month != null && <small>{t('msc2.pub.hm.was', { p: month })}</small>}</>
                  : month != null ? <>${month}<small>{t('msc2.pub.hm.per')}</small></> : '—'}
              </p>
              {li(pro)}
              {/* 有试用（或邀请送 PRO）时主按钮仍是注册；升级一律找客服，注册 / 登录后接着到客服页
                  With a trial on, signing up stays the main action; upgrading goes to support after sign-up / in */}
              {tr && <Link className="dsh-hm-b dsh-lg dsh-full" data-lq="pill" data-lq-tone="violet" data-lq-live="" to={regTo}>{t('msc2.pub.hm.cta')}</Link>}
              <Link className="dsh-hm-b dsh-lg dsh-full" data-lq="pill" data-lq-tone={tr ? undefined : 'violet'} data-lq-live="" to={regTo} onClick={markUpgradeIntent}>{t('nav.upgrade')}</Link>
            </div>
          </article>
        </div>
        <p className="dsh-hpr-nt">
          {year != null && save != null && save > 0 && <>{t('msc2.pub.hm.year', { y: year, s: save })}{sep}</>}
          {t('msc2.pub.hm.proNote')}
        </p>
      </div>
    </section>
  )
}

/* ───────── 常见问题 / FAQ ───────── */
function Faq() {
  const { t } = useTranslation()
  const lang = usePublicLang()
  const [open, setOpen] = useState(0)
  const [ref, seen] = useSeen<HTMLElement>()
  return (
    <section className={cls('dsh-hm-s dsh-hm-faq', seen && 'dsh-in')} id="faq" ref={ref}>
      <div className="dsh-hm-g">
        <div className="dsh-hfq">
          <div className="dsh-hfq-h">
            <h2>{t('msc2.pub.hm.faq')}</h2>
            <Link className="dsh-hfq-a" to={localePath(lang, '/faq')}>{t('msc2.pub.hm.faqAll')}<Ic n="right" /></Link>
          </div>
          <div className="dsh-hfq-l">
            {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n, i) => {
              const on = open === i
              return (
                <div key={n} className={cls('dsh-hfq-i', on && 'dsh-on')}>
                  <h3>
                    <button type="button" id={`dsh-hfq-b${i}`} aria-expanded={on} aria-controls={`dsh-hfq-${i}`} onClick={() => setOpen(on ? -1 : i)}>
                      {t(`msc2.pub.hm.qa${n}q`)}
                      <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M5 12h14" /><path className="dsh-v" d="M12 5v14" /></svg>
                    </button>
                  </h3>
                  <div className="dsh-hfq-b" id={`dsh-hfq-${i}`} role="region" aria-labelledby={`dsh-hfq-b${i}`} aria-hidden={!on}>
                    <div><p>{t(`msc2.pub.hm.qa${n}a`)}</p></div>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </section>
  )
}

/* ───────── 收尾 / closing ───────── */
export const HomeEnd = forwardRef<HTMLElement, { regTo: string }>(function HomeEnd({ regTo }, ref) {
  const { t } = useTranslation()
  return (
    <section className="dsh-hm-end" id="end" ref={ref}>
      <i className="dsh-hm-sh" />
      <div className="dsh-hm-g">
        <h2><span>{t('msc2.pub.hm.end1')}</span><span>{t('msc2.pub.hm.end2')}</span></h2>
        <p>{t('msc2.pub.hm.endP')}</p>
        <div className="dsh-fm-cta"><Link className="dsh-hm-b dsh-lg" data-lq="pill" data-lq-tone="violet" data-lq-live="" to={regTo}>{t('msc2.pub.pb.reg')}</Link></div>
      </div>
    </section>
  )
})

/* ───────── 页脚 / footer ───────── */
export function HomeFooter() {
  const { t } = useTranslation()
  const lang = usePublicLang()
  const year = useMemo(() => new Date().getFullYear(), [])
  return (
    <footer className="dsh-hm-foot">
      <div className="dsh-hm-g">
        <div className="dsh-hft">
          <div className="dsh-hft-b">
            <Anchor id="top" className="v2-brand"><Logo size={36} /><span>Signal Lab</span></Anchor>
            <SocialLinks className="dsh-hft-s" size={19} />
          </div>
          <nav aria-label={t('msc2.pub.hm.foot.go')}>
            <h3>{t('msc2.pub.hm.foot.go')}</h3>
            {HOME_NAV.map((n) => <Anchor key={n} id={n}>{t(`msc2.pub.hm.nav.${n}`)}</Anchor>)}
          </nav>
          <nav aria-label={t('msc2.pub.hm.foot.more')}>
            <h3>{t('msc2.pub.hm.foot.more')}</h3>
            <Link to="/c">{t('msc2.pub.hm.foot.comp')}</Link>
            <Link to={localePath(lang, '/faq')}>{t('msc2.pub.hm.foot.faqs')}</Link>
            {/* 客服邮箱由 SUPPORT_EMAIL 控制，留空就不出 / shown only when SUPPORT_EMAIL is set */}
            {SUPPORT_EMAIL && <a href={`mailto:${SUPPORT_EMAIL}`}>{t('msc2.pub.hm.foot.help')}</a>}
          </nav>
          <nav aria-label={t('msc2.pub.hm.foot.legal')}>
            <h3>{t('msc2.pub.hm.foot.legal')}</h3>
            {(['terms', 'privacy', 'risk'] as const).map((d) => <Link key={d} to={localePath(lang, `/${d}`)}>{t(`legal.${d}.title`)}</Link>)}
          </nav>
        </div>
        <p className="dsh-hft-r">{t('msc2.pub.hm.riskT')}</p>
        <p className="dsh-hft-c"><span>© {year} PRISMX · {t('landing.footerRights')}</span><span>{t('msc2.pub.hm.demo')}</span></p>
      </div>
    </footer>
  )
}

export function HomeSections({ regTo }: { regTo: string }) {
  return (
    <div className="dsh-hm-rest">
      <All />
      <Data />
      <Arena />
      <Pro regTo={regTo} />
      <Faq />
    </div>
  )
}

