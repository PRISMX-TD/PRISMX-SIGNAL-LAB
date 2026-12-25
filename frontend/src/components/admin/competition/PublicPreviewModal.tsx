// 公开页预览：拿 /admin/competitions/{id}/public-preview（与公开接口同一份载荷，忽略总开关与
// public_view、不缓存），画的就是访客看到的那一页（ar2b/PublicComp2 的 PubView），整页按比例缩进弹窗。
// 目的是让管理员在打开总开关前验收「访客会看到什么」：匿名选手是否正确、开户链接是否对、有没有泄露账户号。
// 只看不点：里面的链接一律拦下，不跳转、不记报名意图、不打漏斗点。上面单独列出开户链接，可以点开核对。
// Public-page preview: the same payload as the public endpoint (switches ignored, uncached) drawn by the
// very view visitors get (PubView in ar2b/PublicComp2), scaled to fit the dialog, so admins can check what
// visitors will see before the global switch opens. Look, don't click: links inside are swallowed, so no
// navigation, no sign-up intent and no funnel events. The account link is listed above for checking.
import { Suspense, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import AdminSheet from '../AdminSheet'
import { SkeletonLine } from '../../ui/Skeleton'
import { adminApi } from '../../../api/client'
import { localizeApiError } from '../../../api/utils'
import { useNowTicker } from '../../../utils/competition/competitionTime'
import { lazyRetry } from '../../../utils/lazyRetry'
import { competitionOpenAccountUrl } from '../../../utils/openAccountLink'
import type { PublicCompetitionPayload } from '../../../api/types'
import './publicPreview.css'

const PubView = lazyRetry<{ c: PublicCompetitionPayload; nowMs: number; stale: boolean; ping: () => void }>(
  () => import('../../../pages/PublicCompetitionPage').then((m) => ({ default: m.PubView })),
  'PublicCompetitionPage',
)

const noop = () => {}

export default function PublicPreviewModal({ compId, onClose }: { compId: string; onClose: () => void }) {
  const { t } = useTranslation()
  const [data, setData] = useState<PublicCompetitionPayload | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    adminApi
      .competitionPublicPreview(compId)
      .then((d) => {
        if (alive) setData(d)
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? localizeApiError(err.message) : String(err))
      })
    return () => {
      alive = false
    }
  }, [compId])

  // 与公开页同一口径（比赛自己的开户链接，只挡非 http(s)），预览才与真实页面一致。
  // Same check as the public page (the competition's own URL, safeHttpUrl), so the preview matches.
  const href = competitionOpenAccountUrl(data?.openAccountUrl)
  const loading = (
    <div className="mt-4 space-y-2">
      <SkeletonLine height={16} />
      <SkeletonLine width="70%" height={14} />
      <SkeletonLine height={14} />
    </div>
  )

  return (
    <AdminSheet title={t('admin.competitionPromo.previewTitle')} onClose={onClose} widthClass="sm:w-[min(1120px,92vw)]">
      <p className="mt-1 text-xs text-neutral-500">{t('admin.competitionPromo.previewNote')}</p>
      {error && <p className="mt-3 text-sm text-down">{error}</p>}
      {!data && !error && loading}
      {data && (
        <>
          <p className="mt-3 text-xs">
            <span className="text-neutral-500">{t('admin.competitionPromo.openAccount')}：</span>
            {href ? (
              <a href={href} target="_blank" rel="noopener noreferrer" className="break-all text-prism-300 underline">
                {href}
              </a>
            ) : (
              <span className="text-warn">{t('admin.competitionPromo.notSet')}</span>
            )}
          </p>
          <Suspense fallback={loading}>
            <PageThumb c={data} />
          </Suspense>
        </>
      )}
    </AdminSheet>
  )
}

// 整页按「当前窗口的宽度」排版，再缩到弹窗里：版式跟着窗口宽度走（媒体查询），这样电脑上看到的就是电脑版、
// 手机上看到的就是手机版。用 zoom 不用 transform：高度跟着一起缩，不用自己量。
// The page is laid out at the window's width, then zoomed to fit: its layout follows media queries, so a
// desktop admin sees the desktop page and a phone sees the phone one. zoom rather than transform, because the
// height shrinks with it and needs no measuring.
function PageThumb({ c }: { c: PublicCompetitionPayload }) {
  const nowMs = useNowTicker()
  const box = useRef<HTMLDivElement>(null)
  const [fit, setFit] = useState<{ w: number; z: number } | null>(null)
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => {
      const w = document.documentElement.clientWidth
      if (w > 0) setFit({ w, z: el.clientWidth / w })
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])
  const swallow = (e: MouseEvent) => {
    if (!(e.target instanceof Element) || !e.target.closest('a')) return
    e.preventDefault()
    e.stopPropagation()
  }
  return (
    <div ref={box} className="adm-pc-thumb" onClickCapture={swallow} onAuxClickCapture={swallow}>
      {fit && (
        <div className="dsh dsh-ab dsh-pc" style={{ width: fit.w, zoom: fit.z }}>
          <div className="dsh-pc-main">
            <PubView c={c} nowMs={nowMs} stale={false} ping={noop} />
          </div>
        </div>
      )}
    </div>
  )
}
