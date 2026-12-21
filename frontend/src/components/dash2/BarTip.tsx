// 柱子上的悬浮提示：一片小玻璃（样稿 demo.js showTip + LQ.auto('.tip', 'tip')），停在柱子正上方。
// 一直挂在 body 上，显示 / 隐藏用 visibility（半透明的那几帧玻璃照不出背后）。触屏上点按钮不出提示。
// 只管仪表盘柱状图里带 data-tip 的元素（.dsh-bars）。
//
// Hover tip over the bars: a small glass tip (sample showTip + LQ.auto('.tip', 'tip')) above the bar.
// Mounted on body once, toggled with visibility. Only for [data-tip] inside the dashboard bars.
import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))

export default function BarTip() {
  const ref = useRef<HTMLDivElement>(null)
  const txt = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const hide = () => { ref.current?.removeAttribute('data-on') }
    const over = (e: PointerEvent) => {
      const t = (e.target as Element | null)?.closest?.('.dsh-bars [data-tip]') as HTMLElement | null
      const el = ref.current
      if (!t || !el) return
      const r = t.getBoundingClientRect()
      // 字放在里面的 span：引擎在玻璃里塞了两层 <i>，不能整个换掉 / text goes in a span: the engine owns the first children
      if (txt.current) txt.current.textContent = t.getAttribute('data-tip')
      el.style.left = clamp(r.left + r.width / 2, 80, window.innerWidth - 80) + 'px'
      el.style.top = r.top + 'px'
      el.setAttribute('data-on', '')
    }
    const out = (e: PointerEvent) => { if ((e.target as Element | null)?.closest?.('.dsh-bars [data-tip]')) hide() }
    document.addEventListener('pointerover', over)
    document.addEventListener('pointerout', out)
    window.addEventListener('scroll', hide, { passive: true })
    return () => {
      document.removeEventListener('pointerover', over)
      document.removeEventListener('pointerout', out)
      window.removeEventListener('scroll', hide)
    }
  }, [])
  if (typeof document === 'undefined') return null
  return createPortal(<div ref={ref} className="dsh dsh-tip" data-lq="tip" aria-hidden="true"><span ref={txt} /></div>, document.body)
}
