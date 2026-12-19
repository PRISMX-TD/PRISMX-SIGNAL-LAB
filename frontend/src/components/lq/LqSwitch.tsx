// 2.0 的开关：样稿的液态开关（LQ.toggle）。和旧的 Switch 同一套属性，换掉 import 就行。
// React 只渲染一个空的 <button role="switch">，里面的轨道和钮由引擎自己画、自己拖；React 不碰它的子节点。
// 受控：checked 变了推给引擎（不触发 onChange）；用户拨动后父组件没跟着改（比如保存失败、被拒绝），下一拍拨回去，
// 和旧的受控 checkbox 行为一样。
// The 2.0 switch: the sample's liquid toggle (LQ.toggle), with the same props as the old Switch so only the import
// changes. React renders an empty <button role="switch">; the engine draws and drags its insides, React never touches
// them. Controlled: a new `checked` is pushed to the engine silently; if the parent does not follow a user flip
// (save refused, etc.) it flips back on the next tick, like the old controlled checkbox.
import { useEffect, useLayoutEffect, useRef, type ButtonHTMLAttributes } from 'react'
import LQ from '../../lib/liquid/liquid.js'
import type { LqToggle } from '../../lib/liquid/liquid.js'

type Props = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type' | 'onChange' | 'role' | 'children'> & {
  checked: boolean
  onChange: (checked: boolean) => void
  /** 请求进行中：钮里转圈并暂时禁用 / in flight: spinner in the knob, temporarily disabled */
  busy?: boolean
  /** sm：专业版终端里的小号（42×24，样稿 .tk-sw）/ sm: the pro terminal's small size (sample .tk-sw) */
  size?: 'md' | 'sm'
}

type Host = HTMLButtonElement & { _lqTg?: LqToggle }

export default function LqSwitch({ checked, onChange, busy = false, disabled, size = 'md', className = '', ...rest }: Props) {
  const ref = useRef<Host>(null)
  const cb = useRef(onChange)
  const want = useRef(checked)
  cb.current = onChange
  want.current = checked

  // 只建一次；StrictMode 下同一个节点会再跑一遍，复用挂在节点上的那一个
  // Create once; under StrictMode the same node runs this twice, so reuse the one kept on the node.
  useEffect(() => {
    const el = ref.current
    if (!el || el._lqTg) return
    el.setAttribute('aria-checked', String(want.current))
    el._lqTg = LQ.toggle(el, {
      onChange: (v) => {
        cb.current(v)
        // 父组件没跟上就拨回去 / flip back if the parent did not follow
        setTimeout(() => { const tg = ref.current?._lqTg; if (tg && tg.on !== want.current) tg.set(want.current, false) }, 0)
      },
    }) ?? undefined
  }, [])

  useLayoutEffect(() => {
    const tg = ref.current?._lqTg
    if (tg && tg.on !== checked) tg.set(checked, false)
  })

  return (
    <button
      ref={ref}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-busy={busy || undefined}
      disabled={disabled || busy}
      className={['lq-switch', size === 'sm' ? 'lq-switch-sm' : '', busy ? 'is-busy' : '', className].filter(Boolean).join(' ')}
      {...rest}
    />
  )
}
