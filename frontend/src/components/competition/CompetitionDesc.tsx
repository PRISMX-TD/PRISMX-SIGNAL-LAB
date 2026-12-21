import { useEffect, useId, useRef, useState } from 'react'
import type { TFunction } from 'i18next'
import GlassPop from '../pops/GlassPop'
import Ic from '../dash2/Ic'

// 比赛简介：按后台填写的换行/空行原样显示；超过限高就折叠，底部渐隐 +「查看更多」，
// 点开弹窗看全文。是否溢出靠实测 scrollHeight，而不是数字数——空行多的短文同样会超高。
// Competition blurb: newlines/blank lines render as typed in admin; past the max
// height it clamps with a fade and a "Read more" that opens the full text in a
// dialog. Overflow is measured (scrollHeight), not counted in characters — a
// short text with many blank lines can still overflow.
export default function CompetitionDesc({ title, text, t }: { title: string; text: string; t: TFunction }) {
  const boxRef = useRef<HTMLParagraphElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const [overflows, setOverflows] = useState(false)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [text])

  return (
    <>
      <p ref={boxRef} className={`cmp-desc is-clamped${overflows ? ' is-overflowing' : ''}`}>{text}</p>
      {overflows && (
        <button ref={more} type="button" className="cmp-desc-more" aria-haspopup="dialog" onClick={() => setOpen(true)}>
          {t('competition.readMore')} →
        </button>
      )}
      {/* 全文：2.0 的玻璃弹窗（pops/GlassPop），从「阅读全文」那颗钮里长出来、停在屏幕正中；
          遮罩、Esc、点外面、Tab 困在里面、锁页面滚动、还焦点都由引擎做。
          Full text: the 2.0 glass dialog, grown out of the "Read more" button and centred; scrim,
          Escape, outside click, focus trap, scroll lock and focus return come from the engine. */}
      <GlassPop open={open} onClose={() => setOpen(false)} from={more.current} labelledBy={titleId} width={600} radius={32}
        className="dsh-ab-dlg v2p-desc">
        <header className="dsh-ab-pph">
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="dsh-ab-xb" aria-label={t('competition.descClose')} onClick={() => setOpen(false)}><Ic n="x" /></button>
        </header>
        <p className="cmp-desc v2p-desc-tx">{text}</p>
      </GlassPop>
    </>
  )
}
