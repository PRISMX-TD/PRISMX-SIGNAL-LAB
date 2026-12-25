// 登录成功后，如果 Meta 统计脚本已经在这一页里跑着，就整页跳转而不是站内换页：脚本随旧页面一起消失，
// 进到登录后的页面里就没有第三方脚本了（2026-12-25 安全审计 #190）。没加载到它的（App、备用域名、
// 被拦掉的网络）照旧站内换页，不多花时间。登录后才轮到加载的由 index.html 里那段自己停掉。
// After a sign-in, if Meta's script is already running in this page, leave by a full page load instead of an in-app
// navigation: the script goes away with the old page, so signed-in pages carry no third-party script (2026-12-25
// audit #190). Where it never loaded (the App, backup domains, blocked networks) navigation stays in-app. A script
// still waiting to load is stopped by the inline code in index.html.
import { getToken } from '../api/client'
import { readStorage, removeStorage, writeStorage } from './safeStorage'

const INTRO_SEEN_KEY = 'prismx.introSeen'

export function mustReloadAfterLogin(): boolean {
  // token 没存住（存储被禁用）就不能整页跳，跳过去会变回未登录 / without a stored token a reload would sign out
  return typeof (window.fbq as { callMethod?: unknown } | undefined)?.callMethod === 'function' && !!getToken()
}

export function reloadInto(dest: string): void {
  // 节日开场一次打开只播一遍，这次整页跳转不算重新打开 / the festival intro plays once per visit; this isn't a new one
  if (document.documentElement.hasAttribute('data-fx-intro')) writeStorage(INTRO_SEEN_KEY, '1', 'session')
  window.location.replace(dest)
}

/** 刚才那次整页跳转之前已经播过开场（读一次就清） / the intro already played before that reload (read once) */
export function takeIntroSeen(): boolean {
  const seen = readStorage(INTRO_SEEN_KEY, 'session') !== null
  if (seen) removeStorage(INTRO_SEEN_KEY, 'session')
  return seen
}
