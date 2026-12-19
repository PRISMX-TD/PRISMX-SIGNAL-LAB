// 2.0 经典图表的悬浮提示：一片小玻璃（样稿 demo.js 的 showTip + LQ.auto('.tip', 'tip')）。
// 鼠标移到带 data-tip 的按钮上就出现在它上方（贴着屏幕顶的出在下面，竖着的工具条出在右边）；
// 触屏点按钮不出提示；按钮的面板正开着也不出。显示 / 隐藏用 visibility：半透明的那几帧玻璃照不出背后。
// Hover tips for the 2.0 classic chart: a small glass piece above any [data-tip] control inside the
// page or its menus (below when near the top edge, to the right for the vertical rail).
import { useEffect } from 'react'

const SCOPE = '.dsh-ch [data-tip], .dsh-chm [data-tip]'

export default function ChTips() {
  useEffect(() => {
    const tip = document.createElement('div')
    tip.className = 'dsh-ch-tip'
    tip.setAttribute('aria-hidden', 'true')
    tip.setAttribute('data-lq', 'tip')
    document.body.appendChild(tip)
    const of = (e: Event) => {
      const t = e.target as Element | null
      return t && t.closest ? (t.closest(SCOPE) as HTMLElement | null) : null
    }
    const show = (el: HTMLElement) => {
      if (el.getAttribute('aria-expanded') === 'true') return
      const text = el.getAttribute('data-tip')
      if (!text) return
      const r = el.getBoundingClientRect()
      const box = el.closest('[data-tips]')
      const side = box ? box.getAttribute('data-tips') || '' : r.top < 48 ? 'b' : ''
      tip.textContent = text
      const x = side === 'r' ? r.right : side === 'l' ? r.left : Math.max(80, Math.min(window.innerWidth - 80, r.left + r.width / 2))
      const y = side === 'b' ? r.bottom : side ? r.top + r.height / 2 : r.top
      tip.style.left = `${x}px`
      tip.style.top = `${y}px`
      tip.setAttribute('data-side', side)
      tip.classList.add('on')
    }
    const hide = () => tip.classList.remove('on')
    const over = (e: PointerEvent) => {
      const el = of(e)
      if (el && !(e.pointerType === 'touch' && el.tagName === 'BUTTON')) show(el)
    }
    const out = (e: PointerEvent) => { if (of(e)) hide() }
    document.addEventListener('pointerover', over)
    document.addEventListener('pointerout', out)
    // 按下去、滚动时收起 / hide on press and scroll
    document.addEventListener('pointerdown', hide, true)
    window.addEventListener('scroll', hide, true)
    return () => {
      document.removeEventListener('pointerover', over)
      document.removeEventListener('pointerout', out)
      document.removeEventListener('pointerdown', hide, true)
      window.removeEventListener('scroll', hide, true)
      tip.remove()
    }
  }, [])
  return null
}
