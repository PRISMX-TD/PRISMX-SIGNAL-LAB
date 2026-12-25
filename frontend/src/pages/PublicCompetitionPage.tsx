// 公开比赛页（设计 2026-10-08 §3.1/§4）：/c（主推比赛）与 /c/:compId，Protected 之外。
// · 已登录访客 → 直接去站内比赛页（/competitions?c=<id>）；/c 先取主推 id。
// · 未登录：轻量公开页头（logo、5 语切换、登录/注册）、「模拟账户比赛·虚拟资金」标、
//   倒计时/状态、奖品、参赛人数、规则（只算经 Signal Lab 下的单、资金门槛、报名前别交易）、
//   匿名化榜单、风险提示、法务页脚，以及按报名状态变化的 CTA。
// · 数据只走 api/publicCompetition（裸 fetch，不带 token）；名字是纯文本，不链到 /u/:id；
//   不 import useLive / Layout / ProfileLink——那些要登录态，也会把站内依赖拖进本 chunk。
// · 进行中且页面可见时每 60 秒刷新；404 → 不存在或未公开；429/5xx/断网 → 保留旧数据并提示稍后刷新。
// · 语言：?lang= → 浏览器语言 → en，用 syncLanguage（不写偏好）；切换只改 URL 的 ?lang=。
// Public competition page (spec §3.1/§4): /c (featured) and /c/:compId, outside Protected.
// Signed-in visitors go straight to /competitions?c=<id>. Logged out: light header (logo,
// 5-language switch, sign in/up), a "demo account · virtual funds" badge, clock/status,
// prize, participants, rules, an anonymised board, risk copy, legal footer and a CTA that
// follows the registration state. Data only via api/publicCompetition (bare fetch, no
// token); names are plain text; no useLive / Layout / ProfileLink. Polls every 60s while
// running and visible; 404 → not found; 429/5xx/network → keep data, "refresh later".
// Language: ?lang= → browser → en via syncLanguage (never persisted); switching edits ?lang=.
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, Navigate, useLocation, useParams, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useAuth } from '../store/auth'
import { syncLanguage, type AppLang } from '../i18n'
import { readRef } from '../api/client'
import { publicCompetitionApi } from '../api/publicCompetition'
import type { PublicCompetition } from '../api/types'
import { useNowTicker } from '../utils/competition/competitionTime'
import { usePollWhileVisible } from '../utils/hooks/usePollWhileVisible'
import { useDocumentTitle } from '../utils/hooks/useDocumentTitle'
import { storeCompIntent } from '../utils/competition/compIntent'
import { browserLangs, pickPublicLang } from '../utils/publicLang'
import { classifyPublicError, shouldSendView, type PublicLoadError } from '../utils/competition/publicCompetition'
// 2.0（2026-12-18，样稿 比赛公开页.html）：画面换成 components/ar2b/PublicComp2；原来的页头、信息栏、榜单、规则、CTA
// 的写法见 git 历史。取数、轮询、打点、报名意图仍在这个文件。
// 2.0: the markup moved to components/ar2b/PublicComp2 (the old header, side, board, rules and CTA are in git
// history). Fetching, polling, events and the sign-up intent stay here.
import { PubNotice as Notice, PubShell as PublicFrame, PubSkeleton, PubView } from '../components/ar2b/PublicComp2'

// 后台「预览公开页」也画这一份，从本页的 chunk 里取：公开页自己不用为此多拆一个文件、多发一个请求。
// The admin's page preview draws the same view, taken from this page's chunk so the public page itself
// isn't split into an extra file (one more request).
export { PubView }

const POLL_MS = 60_000
const refOrUndef = () => readRef() ?? undefined

// 语言跟着 URL 的 ?lang= 走（没有就按浏览器）；切换 = 改 ?lang=（replace，不进历史）。
// 只调 syncLanguage，绝不 setLanguage/setPref：访客的偏好由注册成功那一刻（Part D）决定。
// Language follows ?lang= (else the browser); switching rewrites ?lang= (replace). Only
// syncLanguage — never setLanguage / setPref; Part D persists it at signup.
function usePublicCompLang(enabled: boolean): [AppLang, (l: AppLang) => void] {
  const [params, setParams] = useSearchParams()
  const lang = pickPublicLang(params.toString(), browserLangs())
  useEffect(() => {
    if (enabled) void syncLanguage(lang)
  }, [enabled, lang])
  const choose = useCallback(
    (next: AppLang) => {
      setParams(
        (prev) => {
          const q = new URLSearchParams(prev)
          q.set('lang', next)
          return q
        },
        { replace: true },
      )
    },
    [setParams],
  )
  return [lang, choose]
}

export default function PublicCompetitionPage() {
  // 手改的链接可能是大写 UUID：统一小写再取数 / 打点 / 记意图（库里与缓存键都是小写）。
  // Hand-edited links may carry an uppercase UUID: lowercase before fetching / events / intent.
  const compId = useParams<{ compId?: string }>().compId?.toLowerCase()
  const { isAuthed } = useAuth()
  const [lang, chooseLang] = usePublicCompLang(!isAuthed)
  if (isAuthed) {
    return compId
      ? <Navigate to={`/competitions?c=${encodeURIComponent(compId)}`} replace />
      : <FeaturedRedirect authed />
  }
  return (
    <PublicFrame lang={lang} onLang={chooseLang} compId={compId ?? null}>
      {compId ? <CompetitionView key={compId} compId={compId} /> : <FeaturedRedirect authed={false} />}
    </PublicFrame>
  )
}

