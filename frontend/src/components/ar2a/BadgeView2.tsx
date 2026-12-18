// 2.0「拿起来看」：点勋章墙上任何一枚弹出的大窗口（样稿 arena-bv.js 的 view3）。
// 左边勋章立体地拿在手里转、能翻到背面看刻字；右边是它的家族、三档（每档条件、几个人有、下一档的进度）、
// 戴上 / 取下 / 设为默认 / 分享。原来的详情层（BadgeDetailModal）里的东西都还在：拥有人数与比例、获得日期、
// 绝版截止、佩戴说明。
//
// 2.0 "pick it up" dialog from the badge wall (sample view3): the medal in 3D on the left (drag, flip to
// read the engraving), and on the right its family, the three tiers with holders and progress, and
// wear / take off / set default / share. Everything the old BadgeDetailModal showed is kept.
import { useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import type { GamificationBadge } from '../../api/types'
import { fmtOwnerPct } from '../../api/utils'
import { useDialogA11y } from '../../utils/useDialogA11y'
import { FAMILY_OF } from '../badges/medal'
import LimitedClosesLine from '../badges/LimitedClosesLine'
import ShareSheet, { type ShareSpec } from '../share/ShareSheet'
import { badgeCard } from '../share/cardData'
import Ic from '../dash2/Ic'
import Medal3D, { type Medal3DHandle } from './Medal3D'
import { medalSvg } from './art'
import { cls, dotDay, matKey, matWord, nearBadge } from './shared'
import { Acts, Tiers, FLIP, DRAG, engrave } from './parts'

export default function BadgeView2({ badge, all, population, worn, nickname, busy, msg, onWear, onDefault, onClose }: {
  badge: GamificationBadge
  all: GamificationBadge[]
  population: number
  worn: string[]
  nickname: string | null
  busy: boolean
  msg: string | null
  onWear: (b: GamificationBadge) => void
  onDefault: (b: GamificationBadge) => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const box = useRef<HTMLDivElement>(null)
  const medal = useRef<Medal3DHandle>(null)
  const titleId = useId()
  const [share, setShare] = useState<ShareSpec | null>(null)
  const [back, setBack] = useState(false)
  const [gl, setGl] = useState(false)
  useDialogA11y(box, onClose)
  const b = badge
  const name = t(`gamification.badges.${b.id}.name`)
  const svg = useMemo(() => medalSvg(b.id, b.tier, 300, b.earned), [b.id, b.tier, b.earned])
  const fam = FAMILY_OF(b.id)
  const near = !b.earned && nearBadge(all)?.id === b.id
  const meta = b.earned && b.awardedAt
    ? t('gamification.stage.awardedOn', { date: dotDay(b.awardedAt) })
    : near ? t('ar2a.hero.kNear') : t('ar2a.hero.notYet')

  return createPortal(
    <div className="dsh dsh-ara-scrim" onClick={onClose}>
      <div ref={box} className="dsh-ara-dlg dsh-xv3" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} onClick={(e) => e.stopPropagation()}>
        <button className="dsh-ara-x" type="button" aria-label={t('gamification.detail.close')} onClick={onClose}><Ic n="x" /></button>
        <div className="dsh-xv3-st">
          <Medal3D
            ref={medal}
            className="dsh-xv3-gl"
            flatClass="dsh-xg-flat"
            svg={svg}
            glKey={`${b.id}|${b.tier}|${b.earned ? 1 : 0}`}
            earned={b.earned}
            back={engrave(t, b, nickname, population)}
            floor
            intro
            label={t('ar2a.hero.stageAria', { name })}
            onTurn={setBack}
            onGl={setGl}
          />
          {gl && (
            <div className="dsh-xv3-bt">
              <button className="dsh-xd-flip" type="button" onClick={() => setBack(medal.current?.flip() ?? false)}>{FLIP}<span>{back ? t('ar2a.hero.unflip') : t('ar2a.hero.flip')}</span></button>
              <span className="dsh-xv3-h">{DRAG}{t('ar2a.hero.drag')}</span>
            </div>
          )}
        </div>
        <div className="dsh-xv3-i">
          <p className="dsh-xd-k">{t(`gamification.shelf.${b.shelf}`)} · {t(`gamification.family.${fam}`)} · {t(`gamification.shape.${fam}`)}</p>
          <h2 id={titleId}>{name}<span className={cls('dsh-m-tag', `dsh-m-${matKey(b)}`)}>{matWord(t, b)}</span></h2>
          <p className="dsh-xv3-m num">
            <span className={near ? 'dsh-xv3-near' : undefined}>{meta}</span><i />
            <span>{t('ar2a.view.owners', { n: b.owners, pct: fmtOwnerPct(b.owners, population) })}</span>
          </p>
          <Tiers b={b} />
          {b.shelf === 'limited' && <LimitedClosesLine closesAt={b.closesAt} as="p" className="dsh-xq-n" />}
          <Acts b={b} worn={worn} busy={busy}
            onWear={() => onWear(b)} onDefault={() => onDefault(b)}
            onShare={() => setShare({ type: 'B', variants: [{ key: b.id, label: '', input: { badge: badgeCard(t, b, population) } }] })} />
          {msg && <p className="dsh-xq-err" role="alert">{msg}</p>}
        </div>
      </div>
      <ShareSheet spec={share} onClose={() => setShare(null)} />
    </div>,
    document.body,
  )
}
