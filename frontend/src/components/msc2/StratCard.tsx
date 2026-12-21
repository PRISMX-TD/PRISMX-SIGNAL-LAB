// 2.0 策略卡片（样稿 自定义策略.html 的 .sg-c）：头上是品种、名字和启用开关；中间一张这条策略自己的小走势图
// （点开就进编辑）；下面是把规则说成人话、出场设置、实盘胜率尺（保本线和本次回测的位置）和三个数；底下编辑和删除。
// 换掉的是 components/strategies/StrategyCard.tsx（文件留着）：启用 / 停用从按钮换成开关，其余功能一样。
//
// 2.0 strategy card: symbol, name and the enable switch on top; its own small chart (click to edit); the rule in
// words, exit settings, the live win-rate bar (break-even and this session's backtest marked) and three figures;
// edit and delete at the bottom. Replaces components/strategies/StrategyCard.tsx (kept): enable / disable moved
// from a button to a switch, everything else the same.
import type { CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import type { StrategyPerformance, StrategySignal, UserStrategy } from '../../api/types'
import { displaySymbol, parseTime } from '../../api/utils'
import Switch from '../lq/LqSwitch'
import SymbolLogo from '../charts/pro/SymbolLogo'
import type { UsageCatalog } from '../strategies/conditionTypes'
import { SIGNAL_TTL_MS } from '../strategies/StrategySignalList'
import StratMini from './StratMini'
import { ExitLine, PLUS, RuleText, TRASH, cls, ivName } from './StratParts'

const pct = (v: number) => `${Math.round(v * 100)}%`

// 实盘胜率：够样本给百分比和尺子，不够给进度格，一笔都没判定给「暂无」（三态分开，见旧卡片的说明）
// Live win rate: a % and bar with enough sample, pips below the threshold, "none yet" with nothing resolved
function Meter({ p, bt }: { p: StrategyPerformance; bt: number | null }) {
  const { t } = useTranslation()
  const btText = bt == null ? t('msc2.strat.btNone') : t('msc2.strat.btWas', { v: pct(bt) })
  if (p.resolved === 0) {
    return (
      <div className="dsh-cs-wr">
        <p className="dsh-cs-wr-h"><span>{t('strategy.perfLiveWinRate')}</span><b className="dsh-dim">{t('strategy.perfNoneYet')}</b></p>
        <p className="dsh-cs-wr-t">{t('msc2.strat.wrNone')}{bt != null && ` ${t('msc2.strat.btWas', { v: pct(bt) })}`}</p>
      </div>
    )
  }
  if (p.insufficientSample || p.winRate == null) {
    const need = Math.max(1, p.sampleThreshold)
    const have = Math.min(need, p.resolved)
    return (
      <div className="dsh-cs-wr">
        <p className="dsh-cs-wr-h"><span>{t('strategy.perfLiveWinRate')}</span><b className="dsh-dim">{t('msc2.strat.wrThin')}</b><small className="num">{t('msc2.strat.wrPips', { n: p.resolved, max: need })}</small></p>
        <div className="dsh-cs-pips" role="img" aria-label={t('strategy.perfInsufficient', { n: p.resolved, threshold: need })}>
          {Array.from({ length: Math.min(need, 20) }, (_, i) => <i key={i} className={i < Math.round((have / need) * Math.min(need, 20)) ? 'dsh-on' : undefined} />)}
        </div>
        <p className="dsh-cs-wr-t">{t('msc2.strat.wrMore', { n: Math.max(0, need - p.resolved) })}{bt != null && ` ${t('msc2.strat.btWas', { v: pct(bt) })}`}</p>
      </div>
    )
  }
  // 尺子的右端放在 70%：胜率很少超过这里，放 100% 会把差别压没 / the bar tops out at 70% so gaps stay visible
  const top = 0.7, f = (x: number) => Math.min(1, x / top).toFixed(4)
  const be = p.avgRr != null && p.avgRr > 0 ? 1 / (1 + p.avgRr) : null
  const d = be != null ? Math.round(p.winRate * 100) - Math.round(be * 100) : null
  return (
    <div className="dsh-cs-wr">
      <p className="dsh-cs-wr-h">
        <span>{t('strategy.perfLiveWinRate')}</span><b className="num">{pct(p.winRate)}</b>
        <small className="num">{bt != null && <i className="dsh-cs-k" />}{btText}</small>
      </p>
      <div className="dsh-cs-bar" role="img" aria-label={`${t('strategy.perfLiveWinRate')} ${pct(p.winRate)}${be != null ? ` · ${t('msc2.strat.be', { v: pct(be) })}` : ''}${bt != null ? ` · ${btText}` : ''}`}
        style={{ '--v': f(p.winRate), '--be': be != null ? f(be) : 0, '--b': bt != null ? f(bt) : 0 } as CSSProperties}>
        <i className="dsh-f" />
        {bt != null && <i className="dsh-b" />}
        {be != null && <i className={cls('dsh-e', be / top > 0.85 && 'dsh-r', be / top < 0.15 && 'dsh-l')}><span className="num">{t('msc2.strat.be', { v: pct(be) })}</span></i>}
      </div>
      <p className="dsh-cs-wr-t">
        {be == null || d == null ? null : d === 0
          ? t('msc2.strat.beOn', { rr: p.avgRr!.toFixed(2) })
          : t(d > 0 ? 'msc2.strat.beAbove' : 'msc2.strat.beBelow', { rr: p.avgRr!.toFixed(2), n: Math.abs(d) })}
      </p>
    </div>
  )
}

export default function StratCard({ s, perf, bt, name, catalog, signals, legacy, index, onEdit, onToggle, onDelete }: {
  s: UserStrategy
  perf: StrategyPerformance | null
  bt: number | null
  name: string
  catalog: UsageCatalog | null
  signals: StrategySignal[]
  legacy: boolean
  index: number
  onEdit: (() => void) | null
  onToggle: () => void
  onDelete: () => void
}) {
  const { t } = useTranslation()
  const named = s.name?.trim()
  const shown = named || name
  const mine = signals.filter((x) => x.strategyId === s.id)
  const now = Date.now()
  const fresh = s.enabled && mine.some((x) => x.result === 'PENDING' && now - (parseTime(x.createdAt)?.getTime() ?? 0) < SIGNAL_TTL_MS)
  return (
    <article className={cls('dsh-tile dsh-cs-c', !s.enabled && 'dsh-is-off')} style={{ '--i': Math.min(index, 5) } as CSSProperties}>
      <header className="dsh-cs-ch">
        <SymbolLogo symbol={s.symbol} size={40} />
        <div>
          <h2 title={shown}>{shown}</h2>
          <p>{displaySymbol(s.symbol)} · {ivName(t, s.interval)}{named && <> · {name}</>}</p>
        </div>
        <span className="dsh-cs-on">
          <span>{s.enabled ? t('strategy.enabled') : t('strategy.disabled')}</span>
          <Switch checked={s.enabled} onChange={onToggle} aria-label={t('msc2.strat.toggleAria', { name: shown })} />
        </span>
      </header>
      <button className="dsh-cs-mini" type="button" onClick={onEdit ?? undefined} disabled={!onEdit} aria-label={t('msc2.strat.miniAria', { name: shown })}>
        <StratMini symbol={s.symbol} interval={s.interval} conds={legacy ? [] : s.rules.conditions} signals={mine} dim={!s.enabled} />
        {fresh && <span className="dsh-cs-now"><i />{t('msc2.strat.justFired')}</span>}
      </button>
      {legacy ? (
        <div className="dsh-cs-old">
          <h3>{t('msc2.strat.oldTitle')}</h3>
          <p>{t('strategy.legacyRulesReset')}</p>
          <button className="dsh-tbtn" type="button" onClick={onEdit ?? undefined} disabled={!onEdit}>{t('msc2.strat.reconfigure')}</button>
        </div>
      ) : (
        <>
          <p className="dsh-cs-rule"><RuleText conds={s.rules.conditions} logic={s.rules.logic} catalog={catalog} /></p>
          <ExitLine x={s} />
          {perf && <Meter p={perf} bt={bt} />}
          {perf && (
            <dl className="dsh-cs-dl num">
              <div><dt>{t('simulator.avgRr')}</dt><dd>{perf.avgRr != null ? `${perf.avgRr.toFixed(2)}R` : '–'}</dd></div>
              <div><dt title={t('strategy.maxLossStreakWindowed', { count: perf.streakWindow })}>{t('msc2.strat.streak')}</dt><dd>{perf.resolved > 0 ? t('msc2.strat.nTrades', { n: perf.maxLossStreak }) : '–'}</dd></div>
              <div>
                <dt>{t('msc2.strat.record')}{perf.pending > 0 && <i>{t('msc2.strat.pending', { n: perf.pending })}</i>}</dt>
                <dd>{t('msc2.strat.wl', { w: perf.wins, l: perf.losses })}{perf.timeouts > 0 && ` ${t('msc2.strat.to', { n: perf.timeouts })}`}</dd>
              </div>
            </dl>
          )}
        </>
      )}
      <footer>
        {legacy ? <span /> : <button className="dsh-tbtn" type="button" onClick={onEdit ?? undefined} disabled={!onEdit}>{t('strategy.editStrategy')}</button>}
        <button className="dsh-cs-del" type="button" onClick={onDelete} aria-label={t('msc2.strat.delAria', { name: shown })} title={t('strategy.delete')}>{TRASH}</button>
      </footer>
    </article>
  )
}

// 还能再建：从推荐里挑或者从空白搭 / room for another: pick a preset or start blank
export function StratSlot({ onPick, onBlank, disabled }: { onPick: () => void; onBlank: () => void; disabled: boolean }) {
  const { t } = useTranslation()
  return (
    <article className="dsh-cs-c dsh-cs-slot">
      <div>
        <span className="dsh-cs-plus">{PLUS}</span>
        <h2>{t('msc2.strat.slotTitle')}</h2>
        <p>{t('msc2.strat.slotText')}</p>
        <button className="dsh-tbtn" type="button" onClick={onPick} disabled={disabled} aria-haspopup="dialog">{t('msc2.strat.seePresets')}</button>
        <button className="dsh-tbtn dsh-line" type="button" onClick={onBlank} disabled={disabled}>{t('msc2.strat.fromBlank')}</button>
      </div>
    </article>
  )
}

export function StratSkeleton() {
  return <div className="dsh-tile dsh-cs-c dsh-cs-sk" aria-hidden="true"><i /><i /><i /><i /></div>
}

// 「怎么用」三格的示意图：只是说明用的线条，不代表任何行情 / explainer drawings, not market data
const HOW_LINE = 'M4 20 C 40 22, 60 60, 96 66 S 150 82, 180 74 S 230 60, 252 70 S 300 40, 316 52'
const HOW_EMA = 'M4 16 C 60 26, 100 58, 150 64 S 230 70, 316 58'
function HowArt({ k }: { k: number }) {
  return (
    <svg viewBox="0 0 320 100" preserveAspectRatio="none" aria-hidden="true">
      {k === 3 && <path d={`${HOW_LINE} L316 100 L4 100 Z`} fill="rgba(146,132,255,0.16)" />}
      {k !== 3 && <path d={HOW_EMA} fill="none" stroke="#e7c36a" strokeWidth="1.6" vectorEffect="non-scaling-stroke" />}
      <path d={HOW_LINE} fill="none" stroke="rgba(245,245,247,0.85)" strokeWidth="1.8" vectorEffect="non-scaling-stroke" />
      {k === 2 && (
        <g>
          <path d="M150 76 l-5 9 h10 z" fill="#21b590" /><path d="M232 52 l-5 -9 h10 z" fill="#f4654f" /><path d="M296 52 l-5 9 h10 z" fill="#21b590" />
        </g>
      )}
      {k === 3 && <circle cx="316" cy="52" r="4" fill="#9284ff" />}
    </svg>
  )
}

export function StratHow() {
  const { t } = useTranslation()
  return (
    <section className="dsh-tile dsh-cs-how" aria-label={t('strategy.flowTitle')}>
      <ol>
        {([1, 2, 3] as const).map((k) => (
          <li key={k}>
            <div className="dsh-cs-how-art"><HowArt k={k} /></div>
            <h2>{t(`msc2.strat.how${k}`)}</h2>
            <p>{t(`msc2.strat.how${k}Text`)}</p>
          </li>
        ))}
      </ol>
    </section>
  )
}
