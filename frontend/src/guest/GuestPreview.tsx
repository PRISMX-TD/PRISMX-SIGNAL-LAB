// 游客预览：未登录访客打开首页时，直接看到登录后的仪表盘（PRO 视角），而不是落地页。
//
// 2.0（样稿 03 页面样稿/首页预览.html）：外壳是登录后同一套 2.0 顶栏，面板是 2.0 仪表盘的卡片
// （components/msc2/GuestBoard，大部分直接复用 dash2），数据来自公开预览快照（StaticLiveProvider 喂进去）。
// 活跃信号的价位在服务端就被抹掉，前端只画一层磨砂锁；任何操作性点击都被 gate.ts 拦成注册的门
// （components/msc2/GuestGate）。由后台开关控制：关掉后首页回到原来的落地页（见 App.tsx 的 Home）。
// 原来的组件（GateModal、RecentResultsCard、styles/guest.css）留着没删。
//
// Guest preview: a logged-out visitor opening the home page sees the signed-in dashboard (PRO
// view) instead of the landing page. In 2.0 the shell is the signed-in 2.0 header and the board is
// the 2.0 dashboard tiles (components/msc2/GuestBoard, mostly dash2 reused), fed by the public
// preview snapshot through StaticLiveProvider. Active-signal prices are stripped server-side and
// only a frosted lock is drawn; every action click is caught by gate.ts and becomes the sign-up
// gate (components/msc2/GuestGate). An admin switch controls it — off, the home page goes back to
// the landing page (see Home in App.tsx). The old components are kept, not deleted.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { StaticLiveProvider } from '../store/live'
import type { Signal } from '../api/types'
import { parseTime } from '../api/utils'
import AuroraBackground from '../components/shell/AuroraBackground'
import CompetitionMarquee from '../components/competition/CompetitionMarquee'
import GuestBoard from '../components/msc2/GuestBoard'
import GuestGate, { rememberPointer } from '../components/msc2/GuestGate'
import { GuestDock, GuestFoot, GuestNewTip, GuestNudge, GuestTop } from '../components/msc2/GuestChrome'
import { DEMO_SIG_PREFIX, demoSignal } from '../components/msc2/GuestDemo'
import { useExitIntent, useGateCapture, type GateReason } from './gate'
import { markHomeView, releaseHomeHold, trackHome } from './homeMode'
import { useGuestAnalysis, useGuestCompetition, useGuestOffer, useGuestPreviewData } from './previewData'
import '../styles/guest.css'

const noop = () => {}
const NUDGE_AFTER_MS = 45_000

