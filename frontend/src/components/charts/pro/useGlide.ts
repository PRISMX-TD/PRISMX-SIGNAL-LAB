// 竖栏里的选中块（样稿 pro.js 的 Glide）：一小片玻璃，在左栏画线工具、右栏面板按钮之间按弹簧滑过去，
// 滑得快时竖着拉长、横着收窄一点。挑「aria-pressed=true 且看得见」的那颗；没有就藏起来。
// 选中块是轨道的第一个子元素（<i class="gl-th">），React 不管它；轨道变高变宽（ResizeObserver）时直接落位。
// The vertical selection thumb (the sample's Glide in pro.js): a small piece of glass that springs between the
// left rail's draw tools / the right strip's panel buttons, stretching a little while it moves fast. It follows
// the visible button with aria-pressed=true and hides when there is none. The thumb is the track's first child
// (<i class="gl-th">), outside React; a resize of the track snaps it into place.
import { useEffect, useRef, type RefObject } from 'react'
import LQ from '../../../lib/liquid/liquid.js'

interface Spring { x: number; to: number; v: number; step(dt: number): boolean; snap(x: number): void }
type LqMotion = { Spring: new (x: number, w: number, z: number, eps: number) => Spring; run: (fn: (dt: number) => boolean) => void; calm: boolean }

export function useGlide(trackRef: RefObject<HTMLElement>, sel: string, on = true) {
  const st = useRef<{ th: HTMLElement; Y: Spring; was: boolean; tick: (dt: number) => boolean } | null>(null)
  const lq = LQ as unknown as LqMotion

  const place = (anim: boolean) => {
    const track = trackRef.current
    const s = st.current
    if (!track || !s) return
    const b = Array.from(track.querySelectorAll<HTMLElement>(sel)).find((x) => x.getAttribute('aria-pressed') === 'true' && x.offsetHeight > 0)
    s.th.style.visibility = b ? '' : 'hidden'
    if (!b) { s.was = false; return }
    const r = b.getBoundingClientRect()
    const t = track.getBoundingClientRect()
    const y = r.top - t.top + track.scrollTop
    s.th.style.width = `${r.width}px`
    s.th.style.height = `${r.height}px`
    s.th.style.left = `${r.left - t.left}px`
    if (!anim || !s.was || lq.calm) s.Y.snap(y)
    else s.Y.to = y
    s.was = true
    lq.run(s.tick)
    s.tick(0)
  }

  useEffect(() => {
    const track = trackRef.current
    if (!on || !track) return
    const th = document.createElement('i')
    th.className = 'gl-th'
    th.setAttribute('aria-hidden', 'true')
    track.insertBefore(th, track.firstChild)
    const Y = new lq.Spring(0, 22, 0.78, 0.05)
    const tick = (dt: number) => {
      const a = Y.step(dt)
      const v = Math.min(0.22, Math.abs(Y.v) / 5200)
      th.style.transform = `translateY(${Y.x.toFixed(2)}px) scale(${(1 - v * 0.35).toFixed(3)},${(1 + v).toFixed(3)})`
      return a
    }
    st.current = { th, Y, was: false, tick }
    place(false)
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => place(false)) : null
    ro?.observe(track)
    return () => { ro?.disconnect(); th.remove(); st.current = null }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- mount once per track
  }, [on])

  // 每次渲染后对一下位置：选中项变了就滑过去，没变就不动 / after every render: slide if the selection moved
  useEffect(() => { if (on) place(true) })
}
