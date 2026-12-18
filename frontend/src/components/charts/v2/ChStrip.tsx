// 2.0 经典图表：浮在 K 线左上角的那条玻璃工具条（样稿 行情图表.html 的 .ch-strip）。
// 周期 · 更多周期 | 图表类型 · 多图布局 · 指标 · 画线 · 图表设置 · 更多。
// 「更多」里收着以前直接摆在工具条上的那些：专业版终端、回到最新、警报、对比、回放、截图、持仓标记，
// 手机上再加画线、图表设置、数据窗口、全屏（手机工具条只留周期、类型、指标、更多）。
// The 2.0 classic chart's floating glass toolbar (the sample's .ch-strip): intervals, chart type,
// layout, indicators, draw, settings and a More menu holding what used to sit on the bar itself.
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import IntervalSeg from '../IntervalSeg'
import IntervalMenu from '../IntervalMenu'
import ChartTypeMenu from '../ChartTypeMenu'
import type { ChartType } from '../chartPrefs'
import Ic from '../../dash2/Ic'
import { PopPanel, usePop } from '../../dash2/Pop'

const SV = (d: ReactNode) => (
  <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{d}</svg>
)
export const ICO = {
  ind: SV(<><path d="M4 18c3-1 4-9 7-9s3.5 6 6 6 2.5-3 3-4" /><path d="M4 21h16" opacity=".5" /></>),
  pen: SV(<><path d="m4 20 6-6" /><path d="m14 4 6 6-9.5 9.5H5v-5z" /></>),
  gear: SV(<><path d="M4 7.5h9M17.5 7.5H20M4 16.5h2.5M11 16.5h9" /><circle cx="15.2" cy="7.5" r="2.2" /><circle cx="8.8" cy="16.5" r="2.2" /></>),
  more: SV(<path d="M5.5 12h.01M12 12h.01M18.5 12h.01" strokeWidth={2.6} />),
  bell: SV(<><path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z" /><path d="M10 21h4" /></>),
  cam: SV(<><path d="M4 8h3l2-3h6l2 3h3v11H4z" /><circle cx="12" cy="13" r="3.5" /></>),
  data: SV(<><rect x="4" y="4" width="16" height="16" rx="3" /><path d="M4 9.5h16M9.5 9.5V20" /></>),
  full: SV(<path d="M15 4h5v5M9 20H4v-5M20 4l-6.5 6.5M4 20l6.5-6.5" />),
}

export interface MoreRow { id: string; icon: ReactNode; title: string; sub?: string; onClick: () => void; pressed?: boolean; badge?: number }

export default function ChStrip({
  interval, onInterval, favIntervals, onFavIntervals, chartType, onChartType, layoutMenu,
  indCount, onIndicators, railOn, onRail, onSettings, more, extraMore, dot, phone,
}: {
  interval: string
  onInterval: (c: string) => void
  favIntervals: string[]
  onFavIntervals: (codes: string[]) => void
  chartType: ChartType
  onChartType: (t: ChartType) => void
  layoutMenu: ReactNode
  indCount: number
  onIndicators: () => void
  railOn: boolean
  onRail: () => void
  onSettings: () => void
  more: MoreRow[]
  // 自带按钮的对比 / 回放（它们自己管开关），排在菜单最后 / compare / replay buttons that own their state
  extraMore?: ReactNode
  dot: boolean
  phone: boolean
}) {
  const { t } = useTranslation()
  const pop = usePop()
  const moreLabel = String(t('charts.ind.ui.more'))
  return (
    <div className="dsh-ch-strip gl" role="toolbar" aria-label={String(t('chv2.strip'))}>
      <div className="dsh-ch-strip-in">
        <IntervalSeg value={interval} onChange={onInterval} codes={favIntervals} />
        <IntervalMenu value={interval} onChange={onInterval} favorites={favIntervals} onFavorites={onFavIntervals} />
        <span className="dsh-ch-tl-sep" aria-hidden="true" />
        <ChartTypeMenu value={chartType} onChange={onChartType} />
        {layoutMenu}
        <button type="button" className="dsh-ch-tl" onClick={onIndicators} aria-label={String(t('charts.indicators.button'))}>
          {ICO.ind}<span>{t('charts.indicators.short')}</span>{indCount > 0 && <b className="dsh-ch-tl-n num">{indCount}</b>}
        </button>
        {!phone && (
          <button type="button" className="dsh-ch-tl dsh-ch-tl-draw" aria-pressed={railOn} onClick={onRail} aria-label={String(t('charts.draw.tools'))}>
            {ICO.pen}<span>{t('chv2.draw')}</span>
          </button>
        )}
        {!phone && (
          <button type="button" className="dsh-ch-tl dsh-ch-tl-set" onClick={onSettings} aria-label={String(t('chv2.setTip'))} title={String(t('charts.settings.title'))} aria-haspopup="dialog">
            {ICO.gear}
          </button>
        )}
        <button
          ref={pop.btn}
          type="button"
          className={`dsh-ch-tl${dot ? ' dsh-ch-dot' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={pop.open}
          aria-label={moreLabel}
          title={moreLabel}
          onClick={() => pop.setOpen(!pop.open)}
        >
          {ICO.more}
        </button>
      </div>
      <PopPanel open={pop.open} panel={pop.panel} label={moreLabel} className="dsh-ch-more">
        <div className="dsh-ch-more-h">
          <b>{moreLabel}</b>
          <button type="button" className="dsh-ch-x" onClick={pop.close} aria-label={String(t('common.close'))}><Ic n="x" /></button>
        </div>
        {more.map((r) => (
          <button
            key={r.id}
            type="button"
            className="dsh-pop-row dsh-ch-more-row"
            aria-pressed={r.pressed}
            onClick={() => { pop.setOpen(false); r.onClick() }}
          >
            <span className="dsh-ch-more-ic">{r.icon}</span>
            <span className="dsh-pop-id"><b>{r.title}{r.badge ? <em className="dsh-ch-tl-n num">{r.badge}</em> : null}</b>{r.sub && <small>{r.sub}</small>}</span>
            {r.pressed != null ? <i className={`dsh-ch-sw${r.pressed ? ' on' : ''}`} aria-hidden="true" /> : <Ic n="right" />}
          </button>
        ))}
        {extraMore && <div className="dsh-ch-more-x" onClick={() => pop.setOpen(false)}>{extraMore}</div>}
      </PopPanel>
    </div>
  )
}
