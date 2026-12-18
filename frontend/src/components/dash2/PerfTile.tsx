// 2.0 仪表盘的我的交易表现：胜率大字（全部账户、近 N 天，口径和原来的卡一样，写在标题右边）、
// 本月净盈亏和本月累计曲线（当前账户的平仓记录算出来）、盈亏笔数条；开了等级系统的人还有一块「综合胜率」。
// 样稿右下角的「交易评分」产品里没有算法，先不放，换成持仓笔数。
//
// Trading performance: win rate (all accounts, last N days, scope shown in the header), this
// month's net P/L and running curve for the current account, the win/loss bar, and the
// gamification block when enabled. The sample's "score" has no algorithm in the product yet.
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { gamificationApi, orderApi } from '../../api/client'
import type { GamificationWinRateSummary, PersonalWinRate } from '../../api/types'
import { useAuth } from '../../store/auth'
import { useLive } from '../../store/live'
import { usePollWhileVisible, winratePollMs } from '../../utils/usePollWhileVisible'
import Ic from './Ic'
import { fmtMoney, toneOf } from './data'

function curvePaths(vals: number[], w: number, h: number) {
  if (vals.length < 2) return null
  let lo = Math.min(...vals), hi = Math.max(...vals)
  if (hi === lo) { hi += 1; lo -= 1 }
  const pts = vals.map((v, i) => [i / (vals.length - 1) * w, 3 + (h - 6) * (1 - (v - lo) / (hi - lo))])
  const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join('')
  return { line, area: `${line}L${w} ${h}L0 ${h}Z` }
}

export default function PerfTile({ month, curve, currency, hidden }: {
  month: number | null
  curve: number[]
  currency: string
  hidden: boolean
}) {
  const { t } = useTranslation()
  const { user } = useAuth()
  const { closedTradeTick, wsConnected } = useLive()
  const [data, setData] = useState<PersonalWinRate | null>(null)
  const [gwr, setGwr] = useState<GamificationWinRateSummary | null>(null)
  usePollWhileVisible((cur) => orderApi.winrate().then((r) => { if (cur()) setData(r) }), () => winratePollMs(wsConnected), [closedTradeTick])
  const gOn = !!user?.gamificationVisible
  useEffect(() => { if (!gOn) setGwr(null) }, [gOn])
  usePollWhileVisible((cur) => gamificationApi.winrateSummary().then((r) => { if (cur()) setGwr(r) }), () => winratePollMs(wsConnected), [], { enabled: gOn })

  const pct = data?.winRate != null ? Math.round(data.winRate * 100) : null
  const cp = curvePaths(curve, 240, 52)
  const gPct = gwr?.winRate != null ? Math.round(gwr.winRate * 100) : null

  return (
    <section className="dsh-tile dsh-perf" aria-label={t('winrate.personalTitle')}>
      <header className="dsh-tile-h">
        <h2>{t('winrate.personalTitle')}</h2>
        {data && <span className="dsh-meta">{t('dash2.perf.meta', { days: data.windowDays, n: data.totalResolved })}</span>}
      </header>
      <div className="dsh-perf-top">
        <div>
          <p className="dsh-big num">{pct ?? '—'}{pct != null && <small>%</small>}</p>
          <p className="dsh-cap">{t('dash2.perf.winRate')}</p>
        </div>
        <div className="dsh-perf-r">
          <p className={`dsh-perf-pl num ${hidden ? '' : toneOf(month)}`}>{hidden ? '••••' : fmtMoney(month, true)}</p>
          <p className="dsh-cap">{t('dash2.perf.month', { ccy: currency })}</p>
        </div>
      </div>
      {data && data.wins + data.losses > 0 ? (
        <>
          <div className="dsh-wl" role="img" aria-label={t('dash2.perf.wlAria', { w: data.wins, l: data.losses })}>
            <span className="dsh-w" style={{ flex: data.wins }} /><span className="dsh-l" style={{ flex: data.losses }} />
          </div>
          <div className="dsh-wl-legend">
            <span><i className="dsh-k dsh-up" />{t('dash2.perf.wins')} <b className="num">{data.wins}</b> {t('dash2.acct.unit')}</span>
            <span><i className="dsh-k dsh-down" />{t('dash2.perf.losses')} <b className="num">{data.losses}</b> {t('dash2.acct.unit')}</span>
          </div>
        </>
      ) : (
        <p className="dsh-perf-none">{t('winrate.noData')}</p>
      )}
      <div className="dsh-perf-curve">
        <svg viewBox="0 0 240 52" preserveAspectRatio="none" aria-hidden="true">
          {cp && !hidden && <><path className="dsh-a" d={cp.area} /><path className="dsh-l" d={cp.line} /></>}
        </svg>
        <p className="dsh-perf-score">
          {t('dash2.perf.curve')}
          <span>{t('dash2.perf.open')} <b className="num">{data?.openPositions ?? '—'}</b></span>
        </p>
      </div>
      {gwr && (
        <Link to="/achievements" className="dsh-perf-g">
          <span>{t('gamification.winRateCard.combined')} <b className="num">{gPct != null ? `${gPct}%` : '—'}</b></span>
          <span className="dsh-dim">
            {gwr.isMaxLevel ? t('gamification.maxLevel')
              : gwr.nextWinRateTarget != null ? (gwr.metNext ? t('gamification.winRateCard.metNext') : gwr.gapPct != null ? t('gamification.winRateCard.toNext', { pct: gwr.gapPct }) : '')
              : gwr.remainingToNext != null ? t('gamification.remainingToNext', { count: gwr.remainingToNext }) : ''}
          </span>
          <Ic n="right" />
        </Link>
      )}
    </section>
  )
}
