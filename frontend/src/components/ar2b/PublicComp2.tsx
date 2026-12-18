// 2.0 比赛公开页（样稿 比赛公开页.html，assets/pcomp.js）：不用登录，从群里、海报上点进来的人看到的就是它。
// 第一屏只有三样：这是什么比赛、还剩多久、怎么参加；右边是领奖台（开赛后站着前三名）。
// 往下：时间线、榜单（开赛前换成规则）、四步参赛 / 奖品 / 规则、风险提示；手机上第一屏的按钮滚出去后底部浮出报名条。
// 取数、轮询、打点、报名意图都还在 pages/PublicCompetitionPage.tsx，这里只管画。
//
// The 2.0 public competition page: what it is, how long is left and how to join on the first screen, with the
// podium on the right; then the timeline, the board (rules before the start), steps / prize / rules and the
// risk note; on phones a sign-up bar floats up once the hero button scrolls away. Data, polling, events and the
// sign-up intent stay in pages/PublicCompetitionPage.tsx; this file only draws.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import type { AppLang } from '../../i18n'
import { localePath } from '../../seo/meta'
import { API_BASE, readRefs } from '../../api/client'
import type { PublicCompetition } from '../../api/types'
import { fmtDate, fmtDay, fmtStamp, fmtUsd, parseTime } from '../../api/utils'
import { storeCompIntent } from '../../utils/compIntent'
import { competitionOpenAccountUrl, publicOpenAccountHref } from '../../utils/openAccountLink'
import { isInAppBrowser } from '../../utils/inAppBrowser'
import { legalLang } from '../../utils/publicLang'
import { publicCta, publicLadderRows } from '../../utils/publicCompetition'
import { fundsRule } from '../../utils/compPrep'
import { EMPTY } from '../../utils/format'
import Logo from '../Logo'
import LanguageMenu from '../LanguageMenu'
import RankCoin from '../badges/RankCoin'
import { badgeOf } from '../competition/ScoreText'
import CompetitionDesc from '../competition/CompetitionDesc'
import { CdCells, DAY_MS, PhaseLine, cdAria, cls, fmtScorePct, scoreTone, useSecond } from './parts'

type Ping = () => void

// ───────── 外壳：轻页头 + 页脚 / shell: light header and footer ─────────
export function PubShell({ lang, onLang, compId, children }: {
  lang: AppLang
  onLang: (l: AppLang) => void
  compId: string | null
  children: ReactNode
}) {
  const { t } = useTranslation()
  const inApp = isInAppBrowser()
  const legal = legalLang(lang)
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const on = () => setScrolled(window.pageYOffset > 8)
    on()
    window.addEventListener('scroll', on, { passive: true })
    return () => window.removeEventListener('scroll', on)
  }, [])
  const onRegister = () => {
    if (compId) storeCompIntent(compId)
  }
  return (
    <div className="dsh dsh-ab dsh-pc">
      <header className={cls('dsh-pc-top', scrolled && 'is-on')}>
        <div className="dsh-pc-ti">
          <Link to="/" className="dsh-pc-brand">
            <Logo size={28} />
            <span>Signal Lab</span>
          </Link>
          <div className="dsh-pc-tr">
            <LanguageMenu value={lang} onChoose={onLang} />
            <Link to="/login" className="dsh-pc-in">{t('landing.signIn')}</Link>
            <Link to="/login?mode=register" onClick={onRegister} className="dsh-pc-up">{t('competition.pub.signUp')}</Link>
          </div>
        </div>
      </header>
      <main className="dsh-pc-main">
        {inApp && <p className="dsh-pc-ia" role="note">{t('competition.pub.inAppHint')}</p>}
        {children}
      </main>
      <footer className="dsh-pc-foot">
        <div className="dsh-pc-fi">
          <nav>
            {(['terms', 'privacy', 'risk'] as const).map((d) => (
              <Link key={d} to={localePath(legal, `/${d}`)}>{t(`legal.${d}.title`)}</Link>
            ))}
          </nav>
          <p>© {new Date().getFullYear()} PRISMX · {t('landing.footerRights')}</p>
        </div>
      </footer>
    </div>
  )
}

// 一句话 + 按钮（找不到、加载失败、没有主推比赛）：上面一座灰掉的空领奖台
// One line plus buttons (not found, failed, no featured competition) under a greyed, empty podium
export function PubNotice({ text, children }: { text: string; children?: ReactNode }) {
  return (
    <section className="dsh-pc-0">
      <div className="dsh-pc-pd is-0" aria-hidden="true">
        {[2, 1, 3].map((k) => <div key={k} className={`dsh-pc-c p${k}`}><div className="dsh-pc-f"><i /></div></div>)}
      </div>
      <h1>{text}</h1>
      {children && <div className="dsh-pc-a">{children}</div>}
    </section>
  )
}

