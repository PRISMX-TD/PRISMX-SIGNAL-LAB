// 2.0 经典图表：浮在 K 线左上角的那条玻璃工具条（样稿 行情图表.html 的 .ch-strip）。
// 周期（透镜选中块）· 更多周期 | 图表类型 · 多图布局 · 指标 · 画线 · 图表设置 · 更多。
// 周期、图表类型、更多三个菜单照样稿从按下的那颗钮里长出来（LqMenu = LQ.pop）。
// 「更多」里收着以前直接摆在工具条上的那些：专业版终端、回到最新、警报、对比、回放、截图、持仓标记，
// 手机上再加画线、图表设置、数据窗口、全屏（手机工具条只留周期、类型、指标、更多）。
// The 2.0 classic chart's floating glass toolbar (the sample's .ch-strip): intervals with a sliding
// lens, chart type, layout, indicators, draw, settings and More. The interval, type and More menus
// grow out of their button like the sample's (LqMenu = LQ.pop).
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { isRtl } from '../../../i18n'
import LQ from '../../../lib/liquid/liquid.js'
import IntervalSeg, { intervalSortKey } from '../IntervalSeg'
import { Star, longKey, longN } from '../IntervalMenu'
import { ChartTypeIcon } from '../ChartTypeMenu'
import { CHART_TYPE_GROUPS, PRICE_BASED_TYPES, type ChartType } from '../chartPrefs'
import { INTERVAL_PRESETS, intervalLabel, normalizeIntervalInput } from '../intervals'
import Ic from '../../dash2/Ic'
import { LqMenuBody, LqMenuHead, useLqMenu } from './LqMenu'

