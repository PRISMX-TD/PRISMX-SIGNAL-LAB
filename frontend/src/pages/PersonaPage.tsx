// 交易报告 + 交易人格：「交易」页（OrdersPage）的第五个页签，/persona 转到那里；/persona/client 是推荐官看直属客户。
// 2.0（样稿 03 页面样稿/交易.html 的交易报告页签）：
//   最上面是交易人格（components/persona/PersonaHero.tsx）——照原版的家族色舞台、插画、称号、点评、四个主轴和走向；
//   没解锁给解锁进度，只有模拟盘给开通实盘的钩子（有模拟盘预览人格就把它摆上来）；「16 种人格」弹窗收着图鉴和算法说明。
//   下面是月度报告（components/persona/Report2.tsx）：月份、净盈亏 + 评分 + 曲线、盈亏日历、分类报表、自动标签、
//   目标 / 纪律 / AI 点评，当月再加「最近」：周小结、和同类人比、每日亏损提醒。选了年份时换成年度报告（AnnualReport）。
//   「分享这个月」放在页签条右边的工具位（#dsh-tp-tools）。
// 数据、分享卡、目标、提醒、年度报告的读取与保存都和 1.0 一样，只换了版式。
//
// Trading report + persona, the fifth tab of the Orders page (/persona redirects there; /persona/client is an
// ambassador viewing a direct customer). 2.0 layout from the sample: the persona block on top (original family-tinted
// stage, art, title, roast, four axes and outlook; unlock progress when locked; a go-live hook for demo-only users),
// then the monthly report (or the annual one when a year is picked). "Share this month" sits in the tab bar's tool slot.
// Data, share cards, goals, the alert and annual reports load and save exactly as before; only the layout changed.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router-dom'
import { personaApi } from '../api/client'
import type { Persona, PersonaAnnual, PersonaFeatures, PersonaOverview, PersonaReport } from '../api/personaTypes'
import { localizeApiError } from '../api/utils'
import { useAuth } from '../store/auth'
import PageHead from '../components/shell/PageHead'
import ShareSheet, { type ShareSpec } from '../components/share/ShareSheet'
import { SkeletonLine } from '../components/ui/Skeleton'
import { readArtStyle, writeArtStyle, type ArtStyle } from '../components/persona/personaMeta'
import AnnualReport from '../components/persona/AnnualReport'
import { PersonaBook, PersonaHero, type HeroMode } from '../components/persona/PersonaHero'
import { AlertTile, MonthBar, Report2, monName } from '../components/persona/Report2'
import { monthLabel } from '../components/persona/fmt'
import '../components/persona/persona.css'

type ClientState = { email?: string; name?: string; annual?: number } | null

/** 前后一个月 / the month before or after */
const shift = (period: string, d: number) => {
  const [y, m] = period.split('-').map(Number)
  const x = new Date(Date.UTC(y, m - 1 + d, 1))
  return `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, '0')}`
}