export function PubSkeleton() {
  return (
    <section className="dsh-pc-h is-ld" aria-busy="true">
      <div className="dsh-pc-w">
        <div className="dsh-pc-hl">
          <span className="dsh-pc-sk" style={{ width: 220, height: 30 }} />
          <span className="dsh-pc-sk" style={{ width: '80%', height: 74 }} />
          <span className="dsh-pc-sk" style={{ width: '64%', height: 24 }} />
          <span className="dsh-pc-sk" style={{ width: 200, height: 56, borderRadius: 28 }} />
        </div>
      </div>
    </section>
  )
}

const ms = (iso: string | null) => parseTime(iso)?.getTime() ?? null
const when = (iso: string | null) => (iso ? fmtStamp(parseTime(iso) ?? new Date(NaN), { clock: 'hm' }) : EMPTY)

// 倒计时：开赛前数开赛（报名还没开就数开放报名），进行中数结束，结束后数公布名次；自己每秒刷新。
// Countdown: before the start to the start (or to registration opening), while running to the end, after it to
// the results; re-renders itself each second.
function Clock({ c, t }: { c: PublicCompetition; t: TFunction }) {
  const now = useSecond()
  const starts = ms(c.startsAt)
  const ends = ms(c.endsAt)
  const regOpens = c.enrollment === 'signup' ? ms(c.regOpensAt) : null
  let at: number | null = null
  let label = ''
  if (c.status === 'settled') return null
  if (c.status === 'ended' || (ends != null && now >= ends)) {
    if (ends != null && now < ends + DAY_MS) { at = ends + DAY_MS; label = t('ar2b.c.toSettle') }
  } else if (starts != null && now < starts) {
    if (regOpens != null && now < regOpens) { at = regOpens; label = t('ar2b.p.toReg') } else { at = starts; label = t('competition.cd.toStart') }
  } else if (ends != null) { at = ends; label = t('competition.cd.toEnd') }
  if (at == null) return null
  const left = Math.max(0, at - now)
  return (
    <div className="dsh-pc-ck" role="timer" aria-label={cdAria(label, left, t)}>
      <small>{label}</small>
      <CdCells ms={left} t={t} />
    </div>
  )
}

