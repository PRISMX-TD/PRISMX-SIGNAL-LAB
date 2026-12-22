// 按返回落到打开 App 时压的那两条记录上该怎么办（见 PwaBackGuard）
// What to do when back lands on one of the two entries pushed at launch (see PwaBackGuard)

/** 登录前的页面：登录后退回到这里没有意义，照旧送去首页 / pre-login pages make no sense once signed in: go home */
const ENTRY_PAGES = /^\/(login|forgot-password|reset-password|verify-email|complete-profile)?\/?$/

export type BackMove = 'stay' | 'home' | 'home-guarded'

export function backMove(state: { __pwaGuard?: boolean; __pwaRoot?: boolean } | null | undefined, pathname: string): BackMove {
  if (state?.__pwaGuard) {
    // 直接打开 X、进到 Y 再返回：落点就是 X，留在 X（以前会被送去信号页）
    // Opened on X, went to Y, pressed back: this entry is X, so stay (it used to jump to the signals page)
    return pathname === '/app' || ENTRY_PAGES.test(pathname) ? 'home-guarded' : 'stay'
  }
  if (state?.__pwaRoot && pathname !== '/app') return 'home'
  return 'stay'
}
