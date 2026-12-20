// 2.0 仪表盘的品种选择：主卡左上角的品种名就是一颗钮，点开从钮里长出一张玻璃面板，列出自选品种
// （品种、中文名、迷你走势、现价、今日涨跌），点一个就把它设成焦点品种（主卡、方向共振、信号、时段胜率一起换过去）。
// 以前这些品种是主卡上面横着的一排小牌（2026-12-20 按用户要求拿掉，改成在主卡里选）。
// 品种取用户的自选（偏好 markets.favorites），没有自选时用外汇 + 商品，和原来的仪表盘一样。
//
// The dashboard's symbol picker: the symbol name at the top left of the main card is a button that grows a
// glass panel listing the watchlist (symbol, name, sparkline, price, today's change); picking one makes it the
// focus symbol. These used to be a row of tiles above the main card (removed on 2026-12-20 at the user's
// request in favour of picking inside the card). Symbols come from the favourites, as on the old dashboard.
import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import { useGlobalQuote } from '../../store/live'
import { displaySymbol } from '../../api/utils'
import SymbolLogo from '../charts/pro/SymbolLogo'
import { calcDayChange, fmtPct, type useDayRefs } from '../charts/useDayChange'
import { digitsOf, fmtPrice } from './data'
import { GrowBody, PICK_GLASS, useGrow } from './Grow'
import { ShellIc } from './Shell'
import Ic from './Ic'

function sparkPath(vals: number[], w: number, h: number): string {
  if (vals.length < 2) return ''
  let lo = Infinity, hi = -Infinity
  for (const v of vals) { if (v < lo) lo = v; if (v > hi) hi = v }
  const span = hi - lo || 1
  return vals.map((v, i) => `${i ? 'L' : 'M'}${(i / (vals.length - 1) * w).toFixed(1)} ${(2 + (h - 4) * (1 - (v - lo) / span)).toFixed(1)}`).join('')
}

const Row = memo(function Row({ sym, spark, refs, on, onPick }: {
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
    <button className="dsh-pick-row" type="button" role="option" aria-selected={on} onClick={() => onPick(sym)}>
      <SymbolLogo symbol={sym} size={30} />
      <span className="dsh-chip-id"><b>{displaySymbol(sym)}</b>{name && <small>{name}</small>}</span>
      <svg className={`dsh-chip-spark ${up ? 'dsh-up' : 'dsh-down'}`} viewBox="0 0 72 30" preserveAspectRatio="none" aria-hidden="true">
        {spark && spark.length > 1 && <path d={sparkPath(spark, 72, 30)} />}
      </svg>
      <span className="dsh-pick-q">
        <span className="dsh-chip-px num">{fmtPrice(px, digitsOf(q, 2))}</span>
        <span className={`dsh-chip-chg num ${dc ? (dc.pct > 0 ? 'dsh-is-up' : dc.pct < 0 ? 'dsh-is-down' : '') : ''}`}>{dc ? fmtPct(dc.pct) : '—'}</span>
      </span>
    </button>
  )
})

// 主卡左上角：品种图标 + 代码 / 中文名（排版和原来一样）+ 右边一个小箭头提示可以点，整块可点，点开是自选品种面板
// The main card's top-left: logo + symbol / name laid out as before plus a small chevron hinting it is clickable; the whole block opens the watchlist panel
export default function FocusPicker({ symbol, symbols, sparks, refs, onPick }: {
  symbol: string
  symbols: string[]
  sparks: Record<string, number[]>
  refs: ReturnType<typeof useDayRefs>
  onPick: (s: string) => void
}) {
  const { t } = useTranslation()
  const pop = useGrow({ label: t('dash2.rail.title'), cls: 'v2-pp-lq', radius: 28, width: 380, ...PICK_GLASS })
  const name = t(`signals.symbolNames.${symbol}`, { defaultValue: '' })
  // 当前焦点不在自选里（从搜索选来的）也排进列表最前面，让人看得到自己选的是哪个
  // A focus outside the watchlist (picked via search) is listed first so the selection stays visible
  const list = symbols.includes(symbol) ? symbols : [symbol, ...symbols]
  return (
    <div className="dsh-fx-id">
      <button
        ref={pop.btn}
        type="button"
        className="dsh-fx-pick"
        onClick={pop.toggle}
        aria-haspopup="dialog"
        aria-expanded={pop.open}
        aria-label={t('dash2.rail.pick', { symbol: displaySymbol(symbol) })}
      >
        <SymbolLogo symbol={symbol} size={38} />
        <span className="dsh-fx-name"><b>{displaySymbol(symbol)}</b>{name && <small>{name}</small>}</span>
        <Ic n="chevd" className="dsh-fx-dn" />
      </button>
      <GrowBody g={pop}>
        <div className="v2-pp">
          <header className="v2-pp-head">
            <h2>{t('dash2.rail.title')}</h2>
            <button type="button" className="v2-pp-x" data-lq-live="" onClick={pop.close} aria-label={t('common.close')}><ShellIc n="x" /></button>
          </header>
          <div className="dsh-pick-list" role="listbox" aria-label={t('dash2.rail.label')}>
            {list.map((s) => (
              <Row key={s} sym={s} spark={sparks[s]} refs={refs} on={s === symbol} onPick={(v) => { onPick(v); pop.close() }} />
            ))}
          </div>
        </div>
      </GrowBody>
    </div>
  )
}
