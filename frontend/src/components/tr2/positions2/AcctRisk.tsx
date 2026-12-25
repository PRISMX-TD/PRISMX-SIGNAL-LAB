// 账户卡：净值 · 风险尺 · 保证金 / account card: equity, risk ruler, margin
import { useMemo, useState, useRef, useLayoutEffect, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import type { MT5Account, Position } from '../../../api/types'
import { displaySymbol } from '../../../api/utils'
import { EMPTY } from '../../../utils/format'
import { useAcctFigures, useClosedSummary, fmtMoney, fmtSignedPct, toneOf } from '../../dash2/data'
import { readStorage, writeStorage } from '../../../utils/safeStorage'
import { usePartnerBroker } from '../../notices/PartnerBrokerCard'
import { num, atPrice, posKey, cls } from './kit'

/* ───────── 账户卡：净值 · 风险尺 · 保证金 ───────── */

export function AcctRisk({ account, equity, positions, selKey, onSelect }: {
  account: MT5Account
  equity: number | null
  positions: Position[]
  selKey: string | null
  onSelect: (key: string) => void
}) {
  const { t } = useTranslation()
  const fig = useAcctFigures(account)
  const closed = useClosedSummary(account.login)
  const { name: brokerName } = usePartnerBroker()
  const floating = positions.reduce((s, p) => s + p.profit, 0)
  const floatPct = account.balance ? (floating / account.balance) * 100 : null
  const free = equity != null && account.margin != null ? equity - account.margin : fig.free
  const cur = account.accountCurrency || 'USD'
  const eqTxt = fmtMoney(equity)
  const dot = eqTxt.lastIndexOf('.')

  const rule = useMemo(() => {
    let lo = 0, hi = 0, miss = 0
    const loSeg: { key: string; v: number; sym: string }[] = []
    const hiSeg: { key: string; v: number; sym: string }[] = []
    for (const p of positions) {
      const sl = num(p.stopLoss), tp = num(p.takeProfit)
      const vSl = sl == null ? null : atPrice(p, sl)
      const vTp = tp == null ? null : atPrice(p, tp)
      if (vSl == null || vTp == null) miss += 1
      if (vSl != null) { lo += vSl; if (vSl < -0.5) loSeg.push({ key: posKey(p), v: -vSl, sym: p.symbol }) }
      if (vTp != null) { hi += vTp; if (vTp > 0.5) hiSeg.push({ key: posKey(p), v: vTp, sym: p.symbol }) }
    }
    if (!loSeg.length && !hiSeg.length) return null
    const span = hi - lo || 1
    const z = Math.min(1, Math.max(0, (0 - lo) / span))
    const x = Math.min(1, Math.max(0, (floating - lo) / span))
    return { lo, hi, z, x, loSeg, hiSeg, miss }
  }, [positions, floating])

  const pct = (v: number) => (account.balance ? fmtSignedPct((v / account.balance) * 100, 1) : '')
  // 照样稿按图例真实的宽度算：零线离头不到 104px 时藏起那一头的「全部打到…」，别和「保本」叠字（手机上很窄）
  // Like the sample, measure the legend's real width: hide an end label when the zero line is within 104px of it
  // 手机上账户卡可以折叠（12-21）：默认折叠，只留净值和浮动；展开 / 折叠记在本机，下次打开照旧（电脑上不折叠）
  // Phones can fold the card (folded by default); the choice is kept on this device. Desktop never folds.
  const [axOpen, setAxOpen] = useState(() => readStorage('sl-trade-ax') === '1')
  const toggleAx = () => setAxOpen((o) => { writeStorage('sl-trade-ax', o ? '0' : '1'); return !o })
  const legRef = useRef<HTMLDivElement>(null)
  const [lw, setLw] = useState(600)
  useLayoutEffect(() => {
    const el = legRef.current
    if (!el) return
    const fit = () => setLw(el.clientWidth || 600)
    fit()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [rule != null])

  return (
    <article className={cls('dsh-tp-ax', !rule && 'dsh-is-flat', !axOpen && 'dsh-is-fold')} aria-label={t('tr2.acctAria')}>
      <button type="button" className="dsh-tp-fold" onClick={toggleAx} aria-expanded={axOpen} aria-label={t('tr2.acctMore')}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6.5 9.5 5.5 5.5 5.5-5.5" /></svg>
      </button>
      <div className="dsh-tp-eq">
        <p className="dsh-eyebrow">{t('tr2.equity', { cur })}</p>
        <p className="dsh-tp-big num">
          {dot > 0 ? <>{eqTxt.slice(0, dot)}<small>{eqTxt.slice(dot)}</small></> : eqTxt}
        </p>
        <p className="dsh-tp-fl num">
          <span className={toneOf(floating)}>{fmtMoney(floating, true)}</span>
          <span className={toneOf(floating)}>{fmtSignedPct(floatPct)}</span>
          <em>{t('tr2.floating')}</em>
          {closed.today != null && <><span className={toneOf(closed.today)}>{fmtMoney(closed.today, true)}</span><em>{t('tr2.todayClosed')}</em></>}
        </p>
        {/* 12-21：补回 1.0 账户条里的身份信息——在线 / 离线、账户名、交易商（网关账号回落到合作商名）、杠杆
            The v1 strip's identity facts: online state, account name, broker (gateway falls back to the partner), leverage */}
        <p className="dsh-tp-who">
          <i className={account.online ? 'dsh-lamp' : 'dsh-lamp dsh-off'} aria-hidden="true" />
          <span>{[
            t(account.online ? 'charts.account.onlineK' : 'charts.account.offlineK'),
            account.accountName,
            account.company || (account.source === 'gateway' ? brokerName : ''),
            account.leverage ? `1:${account.leverage}` : '',
          ].filter(Boolean).join(' · ')}</span>
        </p>
      </div>
      {rule && (
        <div className="dsh-tp-rule">
          <p className="dsh-tp-rt"><b>{t('tr2.ruler')}</b><span>{t('tr2.rulerHint')}</span></p>
          <div className="dsh-tp-ends num">
            <span className="dsh-is-down"><b>{fmtMoney(rule.lo, true)}</b><small>{pct(rule.lo)}</small></span>
            <span className="dsh-is-up"><small>{pct(rule.hi)}</small><b>{fmtMoney(rule.hi, true)}</b></span>
          </div>
          <div className="dsh-tp-rbar num" role="img"
            style={{ '--x': `${(rule.x * 100).toFixed(2)}%`, '--z': `${(rule.z * 100).toFixed(2)}%` } as CSSProperties}
            aria-label={t('tr2.rulerAria', { lo: fmtMoney(rule.lo, true), now: fmtMoney(floating, true), hi: fmtMoney(rule.hi, true) })}>
            <span className="dsh-tp-segs">
              <span className="dsh-tp-sg" style={{ width: `${(rule.z * 100).toFixed(2)}%` }}>
                {rule.loSeg.map((s) => (
                  <i key={s.key} className={cls('dsh-l', s.key === selKey && 'dsh-on')} style={{ flex: s.v.toFixed(1) }} onClick={() => onSelect(s.key)}
                    title={t('tr2.segTip', { sym: displaySymbol(s.sym), lv: t('dash2.sig.sl'), v: fmtMoney(-s.v, true) })} />
                ))}
              </span>
              <span className="dsh-tp-sg" style={{ width: `${((1 - rule.z) * 100).toFixed(2)}%` }}>
                {rule.hiSeg.map((s) => (
                  <i key={s.key} className={cls('dsh-w', s.key === selKey && 'dsh-on')} style={{ flex: s.v.toFixed(1) }} onClick={() => onSelect(s.key)}
                    title={t('tr2.segTip', { sym: displaySymbol(s.sym), lv: t('dash2.sig.tp'), v: fmtMoney(s.v, true) })} />
                ))}
              </span>
            </span>
            <i className="dsh-tp-zero" />
            <i className="dsh-tp-now" />
            <b className="dsh-tp-pill">{fmtMoney(floating, true)}</b>
          </div>
          <div ref={legRef} className="dsh-tp-legs" style={{ '--z': `${(rule.z * 100).toFixed(2)}%` } as CSSProperties}>
            <span style={{ visibility: rule.z * lw < 104 ? 'hidden' : undefined }}>{t('tr2.allSl')}</span>
            <span className="dsh-tp-z" style={{ transform: rule.z * lw < 16 ? 'none' : (1 - rule.z) * lw < 16 ? 'translateX(-100%)' : undefined }}>{t('tr2.breakEven')}</span>
            <span style={{ visibility: (1 - rule.z) * lw < 104 ? 'hidden' : undefined }}>{t('tr2.allTp')}</span>
          </div>
          {rule.miss > 0 && <p className="dsh-tp-miss">{t('tr2.rulerMissing', { n: rule.miss })}</p>}
        </div>
      )}
      <dl className="dsh-tp-st num">
        {/* 12-21：按 MT5 的顺序列六项，三个一排 / six figures in MT5's order, three per row */}
        <div><dt>{t('tr2.stBal')}</dt><dd>{fmtMoney(account.balance)}</dd></div>
        <div><dt>{t('tr2.stEq')}</dt><dd>{fmtMoney(equity)}</dd></div>
        <div><dt>{t('tr2.stUsed')}</dt><dd>{fmtMoney(account.margin)}</dd></div>
        <div><dt>{t('tr2.stFree')}</dt><dd>{fmtMoney(free)}</dd></div>
        <div><dt>{t('tr2.stLevel')}</dt><dd>{fig.level == null ? EMPTY : `${Math.round(fig.level).toLocaleString('en-US')}%`}</dd></div>
        <div><dt>{t('tr2.stFloat')}</dt><dd className={toneOf(floating)}>{fmtMoney(floating, true)}</dd></div>
      </dl>
    </article>
  )
}
