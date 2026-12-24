// 通知面板、抽奖页空状态里的节日小图（轻壳）/ the small festival icon in empty states (light shell)
//
// 不在节日窗口里直接返回 null、不发请求；在节日里才经 lazyPart 动态加载 FestivalDecorImpl.tsx
// （在 heavy.ts 那一个 chunk 里）。Suspense 不产生 DOM，晚到一会儿不影响宿主布局。
// Outside a festival window it returns null and fetches nothing; inside one it loads
// FestivalDecorImpl.tsx through lazyPart (part of the heavy.ts chunk). Suspense adds no DOM,
// so arriving a moment later never shifts the host's layout.
import { Deferred, lazyPart, useFestivalOn } from './lazyPart'

const EmptyMiniImpl = lazyPart<object>((m) => m.FestivalEmptyMini)

export function FestivalEmptyMini() {
  if (!useFestivalOn()) return null
  return (
    <Deferred>
      <EmptyMiniImpl />
    </Deferred>
  )
}