// /c：取主推比赛 id，跳到 /c/<id>（保留 ?ref= 与 ?lang=，CompIntentCapture 在那里记录意图）；
// 已登录则直接进站内比赛页。
// /c: fetch the featured id and go to /c/<id> (keeping ?ref= and ?lang=; CompIntentCapture
// records the intent there); signed-in visitors go straight to the in-app page.
function FeaturedRedirect({ authed }: { authed: boolean }) {
  const { t } = useTranslation()
  const { search } = useLocation()
  const [state, setState] = useState<{ id: string | null } | 'loading' | 'error'>('loading')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let alive = true
    setState('loading')
    publicCompetitionApi.featured().then(
      (r) => {
        if (alive) setState({ id: typeof r?.id === 'string' && r.id ? r.id : null })
      },
      () => {
        if (alive) setState('error')
      },
    )
    return () => {
      alive = false
    }
  }, [attempt])

  if (state === 'loading') return authed ? null : <PubSkeleton />
  if (authed) {
    const to = state !== 'error' && state.id ? `/competitions?c=${encodeURIComponent(state.id)}` : '/competitions'
    return <Navigate to={to} replace />
  }
  if (state === 'error') {
    return (
      <Notice text={t('competition.pub.loadError')}>
        <button type="button" className="dsh-tbtn dsh-pc-tb" onClick={() => setAttempt((n) => n + 1)}>{t('competition.pub.retry')}</button>
        <Link to="/" className="dsh-tbtn dsh-pc-tb">{t('competition.pub.notFoundHome')}</Link>
      </Notice>
    )
  }
  if (!state.id) {
    return (
      <Notice text={t('competition.pub.noFeatured')}>
        <Link to="/login?mode=register" className="dsh-pc-go dsh-lq-go">{t('competition.pub.joinPlatform')}</Link>
        <Link to="/" className="dsh-tbtn dsh-pc-tb">{t('competition.pub.notFoundHome')}</Link>
      </Notice>
    )
  }
  // Part D 约定：/c 的意图由本页在拿到 id 后自己记（未登录才会走到这里）。
  // Part D contract: for /c the page stores the intent itself once the id is known (logged out here).
  storeCompIntent(state.id)
  return <Navigate to={`/c/${encodeURIComponent(state.id)}${search}`} replace />
}

function CompetitionView({ compId }: { compId: string }) {
  const { t } = useTranslation()
  const nowMs = useNowTicker()
  const [data, setData] = useState<PublicCompetition | null>(null)
  const [error, setError] = useState<PublicLoadError | null>(null)
  const [loading, setLoading] = useState(true)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let alive = true
    setLoading(true)
    publicCompetitionApi
      .detail(compId)
      .then(
        (d) => {
          if (!alive) return
          setData(d)
          setError(null)
        },
        (e) => {
          if (alive) setError(classifyPublicError(e))
        },
      )
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [compId, attempt])

  // 只在进行中、页面可见时轮询（usePollWhileVisible：后台暂停、回前台立即补一次）。
  // Poll only while running and visible (usePollWhileVisible pauses in the background and catches up on return).
  usePollWhileVisible(
    (isCurrent) => {
      // 把 Promise 交回去：失败时 usePollWhileVisible 记下，回前台立刻重拉。
      // Hand the Promise back: on failure usePollWhileVisible retries on return to the foreground.
      return publicCompetitionApi.detail(compId).then(
        (d) => {
          if (!isCurrent()) return
          setData(d)
          setError(null)
        },
        (e) => {
          if (isCurrent()) setError(classifyPublicError(e))
          throw e
        },
      )
    },
    POLL_MS,
    [compId],
    { enabled: data?.status === 'running', immediate: false },
  )

  const viewed = useRef(false)
  useEffect(() => {
    if (!data || viewed.current) return
    viewed.current = true
    if (shouldSendView(compId)) void publicCompetitionApi.event({ compId, step: 'view', ref: refOrUndef() })
  }, [data, compId])

  useDocumentTitle(data ? t('competition.pub.docTitle', { name: data.name }) : 'Signal Lab', {
    // 卸载时还原（→ /login 等自己不设标题的页面不再挂着比赛名）。
    // Restore on unmount so /login etc. don't keep the competition name.
    restoreOnUnmount: true,
  })

  if (error === 'notFound') {
    return (
      <Notice text={t('competition.pub.notFound')}>
        <Link to="/" className="dsh-tbtn dsh-pc-tb">{t('competition.pub.notFoundHome')}</Link>
        {/* 未公开的比赛站内仍可看：给登录入口（登录后报名意图会送回这场）。
            A non-public competition is still visible in-app: offer login. */}
        <Link to="/login" className="dsh-pc-in">{t('msc2.pub.pb.login')}</Link>
      </Notice>
    )
  }
  if (!data) {
    return loading ? (
      <PubSkeleton />
    ) : (
      <Notice text={t('competition.pub.loadError')}>
        <button type="button" className="dsh-tbtn dsh-pc-tb" onClick={() => setAttempt((n) => n + 1)}>{t('competition.pub.retry')}</button>
        <Link to="/" className="dsh-tbtn dsh-pc-tb">{t('competition.pub.notFoundHome')}</Link>
      </Notice>
    )
  }

  return (
    <PubView c={data} nowMs={nowMs} stale={error === 'retry'}
      ping={() => void publicCompetitionApi.event({ compId: data.id, step: 'cta', ref: refOrUndef() })} />
  )
}
