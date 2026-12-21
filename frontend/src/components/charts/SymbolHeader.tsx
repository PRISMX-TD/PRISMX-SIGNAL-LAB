// 交易终端：报价头 / Trading terminal: quote header.
//
// 2.0（样稿 行情图表.html 的 .qh）：品种按钮（图标 + 代码 / 中文名 · 周期）· 自选星标 · 现价 涨跌额
// 涨跌幅 · 点差 / 日内高 / 日内低 · 「专业版终端」。手机上只留品种、星标和右边的价格 + 涨跌幅。
// 星标就是以前每一行行情上的那颗（自选），挪到这里和样稿一样。买卖价在右栏快速下单（手机在底部
// 买卖条）上，这里不再重复；行情状态（断线 / 延迟）写在底栏时区前的小灯上，这里悬停时也说明。
// The 2.0 quote header (the sample's .qh): symbol button, favourite star, price with change,
// spread / day range and the pro terminal entry. Phones keep the symbol, star and price. The
// star is the watchlist rows' favourite toggle, moved here as in the sample. Bid / ask live in
// the ticket (the trade bar on phones); the live state sits on the bottom bar's lamp.
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { displaySymbol } from '../../api/utils'
import SymbolLogo from './pro/SymbolLogo'
import { parseInterval } from './intervals'
import { EMPTY } from '../../utils/format'
import { useFavoriteSymbols } from '../signals/SymbolTabs'
import { calcDayChange, useDayRefs } from './useDayChange'
import { fmtPx, fmtSigned } from './v2/fmt'
import Ic from '../dash2/Ic'

export interface DayStats {
  high: number
  low: number
  // 相对当前 K 线窗口首根开盘价的涨跌幅（小数，如 0.0052 = +0.52%）。
  // Change vs. the first open in the current candle window (fraction).
  changePct: number
}

interface Props {
  symbol: string
  interval: string
  bid: number | null
  ask: number | null
  digits: number
  dayStats: DayStats | null
  // 无实时报价时的兜底价（最新收盘价）/ fallback price when no live quote (latest close)
  fallbackPrice: number
  stale: boolean
  // WebSocket 断线：报价停在最后一跳，价格变灰。/ WebSocket lost: quotes freeze; the price greys out.
  quotesDown?: boolean
  // 手机端点品种名打开行情抽屉 / mobile: tapping the symbol opens the watchlist
  onSymbolClick?: () => void
  // 「专业版终端」入口 / the pro terminal entry
  onPro?: () => void
  // 品种钮前面的一颗钮（2.0 宽屏收起行情栏后的「展开」）/ a button before the symbol (2.0: unfold the watchlist)
  lead?: ReactNode
}

// 大手 / 点位 / 末位：5 位价（1.16238）→ 1.16 · 23 · 8；3 位价（153.305）→ 153. · 30 · 5；
// 2 位价（4431.01）→ 4431. · 01，没有上标；更少位数不拆。（专业版还在用）
// Big figure / pips / last digit (still used by the pro terminal).
export function splitPrice(price: number | null, digits: number): { base: string; pip: string; sup: string } | null {
  if (price == null || !Number.isFinite(price)) return null
  const s = price.toFixed(digits)
  if (digits >= 3) return { base: s.slice(0, -3), pip: s.slice(-3, -1), sup: s.slice(-1) }
  if (digits === 2) return { base: s.slice(0, -2), pip: s.slice(-2), sup: '' }
  return { base: s, pip: '', sup: '' }
}

type TT = (k: string, o?: Record<string, unknown>) => string

// 周期的全称：15 分钟 / 1 小时 / 日线 / 周线 / the interval's long name
export function intervalName(code: string, t: TT): string {
  const p = parseInterval(code)
  if (!p) return code
  if (p.unit === 'min') return p.n % 60 === 0 ? t('chv2.tfHour', { n: p.n / 60 }) : t('chv2.tfMin', { n: p.n })
  const k = p.unit === 'D' ? 'Day' : p.unit === 'W' ? 'Week' : 'Month'
  return p.n === 1 ? t(`chv2.tf${k}1`) : t(`chv2.tf${k}`, { n: p.n })
}

