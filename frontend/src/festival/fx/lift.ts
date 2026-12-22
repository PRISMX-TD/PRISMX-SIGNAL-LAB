// 把挂饰里会动的小零件从大 SVG 里提出来，各自成一个小图层 / lift animated ornament parts onto their own layers
//
// 小灯闪、星光转、小球晃，原来都是写在大 SVG **里面**的 CSS 动画。浏览器不能单独合成 SVG 内部的元素，
// 于是只要有一颗灯在闪，整条花环（几百根针叶）每一帧都要在主线程重画。实测（CPU 降速 6 倍、仪表盘静止）：
// 动画回调只有 17–21 次 / 秒，把这些动画停住就回到 56。
// 最外层的 <svg> 不一样：它的透明度 / 位移动画由合成线程做，主线程忙也不掉帧。所以这里把每个零件原样搬进
// 一个只有它自己那么大的 <svg>，叠回原来的位置。图形、颜色、渐变、遮罩、节奏全部不变，动画一个不少。
//
// Bulbs, sparkles and swinging baubles were CSS animations on elements *inside* one big SVG. Browsers can't composite
// those individually, so a single blinking bulb repainted the whole garland on the main thread every frame. An outer
// <svg> is different: its opacity / transform animation runs on the compositor. Each part is moved, unchanged, into an
// <svg> of its own size, laid back over the same spot: same shapes, gradients, masks and timing.
const NS = 'http://www.w3.org/2000/svg'
const PAD = 2 // getBBox 不含描边，四周多留一点 / getBBox excludes strokes

interface Plan {
  node: SVGGraphicsElement
  svg: SVGSVGElement
  x: number
  y: number
  w: number
  h: number
  left: number
  top: number
  k: number
  ox: number
  oy: number
  mask: string | null
}

/** sel：会循环动的零件。先全部量完再改，只排版一次。/ sel: looping parts. Measures everything first, then writes. */
export function liftLoops(host: HTMLElement, sel: string): void {
  const plans: Plan[] = []
  try {
    host.querySelectorAll('svg').forEach((svg) => {
      const vb = svg.viewBox && svg.viewBox.baseVal
      const nodes = svg.querySelectorAll<SVGGraphicsElement>(sel)
      if (!nodes.length || !vb || !(vb.width > 0) || !(vb.height > 0)) return
      const cs = getComputedStyle(svg)
      const cw = parseFloat(cs.width)
      const ch = parseFloat(cs.height)
      if (!(cw > 0) || !(ch > 0)) return // 没显示，量不到，就按原样留着 / not displayed: leave as is
      const k = Math.min(cw / vb.width, ch / vb.height)
      const offX = (cw - vb.width * k) / 2
      const offY = (ch - vb.height * k) / 2
      nodes.forEach((node) => {
        const up = node.parentElement
        if (up && up.closest(sel)) return
        // 祖先只允许是带遮罩的 <g>；带变换的搬出来会错位，不动它
        // Only masked <g> ancestors are handled; under a transformed one the part would shift, so leave it.
        let mask: string | null = null
        for (let a = up; a && a !== (svg as Element); a = a.parentElement) {
          if (a.hasAttribute('transform') || a.hasAttribute('opacity') || a.hasAttribute('filter') || a.hasAttribute('clip-path')) return
          const m = a.getAttribute('mask')
          if (m && mask) return
          if (m) mask = m
        }
        if (node.hasAttribute('transform')) return
        const b = node.getBBox()
        if (!(b.width > 0) && !(b.height > 0)) return
        const ns = getComputedStyle(node)
        const o = ns.transformOrigin.split(' ').map(parseFloat)
        const fill = ns.getPropertyValue('transform-box') === 'fill-box'
        const x = b.x - PAD
        const y = b.y - PAD
        plans.push({
          node, svg, x, y, w: b.width + PAD * 2, h: b.height + PAD * 2, k, mask,
          left: offX + (x - vb.x) * k,
          top: offY + (y - vb.y) * k,
          ox: ((o[0] || 0) + (fill ? b.x : vb.x) - x) * k,
          oy: ((o[1] || 0) + (fill ? b.y : vb.y) - y) * k,
        })
      })
    })
  } catch {
    return // 量不了就保持原来的画法 / can't measure: keep the original drawing
  }
  plans.forEach((p) => {
    const s = document.createElementNS(NS, 'svg')
    s.setAttribute('viewBox', `${p.x} ${p.y} ${p.w} ${p.h}`)
    s.setAttribute('class', p.node.getAttribute('class') || '')
    s.setAttribute('style', p.node.getAttribute('style') || '')
    const st = s.style
    st.position = 'absolute'
    st.left = p.left.toFixed(2) + 'px'
    st.top = p.top.toFixed(2) + 'px'
    st.width = (p.w * p.k).toFixed(2) + 'px'
    st.height = (p.h * p.k).toFixed(2) + 'px'
    st.maxWidth = 'none'
    st.transformOrigin = `${p.ox.toFixed(2)}px ${p.oy.toFixed(2)}px`
    const g = document.createElementNS(NS, 'g')
    if (p.mask) g.setAttribute('mask', p.mask)
    p.node.removeAttribute('class')
    p.node.removeAttribute('style')
    if (p.svg.parentNode) p.svg.parentNode.appendChild(s)
    g.appendChild(p.node)
    s.appendChild(g)
  })
}
