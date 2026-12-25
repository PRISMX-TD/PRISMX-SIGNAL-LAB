// 「我的奖品」一行最左边的小图（样稿 arena-luck-v.js art）：会员写天数，礼品是一只礼盒，再来一次是回转箭头，
// 谢谢参与是一颗星；都是同一种暗色玻璃小方块。后台给奖品配了图片的，照旧显示那张图（PrizeArt）。
//
// The tile at the start of a My prizes row (sample art()): membership shows the days, a gift a gift box,
// retry a turn arrow, nothing a star, all on the same dark glass square. A prize with an admin-set
// image still shows that image (PrizeArt).
import type { CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import type { LuckyPrizeKind } from '../../api/luckyTypes'
import PrizeArt from '../lucky/PrizeArt'
import { cls } from './countdown'

const GIFT = (
  <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M9.5 21h29v16.5a3 3 0 0 1-3 3h-23a3 3 0 0 1-3-3Z" />
    <path d="M6.5 14.5h35V21h-35z" />
    <path d="M24 14.5v26" />
    <path d="M24 14.5c-2.6-6.2-11.2-7.6-11.2-2.6 0 3.4 6.6 2.6 11.2 2.6Zm0 0c2.6-6.2 11.2-7.6 11.2-2.6 0 3.4-6.6 2.6-11.2 2.6Z" />
  </svg>
)
const RETRY = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M19 12a7 7 0 1 1-2.2-5.1M19 4.5V8.5h-4" />
  </svg>
)
const STAR = (
  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M12 3c.6 4.4 1.6 5.4 6 6-4.4.6-5.4 1.6-6 6-.6-4.4-1.6-5.4-6-6 4.4-.6 5.4-1.6 6-6Z" transform="translate(0 1.5)" />
  </svg>
)

export default function PrizeTile({ kind, proDays, imageUrl, color, size, muted }: {
  kind: LuckyPrizeKind; proDays: number | null; imageUrl: string | null; color: string; size: number; muted?: boolean
}) {
  const { t } = useTranslation()
  if (imageUrl) return <PrizeArt kind={kind} color={color} imageUrl={imageUrl} size={size} muted={muted} />
  const style = { ['--z' as string]: `${size}px` } as CSSProperties
  if (kind === 'pro_days' && proDays != null) {
    return (
      <span className={cls('dsh-lz-a dsh-lz-a-pro', muted && 'is-muted')} style={style} aria-hidden="true">
        <b className="num">{proDays}</b><small>{t('ar2b.l.daysPro')}</small>
      </span>
    )
  }
  const k = kind === 'custom' ? 'gift' : kind === 'retry' ? 're' : 'no'
  return (
    <span className={cls('dsh-lz-a', `dsh-lz-a-${k}`, muted && 'is-muted')} style={style} aria-hidden="true">
      {kind === 'custom' ? GIFT : kind === 'retry' ? RETRY : STAR}
    </span>
  )
}
