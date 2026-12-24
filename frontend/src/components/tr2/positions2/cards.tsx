// 左列：一笔一张卡 / left column: one card per position or order
import { memo, type ReactNode, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import type { Position, PendingOrder } from '../../../api/types'
import { displaySymbol, fmtLots } from '../../../api/utils'
import { useGlobalQuote } from '../../../store/live'
import { EMPTY } from '../../../utils/format'
import { MsChip } from '../../ms2/MsPick'
import { msTagOf, useManualStrategies } from '../../../utils/manualStrategies'
import SymbolLogo from '../../charts/pro/SymbolLogo'
import { fmtPrice, toneOf, fmtMoney } from '../../dash2/data'
import { QuickRow, type RowActs } from './actions'
import { posKey, useFold, useDigits, num, rOf, cls, rTxt, ordKey, guessDigits } from './kit'

// 逐行复用：只重画变了的那张。用的是 memo 自带的逐个 prop 比较，不写自定义比较函数，所以漏不掉字段——
// 卡片画的、按钮用的都必须从 props（或自己订阅的 store）来：行数据整个对象、选中、平仓中、忙、回调、展开的详情。
// Row reuse: only changed cards repaint. memo's own prop-by-prop check is used with no custom comparator, so no
// field can be missed: everything a card shows or acts on must arrive as a prop (or a store it subscribes to).
export const PosCard = memo(function PosCard({ p, sel, closing, onPick, more, acts, fresh, out }: {
  p: Position; sel: boolean; closing: boolean; onPick: (k: string) => void; more: ReactNode; acts?: RowActs; fresh?: boolean; out?: boolean
}) {
  const pick = () => onPick(posKey(p))
  const { t } = useTranslation()
  const ref = useFold(!!out)
  const d = useDigits(p.symbol, p.entryPrice)
  const buy = p.side === 'BUY'
  const sl = num(p.stopLoss), tp = num(p.takeProfit), cur = p.currentPrice ?? null
  const has = sl != null && tp != null && p.entryPrice != null
  const e = has ? Math.min(1, Math.max(0, (p.entryPrice! - sl!) / (tp! - sl!))) : 0
  const at = has && cur != null ? Math.min(1, Math.max(0, (cur - sl!) / (tp! - sl!))) : e
  const r = rOf(p)
  const msTag = msTagOf(useManualStrategies(), p.login, p.ticket)
  return (
    <li ref={ref} className={cls('dsh-tp-pos', sel && 'dsh-is-sel', closing && 'dsh-is-closing', fresh && 'dsh-is-new', out && 'dsh-is-out')} aria-hidden={out || undefined}>
      <button className="dsh-tp-main" type="button" aria-pressed={sel} onClick={pick} tabIndex={out ? -1 : undefined}>
        <SymbolLogo symbol={p.symbol} size={38} />
        <span className="dsh-tp-id">
          <b>{displaySymbol(p.symbol)}<span className={cls('dsh-side', buy ? 'dsh-up' : 'dsh-down')}>{buy ? t('common.buy') : t('common.sell')}</span><span className="dsh-tp-lots num">{t('dash2.pos.lots', { n: fmtLots(p.volume) })}</span>{msTag && <MsChip s={msTag} className="dsh-tp-ms" />}</b>
          <small>
            {closing ? `${t('charts.dock.closing')}…` : <>{t('tr2.openAt', { p: fmtPrice(p.entryPrice, d) })}{p.ticket ? <> · #{p.ticket}</> : null}</>}
            {p.platform === false && <> · <span className="dsh-tp-manual">{t('positions.manualTag')}</span></>}
          </small>
        </span>
        <span className="dsh-tp-pl num"><b className={toneOf(p.profit)}>{fmtMoney(p.profit, true)}</b>{r != null && <small>{rTxt(r)}</small>}</span>
        {has ? (
          <span className="dsh-track-box dsh-tp-tr" style={{ '--e': e.toFixed(4), '--p': at.toFixed(4) } as CSSProperties} role="img"
            aria-label={t('dash2.pos.trackLabel', { sl: fmtPrice(sl, d), tp: fmtPrice(tp, d) })}>
            <span className="dsh-track"><span className="dsh-track-risk" /><span className="dsh-track-rew" /><i className="dsh-track-entry" /><i className="dsh-track-dot" /></span>
            <span className="dsh-track-legend num"><span>{t('dash2.sig.sl')} {fmtPrice(sl, d)}</span><span className="dsh-tp-cur">{fmtPrice(cur, d)}</span><span>{t('dash2.sig.tp')} {fmtPrice(tp, d)}</span></span>
          </span>
        ) : (
          <span className="dsh-tp-nolv">{[sl == null && t('dash2.pos.noSl'), tp == null && t('dash2.pos.noTp')].filter(Boolean).join(' · ')}</span>
        )}
      </button>
      {acts && <QuickRow item={{ k: 'pos', p }} actions={acts} open={sel} closing={closing} onToggle={pick} />}
      {more}
    </li>
  )
})

export const OrdCard = memo(function OrdCard({ o, sel, onPick, more, acts, fresh, out }: { o: PendingOrder; sel: boolean; onPick: (k: string) => void; more: ReactNode; acts?: RowActs; fresh?: boolean; out?: boolean }) {
  const pick = () => onPick(ordKey(o))
  const { t } = useTranslation()
  const liRef = useFold(!!out)
  const q = useGlobalQuote(o.symbol)
  const d = q?.digits ?? guessDigits(o.price)
  const buy = o.side === 'BUY'
  const ref = buy ? q?.ask : q?.bid
  const gap = ref != null ? Math.round(Math.abs(ref - o.price) * 10 ** d) : null
  return (
    <li ref={liRef} className={cls('dsh-tp-pos dsh-tp-ord', sel && 'dsh-is-sel', fresh && 'dsh-is-new', out && 'dsh-is-out')} aria-hidden={out || undefined}>
      <button className="dsh-tp-main" type="button" aria-pressed={sel} onClick={pick} tabIndex={out ? -1 : undefined}>
        <SymbolLogo symbol={o.symbol} size={38} />
        <span className="dsh-tp-id">
          <b>{displaySymbol(o.symbol)}<span className={cls('dsh-side', buy ? 'dsh-up' : 'dsh-down')}>{t(`order.pending.type.${o.type}`)}</span></b>
          <small className="num">{t('tr2.restsAt', { lots: fmtLots(o.volume), p: fmtPrice(o.price, d) })}</small>
        </span>
        <span className="dsh-tp-pl num"><b>{gap == null ? EMPTY : t('tr2.pts', { n: gap.toLocaleString('en-US') })}</b><small>{t('tr2.gap')}</small></span>
      </button>
      {acts && <QuickRow item={{ k: 'ord', o }} actions={acts} open={sel} closing={false} onToggle={pick} />}
      {more}
    </li>
  )
})
