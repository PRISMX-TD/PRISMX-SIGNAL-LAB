// 技术评级仪表：半圆五段（强烈卖出 → 强烈买入）+ 指针。颜色用站内的涨 / 跌提示色（CSS 变量 --up / --down），
// 当前档位那一段实色、其余变淡；指针转动有过渡（系统「减少动态效果」时关掉，见 chart-tech.css）。
// The rating gauge: a five-band half circle (strong sell → strong buy) and a needle. Bands use the
// site's up / down cue colours; the current band is solid and the rest dimmed. The needle eases to
// its new angle (off under prefers-reduced-motion, see chart-tech.css).
import type { Band } from './techModel'

const W = 200
const CX = 100
const CY = 98
const R = 82
const GAP = 2.2
const CLS = ['ss', 's', 'n', 'b', 'sb']

function arc(k: number): string {
  const a0 = ((180 - k * 36 - GAP) * Math.PI) / 180
  const a1 = ((180 - (k + 1) * 36 + GAP) * Math.PI) / 180
  const p = (a: number) => `${(CX + R * Math.cos(a)).toFixed(2)} ${(CY - R * Math.sin(a)).toFixed(2)}`
  return `M ${p(a0)} A ${R} ${R} 0 0 1 ${p(a1)}`
}
const ARCS = [0, 1, 2, 3, 4].map(arc)

export default function TechGauge({ value, band, size = 200, label }: { value: number | null; band: Band | null; size?: number; label: string }) {
  const deg = value == null ? 0 : Math.max(-1, Math.min(1, value)) * 90
  return (
    <svg className={`tg ${value == null ? 'off' : ''}`} width={size} height={(size * 112) / W} viewBox={`0 0 ${W} 112`} role="img" aria-label={label}>
      {ARCS.map((d, k) => <path key={k} d={d} className={`tg-arc ${CLS[k]} ${band === k ? 'on' : ''}`} />)}
      <g className="tg-needle" style={{ transform: `rotate(${deg}deg)`, transformOrigin: `${CX}px ${CY}px` }}>
        <path d={`M ${CX - 3.2} ${CY} L ${CX} ${CY - R + 22} L ${CX + 3.2} ${CY} Z`} />
        <circle cx={CX} cy={CY} r="5.5" />
      </g>
    </svg>
  )
}
