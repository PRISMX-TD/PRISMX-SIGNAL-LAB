// 2.0 的滑杆：样稿的液态滑杆（LQ.slider），代替 <input type="range">。
// React 只渲染一个空的宿主，轨道和钮由引擎画；value / min / max / step 变了推给引擎（不触发 onChange），
// 只有用户拖动、点轨道、按方向键才回调 onChange。
// The 2.0 slider: the sample's liquid slider (LQ.slider), replacing <input type="range">. React renders an empty
// host; the engine draws the track and knob. Prop changes are pushed silently; only user drags, track taps and
// arrow keys call onChange.
import { useEffect, useLayoutEffect, useRef, type CSSProperties } from 'react'
import LQ from '../../lib/liquid/liquid.js'
import type { LqSlider as Engine } from '../../lib/liquid/liquid.js'

type Props = {
  value: number
  min: number
  max: number
  step: number
  onChange: (v: number) => void
  /** 读屏念的数值文字 / what a screen reader reads for the value */
  valueText?: (v: number) => string
  disabled?: boolean
  className?: string
  style?: CSSProperties
  id?: string
  'aria-label'?: string
  'aria-labelledby'?: string
}

type Host = HTMLDivElement & { _lqSl?: Engine }

export default function LqSlider({ value, min, max, step, onChange, valueText, disabled, className = '', ...rest }: Props) {
  const ref = useRef<Host>(null)
  const cb = useRef(onChange)
  const txt = useRef(valueText)
  cb.current = onChange
  txt.current = valueText
  const v = Number.isFinite(value) ? value : min

  useEffect(() => {
    const el = ref.current
    if (!el || el._lqSl) return
    el._lqSl = LQ.slider(el, {
      min, max, step, value: v,
      text: (x) => (txt.current ? txt.current(x) : String(x)),
      onInput: (x) => cb.current(x),
    }) ?? undefined
  // 只建一次，之后的变化在下面推 / created once; later changes are pushed below
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useLayoutEffect(() => {
    const el = ref.current, sl = el?._lqSl
    if (!el || !sl) return
    if (sl.min !== min || sl.max !== max || sl.step !== step) {
      sl.min = min; sl.max = max; sl.step = step
      el.setAttribute('aria-valuemin', String(min)); el.setAttribute('aria-valuemax', String(max))
      sl.set(v, false)
    } else if (Math.abs(sl.value - v) > 1e-9) sl.set(v, false)
    else if (txt.current) el.setAttribute('aria-valuetext', txt.current(sl.value))
    el.tabIndex = disabled ? -1 : 0
  })

  return (
    <div
      ref={ref}
      className={['lq-slider', disabled ? 'is-disabled' : '', className].filter(Boolean).join(' ')}
      aria-disabled={disabled || undefined}
      {...rest}
    />
  )
}
