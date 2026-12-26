// 右列：选中的这一笔 / right column: the selected position
import { useState, useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import type { AutoManageSettings } from '../../../api/types'
import { lotStep, minLot, isLotOnStep, roundLots, snapLot, displaySymbol, fmtLots, baseSymbol } from '../../../api/utils'
import { useGlobalQuote } from '../../../store/live'
import { EMPTY } from '../../../utils/format'
import { MsTagButton } from '../../ms2/MsPick'
import { useManualStrategies } from '../../../utils/manualStrategies'
import SymbolLogo from '../../charts/pro/SymbolLogo'
import { fmtMoney, fmtPrice, toneOf } from '../../dash2/data'
import Ic from '../../dash2/Ic'
import LqSlider from '../../lq/LqSlider'
import SigKChart, { K_TFS, type KTf, type KLevels } from '../../sig2/SigKChart'
import { nextOf } from '../Risk2'
import { guessDigits, posKey, ordKey, num, useKOpen, useArm, dirOf, atPrice, cls, rOf, rTxt, type Item, type Toast } from './kit'
import type { Actions } from './actions'

/* ───────── 右：选中的这一笔 ───────── */

type Field = 'price' | 'sl' | 'tp'

export function Detail({ item, actions, externalClosing, auto, onRisk, compact, onToast }: { item: Item; actions: Actions; externalClosing: boolean; auto: AutoManageSettings | null; onRisk?: () => void; compact?: boolean; onToast: Toast }) {
  const { t } = useTranslation()
  const pos = item.k === 'pos'
  const p = pos ? item.p : null
  const o = pos ? null : item.o
  const sym = pos ? item.p.symbol : item.o.symbol
  const side = pos ? item.p.side : item.o.side
  const buy = side === 'BUY'
  const q = useGlobalQuote(sym)
  const d = q?.digits ?? guessDigits(pos ? item.p.entryPrice : item.o.price)
  const tick = 10 ** -d
  const cur = pos ? (p!.currentPrice ?? (buy ? q?.bid : q?.ask) ?? null) : ((buy ? q?.ask : q?.bid) ?? null)
  const key = pos ? posKey(p!) : ordKey(o!)
  const orig: Record<Field, number | null> = {
    price: pos ? null : o!.price,
    sl: num(pos ? p!.stopLoss : o!.stopLoss),
    tp: num(pos ? p!.takeProfit : o!.takeProfit),
  }
  const [tf, setTf] = useState<KTf>('M15')
  const [kOpen, setKOpen] = useKOpen()
  const [draft, setDraft] = useState<Partial<Record<Field, string>>>({})
  const [part, setPart] = useState<string>('')
  const [armed, setArmed] = useState(false)
  const [ask, setAsk] = useArm()
  const msOff = useManualStrategies().off
  const login = pos ? p!.login : o!.login, ticket = pos ? p!.ticket : o!.ticket
  // 换了一笔：草稿、部分平仓手数、确认态都清掉 / a different trade: reset the draft, partial lots and armed state
  useEffect(() => { setDraft({}); setPart(''); setArmed(false); setAsk(false) }, [key]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!armed) return
    const id = window.setTimeout(() => setArmed(false), 3500)
    return () => window.clearTimeout(id)
  }, [armed])

  const text = (f: Field) => draft[f] ?? (orig[f] == null ? '' : orig[f]!.toFixed(d))
  const val = (f: Field): number | null => {
    const s = text(f).trim()
    if (s === '') return null
    const n = Number(s)
    return Number.isFinite(n) && n > 0 ? n : NaN
  }
  const base = pos ? cur : val('price')
  // 方向校验：和开仓弹窗、旧持仓卡同一条规则（买单止损在下、止盈在上，卖单相反）；挂单按挂单价比
  // Direction check, same rule as the order modal and the old card; pending orders compare with their own price
  const bad = (f: Field): boolean => {
    const v = val(f)
    if (v == null) return false
    if (Number.isNaN(v)) return true
    if (f === 'price' || base == null || !Number.isFinite(base)) return false
    return f === 'sl' ? (buy ? v >= base : v <= base) : (buy ? v <= base : v >= base)
  }
  const fields: Field[] = pos ? ['sl', 'tp'] : ['price', 'sl', 'tp']
  const same = (a: number | null, b: number | null) => (a == null && b == null) || (a != null && b != null && Math.abs(a - b) < tick / 2)
  const dirty = fields.filter((f) => !same(val(f), orig[f]))
  const invalid = fields.some(bad)

  const setF = (f: Field, v: number | null) => setDraft((x) => ({ ...x, [f]: v == null ? '' : v.toFixed(d) }))
  const nudge = (f: Field, s: 1 | -1) => {
    const v = val(f)
    const from = v != null && Number.isFinite(v) ? v : (f === 'price' ? (cur ?? 0) : (base ?? cur ?? 0))
    setF(f, Math.max(tick, from + s * tick * 10))
  }
  const entry = pos ? p!.entryPrice ?? null : val('price')
  const slV = val('sl')
  // 1 : 2 / 1 : 3 按原来的止损算风险（和 R 一样），止损挪到开仓价之后照样能用 / measured from the existing stop, like R
  const slRef = orig.sl ?? (slV != null && Number.isFinite(slV) ? slV : null)
  const risk = entry != null && slRef != null ? Math.abs(entry - slRef) : null
  const quick = {
    be: pos && entry != null && cur != null && (cur - entry) * dirOf(side) > 0,
    half: pos && entry != null && cur != null && (cur - entry) * dirOf(side) > 0,
    rr: entry != null && risk != null && risk > 0,
  }

  const levels = useMemo<KLevels | null>(() => {
    const e = pos ? p!.entryPrice : val('price')
    if (e == null || !Number.isFinite(e)) return null
    const s = val('sl'), tpv = val('tp')
    return { entry: e, sl: s != null && Number.isFinite(s) ? s : null, tp: tpv != null && Number.isFinite(tpv) ? tpv : null, bornMs: null, endMs: null, side }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在价位本身变化时重画线 / redraw only when the levels change
  }, [pos, p?.entryPrice, text('price'), text('sl'), text('tp'), side])

  const note = (f: Field): string => {
    const v = val(f)
    if (v == null) return f === 'price' ? '' : t('tr2.unset')
    if (Number.isNaN(v)) return t('positions.invalidVolume')
    if (bad(f)) return t(f === 'sl' ? 'order.slWrongSide' : 'order.tpWrongSide')
    const pts = cur == null ? EMPTY : Math.round(Math.abs(v - cur) / tick).toLocaleString('en-US')
    if (!pos || f === 'price') return t('tr2.atPrice', { pts })
    const m = atPrice(p!, v)
    return t(f === 'sl' ? 'tr2.atSl' : 'tr2.atTp', { v: m == null ? EMPTY : fmtMoney(m, true), pts })
  }
  const head = (f: Field) => {
    if (!pos || f === 'price') return null
    const v = val(f)
    const m = v != null && Number.isFinite(v) ? atPrice(p!, v) : null
    return m == null ? null : <b className={cls('num', m > 0 ? 'dsh-is-up' : m < 0 ? 'dsh-is-down' : '')}>{fmtMoney(m, true)}</b>
  }
  const label = (f: Field) => (f === 'price' ? t('tr2.price') : f === 'sl' ? t('dash2.sig.sl') : t('dash2.sig.tp'))

  const apply = async () => {
    if (invalid || !dirty.length || actions.busy) return
    let ok: boolean
    if (pos) ok = await actions.modify(p!, val('sl'), val('tp'))
    else {
      const edit: { price?: number; stopLoss?: number; takeProfit?: number } = {}
      for (const f of dirty) {
        const v = val(f)
        if (f === 'price') { if (v != null) edit.price = v }
        else edit[f === 'sl' ? 'stopLoss' : 'takeProfit'] = v ?? 0
      }
      ok = await actions.modifyPending(o!, edit)
    }
    if (ok) setDraft({})
  }

  // 部分平仓 / partial close
  const vol = pos ? p!.volume : 0
  const step = lotStep(sym)
  const partV = part.trim() === '' ? vol : Number(part)
  const partOk = pos && Number.isFinite(partV) && partV >= minLot(sym) && partV <= vol + 1e-9 && isLotOnStep(partV, sym)
  const pickPart = (f: number) => { setArmed(false); setPart(String(f >= 1 ? roundLots(vol) : Math.max(minLot(sym), snapLot(vol * f, sym)))) }
  const closing = externalClosing || actions.closing === key
  const goPart = () => {
    if (!partOk || actions.busy || closing) return
    if (!armed) { setArmed(true); return }
    setArmed(false)
    void actions.close(p!, partV >= vol - 1e-9 ? null : roundLots(partV))
  }

  return (
    <article className={cls('dsh-pd', closing && 'dsh-is-closing', compact && 'dsh-is-compact')} aria-label={t('tr2.detailAria')}>
      <header className="dsh-pd-head">
        <div className="dsh-pd-id">
          <SymbolLogo symbol={sym} size={46} />
          <div>
            <h2>{displaySymbol(sym)}
              <span className={cls('dsh-side', buy ? 'dsh-up' : 'dsh-down')}>{pos ? (buy ? t('common.buy') : t('common.sell')) : t(`order.pending.type.${o!.type}`)}</span>
              <span className="num">{t('dash2.pos.lots', { n: fmtLots(pos ? p!.volume : o!.volume) })}</span>
            </h2>
            <p className="num">{pos ? t('tr2.openAt', { p: fmtPrice(p!.entryPrice, d) }) : t('tr2.restsAt', { lots: fmtLots(o!.volume), p: fmtPrice(o!.price, d) })}
              {(pos ? p!.ticket : o!.ticket) ? <> · {t('tr2.ticket', { tk: pos ? p!.ticket : o!.ticket })}</> : null}</p>
            {!compact && login && ticket ? <MsTagButton login={login} ticket={ticket} symbol={sym} onToast={onToast} className="dsh-pd-ms" /> : null}
          </div>
        </div>
        {pos ? (
          <div className="dsh-pd-pl num"><small>{t('tr2.floatPl')}</small><b className={toneOf(p!.profit)}>{fmtMoney(p!.profit, true)}</b>{rOf(p!) != null && <i>{rTxt(rOf(p!)!)}</i>}</div>
        ) : (
          <div className="dsh-pd-pl num"><small>{t('tr2.gap')}</small><b>{cur == null ? EMPTY : t('tr2.pts', { n: Math.round(Math.abs(cur - o!.price) / tick).toLocaleString('en-US') })}</b><i>{t('tr2.nowPx', { p: fmtPrice(cur, d) })}</i></div>
        )}
        <button className={cls('dsh-tbtn dsh-pd-x', ask && 'dsh-is-arm')} type="button" disabled={actions.busy || closing || !(pos ? p!.ticket : o!.ticket)}
          onClick={() => { if (!ask) { setArmed(false); setAsk(true); return } setAsk(false); if (pos) void actions.close(p!, null); else void actions.cancelPending(o!) }}>
          {closing ? `${t('charts.dock.closing')}…` : ask ? (pos ? t('tr2.armClose') : t('tr2.armCancel')) : pos ? t('tr2.close') : t('tr2.cancel')}
        </button>
      </header>

      <div className={cls('dsh-pd-edit', !pos && 'dsh-is-3')}>
        {fields.map((f) => (
          <div key={f} className={cls('dsh-ed', dirty.includes(f) && 'dsh-is-dirty', bad(f) && 'dsh-is-bad')}>
            <p className="dsh-ed-h"><label htmlFor={`tr2-${key}-${f}`}>{label(f)}</label>{head(f)}</p>
            <div className="dsh-ed-s">
              <button type="button" onClick={() => nudge(f, -1)} aria-label={t('tr2.lower', { f: label(f) })}>−</button>
              <input id={`tr2-${key}-${f}`} className="num" inputMode="decimal" autoComplete="off" value={text(f)}
                onChange={(e) => setDraft((x) => ({ ...x, [f]: e.target.value.replace(/[^\d.]/g, '') }))} />
              <button type="button" onClick={() => nudge(f, 1)} aria-label={t('tr2.higher', { f: label(f) })}>+</button>
            </div>
            <p className="dsh-ed-n num">{note(f)}</p>
          </div>
        ))}
        <div className="dsh-ed-q">
          {/* 窄屏：保本已经在卡片下面那排快捷按钮里，这里不重复；文字用短的 / narrow: break-even lives in the quick row; short labels */}
          {pos && !compact && <button type="button" disabled={!quick.be} onClick={() => setF('sl', entry)}>{t('tr2.qBe')}</button>}
          {pos && <button type="button" disabled={!quick.half} onClick={() => setF('sl', entry! + (cur! - entry!) / 2)}>{compact ? t('tr2.qs.half') : t('tr2.qHalf')}</button>}
          <button type="button" disabled={!quick.rr} onClick={() => setF('tp', entry! + dirOf(side) * risk! * 2)}>{compact ? t('tr2.qs.rr2') : t('tr2.qRr2')}</button>
          <button type="button" disabled={!quick.rr} onClick={() => setF('tp', entry! + dirOf(side) * risk! * 3)}>{compact ? t('tr2.qs.rr3') : t('tr2.qRr3')}</button>
        </div>
      </div>

      {dirty.length > 0 && (
        <div className="dsh-pd-apply">
          <span className="dsh-ap-l num">
            {dirty.map((f) => (
              <span key={f}><em>{label(f)}</em>{orig[f] == null ? EMPTY : fmtPrice(orig[f], d)}<Ic n="right" /><b>{val(f) == null ? t('tr2.cleared') : text(f)}</b></span>
            ))}
          </span>
          <button className="dsh-tbtn" type="button" onClick={() => setDraft({})}>{t('tr2.revert')}</button>
          <button className="dsh-btn dsh-primary dsh-pd-go" type="button" disabled={invalid || actions.busy} onClick={() => void apply()}>{t('tr2.apply')}</button>
        </div>
      )}

      {/* 窄屏卡片上已经有「部分平仓」（PartPop），这里不重复 / narrow cards already carry partial close */}
      {pos && !compact && (
        <div className="dsh-pd-close">
          <div className="dsh-cl-h">
            <b>{t('tr2.partClose')}</b>
            <div className="dsh-cl-q" role="group" aria-label={t('tr2.partAria')}>
              {/* 仓位小时几个比例会落到同一个手数：重复的、等于整笔的不能点，亮的只留一个 / on a small trade, ratios that repeat or equal the whole size are disabled */}
              {(() => {
                const F = [0.25, 0.5, 0.75, 1], near = (a: number, b: number) => Math.abs(a - b) < step / 2
                const L = F.map((f) => (f >= 1 ? roundLots(vol) : Math.min(roundLots(vol), Math.max(minLot(sym), snapLot(vol * f, sym)))))
                const dup = (i: number) => F[i] < 1 && (near(L[i], roundLots(vol)) || L.slice(0, i).some((l) => near(l, L[i])))
                const on = L.findIndex((l, i) => !dup(i) && near(partV, l))
                return F.map((f, i) => (
                  <button key={f} type="button" aria-pressed={i === on} disabled={dup(i)} onClick={() => pickPart(f)}>{f >= 1 ? t('tr2.all') : `${f * 100}%`}</button>
                ))
              })()}
            </div>
          </div>
          <div className="dsh-cl-b">
            {/* 样稿：一条滑杆拖手数（最少一手的最小单位，最多整笔）；小到分不了时不出 / sample: a slider for the lots; hidden when the trade can't be split */}
            {vol - minLot(sym) >= step - 1e-9 && (
              <div className="dsh-cl-sl">
                <LqSlider className="dsh-rk-range" aria-label={t('tr2.volAria')} valueText={(v) => t('dash2.pos.lots', { n: fmtLots(v) })}
                  min={minLot(sym)} max={roundLots(vol)} step={step} value={Number.isFinite(partV) ? partV : vol}
                  onChange={(v) => { setArmed(false); setPart(String(roundLots(v))) }} />
              </div>
            )}
            {/* 自己填手数（电脑版，样稿 .cl-in）：和滑杆、比例、「平掉 x 手」同一个值；超范围或不在步长上标红，回车 / 离开时吸附到步长、夹在 [最小手数, 整笔]
                Typed lots (desktop, the sample's .cl-in): same value as the slider / ratios / button; red when out of range or off-step,
                snapped and clamped on Enter or blur */}
            {vol - minLot(sym) >= step - 1e-9 && <label className={cls('dsh-cl-in', !partOk && part.trim() !== '' && 'dsh-is-bad')}>
              <input className="num" inputMode="decimal" autoComplete="off" aria-label={t('tr2.volAria')}
                value={part === '' ? fmtLots(vol) : part}
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => { setArmed(false); setPart(e.target.value.replace(/[^\d.]/g, '')) }}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() } }}
                onBlur={() => setPart((s) => {
                  const v = Number(s)
                  if (s.trim() === '' || !Number.isFinite(v) || v <= 0) return ''
                  return String(Math.min(roundLots(vol), Math.max(minLot(sym), snapLot(v, sym))))
                })} />
              <b aria-hidden="true">{t('charts.dock.mgUnit')}</b>
            </label>}
            <button className={cls('dsh-tbtn dsh-cl-go num', armed && 'dsh-is-arm')} type="button" disabled={!partOk || actions.busy || closing} onClick={goPart}>
              {armed ? t('tr2.confirmLots', { n: fmtLots(partV) }) : t('charts.dock.closeLots', { lots: fmtLots(partV) })}
              {!armed && pos && vol > 0 && Number.isFinite(partV) && <span className={toneOf(p!.profit * partV / vol)}>{fmtMoney(p!.profit * partV / vol, true)}</span>}
            </button>
          </div>
        </div>
      )}

      {/* 窄屏把上面的头部整个藏掉了（品种、盈亏、平仓卡片上都有），贴策略单独放一行
          Narrow: the header above is hidden (the card already shows it), so the strategy tag gets its own row */}
      {compact && !msOff && login && ticket ? (
        <div className="dsh-pd-auto dsh-pd-msr">
          <span className="dsh-au-ic" aria-hidden="true"><Ic n="layers" /></span>
          <span><b>{t('ms2.tkLabel')}</b></span>
          <MsTagButton login={login} ticket={ticket} symbol={sym} onToast={onToast} />
        </div>
      ) : null}
      {pos && auto && (
        <p className="dsh-pd-auto">
          <span className="dsh-au-ic" aria-hidden="true"><Ic n="target" /></span>
          <span><b>{t('tr2.pd.auto')}</b> {auto.enabled ? nextOf(p!, auto, t).text : t('tr2.pd.off')}</span>
          {onRisk && <button className="dsh-link" type="button" onClick={onRisk}>{auto.enabled ? t('tr2.pd.adjust') : t('tr2.pd.turnOn')}<Ic n="right" /></button>}
        </p>
      )}
      {/* 样稿方案 A（12-20）：操作在前，K 线退到最下面、默认收起，点开才画；开 / 收记在本机，各笔共用
          Sample plan A: actions first, the chart sits last and starts folded, drawn only when opened; the choice is remembered */}
      <div className="dsh-pd-k">
        <div className="dsh-pd-kh">
          <button type="button" className="dsh-pd-kt" aria-expanded={kOpen} aria-controls={`tr2-${key}-k`} onClick={() => setKOpen(!kOpen)}>
            <Ic n="chevd" /><span>{t('tr2.seeOnChart')}</span>
          </button>
          <Link className="dsh-link" to={`/charts?symbol=${encodeURIComponent(sym)}`}>{t('tr2.openChart')}<Ic n="right" /></Link>
        </div>
        {kOpen && (
          <div className="dsh-pd-kin" id={`tr2-${key}-k`}>
            <div className="dsh-pd-kbar">
              {/* 样稿 #ktf 用的是大透镜参数（6/6/4），所以不挂 dsh-sm（那个登记成小透镜），尺寸在 v2-trade.css 里照 .sgm.sm 给
                  sample #ktf uses the big lens options, so no dsh-sm (registered as the small lens); sizes copied from .sgm.sm */}
              <div className="dsh-sgm dsh-pd-tf" role="group" aria-label={t('sig2.ktf')}>
                {K_TFS.map((k) => <button key={k} type="button" aria-pressed={tf === k} onClick={() => setTf(k)}>{k}</button>)}
              </div>
            </div>
            <div className="dsh-pd-chart">
              <SigKChart symbol={baseSymbol(sym)} tf={tf} levels={levels} digits={d} onLegend={() => {}} ema={false} />
            </div>
          </div>
        )}
      </div>
    </article>
  )
}
