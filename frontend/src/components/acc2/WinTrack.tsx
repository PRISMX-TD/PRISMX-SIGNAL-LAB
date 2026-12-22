// 推送时段的 24 小时轨道（样稿「昨天的 24 小时」那张图的时段部分）：紫色一段是会推的时间，两个把手拖起止，
// 每格 15 分钟；跨过半夜就拆成两段。键盘左右键挪 15 分钟、PageUp/PageDown 挪一小时。
// 样稿还在轨道上画了昨天每一条通知，产品没有这份历史，所以这里只有时段本身。
// The 24h push-window track (the window part of the sample's "yesterday's 24 hours" plot): the violet band is when
// pushes go out; two handles drag the bounds in 15-minute steps; a window past midnight splits in two. Arrow keys
// move 15 min, PageUp/PageDown an hour. The sample also plots yesterday's notifications; the product keeps no such
// history, so only the window is drawn.
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

export const toMin = (s: string) => { const [h, m] = s.split(':').map(Number); return ((h || 0) % 24) * 60 + (m || 0) }
export const hhmm = (m: number) => { const x = ((m % 1440) + 1440) % 1440; return String(Math.floor(x / 60)).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0') }

type Prev = { start: string; end: string }

export default function WinTrack({ on, start, end, onDrag, onCommit }: {
  on: boolean
  start: string
  end: string
  onDrag: (start: string, end: string) => void                    // 拖动中只改本地 / local only while dragging
  onCommit: (start: string, end: string, prev: Prev) => void       // 松手才存 / save on release
}) {
  const { t } = useTranslation()
  const pl = useRef<HTMLDivElement>(null)
  const drag = useRef<{ k: 'a' | 'b'; id: number; dx: number; prev: Prev } | null>(null)
  const [dragging, setDragging] = useState<'a' | 'b' | null>(null)
  const [W, setW] = useState(0)
  useLayoutEffect(() => {
    const el = pl.current
    if (!el) return
    setW(el.clientWidth)
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => setW(el.clientWidth)) : null
    ro?.observe(el)
    return () => ro?.disconnect()
  }, [])

  const a = toMin(start), b = toMin(end)
  const full = !on || a === b
  const seg: [number, number][] = full ? [[0, 1440]] : a < b ? [[a, b]] : [[a, 1440], [0, b]]
  const pos = (m: number) => (m / 14.4) + '%'
  // 把手上的时间：开始的往左伸、结束的往右伸，到边上就翻过来；两颗挤在一起时结束那颗落到下面
  // Handle labels: start leans left, end leans right, flipping at the edges; when they crowd, the end one drops below.
  const xa = (a / 1440) * W, xb = (b / 1440) * W
  const sideA = xa < 52 ? 'r' : 'l', sideB = xb > W - 52 ? 'l' : 'r'
  const low = (sideA === sideB || (xa > xb && xa - xb < 108)) && Math.abs(xa - xb) < 108

  const set = (k: 'a' | 'b', m: number) => { const v = hhmm(m); return k === 'a' ? [v, end] as const : [start, v] as const }
  const handle = (k: 'a' | 'b') => {
    const v = k === 'a' ? a : b
    return (
      <button
        key={k}
        type="button"
        role="slider"
        className={'dsh-ac-h' + (dragging === k ? ' dsh-is-drag' : '') + (k === 'b' && low ? ' dsh-is-low' : '')}
        data-side={k === 'a' ? sideA : sideB}
        style={{ left: pos(v) }}
        aria-label={k === 'a' ? t('acc2.n.fromAria') : t('acc2.n.toAria')}
        aria-valuemin={0}
        aria-valuemax={1425}
        aria-valuenow={v}
        aria-valuetext={hhmm(v)}
        onPointerDown={(e) => {
          if (e.button || !pl.current) return
          const r = pl.current.getBoundingClientRect()
          drag.current = { k, id: e.pointerId, dx: e.clientX - (r.left + (v / 1440) * r.width), prev: { start, end } }
          try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* 老内核没有 / older engines */ }
          setDragging(k)
        }}
        onPointerMove={(e) => {
          const d = drag.current
          if (!d || d.id !== e.pointerId || !pl.current) return
          const r = pl.current.getBoundingClientRect()
          const m = Math.min(1440, Math.max(0, Math.round(((e.clientX - d.dx - r.left) / r.width) * 96) * 15)) % 1440
          if (m !== v) { const [s, en] = set(k, m); onDrag(s, en) }
        }}
        onPointerUp={(e) => end1(e.pointerId)}
        onPointerCancel={(e) => end1(e.pointerId)}
        onKeyDown={(e) => {
          const q = ({ ArrowLeft: -15, ArrowDown: -15, ArrowRight: 15, ArrowUp: 15, PageUp: 60, PageDown: -60 } as Record<string, number>)[e.key]
          if (!q) return
          e.preventDefault()
          const [s, en] = set(k, v + q + 1440)
          onCommit(s, en, { start, end })
        }}
      >
        <span className="num">{hhmm(v)}</span>
      </button>
    )
  }
  const end1 = (id: number) => {
    const d = drag.current
    if (!d || d.id !== id) return
    drag.current = null
    setDragging(null)
    if (d.prev.start !== start || d.prev.end !== end) onCommit(start, end, d.prev)
  }

  return (
    // 数值刻度整块从左往右：点、色带、标签都按 left 摆，只镜像一半会对不上（阿拉伯语）
    // Numeric scales stay LTR as a whole: marks are placed by left, so mirroring half of it misreads (Arabic)
    <div dir="ltr" className={'dsh-ac-pl' + (on ? '' : ' dsh-is-all')} ref={pl}>
      <div className="dsh-ac-ln" aria-hidden="true">
        {seg.map((g, i) => (
          <i key={i} className={'dsh-ac-w' + (g[0] === 0 && a > b && on ? ' dsh-is-l' : '') + (g[1] === 1440 && a > b && on ? ' dsh-is-r' : '')}
            style={{ left: pos(g[0]), width: ((g[1] - g[0]) / 14.4) + '%' }} />
        ))}
      </div>
      {on && handle('a')}
      {on && handle('b')}
      <div className="dsh-ac-ax num" aria-hidden="true"><span>0</span><span>6</span><span>12</span><span>18</span><span>24</span></div>
    </div>
  )
}
