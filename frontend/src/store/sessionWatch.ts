// 盯着别的标签页改登录状态：那边退出了，这边也跟着退出；那边换了账号，这边整页重来（内存里全是上一个人的数据）。
// storage 事件只发给其他标签页；页面被冻结、存进前进后退缓存时收不到，所以回到页面时再核对一次。
// 同一个人续期换了 token 不算变化。
// Follows sign-in changes made in other tabs: signed out there → signed out here; another account there → full reload
// (everything in memory belongs to the previous person). The storage event only reaches other tabs and is missed while
// a page is frozen or in the back/forward cache, hence the re-check on return. A renewed token for the same user is no
// change.
export interface SessionState {
  /** 本机存的 token / the stored token */
  token: () => string | null
  /** 本机存的用户 / the stored user's id */
  storedId: () => string | undefined
  /** 这一页正显示的用户 / the user this page is showing */
  shownId: () => string | undefined
  /** 这一页读到过 token。存储被禁用的浏览器永远读不到，不能当成已退出。
   *  This page has read a token before; with storage blocked it never can, which isn't a sign-out. */
  hadToken: () => boolean
  onSignedOut: () => void
  onSwitched: () => void
}

export function watchSession(s: SessionState): () => void {
  const check = () => {
    const shown = s.shownId()
    if (!shown) return
    if (!s.token()) {
      if (s.hadToken()) s.onSignedOut()
      return
    }
    const stored = s.storedId()
    if (stored && stored !== shown) s.onSwitched()
  }
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === 'prismx_token' || e.key === 'prismx_user') check()
  }
  const onVisible = () => {
    if (!document.hidden) check()
  }
  window.addEventListener('storage', onStorage)
  window.addEventListener('pageshow', check)
  document.addEventListener('visibilitychange', onVisible)
  return () => {
    window.removeEventListener('storage', onStorage)
    window.removeEventListener('pageshow', check)
    document.removeEventListener('visibilitychange', onVisible)
  }
}
