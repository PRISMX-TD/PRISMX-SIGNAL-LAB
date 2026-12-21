// 社交 App 内置浏览器（Facebook / Messenger / Instagram / 微信 / LINE / 通用安卓 WebView）。
// Google 对这些 WebView 的登录请求直接拒绝（disallowed_useragent），按钮点了也只会报错；
// 比赛推广流量恰好主要来自这些 App，所以登录页在这里藏掉 Google 按钮、提示去浏览器打开。
// 我们自己的安卓 App（Capacitor）UA 里同样有 `; wv)`，但它有原生 Credential Manager 桥，
// 必须排除——判据与 store/netQuality.ts、utils/clientErrorReport.ts 一致。
// Social in-app browsers (Facebook / Messenger / Instagram / WeChat / LINE / generic Android
// WebView). Google refuses sign-in inside them (disallowed_useragent), and promo traffic comes
// mostly from these apps, so the login page hides the Google button here and points to a real
// browser. Our own Android app (Capacitor) also carries `; wv)` but has a native Credential
// Manager bridge and is excluded — same probe as store/netQuality.ts.
import { ORIGIN } from '../seo/meta'

const IN_APP_UA = /FBAN|FBAV|FB_IAB|Instagram|MicroMessenger|\bLine\/|; wv\)/

export function isInAppBrowserUA(ua: string | null | undefined): boolean {
  return !!ua && IN_APP_UA.test(ua)
}

export function isNativeApp(): boolean {
  if (typeof window === 'undefined') return false
  try {
    const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor
    return !!cap?.isNativePlatform?.()
  } catch {
    return false
  }
}

export function isInAppBrowser(): boolean {
  if (typeof navigator === 'undefined' || isNativeApp()) return false
  return isInAppBrowserUA(navigator.userAgent)
}

// 带 target="_blank" 的站内链接在 App 里不会新开窗口：Capacitor 的 WebView 不开多窗口，同站地址
// 就在 App 自己的 WebView 里整页换掉（填了一半的表单没了）；站外地址才交给系统浏览器。
// 所以在 App 里把站内路径补成正式站的完整地址，让它和其他外链一样去系统浏览器打开。
// Same-site links with target="_blank" don't open a new window in the App: Capacitor's WebView has no
// multi-window support, so a same-origin URL replaces the App's own page (losing a half-filled form);
// only off-site URLs go to the system browser. In the App, a site path becomes the public site's full
// URL so it opens in the system browser like every other external link.
export function newTabHref(path: string): string {
  return isNativeApp() && path.startsWith('/') && !path.startsWith('//') ? ORIGIN + path : path
}
