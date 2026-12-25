// 2.0「我的奖品」的一行（样稿 竞技场.html → 幸运轮盘 → 我的奖品）：图、名字和哪一期几点抽中、领奖进度、按钮或状态。
// 领奖的请求、表单和工单跳转都还是 components/lucky/ClaimActions 那一套（useClaim / ClaimForm）。
//
// One row on the 2.0 My prizes page: art, name with round and time, claim progress, then a button or the
// status. Claiming still goes through components/lucky/ClaimActions (useClaim / ClaimForm).
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { LuckyDraw } from '../../api/luckyTypes'
import { parseTime } from '../../api/utils'
import { ClaimForm, useClaim } from '../lucky/ClaimActions'
import PrizeTile from './PrizeTile'
import GlassPop from '../pops/GlassPop'
import Ic from '../dash2/Ic'
import { slotColor } from '../lucky/wheelArt'
import { cls } from './countdown'

const clockOf = (iso: string) => {
  const d = parseTime(iso)
  return d ? d.toLocaleTimeString('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit' }) : '--:--'
}

export default function PrizeSlip2({ draw, onChange, navigate }: {
  draw: LuckyDraw; onChange: (d: LuckyDraw) => void; navigate: (to: string) => void
}) {
  const { t } = useTranslation()
  const claim = useClaim(draw, onChange, navigate)
  const [form, setForm] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  const status = draw.fulfillmentStatus
  const custom = draw.prize.kind === 'custom'
  const open = custom && (status === 'pending' || status === 'submitted')
  const ticket = draw.prize.claimMode === 'ticket'
  const sub = open ? (status === 'submitted' && !ticket ? draw.claimInfo : draw.prize.claimHint) : draw.adminNote
  // 进度：礼品 中奖 → 领奖信息 → 寄出；会员 中奖 → 已到账 / progress: gift won → info → sent; membership won → credited
  const steps = custom
    ? [t('ar2b.l.trWon'), t(ticket ? 'ar2b.l.trTicket' : 'ar2b.l.trInfo'), t('ar2b.l.trSent')]
    : [t('ar2b.l.trWon'), t('lucky.status.auto_done')]
  // 现在走到第几步：待领取停在「领奖信息」，处理中停在「寄出」，其余全部走完
  // Current step: pending waits at "info", submitted at "sent", everything else is complete
  const at = status === 'pending' ? 1 : status === 'submitted' ? 2 : steps.length
  const tone = status === 'pending' ? 's-todo' : status === 'cancelled' ? 's-void' : ''
  return (
    <li className={cls('dsh-lz-slip', tone)}>
      <PrizeTile kind={draw.prize.kind} proDays={draw.prize.proDays} color={slotColor(draw.prize.color, draw.slotIndex ?? 0)} imageUrl={draw.prize.imageUrl} size={52} muted={status === 'cancelled'} />
      <div className="dsh-lz-slip-t">
        <b className="rtl-auto">{draw.prize.name}</b>
        <small className="num">{draw.roundName ? `${draw.roundName} · ` : ''}{clockOf(draw.createdAt)}</small>
        {sub && <p className="rtl-auto">{sub}</p>}
        {claim.err && !form && <p className="dsh-is-down">{claim.err}</p>}
      </div>
      {status === 'cancelled' ? (
        <p className="dsh-lz-trk-x">{t('lucky.status.cancelled')}</p>
      ) : (
        <ol className="dsh-lz-trk" aria-label={t(`lucky.status.${status}`)}>
          {steps.map((s, i) => (
            <li key={i} className={i < at ? 'is-done' : i === at ? 'is-now' : ''}>{s}</li>
          ))}
        </ol>
      )}
      <div className="dsh-lz-slip-x">
        {open ? (
          <button ref={btn} type="button" className={status === 'pending' ? 'dsh-btn dsh-primary' : 'dsh-tbtn'} disabled={claim.busy} aria-haspopup={ticket ? undefined : 'dialog'}
            onClick={ticket ? claim.openTicket : () => setForm(true)}>
            {ticket
              ? t(draw.supportTicketId ? 'lucky.viewTicket' : 'lucky.claimByTicket')
              : t(status === 'submitted' ? 'lucky.updateClaim' : 'lucky.fillClaim')}
          </button>
        ) : (
          <span className={cls('dsh-lz-stt', status === 'cancelled' && 'is-void')}>{t(`lucky.status.${status}`)}</span>
        )}
      </div>
      {/* 领奖信息：从按钮里长出一块玻璃小窗（样稿 formView）/ the claim info dialog grows out of the button (sample formView) */}
      <GlassPop open={form} onClose={() => setForm(false)} from={btn.current} label={t('ar2b.l.trInfo')} width={400} radius={32} busy={claim.busy} className="dsh-lz-ffh">
        <div className="dsh-lz-ff">
          <header className="dsh-ab-pph">
            <h2>{t('ar2b.l.trInfo')}</h2>
            <button type="button" className="dsh-ab-xb" aria-label={t('common.close')} disabled={claim.busy} onClick={() => setForm(false)}><Ic n="x" /></button>
          </header>
          <div className="dsh-lz-ff-p">
            <PrizeTile kind={draw.prize.kind} proDays={draw.prize.proDays} color={slotColor(draw.prize.color, draw.slotIndex ?? 0)} imageUrl={draw.prize.imageUrl} size={48} />
            <span><b className="rtl-auto">{draw.prize.name}</b>{draw.roundName && <small className="rtl-auto">{draw.roundName}</small>}</span>
          </div>
          <div className="dsh-lz-form">
            <ClaimForm draw={draw} claim={claim} submitClassName="dsh-btn dsh-primary" onCancel={() => setForm(false)} />
          </div>
        </div>
      </GlassPop>
    </li>
  )
}
