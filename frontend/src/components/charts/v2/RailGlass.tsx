// 2.0 经典图表：竖着的画线工具条底下那块玻璃（样稿 .ch-rail data-lq="bar"）。
// 画线栏（ProDrawRail，专业版共用）工具多、矮屏上要能上下滚，玻璃的两层（.lq-b / .lq-s）若直接挂在它里面会跟着内容滚走，
// 所以玻璃单独做成一块、垫在它正下方，跟着它的位置和大小走。专业版不渲染这一块，画线栏本身也不改。
// The glass under the classic vertical draw rail. The shared rail scrolls on short screens, which would
// scroll the engine's glass layers away, so the glass is a separate piece tracking the rail's box.
import { useLayoutEffect, useRef, type RefObject } from 'react'
import { viewSize } from '../../../lib/rotateView'

export default function RailGlass({ host }: { host: RefObject<HTMLElement> }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current, h = host.current
    if (!el || !h) return
    let rail: HTMLElement | null = null
    // 放不下要滚时标出哪一头还有按钮，CSS 让那一头渐隐 / mark which end still hides buttons; CSS fades that end
    const edges = () => {
      const r = rail
      if (!r) return
      const over = r.scrollHeight - r.clientHeight > 1
      r.classList.toggle('ov-t', over && r.scrollTop > 1)
      r.classList.toggle('ov-b', over && r.scrollTop + r.clientHeight < r.scrollHeight - 1)
    }
    const fit = () => {
      const r = rail
      if (!r || !r.isConnected) { el.style.display = 'none'; return }
      edges()
      el.style.display = ''
      el.style.left = `${r.offsetLeft}px`
      el.style.top = `${r.offsetTop}px`
      el.style.width = `${r.offsetWidth}px`
      el.style.height = `${r.offsetHeight}px`
    }
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(fit) : null
    // 画线栏按钮的浏览器原生提示换成样稿那片玻璃提示（ChTips 认 data-tip）
    // Swap the rail buttons' native title tooltips for the sample's glass tip (ChTips reads data-tip)
    const tipify = () => {
      rail?.querySelectorAll<HTMLElement>('[title]').forEach((b) => {
        b.setAttribute('data-tip', b.getAttribute('title') || '')
        b.removeAttribute('title')
      })
    }
    const tm = new MutationObserver(tipify)
    const find = () => {
      const r = h.querySelector<HTMLElement>(':scope > .term-rail.ptr')
      if (r === rail) { fit(); return }
      if (rail && ro) ro.unobserve(rail)
      rail?.removeEventListener('scroll', edges)
      tm.disconnect()
      rail = r
      if (rail && ro) ro.observe(rail)
      rail?.addEventListener('scroll', edges, { passive: true })
      if (rail) { tipify(); tm.observe(rail, { subtree: true, childList: true, attributes: true, attributeFilter: ['title'] }) }
      fit()
    }
    find()
    // 图表区变高变矮时画线栏会挪位置（在空白段里居中），大小不一定变：也看着图表区
    // The rail moves when the chart area changes height (it centres in its band) without always resizing
    ro?.observe(h)
    // 画线栏在引擎就绪后才挂上来 / the rail mounts once the chart engine is ready
    const mo = new MutationObserver(find)
    mo.observe(h, { childList: true })
    window.addEventListener('resize', fit)
    // 画线栏向右弹出的整组工具（portal 到 body）：经典版穿磨砂玻璃（.dsh-ch-fly），放不下时往上挪进屏幕
    // The rail's group flyouts (portalled to body): frosted glass in classic, nudged up to fit the screen
    const fly = new MutationObserver((list) => {
      list.forEach((rec) => rec.addedNodes.forEach((n) => {
        if (!(n instanceof HTMLElement) || !n.classList.contains('ptr-fly')) return
        n.classList.add('dsh-ch-fly')
        // 位置是它自己量完再写进 style 的：每次写完都看一眼底边 / it writes its own top; re-check after each write
        const clampTop = () => {
          // 用 style.top 和 offsetHeight（不受长出来的那段缩放影响）/ unaffected by the grow-in scale
          const top = parseFloat(n.style.top)
          if (!(top > -1000)) return
          const over = top + n.offsetHeight - (viewSize().h - 8)
          if (over > 0.5) n.style.top = `${Math.max(8, top - over)}px`
        }
        new MutationObserver(clampTop).observe(n, { attributes: true, attributeFilter: ['style'] })
        clampTop()
      }))
    })
    fly.observe(document.body, { childList: true })
    // 手机图表全屏时工具组挂在全屏容器里（host 就是它）/ in phone fullscreen the flyouts mount in the container (the host)
    if (h.classList.contains('chart-fullscreen-container')) fly.observe(h, { childList: true })
    return () => { rail?.removeEventListener('scroll', edges); mo.disconnect(); tm.disconnect(); fly.disconnect(); ro?.disconnect(); window.removeEventListener('resize', fit) }
  }, [host])
  return <div ref={ref} className="dsh-ch-railglass dsh-lq-bar" aria-hidden="true" />
}
