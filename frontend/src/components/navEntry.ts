// 弹窗关上时 useBackToClose 会退掉自己压的那条历史记录，浏览器照样发 popstate，但人还在原来那一页。
// 地址和记录编号都没变 = 没有换页，路由不用重走一遍（否则内容会白白变淡、整页重画）。
// Closing a popup makes useBackToClose pop its own history entry; popstate fires though the page never changed.
// Same URL and same entry key = no navigation, so the router skips it (else the content dims and re-renders).
export interface EntryLoc { pathname: string; search: string; hash: string; key: string }

export function isSameEntry(action: string, next: EntryLoc, cur: EntryLoc): boolean {
  return action === 'POP' && next.key === cur.key && next.pathname === cur.pathname && next.search === cur.search && next.hash === cur.hash
}
