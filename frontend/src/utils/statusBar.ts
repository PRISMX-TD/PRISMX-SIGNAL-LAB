// 安卓 App 里把手机状态栏收起来（原生插件 @capacitor/status-bar，1.0 起每个安装包都带，热更新就能用）。
// 网页、PWA 里没有这个插件，全部是空操作。
// 用户从屏幕上沿把状态栏拉下来，系统会一直留着它、盖住工具栏：量到它占了高度，过几秒再收起来。
// Hides the phone's status bar in the Android App (the native @capacitor/status-bar plugin ships in every build
// since 1.0, so a hot update is enough). On the web and in the PWA there is no plugin and nothing happens.
// If the user swipes the bar down, Android keeps it there over our toolbar: once it takes up height again, it is
// put away after a few seconds.
import { useEffect } from 'react'

interface StatusBarPlugin { hide: () => Promise<void>; show: () => Promise<void> }

export const REHIDE_MS = 3000

interface CapacitorBridge {
  Plugins?: { StatusBar?: StatusBarPlugin }
  nativePromise?: (plugin: string, method: string, options?: unknown) => Promise<void>
}

// 先用现成的插件对象；没注入上就走原生桥的底层通道（与打包工具的 getPlugin 同一套做法）
// Use the ready-made plugin object; where it was not injected, call through the bridge (same as the packer's getPlugin)
function plugin(): StatusBarPlugin | null {
  const cap = (window as unknown as { Capacitor?: CapacitorBridge }).Capacitor
  if (!cap) return null
  if (cap.Plugins?.StatusBar) return cap.Plugins.StatusBar
  if (typeof cap.nativePromise !== 'function') return null
  const call = (method: string) => () => cap.nativePromise!('StatusBar', method, {})
  return { hide: call('hide'), show: call('show') }
}

export function setStatusBar(visible: boolean): boolean {
  try {
    const bar = plugin()
    if (!bar) return false
    const p = visible ? bar.show() : bar.hide()
    p?.catch?.(() => { /* 原生没成功就维持原样 / a native failure leaves things as they were */ })
    return true
  } catch {
    return false
  }
}

// on：现在要不要藏；again：变了就再藏一次（退出图表全屏时原生会把状态栏放回来）
// on: hide it now; again: hide once more when this changes (leaving chart fullscreen brings the bar back natively)
export function useHiddenStatusBar(on: boolean, again?: unknown): void {
  useEffect(() => { if (on) setStatusBar(false) }, [on, again])
  useEffect(() => {
    if (!on || !plugin()) return
    const hide = () => { if (!document.hidden) setStatusBar(false) }
    document.addEventListener('visibilitychange', hide)
    let timer = 0
    const probe = document.createElement('div')
    probe.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:env(safe-area-inset-top,0px);visibility:hidden;pointer-events:none'
    document.body.appendChild(probe)
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      window.clearTimeout(timer)
      if (probe.offsetHeight > 0) timer = window.setTimeout(hide, REHIDE_MS)
    })
    ro?.observe(probe)
    return () => {
      document.removeEventListener('visibilitychange', hide)
      window.clearTimeout(timer)
      ro?.disconnect()
      probe.remove()
      // 图表全屏自己管着状态栏，退出时会放回来 / chart fullscreen owns the bar and restores it on exit
      if (!document.fullscreenElement) setStatusBar(true)
    }
  }, [on])
}
