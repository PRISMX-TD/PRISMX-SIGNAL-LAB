// 一枚立体勋章的 React 外壳：先显示平面 SVG（也是开不了 WebGL2 时的样子），立体那层画好后盖上来、平面淡出。
// 换一枚（key 变了）时不重开画布，转过去的时候换贴图（MedalGL.set）。
// A React shell for one 3D medal: the flat SVG shows first (and stays if WebGL2 is unavailable); once the GL
// layer has drawn it covers the flat one. Changing `glKey` swaps textures mid-turn instead of remounting.
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react'
import { mountMedal, type MedalApi, type MedalBack } from './medalGL'

export interface Medal3DHandle {
  flip: () => boolean
  back: () => boolean
  front: () => void
  aim: (x: number, y: number) => void
  has: () => boolean
}
interface Props {
  className: string
  flatClass: string
  /** 平面图 / GL 贴图用的完整 SVG / the full SVG (flat image and GL texture) */
  svg: string
  glKey: string
  earned?: boolean
  back?: MedalBack
  floor?: boolean
  intro?: boolean
  zoom?: number
  /** 换一枚时往哪边转 / which way to spin on a swap */
  dir?: number
  label?: string
  onTurn?: (back: boolean) => void
  onGl?: (on: boolean) => void
}

const Medal3D = forwardRef<Medal3DHandle, Props>(function Medal3D(p, ref) {
  const host = useRef<HTMLDivElement>(null)
  const api = useRef<MedalApi | null>(null)
  const last = useRef('')
  const turn = useRef(p.onTurn)
  turn.current = p.onTurn
  const onGl = useRef(p.onGl)
  onGl.current = p.onGl
  const backKey = p.back ? JSON.stringify(p.back) : ''

  useImperativeHandle(ref, () => ({
    flip: () => (api.current ? api.current.flip() : false),
    back: () => (api.current ? api.current.back() : false),
    front: () => api.current?.front(),
    aim: (x, y) => api.current?.aim(x, y),
    has: () => !!api.current,
  }), [])

  useEffect(() => {
    const el = host.current
    if (!el) return
    const opts = { svg: p.svg, key: p.glKey, earned: p.earned, back: p.back, floor: p.floor, intro: p.intro, zoom: p.zoom, onTurn: (b: boolean) => turn.current?.(b) }
    if (!api.current) {
      try { api.current = mountMedal(el, opts) } catch { api.current = null }
      last.current = p.glKey + backKey
      onGl.current?.(!!api.current)
      return
    }
    if (last.current === p.glKey + backKey) return
    last.current = p.glKey + backKey
    api.current.set(opts, p.dir ?? 1)
    // svg / back 跟着 glKey 一起变，只看这两个键 / svg and back change together with the keys
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.glKey, backKey])

  useEffect(() => () => { api.current?.destroy(); api.current = null }, [])

  return (
    <div ref={host} className={p.className} role={p.label ? 'img' : undefined} aria-label={p.label}>
      <span className={p.flatClass} aria-hidden="true" dangerouslySetInnerHTML={{ __html: p.svg }} />
    </div>
  )
})

export default Medal3D
