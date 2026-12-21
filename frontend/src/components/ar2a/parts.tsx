// 等级勋章 2.0 里展台和「拿起来看」共用的几块：三档、动作按钮、背面刻字、两个小图标。
// Pieces shared by the showcase and the pick-up dialog: tiers, actions, engraving, two icons.
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { GamificationBadge } from '../../api/types'
import { fmtOwnerPct } from '../../api/utils'
import type { MedalBack } from './medalGL'
import { cls, dotDay, matWord, nextProg } from './shared'

export const FLIP = (
  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 12a7.5 7.5 0 0 1 12.8-5.3L19.5 9M19.5 4.5V9H15M19.5 12a7.5 7.5 0 0 1-12.8 5.3L4.5 15M4.5 19.5V15H9" /></svg>
)
// 排行榜「看背面」用的小转向箭头（样稿 TURN，16 格、15 像素）/ the leaderboard's small turn arrows (sample TURN)
export const TURN = (
  <svg className="dsh-turn" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 8a5.5 5.5 0 0 1 9.6-3.6M13.5 8a5.5 5.5 0 0 1-9.6 3.6M12.6 1.8v2.9H9.7M3.4 14.2v-2.9h2.9" /></svg>
)
export const DRAG = (
  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 9.5 4.5 12 8 14.5M16 9.5l3.5 2.5-3.5 2.5M5 12h14" /></svg>
)
export const SHARE = (
  <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 15V3.5M7.5 8 12 3.5 16.5 8M5 12.5V19a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 19v-6.5" /></svg>
)
const CHECK = (
  <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>
)

// 背面刻的字：勋章名、档位与日子、你的昵称、几个人有它。/ The engraving on the back.
export function engrave(t: TFunction, b: GamificationBadge, who: string | null, population?: number): MedalBack {
  const name = t(`gamification.badges.${b.id}.name`)
  if (!b.earned) return { name, line: t('gamification.notEarned'), who: who ?? '', foot: '' }
  const d = dotDay(b.awardedAt)
  return {
    name,
    line: matWord(t, b) + (d ? ' · ' + d : ''),
    who: who ?? '',
    foot: population != null ? t('gamification.detail.owners', { n: b.owners, pct: fmtOwnerPct(b.owners, population) }) : '',
  }
}

// 三档：每档条件、几个人到了这一档（这一档及以上）、下一档的进度；独立勋章写它的条件。
// Tiers: each condition, holders at that tier or above, progress for the next; standalone badges show their condition.
export function Tiers({ b }: { b: GamificationBadge }) {
  const { t } = useTranslation()
  if (b.maxTier <= 0) return <p className="dsh-xq-d">{t(`gamification.badges.${b.id}.desc`)}</p>
  const p = nextProg(b)
  return (
    <ol className="dsh-xq-t">
      {[1, 2, 3].map((n) => {
        const on = b.tier >= n
        const nx = n === b.tier + 1
        const own = (b.tierOwners ?? []).slice(n - 1).reduce((a, v) => a + v, 0)
        const unit = p ? t(`gamification.progressUnit.${p.unit}`, { defaultValue: '' }) : ''
        return (
          <li key={n} className={cls(on && 'dsh-on', nx && 'dsh-nx')}>
            <b className={`dsh-t${n}`}>{t(`gamification.tier.${n}`)}</b>
            <span>
              {t(`gamification.badges.${b.id}.tiers.${n}`)}
              {nx && p && (
                <span className="dsh-vc-p num" role="progressbar" aria-valuemin={0} aria-valuemax={p.target} aria-valuenow={Math.min(p.value, p.target)}>
                  <i style={{ ['--f' as string]: `${(Math.min(1, p.value / p.target) * 100).toFixed(1)}%` }} />
                  <span>{p.value} / {p.target} {unit}</span>
                </span>
              )}
            </span>
            <em className="num">{on && CHECK}{t('gamification.detail.tierOwners', { n: own })}</em>
          </li>
        )
      })}
    </ol>
  )
}

// 戴、取下、设为默认、分享；没拿到的写「达成后自动发放」。/ Wear, take off, set default, share.
export function Acts({ b, worn, busy, onWear, onDefault, onShare }: {
  b: GamificationBadge
  worn: string[]
  busy: boolean
  onWear: () => void
  onDefault: () => void
  onShare: () => void
}) {
  const { t } = useTranslation()
  if (!b.earned) {
    return <p className="dsh-xq-n">{b.shelf === 'limited' ? t('gamification.shelf.limitedHint') : t('ar2a.act.auto')}</p>
  }
  const w = worn.indexOf(b.id)
  return (
    <>
      <div className="dsh-xq-a">
        <button className={cls('dsh-xq-b', w < 0 && 'dsh-is-go')} type="button" disabled={busy} onClick={onWear}>
          {w >= 0 ? t('gamification.unequip') : t('gamification.equip')}
        </button>
        {w > 0 && <button className="dsh-xq-b" type="button" disabled={busy} onClick={onDefault}>{t('gamification.equipSlots.setDefault')}</button>}
        <button className="dsh-xq-b" type="button" aria-haspopup="dialog" onClick={onShare}>{SHARE}{t('share.button')}</button>
      </div>
      <p className="dsh-xq-n">{w === 0 ? t('ar2a.act.noteDefault') : w > 0 ? t('ar2a.act.noteWorn', { n: w + 1 }) : t('ar2a.act.wearHint')}</p>
    </>
  )
}
