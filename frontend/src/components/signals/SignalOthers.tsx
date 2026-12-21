// 其他活跃信号列表（仪表盘右栏贯通）
// Other active signals list (dashboard right column, spans two rows)
//
// 2026-09-08 版式重做：仍是一张卡里的分隔行，但每行换成一张完整的紧凑牌——
// 身份行（芯片 + 品种 20px + 策略 + 方向 + 盈亏比）、止损｜入场｜止盈 + 风险｜
// 回报尺、页脚倒计时环 + 下单药丸。标题从卡外挪进卡里，计数改成一个紫色等宽数字。
// Relaid 2026-09-08: still divider rows inside one card, but each row is a full
// compact ticket (identity row, SL | entry | TP over the risk|reward rule,
// countdown ring + pill CTA). The header moves inside the card; the count is one
// violet tabular numeral.
import { memo, type CSSProperties, type FC, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { Signal } from '../../api/types'
import { calcRiskReward, displaySymbol } from '../../api/utils'
import { fmtPx, priceDecimals, riskFraction, rrTone, type FocusState } from './SignalView'
import { symbolMeta } from '../../utils/symbolMeta'
import { ClockTtlRing } from './TtlRing'
import LockedPx, { LockIcon } from './LockedPx'
import { EMPTY } from '../../utils/format'
import StratName from '../StratName'

interface OtherEntry {
  symbol: string
  state: FocusState
  signal: Signal
  idx: number
}

interface Props {
  entries: OtherEntry[]
  onTrade: (s: Signal) => void
  onFocus: (idx: number) => void
  onViewAll: () => void
  /** 排在按钮下面的附加卡片（仪表盘的「今日财经」）/ extra card under the button */
  children?: ReactNode
}

const SignalOthers: FC<Props> = ({ entries, onTrade, onFocus, onViewAll, children }) => {
  const { t } = useTranslation()

  // 最多列 3 条，其余交给「其他活跃信号 ›」/ up to 3 rows; the rest live behind the button
  const visible = entries.slice(0, 3)

  return (
    <section className="dash-others flex flex-col gap-5">
      <div className="others-list">
        <div className="dh-others-head">
          <h3>
            {t('signals.focus.otherActive')}
            <b className="num">{entries.length}</b>
          </h3>
        </div>

        {visible.length === 0 && (
          <div className="sig-mini-card text-center text-sm text-neutral-400">
            {t('signals.focus.noExecutable')}
          </div>
        )}
        {visible.map(({ symbol, signal: sig, idx }) => {
          // 游客预览的锁定信号：价位换成磨砂锁，盈亏比与尺的比例取服务端给的（见 Signal.locked）。
          // Locked guest-preview signal: frosted prices, R:R and rule split from the server.
          const locked = sig.locked
          const oRr = locked ? null : calcRiskReward(sig.symbol, sig.entry, sig.stopLoss, sig.takeProfit)
          const rrVal = locked ? locked.rr : oRr?.rr ?? null
          const isBuy = sig.side === 'BUY'
          const sideTag = isBuy ? t('common.buy') : t('common.sell')
          const meta = symbolMeta(symbol)
          const decimals = priceDecimals(sig.entry, sig.stopLoss, sig.takeProfit)
          const riskFrac = locked ? locked.riskFrac : oRr ? riskFraction(oRr.riskPrice, oRr.rewardPrice) : null
          const px = (v: number | null, k: string) =>
            locked ? <LockedPx symbol={sig.symbol} seed={`${sig.id}:${k}`} /> : fmtPx(v, decimals)

          // 整张卡可点（放进主信号卡），但卡里还有「下单」按钮，按钮不能嵌套，所以卡本身不改成
          // <button>：品种名是一个真按钮，它的 ::after 铺满整张卡（dashboard.css 的 .dh-mini-open），
          // 「下单」按钮抬到它上面。按压反馈是 components-cards.css 的 .sig-mini-card:active（压深底色）。
          // The whole card is clickable (focus it in the main signal card), but it also holds the
          // Trade button and buttons can't nest, so the card stays a div: the symbol name is a real
          // button whose ::after covers the card (.dh-mini-open in dashboard.css) and the Trade
          // button sits above it. Press feedback is .sig-mini-card:active in components-cards.css
          // (darker fill).
          return (
            <div
              key={sig.id}
              className="sig-mini-card dh-mini"
            >
              <div className="dh-mini-top">
                <span className="sym-ava" style={{ background: meta.color + '33', color: meta.ink }}>{meta.letter}</span>
                <div className="sym">
                  <b className="font-display">
                    <button type="button" className="dh-mini-open" onClick={() => onFocus(idx)} aria-label={`${displaySymbol(symbol)} ${sideTag}`}>
                      {displaySymbol(symbol)}
                    </button>
                  </b>
                  <span><StratName name={sig.indicator} fallback={t('signals.indicatorNone')} /></span>
                </div>
                <span className={`chip shrink-0 ${isBuy ? 'chip-buy' : 'chip-sell'}`}>{sideTag}</span>
                <div className="rr">
                  <b className={`num ${rrTone(rrVal)}`}>{rrVal != null ? `1:${rrVal.toFixed(2)}` : EMPTY}</b>
                  <span>{t('signals.focus.rrLabel')}</span>
                </div>
              </div>

              <div className="dh-ladder">
                <div className="row">
                  <div className="lv sl"><span className="dh-cap">{t('signals.colSl')}</span><b className="num">{px(sig.stopLoss, 'sl')}</b></div>
                  <div className="lv en"><span className="dh-cap">{t('signals.colEntry')}</span><b className="num">{px(sig.entry, 'e')}</b></div>
                  <div className="lv tp"><span className="dh-cap">{t('signals.colTp')}</span><b className="num">{px(sig.takeProfit, 'tp')}</b></div>
                </div>
                <div
                  className={`sig-ladder-bar${riskFrac == null ? ' none' : ''}`}
                  style={riskFrac != null ? ({ '--risk': `${(riskFrac * 100).toFixed(1)}%` } as CSSProperties) : undefined}
                  aria-hidden="true"
                >
                  <i className="risk" />
                  <i className="reward" />
                  <i className="mark" />
                </div>
              </div>

              <div className="dh-mini-foot">
                <ClockTtlRing expireAt={sig.expireAt} label={t('signals.focus.remainingTtl')} />
                <button
                  onClick={(e) => { e.stopPropagation(); onTrade(sig) }}
                  className={`btn btn-primary dh-mini-cta${locked ? ' has-icon' : ''}`}
                  data-signal-id={sig.id}
                >
                  {locked && <LockIcon size={13} />}
                  {locked ? t('guest.unlockShort') : t('signals.trade')}
                </button>
              </div>
            </div>
          )
        })}
      </div>

      {/* View all button */}
      <button className="view-all-btn" onClick={onViewAll}>
        {t('signals.focus.otherActive')}
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9 18l6-6-6-6" />
        </svg>
      </button>
      {children}
    </section>
  )
}

export default memo(SignalOthers)
