// 外壳上的「搜索品种」和当前页面之间的一根线（样稿 v4.js：选一个品种就 D.setFocus，各页自己听 focus）。
// 页面登记一个处理函数：仪表盘把它设成焦点品种，信号页选中它的信号；没有页面接就由外壳自己决定去哪。
// 也记着当前页面的焦点品种，搜索列表里那一行标「当前」。
//
// The line between the shell's symbol search and the current page (the sample's D.setFocus + each page's
// focus listener). A page registers a handler; with none registered the shell decides where to go.
// It also holds the page's focus symbol so the list can mark that row "current".
import { useEffect, useRef } from 'react'

type Handler = (sym: string) => void
interface Target { pick: Handler; current: () => string | null }
const targets: Target[] = []

/** 交给当前页面；没有页面接返回 false / hand the pick to the page; false when none takes it */
export function emitSearchPick(sym: string): boolean {
  const t = targets[targets.length - 1]
  if (!t) return false
  t.pick(sym)
  return true
}

/** 当前页面的焦点品种（没有就是 null）/ the page's focus symbol, if any */
export function searchCurrent(): string | null {
  const t = targets[targets.length - 1]
  return t ? t.current() : null
}

/** 页面登记：选中一个品种时怎么做、现在的焦点是谁 / a page registers what a pick does and its focus */
export function useSearchTarget(pick: Handler, current: string | null): void {
  const r = useRef({ pick, current })
  r.current = { pick, current }
  useEffect(() => {
    const t: Target = { pick: (s) => r.current.pick(s), current: () => r.current.current }
    targets.push(t)
    return () => { const i = targets.indexOf(t); if (i >= 0) targets.splice(i, 1) }
  }, [])
}
