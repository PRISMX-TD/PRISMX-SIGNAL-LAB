// 专业版终端按需加载：proKit 这个 chunk + 全站 CSS 里专业版那一组，两样都到了才算好。
// 不用 React.lazy：Suspense 会让图表页的一部分先空一下，拉不到时还会整页重载——用户可能正在交易，两样都不行。
// 这里只负责「拿到」或「没拿到」：没拿到时当前图表一点都不动，由图表页提示重试；下次调用重新拉。
//
// Loads the pro terminal on demand: the proKit chunk plus the pro group of the global CSS, ready only when both
// are in. Not React.lazy: Suspense would blank part of the page for a moment and its failure ladder ends in a
// page reload, neither acceptable while someone is trading. This only answers "got it" or "did not"; on failure
// the current chart is untouched, the page offers a retry, and the next call fetches again.
import { loadPageCss } from '../../../styles/cssGroups'
import { retryChunk } from '../../../utils/lazyRetry'

export type ProKit = typeof import('./proKit')

let kit: ProKit | null = null
let pending: Promise<ProKit> | null = null

/** 已经加载好的专业版部件，没好就是 null / the loaded kit, or null */
export const proKitNow = (): ProKit | null => kit

export function loadProKit(): Promise<ProKit> {
  if (kit) return Promise.resolve(kit)
  if (!pending) {
    pending = retryChunk(() => Promise.all([import('./proKit'), loadPageCss('ChartsPro')]).then(([m]) => m), 'ProKit').then(
      (m) => { kit = m; return m },
      (e) => { pending = null; throw e },
    )
  }
  return pending
}

/** 提前拉，失败不吭声（真要进的时候会再拉）/ warm up quietly; entering fetches again if this failed */
export function warmProKit(): void {
  loadProKit().catch(() => {})
}
