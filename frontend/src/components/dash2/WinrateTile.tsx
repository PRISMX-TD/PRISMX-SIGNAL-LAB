// 2.0 仪表盘的时段胜率：此刻钟点的胜率大字、24 个钟点的柱子（当前钟点紫色）、最好 / 最差三个钟点。
// 标题右边两颗钮选策略和品种，菜单从钮里长出来。
// 没自己选过就「跟随」：品种跟着焦点品种，策略跟着焦点品种那条信号的策略（第三十一轮定的，用户说保留跟随）。
// 自己选过以后固定在选的那一对，存进 winrate.pick——和信号页的「策略分析」共用、跨设备同步；
// 品种菜单第一行「跟随当前品种」回到跟随。
//
// Session win rate: the current hour's rate, 24 hourly bars, best / worst hours, and two pickers.
// Unpicked it follows the focus symbol and its signal's strategy; a pick pins it (winrate.pick,
// shared with the strategy-analysis tab); the symbol menu's first row returns to following.
import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import type { AdminStrategyWinRate } from '../../api/types'
import { usePrefs } from '../../store/prefs'
import SymbolLogo from '../charts/pro/SymbolLogo'
import { bestWorstHours, fmtHourRange } from '../winrate/shared'
import { resolveWinratePick, type WinratePick } from '../winrate/useWinratePick'
import Ic from './Ic'
import { GrowBody, useGrow, type Grow } from './Grow'
import { ShellIc } from './Shell'
import BarTip from './BarTip'
import StratName from '../signals/StratName'
import { useStrategyName } from '../../store/guides'

const TOP = 0.8   // 柱子满格代表 80% / a full bar is 80%
const pad2 = (n: number) => String(n).padStart(2, '0')

export function useWinrateChoice(data: AdminStrategyWinRate | null, focusSym: string | null, focusStrategy: string | null) {
  const { getPref, setPref } = usePrefs()
  const follow = getPref<boolean>('dash', 'wrFollow', true)
  const saved = getPref<Partial<WinratePick> | null>('winrate', 'pick', null)
  const want = follow ? { strategy: focusStrategy ?? saved?.strategy, symbol: focusSym ?? saved?.symbol } : saved
  const pick = data ? resolveWinratePick(data, want) : null
  return {
    pick,
    follow,
    chooseStrategy: (strategy: string) => {
      if (!data) return
      const next = resolveWinratePick(data, { strategy, symbol: pick?.symbol })
      if (next) { setPref('winrate', 'pick', next); setPref('dash', 'wrFollow', false) }
    },
    chooseSymbol: (symbol: string) => {
      if (!pick) return
      setPref('winrate', 'pick', { strategy: pick.strategy, symbol }); setPref('dash', 'wrFollow', false)
    },
    followFocus: () => setPref('dash', 'wrFollow', true),
    // 点「策略分析」前把眼前这一对写进 winrate.pick，那一页打开的就是它（跟随状态不变）
    // Before following the link, store the pair on screen so the analysis tab opens on it.
    carry: () => { if (pick) setPref('winrate', 'pick', pick) },
  }
}

