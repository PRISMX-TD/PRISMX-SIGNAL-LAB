// 类型声明，给 vite.config.ts 用（tsconfig.node 不带 node 类型）。
// Type declarations for vite.config.ts (tsconfig.node has no node types).
import type { Plugin } from 'vite'
export function gapOf(a: object, b: object | undefined): Record<string, unknown>
export default function localeGapPlugin(): Plugin