const SV = (d: ReactNode) => (
  <svg className="dsh-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{d}</svg>
)
export const ICO = {
  ind: SV(<><path d="M4 18c3-1 4-9 7-9s3.5 6 6 6 2.5-3 3-4" /><path d="M4 21h16" opacity=".5" /></>),
  pen: SV(<><path d="m4 20 6-6" /><path d="m14 4 6 6-9.5 9.5H5v-5z" /></>),
  // 齿轮（图表设置）/ gear (chart settings)
  gear: SV(<><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" /><circle cx="12" cy="12" r="3" /></>),
  more: SV(<path d="M5.5 12h.01M12 12h.01M18.5 12h.01" strokeWidth={2.6} />),
  bell: SV(<><path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z" /><path d="M10 21h4" /></>),
  cam: SV(<><path d="M4 8h3l2-3h6l2 3h3v11H4z" /><circle cx="12" cy="13" r="3.5" /></>),
  data: SV(<><rect x="4" y="4" width="16" height="16" rx="3" /><path d="M4 9.5h16M9.5 9.5V20" /></>),
  full: SV(<path d="M15 4h5v5M9 20H4v-5M20 4l-6.5 6.5M4 20l6.5-6.5" />),
}

export interface MoreRow { id: string; icon: ReactNode; title: string; sub?: string; onClick: () => void; pressed?: boolean; badge?: number }

/** 周期菜单：全部预设（分组，每行一颗星 = 收藏到工具条）+ 顶上一格自己敲周期 / every preset with a star, plus a custom box */
function IvMenu({ value, onChange, favorites, onFavorites }: { value: string; onChange: (c: string) => void; favorites: string[]; onFavorites: (c: string[]) => void }) {
  const { t } = useTranslation()
  const [text, setText] = useState('')
  const [bad, setBad] = useState(false)
  const label = String(t('charts.iv.more'))
  const m = useLqMenu({ label, width: 300, cls: 'dsh-chm-iv', focus: '.dsh-chm-ivin input', onClose: () => { setText(''); setBad(false) } })
  const toggleFav = (code: string) => {
    const on = favorites.includes(code)
    if (on && favorites.length <= 1) return   // 至少留一个，工具条不能空 / keep at least one
    const next = on ? favorites.filter((c) => c !== code) : [...favorites, code]
    onFavorites(next.sort((a, b) => intervalSortKey(a) - intervalSortKey(b)))
  }
  const pick = (code: string) => { onChange(code); m.close() }
  const submit = () => {
    const code = normalizeIntervalInput(text.trim())
    if (!code) { setBad(true); return }
    pick(code)
  }
  const custom = favorites.filter((c) => !INTERVAL_PRESETS.some((g) => g.codes.includes(c)))
  return (
    <>
      <button ref={m.btn} type="button" className="dsh-ch-tl dsh-ch-ivmore" aria-haspopup="dialog" aria-label={label} data-tip={label} onClick={m.toggle}>
        <Ic n="chevd" />
      </button>
      <LqMenuBody menu={m}>
        <div className="dsh-chm-pp">
          <LqMenuHead title={label} closeLabel={String(t('common.close'))} onClose={m.close} />
          <form className="dsh-chm-ivin" onSubmit={(e) => { e.preventDefault(); submit() }}>
            <input
              value={text}
              onChange={(e) => { setText(e.target.value); setBad(false) }}
              placeholder={String(t('charts.iv.placeholder'))}
              aria-label={String(t('charts.iv.custom'))}
              aria-invalid={bad}
              maxLength={12}
            />
            <button type="submit" disabled={!text.trim()}>{t('charts.iv.go')}</button>
          </form>
          {bad && <p className="dsh-chm-bad" role="alert">{t('charts.iv.invalid')}</p>}
          {[...INTERVAL_PRESETS, ...(custom.length ? [{ group: 'custom' as const, codes: custom }] : [])].map((g) => (
            <div key={g.group} className="dsh-chm-sec">
              <h3>{t(`charts.iv.group.${g.group}`)}</h3>
              {g.codes.map((code) => {
                const fav = favorites.includes(code)
                return (
                  <div key={code} className="dsh-chm-ivrow">
                    <button type="button" className="dsh-chm-row" aria-pressed={value === code} onClick={() => pick(code)}>
                      <span className="dsh-chm-t"><b className="num">{intervalLabel(code)}</b><small>{t(`charts.iv.long.${longKey(code)}`, { n: longN(code) })}</small></span>
                      <Ic n="check" className="dsh-chm-check" />
                    </button>
                    <button
                      type="button"
                      className="dsh-chm-star"
                      aria-pressed={fav}
                      aria-label={String(t(fav ? 'charts.iv.unfav' : 'charts.iv.fav', { iv: intervalLabel(code) }))}
                      onClick={() => toggleFav(code)}
                    >
                      <Star on={fav} />
                    </button>
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      </LqMenuBody>
    </>
  )
}

/** 图表类型菜单：17 种，按 TradingView 的分组（样稿 renderType）/ the chart-type menu, grouped */
function TypeMenu({ value, onChange }: { value: ChartType; onChange: (t: ChartType) => void }) {
  const { t } = useTranslation()
  const label = String(t('charts.type.title'))
  const m = useLqMenu({ label, width: 320, cls: 'dsh-chm-type' })
  return (
    <>
      <button ref={m.btn} type="button" className="dsh-ch-tl dsh-ch-tl-type" aria-haspopup="dialog" aria-label={`${label}: ${t(`charts.type.${value}`)}`} onClick={m.toggle}>
        <ChartTypeIcon type={value} size={17} /><Ic n="chevd" className="dsh-ch-dn" />
      </button>
      <LqMenuBody menu={m}>
        <div className="dsh-chm-pp">
          <LqMenuHead title={label} closeLabel={String(t('common.close'))} onClose={m.close} />
          {CHART_TYPE_GROUPS.map((g, i) => (
            <div key={i} className="dsh-chm-sec">
              {g.map((type) => (
                <button key={type} type="button" className="dsh-chm-row" aria-pressed={value === type} onClick={() => { onChange(type); m.close() }}>
                  <span className="dsh-chm-ic"><ChartTypeIcon type={type} size={18} /></span>
                  <span className="dsh-chm-t">
                    <b>{t(`charts.type.${type}`)}{PRICE_BASED_TYPES.has(type) && <em>{t('charts.type.priceBased')}</em>}</b>
                    {PRICE_BASED_TYPES.has(type) && <small>{t('charts.type.priceBasedHint')}</small>}
                  </span>
                  <Ic n="check" className="dsh-chm-check" />
                </button>
              ))}
            </div>
          ))}
        </div>
      </LqMenuBody>
    </>
  )
}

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
  const { t, i18n } = useTranslation()
  // 图表区是从左往右的；工具栏照 TradingView 阿拉伯版，文字回到从右往左 / the chart area is LTR; the toolbar goes back to RTL like TradingView's
  const uiDir = isRtl(i18n.language) ? 'rtl' : 'ltr'
  const moreLabel = String(t('charts.ind.ui.more'))
  const mm = useLqMenu({ label: moreLabel, width: 340 })
  const root = useRef<HTMLDivElement>(null)

  // 周期那一段的透镜选中块（样稿 tfLens：growX 4 / growY 4，玻璃条跟着鼓 3）/ the interval group's sliding lens
  useEffect(() => {
    const strip = root.current
    const tf = strip?.querySelector('.term-tf')
    if (!strip || !tf) return
    LQ.lens(tf, { items: 'button', bar: strip, growX: 4, growY: 4, barGrow: 3 })
  }, [])

  // 手机（< 1024）上工具条分两边：左边周期放在一个能左右拖的窗口里，收藏多了不再把「指标」「更多」挤出去；右边类型、指标、更多固定不动。
  // 两头还有没露出来的周期时边上淡出一截（is-l / is-r）；换了周期就把选中那颗滚到看得见的地方。
  // On phones the strip splits: intervals scroll sideways in their own window, the tools stay put. Edges fade while
  // more intervals hide past them; a newly picked interval scrolls into view.
  const tfs = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = tfs.current
    if (!el) return
    const edge = () => {
      const max = el.scrollWidth - el.clientWidth
      el.classList.toggle('is-l', el.scrollLeft > 2)
      el.classList.toggle('is-r', el.scrollLeft < max - 2)
    }
    edge()
    el.addEventListener('scroll', edge, { passive: true })
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(edge) : null
    ro?.observe(el)
    return () => { el.removeEventListener('scroll', edge); ro?.disconnect() }
  }, [])
  const shown = useRef(false)
  useEffect(() => {
    // 等这一帧排好版再量（刚挂上时字体、透镜还没就位）；第一次直接跳到位，之后换周期才平滑滚
    const id = requestAnimationFrame(() => {
      const el = tfs.current
      const on = el?.querySelector<HTMLElement>('button[aria-selected="true"], button[aria-pressed="true"]')
      if (!el || !on || el.scrollWidth <= el.clientWidth) return
      const l = on.getBoundingClientRect().left - el.getBoundingClientRect().left + el.scrollLeft, r = l + on.offsetWidth, pad = 28
      const behavior: ScrollBehavior = shown.current ? 'smooth' : 'auto'
      shown.current = true
      if (l - pad < el.scrollLeft) el.scrollTo({ left: Math.max(0, l - pad), behavior })
      else if (r + pad > el.scrollLeft + el.clientWidth) el.scrollTo({ left: r + pad - el.clientWidth, behavior })
    })
    return () => cancelAnimationFrame(id)
  }, [interval, favIntervals])

  return (
    <div ref={root} dir={uiDir} className="dsh-ch-strip gl" role="toolbar" aria-label={String(t('chv2.strip'))}>
      <div className="dsh-ch-strip-in">
        <div ref={tfs} className="dsh-ch-tfs">
          <IntervalSeg value={interval} onChange={onInterval} codes={favIntervals} />
        </div>
        <IvMenu value={interval} onChange={onInterval} favorites={favIntervals} onFavorites={onFavIntervals} />
        <span className="dsh-ch-tl-sep" aria-hidden="true" />
        <TypeMenu value={chartType} onChange={onChartType} />
        {layoutMenu}
        <button type="button" className="dsh-ch-tl dsh-ch-tl-ind" onClick={onIndicators} aria-haspopup="dialog" aria-label={String(t('charts.indicators.button'))}>
          {ICO.ind}<span>{t('charts.indicators.short')}</span>{indCount > 0 && <b className="dsh-ch-tl-n num">{indCount}</b>}
        </button>
        {!phone && (
          <button type="button" className="dsh-ch-tl dsh-ch-tl-draw" aria-pressed={railOn} onClick={onRail} aria-label={String(t('charts.draw.tools'))}>
            {ICO.pen}<span>{t('chv2.draw')}</span>
          </button>
        )}
        {!phone && (
          <button type="button" className="dsh-ch-tl dsh-ch-tl-set" onClick={onSettings} aria-label={String(t('chv2.setTip'))} data-tip={String(t('charts.settings.title'))} aria-haspopup="dialog">
            {ICO.gear}
          </button>
        )}
        <button
          ref={mm.btn}
          type="button"
          className={`dsh-ch-tl${dot ? ' dsh-ch-dot' : ''}`}
          aria-haspopup="dialog"
          aria-label={moreLabel}
          onClick={mm.toggle}
        >
          {ICO.more}
        </button>
      </div>
      <LqMenuBody menu={mm}>
        <div className="dsh-chm-pp">
          <LqMenuHead title={moreLabel} closeLabel={String(t('common.close'))} onClose={mm.close} />
          {more.map((r) => (
            <button
              key={r.id}
              type="button"
              className="dsh-chm-row"
              aria-pressed={r.pressed == null ? undefined : r.pressed}
              data-switch={r.pressed == null ? undefined : ''}
              onClick={() => { mm.close(); r.onClick() }}
            >
              <span className="dsh-chm-ic">{r.icon}</span>
              <span className="dsh-chm-t"><b>{r.title}{r.badge ? <em className="dsh-ch-tl-n num">{r.badge}</em> : null}</b>{r.sub && <small>{r.sub}</small>}</span>
              {r.pressed != null ? <i className={`dsh-ch-sw${r.pressed ? ' on' : ''}`} aria-hidden="true" /> : <Ic n="right" />}
            </button>
          ))}
          {extraMore && <div className="dsh-chm-x2" onClick={mm.close}>{extraMore}</div>}
        </div>
      </LqMenuBody>
    </div>
  )
}