export default function WinrateTile({ data, loading, focusSym, focusStrategy }: {
  data: AdminStrategyWinRate | null
  loading: boolean
  focusSym: string | null
  focusStrategy: string | null
}) {
  const sn = useStrategyName()
  const { t } = useTranslation()
  const [now, setNow] = useState(() => new Date())
  useEffect(() => { const id = window.setInterval(() => setNow(new Date()), 60_000); return () => window.clearInterval(id) }, [])
  const { pick, follow, chooseStrategy, chooseSymbol, followFocus, carry } = useWinrateChoice(data, focusSym, focusStrategy)
  // 两个小菜单从钮里长出来（样稿 wrMenu：宽 300、圆角 26；钮在左半边就左上角对齐）
  // Two small menus grow out of their chips (sample wrMenu: 300 wide, radius 26)
  const stPop = useGrow({ label: t('dashboard.sessionWinrate.pickStrategy'), cls: 'v2-pp-lq', ghostCls: 'dsh-g-wr', radius: 26, width: 300 })
  const syPop = useGrow({ label: t('dashboard.sessionWinrate.pickSymbol'), cls: 'v2-pp-lq', ghostCls: 'dsh-g-wr', radius: 26, width: 300 })
  const row = data && pick ? data.strategies.find((s) => s.strategy === pick.strategy) : undefined
  const symRow = row && pick ? row.symbols.find((s) => s.symbol === pick.symbol) : undefined
  const hourly = symRow?.total.hourly ?? null

  // 24 根柱子按看的人所在时区排：后端的下标是 UTC 小时 / bars in the viewer's local hours
  const off = -now.getTimezoneOffset()
  const bars = useMemo(() => {
    const out: { h: number; rate: number | null; n: number }[] = []
    for (let lh = 0; lh < 24; lh++) {
      const utc = (((lh * 60 - off) / 60) % 24 + 24) % 24
      const c = hourly?.[Math.floor(utc)]
      const n = c ? c.tp + c.sl : 0
      out.push({ h: lh, rate: n > 0 ? c!.tp / n : null, n })
    }
    return out
  }, [hourly, off])
  const nowH = now.getHours()
  const cur = bars[nowH]
  const { best, worst } = bestWorstHours(hourly, now)
  const grade = cur.rate == null ? 'none' : cur.rate * 100 >= 51 ? 'good' : cur.rate * 100 >= 40 ? 'mid' : 'bad'
  const q = pick ? `?tab=analysis` : ''
  const symName = (sym: string) => t(`signals.symbolNames.${sym}`, { defaultValue: '' })

  const head = (
    <header className="dsh-tile-h">
      <h2>{t('dashboard.sessionWinrate.title')}</h2>
      {pick && data && (
        <div className="dsh-wr-pick" role="group" aria-label={t('dash2.wr.pickGroup')}>
          <button ref={stPop.btn} className="dsh-wr-chip" type="button" aria-haspopup="dialog" aria-expanded={stPop.open}
            aria-label={t('dash2.wr.stAria', { v: pick.strategy })} onClick={stPop.toggle}>
            <span className="dsh-wr-chip-t"><StratName name={pick.strategy} fallback={t('admin.winrate.strategies.unnamed')} /></span><Ic n="chevd" />
          </button>
          <button ref={syPop.btn} className="dsh-wr-chip" data-wr="sym" type="button" aria-haspopup="dialog" aria-expanded={syPop.open}
            aria-label={t('dash2.wr.symAria', { v: pick.symbol }) + (follow ? t('dash2.wr.following') : '')} onClick={syPop.toggle}>
            <span className="dsh-wr-lg" aria-hidden="true"><SymbolLogo symbol={pick.symbol} size={16} /></span>
            <span className="dsh-wr-chip-t">{pick.symbol}</span><Ic n="chevd" />
          </button>
          <GrowBody g={stPop}>
            <div className="v2-pp dsh-pp-wr">
              <MenuHead g={stPop} title={t('dash2.wr.stTitle')} />
              <div className="v2-pp-list" role="radiogroup" aria-label={t('dashboard.sessionWinrate.pickStrategy')}>
                {data.strategies.map((s) => (
                  <button key={s.strategy} type="button" role="radio" aria-checked={s.strategy === pick.strategy} className="v2-pp-row"
                    disabled={!s.symbols.length}
                    onClick={() => {
                      // 点的就是现在这个：什么都不变（跟随的继续跟随）/ same one: nothing changes, following stays
                      if (s.strategy === pick.strategy) { stPop.close(); return }
                      chooseStrategy(s.strategy); stPop.closeAfterPick()
                    }}>
                    <span className="v2-pp-t">
                      <b><StratName name={s.strategy} fallback={t('admin.winrate.strategies.unnamed')} /></b>
                      <small>{s.symbols.length ? s.symbols.map((x) => x.symbol).join(' · ') : t('dash2.wr.noSignals', { days: data.days })}</small>
                    </span>
                    <ShellIc n="check" className="v2-pp-check" />
                  </button>
                ))}
              </div>
            </div>
          </GrowBody>
          <GrowBody g={syPop}>
            <div className="v2-pp dsh-pp-wr">
              <MenuHead g={syPop} title={t('dash2.wr.symTitle')} />
              <div className="v2-pp-list" role="radiogroup" aria-label={t('dashboard.sessionWinrate.pickSymbol')}>
                <button type="button" role="radio" aria-checked={follow} className="v2-pp-row"
                  onClick={() => { if (follow) { syPop.close(); return } followFocus(); syPop.closeAfterPick() }}>
                  <span className="v2-pp-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M12 3.5v3M12 17.5v3M3.5 12h3M17.5 12h3" /></svg></span>
                  <span className="v2-pp-t"><b>{t('dash2.wr.follow')}</b><small>{t('dash2.wr.followSub')}</small></span>
                  <ShellIc n="check" className="v2-pp-check" />
                </button>
                <div className="v2-pp-sec">
                  {row?.symbols.map((s) => (
                    <button key={s.symbol} type="button" role="radio" aria-checked={!follow && s.symbol === pick.symbol} className="v2-pp-row"
                      onClick={() => {
                        if (!follow && s.symbol === pick.symbol) { syPop.close(); return }
                        chooseSymbol(s.symbol); syPop.closeAfterPick()
                      }}>
                      <SymbolLogo symbol={s.symbol} size={32} />
                      <span className="v2-pp-t"><b>{s.symbol}</b>{symName(s.symbol) && <small>{symName(s.symbol)}</small>}</span>
                      <ShellIc n="check" className="v2-pp-check" />
                    </button>
                  ))}
                </div>
              </div>
              <p className="v2-pp-foot">{t('dash2.wr.symFoot', { st: sn(pick.strategy) || t('admin.winrate.strategies.unnamed') })}</p>
            </div>
          </GrowBody>
        </div>
      )}
    </header>
  )

  if (loading || !data || !pick || !row) {
    return (
      <section className="dsh-tile dsh-wr" aria-label={t('dashboard.sessionWinrate.title')}>
        {head}
        <p className="dsh-empty">{loading ? t('common.loading') : t('dashboard.sessionWinrate.empty')}</p>
      </section>
    )
  }

  const more = (c: string) => (
    <Link className={`dsh-link dsh-wr-more ${c}`} to={`/app${q}`} onClick={carry}>{t('dash2.wr.more')}<Ic n="right" /></Link>
  )
  const xs = [0, 6, 12, 18, 23].filter((h) => Math.abs(h - nowH) > 2)
  return (
    <section className="dsh-tile dsh-wr" aria-label={t('dashboard.sessionWinrate.title')}>
      {head}
      <div className="dsh-wr-top">
        <p className="dsh-big num">{cur.rate == null ? '—' : (cur.rate * 100).toFixed(1)}{cur.rate != null && <small>%</small>}</p>
        <p className="dsh-wr-cap">
          <b>{t('dash2.wr.nowRange', { r: fmtHourRange(nowH * 60) })}</b>
          <span className={`dsh-${grade}`}>{t(`dash2.wr.grade_${grade}`)}</span>
        </p>
        {more('dsh-is-top')}
      </div>
      <BarTip />
      <div className="dsh-bars" role="img" aria-label={t('dash2.wr.barsAria', { st: sn(pick.strategy), sym: pick.symbol, r: cur.rate == null ? '—' : (cur.rate * 100).toFixed(1) + '%' })}>
        <i className="dsh-bars-ref" style={{ bottom: `${(0.5 / TOP) * 100}%` }}><em className="num">50%</em></i>
        {bars.map((b) => (
          <span key={b.h} className={`dsh-bar${b.h === nowH ? ' dsh-now' : ''}`} style={{ '--v': b.rate == null ? 0 : Math.min(1, b.rate / TOP).toFixed(3) } as CSSProperties}
            data-tip={t('dash2.wr.tip', { h: `${pad2(b.h)}:00`, r: b.rate == null ? t('dash2.wr.noData') : (b.rate * 100).toFixed(1) + '%' })} />
        ))}
      </div>
      <div className="dsh-bars-x num" aria-hidden="true">
        {xs.map((h) => <span key={h} className={Math.abs(h - nowH) <= 4 ? 'dsh-near' : undefined} style={{ left: `${((h + 0.5) / 24 * 100).toFixed(2)}%` }}>{pad2(h)}</span>)}
        <span className="dsh-now" style={{ left: `${((nowH + 0.5) / 24 * 100).toFixed(2)}%` }}>{t('dash2.wr.hourMark', { h: pad2(nowH) })}</span>
      </div>
      <div className="dsh-wr-foot">
        <dl className="dsh-wr-rank">
          <div><dt>{t('signals.analysis.hours.best')}</dt>{best.length ? best.map((h) => <dd key={h.localMinutes} className="num">{fmtHourRange(h.localMinutes).split('–')[0]}<b>{Math.round(h.rate * 100)}%</b></dd>) : <dd>—</dd>}</div>
          <div><dt>{t('signals.analysis.hours.worst')}</dt>{worst.length ? worst.map((h) => <dd key={h.localMinutes} className="num">{fmtHourRange(h.localMinutes).split('–')[0]}<b>{Math.round(h.rate * 100)}%</b></dd>) : <dd>—</dd>}</div>
        </dl>
        {more('dsh-is-foot')}
      </div>
    </section>
  )
}

function MenuHead({ g, title }: { g: Grow; title: string }) {
  const { t } = useTranslation()
  return (
    <header className="v2-pp-head">
      <h2>{title}</h2>
      <button type="button" className="v2-pp-x" data-lq-live="" onClick={g.close} aria-label={t('common.close')}><ShellIc n="x" /></button>
    </header>
  )
}
