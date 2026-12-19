// 2.0 仪表盘的自选行情：一排小牌，每张写品种、中文名、迷你走势、现价、今日涨跌；
// 点一张就把它设成焦点品种（主卡、方向共振、信号、时段胜率一起换过去）。
// 品种取用户的自选（偏好 markets.favorites），没有自选时用外汇 + 商品，和原来的仪表盘一样。
//
// Watchlist rail: one tile per symbol with a sparkline, price and today's change; clicking one
// makes it the focus symbol. Symbols come from the user's favourites, as on the old dashboard.
import { memo, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { useGlobalQuote } from '../../store/live'
import { displaySymbol } from '../../api/utils'
import { calcDayChange, fmtPct, type useDayRefs } from '../charts/useDayChange'
import { digitsOf, fmtPrice } from './data'

function sparkPath(vals: number[], w: number, h: number): string {
  if (vals.length < 2) return ''
  let lo = Infinity, hi = -Infinity
  for (const v of vals) { if (v < lo) lo = v; if (v > hi) hi = v }
  const span = hi - lo || 1
  return vals.map((v, i) => `${i ? 'L' : 'M'}${(i / (vals.length - 1) * w).toFixed(1)} ${(2 + (h - 4) * (1 - (v - lo) / span)).toFixed(1)}`).join('')
}

const Tile = memo(function Tile({ sym, spark, refs, on, onPick }: {
  sym: string
  spark: number[] | undefined
  refs: ReturnType<typeof useDayRefs>
  on: boolean
  onPick: (s: string) => void
}) {
  const { t } = useTranslation()
  const q = useGlobalQuote(sym)
  const px = q?.bid ?? null
  const dc = calcDayChange(px, refs[sym])
  const up = dc ? dc.pct >= 0 : spark && spark.length > 1 ? spark[spark.length - 1] >= spark[0] : true
  const name = t(`signals.symbolNames.${sym}`, { defaultValue: '' })
  return (
    <button className="dsh-chip" type="button" aria-pressed={on} onClick={() => onPick(sym)}>
      <span className="dsh-chip-id"><b>{displaySymbol(sym)}</b>{name && <small>{name}</small>}</span>
      <svg className={`dsh-chip-spark ${up ? 'dsh-up' : 'dsh-down'}`} viewBox="0 0 72 30" preserveAspectRatio="none" aria-hidden="true">
        {spark && spark.length > 1 && <path d={sparkPath(spark, 72, 30)} />}
      </svg>
      <span className="dsh-chip-px num">{fmtPrice(px, digitsOf(q, 2))}</span>
      <span className={`dsh-chip-chg num ${dc ? (dc.pct > 0 ? 'dsh-is-up' : dc.pct < 0 ? 'dsh-is-down' : '') : ''}`}>{dc ? fmtPct(dc.pct) : '—'}</span>
    </button>
  )
})

export default function QuoteRail({ symbols, focus, sparks, refs, onPick }: {
  symbols: string[]
  focus: string | null
  sparks: Record<string, number[]>
  refs: ReturnType<typeof useDayRefs>
  onPick: (s: string) => void
}) {
  const { t } = useTranslation()
  if (!symbols.length) return null
  return (
    <nav
      className="dsh-rail"
      aria-label={t('dash2.rail.label')}
      style={{ '--rail-n': Math.min(symbols.length, 7) } as CSSProperties}
      data-dense={symbols.length >= 7 ? '' : undefined}
      data-more={symbols.length > 7 ? '' : undefined}
    >
      {symbols.map((s) => <Tile key={s} sym={s} spark={sparks[s]} refs={refs} on={s === focus} onPick={onPick} />)}
    </nav>
  )
}
