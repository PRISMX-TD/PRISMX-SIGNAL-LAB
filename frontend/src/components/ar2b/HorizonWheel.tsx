// 2.0 幸运轮盘「D 地平线」的转盘（样稿 竞技场.html → 幸运轮盘，assets/arena-luck-d.js）：
// 转盘圆心压在地平线上，只露出上半圈，像太阳刚升起来；地平线下面一道很淡的倒影。
// 盘面照腕表做：外圈彩色表圈（每格后台给的颜色）刻着细刻度和 01–08 编号，里面每格往圆心慢慢暗下去；
// 指针是一枚银色小表扣，停下时扣上的小宝石变成中的那一格的颜色；中间的玻璃圆顶就是抽奖键。
// 用户抽奖页和后台「奖品设置」的预览共用这一个。结果由后端（预览时由本地）决定，这里只负责转到指定格并停准。
//
// The 2.0 "horizon" wheel: centred on the horizon so only the top half shows, with a faint reflection
// below; a watch-bezel band with ticks and slot numbers; a silver pointer whose jewel takes the landed
// slot's colour; the glass dome at the centre is the spin button. Shared by the user page and the admin
// prize-settings preview. The result comes from the backend (locally in the preview); this only lands on it.
import { forwardRef, useEffect, useId, useImperativeHandle, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { LuckyPrizePublic } from '../../api/luckyTypes'
import { indexAtRotation, slotSpan, targetRotation } from '../../utils/lucky/luckyWheel'
import { isCalm } from '../../utils/calm'
import { playTick } from '../lucky/luckySound'
import { playSpin } from '../lucky/spinMotion'
import { KIND_GLYPH, STROKE_GLYPH, labelInk, slotColor, splitLabel, textEm } from '../lucky/wheelArt'
import { cls } from './countdown'

const BAND = 88.6
// 角度从正上方起、顺时针：第 i 格占 i·span 到 (i+1)·span
// Angles start at 12 o'clock, clockwise: slot i spans i·span to (i+1)·span.
const pt = (r: number, d: number) => {
  const a = (d * Math.PI) / 180
  return `${(r * Math.sin(a)).toFixed(2)} ${(-r * Math.cos(a)).toFixed(2)}`
}
const ann = (r0: number, r1: number, a0: number, a1: number) => {
  const b = a1 - a0 > 180 ? 1 : 0
  return `M${pt(r1, a0)} A${r1} ${r1} 0 ${b} 1 ${pt(r1, a1)} L${pt(r0, a1)} A${r0} ${r0} 0 ${b} 0 ${pt(r0, a0)}Z`
}
const sec = (r: number, a0: number, a1: number) => {
  const b = a1 - a0 > 180 ? 1 : 0
  return `M0 0 L${pt(r, a0)} A${r} ${r} 0 ${b} 1 ${pt(r, a1)}Z`
}

// 格子里的字：一行放得下就一行，太长就断成两行 / one line when it fits, else two
function fitName(name: string): { lines: string[]; fs: number } {
  const em = textEm(name.trim())
  const one = Math.min(5.4, 38 / Math.max(2, em))
  if (one >= 3.4) return { lines: [name.trim()], fs: one }
  const lines = splitLabel(name, Math.max(4, Math.ceil(em / 2) + 0.5))
  const w = Math.max(...lines.map(textEm), 2)
  return { lines, fs: Math.max(2.6, Math.min(4.6, 34 / w)) }
}

function Face({ prizes, id, hit, kinds }: { prizes: LuckyPrizePublic[]; id: string; hit: number | null; kinds: Record<string, string> }) {
  const n = Math.max(prizes.length, 2)
  const span = 360 / n
  const ticks: string[] = []
  // 表圈刻度：每 2° 一根短的，每 10° 一根长一点；格子分界是黑缝，不画刻度
  // Bezel ticks every 2° (longer every 10°); slot borders are black gaps, so no tick there
  for (let d = 0; d < 360; d += 2) {
    if (Math.abs(d / span - Math.round(d / span)) < 0.001) continue
    ticks.push(d % 10 ? `M${pt(98, d)} L${pt(99.4, d)}` : `L${d}`)
  }
  return (
    <svg viewBox="-100 -100 200 200" aria-hidden="true">
      <defs>
        {prizes.map((p, i) => {
          const c = slotColor(p.color, i)
          return (
            <radialGradient key={p.id} id={`${id}G${i}`} cx="0" cy="0" r={BAND} gradientUnits="userSpaceOnUse">
              <stop offset=".3" stopColor="#070709" />
              <stop offset=".6" stopColor={c} stopOpacity=".14" />
              <stop offset=".9" stopColor={c} stopOpacity=".46" />
              <stop offset="1" stopColor={c} stopOpacity=".6" />
            </radialGradient>
          )
        })}
        <radialGradient id={`${id}B`} cx="0" cy="0" r="100" gradientUnits="userSpaceOnUse">
          <stop offset=".886" stopColor="#000" stopOpacity=".25" />
          <stop offset=".9" stopColor="#fff" stopOpacity=".14" />
          <stop offset=".95" stopColor="#fff" stopOpacity="0" />
          <stop offset=".99" stopColor="#000" stopOpacity=".18" />
          <stop offset="1" stopColor="#000" stopOpacity=".5" />
        </radialGradient>
        <clipPath id={`${id}C`}><circle r="5.2" /></clipPath>
      </defs>
      <circle r="100" fill="#060608" />
      {prizes.map((p, i) => <path key={p.id} d={sec(BAND, i * span, (i + 1) * span)} fill={`url(#${id}G${i})`} />)}
      {prizes.map((p, i) => {
        const c = slotColor(p.color, i)
        const mid = i * span + span / 2
        return (
          <g key={p.id}>
            <path d={ann(BAND + 0.6, 100, i * span, (i + 1) * span)} fill={c} fillOpacity=".86" />
            <text transform={`rotate(${mid.toFixed(3)}) translate(0 -93.1)`} textAnchor="middle" className="dsh-lz-no" fill={labelInk(c)}>
              {String(i + 1).padStart(2, '0')}
            </text>
          </g>
        )
      })}
      <circle r="100" fill={`url(#${id}B)`} />
      <g className="dsh-lz-tk">
        {ticks.map((d, k) => (d.startsWith('L') ? (
          <path key={k} className="l" d={`M${pt(96.8, +d.slice(1))} L${pt(99.4, +d.slice(1))}`} />
        ) : <path key={k} d={d} />))}
      </g>
      <g className="dsh-lz-gap">{prizes.map((p, i) => <path key={p.id} d={`M${pt(25, i * span)} L${pt(100, i * span)}`} />)}</g>
      <circle r={BAND + 0.3} className="dsh-lz-cr" />
      <circle r="25" className="dsh-lz-in" />
      <circle r="99.7" className="dsh-lz-rim" />
      {prizes.map((p, i) => {
        const mid = i * span + span / 2
        const { lines, fs } = fitName(p.name)
        const kind = kinds[p.kind] ?? ''
        const glyph = KIND_GLYPH[p.kind] ?? KIND_GLYPH.none
        const y0 = lines.length > 1 ? -66.5 : -64.5
        return (
          <g key={p.id} transform={`rotate(${mid.toFixed(3)})`}>
            <circle cy={-BAND + 2.2} r=".75" className="dsh-lz-mk" />
            {p.imageUrl ? (
              <g transform="translate(0 -77.5)">
                <circle r="5.8" fill="#fff" opacity=".16" />
                <image href={p.imageUrl} x="-5.2" y="-5.2" width="10.4" height="10.4" preserveAspectRatio="xMidYMid slice" clipPath={`url(#${id}C)`} />
              </g>
            ) : (
              <path d={glyph} transform="translate(0 -77.5) scale(.52)" className="dsh-lz-gl"
                {...(STROKE_GLYPH[p.kind]
                  ? { fill: 'none', stroke: '#fff', strokeWidth: 1.6, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const }
                  : { fill: '#fff' })} />
            )}
            {lines.map((line, k) => (
              <text key={k} y={y0 + k * (fs + 1)} textAnchor="middle" fontSize={fs.toFixed(2)} className="dsh-lz-lb">{line}</text>
            ))}
            {kind && <text y={y0 + (lines.length - 1) * (fs + 1) + 6.5} textAnchor="middle" className="dsh-lz-k">{kind}</text>}
          </g>
        )
      })}
      {hit != null && hit >= 0 && hit < prizes.length && (
        <g>
          <g className="dsh-lz-dim">
            {prizes.map((p, j) => (j === hit ? null : <path key={p.id} d={sec(100, j * span, (j + 1) * span)} />))}
          </g>
          <path d={ann(BAND + 0.6, 100, hit * span, (hit + 1) * span)} className="dsh-lz-hb" />
          <path d={sec(99.6, hit * span, (hit + 1) * span)} className="dsh-lz-hp" />
        </g>
      )}
    </svg>
  )
}

export interface LuckyWheelHandle {
  /**
   * 转到第 index 格并停下；播完（或减弱动效时立刻）resolve。count 是这次要按几格算：刚拉了新奖品列表、
   * 转盘还没按新格数重画时必须传（否则按旧格数算角度，会停错格）；不传就用当前画着的格数。
   * Spin to slot `index`; resolves when it stops. `count` is the slot count to aim with: pass it right
   * after fetching a fresh prize list, before the wheel has re-rendered (aiming with the old count lands
   * on the wrong slot); omitted, the currently drawn count is used.
   */
  spinTo: (index: number, count?: number) => Promise<void>
  /** 中的那一格闪一阵 / Flash the landed slot for a moment. */
  celebrate: () => void
}

export interface WheelHub {
  label: string
  sub?: string
  ariaLabel?: string
  disabled?: boolean
  // 转动中：不可点，但保持品牌紫，不像「坏了」那样变灰 / mid-spin: not clickable, but stays violet instead of greying out
  busy?: boolean
  // 有券可抽、正在等用户：按钮轻轻「呼吸」一下 / waiting for a tap with tickets in hand: the hub breathes
  invite?: boolean
  onPress?: () => void
}

type Phase = 'idle' | 'spinning' | 'win'

// 外层（期名、倒计时、鼓励的话）由页面放进 header / dock 两个口子里。
// The page passes its own header (name, countdown) and dock (cheer, error) slots.
const HorizonWheel = forwardRef<LuckyWheelHandle, {
  prizes: LuckyPrizePublic[]
  hub: WheelHub
  sound?: boolean
  header?: React.ReactNode
  dock?: React.ReactNode
}>(function HorizonWheel({ prizes, hub, sound = false, header, dock }, ref) {
  const { t } = useTranslation()
  const uid = useId().replace(/:/g, '')
  const rot = useRef<HTMLDivElement>(null)
  const rf = useRef<HTMLDivElement>(null)
  const pin = useRef<HTMLDivElement>(null)
  const angle = useRef(0)
  const cancel = useRef<(() => void) | null>(null)
  const settle = useRef<(() => void) | null>(null)
  const winTimer = useRef<number>()
  const lastBuzz = useRef(0)
  const soundRef = useRef(sound)
  soundRef.current = sound
  const [phase, setPhase] = useState<Phase>('idle')
  const [hit, setHit] = useState<number | null>(null)
  const n = Math.max(prizes.length, 2)
  const nRef = useRef(n)
  nRef.current = n
  const kinds = { pro_days: t('lucky.kindTag.pro_days'), custom: t('lucky.kindTag.custom'), retry: t('ar2b.l.kindRetry') }

  const paint = (a: number) => {
    if (rot.current) rot.current.style.transform = `rotate(${a}deg)`
    if (rf.current) rf.current.style.transform = `scaleY(-1) rotate(${a}deg)`
  }
  useEffect(() => {
    // 第 0 格的中线对着指针 / slot 0's centre under the pointer
    angle.current = -slotSpan(nRef.current) / 2
    paint(angle.current)
    return () => {
      cancel.current?.()
      settle.current?.()
      window.clearTimeout(winTimer.current)
    }
  }, [])
  // 换了一期（格子变了）就把上一次停下的高亮清掉 / a different slot list clears the last highlight
  useEffect(() => { setHit(null) }, [prizes.map((p) => p.id).join()])

  // 每过一格：指针抖一下、嘀一声、轻轻震一下/ per slot: pointer flick, tick, light buzz
  const kick = () => {
    const el = pin.current
    if (el && typeof el.animate === 'function') {
      el.animate(
        [{ transform: 'translateX(-50%) rotate(0deg)' }, { transform: 'translateX(-50%) rotate(-12deg)', offset: 0.3 }, { transform: 'translateX(-50%) rotate(0deg)' }],
        { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      )
    }
    if (soundRef.current) {
      try { playTick() } catch { /* 声音出错不能卡住转盘 / a sound failure must never stall the wheel */ }
    }
    const now = Date.now()
    if (now - lastBuzz.current > 70) {
      lastBuzz.current = now
      try { navigator.vibrate?.(5) } catch { /* 不支持就算了 / unsupported is fine */ }
    }
  }

  useImperativeHandle(ref, () => ({
    spinTo: (index: number, slots?: number) => new Promise<void>((resolve) => {
      cancel.current?.()
      settle.current?.()
      window.clearTimeout(winTimer.current)
      setHit(null)
      const count = slots && slots > 0 ? Math.max(slots, 2) : nRef.current
      const from = angle.current
      const to = targetRotation(from, index, count, Math.random() * 2 - 1)
      angle.current = to
      settle.current = resolve
      const done = () => {
        cancel.current = null
        settle.current = null
        setPhase('idle')
        setHit(index)
        resolve()
      }
      if (isCalm()) {
        paint(to)
        window.setTimeout(done, 150)
        return
      }
      setPhase('spinning')
      let last = indexAtRotation(from, count)
      cancel.current = playSpin(from, to, (a) => {
        paint(a)
        const i = indexAtRotation(a, count)
        if (i !== last) { last = i; kick() }
      }, done)
    }),
    celebrate: () => {
      if (isCalm()) return
      window.clearTimeout(winTimer.current)
      setPhase('win')
      winTimer.current = window.setTimeout(() => setPhase('idle'), 2800)
    },
  }), [])

  const inviting = !!hub.invite && !hub.disabled && phase === 'idle'
  const jewel = hit != null && prizes[hit] ? slotColor(prizes[hit].color, hit) : undefined
  return (
    // 期名和倒计时放在舞台外面一层：桌面上浮在弧的两边，窄屏时排在转盘上面（名字换几行都不会压到指针）
    // The header sits in a wrapper: floated beside the arc on desktop, stacked above the wheel on narrow screens
    <div className="dsh-lz-stw">
    {header && <header className="dsh-lz-hd">{header}</header>}
    <div className={cls('dsh-lz-st', hit != null && 'is-hit', phase === 'win' && 'is-win')} data-phase={phase}>
      <i className="dsh-lz-haze" aria-hidden="true" />
      <div className="dsh-lz-sky">
        <div className="dsh-lz-w">
          <div className="dsh-lz-rot" ref={rot}><Face prizes={prizes} id={`${uid}a`} hit={hit} kinds={kinds} /></div>
          <i className="dsh-lz-gl2" aria-hidden="true" />
          <i className="dsh-lz-fog" aria-hidden="true" />
          <button type="button" className={cls('dsh-lz-hub', inviting && 'is-invite', hub.busy && 'is-busy')}
            disabled={hub.disabled || hub.busy} aria-busy={hub.busy || undefined} aria-label={hub.ariaLabel ?? hub.label} onClick={hub.onPress}>
            <span className="dsh-lz-ht">{hub.label}</span>
            <span className="dsh-lz-hs num">{hub.busy ? '……' : hub.sub ?? ''}</span>
          </button>
        </div>
      </div>
      <div className="dsh-lz-sea" aria-hidden="true">
        <div className="dsh-lz-rfw" ref={rf}><Face prizes={prizes} id={`${uid}b`} hit={null} kinds={kinds} /></div>
      </div>
      <i className="dsh-lz-hz" aria-hidden="true" />
      <div className="dsh-lz-pin" ref={pin} aria-hidden="true" style={jewel ? ({ ['--jw' as string]: jewel } as React.CSSProperties) : undefined}>
        <svg viewBox="0 0 24 38">
          <defs>
            <linearGradient id={`${uid}pm`} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0" stopColor="#6e6e77" /><stop offset=".42" stopColor="#f6f6f9" /><stop offset=".58" stopColor="#d4d4db" /><stop offset="1" stopColor="#5e5e66" />
            </linearGradient>
          </defs>
          <path d="M12 37 L3.2 18.5 V6.5 A5.5 5.5 0 0 1 8.7 1 H15.3 A5.5 5.5 0 0 1 20.8 6.5 V18.5 Z" fill={`url(#${uid}pm)`} stroke="rgba(0,0,0,.6)" strokeWidth=".8" strokeLinejoin="round" />
          <path d="M12 35 L5 20" stroke="rgba(255,255,255,.55)" strokeWidth=".6" fill="none" />
          <circle cx="12" cy="9.5" r="3.6" fill="#0d0d10" />
          <circle cx="12" cy="9.5" r="2.6" className="dsh-lz-jw" />
          <circle cx="11" cy="8.5" r=".8" fill="#fff" opacity=".85" />
        </svg>
      </div>
      {dock && <div className="dsh-lz-dock">{dock}</div>}
    </div>
    </div>
  )
})

export default HorizonWheel
