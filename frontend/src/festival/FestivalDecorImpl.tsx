// 空状态里的节日小图（重的实现）/ the small festival icon in empty states (heavy implementation)
//
// 别直接 import 这个文件：页面用的是同名轻壳 FestivalDecor.tsx，它先看今天是不是节日，
// 是才动态加载这里。见 heavy.ts。
// Do not import this file directly: pages use the same-named light shell in FestivalDecor.tsx,
// which checks whether a festival is on and only then loads this module. See heavy.ts.
import { useMemo } from 'react'
import { useFestivalOptional } from './FestivalProvider'
import { icon } from './art'
import './festival.css'

export function FestivalEmptyMini() {
  const f = useFestivalOptional()
  const key = f ? f.festival : null
  const html = useMemo(() => (key ? icon(key) : ''), [key])
  if (!key) return null
  return <span className="fd-empty-mini" aria-hidden dangerouslySetInnerHTML={{ __html: html }} />
}
