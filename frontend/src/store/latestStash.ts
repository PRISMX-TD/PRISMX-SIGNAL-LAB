// App 在后台时报价不进界面（省得白白重渲染），但每个品种的最新一条要留着：后端只推「变了的」品种，
// 丢掉的那条不会再来，回前台后界面会一直停在旧价，直到它下一次跳动（休市前最后一跳就是停到开盘）。
//
// While backgrounded, quotes are kept out of the UI (no pointless re-renders) but the latest one per
// symbol must be kept: the backend only pushes symbols that changed, so a dropped quote never comes
// again and the UI would stay on the old price until that symbol's next tick.
export interface LatestStash<T> {
  put: (list: T[]) => void
  /** 取走全部并清空 / take everything and empty the stash */
  take: () => T[]
}

export function createLatestStash<T>(keyOf: (v: T) => string): LatestStash<T> {
  const held = new Map<string, T>()
  return {
    put: (list) => {
      for (const v of list) held.set(keyOf(v), v)
    },
    take: () => {
      const out = Array.from(held.values())
      held.clear()
      return out
    },
  }
}