// 领奖台：前三名站上去；还没人（开赛前、没人有名次）就写「虚位以待」。只有本场成绩，没有每个名次的奖品，所以台面不刻奖品。
// Podium: the top three stand on it; empty seats read "vacant". The payload has no per-place prizes, so none are engraved.
function Stand({ c, rows, t }: { c: PublicCompetition; rows: ReturnType<typeof publicLadderRows>; t: TFunction }) {
  const final = c.status === 'settled'
  const label = final ? t('ar2b.p.podFinal') : t('ar2b.p.podNow')
  return (
    <div className="dsh-pc-pd" role="group" aria-label={label}>
      {[2, 1, 3].map((k) => {
        const r = rows.find((x) => x.rank === k)
        return (
          <div key={k} className={`dsh-pc-c p${k}`}>
            <span className="dsh-pc-m" aria-hidden="true"><RankCoin rank={k} size={k === 1 ? 168 : k === 2 ? 128 : 116} /></span>
            <div className="dsh-pc-f">
              <i aria-hidden="true" />
              <small>{t(`ar2b.c.place${k}`)}</small>
              {r ? (
                <>
                  <b className={r.name === t('competition.pub.anon') ? 'is-an' : ''}>{r.name}</b>
                  <em className="num">{fmtScorePct(r.score)}</em>
                </>
              ) : <b className="is-an">{t(final ? 'ar2b.c.vacantFinal' : 'ar2b.c.vacant')}</b>}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function Rules({ c, t }: { c: PublicCompetition; t: TFunction }) {
  const r = fundsRule(c.gates)
  const funds = r.kind === 'exact'
    ? t('competition.pub.ruleExact', { usd: fmtUsd(r.usd) })
    : r.kind === 'range'
      ? t('competition.pub.ruleRange', { min: fmtUsd(r.min), max: fmtUsd(r.max) })
      : t('competition.pub.ruleMin', { min: fmtUsd(r.min) })
  return (
    <ul className="dsh-pc-ru">
      <li>{t('competition.pub.ruleViaApp')}</li>
      <li>{funds}</li>
      <li>{t('competition.pub.ruleNoPreTrade')}</li>
      <li>{t('competition.rules.scoringFrom')}</li>
      <li>{t('competition.pub.ruleMinTrades', { n: c.gates.minTrades })}</li>
      <li>{t('competition.rules.final')}</li>
    </ul>
  )
}

// 公开页主体。CTA 状态机（utils/publicCompetition.publicCta）照旧：
// join / notOpen → 四步说明 + 「注册并参赛」+（有本场开户链接时）「开模拟账户」新窗口；closed → 截止/已结束 +「下一场」或「注册 Signal Lab」。
// 「开模拟账户」指向后端跳转口（按访客最近的 ref 选代理或本场的开户链接，并记 open_account 漏斗）。
// The CTA state machine is unchanged: join / notOpen → four steps + sign-up + open-account (when the payload has
// a link) in a new tab; closed → closed/ended + the next competition or a plain sign-up. Open-account goes through
// the backend redirect, which picks the link and records the funnel step.
export function PubView({ c, nowMs, stale, ping }: { c: PublicCompetition; nowMs: number; stale: boolean; ping: Ping }) {
  const { t } = useTranslation()
  const [params] = useSearchParams()
  const [all, setAll] = useState(false)
  const [barOn, setBarOn] = useState(false)
  const heroCta = useRef<HTMLDivElement>(null)
  const cta = publicCta(c, nowMs)
  const openUrl = competitionOpenAccountUrl(c.openAccountUrl)
  const langQs = params.get('lang') ? `?lang=${encodeURIComponent(params.get('lang')!)}` : ''
  const onJoin = () => {
    storeCompIntent(c.id)
    ping()
  }
  const onOpenAccount = () => { storeCompIntent(c.id) }
  const rows = publicLadderRows(c.rows, t('competition.pub.anon'), (n) => t('competition.pub.sample', { n }))
  const starts = ms(c.startsAt)
  const pre = c.status === 'upcoming' || (starts != null && nowMs < starts && c.status !== 'ended' && c.status !== 'settled')
  const over = c.status === 'ended' || c.status === 'settled'
  const live = c.status === 'running' && !pre
  const join = cta.kind === 'join'
  const steps = cta.kind !== 'closed'
  const shown = all ? rows : rows.slice(0, 10)
  const anon = t('competition.pub.anon')

  // 第一屏的按钮滚出去之后，手机底部那一条才浮上来 / the phone bar floats up once the hero button scrolls away
  useEffect(() => {
    const el = heroCta.current
    if (!join || !el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver((e) => setBarOn(!e[0].isIntersecting), { rootMargin: '-70px 0px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [join])

  const actions = cta.kind === 'closed' ? (
    <>
      <p className="dsh-pc-no">{t(cta.reason === 'ended' ? 'competition.pub.ended' : 'competition.pub.closed')}</p>
      <div className="dsh-pc-a" ref={heroCta}>
        {cta.next ? (
          <Link to={`/c/${encodeURIComponent(cta.next)}${langQs}`} className="dsh-pc-go">{t('competition.pub.nextComp')}</Link>
        ) : (
          <Link to="/login?mode=register" className="dsh-pc-go" onClick={ping}>{t('competition.pub.joinPlatform')}</Link>
        )}
      </div>
    </>
  ) : (
    <>
      {cta.kind === 'notOpen' && (
        <p className="dsh-pc-no">{t('competition.pub.notOpen', { time: cta.opensAt ? fmtDate(cta.opensAt) : EMPTY })}</p>
      )}
      <div className="dsh-pc-a" ref={heroCta}>
        <Link to="/login?mode=register" className={cta.kind === 'join' ? 'dsh-pc-go' : 'dsh-tbtn dsh-pc-tb'} onClick={onJoin}>
          {t('competition.pub.ctaJoin')}
        </Link>
        <Link to="/login" className="dsh-pc-in" onClick={onJoin}>{t('competition.pub.ctaHaveAccount')}</Link>
      </div>
    </>
  )

  return (
    <>
      <section className="dsh-pc-h">
        <div className="dsh-pc-w">
          <div className="dsh-pc-hl">
            <p className="dsh-pc-bd">
              <span>{t('competition.pub.badge')}</span>
              {live && <em><i aria-hidden="true" />{t('competition.status.running')}</em>}
              {over && <em className="is-o">{t(c.status === 'settled' ? 'competition.status.settled' : 'competition.settling')}</em>}
            </p>
            <h1>{c.name}</h1>
            {c.description && <div className="dsh-pc-ds"><CompetitionDesc title={c.name} text={c.description} t={t} /></div>}
            <Clock c={c} t={t} />
            {actions}
            <p className="dsh-pc-jn num">
              <span>{t('competition.pub.participants', { n: c.participants })}</span>
              {c.enrollment === 'signup' && (
                <span>{t('competition.regWindow')} {c.regOpensAt ? fmtDay(c.regOpensAt) : EMPTY} – {c.regClosesAt ? fmtDay(c.regClosesAt) : EMPTY}</span>
              )}
            </p>
            {stale && <p className="dsh-pc-sl" role="status">{t('competition.pub.stale')}</p>}
          </div>
          <Stand c={c} rows={pre ? [] : rows} t={t} />
        </div>
      </section>

      <div className="dsh-pc-g">
        <div className="dsh-pc-tl"><PhaseLine c={c} nowMs={nowMs} t={t} /></div>
        {pre ? (
          <section className="dsh-pc-b" aria-label={t('competition.pub.rulesTitle')}>
            <h2>{t('competition.pub.rulesTitle')}</h2>
            <Rules c={c} t={t} />
          </section>
        ) : (
          <section className="dsh-pc-b" aria-label={over ? t('competition.finalBoard') : t('competition.liveBoard')}>
            <header>
              <h2>{over && c.status === 'settled' ? t('competition.finalBoard') : t('competition.liveBoard')}</h2>
              <p className="num">
                {c.snapshotAt ? t('competition.pub.snapshotAt', { time: fmtDate(c.snapshotAt) }) : t('ar2b.c.onBoard', { n: rows.length })}
              </p>
            </header>
            {rows.length === 0 ? (
              <p className="dsh-pc-em">{t('leaderboard.empty')}</p>
            ) : (
              <ol className="dsh-pc-rk">
                {shown.map((r) => (
                  <li key={r.key}>
                    <span className="num">{r.rank <= 3 ? <RankCoin rank={r.rank} size={34} /> : r.rank}</span>
                    <span className="dsh-pc-wh">
                      <b className={r.name === anon ? 'is-an' : ''}>{r.name}</b>
                      {badgeOf(r.badgeId, r.badgeTier)}
                    </span>
                    <small className="num">{r.sub}</small>
                    <em className={cls('num', scoreTone(c.metric, r.score))}>{fmtScorePct(r.score)}</em>
                  </li>
                ))}
              </ol>
            )}
            {rows.length > 10 && (
              <button type="button" className="dsh-pc-mo" aria-expanded={all} onClick={() => setAll((v) => !v)}>
                {all ? t('ar2b.p.less') : t('ar2b.p.all', { n: rows.length })}
              </button>
            )}
          </section>
        )}

        <aside className="dsh-pc-s">
          {steps && (
            <section>
              <h2>{t('competition.pub.stepsTitle')}</h2>
              <ol className="dsh-pc-st">
                {[1, 2, 3, 4].map((i) => (
                  <li key={i}>
                    <i className="num">{i}</i>
                    <div>
                      <b>{t(`competition.pub.step${i}`)}</b>
                      {i === 3 && openUrl && (
                        <>
                          <p>{t('competition.pub.openAccountHint')}</p>
                          <a href={publicOpenAccountHref(API_BASE, c.id, readRefs())} target="_blank" rel="noopener noreferrer"
                            className="dsh-tbtn dsh-pc-tb" onClick={onOpenAccount}>
                            {t('competition.pub.ctaOpenAccount')}
                            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <path d="M9 6H6.5A1.5 1.5 0 0 0 5 7.5v10A1.5 1.5 0 0 0 6.5 19h10a1.5 1.5 0 0 0 1.5-1.5V15M13 5h6v6M19 5l-8 8" />
                            </svg>
                          </a>
                        </>
                      )}
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          )}
          {c.prizeNote && (
            <section>
              <h2>{t('competition.prizeLabel')}</h2>
              <p className="dsh-pc-pz">{c.prizeNote}</p>
            </section>
          )}
          {!pre && (
            <section>
              <h2>{t('competition.pub.rulesTitle')}</h2>
              <Rules c={c} t={t} />
            </section>
          )}
        </aside>
        <p className="dsh-pc-rs">{t('competition.pub.risk')}</p>
      </div>

      {join && (
        <div className={cls('dsh-pc-fx', barOn && 'is-on')}>
          <span>
            <b>{c.name}</b>
            <small className="num">
              {pre ? `${t('ar2b.c.tl.start')} ${when(c.startsAt)}` : `${t('ar2b.p.regEnds')} ${when(c.regClosesAt)}`}
            </small>
          </span>
          <Link to="/login?mode=register" className="dsh-pc-go" onClick={onJoin} tabIndex={barOn ? 0 : -1}>{t('competition.pub.ctaJoin')}</Link>
        </div>
      )}
    </>
  )
}