export default function PersonaPage({ mode = 'self' }: { mode?: 'self' | 'client' }) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const location = useLocation()
  const client = mode === 'client' ? ((location.state as ClientState) ?? null) : null
  const clientEmail = client?.email ?? ''
  const [overview, setOverview] = useState<PersonaOverview | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [forbidden, setForbidden] = useState(false)
  const [period, setPeriod] = useState<string | null>(null)
  const [reports, setReports] = useState<Record<string, PersonaReport>>({})
  const [loadingMonth, setLoadingMonth] = useState(false)
  const [style, setStyle] = useState<ArtStyle>(readArtStyle)
  const [share, setShare] = useState<ShareSpec | null>(null)
  const [sharing, setSharing] = useState(false)
  // 年度报告：选中的年份（null = 在看月报）、已取回的各年报告。通知链接会带着年份进来（路由 state）。
  // Annual report: the year in view (null = monthly) and the fetched years; the notification link
  // arrives with the year in the router state.
  const { user } = useAuth()
  const isAdmin = user?.role === 'admin'
  const wantAnnual = mode === 'self' ? ((location.state as ClientState)?.annual ?? null) : null
  const [annualYear, setAnnualYear] = useState<number | null>(wantAnnual)
  const [annuals, setAnnuals] = useState<Record<number, PersonaAnnual | 'none'>>({})
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    if (mode === 'client' && !clientEmail) {
      navigate('/agent', { replace: true })
      return
    }
    let alive = true
    const p = mode === 'client' ? personaApi.client(clientEmail) : personaApi.me()
    p.then((o) => {
      if (!alive) return
      setOverview(o)
      if ((o.status === 'unlocked' || o.status === 'locked') && o.report) {
        setPeriod((cur) => cur ?? o.report!.period)
        setReports((m) => ({ ...m, [o.report!.period]: o.report! }))
      }
    }).catch((e: unknown) => {
      if (!alive) return
      const msg = e instanceof Error ? e.message : ''
      if (/403|beta|内测|权限/i.test(msg)) setForbidden(true)
      else setErr(e instanceof Error ? localizeApiError(e.message) : t('common.error'))
    })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, clientEmail, reloadKey])

  useEffect(() => {
    if (annualYear == null || annuals[annualYear] || mode !== 'self') return
    let alive = true
    const y = annualYear
    personaApi.annual(y)
      .then((r) => { if (alive) setAnnuals((m) => ({ ...m, [y]: r })) })
      .catch(() => { if (alive) setAnnuals((m) => ({ ...m, [y]: 'none' })) })
    return () => { alive = false }
  }, [annualYear, annuals, mode])

  const pickMonth = useCallback((p: string) => {
    setAnnualYear(null)
    setPeriod(p)
    if (reports[p]) return
    setLoadingMonth(true)
    const req = mode === 'client' ? personaApi.clientReport(clientEmail, p).then((r) => r.report) : personaApi.report(p)
    req.then((r) => setReports((m) => ({ ...m, [p]: r })))
      .catch((e: unknown) => setErr(e instanceof Error ? localizeApiError(e.message) : t('common.error')))
      .finally(() => setLoadingMonth(false))
  }, [reports, mode, clientEmail, t])

  const pickStyle = (s: ArtStyle) => {
    setStyle(s)
    writeArtStyle(s)
  }

  const persona = overview?.status === 'unlocked' ? overview.persona : null
  const report = period ? reports[period] : null
  const features: PersonaFeatures | undefined = overview?.features
  const annual = annualYear != null ? annuals[annualYear] : undefined
  // 月份那一排前面的年度入口：存好的年份；管理员多一个「今年」（预览到目前为止的）。
  // Year chips ahead of the months: archived years, plus the running year for admins (a live preview).
  const yearChips = useMemo(() => {
    if (mode !== 'self' || overview?.status === 'demo' || !overview) return []
    const ys = new Set<number>(overview.annuals ?? [])
    if (isAdmin) ys.add(new Date().getUTCFullYear())
    if (wantAnnual != null) ys.add(wantAnnual)
    return [...ys].sort((a, b) => b - a)
  }, [mode, overview, isAdmin, wantAnnual])

  // 改了目标之后重新取一遍（后端已清掉那 60 秒缓存）。/ Refetch after a goal change (the backend dropped its cache).
  const reload = useCallback(() => setReloadKey((k) => k + 1), [])

  const openShare = async (who?: Persona, tag?: string) => {
    const target = who ?? persona
    if (!target || sharing) return
    setSharing(true)
    try {
      const { buildPersonaCard } = await import('../components/persona/personaCard')
      const build = await buildPersonaCard(t, target, style, tag)
      setShare({ type: 'D', variants: [{ key: 'p', label: '', input: {} }], custom: { title: t('persona.share.title'), fileStem: 'persona', build } })
    } catch (e) {
      console.error('persona share card failed', e)
      setErr(t('share.failed'))
    } finally {
      setSharing(false)
    }
  }

  // 月报 / 年度报告分享卡：两种版式，显示金额或隐藏金额。/ Report share card with money shown or hidden.
  const openReportShare = async (kind: 'month' | 'year') => {
    if (sharing) return
    const src = kind === 'year' ? (annual && annual !== 'none' ? annual : null) : report
    if (!src) return
    setSharing(true)
    try {
      const { buildReportCard } = await import('../components/persona/reportCard')
      const build = await buildReportCard(t, {
        when: kind === 'year' ? String((src as PersonaAnnual).year) : monthLabel((src as PersonaReport).period, i18n.language),
        kind: t(kind === 'year' ? 'persona.card.annualKind' : 'persona.card.monthKind'),
        summary: src.summary,
        code: src.persona?.code ?? persona?.code ?? null,
        badges: kind === 'year' ? [] : (src as PersonaReport).badges,
        style,
      })
      setShare({
        type: 'D',
        variants: [{ key: 'show', label: t('persona.card.showMoney'), input: {} }, { key: 'hide', label: t('persona.card.hideMoney'), input: {} }],
        custom: { title: t(kind === 'year' ? 'persona.card.shareAnnual' : 'persona.card.shareMonth'), fileStem: kind === 'year' ? 'annual' : 'report', build },
      })
    } catch (e) {
      console.error('report share card failed', e)
      setErr(t('share.failed'))
    } finally {
      setSharing(false)
    }
  }

  const [book, setBook] = useState<{ from: HTMLElement | null; code: string } | null>(null)
  const [toolsEl, setToolsEl] = useState<HTMLElement | null>(null)
  useEffect(() => { setToolsEl(document.getElementById('dsh-tp-tools')) }, [])

  const head = mode === 'client' ? (
    <PageHead
      title={t('persona.client.title', { name: client?.name || clientEmail })}
      subtitle={t('persona.client.sub')}
      back={{ to: '/agent', label: t('persona.client.back') }}
    />
  ) : null
  // 客户页不在「交易」页里，自己带上 2.0 的根类名 / the client page is not inside the Orders page: bring the 2.0 root
  const root = mode === 'client' ? 'dsh dsh-tp dsh-rpw' : 'dsh-rpw'

  if (forbidden) {
    return <div className={root}>{head}<div className="dsh-tile dsh-tp-empty"><p>{t(mode === 'client' ? 'persona.client.forbidden' : 'persona.closed')}</p></div></div>
  }
  if (err && !overview) {
    return <div className={root}>{head}<div className="dsh-tile dsh-tp-empty" role="alert"><p>{err}</p></div></div>
  }
  if (!overview) {
    return (
      <div className={root} aria-busy="true">
        {head}
        <div className="dsh-ps dsh-is-skel"><SkeletonLine width="40%" /><SkeletonLine width="70%" /><SkeletonLine width="90%" /></div>
      </div>
    )
  }

  const self = mode === 'self'
  const months = overview.status === 'demo' ? [] : (overview.months ?? [])
  const live = overview.status !== 'demo' ? overview.report ?? null : null
  const preview = self && overview.preview ? overview.preview : null

  // 人格那一块是哪种样子 / which persona state to draw
  let heroMode: HeroMode = 'lock'
  let heroPersona: Persona | null = null
  if (overview.status === 'unlocked' && persona) { heroMode = 'ok'; heroPersona = persona }
  else if (preview?.unlocked) { heroMode = 'demo'; heroPersona = preview.persona }
  else if (overview.status === 'demo') heroMode = 'none'
  const cur = live?.period ?? new Date().toISOString().slice(0, 7)
  const was = live?.previousCode ?? live?.change?.from ?? null
  const heroProgress = overview.status === 'locked' ? overview.progress : preview && !preview.unlocked ? preview.progress : null

  const monthShare = self && annualYear == null && report && report.summary.trades > 0 ? (
    <button className="dsh-tbtn dsh-sm dsh-tp-up" type="button" aria-haspopup="dialog" disabled={sharing} onClick={() => void openReportShare('month')}>
      {sharing ? t('share.generating') : t('tr2.rp.share')}
    </button>
  ) : null

  const skel = <div className="dsh-tile dsh-rp-skel"><SkeletonLine width="30%" /><SkeletonLine width="60%" /><SkeletonLine width="80%" /></div>
  const bar = (note: ReactNode) => (
    <MonthBar months={months} years={yearChips} annualYear={annualYear} period={period} onPickMonth={pickMonth} onPickYear={setAnnualYear} note={note} />
  )
  const reportSection = overview.status === 'demo' || !months.length ? null : (
    <section className="dsh-rp-sec" aria-label={t('persona.report.title')}>
      {err && <p className="dsh-rp-err" role="alert">{err}</p>}
      {annualYear != null ? (
        <div className="dsh-rp">
          {bar(t('tr2.rp.annualNote', { y: annualYear }))}
          {annual === 'none' ? <div className="dsh-tile dsh-tp-empty"><p>{t('persona.annual.none')}</p></div>
            : annual ? <AnnualReport key={annual.year} rep={annual} style={style} canOpen={self} onShare={() => void openReportShare('year')} sharing={sharing} />
              : skel}
        </div>
      ) : loadingMonth && !report ? (
        <div className="dsh-rp">{bar(period ? monthLabel(period, i18n.language, 'long') : '')}{skel}</div>
      ) : report ? (
        <Report2 key={report.period} report={report} months={months} years={yearChips} annualYear={annualYear} onPickMonth={pickMonth} onPickYear={setAnnualYear}
          canOpen={self} features={persona ? features : features && { ...features, goals: false }} persona={persona}
          peers={overview.peers} alert={self ? overview.alert : null} onReload={reload} />
      ) : null}
    </section>
  )

  return (
    <div className={root}>
      {head}
      <PersonaHero
        mode={heroMode}
        persona={heroPersona}
        was={heroMode === 'ok' ? was : null}
        outlook={heroMode === 'ok' ? live?.outlook ?? null : null}
        months={[monName(shift(cur, -1), i18n.language), monName(cur, i18n.language), monName(shift(cur, 1), i18n.language)]}
        progress={heroProgress}
        style={style}
        onStyle={pickStyle}
        onShare={!self ? undefined : heroMode === 'ok' ? () => void openShare() : heroMode === 'demo' && heroPersona ? () => void openShare(heroPersona!, t('persona.preview.pill')) : undefined}
        sharing={sharing}
        client={!self}
        onBook={(from, code) => setBook({ from, code: code ?? heroPersona?.code ?? 'AGLZ' })}
      />
      {reportSection}
      {/* 还没下过实盘单也能设每日亏损提醒（1.0 在没解锁时也给）/ the alert is offered before any report too */}
      {!reportSection && self && overview.alert && overview.status !== 'demo' && (
        <div className="dsh-rp-3"><AlertTile alert={overview.alert} /></div>
      )}
      <PersonaBook open={!!book} from={book?.from ?? null} start={book?.code ?? 'AGLZ'} mine={persona?.code ?? null} style={style} onClose={() => setBook(null)} />
      {toolsEl && monthShare && createPortal(monthShare, toolsEl)}
      <ShareSheet spec={share} onClose={() => setShare(null)} />
    </div>
  )
}
