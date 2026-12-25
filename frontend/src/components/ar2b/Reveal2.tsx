// 2.0 抽奖结果弹窗（样稿 arena-luck-v.js 的 reveal）：转盘停稳后，一块紫色玻璃从指针那颗小表扣里长出来、停在屏幕正中
// （LQ.pop，见 pops/GlassPop）。中了会员是一张翻着进来、一道光扫过的黑金属会员卡；中了礼品是一只弹进来的礼盒（后台配了图就是那张图）；
// 再来一次是那张券从上面落回来（票面就是产品的 TicketWallet，一点不改）；没中只写停在哪一格。中奖时彩纸从卡上迸出来。
// 领奖的请求和表单仍是 components/lucky/ClaimActions（useClaim / ClaimForm）。
//
// The 2.0 spin result (sample reveal): once the wheel settles, violet glass grows out of the pointer clasp and
// stops in the centre (LQ.pop via pops/GlassPop). A membership win is a black-metal card that flips in with a
// sheen; a gift pops in (or the admin's image); a retry drops the refunded ticket back in (the product's own
// TicketWallet, unchanged); a miss names the slot. Confetti bursts on a win. Claiming still goes through
// components/lucky/ClaimActions (useClaim / ClaimForm).
import { useEffect, useId, useMemo, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import type { LuckyDraw } from '../../api/luckyTypes'
import { revealCopy } from '../../utils/lucky/luckyView'
import GlassPop, { VIOLET } from '../pops/GlassPop'
import { ClaimForm, useClaim } from '../lucky/ClaimActions'
import TicketWallet from '../lucky/TicketWallet'
import PrizeTile from './PrizeTile'
import { useMotion } from '../ar2a/shared'

// 彩纸：金、银、紫三种细条（样稿 confetti）/ confetti strips in gold, silver and violet (sample confetti)
const CF = ['#e4be6a', '#f3e3b3', '#d9d9e0', '#9284ff', '#ffffff']
function Bits() {
  const bits = useMemo(() => Array.from({ length: 42 }, (_, i) => {
    const a = Math.random() * Math.PI * 2, d = 120 + Math.random() * 210, w = 2 + Math.random() * 2.5
    return {
      '--x': `${Math.round(Math.cos(a) * d)}px`, '--y': `${Math.round(Math.sin(a) * d * 0.8 - 70)}px`, '--r': `${Math.round(Math.random() * 900 - 450)}deg`,
      width: `${w.toFixed(1)}px`, height: `${(w * (2.4 + Math.random() * 2)).toFixed(1)}px`, background: CF[i % 5],
      animationDuration: `${(1.7 + Math.random() * 0.9).toFixed(2)}s`, animationDelay: `${(Math.random() * 0.14).toFixed(2)}s`,
    } as CSSProperties
  }), [])
  return <div className="dsh-lz-cf" aria-hidden="true">{bits.map((s, i) => <i key={i} className="dsh-lz-bit" style={s} />)}</div>
}

export default function Reveal2({ draw, color, again, onAgain, onClose, onChange, navigate }: {
  draw: LuckyDraw
  color: string
  // 还能再转：剩余券数（0 = 不显示「再转一次」）/ tickets left for another spin (0 hides "Spin again")
  again: number
  onAgain: () => void
  onClose: () => void
  onChange: (d: LuckyDraw) => void
  navigate: (to: string) => void
}) {
  const { t } = useTranslation()
  const motion = useMotion()
  const titleId = useId()
  const subId = useId()
  const copy = revealCopy(draw)
  const tone = copy.tone
  const win = tone === 'win'
  const claim = useClaim(draw, onChange, navigate)
  const [form, setForm] = useState(false)
  // 转盘停稳后等一拍再弹（中奖时让转盘先闪一会儿），从指针那颗表扣里长出来（样稿 950 / 320 ms）
  // wait a beat after the wheel settles (longer on a win so the wheel can flash), then grow out of the pointer
  const [shown, setShown] = useState(false)
  const [from, setFrom] = useState<HTMLElement | null>(null)
  useEffect(() => {
    const id = window.setTimeout(() => {
      setFrom(document.querySelector<HTMLElement>('.dsh-lz-pin') ?? document.querySelector<HTMLElement>('.dsh-lz-hub'))
      setShown(true)
    }, win && motion ? 950 : 320)
    return () => clearTimeout(id)
  }, [win, motion])

  const status = draw.fulfillmentStatus
  const claimable = draw.prize.kind === 'custom' && !draw.soldOut
  const claimOpen = claimable && (status === 'pending' || status === 'submitted')
  const ticketMode = draw.prize.claimMode === 'ticket'
  // 有实物要领：主操作是领奖，「再转一次」退为次要 / with a prize to claim, claiming is primary
  const showAgain = again > 0 && !claimable

  const kick = win ? t('lucky.reveal.won') : tone === 'retry' ? t('ar2b.l.rvRetryK') : draw.soldOut ? t('ar2b.l.rvSoldK') : t('ar2b.l.rvMissK')
  const title = copy.titleText ?? t(copy.titleKey ?? '', copy.params)
  const sub = copy.subKey ? t(copy.subKey, copy.params) : claimOpen ? (draw.prize.claimHint ?? '') : ''

  let art
  if (win && draw.prize.kind === 'pro_days' && !draw.prize.imageUrl) {
    art = (
      <div className="dsh-lz-card">
        <i className="dsh-lz-card-sh" aria-hidden="true" />
        <span className="dsh-lz-card-m">SIGNAL LAB</span>
        <b className="dsh-lz-card-pro">PRO</b>
        <span className="dsh-lz-card-d"><b className="num">{draw.prize.proDays}</b><small>{t('ar2b.l.rvDays')}</small></span>
        <span className="dsh-lz-card-x">MEMBER</span>
      </div>
    )
  } else if (win) {
    art = <div className="dsh-lz-rv-gift"><PrizeTile kind={draw.prize.kind} proDays={draw.prize.proDays} imageUrl={draw.prize.imageUrl} color={color} size={132} /></div>
  } else if (tone === 'retry') {
    art = <div className="dsh-lz-rv-tk"><TicketWallet unused={1} batches={[{ reason: null, issuedAt: draw.createdAt, count: 1 }]} /></div>
  } else {
    art = (
      <span className={draw.soldOut ? 'dsh-lz-chip is-sold' : 'dsh-lz-chip'} style={{ '--c': color } as CSSProperties}>
        <i aria-hidden="true" /><b>{draw.prize.name}</b>{draw.soldOut && <em>{t('ar2b.l.rvSoldTag')}</em>}
      </span>
    )
  }

  return (
    <GlassPop open={shown} onClose={onClose} from={from} labelledBy={titleId} describedBy={sub ? subId : undefined}
      width={400} radius={32} mat={VIOLET} busy={claim.busy} className="dsh-lz-rvh">
      <div className={`dsh-lz-rv is-${tone}`}>
        {win && motion && <Bits />}
        <div className="dsh-lz-rv-art">{art}</div>
        <p className="dsh-lz-rv-k">{kick}</p>
        <h2 id={titleId} className="num">{title}</h2>
        {sub && !form && <p id={subId} className="dsh-lz-rv-s">{sub}</p>}
        {win && draw.prize.description && !draw.soldOut && !form && <p className="dsh-lz-rv-d">{draw.prize.description}</p>}
        {claimable && !claimOpen && draw.adminNote && <p className="dsh-lz-rv-d">{draw.adminNote}</p>}
        {form ? (
          <div className="dsh-lz-rv-f dsh-lz-form">
            <ClaimForm draw={draw} claim={claim} submitClassName="dsh-btn dsh-primary" onCancel={() => setForm(false)} />
          </div>
        ) : (
          <div className="dsh-lz-rv-b">
            {claimOpen ? (
              <>
                <button type="button" className="dsh-btn dsh-primary" disabled={claim.busy}
                  onClick={ticketMode ? () => void claim.openTicket() : () => setForm(true)}>
                  {ticketMode
                    ? t(draw.supportTicketId ? 'lucky.viewTicket' : 'lucky.claimByTicket')
                    : t(status === 'submitted' ? 'lucky.updateClaim' : 'lucky.fillClaim')}
                </button>
                <button type="button" className="dsh-lz-rv-2" onClick={onClose}>{t('ar2b.l.rvLater')}</button>
              </>
            ) : showAgain ? (
              <>
                <button type="button" className="dsh-btn dsh-primary" onClick={onAgain}>
                  {t(tone === 'retry' ? 'lucky.reveal.spinNow' : 'lucky.reveal.again', { n: again })}
                </button>
                <button type="button" className="dsh-lz-rv-2" onClick={onClose}>{t(win ? 'lucky.reveal.keep' : 'lucky.close')}</button>
              </>
            ) : (
              <button type="button" className="dsh-btn dsh-primary" onClick={onClose}>{t(win ? 'lucky.reveal.keep' : 'lucky.close')}</button>
            )}
          </div>
        )}
        {claim.err && !form && <p className="dsh-lz-rv-d dsh-is-down" role="alert">{claim.err}</p>}
        {claimOpen && !form && <p className="dsh-lz-rv-n">{t('ar2b.l.rvNote')}</p>}
      </div>
    </GlassPop>
  )
}