export default function SymbolHeader({ symbol, interval, bid, ask, digits, dayStats, fallbackPrice, stale, quotesDown = false, onSymbolClick, onPro, lead }: Props) {
  const { t } = useTranslation()
  const tt: TT = (k, o) => String(t(k, o))
  const fav = useFavoriteSymbols()
  const refs = useDayRefs()
  // 点差按最小价位单位（point）计 / spread in points
  const spread = bid != null && ask != null && ask >= bid ? Math.round((ask - bid) * Math.pow(10, digits)) : null
  // 大字用买价 bid（MT5 惯例，K 线也按 bid 画），与图表最新价标签、下单 SELL 价一致。
  // The headline is the bid (MT5 convention), matching the chart's last-price label and the ticket's SELL price.
  const headline = bid ?? (fallbackPrice || null)
  // 涨跌对前一交易日收盘（与行情列表同一口径）；没有日参考时退回 K 线窗口的涨跌幅
  // Change vs the previous close (as in the watchlist); falls back to the candle window's change
  const day = calcDayChange(headline, refs[symbol])
  const pct = day ? day.pct : dayStats ? dayStats.changePct * 100 : null
  const tone = pct == null || Math.abs(pct) < 0.005 ? '' : pct > 0 ? 'dsh-is-up' : 'dsh-is-down'
  const pctText = pct == null ? EMPTY : `${pct >= 0.005 ? '+' : pct <= -0.005 ? '−' : ''}${Math.abs(pct).toFixed(2)}%`
  const isFav = fav.favSet.has(symbol)
  const name = symbol ? tt(`signals.symbolNames.${symbol}`, { defaultValue: displaySymbol(symbol) }) : ''
  const status = quotesDown ? tt('charts.quotesDown') : stale ? tt('charts.stale') : ''
  const favLabel = tt(isFav ? 'signals.symbolTabs.removeFav' : 'signals.symbolTabs.addFav', { symbol })
  return (
    <div className={`dsh-ch-qh ${quotesDown ? 'quotes-down' : ''}`}>
      {lead}
      <button type="button" className="dsh-ch-qh-sym" onClick={onSymbolClick} aria-label={tt('chv2.pickSymbol')} tabIndex={onSymbolClick ? 0 : -1}>
        <SymbolLogo symbol={symbol} size={34} className="sym-ava" />
        <span className="dsh-ch-qh-id">
          <b><span>{symbol || EMPTY}</span>{onSymbolClick && <Ic n="chevd" className="dsh-ch-dn" />}</b>
          <small>{symbol ? `${name} · ${intervalName(interval, tt)}` : ''}</small>
        </span>
      </button>
      {fav.enabled && symbol && (
        <button type="button" className="dsh-ch-qh-fav" aria-pressed={isFav} aria-label={favLabel} title={favLabel} onClick={() => fav.toggle(symbol)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3.8 2.5 5.1 5.6.8-4.05 3.95.95 5.6L12 16.6l-5 2.65.95-5.6L3.9 9.7l5.6-.8z" /></svg>
        </button>
      )}
      <div className="dsh-ch-qh-px" title={status || undefined}>
        <b className="num">{fmtPx(headline, digits)}</b>
        {day && <span className={`num dsh-ch-qh-abs ${tone}`}>{fmtSigned(day.chg, digits)}</span>}
        <span className={`num ${tone}`}>{pctText}</span>
      </div>
      <dl className="dsh-ch-qh-dl">
        <div className="dsh-ch-qh-spr"><dt>{t('charts.symhead.spread')}</dt><dd className="num">{spread == null ? EMPTY : spread}</dd></div>
        <div><dt>{t('charts.symhead.high')}</dt><dd className="num">{fmtPx(dayStats?.high, digits)}</dd></div>
        <div><dt>{t('charts.symhead.low')}</dt><dd className="num">{fmtPx(dayStats?.low, digits)}</dd></div>
      </dl>
      {onPro && (
        <button type="button" className="dsh-ch-qh-pro" onClick={onPro} title={tt('charts.pro.enterTip')}>
          {t('charts.pro.enter')}<Ic n="right" />
        </button>
      )}
    </div>
  )
}