// onUnavailable：预览接口 404（开关其实已关，本地缓存还记着「预览」）→ 上层换回落地页。
// onUnavailable: the preview endpoint 404s (switch off, stale local cache) → back to landing.
export default function GuestPreview({ onUnavailable }: { onUnavailable?: () => void }) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const data = useGuestPreviewData(onUnavailable ?? noop)
  const analysis = useGuestAnalysis()
  const competition = useGuestCompetition(t('competition.pub.anon'))
  const offer = useGuestOffer()
  const [gate, setGate] = useState<GateReason | null>(null)
  const [gateSignal, setGateSignal] = useState<Signal | null>(null)
  const [nudge, setNudge] = useState(false)
  const [newSig, setNewSig] = useState<Signal | null>(null)
  const engaged = gate != null

  useEffect(() => {
    markHomeView('preview')
    releaseHomeHold()
  }, [])
  // 记下每次按下的位置，门从那里长出来 / remember each press so the gate grows from it
  useEffect(() => {
    document.addEventListener('pointerdown', rememberPointer, true)
    return () => document.removeEventListener('pointerdown', rememberPointer, true)
  }, [])

  const active = useMemo(() => data?.active ?? [], [data])
  const nextExpiry = useMemo(() => {
    const ts = active.map((s) => s.expireAt).filter((x): x is string => !!x).sort()
    return ts.find((x) => (parseTime(x)?.getTime() ?? 0) > Date.now()) ?? null
  }, [active])

  const openGate = useCallback((r: GateReason) => {
    // 门里那张小票在打开的那一刻定格：信号在门开着时过期也不会突然变空。
    // The gate's ticket is frozen at open time, so a signal expiring meanwhile doesn't blank it.
    // 演示信号（此刻没有活跃信号时信号卡上那条）也要有小票 / the demo signal gets its ticket too
    if (r.kind === 'trade') setGateSignal(active.find((s) => s.id === r.signalId) ?? (r.signalId.startsWith(DEMO_SIG_PREFIX) ? demoSignal(r.signalId.slice(DEMO_SIG_PREFIX.length), Date.now()) : null))
    setGate(r)
    setNudge(false)
    setNewSig(null)
    trackHome('preview', 'gate')
  }, [active])
  useGateCapture(openGate)
  useExitIntent(() => { if (!gate) openGate({ kind: 'exit' }) }, !!data)

  // 逛了一会儿还没点过任何东西：轻提示一次（不挡页面、可关）。
  // Browsed a while without clicking anything: one light, dismissible nudge.
  useEffect(() => {
    if (engaged) return
    const timer = window.setTimeout(() => setNudge(true), NUDGE_AFTER_MS)
    return () => window.clearTimeout(timer)
  }, [engaged])

  // 访问期间真的发出了新信号：右上角提示一下（真实事件，不是编的）。
  // A real new signal during the visit gets a corner tip.
  const [seen] = useState(() => new Set<string>())
  const [primed, setPrimed] = useState(false)
  useEffect(() => {
    if (!data) return
    const fresh = data.active.filter((s) => !seen.has(s.id))
    fresh.forEach((s) => seen.add(s.id))
    if (!primed) { setPrimed(true); return }
    if (fresh.length) setNewSig(fresh[0])
  }, [data, seen, primed])
  useEffect(() => {
    if (!newSig) return
    const timer = window.setTimeout(() => setNewSig(null), 8000)
    return () => window.clearTimeout(timer)
  }, [newSig])

  // 公开页（落地页、FAQ、条款）只有中英两套；ja/th/vi 去英文版，和 utils/publicLang.ts 的 legalLang 同一口径
  // Public pages exist in zh + en only; ja/th/vi go to English, same rule as legalLang in utils/publicLang.ts
  const en = !i18n.language.startsWith('zh')
  const intro = en ? '/en/intro' : '/intro'
  const goRegister = useCallback(() => { trackHome('preview', 'cta'); navigate('/login?mode=register') }, [navigate])
  const goLogin = useCallback(() => navigate('/login'), [navigate])
  const marquee = useMemo(() => (competition ? [competition] : []), [competition])

  const quotes = data?.quotes ?? EMPTY_QUOTES
  const trends = data?.trends ?? EMPTY_TRENDS
  const symbols = data?.symbols ?? EMPTY_SYMBOLS

  return (
    <StaticLiveProvider signals={active} trends={trends} activeSymbols={symbols} quotes={quotes}>
      <div className="relative flex min-h-screen supports-[min-height:100dvh]:min-h-[100dvh] flex-col dsh-gs-shell">
        <AuroraBackground />
        <GuestTop competition={competition} onRegister={goRegister} onLogin={goLogin} />

        <main id="main-content" tabIndex={-1} className="v2-wrap v2-main flex-1">
          <div className="dsh dsh-gs">
            {marquee.length > 0 && <div className="dsh-hints"><CompetitionMarquee items={marquee} /></div>}
            {/* 抬头：告诉访客「这是真的面板、只是价位藏起来了」，免得以为页面坏了。数字都是快照里的真数。
                The heading says "this is the real board, prices hidden", with two real counts from the snapshot. */}
            <div className="dsh-gs-h" data-guest-allow>
              <div>
                <h1>{t('msc2.guest.title')}</h1>
                <p>{t('msc2.guest.lead')}<a href={intro}>{t('guest.gate.learnMore')}</a></p>
              </div>
              {data && (
                <dl>
                  <div><dt>{t('msc2.guest.statLive')}</dt><dd className="num">{active.length}</dd></div>
                  <div><dt>{t('msc2.guest.statIssued', { h: data.recentStats.hours })}</dt><dd className="num">{data.recentStats.issued}</dd></div>
                </dl>
              )}
            </div>
            {data ? (
              <GuestBoard data={data} analysis={analysis.data} analysisLoading={analysis.loading} />
            ) : (
              <div className="flex min-h-[40vh] items-center justify-center" aria-busy="true">
                <div className="h-px w-40 overflow-hidden bg-white/10"><div className="h-full w-1/3 animate-shimmer bg-prism-400" /></div>
              </div>
            )}
            <GuestFoot en={en} />
          </div>
        </main>

        <div className="dsh">
          {/* 底部玻璃条：取代原来手机上的吸底条，电脑上也在。/ the glass dock, on every screen size */}
          {data && <GuestDock live={active.length} nextExpiry={nextExpiry} issued={{ n: data.recentStats.issued, h: data.recentStats.hours }} onRegister={goRegister} />}
          {newSig && !gate && <GuestNewTip signal={newSig} onClose={() => setNewSig(null)} />}
          {nudge && !newSig && !gate && <GuestNudge onClose={() => setNudge(false)} onRegister={goRegister} />}
        </div>

        {gate && (
          <GuestGate
            reason={gate}
            signal={gateSignal}
            nextExpiry={nextExpiry}
            activeCount={active.length}
            competition={competition}
            offer={offer}
            onClose={() => setGate(null)}
            onRegister={goRegister}
            onLogin={goLogin}
            onLearnMore={() => navigate(intro)}
            onCompetition={() => competition && navigate(`/c/${encodeURIComponent(competition.id)}`)}
          />
        )}
      </div>
    </StaticLiveProvider>
  )
}

const EMPTY_QUOTES = {}
const EMPTY_TRENDS = {}
const EMPTY_SYMBOLS: string[] = []
