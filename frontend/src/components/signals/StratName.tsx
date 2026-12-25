import { useStrategyName } from '../../store/guides'

// 策略名：中文界面原样显示，其他语言显示平台介绍里的英文名（见 store/guides.ts）；没有名字时显示 fallback。
// A strategy name: as is in Chinese UIs, the write-up's English name elsewhere (store/guides.ts); fallback when empty.
export default function StratName({ name, fallback }: { name: string | null | undefined; fallback?: string }) {
  const sn = useStrategyName()
  return <>{name ? sn(name) : (fallback ?? '')}</>
}
