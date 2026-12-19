// 2.0 仪表盘主卡的走势图：一条线 + 渐变面积，有信号时画入场 / 止损 / 止盈三条线和盈亏两块淡色区域。
// 照样稿 02 仪表盘样稿/assets/demo.js 的 Chart 搬过来，改成 React；样式在 styles/v2-dash.css 的 .dsh-chart 一段。
// 不用 lightweight-charts：这里只要一条线，SVG 画出来和样稿一模一样，也不用为一张小图加载图表库。
//
// Focus chart for the 2.0 dashboard: a line with a gradient area, plus entry / SL / TP lines and
// the two zones when there is a signal. Ported from the sample's SVG Chart class.
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'

export interface ChartPoint { t: number; v: number }
export interface ChartLevels { entry: number; sl: number; tp: number }

function niceTicks(lo: number, hi: number, count: number): number[] {
  const span = hi - lo
  if (!(span > 0)) return []
  const raw = span / count
  const mag = Math.pow(10, Math.floor(Math.log10(raw)))
  const n = raw / mag
  const step = (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag
  const out: number[] = []
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-6; v += step) out.push(v)
  return out
}
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))
const pad2 = (n: number) => String(n).padStart(2, '0')

export default function FocusChart({ points, last, levels, fmt, longRange, label, labels }: {
  points: ChartPoint[]
  // 现价：图最右端的点和紫色价签跟它走（报价比 K 线新）/ live price drives the last point and tag
  last: number | null
  levels: ChartLevels | null
  fmt: (v: number) => string
  // 一周这一档的横轴写日期，其余写钟点 / the 1W range labels the x axis with dates
  longRange: boolean
  label: string
  labels: { entry: string; sl: string; tp: string; high: string; low: string }
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [hi, setHi] = useState(-1)
  const tipRef = useRef<HTMLDivElement>(null)
  const gid = useId().replace(/:/g, '')

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => setSize((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }))
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  useEffect(() => { setHi(-1) }, [points])

  // 最后一个点换成现价，图和报价不会对不上 / pin the last point to the live price
  const S = useMemo(() => {
    if (!points.length) return points
    if (last == null || !Number.isFinite(last)) return points
    const out = points.slice()
    out[out.length - 1] = { t: out[out.length - 1].t, v: last }
    return out
  }, [points, last])

  const geo = useMemo(() => {
    const { w, h } = size
    const n = S.length
    if (!w || !h || n < 2) return null
    const narrow = w < 460
    const padL = 0, padR = narrow ? 60 : 76, padT = 16, padB = 26
    let lo = Infinity, hi2 = -Infinity
    for (const p of S) { if (p.v < lo) lo = p.v; if (p.v > hi2) hi2 = p.v }
    let span = hi2 - lo || Math.abs(hi2) * 0.001 || 1
    // 止损 / 止盈离走势不太远才画进来，太远会把走势压成一条线 / skip levels that would flatten the line
    let showLv = false
    if (levels) {
      const lvLo = Math.min(levels.sl, levels.tp), lvHi = Math.max(levels.sl, levels.tp)
      if (lvLo > lo - span * 2.5 && lvHi < hi2 + span * 2.5) { showLv = true; lo = Math.min(lo, lvLo); hi2 = Math.max(hi2, lvHi) }
    }
    span = hi2 - lo || span
    lo -= span * 0.09; hi2 += span * 0.09; span = hi2 - lo
    const plotW = w - padL - padR
    const x0 = padL, x1 = w - padR - 8
    const X = (i: number) => x0 + (x1 - x0) * i / (n - 1)
    const Y = (v: number) => padT + (h - padT - padB) * (1 - (v - lo) / span)
    return { w, h, n, narrow, padL, padR, padT, padB, lo, hi: hi2, plotW, x0, x1, X, Y, showLv }
  }, [size, S, levels])

  const onPointer = (e: React.PointerEvent) => {
    if (!geo || !ref.current) return
    const r = ref.current.getBoundingClientRect()
    setHi(clamp(Math.round((e.clientX - r.left - geo.x0) / (geo.x1 - geo.x0) * (geo.n - 1)), 0, geo.n - 1))
  }
  const onKey = (e: React.KeyboardEvent) => {
    if (!geo) return
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const cur = hi < 0 ? geo.n - 1 : hi
      setHi(clamp(cur + (e.key === 'ArrowLeft' ? -1 : 1), 0, geo.n - 1))
      e.preventDefault()
    } else if (e.key === 'Escape') setHi(-1)
  }

  let body: JSX.Element | null = null
  let overlay: JSX.Element[] = []
  let tipText: { v: string; when: string } | null = null
  if (geo) {
    const { w, h, n, X, Y, padL, padR, padT, padB, plotW } = geo
    const lastV = S[n - 1].v, lastY = Y(lastV)
    const tags: { cls: string; text: string; y: number }[] = []
    const names: { cls: string; text: string; y: number }[] = []
    if (geo.showLv && levels) {
      ([['tp', labels.tp, levels.tp], ['en', labels.entry, levels.entry], ['sl', labels.sl, levels.sl]] as const).forEach(([cls, text, v]) => {
        const y = Y(v)
        tags.push({ cls, text: fmt(v), y: Math.abs(y - lastY) < 19 ? lastY + (y >= lastY ? 20 : -20) : y })
        names.push({ cls, text, y })
      })
    }
    tags.push({ cls: 'last', text: fmt(lastV), y: lastY })
    const grid: JSX.Element[] = []
    niceTicks(geo.lo, geo.hi, 4).forEach((v, i) => {
      const yy = Y(v), y = Math.round(yy) + 0.5
      if (yy < padT - 1 || yy > h - padB + 1) return
      grid.push(<line key={'g' + i} className="dsh-c-grid" x1={padL} x2={w - padR} y1={y} y2={y} />)
      if (!tags.some((t) => Math.abs(t.y - yy) < 17)) grid.push(<text key={'a' + i} className="dsh-c-axis" textAnchor="end" x={w - 6} y={yy + 4}>{fmt(v)}</text>)
    })
    const marks = geo.narrow ? 3 : 5, axY = h - 6
    for (let i = 0; i < marks; i++) {
      const idx = Math.round((n - 1) * i / (marks - 1)), dt = new Date(S[idx].t)
      const lab = longRange ? `${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}` : `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`
      grid.push(<text key={'x' + i} className="dsh-c-axis" y={axY} x={X(idx)} textAnchor={i === 0 ? 'start' : i === marks - 1 ? 'end' : 'middle'}>{lab}</text>)
    }
    const zones: JSX.Element[] = []
    if (geo.showLv && levels) {
      const ye = Y(levels.entry), yt = Y(levels.tp), ys = Y(levels.sl)
      zones.push(<rect key="zt" className="dsh-c-zone-tp" x={padL} width={plotW} y={Math.min(ye, yt)} height={Math.abs(ye - yt)} />)
      zones.push(<rect key="zs" className="dsh-c-zone-sl" x={padL} width={plotW} y={Math.min(ye, ys)} height={Math.abs(ye - ys)} />)
      ;[yt, ye, ys].forEach((yy, i) => { const y = Math.round(yy) + 0.5; zones.push(<line key={'r' + i} className="dsh-c-ref" x1={padL} x2={w - padR} y1={y} y2={y} />) })
    }
    let d = ''
    for (let i = 0; i < n; i++) d += (i ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(S[i].v).toFixed(1)
    const lastX = X(n - 1)
    body = (
      <svg aria-hidden="true" viewBox={`0 0 ${w} ${h}`}>
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" style={{ stopColor: 'var(--c-line,#9284ff)', stopOpacity: 'var(--c-area,0.2)' as unknown as number }} />
            <stop offset="1" style={{ stopColor: 'var(--c-line,#9284ff)', stopOpacity: 0 }} />
          </linearGradient>
        </defs>
        {grid}
        {zones}
        <path d={`${d}L${lastX.toFixed(1)} ${h - padB}L${X(0).toFixed(1)} ${h - padB}Z`} fill={`url(#${gid})`} />
        <path className="dsh-c-line" d={d} />
        <circle className="dsh-c-pulse" cx={lastX} cy={lastY} r={5} />
        <circle className="dsh-c-dot" cx={lastX} cy={lastY} r={4.5} />
        {hi >= 0 && hi < n && (
          <>
            <line className="dsh-c-cross" x1={Math.round(X(hi)) + 0.5} x2={Math.round(X(hi)) + 0.5} y1={padT} y2={h - padB} />
            <circle className="dsh-c-dot" cx={X(hi)} cy={Y(S[hi].v)} r={4.5} />
          </>
        )}
      </svg>
    )
    overlay = [
      ...names.map((t) => <span key={'n' + t.cls} className={`dsh-c-name dsh-${t.cls}`} style={{ top: t.y, left: padL + 8 }}>{t.text}</span>),
      ...tags.map((t) => <span key={'t' + t.cls} className={`dsh-c-tag dsh-${t.cls}`} style={{ top: clamp(t.y, 9, h - padB) }}>{t.text}</span>),
    ]
    if (hi >= 0 && hi < n) {
      const td = new Date(S[hi].t)
      const when = (longRange ? `${pad2(td.getMonth() + 1)}-${pad2(td.getDate())} ` : '') + `${pad2(td.getHours())}:${pad2(td.getMinutes())}`
      tipText = { v: fmt(S[hi].v), when }
    }
  }

  // 读屏：一句话说清区间和信号价位 / one-sentence summary for screen readers
  useLayoutEffect(() => {
    const el = tipRef.current
    if (!el || !geo || hi < 0 || hi >= geo.n) return
    const tw = el.offsetWidth
    const tx = clamp(geo.X(hi) - tw / 2, geo.padL, geo.w - geo.padR - tw)
    el.style.transform = `translate(${tx.toFixed(0)}px, ${Math.max(0, geo.padT - 8)}px)`
  })

  const aria = useMemo(() => {
    if (!S.length) return label
    let lo = Infinity, h2 = -Infinity
    for (const p of S) { if (p.v < lo) lo = p.v; if (p.v > h2) h2 = p.v }
    return `${label}，${labels.high} ${fmt(h2)}，${labels.low} ${fmt(lo)}` + (levels ? `。${labels.entry} ${fmt(levels.entry)}，${labels.sl} ${fmt(levels.sl)}，${labels.tp} ${fmt(levels.tp)}` : '')
  }, [S, levels, label, labels, fmt])

  return (
    <div
      ref={ref}
      className="dsh-chart"
      tabIndex={0}
      role="img"
      aria-label={aria}
      onPointerMove={onPointer}
      onPointerDown={onPointer}
      onPointerLeave={() => setHi(-1)}
      onBlur={() => setHi(-1)}
      onKeyDown={onKey}
    >
      {body}
      <div className="dsh-c-tags">{overlay}</div>
      {/* 悬浮读数：一片小玻璃（样稿 LQ.auto('.chart .c-tip', 'tip')），一直在，显示 / 隐藏用 visibility，
          半透明的那几帧玻璃照不出背后的画面。居中对着那个点，碰到两边就停住。
          The hover readout: a small glass tip that stays mounted and toggles visibility, centred on the
          point and clamped to the plot. */}
      <div ref={tipRef} className="dsh-c-tip" data-on={tipText ? '' : undefined} data-lq="tip" aria-hidden="true">
        <b className="num">{tipText?.v ?? ''}</b><span>{tipText?.when ?? ''}</span>
      </div>
    </div>
  )
}
