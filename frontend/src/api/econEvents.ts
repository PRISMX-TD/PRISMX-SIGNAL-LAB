// 财经日历「有新公布值」的全站信号（2026-12-10）。后端补上公布值后发 WS ECON_UPDATE（不带内容），
// store/live.tsx 收到后调 notifyEconUpdate()，日历页 / 仪表盘卡片（useEconAutoRefresh）立刻重拉一次，
// 不用等 10 秒的轮询。
// Site-wide "a calendar figure landed" signal: the backend sends a payload-free WS ECON_UPDATE,
// store/live.tsx calls notifyEconUpdate(), and every mounted calendar view refetches at once.

type Listener = () => void

const listeners = new Set<Listener>()

export function subscribeEconUpdate(fn: Listener): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

export function notifyEconUpdate(): void {
  for (const fn of [...listeners]) {
    try {
      fn()
    } catch {
      // 单个订阅者出错不影响其它 / one failing listener must not block the rest
    }
  }
}
