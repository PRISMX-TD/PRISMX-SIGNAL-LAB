// 手机端图表全屏：CSS 全屏 + 原生 Fullscreen API + 强制横屏。2026-09-06 从 pages/ChartsPage.tsx 搬出。
// 2026-12-22 起：
//   · 全屏一律横着看。能锁方向的（安卓）锁成横屏；锁不了的（iOS，或者安卓锁失败）手机竖着拿时，
//     把全屏容器用 CSS 转 90°（lib/rotateView 负责把坐标换算回来），手机真的横过来就不转。
//   · 原生全屏请求整页（documentElement），不再只请求图表格子：挂在 body 上的弹出层（画线工具组、
//     确认框）在全屏里也看得见。
//   · 旧的可拖动悬浮画线条拿掉了，换成 2.0 的竖条画线栏（在 ChartsPage 里渲染）。
// Phone chart fullscreen: CSS fullscreen + the native Fullscreen API + forced landscape. Since 2026-12-22
// it always reads landscape: lock where possible (Android); where the lock fails (iOS) and the phone is
// held upright, the container is rotated 90° with CSS (lib/rotateView converts the coordinates back).
// Native fullscreen targets the whole page so body-level popups stay visible. The old draggable floating
// toolbar is gone; the 2.0 vertical draw rail replaces it.
import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from 'react'
import { useBackToClose } from '../../utils/hooks/useBackToClose'
import { rotateOff, rotateOn } from '../../lib/rotateView'

type LockableOrientation = ScreenOrientation & { lock?: (o: string) => Promise<void>; unlock?: () => void }
const orientation = (): LockableOrientation | null => (typeof screen !== 'undefined' ? (screen.orientation as LockableOrientation) ?? null : null)
const portraitMq = () => (typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(orientation: portrait)') : null)

export function useChartFullscreen(containerRef: RefObject<HTMLDivElement>) {
  const [isFullscreen, setIsFullscreen] = useState(false)
  // 锁方向没成功（iOS 一律如此）/ the orientation lock failed (always on iOS)
  const [lockFailed, setLockFailed] = useState(false)
  const [portrait, setPortrait] = useState(() => portraitMq()?.matches ?? false)

  const enterFullscreen = useCallback(() => {
    setIsFullscreen(true)
    setLockFailed(false)
    document.body.classList.add('chart-fullscreen')
    const lock = () => {
      const o = orientation()
      if (!o?.lock) { setLockFailed(true); return }
      o.lock('landscape').then(() => setLockFailed(false), () => setLockFailed(true))
    }
    const root = document.documentElement
    if (document.fullscreenEnabled && root.requestFullscreen) root.requestFullscreen().then(lock, lock)
    else lock()
  }, [])

  const exitFullscreen = useCallback(() => {
    setIsFullscreen(false)
    document.body.classList.remove('chart-fullscreen')
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
    try { orientation()?.unlock?.() } catch { /* 没锁过 / never locked */ }
  }, [])

  useBackToClose(isFullscreen, exitFullscreen)

  useEffect(() => () => { document.body.classList.remove('chart-fullscreen') }, [])

  // 原生全屏被系统退掉（返回键、手势）时跟着退 / follow the system leaving native fullscreen
  useEffect(() => {
    let was = !!document.fullscreenElement
    const onFsChange = () => {
      const now = !!document.fullscreenElement
      if (was && !now && isFullscreen) exitFullscreen()
      was = now
    }
    document.addEventListener('fullscreenchange', onFsChange)
    return () => document.removeEventListener('fullscreenchange', onFsChange)
  }, [isFullscreen, exitFullscreen])

  useEffect(() => {
    const mq = portraitMq()
    if (!mq) return
    const on = () => setPortrait(mq.matches)
    on()
    mq.addEventListener?.('change', on)
    return () => mq.removeEventListener?.('change', on)
  }, [])

  // 竖着拿、又锁不了方向：整块转 90°。尺寸用当下竖屏视口的像素（iOS 的 100vh 含地址栏，不准）
  // Upright and unlockable: rotate. Sizes come from the live portrait viewport (iOS's 100vh includes the toolbar)
  const rotated = isFullscreen && portrait && lockFailed
  useLayoutEffect(() => {
    const html = document.documentElement
    if (!rotated) { html.classList.remove('fs-rot'); rotateOff(); return }
    const el = containerRef.current?.parentElement
    const fit = () => {
      const w = window.innerWidth, h = window.innerHeight
      html.style.setProperty('--fs-w', `${w}px`)
      html.style.setProperty('--fs-h', `${h}px`)
      if (el) rotateOn(el, w, h)
    }
    html.classList.add('fs-rot')
    fit()
    window.addEventListener('resize', fit)
    return () => {
      window.removeEventListener('resize', fit)
      html.classList.remove('fs-rot')
      html.style.removeProperty('--fs-w')
      html.style.removeProperty('--fs-h')
      rotateOff()
    }
  }, [rotated, containerRef])

  return { isFullscreen, enterFullscreen, exitFullscreen, rotated }
}
